// The front gate (src/api/gate.ts): each tier's limit and reset, the site tier only for a valid site token (per token,
// under a per-IP ceiling; a forged Origin is external), a bad site token served as external with a refresh hint, the
// exemptions, a 429's headers and body, a bad key refused with a 401 rather than downgraded, the route budgets that
// still apply inside the tiers, and the headers a browser may send and read. No network: the router is called
// directly, and siteverify is a fake (test/limits.ts).

import { describe, expect, test } from "bun:test";
import { EXPOSED_HEADERS, KEYS_DOCS, LIMIT_EXEMPT, RateLimited } from "@sagitta/api-types";
import { presentedKey } from "../src/api/gate";
import { SiteTokens } from "../src/api/session";
import { harness, wallet } from "./limits";

const SITE = "https://sagitta.broker";

describe("external: callers without a key or a site token", () => {
  test("2 calls per minute per IP, then a 429; the window resets", async () => {
    const h = harness();
    const a = await h.call("/api/markets");
    expect(a.status).toBe(200);
    expect(a.headers.get("ratelimit-limit")).toBe("2");
    expect(a.headers.get("ratelimit-remaining")).toBe("1");
    expect(a.headers.get("ratelimit-reset")).toBe("60");
    expect(a.headers.get("ratelimit-policy")).toBe("2;w=60");
    expect(a.headers.get("cache-control")).toBe("no-store");
    h.advance(20_000);
    const b = await h.call("/api/markets");
    expect(b.headers.get("ratelimit-remaining")).toBe("0");
    expect(b.headers.get("ratelimit-reset")).toBe("40");
    const c = await h.call("/api/markets");
    expect(c.status).toBe(429);
    expect(c.headers.get("retry-after")).toBe("40");
    expect(h.served).toEqual(["markets external", "markets external"]);
    // another address has its own budget; one IPv6 /48 is one caller
    expect((await h.call("/api/markets", { ip: "203.0.113.2" })).status).toBe(200);
    expect((await h.call("/api/markets", { ip: "2001:db8:1:2::a" })).status).toBe(200);
    expect((await h.call("/api/markets", { ip: "2001:db8:1:2::b" })).status).toBe(200);
    expect((await h.call("/api/markets", { ip: "2001:db8:1:3:ffff::c" })).status).toBe(429);
    h.advance(40_000);
    const d = await h.call("/api/markets");
    expect(d.status).toBe(200);
    expect(d.headers.get("ratelimit-remaining")).toBe("1");
  });

  test("a 429: Retry-After, RateLimit-*, no-store, CORS, and a short body naming the tier and how to get a key", async () => {
    const h = harness();
    await h.call("/api/markets");
    await h.call("/api/markets");
    const r = await h.call("/api/markets");
    expect(r.status).toBe(429);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("retry-after")).toBe("60");
    expect(r.headers.get("ratelimit-limit")).toBe("2");
    expect(r.headers.get("ratelimit-remaining")).toBe("0");
    expect(r.headers.get("ratelimit-reset")).toBe("60");
    const body = RateLimited.parse(r.body);
    expect(body).toMatchObject({ tier: "external", limit: 2, window_s: 60, retry_after_s: 60, keys: KEYS_DOCS });
    expect(body.error).toContain("2 calls per 60 seconds");
    expect(body.error).toContain("A free key raises that to 3");
    expect(JSON.stringify(r.body).length).toBeLessThan(400);
  });

  test("every request counts, before any handler runs: unknown paths, wrong methods and refused bodies alike", async () => {
    const h = harness();
    expect((await h.call("/nope")).status).toBe(404);
    expect((await h.call("/api/markets", { method: "DELETE" })).status).toBe(405);
    expect((await h.call("/api/markets")).status).toBe(429);
    expect(h.served).toEqual([]);
  });

  test("HEAD counts like GET", async () => {
    const h = harness();
    expect((await h.call("/api/markets", { method: "HEAD" })).status).toBe(200);
    expect((await h.call("/api/markets", { method: "HEAD" })).status).toBe(200);
    expect((await h.call("/api/markets", { method: "HEAD" })).status).toBe(429);
  });
});

