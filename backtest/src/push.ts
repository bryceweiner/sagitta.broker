// P0.5 push economics: what it costs to push a pool's price by δ and hold it across one 60 s TWAP window, against
// what the push wins from the losing pot; how fast the market undoes large moves; and whether entering after a
// public move pays.
//
//   bun src/push.ts
//
// Reads the replay's hourly rows (push legs priced on the exact profile at every :00 and at the thinnest states inside
// each hour) and series; writes backtest/out/push.json, push_samples.csv and reversion.csv.
//
// Model (spec pp. 10–11, core.md §4.6a, §4.7, §5.5a):
// - Cost of a push leg of size δ: the quote Q(δ) that moves the price by δ on the state's profile, round-tripped through
//   the swap fee twice: 2·f/(1 − f)·Q. A party that earns a share s of the fee on the liquidity it crosses pays
//   (1 − s) of it: the coin's fee recipient on a Pons V1 pool earns s = (1 − protocolShare)·L_locked/L (src/pons.ts).
//   Counter-trading is not added: on these pools flow follows moves rather than undoing them (reversion.csv), which
//   only makes pushes cheaper, so fees alone are the honest lower bound on cost.
// - Win: holding the push for the window moves the TWAP by Δ = ln(1 + δ)/ln(1.0001) ticks, so the losing pot pays
//   (1 − 1.0001^(−L·Δ)) of itself. A pusher alone on the winning side keeps φ of it: 0.96 through one redeem, 0.9871
//   when it splits the redeem (all but MIN_LIVE_SUPPLY first, so the mech share stays in its own pot) and executes both
//   tickets itself for the bounty share.
// - The losing pot is at the pair bound k·c·R_fill/L (k = 2 + 1/40, core.md D-52). R_fill is the floor the last
//   sum-raising fill read: pots stay when R later falls (Q-7), so R_fill is the highest covered floor over the pots'
//   lifetime D before the push (D = 0 is the hour's own floor, the old test).
// - Breakeven: c*/f = min over legs of cost·L / (φ·(1 − keep)·k·R_fill·f). A push pays when κ = c/f exceeds it.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LEVERAGE } from "./depth";
import { POOLS, WINDOW } from "./pools";
import { DEFAULTS, KeepCache, type PointSeries, type PotParams, roundTrip } from "./pots";
import { K_POT, N_LEGS, PUSH_DELTAS, payoutFraction, ticksFor } from "./pushmath";
import { type HourRow, loadMeta, OUT, type PointCols, REPLAY_DIR, type SecondCols } from "./replay";
import { Columns, quantile, round } from "./series";
import { maturityGrid } from "./v3";

export { K_POT, payoutFraction, pushQuote, swapToTick, ticksFor } from "./pushmath";

export const LIFETIMES_H = [0, 4, 24, 72, 168] as const;
export const EXIT = { oneRedeem: 0.96, soleHolder: 0.9871, whole: 1 } as const;
export const KAPPAS = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.48, 0.49, 0.55, 0.6, 0.75, 1] as const;
export const HORIZONS = [1, 2, 5, 10, 15, 30, 45, 60, 120, 300] as const;
/** One-second move sizes for the reversion study; arbitraged USD pools rarely move 0.5% in a second. */
export const REVERSION_CLASSES = [
  { label: "0.2-0.5%", lo: 0.002, hi: 0.005 },
  { label: "0.5-1%", lo: 0.005, hi: 0.01 },
  { label: "1-2%", lo: 0.01, hi: 0.02 },
  { label: ">=2%", lo: 0.02, hi: Number.POSITIVE_INFINITY },
] as const;

const FRAC_CACHE = new Map<string, number>();
const frac = (L: number, j: number) => {
  const key = `${L}|${j}`;
  let v = FRAC_CACHE.get(key);
  if (v === undefined) FRAC_CACHE.set(key, (v = payoutFraction(L, ticksFor(PUSH_DELTAS[Math.floor(j / 2)]!))));
  return v;
};

/**
 * Breakeven κ of one hour (c* as a multiple of f): the cheapest leg's cost against what it wins from a losing pot at
 * k·c·R_fill/L.
 * `legs` are the quote each leg moves (ETH; null where the profile runs out), already net of any fee recapture.
 */
