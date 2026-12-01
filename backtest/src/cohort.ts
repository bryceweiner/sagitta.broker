// P0.5 survivorship check: the pool cohort as it stood at the core start (Sep 4), not at the head block, plus the
// pools launched during the window. Read-only RPC; raw output under backtest/data/cohort/ (gitignored).
//
//   bun src/cohort.ts enumerate   PoolCreated logs of the V3 factory for every pool with WETH or USDG on a side (Pinax)
//   bun src/cohort.ts balances    the quote balance of every such pool at weekly checkpoints (OrbitFlare multicall)
//   bun src/cohort.ts select      the screen: quote ≥ COHORT_MIN_QUOTE_ETH at a checkpoint, fee ≥ MIN_FEE_PIPS
//   bun src/cohort.ts sample --part screen --every 12 --from-k 456 --to-k 480   (and the weekly checkpoints)
//   bun src/cohort.ts refine      keep pools whose band proxy reaches tier C or whose quote reaches 4 ETH-eq
//   bun src/cohort.ts sample      4-hourly archive samples of the cohort (slot0, liquidity, balance, ticks ±1,300)
//   bun src/cohort.ts report      attrition, tiers and the stale-pot push test on the cohort → backtest/out/cohort.json
//
// The report runs a band-only floor proxy per pool, tier occupancy and attrition, and the stale-pot push test.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TOKENS, UNISWAP } from "@sagitta/config";
import { encodeFunctionData, decodeFunctionResult, parseAbi, type Hex } from "viem";
import { scrub } from "./env";
import { type RawLog } from "./logs";
import { bandSample, LEVERAGE, tierOf } from "./depth";
import { WINDOW } from "./pools";
import { breakeven } from "./push";
import { pushLegs } from "./pushmath";
import { quantile, round } from "./series";
import { hex, orbitflare, pinax, Rpc, RpcError } from "./rpc";
import { type Call, multicall, type PoolMeta, type PoolSample, readSamples, sampleAt } from "./state";

export const COHORT_DIR = join(import.meta.dir, "..", "data", "cohort");
const STATE_DIR = join(import.meta.dir, "..", "data", "state");
const CHAINLINK_FILE = join(import.meta.dir, "..", "data", "chainlink", "eth_usd.json");

/** PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool) */
const POOL_CREATED = "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118";
const WETH = TOKENS.weth.toLowerCase();
const USDG = TOKENS.usdg.toLowerCase();
const pad = (a: string) => `0x${"0".repeat(24)}${a.slice(2)}`;
/** Real quote a pool needs at a checkpoint to enter the cohort (ETH-eq). The band floor can sit up to ~20× above a
 * pool's real quote (virtual reserves of liquidity spread over ±BAND), so the screen is low; the tier comes from the
 * band proxy, not from this balance. */
export const COHORT_MIN_QUOTE_ETH = 0.5;
export const MIN_FEE_PIPS = 500;

export type CreatedPool = {
  pool: `0x${string}`;
  token0: string;
  token1: string;
  fee: number;
  tickSpacing: number;
  quote: "WETH" | "USDG";
  quoteIsToken0: boolean;
  block: number;
  ts: number;
};

