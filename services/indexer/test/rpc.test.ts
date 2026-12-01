import { afterAll, describe, expect, test } from "bun:test";
import { MAINNET } from "@sagitta/config";
import { blockNumber, getBlockHeader, httpUpstream, isInvalidParams, isRangeError, officialUpstream, RpcError, USER_AGENT } from "../src/rpc";

// A local JSON-RPC server whose behaviour each test scripts through `next`.
type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string>; delayMs?: number };
let next: (method: string) => Reply = () => ({ body: { jsonrpc: "2.0", id: 1, result: "0x1" } });
const seen: { ua: string | null; method: string; at: number }[] = [];
let inFlight = 0;
let maxInFlight = 0;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json()) as { method: string };
    seen.push({ ua: req.headers.get("user-agent"), method: body.method, at: Date.now() });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const r = next(body.method);
    if (r.delayMs) await Bun.sleep(r.delayMs);
    inFlight--;
    return new Response(r.raw ?? JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json", ...r.headers } });
  },
});
afterAll(() => server.stop(true));
const url = `http://127.0.0.1:${server.port}`;
const ok = (result: unknown): Reply => ({ body: { jsonrpc: "2.0", id: 1, result } });

describe("httpUpstream", () => {
  test("sends an explicit User-Agent on every call", async () => {
    seen.length = 0;
    next = () => ok("0x64c86ac");
    expect(await blockNumber(httpUpstream({ name: "local", url }))).toBe(0x64c86ac);
    await httpUpstream({ name: "local", url, userAgent: "sagitta-box/1" }).request("eth_chainId", []);
    expect(seen.map((s) => s.ua)).toEqual([USER_AGENT, "sagitta-box/1"]);
    expect(USER_AGENT).toMatch(/^sagitta-indexer\/\S+ \(\+https:\/\/sagitta\.broker\)$/);
  });

  test("runs calls one at a time, minIntervalMs apart", async () => {
    seen.length = 0;
    maxInFlight = 0;
    next = () => ({ ...ok("0x1"), delayMs: 15 });
    const u = httpUpstream({ name: "local", url, minIntervalMs: 40 });
    await Promise.all([1, 2, 3].map(() => u.request("eth_blockNumber", [])));
    expect(maxInFlight).toBe(1);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!.at - seen[i - 1]!.at).toBeGreaterThanOrEqual(40);
  });

  test("backs off on 429 (honouring Retry-After), then gives up so the caller can fall through", async () => {
    const sleeps: number[] = [];
    let n = 0;
    next = () => (++n <= 2 ? { status: 429, raw: "slow down", headers: { "retry-after": "3" } } : ok("0x2"));
    const u = httpUpstream({ name: "local", url, sleep: async (ms) => void sleeps.push(ms) });
    expect(await u.request("eth_blockNumber", [])).toBe("0x2");
    expect(sleeps).toEqual([3_000, 3_000]);
    n = 0;
    next = () => ({ status: 429, raw: "slow down" });
    const err = await u.request("eth_blockNumber", []).catch((e) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).status).toBe(429);
  });

  test("turns JSON-RPC errors, HTTP errors and junk into RpcErrors", async () => {
    const u = httpUpstream({ name: "local", url });
    next = () => ({ body: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "invalid params" } } });
    const a = (await u.request("eth_getLogs", [{}]).catch((e) => e)) as RpcError;
    expect([a.code, isInvalidParams(a), a.message]).toEqual([-32602, true, "local eth_getLogs: invalid params"]);
    next = () => ({ status: 403, raw: "error code: 1010" });
    expect(((await u.request("eth_blockNumber", []).catch((e) => e)) as RpcError).status).toBe(403);
    next = () => ({ raw: "<html>" });
    expect(await u.request("eth_blockNumber", []).catch((e) => (e as Error).message)).toContain("not JSON");
  });

  test("the error messages carry the upstream's name, never its URL", async () => {
    next = () => ({ status: 500, raw: "" });
    const msg = await httpUpstream({ name: "orbitflare", url: `${url}/?api_key=SECRET` })
      .request("eth_blockNumber", [])
      .catch((e) => (e as Error).message);
    expect(msg).toBe("orbitflare eth_blockNumber: HTTP 500");
  });

  test("getBlockHeader refuses a header for another block", async () => {
    next = () => ok({ number: "0x2", hash: `0x${"aa".repeat(32)}`, parentHash: `0x${"bb".repeat(32)}`, timestamp: "0x10" });
    const u = httpUpstream({ name: "local", url });
    expect((await getBlockHeader(u, 2))!.timestamp).toBe(16);
    await expect(getBlockHeader(u, 3)).rejects.toThrow("asked 3, got 2");
    next = () => ok(null);
    expect(await getBlockHeader(u, 9)).toBeNull();
  });
});

test("officialUpstream targets the keyless official RPC with the User-Agent", async () => {
  const calls: { url: string; ua: string | null }[] = [];
  const u = officialUpstream({
    fetch: async (input, init) => {
      calls.push({ url: input, ua: new Headers(init.headers).get("user-agent") });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }));
    },
  });
  await u.request("eth_blockNumber", []);
  expect(u.name).toBe("official");
  expect(calls).toEqual([{ url: MAINNET.publicRpc, ua: USER_AGENT }]);
});

test("isRangeError knows the common ways upstreams say a log query is too wide", () => {
  const yes = [
    new RpcError("query returned more than 10000 results", -32005),
    new RpcError("block range too large: max 150", -32000),
    new RpcError("eth_getLogs is limited to a 100 range", -32614),
    new RpcError("exceed maximum block range: 101", -32600),
    new RpcError("Log response size exceeded.", -32602),
  ];
  for (const e of yes) expect(isRangeError(e)).toBe(true);
  for (const e of [new RpcError("invalid params", -32602), new RpcError("HTTP 503", undefined, 503), new Error("block range too large")]) {
    expect(isRangeError(e)).toBe(false);
  }
});
