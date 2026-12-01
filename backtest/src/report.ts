// P0.5 report: turns the replay, push, NAV and cohort outputs and the base-fee series into the parameter
// recommendation (out/params.json), a flat per-pool table (out/summary.csv), the keeper budget (inside params.json)
// and hand-written SVG charts (out/*.svg).
//
//   bun src/report.ts
//
// Recommendation rules (also written into params.json):
// - κ = c/f under a payment bound at the current floor (decision 1 (a)): the largest multiple of 0.05 at which no
//   pool pays a push in more than 0.2% of its covered hours over its whole life, pushing at the hour's thinnest state
//   with the sole holder's exit, against the hourly floor and against the keeper-cadence floor.
// - κ without it (decision 1 (b)): the largest multiple of 0.05 at which, with pots filled at the highest floor of the
//   previous 24 h, no pool pays in more than 1.5% of its covered hours.
// - Fee-scaled caps: c = κ·f per pool fee (OD-28 (c)); the single-c alternative is κ·MIN_FEE_PIPS (OD-28 (a)).

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LEVERAGE, tierOf } from "./depth";
import { POOLS, WINDOW } from "./pools";
import { K_POT } from "./pushmath";
import { DATA, type HourRow, OUT, REPLAY_DIR } from "./replay";
import { quantile, round } from "./series";
import { doc, esc, fmtDay, fmtNum, fmtPct, hit, legend, linear, log10Scale, path, xAxis, yAxis } from "./svg";

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const MIN_FEE = 0.0005;
/** core.md §9: up to about 64k gas per appended point for the adapter and the Market together. */
const GAS_PER_POINT = 64_000;
/** A keep-only grid step writes one grid slot. */
const GAS_PER_KEEP_STEP = 5_000;
/** A keeper band sample through V3Toucher.touch: the touch and its update, plus the walk (≈ 9.3k gas per tick). */
const GAS_TOUCH = 100_000;
const GAS_PER_TICK = 9_300;
/** core.md §9: one executed ticket (execute share, push, events). */
const GAS_TICKET = 100_000;
/** core.md §9: a poke with its update call (90–150k) and each extra point applied in it (12–18k). */
const GAS_PER_CALL = 120_000;
const GAS_PER_EXTRA_POINT = 15_000;

type Stat = { kappaZero: number; kappaAt1pct: number; payingShare: Record<string, number>; payingHours: Record<string, number>; medianGainWhenPaying: Record<string, number | null>; hours: number };
type PushPool = {
  pair: string;
  fee: number;
  kind: string;
  scenarios: Record<string, Record<"all" | "core" | "pre", Stat>>;
  recipientShare: { p10: number; p50: number; p90: number } | null;
  lpThresholdAt: Record<string, { p0: number; p10: number; p50: number }>;
  floorRatioTrailingMaxOverNow: Record<string, { p50: number; p90: number; p99: number; max: number }>;
  reversion: Record<"core" | "pre", { class: string; events: number; medianReverted: Record<string, number>; meanReverted: Record<string, number>; meanStdErr: Record<string, number> }[]>;
  entries10m: Record<"core" | "pre", Record<string, { withMove: Entry; againstMove: Entry }>>;
};
type Entry = { n: number; mean: number; meanStdErr: number; p50: number; winRate: number };
type Period = {
  hours: number;
  coveredHours: number;
  floorEth: { min: number; p10: number; p50: number; p90: number; max: number };
  tierShare: { A: number; B: number; C: number; warming: number };
  bandSkips: number;
  intraFloorOverHourly: { min: number; p1: number; p5: number; p50: number; below: number };
  thinnestStateOverFloor: { min: number; p1: number; p5: number; below: number };
  keeper: { withRetry: { uncoveredHours: number; lapses: number; ofHours: number }; noRetry: { uncoveredHours: number; lapses: number; ofHours: number } };
  bandTicks: { p50: number; p90: number; max: number };
};
type ReplayPool = {
  pair: string;
  fee: number;
  quote: string;
  kind: string;
  tickSpacing: number;
  events: { swaps: number; mints: number; burns: number; writes: number };
  validation: { samplesChecked: number; profilesChecked: number; profileMismatches: number; mismatches: number };
  depth: {
    createdTs: number;
    firstCoveredTs: number | null;
    lpEvents: number;
    keeperSamples: { withRetry: { samples: number; skips: number }; noRetry: { samples: number; skips: number } };
    byPeriod: Record<string, Period>;
    activation: Record<string, { activationHours: number; fellBelowWithin30d: number; shareOfNext30dAtTierOrDeeper: { min: number; p10: number; mean: number } }>;
  };
  pots: Record<string, {
    zeroFlow: Record<string, { crushes: number; crushesPerDay: number; crushedHours: number; balancedHours: number; turnoverPerDay: number; days: number }>;
    balancedHourAbsReturn: { p50: number };
    roundTrip24h: { winRate: number; mean: number };
  }>;
  cadence: { touch: boolean; cadence: number; ticketLatencyP50: number; ticketLatencyP99: number; ringOverruns: number }[];
  grid: Record<"G5" | "G10", { writesPerDay: number; pointsPerDay: number; stepsPerDay: number; updateCallsPerDay: number; updateCallsPerDayAt32Steps: number; stepsPerWrite: { p50: number; p90: number; max: number }; zeroFlow100x?: { crushes: number } }>;
};

