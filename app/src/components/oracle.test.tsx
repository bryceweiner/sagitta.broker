// How a relayed market says what a ticket waits for (fillsAt) and where its next reading stands (ReadingStatus): a stock
// token's first relayed price more than 60 s after the commit, or, while its stock's market is shut, the second after
// the reopening; a copied Chainlink round for a crypto feed; and the status words, from idle to posted.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarketsResponse } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { READING } from "@sagitta/copy";
import { toView } from "../data/api";
import type { MarketView, ReadingView } from "../data/types";
import { fillsAt, flagWords, isStock, ReadingStatus } from "./Oracle";

const T = 1_793_793_600;
const board = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value);
const byKind = (kind: string) => toView(board.markets.find((m) => m.kind === kind)!, undefined, T);
const stock = byKind("stock");
const feed = byKind("feed");

/** `v` with its oracle's fields replaced. */
const withOracle = (v: MarketView, o: object) => ({ ...v, oracle: { ...v.oracle, ...o } }) as MarketView;

/** ReadingStatus's text at `now`, tags out. */
function status(v: MarketView, reading: ReadingView | null, now = T): string {
  return renderToStaticMarkup(<ReadingStatus v={withOracle(v, { reading })} now={now} />)
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

describe("what a ticket committed now waits for", () => {
  test("a stock token: the first relayed price more than 60 s on; while its stock's market is shut, the second after the reopening", () => {
    expect(stock.oracle.kind).toBe("stock");
    expect(fillsAt(stock)).toBe("the first relayed price taken more than 60 s after the commit");
    expect(fillsAt(withOracle(stock, { session: "open" }))).toBe("the first relayed price taken more than 60 s after the commit");
    for (const session of ["closed", "weekend"]) expect(fillsAt(withOracle(stock, { session }))).toBe("the second relayed price after the stock's market reopens");
  });

  test("a crypto feed's market: a relayed copy of its Chainlink round, around the clock; a feed read directly keeps its own words", () => {
    expect(fillsAt(withOracle(feed, { badge: "relayed", hours: "24/7" }))).toBe("the first relayed round observed more than 60 s after the commit");
    expect(fillsAt(withOracle(feed, { badge: "chainlink", hours: "24/7" }))).toBe("the first Chainlink round more than 60 s after the commit");
  });
});

describe("where the next reading stands", () => {
  test("idle with nothing waiting; running before its moment; waiting after it; posted once a round reaches it", () => {
    const at = (nextTarget: number | null, posted = false): ReadingView => ({ nextTarget, posted, newest: T - 40, round: 8_342 });
    expect(status(stock, at(null))).toContain(READING.idle);
    expect(status(stock, at(T + 30))).toContain(READING.running);
    expect(status(stock, at(T - 30))).toContain(READING.waiting);
    expect(status(stock, at(T - 30, true))).toContain(READING.posted);
    // the newest round, by number, and the ledger behind its button
    const s = status(stock, at(T + 30));
    expect(s).toContain("round 8,342");
    expect(s).toContain(READING.nextTarget);
    expect(s).toContain(READING.ledger);
    // no target, no target line
    expect(status(stock, at(null))).not.toContain(READING.nextTarget);
  });

  test("a market without a reading status shows none", () => {
    expect(renderToStaticMarkup(<ReadingStatus v={withOracle(stock, { reading: null })} now={T} />)).toBe("");
  });
});

describe("the readings ledger's flags, by the feed's path", () => {
  test("STEP is a corporate action on a stock token, and a copy's own move on a Chainlink feed; CLOSURE after a closure", () => {
    // the ledger reads its market's path from the market itself: a stock token's feed, or a copied Chainlink feed
    expect([isStock(stock.oracle), isStock(feed.oracle)]).toEqual([true, false]);
    expect(flagWords(0, "stock")).toEqual([]);
    expect(flagWords(1, "stock")).toEqual(["after a closure"]);
    expect(flagWords(2, "stock")).toEqual(["across a corporate action"]);
    expect(flagWords(3, "stock")).toEqual(["after a closure", "across a corporate action"]);
    // the signer flags a copy STEP whenever no round it left out moved the price: routine, never a corporate action
    expect(flagWords(2, "chainlink")).toEqual(["a step: its own move"]);
    expect(flagWords(0, "chainlink")).toEqual([]);
  });
});