const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${scrub(m)}`);

async function enumerate(): Promise<void> {
  mkdirSync(COHORT_DIR, { recursive: true });
  const file = join(COHORT_DIR, "pools.json");
  const rpc = new Rpc(pinax());
  const to = WINDOW.toBlock;
  const seen = new Map<string, CreatedPool>();
  for (const pos of [1, 2] as const) {
    const topics = pos === 1 ? [POOL_CREATED, [pad(WETH), pad(USDG)]] : [POOL_CREATED, null, [pad(WETH), pad(USDG)]];
    let span = 2_000_000;
    for (let a = 0; a <= to; ) {
      const b = Math.min(to, a + span - 1);
      let raws: RawLog[];
      try {
        raws = (await rpc.call<RawLog[]>("eth_getLogs", [{ address: UNISWAP.v3.factory, topics, fromBlock: hex(a), toBlock: hex(b) }])).result;
      } catch (err) {
        if (span > 2_000) {
          span = Math.max(2_000, Math.floor(span / 4));
          log(`shrink span to ${span}: ${scrub(err).slice(0, 100)}`);
          continue;
        }
        throw err;
      }
      for (const r of raws) {
        const token0 = `0x${r.topics[1]!.slice(-40)}`.toLowerCase();
        const token1 = `0x${r.topics[2]!.slice(-40)}`.toLowerCase();
        const fee = Number.parseInt(r.topics[3]!, 16);
        const tickSpacing = Number(BigInt.asIntN(24, BigInt(`0x${r.data.slice(2, 66)}`)));
        const pool = `0x${r.data.slice(2 + 64 + 24, 2 + 128)}`.toLowerCase() as `0x${string}`;
        const quote = token0 === WETH || token1 === WETH ? "WETH" : "USDG";
        const q = quote === "WETH" ? WETH : USDG;
        seen.set(pool, {
          pool,
          token0,
          token1,
          fee,
          tickSpacing,
          quote,
          quoteIsToken0: token0 === q,
          block: Number.parseInt(r.blockNumber, 16),
          ts: r.blockTimestamp ? Number.parseInt(r.blockTimestamp, 16) : 0,
        });
      }
      log(`topic${pos} ${a}-${b}: ${raws.length} pools (total ${seen.size})`);
      a = b + 1;
      if (raws.length < 3_000) span = Math.min(20_000_000, span * 2);
      else if (raws.length > 8_000) span = Math.max(2_000, Math.floor(span / 2));
    }
  }
  const pools = [...seen.values()].sort((x, y) => x.block - y.block);
  writeFileSync(file, JSON.stringify(pools));
  log(`enumerate done: ${pools.length} pools with WETH or USDG on a side`);
}

/** Checkpoints: the hourly sample blocks every 7 days from the window start, the core start and the last sample. */
export function checkpoints(): { k: number; block: number; ts: number }[] {
  const samples = readSamples(STATE_DIR, 60);
  const byK = new Map(samples.map((s) => [s.k, s]));
  const ks = new Set<number>([0, 480]);
  for (let k = 480; k <= 1920; k += 168) ks.add(k);
  for (let k = 0; k < 480; k += 168) ks.add(k);
  ks.add(Math.max(...samples.map((s) => s.k)));
  return [...ks]
    .sort((a, b) => a - b)
    .map((k) => byK.get(k))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .map((s) => ({ k: s.k, block: s.block, ts: s.ts }));
}

export function ethUsdAt(): (ts: number) => number {
  const rows = (JSON.parse(readFileSync(CHAINLINK_FILE, "utf8")) as { ts: number; answer: string }[]).sort((a, b) => a.ts - b.ts);
  return (ts: number) => {
    let v = Number(rows[0]!.answer) / 1e8;
    for (const r of rows) {
      if (r.ts > ts) break;
      v = Number(r.answer) / 1e8;
    }
    return v;
  };
}

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/**
 * Quote balances at the checkpoints. The core start reads every pool created by then (fee ≥ MIN_FEE_PIPS); each later
 * checkpoint reads the pools that passed the screen at the core start (attrition) and every pool created after it
 * (launches during the window). Resumable per checkpoint.
 */
async function balances(): Promise<void> {
  const pools = (JSON.parse(readFileSync(join(COHORT_DIR, "pools.json"), "utf8")) as CreatedPool[]).filter((p) => p.fee >= MIN_FEE_PIPS);
  const file = join(COHORT_DIR, "balances.jsonl");
  const done = new Map<number, { bal: Record<string, string> }>();
  if (existsSync(file)) for (const l of readFileSync(file, "utf8").split("\n")) if (l) {
    const r = JSON.parse(l) as { k: number; bal: Record<string, string> };
    done.set(r.k, r);
  }
  const rpc = new Rpc(orbitflare());
  const cps = checkpoints().filter((c) => c.k >= 480);
  const core = cps[0]!;
  const usd = ethUsdAt();
  const read = async (cp: { k: number; block: number; ts: number }, live: CreatedPool[]) => {
    const calls: Call[] = live.map((p) => ({
      target: (p.quote === "WETH" ? TOKENS.weth : TOKENS.usdg) as `0x${string}`,
      callData: encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [p.pool] }),
      decode: (data: Hex) => decodeFunctionResult({ abi: ERC20, functionName: "balanceOf", data }),
    }));
    const t0 = Date.now();
    // Archive reads at old blocks can be slow: 500 calls per multicall, halving a part that times out.
    const res: unknown[] = [];
    const part = async (from: number, to: number): Promise<void> => {
      try {
        res.push(...(await multicall(rpc, cp.block, calls.slice(from, to), to - from)));
      } catch (err) {
        if (!(err instanceof RpcError) || to - from <= 25) throw err;
        const mid = (from + to) >> 1;
        await part(from, mid);
        await part(mid, to);
      }
    };
    for (let i = 0; i < calls.length; i += 500) {
      await part(i, Math.min(calls.length, i + 500));
      if ((i / 500) % 100 === 0) log(`  k=${cp.k}: ${i}/${calls.length}`);
    }
    const bal: Record<string, string> = {};
    live.forEach((p, i) => {
      const b = res[i] as bigint | null;
      if (b && b > 0n) bal[p.pool] = b.toString();
    });
    appendFileSync(file, `${JSON.stringify({ ...cp, pools: live.length, bal })}\n`);
    log(`balances k=${cp.k} block ${cp.block}: ${live.length} pools, ${Object.keys(bal).length} nonzero (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    return bal;
  };
  const coreBal = done.get(core.k)?.bal ?? (await read(core, pools.filter((p) => p.block <= core.block)));
  const px = usd(core.ts);
  const quoteOf = new Map(pools.map((p) => [p.pool as string, p.quote]));
  const passed = new Set(
    Object.entries(coreBal)
      .filter(([pool, b]) => (quoteOf.get(pool) === "WETH" ? Number(BigInt(b)) / 1e18 : Number(BigInt(b)) / 1e6 / px) >= COHORT_MIN_QUOTE_ETH)
      .map(([pool]) => pool),
  );
  log(`core start: ${passed.size} pools at or above ${COHORT_MIN_QUOTE_ETH} ETH-eq of quote`);
  for (const cp of cps.slice(1)) {
    if (done.has(cp.k)) continue;
    await read(cp, pools.filter((p) => p.block <= cp.block && (passed.has(p.pool) || p.block > core.block)));
  }
}

