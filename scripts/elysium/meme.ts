// The memecoin probes behind docs/params-elysium.md's "Memecoins" section (bun scripts/elysium/probe.ts --meme).
// Read-only, from public endpoints: Solana's public RPC, Robinhood Chain's official endpoint (logs) and PublicNode
// (calls and proofs: it keeps state only ~64 blocks back, so each mark is proven as soon as its second is over),
// Kinetiq's public Elysium endpoints. Each probe returns its checks' data and a fixture (services/box/test/fixtures/meme).
//
// - pumpswap: a graduated pump.fun coin's canonical PumpSwap pool (WSOL quote), its two vaults' finalized histories
//   over a window, and the pool's price at every 5 s mark (scripts/elysium/pumpswap.ts, the Solana line's rule), with the
//   readings a 15 s and a 60 s averaging window would sign.
// - pons: a graduated Pons V2 coin on Robinhood Chain (native ETH as currency0): its factory record and hook launch, the
//   canonical rule's conditions (V4MarketFactory._canonical, PonsV2.sol), its slot0 proven at each 5 s mark of a window
//   from a header pair (the SDK's proveSlot0), and the pool's Swap logs as a cross-check of each proven tick.
// - montra: what `stage` means, the sell-side fee and the early-buy window, on live launches and in the hook's code.
// - testnetV4: the Uniswap v4 PoolManagers on testnet 99801 (every emitter of v4's Initialize event, its code against
//   Robinhood Chain's PoolManager build).

import { PONS, UNISWAP, type PoolKey } from "@sagitta/config";
import { ELYSIUM, MONTRA } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { base58Encode, meanTickWad, nodeHeaders, pairForSecond, poolId, priceTickWad, proveSlot0, tickAnswer, type V4Proof } from "@sagitta/sdk";
import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, keccak256, pad, parseAbi, stringToHex, toFunctionSelector, toHex, type Address, type Hex } from "viem";
import { OFFICIAL, PUBLICNODE, Rpc } from "../lib/rpc";
import { SOLANA_PUBLIC } from "./finality";
import { canonicalRefusal, ledgerTx, loadTx, poolFacts, priceAt, PUMPSWAP, pumpswapCanonical, pumpswapEventsOf, storeTx, type LedgerTx, type PoolFacts, type RawTx, type StoredTx } from "./pumpswap";

export type Check = (name: string, ok: boolean, detail: string) => void;

const WAD = 10n ** 18n;
const hex = (n: bigint | number): Hex => toHex(n);
const floor5 = (t: number) => Math.floor(t / 5) * 5;
const ceil5 = (t: number) => Math.ceil(t / 5) * 5;

// ---------------------------------------------------------------------------------------------------------------
// The averaging window (docs/params-elysium.md, "Memecoins"): marks every 5 s, the mean tick of the last n marks
// ---------------------------------------------------------------------------------------------------------------

/** The mean of n marks' ticks, truncated toward zero as Solidity's signed `/` truncates (the SDK's pool kernel). */
export const meanTick = (ticks: readonly bigint[]): bigint => meanTickWad(ticks);

/** A tick as its price, 1e18-scaled: expWad(tick × ln 1.0001) (the SDK's pool kernel). */
export const tickPriceWad = (tickWad: bigint): bigint => tickAnswer(tickWad);

/** The readings a window of `n` marks gives at each grid time T whose marks T − 5(n − 1) … T all have a tick. */
export function readings(marks: readonly { readonly m: number; readonly tickWad: bigint | null }[], n: number): { T: number; tickWad: bigint }[] {
  const by = new Map(marks.map((x) => [x.m, x.tickWad]));
  const out: { T: number; tickWad: bigint }[] = [];
  for (const { m: T } of marks) {
    const ticks: bigint[] = [];
    for (let k = 0; k < n; k++) {
      const t = by.get(T - 5 * (n - 1 - k));
      if (t === undefined || t === null) break;
      ticks.push(t);
    }
    if (ticks.length === n) out.push({ T, tickWad: meanTick(ticks) });
  }
  return out;
}

/** The largest move between neighbours in a series, in ticks (1e18-scaled in, plain out). */
const maxStep = (xs: readonly bigint[]) => xs.slice(1).reduce((m, x, i) => Math.max(m, Math.abs(Number((x - xs[i]!) / 10n ** 14n)) / 1e4), 0);

// ---------------------------------------------------------------------------------------------------------------
// PumpSwap (Solana)
// ---------------------------------------------------------------------------------------------------------------

const sol = new Rpc(SOLANA_PUBLIC);
/** getTransaction on the public endpoint answers 429 above about one a second. */
const solTx = new Rpc({ ...SOLANA_PUBLIC, name: "solana public (transactions)", minIntervalMs: 1_100 });
/** At most this many transactions are fetched for one pool's window; a busier pool is passed over for the next. */
const MAX_TXS = 400;
/** History read before the window's first mark, for each vault's newest balance and the quote vault's newest anchor. */
const LOOKBACK_S = 30;

type SigInfo = { signature: string; slot: number; err: unknown; blockTime: number | null };

async function account(addr: string): Promise<{ owner: string; data: Uint8Array; slot: number } | null> {
  const r = await sol.call<{ context: { slot: number }; value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [addr, { encoding: "base64", commitment: "finalized" }]);
  return r.value ? { owner: r.value.owner, data: Uint8Array.from(Buffer.from(r.value.data[0], "base64")), slot: r.context.slot } : null;
}