export function breakeven(legs: (number | null)[], f: number, L: number, rFill: number, phi: number): { c: number; leg: number } {
  let best = Number.POSITIVE_INFINITY;
  let arg = -1;
  for (let j = 0; j < N_LEGS; j++) {
    const q = legs[j];
    if (q === null || q === undefined || !(q > 0)) continue;
    const cost = (2 * f * q) / (1 - f);
    const c = (cost * L) / (phi * frac(L, j) * K_POT * rFill * f);
    if (c < best) {
      best = c;
      arg = j;
    }
  }
  return { c: best, leg: arg };
}

/** The best push's net gain, as a share of the losing pot, at κ (negative: no push pays). */
export function bestGain(legs: (number | null)[], f: number, L: number, rFill: number, phi: number, kappa: number): number {
  const pot = (K_POT * kappa * f * rFill) / L;
  let best = Number.NEGATIVE_INFINITY;
  for (let j = 0; j < N_LEGS; j++) {
    const q = legs[j];
    if (q === null || q === undefined || !(q > 0)) continue;
    const g = phi * frac(L, j) - (2 * f * q) / (1 - f) / pot;
    if (g > best) best = g;
  }
  return best;
}

/** Trailing maximum of the covered floor over [t − D, t] (the R a pot alive for D hours may have been filled at). */
export function trailingMax(rows: HourRow[], hours: number): number[] {
  const out = new Array<number>(rows.length);
  const dq: number[] = []; // indices with decreasing floors (a monotone deque)
  for (let i = 0, lo = 0; i < rows.length; i++) {
    const v = rows[i]!.covered ? rows[i]!.floorEth : 0;
    while (dq.length && (rows[dq[dq.length - 1]!]!.covered ? rows[dq[dq.length - 1]!]!.floorEth : 0) <= v) dq.pop();
    dq.push(i);
    while (rows[lo]!.t < rows[i]!.t - hours * 3600) lo++;
    while (dq[0]! < lo) dq.shift();
    const m = rows[dq[0]!]!;
    out[i] = m.covered ? m.floorEth : 0;
  }
  return out;
}

type Scenario = {
  name: string;
  source: "legs00" | "legsIntra" | "legsIntraRecip";
  D: number;
  phi: number;
  /** The floor the pot bound (or, under a payment bound at the current floor, the payment) reads: hourly or keeper cadence. */
  floor?: "hourly" | "keep" | "excl";
};

export const SCENARIOS: Scenario[] = [
  // The old test: the :00 profile against pots at the hour's own floor, one redeem.
  { name: "sameHour", source: "legs00", D: 0, phi: EXIT.oneRedeem },
  // The sole holder's exit, and the thinnest moment inside the hour.
  { name: "sameHourSole", source: "legs00", D: 0, phi: EXIT.soleHolder },
  { name: "intra", source: "legsIntra", D: 0, phi: EXIT.soleHolder },
  // The same against the floor the keeper cadence alone records (2 h Active, 30 min Warming, retries): what a
  // payment bound at the current floor would read between commits.
  { name: "intraKeep", source: "legsIntra", D: 0, phi: EXIT.soleHolder, floor: "keep" },
  // Pots filled earlier at a higher R (pot lifetime D), pushed at the hour's thinnest moment.
  ...([4, 24, 72, 168] as const).map((D) => ({ name: `stale${D}h`, source: "legsIntra" as const, D, phi: EXIT.soleHolder })),
  // The whole payout (a bound on any exit), at the stated lifetime.
  { name: "stale24hWhole", source: "legsIntra", D: 24, phi: EXIT.whole },
  // The coin's fee recipient on a Pons V1 pool (net fee (1 − s)).
  { name: "recipient", source: "legsIntraRecip", D: 0, phi: EXIT.soleHolder },
  // Option (ii): the floor counts only liquidity whose fees the recipient does not earn.
  { name: "recipientExcl", source: "legsIntraRecip", D: 0, phi: EXIT.soleHolder, floor: "excl" },
  { name: "thirdPartyExcl", source: "legsIntra", D: 0, phi: EXIT.soleHolder, floor: "excl" },
  { name: "recipient24h", source: "legsIntraRecip", D: 24, phi: EXIT.soleHolder },
];