export type CohortPool = CreatedPool & {
  /** Quote balance in ETH-eq at each checkpoint (index-aligned with `checkpoints`). */
  quoteEth: number[];
  /** "start": in the cohort at the core start; "new": launched during the window. */
  entry: "start" | "new";
};

export function loadBalances(): { cps: { k: number; block: number; ts: number }[]; rows: Map<string, number[]> } {
  const lines = readFileSync(join(COHORT_DIR, "balances.jsonl"), "utf8").split("\n").filter(Boolean);
  const cps = lines.map((l) => JSON.parse(l) as { k: number; block: number; ts: number; bal: Record<string, string> }).sort((a, b) => a.k - b.k);
  const usd = ethUsdAt();
  const rows = new Map<string, number[]>();
  const pools = JSON.parse(readFileSync(join(COHORT_DIR, "pools.json"), "utf8")) as CreatedPool[];
  const quoteOf = new Map(pools.map((p) => [p.pool, p.quote]));
  cps.forEach((cp, j) => {
    const px = usd(cp.ts);
    for (const [pool, b] of Object.entries(cp.bal)) {
      const q = quoteOf.get(pool as `0x${string}`);
      const eth = q === "WETH" ? Number(BigInt(b)) / 1e18 : Number(BigInt(b)) / 1e6 / px;
      let r = rows.get(pool);
      if (!r) rows.set(pool, (r = new Array(cps.length).fill(0)));
      r[j] = eth;
    }
  });
  return { cps: cps.map(({ k, block, ts }) => ({ k, block, ts })), rows };
}

