import { describe, expect, test } from "bun:test";
import { FeedResponse, WinnersResponse, type FeedEvent, type Win } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { HYPE, enqueue, eventKey, feedToast, unseen, winKey, winToast } from "./hype";

// the API's own fixtures, parsed through its schemas, are the input
const feed = FeedResponse.parse(EXAMPLES.getFeed!.response!.global!.value).events;
const wins = WinnersResponse.parse(EXAMPLES.getWinners!.response!.winners!.value).wins;
// docs/params-elysium.md's reference price, USD per HYPE (the fixtures' trades are sized on the HYPE scale)
const HYPE_USD = 63.99;
const usdOfWei = (wei: string) => (Number(BigInt(wei)) / 1e18) * HYPE_USD;
const ctx = { usdOfWei };
const byKind = (kind: FeedEvent["kind"]) => feed.find((e) => e.kind === kind)!;

describe("feed toasts", () => {
  test("a buy", () => {
    const e = byKind("buy");
    expect(feedToast(e, ctx)).toEqual({ s: "ok", tone: "up", big: "Bought UP · $TSLA", title: `${e.actor.slice(0, 6)}…${e.actor.slice(-4)} · $6.40`, sig: e.sig });
  });
  test("a cash-out", () => {
    const t = feedToast(byKind("sell"), ctx)!;
    expect(t.big).toBe("Cashed out DOWN · $BTC");
    expect(t.tone).toBe("down");
    expect(t.body).toBeUndefined();
  });
  test("a stock's ticker reads plain once the app knows the market is a stock; a coin keeps its $", () => {
    const buy = byKind("buy");
    const isStock = (m: string) => m.toLowerCase() === buy.market.toLowerCase();
    expect(feedToast(buy, { ...ctx, isStock })!.big).toBe("Bought UP · TSLA");
    expect(feedToast(byKind("sell"), { ...ctx, isStock })!.big).toBe("Cashed out DOWN · $BTC");
    const stockWin = { ...wins[0]!, category: "stock" as const };
    expect(winToast(stockWin, {})!.big).not.toContain("$");
  });
  test("a new market, whatever its size", () => {
    const t = feedToast(byKind("listed"), ctx)!;
    expect(t).toMatchObject({ tone: "signal", big: "New market · $NVDA", body: "the first commit on the empty side earns the biggest multiple" });
    expect(t.title.endsWith("listed it")).toBe(true);
  });
  test("skips your own moves, whatever the address case", () => {
    const e = byKind("buy");
    expect(feedToast(e, { ...ctx, me: e.actor.toUpperCase().replace("0X", "0x") })).toBeNull();
  });
  test("skips dust, unknown prices and kinds that moved no one's money", () => {
    const e = byKind("buy");
    expect(feedToast({ ...e, quote: "1000000000000000" }, ctx)).toBeNull(); // $0.06
    expect(feedToast(e, { usdOfWei: () => null })).toBeNull();
    for (const kind of ["commit", "rebalance", "refund", "claim", "donate", "reanchor", "burn"] as const) expect(feedToast({ ...e, kind }, ctx), kind).toBeNull();
  });
  test(`under $${HYPE.minUsd} stays quiet; at it, toasts`, () => {
    const at = BigInt(Math.ceil((HYPE.minUsd / HYPE_USD) * 1e18)).toString();
    expect(feedToast({ ...byKind("buy"), quote: at }, ctx)).not.toBeNull();
  });
});

describe("win toasts", () => {
  const exit = wins.find((w) => w.kind === "exit")!;
  test("a multiplier with a real cost basis", () => {
    expect(winToast(exit, {})).toEqual({
      s: "ok",
      tone: "down",
      big: "2.3× on TSLA",
      title: `${exit.wallet.slice(0, 6)}…${exit.wallet.slice(-4)} DOWN · +0.1333 HYPE in 30.8h`,
      sig: exit.sig,
      ttl: HYPE.winTtlMs,
    });
  });
  test("ten and up: rounded, and a bullseye", () => {
    const t = winToast({ ...exit, ret: 13.4 }, {})!;
    expect(t.big).toBe("14× on TSLA");
    expect(t.body).toBe("Bullseye.");
  });
  test("no cost basis (tokens sent in): lead with the HYPE, no bullseye", () => {
    const t = winToast({ ...exit, cost_hype: 0.00001, ret: 99 }, {})!;
    expect(t.big).toBe("+0.1333 HYPE on TSLA");
    // the floor is on the HYPE scale: under the smallest real cost basis (0.048 HYPE), above dust
    expect(HYPE.costFloorHype).toBeLessThan(0.048);
    expect(winToast({ ...exit, cost_hype: 0.048 }, {})!.big).toMatch(/× on TSLA$/);
    expect(t.body).toBeUndefined();
  });
  test("skips your own", () => {
    expect(winToast(exit, { me: exit.wallet.toLowerCase() })).toBeNull();
  });
});

describe("pacing and dedupe", () => {
  test("nothing toasts on first load, then only what is new, in order", () => {
    const oldestFirst = [...feed].reverse();
    const first = unseen(null, oldestFirst, eventKey);
    expect(first.fresh).toEqual([]);
    expect(first.seen.size).toBe(feed.length);
    const next: FeedEvent = { ...feed[0]!, sig: `0x${"9".repeat(64)}`, log_index: 0 };
    const second = unseen(first.seen, [...oldestFirst, next], eventKey);
    expect(second.fresh).toEqual([next]);
    expect(unseen(second.seen, [...oldestFirst, next], eventKey).fresh).toEqual([]);
  });
  test("the seen-set stays bounded, keeps the window, and a stale cached window does not toast twice", () => {
    const ev = (i: number): FeedEvent => ({ ...feed[0]!, sig: `0x${i.toString(16).padStart(64, "0")}`, log_index: 0 });
    const window = (end: number) => Array.from({ length: 15 }, (_, j) => ev(end - 14 + j)); // the global feed's newest 15, oldest first
    let seen = unseen(null, window(14), eventKey).seen;
    const stale = window(400); // what a cache might still hand out later
    for (let end = 15; end <= 2_000; end++) {
      const out = unseen(seen, window(end), eventKey);
      expect(out.fresh.length).toBe(1);
      seen = out.seen;
      if (end === 400 + 100) expect(unseen(seen, stale, eventKey).fresh).toEqual([]);
    }
    expect(seen.size).toBe(HYPE.maxSeen);
    for (const e of window(2_000)) expect(seen.has(eventKey(e))).toBe(true);
    // a window wider than max is kept whole
    expect(unseen(seen, window(2_000), eventKey, 4).seen.size).toBe(15);
  });
  test("two events in one transaction are two toasts", () => {
    const sameTx = feed.filter((e) => e.sig === feed[0]!.sig);
    expect(sameTx.length).toBe(2);
    expect(new Set(sameTx.map(eventKey)).size).toBe(2);
    const w: Win[] = [wins[0]!, { ...wins[0]!, log_index: wins[0]!.log_index + 1, wallet: "0x00000000000000000000000000000000000000b0" }];
    expect(new Set(w.map(winKey)).size).toBe(2);
  });
  test("the queue keeps the newest four", () => {
    let q: number[] = [];
    for (let i = 1; i <= 6; i++) q = enqueue(q, i);
    expect(q).toEqual([3, 4, 5, 6]);
    expect(HYPE.gapMs).toBe(2200);
  });
});
