// Float models of an all-time average basis and its P&L are below: the bigint book must agree with them wherever they
// are right, and the round-trip case shows where they are not.

import { describe, expect, test } from "bun:test";
import { DOWN, UP } from "./names";
import * as P from "./pnl";
import type { PositionEvent } from "./pnl";

const E = 10n ** 18n;
const MKT = "0x00000000000000000000000000000000000000AA";
const ALICE = "0x000000000000000000000000000000000000A11C";
const BOB = "0x0000000000000000000000000000000000000B0B";
const VAULT = "0x000000000000000000000000000000000000FA17";
const ZERO = "0x0000000000000000000000000000000000000000";

let seq = 0;
const mint = (account: string, shares: bigint, eth: bigint, ts: number, side: 0 | 1 = UP): PositionEvent => ({ kind: "mint", id: `m${seq++}`, ts, account, market: MKT, side, shares, eth });
const redeem = (account: string, shares: bigint, eth: bigint, ts: number, side: 0 | 1 = UP): PositionEvent => ({ kind: "redeem", id: `r${seq++}`, ts, account, market: MKT, side, shares, eth });
const transfer = (from: string, to: string, shares: bigint, ts: number, eth?: bigint): PositionEvent => ({ kind: "transfer", id: `t${seq++}`, ts, from, to, market: MKT, side: UP, shares, ...(eth === undefined ? {} : { eth }) });

// ---- the float models, in ETH and whole shares ----
type Ev100 = { actor: string; kind: "buy" | "redeem"; ts: number; quote: number; tokens: number };
type Basis100 = { inQ: number; outQ: number; tokIn: number; tokOut: number; first: number };
function basis100(evs: Ev100[], actor: string): Basis100 | undefined {
  let b: Basis100 | undefined;
  for (const e of evs) {
    if (e.actor !== actor) continue;
    b ??= { inQ: 0, outQ: 0, tokIn: 0, tokOut: 0, first: e.ts };
    if (e.kind === "buy") {
      b.inQ += e.quote;
      b.tokIn += e.tokens;
    } else {
      b.outQ += e.quote;
      b.tokOut += e.tokens;
    }
    b.first = Math.min(b.first, e.ts);
  }
  return b;
}
function positionPnl100(b: Basis100 | undefined, heldTokens: number, value: number) {
  if (!b || b.inQ <= 0 || b.tokIn <= 0) return null;
  const cpt = b.inQ / b.tokIn;
  const soldCost = Math.min(b.inQ, cpt * b.tokOut);
  const realized = b.outQ - soldCost;
  const heldCost = Math.max(0, Math.min(b.inQ - soldCost, cpt * heldTokens));
  const unrealized = value - heldCost;
  return { cost: b.inQ, realized, unrealized, ret: (realized + unrealized) / b.inQ };
}
function exitGains100(evs: Ev100[]): number[] {
  const b = { inQ: 0, tokIn: 0, outQ: 0, tokOut: 0 };
  const gains: number[] = [];
  for (const e of evs) {
    if (e.kind === "buy") {
      b.inQ += e.quote;
      b.tokIn += e.tokens;
      continue;
    }
    const cpt = b.inQ / b.tokIn;
    const cost = Math.min(cpt * e.tokens, Math.max(0, b.inQ - Math.min(b.inQ, cpt * b.tokOut)));
    if (e.quote - cost !== 0 && cost > 0) gains.push(e.quote - cost);
    b.outQ += e.quote;
    b.tokOut += e.tokens;
  }
  return gains;
}
const eth = (wei: bigint) => Number(wei) / 1e18;