function select(): void {
  const pools = JSON.parse(readFileSync(join(COHORT_DIR, "pools.json"), "utf8")) as CreatedPool[];
  const { cps, rows } = loadBalances();
  const coreJ = cps.findIndex((c) => c.k === 480);
  const out: CohortPool[] = [];
  for (const p of pools) {
    if (p.fee < MIN_FEE_PIPS) continue;
    const q = rows.get(p.pool);
    if (!q) continue;
    const atStart = p.block <= cps[coreJ]!.block && q[coreJ]! >= COHORT_MIN_QUOTE_ETH;
    const later = p.block > cps[coreJ]!.block && q.some((x, j) => j > coreJ && x >= COHORT_MIN_QUOTE_ETH);
    if (atStart || later) out.push({ ...p, quoteEth: q.map((x) => Number(x.toFixed(4))), entry: atStart ? "start" : "new" });
  }
  writeFileSync(join(COHORT_DIR, "cohort.json"), JSON.stringify({ checkpoints: cps, pools: out }, null, 1));
  const n = (e: string) => out.filter((p) => p.entry === e).length;
  log(`cohort: ${n("start")} pools at the core start, ${n("new")} launched during the window (screen ${COHORT_MIN_QUOTE_ETH} ETH-eq)`);
}

export type CohortSample = { k: number; block: number; ts: number; pools: Record<string, PoolSample | null> };

/**
 * Second screen: every pool that passed the balance screen is sampled at three times around the core start (Sep 3
 * 00:00 and 12:00, Sep 4 00:00), and a pool launched in the window at each weekly checkpoint after it was created.
 * A pool stays in the cohort if its band proxy (the minimum of those samples) reaches tier C (4 ETH) or its real quote
 * reaches 4 ETH-eq, at the core start or, for a launch, at any checkpoint.
 */
async function refine(): Promise<void> {
  const full = JSON.parse(readFileSync(join(COHORT_DIR, "cohort.json"), "utf8")) as { checkpoints: unknown; pools: CohortPool[] };
  writeFileSync(join(COHORT_DIR, "cohort-screen.json"), JSON.stringify(full, null, 1));
  const samples = loadCohortSamples().filter((s) => s.k <= 480 || s.k % 168 === 480 % 168 || s.k === 1920);
  const usd = ethUsdAt();
  const keep: CohortPool[] = [];
  for (const pool of full.pools) {
    const rows = cohortProxy(samples, pool, usd);
    const at = pool.entry === "start" ? rows.filter((r) => r.k >= 456 && r.k <= 480) : rows;
    const bands = at.map((r) => r.band).filter((x): x is number => x !== null);
    const proxy = pool.entry === "start" ? (bands.length ? Math.min(...bands) : 0) : Math.max(0, ...bands);
    const real = Math.max(0, ...at.map((r) => r.realEth));
    if (proxy >= 4 || real >= 4) keep.push(pool);
  }
  writeFileSync(join(COHORT_DIR, "cohort.json"), JSON.stringify({ checkpoints: full.checkpoints, pools: keep }, null, 1));
  const n = (e: string) => keep.filter((p) => p.entry === e).length;
  log(`refine: ${n("start")} of ${full.pools.filter((p) => p.entry === "start").length} start pools and ${n("new")} of ${full.pools.filter((p) => p.entry === "new").length} launches reach tier C or 4 ETH of quote`);
}

