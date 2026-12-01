// A float what-if model is below; the kernel-based table must agree with it on rises and read falls exactly. Vectors:
// a 1% rise at L = 100 keeps 0.36971, and docs/params.md (a first mint of
// 1e14 wei into an empty side gives 4.8e13 shares).

import { describe, expect, test } from "bun:test";
import { feeOf, keepWad, lossPayment, mintSplit, sharesForMint, WAD } from "./math";
import { DOWN, UP } from "./names";
import * as W from "./whatif";
import type { Pots } from "./whatif";

const E = 10n ** 18n;
const P = W.PLACEHOLDER_PARAMS;
const pots = (up: bigint, down: bigint, supplyUp = E, supplyDown = E): Pots => ({ pot: [up, down], supply: [supplyUp, supplyDown] });
const sum = (p: Pots) => p.pot[0] + p.pot[1];

// ---- the float what-if model, for one side's pot (no curve, no pending, no stake pool) ----
function whatIf100(mine: number, theirs: number, move: number): number {
  const ticks = Math.log(1 + Math.abs(move)) / Math.log(1.0001);
  const f = 1 - Math.pow(1.0001, -100 * ticks);
  if (move > 0) return mine + theirs * f;
  if (move < 0) return mine - mine * f;
  return mine;
}

describe("moves and the keep factor", () => {
  test("moveTicks reads a price move as ln(1 + m) / ln(1.0001), signed", () => {
    expect(Number(W.moveTicks(0.01)) / 1e18).toBeCloseTo(Math.log(1.01) / Math.log(1.0001), 9);
    expect(Number(W.moveTicks(-0.01)) / 1e18).toBeCloseTo(Math.log(0.99) / Math.log(1.0001), 9);
    expect(W.moveTicks(0)).toBe(0n);
    for (const bad of [-1, -2, Number.NaN, Infinity]) expect(() => W.moveTicks(bad)).toThrow(RangeError);
  });

  test("a 1% rise at 100× keeps 0.36971; a 1% fall keeps 0.99^100, not 1.01^−100", () => {
    const rise = Number(keepWad(100n, W.moveTicks(0.01))) / 1e18;
    expect(rise).toBeCloseTo(0.36971, 5);
    expect(Math.abs(rise / Math.pow(1.01, -100) - 1)).toBeLessThan(1e-14);
    const fall = Number(keepWad(100n, -W.moveTicks(-0.01))) / 1e18;
    expect(Math.abs(fall / Math.pow(0.99, 100) - 1)).toBeLessThan(1e-14);
    expect(fall).toBeLessThan(rise); // a fall of m moves more ticks than a rise of m
  });

  test("applyMove pays lossPayment(keepWad) to the winner and conserves the pots", () => {
    const p = pots(2n * E, 3n * E);
    const du = W.moveTicks(0.005);
    const keep = keepWad(100n, du);
    const up = W.applyMove(p, P, du);
    expect(up.winner).toBe(UP);
    expect(up.paid).toBe(lossPayment(3n * E, keep, P.dust));
    expect(up.pots.pot).toEqual([2n * E + up.paid, 3n * E - up.paid]);
    const down = W.applyMove(p, P, -du);
    expect(down.winner).toBe(DOWN);
    expect(down.paid).toBe(lossPayment(2n * E, keep, P.dust));
    for (const r of [up, down]) expect(sum(r.pots)).toBe(sum(p));
  });

  test("the loser keeps DUST, and a dead side neither pays nor receives", () => {
    const crushed = W.applyMove(pots(E, E), P, W.moveTicks(5)); // +500%: keep is 0
    expect(crushed.pots.pot).toEqual([2n * E - P.dust, P.dust]);
    const dead = pots(E, E, E, P.minLiveSupply - 1n);
    expect(W.isLive(dead, P, DOWN)).toBe(false);
    expect(W.applyMove(dead, P, W.moveTicks(0.01))).toEqual({ pots: dead, paid: 0n, winner: null });
    expect(W.applyMove(pots(E, E), P, 0n)).toEqual({ pots: pots(E, E), paid: 0n, winner: null });
  });

  test("seeded random moves conserve the pots and never take a loser below DUST", () => {
    let seed = 11;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 300; i++) {
      const p = pots(BigInt(Math.floor(rand() * 1e6)) * 10n ** 12n + P.dust, BigInt(Math.floor(rand() * 1e6)) * 10n ** 12n + P.dust);
      const r = W.applyMove(p, P, W.moveTicks(rand() * 0.2 - 0.1));
      expect(sum(r.pots)).toBe(sum(p));
      expect(r.pots.pot[0] >= P.dust && r.pots.pot[1] >= P.dust).toBe(true);
    }
  });
});

