import { describe, expect, test } from "bun:test";
import { houseStage, houseTokenOfRecord, PONS, SAGITTA, type HouseToken } from "@sagitta/config";
import { DEPLOYMENT, HOUSE, HOUSE_COIN, houseCoin, houseOf, pickHouseMarket } from "../config";
import type { MarketView } from "../data/types";
import { lev, parseAmount, price } from "./format";
import { closureLabel, isOpen, isRegularHours, session } from "./hours";
import { houseTokenMarket, isHouse, isHouseMarket, isHouseOf, sortMarkets } from "./order";
import { fundingRamp, keepWad, lossPayment, mintSplit, participate, applyMove as sdkApplyMove, settleMint } from "@sagitta/sdk";
import { applyMove, bookAfterPending, MAX_QUOTE, mintQuote, payShare, redeemQuote, v4Consts, whatIf } from "./quote";

const ts = (iso: string) => Date.parse(iso) / 1000;

describe("market hours", () => {
  test("24/5 feeds close Friday 20:00 and reopen Sunday 20:00 New York time", () => {
    // November 2026 is EST, UTC-5
    expect(isOpen("24/5", ts("2026-11-07T00:59:00Z"))).toBe(true);
    expect(isOpen("24/5", ts("2026-11-07T01:00:00Z"))).toBe(false);
    expect(isOpen("24/5", ts("2026-11-09T00:59:00Z"))).toBe(false);
    expect(isOpen("24/5", ts("2026-11-09T01:00:00Z"))).toBe(true);
    expect(session("24/5", ts("2026-11-07T17:00:00Z"))).toEqual({ open: false, next: ts("2026-11-09T01:00:00Z"), why: "weekend", holiday: null });
  });
  test("matches the silence measured on chain: NVDA's Friday 16:02 print to Sunday's 20:00 reopening, 53 h", () => {
    // chainlink-facts 2026-11-04: Fri Oct 30 20:02 UTC (EDT) to Mon Nov 2 01:00 UTC (EST)
    expect(isOpen("24/5", ts("2026-10-30T20:02:00Z"))).toBe(true);
    expect(isRegularHours(ts("2026-10-30T20:02:00Z"))).toBe(false);
    expect(isOpen("24/5", ts("2026-11-02T00:59:00Z"))).toBe(false);
    expect(isOpen("24/5", ts("2026-11-02T01:00:00Z"))).toBe(true);
    expect((ts("2026-11-02T01:00:00Z") - ts("2026-10-30T20:02:00Z")) / 3600).toBeCloseTo(53, 0);
  });
  test("follows daylight saving: July is EDT, UTC-4", () => {
    expect(isOpen("24/5", ts("2026-07-10T23:59:00Z"))).toBe(true);
    expect(isOpen("24/5", ts("2026-07-11T00:00:00Z"))).toBe(false);
  });
  test("closes for US market holidays, alone or with a weekend", () => {
    // Thanksgiving: Wednesday 20:00 to Thursday 20:00
    const thx = session("24/5", ts("2026-11-26T17:00:00Z"));
    expect(thx).toEqual({ open: false, next: ts("2026-11-27T01:00:00Z"), why: "holiday", holiday: "Thanksgiving" });
    expect(closureLabel(thx)).toBe("Thanksgiving");
    expect(isOpen("24/5", ts("2026-11-26T00:59:00Z"))).toBe(true);
    expect(isOpen("24/5", ts("2026-11-26T01:00:00Z"))).toBe(false);
    // Labor Day: Friday 20:00 to Monday 20:00, 72 h
    const labor = session("24/5", ts("2026-09-05T16:00:00Z"));
    expect(labor).toEqual({ open: false, next: ts("2026-09-08T00:00:00Z"), why: "weekend", holiday: "Labor Day" });
    expect(closureLabel(labor)).toBe("the weekend and Labor Day");
  });
  test("24/7 feeds never close", () => {
    expect(session("24/7", ts("2026-11-07T17:00:00Z"))).toEqual({ open: true, next: null, why: null, holiday: null });
  });
});