describe("average cost, against an all-time average", () => {
  test("buys only: the same cost, unrealized and return", () => {
    const book = new P.PositionBook();
    book.applyAll([mint(ALICE, 100n * E, 1n * E, 1000), mint(ALICE, 150n * E, 2n * E, 2000)]);
    const p = book.get(ALICE, MKT, UP)!;
    expect(p).toMatchObject({ shares: 250n * E, cost: 3n * E, paidIn: 3n * E, realized: 0n, opened: 1000, first: 1000, last: 2000, n: 2 });
    const mine = P.positionPnl(p, 4n * E, 2000)!;
    const ref = positionPnl100(basis100([
      { actor: "a", kind: "buy", ts: 1000, quote: 1, tokens: 100 },
      { actor: "a", kind: "buy", ts: 2000, quote: 2, tokens: 150 },
    ], "a"), 250, 4)!;
    expect(eth(mine.cost)).toBe(ref.cost);
    expect(eth(mine.unrealized)).toBeCloseTo(ref.unrealized, 12);
    expect(mine.ret).toBeCloseTo(ref.ret, 12);
    expect(mine.ret).toBeCloseTo(1 / 3, 12);
  });

  test("a partial exit after the buys: the same realized and unrealized", () => {
    const book = new P.PositionBook();
    const realized = book.applyAll([mint(ALICE, 100n * E, 1n * E, 1000), redeem(ALICE, 40n * E, 6n * E / 10n, 1600)]);
    const p = book.get(ALICE, MKT, UP)!;
    const mine = P.positionPnl(p, 9n * E / 10n, 1600)!;
    const ref = positionPnl100(basis100([
      { actor: "a", kind: "buy", ts: 1000, quote: 1, tokens: 100 },
      { actor: "a", kind: "redeem", ts: 1600, quote: 0.6, tokens: 40 },
    ], "a"), 60, 0.9)!;
    expect(eth(mine.realized)).toBeCloseTo(ref.realized, 12);
    expect(eth(mine.unrealized)).toBeCloseTo(ref.unrealized, 12);
    expect(mine.ret).toBeCloseTo(ref.ret, 12);
    expect(realized).toEqual([
      { id: realized[0]!.id, ts: 1600, account: ALICE.toLowerCase(), market: MKT.toLowerCase(), side: UP, kind: "redeem", shares: 40n * E, cost: 4n * E / 10n, out: 6n * E / 10n, gain: 2n * E / 10n, ret: 0.5, holdS: 600 },
    ]);
  });

  test("a round trip then a re-entry: the running average gets it right where the all-time average does not", () => {
    // buy 100 for 1, sell 100 for 2, buy 100 for 3, sell 100 for 3: +1 then 0, so +1 in all
    const evs100: Ev100[] = [
      { actor: "a", kind: "buy", ts: 1, quote: 1, tokens: 100 },
      { actor: "a", kind: "redeem", ts: 2, quote: 2, tokens: 100 },
      { actor: "a", kind: "buy", ts: 3, quote: 3, tokens: 100 },
      { actor: "a", kind: "redeem", ts: 4, quote: 3, tokens: 100 },
    ];
    expect(exitGains100(evs100)).toEqual([1, 1]); // the all-time average: two wins, +2 in all
    const book = new P.PositionBook();
    const realized = book.applyAll([
      mint(ALICE, 100n * E, 1n * E, 1),
      redeem(ALICE, 100n * E, 2n * E, 2),
      mint(ALICE, 100n * E, 3n * E, 3),
      redeem(ALICE, 100n * E, 3n * E, 4),
    ]);
    expect(realized.map((r) => r.gain)).toEqual([1n * E]); // the break-even exit records nothing (gain 0 is skipped)
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 0n, cost: 0n, realized: 1n * E, paidIn: 4n * E, paidOut: 5n * E });
  });
});

