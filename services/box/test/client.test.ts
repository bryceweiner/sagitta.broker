import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { isSolanaUpstreamFault, isUpstreamFault, RpcError, UpstreamsFailed } from "../src/rpc/errors";
import { defaultHandler, FAKE, type FakeRpc, fakeRpc, type RpcReply, spec } from "./fakes";

const UA = "sagitta-box/test (+https://sagitta.broker)";
const fakes: FakeRpc[] = [];
const make = (...args: Parameters<typeof fakeRpc>) => {
  const f = fakeRpc(...args);
  fakes.push(f);
  return f;
};
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

function client(ups: { name: string; fake: FakeRpc; overrides?: Parameters<typeof spec>[2] }[]) {
  return new RpcClient(
    ups.map((u) => spec(u.name, u.fake.url, u.overrides)),
    { userAgent: UA, log: silentLogger, probeIntervalMs: 0, retryBreathMs: 5 },
  );
}

describe("RpcClient routing", () => {
  // Robinhood Chain's upstreams (its tests): OrbitFlare's key rides in the query string
  test("OrbitFlare from config gets ?api_key= and every upstream gets our User-Agent; no batches", async () => {
    const orbit = make();
    const official = make();
    const publicnode = make();
    const c = loadConfig({
      ORBITFLARE_RH_URL: orbit.url,
      ORBITFLARE_RH_LICENSE_KEY: FAKE.orbitflareKey,
      RH_PUBLIC_RPC_URL: official.url,
      RH_PUBLICNODE_URL: publicnode.url,
    }, { chain: "robinhood" });
    const rpc = new RpcClient(c.upstreams, { userAgent: c.userAgent, log: silentLogger, probeIntervalMs: 0 });
    expect(await rpc.call("eth_chainId", [], { priority: "api" })).toBe("0x1237");
    expect(await rpc.callWithMeta("eth_blockNumber", [], { priority: "keeper" })).toEqual({ result: "0x1000", via: "orbitflare" });
    expect(orbit.calls).toHaveLength(2);
    expect(new URLSearchParams(orbit.calls[0]!.search).get("api_key")).toBe(FAKE.orbitflareKey);
    expect(orbit.calls.every((x) => x.userAgent === c.userAgent && !x.batch)).toBe(true);
    // the fallbacks answer with the same User-Agent
    expect(await rpc.call("eth_chainId", [], { priority: "api", only: "official" })).toBe("0x1237");
    expect(official.calls[0]!.userAgent).toBe(c.userAgent);
    expect(official.calls[0]!.search).toBe("");
  });

  test("an HTTP 500 moves on after the primary's second try", async () => {
    const a = make(() => new Response("boom", { status: 500 }));
    const b = make();
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    expect(await rpc.callWithMeta("eth_chainId", [], { priority: "api" })).toEqual({ result: "0x1237", via: "b" });
    expect(a.calls).toHaveLength(2);
    expect(b.calls).toHaveLength(1);
  });

  test("a 429 pauses that upstream for Retry-After and moves on without a second try", async () => {
    const a = make(() => new Response("slow down", { status: 429, headers: { "retry-after": "2" } }));
    const b = make();
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "probe" })).via).toBe("b");
    expect(a.calls).toHaveLength(1);
    // still paused: a probe call cannot wait 2 s for it, so it goes straight to b
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "probe" })).via).toBe("b");
    expect(a.calls).toHaveLength(1);
  });

  test.each<[string, () => RpcReply]>([
    ["rate limit", () => ({ error: { code: -32005, message: "rate limit exceeded" } })],
    ["header not found", () => ({ error: { code: -32000, message: "header not found" } })],
    ["unauthorized", () => new Response("no", { status: 401 })],
    ["forbidden", () => new Response("error code: 1010", { status: 403 })],
    ["HTML", () => new Response("<html>gateway</html>", { status: 200 })],
    ["a batch-style array", () => Response.json([{ jsonrpc: "2.0", id: 1, result: "0x1" }])],
  ])("a fault (%s) falls through to the next upstream", async (_name, reply) => {
    const a = make(reply);
    const b = make();
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "api" })).via).toBe("b");
  });

  test("a revert is the chain's answer: thrown as RpcError with code and data, no fallback", async () => {
    const a = make(() => ({ error: { code: 3, message: "execution reverted: rate limit", data: "0x08c379a0" } }));
    const b = make();
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    const err = (await rpc.call("eth_call", [{}], { priority: "api" }).catch((e: unknown) => e)) as RpcError;
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe(3);
    expect(err.data).toBe("0x08c379a0");
    expect(err.upstream).toBe("a");
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
  });

  test("a timeout falls through", async () => {
    const a = make(defaultHandler, { delayMs: 300 });
    const b = make();
    const rpc = client([
      { name: "a", fake: a, overrides: { timeoutMs: 50 } },
      { name: "b", fake: b },
    ]);
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "keeper" })).via).toBe("b");
  });

  test("when nothing answers, UpstreamsFailed lists every attempt", async () => {
    const a = make(() => new Response("x", { status: 502 }));
    const b = make(() => ({ error: { code: -32603, message: "internal error" } }));
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    const err = (await rpc.call("eth_chainId", [], { priority: "api" }).catch((e: unknown) => e)) as UpstreamsFailed;
    expect(err).toBeInstanceOf(UpstreamsFailed);
    expect(err.busy).toBe(false);
    expect(err.attempts.map((x) => `${x.upstream}:${x.kind}`)).toEqual(["a:http", "a:http", "b:rpc"]);
    expect(err.message).not.toContain("127.0.0.1");
  });

  test("an upstream that keeps failing rests, and recovers after a good answer", async () => {
    let failing = true;
    const a = make((m, p, r) => (failing ? new Response("x", { status: 503 }) : defaultHandler(m, p, r)));
    const b = make();
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    await rpc.call("eth_chainId", [], { priority: "api" }); // a fails twice
    await rpc.call("eth_chainId", [], { priority: "api" }); // a's third fault: it rests
    expect(rpc.status().find((s) => s.name === "a")?.state).toBe("down");
    const before = a.calls.length;
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "api" })).via).toBe("b");
    expect(a.calls.length).toBe(before); // b went first
    failing = false;
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "api", only: "a" })).via).toBe("a");
    expect(rpc.status().find((s) => s.name === "a")?.state).toBe("up");
  });

  test("an upstream 300+ blocks behind the freshest confirmed head goes to the back", async () => {
    const head = (n: number) => make((m, p, r) => (m === "eth_blockNumber" ? { result: `0x${n.toString(16)}` } : defaultHandler(m, p, r)));
    const rpc = client([
      { name: "a", fake: head(0x100) },
      { name: "b", fake: head(0x1000) },
      { name: "c", fake: head(0x1000 - 20) },
    ]);
    for (const only of ["a", "b", "c"]) await rpc.call("eth_blockNumber", [], { priority: "indexer", only });
    expect(rpc.status().map((s) => `${s.name}:${s.state}:${s.head}`)).toEqual(["a:lagging:256", "b:up:4096", "c:up:4076"]);
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "api" })).via).toBe("b");
  });

  test("a head nobody else confirms ranks nothing: one far ahead goes to the back, and two that disagree keep their order", async () => {
    const head = (n: number) => make((m, p, r) => (m === "eth_blockNumber" ? { result: `0x${n.toString(16)}` } : defaultHandler(m, p, r)));
    const rpc = client([
      { name: "liar", fake: head(10_000_000) },
      { name: "b", fake: head(0x1000) },
      { name: "c", fake: head(0x1000 - 20) },
    ]);
    for (const only of ["liar", "b", "c"]) await rpc.call("eth_blockNumber", [], { priority: "indexer", only });
    expect(rpc.status().map((s) => `${s.name}:${s.state}`)).toEqual(["liar:lagging", "b:up", "c:up"]);
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "api" })).via).toBe("b");
    const two = client([
      { name: "a", fake: head(0x100) },
      { name: "b", fake: head(0x1000) },
    ]);
    for (const only of ["a", "b"]) await two.call("eth_blockNumber", [], { priority: "indexer", only });
    expect(two.status().map((s) => `${s.name}:${s.state}`)).toEqual(["a:up", "b:up"]);
  });

  test("`only` pins one upstream with no fallback", async () => {
    const a = make(() => new Response("x", { status: 500 }));
    const b = make();
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    expect(await rpc.call("eth_chainId", [], { priority: "api", only: "a" }).catch((e: unknown) => e)).toBeInstanceOf(UpstreamsFailed);
    expect(b.calls).toHaveLength(0);
  });

  test("busy everywhere is reported as busy", async () => {
    const a = make(defaultHandler, { delayMs: 200 });
    const rpc = new RpcClient([spec("a", a.url, { maxInFlight: 1 })], { userAgent: UA, log: silentLogger, probeIntervalMs: 0, maxWaitMs: { probe: 50 } });
    const slow = rpc.call("eth_chainId", [], { priority: "keeper" });
    const err = (await rpc.call("eth_chainId", [], { priority: "probe" }).catch((e: unknown) => e)) as UpstreamsFailed;
    expect(err).toBeInstanceOf(UpstreamsFailed);
    expect(err.busy).toBe(true);
    await slow;
  });

  test("probe and api calls spill to an upstream with capacity now; keeper calls wait for the primary", async () => {
    const a = make(defaultHandler, { delayMs: 120 });
    const b = make();
    const rpc = new RpcClient([spec("a", a.url, { maxInFlight: 1 }), spec("b", b.url)], { userAgent: UA, log: silentLogger, probeIntervalMs: 0 });
    const hold = rpc.call("eth_chainId", [], { priority: "indexer" }); // holds a's only slot for 120 ms
    await Bun.sleep(5);
    const t0 = performance.now();
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "probe" })).via).toBe("b");
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "api" })).via).toBe("b");
    expect(performance.now() - t0).toBeLessThan(100); // a waiting call would take ~115 ms
    expect((await rpc.callWithMeta("eth_chainId", [], { priority: "keeper" })).via).toBe("a");
    await hold;
  });

  test("the caller's abort stops the call without trying other upstreams", async () => {
    const a = make(defaultHandler, { delayMs: 300 });
    const b = make();
    const rpc = client([
      { name: "a", fake: a },
      { name: "b", fake: b },
    ]);
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(new Error("shutdown")), 30);
    expect(await rpc.call("eth_chainId", [], { priority: "keeper", signal: ctrl.signal }).catch((e: Error) => e.message)).toBe("shutdown");
    expect(b.calls).toHaveLength(0);
  });
});