describe("format", () => {
  test("prices keep six digits and count tiny zeros in subscript", () => {
    expect(price(4.2e-6)).toBe("0.0₅42000");
    expect(price(207.31)).toBe("207.31");
    expect(price(96_400)).toBe("96,400");
  });
  test("leverage past 10,000× is the empty other pot", () => {
    expect(lev(129.4)).toBe("129×");
    expect(lev(Infinity)).toBe(">10,000×");
    expect(lev(25_000)).toBe(">10,000×");
    expect(lev(NaN)).toBe("—");
  });
  test("amounts parse to wei or not at all", () => {
    expect(parseAmount("0.05")).toBe(5n * 10n ** 16n);
    expect(parseAmount("1,000.5")).toBe(10005n * 10n ** 17n);
    expect(parseAmount("abc")).toBeNull();
    expect(parseAmount("0.0000000000000000001")).toBeNull();
    expect(parseAmount(".")).toBeNull();
  });
});

const hype = (x: number) => (BigInt(Math.round(x * 1e6)) * 10n ** 12n).toString();
function market(up: number, down: number, pending: MarketView["pending"] = null): MarketView {
  const side = (pot: number, sym: string) => ({ symbol: sym, name: sym, token: "0x1000000000000000000000000000000000000000" as const, pot: hype(pot), supply: hype(pot * 1000), nav: 0.001, leverage: 100, live: true });
  return {
    key: "0x0000000000000000000000000000000000000001",
    version: 1,
    ticker: "TEST",
    symbol: "TEST",
    name: "Test",
    asset: null,
    kind: "pool",
    category: "memecoin",
    status: "active",
    leverage: 100,
    createdAt: 0,
    side: [side(up, "TESTUP"), side(down, "TESTDN")],
    oracle: {
      kind: "feed",
      venue: "chainlink",
      feed: "0x0000000000000000000000000000000000000002",
      pair: "TEST / USD",
      quote: "USD",
      account: null,
      hours: "24/7",
      heartbeatS: 3600,
      deviationBps: 10,
      roundId: "1",
      updatedAt: 0,
      multiplier: null,
      session: { open: true, next: null, why: null, holiday: null },
      gapNext: false,
      badge: "relayed",
      reading: null,
      series: [],
      price: 1,
      applied: 1,
      appliedAt: 0,
      readingAt: 0,
      appliedReadingAt: 0,
    },
    pending,
    queue: { tickets: 0, matured: 0, escrow: "0", readingReady: false },
  };
}