describe("the book", () => {
  test("rounds the removed basis down and leaves no dust on a full exit", () => {
    const book = new P.PositionBook();
    book.applyAll([mint(ALICE, 3n, 10n, 1), redeem(ALICE, 1n, 5n, 2)]);
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 2n, cost: 7n, realized: 2n }); // basis 10·1/3 = 3
    book.apply(redeem(ALICE, 2n, 7n, 3));
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 0n, cost: 0n, realized: 2n });
  });

  test("keeps positions per market, side and account, case-insensitively", () => {
    const book = new P.PositionBook();
    book.applyAll([mint(ALICE, 1n * E, 1n * E, 1), mint(ALICE.toLowerCase(), 1n * E, 1n * E, 2), mint(ALICE, 5n * E, 1n * E, 3, DOWN), mint(BOB, 2n * E, 2n * E, 4)]);
    expect(book.get(ALICE.toLowerCase(), MKT.toLowerCase(), UP)?.shares).toBe(2n * E);
    expect(book.get(ALICE, MKT, DOWN)?.shares).toBe(5n * E);
    expect(book.positions({ account: ALICE }).length).toBe(2);
    expect(book.positions({ side: UP }).length).toBe(2);
    expect(book.positions({ market: "0x00000000000000000000000000000000000000bb" })).toEqual([]);
    book.apply(redeem(BOB, 2n * E, 3n * E, 5));
    expect(book.positions({ open: true }).map((p) => p.account)).toEqual([ALICE.toLowerCase(), ALICE.toLowerCase()]);
    expect(P.positionKey(ALICE, MKT, DOWN)).toBe(`${MKT.toLowerCase()}:1:${ALICE.toLowerCase()}`);
  });

  test("ignores a repeated event id and empty events", () => {
    const book = new P.PositionBook();
    const e = mint(ALICE, 1n * E, 1n * E, 1);
    book.apply(e);
    expect(book.apply(e)).toEqual([]);
    book.apply(mint(ALICE, 0n, 5n * E, 2));
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 1n * E, cost: 1n * E, n: 1 });
    const trusting = new P.PositionBook({ dedupe: false }); // the caller keeps its own cursor
    trusting.applyAll([e, e]);
    expect(trusting.get(ALICE, MKT, UP)?.shares).toBe(2n * E);
  });

  test("holding time runs from when the holding opened, and restarts after the position closes", () => {
    const book = new P.PositionBook();
    book.applyAll([mint(ALICE, 1n * E, 1n * E, 100), mint(ALICE, 1n * E, 1n * E, 200)]);
    expect(book.apply(redeem(ALICE, 2n * E, 3n * E, 300))[0]?.holdS).toBe(200);
    book.apply(mint(ALICE, 1n * E, 1n * E, 1000));
    expect(book.apply(redeem(ALICE, 1n * E, 2n * E, 1100))[0]?.holdS).toBe(100);
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ first: 100, last: 1100, n: 5 });
  });

  test("losses are realized records too, and the book hands records back without keeping them", () => {
    const book = new P.PositionBook();
    const [r] = book.applyAll([mint(ALICE, 10n * E, 1n * E, 1), redeem(ALICE, 10n * E, 25n * E / 100n, 9)]);
    expect(r).toMatchObject({ gain: -75n * E / 100n, ret: -0.75, cost: 1n * E, out: 25n * E / 100n });
    expect((book as unknown as Record<string, unknown>).realized).toBeUndefined(); // no list that grows for ever
  });

  test("shares beyond the book's realize only their known part", () => {
    const book = new P.PositionBook();
    const [r] = book.applyAll([mint(ALICE, 100n, 1n * E, 1), redeem(ALICE, 150n, 3n * E, 2)]);
    expect(r).toMatchObject({ shares: 100n, cost: 1n * E, out: 2n * E, gain: 1n * E });
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 0n, cost: 0n, paidOut: 3n * E, realized: 1n * E });
    expect(book.apply(redeem(BOB, 5n, 1n * E, 3))).toEqual([]); // no basis at all: nothing to rank
  });
});

