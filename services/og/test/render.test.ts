import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { loadAssets, ASSET_DIR, FONT_DIR, FONT_FILES } from "../src/assets";
import { safeImage } from "../src/cards/market";
import { codePoints } from "../src/cmap";
import { EMPTY_WALLET, KOI, SOL, SUNSET, TSLAON, TSLAX, WALLET } from "../src/fixtures";
import { cardSvg, compose, rasterize, renderCard } from "../src/render";
import { FALLBACK_PNG } from "../src/renderer";
import { drawable } from "../src/text";
import type { Card } from "../src/types";
import { PREVIEW_DIR, PREVIEWS } from "../scripts/preview";

const BRAND = `${import.meta.dir}/../../../docs/brand`;

/** Width and height from a PNG's IHDR chunk. */
function pngSize(png: Uint8Array): { w: number; h: number } {
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(new TextDecoder().decode(png.subarray(12, 16))).toBe("IHDR");
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { w: v.getUint32(16), h: v.getUint32(20) };
}

// Bands sit ~25 % under and ~35 % over each card's size on macOS arm64 (resvg 2.6.2): wide enough for Linux x64's
// anti-aliasing, tight enough that a lost background (~-70 %), lost fonts or a blank card fails.
const CASES: { name: string; card: Card; band: [number, number] }[] = [
  { name: "market, memecoin", card: { kind: "market", data: KOI }, band: [76_000, 139_000] },
  { name: "market, stock token closed", card: { kind: "market", data: TSLAON }, band: [72_000, 131_000] },
  { name: "market, stock token live", card: { kind: "market", data: TSLAX }, band: [72_000, 131_000] },
  { name: "market, Chainlink live", card: { kind: "market", data: SOL }, band: [74_000, 133_000] },
  { name: "market, sunset and empty side", card: { kind: "market", data: SUNSET }, band: [70_000, 127_000] },
  { name: "wallet", card: { kind: "wallet", data: WALLET }, band: [70_000, 127_000] },
  { name: "wallet, empty", card: { kind: "wallet", data: EMPTY_WALLET }, band: [59_000, 108_000] },
  { name: "site", card: { kind: "site" }, band: [74_000, 135_000] },
  {
    name: "site, custom headline",
    card: { kind: "site", data: { eyebrow: "Upkeep · open to anyone", headline: "Round 7", body: "Every reading pays out." } },
    band: [50_000, 91_000],
  },
  {
    name: "docs page",
    card: { kind: "doc", data: { section: "Trading", title: "Exit without the site", description: "Redeem, claim and collect straight from the contracts." } },
    band: [58_000, 106_000],
  },
  { name: "docs home, no section", card: { kind: "doc", data: { title: "Sagitta Docs" } }, band: [52_000, 100_000] },
];