/** 4-hourly samples of every cohort pool from 24 h before the core start to the last hourly sample. */
async function sample(): Promise<void> {
  const { pools } = JSON.parse(readFileSync(join(COHORT_DIR, "cohort.json"), "utf8")) as { pools: CohortPool[] };
  const file = join(COHORT_DIR, `samples${process.argv.includes("--part") ? `-${process.argv[process.argv.indexOf("--part") + 1]}` : ""}.jsonl`);
  const done = new Set<number>();
  if (existsSync(file)) for (const l of readFileSync(file, "utf8").split("\n")) if (l) done.add((JSON.parse(l) as { k: number }).k);
  const every = Number(process.argv.includes("--every") ? process.argv[process.argv.indexOf("--every") + 1] : 4);
  const from = Number(process.argv.includes("--from-k") ? process.argv[process.argv.indexOf("--from-k") + 1] : 456);
  const to = Number(process.argv.includes("--to-k") ? process.argv[process.argv.indexOf("--to-k") + 1] : 1920);
  const src = process.argv.includes("--source") ? process.argv[process.argv.indexOf("--source") + 1] : "orbitflare";
  const rpc = new Rpc(src === "pinax" ? pinax() : orbitflare());
  const chunk = Number(process.argv.includes("--chunk") ? process.argv[process.argv.indexOf("--chunk") + 1] : 400);
  const ksArg = process.argv.includes("--ks") ? new Set(process.argv[process.argv.indexOf("--ks") + 1]!.split(",").map(Number)) : null;
  const samples = readSamples(STATE_DIR, 60).filter((s) => (ksArg ? ksArg.has(s.k) : s.k >= from && s.k <= to && s.k % every === 0) && !done.has(s.k));
  const meta: PoolMeta[] = pools.map((p) => ({ token0: p.token0, token1: p.token1, fee: p.fee, tickSpacing: p.tickSpacing, quoteIsToken0: p.quoteIsToken0 }));
  const specs = pools.map((p) => ({ address: p.pool, quote: p.quote }));
  log(`cohort sample: ${pools.length} pools × ${samples.length} samples (${src})`);
  const t0 = Date.now();
  let n = 0;
  for (const s of samples) {
    const live = pools.map((p, i) => [p, i] as const).filter(([p]) => p.block <= s.block);
    let r: { ts: number; pools: (PoolSample | null)[] };
    for (let attempt = 0; ; attempt++) {
      try {
        r = await sampleAt(rpc, s.block, live.map(([, i]) => meta[i]!), live.map(([, i]) => specs[i]!), chunk);
        break;
      } catch (err) {
        if (attempt >= 4 || !(err instanceof RpcError)) throw err;
        log(`retry k=${s.k}: ${scrub(err).slice(0, 120)}`);
        await Bun.sleep(3000 * (attempt + 1));
      }
    }
    const out: CohortSample = { k: s.k, block: s.block, ts: r.ts, pools: {} };
    live.forEach(([p], j) => {
      out.pools[p.pool] = r.pools[j] ?? null;
    });
    appendFileSync(file, `${JSON.stringify(out)}\n`);
    if (++n % 10 === 0) log(`cohort sample ${n}/${samples.length} k=${s.k} (${((Date.now() - t0) / 1000 / n).toFixed(1)} s/sample)`);
  }
  log("cohort sample done");
}

export function loadCohortSamples(): CohortSample[] {
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  const byK = new Map<number, CohortSample>();
  for (const f of readdirSync(COHORT_DIR).filter((x: string) => x.startsWith("samples") && x.endsWith(".jsonl")).sort()) {
    for (const l of readFileSync(join(COHORT_DIR, f), "utf8").split("\n")) if (l) {
      const s = JSON.parse(l) as CohortSample;
      byK.set(s.k, s);
    }
  }
  return [...byK.values()].sort((a, b) => a.k - b.k);
}

/**
 * The cohort's depth, on its 4-hourly samples. Per pool and sample, a band proxy: DepthWindow.bandLiquidity around
 * the live tick, with τ from the newest stored pair (the centre T is taken as τ: the sampler reads no TWAP), skipped
 * off centre as sampleDepth would. The floor proxy is the minimum of the band proxies in the current 4 h bucket and
 * the six before (the 24–28 h window), covered once 24 h of samples exist and the newest band sample is under 4 h
 * old. It has no point term and 7 samples where commits and keepers take more, so it can only sit above the true
 * floor (the candidates' calibration row shows by how much).
 */
