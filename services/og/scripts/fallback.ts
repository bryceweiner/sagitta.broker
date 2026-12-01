// Regenerates static/fallback.png: the site card, served whenever a card cannot be rendered.
//   bun scripts/fallback.ts
// Run it after a brand, font or site-card change; test/render.test.ts checks the file is a 1200 × 630 PNG.
import { renderCard } from "../src/render";
import { FALLBACK_PNG } from "../src/renderer";

const png = await renderCard({ kind: "site" });
await Bun.write(FALLBACK_PNG, png);
console.log(`${FALLBACK_PNG}  ${png.length} B`);