describe("mint and redeem", () => {
  test("simulateMint is the Market's order: split, price after the own mech credit, credit both pots", () => {
    const p = pots(2n * E, 1n * E, 3n * E, 1n * E);
    const gross = E / 2n;
    const f = mintSplit(gross, 2n * E, 1n * E, false, true);
    const r = W.simulateMint(p, P, UP, gross);
    if (!r.ok) throw new Error(r.reason);
    expect(r.split).toEqual(f);
    expect(r.shares).toBe(sharesForMint(f.net, 2n * E + f.toOwn, 3n * E, P.virtualShares, P.virtualAssets));
    expect(r.pots.pot).toEqual([2n * E + f.toOwn + f.net, 1n * E + f.toOther]);
    expect(r.pots.supply).toEqual([3n * E + r.shares, 1n * E]);
    expect(sum(r.pots) - sum(p)).toBe(gross - f.burn - f.bounty - f.referrer);
    const referred = W.simulateMint(p, P, DOWN, gross, true);
    expect(referred.ok && referred.split.referrer).toBe(feeOf(gross) / 10n);
  });

  test("a first mint revives an empty side, priced before its own mech credit (params.md: 1e14 wei buys 4.8e13 shares)", () => {
    const empty = pots(P.dust, P.dust, 0n, 0n);
    const r = W.simulateMint(empty, P, UP, 10n ** 14n);
    expect(r.ok && r.shares).toBe(48_000_000_000_000n);
    expect(W.simulateMint(empty, P, UP, 10n ** 12n)).toEqual({ ok: false, reason: "BelowLive" });
    expect(W.simulateMint(pots(E, E), P, UP, 1n)).toEqual({ ok: false, reason: "ZeroShares" });
  });

  test("redeemQuote pays shares × NAV less 4%, and never takes a pot below DUST", () => {
    const p = pots(4n * E, E, 2n * E, E);
    const q = W.redeemQuote(p, P, UP, E);
    const gross = (E * (4n * E + P.virtualAssets)) / (2n * E + P.virtualShares);
    expect(q).toEqual({ gross, fee: feeOf(gross), net: gross - feeOf(gross) });
    expect(W.exitValue(p, P, UP, E)).toBe(q.net);
    // near 1 wei per share the virtual assets lift NAV past the pot (core.md's "virtual backing"); the clamp holds DUST back
    const T = 10n ** 12n;
    const thin = pots(T, E, T, E);
    expect((T * (T + P.virtualAssets)) / (T + P.virtualShares)).toBe(T);
    expect(W.redeemQuote(thin, P, UP, T).gross).toBe(T - P.dust);
    expect(W.redeemQuote(pots(P.dust, E, 1n, E), P, UP, 1n).gross).toBe(0n);
    expect(() => W.redeemQuote(p, P, UP, 3n * E)).toThrow(RangeError);
    expect(() => W.redeemQuote(p, P, UP, -1n)).toThrow(RangeError);
  });
});

describe("leverage right now (LevNow)", () => {
  test("leverageNow is L × other / own", () => {
    expect(W.leverageNow(E, 3n * E)).toBe(300);
    expect(W.leverageNow(4n * E, E, 25n)).toBe(6.25);
    expect(W.leverageNow(0n, E)).toBe(Infinity);
    expect(W.leverageNow(0n, 0n)).toBeNaN();
  });

  test("a 0.1% move: the loser gives up 9.5%, the winner gains that times other / own", () => {
    // UP wins a 0.1% rise and loses a 0.1% fall; each is read with its own ticks
    const even = W.moveImpact(pots(E, E), P, UP, 0.001);
    expect(even.win).toBeCloseTo(1 - Math.pow(1.001, -100), 8);
    expect(even.lose).toBeCloseTo(1 - Math.pow(0.999, 100), 8);
    expect(even.lose.toFixed(3)).toBe("0.095");
    expect(W.moveImpact(pots(E, E), P, UP, -0.001)).toEqual(even); // only the size of the move matters
    const down = W.moveImpact(pots(E, E), P, DOWN, 0.001); // DOWN wins the fall and loses the rise
    expect(down.win).toBeCloseTo(even.lose, 8);
    expect(down.lose).toBeCloseTo(even.win, 8);
    const thin = W.moveImpact(pots(E, 3n * E), P, UP, 0.001);
    expect(thin.win / thin.lose).toBeCloseTo((3 * (1 - Math.pow(1.001, -100))) / (1 - Math.pow(0.999, 100)), 6);
    expect(W.moveImpact(pots(E, E, E, 0n), P, UP, 0.001)).toEqual({ win: 0, lose: 0 });
  });
});

