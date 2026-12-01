// P0.5 replay. Rebuilds every pool from its own Initialize event: the exact tick profile (Mint and Burn), V3's
// observation writes and the V3Adapter's 60 s TWAP points, checked against every hourly archive sample (state and the
// sampled ±1,300-tick profile). It then measures depth on four sampling schedules, prices pushes at every hour and at
// the thinnest states inside it, and runs the pots at L = 10, 25 and 100 on the sdk's math.
//
//   bun src/replay.ts [--cadences 5,60,900,3600,21600] [--validate-only]
//
// Reads backtest/data/{logs/pinax*,state,chainlink,pons}; writes backtest/data/replay/* (series for push.ts) and
// backtest/out/replay.json plus backtest/out/depth_4h.csv.
//
// Depth schedules (core.md §5.5, §5.5a). Each feeds its own DepthWindow; all four record the same points.
// - hourly: a band sample at every :00, which is what the hourly archive samples allowed before;
// - intra: hourly, plus one random commit-like time per hour and every LP state that stood 60 s (the moments a commit
//   could have sampled);
// - keep: the keeper cadence alone: about every 30 min at random offsets while Warming, every 2 h once Active, and a
//   retry every 10 min after a skipped sample;
// - keepNR: the same cadence without retries.
// USDG pools keep their depth window in USDG and convert the floor once, at read time, at QuoteDepth's lower ETH value
// over completed hours (core.md §5.8).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BAND, bandSample, DepthWindow, LEVERAGE, tierOf } from "./depth";
import { coveredChunks, readChunkEvents } from "./logs";
import { POOLS, periodOf, QUOTE_DECIMALS, REFERENCE_POOL, WINDOW, poolIndex } from "./pools";
import {
  balancedReturns,
  DEFAULTS,
  KeepCache,
  type PointSeries,
  type PotParams,
  roundTrip,
  SKIPPED,
  zeroFlow,
} from "./pots";
import { TickProfile } from "./profile";
import { N_LEGS, pushLegs } from "./pushmath";
import { twapWad, virtualQuoteReserve } from "@sagitta/sdk";
import { Columns, firstAtOrAfter, lastAtOrBefore, quantile, round } from "./series";
import { type PoolMeta, readSamples, type Sample } from "./state";
import { GridBuilder, type GridPoint, maturityGrid, PoolReplay, pointTick, stepsFor, updateCalls, W } from "./v3";

export const DATA = join(import.meta.dir, "..", "data");
export const OUT = join(import.meta.dir, "..", "out");
export const REPLAY_DIR = join(DATA, "replay");

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : fallback;
};
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

export type PointCols = "g" | "g0" | "dTc" | "depth" | "reveal";
export type SecondCols = "t" | "tick" | "quoteIn" | "gross";
export type WriteCols = "t" | "tick";

/** Keeper cadence (core.md §8.5, D-56): Warming markets about every 30 min, Active ones at least every 2 h. */
export const KEEP_WARMING = 1_800;
export const KEEP_ACTIVE = 7_200;
export const KEEP_RETRY = 600;
/** An LP state counts as a sample a commit could have taken once it has stood one window. */
export const LP_STATE_MIN = 60;
/** The profile window around the live tick that push legs and band samples read (the archive sampler's range). */
const PROFILE_RANGE = 1_300;

// "excl" is the hourly schedule with the coin's fee recipient's share of the locked Pons V1 position taken out of every
// band sample and point depth (option (ii) for D-62: R counts only liquidity whose fees the recipient does not earn).
const CHANNELS = ["hourly", "intra", "keep", "keepNR", "excl"] as const;
type Channel = (typeof CHANNELS)[number];

/** Hourly archive samples, merged across sampler files and checked contiguous from k = 0. */
export function loadSamples(every = 60): Sample[] {
  const all = readSamples(join(DATA, "state"), every);
  const out: Sample[] = [];
  for (const s of all) {
    if (s.k !== out.length) break; // a gap (a sampler still running): stop at the contiguous prefix
    out.push(s);
  }
  return out;
}

export function loadMeta(): PoolMeta[] {
  return JSON.parse(readFileSync(join(DATA, "state", "meta.json"), "utf8")) as PoolMeta[];
}

export type ChainlinkRow = { block: number; ts: number; answer: string };
export function loadChainlink(): { ts: number[]; usd: number[] } {
  const rows = JSON.parse(readFileSync(join(DATA, "chainlink", "eth_usd.json"), "utf8")) as ChainlinkRow[];
  rows.sort((a, b) => a.ts - b.ts);
  return { ts: rows.map((r) => r.ts), usd: rows.map((r) => Number(r.answer) / 1e8) };
}

export type Locked = { liquidity: bigint; lo: number; hi: number; keep: number };

/** The Pons V1 locked positions (src/pons.ts), keyed by pool address. */
export function loadLocked(): Map<string, Locked> {
  const file = join(DATA, "pons", "locked.json");
  const out = new Map<string, Locked>();
  if (!existsSync(file)) return out;
  const rows = JSON.parse(readFileSync(file, "utf8")) as { pool: string; tickLower: number; tickUpper: number; liquidity: string; protocolShare: number }[];
  for (const r of rows) out.set(r.pool.toLowerCase(), { liquidity: BigInt(r.liquidity), lo: r.tickLower, hi: r.tickUpper, keep: 1 - r.protocolShare });
  return out;
}

/** The coin's fee recipient's share of a push's swap fee at the live tick: (1 − protocolShare)·L_locked / L_inRange. */
export function recipientShare(lk: Locked | undefined, tick: number, liquidity: bigint): number {
  if (!lk || liquidity <= 0n || tick < lk.lo || tick >= lk.hi) return 0;
  return Math.min(1, (lk.keep * Number(lk.liquidity)) / Number(liquidity));
}

/** mulberry32: a small seeded PRNG, so the random probe times are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Mismatch = { k: number; block: number; field: string; got: string; want: string };

/** One probed state: the band (raw quote units, null when skipped), every push leg's quote, the recipient share. */
type State = {
  t: number;
  band: number | null;
  /** The band without the fee recipient's share of the locked position (equals band off Pons V1). */
  bandExcl: number | null;
  skip: string | null;
  legs: Float64Array | null;
  s: number;
  T: number;
  tau: number;
  tick: number;
};

/** Intra-hour minima for one hourly row: band and every push leg (third party, and the fee recipient's net cost). */
type Agg = { band: number; legs: Float64Array; legsRecip: Float64Array; states: number; lpStates: number };
const newAgg = (): Agg => ({
  band: Number.POSITIVE_INFINITY,
  legs: new Float64Array(N_LEGS).fill(Number.POSITIVE_INFINITY),
  legsRecip: new Float64Array(N_LEGS).fill(Number.POSITIVE_INFINITY),
  states: 0,
  lpStates: 0,
});

type Keeper = { next: number; active: boolean; retry: boolean; samples: number; skips: number };

