// Fonts and brand art, read once per process (or Worker) and shared by every render: Sagitta's three
// families, vendored with their OFL licences in fonts/; each font's cmap is read so text the fonts cannot draw is
// dropped instead of drawn as a box; the docs/brand card background, glyph and wordmark come from assets/.
import type { Font } from "satori";
import { codePoints } from "./cmap";
import { F } from "./theme";

const ROOT = `${import.meta.dir}/..`;
export const FONT_DIR = `${ROOT}/fonts`;
export const ASSET_DIR = `${ROOT}/assets`;

/** The four faces the cards use. Order is satori's fallback order for a glyph the requested family lacks. */
export const FONT_FILES = [
  { file: "Cinzel-Bold.ttf", name: F.display, weight: 700 },
  { file: "IBMPlexMono-SemiBold.ttf", name: F.mono, weight: 600 },
  { file: "IBMPlexMono-Regular.ttf", name: F.mono, weight: 400 },
  { file: "Inter-Regular.ttf", name: F.body, weight: 400 },
] as const;

export interface Assets {
  fonts: Font[];
  /** True when at least one loaded font has a glyph for the code point. */
  has: (codePoint: number) => boolean;
  /** og-background.svg's drawing, without its <svg> wrapper, ids namespaced: spliced under each card. */
  background: string;
  /** glyph.svg and wordmark.svg as data URIs, for <img>. */
  glyph: string;
  wordmark: string;
  /** Wordmark width / height, from its viewBox. */
  wordmarkAspect: number;
}

let loading: Promise<Assets> | null = null;

/** Loads once; every later call shares the same fonts array, which is also what keeps satori's font cache warm. */
export function loadAssets(): Promise<Assets> {
  loading ??= load().catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}

async function load(): Promise<Assets> {
  const faces = await Promise.all(
    FONT_FILES.map(async (f) => ({ ...f, bytes: new Uint8Array(await Bun.file(`${FONT_DIR}/${f.file}`).arrayBuffer()) })),
  );
  const covered = new Set<number>();
  for (const f of faces) for (const cp of codePoints(f.bytes)) covered.add(cp);
  const fonts: Font[] = faces.map((f) => ({ name: f.name, data: f.bytes.buffer as ArrayBuffer, weight: f.weight, style: "normal" }));

  const [bg, glyph, wordmark] = await Promise.all(
    ["og-background.svg", "glyph.svg", "wordmark.svg"].map((f) => Bun.file(`${ASSET_DIR}/${f}`).text()),
  );
  const box = /viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/.exec(wordmark!);
  if (!box) throw new Error("wordmark.svg has no viewBox");
  return {
    fonts,
    has: (cp) => covered.has(cp),
    background: inner(bg!, "sagitta-bg-"),
    glyph: dataUri(glyph!),
    wordmark: dataUri(wordmark!),
    wordmarkAspect: Number(box[3]) / Number(box[4]),
  };
}

/** An SVG's content without the XML prolog, comments, <title> or the outer <svg>, its ids prefixed. */
export function inner(svg: string, prefix: string): string {
  const body = svg
    .replace(/<\?xml[^>]*\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/^\s*<svg\b[^>]*>/, "")
    .replace(/<\/svg>\s*$/, "");
  return body
    .replace(/\bid="([^"]+)"/g, `id="${prefix}$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`)
    .replace(/href="#([^"]+)"/g, `href="#${prefix}$1"`)
    .trim();
}

export function dataUri(svg: string): string {
  const clean = svg.replace(/<!--[\s\S]*?-->/g, "").replace(/<title>[\s\S]*?<\/title>/g, "");
  return `data:image/svg+xml;base64,${Buffer.from(clean).toString("base64")}`;
}
