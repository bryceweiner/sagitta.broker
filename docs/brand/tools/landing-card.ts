// Draws the landing page's share card (services/box/landing/card.png, 1200 x 630) from the brand kit: the card
// background (og-background.svg), the lockup (lockup.svg) on its calm left side, the label and the headline outlined in
// the site's faces. Run it after changing any of them, then commit the PNG:
//
//   bun landing-card.ts [--out <file>]
//
// The faces are Space Grotesk 700 and Space Mono 400, the site's (app/src/theme.css), as WOFF from app's @fontsource
// packages (run `bun install` first): opentype.js reads WOFF, not the WOFF2 the page itself loads. Every glyph is
// outlined into a path, so the render loads no font. The words are the page's own, nothing more.
import { Resvg } from "@resvg/resvg-js";
import { parse, type Font, type Path } from "opentype.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const BRAND = resolve(import.meta.dir, "..");
const ROOT = resolve(BRAND, "..", "..");
const FONTSOURCE = join(ROOT, "app", "node_modules", "@fontsource");
export const CARD_PATH = join(ROOT, "services", "box", "landing", "card.png");

export const HEADLINE = ["Perps, 24/7.", "Zero liquidations."] as const;
export const LABEL = "Coming soon";

function load(path: string): Font {
  const buf = readFileSync(path);
  return parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

/**
 * A path's data at two decimals, written here: opentype.js 2.0's own toPathData turns a coordinate a hair off a round
 * number (200.00000000000003) into "NaN", which ends the path where an SVG renderer reads it.
 */
function pathData(p: Path): string {
  const n = (v: number | undefined) => String(Math.round((v ?? 0) * 100) / 100);
  return p.commands
    .map((c) => {
      if (c.type === "M" || c.type === "L") return `${c.type}${n(c.x)} ${n(c.y)}`;
      if (c.type === "Q") return `Q${n(c.x1)} ${n(c.y1)} ${n(c.x)} ${n(c.y)}`;
      if (c.type === "C") return `C${n(c.x1)} ${n(c.y1)} ${n(c.x2)} ${n(c.y2)} ${n(c.x)} ${n(c.y)}`;
      return "Z";
    })
    .join("");
}

/** A line set from (x, baseline) at `size` px, with the font's kerning and `tracking` em between glyphs. */
function line(font: Font, text: string, x0: number, baseline: number, size: number, tracking = 0): { d: string; width: number } {
  const glyphs = [...text].map((c) => font.charToGlyph(c));
  const scale = size / font.unitsPerEm;
  let x = x0;
  const parts: string[] = [];
  glyphs.forEach((g, i) => {
    parts.push(pathData(g.getPath(x, baseline, size)));
    const next = glyphs[i + 1];
    x += (g.advanceWidth ?? 0) * scale;
    if (next) x += font.getKerningValue(g, next) * scale + tracking * size;
  });
  return { d: parts.join(""), width: x - x0 };
}

/** An SVG document as a nested element, its ids (and their references) prefixed so two documents can share one file. */
function nest(svg: string, prefix: string, attrs: string): string {
  const body = svg.replace(/<title>[\s\S]*?<\/title>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  const ids = [...body.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
  let out = body;
  for (const id of ids) out = out.replaceAll(`id="${id}"`, `id="${prefix}${id}"`).replaceAll(`url(#${id})`, `url(#${prefix}${id})`).replaceAll(`href="#${id}"`, `href="#${prefix}${id}"`);
  const open = /^\s*<svg\b[^>]*>/.exec(out)?.[0];
  if (!open) throw new Error(`${prefix}: not an SVG document`);
  // its own size and label give way to the place it takes in the card
  const placed = open.trim().replace(/\s(?:width|height|role|aria-label)="[^"]*"/g, "").replace(/>$/, ` ${attrs}>`);
  return placed + out.slice(open.length);
}

/** The card as SVG text, from the brand files and the faces. */
export function cardSvg(): string {
  const grotesk = load(join(FONTSOURCE, "space-grotesk", "files", "space-grotesk-latin-700-normal.woff"));
  const mono = load(join(FONTSOURCE, "space-mono", "files", "space-mono-latin-400-normal.woff"));
  const background = readFileSync(join(BRAND, "og-background.svg"), "utf8");
  const lockup = readFileSync(join(BRAND, "lockup.svg"), "utf8");

  const left = 84;
  // the lockup: 923 x 232 in its own units, 540 px wide
  const lockupW = 540;
  const lockupH = (lockupW * 232) / 923;
  const lockupY = 112;
  // the label: Space Mono in copper on a copper pill
  const labelSize = 22;
  const labelTop = lockupY + lockupH + 44;
  const labelText = line(mono, LABEL, left + 20, labelTop + 28, labelSize, 0.06);
  const pill = { x: left, y: labelTop, w: labelText.width + 40, h: 42 };
  // the headline: two lines, the second in the copper gradient, as large as fits the calm left side (660 px)
  let size = 70;
  const fit = () => Math.max(...HEADLINE.map((t) => line(grotesk, t, 0, 0, size, -0.03).width));
  while (fit() > 660) size -= 1;
  const first = labelTop + pill.h + 30 + size;
  const second = first + Math.round(size * 1.08);
  const one = line(grotesk, HEADLINE[0], left - 3, first, size, -0.03);
  const two = line(grotesk, HEADLINE[1], left - 3, second, size, -0.03);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">`,
    `<defs><linearGradient id="card-copper" gradientUnits="userSpaceOnUse" x1="${left + two.width}" y1="${second - size}" x2="${left}" y2="${second + 10}">`,
    `<stop offset="0" stop-color="#ffc8a2"/><stop offset="0.42" stop-color="#f0915a"/><stop offset="1" stop-color="#c8643a"/></linearGradient></defs>`,
    nest(background, "bg-", `x="0" y="0" width="1200" height="630"`),
    nest(lockup, "lk-", `x="${left - 12}" y="${lockupY}" width="${lockupW}" height="${lockupH.toFixed(2)}"`),
    `<rect x="${pill.x}" y="${pill.y}" width="${pill.w.toFixed(2)}" height="${pill.h}" rx="${pill.h / 2}" fill="#f0915a" fill-opacity="0.12" stroke="#f0915a" stroke-opacity="0.3" stroke-width="1.5"/>`,
    `<path fill="#f0915a" d="${labelText.d}"/>`,
    `<path fill="#eef0fe" d="${one.d}"/>`,
    `<path fill="url(#card-copper)" d="${two.d}"/>`,
    `</svg>`,
  ].join("\n");
}

export function renderCard(): Buffer {
  const resvg = new Resvg(cardSvg(), { fitTo: { mode: "width", value: 1200 }, font: { loadSystemFonts: false }, shapeRendering: 2 });
  return resvg.render().asPng();
}

if (import.meta.main) {
  const at = process.argv.indexOf("--out");
  const out = at >= 0 && process.argv[at + 1] ? resolve(process.argv[at + 1]!) : CARD_PATH;
  const png = renderCard();
  writeFileSync(out, png);
  console.log(`landing-card: ${out} (${png.byteLength} bytes)`);
}
