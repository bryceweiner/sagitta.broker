// A few hand-written SVG primitives for the backtest charts: no library. Colours are roles defined once in a <style>
// block with a dark-mode override (the dataviz reference palette's first categorical slots, recessive grid and axes).
// Marks carry native <title> tooltips, so hovering a dot, bar or day marker in a browser shows its value.

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Light values on the classes themselves (renderers without CSS custom properties still draw them); the media block
// restates the same classes with the dark steps.
const STYLE = `
  .bg { fill: #fcfcfb; }
  text { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; fill: #52514e; font-size: 11px; }
  .title { fill: #0b0b0b; font-size: 15px; font-weight: 600; }
  .sub { fill: #52514e; font-size: 12px; }
  .panel { fill: #0b0b0b; font-size: 12px; font-weight: 600; }
  .axis { stroke: #8a8984; stroke-width: 1; }
  .grid { stroke: #e4e3df; stroke-width: 1; }
  .ref { stroke: #8a8984; stroke-width: 1; stroke-dasharray: 3 3; }
  .line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
  .dash { stroke-dasharray: 5 3; }
  .s1 { stroke: #2a78d6; } .s2 { stroke: #eb6834; } .s3 { stroke: #1baf7a; } .s4 { stroke: #eda100; }
  .f1 { fill: #2a78d6; } .f2 { fill: #eb6834; } .f3 { fill: #1baf7a; } .f4 { fill: #eda100; }
  .ft0 { fill: #e4e3df; } .ft1 { fill: #86b6ef; } .ft2 { fill: #3987e5; } .ft3 { fill: #1c5cab; }
  .ring { stroke: #fcfcfb; stroke-width: 2; }
  .hit { fill: #000000; fill-opacity: 0; }
  @media (prefers-color-scheme: dark) {
    .bg { fill: #1a1a19; }
    text, .sub { fill: #c3c2b7; }
    .title, .panel { fill: #f0efec; }
    .axis, .ref { stroke: #8f8e88; }
    .grid { stroke: #33332f; }
    .s1 { stroke: #3987e5; } .s2 { stroke: #d95926; } .s3 { stroke: #199e70; } .s4 { stroke: #c98500; }
    .f1 { fill: #3987e5; } .f2 { fill: #d95926; } .f3 { fill: #199e70; } .f4 { fill: #c98500; }
    .ft0 { fill: #383835; } .ft1 { fill: #184f95; } .ft2 { fill: #2a78d6; } .ft3 { fill: #86b6ef; }
    .ring { stroke: #1a1a19; }
  }
`;

export function doc(width: number, height: number, title: string, subtitle: string, body: string[]): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="t d">`,
    `<title id="t">${esc(title)}</title><desc id="d">${esc(subtitle)}</desc>`,
    `<style>${STYLE}</style>`,
    `<rect class="bg" width="${width}" height="${height}"/>`,
    `<text class="title" x="16" y="26">${esc(title)}</text>`,
    `<text class="sub" x="16" y="44">${esc(subtitle)}</text>`,
    ...body,
    "</svg>",
  ].join("\n");
}

export type Scale = ((v: number) => number) & { ticks: number[]; format: (v: number) => string };

export function linear(d0: number, d1: number, r0: number, r1: number, ticks: number[], format: (v: number) => string): Scale {
  const f = ((v: number) => r0 + ((v - d0) / (d1 - d0)) * (r1 - r0)) as Scale;
  f.ticks = ticks;
  f.format = format;
  return f;
}

export function log10Scale(d0: number, d1: number, r0: number, r1: number, format: (v: number) => string): Scale {
  const l0 = Math.log10(d0);
  const l1 = Math.log10(d1);
  const f = ((v: number) => r0 + ((Math.log10(Math.max(v, d0)) - l0) / (l1 - l0)) * (r1 - r0)) as Scale;
  const ticks: number[] = [];
  for (let e = Math.ceil(l0); e <= Math.floor(l1); e++) ticks.push(10 ** e);
  f.ticks = ticks;
  f.format = format;
  return f;
}

export const fmtNum = (v: number) =>
  v >= 1000 ? `${v / 1000}k` : v >= 1 ? `${v}` : v >= 0.01 ? `${+v.toFixed(3)}` : v.toExponential(0);
export const fmtPct = (v: number) => `${+(v * 100).toFixed(v < 0.01 ? 2 : 0)}%`;
export const fmtDay = (t: number) => {
  const d = new Date(t * 1000);
  return `${d.toLocaleString("en", { month: "short", timeZone: "UTC" })} ${d.getUTCDate()}`;
};

/** Horizontal gridlines with left labels; a baseline on the x side. */
export function yAxis(y: Scale, x0: number, x1: number): string[] {
  const out: string[] = [];
  for (const t of y.ticks) {
    const py = y(t);
    out.push(`<line class="grid" x1="${x0}" x2="${x1}" y1="${py}" y2="${py}"/>`);
    out.push(`<text x="${x0 - 4}" y="${py + 3.5}" text-anchor="end">${esc(y.format(t))}</text>`);
  }
  return out;
}

export function xAxis(x: Scale, y0: number): string[] {
  const out: string[] = [];
  for (const t of x.ticks) {
    const px = x(t);
    out.push(`<line class="axis" x1="${px}" x2="${px}" y1="${y0}" y2="${y0 + 4}"/>`);
    out.push(`<text x="${px}" y="${y0 + 18}" text-anchor="middle">${esc(x.format(t))}</text>`);
  }
  return out;
}

/** A polyline; NaN or non-finite y values break the line. */
export function path(xs: number[], ys: number[], cls: string): string {
  const parts: string[] = [];
  let pen = false;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i]!;
    const y = ys[i]!;
    if (!Number.isFinite(y) || !Number.isFinite(x)) {
      pen = false;
      continue;
    }
    parts.push(`${pen ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`);
    pen = true;
  }
  return parts.length ? `<path class="line ${cls}" d="${parts.join("")}"/>` : "";
}

export function legend(x: number, y: number, items: { label: string; cls: string; dash?: boolean; dot?: boolean }[]): string[] {
  const out: string[] = [];
  let cx = x;
  for (const it of items) {
    if (it.dot) out.push(`<circle cx="${cx + 6}" cy="${y - 4}" r="5" class="${it.cls.replace("s", "f")} ring"/>`);
    else out.push(`<line class="line ${it.cls}${it.dash ? " dash" : ""}" x1="${cx}" x2="${cx + 18}" y1="${y - 4}" y2="${y - 4}"/>`);
    out.push(`<text x="${cx + 24}" y="${y}">${esc(it.label)}</text>`);
    cx += 30 + it.label.length * 6.2;
  }
  return out;
}

/** An invisible hover target carrying a tooltip. */
export const hit = (x: number, y: number, r: number, tip: string) =>
  `<circle class="hit" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}"><title>${esc(tip)}</title></circle>`;
