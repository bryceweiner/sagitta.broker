// A router with the front gate, the key routes and the session route on a database of their own and a clock the test
// moves, for gate.test.ts, keys.test.ts and session.test.ts. Nothing listens on a port, and Cloudflare's siteverify is
// a fake: no test reaches the network.

import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { Gate } from "../src/api/gate";
import { HttpError, json } from "../src/api/http";
import { ApiKeys, keyRoutes } from "../src/api/keys";
import { Router } from "../src/api/router";
import { type FetchLike, sessionRoutes, SiteTokens, Turnstile } from "../src/api/session";
import { DEFAULT_SITE_HOSTS, type LimitsConfig, type Network } from "../src/config";
import { BOX_MIGRATIONS } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { silentLogger } from "../src/log";
import { Secret } from "../src/secret";

export const T0 = 1_793_793_600_000; // 2026-11-04 12:00 UTC

export interface CallInit {
  method?: string;
  ip?: string;
  /** Sent as Origin. A POST to /api/session sends the site's own unless given; null sends none. */
  origin?: string | null;
  /** Sent as Authorization: Bearer <key>. */
  bearer?: string;
  /** Sent as Authorization as it is. */
  authorization?: string;
  xApiKey?: string;
  /** Sent as X-Sagitta-Site. */
  site?: string;
  body?: unknown;
}

/** What the fake siteverify was asked: the form fields, with the secret. */
export type SiteverifyCall = Record<string, string>;
/** The fake siteverify's answer to one call: a JSON body (200), a Response, or a throw (a network failure). */
export type Siteverify = (form: SiteverifyCall) => unknown;

export const TURNSTILE_SECRET = "0x4AAAAAAA-test-secret-not-real";

export interface HarnessOptions extends Partial<LimitsConfig> {
  network?: Network;
  dbPath?: string;
  /** false: site sessions off (no TURNSTILE_SECRET_KEY). */
  sessions?: boolean;
  /** The fake siteverify. Default: success, on the network's first site host. */
  siteverify?: Siteverify;
  /** Siteverify's deadline, ms. */
  timeoutMs?: number;
  /** Siteverify calls at once. */
  maxInFlight?: number;
  /** A local box (config.ts `local`). */
  local?: boolean;
}