describe("ticket math", () => {
  test("a 1% move at 100× moves 63% of the losing pot (keeps 0.36971)", () => {
    expect(payShare(0.01)).toBeCloseTo(1 - 0.36971, 4);
  });
  test("the pending reading is applied before a commit is priced", () => {
    const v = market(10, 10, { payer: 1, amount: hype(2), keep: 0.8 });
    const b = bookAfterPending(v);
    expect(b.pots).toEqual([BigInt(hype(12)), BigInt(hype(8))]);
  });
  test("a mint pays 4% and its shares redeem for less than the gross on a flat reading", () => {
    const v = market(10, 10);
    const q = mintQuote(v, 0, 10n ** 17n, false)!;
    expect(q.fee).toBe(4n * 10n ** 15n);
    const flat = whatIf(q, 0, 0);
    expect(flat < 10n ** 17n).toBe(true);
    expect(whatIf(q, 0, 0.01) > flat).toBe(true);
    expect(whatIf(q, 0, -0.01) < flat).toBe(true);
  });
  test("a winning move grows the winner's pot by what the loser pays", () => {
    const v = market(5, 5);
    const b = applyMove(bookAfterPending(v), 0.01);
    expect(b.pots[0] + b.pots[1]).toBe(BigInt(hype(10)));
    expect(b.pots[0] > BigInt(hype(8))).toBe(true);
    expect(redeemQuote(b, 0, BigInt(hype(5000)))!.payout <= b.pots[0]).toBe(true);
  });
  test("a move pays nothing while either side is dead (D-36)", () => {
    const b = bookAfterPending(market(5, 5));
    b.supply[1] = 10n ** 12n - 1n; // DOWN below MIN_LIVE_SUPPLY
    expect(applyMove(b, 0.01).pots).toEqual(b.pots);
    expect(applyMove(b, -0.01).pots).toEqual(b.pots);
  });
  // V4-21 on the market's own constants (core.md §12: V = A = DUST = 1e9, MIN_LIVE_SUPPLY = 1e12)
  const K12 = { virtualShares: "1000000000", virtualAssets: "1000000000", dust: "1000000000", minLiveSupply: "1000000000000" };
  const terms = { oracle: "0x0000000000000000000000000000000000000003" as const, poolId: null, hooks: null, proofFee: "0", freezeDue: false, lossRun: null };
  const v4 = (up: number, down: number, consts?: typeof K12): MarketView => ({ ...market(up, down), v4: terms, ...(consts ? { consts } : {}) });
  test("a V4 market's move below the threshold pays at the smaller side's participation, on its own constants", () => {
    const b = bookAfterPending(v4(5, 5, K12));
    expect(b.v4).toEqual(v4Consts({ consts: K12 }));
    b.supply = [10n ** 21n, 4n * 10n ** 11n]; // DOWN at 0.4 MIN_LIVE_SUPPLY
    const paid = applyMove(b, 0.01).pots[0] - b.pots[0];
    const du = BigInt(Math.round((Math.log(1.01) / Math.log(1.0001)) * 1e6)) * 10n ** 12n; // the app's tick rounding
    const sdk = sdkApplyMove({ pot: b.pots, supply: b.supply }, { leverage: 100n, ...b.v4!, continuous: true }, du);
    expect(paid).toBe(sdk.paid);
    expect(paid).toBe(participate(lossPayment(b.pots[1], keepWad(100n, du), 10n ** 9n), 4n * 10n ** 11n, 10n ** 9n, 10n ** 12n));
    const pool = bookAfterPending(market(5, 5));
    pool.supply = [10n ** 21n, 4n * 10n ** 11n];
    expect(applyMove(pool, 0.01).pots).toEqual(pool.pots); // Pool: below its threshold, nothing (D-36)
  });
  test("a V4 market's mint quote is the SDK's continuous settlement on the market's constants", () => {
    const v = v4(10, 10, K12);
    const b = bookAfterPending(v);
    const q = mintQuote(v, 0, 10n ** 17n, false)!;
    const m = settleMint(10n ** 17n, { ownPot: b.pots[0], otherPot: b.pots[1], ownSupply: b.supply[0], otherSupply: b.supply[1] }, false, v4Consts(v), true);
    expect([q.shares, q.fee, q.net]).toEqual([m.shares, m.split.fee, m.split.net]);
    expect(q.after.v4).toEqual(v4Consts(v));
    // without a chain read, core.md §12's constants (the SDK's PLACEHOLDER_PARAMS)
    expect(v4Consts({})).toEqual(v4Consts({ consts: K12 }));
    expect(mintQuote(v4(10, 10), 0, 10n ** 17n, false)!.shares).toBe(q.shares);
  });
  test("V4-22: a V4 mint near even pots moves the other pot by the funding ramp's share, a Pool one by the switch's", () => {
    const v = v4(10, 10, K12);
    const b = bookAfterPending(v);
    const q = mintQuote(v, 0, 10n ** 18n, false)!;
    const s = mintSplit(10n ** 18n, b.pots[0], 0n, false, false); // no funding share: all of the pots' cut in toOwn
    const ramp = fundingRamp(s.toOwn, b.pots[0] + s.net + s.toOwn, b.pots[1]); // UP ends at 1.0984 times DOWN
    expect(q.after.pots[1] - b.pots[1]).toBe(ramp); // both sides far above MIN_LIVE_SUPPLY: participation 1
    expect(q.after.pots[0] - b.pots[0]).toBe(s.net + s.toOwn - ramp);
    expect(ramp < (s.toOwn * 9n) / 10n).toBe(true);
    const pool = mintQuote(market(10, 10), 0, 10n ** 18n, false)!;
    expect(pool.after.pots[1] - b.pots[1]).toBe((s.toOwn * 9n) / 10n);
  });
  test("a Pool or Feed market's estimates use its own constants: a small market still takes moves", () => {
    // pots 0.30 and 0.20 HYPE at the launch NAV (supply = pot at V = A = 1e9), far below the old 1e18-unit threshold
    const small = market(0.3, 0.2);
    small.side[0].supply = hype(0.3);
    small.side[1].supply = hype(0.2);
    const k = v4Consts({});
    expect(bookAfterPending(small).k).toEqual(k);
    const q = mintQuote(small, 0, 5n * 10n ** 16n, false)!;
    const down = whatIf(q, 0, -0.01);
    // the chain takes about 63% of the UP pot on a 1% fall, so the fresh ticket keeps well under half its gross
    expect(down < 2n * 10n ** 16n).toBe(true);
    expect(whatIf(q, 0, 0.01) > whatIf(q, 0, 0)).toBe(true);
    // the market's own constants win over the fallback
    const other = { ...small, consts: { virtualShares: "7", virtualAssets: "7", dust: "1", minLiveSupply: "1" } };
    expect(bookAfterPending(other).k.virtualShares).toBe(7n);
  });
  test("an absurd amount gets no quote instead of a crash", () => {
    const v = market(10, 10);
    const huge = 10n ** 80n - 1n; // eighty nines of wei, past uint256
    expect(mintQuote(v, 0, huge, false)).toBeNull();
    expect(mintQuote(v, 0, MAX_QUOTE + 1n, false)).toBeNull();
    expect(redeemQuote(bookAfterPending(v), 0, huge)).toBeNull();
    expect(mintQuote(v, 0, MAX_QUOTE, false)).not.toBeNull();
  });
});

