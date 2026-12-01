// Renders the sample cards (src/fixtures.ts) to PNG for a look.
//   bun scripts/preview.ts          the three committed previews, into previews/
//   bun scripts/preview.ts --all    every sample card, PNG and composed SVG, into previews/all/ (gitignored)
// test/render.test.ts fails while a committed preview is stale, so rerun this after changing a card.
import { mkdirSync } from "node:fs";
import { EMPTY_WALLET, KOI, SOL, SUNSET, TSLAON, TSLAX, WALLET } from "../src/fixtures";
import { cardSvg, rasterize } from "../src/render";
import type { Card } from "../src/types";

export const PREVIEW_DIR = `${import.meta.dir}/../previews`;

/** Committed to the repo, so a reviewer sees the cards without running anything. The site card is
 *  static/fallback.png. */
export const PREVIEWS: Record<string, Card> = {
  "market-stock": { kind: "market", data: TSLAX },
  "market-feed": { kind: "market", data: SOL },
  wallet: { kind: "wallet", data: WALLET },
};

const EXTRA: Record<string, Card> = {
  site: { kind: "site" },
  "market-stock-closed": { kind: "market", data: TSLAON },
  "market-memecoin": { kind: "market", data: KOI },
  "market-sunset": { kind: "market", data: SUNSET },
  "wallet-empty": { kind: "wallet", data: EMPTY_WALLET },
  "site-headline": {
    kind: "site",
    data: {
      eyebrow: "Where our own bot trades",
      headline: "Long, short, or earn while others trade.",
      body: "The markets our reference bot holds positions in. ±100×, nothing liquidates, settled in HYPE.",
    },
  },
};

if (import.meta.main) {
  const all = process.argv.includes("--all");
  const out = all ? `${PREVIEW_DIR}/all` : PREVIEW_DIR;
  mkdirSync(out, { recursive: true });
  for (const [name, card] of Object.entries(all ? { ...PREVIEWS, ...EXTRA } : PREVIEWS)) {
    const t = performance.now();
    const svg = await cardSvg(card);
    const png = rasterize(svg);
    await Bun.write(`${out}/${name}.png`, png);
    if (all) await Bun.write(`${out}/${name}.svg`, svg);
    console.log(`${name}.png  ${png.length} B  ${Math.round(performance.now() - t)} ms`);
  }
}
