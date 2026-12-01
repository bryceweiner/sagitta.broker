// The slice of opentype.js 2.0 that the brand tools use. The package ships no types, and
// @types/opentype.js describes 1.x, whose toPathData took a number instead of options.
declare module "opentype.js" {
  export interface PathDataOptions {
    decimalPlaces?: number;
    optimize?: boolean;
    /** 2.0 flips Y by default; glyph paths from getPath are already in screen space. */
    flipY?: boolean;
  }
  export interface BoundingBox {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  }
  /** One drawing command of a path, in the coordinates getPath placed it at. */
  export interface PathCommand {
    type: "M" | "L" | "Q" | "C" | "Z";
    x?: number;
    y?: number;
    x1?: number;
    y1?: number;
    x2?: number;
    y2?: number;
  }
  export interface Path {
    commands: PathCommand[];
    toPathData(options?: PathDataOptions): string;
    getBoundingBox(): BoundingBox;
  }
  export interface Glyph {
    name: string | null;
    advanceWidth?: number;
    getPath(x?: number, y?: number, fontSize?: number): Path;
  }
  export interface Font {
    unitsPerEm: number;
    ascender: number;
    descender: number;
    tables: { os2: { sCapHeight: number; sxHeight: number }; name: Record<string, Record<string, string>> };
    charToGlyph(char: string): Glyph;
    getKerningValue(left: Glyph, right: Glyph): number;
  }
  export function parse(buffer: ArrayBuffer): Font;
}
