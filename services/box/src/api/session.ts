// Site sessions (owner, 2026-11-07: make the 2-a-minute limit real with Cloudflare Turnstile).
//
// The site tier used to go to any request with one of the site's Origins, which any script can send. Now it goes only
// to a request carrying a site token, which only a page that passed Turnstile on one of the site's own hosts can get:
// - the page runs Turnstile's invisible widget and POSTs its token to /api/session;
// - the box asks Cloudflare's siteverify about that token, once (Cloudflare refuses a second use), with the caller's IP,
//   and accepts only `success: true` with a `hostname` among this network's site hosts (SITE_HOSTS);
// - it answers with a site token: `v1.<payload>.<mac>`, where payload is base64url JSON `{ id, ip, net, exp }` (16
//   random bytes, the caller's rate-limit key, the network, the expiry in unix seconds) and mac the base64url
//   HMAC-SHA256 of `v1.<payload>` under a secret made once and kept in the box database (kv `site_tokens.secret`, a
//   Secret, never logged). Nothing else is stored: checking a token is one HMAC.
// The gate (gate.ts) counts a request with a good token (right MAC, unexpired, this network, the caller's own IP key)
// per token, under a per-IP ceiling across tokens. A token that fails any of those counts the request as external and
// asks the page for a new one (SITE_HEADER: refresh); it is never a 401. Without TURNSTILE_SECRET_KEY, or with a
// stored secret that is not 32 bytes of hex, there are no sessions: /api/session answers 503 and the gate gives no
// one the site tier.
// Cloudflare is asked at most SITE_DEFAULTS.verifyInFlight times at once and, beyond each IP's first
// SITE_DEFAULTS.verifyFreePerIp checks in a window, API_SESSION_GLOBAL_LIMIT times a window for the whole box; it never
// follows a redirect, and its answer is read to 16 KiB at most.

import type { Database } from "bun:sqlite";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { SESSIONS_OFF, SITE_DEFAULTS, SiteSessionRequest, type SiteSession } from "@sagitta/api-types";
import type { BoxConfig, Network } from "../config";
import { Kv } from "../db/schema";
import { errorMessage, type Logger } from "../log";
import { Secret } from "../secret";
import { HttpError, json, readText } from "./http";
import { ipKey, WindowLimiter } from "./ratelimit";
import type { Router } from "./router";

/** Cloudflare's server-side check of a Turnstile token. */
export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** The kv row holding the site tokens' secret. */
const SECRET_KEY = "site_tokens.secret";
const VERSION = "v1";
/** A site token is about 150 characters; anything far longer is not one, and is refused before any hashing. */
const MAX_TOKEN = 512;
const PART = /^[A-Za-z0-9_-]+$/;
const ID = /^[A-Za-z0-9_-]{22}$/;

/** Why a site token was not accepted. Each one counts the request as external and asks for a new token. */
export type SiteRefusal = "malformed" | "signature" | "network" | "expired" | "address";
export type SiteCheck = { ok: true; id: string; expiresAt: number } | { ok: false; why: SiteRefusal };

export interface SiteTokensOptions {
  db: Database;
  network: Network;
  /** A token's life, seconds. Default SITE_DEFAULTS.ttlS (30 minutes). */
  ttlS?: number;
  now?: () => number;
}

/** The stored secret is not one this code made: sessions stay off rather than sign with a weak or empty key. */
export class SiteSecretError extends Error {
  constructor() {
    super(`kv ${SECRET_KEY} is not 32 bytes of hex: delete the row to make a new secret (every site token then ends)`);
    this.name = "SiteSecretError";
  }
}

const SECRET_HEX = /^[0-9a-f]{64}$/;

/** Mints and checks site tokens. Throws SiteSecretError when the stored secret is malformed. */
export class SiteTokens {
  readonly #o: SiteTokensOptions;
  readonly #now: () => number;
  readonly #secret: Secret;
  readonly ttlS: number;

