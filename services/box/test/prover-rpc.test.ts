// The prover's timing path against fake upstreams on localhost (no network): hedged reads, one short try per upstream,
// the standby's preferred primary, PublicNode's archive refusal as a fault, the reserved deep archive (Pinax) asked
// only by name with its key in a header, the lane's fee ceiling reaching the signer, and the live prover chain's
// snapshot, block-time map and pair search.

import { afterEach, describe, expect, test } from "bun:test";
import { INFRA } from "@sagitta/config";
import { marketAbi } from "@sagitta/sdk";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi, type Address, type Hex } from "viem";
import { loadConfig } from "../src/config";
import { Alerts } from "../src/alerts/alerts";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop, type Signer, type TxIntent } from "../src/keeper/loop";
import { BlockTimes, liveProverChain, pairFor, PROVER_WAIT_MS, withDeepFallback } from "../src/keeper/v4chain";
import { proverChores } from "../src/keeper/prover";
import { LIMITS } from "../src/rpc/upstreams";
import { robinhood } from "../src/rpc/viem";
import { createLogger, silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { isUpstreamFault, UpstreamsFailed } from "../src/rpc/errors";
import { bindRpc, type BoundRpc } from "../src/rpc/logs";
import { Secret } from "../src/secret";
import { defaultHandler, type FakeRpc, fakeRpc, type RpcHandler, spec } from "./fakes";

const fakes: FakeRpc[] = [];
const make = (h: RpcHandler = defaultHandler, o: Parameters<typeof fakeRpc>[1] = {}) => {
  const f = fakeRpc(h, o);
  fakes.push(f);
  return f;
};
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) f.stop();
  for (const c of cleanups.splice(0)) await c();
});
const slow = (ms: number, reply: unknown): RpcHandler => async () => {
  await Bun.sleep(ms);
  return { result: reply };
};
const client = (ups: { name: string; fake: FakeRpc; o?: Parameters<typeof spec>[2] }[]) =>
  new RpcClient(ups.map((u) => spec(u.name, u.fake.url, u.o)), { userAgent: "t", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 5 });

