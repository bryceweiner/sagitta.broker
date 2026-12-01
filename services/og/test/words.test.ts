// Nothing a card or a link preview says carries another line's words: the list the app build's check holds the shell
// and the static pages to (app/scripts/check-build.ts OTHER_WORDS) and packages/copy guards its voice with, less SOL,
// since SOL / USD is a market here, so a card may name it; an amount in SOL never. Over every sample card's printed text
// (its satori tree, before any glyph is outlined), the site card that is also the fallback and the app's own site card,
// the placeholders, and every page's preview. And each says HYPE where it names a currency.
import { describe, expect, test } from "bun:test";
import { MARKET_TEXT_WORDS } from "@sagitta/copy";
import { loadAssets } from "../src/assets";
import type { El } from "../src/el";
import { KOI, KOI_2, SOL, SOL_2, SUNSET, TSLAON, TSLAX, WALLET, EMPTY_WALLET } from "../src/fixtures";
import { DEFAULT_DESC, PAGES, pageMeta } from "../src/meta";
import { NO_POSITIONS_CARD, parseCardQuery, placeholderCard } from "../src/query";
import { element } from "../src/render";
import type { Card } from "../src/types";

/** @sagitta/copy's list for text that names markets: the other lines' words less SOL, and never an amount in SOL. */
const OTHER_CHAIN = MARKET_TEXT_WORDS;

/** Every string a satori tree prints, in order. */
function printed(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(printed);
  if (node && typeof node === "object" && "props" in node) return printed((node as El).props.children);
  return [];
}

const CARDS: Record<string, Card> = {
  "memecoin": { kind: "market", data: KOI },
  "memecoin, sibling": { kind: "market", data: KOI_2 },
  "memecoin, still measuring": { kind: "market", data: { ...KOI, manipulationCostHype: null } },
  "stock token, live": { kind: "market", data: TSLAX },
  "stock token, closed": { kind: "market", data: TSLAON },
  "Chainlink feed": { kind: "market", data: SOL },
  "Chainlink feed, sibling": { kind: "market", data: SOL_2 },
  "sunset": { kind: "market", data: SUNSET },
  "wallet": { kind: "wallet", data: WALLET },
  "wallet, empty": { kind: "wallet", data: EMPTY_WALLET },
  "site (the fallback)": { kind: "site" },
  "no positions": NO_POSITIONS_CARD,
  "/meta": placeholderCard(parseCardQuery({ meta: "1" }))!,
};

describe("the cards print none of the other chain's words", async () => {
  const a = await loadAssets();
  for (const [name, card] of Object.entries(CARDS)) {
    test(name, () => {
      const text = printed(element(card, a)).join(" | ");
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(OTHER_CHAIN);
    });
  }

  test("every amount is HYPE, and the cards that say how they settle say HYPE", () => {
    // micro labels print in capitals: compared in lower case
    const text = (c: Card) => printed(element(c, a)).join(" | ").toLowerCase();
    for (const c of [CARDS.memecoin!, CARDS["stock token, live"]!, CARDS["Chainlink feed"]!]) expect(text(c)).toContain("settles in hype");
    expect(text(CARDS["site (the fallback)"]!)).toContain("settles in hype");
    expect(text(CARDS["site (the fallback)"]!)).toContain("elysium");
    expect(text(CARDS.memecoin!)).toContain("12.35 hype");
    expect(text(CARDS.memecoin!)).toContain("1.73 hype");
    expect(text(CARDS["memecoin, still measuring"]!)).toContain("still measuring");
    expect(text(CARDS.wallet!)).toContain("0.0123 hype to claim");
    // a stock market's side tokens carry the stem of its stock's ticker, beside its token's own symbol
    expect(text(CARDS["stock token, live"]!)).toContain("tslax");
    expect(text(CARDS["stock token, live"]!)).toContain("tslaup · pot · 57%");
    expect(text(CARDS["stock token, closed"]!)).toContain("tsladn · pot · 70%");
  });
});

describe("the previews say none of the other chain's words", () => {
  const ref = "?ref=0x5a9177aB0c1D2e3F405162738495a6B7c8D9e0F1";
  const metas = [
    pageMeta({ url: "/" }),
    pageMeta({ url: `/${ref}` }),
    ...Object.keys(PAGES).map((p) => pageMeta({ url: p })),
    ...[KOI, KOI_2, TSLAX, TSLAON, SOL, SOL_2, SUNSET].map((m) => pageMeta({ url: `/m/${m.key}${ref}`, market: m })),
    pageMeta({ url: `/p/${WALLET.address}` }),
  ];
  test("titles, descriptions and image text", () => {
    for (const m of metas) for (const s of [m.title, m.description, m.imageAlt, m.siteName]) expect(s).not.toMatch(OTHER_CHAIN);
  });

  test("the site's line is the shell's own, and each page that names a currency names HYPE", () => {
    expect(pageMeta({ url: "/" }).description).toBe(DEFAULT_DESC);
    for (const p of ["/trade", "/new", "/me"]) expect(PAGES[p]!.description).toContain("HYPE");
  });
});
