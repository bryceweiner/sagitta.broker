// Site sessions (src/api/session.ts): site tokens minted and checked (expiry, the caller's IP, the network, tampering
// and forgery), the secret kept in the box database, POST /api/session against a fake siteverify (success, a failed
// check, another site's hostname, a refused secret, an outage, a timeout), its own per-IP budget, and no secret in a
// log. Nothing reaches Cloudflare.

import { describe, expect, test } from "bun:test";
import { RateLimited, SiteSession } from "@sagitta/api-types";
import { BUSY_RETRY_S, hostMatcher, SiteSecretError, siteSessions, SiteTokens, SITEVERIFY_MAX_BYTES, Turnstile } from "../src/api/session";
import { DEFAULT_SITE_HOSTS, loadConfig } from "../src/config";
import { BOX_MIGRATIONS } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { createLogger } from "../src/log";
import { Secret } from "../src/secret";
import { captureLog } from "./fakes";
import { harness, T0, TURNSTILE_SECRET } from "./limits";

const IP = "203.0.113.1";

function db() {
  const d = openDatabase(":memory:");
  migrate(d, "box", BOX_MIGRATIONS);
  return d;
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const unb64 = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;

describe("site tokens", () => {
  test("mint: v1.<payload>.<mac>, carrying a random id, the caller's IP key, the network and a 30-minute expiry", () => {
    let now = T0;
    const t = new SiteTokens({ db: db(), network: "mainnet", now: () => now });
    const a = t.mint(IP);
    const [v, payload, mac] = a.token.split(".");
    expect(v).toBe("v1");
    expect(unb64(payload!)).toEqual({ id: a.id, ip: IP, net: "mainnet", exp: T0 / 1000 + 1_800 });
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Buffer.from(mac!, "base64url").length).toBe(32);
    expect(a.expiresAt).toBe(T0 / 1000 + 1_800);
    expect(a.token.length).toBeLessThan(200);
    expect(t.mint(IP).id).not.toBe(a.id);
    expect(t.verify(a.token, IP)).toEqual({ ok: true, id: a.id, expiresAt: a.expiresAt });
    // an IPv6 caller is keyed by its /48
    expect(unb64(t.mint("2001:db8:1:2::a").token.split(".")[1]!).ip).toBe("2001:db8:1::/48");
    now += 1_799_999;
    expect(t.verify(a.token, IP).ok).toBe(true);
    now += 1;
    expect(t.verify(a.token, IP)).toEqual({ ok: false, why: "expired" });
  });

  test("refused: another IP, another network, a changed payload, a forged or truncated MAC, junk", () => {
    const d = db();
    const t = new SiteTokens({ db: d, network: "mainnet", now: () => T0 });
    const { token } = t.mint(IP);
    const [, payload, mac] = token.split(".") as [string, string, string];
    expect(t.verify(token, "203.0.113.2")).toEqual({ ok: false, why: "address" });
    // the same secret, the other network: the MAC is good, the network is not
    const testnet = new SiteTokens({ db: d, network: "testnet", now: () => T0 });
    expect(testnet.verify(token, IP)).toEqual({ ok: false, why: "network" });
    // another IP written into the payload, the old MAC kept
    const moved = b64({ ...unb64(payload), ip: "198.51.100.9" });
    expect(t.verify(`v1.${moved}.${mac}`, "198.51.100.9")).toEqual({ ok: false, why: "signature" });
    // a later expiry
    const stretched = b64({ ...unb64(payload), exp: (unb64(payload).exp as number) + 86_400 });
    expect(t.verify(`v1.${stretched}.${mac}`, IP)).toEqual({ ok: false, why: "signature" });
    // a MAC made under another secret: another box's token
    const other = new SiteTokens({ db: db(), network: "mainnet", now: () => T0 }).mint(IP).token;
    expect(t.verify(other, IP)).toEqual({ ok: false, why: "signature" });
    expect(t.verify(`v1.${payload}.${mac.slice(0, -4)}`, IP)).toEqual({ ok: false, why: "signature" });
    expect(t.verify(`v1.${payload}.${"A".repeat(43)}`, IP)).toEqual({ ok: false, why: "signature" });
    for (const junk of ["", "v1", `v2.${payload}.${mac}`, `v1.${payload}`, `v1.${payload}.${mac}.x`, `v1.${payload}.m+c`, `v1..${mac}`, `v1.${payload}.${mac}${"A".repeat(600)}`]) {
      expect(t.verify(junk, IP).ok, junk.slice(0, 40)).toBe(false);
    }
  });

  test("the secret is made once and kept in the database: a restart keeps tokens good; it is never printed", () => {
    const d = db();
    const token = new SiteTokens({ db: d, network: "mainnet", now: () => T0 }).mint(IP).token;
    const again = new SiteTokens({ db: d, network: "mainnet", now: () => T0 });
    expect(again.verify(token, IP).ok).toBe(true);
    const row = d.query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'site_tokens.secret'").get();
    expect(row?.value).toMatch(/^[0-9a-f]{64}$/);
    // it is not the key challenges' secret
    expect(d.query<{ n: number }, []>("SELECT count(*) AS n FROM kv WHERE key = 'api_keys.challenge_secret'").get()?.n).toBe(0);
    expect(JSON.stringify(again)).not.toContain(row!.value);
    expect(Bun.inspect(again)).not.toContain(row!.value);
  });

  test("one spelling per MAC: the three other last characters that decode to the same bytes are refused", () => {
    const t = new SiteTokens({ db: db(), network: "mainnet", now: () => T0 });
    const { token } = t.mint(IP);
    const [, payload, mac] = token.split(".") as [string, string, string];
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = ALPHABET.indexOf(mac.at(-1)!);
    // 32 bytes in 43 characters: the last one's low 2 bits are spare
    const others = [1, 2, 3].map((x) => `${mac.slice(0, -1)}${ALPHABET[last ^ x]}`);
    for (const other of others) {
      expect(Buffer.from(other, "base64url").equals(Buffer.from(mac, "base64url"))).toBe(true);
      expect(t.verify(`v1.${payload}.${other}`, IP)).toEqual({ ok: false, why: "malformed" });
    }
    expect(t.verify(token, IP).ok).toBe(true);
  });

  test("a stored secret that is not 32 bytes of hex is never signed with: sessions stay off, with an error log", () => {
    for (const bad of ["", "abc", "z".repeat(64), "A".repeat(64), "0".repeat(63), "0".repeat(65)]) {
      const d = db();
      d.query("INSERT INTO kv (key, value, updated_at) VALUES ('site_tokens.secret', ?, 0)").run(bad);
      expect(() => new SiteTokens({ db: d, network: "mainnet" }), JSON.stringify(bad)).toThrow(SiteSecretError);
      const cap = captureLog();
      const config = loadConfig({ TURNSTILE_SECRET_KEY: "0x4AAAAAAA-secret-check-test" });
      const out = siteSessions({ config, db: d, log: createLogger({ sink: cap.sink, journald: false }) });
      expect(out).toEqual({ tokens: null, turnstile: null });
      expect(cap.lines.join("\n")).toContain("site sessions are off: kv site_tokens.secret is not 32 bytes of hex");
    }
    // a sound one, and no configuration at all
    const good = siteSessions({ config: loadConfig({ TURNSTILE_SECRET_KEY: "0x4AAAAAAA-secret-check-test" }), db: db(), log: createLogger({ sink: () => {}, journald: false }) });
    expect(good.tokens).toBeInstanceOf(SiteTokens);
    expect(good.turnstile).toBeInstanceOf(Turnstile);
    const cap = captureLog();
    expect(siteSessions({ config: loadConfig({}), db: db(), log: createLogger({ sink: cap.sink, journald: false }) })).toEqual({ tokens: null, turnstile: null });
    expect(cap.lines.join("\n")).toContain("site sessions are off: TURNSTILE_SECRET_KEY is unset");
  });

  test("hosts: exact names, and one label under a wildcard; nothing else", () => {
    const prod = hostMatcher(DEFAULT_SITE_HOSTS.mainnet);
    expect(prod("sagitta.broker")).toBe(true);
    expect(prod("www.sagitta.broker")).toBe(true);
    expect(prod("SAGITTA.BROKER")).toBe(true);
    for (const h of ["sagitta.broker.evil.test", "evil.sagitta.broker", "staging.sagitta.broker", "example.com", "", null, undefined]) expect(prod(h), String(h)).toBe(false);
    const staging = hostMatcher(DEFAULT_SITE_HOSTS.testnet);
    expect(staging("staging.sagitta.broker")).toBe(true);
    expect(staging("3f2a9c1b.sagitta-ely.pages.dev")).toBe(true);
    for (const h of ["sagitta-ely.pages.dev", "a.b.sagitta-ely.pages.dev", "evilsagitta-ely.pages.dev", "sagitta.broker"]) expect(staging(h), h).toBe(false);
  });
});