describe("site: requests with a site token", () => {
  test("counted per token, with a budget larger than the external one, and still bounded", async () => {
    const h = harness();
    const token = await h.siteToken();
    for (let i = 0; i < 5; i++) {
      const r = await h.call("/api/markets", { site: token });
      expect(r.status).toBe(200);
      expect(r.headers.get("ratelimit-limit")).toBe("5");
      expect(r.headers.get("ratelimit-remaining")).toBe(String(4 - i));
      expect(r.headers.get("x-sagitta-site")).toBeNull();
    }
    const over = await h.call("/api/markets", { site: token });
    expect(over.status).toBe(429);
    expect(RateLimited.parse(over.body)).toMatchObject({ tier: "site", limit: 5, retry_after_s: 60 });
    expect(over.headers.get("retry-after")).toBe("60");
    // the site budget is not the external one: the same IP without a token still has its 2
    expect((await h.call("/api/markets")).status).toBe(200);
    expect(h.served.filter((s) => s === "markets site")).toHaveLength(5);
    h.advance(60_000);
    expect((await h.call("/api/markets", { site: token })).status).toBe(200);
  });

  test("a forged Origin with no token is a caller without a key: 2 a minute", async () => {
    const h = harness();
    for (const origin of [SITE, "https://www.sagitta.broker"]) {
      const r = await h.call("/api/markets", { origin });
      expect(r.status).toBe(200);
      expect(r.headers.get("ratelimit-limit")).toBe("2");
      expect(r.headers.get("x-sagitta-site")).toBeNull();
    }
    const third = await h.call("/api/arena", { origin: SITE, body: { kind: "poke", market: "PONS", payer: "0x0000000000000000000000000000000000000001" } });
    expect(third.status).toBe(429);
    expect(RateLimited.parse(third.body).tier).toBe("external");
    expect(h.served).toEqual(["markets external", "markets external"]);
  });

  test("tokens from one IP share a ceiling: minting more does not multiply the budget", async () => {
    const h = harness(); // 5 per token, 8 per IP across tokens
    const [a, b, c] = [await h.siteToken(), await h.siteToken(), await h.siteToken()];
    for (let i = 0; i < 5; i++) expect((await h.call("/api/markets", { site: a })).status).toBe(200);
    for (let i = 0; i < 3; i++) {
      const r = await h.call("/api/markets", { site: b });
      expect(r.status).toBe(200);
      // Remaining follows whichever budget runs out first: here the IP's
      expect(r.headers.get("ratelimit-remaining")).toBe(String(2 - i));
    }
    const ceiling = await h.call("/api/markets", { site: c });
    expect(ceiling.status).toBe(429);
    expect(RateLimited.parse(ceiling.body)).toMatchObject({ tier: "site", limit: 8 });
    expect(String(ceiling.body.error)).toContain("from one IP address");
    // a refusal spends nothing: token c still has its whole budget once the IP's window resets
    h.advance(60_000);
    expect((await h.call("/api/markets", { site: c })).headers.get("ratelimit-remaining")).toBe("4");
    // another address has a ceiling of its own
    const other = await h.siteToken("198.51.100.20");
    expect((await h.call("/api/markets", { site: other, ip: "198.51.100.20" })).status).toBe(200);
  });

  test("an IPv6 caller's token is good across its /48", async () => {
    const h = harness();
    const token = await h.siteToken("2001:db8:1:2::a");
    expect((await h.call("/api/markets", { site: token, ip: "2001:db8:1:3:ffff::9" })).headers.get("ratelimit-limit")).toBe("5");
    expect((await h.call("/api/markets", { site: token, ip: "2001:db8:2:3::a" })).headers.get("x-sagitta-site")).toBe("refresh");
  });

  test("a token that is not valid: served as external with X-Sagitta-Site: refresh, never kept by the edge, never a 401", async () => {
    const h = harness();
    const token = await h.siteToken();
    const tampered = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
    const a = await h.call("/api/cached", { site: tampered });
    expect(a.status).toBe(200);
    expect(a.headers.get("x-sagitta-site")).toBe("refresh");
    // a public answer, made unshared: the edge would replay the hint to every page
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(a.headers.get("ratelimit-limit")).toBe("2");
    const b = await h.call("/api/markets", { site: "not a token" });
    expect(b.status).toBe(200);
    expect(b.headers.get("x-sagitta-site")).toBe("refresh");
    const c = await h.call("/api/markets", { site: tampered });
    expect(c.status).toBe(429);
    expect(c.headers.get("x-sagitta-site")).toBe("refresh");
    expect(RateLimited.parse(c.body).tier).toBe("external");
    expect(h.served).toEqual(["markets external"]);
    // the browser may read the hint
    expect((a.headers.get("access-control-expose-headers") ?? "").toLowerCase()).toContain("x-sagitta-site");
    // a 404 for an unknown path carries it too
    const d = await h.call("/nope", { site: tampered, ip: "192.0.2.40" });
    expect(d.status).toBe(404);
    expect(d.headers.get("x-sagitta-site")).toBe("refresh");
  });

  test("expired, from another IP, for another network, or forged under another secret: each is external and asks for a new token", async () => {
    const h = harness();
    const token = await h.siteToken("203.0.113.5");
    const tier = async (site: string, ip = "203.0.113.5") => {
      const r = await h.call("/api/markets", { site, ip });
      return `${r.headers.get("ratelimit-limit")} ${r.headers.get("x-sagitta-site") ?? "-"}`;
    };
    expect(await tier(token)).toBe("5 -");
    expect(await tier(token, "203.0.113.6")).toBe("2 refresh");
    // a token minted for testnet under this very secret
    const testnet = new SiteTokens({ db: h.db, network: "testnet", now: h.now }).mint("203.0.113.5").token;
    expect(await tier(testnet, "203.0.113.7")).toBe("2 refresh");
    // a token from another box (its own secret)
    const stranger = harness().sites!.mint("203.0.113.8").token;
    expect(await tier(stranger, "203.0.113.8")).toBe("2 refresh");
    h.advance(30 * 60_000);
    expect(await tier(token, "203.0.113.5")).toBe("2 refresh");
  });

  test("site sessions off: no one is the site, and a token gets no hint (there is no new one to get)", async () => {
    const h = harness({ sessions: false });
    const token = harness().sites!.mint("203.0.113.1").token;
    const r = await h.call("/api/markets", { site: token, origin: SITE });
    expect(r.headers.get("ratelimit-limit")).toBe("2");
    expect(r.headers.get("x-sagitta-site")).toBeNull();
    const s = await h.session();
    expect(s.status).toBe(503);
    expect(s.body.error).toBe("site sessions are off on this server");
    expect(s.headers.get("retry-after")).toBe("600");
    expect(h.verifyCalls).toEqual([]);
  });

  test("a token in the key endpoints' place counts for nothing: they stay per IP", async () => {
    const h = harness();
    const token = await h.siteToken();
    const me = wallet();
    expect((await h.call(`/api/keys/challenge?address=${me.address}`, { site: token })).headers.get("ratelimit-limit")).toBe("2");
    expect((await h.call(`/api/keys/challenge?address=${me.address}`, { site: token })).headers.get("ratelimit-remaining")).toBe("0");
  });
});

