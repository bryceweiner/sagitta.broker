// satori lays the card out as SVG, the docs/brand constellation background is spliced under it, and resvg
// rasterizes the result. Changes: the background splice; resvg never loads system fonts (satori already turned
// every glyph into a path); no sharp (the box passes token images already sized, as data URIs).
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import { loadAssets, type Assets } from "./assets";
import { docCard } from "./cards/doc";
import { marketCard } from "./cards/market";
import { siteCard } from "./cards/site";
import { walletCard } from "./cards/wallet";
import type { El } from "./el";
import { C, H, W } from "./theme";
import type { Card } from "./types";

/** The satori tree for a card. */
export function element(card: Card, a: Assets): El {
  switch (card.kind) {
    case "market":
      return marketCard(card.data, a);
    case "wallet":
      return walletCard(card.data, a);
    case "site":
      return siteCard(a, card.data);
    case "doc":
      return docCard(a, card.data);
  }
}

/** Puts the background's drawing first inside satori's root <svg>, so the card paints over it. */
export function compose(svg: string, background: string): string {
  const open = svg.indexOf(">");
  if (!svg.startsWith("<svg") || open < 0) throw new Error("satori returned something other than an <svg>");
  return `${svg.slice(0, open + 1)}<g>${background}</g>${svg.slice(open + 1)}`;
}

/** The card as one self-contained SVG: text outlined, background included. */
export async function cardSvg(card: Card): Promise<string> {
  const a = await loadAssets();
  // satori's types want a ReactNode; a plain { type, props } tree is what JSX compiles to.
  const svg = await satori(element(card, a) as never, { width: W, height: H, fonts: a.fonts });
  return compose(svg, a.background);
}

/** 1200 × 630 PNG bytes for an SVG. */
export function rasterize(svg: string): Uint8Array {
  const resvg = new Resvg(svg, {
    fitTo: { mode: "original" },
    background: C.base,
    font: { loadSystemFonts: false },
    shapeRendering: 2, // geometricPrecision
    imageRendering: 0, // optimizeQuality
  });
  return new Uint8Array(resvg.render().asPng());
}

/** Renders one card in this thread. The renderer (renderer.ts) runs this in a Bun Worker. */
export async function renderCard(card: Card): Promise<Uint8Array> {
  return rasterize(await cardSvg(card));
}
