// Holds the brand kit to its rules: every SVG is viewBox-based, self-contained, outlined and
// drawn only in palette colours; every SVG has a preview; the generated files are current.
import { describe, expect, test } from "bun:test";
import { color } from "@sagitta/tokens";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildWordmark } from "./wordmark";

const BRAND = resolve(import.meta.dir, "..");
const svgs = readdirSync(BRAND)
  .filter((f) => f.endsWith(".svg"))
  .sort();
const read = (file: string) => readFileSync(join(BRAND, file), "utf8");
const palette = new Set<string>(Object.values(color));

test("the kit has every asset", () => {
  expect(svgs).toEqual([
    "favicon.svg",
    "glyph.svg",
    "lockup.svg",
    "mark-down.svg",
    "mark-on-indigo.svg",
    "mark-up.svg",
    "mark.svg",
    "og-background.svg",
    "wordmark.svg",
  ]);
});

describe.each(svgs)("%s", (file) => {
  const src = read(file);

  test("is viewBox-based", () => {
    expect(src).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="-?[\d.]+ -?[\d.]+ [\d.]+ [\d.]+"/);
  });

  test("is self-contained and outlined", () => {
    // no raster, scripts, styles, live text or foreign content
    expect(src).not.toMatch(/<(image|script|style|text|foreignObject|use)\b/);
    // no URLs other than the SVG namespace, and no data: URIs
    expect(src.replaceAll("http://www.w3.org/2000/svg", "")).not.toMatch(/https?:|data:|@import/);
    // every internal reference resolves to an id in the same file
    for (const [, id] of src.matchAll(/url\(#([^)]+)\)/g)) expect(src, `#${id}`).toContain(`id="${id}"`);
  });

  test("uses only palette colours", () => {
    const used = [...src.matchAll(/(?:fill|stroke|stop-color)="([^"]+)"/g)].map((m) => m[1]!).filter((v) => v !== "none" && !v.startsWith("url("));
    expect(used.length).toBeGreaterThan(0);
    for (const value of used) expect(palette.has(value), `${value} is not a token`).toBe(true);
  });

  test("never points at the reference image", () => {
    expect(src).not.toContain("logo-reference");
  });

  test("has a 512 px preview", () => {
    expect(existsSync(join(BRAND, "previews", file.replace(/\.svg$/, ".png")))).toBe(true);
  });
});

test("the favicon has 16, 32 and 48 px previews", () => {
  for (const px of [16, 32, 48]) expect(existsSync(join(BRAND, "previews", `favicon-${px}.png`)), `${px}`).toBe(true);
});

test("transparent files have no ground; the others are on the base indigo", () => {
  const ground = `fill="${color.base}"`;
  for (const f of ["mark.svg", "mark-up.svg", "mark-down.svg", "glyph.svg", "wordmark.svg", "lockup.svg"]) expect(read(f), f).not.toContain(ground);
  for (const f of ["mark-on-indigo.svg", "favicon.svg", "og-background.svg"]) expect(read(f), f).toContain(ground);
});

test("the mark files share one figure", () => {
  // mark-on-indigo is mark.svg plus a ground; UP and DOWN draw the same bow, string and arrow.
  const figure = (src: string) => [...src.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]);
  expect(figure(read("mark-on-indigo.svg"))).toEqual(figure(read("mark.svg")));
  expect(figure(read("mark-up.svg"))).toEqual(figure(read("mark.svg")));
  expect(figure(read("mark-down.svg"))).toEqual(figure(read("mark.svg")));
  expect(read("mark.svg")).toContain('<g transform="rotate(60)">');
  expect(read("mark-down.svg")).toContain('<g transform="scale(1 -1)">');
});

test("wordmark.svg and lockup.svg match a fresh build (run `bun wordmark.ts` in docs/brand/tools)", () => {
  const { wordmark, lockup } = buildWordmark();
  expect(read("wordmark.svg")).toBe(wordmark);
  expect(read("lockup.svg")).toBe(lockup);
});