export function cohortProxy(samples: CohortSample[], pool: CohortPool, usd: (ts: number) => number, step = 8) {
  const rows: { k: number; ts: number; band: number | null; realEth: number; sample: PoolSample | null }[] = [];
  for (const s of samples) {
    const p = s.pools[pool.pool];
    if (!p) continue;
    const toEth = (raw: number) => (pool.quote === "WETH" ? raw / 1e18 : raw / 1e6 / usd(s.ts));
    const tau = p.obs.length === 2 && p.obs[0]![0] !== p.obs[1]![0]
      ? Math.floor((Number(BigInt(p.obs[0]![1]) - BigInt(p.obs[1]![1]))) / (p.obs[0]![0] - p.obs[1]![0]))
      : p.tick;
    const res = bandSample({ tick: p.tick, liquidity: BigInt(p.liquidity), ticks: p.ticks.map(([t, n]) => [t, BigInt(n)]) }, tau, tau, pool.quoteIsToken0);
    rows.push({ k: s.k, ts: s.ts, band: res.ok ? toEth(Number(res.depth)) : null, realEth: toEth(Number(BigInt(p.quoteBalance))), sample: p });
  }
  // Floor proxy: min over the samples in the trailing 7 buckets (k step 4 = one bucket).
  const out = rows.map((r, i) => {
    const win = rows.slice(Math.max(0, i - 6), i + 1).filter((x) => x.k >= r.k - 24);
    const bands = win.map((x) => x.band).filter((x): x is number => x !== null);
    const newest = [...win].reverse().find((x) => x.band !== null);
    const history = rows.filter((x) => x.band !== null && x.k <= r.k);
    // Covered like DepthWindow.floor: 24 h of band history and a band sample no older than one sampling step.
    const covered = bands.length > 0 && history.length > 0 && r.k - history[0]!.k >= 24 && newest !== undefined && r.k - newest.k <= Math.max(4, step);
    const floor = covered ? Math.min(...bands) : 0;
    return { k: r.k, ts: r.ts, band: r.band, floor, covered, tier: covered ? tierOf(floor) : 0, realEth: r.realEth, sample: r.sample };
  });
  return out;
}

