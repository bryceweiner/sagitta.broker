// The satori element helpers (h, row, col, txt, display, mono, meta). Changes: Sagitta's families and palette;
// `meta` is the house micro-label (mono, uppercase, tracked 0.18 em); the ▲/▼ glyph is drawn, not typed.
import { C, F, TRACK } from "./theme";

/** A satori node: what JSX would produce, without React. */
export type El = { type: string; props: Record<string, unknown> };
export type Kid = El | string | null | undefined | false;
type Style = Record<string, unknown>;

export function h(type: string, props: Record<string, unknown> = {}, ...children: Kid[]): El {
  const kids = children.filter((c): c is El | string => c !== null && c !== undefined && c !== false);
  return { type, props: kids.length === 0 ? props : { ...props, children: kids.length === 1 ? kids[0] : kids } };
}

export const row = (style: Style, ...kids: Kid[]) => h("div", { style: { display: "flex", flexDirection: "row", ...style } }, ...kids);
export const col = (style: Style, ...kids: Kid[]) => h("div", { style: { display: "flex", flexDirection: "column", ...style } }, ...kids);
export const txt = (s: string, style: Style) => h("div", { style: { display: "flex", ...style } }, s);

/** Cinzel 700: tickers and headlines, at 28 px and up (the brand's floor for display type). */
export const display = (s: string, size: number, color: string = C.textPrimary, style: Style = {}) =>
  txt(s, {
    fontFamily: F.display,
    fontWeight: 700,
    fontSize: Math.max(28, size),
    lineHeight: 1,
    letterSpacing: TRACK.display * size,
    color,
    ...style,
  });

/** IBM Plex Mono: numbers and addresses. */
export const mono = (s: string, size: number, color: string = C.textMono, weight: 400 | 600 = 600, style: Style = {}) =>
  txt(s, { fontFamily: F.mono, fontWeight: weight, fontSize: size, lineHeight: 1.1, color, ...style });

/**
 * The house micro-label: mono, uppercase, tracked 0.18 em, in the secondary tier so it stays readable.
 * `upper: false` keeps the case, for labels that carry an address.
 */
export const micro = (s: string, color: string = C.textSecondary, size = 19, upper = true) =>
  txt(upper ? s.toUpperCase() : s, {
    fontFamily: F.mono,
    fontWeight: 600,
    fontSize: size,
    lineHeight: 1.2,
    letterSpacing: TRACK.micro * size,
    color,
  });

/** The micro-label size (≤ max) at which `s` fits `width`: each character takes 0.6 em plus 0.18 em of tracking. */
export const fitMicro = (s: string, width: number, max = 19, min = 14) =>
  Math.max(min, Math.min(max, Math.floor(width / ((0.6 + TRACK.micro) * [...s].length))));

/** Inter 400: running text. */
export const body = (s: string, size: number, color: string = C.textSecondary, style: Style = {}) =>
  txt(s, { fontFamily: F.body, fontWeight: 400, fontSize: size, lineHeight: 1.35, color, ...style });

/** ▲ or ▼ as a drawn triangle: IBM Plex Mono has no geometric shapes, and a drawn one sits on the baseline. */
export function tri(up: boolean, size: number, color: string): El {
  const d = up ? `M0 ${size}L${size / 2} 0L${size} ${size}Z` : `M0 0L${size} 0L${size / 2} ${size}Z`;
  return h("svg", { width: size, height: size, viewBox: `0 0 ${size} ${size}` }, h("path", { d, fill: color }));
}

/** A filled dot, for feed status. */
export function dot(size: number, color: string): El {
  return h("div", { style: { display: "flex", width: size, height: size, borderRadius: size / 2, background: color } });
}
