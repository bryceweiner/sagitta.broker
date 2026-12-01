// The code points a TrueType/OpenType font maps to a glyph, read from its cmap table (formats 4 and 12).
// The cards drop any character no loaded font can draw, instead of drawing a missing-glyph box.
// Platform-free: plain ES2022 over a byte array.

/** Every code point with a non-zero glyph in the font's Unicode cmap subtable. */
export function codePoints(font: Uint8Array): Set<number> {
  const v = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const numTables = v.getUint16(4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(v.getUint8(rec), v.getUint8(rec + 1), v.getUint8(rec + 2), v.getUint8(rec + 3));
    if (tag === "cmap") cmap = v.getUint32(rec + 8);
  }
  if (cmap < 0) throw new Error("font has no cmap table");

  // Prefer full Unicode (3,10 / 0,4 → format 12), then the BMP (3,1 / 0,3 → format 4).
  const subtables: { score: number; offset: number }[] = [];
  const n = v.getUint16(cmap + 2);
  for (let i = 0; i < n; i++) {
    const rec = cmap + 4 + i * 8;
    const platform = v.getUint16(rec);
    const encoding = v.getUint16(rec + 2);
    const offset = cmap + v.getUint32(rec + 4);
    const format = v.getUint16(offset);
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (!unicode || (format !== 4 && format !== 12)) continue;
    subtables.push({ score: format === 12 ? 2 : 1, offset });
  }
  subtables.sort((a, b) => b.score - a.score);
  const best = subtables[0];
  if (!best) throw new Error("font has no Unicode cmap subtable");
  return v.getUint16(best.offset) === 12 ? format12(v, best.offset) : format4(v, best.offset);
}

function format4(v: DataView, at: number): Set<number> {
  const out = new Set<number>();
  const segs = v.getUint16(at + 6) / 2;
  const ends = at + 14;
  const starts = ends + segs * 2 + 2;
  const deltas = starts + segs * 2;
  const rangeOffsets = deltas + segs * 2;
  for (let s = 0; s < segs; s++) {
    const end = v.getUint16(ends + s * 2);
    const start = v.getUint16(starts + s * 2);
    const delta = v.getInt16(deltas + s * 2);
    const ro = v.getUint16(rangeOffsets + s * 2);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let glyph: number;
      if (ro === 0) glyph = (c + delta) & 0xffff;
      else {
        const g = v.getUint16(rangeOffsets + s * 2 + ro + (c - start) * 2);
        glyph = g === 0 ? 0 : (g + delta) & 0xffff;
      }
      if (glyph !== 0) out.add(c);
    }
  }
  return out;
}

function format12(v: DataView, at: number): Set<number> {
  const out = new Set<number>();
  const groups = v.getUint32(at + 12);
  for (let i = 0; i < groups; i++) {
    const g = at + 16 + i * 12;
    const start = v.getUint32(g);
    const end = v.getUint32(g + 4);
    const glyph = v.getUint32(g + 8);
    for (let c = start; c <= end; c++) if (glyph + (c - start) !== 0) out.add(c);
  }
  return out;
}
