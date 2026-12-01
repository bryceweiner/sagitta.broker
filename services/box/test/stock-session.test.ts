// A stock row's session (rows.ts, @sagitta/sdk stockSession): an Ondo token follows the US equity calendar (closed from
// Friday 20:00 to Sunday 20:00 Eastern and on market holidays), so its row says weekend, closed or open; xStocks' and
// Backpack's tokens trade around the clock and carry null. The share cards read this word (og/cards.ts priceStatus).
import { describe, expect, test } from "bun:test";
import { stockEntry, type RelayedEntry } from "@sagitta/config/feed-identity";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import type { SagittaMarket } from "@sagitta/indexer";
import type { Address } from "viem";
import { emptyRegistry } from "../src/sagitta/context";
import { marketRow, type MarketNow } from "../src/sagitta/rows";
import { priceStatus } from "../src/og/cards";
import { session, stockHours } from "@sagitta/sdk";

const FEED = "0x00000000000000000000000000000000000f0ed1" as Address;
const market = { kind: 1, source: FEED, address: "0x00000000000000000000000000000000000c0ffe", version: 1, createdAt: 1_790_000_000, symbols: [null, null], names: [null, null], feedClass: 1, feedId: null, coin: null, quote: null, underlying: null } as unknown as SagittaMarket;
const now: MarketNow = {
  status: 0,
  pot: [0n, 0n],
  supply: [0n, 0n],
  escrowShares: [0n, 0n],
  navE36: null,
  live: null,
  epoch: [0, 0],
  token: ["0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000a2"],
  leverage: 100,
  lastTickWad: 0n,
  lastObs: 0,
  lastTime: 0,
  gateOpen: true,
  minRedeem: null,
  execBountyCap: null,
  head: 0n,
  tail: 0n,
  accruedBurn: 0n,
  proofFee: 0n,
  lastLossAt: 0,
  runStart: 0,
  freezeDue: false,
  retireTime: 0,
  via: "fold",
};
const token = (symbol: string) => stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === symbol)!);
/** The row of a market on `entry`'s relayed feed at `nowS`. */
const sessionAt = (entry: RelayedEntry, nowS: number) => {
  const row = marketRow(market, now, { registry: emptyRegistry(), feeds: new Map(), now: nowS, relayed: new Map([[FEED.toLowerCase(), { entry, account: entry.account, decimals: 18, newest: null, scale: 1 }]]) });
  if (row.kind !== "stock") throw new Error(`a ${row.kind} row`);
  return row.session;
};
const est = (d: string, h: number) => Date.parse(`${d}T${String(h).padStart(2, "0")}:00:00-05:00`) / 1000;

describe("a stock row's session", () => {
  test("an Ondo token follows its stock's session; every other issuer's carries null", () => {
    const ondo = token("TSLAon");
    expect(ondo.issuer).toBe("ondo");
    expect(sessionAt(ondo, est("2026-11-24", 12))).toBe("open");
    expect(sessionAt(ondo, est("2026-11-21", 12))).toBe("weekend");
    // Thanksgiving, from 20:00 the evening before
    expect(sessionAt(ondo, est("2026-11-25", 21))).toBe("closed");
    for (const s of ["TSLAx", "TSLA"]) {
      expect(token(s).issuer).not.toBe("ondo");
      expect(sessionAt(token(s), est("2026-11-21", 12))).toBeNull();
    }
  });

  test("the share card says closed exactly when the site does, and reopens when the site's session chip says", () => {
    const ondo = token("TSLAon");
    const rowAt = (nowS: number) => marketRow(market, now, { registry: emptyRegistry(), feeds: new Map(), now: nowS, relayed: new Map([[FEED.toLowerCase(), { entry: ondo, account: ondo.account, decimals: 18, newest: null, scale: 1 }]]) });
    // every hour of a week around Thanksgiving: the card's state is the site's calendar's (lib/hours reads the SDK's)
    for (let t = est("2026-11-20", 12); t < est("2026-11-28", 12); t += 3600) {
      const s = session(stockHours("ondo"), t);
      const card = priceStatus(rowAt(t), t)!;
      expect(card.state, new Date(t * 1000).toISOString()).toBe(s.open ? "live" : "closed");
      if (!s.open) expect(card.reopensAt).toBe(s.next);
    }
    // a Saturday: closed for the weekend, reopening Sunday 20:00 Eastern
    const saturday = priceStatus(rowAt(est("2026-11-21", 12)), est("2026-11-21", 12))!;
    expect(saturday).toMatchObject({ state: "closed", reopensAt: est("2026-11-22", 20) });
    // xStocks' token trades around the clock: always live
    const x = token("TSLAx");
    const xRow = marketRow(market, now, { registry: emptyRegistry(), feeds: new Map(), now: est("2026-11-21", 12), relayed: new Map([[FEED.toLowerCase(), { entry: x, account: x.account, decimals: 18, newest: null, scale: 1 }]]) });
    expect(priceStatus(xRow, est("2026-11-21", 12))).toMatchObject({ state: "live" });
  });
});