describe("the what-if table (BuyEstimates)", () => {
  const p = pots(3n * E, 2n * E);
  const gross = E / 10n;
  const t = W.whatIf(p, P, gross, { moves: [0.01, 0.005, 0, -0.005, -0.01, 0.0125] });

  test("rows carry the move, a short label and both columns", () => {
    expect(t.rows.map((r) => r.label)).toEqual(["+1%", "+0.5%", "0%", "−0.5%", "−1%", "+1.25%"]);
    expect(W.whatIf(p, P, gross).rows.map((r) => r.move)).toEqual([...W.DEFAULT_MOVES]);
    expect(t.gross).toBe(gross);
  });

  test("each cell is the kernel composed: mint, move, redeem at the NAV that follows", () => {
    for (const side of [UP, DOWN] as const) {
      const m = W.simulateMint(p, P, side, gross);
      if (!m.ok) throw new Error(m.reason);
      expect(t.shares[side]).toBe(m.shares);
      expect(t.leverage[side]).toBe(W.leverageNow(m.pots.pot[side], m.pots.pot[1 - side]!));
      for (const row of t.rows) {
        const value = W.exitValue(W.applyMove(m.pots, P, W.moveTicks(row.move)).pots, P, side, m.shares);
        expect(row.cells[side]).toEqual({ value, pnl: value - gross, ret: Number(value) / Number(gross) - 1 });
      }
    }
  });

  test("a move pays the winner and costs the loser what the rise-only rule says on rises, and reads falls exactly", () => {
    const flat = t.rows.find((r) => r.move === 0)!;
    for (const side of [UP, DOWN] as const) {
      const m = W.simulateMint(p, P, side, gross);
      if (!m.ok) throw new Error(m.reason);
      const own = Number(m.pots.pot[side]);
      const other = Number(m.pots.pot[1 - side]!);
      for (const row of t.rows.filter((r) => r.move !== 0)) {
        const ratio = Number(row.cells[side]!.value) / Number(flat.cells[side]!.value);
        const wins = (row.move > 0) === (side === UP);
        // exact: the move's own ticks, |ln(1 + m)| / ln(1.0001), keep = 1.0001^(−100·ticks)
        const keep = Math.exp(-100 * Math.abs(Math.log1p(row.move)));
        const exact = wins ? (own + other * (1 - keep)) / own : keep;
        expect(Math.abs(ratio / exact - 1)).toBeLessThan(1e-8);
        // The float model reads every move as a rise of |m| (Math.log(1 + Math.abs(move))): right on rises, short on
        // falls
        const ref = whatIf100(own, other, wins ? Math.abs(row.move) : -Math.abs(row.move)) / own;
        if (row.move > 0) expect(Math.abs(ratio / ref - 1)).toBeLessThan(1e-8);
        else expect(Math.abs(ratio / ref - 1)).toBeGreaterThan(1e-3);
      }
    }
  });

  test("flat costs both fees", () => {
    // balanced enough that UP's funding share goes to DOWN: the minter buys after its own mech credit, so flat is net × 0.96
    const even = W.whatIf(pots(E, E), P, gross).rows.find((r) => r.move === 0)!;
    expect(Number(even.cells[UP]!.value)).toBeCloseTo(Number(gross) * 0.96 * 0.96, -3);
    expect(even.cells[UP]!.ret).toBeCloseTo(0.96 * 0.96 - 1, 9);
  });

  test("UP gains with the price and DOWN loses, in every row", () => {
    const sorted = [...t.rows].sort((a, b) => a.move - b.move);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.cells[UP]!.value).toBeGreaterThan(sorted[i - 1]!.cells[UP]!.value);
      expect(sorted[i]!.cells[DOWN]!.value).toBeLessThan(sorted[i - 1]!.cells[DOWN]!.value);
    }
  });

  test("a pending move is paid before the fill", () => {
    const pending = W.moveTicks(0.02);
    const after = W.applyMove(p, P, pending).pots;
    expect(W.whatIf(p, P, gross, { pending })).toEqual(W.whatIf(after, P, gross));
  });

  test("a refunded side shows nothing, and a dead other side means no move pays", () => {
    const deadDown = pots(3n * E, P.dust, E, 0n);
    const r = W.whatIf(deadDown, P, 10n ** 12n);
    expect(r.shares[DOWN]).toBeNull(); // a revival below MIN_LIVE_SUPPLY refunds
    expect(r.rows.every((row) => row.cells[DOWN] === null)).toBe(true);
    const flatUp = r.rows.find((row) => row.move === 0)!.cells[UP]!.value;
    expect(r.rows.every((row) => row.cells[UP]!.value === flatUp)).toBe(true);
    expect(() => W.whatIf(p, P, 0n)).toThrow(RangeError);
  });

  test("the placeholder parameters are the P0.5 recommendation at 100×", () => {
    expect(P).toEqual({ leverage: 100n, dust: 10n ** 9n, virtualShares: 10n ** 9n, virtualAssets: 10n ** 9n, minLiveSupply: 10n ** 12n });
    expect(WAD).toBe(E);
  });
});

