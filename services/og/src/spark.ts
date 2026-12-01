// A little line chart of the last 24 h of readings, drawn as a standalone SVG passed to satori as an
// image, so the fill gradient and the dashed 24 h-ago baseline never depend on satori's inline-SVG conversion;
// long series are thinned per bucket keeping each bucket's low and high, so a pushed spike still shows.
import type { PricePoint } from "./types";
import { h, type El } from "./el";
import { C } from "./theme";

const MAX_POINTS = 240;

/** Finite, positive, time-ordered points, thinned to at most `max` with each bucket's extremes kept. */
export function thin(series: readonly PricePoint[], max = MAX_POINTS): PricePoint[] {
  const pts = series.filter((p) => Number.isFinite(p.t) && Number.isFinite(p.p) && p.p > 0).slice().sort((a, b) => a.t - b.t);
  if (pts.length <= max) return pts;
  const buckets = Math.floor(max / 2);
  const out: PricePoint[] = [];
  for (let b = 0; b < buckets; b++) {
    const lo = Math.floor((b * pts.length) / buckets);
    const hi = Math.floor(((b + 1) * pts.length) / buckets);
    let min = pts[lo]!;
    let maxP = pts[lo]!;
    for (let i = lo; i < hi; i++) {
      const p = pts[i]!;
      if (p.p < min.p) min = p;
      if (p.p > maxP.p) maxP = p;
    }
    if (min === maxP) out.push(min);
    else out.push(...(min.t <= maxP.t ? [min, maxP] : [maxP, min]));
  }
  const last = pts[pts.length - 1]!;
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

/** The chart as an SVG document, or null with fewer than two usable points. Deterministic for a given input. */
export function sparkSvg(series: readonly PricePoint[], w: number, hgt: number, stroke: string = C.accent): string | null {
  const pts = thin(series);
  if (pts.length < 2) return null;
  const pad = 6;
  const lo = Math.min(...pts.map((p) => p.p));
  const hi = Math.max(...pts.map((p) => p.p));
  const t0 = pts[0]!.t;
  const span = Math.max(1, pts[pts.length - 1]!.t - t0);
  const x = (p: PricePoint) => pad + ((p.t - t0) / span) * (w - pad * 2);
  const y = (p: PricePoint) => (hi === lo ? hgt / 2 : pad + (1 - (p.p - lo) / (hi - lo)) * (hgt - pad * 2));
  const f = (n: number) => n.toFixed(1);
  const line = pts.map((p, i) => `${i === 0 ? "M" : "L"}${f(x(p))} ${f(y(p))}`).join("");
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  const area = `${line}L${f(x(last))} ${hgt}L${f(x(first))} ${hgt}Z`;
  const base = f(y(first));
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${hgt}" viewBox="0 0 ${w} ${hgt}">`,
    `<defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0" stop-color="${stroke}" stop-opacity="0.26"/><stop offset="1" stop-color="${stroke}" stop-opacity="0"/>`,
    `</linearGradient></defs>`,
    `<path d="${area}" fill="url(#fill)"/>`,
    `<path d="M${pad} ${base}L${w - pad} ${base}" stroke="${C.ruleBright}" stroke-width="2" stroke-dasharray="6 8" fill="none"/>`,
    `<path d="${line}" stroke="${stroke}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round" fill="none"/>`,
    `<circle cx="${f(x(last))}" cy="${f(y(last))}" r="5" fill="${C.accentHi}"/>`,
    `</svg>`,
  ].join("");
}

/** The chart as a satori node, or null. */
export function spark(series: readonly PricePoint[] | undefined, w: number, hgt: number, stroke?: string): El | null {
  const svg = series ? sparkSvg(series, w, hgt, stroke) : null;
  if (!svg) return null;
  return h("img", { src: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`, width: w, height: hgt });
}
