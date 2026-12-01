// The launch list (scripts/launch-feeds.ts): the 13 Chainlink feeds and the stock tokens that pass the listing floor,
// most liquid first, up to the deploy's cap, each row the entry feed identity fixes, in the shape the deploy reads
// (Deploy.s.sol ELYSIUM_LAUNCH_FEEDS).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELYSIUM_LAUNCH } from "@sagitta/config/elysium";
import { chainlinkEntry, entryOfSource, STEM, stockEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { launchList, launchStockRoom, writeLaunchList } from "../scripts/launch-feeds";
import type { FloorCheck } from "../src/listings/chores";

const pick = (symbols: string[]) => symbols.map((s) => SOL_STOCK_TOKENS.find((t) => t.symbol === s)!);
const check = (liquidity: number, fresh = true): FloorCheck => ({ fresh, liquid: liquidity >= 10_000, blockId: 470_000_000n, liquidity });

describe("the launch list", () => {
  const tokens = pick(["TSLAx", "AAPLx", "NVDAon", "BRK.Bx", "AAPL"]);
  const floor = new Map<string, FloorCheck>([
    [tokens[0]!.mint, check(900_000)],
    [tokens[1]!.mint, check(2_000_000)],
    [tokens[2]!.mint, check(50_000, false)], // stale: left out
    [tokens[3]!.mint, check(12_000)],
    [tokens[4]!.mint, check(9_999)], // thin: left out
  ]);

  test("the 13 feeds, then the stock tokens that pass the floor, most liquid first", () => {
    const list = launchList(SOL_CHAINLINK_FEEDS, tokens, floor);
    expect(list.slice(0, 13)).toEqual(SOL_CHAINLINK_FEEDS.map((f) => ({ symbol: f.key, source: chainlinkEntry(f).source, feedClass: "Crypto", decimals: f.decimals, description: f.name })));
    expect(list.slice(13).map((r) => r.description)).toEqual(["AAPLx / USD", "TSLAx / USD", "BRK.Bx / USD"]);
    expect(list.slice(13)).toEqual([tokens[1]!, tokens[0]!, tokens[3]!].map((t) => ({ symbol: stockEntry(t).stem, source: stockEntry(t).source, feedClass: "Equity24x5", decimals: 18, description: `${t.symbol} / USD` })));
    // every row is a listed source with a valid stem, as the deploy's _parseLaunchFeeds and feed identity require
    for (const r of list) {
      expect(r.symbol).toMatch(STEM);
      expect(entryOfSource(r.source)).not.toBeNull();
    }
    expect(launchList(SOL_CHAINLINK_FEEDS, tokens, floor, 1).map((r) => r.symbol).slice(13)).toEqual(["AAPL"]);
    expect(launchList(SOL_CHAINLINK_FEEDS, tokens, new Map())).toHaveLength(13);
  });

  test("the list stops at the deploy's cap (one bootstrap transaction carries it): the most liquid stock tokens fill the room beside the 13 feeds", () => {
    expect(ELYSIUM_LAUNCH.maxFeeds).toBe(200);
    const room = launchStockRoom(SOL_CHAINLINK_FEEDS);
    expect(room).toBe(ELYSIUM_LAUNCH.maxFeeds - SOL_CHAINLINK_FEEDS.length);
    // every stock token of the list passes, the most liquid first: the list is exactly the cap
    const all = new Map<string, FloorCheck>(SOL_STOCK_TOKENS.map((t, i) => [t.mint, check(10_000 + i)]));
    const list = launchList(SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, all);
    expect(list).toHaveLength(ELYSIUM_LAUNCH.maxFeeds);
    const kept = SOL_STOCK_TOKENS.slice(-room).reverse();
    expect(list.slice(13).map((r) => r.source)).toEqual(kept.map((t) => stockEntry(t).source));
    // fewer on request; never more than the room
    expect(launchList(SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, all, 5)).toHaveLength(18);
    expect(() => launchList(SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, all, room + 1)).toThrow(/at most 187 stock tokens fit beside the 13 feeds/);
  });

  test("tokens of different issuers on one ticker both list, under the one stem, each by its own source", () => {
    // xStocks' TSLAx, Ondo's TSLAon and Backpack's TSLA all pass the floor: three rows with the stem TSLA (shared decision 3)
    const tsla = pick(["TSLAx", "TSLAon", "TSLA"]);
    const all = new Map<string, FloorCheck>(tsla.map((t, i) => [t.mint, check(100_000 * (i + 1))]));
    const rows = launchList(SOL_CHAINLINK_FEEDS, tsla, all).slice(13);
    expect(rows.map((r) => [r.symbol, r.description])).toEqual([
      ["TSLA", "TSLA / USD"],
      ["TSLA", "TSLAon / USD"],
      ["TSLA", "TSLAx / USD"],
    ]);
    // a stem may repeat; a source may not
    expect(new Set(rows.map((r) => r.source)).size).toBe(3);
    expect(rows.map((r) => entryOfSource(r.source)!.symbol)).toEqual(["TSLA", "TSLAon", "TSLAx"]);
  });

  test("the list is written where the runbooks put it, its chain's directory made first (no checkout holds it before a deploy)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sagitta-launch-feeds-"));
    try {
      const out = join(dir, "contracts", "deployments", "99901", "launch-feeds.json");
      const list = launchList(SOL_CHAINLINK_FEEDS, tokens, floor);
      writeLaunchList(out, list);
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(JSON.parse(JSON.stringify(list)));
      // again over the same file: written in place
      writeLaunchList(out, list.slice(0, 13));
      expect(JSON.parse(readFileSync(out, "utf8"))).toHaveLength(13);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
