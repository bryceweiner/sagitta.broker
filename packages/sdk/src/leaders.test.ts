// A float model of the winners board, replayed against the bigint board on seeded random rows.

import { describe, expect, test } from "bun:test";
import * as L from "./leaders";
import type { GainRow, ReferralHit } from "./leaders";
import { DOWN, UP } from "./names";
import { PositionBook, type PositionEvent } from "./pnl";

const E = 10n ** 18n;
const DAY = 86_400;
const A = "0x000000000000000000000000000000000000000a";
const B = "0x000000000000000000000000000000000000000b";
const C = "0x000000000000000000000000000000000000000c";
const M1 = "0x00000000000000000000000000000000000000f1";
const M2 = "0x00000000000000000000000000000000000000f2";

const row = (id: string, ts: number, wallet: string, gain: bigint, kind: GainRow["kind"] = "redeem"): GainRow => ({ id, ts, wallet, gain, kind });

// ---- the original board rule, transcribed (numbers for SOL) ----
type Row100 = { gain_sol: number; ts: number; wallet: string; sig: string; ref?: boolean };
function board100(rows: Row100[], start: number, end: number) {
  const by = new Map<string, { wallet: string; net_sol: number; won_sol: number; lost_sol: number; ref_sol: number; trades: number; best_sol: number; best_sig: string; first: number; last: number }>();
  for (const r of rows) {
    if (r.ts < start || r.ts >= end) continue;
    const b = by.get(r.wallet) ?? { wallet: r.wallet, net_sol: 0, won_sol: 0, lost_sol: 0, ref_sol: 0, trades: 0, best_sol: 0, best_sig: "", first: r.ts, last: r.ts };
    b.net_sol += r.gain_sol;
    if (r.ref) {
      b.ref_sol += r.gain_sol;
      b.last = Math.max(b.last, r.ts);
      by.set(r.wallet, b);
      continue;
    }
    if (r.gain_sol > 0) b.won_sol += r.gain_sol;
    else b.lost_sol -= r.gain_sol;
    b.trades++;
    if (r.gain_sol > b.best_sol) {
      b.best_sol = r.gain_sol;
      b.best_sig = r.sig;
    }
    b.first = Math.min(b.first, r.ts);
    b.last = Math.max(b.last, r.ts);
    by.set(r.wallet, b);
  }
  return [...by.values()].sort((x, y) => y.net_sol - x.net_sol || x.last - y.last);
}

