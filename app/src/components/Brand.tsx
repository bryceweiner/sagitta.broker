// The brand in the app: the glyph (docs/brand/glyph.svg, inline so it inherits nothing), the UP and DOWN figures for
// small sizes, the live-text wordmark, and token monograms. The figures stay copper; UP and DOWN colour goes on the
// words beside them, never on the figure (docs/brand/README.md).
import { useId } from "react";
import { color } from "@sagitta/tokens";
import type { Category, MarketKind, Side } from "../data/types";

function Copper({ id, x1, y1, x2, y2, rotate }: { id: string; x1: number; y1: number; x2: number; y2: number; rotate?: number }) {
  return (
    <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={x1} y1={y1} x2={x2} y2={y2} gradientTransform={rotate ? `rotate(${rotate})` : undefined}>
      <stop offset="0" stopColor={color.accentHi} />
      <stop offset="0.4" stopColor={color.accent} />
      <stop offset="1" stopColor={color.accentShade} />
    </linearGradient>
  );
}

/** The mark reduced for 16-48 px: bow, string drawn back, arrow, in the brand mark's 60° turn. */
export function Glyph({ size = 28, className = "" }: { size?: number; className?: string }) {
  const id = `g${useId().replace(/:/g, "")}`;
  return (
    <svg className={`glyph ${className}`} viewBox="0 0 32 32" width={size} height={size} aria-hidden focusable="false">
      <defs>
        <Copper id={id} x1={30} y1={2} x2={2} y2={30} />
      </defs>
      <path d="M13.4 7L3.01 25L23.79 25" fill="none" stroke={`url(#${id})`} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13.4 7A13.65 13.65 0 0 1 23.79 25A135.2 135.2 0 0 0 13.4 7Z" fill={`url(#${id})`} />
      <path d="M3.88 24.5L24.49 12.6" fill="none" stroke={`url(#${id})`} strokeWidth="2.4" strokeLinecap="round" />
      <path d="M28.99 10L25.23 17.48L24.49 12.6L20.63 9.52Z" fill={`url(#${id})`} />
    </svg>
  );
}

/**
 * The side figures (docs/brand/mark-up.svg, mark-down.svg) simplified for UI sizes the way the glyph is: no ring, rays
 * or fletching. UP is the figure upright, arrow up; DOWN is the same figure turned over, the light still at the top right.
 */
export function SideFigure({ side, size = 18, className = "" }: { side: Side; size?: number; className?: string }) {
  const id = `s${useId().replace(/:/g, "")}`;
  return (
    <svg className={`side-figure ${className}`} viewBox="-120 -120 240 240" width={size} height={size} aria-hidden focusable="false">
      <defs>
        <Copper id={id} x1={110} y1={-110} x2={-110} y2={110} rotate={side === 1 ? 180 : 0} />
      </defs>
      <g transform={side === 1 ? "rotate(180)" : undefined}>
        <path d="M-77.94 -45L0 90L77.94 -45" fill="none" stroke={`url(#${id})`} strokeWidth="13" strokeLinejoin="round" strokeLinecap="round" />
        <path d="M-77.94 -45A104.29 104.29 0 0 1 77.94 -45A150 150 0 0 0 -77.94 -45Z" fill={`url(#${id})`} />
        <path d="M0 92V-78" fill="none" stroke={`url(#${id})`} strokeWidth="15" strokeLinecap="round" />
        <path d="M0 -116L22 -70L0 -82L-22 -70Z" fill={`url(#${id})`} />
      </g>
    </svg>
  );
}

/** ▲ UP / ▼ DOWN with the side's colour on the word. */
export function SideWord({ side, figure = false, short = false }: { side: Side; figure?: boolean; short?: boolean }) {
  return (
    <span className={`side-word ${side === 0 ? "up" : "down"}`}>
      {figure ? <SideFigure side={side} size={14} /> : <span aria-hidden>{side === 0 ? "▲" : "▼"}</span>}
      {short ? (side === 0 ? "UP" : "DN") : side === 0 ? "UP" : "DOWN"}
    </span>
  );
}

/** SAGITTA in Cinzel with .broker in mono copper: the wordmark as live text, per the brand README. */
export function Wordmark() {
  return (
    <span className="wordmark-text">
      <b>SAGITTA</b>
      <i>.broker</i>
    </span>
  );
}

/** Which monogram a market wears: stocks have their own, then feeds and pools. */
export const markKind = (v: { kind: MarketKind; category: Category }): MarkKind => (v.category === "stock" ? "stock" : v.kind);
export type MarkKind = MarketKind | "coin" | "stock";

/**
 * A token's monogram: no external images. Pool markets (memecoins) in copper, crypto feeds in lavender, and stocks as
 * a lavender ticker plate, filled, so a stock reads as one at a glance.
 */
export function TokenMark({ ticker, kind, size = 28 }: { ticker: string; kind: MarkKind; size?: number }) {
  const letters = ticker.replace(/[^A-Za-z0-9]/g, "").slice(0, ticker.length > 4 ? 2 : 3).toUpperCase();
  return (
    <span className={`tokmark ${kind === "stock" ? "stock" : kind === "feed" ? "feed" : "pool"}`} style={{ width: size, height: size, fontSize: Math.max(8, size * (letters.length > 2 ? 0.3 : 0.38)) }} aria-hidden>
      {letters}
    </span>
  );
}
