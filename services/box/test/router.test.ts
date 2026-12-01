import { describe, expect, test } from "bun:test";
import { cacheControl, HttpError, json } from "../src/api/http";
import { clientIp, ipKey, WindowLimiter } from "../src/api/ratelimit";
import { Router } from "../src/api/router";
import { createLogger, silentLogger } from "../src/log";
import { captureLog } from "./fakes";

const BOARD = cacheControl({ maxAge: 10, sMaxAge: 60, staleWhileRevalidate: 600 });

function router() {
  const r = new Router(silentLogger);
  r.get("/api/markets", () => json({ markets: [] }), { cache: BOARD });
  r.get("/api/m/:key", (_req, ctx) => json({ key: ctx.params.key }));
  r.get("/api/m/top", () => json({ top: true }));
  r.get("/api/teapot", () => {
    throw new HttpError(418, "short and stout", { "x-teapot": "1" });
  });
  r.get("/api/stale-error", () => json({ error: "nope" }, { status: 404, cache: BOARD }));
  r.post("/api/m/:key", () => json({ posted: true }));
  return r;
}

const get = (r: Router, path: string, method = "GET") => r.handle(new Request(`http://box${path}`, { method }), "1.2.3.4");

describe("Router", () => {
  test("public GETs: CORS *, nosniff, and the route's cache policy", async () => {
    const res = await get(router(), "/api/markets");
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("public, max-age=10, s-maxage=60, stale-while-revalidate=600");
    expect(await res.json()).toEqual({ markets: [] });
  });

  test("HEAD answers headers only", async () => {
    const res = await get(router(), "/api/markets", "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("s-maxage=60");
    expect(await res.text()).toBe("");
  });

  test(":params decode, and the more specific route wins", async () => {
    const r = router();
    expect(await (await get(r, "/api/m/PONS%2FWETH")).json()).toEqual({ key: "PONS/WETH" });
    expect(await (await get(r, "/api/m/top")).json()).toEqual({ top: true });
  });

  test("404, 405 and errors are no-store and still CORS", async () => {
    const r = router();
    const missing = await get(r, "/api/nope");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(missing.headers.get("access-control-allow-origin")).toBe("*");
    const wrong = await get(r, "/api/markets", "DELETE");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    const tea = await get(r, "/api/teapot");
    expect(tea.status).toBe(418);
    expect(tea.headers.get("x-teapot")).toBe("1");
    expect(await tea.json()).toEqual({ error: "short and stout" });
    const stale = await get(r, "/api/stale-error");
    expect(stale.headers.get("cache-control")).toBe("no-store");
  });

  test("a crashing handler is a 500 that leaks nothing; the log line is scrubbed", async () => {
    const cap = captureLog();
    const r = new Router(createLogger({ sink: cap.sink, journald: false }));
    r.get("/boom", () => {
      throw new Error("failed calling https://rpc.example/?api_key=leak");
    });
    const res = await get(r, "/boom");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal error" });
    expect(cap.lines.join("\n")).not.toContain("api_key=leak");
    expect(cap.lines.join("\n")).toContain("[url]");
  });

  test("preflight lists the path's methods", async () => {
    const res = await get(router(), "/api/m/x", "OPTIONS");
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, HEAD, OPTIONS");
  });

  test("duplicate routes are refused", () => {
    expect(() => router().get("/api/markets", () => json({}))).toThrow("duplicate route");
  });
});

describe("WindowLimiter (the per-IP hits window)", () => {
  test("max units per window from the first hit, then a retry-after", () => {
    let now = 1_000;
    const l = new WindowLimiter({ windowMs: 10_000, max: 5, now: () => now });
    expect(l.take("a", 3)).toEqual({ ok: true, remaining: 2, resetS: 10 });
    now += 2_500;
    expect(l.take("a", 2)).toEqual({ ok: true, remaining: 0, resetS: 8 });
    expect(l.take("a", 1)).toEqual({ ok: false, retryAfterS: 8 });
    now += 7_000;
    expect(l.take("a")).toEqual({ ok: false, retryAfterS: 1 });
    now += 600;
    expect(l.take("a")).toEqual({ ok: true, remaining: 4, resetS: 10 });
    expect(l.limit).toBe(5);
  });

  test("tracked keys are capped, and a live key's count is never dropped to make room", () => {
    let now = 0;
    const l = new WindowLimiter({ windowMs: 10_000, max: 5, maxKeys: 100, now: () => now });
    for (let i = 0; i < 5; i++) l.take("busy");
    expect(l.take("busy").ok).toBe(false);
    for (let i = 0; i < 1_000; i++) l.take(`ip-${i}`);
    expect(l.size).toBeLessThanOrEqual(100);
    // the full table refuses new keys and still remembers the spent one
    expect(l.take("fresh")).toEqual({ ok: false, retryAfterS: 10 });
    expect(l.take("busy").ok).toBe(false);
    // once the windows lapse, room again
    now += 10_000;
    expect(l.take("fresh").ok).toBe(true);
  });
});

describe("client addresses", () => {
  test("ipKey: IPv4 as is, IPv4-mapped unwrapped, IPv6 by /48 (or /64 when asked)", () => {
    expect(ipKey("203.0.113.9")).toBe("203.0.113.9");
    expect(ipKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(ipKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1::/48");
    expect(ipKey("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(ipKey("203.0.113.9", 64)).toBe("203.0.113.9");
    expect(ipKey("2001:db8:1:2:3:4:5:6", 64)).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:0db8:0001:0002::1", 64)).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8::1", 64)).toBe("2001:db8:0:0::/64");
    expect(ipKey("fe80::1%en0", 64)).toBe("fe80:0:0:0::/64");
    expect(ipKey("not-an-ip")).toBe("not-an-ip");
  });

  test("clientIp trusts CF-Connecting-IP only when told to", () => {
    const req = new Request("http://box/", { headers: { "cf-connecting-ip": "198.51.100.4" } });
    expect(clientIp(req, "127.0.0.1", true)).toBe("198.51.100.4");
    expect(clientIp(req, "127.0.0.1", false)).toBe("127.0.0.1");
    const forged = new Request("http://box/", { headers: { "cf-connecting-ip": "<script>" } });
    expect(clientIp(forged, "127.0.0.1", true)).toBe("127.0.0.1");
  });
});
