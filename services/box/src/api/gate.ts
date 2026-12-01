// The API's front gate (owner, 2026-11-07: "all API calls should be rate limited for external callers to a maximum of
// 2 per minute"). The router asks it about every request before matching a route, so no handler runs for a request
// over its limit.
//
// Each request is counted against one budget, in a fixed window (api-types keys.ts has the defaults):
// - exempt (LIMIT_EXEMPT, and every CORS preflight): not counted, no headers;
// - the key endpoints (/api/keys…): always the caller's per-IP external budget, whatever token or key it sends;
// - the session endpoint (/api/session): a small per-IP budget of its own (an IPv6 caller by its /48), so each visitor
//   behind a shared address can get a site token while nobody can use it to flood Cloudflare's siteverify. Before
//   anything is counted, a POST from another site's page (an Origin that is not https on a SITE_HOSTS host) or without
//   a JSON body is refused, uncounted, with a 403: a page elsewhere could otherwise send its visitors' browsers to spend
//   their address's budget (a text/plain POST needs no preflight). The Origin only ever refuses here; it grants nothing;
// - key: a key in `Authorization: Bearer <key>` or `X-Api-Key`, counted per key. A key that is unknown or revoked is
//   never quietly downgraded: the request is counted against the IP's external budget and refused with a 401;
// - site: a valid site token in X-Sagitta-Site (session.ts: right MAC, unexpired, this network, the caller's own IP
//   key), counted per token and, across all tokens, under a per-IP ceiling, so minting tokens does not multiply the
//   budget. The Origin header grants nothing (owner, 2026-11-07: any script can forge one). A token that is not valid
//   counts the request as external and the answer asks the page for a new token (X-Sagitta-Site: refresh), never a
//   401. Without site sessions (no TURNSTILE_SECRET_KEY) no one is the site;
// - external: everything else, counted per IP (CF-Connecting-IP; IPv6 by /64).
// The share cards (/api/og, /api/page) stay exempt for what their caches answer; a request that misses (a render, or a
// page's meta rebuilt) is counted against a per-IP budget of its own (API_CARD_MISS_LIMIT), which the OG routes take
// through miss() just before the work, so one caller cannot sweep fresh cards or paths through the renderer.
// The per-IP chain-read budget (config.ts CHAIN_READS: search, the arena's chain reads) still applies inside the tiers.
// In-process callers (the keeper, the indexer, the OG renderer) never come through here.

import { API_KEY_PREFIX, isKeyPath, isLimitExempt, isSessionPath, KEYS_DOCS, type RateLimited, SITE_HEADER, SITE_REFRESH, type Tier } from "@sagitta/api-types";
import type { LimitsConfig } from "../config";
import type { ApiKeys, KeyRow } from "./keys";
import { json } from "./http";
import { ipKey, type Take, WindowLimiter } from "./ratelimit";
import { hostMatcher, type SiteTokens } from "./session";

export type GateResult =
  /**
   * tier null: exempt, or the session endpoint's own budget. headers: the RateLimit-* headers to add to the answer.
   * refresh: the request carried a site token that is not valid, so the answer tells the page to get a new one.
   */
  | { readonly pass: true; readonly tier: Tier | null; readonly headers: Readonly<Record<string, string>>; readonly key?: KeyRow; readonly refresh?: boolean }
  | { readonly pass: false; readonly response: Response };

