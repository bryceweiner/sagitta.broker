// Pins the backtest's replay to V3's write rules, core.md's grid and maturity, and packages/sdk's math, on
// hand-computed cases.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ethForRedeem,
  keepWad,
  lossPayment,
  mintSplit,
  redeemSplit,
  sharesForMint,
  twapWad,
  virtualQuoteReserve,
  WAD,
} from "@sagitta/sdk";
import { bandSample, DepthWindow, KAPPA_WAD, tierOf } from "./depth";
import { coveredChunks, decodeLine, encodeLog, type PoolEvent, type RawLog, TOPIC } from "./logs";
import { applyPoint, balanced, DEFAULTS, KeepCache, type PotParams, REANCHOR, roundTrip, SKIPPED, zeroFlow } from "./pots";
import { breakeven, trailingMax } from "./push";
import { payoutFraction, swapToTick, ticksFor } from "./pushmath";
import { TickProfile } from "./profile";
import type { HourRow } from "./replay";
import { recipientShare } from "./replay";
import { compressRuns, type GridPoint, GridBuilder, maturityGrid, type Observation, PoolReplay, pointTick, stepsFor, updateCalls, type Write } from "./v3";

const E18 = 10n ** 18n;

function swap(ts: number, tick: number, liquidity: bigint): PoolEvent {
  return { kind: 0, pool: 0, block: ts, ts, txIndex: 0, logIndex: 0, tx: "0x", amount0: 0n, amount1: 0n, sqrtPriceX96: 1n, liquidity, tick };
}
function lp(kind: 1 | 2, ts: number, tickLower: number, tickUpper: number, amount: bigint): PoolEvent {
  return { kind, pool: 0, block: ts, ts, txIndex: 0, logIndex: 0, tx: "0x", tickLower, tickUpper, amount, amount0: 0n, amount1: 0n };
}

describe("V3 observation writes", () => {
  test("one write per second, recording the pre-swap tick and the liquidity before the change", () => {
    const writes: Write[] = [];
    const r = new PoolReplay({ tick: 100, liquidity: E18, sqrtPriceX96: 1n, obs: { ts: 1000, tc: 0, spl: 0n } }, (w) => writes.push(w));
    r.apply(swap(1010, 105, E18)); // tick moves: writes tick 100 over (1000, 1010]
    r.apply(swap(1010, 110, E18)); // same second: no write
    r.apply(swap(1020, 110, E18)); // no tick change: no write
    r.apply(lp(1, 1025, 0, 200, E18 / 2n)); // in range: writes tick 110 over (1010, 1025], then L = 1.5e18
    r.apply(lp(2, 1030, 500, 600, E18 / 10n)); // out of range: no write
    r.apply(lp(2, 1030, 0, 200, 0n)); // zero-liquidity burn (fee poke): no write
    r.apply(swap(1040, 90, (E18 * 3n) / 2n)); // writes tick 110 over (1025, 1040] at L = 1.5e18
    expect(writes.map((w) => [w.ts, w.tc, w.tick])).toEqual([
      [1010, 1000, 100],
      [1025, 2650, 110],
      [1040, 4300, 110],
    ]);
    const spl1 = (10n << 128n) / E18;
    const spl2 = spl1 + (15n << 128n) / E18;
    const spl3 = spl2 + (15n << 128n) / ((E18 * 3n) / 2n);
    expect(writes.map((w) => w.spl)).toEqual([spl1, spl2, spl3]);
    expect(r.liquidity).toBe((E18 * 3n) / 2n);
    expect(r.tick).toBe(90);
    expect([r.swaps, r.mints, r.burns, r.writes]).toEqual([4, 1, 2, 3]);
  });

  test("an empty range accumulates secondsPerLiquidity as if L were 1", () => {
    const writes: Write[] = [];
    const r = new PoolReplay({ tick: 0, liquidity: 0n, sqrtPriceX96: 1n, obs: { ts: 0, tc: 0, spl: 0n } }, (w) => writes.push(w));
    r.apply(swap(7, 3, 0n));
    expect(writes[0]!.spl).toBe(7n << 128n);
  });
});