describe("transfers", () => {
  test("a plain transfer moves the basis and realizes nothing", () => {
    const book = new P.PositionBook();
    const realized = book.applyAll([mint(ALICE, 100n, 1n * E, 1), transfer(ALICE, BOB, 50n, 2)]);
    expect(realized).toEqual([]);
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 50n, cost: E / 2n, paidIn: E / 2n, realized: 0n });
    expect(book.get(BOB, MKT, UP)).toMatchObject({ shares: 50n, cost: E / 2n, paidIn: E / 2n, opened: 2 });
    const [r] = book.apply(redeem(BOB, 50n, 8n * E / 10n, 10));
    expect(r).toMatchObject({ account: BOB.toLowerCase(), cost: E / 2n, gain: 3n * E / 10n, holdS: 8 });
    // giving away half leaves Alice's return on what she kept unchanged
    expect(P.positionPnl(book.get(ALICE, MKT, UP), 1n * E, 2)?.ret).toBe(1);
  });

  test("a transfer that carries a price is a sale and a purchase", () => {
    const book = new P.PositionBook();
    book.apply(mint(ALICE, 100n, 1n * E, 1));
    const [r] = book.apply(transfer(ALICE, BOB, 50n, 2, 7n * E / 10n));
    expect(r).toMatchObject({ kind: "sale", account: ALICE.toLowerCase(), cost: E / 2n, out: 7n * E / 10n, gain: 2n * E / 10n });
    expect(book.get(BOB, MKT, UP)).toMatchObject({ shares: 50n, cost: 7n * E / 10n, paidIn: 7n * E / 10n });
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ paidIn: 1n * E, paidOut: 7n * E / 10n });
  });

  test("excluded accounts count only for the other party; the zero address is always excluded", () => {
    const book = new P.PositionBook({ exclude: [VAULT.toLowerCase()] });
    book.applyAll([mint(VAULT, 10n, 1n * E, 1), mint(ALICE, 100n, 1n * E, 1)]);
    expect(book.get(VAULT, MKT, UP)).toBeUndefined();
    book.apply(transfer(VAULT, BOB, 10n, 2)); // in kind from a vault: no basis, kept apart
    expect(book.get(BOB, MKT, UP)).toMatchObject({ shares: 10n, unbased: 10n, cost: 0n, paidIn: 0n });
    expect(book.apply(redeem(BOB, 10n, 1n * E, 3))).toEqual([]); // no cost, so no record
    expect(P.positionPnl(book.get(BOB, MKT, UP), 0n, 3)).toBeNull();
    book.apply(transfer(ALICE, VAULT, 40n, 4)); // into a vault: the basis leaves with the shares
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 60n, cost: 6n * E / 10n, paidIn: 6n * E / 10n });
    book.apply(transfer(ZERO, ALICE, 5n, 5));
    expect(book.get(ZERO, MKT, UP)).toBeUndefined();
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 65n, unbased: 5n, cost: 6n * E / 10n }); // not averaged in
    book.apply(transfer(ALICE, ALICE, 60n, 6));
    expect(book.get(ALICE, MKT, UP)?.shares).toBe(65n);
  });

  test("shares that arrive with no basis never realize a gain (the review's probe)", () => {
    // mint 1 for 0.01, take 99 in kind from an excluded vault, redeem all 100 for 1: the costed share broke even
    const book = new P.PositionBook({ exclude: [VAULT] });
    const realized = book.applyAll([
      mint(ALICE, 1n * E, E / 100n, 1),
      transfer(VAULT, ALICE, 99n * E, 2),
      redeem(ALICE, 100n * E, 1n * E, 3),
    ]);
    expect(realized).toEqual([]);
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 0n, unbased: 0n, cost: 0n, realized: 0n, paidOut: 1n * E });
    // a real gain on the costed share still counts, and only that: each share doubled
    const two = new P.PositionBook({ exclude: [VAULT] });
    const [r] = two.applyAll([mint(BOB, 1n * E, E / 100n, 1), transfer(VAULT, BOB, 1n * E, 2), redeem(BOB, 2n * E, 4n * E / 100n, 3)]);
    expect(r).toMatchObject({ kind: "redeem", shares: 1n * E, cost: E / 100n, out: 2n * E / 100n, gain: E / 100n });
  });

  test("unbased shares leave pro rata, by redeem and by plain transfer, and a price gives every share a basis", () => {
    const book = new P.PositionBook({ exclude: [VAULT] });
    book.applyAll([mint(ALICE, 300n, 3n * E, 1), transfer(VAULT, ALICE, 100n, 2)]); // 300 costed, 100 unbased
    const [r] = book.apply(redeem(ALICE, 200n, 4n * E, 3));
    // 150 of the 200 had a basis (1.5) and brought 3 of the 4
    expect(r).toMatchObject({ shares: 150n, cost: 15n * E / 10n, out: 3n * E, gain: 15n * E / 10n });
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 200n, unbased: 50n, cost: 15n * E / 10n, paidOut: 4n * E });
    book.apply(transfer(ALICE, BOB, 100n, 4));
    expect(book.get(BOB, MKT, UP)).toMatchObject({ shares: 100n, unbased: 25n, cost: 75n * E / 100n, paidIn: 75n * E / 100n });
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 100n, unbased: 25n, cost: 75n * E / 100n });
    // unrealized P&L leaves the unbased quarter of the value out too
    expect(P.positionPnl(book.get(BOB, MKT, UP), 2n * E, 4)).toMatchObject({ held: 75n * E / 100n, unbased: 25n, unrealized: 75n * E / 100n });
    book.apply(transfer(VAULT, BOB, 10n, 5, 1n * E)); // priced, even from an excluded account: a purchase
    expect(book.get(BOB, MKT, UP)).toMatchObject({ shares: 110n, unbased: 25n, cost: 175n * E / 100n });
    const [s] = book.apply(transfer(BOB, ALICE, 110n, 6, 22n * E / 10n)); // a sale of everything: 85 costed
    expect(s).toMatchObject({ kind: "sale", shares: 85n, cost: 175n * E / 100n, out: 17n * E / 10n, gain: -5n * E / 100n });
    expect(book.get(ALICE, MKT, UP)).toMatchObject({ shares: 210n, unbased: 25n }); // the buyer's 110 all have a basis
  });

  test("the reducers refuse negative amounts and a basis with no costed shares to carry it", () => {
    const p = P.emptyPosition(ALICE, MKT, UP);
    expect(() => P.addShares(p, -1n, 0n, 1)).toThrow(RangeError);
    expect(() => P.addShares(p, 1n, -1n, 1)).toThrow(RangeError);
    expect(() => P.addShares(p, 1n, 0n, 1, -1n)).toThrow(RangeError);
    expect(() => P.addShares(p, 1n, 0n, 1, 2n)).toThrow(RangeError);
    expect(() => P.addShares(p, 1n, 5n, 1, 1n)).toThrow(RangeError);
    expect(() => P.addShares(p, 0n, 5n, 1)).toThrow(RangeError);
    expect(() => P.removeShares(p, -1n, null, 1)).toThrow(RangeError);
    expect(() => P.removeShares(p, 1n, -1n, 1)).toThrow(RangeError);
    expect(P.basisOf(p, 10n)).toBe(0n);
    expect(P.costedOf(P.addShares(p, 4n, 1n, 1, 1n), 2n)).toBe(1n); // 3 of 4 costed: floor(3·2/4)
  });
});