describe("board (winners.ts)", () => {
  test("nets wins, losses and referral fees per wallet; ties go to the earlier finisher", () => {
    const rows = [
      row("a1", 100, A, 5n * E),
      row("a2", 200, A, -2n * E),
      row("b1", 150, B, 3n * E),
      row("bref", 50, B, 1n * E, "referral"),
      row("c1", 120, C, 4n * E),
      row("late", 1000, A, 99n * E),
    ];
    const b = L.board(rows, 0, 1000);
    // B (3 + a 1 referral fee) and C tie at 4; C's last result came first, so C ranks first
    expect(b.map((r) => r.wallet)).toEqual([C, B, A]);
    // `first` is B's earliest result, the referral fee at 50, although that row came after its trade
    expect(b[1]).toMatchObject({ wallet: B, net: 4n * E, ref: 1n * E, trades: 1, first: 50, last: 150 });
    expect(b[2]).toMatchObject({ wallet: A, net: 3n * E, won: 5n * E, lost: 2n * E, trades: 2, best: 5n * E, bestId: "a1", first: 100, last: 200 });
  });

  test("matches the original board rule on random rows (it had no sales, and the board skips them)", () => {
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    const wallets = [A, B, C, M1, M2];
    const kinds: GainRow["kind"][] = ["referral", "sale", "redeem", "redeem", "redeem"];
    for (let round = 0; round < 25; round++) {
      const rows: GainRow[] = [];
      for (let i = 0; i < 60; i++) rows.push(row(`r${round}-${i}`, rand(5000), wallets[rand(5)]!, BigInt(rand(2001) - 1000), kinds[rand(5)]!));
      const start = rand(2000);
      const end = start + rand(4000);
      const counted = rows.filter((r) => r.kind !== "sale");
      const ref = board100(counted.map((r) => ({ gain_sol: Number(r.gain), ts: r.ts, wallet: r.wallet, sig: r.id, ...(r.kind === "referral" ? { ref: true } : {}) })), start, end);
      const mine = L.board(rows, start, end);
      expect(mine.map((r) => [r.wallet, Number(r.net), Number(r.won), Number(r.lost), Number(r.ref), r.trades, Number(r.best), r.bestId, r.last])).toEqual(
        ref.map((r) => [r.wallet, r.net_sol, r.won_sol, r.lost_sol, r.ref_sol, r.trades, r.best_sol, r.best_sig, r.last]),
      );
      // `first` is the only deliberate change: the earliest counted row, whatever the order
      for (const r of mine) {
        const ts = counted.filter((x) => x.wallet === r.wallet && x.ts >= start && x.ts < end).map((x) => x.ts);
        expect(r.first).toBe(Math.min(...ts));
      }
    }
  });

  test("boards cut each window from now", () => {
    const now = 100 * DAY;
    const rows = [row("old", now - 40 * DAY, A, 10n), row("week", now - 3 * DAY, B, 5n), row("hour", now - 3600, C, 1n), row("now", now, C, 1n)];
    const b = L.boards(rows, now);
    expect(b["24h"].map((r) => [r.wallet, r.net])).toEqual([[C, 2n]]);
    expect(b["7d"].map((r) => r.wallet)).toEqual([B, C]);
    expect(b["30d"].map((r) => r.wallet)).toEqual([B, C]);
    expect(b.all.map((r) => r.wallet)).toEqual([A, B, C]);
    expect(L.boards(rows, now, 1).all.length).toBe(1);
  });

  test("tradeRows and referralRows feed the board", () => {
    const book = new PositionBook();
    const realized = book.applyAll([
      { kind: "mint", id: "m", ts: 1, account: A, market: M1, side: UP, shares: 10n, eth: 1n * E },
      { kind: "redeem", id: "r", ts: 2, account: A, market: M1, side: UP, shares: 10n, eth: 3n * E },
    ]);
    expect(L.tradeRows(realized)).toEqual([{ id: "r", ts: 2, wallet: A, gain: 2n * E, kind: "redeem" }]);
    const hits: ReferralHit[] = [
      { id: "h1", ts: 3, referrer: B, funder: A, eth: 1n * E, fee: 4n * E / 1000n },
      { id: "h2", ts: 4, referrer: C, funder: A, eth: 1n * E, fee: 4n * E / 1000n },
    ];
    expect(L.referralRows(hits, [C.toUpperCase().replace("0X", "0x")])).toEqual([{ id: "h1", ts: 3, wallet: B, gain: 4n * E / 1000n, kind: "referral" }]);
  });

  test("a price two wallets set between themselves never reaches a board or a race (the review's probe)", () => {
    // A mints 1 share for 0.01 and "sells" it to B, its own other wallet, for 50: A's +49.99 is a sale
    const book = new PositionBook();
    const realized = book.applyAll([
      { kind: "mint", id: "m", ts: 10, account: A, market: M1, side: UP, shares: 1n * E, eth: E / 100n },
      { kind: "transfer", id: "t", ts: 20, from: A, to: B, market: M1, side: UP, shares: 1n * E, eth: 50n * E },
    ]);
    expect(realized.map((r) => [r.kind, r.account, r.gain])).toEqual([["sale", A, 4999n * E / 100n]]);
    const rows = L.tradeRows(realized);
    expect(L.race(rows, [{ end: 1000, prizes: [1n * E] }], 500, 500).live?.leaders).toEqual([]);
    expect(L.boards(rows, 500).all).toEqual([]);
    expect(L.board([row("x", 1, A, 5n, "sale"), row("y", 2, A, 1n), { ...row("z", 3, A, 9n), kind: "other" as never }], 0, 10)).toMatchObject([{ wallet: A, net: 1n, trades: 1 }]);
  });
});