describe("grid points (core.md §5.1, §5.3)", () => {
  // Anchor at t = 0 (on the grid); tick 0 on (0, 30], tick 60 on (30, 100]; constant L = 2^64.
  const L = 1n << 64n;
  const obs = (ts: number, tc: number, prevSpl: bigint, dt: number): Observation => ({ ts, tc, spl: prevSpl + (BigInt(dt) << 128n) / L });
  const o1 = obs(30, 0, 0n, 30);
  const o2 = obs(90, 3600, o1.spl, 60);
  const o3 = obs(100, 4200, o2.spl, 10);

  function build(quoteIsToken0: boolean): GridPoint[] {
    const pts: GridPoint[] = [];
    const g = new GridBuilder({ ts: 0, tc: 0, spl: 0n }, quoteIsToken0, (p) => pts.push(p));
    g.push(o1);
    g.push(o2);
    g.push(o3);
    return pts;
  }

  test("windows are exactly [g − 60, g] with cumulatives interpolated inside the stored pair", () => {
    const pts = build(true);
    expect(pts.map((p) => p.g)).toEqual([60, 65, 70, 75, 80, 85, 90, 95, 100]);
    // Hand: tc(g) = 60·(g − 30) for g in (30, 90]; window start tc(g − 60) = 0 for g − 60 ≤ 30.
    expect(pts.map((p) => p.dTc)).toEqual([1800, 2100, 2400, 2700, 3000, 3300, 3600, 3600, 3600]);
    expect(pts.map((p) => p.reveal)).toEqual([90, 90, 90, 90, 90, 90, 90, 100, 100]);
    // The TWAP is the sdk's twapWad over W = 60: tick 30, then 35, ... 60.
    expect(twapWad(0n, BigInt(pts[0]!.dTc), 0n, 60n)).toBe(30n * WAD);
    expect(pointTick(pts[1]!.dTc)).toBe(35);
    expect(pointTick(-1)).toBe(-1); // floor toward −∞
  });

  test("point depth is the sdk's virtualQuoteReserve of the window's mean liquidity", () => {
    for (const quoteIsToken0 of [true, false]) {
      const pts = build(quoteIsToken0);
      for (const p of pts) {
        expect(p.meanLiquidity).toBe(L);
        expect(p.depth).toBe(virtualQuoteReserve(L, twapWad(0n, BigInt(p.dTc), 0n, 60n), !quoteIsToken0));
      }
    }
  });

  test("identical runs keep their last point and the run's lowest depth", () => {
    const pts = build(true);
    const c = compressRuns([...pts.slice(0, 7), { ...pts[7]!, depth: 1n }, pts[8]!]);
    expect(c.map((p) => p.g)).toEqual([60, 65, 70, 75, 80, 85, 100]);
    expect(c[c.length - 1]!.depth).toBe(1n);
  });

  test("maturity: the first grid time whose window starts after the commit", () => {
    expect(maturityGrid(1000)).toBe(1065);
    expect(maturityGrid(1004)).toBe(1065);
    expect(maturityGrid(1005)).toBe(1070);
    for (let c = 0; c < 50; c++) {
      const g = maturityGrid(c);
      expect(g - 60).toBeGreaterThan(c);
      expect(g - 65).toBeLessThanOrEqual(c);
      expect(g % 5).toBe(0);
    }
  });
});