describe("P&L", () => {
  const book = new P.PositionBook();
  book.applyAll([mint(ALICE, 100n, 1n * E, 0), redeem(ALICE, 50n, 1n * E, 0)]);
  const p = book.get(ALICE, MKT, UP)!;

  test("positionPnl values the book's shares, or a live balance", () => {
    expect(P.positionPnl(p, 1n * E, 0)).toMatchObject({ cost: 1n * E, held: E / 2n, unbased: 0n, realized: E / 2n, unrealized: E / 2n, ret: 1, days: 0, apr: null, apy: null });
    expect(P.positionPnl(p, 1n * E, 0, 25n)?.held).toBe(E / 4n);
    // shares beyond the book's carry no basis, so their part of the value is left out: 50 of 80 count
    expect(P.positionPnl(p, 8n * E / 10n, 0, 80n)).toMatchObject({ held: E / 2n, unbased: 30n, unrealized: 0n });
    expect(P.positionPnl(undefined, 1n, 0)).toBeNull();
    expect(P.positionPnl(P.emptyPosition(ALICE, MKT, UP), 1n, 0)).toBeNull();
  });

  test("annualize", () => {
    const { apr, apy } = P.annualize(0.1, 36.525);
    expect(apr).toBeCloseTo(1, 12);
    expect(apy).toBeCloseTo(Math.pow(1.1, 10) - 1, 12);
    expect(P.annualize(-1, 10).apy).toBe(-1);
    expect(P.annualize(-2, 10).apy).toBe(-1);
    expect(P.annualize(0.5, 1 / 48)).toEqual({ apr: null, apy: null }); // under an hour is noise
    expect(P.annualize(0.5, Number.NaN)).toEqual({ apr: null, apy: null });
    const year = P.positionPnl(p, 1n * E, 365.25 * 86400)!;
    expect(year.days).toBeCloseTo(365.25, 9);
    expect(year.apr).toBeCloseTo(1, 12);
    expect(year.apy).toBeCloseTo(1, 12);
  });

  test("aggregatePnl sums, and weights the holding period by cost", () => {
    const a: P.Pnl = { cost: 1n * E, held: 1n * E, unbased: 0n, realized: 0n, unrealized: 1n * E, ret: 1, days: 10, apr: null, apy: null };
    const b: P.Pnl = { cost: 3n * E, held: 2n * E, unbased: 7n, realized: 1n * E, unrealized: -1n * E, ret: 0, days: 2, apr: null, apy: null };
    const agg = P.aggregatePnl([a, null, b, undefined])!;
    expect(agg).toMatchObject({ cost: 4n * E, held: 3n * E, unbased: 7n, realized: 1n * E, unrealized: 0n, ret: 0.25, days: 4 });
    expect(agg.apr).toBeCloseTo(0.25 * (365.25 / 4), 9);
    expect(P.aggregatePnl([])).toBeNull();
    expect(P.aggregatePnl([null])).toBeNull();
  });
});
