// The market page's layout (owner, 2026-11-07):
// - Inside this market is a folded panel, closed by default, and a deep link into it opens it.
// - The ticket is titled "Take position".
// - Your PnL and the house rules are not on this page; they live on Winners and the board.
// - The market switcher sits above the market bar.
// - It renders at once from the market's row in memory, before its chain read answers (marketShown).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { MarketsResponse } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { toView } from "../data/api";
import type { Address, MarketView } from "../data";
import { revealTarget } from "../lib/url";
import { marketShown, UnderTheHood } from "./MarketPage";

const source = readFileSync(new URL("./MarketPage.tsx", import.meta.url), "utf8");

describe("Inside this market", () => {
  const html = renderToStaticMarkup(
    <UnderTheHood>
      <section id="chores">chores</section>
    </UnderTheHood>,
  );

  test("is a <details> that starts closed", () => {
    const open = /<details([^>]*)>/.exec(html)?.[1] ?? "";
    expect(open).toContain('class="under-hood"');
    expect(open).not.toMatch(/\sopen(=|\s|$)/);
  });

  test("its summary names the panel and what's in it", () => {
    const summary = /<summary[^>]*>([\s\S]*?)<\/summary>/.exec(html)?.[1] ?? "";
    expect(summary).toContain("Inside this market");
    expect(summary.replace(/<[^>]+>/g, "")).toContain("Pots · rules · oracle · upkeep");
  });

  test("keeps its panels in the DOM, so #pots, #rules, #oracle and #chores still resolve", () => {
    expect(html).toContain('id="chores"');
  });

  test("the page passes no `open` prop, so a deep link's opening isn't undone by React", () => {
    expect(source).not.toMatch(/<details[^>]*\sopen[=\s>{]/);
  });
});

describe("a deep link opens every folded panel around its target", () => {
  type Fake = { open?: boolean; parentElement: { closest: (s: string) => Fake | null } | null; closest: (s: string) => Fake | null };
  const outer: Fake = { open: false, parentElement: { closest: () => null }, closest: () => outer };
  const inner: Fake = { open: false, parentElement: { closest: () => outer }, closest: () => inner };
  const target: Fake = { parentElement: null, closest: () => inner };

  test("both <details> open, inner and outer", () => {
    revealTarget(target as unknown as Element);
    expect(inner.open).toBe(true);
    expect(outer.open).toBe(true);
  });

  test("a target outside any <details> is left alone", () => {
    const loose: Fake = { parentElement: null, closest: () => null };
    expect(() => revealTarget(loose as unknown as Element)).not.toThrow();
  });
});

describe("the trading column", () => {
  test("titles the ticket Take position", () => {
    expect(source).toContain('aria-label="Take position"');
    expect(source).toContain('<h2 className="card-h">Take position</h2>');
    expect(source).not.toMatch(/Commit ticket/);
  });

  test("puts the market switcher above the market bar", () => {
    const pills = source.indexOf("<MarketPills ");
    const bar = source.indexOf("<MarketBar v={v}");
    expect(pills).toBeGreaterThan(0);
    expect(bar).toBeGreaterThan(pills);
  });

  test("has no PnL card and no house rules", () => {
    expect(source).not.toMatch(/<PnlCard\b/);
    expect(source).not.toMatch(/<HouseRules\b/);
  });
});

describe("before the market's own read answers", () => {
  const rows = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value).markets;
  const board: MarketView[] = rows.map((m) => toView(m, undefined, 1_793_793_600));
  const [pons, nvda] = board as [MarketView, MarketView];
  const live: MarketView = { ...pons, source: "chain", queue: { ...pons.queue, tickets: 3 } };
  const key = pons.key as Address;
  const idle = { data: undefined, error: null, loading: true };

  test("the board's row stands in at once, with no notice and the queue's counts held back", () => {
    const s = marketShown(key, idle, board, undefined);
    expect(s.v).toBe(pons);
    expect(s.notice).toBe(false);
    expect(s.queueKnown).toBe(false);
  });

  test("the client's memory comes first: a live view as fresh as the poll shows its queue at once", () => {
    const s = marketShown(key, idle, board, () => live);
    expect(s.v).toBe(live);
    expect(s.queueKnown).toBe(true);
  });

  test("the poll's answer wins once it lands; a previous market's answer is never shown for this one", () => {
    expect(marketShown(key, { data: live, error: null, loading: false }, board, undefined)).toEqual({ v: live, notice: false, queueKnown: true });
    expect(marketShown(key, { data: nvda, error: null, loading: true }, board, undefined).v).toBe(pons);
  });

  test("the API's snapshot after the chain didn't answer shows the notice, and its numbers", () => {
    expect(marketShown(key, { data: pons, error: null, loading: false }, board, undefined)).toEqual({ v: pons, notice: true, queueKnown: true });
  });

  test("a read that failed with nothing for this market: the board's row under the notice, never a live view held in memory", () => {
    const failed = { data: undefined, error: "Couldn't reach the API", loading: false };
    expect(marketShown(key, failed, board, () => live)).toEqual({ v: pons, notice: true, queueKnown: true });
    // no board row either: nothing it can vouch for (the page says it couldn't load)
    expect(marketShown(key, failed, undefined, () => live).v).toBeNull();
  });

  test("nothing in memory: nothing to show yet (the page's skeleton)", () => {
    expect(marketShown(key, idle, undefined, () => null).v).toBeNull();
    expect(marketShown(null, idle, board, undefined).v).toBeNull();
  });

  test("the page shows the notice from marketShown, whatever the view's source", () => {
    expect(source).toContain("{live.notice && (");
  });
});