describe("pots on the sdk math (core.md §4.5)", () => {
  const p = (L: number, coinIsToken0 = true): PotParams => ({ leverage: BigInt(L), coinIsToken0, ...DEFAULTS });
  // A 1% rise: ln(1.01)/ln(1.0001) = 99.508283614... ticks, as a wad.
  const onePct = BigInt(Math.round(ticksFor(0.01) * 1e9)) * 10n ** 9n;

  test("a 1% rise at 100x keeps 0.36971 of the losing pot (math.rs vector)", () => {
    const s = balanced(E18, 0n);
    const paid = applyPoint(s, onePct, p(100), new KeepCache(100n));
    expect(paid).toBe(lossPayment(E18, keepWad(100n, onePct), DEFAULTS.dust));
    expect(Number(s.down) / 1e18).toBeCloseTo(0.36971, 5);
    expect(s.up + s.down).toBe(2n * E18); // moves conserve the pots' sum
  });

  test("skew pays the lonely side: UP 1 ETH, DOWN 9 ETH, a 1% rise pays UP about 5.67 ETH (spec p.3)", () => {
    const s = { up: E18, down: 9n * E18, supplyUp: E18, supplyDown: 9n * E18, lastTwap: 0n };
    const paid = applyPoint(s, onePct, p(100), new KeepCache(100n));
    expect(Number(paid) / 1e18).toBeCloseTo(5.6726, 3);
  });

  test("direction follows the coin: when the coin is token1, a tick rise is a coin fall and DOWN wins", () => {
    const s = balanced(E18, 0n);
    const paid = applyPoint(s, onePct, p(100, false), new KeepCache(100n));
    expect(paid).toBeLessThan(0n);
    expect(s.down).toBeGreaterThan(s.up);
  });

  test("a dead side neither pays nor receives, and the reading is still consumed", () => {
    const s = { up: E18, down: E18, supplyUp: E18, supplyDown: DEFAULTS.minLive - 1n, lastTwap: 0n };
    expect(applyPoint(s, onePct, p(100), new KeepCache(100n))).toBe(0n);
    expect(s.lastTwap).toBe(onePct);
    expect(s.up).toBe(E18);
  });

  test("moves compound: two 1% rises pay what one 2.01% rise pays (spec p.3)", () => {
    const a = balanced(E18, 0n);
    const k = new KeepCache(25n);
    applyPoint(a, onePct, p(25), k);
    applyPoint(a, 2n * onePct, p(25), k);
    const b = balanced(E18, 0n);
    applyPoint(b, 2n * onePct, p(25), k);
    expect(Number(a.down) / Number(b.down)).toBeCloseTo(1, 12);
  });

  test("a holder's round trip with no move loses exactly the fees, composed from the sdk", () => {
    // Constant TWAP for a day: points every 5 s with the same dTc.
    const n = 20_000;
    const g = new Float64Array(n);
    const dTc = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      g[i] = 1000 + 5 * i;
      dTc[i] = 6000;
    }
    const pts = { n, g, dTc };
    const gross = E18 / 10n;
    const r = roundTrip(pts, 2000, 3600, "up", gross, p(100), new KeepCache(100n), maturityGrid)!;
    // Hand composition with the same sdk calls.
    const f = mintSplit(gross, E18, E18, false, true);
    const shares = sharesForMint(f.net, E18 + f.toOwn, E18, DEFAULTS.V, DEFAULTS.A);
    const pot = E18 + f.toOwn + f.net;
    const supply = E18 + shares;
    const out = ethForRedeem(shares, pot, supply, DEFAULTS.V, DEFAULTS.A);
    const red = redeemSplit(out, pot, E18 + f.toOther, true);
    expect(r).toBe(Number(red.net) / Number(gross) - 1);
    expect(r).toBeCloseTo(-0.0784, 3); // 4% in, 4% out, plus a sliver of NAV given to the pots
  });

  test("zero-flow runs conserve the sum and report crushes", () => {
    const n = 100;
    const g = new Float64Array(n);
    const dTc = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      g[i] = 1000 + 5 * i;
      dTc[i] = i < 50 ? 6000 : 6000 + 60 * 600; // a 600-tick jump halfway (about 6.2%)
    }
    const st = zeroFlow({ n, g, dTc }, 1000, 1000 + 3600 * 3, p(100), new KeepCache(100n));
    expect(st.movesPaid).toBe(1);
    expect(st.crushes).toBe(1);
    expect(st.finalUpShare).toBeGreaterThan(0.99);
    // A keeper that let the ring overrun: the points up to the jump are lost and the first readable one re-anchors,
    // so the jump is never paid (RingLag).
    const mask = new Uint8Array(n);
    for (let i = 0; i < 50; i++) mask[i] = SKIPPED;
    mask[50] = REANCHOR;
    const lag = zeroFlow({ n, g, dTc }, 1000, 1000 + 3600 * 3, p(100), new KeepCache(100n), undefined, mask);
    expect(lag.movesPaid).toBe(0);
    expect(lag.finalUpShare).toBe(0.5);
  });
});