describe("race (winners.ts)", () => {
  const rows = [row("x", 1000, A, 5n), row("y", 1500, B, 7n), row("z", 90_000, A, 1n), row("w", 200_000, B, 2n)];
  const rounds: L.RaceRound[] = [
    { end: 200_000, prizes: [3n * E] }, // listed out of order on purpose
    { end: DAY + 1000, prizes: [4n * E, 2n * E, 1n * E] },
  ];

  test("the round running now, the last one finished, and no rolling board while a round runs", () => {
    const r = L.race(rows, rounds, 150_000, 150_000);
    expect(r.live).toMatchObject({ start: 200_000 - DAY, end: 200_000, prize: 3n * E, final: false });
    expect(r.live?.leaders.map((x) => x.wallet)).toEqual([]);
    expect(r.last).toMatchObject({ start: 1000, end: DAY + 1000, prizes: [4n * E, 2n * E, 1n * E], prize: 7n * E, final: true });
    expect(r.last?.leaders.map((x) => [x.wallet, x.net])).toEqual([[B, 7n], [A, 5n]]); // z (ts 90,000) lands after the round
    expect(r.rolling).toBeNull();
  });

  test("a round is final only once the data covers its end; between rounds a rolling 24h board", () => {
    const r = L.race(rows, rounds, 250_000, 199_999);
    expect(r.live).toBeNull();
    expect(r.last).toMatchObject({ end: 200_000, final: false });
    expect(r.rolling?.map((x) => x.wallet)).toEqual([B]);
    expect(L.race(rows, [], 0, 0)).toEqual({ live: null, last: null, rolling: [] });
    // the rule the board shows names this line's coin, never another line's
    expect(L.RACE_RULE).toContain("closed HYPE P&L");
    expect(L.RACE_RULE).not.toMatch(/\bW?ETH\b|\bSOL\b/);
  });
});

describe("referral boards (winners.ts refBoard)", () => {
  const hits: ReferralHit[] = [
    { id: "1", ts: 10, referrer: A, funder: B, eth: 10n * E, fee: 4n * E / 100n },
    { id: "2", ts: 20, referrer: A, funder: B, eth: 1n * E, fee: 4n * E / 1000n },
    { id: "3", ts: 30, referrer: A, funder: C, eth: 1n * E, fee: 4n * E / 1000n },
    { id: "4", ts: 40, referrer: C, funder: B, eth: 12n * E, fee: 48n * E / 1000n },
    { id: "5", ts: 50, referrer: B, funder: C, eth: 20n * E, fee: 48n * E / 1000n },
  ];
  test("most earned first, then most referred", () => {
    // all three earned 0.048; B referred the most; A and C tie on both and keep their first-seen order
    expect(L.refBoard(hits, 0)).toEqual([
      { wallet: B, earned: 48n * E / 1000n, referred: 20n * E, deposits: 1, wallets: 1, last: 50 },
      { wallet: A, earned: 48n * E / 1000n, referred: 12n * E, deposits: 3, wallets: 2, last: 30 },
      { wallet: C, earned: 48n * E / 1000n, referred: 12n * E, deposits: 1, wallets: 1, last: 40 },
    ]);
    expect(L.refBoard(hits, 25).map((r) => r.wallet)).toEqual([B, C, A]);
    expect(L.refBoard(hits, 25).find((r) => r.wallet === A)).toMatchObject({ deposits: 1, wallets: 1 });
    expect(L.refBoard(hits, 0, { limit: 1, exclude: [B] }).map((r) => r.wallet)).toEqual([A]);
  });
  test("per window", () => {
    const b = L.refBoards(hits, 45 + DAY);
    expect(b["24h"].map((r) => r.wallet)).toEqual([B]);
    expect(b.all.length).toBe(3);
  });
});