describe("key: a valid API key", () => {
  test("its own budget per key, in either header, shared across IPs; the reset", async () => {
    const h = harness();
    const k = (await h.issue(wallet())).body.key as string;
    const a = await h.call("/api/markets", { bearer: k });
    expect(a.status).toBe(200);
    expect(a.headers.get("ratelimit-limit")).toBe("3");
    expect(a.headers.get("ratelimit-remaining")).toBe("2");
    expect((await h.call("/api/markets", { xApiKey: k, ip: "192.0.2.77" })).headers.get("ratelimit-remaining")).toBe("1");
    expect((await h.call("/api/markets", { authorization: k, ip: "192.0.2.78" })).headers.get("ratelimit-remaining")).toBe("0");
    const over = await h.call("/api/markets", { bearer: k, origin: SITE });
    expect(over.status).toBe(429);
    expect(RateLimited.parse(over.body)).toMatchObject({ tier: "key", limit: 3 });
    expect(h.served).toEqual(["markets key", "markets key", "markets key"]);
    // the key's calls never touched the IP's own budget
    expect((await h.call("/api/markets")).headers.get("ratelimit-remaining")).toBe("1");
    h.advance(60_000);
    expect((await h.call("/api/markets", { bearer: k })).status).toBe(200);
  });

  test("an unknown, malformed or revoked key is a 401, never a quiet downgrade, and counts against the IP", async () => {
    const h = harness();
    const me = wallet();
    const k = (await h.issue(me)).body.key as string;
    const unknown = `sk_sag_${"A".repeat(43)}`;
    const r = await h.call("/api/markets", { bearer: unknown });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(String(r.body.error)).toContain("not one this API issued");
    expect(String(r.body.error)).toContain(KEYS_DOCS);
    expect(JSON.stringify(r.body)).not.toContain(unknown);
    const junk = await h.call("/api/markets", { xApiKey: "hunter2" });
    expect(junk.status).toBe(401);
    expect(String(junk.body.error)).toContain("not an API key");
    // both counted against the IP's external budget: a third bad key is simply over it
    expect((await h.call("/api/markets", { bearer: unknown })).status).toBe(429);
    // a revoked key, from a fresh IP
    await h.call("/api/keys", { method: "DELETE", ip: "198.51.100.9", body: await h.signed(me, "revoke", "198.51.100.9") });
    const revoked = await h.call("/api/markets", { bearer: k, ip: "192.0.2.10" });
    expect(revoked.status).toBe(401);
    expect(String(revoked.body.error)).toContain("revoked or replaced");
    expect(h.served).toEqual([]);
  });

  test("a non-Bearer Authorization (a proxy's Basic) is not a key", () => {
    expect(presentedKey(new Request("http://box/", { headers: { authorization: "Basic dXNlcjpwYXNz" } }))).toBeNull();
    expect(presentedKey(new Request("http://box/", { headers: { authorization: "bearer abc" } }))).toBe("abc");
    expect(presentedKey(new Request("http://box/", { headers: { "x-api-key": " sk_sag_x " } }))).toBe("sk_sag_x");
  });
});