describe("POST /api/session", () => {
  test("a passed check on the site's host: a site token, its expiry, its budget; siteverify asked once with the secret and the caller's IP", async () => {
    const h = harness();
    const r = await h.session("203.0.113.44", "0.turnstile-token");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const s = SiteSession.parse(r.body);
    expect(s).toMatchObject({ expires_at: T0 / 1000 + 1_800, ttl_s: 1_800, limit: 5, window_s: 60 });
    expect(h.sites!.verify(s.token, "203.0.113.44").ok).toBe(true);
    expect(h.verifyCalls).toEqual([{ secret: TURNSTILE_SECRET, response: "0.turnstile-token", remoteip: "203.0.113.44" }]);
    // the session endpoint's own budget, on its answer
    expect(r.headers.get("ratelimit-limit")).toBe("3");
    expect(r.headers.get("ratelimit-remaining")).toBe("2");
  });

  test("the check failed, expired or was used already: 403, and no token", async () => {
    for (const codes of [["timeout-or-duplicate"], ["invalid-input-response"], ["bad-request"], []]) {
      const h = harness({ siteverify: () => ({ success: false, "error-codes": codes }) });
      const r = await h.session();
      expect(r.status, codes.join()).toBe(403);
      expect(r.body.error).toBe("the site check failed, expired or was used already: run it again");
      expect(r.body.token).toBeUndefined();
    }
  });

  test("passed on another site, or with no hostname: 403", async () => {
    for (const hostname of ["example.com", "sagitta.broker.evil.test", "staging.sagitta.broker", undefined]) {
      const h = harness({ siteverify: () => ({ success: true, hostname, "error-codes": [] }) });
      const r = await h.session();
      expect(r.status, String(hostname)).toBe(403);
      expect(r.body.error).toBe("the site check was passed on another site");
    }
  });

  test("staging takes its own host and its preview deployments, not production's", async () => {
    const ok = harness({ network: "testnet", siteverify: () => ({ success: true, hostname: "3f2a9c1b.sagitta-ely.pages.dev" }) });
    const r = await ok.session();
    expect(r.status).toBe(200);
    expect(unb64((r.body.token as string).split(".")[1]!).net).toBe("testnet");
    const prod = harness({ network: "testnet", siteverify: () => ({ success: true, hostname: "sagitta.broker" }) });
    expect((await prod.session()).status).toBe(403);
  });

  test("Cloudflare unreachable, failing, slow or refusing our secret: 503 with Retry-After, never a token", async () => {
    const cases: [string, Parameters<typeof harness>[0], string][] = [
      ["a network failure", { siteverify: () => Promise.reject(new TypeError("fetch failed")) }, "30"],
      ["a 500", { siteverify: () => new Response("oops", { status: 500 }) }, "30"],
      ["not JSON", { siteverify: () => new Response("<html>", { status: 200 }) }, "30"],
      ["its internal error", { siteverify: () => ({ success: false, "error-codes": ["internal-error"] }) }, "30"],
      ["a timeout", { timeoutMs: 50, siteverify: () => new Promise(() => {}) }, "30"],
      ["our secret refused", { siteverify: () => ({ success: false, "error-codes": ["invalid-input-secret"] }) }, "600"],
    ];
    for (const [name, o, retry] of cases) {
      const h = harness(o);
      const started = Date.now();
      const r = await h.session();
      expect(r.status, name).toBe(503);
      expect(r.headers.get("retry-after"), name).toBe(retry);
      expect(r.body.token, name).toBeUndefined();
      expect(Date.now() - started, name).toBeLessThan(2_000);
    }
  });

  test("a body that is not { turnstile }: 400, and Cloudflare is never asked", async () => {
    const h = harness({ session: 10 });
    for (const body of [{}, { turnstile: "" }, { turnstile: 5 }, { turnstile: "x".repeat(2_049) }]) {
      expect((await h.call("/api/session", { body })).status, JSON.stringify(body).slice(0, 30)).toBe(400);
    }
    const raw = await h.router.handle(new Request("http://box/api/session", { method: "POST", headers: { origin: "https://sagitta.broker", "content-type": "application/json" }, body: "not json" }), "203.0.113.9");
    expect(raw.status).toBe(400);
    expect(h.verifyCalls).toEqual([]);
  });

  test("its own per-IP budget: shared-address visitors each get a token, nobody floods siteverify; failures count too", async () => {
    const h = harness({ siteverify: (f) => (f.response === "bad" ? { success: false, "error-codes": ["invalid-input-response"] } : { success: true, hostname: "sagitta.broker" }) });
    expect((await h.session(IP, "bad")).status).toBe(403);
    expect((await h.session()).status).toBe(200);
    expect((await h.session()).status).toBe(200);
    const over = await h.session();
    expect(over.status).toBe(429);
    const body = RateLimited.parse(over.body);
    expect(body).toMatchObject({ limit: 3, window_s: 60, retry_after_s: 60 });
    expect(body.tier).toBeUndefined();
    expect(body.error).toContain("new site sessions");
    expect(h.verifyCalls.length).toBe(3);
    // the external and site budgets are untouched by it
    expect((await h.call("/api/markets")).headers.get("ratelimit-remaining")).toBe("1");
    // another address has its own; a key changes nothing
    expect((await h.session("198.51.100.3")).status).toBe(200);
    expect((await h.call("/api/session", { ip: IP, bearer: "sk_sag_bad", body: { turnstile: "t" } })).status).toBe(429);
    h.advance(60_000);
    expect((await h.session()).status).toBe(200);
  });

  test("only POST", async () => {
    const h = harness();
    expect((await h.call("/api/session")).status).toBe(405);
  });
});

