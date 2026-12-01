// The keeper's signer (keeper/signer.ts) against a scripted fake RPC on localhost: what it signs, how it picks nonces,
// and how it settles the sends that went wrong. Nothing here reaches a real network.

import { afterEach, describe, expect, test } from "bun:test";
import { encodeAbiParameters, type Hex, keccak256, parseTransaction, recoverTransactionAddress } from "viem";
import { type AlertText, formatAlert } from "../src/alerts/format";
import { AlertNames } from "../src/alerts/names";
import { ARB_GAS_INFO } from "../src/keeper/gas";
import type { TxIntent } from "../src/keeper/loop";
import { KeySigner } from "../src/keeper/signer";
import { createLogger, silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import { Secret } from "../src/secret";
import { captureLog, eventually, fakeRpc, type ManualClock, manualClock, type RpcReply, spec } from "./fakes";

// anvil's public development account 0: a throwaway key everyone knows
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const MARKET = "0x00000000000000000000000000000000000000aa" as const;
const INTENT: TxIntent = { label: "execute 0x00…aa", to: MARKET, data: "0x12345678", gas: 150_000n };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

interface Chain {
  chainId: number;
  /** eth_getTransactionCount(pending). */
  nonce: number;
  /** eth_getTransactionCount(latest); default `nonce`. */
  latest?: number;
  minGasPrice: bigint;
  /** Raw transactions the node accepted, by hash. */
  pool: Map<Hex, Hex>;
  /** Receipts by hash; a hash in `pool` with none is pending. */
  receipts: Map<Hex, { status: Hex }>;
  /** Mine every accepted transaction at once (default), with this status. */
  mine: Hex | null;
  /** The next sends' answers, in order, before the default. */
  sendReplies: RpcReply[];
  /** The latest block's base fee (eth_getBlockByNumber latest); none: the node reports no block. */
  baseFee?: bigint;
}

function setup(o: Partial<Chain> = {}, signer: { receiptTimeoutMs?: number; now?: () => number; clock?: ManualClock; dropGraceMs?: number; stuckMs?: number } = {}) {
  const chain: Chain = { chainId: 46630, nonce: 7, minGasPrice: 30_000_000n, pool: new Map(), receipts: new Map(), mine: "0x1", sendReplies: [], ...o };
  const fake = fakeRpc((method, params) => {
    switch (method) {
      case "eth_chainId":
        return { result: `0x${chain.chainId.toString(16)}` };
      case "eth_getTransactionCount": {
        const n = params[1] === "latest" ? (chain.latest ?? chain.nonce) : chain.nonce;
        return { result: `0x${n.toString(16)}` };
      }
      case "eth_call": {
        const to = String((params[0] as { to: string }).to).toLowerCase();
        if (to !== ARB_GAS_INFO.toLowerCase()) return { error: { code: 3, message: "execution reverted" } };
        return { result: encodeAbiParameters([{ type: "uint256" }], [chain.minGasPrice]) };
      }
      case "eth_estimateGas":
        return { result: "0x186a0" };
      case "eth_sendRawTransaction": {
        const scripted = chain.sendReplies.shift();
        if (scripted) return scripted;
        const raw = params[0] as Hex;
        const hash = keccak256(raw);
        chain.pool.set(hash, raw);
        if (chain.mine) {
          chain.receipts.set(hash, { status: chain.mine });
          chain.nonce++;
        }
        return { result: hash };
      }
      case "eth_getTransactionReceipt": {
        const r = chain.receipts.get(params[0] as Hex);
        return { result: r ? { status: r.status, blockNumber: "0x10", gasUsed: "0x5208" } : null };
      }
      case "eth_getTransactionByHash":
        return { result: chain.pool.has(params[0] as Hex) ? { hash: params[0] } : null };
      case "eth_getBlockByNumber":
        return { result: chain.baseFee === undefined ? null : { number: "0x10", baseFeePerGas: `0x${chain.baseFee.toString(16)}` } };
      default:
        return { result: null };
    }
  });
  cleanups.push(() => fake.stop());
  fakes.push(fake);
  const rpc = bindRpc(new RpcClient([spec("fake", fake.url)], { userAgent: "t", log: silentLogger, probeIntervalMs: 0, retryBreathMs: 1 }), "keeper");
  const cap = captureLog();
  const alerts: string[] = [];
  const s = new KeySigner({
    rpc,
    chainId: 46630,
    key: new Secret(KEY),
    log: createLogger({ sink: cap.sink, journald: false, level: "debug" }),
    receiptTimeoutMs: signer.receiptTimeoutMs ?? 2_000,
    pollMs: 5,
    alerts: { warn: (a: AlertText) => void alerts.push(formatAlert("watch", a)), names: new AlertNames({ network: "testnet" }) },
    ...(signer.now ? { now: signer.now } : {}),
    ...(signer.clock ? { now: signer.clock.now, timers: signer.clock } : {}),
    ...(signer.dropGraceMs !== undefined ? { dropGraceMs: signer.dropGraceMs } : {}),
    ...(signer.stuckMs !== undefined ? { stuckMs: signer.stuckMs } : {}),
  });
  const sent = () => fake.calls.filter((c) => c.method === "eth_sendRawTransaction").map((c) => parseTransaction((c.params as Hex[])[0]!));
  return { chain, fake, signer: s, sent, cap, alerts };
}

const signal = () => AbortSignal.timeout(10_000);
/** The raw transaction of the i-th eth_sendRawTransaction the fake received. */
const fakeRaw = (_sent: unknown, i: number) => (fakes.at(-1)!.calls.filter((c) => c.method === "eth_sendRawTransaction")[i]!.params as Hex[])[0]!;
const fakes: ReturnType<typeof fakeRpc>[] = [];

describe("KeySigner", () => {
  test("signs an EIP-1559 transaction for the config's chain: pending nonce, the fee cap, no tip, the chore's gas", async () => {
    const { signer, sent, chain, cap } = setup();
    expect(signer.address).toBe(ADDRESS);
    const hash = await signer.send({ ...INTENT, value: 5n }, signal());
    const [t] = sent();
    expect(t).toMatchObject({ type: "eip1559", chainId: 46630, nonce: 7, to: MARKET, data: "0x12345678", value: 5n, gas: 150_000n, maxFeePerGas: 60_000_000n });
    // a zero tip is RLP's empty string, which viem parses as absent
    expect(t?.maxPriorityFeePerGas ?? 0n).toBe(0n);
    const raw = chain.pool.get(hash)!;
    expect(keccak256(raw)).toBe(hash);
    expect(await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` })).toBe(ADDRESS);
    // the key never reaches a log line
    expect(cap.lines.join("\n")).not.toContain(KEY.slice(2));
  });

  test("a send that names a tip pays it (Elysium orders by priority fee), never above its fee cap", async () => {
    const { signer, sent } = setup();
    await signer.send({ ...INTENT, tipWei: 10_000_000n }, signal());
    await signer.send({ ...INTENT, tipWei: 10n ** 12n }, signal());
    const [a, b] = sent();
    expect(a).toMatchObject({ maxFeePerGas: 60_000_000n, maxPriorityFeePerGas: 10_000_000n });
    expect(b).toMatchObject({ maxFeePerGas: 60_000_000n, maxPriorityFeePerGas: 60_000_000n });
  });

  test("no gas from the chore: its own estimate plus 25%; the fee cap's 0.04 gwei floor", async () => {
    const { signer, sent } = setup({ minGasPrice: 1_000_000n });
    await signer.send({ ...INTENT, gas: undefined }, signal());
    expect(sent()[0]).toMatchObject({ gas: 125_000n, maxFeePerGas: 40_000_000n });
  });

  test("prices by twice the latest base fee in a spike (Nitro refuses a fee cap under the base fee), under the lane's ceiling", async () => {
    // the minimum is 0.02 gwei, the base fee 0.5 gwei: the old cap (0.04 gwei) was refused; now 1 gwei
    const spike = setup({ minGasPrice: 20_000_000n, baseFee: 500_000_000n });
    await spike.signer.send(INTENT, signal());
    expect(spike.sent()[0]!.maxFeePerGas).toBe(1_000_000_000n);
    // a lane's ceiling (KEEPER_MAX_FEE_GWEI on the send lane) caps it
    const capped = setup({ minGasPrice: 20_000_000n, baseFee: 2_000_000_000n });
    await capped.signer.send({ ...INTENT, maxFee: 3_000_000_000n }, signal());
    expect(capped.sent()[0]!.maxFeePerGas).toBe(3_000_000_000n);
    // quiet: the floor (and 2 × the minimum) as before
    const quiet = setup({ minGasPrice: 20_000_000n, baseFee: 10_000_000n });
    await quiet.signer.send(INTENT, signal());
    expect(quiet.sent()[0]!.maxFeePerGas).toBe(40_000_000n);
  });

  test("a last-chance send (lift) is priced at the fee its chore set, even above twice the base fee; its status is in /health", async () => {
    // base fee 1 gwei: the round's cap is 2 gwei; a lift of 3× (PROVER_LIFT_MULTIPLE=3) asks 3 gwei and gets it
    const l = setup({ minGasPrice: 20_000_000n, baseFee: 1_000_000_000n });
    expect(l.signer.status()).toEqual({ inFlight: 0, nextNonce: null, oldestMs: null });
    await l.signer.send({ ...INTENT, maxFee: 3_000_000_000n, lift: true }, signal());
    expect(l.sent()[0]!.maxFeePerGas).toBe(3_000_000_000n);
    // not a lift: the round's cap holds it at 2 × the base fee
    await l.signer.send({ ...INTENT, maxFee: 3_000_000_000n }, signal());
    expect(l.sent()[1]!.maxFeePerGas).toBe(2_000_000_000n);
    expect(l.signer.status()).toMatchObject({ inFlight: 0, nextNonce: 9 });
  });

  test("a stuck send's replacement never goes above its lane's ceiling, so the balance a node asks for stays bounded", async () => {
    let now = 1_000_000;
    const { signer, sent } = setup({ mine: null, baseFee: 100_000_000n }, { receiptTimeoutMs: 30, now: () => now });
    await signer.send({ ...INTENT, maxFee: 300_000_000n }, signal());
    for (let i = 0; i < 4; i++) {
      now += 30_000;
      await expect(signer.send(INTENT, signal())).rejects.toThrow(/still pending/);
    }
    // 2 × 0.1 gwei base fee = 0.2 gwei; doubled 0.4 > the 0.3 ceiling: replaced once at 0.3, then no higher
    expect(sent().map((t) => t.maxFeePerGas)).toEqual([200_000_000n, 300_000_000n]);
  });

  test("refuses to sign for an RPC on another chain", async () => {
    const { signer, sent } = setup({ chainId: 4663 });
    await expect(signer.send(INTENT, signal())).rejects.toThrow("the RPC serves chain 4663, not 46630: nothing sent");
    expect(sent()).toEqual([]);
  });

  test("consecutive sends take consecutive nonces, even from an upstream that lags behind them", async () => {
    const { signer, sent, chain } = setup();
    await Promise.all([signer.send(INTENT, signal()), signer.send(INTENT, signal())]);
    // the node's count now lags: it says 7 again
    chain.nonce = 7;
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([7, 8, 9]);
  });

  test('"already known": another upstream took it first, so it is sent', async () => {
    const { signer, chain } = setup({ sendReplies: [{ error: { code: -32000, message: "already known" } }], mine: null });
    // the node answered with an error, but holds it: the receipt comes a little later
    const p = signer.send(INTENT, signal());
    await eventually(() => signer.inFlight !== null);
    const hash = signer.inFlight!.hash;
    expect(signer.inFlight!.nonce).toBe(7);
    chain.receipts.set(hash, { status: "0x1" });
    expect(await p).toBe(hash);
    expect(signer.inFlight).toBeNull();
  });

  test('"nonce too low": the nonce is read again and the send goes once more', async () => {
    const { signer, sent } = setup({ sendReplies: [{ error: { code: -32000, message: "nonce too low: next nonce 9, tx nonce 7" } }] });
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([7, 8]);
  });

  test("a transaction that reverts on chain throws, naming the hash", async () => {
    const { signer } = setup({ mine: "0x0" });
    await expect(signer.send(INTENT, signal())).rejects.toThrow(/execute 0x00…aa: reverted on chain in block 16 \(0x[0-9a-f]{64}\)/);
  });

  test("no receipt in time: the next send waits while it is pending, and reuses its nonce once it was dropped", async () => {
    const { signer, chain, sent } = setup({ mine: null }, { receiptTimeoutMs: 30 });
    const first = await signer.send(INTENT, signal());
    expect(signer.inFlight).toMatchObject({ hash: first, nonce: 7 });
    // still in the pool: refused
    await expect(signer.send(INTENT, signal())).rejects.toThrow(/an earlier send .* is still pending: nothing sent/);
    expect(sent().length).toBe(1);
    // dropped: its nonce is free again
    chain.pool.delete(first);
    chain.mine = "0x1";
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([7, 7]);
    expect(signer.inFlight).toBeNull();
  });

  test("pending past stuckMs (25 s) with its nonce spent (mined unseen, or taken): cleared with an alert, and the next send goes", async () => {
    let now = 1_000_000;
    const { signer, chain, sent, alerts } = setup({ mine: null }, { receiptTimeoutMs: 30, now: () => now });
    const first = await signer.send(INTENT, signal());
    // a provider keeps answering the hash, with no receipt
    now += 10_000;
    await expect(signer.send(INTENT, signal())).rejects.toThrow(/still pending: nothing sent/);
    now += 50_000;
    chain.latest = 8;
    chain.nonce = 8;
    chain.mine = "0x1";
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([7, 8]);
    expect(alerts.join("\n")).toContain("Watch: a keeper transaction was cleared: its nonce is used");
    expect(alerts.join("\n")).toContain("was sent at nonce 7, but it stayed pending 1 min and that nonce is now used by another transaction");
    expect(alerts.join("\n")).toContain(`tx https://elysium.kinetiq.xyz/testnet-explorer/tx/${first}`);
    expect(signer.inFlight).toBeNull();
  });

  test("a nonce handed out above the chain's next one (a node's pending count ahead of the chain): past stuckMs every send in flight is dropped and the nonce starts again from the chain", async () => {
    let now = 1_000_000;
    // the node says 12 are pending while the chain has mined 7: nothing at 12 can ever mine
    const { signer, chain, sent, cap } = setup({ mine: null, nonce: 12, latest: 7 }, { receiptTimeoutMs: 30, now: () => now });
    await signer.send(INTENT, signal()).catch(() => undefined);
    now += 30_000;
    chain.mine = "0x1";
    chain.nonce = 12; // still ahead: the next nonce must come from the chain's own count
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([12, 7]);
    expect(cap.lines.join("\n")).toContain("the sends in flight sit above the chain's next nonce");
    expect(signer.inFlight).toBeNull();
  });

  test("pending past stuckMs with its nonce unspent: signed again at that nonce at twice the fee cap, then the next send goes", async () => {
    let now = 1_000_000;
    const { signer, chain, sent, alerts } = setup({ mine: null }, { receiptTimeoutMs: 30, now: () => now });
    await signer.send(INTENT, signal());
    // under 25 s: still waiting, nothing re-signed
    now += 20_000;
    await expect(signer.send(INTENT, signal())).rejects.toThrow(/still pending: nothing sent/);
    expect(sent().length).toBe(1);
    now += 10_000;
    chain.mine = "0x1";
    await signer.send(INTENT, signal());
    const [a, b, c] = sent();
    expect([a, b, c].map((t) => [t?.nonce, t?.maxFeePerGas, t?.data, t?.gas])).toEqual([
      [7, 60_000_000n, "0x12345678", 150_000n],
      [7, 120_000_000n, "0x12345678", 150_000n],
      [8, 60_000_000n, "0x12345678", 150_000n],
    ]);
    expect(alerts.filter((x) => x.includes("stayed pending at nonce 7, so it went out again at a fee cap of 0.12 gwei")).length).toBe(1);
  });

  test("KEEPER_STUCK_MS sets how long a send may stay pending before it is replaced", async () => {
    let now = 1_000_000;
    const { signer, chain, sent } = setup({ mine: null }, { receiptTimeoutMs: 30, now: () => now, stuckMs: 120_000 });
    await signer.send(INTENT, signal());
    now += 60_000;
    await expect(signer.send(INTENT, signal())).rejects.toThrow(/still pending/);
    now += 61_000;
    chain.mine = "0x1";
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.maxFeePerGas)).toEqual([60_000_000n, 120_000_000n, 60_000_000n]);
  });

  test("a replacement that stays pending too keeps refusing; the fee cap doubles up to 4× the current one, then stops", async () => {
    let now = 1_000_000;
    const { signer, sent, alerts } = setup({ mine: null }, { receiptTimeoutMs: 30, now: () => now });
    await signer.send(INTENT, signal());
    for (let i = 0; i < 6; i++) {
      now += 30_000;
      await expect(signer.send(INTENT, signal())).rejects.toThrow(/still pending: nothing sent/);
    }
    expect(sent().map((t) => t.maxFeePerGas)).toEqual([60_000_000n, 120_000_000n, 240_000_000n]);
    expect(new Set(sent().map((t) => t.nonce))).toEqual(new Set([7]));
    // one alert for the stuck nonce, not one per replacement
    expect(alerts.length).toBe(1);
  });

  test("no receipt in time, then mined: the next send takes the next nonce", async () => {
    const { signer, chain, sent } = setup({ mine: null }, { receiptTimeoutMs: 30 });
    const first = await signer.send(INTENT, signal());
    chain.receipts.set(first, { status: "0x1" });
    chain.nonce = 8;
    chain.mine = "0x1";
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([7, 8]);
  });

  test("a send no upstream answered is kept in flight: the next send settles it before it signs", async () => {
    const { signer, chain, sent } = setup({ sendReplies: [new Response("bad gateway", { status: 502 }), new Response("bad gateway", { status: 502 })] });
    await expect(signer.send(INTENT, signal())).rejects.toThrow("no upstream answered the send");
    expect(signer.inFlight?.nonce).toBe(7);
    // it never reached a node: dropped, nonce 7 again
    expect(chain.pool.size).toBe(0);
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([7, 7, 7]);
  });

  test("pipelined: a batch goes out at consecutive nonces before any receipt, one nonce read and one fee cap read, receipts awaited together", async () => {
    const { signer, chain, fake, sent } = setup({ mine: null });
    signer.newRound();
    const batch = [];
    for (let i = 0; i < 4; i++) batch.push(await signer.submit({ ...INTENT, label: `execute ${i}` }, signal()));
    // all four broadcast, none mined yet
    expect(sent().map((t) => t.nonce)).toEqual([7, 8, 9, 10]);
    expect(signer.pending.map((p) => p.nonce)).toEqual([7, 8, 9, 10]);
    for (const b of batch) chain.receipts.set(b.hash, { status: "0x1" });
    expect(await Promise.all(batch.map((b) => b.mined))).toEqual(batch.map((b) => b.hash));
    expect(fake.calls.filter((c) => c.method === "eth_getTransactionCount").length).toBe(1);
    expect(fake.calls.filter((c) => c.method === "eth_call").length).toBe(1);
    expect(signer.inFlight).toBeNull();
    // the next round reads the fee cap again
    signer.newRound();
    chain.mine = "0x1";
    chain.nonce = 11;
    await signer.send(INTENT, signal());
    expect(fake.calls.filter((c) => c.method === "eth_call").length).toBe(2);
    expect(sent().at(-1)?.nonce).toBe(11);
  });

  test("pipelined: a dropped nonce is sent again before the one after it counts", async () => {
    const { signer, chain, sent, cap } = setup({ mine: null }, { dropGraceMs: 0 });
    const a = await signer.submit({ ...INTENT, label: "execute a" }, signal());
    const b = await signer.submit({ ...INTENT, label: "execute b" }, signal());
    // b has a receipt (as if it could mine), but a, below it, was dropped: b may not count before a is in
    chain.receipts.set(b.hash, { status: "0x1" });
    chain.pool.delete(a.hash);
    const order: string[] = [];
    const pa = a.mined.then((h) => order.push("a") && h);
    const pb = b.mined.then((h) => order.push("b") && h);
    await eventually(() => sent().length === 3);
    // the very transaction a was, at nonce 7, again
    expect(sent().map((t) => t.nonce)).toEqual([7, 8, 7]);
    expect(keccak256(fakeRaw(sent, 2))).toBe(a.hash);
    chain.receipts.set(a.hash, { status: "0x1" });
    expect([await pa, await pb]).toEqual([a.hash, b.hash]);
    expect(order).toEqual(["a", "b"]);
    expect(cap.lines.join("\n")).toContain("sent again at its nonce");
  });

  test("pipelined: a revert mid-batch rejects that send alone; the others are sent", async () => {
    const { signer, chain } = setup({ mine: null });
    const batch = [];
    for (let i = 0; i < 3; i++) batch.push(await signer.submit({ ...INTENT, label: `execute ${i}` }, signal()));
    batch.forEach((b, i) => chain.receipts.set(b.hash, { status: i === 1 ? "0x0" : "0x1" }));
    const out = await Promise.allSettled(batch.map((b) => b.mined));
    expect(out.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(String((out[1] as PromiseRejectedResult).reason)).toMatch(/execute 1: reverted on chain in block 16/);
    expect(signer.inFlight).toBeNull();
  });

  test("a refused send (insufficient funds) throws and keeps no nonce", async () => {
    const { signer, sent } = setup({ sendReplies: [{ error: { code: -32000, message: "insufficient funds for gas * price + value" } }] });
    await expect(signer.send(INTENT, signal())).rejects.toThrow("refused: RpcError: insufficient funds");
    expect(signer.inFlight).toBeNull();
    await signer.send(INTENT, signal());
    expect(sent().map((t) => t.nonce)).toEqual([7, 7]);
  });
});

describe("free passes and a spent nonce", () => {
  // From the review: a stale send whose re-send answered "nonce too low" was taken as sent, forever: it held every
  // later send ("still pending") until a restart.
  test("a stale send whose nonce another transaction spent, with a later stale send behind it, is cleared and sending goes on", async () => {
    // A manual clock drives every timer the signer has (the receipt timeouts and the background receipt poll), and
    // the test never advances it: the only passes are the submits' own, in order, whatever the machine's load. (On
    // real timers a busy CI could let the 2 s receipt timeout or the 5 ms poll run between the submits, replace the
    // nonce-8 send and wait for its receipt, so this test once ran past the 5 s limit.)
    const clock = manualClock();
    const { signer, chain, alerts, sent } = setup({ mine: null }, { clock, stuckMs: 25_000 });
    const ac = new AbortController();
    const b0 = await signer.submit!(INTENT, ac.signal);
    const b1 = await signer.submit!({ ...INTENT, data: "0x87654321" }, ac.signal);
    ac.abort(new Error("chore timed out"));
    await b0.mined.catch(() => undefined);
    await b1.mined.catch(() => undefined);
    // nonce 7 went to another transaction; neither of ours is known any more; nonce 8 is free
    chain.pool.clear();
    chain.latest = 8;
    chain.nonce = 8;
    // the re-send of our nonce-7 transaction is refused as nonce too low
    chain.sendReplies.push({ error: { code: -32000, message: "nonce too low: next nonce 8, tx nonce 7" } });
    const errs: string[] = [];
    // the manual clock never advances, so these sends' receipts never come: their signal is this test's own, ended
    // below, and each `mined` is handled (a real timeout would reject them after the test, unhandled)
    const keep = new AbortController();
    const mined: Promise<unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      try {
        const r = await signer.submit!({ ...INTENT, data: "0xaaaaaaaa" }, keep.signal);
        mined.push(r.mined.catch(() => undefined));
        errs.push("ok");
      } catch (e) {
        errs.push((e as Error).message.slice(0, 60));
      }
    }
    expect(errs).toEqual(["ok", "ok", "ok"]);
    // the spent nonce 7 was cleared with an alert, the dropped 8 given back and taken by the next send
    expect(signer.pending.map((p) => p.nonce)).toEqual([8, 9, 10]);
    expect(alerts.join("\n")).toMatch(/was sent at nonce 7, but .* that nonce is now used/);
    // exactly: nonces 7 and 8, nonce 7 once more (refused: spent), then 8, 9 and 10; no replacement went out
    expect(sent().map((x) => x.nonce)).toEqual([7, 8, 7, 8, 9, 10]);
    expect(clock.now()).toBe(1_000_000);
    keep.abort(new Error("test over"));
    await Promise.all(mined);
  });
});