describe("V4 markets: continuous participation (V4-21) and the funding ramp (V4-22)", () => {
  const V4: W.KernelParams = { ...P, continuous: true };
  const M = P.minLiveSupply;

  test("a move pays lossPayment at the smaller side's participation, rounded down; an empty side stops it", () => {
    const below = pots(E, 3n * E, M / 2n, 10n ** 18n);
    const du = W.moveTicks(0.01);
    const full = lossPayment(below.pot[1], keepWad(100n, du), P.dust);
    const r = W.applyMove(below, V4, du);
    expect(r.paid).toBe((full * (M / 2n + P.virtualShares)) / (M + P.virtualShares));
    expect(sum(r.pots)).toBe(sum(below));
    expect(W.applyMove(below, P, du).paid).toBe(0n); // Pool and Feed: dead, pays nothing
    const empty = pots(E, 3n * E, 0n, 10n ** 18n);
    expect(W.applyMove(empty, V4, du).paid).toBe(0n);
    expect(W.applyMove(empty, V4, -du).paid).toBe(0n);
    const above = pots(E, 3n * E, M, M);
    expect(W.applyMove(above, V4, du).paid).toBe(W.applyMove(above, P, du).paid); // full participation: the same
  });

  test("participationWad: 0 empty, (s + V) / (M + V) below, 1 at the threshold; Pool and Feed are 0 or 1", () => {
    expect(W.participationWad(pots(E, E, 0n, M), V4)).toBe(0n);
    expect(W.participationWad(pots(E, E, 1n, M), V4)).toBe(((1n + P.virtualShares) * WAD) / (M + P.virtualShares));
    expect(W.participationWad(pots(E, E, M, 2n * M), V4)).toBe(WAD);
    expect(W.participationWad(pots(E, E, M - 1n, M), P)).toBe(0n);
    expect(W.participationWad(pots(E, E, M, M), P)).toBe(WAD);
  });

  test("a mint into a side below the threshold fills (no BelowLive), keeps its cut at participation and burns the rest", () => {
    const below = pots(100n * E, 10n * E, M / 2n, 10n ** 21n);
    expect(W.simulateMint(below, P, UP, 10n ** 15n)).toEqual({ ok: false, reason: "BelowLive" });
    const r = W.simulateMint(below, V4, UP, 10n ** 15n);
    if (!r.ok) throw new Error("a V4 mint below the threshold fills");
    expect(r.mechToBurn).toBeGreaterThan(0n);
    const f = r.split;
    expect(f.toOwn + f.toOther + f.burn + f.bounty + f.referrer + r.mechToBurn).toBe(f.fee);
    expect(r.pots.pot[UP]).toBe(below.pot[UP] + f.toOwn + f.net);
  });

  test("V4-22: a mint whose side ends at 1.25 times the other pot sends 60% of the pots' cut across, Pool the switch's 90%", () => {
    // a 1 ETH mint: net 0.96 and the pots' cut 0.024, so UP after it is 9.016 + 0.984 = 10 ETH against DOWN's 8
    const b = pots(9_016n * 10n ** 15n, 8n * E, 10n ** 21n, 10n ** 21n);
    const r = W.simulateMint(b, V4, UP, E);
    if (!r.ok) throw new Error("the mint fills");
    expect(r.split.toOther).toBe(144n * 10n ** 14n); // 60% of 0.024 ETH: fundingRamp(0.024, 10, 8)
    expect(r.split.toOwn).toBe(96n * 10n ** 14n);
    expect(r.pots.pot[DOWN]).toBe(8n * E + 144n * 10n ** 14n);
    const pool = W.simulateMint(b, P, UP, E);
    if (!pool.ok) throw new Error("the mint fills");
    expect(pool.split.toOther).toBe(216n * 10n ** 14n); // the switch: the other pot is smaller, 90%
  });

  test("the what-if table on a V4 market quotes a side below the threshold instead of refusing it", () => {
    const below = pots(100n * E, 10n * E, M / 2n, 10n ** 21n);
    expect(W.whatIf(below, P, 10n ** 15n).shares[UP]).toBeNull();
    expect(W.whatIf(below, V4, 10n ** 15n).shares[UP]).not.toBeNull();
  });
});