describe("depth (core.md §5.5, §5.5a)", () => {
  const T = 1000;
  test("a uniform profile gives KAPPA × L", () => {
    const L = 10n ** 20n;
    const prof = { tick: T, liquidity: L, ticks: [[-10_000, L], [10_000, -L]] as [number, bigint][] };
    const r = bandSample(prof, T, T, true);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.lband).toBe((L * KAPPA_WAD) / WAD);
      expect(r.depth).toBe(virtualQuoteReserve(r.lband, BigInt(T) * WAD, false));
    }
  });

  test("a gap above the price counts against the band through the prefix average", () => {
    const L = 10n ** 20n;
    // Liquidity on [T − 2000, T + 50), nothing above: the up prefix from T ends at hi = T + 1100 with 50/1100 of L.
    const prof = { tick: T, liquidity: L, ticks: [[T - 2000, L], [T + 50, -L]] as [number, bigint][] };
    const r = bandSample(prof, T, T, true);
    expect(r.ok && r.lband).toBe((((L * 50n) / 1100n) * KAPPA_WAD) / WAD);
  });

  test("samples are skipped off centre and outside the band", () => {
    const prof = { tick: T + 200, liquidity: 1n, ticks: [] as [number, bigint][] };
    expect(bandSample(prof, T, T, true)).toEqual({ ok: false, reason: "OffCenter" });
    expect(bandSample({ ...prof, tick: T + 1200 }, T, T, true)).toEqual({ ok: false, reason: "OutsideBand" });
  });

  test("the floor needs 24 h of points and band samples and a band sample in the last 4 h", () => {
    const w = new DepthWindow();
    for (let t = 0; t <= 30 * 3600; t += 3600) {
      w.recordPoint(t, 50 + t / 3600, t - 60);
      if (t <= 20 * 3600) w.recordBand(t, 40);
    }
    expect(w.floor(23 * 3600).covered).toBe(false); // under 24 h of history
    const at = 24 * 3600;
    expect(w.floor(at)).toMatchObject({ covered: false }); // last band sample 4 h ago? (20 h) → stale at 24 h
    const w2 = new DepthWindow();
    for (let t = 0; t <= 30 * 3600; t += 3600) {
      w2.recordPoint(t, 50, t - 60);
      w2.recordBand(t, 40 - t / 3600);
    }
    expect(w2.floor(30 * 3600)).toMatchObject({ covered: true, floor: 10 });
    expect(tierOf(100)).toBe(1);
    expect(tierOf(99.9)).toBe(2);
    expect(tierOf(4)).toBe(3);
    expect(tierOf(3.99)).toBe(0);
  });
});

describe("push math", () => {
  test("V3 segment math: moving up Δ ticks in uniform liquidity takes L·Δ√P of token1", () => {
    const L = 10n ** 18n;
    const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(1.0001 ** 100) * 2 ** 96));
    const prof = { tick: 100, sqrtPriceX96, liquidity: L, ticks: [[-1000, L], [1000, -L]] as [number, bigint][] };
    const r = swapToTick(prof, 50);
    const s0 = Number(sqrtPriceX96) / 2 ** 96;
    expect(r.reached).toBe(true);
    expect(r.amount1 / (1e18 * (s0 * Math.sqrt(1.0001 ** 50) - s0))).toBeCloseTo(1, 9);
    const d = swapToTick(prof, -50);
    expect(d.amount0 / (1e18 * (1 / (s0 * Math.sqrt(1.0001 ** -50)) - 1 / s0))).toBeCloseTo(1, 9);
    // Crossing tick 1000 removes all liquidity, and V3 moves through an empty range for free: pushing 2,000 ticks
    // costs exactly what pushing to tick 1000 costs.
    const far = swapToTick(prof, 2000);
    expect(far.reached).toBe(true);
    expect(far.amount1 / (1e18 * (Math.sqrt(1.0001 ** 1000) - s0))).toBeCloseTo(1, 9);
  });

  test("payout fractions match the spec chart: 1% pays 63% at 100x and 9.5% at 10x", () => {
    expect(payoutFraction(100, ticksFor(0.01))).toBeCloseTo(0.6303, 4);
    expect(payoutFraction(10, ticksFor(0.01))).toBeCloseTo(0.0947, 4);
    expect(ticksFor(0.01)).toBeCloseTo(99.5083, 4);
  });
});