function scenarioStats(rows: HourRow[], f: number, sc: Scenario, maxes: Map<number, number[]>, periodFilter: (r: HourRow) => boolean) {
  const rmax = maxes.get(sc.D)!;
  const cs: number[] = [];
  const gains: Record<string, number[]> = Object.fromEntries(KAPPAS.map((k) => [k, [] as number[]]));
  const legs: number[] = new Array(N_LEGS).fill(0);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!periodFilter(r) || !r.covered || r.tier === 0 || !(r.floorEth > 0)) continue;
    if (sc.floor === "keep" && (!r.keepCovered || !(r.keepFloorEth > 0))) continue;
    if (sc.floor === "excl" && (!r.exclCovered || r.exclTier === 0 || !(r.exclFloorEth > 0))) continue;
    const L = LEVERAGE[sc.floor === "excl" ? r.exclTier : r.tier]!;
    const rFill = sc.floor === "keep" ? r.keepFloorEth : sc.floor === "excl" ? r.exclFloorEth : Math.max(r.floorEth, rmax[i]!);
    const { c, leg } = breakeven(r[sc.source], f, L, rFill, sc.phi);
    if (!Number.isFinite(c)) continue;
    cs.push(c);
    legs[leg]!++;
    for (const k of KAPPAS) {
      if (c < k) gains[k]!.push(bestGain(r[sc.source], f, L, rFill, sc.phi, k));
    }
  }
  cs.sort((a, b) => a - b);
  const n = cs.length;
  return {
    hours: n,
    kappaZero: round(cs[0] ?? Number.NaN, 4),
    kappaAt1pct: round(quantile(cs, 0.01), 4),
    kappaP5: round(quantile(cs, 0.05), 4),
    kappaP50: round(quantile(cs, 0.5), 4),
    payingShare: Object.fromEntries(KAPPAS.map((k) => [k, round(gains[k]!.length / Math.max(1, n), 4)])),
    payingHours: Object.fromEntries(KAPPAS.map((k) => [k, gains[k]!.length])),
    medianGainWhenPaying: Object.fromEntries(
      KAPPAS.map((k) => {
        const g = gains[k]!.sort((a, b) => a - b);
        return [k, g.length ? round(quantile(g, 0.5), 5) : null];
      }),
    ),
    bindingLeg: Object.fromEntries(legs.map((x, j) => [`${PUSH_DELTAS[Math.floor(j / 2)]! * 100}%${j % 2 ? "down" : "up"}`, x]).filter(([, x]) => (x as number) > 0)),
  };
}

/** Third-party LP threshold: the fee share s* at which an LP crossing its own liquidity breaks even at κ. */
function lpThreshold(rows: HourRow[], f: number, kappa: number) {
  const s: number[] = [];
  for (const r of rows) {
    if (!r.covered || r.tier === 0 || !(r.floorEth > 0)) continue;
    const { c } = breakeven(r.legsIntra, f, LEVERAGE[r.tier]!, r.floorEth, EXIT.soleHolder);
    if (Number.isFinite(c)) s.push(Math.max(0, 1 - kappa / c));
  }
  s.sort((a, b) => a - b);
  return { p0: round(s[0] ?? Number.NaN, 3), p10: round(quantile(s, 0.1), 3), p50: round(quantile(s, 0.5), 3) };
}

/** Mean reversion after isolated one-second moves of the coin's log price (signed: negative means the move continued). */
export function reversion(sec: Columns<SecondCols>, coinIsToken0: boolean, from: number, to: number) {
  const n = sec.n;
  const u = (i: number) => (coinIsToken0 ? 1 : -1) * sec.get("tick", i);
  const classes = REVERSION_CLASSES.map((c) => ({ label: c.label, lo: ticksFor(c.lo), hi: ticksFor(c.hi) }));
  const res = classes.map((c) => ({ ...c, r: HORIZONS.map(() => [] as number[]), events: 0 }));
  let lastEventT = Number.NEGATIVE_INFINITY;
  let j = 0;
  for (let i = 1; i < n; i++) {
    const t = sec.get("t", i);
    if (t < from || t > to) continue;
    const d = u(i) - u(i - 1);
    const ad = Math.abs(d);
    const c = res.find((x) => ad >= x.lo && ad < x.hi);
    if (!c) continue;
    const isolated = t - lastEventT > 60;
    lastEventT = t;
    if (!isolated) continue;
    c.events++;
    j = i;
    HORIZONS.forEach((h, hi) => {
      while (j + 1 < n && sec.get("t", j + 1) <= t + h) j++;
      c.r[hi]!.push((u(i) - u(j)) / d);
    });
  }
  return res.map((c) => {
    const med = c.r.map((a) => quantile([...a].sort((x, y) => x - y), 0.5));
    const mean = c.r.map((a) => a.reduce((s, x) => s + x, 0) / Math.max(1, a.length));
    const se = c.r.map((a, k) => {
      const m = mean[k]!;
      return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1) / Math.max(1, a.length));
    });
    return {
      class: c.label,
      events: c.events,
      medianReverted: Object.fromEntries(HORIZONS.map((h, i) => [h, round(med[i]!, 3)])),
      meanReverted: Object.fromEntries(HORIZONS.map((h, i) => [h, round(mean[i]!, 3)])),
      meanStdErr: Object.fromEntries(HORIZONS.map((h, i) => [h, round(se[i]!, 3)])),
    };
  });
}