describe("pages on other sites", () => {
  const post = (h: ReturnType<typeof harness>, headers: Record<string, string>, ip = IP) =>
    h.router.handle(new Request("http://box/api/session", { method: "POST", headers, body: JSON.stringify({ turnstile: "t" }) }), ip);

  test("a POST from another site's page, or without a JSON body, is refused uncounted: no siteverify, no budget spent", async () => {
    const h = harness();
    const refused: [string, Record<string, string>][] = [
      ["a text/plain POST from evil.example (no preflight needed)", { origin: "https://evil.example", "content-type": "text/plain" }],
      ["JSON from evil.example", { origin: "https://evil.example", "content-type": "application/json" }],
      ["an opaque origin", { origin: "null", "content-type": "application/json" }],
      ["the site over plain http", { origin: "http://sagitta.broker", "content-type": "application/json" }],
      ["the site on another port", { origin: "https://sagitta.broker:8443", "content-type": "application/json" }],
      ["a lookalike host", { origin: "https://sagitta.broker.evil.example", "content-type": "application/json" }],
      ["staging's host on production", { origin: "https://staging.sagitta.broker", "content-type": "application/json" }],
      ["localhost on a box that is not local", { origin: "http://localhost:5173", "content-type": "application/json" }],
      ["the site's own page, as a form", { origin: "https://sagitta.broker", "content-type": "application/x-www-form-urlencoded" }],
      ["the site's own page, as text", { origin: "https://www.sagitta.broker", "content-type": "text/plain;charset=UTF-8" }],
      ["no Origin, no content type", {}],
    ];
    for (const [name, headers] of refused) {
      for (let i = 0; i < 5; i++) {
        const r = await post(h, headers);
        expect(r.status, name).toBe(403);
        expect(r.headers.get("ratelimit-limit"), name).toBeNull();
        expect(r.headers.get("access-control-allow-origin"), name).toBe("*");
      }
    }
    expect(h.verifyCalls).toEqual([]);
    // the address's whole budget is still there for its real page
    for (let i = 0; i < 3; i++) expect((await post(h, { origin: "https://sagitta.broker", "content-type": "application/json; charset=utf-8" })).status).toBe(200);
    expect((await post(h, { origin: "https://www.sagitta.broker", "content-type": "application/json" })).status).toBe(429);
  });

  test("the site's own origins are let through; a POST without an Origin is refused uncounted", async () => {
    const h = harness({ session: 10 });
    expect((await post(h, { origin: "https://sagitta.broker", "content-type": "application/json" })).status).toBe(200);
    expect((await post(h, { origin: "https://www.sagitta.broker", "content-type": "application/json" })).status).toBe(200);
    for (let i = 0; i < 20; i++) expect((await post(h, { "content-type": "application/json" })).status).toBe(403);
    expect(h.verifyCalls.length).toBe(2);
    expect((await post(h, { origin: "https://sagitta.broker", "content-type": "application/json" })).status).toBe(200);
    const staging = harness({ network: "testnet", siteverify: () => ({ success: true, hostname: "staging.sagitta.broker" }) });
    expect((await post(staging, { origin: "https://staging.sagitta.broker", "content-type": "application/json" })).status).toBe(200);
    expect((await post(staging, { origin: "https://3f2a9c1b.sagitta-ely.pages.dev", "content-type": "application/json" }, "198.51.100.4")).status).toBe(200);
    expect((await post(staging, { origin: "https://sagitta.broker", "content-type": "application/json" }, "198.51.100.5")).status).toBe(403);
  });

  test("a local box also takes a localhost page over http, on any port", async () => {
    const h = harness({ local: true, session: 10 });
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:4174", "http://[::1]:8080", "https://sagitta.broker"]) {
      expect((await post(h, { origin, "content-type": "application/json" })).status, origin).toBe(200);
    }
    expect((await post(h, { origin: "http://evil.example", "content-type": "application/json" })).status).toBe(403);
  });

  test("other methods are answered 405 and spend nothing", async () => {
    const h = harness();
    for (let i = 0; i < 10; i++) expect((await h.call("/api/session", { origin: "https://evil.example" })).status).toBe(405);
    expect((await h.call("/api/session")).status).toBe(405);
    for (let i = 0; i < 3; i++) expect((await h.session()).status).toBe(200);
  });
});