describe("chunk coverage", () => {
  test("parallel puller directories merge in block order, stop at a gap and refuse overlaps", () => {
    const base = mkdtempSync(join(tmpdir(), "bt-chunks-"));
    try {
      const put = (dir: string, rows: [number, number][]) => {
        mkdirSync(join(base, dir), { recursive: true });
        writeFileSync(join(base, dir, "progress.jsonl"), rows.map(([from, to]) => JSON.stringify({ from, to, count: 0, file: `c${from}.jsonl` })).join("\n"));
      };
      put("pinax", [[10, 19], [20, 29]]);
      put("pinax-b", [[30, 39], [50, 59]]);
      const { chunks, toBlock } = coveredChunks(base, "pinax", 10);
      expect(chunks.map((c) => c.from)).toEqual([10, 20, 30]);
      expect(toBlock).toBe(39); // 40..49 missing: stop before the gap
      put("pinax-c", [[35, 44]]);
      expect(() => coveredChunks(base, "pinax", 10)).toThrow("overlapping");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("log codec", () => {
  test("swap and mint logs round-trip through the compact line", () => {
    const word = (v: bigint) => BigInt.asUintN(256, v).toString(16).padStart(64, "0");
    const swapLog: RawLog = {
      address: "0x10cc6bd38112cac182db90b6a71d8bb5939526ba",
      topics: [TOPIC.swap, `0x${"0".repeat(64)}`, `0x${"0".repeat(64)}`],
      data: `0x${word(-5n)}${word(7n)}${word(123n)}${word(456n)}${word(-198_000n)}`,
      blockNumber: "0x10",
      transactionIndex: "0x1",
      logIndex: "0x2",
      transactionHash: `0x${"ab".repeat(32)}`,
    };
    const ev = decodeLine(encodeLog(swapLog, 3, 1234));
    expect(ev).toMatchObject({ kind: 0, pool: 3, block: 16, ts: 1234, txIndex: 1, logIndex: 2, amount0: -5n, amount1: 7n, sqrtPriceX96: 123n, liquidity: 456n, tick: -198_000 });
    const mintLog: RawLog = {
      ...swapLog,
      topics: [TOPIC.mint, `0x${"0".repeat(64)}`, `0x${word(-887_200n)}`, `0x${word(887_200n)}`],
      data: `0x${word(1n)}${word(99n)}${word(5n)}${word(6n)}`,
    };
    expect(decodeLine(encodeLog(mintLog, 0, 1))).toMatchObject({ kind: 1, tickLower: -887_200, tickUpper: 887_200, amount: 99n, amount0: 5n, amount1: 6n });
  });
});

describe("maturity inside a compressed run (core.md §5.3)", () => {
  // Points every 5 s: run A holds TWAP 0 on [1000, 1095]; run B holds a 6,000-tick level on [1100, 1500]. After
  // compression each run is kept only at its last g, with g0 its first.
  const pts = { n: 2, g: Float64Array.from([1095, 1500]), dTc: Float64Array.from([0, 6000 * 60]), g0: Float64Array.from([1000, 1100]) };
  const p100: PotParams = { leverage: 100n, coinIsToken0: true, ...DEFAULTS };

  test("a redeem whose g* falls strictly inside a run executes after that run's move", () => {
    // Mint committed at 1000 matures at 1065 (inside run A, no move); the redeem committed at 1060 matures at 1125,
    // inside run B, so it executes after B's 6,000-tick rise: DOWN pays almost all of its 1 ETH to UP, and the holder
    // owns 0.1/1.1 of UP (+76% after fees). Advancing only through points with g ≤ g* would leave B unapplied and
    // return the fees alone (−7.84%).
    expect(maturityGrid(1060)).toBe(1125);
    const r = roundTrip(pts, 1000, 60, "up", E18 / 10n, p100, new KeepCache(100n), maturityGrid)!;
    expect(r).toBeCloseTo(0.7641, 3);
  });

  test("a mint and a redeem that mature inside the same run both execute after its point", () => {
    // Commit at 1100 (g* = 1165) and redeem 60 s later (g* = 1225): both inside run B, whose level the start already
    // carries (g0 ≤ 1100), so only the fees move.
    const r = roundTrip(pts, 1100, 60, "up", E18 / 10n, p100, new KeepCache(100n), maturityGrid);
    expect(r).not.toBeNull();
    expect(r!).toBeCloseTo(-0.0784, 3);
  });
});

describe("tick profile from Mint and Burn", () => {
  test("liquidityNet and initialization follow Tick.update", () => {
    const p = new TickProfile();
    p.modify(-200, 200, 10n, 1);
    p.modify(0, 400, 5n, 1);
    expect(p.window(-1000, 1000)).toEqual([[-200, 10n], [0, 5n], [200, -10n], [400, -5n]]);
    p.modify(-200, 200, 4n, -1);
    expect(p.window(-1000, 1000)).toEqual([[-200, 6n], [0, 5n], [200, -6n], [400, -5n]]);
    p.modify(-200, 200, 6n, -1); // fully burned: both ends uninitialize
    expect(p.window(-1000, 1000)).toEqual([[0, 5n], [400, -5n]]);
    expect(p.count(0, 400)).toBe(1);
    expect(p.size).toBe(2);
    expect(() => p.modify(0, 400, 6n, -1)).toThrow("below zero");
  });
});

describe("update work per pair (core.md §5.3, MAX_STEPS and MAX_READS)", () => {
  test("a pair spends transitions, keep checkpoints and its last grid point; the constant middle is skipped", () => {
    expect(stepsFor(1000, 1001)).toBe(0); // no grid time in (1000, 1001]
    expect(stepsFor(1000, 1005)).toBe(1);
    expect(stepsFor(1000, 1060)).toBe(12); // every grid time is a transition (g < 1060) or the last one
    expect(stepsFor(1001, 10_000)).toBe(24); // after a quiet stretch: 12 transitions and 12 keep checkpoints
    expect(stepsFor(1000, 10_000)).toBe(23); // an on-grid previous write has one transition fewer
    expect(stepsFor(1001, 10_000, 10)).toBe(12);
  });

  test("calls: at most 8 steps and 32 reads each; an unfinished pair is read again", () => {
    expect(updateCalls([24])).toBe(3);
    expect(updateCalls(new Array(31).fill(0))).toBe(1);
    expect(updateCalls(new Array(32).fill(0))).toBe(2);
    expect(updateCalls([8, 1])).toBe(2);
    expect(updateCalls([4, 4, 4])).toBe(2);
  });
});

describe("push pricing helpers", () => {
  const row = (t: number, floorEth: number, covered = true): HourRow =>
    ({ t, floorEth, covered } as unknown as HourRow);

  test("trailing max floor over a pot lifetime", () => {
    const rows = [row(0, 10), row(3600, 30), row(7200, 5), row(10_800, 8, false), row(14_400, 6)];
    expect(trailingMax(rows, 0)).toEqual([10, 30, 5, 0, 6]);
    expect(trailingMax(rows, 1)).toEqual([10, 30, 30, 5, 6]);
    expect(trailingMax(rows, 4)).toEqual([10, 30, 30, 30, 30]);
  });

  test("breakeven κ: fee cost against what the push wins from a losing pot at k·c·R/L", () => {
    // One leg reachable: a 2-tick push moving Q = 1 ETH on a 1% pool at L = 100 against R = 100 ETH, φ = 1.
    const legs = [1, null, null, null, null, null, null, null, null, null, null, null];
    const { c } = breakeven(legs, 0.01, 100, 100, 1);
    const cost = (2 * 0.01 * 1) / 0.99;
    const win = payoutFraction(100, ticksFor(0.0002));
    expect(c).toBeCloseTo((cost * 100) / (win * (2 + 1 / 40) * 100 * 0.01), 10);
  });

  test("the fee recipient's share is its locked liquidity's part of the in-range liquidity", () => {
    const lk = { liquidity: 36n, lo: -887_200, hi: 204_200, keep: 0.9 };
    expect(recipientShare(lk, 0, 100n)).toBeCloseTo(0.324, 10);
    expect(recipientShare(lk, 204_200, 100n)).toBe(0); // out of the locked range
    expect(recipientShare(undefined, 0, 100n)).toBe(0);
  });
});

describe("Initialize codec", () => {
  test("an Initialize log round-trips and seeds nothing else", () => {
    const word = (v: bigint) => BigInt.asUintN(256, v).toString(16).padStart(64, "0");
    const raw: RawLog = {
      address: "0x10cc6bd38112cac182db90b6a71d8bb5939526ba",
      topics: [TOPIC.initialize],
      data: `0x${word(79_228_162_514_264_337_593_543_950_336n)}${word(-5n)}`,
      blockNumber: "0x15",
      transactionIndex: "0x0",
      logIndex: "0x1",
      transactionHash: `0x${"cd".repeat(32)}`,
    };
    expect(decodeLine(encodeLog(raw, 2, 99))).toMatchObject({ kind: 3, pool: 2, block: 21, ts: 99, sqrtPriceX96: 79_228_162_514_264_337_593_543_950_336n, tick: -5 });
    const r = new PoolReplay({ tick: -5, liquidity: 0n, sqrtPriceX96: 1n, obs: { ts: 99, tc: 0, spl: 0n } });
    r.apply(decodeLine(encodeLog(raw, 2, 99)));
    expect([r.swaps, r.mints, r.burns, r.writes]).toEqual([0, 0, 0, 0]);
  });
});