/** Largest multiple of 0.05 at which every pool's paying share stays at or under `limit` in the given scenarios. */
function largestKappa(push: Record<string, PushPool>, scenarios: string[], limit: number): number {
  const grid = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.48, 0.49, 0.55, 0.6, 0.75, 1];
  let best = 0;
  for (const k of grid) {
    if (Math.round(k * 100) % 5 !== 0) continue;
    const ok = Object.values(push).every((p) =>
      scenarios.every((sc) => {
        const s = p.scenarios[sc]?.all;
        return !s || (s.payingShare[String(k)] ?? 1) <= limit;
      }),
    );
    if (ok) best = k;
    else break;
  }
  return best;
}

function baseFees() {
  const file = join(DATA, "state", "basefee.jsonl");
  const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { block: number; ts: number; baseFee: number }).sort((a, b) => a.ts - b.ts);
  const gwei = (rs: typeof rows) => rs.map((r) => r.baseFee / 1e9).sort((a, b) => a - b);
  const stats = (a: number[]) => ({
    n: a.length,
    mean: round(a.reduce((s, x) => s + x, 0) / Math.max(1, a.length), 4),
    p50: round(quantile(a, 0.5), 4),
    p90: round(quantile(a, 0.9), 4),
    p99: round(quantile(a, 0.99), 4),
    max: round(a[a.length - 1] ?? 0, 4),
    over0_03: round(a.filter((x) => x > 0.03).length / Math.max(1, a.length), 3),
    over0_1: round(a.filter((x) => x > 0.1).length / Math.max(1, a.length), 3),
  });
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  const byDay = new Map<string, number[]>();
  for (const r of rows) (byDay.get(day(r.ts)) ?? byDay.set(day(r.ts), []).get(day(r.ts))!).push(r.baseFee / 1e9);
  const dayMeans = [...byDay.entries()].map(([d, v]) => ({ day: d, mean: v.reduce((s, x) => s + x, 0) / v.length, max: Math.max(...v) }));
  const stress = dayMeans.filter((d) => d.day >= "2026-09-02" && d.day <= "2026-09-05");
  return {
    all: stats(gwei(rows)),
    core: stats(gwei(rows.filter((r) => r.ts >= WINDOW.coreFromTs))),
    leadin: stats(gwei(rows.filter((r) => r.ts < WINDOW.coreFromTs))),
    stressSep2to5: { meanGwei: round(stress.reduce((s, d) => s + d.mean, 0) / Math.max(1, stress.length), 3), days: stress.map((d) => ({ ...d, mean: round(d.mean, 3), max: round(d.max, 3) })) },
    daysWithASampleOver0_03: `${dayMeans.filter((d) => d.max > 0.03).length} of ${dayMeans.length}`,
    rows,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------------------------------------------

const monthTicks = (from: number, to: number) => {
  const out: number[] = [];
  for (const m of [5, 6, 7, 8, 9, 10]) for (const d of [1, 15]) out.push(Date.UTC(2026, m, d) / 1000);
  return out.filter((t) => t >= from && t <= to);
};

function depthChart(hourly: Record<string, HourRow[]>, from: number, to: number): string {
  const cols = 2;
  const pw = 440;
  const ph = 150;
  const top = 104;
  const body: string[] = [];
  body.push(...legend(16, 66, [
    { label: "Depth floor R (24–28 h minimum, ETH)", cls: "s1" },
    { label: "Real quote balance (ETH-eq, archive samples)", cls: "s2", dash: true },
  ]));
  POOLS.forEach((spec, i) => {
    const ox = 60 + (i % cols) * (pw + 70);
    const oy = top + Math.floor(i / cols) * (ph + 52);
    const x = linear(from, to, ox, ox + pw, monthTicks(from, to), fmtDay);
    const y = log10Scale(1, 30_000, oy + ph, oy, fmtNum);
    body.push(`<text class="panel" x="${ox}" y="${oy - 8}">${esc(`${spec.pair} · ${spec.fee / 1e4}%`)}</text>`);
    body.push(...yAxis(y, ox, ox + pw));
    body.push(...xAxis(x, oy + ph));
    for (const [v, label] of [[100, "A 100"], [25, "B 25"], [4, "C 4"]] as const) {
      body.push(`<line class="ref" x1="${ox}" x2="${ox + pw}" y1="${y(v)}" y2="${y(v)}"/>`);
      body.push(`<text x="${ox + pw + 4}" y="${y(v) + 3.5}">${label}</text>`);
    }
    for (const t of [WINDOW.fromTs, WINDOW.coreFromTs]) body.push(`<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="${oy}" y2="${oy + ph}"/>`);
    const rows = (hourly[spec.name] ?? []).filter((r) => (r.t / 3600) % 4 === 0);
    const xs = rows.map((r) => x(r.t));
    body.push(path(xs, rows.map((r) => (r.realQuoteEth && r.realQuoteEth > 0 ? y(r.realQuoteEth) : Number.NaN)), "s2 dash"));
    body.push(path(xs, rows.map((r) => (r.covered && r.floorEth > 0 ? y(Math.max(1, r.floorEth)) : Number.NaN)), "s1"));
    for (const r of rows.filter((_, j) => j % 6 === 3)) {
      if (r.covered && r.floorEth > 0) body.push(hit(x(r.t), y(Math.max(1, r.floorEth)), 6, `${spec.name} ${fmtDay(r.t)}: floor ${r.floorEth.toFixed(1)} ETH`));
    }
  });
  const h = top + Math.ceil(POOLS.length / cols) * (ph + 52) + 10;
  return doc(60 + cols * (pw + 70), h, "Proven depth over each pool's life", "Hourly depth floor R from each pool's first covered hour (exact replay from Initialize); vertical lines mark Aug 15 and the Sep 4 core start. Log scale.", body);
}

function stackedBars(title: string, subtitle: string, rows: { label: string; parts: { share: number; cls: string; tip: string }[] }[], legendItems: { label: string; cls: string }[]): string {
  const left = 230;
  const w = 520;
  const top = 92;
  const rh = 20;
  const body: string[] = [];
  body.push(...legend(16, 66, legendItems.map((l) => ({ ...l, dot: true }))));
  const x = linear(0, 1, left, left + w, [0, 0.25, 0.5, 0.75, 1], fmtPct);
  rows.forEach((row, i) => {
    const cy = top + i * rh;
    body.push(`<text x="${left - 10}" y="${cy + rh / 2 + 4}" text-anchor="end">${esc(row.label)}</text>`);
    let acc = 0;
    for (const p of row.parts) {
      if (!(p.share > 0)) continue;
      const x0 = x(acc);
      const x1 = x(acc + p.share);
      body.push(`<rect x="${x0.toFixed(1)}" y="${cy + 3}" width="${Math.max(0.5, x1 - x0 - 1.5).toFixed(1)}" height="${rh - 6}" rx="2" class="${p.cls}"><title>${esc(p.tip)}</title></rect>`);
      acc += p.share;
    }
  });
  const y0 = top + rows.length * rh;
  body.push(...xAxis(x, y0));
  return doc(left + w + 60, y0 + 40, title, subtitle, body);
}

function dotChart(
  title: string,
  subtitle: string,
  rows: { label: string; values: { v: number; cls: string; tip: string }[] }[],
  scale: { min: number; max: number; ticks: number[]; fmt: (v: number) => string },
  refs: { v: number; label: string }[],
  legendItems: { label: string; cls: string }[],
): string {
  const left = 170;
  const w = 560;
  const top = 108;
  const rh = 26;
  const body: string[] = [];
  let lx = 16;
  for (const it of legendItems) {
    body.push(`<circle cx="${lx + 6}" cy="62" r="5" class="${it.cls.replace("s", "f")} ring"/>`);
    body.push(`<text x="${lx + 16}" y="66">${esc(it.label)}</text>`);
    lx += 30 + it.label.length * 6.2;
  }
  const x = log10Scale(scale.min, scale.max, left, left + w, scale.fmt);
  x.ticks = scale.ticks;
  const y0 = top + rows.length * rh;
  for (const t of x.ticks) body.push(`<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="${top - 6}" y2="${y0}"/>`);
  body.push(...xAxis(x, y0));
  refs.forEach((r, j) => {
    body.push(`<line class="ref" x1="${x(r.v)}" x2="${x(r.v)}" y1="${top - 22 + 12 * j}" y2="${y0}"/>`);
    const anchor = j % 2 === 0 ? "end" : "start";
    body.push(`<text x="${x(r.v) + (j % 2 === 0 ? -4 : 4)}" y="${top - 14 + 12 * j}" text-anchor="${anchor}">${esc(r.label)}</text>`);
  });
  rows.forEach((row, i) => {
    const cy = top + i * rh + rh / 2;
    body.push(`<text x="${left - 10}" y="${cy + 4}" text-anchor="end">${esc(row.label)}</text>`);
    for (const v of row.values) {
      if (!Number.isFinite(v.v) || v.v <= 0) continue;
      body.push(`<circle cx="${x(Math.max(scale.min, Math.min(scale.max, v.v))).toFixed(1)}" cy="${cy}" r="5" class="${v.cls} ring"><title>${esc(v.tip)}</title></circle>`);
    }
  });
  return doc(left + w + 60, y0 + 40, title, subtitle, body);
}

function baseFeeChart(rows: { ts: number; baseFee: number }[], mean: number, p99: number): string {
  const left = 70;
  const w = 760;
  const top = 90;
  const h = 220;
  const body: string[] = [];
  body.push(...legend(16, 66, [{ label: "baseFeePerGas at each hourly sample block (gwei)", cls: "s1" }]));
  const from = rows[0]!.ts;
  const to = rows[rows.length - 1]!.ts;
  const x = linear(from, to, left, left + w, monthTicks(from, to), fmtDay);
  const y = log10Scale(0.01, 3, top + h, top, (v) => `${v}`);
  y.ticks = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2];
  body.push(...yAxis(y, left, left + w));
  body.push(...xAxis(x, top + h));
  for (const [v, label] of [[mean, `core mean ${mean}`], [p99, `core p99 ${p99}`]] as const) {
    body.push(`<line class="ref" x1="${left}" x2="${left + w}" y1="${y(v)}" y2="${y(v)}"/>`);
    body.push(`<text x="${left + w + 4}" y="${y(v) + 3.5}">${esc(label)}</text>`);
  }
  body.push(path(rows.map((r) => x(r.ts)), rows.map((r) => y(Math.max(0.01, r.baseFee / 1e9))), "s1"));
  return doc(left + w + 120, top + h + 40, "L2 base fee over the window", "baseFeePerGas at every hourly archive sample block, Aug 15 to Nov 3 (official RPC headers). Log scale.", body);
}