  constructor(o: SiteTokensOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.ttlS = o.ttlS ?? SITE_DEFAULTS.ttlS;
    // made once and kept in the box database, so a restart keeps every token good. INSERT OR IGNORE, then read: two
    // processes on one database agree on the first secret written
    o.db.query("INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run(SECRET_KEY, randomBytes(32).toString("hex"), this.#now());
    const stored = new Kv(o.db).get(SECRET_KEY) ?? "";
    if (!SECRET_HEX.test(stored)) throw new SiteSecretError();
    this.#secret = new Secret(stored);
  }

  #key(): Buffer {
    return Buffer.from(this.#secret.reveal(), "hex");
  }

  #mac(payload: string): Buffer {
    return createHmac("sha256", this.#key()).update(`${VERSION}.${payload}`).digest();
  }

  /** A new token for a caller at `ip` (its rate-limit key goes in). expiresAt is unix seconds. */
  mint(ip: string): { token: string; id: string; expiresAt: number } {
    const id = randomBytes(16).toString("base64url");
    const expiresAt = Math.floor(this.#now() / 1000) + this.ttlS;
    const payload = Buffer.from(JSON.stringify({ id, ip: ipKey(ip), net: this.#o.network, exp: expiresAt })).toString("base64url");
    return { token: `${VERSION}.${payload}.${this.#mac(payload).toString("base64url")}`, id, expiresAt };
  }

  /** Whether `token` is good for a caller whose rate-limit key is `who` (ratelimit.ts `ipKey`). */
  verify(token: string, who: string): SiteCheck {
    if (token.length > MAX_TOKEN) return { ok: false, why: "malformed" };
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== VERSION || !PART.test(parts[1]!) || !PART.test(parts[2]!)) return { ok: false, why: "malformed" };
    const payload = parts[1]!;
    const given = Buffer.from(parts[2]!, "base64url");
    const want = this.#mac(payload);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return { ok: false, why: "signature" };
    // one spelling per MAC: base64url's last character carries spare bits, so three other spellings decode alike
    if (given.toString("base64url") !== parts[2]) return { ok: false, why: "malformed" };
    let body: unknown;
    try {
      body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return { ok: false, why: "malformed" };
    }
    const b = (body ?? {}) as { id?: unknown; ip?: unknown; net?: unknown; exp?: unknown };
    if (typeof b.id !== "string" || !ID.test(b.id) || typeof b.ip !== "string" || typeof b.net !== "string" || typeof b.exp !== "number" || !Number.isSafeInteger(b.exp)) {
      return { ok: false, why: "malformed" };
    }
    if (b.net !== this.#o.network) return { ok: false, why: "network" };
    if (b.exp * 1000 <= this.#now()) return { ok: false, why: "expired" };
    if (b.ip !== who) return { ok: false, why: "address" };
    return { ok: true, id: b.id, expiresAt: b.exp };
  }
}

/** A matcher for SITE_HOSTS: exact hostnames, and `*.host` for any single label under host. */
export function hostMatcher(hosts: readonly string[]): (hostname: string | null | undefined) => boolean {
  const exact = new Set<string>();
  const wild: string[] = [];
  for (const h of hosts) {
    const l = h.toLowerCase();
    if (l.startsWith("*.")) wild.push(l.slice(1));
    else exact.add(l);
  }
  return (hostname) => {
    if (!hostname) return false;
    const h = hostname.trim().toLowerCase();
    if (exact.has(h)) return true;
    return wild.some((suffix) => h.endsWith(suffix) && /^[a-z0-9-]{1,63}$/.test(h.slice(0, h.length - suffix.length)));
  };
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type TurnstileVerdict = { ok: true; hostname: string } | { ok: false; status: 403 | 503; why: string; retryAfterS?: number };

export interface TurnstileOptions {
  secret: Secret;
  /** Where the check may have been passed: this network's site hosts. */
  hosts: readonly string[];
  log: Logger;
  /** Checks per window for the whole box (API_SESSION_GLOBAL_LIMIT). Default SITE_DEFAULTS.sessionsGlobal. */
  perWindow?: number;
  /** Each IP key's checks per window outside perWindow. Default SITE_DEFAULTS.verifyFreePerIp. */
  freePerIp?: number;
  /** Default 60 s. */
  windowMs?: number;
  /** Checks at once. Default SITE_DEFAULTS.verifyInFlight. */
  maxInFlight?: number;
  /** Default globalThis.fetch (tests pass a fake: no test ever reaches Cloudflare). */
  fetch?: FetchLike;
  /** Siteverify's deadline. Default 5 s. */
  timeoutMs?: number;
  url?: string;
  now?: () => number;
}

/** Seconds a page waits after siteverify could not be asked. */
export const OUTAGE_RETRY_S = 30;
/** Seconds a page waits while too many checks are under way at once. */
export const BUSY_RETRY_S = 5;
/** Seconds a page waits while sessions are off, or the box's own Turnstile secret is refused (ops must fix it). */
export const OFF_RETRY_S = 600;
/** Siteverify failures are logged at most this often. */
const WARN_EVERY_MS = 60_000;
/** The most of siteverify's answer that is read: a real one is a few hundred bytes. */
export const SITEVERIFY_MAX_BYTES = 16 * 1024;

const OUTAGE: TurnstileVerdict = { ok: false, status: 503, why: "the site check could not be confirmed with Cloudflare just now: try again shortly", retryAfterS: OUTAGE_RETRY_S };
const busy = (retryAfterS: number): TurnstileVerdict => ({ ok: false, status: 503, why: "too many site sessions are being set up right now: try again shortly", retryAfterS });

/** An answer's body as text, refusing more than `max` bytes whatever Content-Length says. */
async function cappedText(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`siteverify's answer is ${declared} bytes, more than ${max}`);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`siteverify's answer is more than ${max} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Cloudflare Turnstile's siteverify, asked once per token, within a cap for the whole box. */
export class Turnstile {
  readonly #o: TurnstileOptions;
  readonly #isHost: (h: string | null | undefined) => boolean;
  readonly #now: () => number;
  readonly #window: WindowLimiter;
  readonly #free: WindowLimiter;
  readonly #maxInFlight: number;
  #inFlight = 0;
  #warnedAt = Number.NEGATIVE_INFINITY;

  constructor(o: TurnstileOptions) {
    this.#o = o;
    this.#isHost = hostMatcher(o.hosts);
    this.#now = o.now ?? Date.now;
    this.#maxInFlight = o.maxInFlight ?? SITE_DEFAULTS.verifyInFlight;
    this.#window = new WindowLimiter({ windowMs: o.windowMs ?? 60_000, max: o.perWindow ?? SITE_DEFAULTS.sessionsGlobal, now: this.#now });
    this.#free = new WindowLimiter({ windowMs: o.windowMs ?? 60_000, max: o.freePerIp ?? SITE_DEFAULTS.verifyFreePerIp, now: this.#now });
  }

  /** Checks under way now. */
  get inFlight(): number {
    return this.#inFlight;
  }

  #warn(msg: string, fields: Record<string, string | number>, level: "warn" | "error" = "warn") {
    const now = this.#now();
    if (now - this.#warnedAt < WARN_EVERY_MS) return;
    this.#warnedAt = now;
    this.#o.log[level](msg, fields);
  }

  /**
   * Checks a page's Turnstile token for a caller at `ip`. Never throws. Past the box's caps, Cloudflare is not asked:
   * each IP key's first few checks in a window are its own, and only those beyond them draw on the box-wide window.
   */
  async verify(token: string, ip: string): Promise<TurnstileVerdict> {
    if (this.#inFlight >= this.#maxInFlight) return busy(BUSY_RETRY_S);
    const slot = this.#free.take(ipKey(ip)).ok ? { ok: true as const } : this.#window.take("all");
    if (!slot.ok) {
      this.#warn("turnstile: the box's limit on site checks per window is reached (API_SESSION_GLOBAL_LIMIT)", { retry_after_s: slot.retryAfterS });
      return busy(slot.retryAfterS);
    }
    this.#inFlight++;
    try {
      return await this.#ask(token, ip);
    } finally {
      this.#inFlight--;
    }
  }

  async #ask(token: string, ip: string): Promise<TurnstileVerdict> {
    const form = new URLSearchParams({ secret: this.#o.secret.reveal(), response: token });
    if (ip && ip !== "unknown") form.set("remoteip", ip);
    let answer: { success?: unknown; hostname?: unknown; "error-codes"?: unknown };
    try {
      const f = this.#o.fetch ?? (globalThis.fetch as FetchLike);
      const res = await f(this.#o.url ?? SITEVERIFY_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        // siteverify answers where it is asked: a redirect would carry the secret elsewhere
        redirect: "error",
        signal: AbortSignal.timeout(this.#o.timeoutMs ?? 5_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        this.#warn("turnstile: siteverify answered an error", { status: res.status });
        return OUTAGE;
      }
      answer = JSON.parse(await cappedText(res, SITEVERIFY_MAX_BYTES)) as typeof answer;
      if (!answer || typeof answer !== "object") throw new Error("siteverify's answer is not an object");
    } catch (err) {
      this.#warn("turnstile: siteverify could not be asked", { err: errorMessage(err) });
      return OUTAGE;
    }
    const codes = Array.isArray(answer["error-codes"]) ? answer["error-codes"].filter((c): c is string => typeof c === "string") : [];
    if (answer.success !== true) {
      if (codes.some((c) => c === "missing-input-secret" || c === "invalid-input-secret")) {
        this.#warn("turnstile: Cloudflare refused TURNSTILE_SECRET_KEY: no site session can be made until it is fixed", { codes: codes.join(",") }, "error");
        return { ok: false, status: 503, why: SESSIONS_OFF, retryAfterS: OFF_RETRY_S };
      }
      if (codes.includes("internal-error")) return OUTAGE;
      return { ok: false, status: 403, why: "the site check failed, expired or was used already: run it again" };
    }
    const hostname = typeof answer.hostname === "string" ? answer.hostname : null;
    if (!hostname || !this.#isHost(hostname)) return { ok: false, status: 403, why: "the site check was passed on another site" };
    return { ok: true, hostname };
  }
}

export interface SessionRoutesOptions {
  /** Either null: site sessions are off (no TURNSTILE_SECRET_KEY). */
  tokens: SiteTokens | null;
  turnstile: Turnstile | null;
  /** Calls per window a token gets, reported in the answer. */
  limit: number;
  windowMs: number;
}

/** POST /api/session: a Turnstile token in, a site token out. */
export function sessionRoutes(router: Router, o: SessionRoutesOptions): void {
  router.post(
    "/api/session",
    async (req, ctx) => {
      if (!o.tokens || !o.turnstile) throw new HttpError(503, SESSIONS_OFF, { "retry-after": String(OFF_RETRY_S) });
      let body: unknown;
      try {
        body = JSON.parse(await readText(req, 4 * 1024));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, "the body must be JSON: { turnstile }");
      }
      const parsed = SiteSessionRequest.safeParse(body);
      if (!parsed.success) throw new HttpError(400, "turnstile: the token Turnstile's widget gave the page (1 to 2,048 characters)");
      const verdict = await o.turnstile.verify(parsed.data.turnstile, ctx.ip);
      if (!verdict.ok) throw new HttpError(verdict.status, verdict.why, verdict.retryAfterS ? { "retry-after": String(verdict.retryAfterS) } : {});
      const { token, expiresAt } = o.tokens.mint(ctx.ip);
      return json({ token, expires_at: expiresAt, ttl_s: o.tokens.ttlS, limit: o.limit, window_s: Math.round(o.windowMs / 1000) } satisfies SiteSession);
    },
    { description: "A site token for sagitta.broker's own pages, for a Turnstile token" },
  );
}

export interface SiteSessions {
  tokens: SiteTokens | null;
  turnstile: Turnstile | null;
}

/**
 * The box's site sessions: both on with TURNSTILE_SECRET_KEY and a sound stored secret, else both off, with one warning
 * (no secret configured) or an error (a stored secret that is not 32 bytes of hex: never signed with).
 */
export function siteSessions(o: { config: BoxConfig; db: Database; log: Logger; fetch?: FetchLike; now?: () => number }): SiteSessions {
  const { config, log } = o;
  if (!config.turnstile) {
    log.warn("site sessions are off: TURNSTILE_SECRET_KEY is unset, so /api/session answers 503 and the site's own pages get the limit for callers without a key");
    return { tokens: null, turnstile: null };
  }
  let tokens: SiteTokens;
  try {
    tokens = new SiteTokens({ db: o.db, network: config.network, ...(o.now ? { now: o.now } : {}) });
  } catch (err) {
    if (!(err instanceof SiteSecretError)) throw err;
    log.error(`site sessions are off: ${err.message}`);
    return { tokens: null, turnstile: null };
  }
  const { limits } = config;
  const turnstile = new Turnstile({
    secret: config.turnstile.secret,
    hosts: limits.siteHosts,
    log,
    perWindow: limits.sessionGlobal,
    windowMs: limits.windowMs,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.now ? { now: o.now } : {}),
  });
  return { tokens, turnstile };
}