describe("the relay's Solana reads classify errors with the Solana line's table", () => {
  test("a skipped or cleaned-up slot, a node behind, a context slot not reached: the next upstream; a failed simulation is the answer", () => {
    for (const code of [-32007, -32009, -32014, -32016, -32017, -32019, -32001, -32004, -32005, -32603]) expect(isSolanaUpstreamFault({ code, message: "x" })).toBe(true);
    expect(isSolanaUpstreamFault({ code: -32429, message: "rate limited" })).toBe(true);
    expect(isSolanaUpstreamFault({ code: -32002, message: "Transaction simulation failed: Error processing Instruction 0" })).toBe(false);
    expect(isSolanaUpstreamFault({ code: -32002, message: "Transaction simulation failed", data: { err: "BlockhashNotFound" } })).toBe(true);
    expect(isSolanaUpstreamFault({ code: -32602, message: "Invalid param: WrongSize" })).toBe(false);
    expect(isSolanaUpstreamFault({ code: -32000, message: "Node is behind by 120 slots" })).toBe(true);
    // the EVM rules take a skipped slot for an answer: the reason the Solana reads carry their own table
    expect(isUpstreamFault({ code: -32007, message: "Slot 470000000 was skipped, or missing due to ledger jump to recent snapshot" }, "getBlockTime")).toBe(false);
  });

  test("an RpcClient built with the table moves on from an upstream that has not got the slot's block", async () => {
    const a = make((method, params, req) => (method === "getBlockTime" ? { error: { code: -32009, message: "Slot 470000000 was skipped, or missing in long-term storage" } } : defaultHandler(method, params, req)));
    const b = make((method, params, req) => (method === "getBlockTime" ? { result: 1_795_000_000 } : defaultHandler(method, params, req)));
    const rpc = new RpcClient([spec("a", a.url), spec("b", b.url)], { userAgent: UA, log: silentLogger, probeIntervalMs: 0, retryBreathMs: 5, faults: isSolanaUpstreamFault });
    expect(await rpc.callWithMeta("getBlockTime", [470_000_000], { priority: "keeper" })).toEqual({ result: 1_795_000_000, via: "b" });
    // the EVM rules stop at the first upstream's error
    const evm = new RpcClient([spec("a", a.url), spec("b", b.url)], { userAgent: UA, log: silentLogger, probeIntervalMs: 0, retryBreathMs: 5 });
    await expect(evm.call("getBlockTime", [470_000_000], { priority: "keeper" })).rejects.toBeInstanceOf(RpcError);
  });

  test("every Solana client the box builds carries the table: the watchdog's, the stock watch's, the listings floor's, the share prices', the signer's", () => {
    const src = join(import.meta.dir, "..", "src");
    const built: string[] = [];
    for (const rel of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!rel.endsWith(".ts")) continue;
      const text = readFileSync(join(src, rel), "utf8");
      for (const m of text.matchAll(/new RpcClient(?:Impl)?\(\s*config\.solana\.upstreams,\s*\{[^}]*\}/g)) {
        built.push(rel);
        expect({ rel, call: m[0], table: m[0].includes("faults: isSolanaUpstreamFault") }).toMatchObject({ rel, table: true });
      }
    }
    expect(built.length).toBeGreaterThanOrEqual(4);
  });
});