describe("the house market", () => {
  const CA = "0x5a61770000000000000000000000000000000001" as const;
  const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
  const SWITCHED_ON: HouseToken = { token: CA, symbol: "SAGITTA", stack: "A", poolId: `0x${"ab".repeat(32)}`, oracle: A(2), burnPrice: A(3), burner: A(4), market: A(5), maxSpend: "6000000000000000" };

  test("follows the deployment record's burn block: $SAGITTA's address once the launch deploy names it, never a house market", () => {
    // the production build (these tests run against network.ts): the 99901 record reaches the site
    expect(HOUSE.address).toBe(houseTokenOfRecord(DEPLOYMENT).token);
    expect(HOUSE.address).toBe(DEPLOYMENT?.burn?.token ?? null);
    expect(HOUSE.listed).toBe(false);
    expect(HOUSE_COIN).toBeNull();
    // the Robinhood Chain line's sagitta.json is not what the site reads here (it stays empty on this line)
    expect(SAGITTA.token).toBeNull();
  });

  test("the record's burn block gives the token alone, once the record is deployed; none on a pending record or a vault set up with no token", () => {
    const burn = { token: CA, poolId: `0x${"ab".repeat(32)}` as const, oracle: A(2), priceSource: A(3), burner: A(4), skimBps: 300, maxSpend: "50000000000000000" };
    const h = houseOf(houseTokenOfRecord({ status: "deployed", burn }), "production");
    expect(h).toEqual({ symbol: "SAGITTA", address: CA, listed: false, market: null });
    expect(houseStage(houseTokenOfRecord({ status: "deployed", burn }))).toBe("token");
    expect(houseTokenOfRecord({ status: "pending", burn }).token).toBeNull();
    expect(houseTokenOfRecord({ status: "deployed", burn: null }).token).toBeNull();
    expect(houseTokenOfRecord(null).token).toBeNull();
    // the staging build never names it, whatever its record says
    expect(houseOf(houseTokenOfRecord({ status: "deployed", burn }), "staging").address).toBeNull();
  });

  test("before launch day: no address and no house market (no other line's coin stands in)", () => {
    const h = houseOf({ token: null }, "production");
    expect(h).toEqual({ symbol: "SAGITTA", address: null, listed: false, market: null });
    expect(houseCoin(h)).toBeNull();
  });

  test("from the launch deploy on Elysium (the token alone, on its Montra pool): $SAGITTA's address for the coin strip, and no house market", () => {
    const h = houseOf({ token: CA }, "production");
    expect(h).toEqual({ symbol: "SAGITTA", address: CA, listed: false, market: null });
    expect(houseCoin(h)).toBeNull();
  });

  test("switched on (its market listed): $SAGITTA is the house market", () => {
    const h = houseOf(SWITCHED_ON, "production");
    expect(h).toEqual({ symbol: "SAGITTA", address: CA, listed: true, market: A(5) });
    expect(houseCoin(h)).toBe(CA);
    // without the market in the record (an earlier lister's), still switched on: the board finds it by the coin
    const { market: _m, ...unlisted } = SWITCHED_ON;
    expect(houseOf(unlisted, "production")).toEqual({ symbol: "SAGITTA", address: CA, listed: true, market: null });
  });

  test("the staging build never has one: $SAGITTA does not exist on the testnet", () => {
    expect(houseOf(SWITCHED_ON, "staging")).toEqual({ symbol: "SAGITTA", address: null, listed: false, market: null });
    expect(houseCoin(houseOf(SWITCHED_ON, "staging"))).toBeNull();
  });

  test("the coin strip's market is $SAGITTA's own once listed, never PONS's", () => {
    const pons = { asset: PONS.token, key: A(0xa1) } as Pick<MarketView, "asset" | "key">;
    const own = { asset: (HOUSE.address ?? CA) as MarketView["asset"], key: A(0xb1) } as Pick<MarketView, "asset" | "key">;
    expect(houseTokenMarket([pons])).toBeNull();
    // before the switch-on's record, even a $SAGITTA market someone else listed does not back it
    expect(houseTokenMarket([pons, own])).toBe(HOUSE.listed ? own : null);
    expect(houseTokenMarket(undefined)).toBeNull();
  });

  test("once the record names the switch-on's market, that market is the house market: never a copycat listed first", () => {
    // a market someone else listed on the real coin before the switch-on, then the switch-on's own (sagitta.json's market)
    const copycat = { asset: CA, key: A(0xc0) } as Pick<MarketView, "asset" | "key">;
    const official = { asset: CA, key: A(5) } as Pick<MarketView, "asset" | "key">;
    const pons = { asset: PONS.token, key: A(0xa1) } as Pick<MarketView, "asset" | "key">;
    const on = houseOf(SWITCHED_ON, "production");
    expect(houseTokenMarket([pons, copycat, official], on)).toBe(official);
    expect(isHouseMarket(official, on)).toBe(true);
    expect(isHouseMarket(copycat, on)).toBe(false);
    // the recorded market not on this board yet: none, never the copycat in its place
    expect(houseTokenMarket([pons, copycat], on)).toBeNull();
    // only a record that names no market falls back to the coin's markets
    const { market: _m, ...unlisted } = SWITCHED_ON;
    expect(houseTokenMarket([pons, copycat, official], houseOf(unlisted, "production"))).toBe(copycat);
    expect(pickHouseMarket([copycat, official], (v) => v.key, { market: A(5).toUpperCase().replace("0X", "0x") as typeof CA }, () => copycat)).toBe(official);
  });

  test("is matched by its coin's address, never its ticker; with no house market (Elysium) nothing is pinned", () => {
    // a house as a switched-on record names it: its coin's market leads, a copycat named alike does not
    const on = houseOf(SWITCHED_ON, "production");
    const real = { ...market(1, 1), key: "0x00000000000000000000000000000000000000c1", ticker: "SAGITTA", asset: CA } as MarketView;
    const copy = { ...market(50, 50), key: "0x00000000000000000000000000000000000000c2", ticker: "SAGITTA", asset: "0x00000000000000000000000000000000000000d1" } as MarketView;
    expect(isHouseOf(on)(real)).toBe(true);
    expect(isHouseOf(on)({ asset: CA.toLowerCase() as MarketView["asset"] })).toBe(true);
    expect(isHouseOf(on)(copy)).toBe(false);
    // this build's house: none on Elysium, where no market lists on $SAGITTA, so no market is the house's
    if (HOUSE_COIN === null) {
      expect(isHouse(real)).toBe(false);
      expect(isHouse({ asset: null })).toBe(false);
      // the copycat's bigger pots lead, as any market's would: nothing is pinned above the sort
      expect(sortMarkets([copy, real], null, "volume").rows.map((v) => v.key)).toEqual([copy.key, real.key]);
    }
  });
});