export interface GateOptions {
  limits: LimitsConfig;
  /** The key store; without one, any key presented is refused (401). */
  keys: ApiKeys | null;
  /** The site tokens (session.ts); null when site sessions are off, and then no request is the site's. */
  sites: SiteTokens | null;
  /** A local box (config.ts `local`): a session may also be asked for from a localhost page, over http. */
  local?: boolean;
  now?: () => number;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether an Origin header names one of the site's own pages: https, the default port, a SITE_HOSTS host; on a local
 * box also a localhost page on any port. Used only to refuse.
 */
export function siteOrigin(hosts: readonly string[], local = false): (origin: string) => boolean {
  const isHost = hostMatcher(hosts);
  return (origin) => {
    let u: URL;
    try {
      u = new URL(origin);
    } catch {
      return false; // "null", junk
    }
    if (u.origin !== origin) return false; // a path, credentials, a spelled-out default port, upper case
    if (local && (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOSTS.has(u.hostname)) return true;
    return u.protocol === "https:" && u.port === "" && isHost(u.hostname);
  };
}

/** Why a POST to /api/session is refused before it is counted, or null. */
function crossSite(req: Request, isSiteOrigin: (origin: string) => boolean): string | null {
  const origin = req.headers.get("origin");
  // a browser sends Origin with every POST from a page: one without it did not come from the site's own pages
  if (origin === null) return "site sessions are for sagitta.broker's own pages: this request carried no Origin";
  if (!isSiteOrigin(origin)) return "site sessions are for sagitta.broker's own pages: this request came from another site";
  const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return "the body must be JSON, sent as Content-Type: application/json";
  return null;
}

/** The budgets the gate counts: the three tiers, the site's per-IP ceiling, the session endpoint's and the cards' misses. */
type Budget = Tier | "siteIp" | "session" | "card";

/** The key a request presents, if any: `Authorization: Bearer <key>` (or the bare key), else `X-Api-Key`. */
export function presentedKey(req: Request): string | null {
  const auth = req.headers.get("authorization")?.trim();
  if (auth) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
    if (bearer) return bearer[1]!;
    if (auth.startsWith(API_KEY_PREFIX)) return auth;
  }
  const x = req.headers.get("x-api-key")?.trim();
  return x ? x : null;
}

const WHY: Record<Budget, (limit: number, windowS: number, keyLimit: number) => string> = {
  external: (limit, w, keyLimit) => `rate limited: ${limit} calls per ${w} seconds for each IP address without an API key. A free key raises that to ${keyLimit}: ${KEYS_DOCS}`,
  key: (limit, w) => `rate limited: this API key has used its ${limit} calls for this ${w}-second window`,
  site: (limit, w) => `rate limited: ${limit} calls per ${w} seconds for one session of sagitta.broker's pages`,
  siteIp: (limit, w) => `rate limited: ${limit} calls per ${w} seconds from one IP address, even from sagitta.broker's own pages`,
  session: (limit, w) => `rate limited: ${limit} new site sessions per ${w} seconds for each IP address`,
  card: (limit, w) => `rate limited: ${limit} share cards or page previews not already cached per ${w} seconds for each IP address`,
};

/** The tier a 429 names; the session endpoint's budget is none of them. */
const TIER_OF: Record<Budget, Tier | undefined> = { external: "external", key: "key", site: "site", siteIp: "site", session: undefined, card: undefined };

export class Gate {
  readonly #limits: LimitsConfig;
  readonly #keys: ApiKeys | null;
  readonly #sites: SiteTokens | null;
  readonly #isSiteOrigin: (origin: string) => boolean;
  readonly #buckets: Record<Budget, WindowLimiter>;

  constructor(o: GateOptions) {
    this.#limits = o.limits;
    this.#keys = o.keys;
    this.#sites = o.sites;
    this.#isSiteOrigin = siteOrigin(o.limits.siteHosts, o.local ?? false);
    const now = o.now ? { now: o.now } : {};
    const bucket = (max: number) => new WindowLimiter({ windowMs: o.limits.windowMs, max, ...now });
    this.#buckets = {
      site: bucket(o.limits.site),
      siteIp: bucket(o.limits.siteIp),
      session: bucket(o.limits.session),
      key: bucket(o.limits.key),
      external: bucket(o.limits.external),
      card: bucket(o.limits.cardMiss),
    };
  }

  /**
   * A share-card request that missed its cache (/api/og to render, /api/page to rebuild): one unit of the caller's
   * per-IP miss budget, or the 429 to answer instead. A hit never calls it.
   */
  miss(ip: string): Response | null {
    const r = this.#count("card", ipKey(ip));
    return r.pass ? null : r.response;
  }

