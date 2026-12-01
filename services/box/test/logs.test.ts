import { afterEach, describe, expect, test } from "bun:test";
import { silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { UpstreamsFailed } from "../src/rpc/errors";
import { getLogs } from "../src/rpc/logs";
import { LIMITS } from "../src/rpc/upstreams";
import { type FakeRpc, fakeRpc, type RpcHandler, spec } from "./fakes";

const fakes: FakeRpc[] = [];
const make = (handler?: RpcHandler, opts?: Parameters<typeof fakeRpc>[1]) => {
  const f = fakeRpc(handler, opts);
  fakes.push(f);
  return f;
};
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

const range = (params: unknown[]) => {
  const f = params[0] as { fromBlock: string; toBlock: string; address?: string[] };
  return { from: Number.parseInt(f.fromBlock, 16), to: Number.parseInt(f.toBlock, 16), address: f.address };
};

/** One log per block in the range, newest first, to check that results come back sorted. */
const perBlock: RpcHandler = (method, params) => {
  if (method !== "eth_getLogs") return { result: null };
  const { from, to } = range(params);
  const logs = [];
  for (let b = to; b >= from; b--) logs.push({ blockNumber: `0x${b.toString(16)}`, logIndex: "0x0" });
  return { result: logs };
};

const orbitflare = (url: string) =>
  spec("orbitflare", url, { maxLogSpan: LIMITS.orbitflare.maxLogSpan, maxLogsInFlight: LIMITS.orbitflare.maxLogsInFlight });

function rpcOf(...specs: ReturnType<typeof spec>[]) {
  return new RpcClient(specs, { userAgent: "test", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 5 });
}

describe("getLogs", () => {
  test("OrbitFlare: inclusive chunks of at most 150 blocks, contiguous, sorted", async () => {
    const f = make(perBlock);
    const logs = await getLogs(rpcOf(orbitflare(f.url)), { fromBlock: 0, toBlock: 999 }, { priority: "indexer" });
    const spans = f.calls.map((c) => range(c.params));
    expect(spans.every((s) => s.to - s.from + 1 <= 150)).toBe(true);
    expect(spans[0]?.from).toBe(0);
    expect(spans.at(-1)?.to).toBe(999);
    for (let i = 1; i < spans.length; i++) expect(spans[i]!.from).toBe(spans[i - 1]!.to + 1);
    expect(logs).toHaveLength(1000);
    expect(logs.map((l) => Number.parseInt(l.blockNumber, 16))).toEqual([...Array(1000).keys()]);
  });

  test("OrbitFlare: never more than one eth_getLogs in flight, even with concurrent callers", async () => {
    const f = make(perBlock, { delayMs: 15 });
    const rpc = rpcOf(orbitflare(f.url));
    await Promise.all([
      getLogs(rpc, { fromBlock: 0, toBlock: 599 }, { priority: "indexer" }),
      getLogs(rpc, { fromBlock: 1_000, toBlock: 1_449 }, { priority: "api" }),
      rpc.call("eth_getLogs", [{ fromBlock: "0x10", toBlock: "0x20" }], { priority: "keeper" }),
    ]);
    expect(f.calls.filter((c) => c.method === "eth_getLogs").length).toBe(4 + 3 + 1);
    expect(f.maxLogsInFlight).toBe(1);
  });

  test("PublicNode: filters with more than 10 addresses are split and merged", async () => {
    const f = make((method, params) => {
      const { from, address } = range(params);
      if (method !== "eth_getLogs") return { result: null };
      if ((address?.length ?? 0) > 10) return { error: { code: -32602, message: "too many addresses" } };
      return { result: (address ?? []).map((a, i) => ({ address: a, blockNumber: `0x${(from + i).toString(16)}`, logIndex: "0x0" })) };
    });
    const pn = spec("publicnode", f.url, { maxLogSpan: 90, maxLogAddresses: 10 });
    const addresses = Array.from({ length: 25 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}` as `0x${string}`);
    const logs = await getLogs(rpcOf(pn), { fromBlock: 100, toBlock: 150, address: addresses }, { priority: "indexer" });
    const sizes = f.calls.map((c) => range(c.params).address?.length);
    expect(sizes).toEqual([10, 10, 5]);
    expect(logs).toHaveLength(25);
  });

  test("PublicNode's -32602 on a log filter falls through to the next upstream", async () => {
    const pn = make(() => ({ error: { code: -32602, message: "invalid params" } }));
    const official = make(perBlock);
    const rpc = rpcOf(spec("publicnode", pn.url, { maxLogSpan: 90 }), spec("official", official.url, { maxLogSpan: 1_000 }));
    const logs = await getLogs(rpc, { fromBlock: 10, toBlock: 20 }, { priority: "indexer" });
    expect(logs).toHaveLength(11);
    expect(official.calls.length).toBe(1);
  });

  test("too many results: the chunk is halved until it is served", async () => {
    const f = make((method, params) => {
      const { from, to } = range(params);
      if (to - from + 1 > 40) return { error: { code: -32005, message: "query returned more than 10000 results" } };
      return perBlock(method, params, new Request("http://x"));
    });
    const logs = await getLogs(rpcOf(spec("official", f.url, { maxLogSpan: 1_000 })), { fromBlock: 0, toBlock: 299 }, { priority: "indexer", span: 300 });
    expect(logs).toHaveLength(300);
    expect(logs.map((l) => Number.parseInt(l.blockNumber, 16))).toEqual([...Array(300).keys()]);
  });

  test("a span no upstream takes is halved for the one that can", async () => {
    const f = make(perBlock);
    const logs = await getLogs(rpcOf(spec("publicnode", f.url, { maxLogSpan: 90 })), { fromBlock: 0, toBlock: 149 }, { priority: "indexer", span: 150 });
    expect(logs).toHaveLength(150);
    expect(f.calls.every((c) => range(c.params).to - range(c.params).from + 1 <= 90)).toBe(true);
  });

  test("an outage is not a range problem: no halving, the whole call fails", async () => {
    const f = make(() => new Response("down", { status: 503 }));
    const err = await getLogs(rpcOf(spec("official", f.url)), { fromBlock: 0, toBlock: 99 }, { priority: "indexer", span: 100 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamsFailed);
    expect(f.calls.length).toBe(2); // the primary's two tries, nothing more
  });

  test("eth_getLogs needs numeric bounds", async () => {
    const f = make(perBlock);
    const err = (await rpcOf(spec("official", f.url))
      .call("eth_getLogs", [{ fromBlock: "latest", toBlock: "latest" }], { priority: "api" })
      .catch((e: unknown) => e)) as UpstreamsFailed;
    expect(err).toBeInstanceOf(UpstreamsFailed);
    expect(err.attempts[0]?.detail).toContain("numeric");
    expect(f.calls).toHaveLength(0);
  });

  test("a bad range is refused before any call", async () => {
    const f = make(perBlock);
    expect(await getLogs(rpcOf(spec("official", f.url)), { fromBlock: 10, toBlock: 9 }, { priority: "api" }).catch((e: unknown) => e)).toBeInstanceOf(RangeError);
  });
});