const getTx = (sig: string) => solTx.call<RawTx | null>("getTransaction", [sig, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);

type Acct = { owner: string; data: Uint8Array; slot: number };

/** The canonical WSOL pools of pump.fun graduates among PumpSwap's newest finalized trades, busiest first. */
async function pumpCandidates(check: Check): Promise<{ facts: PoolFacts; acct: Acct }[]> {
  const sigs = await sol.call<SigInfo[]>("getSignaturesForAddress", [PUMPSWAP.program, { commitment: "finalized", limit: 40 }]);
  const count = new Map<string, number>();
  for (const s of sigs.filter((x) => !x.err).slice(0, 12)) {
    const t = ledgerTx(s.signature, await getTx(s.signature));
    if (!t) continue;
    for (const e of t.events) {
      if (e.program !== PUMPSWAP.program || e.data.length < 8 + 144) continue;
      const disc = Buffer.from(e.data.subarray(0, 8)).toString("hex");
      if (disc !== "67f4521f2cf57777" && disc !== "3e2f370aa503dc2a") continue;
      const pool = base58Encode(e.data.subarray(8 + 112, 8 + 144));
      count.set(pool, (count.get(pool) ?? 0) + 1);
    }
  }
  const out: { facts: PoolFacts; acct: Acct }[] = [];
  for (const [pool] of [...count].sort((a, b) => b[1] - a[1])) {
    const acct = await account(pool);
    if (!acct) continue;
    const f = poolFacts(pool, acct.owner, acct.data);
    if ("refused" in f || f.mint1 !== PUMPSWAP.wsol || !f.mint0.endsWith("pump")) continue;
    if (canonicalRefusal(f, f.mint0, f.mint1) === null) out.push({ facts: f, acct });
  }
  if (!out.length) check("a canonical pump.fun pool among PumpSwap's newest trades", false, `${count.size} pools traded, none a pump.fun graduate's canonical WSOL pool`);
  return out;
}

/** A vault's finalized signatures with block times in [from, to], newest first, paging back as far as needed. */
async function history(vault: string, from: number, to: number): Promise<SigInfo[]> {
  const out: SigInfo[] = [];
  let before: string | undefined;
  for (let page = 0; page < 20; page++) {
    const sigs = await sol.call<SigInfo[]>("getSignaturesForAddress", [vault, { commitment: "finalized", limit: 1000, ...(before ? { before } : {}) }]);
    if (!sigs.length) break;
    for (const s of sigs) if (s.blockTime !== null && s.blockTime >= from && s.blockTime <= to) out.push(s);
    const last = sigs[sigs.length - 1]!;
    if (last.blockTime !== null && last.blockTime < from) break;
    before = last.signature;
  }
  return out;
}

export interface PumpswapResult {
  readonly fixture: unknown;
  readonly marks: readonly { m: number; tickWad: bigint | null }[];
  readonly w15: readonly { T: number; tickWad: bigint }[];
  readonly w60: readonly { T: number; tickWad: bigint }[];
}

export async function pumpswapProbe(o: { mint?: string; windowS: number; check: Check }): Promise<PumpswapResult> {
  const { check } = o;
  let candidates: { facts: PoolFacts; acct: Acct }[];
  if (o.mint) {
    const { pool } = pumpswapCanonical(o.mint, PUMPSWAP.wsol);
    const a = await account(pool);
    if (!a) throw new Error(`${o.mint} has no graduated PumpSwap pool (${pool} does not exist)`);
    const f = poolFacts(pool, a.owner, a.data);
    if ("refused" in f) throw new Error(f.refused);
    candidates = [{ facts: f, acct: a }];
  } else candidates = await pumpCandidates(check);
  // the window ends at the newest whole 5 s mark at or before the finalized tip's block time, less 2 s for stragglers
  const tipSlot = await sol.call<number>("getSlot", [{ commitment: "finalized" }]);
  const tipTime = await sol.call<number>("getBlockTime", [tipSlot]);
  const end = floor5(tipTime - 2);
  const first = end - o.windowS + 5;
  const lookback = LOOKBACK_S;
  let picked: { facts: PoolFacts; acct: Acct; qs: SigInfo[]; bs: SigInfo[]; sigs: string[] } | null = null;
  for (const c of candidates) {
    const [qs, bs] = [await history(c.facts.vault1, first - lookback, end), await history(c.facts.vault0, first - lookback, end)];
    const sigs = [...new Set([...qs, ...bs].filter((x) => !x.err).map((x) => x.signature))];
    if (sigs.length <= MAX_TXS || o.mint) {
      picked = { ...c, qs, bs, sigs };
      break;
    }
    console.log(`  passing over ${c.facts.pool}: ${sigs.length} transactions in the window, more than ${MAX_TXS}`);
  }
  if (!picked) throw new Error(`every candidate pool had more than ${MAX_TXS} transactions in the window`);
  const { facts, acct, qs, bs, sigs } = picked;
  const want = pumpswapCanonical(facts.mint0, facts.mint1);
  const refusal = canonicalRefusal(facts, facts.mint0, facts.mint1);
  check("PumpSwap: the coin's canonical pool (index 0, its pool-authority PDA as creator, re-deriving)", refusal === null, refusal ?? `${facts.mint0} in WSOL: pool ${facts.pool}, pool authority ${want.poolAuthority}`);
  check("PumpSwap: a pump.fun graduate quoted in WSOL", facts.mint1 === PUMPSWAP.wsol && facts.mint0.endsWith("pump"), `base ${facts.mint0}, quote ${facts.mint1}`);
  const mint = await account(facts.mint0);
  const decimals = mint && mint.data.length >= 45 ? mint.data[44]! : 6;
  const txs = new Map<string, LedgerTx>();
  for (const s of sigs) {
    const t = ledgerTx(s, await getTx(s));
    if (t) txs.set(s, t);
  }
  const quoteHistory = qs.filter((s) => txs.has(s.signature)).map((s) => txs.get(s.signature)!);
  const baseHistory = bs.filter((s) => txs.has(s.signature)).map((s) => txs.get(s.signature)!);
  const marks: { m: number; num: bigint | null; den: bigint | null; tickWad: bigint | null; refused?: string }[] = [];
  for (let m = first; m <= end; m += 5) {
    const p = priceAt(facts, quoteHistory, baseHistory, m);
    if ("refused" in p) marks.push({ m, num: null, den: null, tickWad: null, refused: p.refused });
    else marks.push({ m, num: p.num, den: p.den, tickWad: priceTickWad(p.num, p.den) });
  }
  const priced = marks.filter((x) => x.tickWad !== null);
  check("PumpSwap: every mark of the window priced from the vaults' finalized history", priced.length === marks.length, `${priced.length} of ${marks.length} marks over ${o.windowS} s, from ${txs.size} finalized transactions (${quoteHistory.length} on the quote vault, ${baseHistory.length} on the base vault)${marks.find((x) => x.refused)?.refused ? `; refused: ${marks.find((x) => x.refused)!.refused}` : ""}`);
  const trades = quoteHistory.filter((t) => t.blockTime >= first - 5 && t.blockTime <= end && pumpswapEventsOf(facts, t).some((e) => e.name === "pumpBuy" || e.name === "pumpSell")).length;
  const w15 = readings(marks, 3);
  const w60 = readings(marks, 12);
  const human = (tw: bigint) => Number(tickPriceWad(tw)) / 1e18 / 10 ** (9 - decimals);
  if (priced.length) {
    const ticks = priced.map((x) => x.tickWad!);
    check(
      "PumpSwap: the marks and the readings",
      true,
      `${trades} trades in the window; price ${human(ticks[0]!).toExponential(4)} → ${human(ticks[ticks.length - 1]!).toExponential(4)} SOL per coin; largest move between marks ${maxStep(ticks).toFixed(1)} ticks; ${w15.length} readings at 15 s (3 marks), ${w60.length} at 60 s (12 marks)`,
    );
  }
  const fixture = {
    description:
      "A graduated pump.fun coin's canonical PumpSwap pool and its two vaults' finalized histories (each newest first, as getSignaturesForAddress orders them), every transaction cut to what the price rule reads (the vaults' post balances and this pool's PumpSwap events), with the price at each 5 s mark and the readings of a 15 s (3 marks) and a 60 s (12 marks) window. Solana mainnet's public RPC, finalized. Written by scripts/elysium/probe.ts --meme --record.",
    recordedAt: new Date().toISOString(),
    finalized: { slot: tipSlot, blockTime: tipTime },
    pool: { address: facts.pool, owner: acct.owner, slot: acct.slot, data: Buffer.from(acct.data).toString("base64"), facts, canonical: want, coinDecimals: decimals },
    window: { first, end, stepS: 5, lookbackS: lookback },
    quoteHistory: quoteHistory.map((t) => t.signature),
    baseHistory: baseHistory.map((t) => t.signature),
    txs: Object.fromEntries([...txs].map(([s, t]) => [s, storeTx(facts, t)])) as Record<string, StoredTx>,
    marks: marks.map((x) => ({ m: x.m, num: x.num?.toString() ?? null, den: x.den?.toString() ?? null, tickWad: x.tickWad?.toString() ?? null, ...(x.refused ? { refused: x.refused } : {}) })),
    readings: { w15: w15.map((r) => ({ T: r.T, tickWad: r.tickWad.toString() })), w60: w60.map((r) => ({ T: r.T, tickWad: r.tickWad.toString() })) },
  };
  return { fixture, marks, w15, w60 };
}

/** A recorded PumpSwap fixture's marks recomputed from its transactions alone (for meme.test.ts). */
export function replayPumpswap(f: {
  pool: { facts: PoolFacts };
  window: { first: number; end: number };
  quoteHistory: string[];
  baseHistory: string[];
  txs: Record<string, StoredTx>;
}): { m: number; tickWad: bigint | null }[] {
  const q = f.quoteHistory.map((s) => loadTx(f.txs[s]!));
  const b = f.baseHistory.map((s) => loadTx(f.txs[s]!));
  const out: { m: number; tickWad: bigint | null }[] = [];
  for (let m = f.window.first; m <= f.window.end; m += 5) {
    const p = priceAt(f.pool.facts, q, b, m);
    out.push({ m, tickWad: "refused" in p ? null : priceTickWad(p.num, p.den) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Pons V2 (Robinhood Chain)
// ---------------------------------------------------------------------------------------------------------------

const rhLogs = new Rpc(OFFICIAL);
const rhState = new Rpc(PUBLICNODE);

const SWAP = keccak256(stringToHex("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"));
const ethCall = (rpc: Rpc, to: Address, data: Hex, block: Hex | "latest" = "latest") => rpc.call<Hex>("eth_call", [{ to, data }, block]);
const word = (r: Hex, i: number) => BigInt(`0x${r.slice(2 + 64 * i, 2 + 64 * (i + 1))}`);
const int24 = (w: bigint) => Number(BigInt.asIntN(24, w));

export interface PonsRecord {
  readonly exists: boolean;
  readonly pairToken: Address;
  readonly poolFee: number;
  readonly tickSpacing: number;
  readonly creatorTaxBps: number;
  readonly phase: number;
}

/** factory.getLaunchedToken(coin), read as PonsV2.tryLaunch reads its 15 words. */
export async function launchOf(factory: Address, coin: Address): Promise<PonsRecord & { raw: Hex }> {
  const r = await ethCall(rhState, factory, encodeFunctionData({ abi: parseAbi(["function getLaunchedToken(address)"]), args: [coin] }));
  if (r.length !== 2 + 64 * 15) throw new Error(`getLaunchedToken answered ${(r.length - 2) / 2} bytes, not 480`);
  return { exists: word(r, 14) === 1n, pairToken: `0x${word(r, 4).toString(16).padStart(40, "0")}` as Address, poolFee: Number(word(r, 6)), tickSpacing: int24(word(r, 7)), creatorTaxBps: Number(word(r, 8)), phase: Number(word(r, 10)), raw: r };
}

/** hook.launches(poolId), read as PonsV2.hookLaunch reads its 13 words. */
export async function hookLaunchOf(hook: Address, id: Hex): Promise<{ registered: boolean; memecoin: Address; quoteToken: Address; creatorTaxBps: number; hookFeeBps: number; raw: Hex }> {
  const r = await ethCall(rhState, hook, encodeFunctionData({ abi: parseAbi(["function launches(bytes32)"]), args: [id] }));
  if (r.length !== 2 + 64 * 13) throw new Error(`launches answered ${(r.length - 2) / 2} bytes, not 416`);
  const addr = (w: bigint) => `0x${w.toString(16).padStart(40, "0")}` as Address;
  return { registered: word(r, 0) === 1n, memecoin: addr(word(r, 2)), quoteToken: addr(word(r, 3)), creatorTaxBps: Number(word(r, 7)), hookFeeBps: Number(word(r, 10)), raw: r };
}

type RawLog = { address: Address; topics: Hex[]; data: Hex; blockNumber: Hex; logIndex: Hex; transactionHash: Hex };
const swapOf = (l: RawLog) => {
  const [amount0, amount1, sqrtPriceX96, liquidity, tick, fee] = decodeAbiParameters([{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }], l.data);
  return { block: Number(BigInt(l.blockNumber)), logIndex: Number(BigInt(l.logIndex)), tx: l.transactionHash, amount0: amount0.toString(), amount1: amount1.toString(), sqrtPriceX96: sqrtPriceX96.toString(), liquidity: liquidity.toString(), tick, fee };
};

/**
 * The busiest graduated native-ETH Pons V2 pool over Robinhood Chain's last `span` blocks, by the stack hooks' own events
 * (each names its pool as topic 1; the busiest v4 pools on the chain are other launchpads'), checked with hook.launches.
 */
async function pickPons(span: number, check: Check): Promise<{ coin: Address; stack: number; id: Hex; events: number }> {
  const head = Number(BigInt(await rhLogs.call<Hex>("eth_blockNumber", [])));
  const count = new Map<string, number>();
  for (const [i, s] of PONS.v2.stacks.entries()) {
    const logs = await rhLogs.call<RawLog[]>("eth_getLogs", [{ address: s.hook, fromBlock: hex(head - span), toBlock: hex(head) }]);
    for (const l of logs) if (l.topics[1]) count.set(`${i}:${l.topics[1]}`, (count.get(`${i}:${l.topics[1]}`) ?? 0) + 1);
  }
  for (const [k, n] of [...count].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    const [i, id] = [Number(k.split(":")[0]), k.split(":")[1] as Hex];
    const h = await hookLaunchOf(PONS.v2.stacks[i]!.hook as Address, id).catch(() => null);
    if (h?.registered && BigInt(h.quoteToken) === 0n) return { coin: h.memecoin, stack: i, id, events: n };
  }
  check("a graduated native-ETH Pons V2 pool among the Pons hooks' recent events", false, `${count.size} pools in ${span} blocks, none a Pons V2 launch quoted in ETH`);
  throw new Error("no Pons V2 pool found");
}

export interface PonsResult {
  readonly fixture: unknown;
  readonly marks: readonly { m: number; tickWad: bigint | null }[];
  readonly w15: readonly { T: number; tickWad: bigint }[];
  readonly w60: readonly { T: number; tickWad: bigint }[];
}

export async function ponsProbe(o: { coin?: string; windowS: number; check: Check }): Promise<PonsResult> {
  const { check } = o;
  let coin: Address;
  let stack: number;
  if (o.coin) {
    coin = o.coin as Address;
    stack = -1;
    for (const [i, s] of PONS.v2.stacks.entries()) if ((await launchOf(s.factory as Address, coin)).exists) stack = i;
    if (stack < 0) throw new Error(`${coin} has no Pons V2 record on either stack`);
  } else ({ coin, stack } = await pickPons(20_000, check));
  const s = PONS.v2.stacks[stack]!;
  const rec = await launchOf(s.factory as Address, coin);
  const key: PoolKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: coin, fee: rec.poolFee, tickSpacing: rec.tickSpacing, hooks: s.hook as Address };
  const id = poolId(key);
  const hl = await hookLaunchOf(s.hook as Address, id);
  check("Pons V2: the coin's record (getLaunchedToken)", rec.exists && rec.phase === PONS.v2.phase.PoolCreated, `${coin} on stack ${"AB"[stack]}: phase ${rec.phase} (2 = PoolCreated), pair ${rec.pairToken}, poolFee ${toHex(rec.poolFee)}, tick spacing ${rec.tickSpacing}, creator tax ${rec.creatorTaxBps} bps`);
  check("Pons V2: native ETH as the pair, so ETH is currency0", BigInt(rec.pairToken) === 0n, rec.pairToken);
  check("Pons V2: the record's tick spacing is its stack's", rec.tickSpacing === s.tickSpacing, `${rec.tickSpacing} = ${s.tickSpacing}`);
  check("Pons V2: the hook registers the pool for the coin and ETH (V4MarketFactory._canonical)", hl.registered && hl.memecoin.toLowerCase() === coin.toLowerCase() && BigInt(hl.quoteToken) === 0n, `poolId ${id}: hook fee ${hl.hookFeeBps} bps, creator tax ${hl.creatorTaxBps} bps`);
  // the marks: each proven as soon as its second is over (PublicNode keeps state only ~64 blocks back)
  const first = ceil5(Date.now() / 1000 + 3);
  const n = o.windowS / 5;
  const proofs: { m: number; proof: V4Proof; b: { number: number; hash: Hex; timestamp: number }; next: { number: number; hash: Hex; timestamp: number } }[] = [];
  const failures: string[] = [];
  for (let k = 0; k < n; k++) {
    const m = first + 5 * k;
    // PublicNode balances calls across nodes, and one a block or two behind answers "does not exist" for the newest
    // blocks: so each mark is read 2 s after its second ends, and read again each second while that lasts
    const wait = (m + 2) * 1000 - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    let done = false;
    for (let attempt = 0; attempt < 10 && !done; attempt++) {
      try {
        // the search reaches back only as far as the second can be (about 10 blocks a second, so twice that)
        const pair = await pairForSecond(rhState, m, BigInt(Math.max(64, Math.ceil((Date.now() / 1000 - m + 3) * 20))));
        const proof = await proveSlot0(rhState, key, m, pair.b, pair.next, nodeHeaders, UNISWAP.v4.poolManager as Address);
        const blk = (x: typeof pair.b) => ({ number: Number(BigInt(x.number)), hash: x.hash as Hex, timestamp: Number(BigInt(x.timestamp as string)) });
        proofs.push({ m, proof, b: blk(pair.b), next: blk(pair.next) });
        console.log(`  mark ${m}: block ${blk(pair.b).number}, tick ${proof.tick} (${(Date.now() / 1000 - m).toFixed(1)} s after the mark)`);
        done = true;
      } catch (err) {
        if (attempt === 9) failures.push(`${m}: ${(err as Error).message}`);
        await Bun.sleep(1_000);
      }
    }
  }
  check("Pons V2: slot0 proven at every mark from a header pair (PublicNode)", proofs.length === n, `${proofs.length} of ${n} marks${failures.length ? `; ${failures[0]}` : ""}`);
  // the cross-check: the tick after the pool's last Swap at or before each mark's block
  const lo = (proofs[0]?.b.number ?? 0) - 6_000;
  const hi = proofs[proofs.length - 1]?.b.number ?? 0;
  const swaps = proofs.length ? (await rhLogs.call<RawLog[]>("eth_getLogs", [{ address: UNISWAP.v4.poolManager, topics: [SWAP, id], fromBlock: hex(lo), toBlock: hex(hi) }])).map(swapOf) : [];
  let agree = 0;
  let unchecked = 0;
  for (const p of proofs) {
    const last = swaps.filter((x) => x.block <= p.b.number).at(-1);
    if (!last) unchecked++;
    else if (last.tick === p.proof.tick) agree++;
  }
  check("Pons V2: each proven tick is the tick after the pool's last Swap at or before its block", agree + unchecked === proofs.length, `${agree} agree, ${unchecked} with no swap in the ${6_000} blocks before; ${swaps.length} swaps in [${lo}, ${hi}]`);
  // the coin's price in ETH is 1.0001^(-tick): ETH is currency0, so slot0 prices the coin per ETH
  const marks = proofs.map((p) => ({ m: p.m, tickWad: BigInt(-p.proof.tick) * WAD }));
  const w15 = readings(marks, 3);
  const w60 = readings(marks, 12);
  const windowSwaps = proofs.length ? swaps.filter((x) => x.block > proofs[0]!.b.number - 50 && x.block <= hi).length : 0;
  if (marks.length) check("Pons V2: the marks and the readings", true, `${windowSwaps} swaps in the window; tick ${-marks[0]!.tickWad / WAD} → ${-marks[marks.length - 1]!.tickWad / WAD}; largest move between marks ${maxStep(marks.map((x) => x.tickWad)).toFixed(0)} ticks; ${w15.length} readings at 15 s, ${w60.length} at 60 s`);
  const fixture = {
    description:
      "A graduated Pons V2 coin on Robinhood Chain (native ETH as currency0): its factory record and hook launch, the pool key, and its slot0 proven at each 5 s mark of a window (the last block of the second and its child, both headers' RLP, the PoolManager's account proof and the slot0 storage proof, verified locally), the pool's Swap logs over the window as a cross-check, and the readings of a 15 s and a 60 s window (the coin's price in ETH is 1.0001^-tick). Calls and proofs from PublicNode, logs from the official endpoint. Written by scripts/elysium/probe.ts --meme --record.",
    recordedAt: new Date().toISOString(),
    chainId: 4663,
    coin,
    stack: { index: stack, factory: s.factory, hook: s.hook, tickSpacing: s.tickSpacing },
    record: { ...rec, raw: rec.raw },
    hookLaunch: hl,
    key,
    poolId: id,
    poolManager: UNISWAP.v4.poolManager,
    marks: proofs.map((p) => ({
      tau: p.m,
      block: { ...p.b, headerRlp: p.proof.headerB },
      next: { ...p.next, headerRlp: p.proof.headerNext },
      stateRoot: p.proof.stateRoot,
      storageRoot: p.proof.storageRoot,
      accountProof: p.proof.accountProof,
      slot0Proof: p.proof.slot0Proof,
      sqrtPriceX96: p.proof.sqrtPriceX96.toString(),
      tick: p.proof.tick,
    })),
    swaps,
    readings: { w15: w15.map((r) => ({ T: r.T, tickWad: r.tickWad.toString() })), w60: w60.map((r) => ({ T: r.T, tickWad: r.tickWad.toString() })) },
  };
  return { fixture, marks, w15, w60 };
}

// ---------------------------------------------------------------------------------------------------------------
// Montra (Elysium): stage, the sell fee and the early-buy window
// ---------------------------------------------------------------------------------------------------------------

const ely = new Rpc({ name: "kinetiq public", url: ELYSIUM.publicRpc, minIntervalMs: 100 });

const HOOK_ABI = parseAbi([
  "function poolConfig(bytes32) view returns ((uint24 totalFeePips, uint24 lpFeePips, uint24 protocolFeePips, bool exists, bool quoteIsCurrency0, bool liquiditySealed, bool seeded, bool feeLocked, uint40 earlyBuyFeeUntil, int24 graduationTick, int24 lpLineTick, uint8 stage, uint32 lpCrossedAt, uint16 lpHeldSeconds, uint24 totalFeeMinPips, uint24 totalFeeMaxPips, address liquidityPolicy, int24 seedTickLower, int24 seedTickUpper, uint24 earlyBuyFeeStartPips, uint32 earlyBuyFeeWindow, uint128 seedLiquidity, address recipient))",
  "function quoteOf(bytes32) view returns (address)",
  "function currentBuyFeeRate(bytes32) view returns (uint256)",
  "function currentFeeRate(bytes32, address) view returns (uint256)",
]);
const LENS_ABI = parseAbi([
  "struct Key { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Config { uint24 totalFeePips; uint24 lpFeePips; uint24 protocolFeePips; bool exists; bool quoteIsCurrency0; bool liquiditySealed; bool seeded; bool feeLocked; uint40 earlyBuyFeeUntil; int24 graduationTick; int24 lpLineTick; uint8 stage; uint32 lpCrossedAt; uint16 lpHeldSeconds; uint24 totalFeeMinPips; uint24 totalFeeMaxPips; address liquidityPolicy; int24 seedTickLower; int24 seedTickUpper; uint24 earlyBuyFeeStartPips; uint32 earlyBuyFeeWindow; uint128 seedLiquidity; address recipient; }",
  "struct PoolView { Key key; Config config; uint160 sqrtPriceX96; int24 tick; uint24 poolLpFee; uint128 activeLiquidity; uint24 totalFee; uint24 lpFee; uint24 protocolFee; uint24 creatorFee; uint256 effectiveTotalFee; uint24 buyFee; uint256 buyEffectiveTotalFee; uint24 coreProtocolFeeZeroForOne; uint24 coreProtocolFeeOneForZero; uint256 pendingCreator; uint256 tab; uint256 harvestableQuote; uint256 harvestableToken; uint256 pendingProtocol; uint256 graduationProgressBps; uint256 lpLineProgressBps; uint256 lpLineHeldSeconds; uint256 lpLineHoldSeconds; }",
  "function poolView(address hook, bytes32 poolId) view returns (PoolView)",
]);
/** The hook's events, as Montra's docs give them (montramarkets.xyz/llms-full.txt, "Events to index"). */
export const MONTRA_EVENTS = {
  Graduated: "Graduated(bytes32)",
  LpFeeActivated: "LpFeeActivated(bytes32,uint24)",
  TotalFeeUpdated: "TotalFeeUpdated(bytes32,uint24,uint24)",
  FeeAccrued: "FeeAccrued(bytes32,bool,int256,uint256,uint256)",
} as const;
/** The stages, as Montra's docs number them (LaunchHook.Stage). */
export const MONTRA_STAGES = ["Below", "Crossed", "Graduated", "LpCrossed", "LpActive"] as const;
const INITIALIZE = keccak256(stringToHex("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"));

export async function montraProbe(o: { span: number; check: Check }): Promise<{ fixture: unknown }> {
  const { check } = o;
  const hook = MONTRA.hook as Address;
  const call = <T>(to: Address, data: Hex, block: Hex | "latest" = "latest") => ely.call<T>("eth_call", [{ to, data }, block]);
  const hookRead = async <F extends "poolConfig" | "quoteOf" | "currentBuyFeeRate" | "currentFeeRate">(functionName: F, args: readonly unknown[]) =>
    decodeFunctionResult({ abi: HOOK_ABI, functionName, data: await call<Hex>(hook, encodeFunctionData({ abi: HOOK_ABI, functionName, args } as never)) } as never);
  // 1. the hook's code names the docs' functions and events
  const code = (await ely.call<Hex>("eth_getCode", [hook, "latest"])).toLowerCase();
  const sels = ["currentFeeRate(bytes32,address)", "currentBuyFeeRate(bytes32)", "poolConfig(bytes32)", "quoteOf(bytes32)", "poolKey(bytes32)"];
  const missingSel = sels.filter((x) => !code.includes(`63${toFunctionSelector(`function ${x}`).slice(2)}`));
  check("Montra: the hook's code dispatches the docs' functions", missingSel.length === 0, missingSel.length ? `missing ${missingSel.join(", ")}` : sels.join(", "));
  const missingEv = Object.values(MONTRA_EVENTS).filter((e) => !code.includes(keccak256(stringToHex(e)).slice(2)));
  check("Montra: the hook's code emits the docs' events", missingEv.length === 0, missingEv.length ? `missing ${missingEv.join(", ")}` : Object.values(MONTRA_EVENTS).join(", "));
  // 2. pools: FeeAccrued (every swap), Graduated and the PoolManager's Initialize (launches) over the span
  const head = Number(BigInt(await ely.call<Hex>("eth_blockNumber", [])));
  const from = head - o.span;
  const getLogs = async (address: Address, topics: (Hex | null)[]) => {
    const out: RawLog[] = [];
    const scan = async (a: number, b: number): Promise<void> => {
      try {
        out.push(...(await ely.call<RawLog[]>("eth_getLogs", [{ address, topics, fromBlock: hex(a), toBlock: hex(b) }])));
      } catch (err) {
        if (b <= a || !/limit|504|timeout|exceed|too many/i.test((err as Error).message)) throw err;
        const mid = Math.floor((a + b) / 2);
        await scan(a, mid);
        await scan(mid + 1, b);
      }
    };
    for (let a = from; a <= head; a += 5_000) await scan(a, Math.min(head, a + 4_999));
    return out;
  };
  const fees = await getLogs(hook, [keccak256(stringToHex(MONTRA_EVENTS.FeeAccrued))]);
  const grads = await getLogs(hook, [keccak256(stringToHex(MONTRA_EVENTS.Graduated))]);
  const inits = (await getLogs(MONTRA.poolManager as Address, [INITIALIZE])).filter((l) => (`0x${l.data.slice(2 + 64 * 2 + 24, 2 + 64 * 3)}`).toLowerCase() === hook.toLowerCase());
  const busy = new Map<Hex, number>();
  for (const l of fees) busy.set(l.topics[1]!, (busy.get(l.topics[1]!) ?? 0) + 1);
  const ids = [...new Set([...[...busy].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([id]) => id), ...grads.map((l) => l.topics[1]!), ...inits.slice(-15).map((l) => l.topics[1]!)])];
  const lens = (await call<Hex>(MONTRA.registry as Address, encodeFunctionData({ abi: parseAbi(["function get(bytes32) view returns (address)"]), args: [pad(stringToHex("lens"), { dir: "right", size: 32 })] }))).replace(/^0x0{24}/, "0x") as Address;
  const now = Number(BigInt((await ely.call<{ timestamp: Hex }>("eth_getBlockByNumber", ["latest", false])).timestamp));
  type Row = { id: Hex; quote: Address; stage: number; tick: number; graduationTick: number; graduationProgressBps: number; lpLineProgressBps: number; totalFeePips: number; lpFeePips: number; buyRate: number; sellRate: number; earlyBuyFeeUntil: number; earlyBuyFeeWindow: number; earlyBuyFeeStartPips: number; graduatedInSpan: boolean; initializedAt: number | null };
  const rows: Row[] = [];
  const initAt = new Map<Hex, number>();
  for (const l of inits) initAt.set(l.topics[1]!, Number(BigInt(l.blockNumber)));
  const blockTs = new Map<number, number>();
  for (const id of ids) {
    const quote = (await hookRead("quoteOf", [id])) as Address;
    const cfg = (await hookRead("poolConfig", [id])) as { stage: number; totalFeePips: number; lpFeePips: number; earlyBuyFeeUntil: number; earlyBuyFeeWindow: number; earlyBuyFeeStartPips: number; graduationTick: number };
    const buyRate = Number((await hookRead("currentBuyFeeRate", [id])) as bigint);
    const sellRate = Number((await hookRead("currentFeeRate", [id, "0x000000000000000000000000000000000000dEaD"])) as bigint);
    const view = decodeFunctionResult({ abi: LENS_ABI, functionName: "poolView", data: await call<Hex>(lens, encodeFunctionData({ abi: LENS_ABI, functionName: "poolView", args: [hook, id] })) });
    const ib = initAt.get(id) ?? null;
    let initializedAt: number | null = null;
    if (ib !== null) {
      if (!blockTs.has(ib)) blockTs.set(ib, Number(BigInt((await ely.call<{ timestamp: Hex }>("eth_getBlockByNumber", [hex(ib), false])).timestamp)));
      initializedAt = blockTs.get(ib)!;
    }
    rows.push({ id, quote, stage: cfg.stage, tick: view.tick, graduationTick: cfg.graduationTick, graduationProgressBps: Number(view.graduationProgressBps), lpLineProgressBps: Number(view.lpLineProgressBps), totalFeePips: cfg.totalFeePips, lpFeePips: cfg.lpFeePips, buyRate, sellRate, earlyBuyFeeUntil: cfg.earlyBuyFeeUntil, earlyBuyFeeWindow: cfg.earlyBuyFeeWindow, earlyBuyFeeStartPips: cfg.earlyBuyFeeStartPips, graduatedInSpan: grads.some((g) => g.topics[1] === id), initializedAt });
  }
  const byStage = MONTRA_STAGES.map((name, i) => `${i} ${name}: ${rows.filter((r) => r.stage === i).length}`).join(", ");
  check("Montra: stages on live pools", rows.length > 0, `${rows.length} pools (${busy.size} traded and ${grads.length} graduated in the last ${o.span} blocks): ${byStage}`);
  const badGrad = rows.filter((r) => r.stage >= 2 && r.graduationProgressBps !== 10_000);
  check("Montra: every pool at stage 2 or above reads graduation progress 10,000 (the docs' Graduated, for good)", badGrad.length === 0, badGrad.length ? `${badGrad.length} do not, e.g. ${badGrad[0]!.id}` : `${rows.filter((r) => r.stage >= 2).length} pools`);
  const badBelow = rows.filter((r) => r.stage === 0 && r.graduationProgressBps >= 10_000);
  check("Montra: no pool at stage 0 reads graduation progress 10,000", badBelow.length === 0, badBelow.length ? `${badBelow.length} do, e.g. ${badBelow[0]!.id}` : `${rows.filter((r) => r.stage === 0).length} pools at stage 0`);
  const gradNot2 = rows.filter((r) => r.graduatedInSpan && r.stage < 2);
  check("Montra: every pool that emitted Graduated in the span is at stage 2 or above", gradNot2.length === 0, gradNot2.length ? `${gradNot2.length} are not` : `${rows.filter((r) => r.graduatedInSpan).length} pools`);
  const sellNotTotal = rows.filter((r) => r.sellRate !== r.totalFeePips);
  check("Montra: a sell pays the pool's total fee (currentFeeRate = totalFeePips)", sellNotTotal.length === 0, sellNotTotal.length ? `${sellNotTotal.length} differ, e.g. ${sellNotTotal[0]!.id}: ${sellNotTotal[0]!.sellRate} vs ${sellNotTotal[0]!.totalFeePips}` : `${rows.length} pools; tiers seen: ${[...new Set(rows.map((r) => r.totalFeePips))].sort((a, b) => a - b).join(", ")} pips`);
  const inWindow = rows.filter((r) => r.earlyBuyFeeUntil > now);
  check(
    "Montra: inside an early-buy window a buy pays more and a sell does not",
    inWindow.every((r) => r.buyRate >= r.totalFeePips && r.sellRate === r.totalFeePips),
    inWindow.length ? `${inWindow.length} pools in their window: e.g. buy ${inWindow[0]!.buyRate}, sell ${inWindow[0]!.sellRate}, total ${inWindow[0]!.totalFeePips} pips` : "no sampled pool was inside its window",
  );
  const withWindow = rows.filter((r) => r.earlyBuyFeeWindow > 0 && r.initializedAt !== null);
  const windowMismatch = withWindow.filter((r) => r.earlyBuyFeeUntil !== r.initializedAt! + r.earlyBuyFeeWindow);
  check(
    "Montra: earlyBuyFeeUntil is the launch's block time plus earlyBuyFeeWindow, in unix seconds",
    windowMismatch.length === 0,
    withWindow.length ? `${withWindow.length - windowMismatch.length} of ${withWindow.length} launches in the span with a window${windowMismatch.length ? `; e.g. ${windowMismatch[0]!.id}: until ${windowMismatch[0]!.earlyBuyFeeUntil}, launch ${windowMismatch[0]!.initializedAt}, window ${windowMismatch[0]!.earlyBuyFeeWindow}` : ""}` : "no launch in the span had a window",
  );
  // the sell fee measured: a sell (zeroForOne false: the coin in, HYPE out) accrues the pool's rate of the HYPE the pool pays
  // out, less the LP part once the LP fee is on
  const SWAP_EV = keccak256(stringToHex("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"));
  // the newest exact-input sells of sampled HYPE pools, at most four a stage, reading at most 40 receipts
  const hypeRow = (id: Hex | undefined) => rows.find((r) => r.id === id && BigInt(r.quote) === 0n);
  const sells = fees.filter((l) => !BigInt(`0x${l.data.slice(2, 66)}`) && BigInt.asIntN(256, BigInt(`0x${l.data.slice(66, 130)}`)) < 0n && hypeRow(l.topics[1]) !== undefined).reverse();
  const measured: { id: Hex; tx: Hex; fee: string; out: string; ratePips: number; totalFeePips: number; stage: number; expectedPips: number }[] = [];
  const swapsByTx = new Map<Hex, RawLog[]>();
  const perStage = new Map<number, number>();
  let receipts = 0;
  for (const l of sells) {
    const stage = hypeRow(l.topics[1])!.stage;
    if ((perStage.get(stage) ?? 0) >= 4) continue;
    if (receipts >= 40) break;
    if (!swapsByTx.has(l.transactionHash)) {
      receipts++;
      const rc = await ely.call<{ logs: RawLog[] }>("eth_getTransactionReceipt", [l.transactionHash]);
      swapsByTx.set(l.transactionHash, rc.logs.filter((x) => x.address.toLowerCase() === MONTRA.poolManager.toLowerCase() && x.topics[0] === SWAP_EV));
    }
    const sw = swapsByTx.get(l.transactionHash)!.find((x) => x.topics[1] === l.topics[1]);
    const row = rows.find((r) => r.id === l.topics[1]);
    if (!sw || !row || BigInt(row.quote) !== 0n) continue;
    const amount0 = BigInt.asIntN(128, BigInt(`0x${sw.data.slice(2, 66)}`));
    const fee = BigInt(`0x${l.data.slice(130, 194)}`);
    if (amount0 <= 0n) continue;
    // the hook keeps the whole rate until the LP fee is on (stage 4), then the rate less the LP part, which the pool takes on the coin in
    const expectedPips = row.totalFeePips - (row.stage >= 4 ? row.lpFeePips : 0);
    measured.push({ id: l.topics[1]!, tx: l.transactionHash, fee: fee.toString(), out: amount0.toString(), ratePips: Number((fee * 1_000_000n + amount0 / 2n) / amount0), totalFeePips: row.totalFeePips, stage: row.stage, expectedPips });
    perStage.set(stage, (perStage.get(stage) ?? 0) + 1);
  }
  check(
    "Montra: a sell's FeeAccrued fee is the pool's rate of the HYPE the pool pays out (v4's Swap amount0), less the LP part once it is on",
    measured.length > 0 && measured.every((x) => Math.abs(x.ratePips - x.expectedPips) <= 1),
    measured.length ? measured.slice(0, 4).map((x) => `${x.ratePips} pips against ${x.expectedPips} (total ${x.totalFeePips}, stage ${x.stage})`).join("; ") + ` (${measured.length} sells)` : "no sell of a sampled HYPE pool to measure",
  );
  const hypeQuoted = rows.filter((r) => BigInt(r.quote) === 0n).length;
  check("Montra: quotes", true, `${hypeQuoted} of ${rows.length} sampled pools are quoted in native HYPE; the others in ${[...new Set(rows.filter((r) => BigInt(r.quote) !== 0n).map((r) => r.quote))].join(", ") || "nothing else"}`);
  const fixture = {
    description:
      "Montra's launch hook on Elysium mainnet: which of Montra's documented functions and events its code carries, and the stage, fees and early-buy window of the pools traded, graduated or launched in the span (poolConfig, quoteOf, currentBuyFeeRate, currentFeeRate and the lens's poolView), with sells' FeeAccrued fees against v4's Swap amount0. Stages as Montra's docs number them: 0 Below, 1 Crossed, 2 Graduated, 3 LpCrossed, 4 LpActive. Written by scripts/elysium/probe.ts --meme --record.",
    recordedAt: new Date().toISOString(),
    chainId: ELYSIUM.id,
    hook,
    lens,
    span: { from, to: head, now },
    stages: MONTRA_STAGES,
    events: MONTRA_EVENTS,
    counts: { traded: busy.size, feeAccrued: fees.length, graduated: grads.length, launched: inits.length },
    pools: rows,
    sells: measured,
  };
  return { fixture };
}

// ---------------------------------------------------------------------------------------------------------------
// Uniswap v4 on testnet 99801
// ---------------------------------------------------------------------------------------------------------------

export async function testnetV4Probe(o: { check: Check }): Promise<{ fixture: unknown }> {
  const { check } = o;
  const t = new Rpc({ name: "kinetiq testnet", url: ELYSIUM_TESTNET.publicRpc, minIntervalMs: 50 });
  const head = Number(BigInt(await t.call<Hex>("eth_blockNumber", [])));
  const by = new Map<string, { n: number; first: number; last: number; hooks: Map<string, number> }>();
  const scan = async (a: number, b: number): Promise<void> => {
    let logs: RawLog[];
    try {
      logs = await t.call<RawLog[]>("eth_getLogs", [{ topics: [INITIALIZE], fromBlock: hex(a), toBlock: hex(b) }]);
    } catch (err) {
      if (b > a && /limit|504|timeout|exceed/i.test((err as Error).message)) {
        const mid = Math.floor((a + b) / 2);
        await scan(a, mid);
        await scan(mid + 1, b);
        return;
      }
      throw err;
    }
    for (const l of logs) {
      const k = l.address.toLowerCase();
      const e = by.get(k) ?? { n: 0, first: Number(BigInt(l.blockNumber)), last: 0, hooks: new Map<string, number>() };
      e.n++;
      e.last = Number(BigInt(l.blockNumber));
      const h = `0x${l.data.slice(2 + 64 * 2 + 24, 2 + 64 * 3)}`;
      e.hooks.set(h, (e.hooks.get(h) ?? 0) + 1);
      by.set(k, e);
    }
  };
  for (let a = 0; a <= head; a += 1_048_576) await scan(a, Math.min(head, a + 1_048_575));
  const mask = (c: Hex, self: string) => c.toLowerCase().replaceAll(self.slice(2).toLowerCase(), "0".repeat(40));
  const rhCode = await rhState.call<Hex>("eth_getCode", [UNISWAP.v4.poolManager, "latest"]);
  const ref = keccak256(mask(rhCode, UNISWAP.v4.poolManager) as Hex);
  const managers: { address: string; initializations: number; firstBlock: number; lastBlock: number; owner: Address; topHooks: [string, number][] }[] = [];
  const others: { address: string; initializations: number; bytes: number; topHook?: { address: string; pools: number; bytes: number } }[] = [];
  for (const [a, e] of by) {
    const c = await t.call<Hex>("eth_getCode", [a, "latest"]);
    if (c.length > 2 && keccak256(mask(c, a) as Hex) === ref) {
      const owner = `0x${(await t.call<Hex>("eth_call", [{ to: a, data: "0x8da5cb5b" }, "latest"])).slice(26)}` as Address;
      managers.push({ address: a, initializations: e.n, firstBlock: e.first, lastBlock: e.last, owner, topHooks: [...e.hooks].sort((x, y) => y[1] - x[1]).slice(0, 3) });
    } else {
      const top = [...e.hooks].sort((x, y) => y[1] - x[1])[0];
      // a busy non-canonical manager: its main hook's size, against Montra's mainnet hook's
      const topHook = e.n >= 100 && top && BigInt(top[0]) !== 0n ? { address: top[0], pools: top[1], bytes: ((await t.call<Hex>("eth_getCode", [top[0], "latest"])).length - 2) / 2 } : undefined;
      others.push({ address: a, initializations: e.n, bytes: (c.length - 2) / 2, ...(topHook ? { topHook } : {}) });
    }
  }
  const montraHookBytes = ((await ely.call<Hex>("eth_getCode", [MONTRA.hook, "latest"])).length - 2) / 2;
  const montraLike = others.filter((x) => x.topHook?.bytes === montraHookBytes);
  managers.sort((x, y) => y.initializations - x.initializations);
  const montraCode = await t.call<Hex>("eth_getCode", [MONTRA.poolManager, "latest"]);
  const atRh = managers.find((m) => m.address === UNISWAP.v4.poolManager.toLowerCase());
  check(
    "testnet 99801: Uniswap v4 PoolManagers of Robinhood Chain's (and Montra's) build",
    managers.length > 0,
    `${managers.length} of ${by.size} emitters of v4's Initialize, byte for byte that build: ${managers.slice(0, 3).map((m) => `${m.address} (${m.initializations} pools)`).join(", ")}${atRh ? `; one at Robinhood Chain's own PoolManager address (${atRh.initializations} pools)` : ""}`,
  );
  check("testnet 99801: Montra's mainnet PoolManager address", montraCode.length <= 2, montraCode.length <= 2 ? `no code at ${MONTRA.poolManager}` : "has code");
  check(
    "testnet 99801: hooks of Montra's mainnet hook's size",
    true,
    montraLike.length ? montraLike.map((x) => `${x.topHook!.address} (${x.topHook!.pools} pools) on ${x.address}, a ${x.bytes}-byte manager that is not the canonical build`).join("; ") : "none on a busy manager",
  );
  const fixture = {
    description:
      "Every emitter of Uniswap v4's Initialize event on Elysium's testnet (99801) from block 0, and which of them run Robinhood Chain's PoolManager build byte for byte (each one's own address masked, as the Elysium probe compares Montra's). Written by scripts/elysium/probe.ts --meme --record.",
    recordedAt: new Date().toISOString(),
    chainId: ELYSIUM_TESTNET.id,
    head,
    referenceBuild: { chainId: 4663, poolManager: UNISWAP.v4.poolManager, maskedCodeHash: ref },
    managers,
    others: others.sort((x, y) => y.initializations - x.initializations),
    montraPoolManagerHasCode: montraCode.length > 2,
    montraHookBytes,
    montraLike,
  };
  return { fixture };
}