describe("caps for the whole box", () => {
  test("at most so many checks at once: past it 503 with Retry-After, and Cloudflare is not asked", async () => {
    const waiting: (() => void)[] = [];
    const h = harness({ maxInFlight: 2, session: 10, siteverify: () => new Promise((resolve) => waiting.push(() => resolve({ success: true, hostname: "sagitta.broker" }))) });
    const a = h.session("198.51.100.1");
    const b = h.session("198.51.100.2");
    await Bun.sleep(5);
    const c = await h.session("198.51.100.3");
    expect(c.status).toBe(503);
    expect(c.headers.get("retry-after")).toBe(String(BUSY_RETRY_S));
    expect(c.body.error).toBe("too many site sessions are being set up right now: try again shortly");
    expect(h.verifyCalls.length).toBe(2);
    for (const go of waiting) go();
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(200);
    // room again
    const d = h.session("198.51.100.3");
    await Bun.sleep(5);
    waiting.at(-1)!();
    expect((await d).status).toBe(200);
  });

  test("at most API_SESSION_GLOBAL_LIMIT checks a window beyond each IP's own first few: past it 503 until the window ends", async () => {
    const h = harness({ sessionGlobal: 3, session: 10 });
    // one busy address: its own two, then the box's three
    for (let i = 0; i < 5; i++) expect((await h.session("198.51.100.1")).status).toBe(200);
    h.advance(20_000);
    const over = await h.session("198.51.100.1");
    expect(over.status).toBe(503);
    expect(over.headers.get("retry-after")).toBe("40");
    expect(h.verifyCalls.length).toBe(5);
    // everyone else still has their own first checks
    expect((await h.session("198.51.100.4")).status).toBe(200);
    expect((await h.session("198.51.100.4")).status).toBe(200);
    expect((await h.session("198.51.100.4")).status).toBe(503);
    h.advance(40_000);
    expect((await h.session("198.51.100.1")).status).toBe(200);
  });

  test("the session budget and the site tier count an IPv6 caller by its /48", async () => {
    const h = harness();
    for (const ip of ["2001:db8:1:1::1", "2001:db8:1:2::1", "2001:db8:1:ffff::9"]) expect((await h.session(ip)).status, ip).toBe(200);
    const over = await h.session("2001:db8:1:4::1");
    expect(over.status).toBe(429);
    expect((await h.session("2001:db8:2::1")).status).toBe(200);
    // a token is good across its /48, and not in the next /48
    const t = await h.siteToken("2001:db8:9:1::1");
    expect((await h.call("/api/markets", { site: t, ip: "2001:db8:9:2::2" })).headers.get("ratelimit-limit")).toBe("5");
    expect((await h.call("/api/markets", { site: t, ip: "2001:db8:a:1::2" })).headers.get("x-sagitta-site")).toBe("refresh");
  });
});