/**
 * Entries after a public move: one second after an isolated move of at least `minTicks`, commit a mint on the side
 * the move favoured ("with") or crushed ("against"), and commit its redeem `hold` seconds later. Both execute at their
 * maturing points' NAV (one window after commit), with every fee, on balanced 1-ETH pots.
 */
export function moveEntries(
  sec: Columns<SecondCols>,
  pts: PointSeries,
  coinIsToken0: boolean,
  from: number,
  to: number,
  minTicks: number,
  hold: number,
  L: number,
): { with: number[]; against: number[] } {
  const p: PotParams = { leverage: BigInt(L), coinIsToken0, ...DEFAULTS };
  const keeps = new KeepCache(BigInt(L));
  const out = { with: [] as number[], against: [] as number[] };
  let last = Number.NEGATIVE_INFINITY;
  for (let i = 1; i < sec.n; i++) {
    const t = sec.get("t", i);
    if (t < from || t + hold + 300 > to) continue;
    const d = (coinIsToken0 ? 1 : -1) * (sec.get("tick", i) - sec.get("tick", i - 1));
    if (Math.abs(d) < minTicks) continue;
    const isolated = t - last > 60;
    last = t;
    if (!isolated) continue;
    const up = d > 0;
    const a = roundTrip(pts, t + 1, hold, up ? "up" : "down", 100_000_000_000_000_000n, p, keeps, maturityGrid);
    const b = roundTrip(pts, t + 1, hold, up ? "down" : "up", 100_000_000_000_000_000n, p, keeps, maturityGrid);
    if (a !== null) out.with.push(a);
    if (b !== null) out.against.push(b);
  }
  return out;
}

const summarize = (rs: number[]) => {
  const a = [...rs].sort((x, y) => x - y);
  const mean = a.reduce((s, x) => s + x, 0) / Math.max(1, a.length);
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, a.length - 1));
  return {
    n: a.length,
    mean: round(mean),
    meanStdErr: round(sd / Math.sqrt(Math.max(1, a.length))),
    p50: round(quantile(a, 0.5)),
    winRate: round(a.filter((x) => x > 0).length / Math.max(1, a.length)),
  };
};