export function harness(o: HarnessOptions = {}) {
  let now = T0;
  const clock = () => now;
  const { network: net, dbPath, sessions = true, siteverify, timeoutMs, maxInFlight, local = false, ...over } = o;
  const network = net ?? "mainnet";
  const db = openDatabase(dbPath ?? ":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const limits: LimitsConfig = {
    windowMs: 60_000,
    site: 5,
    siteIp: 8,
    session: 3,
    sessionGlobal: 100,
    cardMiss: 4,
    key: 3,
    external: 2,
    siteHosts: DEFAULT_SITE_HOSTS[network],
    issuePerIp: 3,
    issuePerAddress: 3,
    domain: network === "mainnet" ? "api.sagitta.broker" : "api-staging.sagitta.broker",
    ...over,
  };
  const keys = new ApiKeys({ db, chainId: 4663, domain: limits.domain, issuePerAddress: limits.issuePerAddress, issuePerIp: limits.issuePerIp, keyLimit: limits.key, windowMs: limits.windowMs, now: clock });
  const verifyCalls: SiteverifyCall[] = [];
  const answer: Siteverify = siteverify ?? (() => ({ success: true, hostname: limits.siteHosts[0]!.replace("*.", "x1."), challenge_ts: new Date(clock()).toISOString(), "error-codes": [] }));
  const fakeFetch: FetchLike = async (url, init) => {
    if (url !== "https://challenges.cloudflare.com/turnstile/v0/siteverify") throw new Error(`unexpected fetch ${url}`);
    const form = Object.fromEntries(new URLSearchParams(String(init.body)));
    verifyCalls.push(form);
    // the deadline: a fake that never answers is cut off by the request's signal
    const out = await Promise.race([
      Promise.resolve().then(() => answer(form)),
      new Promise<never>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("The operation timed out.", "TimeoutError")))),
    ]);
    return out instanceof Response ? out : Response.json(out);
  };
  const sites = sessions ? new SiteTokens({ db, network, now: clock }) : null;
  const turnstile = sessions
    ? new Turnstile({
        secret: new Secret(TURNSTILE_SECRET),
        hosts: limits.siteHosts,
        log: silentLogger,
        fetch: fakeFetch,
        now: clock,
        perWindow: limits.sessionGlobal,
        windowMs: limits.windowMs,
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(maxInFlight ? { maxInFlight } : {}),
      })
    : null;
  const gate = new Gate({ limits, keys, sites, local, now: clock });
  const router = new Router(silentLogger, { gate });
  const served: string[] = [];
  router.get("/health", () => json({ ok: true }));
  router.get("/api", (_r, ctx) => json({ spec: ctx.url.searchParams.has("spec") }));
  // a per-caller answer (no-store), as a wallet's book: it carries the gate's RateLimit headers
  router.get("/api/markets", (_r, ctx) => {
    served.push(`markets ${ctx.tier ?? "-"}`);
    return json({ markets: [] });
  });
  // a public answer the edge may keep: it never carries them
  router.get("/api/cached", () => json({ cached: true }, { cache: "public, max-age=5, s-maxage=10" }));
  router.post("/api/arena", (_r, ctx) => {
    served.push(`arena ${ctx.tier ?? "-"}`);
    return json({ tx: null });
  });
  // a route with a budget of its own (search, the arena's chain reads)
  router.get("/api/search", () => {
    throw new HttpError(429, "slow down", { "retry-after": "7" });
  });
  keyRoutes(router, { keys });
  sessionRoutes(router, { tokens: sites, turnstile, limit: limits.site, windowMs: limits.windowMs });

  const call = async (path: string, i: CallInit = {}) => {
    const headers: Record<string, string> = {};
    const method = i.method ?? (i.body !== undefined ? "POST" : "GET");
    const origin = i.origin === undefined && path === "/api/session" && method === "POST" ? `https://${DEFAULT_SITE_HOSTS[network][0]!}` : i.origin;
    if (origin) headers.origin = origin;
    if (i.site) headers["x-sagitta-site"] = i.site;
    if (i.bearer) headers.authorization = `Bearer ${i.bearer}`;
    if (i.authorization) headers.authorization = i.authorization;
    if (i.xApiKey) headers["x-api-key"] = i.xApiKey;
    if (i.body !== undefined) headers["content-type"] = "application/json";
    const req = new Request(`http://box${path}`, { method, headers, ...(i.body !== undefined ? { body: JSON.stringify(i.body) } : {}) });
    const res = await router.handle(req, i.ip ?? "203.0.113.1");
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body: body as Record<string, unknown> };
  };

  /** Challenge, sign and send: issues (or revokes) a key for `account`, each step from `ip`. */
  const signed = async (account: PrivateKeyAccount, purpose: "issue" | "revoke" = "issue", ip = "198.51.100.1") => {
    const c = await call(`/api/keys/challenge?address=${account.address}&purpose=${purpose}`, { ip });
    if (c.status !== 200) throw new Error(`challenge: ${c.status} ${JSON.stringify(c.body)}`);
    const message = c.body.message as string;
    return { address: account.address, message, signature: await account.signMessage({ message }) };
  };
  const issue = async (account: PrivateKeyAccount, ip = "198.51.100.1") => call("/api/keys", { ip, body: await signed(account, "issue", ip) });

  /** POST /api/session from `ip` with a (fake) Turnstile token. */
  const session = (ip = "203.0.113.1", turnstileToken = "XXXX.DUMMY.TOKEN.XXXX") => call("/api/session", { ip, body: { turnstile: turnstileToken } });
  /** A site token for `ip`, through the session route. */
  const siteToken = async (ip = "203.0.113.1") => {
    const r = await session(ip);
    if (r.status !== 200) throw new Error(`session: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token as string;
  };

  return { db, keys, gate, sites, router, limits, call, signed, issue, session, siteToken, verifyCalls, served, advance: (ms: number) => void (now += ms), now: clock };
}

export const wallet = () => privateKeyToAccount(generatePrivateKey());