type RawRow = {
  t: number;
  tick: number;
  liquidity: number;
  s: number;
  bandTicks: number;
  band: number | null;
  skip: string | null;
  floors: Record<Channel, { floor: number; covered: boolean; pointMin: number }>;
  intraBand: number | null;
  legs00: number[];
  legsIntra: number[];
  legsIntraRecip: number[];
  states: number;
  lpStates: number;
};

type PoolRun = {
  idx: number;
  meta: PoolMeta;
  seeded: boolean;
  createdTs: number;
  initTick: number;
  replay: PoolReplay;
  grid: GridBuilder;
  prof: TickProfile;
  points: Columns<PointCols>;
  seconds: Columns<SecondCols>;
  writes: Columns<WriteCols>;
  pendingDTc: number | null;
  dw: Record<Channel, DepthWindow>;
  curSec: number;
  curTick: number;
  curIn: number;
  curGross: number;
  mismatches: Mismatch[];
  checked: number;
  profileChecks: number;
  profileMismatches: number;
  lp: (State & { confirm: number }) | null;
  agg: Map<number, Agg>;
  rows: RawRow[];
  rand: () => number;
  nextRandom: number;
  keep: Keeper;
  keepNR: Keeper;
  lpEvents: number;
  lpStates: number;
  locked: Locked | undefined;
  /** The recipient's share of the locked liquidity, keep·L_locked (0 off Pons V1). */
  exclL: bigint;
};

/** The row a state at time t belongs to: the next :00 (a state at exactly h·3600 belongs to row h). */
const rowHour = (t: number) => Math.ceil(t / 3600);

