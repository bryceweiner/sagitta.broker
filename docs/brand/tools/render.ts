// Renders the brand SVGs in docs/brand to PNG previews in docs/brand/previews.
//
//   bun render.ts                      every SVG -> previews/<name>.png (512 px wide)
//   bun render.ts a.svg b.svg --out d  only these files, into directory d
//   options: --width <px>  --bg <#hex | none>
//
// Previews sit on the base indigo unless the SVG paints its own ground: the brand is
// dark only, and a light wordmark on a transparent PNG disappears on a white page.
// Pass --bg none for a transparent export.
import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const BRAND = resolve(import.meta.dir, "..");
const BASE = "#0b0a1f";

/** Extra sizes on top of the default width, by file. */
const EXTRA: Record<string, number[]> = {
  "favicon.svg": [16, 32, 48],
  "og-background.svg": [1200],
};

function args(argv: string[]) {
  const files: string[] = [];
  let out = join(BRAND, "previews");
  let width = 512;
  let bg: string | undefined = BASE;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out") out = resolve(argv[++i]!);
    else if (a === "--width") width = Number(argv[++i]);
    else if (a === "--bg") {
      const v = argv[++i]!;
      bg = v === "none" ? undefined : v;
    } else files.push(resolve(a));
  }
  return { files, out, width, bg, explicit: files.length > 0 };
}

export function render(svg: string, width: number, background?: string): Buffer {
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    background,
    // Every brand SVG is outlined; no system font may leak into a render.
    font: { loadSystemFonts: false },
    shapeRendering: 2, // geometricPrecision
  });
  return resvg.render().asPng();
}

function main() {
  const { files, out, width, bg, explicit } = args(process.argv.slice(2));
  const list = explicit
    ? files
    : readdirSync(BRAND)
        .filter((f) => f.endsWith(".svg"))
        .sort()
        .map((f) => join(BRAND, f));
  mkdirSync(out, { recursive: true });
  for (const file of list) {
    const name = basename(file, ".svg");
    const svg = readFileSync(file, "utf8");
    const sizes = explicit ? [width] : [width, ...(EXTRA[basename(file)] ?? [])];
    for (const w of sizes) {
      const png = render(svg, w, bg);
      const target = join(out, w === width ? `${name}.png` : `${name}-${w}.png`);
      writeFileSync(target, png);
      console.log(`${target.replace(BRAND + "/", "")}  ${w}px  ${png.length} B`);
    }
  }
}

if (import.meta.main) main();