describe("the prover's RPC timing", () => {
  test("a hedged read asks the second upstream once the first is slow, and takes the first answer", async () => {
    const a = make(slow(800, "0xa"));
    const b = make(slow(20, "0xb"));
    const rpc = client([{ name: "a", fake: a }, { name: "b", fake: b }]);
    const t0 = Date.now();
    expect(await rpc.hedged("eth_getProof", [], { priority: "keeper", hedgeMs: 100 })).toBe("0xb");
    expect(Date.now() - t0).toBeLessThan(500);
    // a fast first answer never reaches the second
    const c = make(slow(10, "0xc"));
    const d = make(slow(10, "0xd"));
    expect(await client([{ name: "c", fake: c }, { name: "d", fake: d }]).hedged("eth_getProof", [], { priority: "keeper", hedgeMs: 200 })).toBe("0xc");
    expect(d.calls).toHaveLength(0);
  });

  test("a hedged read whose first upstream fails at once goes to the second at once; both failing is UpstreamsFailed", async () => {
    const a = make(() => ({ error: { code: -32603, message: "internal error" } }));
    const b = make(slow(5, "0xb"));
    expect(await client([{ name: "a", fake: a }, { name: "b", fake: b }]).hedged("eth_getProof", [], { priority: "keeper", hedgeMs: 1_000 })).toBe("0xb");
    const x = make(() => new Response("no", { status: 502 }));
    const y = make(() => new Response("no", { status: 503 }));
    await expect(client([{ name: "x", fake: x }, { name: "y", fake: y }]).hedged("eth_getProof", [], { priority: "keeper", hedgeMs: 10 })).rejects.toBeInstanceOf(UpstreamsFailed);
  });

  test("the standby's preferred upstream out of capacity: each prover call moves on after 300 ms, never queues behind it", async () => {
    // official at 2 calls a second, burst 1 (its real limits), preferred; orbitflare idle beside it
    const off = make(slow(5, "0x5"));
    const orb = make(slow(5, "0x6"));
    const rpc = bindRpc(client([{ name: "orbitflare", fake: orb }, { name: "official", fake: off, o: { ratePerSec: 2, burst: 1, maxInFlight: 2 } }]), "keeper");
    const chain = liveProverChain({ rpc, chain: robinhood, stateRoots: "0x00000000000000000000000000000000000000b2", times: new BlockTimes(), prefer: ["official"] });
    const t0 = Date.now();
    const prices = await Promise.all(Array.from({ length: 6 }, () => chain.gasPrice()));
    const ms = Date.now() - t0;
    // official takes what its bucket allows; the rest went to orbitflare after at most ~300 ms, not the keeper's 20 s
    expect(off.calls.length).toBeGreaterThanOrEqual(1);
    expect(orb.calls.length).toBeGreaterThanOrEqual(3);
    expect(prices.every((p) => p === 5n || p === 6n)).toBe(true);
    expect(ms).toBeLessThan(1_500);
  });

  test("the factory nonce: a pair the preferred upstream half-answers is read again, whole, on another upstream", async () => {
    // mainnet, 2026-11-11: official (burst 1) answered eth_blockNumber, then turned the pinned nonce read away busy
    const reply = (block: string, nonce: string): RpcHandler => (method) => ({ result: method === "eth_blockNumber" ? block : method === "eth_getTransactionCount" ? nonce : "0x0" });
    const off = make(reply("0x64", "0x3"));
    const orb = make(reply("0x65", "0x4"));
    const rpc = bindRpc(client([{ name: "orbitflare", fake: orb }, { name: "official", fake: off, o: { ratePerSec: 0.01, burst: 1, maxInFlight: 1 } }]), "keeper");
    const chain = liveProverChain({ rpc, chain: robinhood, stateRoots: "0x00000000000000000000000000000000000000b2", times: new BlockTimes(), prefer: ["official"] });
    expect(await chain.factoryNonceAt("0x00000000000000000000000000000000000000f4")).toEqual({ value: 4, block: 0x65 });
    // the pair never mixes upstreams: official gave the first block number only; orbitflare gave the whole answer
    expect(off.calls.map((c) => c.method)).toEqual(["eth_blockNumber"]);
    expect(orb.calls.map((c) => c.method)).toEqual(["eth_blockNumber", "eth_getTransactionCount"]);
    expect(orb.calls[1]!.params).toEqual(["0x00000000000000000000000000000000000000f4", "0x65"]);
  });

  test("the Committed read: the same, a head and its logs from one upstream, read again elsewhere when half-answered", async () => {
    const reply = (block: string): RpcHandler => (method) => ({ result: method === "eth_blockNumber" ? block : method === "eth_getLogs" ? [] : "0x0" });
    const off = make(reply("0x64"));
    const orb = make(reply("0x65"));
    const rpc = bindRpc(client([{ name: "orbitflare", fake: orb }, { name: "official", fake: off, o: { ratePerSec: 0.01, burst: 1, maxInFlight: 1 } }]), "keeper");
    const chain = liveProverChain({ rpc, chain: robinhood, stateRoots: "0x00000000000000000000000000000000000000b2", times: new BlockTimes(), prefer: ["official"] });
    expect(await chain.committed!(0x60)).toEqual({ block: 0x65, markets: [] });
    expect(off.calls.map((c) => c.method)).toEqual(["eth_blockNumber"]);
    expect(orb.calls.map((c) => c.method)).toEqual(["eth_blockNumber", "eth_getLogs"]);
  });

  test("a prover call: one short try on the primary, then the next upstream (no second try, no breath)", async () => {
    const a = make(slow(400, "0xa"));
    const b = make(slow(5, "0xb"));
    const rpc = client([{ name: "a", fake: a }, { name: "b", fake: b }]);
    const t0 = Date.now();
    expect(await rpc.callWithMeta("eth_call", [], { priority: "keeper", timeoutMs: 100, primaryTries: 1 })).toEqual({ result: "0xb", via: "b" });
    expect(a.calls).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(350);
  });

  test("the standby prefers another primary: PROVER_PREFER puts it first", async () => {
    const a = make(slow(1, "0xa"));
    const b = make(slow(1, "0xb"));
    const rpc = client([{ name: "orbitflare", fake: a }, { name: "official", fake: b }]);
    expect((await rpc.callWithMeta("eth_call", [], { priority: "keeper", prefer: ["official"] })).via).toBe("official");
    expect((await rpc.callWithMeta("eth_call", [], { priority: "keeper" })).via).toBe("orbitflare");
    // Robinhood Chain's standby asks the official endpoint first (its tests); on Elysium each box asks its own provider
    const c = loadConfig({ KEEPER_ROLE: "standby" }, { chain: "robinhood" });
    expect(c.prover.prefer).toEqual(["official"]);
    expect(loadConfig({ KEEPER_ROLE: "standby" }).prover.prefer).toEqual([]);
    expect(() => loadConfig({ PROVER_PREFER: "nosuch" })).toThrow(/PROVER_PREFER/);
  });

  test("PublicNode's archive refusal (-32602, a personal token) is a fault: the call goes on to the next upstream", async () => {
    expect(isUpstreamFault({ code: -32602, message: "Archive requests require a personal token" }, "eth_getProof")).toBe(true);
    expect(isUpstreamFault({ code: -32602, message: "invalid argument 0: hex string has length 3" }, "eth_getProof")).toBe(false);
    const pn = make(() => ({ error: { code: -32602, message: "Archive requests require a personal token" } }));
    const off = make(slow(1, "0xproof"));
    expect(await client([{ name: "publicnode", fake: pn }, { name: "official", fake: off }]).call("eth_getProof", [], { priority: "keeper", primaryTries: 1 })).toBe("0xproof");
  });

  test("Pinax is reserved: never in the fallback order, asked only by name, its key in a header, its errors faults", async () => {
    const pub = make(() => new Response("down", { status: 502 }));
    const pinax = make((_m, _p, req) => (req.headers.get("x-api-key") === "pinax-test-key-0000000000" ? { result: "0xdeep" } : new Response("unauthorized", { status: 401 })));
    const c = loadConfig({ RH_PUBLIC_RPC_URL: pub.url, RH_PUBLICNODE_URL: pub.url, PINAX_API_KEY: "pinax-test-key-0000000000", PINAX_RH_URL: pinax.url.replace("127.0.0.1", "localhost") }, { chain: "robinhood" });
    const p = c.upstreams.find((u) => u.name === "pinax")!;
    expect(p).toMatchObject({ reserved: true, ratePerSec: 1 });
    expect(JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain("pinax-test-key");
    const rpc = new RpcClient(c.upstreams, { userAgent: "t", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 1 });
    // the public ones fail: the fallback never reaches Pinax
    await expect(rpc.call("eth_getProof", [], { priority: "keeper", primaryTries: 1 })).rejects.toBeInstanceOf(UpstreamsFailed);
    expect(pinax.calls).toHaveLength(0);
    // by name: it answers, with the key in the header
    expect(await rpc.call("eth_getProof", [], { priority: "keeper", only: "pinax" })).toBe("0xdeep");
    expect(isUpstreamFault({ code: -32000, message: "API key quota exceeded" }, "eth_getProof")).toBe(true);
    expect(describeOk(c)).toContain("pinax (late proofs only)");
  });

  test("a lane's fee ceiling reaches the signer with every send of that lane", async () => {
    const db = openDatabase(":memory:");
    migrate(db, "box", BOX_MIGRATIONS);
    cleanups.push(() => db.close());
    const seen: TxIntent[] = [];
    const signer: Signer = { address: "0x000000000000000000000000000000000000beef", send: async (t) => (seen.push(t), `0x${"1".repeat(64)}` as Hex) };
    const noRpc = { priority: "keeper", call: () => Promise.reject(new Error("no")), callWithMeta: () => Promise.reject(new Error("no")), getLogs: () => Promise.reject(new Error("no")) } as BoundRpc;
    const registry = new ChoreRegistry()
      .lane({ name: "prove", maxFeeWei: 3_000_000_000n })
      .register({ name: "p", lane: "prove", sends: true, run: async (ctx) => void (await ctx.send({ label: "post", to: "0x0000000000000000000000000000000000000001", data: "0x" })) })
      .register({ name: "s", sends: true, run: async (ctx) => void (await ctx.send({ label: "execute", to: "0x0000000000000000000000000000000000000002", data: "0x" })) });
    const log = createLogger({ sink: () => undefined, journald: false });
    const keeper = new KeeperLoop({ registry, rpc: noRpc, db, kv: new Kv(db), log, alerts: new Alerts({ log, telegram: null, label: "t" }), dryRun: false, loopMs: 60_000, signer, maxFeeWei: 1_000_000_000n });
    await keeper.runOnce();
    expect(seen.map((t) => [t.label, t.maxFee])).toEqual([
      ["post", 3_000_000_000n],
      ["execute", 1_000_000_000n],
    ]);
  });
});

const describeOk = (c: ReturnType<typeof loadConfig>) => (require("../src/config") as typeof import("../src/config")).describeConfig(c).join("\n");

// ── the live prover chain over a scripted node ──

/** A synthetic chain: block n at timestamp T0 + floor(n / 10) (10 blocks a second), headers by number. */
const T0 = 1_800_000_000;
const blockAt = (n: number) => ({ number: `0x${n.toString(16)}`, hash: `0x${n.toString(16).padStart(64, "0")}`, timestamp: `0x${(T0 + Math.floor(n / 10)).toString(16)}` });

describe("the prover's share of a shared upstream", () => {
  test("an indexer backfill floods the only upstream while a proof is due: the block pair and eth_getProof still go through in time", async () => {
    // testnet's one upstream at its limits (3 calls a second, a burst of 2, 2 in flight, one log read at a time); the
    // backfill's reads are slow (old blocks: 1.5 s each), the prover's fast
    const PAIR = 9_000_000;
    const f = make(async (method, params) => {
      const n = typeof params[0] === "string" && params[0].startsWith("0x") ? Number(BigInt(params[0])) : null;
      if (method === "eth_getLogs" || (method === "eth_getBlockByNumber" && n !== null && n < PAIR)) {
        await Bun.sleep(1_500);
        return { result: method === "eth_getLogs" ? [] : blockAt(n ?? 0) };
      }
      if (method === "eth_getBlockByNumber") return { result: blockAt(n ?? PAIR) };
      if (method === "eth_getProof") return { result: { accountProof: [], storageProof: [] } };
      return { result: "0x0" };
    });
    const rpc = new RpcClient([spec("testnet", f.url, { ...LIMITS.testnet })], { userAgent: "t", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 5 });
    // the backfill: a log read and header reads at the indexer's priority, pinned to the upstream, more than it can serve
    let stop = false;
    let indexerDone = 0;
    const flood = Array.from({ length: 6 }, (_, i) =>
      (async () => {
        while (!stop) {
          const call = i === 0 ? rpc.call("eth_getLogs", [{ fromBlock: "0x1", toBlock: "0x3e8" }], { priority: "indexer", only: "testnet" }) : rpc.call("eth_getBlockByNumber", [`0x${(1_000 + i).toString(16)}`, false], { priority: "indexer", only: "testnet" });
          await call.then(() => indexerDone++).catch(() => undefined);
        }
      })(),
    );
    await Bun.sleep(700); // the backfill now holds what it may: a place in flight and the bucket at its floor
    // the prover's fetch, with the live chain's options: one short try, 300 ms for capacity, the prover's priority
    const prover = bindRpc(rpc, "prover");
    const fast = { timeoutMs: 1_500, primaryTries: 1, maxWaitMs: PROVER_WAIT_MS };
    const t0 = Date.now();
    const b = await prover.call("eth_getBlockByNumber", [`0x${PAIR.toString(16)}`, false], fast);
    const next = await prover.call("eth_getBlockByNumber", [`0x${(PAIR + 1).toString(16)}`, false], fast);
    const proof = await prover.call("eth_getProof", ["0x0000000000000000000000000000000000000004", [], `0x${PAIR.toString(16)}`], fast);
    const ms = Date.now() - t0;
    expect(b).toMatchObject({ number: `0x${PAIR.toString(16)}` });
    expect(next).toMatchObject({ number: `0x${(PAIR + 1).toString(16)}` });
    expect(proof).toMatchObject({ accountProof: [] });
    // three calls at 3 a second from a bucket at its floor: about a second, far inside the ~10 s fetch reach
    expect(ms).toBeLessThan(2_000);
    stop = true;
    await Promise.all(flood);
    expect(indexerDone).toBeGreaterThan(0); // the backfill went on beside it
  }, 20_000);
});

describe("the re-verification's RPC findings", () => {
  test("a listing after a quiet hour: the prove-markets scan reads at most the last 1,000 blocks, not the hour (the reviewer's repro, inverted)", async () => {
    let head = 109_000_000;
    let nonce = 1;
    const f = make(async (method) => {
      if (method === "eth_blockNumber") return { result: `0x${head.toString(16)}` };
      if (method === "eth_getTransactionCount") return { result: `0x${nonce.toString(16)}` };
      if (method === "eth_getLogs") {
        await Bun.sleep(30);
        return { result: [] };
      }
      return { result: "0x0" };
    });
    const rpc = new RpcClient([spec("orbitflare", f.url, { maxLogSpan: LIMITS.orbitflare.maxLogSpan })], { userAgent: "t", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 5 });
    const bound = bindRpc(rpc, "keeper");
    const chain = liveProverChain({ rpc: bound, chain: robinhood, stateRoots: "0x00000000000000000000000000000000000000b2", times: new BlockTimes() });
    const { markets } = proverChores({ deployment: {} as never, markets: () => [], chain: () => chain, keeper: "0x000000000000000000000000000000000000beef", role: "primary", standbyMs: [0, 0], order: "time", loopMs: 1_000, v4Factory: "0x00000000000000000000000000000000000000f1" });
    const ctx = { signal: AbortSignal.timeout(20_000), now: () => Date.now(), log: silentLogger } as never;
    await markets.run(ctx); // the first read, at the box's start (and its one scan of the last 1,000 blocks)
    const atStart = f.calls.filter((c) => c.method === "eth_getLogs").length;
    expect(atStart).toBeLessThanOrEqual(Math.ceil(1_000 / 150));
    // the nonce reads are pinned to the block they were read at
    expect(f.calls.find((c) => c.method === "eth_getTransactionCount")!.params[1]).toBe(`0x${head.toString(16)}`);
    head += Math.round(9.4 * 3_600); // a quiet hour with no read in it (the worst case)
    nonce += 3; // then a listing
    const t0 = Date.now();
    await markets.run(ctx);
    const chunks = f.calls.filter((c) => c.method === "eth_getLogs").length - atStart;
    expect(chunks).toBeLessThanOrEqual(Math.ceil(1_000 / 150) + 1);
    expect(Date.now() - t0).toBeLessThan(2_000);
  }, 30_000);

  test("past tau + 8, the public RPCs are still asked first; the deep archive only when they all fail, never after a chain answer", async () => {
    const calls: string[] = [];
    const pub = (ok: boolean) => async () => (calls.push("public"), ok ? "0xpub" : Promise.reject(new UpstreamsFailed("eth_getProof", [{ upstream: "official", kind: "rpc", detail: "-32602 archive" }])));
    const deep = async () => (calls.push("pinax"), "0xdeep");
    expect(await withDeepFallback(pub(true), deep)).toBe("0xpub");
    expect(await withDeepFallback(pub(false), deep)).toBe("0xdeep");
    expect(calls).toEqual(["public", "public", "pinax"]);
    const { RpcError } = await import("../src/rpc/errors");
    await expect(withDeepFallback(() => Promise.reject(new RpcError({ code: 3, message: "execution reverted" }, "official")), deep)).rejects.toBeInstanceOf(RpcError);
    expect(calls).toHaveLength(3);
  });

  test("a resting deep archive (after a quota or auth fault) is not asked again until its rest is over", async () => {
    let n = 0;
    const pinax = make(() => (n++, new Response("quota", { status: 429 })));
    const pub = make(slow(1, "0x1"));
    const rpc = new RpcClient([spec("official", pub.url), { ...spec("pinax", pinax.url), reserved: true }], { userAgent: "t", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 1 });
    await expect(rpc.call("eth_getProof", [], { priority: "keeper", only: "pinax", maxWaitMs: 100 })).rejects.toBeInstanceOf(UpstreamsFailed);
    const auth = make(() => (n++, new Response("no", { status: 401 })));
    const rpc2 = new RpcClient([spec("official", pub.url), { ...spec("pinax", auth.url), reserved: true }], { userAgent: "t", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 1 });
    await expect(rpc2.call("eth_getProof", [], { priority: "keeper", only: "pinax" })).rejects.toBeInstanceOf(UpstreamsFailed);
    const before = n;
    const resting = await rpc2.call("eth_getProof", [], { priority: "keeper", only: "pinax" }).catch((e: unknown) => e);
    expect(resting).toBeInstanceOf(UpstreamsFailed);
    expect((resting as UpstreamsFailed).attempts[0]!.detail).toMatch(/resting until/);
    expect(n).toBe(before); // not asked: it rests after its first fault
  });
});

describe("the live prover chain", () => {
  test("pairFor: the block pair of a second from the block-time map, in a few header reads", async () => {
    const times = new BlockTimes();
    const head = 10_000;
    let reads = 0;
    const block = async (n: number) => {
      const cached = times.header(n);
      if (cached) return cached;
      reads++;
      const b = blockAt(n) as never;
      times.keep(b);
      return b;
    };
    const tau = T0 + 990; // blocks 9,900-9,909
    // a sample a second, as each round's snapshot leaves
    for (let s = 980; s <= 1_000; s++) times.note(s * 10 + 3, T0 + s);
    const p = await pairFor(times, block, async () => blockAt(head) as never, tau);
    expect([Number(BigInt(p.b.number)), Number(BigInt(p.next.number))]).toEqual([9_909, 9_910]);
    expect(reads).toBeLessThanOrEqual(6);
    // the same second again (another pool): no read
    reads = 0;
    await pairFor(times, block, async () => blockAt(head) as never, tau);
    expect(reads).toBe(0);
    // a second not over yet
    await expect(pairFor(new BlockTimes(), block, async () => blockAt(head) as never, T0 + 2_000)).rejects.toThrow(/not over yet/);
  });

  test("snapshot: every v4 market's state and freezeDue, the readings and roots, the clock (ArbSys) in one multicall", async () => {
    const MARKET = "0x00000000000000000000000000000000000000ca" as Address;
    const ORACLE = "0x00000000000000000000000000000000000000c0" as Address;
    const ROOTS = "0x00000000000000000000000000000000000000b2" as Address;
    const AGG = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
    let calls = 0;
    const answer = (to: string, data: Hex): Hex => {
      const sel = data.slice(0, 10);
      if (to === INFRA.multicall3.toLowerCase()) return encodeAbiParameters([{ type: "uint256" }], [BigInt(T0 + 5)]);
      if (to === "0x0000000000000000000000000000000000000064") return encodeAbiParameters([{ type: "uint256" }], [50_005n]);
      if (to === MARKET.toLowerCase() && decodeFunctionData({ abi: marketAbi, data }).functionName === "state") {
        return encodeFunctionResult({
          abi: marketAbi,
          functionName: "state",
          result: { status: 0, upPot: 1n, downPot: 2n, upSupply: 3n, downSupply: 4n, upEscrowShares: 0n, downEscrowShares: 0n, escrow: 0n, totalOwed: 0n, accruedBurn: 0n, head: 5n, tail: 7n, lastTickWad: 0n, lastTime: T0, lastObs: T0, cursor: 0n, retireTime: 0, retireAnchor: 0, upEpoch: 0, downEpoch: 0, lastLossAt: 0 } as never,
        });
      }
      if (to === MARKET.toLowerCase()) return encodeAbiParameters([{ type: "bool" }], [true]);
      if (to === ORACLE.toLowerCase()) return encodeAbiParameters([{ type: "uint8" }, { type: "int24" }, { type: "uint160" }, { type: "address" }], [1, 0, 1n << 96n, "0x000000000000000000000000000000000000beef"]);
      if (to === ROOTS.toLowerCase()) return encodeAbiParameters([{ type: "bytes32" }], [`0x${"ab".repeat(32)}`]);
      throw new Error(`unexpected ${to} ${sel}`);
    };
    const rpc: BoundRpc = {
      priority: "keeper",
      call: async (method: string, params: readonly unknown[] = []) => {
        calls++;
        if (method !== "eth_call") throw new Error(`unexpected ${method}`);
        const { to, data } = params[0] as { to: string; data: Hex };
        const { args } = decodeFunctionData({ abi: AGG, data });
        return encodeFunctionResult({ abi: AGG, functionName: "aggregate3", result: args[0].map((c) => ({ success: true, returnData: answer(c.target.toLowerCase(), c.callData) })) }) as never;
      },
      callWithMeta: () => Promise.reject(new Error("no")),
      getLogs: () => Promise.reject(new Error("no")),
    };
    const times = new BlockTimes();
    const chain = liveProverChain({ rpc, chain: { id: 4663 } as never, stateRoots: ROOTS, times });
    const snap = await chain.snapshot([MARKET], [{ oracle: ORACLE, tau: T0 + 1 }], [T0 + 1]);
    expect(calls).toBe(1);
    expect(snap.clock).toEqual({ ts: T0 + 5, block: 50_005 });
    expect(snap.states.get(MARKET)).toMatchObject({ status: 0, head: 5n, tail: 7n, lastTime: T0, freezeDue: true, pots: [1n, 2n], supply: [3n, 4n] });
    expect(snap.readings.get(`${ORACLE}:${T0 + 1}`)).toMatchObject({ status: 1, poster: "0x000000000000000000000000000000000000beef" });
    expect(snap.roots.get(T0 + 1)).toBe(true);
    // the head joined the block-time map
    expect(times.bracket(T0 + 4)).toEqual({ lo: null, hi: 50_005 });
    void Secret;
  });
});