async function report(): Promise<void> {
  const { pools, checkpoints: cps } = JSON.parse(readFileSync(join(COHORT_DIR, "cohort.json"), "utf8")) as { pools: CohortPool[]; checkpoints: { k: number; ts: number }[] };
  const samples = loadCohortSamples();
  const usd = ethUsdAt();
  const kCore = 480;
  const kEnd = Math.max(...samples.map((s) => s.k));
  const perPool: Record<string, unknown>[] = [];
  const stale: Record<string, number[]> = { "0h": [], "24h": [], "72h": [], "168h": [] };
  const paying: Record<string, Record<string, number>> = {};
  const KAPPA = [0.25, 0.45, 0.49];
  for (const key of Object.keys(stale)) paying[key] = Object.fromEntries(KAPPA.map((k) => [k, 0]));
  let pushHours = 0;
  for (const pool of pools) {
    const rows = cohortProxy(samples, pool, usd);
    if (!rows.length) continue;
    const at = (k: number) => rows.find((r) => r.k === k);
    const start = pool.entry === "start" ? at(kCore) : rows.find((r) => r.covered);
    const end = at(kEnd);
    const core = rows.filter((r) => r.k >= kCore);
    const share = (t: number) => core.filter((r) => r.tier === t).length / Math.max(1, core.length);
    perPool.push({
      pool: pool.pool,
      fee: pool.fee,
      quote: pool.quote,
      entry: pool.entry,
      createdTs: pool.ts,
      startTier: start?.tier ?? 0,
      everTiered: core.some((r) => r.tier > 0),
      // The deepest tier reached in the core (1 = A), 0 if never tiered.
      bestTier: Math.min(...core.map((r) => (r.tier > 0 ? r.tier : 9))) % 9,
      startFloorEth: start ? Number(start.floor.toFixed(3)) : 0,
      endTier: end?.tier ?? 0,
      endFloorEth: end ? Number(end.floor.toFixed(3)) : 0,
      endRealEth: end ? Number(end.realEth.toFixed(3)) : 0,
      coreTierShare: { A: round(share(1), 3), B: round(share(2), 3), C: round(share(3), 3), none: round(share(0), 3) },
    });
    // Stale pots on the cohort: the push at each sample's own profile against pots at the trailing-max floor.
    const fee = pool.fee / 1e6;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (r.k < kCore || !r.covered || r.tier === 0 || !r.sample) continue;
      const L = LEVERAGE[r.tier]!;
      const legsRaw = pushLegs({ tick: r.sample.tick, sqrtPriceX96: r.sample.sqrtPriceX96, liquidity: r.sample.liquidity, ticks: r.sample.ticks }, { quoteIsToken0: pool.quoteIsToken0 });
      const toEth = (raw: number) => (pool.quote === "WETH" ? raw / 1e18 : raw / 1e6 / usd(r.ts));
      const legs = Array.from(legsRaw, (x) => (Number.isFinite(x) ? toEth(x) : null));
      pushHours++;
      for (const [key, D] of [["0h", 0], ["24h", 24], ["72h", 72], ["168h", 168]] as const) {
        let rFill = r.floor;
        for (let j = i; j >= 0 && rows[j]!.k >= r.k - D; j--) if (rows[j]!.covered) rFill = Math.max(rFill, rows[j]!.floor);
        const { c } = breakeven(legs, fee, L, rFill, 0.9871);
        stale[key]!.push(c);
        for (const k of KAPPA) if (c < k) paying[key]![k]!++;
      }
    }
  }
  const startRows = perPool.filter((p) => p.entry === "start" && (p.startTier as number) > 0);
  const lost = startRows.filter((p) => (p.endTier as number) === 0);
  const lower = startRows.filter((p) => (p.endTier as number) > (p.startTier as number));
  const fellReal = perPool.filter((p) => p.entry === "start").filter((p) => (p.endRealEth as number) < 4);
  const byTier = [1, 2, 3].map((t) => {
    const g = startRows.filter((p) => p.startTier === t);
    return { tier: ["", "A", "B", "C"][t], pools: g.length, lostTier: g.filter((p) => p.endTier === 0).length, lowerTier: g.filter((p) => (p.endTier as number) > t).length };
  });
  const newRows = perPool.filter((p) => p.entry === "new");
  const q = (a: number[], x: number) => round(quantile([...a].sort((u, v) => u - v), x), 4);
  const out = {
    generatedAt: new Date().toISOString(),
    screen: { minQuoteEth: COHORT_MIN_QUOTE_ETH, minFeePips: MIN_FEE_PIPS, checkpoints: cps.length },
    method: "band-only floor proxy on 4-hourly archive samples (centre at the newest stored pair's tick); an upper estimate of the true floor",
    cohort: { atCoreStart: perPool.filter((p) => p.entry === "start").length, launchedInWindow: newRows.length, tieredAtCoreStart: startRows.length },
    attrition: {
      tieredAtCoreStart: startRows.length,
      noTierOnNov3: lost.length,
      lowerTierOnNov3: lower.length,
      byStartTier: byTier,
      realQuoteBelow4EthOnNov3: `${fellReal.length} of ${perPool.filter((p) => p.entry === "start").length}`,
    },
    launches: {
      pools: newRows.length,
      everTiered: newRows.filter((p) => p.everTiered).length,
      everTierA: newRows.filter((p) => p.bestTier === 1).length,
      tieredOnNov3: newRows.filter((p) => (p.endTier as number) > 0).length,
    },
    stalePots: {
      sampleHours: pushHours,
      kappaZero: Object.fromEntries(Object.entries(stale).map(([k, a]) => [k, q(a, 0)])),
      kappaAt1pct: Object.fromEntries(Object.entries(stale).map(([k, a]) => [k, q(a, 0.01)])),
      payingShare: Object.fromEntries(Object.entries(paying).map(([k, m]) => [k, Object.fromEntries(Object.entries(m).map(([kk, v]) => [kk, round(v / Math.max(1, pushHours), 4)]))])),
    },
    pools: perPool,
  };
  writeFileSync(join(import.meta.dir, "..", "out", "cohort.json"), `${JSON.stringify(out, null, 1)}\n`);
  log(`cohort report: ${JSON.stringify({ cohort: out.cohort, attrition: out.attrition, launches: out.launches, stale: out.stalePots.kappaAt1pct })}`);
}

async function main() {
  const mode = process.argv[2];
  if (mode === "report") return report();
  if (mode === "refine") return refine();
  if (mode === "enumerate") return enumerate();
  if (mode === "balances") return balances();
  if (mode === "select") return select();
  if (mode === "sample") return sample();
  console.error("usage: bun src/cohort.ts enumerate|balances|select|sample|refine|report");
  process.exit(2);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(scrub(err));
    process.exit(1);
  });
}