describe("siteverify over a real socket (a local stand-in, never Cloudflare)", () => {
  let server: ReturnType<typeof Bun.serve>;
  const big = JSON.stringify({ success: true, hostname: "sagitta.broker", pad: "x".repeat(SITEVERIFY_MAX_BYTES) });
  const seen: string[] = [];
  const start = () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        seen.push(path);
        if (path === "/redirect") return new Response(null, { status: 302, headers: { location: "/ok" } });
        if (path === "/ok") return Response.json({ success: true, hostname: "sagitta.broker" });
        if (path === "/big") return new Response(big, { headers: { "content-type": "application/json" } });
        if (path === "/stream") {
          // no Content-Length: the cap must hold while the body streams in
          const chunk = new TextEncoder().encode("x".repeat(4096));
          let sent = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(c) {
              if (sent === 0) c.enqueue(new TextEncoder().encode('{"success":true,"hostname":"sagitta.broker","pad":"'));
              if (sent++ > 64) c.close();
              else c.enqueue(chunk);
            },
          });
          return new Response(body, { headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    return `http://127.0.0.1:${server.port}`;
  };
  const verifier = (url: string) => new Turnstile({ secret: new Secret("0x4AAAAAAA-socket-test-secret"), hosts: ["sagitta.broker"], log: createLogger({ sink: () => {}, journald: false }), url });

  test("a redirect is never followed (it would carry the secret elsewhere); an answer over 16 KiB is never parsed", async () => {
    const base = start();
    try {
      expect(await verifier(`${base}/ok`).verify("t", IP)).toEqual({ ok: true, hostname: "sagitta.broker" });
      seen.length = 0;
      const redirected = await verifier(`${base}/redirect`).verify("t", IP);
      expect(redirected).toMatchObject({ ok: false, status: 503 });
      expect(seen).toEqual(["/redirect"]);
      expect(await verifier(`${base}/big`).verify("t", IP)).toMatchObject({ ok: false, status: 503 });
      expect(await verifier(`${base}/stream`).verify("t", IP)).toMatchObject({ ok: false, status: 503 });
    } finally {
      server.stop(true);
    }
  });

  test("the request asks fetch not to follow redirects", async () => {
    let redirect: RequestInit["redirect"];
    const t = new Turnstile({
      secret: new Secret("0x4AAAAAAA-socket-test-secret"),
      hosts: ["sagitta.broker"],
      log: createLogger({ sink: () => {}, journald: false }),
      fetch: async (_url, init) => {
        redirect = init.redirect;
        return Response.json({ success: true, hostname: "sagitta.broker" });
      },
    });
    expect((await t.verify("t", IP)).ok).toBe(true);
    expect(redirect).toBe("error");
  });
});

describe("no secret in a log", () => {
  test("siteverify's failures are logged scrubbed, and at most once a minute", async () => {
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: false });
    const secret = "0x4AAAAAAA-log-test-secret-value";
    let now = T0;
    const t = new Turnstile({
      secret: new Secret(secret),
      hosts: ["sagitta.broker"],
      log,
      now: () => now,
      fetch: (url, init) => Promise.reject(new Error(`request to ${url} with ${String(init.body)} failed`)),
    });
    expect((await t.verify("tok", IP)).ok).toBe(false);
    expect((await t.verify("tok", IP)).ok).toBe(false);
    expect(cap.lines.length).toBe(1);
    now += 60_000;
    await t.verify("tok", IP);
    expect(cap.lines.length).toBe(2);
    for (const line of cap.lines) expect(line).not.toContain(secret);
    expect(cap.lines[0]).toContain("siteverify could not be asked");
  });
});