  check(req: Request, url: URL, ip: string): GateResult {
    if (isLimitExempt(req.method, url.pathname)) return { pass: true, tier: null, headers: {} };
    const who = ipKey(ip);
    if (isKeyPath(url.pathname)) return this.#count("external", who);
    if (isSessionPath(url.pathname)) {
      // only a POST asks for a session: any other method is answered 405 by the router, uncounted
      if (req.method.toUpperCase() !== "POST") return { pass: true, tier: null, headers: {} };
      // uncounted: a refusal here must not spend the budget the real page needs
      const why = crossSite(req, this.#isSiteOrigin);
      if (why) return { pass: false, response: json({ error: why }, { status: 403 }) };
      return this.#count("session", who);
    }
    const raw = presentedKey(req);
    if (raw !== null) {
      const check = this.#keys?.check(raw) ?? { status: "unknown" as const };
      if (check.status === "ok") {
        const r = this.#count("key", `key:${check.row.id}`);
        return r.pass ? { ...r, key: check.row } : r;
      }
      // never a quiet downgrade: counted against the IP like any caller without a key, then refused
      const r = this.#count("external", who);
      if (!r.pass) return r;
      const why =
        check.status === "revoked"
          ? "this API key was revoked or replaced by a newer one"
          : raw.startsWith(API_KEY_PREFIX)
            ? "this API key is not one this API issued"
            : "this is not an API key (they start sk_sag_)";
      return {
        pass: false,
        response: json(
          { error: `${why}. Send a valid key, or none for the limit without a key. A new key: ${KEYS_DOCS}` },
          { status: 401, headers: { ...r.headers, "www-authenticate": 'Bearer error="invalid_token"' } },
        ),
      };
    }
    const token = req.headers.get(SITE_HEADER)?.trim();
    // no token, or no site sessions on this box (a token means nothing then, and there is no new one to get)
    if (!token || !this.#sites) return this.#count("external", who);
    const site = this.#sites.verify(token, who);
    if (site.ok) return this.#site(site.id, who);
    // a page whose token ran out or moved address: served as a caller without a key, and told to get a new token
    const r = this.#count("external", who);
    if (r.pass) return { ...r, refresh: true };
    const headers = new Headers(r.response.headers);
    headers.set(SITE_HEADER, SITE_REFRESH);
    return { pass: false, response: new Response(r.response.body, { status: r.response.status, headers }) };
  }

  /** A site request: one unit from its token's budget and one from its IP's ceiling, or neither. */
  #site(id: string, who: string): GateResult {
    const token = this.#buckets.site;
    const perIp = this.#buckets.siteIp;
    const tk = `site:${id}`;
    if (!token.peek(tk)) return this.#refuse("site", tk);
    if (!perIp.peek(who)) return this.#refuse("siteIp", who);
    const a = token.take(tk) as Extract<Take, { ok: true }>;
    const b = perIp.take(who) as Extract<Take, { ok: true }>;
    // the token's budget is the policy; Remaining and Reset follow whichever runs out first
    const tight = b.remaining < a.remaining ? b : a;
    return { pass: true, tier: "site", headers: { ...this.#base(token), "ratelimit-remaining": String(tight.remaining), "ratelimit-reset": String(tight.resetS) } };
  }

  #base(bucket: WindowLimiter): Record<string, string> {
    const windowS = Math.round(this.#limits.windowMs / 1000);
    return { "ratelimit-limit": String(bucket.limit), "ratelimit-policy": `${bucket.limit};w=${windowS}` };
  }

  #count(budget: Budget, key: string): GateResult {
    const bucket = this.#buckets[budget];
    const t: Take = bucket.take(key);
    if (t.ok) return { pass: true, tier: TIER_OF[budget] ?? null, headers: { ...this.#base(bucket), "ratelimit-remaining": String(t.remaining), "ratelimit-reset": String(t.resetS) } };
    return this.#refusal(budget, t.retryAfterS);
  }

  #refuse(budget: Budget, key: string): GateResult {
    return this.#refusal(budget, this.#buckets[budget].resetIn(key));
  }

  #refusal(budget: Budget, retryAfterS: number): GateResult {
    const bucket = this.#buckets[budget];
    const windowS = Math.round(this.#limits.windowMs / 1000);
    const tier = TIER_OF[budget];
    const body: RateLimited = {
      error: WHY[budget](bucket.limit, windowS, this.#limits.key),
      ...(tier ? { tier } : {}),
      limit: bucket.limit,
      window_s: windowS,
      retry_after_s: retryAfterS,
      ...(budget === "session" || budget === "card" ? {} : { keys: KEYS_DOCS }),
    };
    const headers = { ...this.#base(bucket), "ratelimit-remaining": "0", "ratelimit-reset": String(retryAfterS), "retry-after": String(retryAfterS) };
    return { pass: false, response: json(body, { status: 429, headers }) };
  }
}