/** Streams every pulled event once from the first Initialize, probing depth and pushes on the way. */
function rebuild(samples: Sample[], meta: PoolMeta[], toBlock: number, endTs: number, chainlink: { ts: number[]; usd: number[] }) {
  const { chunks } = coveredChunks(join(DATA, "logs"), "pinax", WINDOW.historyFromBlock);
  const locked = loadLocked();
  const clTs = Float64Array.from(chainlink.ts);
  /** In-stream ETH value of a raw quote amount (Chainlink for USDG): only the keeper's activation check uses it. */
  const ethNow = (i: number, q: number, t: number) => {
    if (POOLS[i]!.quote === "WETH") return q / 1e18;
    const ci = lastAtOrBefore(clTs, clTs.length, t);
    return q / 1e6 / (ci >= 0 ? chainlink.usd[ci]! : chainlink.usd[0]!);
  };
  const runs: PoolRun[] = POOLS.map((spec, i) => {
    const r = {
      idx: i,
      meta: meta[i]!,
      seeded: false,
      createdTs: Number.POSITIVE_INFINITY,
      initTick: 0,
      prof: new TickProfile(),
      points: new Columns<PointCols>(["g", "g0", "dTc", "depth", "reveal"]),
      seconds: new Columns<SecondCols>(["t", "tick", "quoteIn", "gross"]),
      writes: new Columns<WriteCols>(["t", "tick"]),
      pendingDTc: null,
      dw: Object.fromEntries(CHANNELS.map((c) => [c, new DepthWindow()])) as Record<Channel, DepthWindow>,
      curSec: -1,
      curTick: 0,
      curIn: 0,
      curGross: 0,
      mismatches: [],
      checked: 0,
      profileChecks: 0,
      profileMismatches: 0,
      lp: null,
      agg: new Map(),
      rows: [],
      rand: rng(0x5a61 + 7919 * i),
      nextRandom: Number.POSITIVE_INFINITY,
      keep: { next: Number.POSITIVE_INFINITY, active: false, retry: true, samples: 0, skips: 0 },
      keepNR: { next: Number.POSITIVE_INFINITY, active: false, retry: false, samples: 0, skips: 0 },
      lpEvents: 0,
      lpStates: 0,
      locked: locked.get(spec.address.toLowerCase()),
      exclL: 0n,
    } as unknown as PoolRun;
    const lk = r.locked;
    if (lk) r.exclL = (lk.liquidity * BigInt(Math.round(lk.keep * 1000))) / 1000n;
    return r;
  });

  const recordPoint = (r: PoolRun, j: number) => {
    const g = r.points.get("g", j);
    const d = r.points.get("depth", j);
    for (const c of CHANNELS) if (c !== "excl") r.dw[c].recordPoint(g, d, g - W);
    let dx = d;
    if (r.exclL > 0n) {
      // The point's mean in-range liquidity without the recipient's share (virtualQuoteReserve is linear in L).
      const dTc = r.points.get("dTc", j);
      const tk = pointTick(dTc);
      if (tk >= r.locked!.lo && tk < r.locked!.hi) dx = Math.max(0, d - Number(virtualQuoteReserve(r.exclL, twapWad(0n, BigInt(dTc), 0n, BigInt(W)), !r.meta.quoteIsToken0)));
    }
    r.dw.excl.recordPoint(g, dx, g - W);
  };
  /** The open run's frontier point: update appends it on every call (core.md §5.3), so every probe records it. */
  const recordFrontier = (r: PoolRun) => {
    if (r.points.n > 0) recordPoint(r, r.points.n - 1);
  };
  const onPoint = (r: PoolRun, pt: GridPoint) => {
    // Identical-run compression (core.md `_candidate`): keep the run's last point, its first g and its lowest depth.
    const depth = Number(pt.depth);
    const n = r.points.n;
    if (r.pendingDTc === pt.dTc && n > 0) {
      r.points.setLast({ g: pt.g, g0: r.points.get("g0", n - 1), dTc: pt.dTc, depth: Math.min(r.points.get("depth", n - 1), depth), reveal: pt.reveal });
    } else {
      if (n > 0) recordPoint(r, n - 1); // the previous run is closed and appended
      r.points.push({ g: pt.g, g0: pt.g, dTc: pt.dTc, depth, reveal: pt.reveal });
      r.pendingDTc = pt.dTc;
    }
  };

  const randomTime = (r: PoolRun, h: number) => (h - 1) * 3600 + 1 + Math.floor(r.rand() * 3598);
  const nextSlot = (r: PoolRun, t: number, slot: number) => (Math.floor(t / slot) + 1) * slot + Math.floor(r.rand() * slot);

  const seed = (r: PoolRun, ts: number, tick: number, sqrtPriceX96: bigint) => {
    const obs = { ts, tc: 0, spl: 0n };
    r.grid = new GridBuilder(obs, r.meta.quoteIsToken0, (pt) => onPoint(r, pt));
    r.replay = new PoolReplay({ tick, liquidity: 0n, sqrtPriceX96, obs }, (w) => {
      r.grid.push(w);
      r.writes.push({ t: w.ts, tick: w.tick });
    });
    r.seeded = true;
    r.createdTs = ts;
    r.initTick = tick;
    r.curTick = tick;
    r.nextRandom = randomTime(r, rowHour(ts) + 1);
    r.keep.next = ts + Math.floor(r.rand() * KEEP_WARMING);
    r.keepNR.next = r.keep.next;
  };

  const stateAt = (r: PoolRun, t: number, withLegs: boolean): State => {
    const tick = r.replay.tick;
    const L = r.replay.liquidity;
    const ticks = r.prof.window(tick - PROFILE_RANGE, tick + PROFILE_RANGE);
    let band: number | null = null;
    let bandExcl: number | null = null;
    let skip: string | null = null;
    let T = Number.NaN;
    let tau = Number.NaN;
    if (r.points.n === 0) skip = "NoCenter";
    else {
      T = pointTick(r.points.get("dTc", r.points.n - 1));
      tau = r.grid.lastWriteTick ?? tick;
      const res = bandSample({ tick, liquidity: L, ticks }, T, tau, r.meta.quoteIsToken0);
      if (res.ok) band = Number(res.depth);
      else skip = res.reason;
      if (res.ok && r.exclL > 0n) {
        // The same profile with the recipient's share burned: in-range L falls inside the locked range, and the
        // range's own ends (if inside the window) lose that liquidityNet.
        const lk = r.locked!;
        const x = r.exclL;
        const inRange = tick >= lk.lo && tick < lk.hi;
        const tx = ticks.map(([tt, n]) => [tt, tt === lk.lo ? n - x : tt === lk.hi ? n + x : n] as [number, bigint]);
        const ex = bandSample({ tick, liquidity: inRange ? L - x : L, ticks: tx }, T, tau, r.meta.quoteIsToken0);
        bandExcl = ex.ok ? Number(ex.depth) : 0;
      } else bandExcl = band;
    }
    const legs = withLegs ? pushLegs({ tick, sqrtPriceX96: r.replay.sqrtPriceX96, liquidity: L, ticks }, r.meta) : null;
    return { t, band, bandExcl, skip, legs, s: recipientShare(r.locked, tick, L), T, tau, tick };
  };

  const include = (r: PoolRun, st: State, lp: boolean) => {
    const h = rowHour(st.t);
    let a = r.agg.get(h);
    if (!a) r.agg.set(h, (a = newAgg()));
    if (st.band !== null && st.band < a.band) a.band = st.band;
    if (st.legs) {
      for (let j = 0; j < N_LEGS; j++) {
        const q = st.legs[j]!;
        if (!Number.isFinite(q)) continue;
        if (q < a.legs[j]!) a.legs[j] = q;
        const net = (1 - st.s) * q;
        if (net < a.legsRecip[j]!) a.legsRecip[j] = net;
      }
    }
    a.states++;
    if (lp) a.lpStates++;
  };

  const confirmLp = (r: PoolRun) => {
    const st = r.lp!;
    r.lp = null;
    if (st.band !== null) r.dw.intra.recordBand(st.confirm, st.band);
    include(r, { ...st, t: st.confirm }, true);
    r.lpStates++;
  };

  const hourlyProbe = (t: number) => {
    for (const r of runs) {
      if (!r.seeded || r.createdTs >= t) continue;
      recordFrontier(r);
      const st = stateAt(r, t, true);
      if (st.band !== null) {
        r.dw.hourly.recordBand(t, st.band);
        r.dw.intra.recordBand(t, st.band);
        r.dw.excl.recordBand(t, st.bandExcl ?? st.band);
      }
      include(r, st, false);
      const h = t / 3600;
      const a = r.agg.get(h)!;
      r.agg.delete(h);
      const floors = Object.fromEntries(
        CHANNELS.map((c) => {
          const f = r.dw[c].floor(t);
          return [c, { floor: f.floor, covered: f.covered, pointMin: f.pointMin }];
        }),
      ) as RawRow["floors"];
      const fin = (x: number) => (Number.isFinite(x) ? x : Number.NaN);
      r.rows.push({
        t,
        tick: st.tick,
        liquidity: Number(r.replay.liquidity),
        s: st.s,
        bandTicks: Number.isFinite(st.T) ? r.prof.count(st.T - BAND, st.T + BAND) : 0,
        band: st.band,
        skip: st.skip,
        floors,
        intraBand: Number.isFinite(a.band) ? a.band : null,
        legs00: Array.from(st.legs!, fin),
        legsIntra: Array.from(a.legs, fin),
        legsIntraRecip: Array.from(a.legsRecip, fin),
        states: a.states,
        lpStates: a.lpStates,
      });
    }
  };

  const keeperProbe = (r: PoolRun, which: "keep" | "keepNR", t: number) => {
    recordFrontier(r);
    const K = r[which];
    const st = stateAt(r, t, false);
    K.samples++;
    if (st.band !== null) {
      r.dw[which].recordBand(t, st.band);
      if (!K.active) {
        const f = r.dw[which].floor(t);
        if (f.covered && tierOf(ethNow(r.idx, f.floor, t)) > 0) K.active = true;
      }
      K.next = nextSlot(r, t, K.active ? KEEP_ACTIVE : KEEP_WARMING);
    } else {
      K.skips++;
      K.next = K.retry ? t + KEEP_RETRY : nextSlot(r, t, K.active ? KEEP_ACTIVE : KEEP_WARMING);
    }
  };

  // Timers: the global :00, and per pool the LP-state confirmation, the random probe and both keeper schedules.
  // At equal times the per-pool ones run first, so an hourly row sees every state that belongs to it.
  let nextHour = Number.POSITIVE_INFINITY;
  /** The earliest pending timer (a cache the event loop compares against; runTimers refreshes it). */
  let nextDue = Number.POSITIVE_INFINITY;
  const runTimers = (before: number) => {
    for (;;) {
      let best = nextHour;
      let who: PoolRun | null = null;
      let kind = 4;
      for (const r of runs) {
        if (!r.seeded) continue;
        const cands: [number, number][] = [
          [r.lp ? r.lp.confirm : Number.POSITIVE_INFINITY, 0],
          [r.nextRandom, 1],
          [r.keep.next, 2],
          [r.keepNR.next, 3],
        ];
        for (const [tt, kk] of cands) {
          if (tt < best || (tt === best && kk < kind)) {
            best = tt;
            who = r;
            kind = kk;
          }
        }
      }
      if (!(best < before)) {
        nextDue = best;
        return;
      }
      if (kind === 4) {
        hourlyProbe(best);
        nextHour = best + 3600;
        continue;
      }
      const r = who!;
      if (kind === 0) confirmLp(r);
      else if (kind === 1) {
        recordFrontier(r);
        const st = stateAt(r, best, true);
        if (st.band !== null) r.dw.intra.recordBand(best, st.band);
        include(r, st, false);
        r.nextRandom = randomTime(r, rowHour(best) + 1);
      } else keeperProbe(r, kind === 2 ? "keep" : "keepNR", best);
    }
  };

  const flushSecond = (r: PoolRun) => {
    if (r.curSec >= 0) r.seconds.push({ t: r.curSec, tick: r.curTick, quoteIn: r.curIn, gross: r.curGross });
    r.curIn = 0;
    r.curGross = 0;
  };

  const validate = (k: number) => {
    const s = samples[k]!;
    POOLS.forEach((_, i) => {
      const r = runs[i]!;
      const p = s.pools[i];
      if (!p) return;
      r.checked++;
      if (!r.seeded) {
        if (r.mismatches.length < 50) r.mismatches.push({ k, block: s.block, field: "seeded", got: "false", want: "true" });
        return;
      }
      const rp = r.replay;
      const o = p.obs[0];
      const checks: [string, string, string][] = [
        ["tick", String(rp.tick), String(p.tick)],
        ["liquidity", rp.liquidity.toString(), p.liquidity],
        ["sqrtPriceX96", rp.sqrtPriceX96.toString(), p.sqrtPriceX96],
      ];
      if (o) {
        checks.push(["obs.ts", String(rp.last.ts), String(o[0])]);
        checks.push(["obs.tickCumulative", String(rp.last.tc), o[1]]);
        checks.push(["obs.secondsPerLiquidityX128", rp.last.spl.toString(), o[2]]);
      }
      for (const [field, got, want] of checks) {
        if (got !== want && r.mismatches.length < 50) r.mismatches.push({ k, block: s.block, field, got, want });
      }
      // The rebuilt profile against the sampled one (initialized ticks and liquidityNet inside the sampled range).
      const mine = r.prof.window(p.range[0], p.range[1]);
      r.profileChecks++;
      const same = mine.length === p.ticks.length && mine.every(([t, n], j) => t === p.ticks[j]![0] && n.toString() === p.ticks[j]![1]);
      if (!same) {
        r.profileMismatches++;
        if (r.mismatches.length < 50) r.mismatches.push({ k, block: s.block, field: "profile", got: `${mine.length} ticks`, want: `${p.ticks.length} ticks` });
      }
    });
  };

  let k = 0;
  let events = 0;
  const t0 = Date.now();
  for (const ev of readChunkEvents(chunks, toBlock)) {
    if (ev.ts > nextDue) runTimers(ev.ts);
    while (k < samples.length && samples[k]!.block < ev.block) validate(k++);
    const r = runs[ev.pool]!;
    if (ev.kind === 3) {
      if (!r.seeded) {
        seed(r, ev.ts, ev.tick, ev.sqrtPriceX96);
        if (!Number.isFinite(nextHour)) nextHour = rowHour(ev.ts + 1) * 3600;
        nextDue = Math.min(nextDue, nextHour, r.nextRandom, r.keep.next);
      }
      continue;
    }
    if (!r.seeded) throw new Error(`${POOLS[ev.pool]!.name}: event before Initialize at block ${ev.block}`);
    r.replay.apply(ev);
    if (ev.kind === 0) {
      if (ev.ts !== r.curSec) {
        flushSecond(r);
        r.curSec = ev.ts;
      }
      r.curTick = ev.tick;
      const qIn = Number(r.meta.quoteIsToken0 ? ev.amount0 : ev.amount1) / 10 ** QUOTE_DECIMALS[POOLS[ev.pool]!.quote];
      r.curIn += qIn;
      r.curGross += Math.abs(qIn);
    } else if (ev.amount > 0n) {
      r.prof.modify(ev.tickLower, ev.tickUpper, ev.amount, ev.kind === 1 ? 1 : -1);
      r.lpEvents++;
      if (r.lp) {
        if (r.lp.confirm <= ev.ts) confirmLp(r);
        else r.lp = null; // the previous state stood less than a window
      }
      r.lp = { ...stateAt(r, ev.ts, true), confirm: ev.ts + LP_STATE_MIN };
      if (r.lp.confirm < nextDue) nextDue = r.lp.confirm;
    }
    if (++events % 1_000_000 === 0) log(`replayed ${events} events (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  }
  runTimers(endTs + 1);
  while (k < samples.length && samples[k]!.block <= toBlock) validate(k++);
  for (const r of runs) flushSecond(r);
  log(`replayed ${events} events from block ${WINDOW.historyFromBlock}; validated ${k} samples`);
  return runs;
}

/**
 * QuoteDepth's ETH price at t (core.md §5.8): the larger of Chainlink and the most ETH-expensive 4 h bucket mean of
 * WETH/USDG over the 24–28 h window, from completed hours only (the current hour is not yet a mean).
 */
function usdLegs(ref: PoolRun, chainlink: { ts: number[]; usd: number[] }, fromTs: number, toTs: number) {
  const sec = ref.seconds;
  const hourMean = new Map<number, number>();
  let j = 0;
  let tick = ref.initTick;
  for (let h = Math.floor(fromTs / 3600); h < Math.ceil(toTs / 3600); h++) {
    let sum = 0;
    let t = h * 3600;
    const end = t + 3600;
    while (j < sec.n && sec.get("t", j) < end) {
      const st = sec.get("t", j);
      if (st >= t) {
        sum += tick * (st - t);
        t = st;
      }
      tick = sec.get("tick", j);
      j++;
    }
    sum += tick * (end - t);
    hourMean.set(h, sum / 3600);
  }
  const clTs = Float64Array.from(chainlink.ts);
  const isToken0Weth = ref.meta.quoteIsToken0 === false;
  const priceOfTick = (tk: number) => {
    const p = 1.0001 ** tk * 1e12;
    return isToken0Weth ? p : 1 / p;
  };
  const ethUsdAt = (t: number): number => {
    const ci = lastAtOrBefore(clTs, clTs.length, t);
    const cl = ci >= 0 ? chainlink.usd[ci]! : chainlink.usd[0]!;
    const nb = Math.floor(t / (4 * 3600));
    let best = 0;
    for (let b = nb - 6; b <= nb; b++) {
      let s = 0;
      let n = 0;
      for (let h = b * 4; h < b * 4 + 4 && (h + 1) * 3600 <= t; h++) {
        const m = hourMean.get(h);
        if (m !== undefined) {
          s += m;
          n++;
        }
      }
      if (n >= 1) best = Math.max(best, priceOfTick(s / n));
    }
    return Math.max(cl, best);
  };
  return { ethUsdAt };
}

/** One hourly row, in ETH (what push.ts and report.ts read). Push legs are the quote each leg moves, in ETH. */
export type HourRow = {
  t: number;
  period: "early" | "leadin" | "core";
  tick: number;
  liquidity: number;
  /** The coin's fee recipient's share of a push's fee at :00 (0 off Pons V1). */
  s: number;
  /** Initialized ticks inside [T − BAND, T + BAND): a band walk reads each (≈ 9.3k gas). */
  bandTicks: number;
  pointDepthEth: number;
  bandDepthEth: number | null;
  bandSkip: string | null;
  floorEth: number;
  covered: boolean;
  tier: number;
  intraBandMinEth: number | null;
  intraFloorEth: number;
  intraCovered: boolean;
  intraTier: number;
  keepFloorEth: number;
  keepCovered: boolean;
  keepNRFloorEth: number;
  keepNRCovered: boolean;
  /** The hourly floor without the fee recipient's share of the locked position (option (ii); = floorEth off Pons V1). */
  exclFloorEth: number;
  exclCovered: boolean;
  exclTier: number;
  realQuoteEth: number | null;
  ethUsd: number;
  legs00: (number | null)[];
  legsIntra: (number | null)[];
  legsIntraRecip: (number | null)[];
  states: number;
  lpStates: number;
};

function hourRows(run: PoolRun, ethUsdAt: (t: number) => number, samples: Sample[]): HourRow[] {
  const spec = POOLS[run.idx]!;
  const real = new Map<number, number>();
  for (const s of samples) {
    const p = s.pools[run.idx];
    if (p) real.set(s.t, Number(BigInt(p.quoteBalance)));
  }
  return run.rows.map((r) => {
    const px = spec.quote === "WETH" ? 1 : ethUsdAt(r.t);
    const toEth = (q: number) => (spec.quote === "WETH" ? q / 1e18 : q / 1e6 / px);
    const leg = (x: number) => (Number.isFinite(x) ? round(toEth(x), 9) : null);
    const f = r.floors;
    const rq = real.get(r.t);
    return {
      t: r.t,
      period: periodOf(r.t),
      tick: r.tick,
      liquidity: r.liquidity,
      s: round(r.s, 5),
      bandTicks: r.bandTicks,
      pointDepthEth: toEth(f.hourly.pointMin),
      bandDepthEth: r.band === null ? null : toEth(r.band),
      bandSkip: r.skip,
      floorEth: toEth(f.hourly.floor),
      covered: f.hourly.covered,
      tier: f.hourly.covered ? tierOf(toEth(f.hourly.floor)) : 0,
      intraBandMinEth: r.intraBand === null ? null : toEth(r.intraBand),
      intraFloorEth: toEth(f.intra.floor),
      intraCovered: f.intra.covered,
      intraTier: f.intra.covered ? tierOf(toEth(f.intra.floor)) : 0,
      keepFloorEth: toEth(f.keep.floor),
      keepCovered: f.keep.covered,
      keepNRFloorEth: toEth(f.keepNR.floor),
      exclFloorEth: toEth(f.excl.floor),
      exclCovered: f.excl.covered,
      exclTier: f.excl.covered ? tierOf(toEth(f.excl.floor)) : 0,
      keepNRCovered: f.keepNR.covered,
      realQuoteEth: rq === undefined ? null : toEth(rq),
      ethUsd: spec.quote === "WETH" ? ethUsdAt(r.t) : px,
      legs00: r.legs00.map(leg),
      legsIntra: r.legsIntra.map(leg),
      legsIntraRecip: r.legsIntraRecip.map(leg),
      states: r.states,
      lpStates: r.lpStates,
    };
  });
}

/**
 * Keeper cadence: point application lag and ticket latency for pokes every C seconds, with and without touches; and
 * the pots at 100× under that cadence. Applying points late is path-equivalent (execution NAV is fixed at maturity),
 * so the pots change only when a backlog outgrows the 4,096-point ring: since round 3 the Market then jumps to the
 * oldest retained point and keeps lastTwap (D-65), so the first retained point pays the merged move and only the
 * path inside the lost stretch is lost. Latency assumes each poke loops update until CaughtUp inside its own
 * transaction (MAX_STEPS bounds one call, not one transaction; see gridStats for the call count).
 */
function cadenceStats(run: PoolRun, cadences: number[], from: number, to: number) {
  const pts = run.points;
  const series: PointSeries = { n: pts.n, g: pts.cols.g, dTc: pts.cols.dTc, g0: pts.cols.g0 };
  const p100: PotParams = { leverage: 100n, coinIsToken0: !run.meta.quoteIsToken0, ...DEFAULTS };
  const keeps = new KeepCache(100n);
  const baseline = zeroFlow(series, from, to, p100, keeps);
  const out: Record<string, unknown>[] = [];
  for (const touch of [true, false]) {
    for (const C of cadences) {
      const applied = new Float64Array(pts.n);
      const mask = new Uint8Array(pts.n);
      let lagSum = 0;
      let lagMax = 0;
      let count = 0;
      let overruns = 0;
      let skipped = 0;
      for (let i = 0; i < pts.n; i++) {
        const g = pts.get("g", i);
        const reveal = pts.get("reveal", i);
        const eff = touch ? Math.min(reveal, Math.ceil(g / C) * C) : reveal;
        const a = Math.ceil(eff / C) * C;
        applied[i] = a;
        if (g >= from && g <= to) {
          const lag = a - g;
          lagSum += lag;
          lagMax = Math.max(lagMax, lag);
          count++;
        }
      }
      for (let i = 0; i < pts.n; ) {
        const a = applied[i]!;
        let j = i;
        while (j < pts.n && applied[j] === a) j++;
        const n = j - i;
        if (n > 4096) {
          // D-65: the overwritten points are never read; the first retained one pays from the old lastTwap.
          for (let q = i; q < j - 4096; q++) mask[q] = SKIPPED;
          if (pts.get("g", i) >= from) {
            overruns++;
            skipped += n - 4096;
          }
        }
        i = j;
      }
      const pots = overruns ? zeroFlow(series, from, to, p100, keeps, undefined, mask) : baseline;
      const writes = run.writes;
      const lat: number[] = [];
      for (let c = from; c <= to - 600; c += 600) {
        const gs = maturityGrid(c);
        const wi = firstAtOrAfter(writes.cols.t, writes.n, gs);
        const organic = wi < writes.n ? writes.get("t", wi) : Number.POSITIVE_INFINITY;
        const eff = touch ? Math.min(organic, Math.ceil(gs / C) * C) : organic;
        if (!Number.isFinite(eff)) continue;
        lat.push(Math.ceil(eff / C) * C - c);
      }
      lat.sort((a, b) => a - b);
      out.push({
        touch,
        cadence: C,
        meanApplyLag: round(lagSum / Math.max(1, count), 1),
        maxApplyLag: lagMax,
        ticketLatencyP50: Math.round(quantile(lat, 0.5)),
        ticketLatencyP90: Math.round(quantile(lat, 0.9)),
        ticketLatencyP99: Math.round(quantile(lat, 0.99)),
        ticketLatencyMax: lat[lat.length - 1] ?? null,
        ringOverruns: overruns,
        pointsSkipped: skipped,
        zeroFlow100x: {
          finalUpShare: round(pots.finalUpShare),
          turnoverPerDay: round(pots.turnoverPerDay, 3),
          movesPaid: pots.movesPaid,
          sameAsBaseline: pots.finalUpShare === baseline.finalUpShare && pots.movesPaid === baseline.movesPaid,
        },
      });
    }
  }
  return out;
}

/**
 * The adapter's work per day in the core window, at G = 5 s and 10 s (OD-17): stored writes, kept points, grid steps
 * (core.md §5.3: transitions, keep checkpoints and each pair's last grid point) and the fewest update calls under
 * MAX_STEPS = 8 and MAX_READS = 32; steps per write after a quiet stretch; and the zero-flow pots at 100× on the
 * 10 s series (the payment path barely depends on G while G ≪ W).
 */
function gridStats(run: PoolRun, from: number, to: number) {
  const w = run.writes;
  const days = (to - from) / 86_400;
  const out: Record<string, unknown> = {};
  for (const step of [5, 10]) {
    // The 5 s series is the replay's own; the 10 s one is rebuilt from the writes, whose interval ticks give the
    // tickCumulatives exactly (depth is not needed for counts or pots).
    const kept: { g: number; g0: number; dTc: number }[] = [];
    let last: number | null = null;
    const grid =
      step === 5
        ? null
        : new GridBuilder({ ts: run.createdTs, tc: 0, spl: 0n }, run.meta.quoteIsToken0, (pt) => {
            if (last === pt.dTc && kept.length) {
              kept[kept.length - 1]!.g = pt.g;
            } else {
              kept.push({ g: pt.g, g0: pt.g, dTc: pt.dTc });
              last = pt.dTc;
            }
          }, step);
    let tc = 0;
    let prev = run.createdTs;
    const steps = new Float64Array(w.n);
    for (let i = 0; i < w.n; i++) {
      const t = w.get("t", i);
      tc += w.get("tick", i) * (t - prev);
      steps[i] = stepsFor(prev, t, step);
      grid?.push({ ts: t, tc, spl: 0n });
      prev = t;
    }
    if (step === 5) for (let j = 0; j < run.points.n; j++) kept.push({ g: run.points.get("g", j), g0: run.points.get("g0", j), dTc: run.points.get("dTc", j) });
    const i0 = firstAtOrAfter(w.cols.t, w.n, from);
    const i1 = firstAtOrAfter(w.cols.t, w.n, to + 1);
    let stepSum = 0;
    const perWrite: number[] = [];
    for (let i = i0; i < i1; i++) {
      stepSum += steps[i]!;
      perWrite.push(steps[i]!);
    }
    perWrite.sort((a, b) => a - b);
    const keptCore = kept.filter((p) => p.g >= from && p.g <= to).length;
    const row: Record<string, unknown> = {
      writesPerDay: round((i1 - i0) / days, 1),
      pointsPerDay: round(keptCore / days, 1),
      stepsPerDay: round(stepSum / days, 1),
      updateCallsPerDay: round(updateCalls(steps, i0, i1) / days, 1),
      /** The same with MAX_STEPS = 32 (a P1.1 option: fewer, larger update calls). */
      updateCallsPerDayAt32Steps: round(updateCalls(steps, i0, i1, 32) / days, 1),
      stepsPerWrite: { p50: quantile(perWrite, 0.5), p90: quantile(perWrite, 0.9), max: perWrite[perWrite.length - 1] ?? 0 },
    };
    if (step === 10) {
      const series: PointSeries = {
        n: kept.length,
        g: Float64Array.from(kept, (p) => p.g),
        dTc: Float64Array.from(kept, (p) => p.dTc),
        g0: Float64Array.from(kept, (p) => p.g0),
      };
      const p: PotParams = { leverage: 100n, coinIsToken0: !run.meta.quoteIsToken0, ...DEFAULTS };
      const z = zeroFlow(series, from, to, p, new KeepCache(100n));
      row.zeroFlow100x = { crushes: z.crushes, turnoverPerDay: round(z.turnoverPerDay, 3), crushedHours: round(z.crushedHours) };
    }
    out[`G${step}`] = row;
  }
  return out;
}

function pointStats(run: PoolRun, from: number, to: number) {
  const pts = run.points;
  const i0 = firstAtOrAfter(pts.cols.g, pts.n, from);
  const moves: number[] = [];
  let zero = 0;
  for (let i = Math.max(1, i0); i < pts.n && pts.get("g", i) <= to; i++) {
    const d = Math.abs(pts.get("dTc", i) - pts.get("dTc", i - 1)) / W;
    if (d === 0) zero++;
    else moves.push(d);
  }
  moves.sort((a, b) => a - b);
  const frac = (L: number, ticks: number) => 1 - 1.0001 ** (-L * ticks);
  const q = (x: number) => quantile(moves, x);
  return {
    pointsKept: pts.n,
    pointsInWindow: moves.length + zero,
    nonzeroMoves: moves.length,
    absDeltaTicks: { p50: round(q(0.5), 3), p90: round(q(0.9), 3), p99: round(q(0.99), 3), max: round(moves[moves.length - 1] ?? 0, 3) },
    lossFractionPerPoint: Object.fromEntries(
      [10, 25, 100].map((L) => [L, { p50: round(frac(L, q(0.5)), 5), p90: round(frac(L, q(0.9)), 5), p99: round(frac(L, q(0.99)), 5) }]),
    ),
  };
}

/** Pots on the move rule alone (zero flow) and fee-inclusive holder round trips, for the core and the earlier life. */
function potRuns(run: PoolRun, lifeFrom: number, to: number, traces: Record<string, number[]>) {
  const pts: PointSeries = { n: run.points.n, g: run.points.cols.g, dTc: run.points.cols.dTc, g0: run.points.cols.g0 };
  const coinIsToken0 = !run.meta.quoteIsToken0;
  const starts = [
    { label: "life", from: lifeFrom },
    { label: "leadin", from: Math.max(lifeFrom, WINDOW.fromTs) },
    { label: "core", from: WINDOW.coreFromTs },
    { label: "oct04", from: Date.UTC(2026, 9, 4) / 1000 },
  ].filter((s) => s.from + 86_400 <= to);
  const spans = [
    { label: "pre", from: lifeFrom, to: WINDOW.coreFromTs },
    { label: "core", from: WINDOW.coreFromTs, to },
  ].filter((s) => s.from + 2 * 86_400 <= s.to);
  const res: Record<string, unknown> = {};
  for (const L of [10, 25, 100]) {
    const p: PotParams = { leverage: BigInt(L), coinIsToken0, ...DEFAULTS };
    const keeps = new KeepCache(BigInt(L));
    const zf = Object.fromEntries(
      starts.map((s) => {
        const trace: number[] = [];
        const end = s.label === "leadin" ? Math.min(to, WINDOW.coreFromTs) : to;
        const st = zeroFlow(pts, s.from, end, p, keeps, s.label === "core" ? trace : undefined);
        if (s.label === "core") traces[L] = trace.map((x) => round(x, 4));
        return [s.label, st];
      }),
    );
    const trips = (from: number, end: number, hold: number, step: number) => {
      const rs: number[] = [];
      for (let t = from; t + hold + 300 <= end; t += step) {
        for (const side of ["up", "down"] as const) {
          const r = roundTrip(pts, t, hold, side, 100_000_000_000_000_000n, p, keeps, maturityGrid);
          if (r !== null) rs.push(r);
        }
      }
      rs.sort((a, b) => a - b);
      return {
        n: rs.length,
        p10: round(quantile(rs, 0.1)),
        p50: round(quantile(rs, 0.5)),
        p90: round(quantile(rs, 0.9)),
        mean: round(rs.reduce((s, x) => s + x, 0) / Math.max(1, rs.length)),
        winRate: round(rs.filter((x) => x > 0).length / Math.max(1, rs.length)),
        wipedOut: round(rs.filter((x) => x < -0.9).length / Math.max(1, rs.length)),
      };
    };
    const dist = (a: number[]) => ({
      p50: round(quantile(a, 0.5)),
      p90: round(quantile(a, 0.9)),
      p99: round(quantile(a, 0.99)),
      max: round(a[a.length - 1] ?? 0),
      over50pct: round(a.filter((x) => x > 0.5).length / Math.max(1, a.length)),
      over90pct: round(a.filter((x) => x > 0.9).length / Math.max(1, a.length)),
      n: a.length,
    });
    const bySpan = Object.fromEntries(
      spans.map((sp) => {
        const hours: number[] = [];
        for (let t = sp.from; t + 3600 <= sp.to; t += 3600) hours.push(t);
        const days: number[] = [];
        for (let t = sp.from; t + 86_400 <= sp.to; t += 86_400) days.push(t);
        return [
          sp.label,
          {
            balancedHourAbsReturn: dist(balancedReturns(pts, hours, 3600, p, keeps).map(Math.abs).sort((a, b) => a - b)),
            balancedDayAbsReturn: dist(balancedReturns(pts, days, 86_400, p, keeps).map(Math.abs).sort((a, b) => a - b)),
            roundTrip1h: trips(sp.from, sp.to, 3600, 3600),
            roundTrip24h: trips(sp.from, sp.to, 86_400, 6 * 3600),
          },
        ];
      }),
    );
    res[L] = {
      zeroFlow: Object.fromEntries(
        Object.entries(zf).map(([k, v]) => [
          k,
          {
            ...v,
            turnoverPerDay: round(v.turnoverPerDay, 3),
            crushedHours: round(v.crushedHours),
            balancedHours: round(v.balancedHours),
            finalUpShare: round(v.finalUpShare),
            minLog10NavUp: round(v.minLog10NavUp, 2),
            minLog10NavDown: round(v.minLog10NavDown, 2),
            crushesPerDay: round(v.crushes / Math.max(1e-9, v.days), 3),
            days: round(v.days, 2),
          },
        ]),
      ),
      ...(bySpan.core as object),
      pre: bySpan.pre ?? null,
    };
  }
  return res;
}

/** Tier stability for a market activated at each covered hour: its tier is fixed by the floor then (core.md §4.10). */
function activationStability(rows: HourRow[]) {
  const out: Record<string, unknown> = {};
  const covered = rows.filter((r) => r.covered);
  for (const per of ["early", "leadin", "core", "all"] as const) {
    const share: number[] = [];
    let fell = 0;
    let n = 0;
    for (let i = 0; i < covered.length; i++) {
      const r = covered[i]!;
      if (per !== "all" && r.period !== per) continue;
      const T = r.tier;
      if (T === 0) continue;
      const next = covered.slice(i + 1, i + 1 + 720);
      if (next.length < 240) continue;
      n++;
      const ok = next.filter((x) => x.tier !== 0 && x.tier <= T).length;
      share.push(ok / next.length);
      if (ok < next.length) fell++;
    }
    share.sort((a, b) => a - b);
    out[per] = {
      activationHours: n,
      fellBelowWithin30d: fell,
      shareOfNext30dAtTierOrDeeper: { min: round(share[0] ?? Number.NaN, 3), p10: round(quantile(share, 0.1), 3), mean: round(share.reduce((s, x) => s + x, 0) / Math.max(1, share.length), 3) },
    };
  }
  return out;
}

function depthSummary(rows: HourRow[], run: PoolRun) {
  const byPeriod: Record<string, unknown> = {};
  for (const per of ["early", "leadin", "core", "all"] as const) {
    const rs = rows.filter((r) => per === "all" || r.period === per);
    if (!rs.length) continue;
    const cov = rs.filter((r) => r.covered);
    const floors = cov.map((r) => r.floorEth).sort((a, b) => a - b);
    const tierShare = (t: number) => round(cov.filter((r) => r.tier === t).length / Math.max(1, rs.length));
    // Intra-hour: the floor when commits sample the thinnest moments, against the hourly floor; and the thinnest
    // single state against the hour's floor (a push at that moment against pots sized at the hourly floor).
    const ratio = cov.filter((r) => r.intraCovered && r.floorEth > 0).map((r) => r.intraFloorEth / r.floorEth).sort((a, b) => a - b);
    const thin = cov.filter((r) => r.intraBandMinEth !== null && r.floorEth > 0).map((r) => r.intraBandMinEth! / r.floorEth).sort((a, b) => a - b);
    const keepCov = (key: "keepCovered" | "keepNRCovered") => {
      // Coverage once the hourly schedule is covered, so the warm-up does not count against the keeper.
      const base = rs.filter((r) => r.covered);
      let lapses = 0;
      let prev = true;
      for (const r of base) {
        if (!r[key] && prev) lapses++;
        prev = r[key];
      }
      return { uncoveredHours: base.filter((r) => !r[key]).length, lapses, ofHours: base.length };
    };
    byPeriod[per] = {
      hours: rs.length,
      coveredHours: cov.length,
      floorEth: { min: round(floors[0] ?? 0), p10: round(quantile(floors, 0.1)), p50: round(quantile(floors, 0.5)), p90: round(quantile(floors, 0.9)), max: round(floors[floors.length - 1] ?? 0) },
      tierShare: { A: tierShare(1), B: tierShare(2), C: tierShare(3), warming: round(1 - tierShare(1) - tierShare(2) - tierShare(3)) },
      bandSkips: rs.filter((r) => r.bandSkip).length,
      intraFloorOverHourly: { min: round(ratio[0] ?? Number.NaN, 3), p1: round(quantile(ratio, 0.01), 3), p5: round(quantile(ratio, 0.05), 3), p50: round(quantile(ratio, 0.5), 3), below: round(ratio.filter((x) => x < 0.9999).length / Math.max(1, ratio.length), 3) },
      thinnestStateOverFloor: { min: round(thin[0] ?? Number.NaN, 3), p1: round(quantile(thin, 0.01), 3), p5: round(quantile(thin, 0.05), 3), below: round(thin.filter((x) => x < 1).length / Math.max(1, thin.length), 3) },
      intraTierBelowHourly: round(cov.filter((r) => r.intraTier > r.tier || (r.intraTier === 0 && r.tier > 0)).length / Math.max(1, cov.length), 4),
      keeper: { withRetry: keepCov("keepCovered"), noRetry: keepCov("keepNRCovered") },
      bandTicks: { p50: quantile(rs.map((r) => r.bandTicks).sort((a, b) => a - b), 0.5), p90: quantile(rs.map((r) => r.bandTicks).sort((a, b) => a - b), 0.9), max: Math.max(...rs.map((r) => r.bandTicks)) },
      realQuoteOverFloor: (() => {
        const a = cov.filter((r) => r.realQuoteEth !== null && r.floorEth > 0).map((r) => r.realQuoteEth! / r.floorEth).sort((x, y) => x - y);
        return a.length ? { p10: round(quantile(a, 0.1), 3), p50: round(quantile(a, 0.5), 3), p90: round(quantile(a, 0.9), 3) } : null;
      })(),
    };
  }
  return {
    createdTs: run.createdTs,
    firstCoveredTs: rows.find((r) => r.covered)?.t ?? null,
    lpEvents: run.lpEvents,
    lpStatesCounted: run.lpStates,
    keeperSamples: { withRetry: { samples: run.keep.samples, skips: run.keep.skips }, noRetry: { samples: run.keepNR.samples, skips: run.keepNR.skips } },
    byPeriod,
    activation: activationStability(rows),
  };
}

async function main() {
  const cadences = arg("cadences", "5,60,900,3600,21600").split(",").map(Number);
  const meta = loadMeta();
  const samples = loadSamples(60);
  const chainlink = loadChainlink();
  const { toBlock: logTo } = coveredChunks(join(DATA, "logs"), "pinax", WINDOW.historyFromBlock);
  const toBlock = Math.min(logTo, samples[samples.length - 1]!.block);
  const usable = samples.filter((s) => s.block <= toBlock);
  const toTs = usable[usable.length - 1]!.ts;
  log(`replay blocks ${WINDOW.historyFromBlock}-${toBlock} (to ${new Date(toTs * 1000).toISOString()}), ${usable.length} archive samples`);
  const runs = rebuild(usable, meta, toBlock, toTs, chainlink);
  for (const [i, r] of runs.entries()) {
    log(`${POOLS[i]!.name}: created ${new Date(r.createdTs * 1000).toISOString().slice(0, 10)}, ${r.replay.swaps} swaps ${r.replay.writes} writes ${r.points.n} points; checked ${r.checked} (profiles ${r.profileChecks}), mismatches ${r.mismatches.length}`);
    for (const m of r.mismatches.slice(0, 3)) log(`  k=${m.k} block ${m.block} ${m.field}: got ${m.got} want ${m.want}`);
  }
  if (process.argv.includes("--validate-only")) return;
  const firstTs = Math.min(...runs.map((r) => r.createdTs));
  const { ethUsdAt } = usdLegs(runs[poolIndex(REFERENCE_POOL)]!, chainlink, firstTs, toTs);
  mkdirSync(REPLAY_DIR, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  const summary: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    window: { historyFromBlock: WINDOW.historyFromBlock, archiveFromBlock: WINDOW.fromBlock, toBlock, toTs, archiveSamples: usable.length, coreFromTs: WINDOW.coreFromTs },
    params: { W, G: 5, ...Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, v.toString()])), keeper: { KEEP_WARMING, KEEP_ACTIVE, KEEP_RETRY }, LP_STATE_MIN },
    pools: {} as Record<string, unknown>,
  };
  const csv: string[] = ["pool,t,iso,period,tick,pointDepthEth,bandDepthEth,bandSkip,floorEth,covered,tier,intraFloorEth,keepFloorEth,keepCovered,realQuoteEth,ethUsd"];
  const traces: Record<string, Record<string, number[]>> = {};
  for (let i = 0; i < POOLS.length; i++) {
    const spec = POOLS[i]!;
    const run = runs[i]!;
    const t1 = Date.now();
    run.points.save(join(REPLAY_DIR, `${spec.name}.points.bin`));
    run.seconds.save(join(REPLAY_DIR, `${spec.name}.seconds.bin`));
    run.writes.save(join(REPLAY_DIR, `${spec.name}.writes.bin`));
    const rows = hourRows(run, ethUsdAt, usable);
    writeFileSync(join(REPLAY_DIR, `${spec.name}.hourly.json`), JSON.stringify(rows));
    for (const r of rows.filter((x) => (x.t / 3600) % 4 === 0)) {
      csv.push(
        [
          spec.name, r.t, new Date(r.t * 1000).toISOString(), r.period, r.tick, round(r.pointDepthEth, 4),
          r.bandDepthEth === null ? "" : round(r.bandDepthEth, 4), r.bandSkip ?? "", round(r.floorEth, 4), r.covered ? 1 : 0, r.tier,
          round(r.intraFloorEth, 4), round(r.keepFloorEth, 4), r.keepCovered ? 1 : 0,
          r.realQuoteEth === null ? "" : round(r.realQuoteEth, 4), round(r.ethUsd, 2),
        ].join(","),
      );
    }
    const lifeFrom = rows.find((r) => r.covered)?.t ?? run.createdTs + 86_400;
    const rp = run.replay;
    (summary.pools as Record<string, unknown>)[spec.name] = {
      pair: spec.pair,
      fee: spec.fee,
      quote: spec.quote,
      kind: spec.kind,
      tickSpacing: run.meta.tickSpacing,
      quoteIsToken0: run.meta.quoteIsToken0,
      events: { swaps: rp.swaps, mints: rp.mints, burns: rp.burns, writes: rp.writes },
      validation: {
        samplesChecked: run.checked,
        profilesChecked: run.profileChecks,
        profileMismatches: run.profileMismatches,
        mismatches: run.mismatches.length,
        firstMismatches: run.mismatches.slice(0, 5),
      },
      points: pointStats(run, WINDOW.coreFromTs, toTs),
      depth: depthSummary(rows, run),
      pots: potRuns(run, lifeFrom, toTs, (traces[spec.name] = {})),
      cadence: cadenceStats(run, cadences, WINDOW.coreFromTs, toTs),
      grid: gridStats(run, WINDOW.coreFromTs, toTs),
    };
    log(`${spec.name}: summarized (${((Date.now() - t1) / 1000).toFixed(1)} s)`);
  }
  writeFileSync(join(OUT, "replay.json"), `${JSON.stringify(summary, null, 1)}\n`);
  writeFileSync(join(OUT, "depth_4h.csv"), `${csv.join("\n")}\n`);
  writeFileSync(join(REPLAY_DIR, "pot_traces.json"), JSON.stringify({ from: WINDOW.coreFromTs, step: 3600, traces }));
  log("wrote out/replay.json and out/depth_4h.csv");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
