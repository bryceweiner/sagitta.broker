// Outlines the wordmark from the fonts in docs/brand/fonts and writes wordmark.svg and lockup.svg.
//
//   bun wordmark.ts            (then `bun render.ts` for the previews)
//
// Glyphs are laid out in font units (1000 per em) with the fonts' own kerning plus tracking,
// and written as paths, so neither SVG depends on a font. Colours come from @sagitta/tokens.
// lockup.svg embeds mark.svg as it stands, so rerun this after editing the mark; a test in
// brand.test.ts fails while either file differs from a fresh build.
import { color } from "@sagitta/tokens";
import { parse, type Font } from "opentype.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const BRAND = resolve(import.meta.dir, "..");

function load(file: string): Font {
  const buf = readFileSync(join(BRAND, "fonts", file));
  return parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

/** A line of glyph outlines in font units, baseline at y = 0, y down. */
interface Run {
  d: string;
  /** Pen position after the last glyph (no trailing tracking). */
  advance: number;
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

/**
 * Sets `text` from x = `x0` at `scale` (1 = 1000 units per em), adding `tracking` font units
 * between glyphs on top of the font's kerning.
 */
function setRun(font: Font, text: string, x0: number, scale: number, tracking: number): Run {
  const glyphs = [...text].map((c) => font.charToGlyph(c));
  const size = font.unitsPerEm * scale;
  let x = x0;
  const parts: string[] = [];
  let [x1, x2, y1, y2] = [Infinity, -Infinity, Infinity, -Infinity];
  glyphs.forEach((g, i) => {
    const path = g.getPath(x, 0, size);
    parts.push(path.toPathData({ decimalPlaces: 1, optimize: true, flipY: false }));
    const bb = path.getBoundingBox();
    if (bb.x2 > bb.x1) [x1, x2, y1, y2] = [Math.min(x1, bb.x1), Math.max(x2, bb.x2), Math.min(y1, bb.y1), Math.max(y2, bb.y2)];
    const next = glyphs[i + 1];
    x += (g.advanceWidth ?? 0) * scale;
    if (next) x += (font.getKerningValue(g, next) + tracking) * scale;
  });
  return { d: parts.join(""), advance: x, x1, x2, y1, y2 };
}

// SAGITTA: Roman capitals (Cinzel Bold), tracked open like an inscription.
const NAME_TRACKING = 90;
// .broker: the house mono (IBM Plex Mono SemiBold), lowercase, in copper, on the same baseline.
// At 0.66 its x-height is about half the cap height.
const SUFFIX_SCALE = 0.66;
/** Pulls the point toward the final A: the mono point sits mid-cell with wide side bearings. */
const SUFFIX_GAP = -40;
/** Lockup: cap height of the wordmark in mark units (the ring is 180 across). */
const LOCKUP_CAP = 60;
/** Lockup: from the end of the rays (x = 112) to the first letter. */
const LOCKUP_GAP = 36;

const NOTE =
  "Outlined by tools/wordmark.ts from Cinzel Bold (fonts/OFL.txt) and IBM Plex Mono SemiBold " +
  "(fonts/OFL-IBMPlexMono.txt), both SIL OFL 1.1. Regenerate; do not edit.";

const fmt = (n: number) => String(Math.round(n * 1e6) / 1e6);

/** The two files' text, from the fonts and the current mark.svg. Pure apart from reading them. */
export function buildWordmark(): { wordmark: string; lockup: string } {
  const cinzel = load("Cinzel-Bold.ttf");
  const plexMono = load("IBMPlexMono-SemiBold.ttf");
  const cap = cinzel.tables.os2.sCapHeight; // 700

  const name = setRun(cinzel, "SAGITTA", 0, 1, NAME_TRACKING);
  const suffix = setRun(plexMono, ".broker", name.advance + SUFFIX_GAP, SUFFIX_SCALE, 0);
  const box = {
    x1: Math.floor(Math.min(name.x1, suffix.x1)),
    x2: Math.ceil(Math.max(name.x2, suffix.x2)),
    y1: Math.floor(Math.min(name.y1, suffix.y1)),
    y2: Math.ceil(Math.max(name.y2, suffix.y2)),
  };
  const W = box.x2 - box.x1;
  const H = box.y2 - box.y1;

  const body = (indent: string) =>
    [
      `${indent}<!-- SAGITTA, in the primary text colour -->`,
      `${indent}<path fill="${color.textPrimary}" d="${name.d}"/>`,
      `${indent}<!-- .broker, in copper -->`,
      `${indent}<path fill="${color.accent}" d="${suffix.d}"/>`,
    ].join("\n");

  const wordmark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.x1} ${box.y1} ${W} ${H}" width="${Math.round(W / 10)}" height="${Math.round(H / 10)}" role="img" aria-label="sagitta.broker">
  <title>sagitta.broker</title>
  <!-- ${NOTE}
       Units are font units: cap height ${cap}, baseline at y = 0. -->
${body("  ")}
</svg>
`;

  // Lockup: the mark (mark.svg, in its own units, centred on the origin) with the wordmark to its right.
  const markSvg = readFileSync(join(BRAND, "mark.svg"), "utf8");
  const defs = /<defs>[\s\S]*?<\/defs>/.exec(markSvg)?.[0];
  const art = markSvg.slice(markSvg.indexOf("</defs>") + "</defs>".length, markSvg.lastIndexOf("</svg>")).trim();
  if (!defs || !art) throw new Error("mark.svg: expected <defs> followed by the artwork");

  const k = LOCKUP_CAP / cap;
  const wx = 112 + LOCKUP_GAP - box.x1 * k;
  const wy = LOCKUP_CAP / 2; // caps centred on the mark's centre
  // Width right of the origin: rays, gap, wordmark and a 4-unit margin, in whole units.
  const right = Math.ceil(112 + LOCKUP_GAP + W * k + 4);

  const lockup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-116 -116 ${right + 116} 232" width="${right + 116}" height="232" role="img" aria-label="sagitta.broker">
  <title>sagitta.broker</title>
  <!-- The mark (mark.svg, unchanged, ring radius 90 at the origin) and the wordmark (wordmark.svg)
       with its cap height ${LOCKUP_CAP} centred on the mark. Assembled by tools/wordmark.ts; regenerate, do not edit. -->
  ${defs}

  ${art}

  <g transform="translate(${fmt(wx)} ${fmt(wy)}) scale(${fmt(k)})">
${body("    ")}
  </g>
</svg>
`;
  return { wordmark, lockup };
}

if (import.meta.main) {
  const out = process.env.BRAND_OUT ? resolve(process.env.BRAND_OUT) : BRAND;
  const { wordmark, lockup } = buildWordmark();
  writeFileSync(join(out, "wordmark.svg"), wordmark);
  writeFileSync(join(out, "lockup.svg"), lockup);
  console.log(`wrote wordmark.svg and lockup.svg to ${out}`);
}