async function main() {
  const replayAll = readJson<{ pools: Record<string, ReplayPool>; window: { toTs: number } }>(join(OUT, "replay.json"));
  const pushAll = readJson<{ pools: Record<string, PushPool> }>(join(OUT, "push.json"));
  const nav = readJson<{ exitFactor: { splitSelfExecuted: number }[]; refills: { capEth: number; crush: string; oneMint: { cycles: number }; tenMints: { cycles: number }; minMintSteps: { cycles: number } }[]; constructorBounds: unknown[] }>(join(OUT, "nav.json"));
  const cohortFile = join(OUT, "cohort.json");
  const cohort = existsSync(cohortFile) ? readJson<Record<string, unknown>>(cohortFile) : null;
  const replay = replayAll.pools;
  const push = pushAll.pools;
  const hourly = Object.fromEntries(POOLS.map((p) => [p.name, readJson<HourRow[]>(join(REPLAY_DIR, `${p.name}.hourly.json`))]));
  const fees = baseFees();
  const ethUsd = hourly.PONS![hourly.PONS!.length - 1]!.ethUsd;

  // κ under each design.
  const kappaA = largestKappa(push, ["intra", "intraKeep"], 0.002);
  const kappaB = largestKappa(push, ["stale24h"], 0.015);
  const rule = {
    a: "decision 1 (a), payment bound at the current floor: the largest multiple of 0.05 at which no pool pays a push in more than 0.2% of its covered hours over its whole life (thinnest intra-hour state, sole-holder exit φ = 0.9871, hourly and keeper-cadence floors)",
    b: "decision 1 (b), no bound: the largest multiple of 0.05 at which, with pots filled at the highest floor of the previous 24 h, no pool pays in more than 1.5% of its covered hours",
  };
  const cOf = (kappa: number, feePips: number) => kappa * (feePips / 1e6);
  /** c as a wad, exactly: κ is a multiple of 0.0001, so κ·feePips·1e12 is an integer. */
  const cWadOf = (kappa: number, feePips: number) => (BigInt(Math.round(kappa * 10_000)) * BigInt(feePips) * 10n ** 8n).toString();

  // Caps today, at the newest row, under each design and, for Pons V1, with the recipient's share excluded.
  const capsToday = POOLS.map((spec) => {
    const r = hourly[spec.name]![hourly[spec.name]!.length - 1]!;
    const tier = r.covered ? r.tier : 0;
    const L = LEVERAGE[tier]!;
    const capAt = (kappa: number, R: number, l: number) => (l ? (cOf(kappa, spec.fee) * R) / l : 0);
    const exclTier = r.exclCovered ? r.exclTier : 0;
    return {
      pool: spec.name,
      pair: spec.pair,
      feePips: spec.fee,
      at: new Date(r.t * 1000).toISOString(),
      floorEth: round(r.floorEth, 2),
      tier: ["warming", "A", "B", "C"][tier],
      leverage: L,
      capPerPotEth: { a: round(capAt(kappaA, r.floorEth, L), 5), b: round(capAt(kappaB, r.floorEth, L), 5), at049: round(capAt(0.49, r.floorEth, L), 5) },
      ...(spec.kind === "pons"
        ? { exclFloorEth: round(r.exclFloorEth, 2), exclTier: ["warming", "A", "B", "C"][exclTier], capPerPotExclEth: { a: round(capAt(kappaA, r.exclFloorEth, LEVERAGE[exclTier]!), 5) } }
        : {}),
      singleCPerPotEth: round(L ? (kappaA * MIN_FEE * r.floorEth) / L : 0, 6),
    };
  });
  // Both pots of a market hold at most (2 + 1/40)·cap (the pair bound).
  const capacity = (key: "a" | "b" | "at049", excl: boolean) =>
    capsToday.reduce((s, c) => s + K_POT * (excl && "capPerPotExclEth" in c && c.capPerPotExclEth ? c.capPerPotExclEth.a : c.capPerPotEth[key]), 0);

  // Keeper work and gas, per pool, in the core window.
  const days = (replayAll.window.toTs - WINDOW.coreFromTs) / 86_400;
  const meanGwei = fees.core.mean;
  const p99Gwei = fees.core.p99;
  const ethOf = (gas: number, gwei: number) => (gas * gwei) / 1e9;
  const keeper = POOLS.map((spec) => {
    const g = replay[spec.name]!.grid;
    const d = replay[spec.name]!.depth;
    const core = d.byPeriod.core!;
    const perG = (key: "G5" | "G10") => {
      const x = g[key];
      // Upper: core.md §9's 64k per point plus a grid-slot write per keep-only step. Central: one poke per update
      // call plus each further point it applies.
      const gas = GAS_PER_POINT * x.pointsPerDay + GAS_PER_KEEP_STEP * Math.max(0, x.stepsPerDay - x.pointsPerDay);
      const central = (calls: number) => GAS_PER_CALL * calls + GAS_PER_EXTRA_POINT * Math.max(0, x.pointsPerDay - calls) + GAS_PER_KEEP_STEP * Math.max(0, x.stepsPerDay - x.pointsPerDay);
      const c8 = central(x.updateCallsPerDay);
      const c32 = central(x.updateCallsPerDayAt32Steps);
      return {
        pointsPerDay: x.pointsPerDay,
        stepsPerDay: x.stepsPerDay,
        updateCallsPerDay: x.updateCallsPerDay,
        updateCallsPerDayAt32Steps: x.updateCallsPerDayAt32Steps,
        gasPerDay: Math.round(gas),
        centralGasPerDay: Math.round(c8),
        centralGasPerDayAt32Steps: Math.round(c32),
        ethPerDayAtCoreMean: round(ethOf(gas, meanGwei), 5),
        centralEthPerDayAtCoreMean: round(ethOf(c8, meanGwei), 5),
        centralEthPerDayAtCoreMeanAt32Steps: round(ethOf(c32, meanGwei), 5),
        ethPerDayAtCoreP99: round(ethOf(gas, p99Gwei), 4),
      };
    };
    // Band samples: 12 a day while Active (24 while Warming is about 48; the replay counts what the cadence took).
    const samplesPerDay = d.keeperSamples.withRetry.samples / Math.max(1, (replayAll.window.toTs - d.createdTs) / 86_400);
    const sampleGas = GAS_TOUCH + GAS_PER_TICK * core.bandTicks.p50;
    const bandGasPerDay = Math.round(sampleGas * samplesPerDay);
    const g5 = perG("G5");
    const g10 = perG("G10");
    return {
      pool: spec.name,
      writesPerDay: g.G5.writesPerDay,
      G5: g5,
      G10: g10,
      stepsPerWrite: g.G5.stepsPerWrite,
      bandSample: { ticksP50: core.bandTicks.p50, gasEach: sampleGas, perDay: round(samplesPerDay, 1), gasPerDay: bandGasPerDay },
      commitGasEstimate: 140_000 + GAS_PER_TICK * core.bandTicks.p50,
      totalEthPerDayAtCoreMean: { G5: round(ethOf(g5.gasPerDay + bandGasPerDay, meanGwei), 5), G10: round(ethOf(g10.gasPerDay + bandGasPerDay, meanGwei), 5) },
      totalUsdPerMonthAtCoreMean: { G5: Math.round(ethOf(g5.gasPerDay + bandGasPerDay, meanGwei) * ethUsd * 30), G10: Math.round(ethOf(g10.gasPerDay + bandGasPerDay, meanGwei) * ethUsd * 30) },
      centralUsdPerMonthAtCoreMean: {
        G5: Math.round(ethOf(g5.centralGasPerDay + bandGasPerDay, meanGwei) * ethUsd * 30),
        G10: Math.round(ethOf(g10.centralGasPerDay + bandGasPerDay, meanGwei) * ethUsd * 30),
        G10At32Steps: Math.round(ethOf(g10.centralGasPerDayAt32Steps + bandGasPerDay, meanGwei) * ethUsd * 30),
      },
      crushes100xPerDay: replay[spec.name]!.pots["100"]?.zeroFlow.core?.crushesPerDay ?? null,
    };
  });
  const sum = (f: (k: (typeof keeper)[number]) => number) => keeper.reduce((s, k) => s + f(k), 0);

  // Share inflation: days a refilled 100× side lasts before SupplyCap, by refill pattern (nav.json cycles / crushes a day).
  const cyc = (crush: string, key: "oneMint" | "tenMints" | "minMintSteps") => {
    const rs = nav.refills.filter((r) => r.crush === crush).map((r) => r[key].cycles);
    return { min: Math.min(...rs), max: Math.max(...rs) };
  };
  const supplyCapDays = POOLS.filter((p) => p.kind === "pons" || p.kind === "meme").map((spec) => {
    const c = replay[spec.name]!.pots["100"]?.zeroFlow.core?.crushesPerDay ?? 0;
    return { pool: spec.name, crushesPerDay: c, daysOneMintRefills: c ? round(cyc("toDust", "oneMint").min / c, 1) : null, daysSplitRefills: c ? round(cyc("toDust", "minMintSteps").min / c, 1) : null };
  });

  // Tier floors against the data: memecoins' p90 floors (the FLOOR_A that would put them at 25×).
  const memeP90 = POOLS.filter((p) => p.kind === "pons" || p.kind === "meme").map((p) => replay[p.name]!.depth.byPeriod.core!.floorEth.p90);

  const recount = readdirSync(join(DATA, "logs"))
    .filter((f) => f.startsWith("verify-") && f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(DATA, "logs", f), "utf8").split("\n").filter(Boolean))
    .map((l) => JSON.parse(l) as { ok: boolean; pinax: number });
  const validation = Object.values(replay).reduce(
    (a, p) => ({ poolSamples: a.poolSamples + p.validation.samplesChecked, profiles: a.profiles + p.validation.profilesChecked, mismatches: a.mismatches + p.validation.mismatches }),
    { poolSamples: 0, profiles: 0, mismatches: 0 },
  );

  const params = {
    generatedAt: new Date().toISOString(),
    status: "Backtest recommendation for docs/params.md; needs the owner's sign-off (P0.5 gate).",
    window: {
      history: "each pool from its own Initialize event (CASHCAT, 2026-06-18, first)",
      archiveSamples: "2026-08-15 00:00 to 2026-11-03 00:00 UTC, hourly",
      coreFromTs: WINDOW.coreFromTs,
      toTs: replayAll.window.toTs,
    },
    dataChecks: {
      archiveValidation: { ...validation, fields: "tick, liquidity, sqrtPriceX96, the newest observation and the ±1,300-tick profile (initialized ticks and liquidityNet), at every hourly sample" },
      officialRecount: { chunks: recount.length, logs: recount.reduce((s, r) => s + r.pinax, 0), mismatches: recount.filter((r) => !r.ok).length },
    },
    kappa: {
      withPaymentBound: kappaA,
      withoutPaymentBound: kappaB,
      rule,
      designFeesOnlyBound: round(1 / K_POT, 4),
      perPool: Object.fromEntries(
        Object.entries(push).map(([name, p]) => [
          name,
          Object.fromEntries(Object.entries(p.scenarios).map(([sc, v]) => [sc, { kappaZero: v.all.kappaZero, kappaAt1pct: v.all.kappaAt1pct, coreKappaZero: v.core.kappaZero }])),
        ]),
      ),
    },
    cByFee: [500, 3000, 10_000].map((pips) => ({
      feePips: pips,
      withPaymentBound: { c: round(cOf(kappaA, pips), 6), cWad: cWadOf(kappaA, pips) },
      withoutPaymentBound: { c: round(cOf(kappaB, pips), 6), cWad: cWadOf(kappaB, pips) },
    })),
    singleC: { c: round(kappaA * MIN_FEE, 7), cWad: cWadOf(kappaA, 500), note: "OD-28 (a): one c sized for MIN_FEE_PIPS = 0.05%" },
    capsToday,
    capacityEth: {
      withPaymentBound: round(capacity("a", false), 4),
      withPaymentBoundAndExclusion: round(capacity("a", true), 4),
      withoutPaymentBound: round(capacity("b", false), 4),
      atKappa049: round(capacity("at049", false), 4),
      note: "both pots of all ten markets at the pair bound (2 + 1/40)·cap, at the newest floors",
      ethUsd: round(ethUsd, 0),
    },
    gas: {
      baseFeeGwei: { all: fees.all, core: fees.core, leadin: fees.leadin, stressSep2to5: fees.stressSep2to5, daysWithASampleOver0_03: fees.daysWithASampleOver0_03 },
      model: { GAS_PER_POINT, GAS_PER_KEEP_STEP, GAS_PER_CALL, GAS_PER_EXTRA_POINT, GAS_TOUCH, GAS_PER_TICK, GAS_TICKET, source: "core.md §9 estimates; the P1.5 gas snapshot replaces them" },
      keeper,
      allTen: {
        G5: { gasPerDay: sum((k) => k.G5.gasPerDay + k.bandSample.gasPerDay), ethPerDayAtCoreMean: round(sum((k) => k.totalEthPerDayAtCoreMean.G5), 4), ethPerDayAtCoreP99: round(sum((k) => ethOf(k.G5.gasPerDay + k.bandSample.gasPerDay, p99Gwei)), 3), ethPerDayAtStress: round(sum((k) => ethOf(k.G5.gasPerDay + k.bandSample.gasPerDay, fees.stressSep2to5.meanGwei)), 3) },
        G10: { gasPerDay: sum((k) => k.G10.gasPerDay + k.bandSample.gasPerDay), ethPerDayAtCoreMean: round(sum((k) => k.totalEthPerDayAtCoreMean.G10), 4), ethPerDayAtCoreP99: round(sum((k) => ethOf(k.G10.gasPerDay + k.bandSample.gasPerDay, p99Gwei)), 3), ethPerDayAtStress: round(sum((k) => ethOf(k.G10.gasPerDay + k.bandSample.gasPerDay, fees.stressSep2to5.meanGwei)), 3) },
        central: {
          G5EthPerDayAtCoreMean: round(sum((k) => ethOf(k.G5.centralGasPerDay + k.bandSample.gasPerDay, meanGwei)), 4),
          G10EthPerDayAtCoreMean: round(sum((k) => ethOf(k.G10.centralGasPerDay + k.bandSample.gasPerDay, meanGwei)), 4),
          G10At32StepsEthPerDayAtCoreMean: round(sum((k) => ethOf(k.G10.centralGasPerDayAt32Steps + k.bandSample.gasPerDay, meanGwei)), 4),
          G10EthPerDayAtStress: round(sum((k) => ethOf(k.G10.centralGasPerDay + k.bandSample.gasPerDay, fees.stressSep2to5.meanGwei)), 3),
        },
      },
      ticket: {
        gas: GAS_TICKET,
        weiAtCoreMean: Math.round(GAS_TICKET * meanGwei * 1e9),
        weiAtCoreP99: Math.round(GAS_TICKET * p99Gwei * 1e9),
        weiAtMax: Math.round(GAS_TICKET * fees.all.max * 1e9),
        bountyOfMinimumMint: 4e11,
      },
    },
    supplyCap: { cycles: { oneMint: cyc("toDust", "oneMint"), tenMints: cyc("toDust", "tenMints"), minMintSteps: cyc("toDust", "minMintSteps"), to1pct: cyc("to1pct", "minMintSteps") }, days100x: supplyCapDays },
    exitFactor: nav.exitFactor[0],
    tiers: {
      leverage: { A: 100, B: 25, C: 10 },
      floorsEth: { A: 100, B: 25, C: 4 },
      bounds: { FLOOR_LO: { A: 50, B: 10, C: 2 }, FLOOR_HI: { A: 10_000, B: 2_500, C: 100 } },
      memecoinCoreFloorP90Eth: memeP90.map((x) => round(x, 0)),
      occupancy: Object.fromEntries(POOLS.map((p) => [p.name, Object.fromEntries(Object.entries(replay[p.name]!.depth.byPeriod).map(([k, v]) => [k, v.tierShare]))])),
      activation: Object.fromEntries(POOLS.map((p) => [p.name, replay[p.name]!.depth.activation])),
    },
    entries10m: Object.fromEntries(POOLS.map((p) => [p.name, push[p.name]!.entries10m])),
    cohort: cohort ? { cohort: cohort.cohort, attrition: cohort.attrition, launches: cohort.launches, stalePots: cohort.stalePots } : null,
  };
  writeFileSync(join(OUT, "params.json"), `${JSON.stringify(params, null, 1)}\n`);

  // Flat per-pool table.
  const head = [
    "pool", "pair", "feePips", "created", "swaps", "writes", "validationMismatches", "floorP10Core", "floorP50Core", "floorP50Life",
    "tierA_core", "tierB_core", "tierC_core", "warming_core", "tierA_pre", "tierB_pre", "tierC_pre", "warming_pre",
    "kappa0_sameHour", "kappa0_intra", "kappa0_stale24h", "kappa0_stale72h", "kappa0_recipient", "kappa0_recipientExcl",
    "crushes100xPerDay", "crushes25xPerDay", "pointsPerDayG5", "pointsPerDayG10", "updateCallsPerDayG5", "keeperUsdPerMonthG10",
  ];
  const lines = [head.join(",")];
  for (const spec of POOLS) {
    const r = replay[spec.name]!;
    const p = push[spec.name]!;
    const k = keeper.find((x) => x.pool === spec.name)!;
    const core = r.depth.byPeriod.core!;
    const pre = r.depth.byPeriod.leadin ?? r.depth.byPeriod.early;
    const all = r.depth.byPeriod.all!;
    const k0 = (sc: string) => p.scenarios[sc]?.all.kappaZero ?? "";
    lines.push([
      spec.name, spec.pair, spec.fee, new Date(r.depth.createdTs * 1000).toISOString().slice(0, 10), r.events.swaps, r.events.writes, r.validation.mismatches,
      core.floorEth.p10, core.floorEth.p50, all.floorEth.p50,
      core.tierShare.A, core.tierShare.B, core.tierShare.C, core.tierShare.warming,
      pre?.tierShare.A ?? "", pre?.tierShare.B ?? "", pre?.tierShare.C ?? "", pre?.tierShare.warming ?? "",
      k0("sameHour"), k0("intra"), k0("stale24h"), k0("stale72h"), k0("recipient"), k0("recipientExcl"),
      r.pots["100"]?.zeroFlow.core?.crushesPerDay ?? "", r.pots["25"]?.zeroFlow.core?.crushesPerDay ?? "",
      k.G5.pointsPerDay, k.G10.pointsPerDay, k.G5.updateCallsPerDay, k.totalUsdPerMonthAtCoreMean.G10,
    ].map(String).join(","));
  }
  writeFileSync(join(OUT, "summary.csv"), `${lines.join("\n")}\n`);

  // Charts.
  const firstTs = Math.min(...Object.values(replay).map((r) => r.depth.firstCoveredTs ?? r.depth.createdTs));
  writeFileSync(join(OUT, "depth_floor.svg"), depthChart(hourly, Math.floor(firstTs / 86_400) * 86_400, replayAll.window.toTs));
  const tierRows = POOLS.flatMap((spec) =>
    (["early", "leadin", "core"] as const)
      .filter((per) => replay[spec.name]!.depth.byPeriod[per])
      .map((per) => {
        const t = replay[spec.name]!.depth.byPeriod[per]!.tierShare;
        const lab = { early: "to Aug 15", leadin: "Aug 15–Sep 4", core: "Sep 4–Nov 3" }[per];
        return {
          label: `${spec.name} · ${lab}`,
          parts: [
            { share: t.A, cls: "ft3", tip: `${spec.name} ${lab}: A ${fmtPct(t.A)}` },
            { share: t.B, cls: "ft2", tip: `${spec.name} ${lab}: B ${fmtPct(t.B)}` },
            { share: t.C, cls: "ft1", tip: `${spec.name} ${lab}: C ${fmtPct(t.C)}` },
            { share: t.warming, cls: "ft0", tip: `${spec.name} ${lab}: warming or uncovered ${fmtPct(t.warming)}` },
          ],
        };
      }),
  );
  writeFileSync(
    join(OUT, "tiers.svg"),
    stackedBars("Tier under the placeholder bounds, by period", "Share of each period's hours the covered floor sits in tier A (≥ 100 ETH), B (25–100), C (4–25) or below, from each pool's first hour.", tierRows, [
      { label: "A (100×)", cls: "st3" },
      { label: "B (25×)", cls: "st2" },
      { label: "C (10×)", cls: "st1" },
      { label: "warming / uncovered", cls: "st0" },
    ]),
  );
  const kRows = POOLS.map((spec) => {
    const p = push[spec.name]!;
    const v = (sc: string) => p.scenarios[sc]?.all.kappaZero ?? Number.NaN;
    return {
      label: `${spec.pair} ${spec.fee / 1e4}%`,
      values: [
        { v: v("sameHour"), cls: "f2", tip: `${spec.name}: same hour, one redeem ${v("sameHour").toFixed(3)}` },
        { v: v("intra"), cls: "f1", tip: `${spec.name}: thinnest intra-hour state, sole holder ${v("intra").toFixed(3)}` },
        { v: v("stale24h"), cls: "f3", tip: `${spec.name}: pots filled at the 24 h high ${v("stale24h").toFixed(3)}` },
        ...(spec.kind === "pons" ? [{ v: v("recipient"), cls: "f4", tip: `${spec.name}: the coin's fee recipient ${v("recipient").toFixed(3)}` }] : []),
      ],
    };
  });
  writeFileSync(
    join(OUT, "cstar.svg"),
    dotChart(
      "Zero-pay κ = c/f by threat",
      "The largest κ at which no push paid in any covered hour of each pool's life. Log scale.",
      kRows,
      { min: 0.01, max: 2, ticks: [0.02, 0.05, 0.1, 0.25, 0.5, 1, 2], fmt: (v) => `${v}` },
      [{ v: kappaA, label: `κ ${kappaA} (payment bound)` }, { v: kappaB, label: `κ ${kappaB} (no bound)` }],
      [
        { label: "same hour", cls: "s2" },
        { label: "thinnest intra-hour", cls: "s1" },
        { label: "24 h-old pots", cls: "s3" },
        { label: "Pons fee recipient", cls: "s4" },
      ],
    ),
  );
  const balRows = POOLS.flatMap((spec) =>
    (["10", "25", "100"] as const).map((L) => {
      const z = replay[spec.name]!.pots[L]?.zeroFlow.core;
      return {
        label: `${spec.name} ${L}×`,
        parts: z
          ? [
              { share: z.balancedHours, cls: "ft1", tip: `${spec.name} ${L}×: balanced ${fmtPct(z.balancedHours)}; ${z.crushes} crushes` },
              { share: Math.max(0, 1 - z.balancedHours - z.crushedHours), cls: "ft2", tip: `${spec.name} ${L}×: lopsided` },
              { share: z.crushedHours, cls: "ft3", tip: `${spec.name} ${L}×: crushed ${fmtPct(z.crushedHours)}` },
            ]
          : [],
      };
    }),
  );
  writeFileSync(
    join(OUT, "pot_balance.svg"),
    stackedBars("How a market with no new money degenerates", "Share of core hours (Sep 4 to Nov 3) the smaller pot holds ≥ 10%, 1–10% or < 1% of both; seeded at 1 ETH each, move rule only.", balRows, [
      { label: "balanced (smaller pot ≥ 10%)", cls: "st1" },
      { label: "lopsided (1–10%)", cls: "st2" },
      { label: "crushed (< 1%)", cls: "st3" },
    ]),
  );
  const coreFee = fees.core;
  writeFileSync(join(OUT, "basefee.svg"), baseFeeChart(fees.rows, coreFee.mean, coreFee.p99));
  console.log(`kappa ${kappaA} with a payment bound, ${kappaB} without; wrote out/params.json, out/summary.csv and charts`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