async function main() {
  const meta = loadMeta();
  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    model: { K_POT, exit: EXIT, deltas: PUSH_DELTAS, lifetimesH: LIFETIMES_H, kappas: KAPPAS, scenarios: SCENARIOS },
  };
  const csv = [["pool,t,period,floorEth,rFill24hEth,tier,s,cStarSameHour,cStarIntra,cStarStale24h,cStarStale72h,cStarRecipient"].join(",")];
  const revCsv = ["pool,period,class,events,horizon,medianReverted,meanReverted,meanStdErr"];
  const pools: Record<string, unknown> = {};
  for (let i = 0; i < POOLS.length; i++) {
    const spec = POOLS[i]!;
    const f = spec.fee / 1e6;
    const coinIsToken0 = !meta[i]!.quoteIsToken0;
    const rows = JSON.parse(await Bun.file(join(REPLAY_DIR, `${spec.name}.hourly.json`)).text()) as HourRow[];
    const maxes = new Map<number, number[]>(LIFETIMES_H.map((D) => [D, trailingMax(rows, D)]));
    const isPons = spec.kind === "pons";
    const periods = { core: (r: HourRow) => r.period === "core", pre: (r: HourRow) => r.period !== "core", all: () => true };
    const scen: Record<string, unknown> = {};
    for (const sc of SCENARIOS) {
      if ((sc.source === "legsIntraRecip" || sc.floor === "excl") && !isPons) continue;
      scen[sc.name] = Object.fromEntries(Object.entries(periods).map(([k, fn]) => [k, scenarioStats(rows, f, sc, maxes, fn)]));
    }
    // Daily rows for the CSV: the breakeven under the main scenarios at each 00:00.
    rows.forEach((r, j) => {
      if ((r.t / 3600) % 24 !== 0 || !r.covered || r.tier === 0) return;
      const L = LEVERAGE[r.tier]!;
      const cAt = (src: Scenario["source"], D: number, phi: number) => round(breakeven(r[src], f, L, Math.max(r.floorEth, maxes.get(D)![j]!), phi).c, 4);
      csv.push(
        [
          spec.name, r.t, r.period, round(r.floorEth, 4), round(maxes.get(24)![j]!, 4), r.tier, r.s,
          cAt("legs00", 0, EXIT.oneRedeem), cAt("legsIntra", 0, EXIT.soleHolder), cAt("legsIntra", 24, EXIT.soleHolder),
          cAt("legsIntra", 72, EXIT.soleHolder), isPons ? cAt("legsIntraRecip", 0, EXIT.soleHolder) : "",
        ].join(","),
      );
    });
    // Recipient share s at the live tick, and the trailing-max/current floor ratios that drive stale pots.
    const sShares = rows.filter((r) => r.covered && r.tier > 0).map((r) => r.s).sort((a, b) => a - b);
    const ratios = Object.fromEntries(
      ([24, 72, 168] as const).map((D) => {
        const a = rows
          .map((r, j) => (r.covered && r.floorEth > 0 ? maxes.get(D)![j]! / r.floorEth : Number.NaN))
          .filter((x) => Number.isFinite(x))
          .sort((x, y) => x - y);
        return [`${D}h`, { p50: round(quantile(a, 0.5), 3), p90: round(quantile(a, 0.9), 3), p99: round(quantile(a, 0.99), 3), max: round(a[a.length - 1] ?? Number.NaN, 3) }];
      }),
    );
    // Counter-trading, signed, for the core and the earlier life.
    const sec = Columns.load<SecondCols>(join(REPLAY_DIR, `${spec.name}.seconds.bin`));
    const toTs = rows[rows.length - 1]!.t;
    const firstTs = rows.find((r) => r.covered)?.t ?? rows[0]!.t;
    const rev = { core: reversion(sec, coinIsToken0, WINDOW.coreFromTs, toTs), pre: reversion(sec, coinIsToken0, firstTs, WINDOW.coreFromTs) };
    for (const [per, list] of Object.entries(rev)) {
      for (const c of list) for (const h of HORIZONS) revCsv.push([spec.name, per, c.class, c.events, h, c.medianReverted[h], c.meanReverted[h], c.meanStdErr[h]].join(","));
    }
    // Entries one second after an isolated ≥ 1% move, held 10 minutes, with the move and against it.
    const pc = Columns.load<PointCols>(join(REPLAY_DIR, `${spec.name}.points.bin`));
    const series: PointSeries = { n: pc.n, g: pc.cols.g, dTc: pc.cols.dTc, g0: pc.cols.g0 };
    const entries: Record<string, unknown> = {};
    for (const [per, from, to] of [["core", WINDOW.coreFromTs, toTs], ["pre", firstTs, WINDOW.coreFromTs]] as const) {
      const byL: Record<string, unknown> = {};
      for (const L of [10, 25, 100]) {
        const e = moveEntries(sec, series, coinIsToken0, from, to, ticksFor(0.01), 600, L);
        byL[`${L}x`] = { withMove: summarize(e.with), againstMove: summarize(e.against) };
      }
      entries[per] = byL;
    }
    pools[spec.name] = {
      pair: spec.pair,
      fee: f,
      quote: spec.quote,
      kind: spec.kind,
      scenarios: scen,
      recipientShare: isPons ? { p10: round(quantile(sShares, 0.1), 3), p50: round(quantile(sShares, 0.5), 3), p90: round(quantile(sShares, 0.9), 3) } : null,
      lpThresholdAt: Object.fromEntries([0.25, 0.3, 0.45, 0.49].map((k) => [k, lpThreshold(rows, f, k)])),
      floorRatioTrailingMaxOverNow: ratios,
      reversion: rev,
      entries10m: entries,
    };
    const st = scen as Record<string, Record<string, { kappaZero: number }>>;
    console.log(
      `${spec.name}: κ0 sameHour ${st.sameHour?.all?.kappaZero} intra ${st.intra?.all?.kappaZero} stale24h ${st.stale24h?.all?.kappaZero} stale72h ${st.stale72h?.all?.kappaZero}${isPons ? ` recipient ${st.recipient?.all?.kappaZero}` : ""}`,
    );
  }
  out.pools = pools;
  writeFileSync(join(OUT, "push.json"), `${JSON.stringify(out, null, 1)}\n`);
  writeFileSync(join(OUT, "push_samples.csv"), `${csv.join("\n")}\n`);
  writeFileSync(join(OUT, "reversion.csv"), `${revCsv.join("\n")}\n`);
  console.log("wrote out/push.json, out/push_samples.csv, out/reversion.csv");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
