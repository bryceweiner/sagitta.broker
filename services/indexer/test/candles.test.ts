import { describe, expect, test } from "bun:test";
import { applyTrade, bucketOf, candlesOf, fillCandles, MAX_BUCKETS, ord, summarize24h, type Candle, type TradePoint } from "../src/candles";

const T0 = 1_793_750_400; // 2026-11-04 00:00:00 UTC, a multiple of 3600
const trade = (dt: number, price: number, eth = 1n, side: "buy" | "sell" = "buy", n = dt): TradePoint => ({
  ts: T0 + dt,
  ord: ord(1_000 + n, 0),
  price,
  ethWei: eth,
  coinRaw: eth * 10n,
  side,
});

describe("buckets", () => {
  test("align down to the resolution", () => {
    expect(bucketOf(T0, 60)).toBe(T0);
    expect(bucketOf(T0 + 59, 60)).toBe(T0);
    expect(bucketOf(T0 + 60, 60)).toBe(T0 + 60);
    expect(bucketOf(T0 + 299, 300)).toBe(T0);
    expect(bucketOf(T0 + 3_599, 3_600)).toBe(T0);
    expect(bucketOf(T0 - 1, 3_600)).toBe(T0 - 3_600);
  });

  test("ord orders by block, then log index", () => {
    expect(ord(10, 999_999) < ord(11, 0)).toBe(true);
    expect(ord(105_683_646, 7)).toBe(105_683_646_000_007);
  });
});

describe("applyTrade", () => {
  test("a bucket's first trade opens at the previous close; high/low include the open", () => {
    const c = applyTrade(undefined, trade(5, 2.0), 60, 1.5);
    expect(c).toMatchObject({ bucket: T0, open: 1.5, high: 2.0, low: 1.5, close: 2.0, buys: 1, sells: 0, volumeEth: 1n });
  });

  test("the very first trade opens at its own price", () => {
    expect(applyTrade(undefined, trade(5, 2.0), 60, undefined)).toMatchObject({ open: 2, high: 2, low: 2, close: 2 });
  });

  test("later trades move high, low and close, and add volume", () => {
    let c = applyTrade(undefined, trade(1, 2.0, 3n, "buy", 1), 60, undefined);
    c = applyTrade(c, trade(2, 2.5, 4n, "sell", 2), 60, undefined);
    c = applyTrade(c, trade(3, 1.8, 5n, "sell", 3), 60, undefined);
    expect(c).toMatchObject({ open: 2.0, high: 2.5, low: 1.8, close: 1.8, volumeEth: 12n, volumeCoin: 120n, buys: 1, sells: 2 });
  });

  test("close never moves back to an earlier trade", () => {
    let c = applyTrade(undefined, trade(10, 3.0, 1n, "buy", 10), 60, undefined);
    c = applyTrade(c, trade(5, 4.0, 1n, "buy", 5), 60, undefined); // arrives late
    expect(c.close).toBe(3.0);
    expect(c.high).toBe(4.0);
  });

  test("refuses a trade from another bucket", () => {
    const c = applyTrade(undefined, trade(5, 1), 60, undefined);
    expect(() => applyTrade(c, trade(65, 1), 60, undefined)).toThrow(RangeError);
  });
});