describe("exemptions", () => {
  test("/health, the reference, its spec, the link-preview routes and preflights: never counted, never refused", async () => {
    const h = harness();
    await h.call("/api/markets");
    await h.call("/api/markets");
    expect((await h.call("/api/markets")).status).toBe(429);
    for (let i = 0; i < 20; i++) {
      for (const path of ["/health", "/api", "/api?spec=1", "/api/", "/api/og?m=eth-usd", "/api/page?key=eth-usd"]) {
        const r = await h.call(path);
        expect(r.status, path).not.toBe(429);
        expect(r.headers.get("ratelimit-limit"), path).toBeNull();
      }
      expect((await h.call("/api/markets", { method: "OPTIONS" })).status).toBe(204);
      // a key on an exempt path is not read, so a bad one is no 401 there
      expect((await h.call("/health", { bearer: "sk_sag_bad" })).status).toBe(200);
    }
    expect((await h.call("/api?spec=1")).body).toEqual({ spec: true });
    // the routes that do not exist yet answer 404, uncounted
    expect((await h.call("/api/og")).status).toBe(404);
    expect((await h.call("/api/page")).status).toBe(404);
    expect(LIMIT_EXEMPT.length).toBe(4);
  });

  test("but only for reads: a POST to an exempt path counts", async () => {
    const h = harness();
    for (let i = 0; i < 2; i++) expect((await h.call("/api", { method: "POST" })).status).toBe(405);
    expect((await h.call("/api", { method: "POST" })).status).toBe(429);
  });
});

describe("headers and shared caches", () => {
  test("RateLimit headers only on answers no shared cache keeps: the edge must not replay one caller's count", async () => {
    const h = harness();
    const cached = await h.call("/api/cached");
    expect(cached.status).toBe(200);
    expect(cached.headers.get("cache-control")).toBe("public, max-age=5, s-maxage=10");
    for (const name of ["ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "ratelimit-policy"]) expect(cached.headers.get(name), name).toBeNull();
    // it was still counted: one call left, shown on a per-caller answer
    const live = await h.call("/api/markets");
    expect(live.headers.get("cache-control")).toBe("no-store");
    expect(live.headers.get("ratelimit-remaining")).toBe("0");
    // and a refusal (no-store) always carries them
    const over = await h.call("/api/cached");
    expect(over.status).toBe(429);
    expect(over.headers.get("ratelimit-limit")).toBe("2");
    expect(over.headers.get("retry-after")).toBe("60");
  });
});

describe("inside the tiers", () => {
  test("the key endpoints always count against the IP's external budget, whatever the Origin or key", async () => {
    const h = harness();
    const k = (await h.issue(wallet(), "198.51.100.1")).body.key as string;
    const me = wallet();
    expect((await h.call(`/api/keys/challenge?address=${me.address}`, { origin: SITE })).headers.get("ratelimit-limit")).toBe("2");
    expect((await h.call(`/api/keys/challenge?address=${me.address}`, { bearer: k })).headers.get("ratelimit-remaining")).toBe("0");
    const third = await h.call(`/api/keys/challenge?address=${me.address}`, { bearer: k, origin: SITE });
    expect(third.status).toBe(429);
    expect(RateLimited.parse(third.body).tier).toBe("external");
    // a revoked or bogus key does not stop a caller from getting a new one
    expect((await h.call(`/api/keys/challenge?address=${me.address}`, { ip: "192.0.2.5", bearer: "sk_sag_bad" })).status).toBe(200);
  });

  test("a route's own budget still answers 429 with its own Retry-After, with the tier's headers beside it", async () => {
    const h = harness();
    const r = await h.call("/api/search?q=pons", { site: await h.siteToken() });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("7");
    expect(r.headers.get("ratelimit-limit")).toBe("5");
    expect(r.body).toEqual({ error: "slow down" });
  });

  test("a browser may read the limit headers and the refresh hint, and send a site token", async () => {
    const h = harness();
    const r = await h.call("/api/markets", { origin: SITE });
    const exposed = (r.headers.get("access-control-expose-headers") ?? "").toLowerCase().split(/,\s*/);
    for (const name of EXPOSED_HEADERS) expect(exposed, name).toContain(name.toLowerCase());
    expect(exposed).toContain("x-sagitta-site");
    const pre = await h.call("/api/markets", { method: "OPTIONS", origin: SITE });
    expect(pre.headers.get("access-control-allow-headers")).toBe("content-type, authorization, x-api-key, x-sagitta-site");
    expect((await h.call("/api/session", { method: "OPTIONS", origin: SITE })).status).toBe(204);
  });
});