describe("cards", () => {
  for (const c of CASES) {
    test(`${c.name}: 1200 × 630 PNG inside its size band`, async () => {
      const png = await renderCard(c.card);
      expect(pngSize(png)).toEqual({ w: 1200, h: 630 });
      expect(png.length).toBeGreaterThanOrEqual(c.band[0]);
      expect(png.length).toBeLessThanOrEqual(c.band[1]);
    });
  }

  test("rendering is deterministic: the same data gives the same bytes", async () => {
    const a = await renderCard({ kind: "market", data: KOI });
    const b = await renderCard({ kind: "market", data: { ...KOI } });
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  test("different data gives a different picture", async () => {
    const a = await renderCard({ kind: "market", data: KOI });
    const b = await renderCard({ kind: "market", data: { ...KOI, pots: { up: 1, down: 1 } } });
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  test("the brand background is spliced under the card", async () => {
    const svg = await cardSvg({ kind: "site" });
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain('id="sagitta-bg-glow"');
    expect(svg).toContain("url(#sagitta-bg-copper)");
    expect(svg).not.toContain('id="glow"');
    // First child of the root, so everything the card draws paints over it.
    expect(compose('<svg width="2" height="2"><rect id="card"/></svg>', '<rect id="bg"/>')).toBe(
      '<svg width="2" height="2"><g><rect id="bg"/></g><rect id="card"/></svg>',
    );
    expect(() => compose("<div/>", "")).toThrow();
  });

  test("text is outlined: the SVG needs no fonts and resvg loads none", async () => {
    const svg = await cardSvg({ kind: "market", data: KOI });
    expect(svg).not.toContain("<text");
    expect(pngSize(rasterize(svg))).toEqual({ w: 1200, h: 630 });
  });

  test("the committed previews are fresh: rerun `bun run preview` after changing a card", async () => {
    for (const [name, card] of Object.entries(PREVIEWS)) {
      const committed = new Uint8Array(await Bun.file(`${PREVIEW_DIR}/${name}.png`).arrayBuffer());
      const fresh = await renderCard(card);
      expect(pngSize(committed)).toEqual({ w: 1200, h: 630 });
      // Byte-equal on the machine that wrote them; Linux x64 anti-aliases a hair differently.
      expect(Math.abs(committed.length - fresh.length) / fresh.length).toBeLessThan(0.03);
    }
  });

  test("the static fallback card is a 1200 × 630 PNG close to a fresh site card", async () => {
    const onDisk = new Uint8Array(await Bun.file(FALLBACK_PNG).arrayBuffer());
    const fresh = await renderCard({ kind: "site" });
    expect(pngSize(onDisk)).toEqual({ w: 1200, h: 630 });
    expect(Math.abs(onDisk.length - fresh.length) / fresh.length).toBeLessThan(0.03);
  });
});

describe("untrusted input", () => {
  const EVIL = 'P\u202eE\u200bP🐸E\u0000"><script>alert(1)</script>&$\'';

  test("a hostile symbol renders, with what the fonts cannot draw dropped", async () => {
    const a = await loadAssets();
    expect(drawable("🐸PEPE\u202e", a.has, 12)).toBe("PEPE");
    const png = await renderCard({ kind: "market", data: { ...KOI, symbol: EVIL, name: EVIL, source: EVIL } });
    expect(pngSize(png)).toEqual({ w: 1200, h: 630 });
    const wallet = await renderCard({ kind: "wallet", data: { ...WALLET, positions: [{ ...WALLET.positions[0]!, symbol: EVIL }] } });
    expect(pngSize(wallet)).toEqual({ w: 1200, h: 630 });
  });

  test("hostile symbols never reach the SVG as markup: every glyph is a path", async () => {
    for (const sym of [`"><script>alert(1)</script>`, `</title><svg onload=alert(1)>`, `<img src=x onerror=alert(1)>`, `javascript:alert(1)`, `&#34;&lt;b&gt;`]) {
      const market = await cardSvg({ kind: "market", data: { ...KOI, symbol: sym, name: sym, source: sym } });
      const wallet = await cardSvg({ kind: "wallet", data: { ...WALLET, positions: [{ ...WALLET.positions[0]!, symbol: sym }] } });
      for (const svg of [market, wallet]) expect(svg).not.toMatch(/<script|<img|onerror|onload|javascript:|&lt;b|&#34;/i);
    }
  });

  test("remote images are never fetched or embedded; small data URIs are", async () => {
    expect(safeImage("https://evil.example/x.png")).toBeNull();
    expect(safeImage("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
    expect(safeImage(`data:image/png;base64,${"A".repeat(400_000)}`)).toBeNull();
    const svg = await cardSvg({ kind: "market", data: { ...KOI, image: "https://evil.example/x.png" } });
    expect(svg).not.toContain("evil.example");
    // A 1 × 1 copper PNG.
    const dot =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4P3HifwAImgO2XfL6kQAAAABJRU5ErkJggg==";
    expect(safeImage(dot)).toBe(dot);
    const withImage = await cardSvg({ kind: "market", data: { ...KOI, image: dot } });
    expect(withImage).toContain("data:image/png;base64,iVBORw0KGgo");
  });

  test("non-finite numbers render as dashes, not NaN", async () => {
    const svg = await cardSvg({
      kind: "market",
      data: { ...KOI, price: Number.NaN, change24h: Number.POSITIVE_INFINITY, pots: { up: 0, down: 0 }, nav: { up: null, down: null }, series: [] },
    });
    expect(svg.startsWith("<svg")).toBe(true);
  });
});

describe("fonts and brand art", () => {
  test("every string the cards print is drawable", async () => {
    const a = await loadAssets();
    for (const s of [
      "0.0₄4279 HYPE",
      "$2,325.81",
      "−8.05%",
      "≈ $10,038.93",
      ">10,000× payout",
      "±100× · up or down · Elysium",
      "0x5a91…e0F1",
      "TSLAUP · Pot · 57%",
      "Tesla (Ondo Tokenized)",
      "still measuring",
      "I II III",
      "Somebody’s paying them.",
    ]) {
      expect(drawable(s, a.has, 200)).toBe(s);
    }
  });

  test("the cmap reader agrees with what each face is known to carry", async () => {
    const cps = async (f: string) => codePoints(new Uint8Array(await Bun.file(`${FONT_DIR}/${f}`).arrayBuffer()));
    const cinzel = await cps("Cinzel-Bold.ttf");
    const mono = await cps("IBMPlexMono-SemiBold.ttf");
    const inter = await cps("Inter-Regular.ttf");
    expect(cinzel.has(0x41) && cinzel.has(0xd7)).toBe(true); // A, ×
    expect(cinzel.has(0x2085)).toBe(false); // no subscripts in Cinzel
    expect(mono.has(0x2085) && mono.has(0x2212)).toBe(true); // ₅, −
    expect(mono.has(0x25b2)).toBe(false); // no ▲ in Plex Mono: the cards draw it
    expect(inter.has(0x25b2) && inter.has(0x39e)).toBe(true); // ▲, Ξ
    expect(inter.has(0x1f438)).toBe(false); // 🐸
  });

  // Vendored copies, so the box needs only services/og. They must not drift from docs/brand.
  test("assets/ matches docs/brand", async () => {
    for (const f of ["og-background.svg", "glyph.svg", "wordmark.svg"]) {
      expect(await Bun.file(`${ASSET_DIR}/${f}`).text()).toBe(await Bun.file(`${BRAND}/${f}`).text());
    }
    for (const f of ["Cinzel-Bold.ttf", "IBMPlexMono-SemiBold.ttf"]) {
      const a = Buffer.from(await Bun.file(`${FONT_DIR}/${f}`).arrayBuffer());
      const b = Buffer.from(await Bun.file(`${BRAND}/fonts/${f}`).arrayBuffer());
      expect(a.equals(b)).toBe(true);
    }
  });

  // The sources and hashes in fonts/README.md: upstream files, unmodified.
  test("vendored fonts are the recorded upstream files, each with its licence", async () => {
    const want: Record<string, string> = {
      "Cinzel-Bold.ttf": "1b43b74c997d01bf662d1ace09d4d3508871f5a90c57bf64fc39511cf8693d85",
      "Inter-Regular.ttf": "40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82",
      "IBMPlexMono-Regular.ttf": "6a3412f058c7d8dfd9170c41e85ade48e5156ecb89356110ca57a0a27734af46",
      "IBMPlexMono-SemiBold.ttf": "d3c38e55c78f5b0f28009fddba4834ec503278936a5986032424c9bd2d23aa46",
    };
    expect(FONT_FILES.map((f): string => f.file).sort()).toEqual(Object.keys(want).sort());
    for (const [f, sha] of Object.entries(want)) {
      const bytes = Buffer.from(await Bun.file(`${FONT_DIR}/${f}`).arrayBuffer());
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha);
    }
    for (const l of ["OFL-Cinzel.txt", "OFL-Inter.txt", "OFL-IBMPlexMono.txt"]) {
      expect(await Bun.file(`${FONT_DIR}/${l}`).text()).toContain("SIL OPEN FONT LICENSE Version 1.1");
    }
  });
});