describe("candlesOf", () => {
  const trades = [trade(0, 1.0), trade(30, 1.2), trade(61, 0.9), trade(200, 1.1), trade(3_700, 2.0)];

  test("1m: one candle per active minute, each opening at the last close", () => {
    const cs = candlesOf(trades, 60);
    expect(cs.map((c) => [c.bucket - T0, c.open, c.high, c.low, c.close])).toEqual([
      [0, 1.0, 1.2, 1.0, 1.2],
      [60, 1.2, 1.2, 0.9, 0.9],
      [180, 0.9, 1.1, 0.9, 1.1],
      [3_660, 1.1, 2.0, 1.1, 2.0],
    ]);
  });

  test("5m and 1h aggregate the same trades", () => {
    expect(candlesOf(trades, 300).map((c) => [c.bucket - T0, c.open, c.high, c.low, c.close, Number(c.volumeEth)])).toEqual([
      [0, 1.0, 1.2, 0.9, 1.1, 4],
      [3_600, 1.1, 2.0, 1.1, 2.0, 1],
    ]);
    expect(candlesOf(trades, 3_600).map((c) => [c.bucket - T0, c.open, c.close, Number(c.volumeEth)])).toEqual([
      [0, 1.0, 1.1, 4],
      [3_600, 1.1, 2.0, 1],
    ]);
  });

  test("coarser candles equal the merge of finer ones", () => {
    const fine = candlesOf(trades, 60);
    for (const coarse of candlesOf(trades, 300)) {
      const parts = fine.filter((c) => bucketOf(c.bucket, 300) === coarse.bucket);
      expect(coarse.open).toBe(parts[0]!.open);
      expect(coarse.close).toBe(parts.at(-1)!.close);
      expect(coarse.high).toBe(Math.max(...parts.map((p) => p.high)));
      expect(coarse.low).toBe(Math.min(...parts.map((p) => p.low)));
      expect(coarse.volumeEth).toBe(parts.reduce((a, p) => a + p.volumeEth, 0n));
    }
  });
});

describe("fillCandles (bars())", () => {
  const stored = candlesOf([trade(0, 1.0), trade(130, 2.0)], 60);

  test("quiet buckets carry the last close as flat, zero-volume candles", () => {
    const out = fillCandles(stored, 60, T0, T0 + 300);
    expect(out.map((c) => [c.bucket - T0, c.open, c.close, Number(c.volumeEth)])).toEqual([
      [0, 1, 1, 1],
      [60, 1, 1, 0],
      [120, 1, 2, 1],
      [180, 2, 2, 0],
      [240, 2, 2, 0],
    ]);
  });

  test("no bars before the first trade unless the price before the range is known", () => {
    expect(fillCandles(stored, 60, T0 - 120, T0 + 60).map((c) => c.bucket - T0)).toEqual([0]);
    expect(fillCandles(stored, 60, T0 - 120, T0 + 60, 0.5).map((c) => [c.bucket - T0, c.close])).toEqual([
      [-120, 0.5],
      [-60, 0.5],
      [0, 1],
    ]);
    expect(fillCandles([], 60, T0, T0 + 120)).toEqual([]);
    expect(fillCandles([], 60, T0, T0 + 120, 3).map((c) => c.close)).toEqual([3, 3]);
  });

  test("candles stored before the range seed the carry", () => {
    expect(fillCandles(stored, 60, T0 + 180, T0 + 240).map((c) => [c.bucket - T0, c.open, c.close])).toEqual([[180, 2, 2]]);
  });

  test("refuses an unbounded fill", () => {
    expect(() => fillCandles(stored, 60, T0, T0 + 60 * (MAX_BUCKETS + 2))).toThrow(RangeError);
  });
});

describe("summarize24h", () => {
  const now = T0 + 86_400 + 30;
  const c1m: Candle[] = candlesOf(
    [trade(-120, 9, 100n), trade(0, 10, 1n), trade(31, 12, 2n, "sell"), trade(40_000, 8, 3n), trade(86_420, 11, 4n, "sell")],
    60,
  );

  test("sums volume from now − 24h (to the minute) and measures change from the price then", () => {
    const s = summarize24h(c1m, now, 9);
    // since = bucketOf(T0 + 30, 60) = T0: the trades at 0, 31, 40,000 and 86,420 count; the one at −120 does not.
    expect(s.volumeEth).toBe(10n);
    expect(s.buys).toBe(2);
    expect(s.sells).toBe(2);
    expect(s.open).toBe(9);
    expect(s.close).toBe(11);
    expect(s.high).toBe(12);
    expect(s.low).toBe(8);
    expect(s.change).toBeCloseTo(11 / 9 - 1, 12);
  });

  test("a pool younger than a day opens at its first price; an empty window is all nulls", () => {
    const s = summarize24h(candlesOf([trade(86_000, 5, 7n)], 60), now);
    expect([s.open, s.close, s.volumeEth]).toEqual([5, 5, 7n]);
    expect(summarize24h([], now)).toMatchObject({ volumeEth: 0n, open: null, close: null, change: null });
  });
});