describe("activity (feed.ts activeWallets, marketStats)", () => {
  const evs: PositionEvent[] = [
    { kind: "mint", id: "1", ts: 100, account: A, market: M1, side: UP, shares: 1n, eth: 2n * E },
    { kind: "mint", id: "2", ts: 110, account: A, market: M2, side: DOWN, shares: 1n, eth: 1n * E },
    { kind: "redeem", id: "3", ts: 120, account: A, market: M1, side: UP, shares: 1n, eth: 3n * E },
    { kind: "mint", id: "4", ts: 130, account: B, market: M1, side: DOWN, shares: 1n, eth: 3n * E },
    { kind: "redeem", id: "5", ts: 140, account: B, market: M1, side: DOWN, shares: 1n, eth: 3n * E },
    { kind: "mint", id: "6", ts: 150, account: C, market: M1, side: UP, shares: 1n, eth: 6n * E },
    { kind: "transfer", id: "7", ts: 160, from: C, to: A, market: M1, side: UP, shares: 1n, eth: 100n * E },
    { kind: "mint", id: "8", ts: 10, account: C, market: M2, side: UP, shares: 1n, eth: 50n * E },
  ];
  test("activeWallets ranks by ETH moved, then trades; transfers are not trades", () => {
    const rows = L.activeWallets(evs, 100);
    expect(rows.map((r) => r.wallet)).toEqual([A, B, C]); // A and B both moved 6, A with more trades; C 6 too but one trade
    expect(rows[0]).toEqual({ wallet: A, in: 3n * E, out: 3n * E, net: 0n, trades: 3, markets: 2, last: 120, top: { market: M1, side: UP, eth: 5n * E } });
    expect(rows[1]).toMatchObject({ wallet: B, trades: 2, top: { market: M1, side: DOWN, eth: 6n * E } });
    expect(L.activeWallets(evs, 0)[0]?.wallet).toBe(C);
    expect(L.activeWallets(evs, 100, { exclude: [A], limit: 1 }).map((r) => r.wallet)).toEqual([B]);
  });
  test("marketStats sums volume, trades and traders per market", () => {
    const rows = L.marketStats(evs, 100, { markets: [M2, "0x00000000000000000000000000000000000000F3"] });
    expect(rows).toEqual([
      { market: M1, vol: 17n * E, trades: 5, traders: 3, last: 150 },
      { market: M2, vol: 1n * E, trades: 1, traders: 1, last: 110 },
      { market: "0x00000000000000000000000000000000000000f3", vol: 0n, trades: 0, traders: 0, last: null },
    ]);
    expect(L.marketStats(evs, 100, { exclude: [A, B, C] }).length).toBe(0);
  });
});

describe("holders (feed.ts marketLeaders, globalLeaders)", () => {
  const book = new PositionBook();
  book.applyAll([
    { kind: "mint", id: "1", ts: 1, account: A, market: M1, side: UP, shares: 30n, eth: 3n * E },
    { kind: "mint", id: "2", ts: 1, account: B, market: M1, side: UP, shares: 50n, eth: 5n * E },
    { kind: "mint", id: "3", ts: 1, account: C, market: M1, side: UP, shares: 20n, eth: 2n * E },
    { kind: "mint", id: "4", ts: 1, account: C, market: M1, side: DOWN, shares: 9n, eth: 9n * E },
    { kind: "mint", id: "5", ts: 1, account: A, market: M2, side: UP, shares: 1n, eth: 1n * E },
    { kind: "redeem", id: "6", ts: 2, account: A, market: M2, side: UP, shares: 1n, eth: 1n * E },
  ]);
  test("the largest holders of one side, with their share of supply", () => {
    const h = L.holders(book.positions(), M1, UP, { value: (s) => s * 2n });
    expect(h.map((x) => [x.wallet, x.shares, x.value, x.share])).toEqual([[B, 50n, 100n, 0.5], [A, 30n, 60n, 0.3], [C, 20n, 40n, 0.2]]);
    expect(L.holders(book.positions(), M1, UP, { supply: 200n, limit: 1 })).toEqual([{ wallet: B, shares: 50n, value: 0n, share: 0.25 }]);
    expect(L.holders(book.positions(), M1, UP, { exclude: [B] }).map((x) => x.share)).toEqual([0.6, 0.4]);
    expect(L.holders(book.positions(), M2, UP)).toEqual([]);
  });
  test("wallets by what their open positions are worth", () => {
    const rows = L.walletBoard(book.positions(), (p) => p.shares * (p.side === DOWN ? 10n : 1n));
    expect(rows).toEqual([
      { wallet: C, value: 110n, positions: 2, biggest: { market: M1, side: DOWN, value: 90n } },
      { wallet: B, value: 50n, positions: 1, biggest: { market: M1, side: UP, value: 50n } },
      { wallet: A, value: 30n, positions: 1, biggest: { market: M1, side: UP, value: 30n } },
    ]);
    expect(L.walletBoard(book.positions(), () => 1n, { exclude: [C], limit: 1 }).map((r) => r.wallet)).toEqual([A]);
  });
});
