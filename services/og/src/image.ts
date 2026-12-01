// Pixel sizes from image headers, so a token logo is refused before anything decodes it. A 256 KiB PNG or GIF
// can declare tens of thousands of pixels a side, and resvg would allocate the whole bitmap inside the box's
// one process; reading the header bounds that first. Only the three types the cards accept.
// Platform-free: plain ES2022 (tsconfig.platform-free.json).

export type ImageType = "png" | "jpeg" | "gif";

export interface ImageSize {
  w: number;
  h: number;
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** IHDR's width and height. An APNG's frames must fit inside them, so they bound every frame. */
function png(b: Uint8Array): ImageSize | null {
  if (b.length < 24 || PNG_SIGNATURE.some((v, i) => b[i] !== v)) return null;
  if (b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null; // "IHDR"
  return { w: u32be(b, 16), h: u32be(b, 20) };
}

/** The colour table after a packed byte, if its flag (bit 7) is set: 3 × 2^(n+1) bytes. */
const table = (packed: number) => (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);

/** Skips a run of sub-blocks (a length byte, that many bytes, until a zero length); the index after it, or -1. */
function subBlocks(b: Uint8Array, i: number): number {
  while (i < b.length) {
    const n = b[i]!;
    if (n === 0) return i + 1;
    i += n + 1;
  }
  return -1;
}

/**
 * The largest of the logical screen and every frame. A frame's own size can exceed the screen's, and a decoder
 * allocates by the frame, so every image descriptor is read. A file that ends before its trailer is refused.
 */
function gif(b: Uint8Array): ImageSize | null {
  if (b.length < 13) return null;
  const sig = String.fromCharCode(...b.subarray(0, 6));
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;
  let w = u16le(b, 6);
  let h = u16le(b, 8);
  let i = 13 + table(b[10]!);
  while (i >= 0 && i < b.length) {
    const block = b[i]!;
    if (block === 0x3b) return { w, h }; // trailer
    if (block === 0x21) {
      i = i + 2 > b.length ? -1 : subBlocks(b, i + 2); // extension: introducer, label, sub-blocks
    } else if (block === 0x2c) {
      if (i + 10 > b.length) return null;
      w = Math.max(w, u16le(b, i + 5));
      h = Math.max(h, u16le(b, i + 7));
      const next = i + 10 + table(b[i + 9]!) + 1; // descriptor, local colour table, LZW code size
      i = next > b.length ? -1 : subBlocks(b, next);
    } else {
      return null;
    }
  }
  return null;
}

/** The first frame header (SOFn). A JPEG with no frame header before its scan, or a zero height, is refused. */
function jpeg(b: Uint8Array): ImageSize | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // standalone markers carry no length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image, or a scan, before any frame header
    const len = u16be(b, i + 2);
    if (len < 2) return null;
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) {
      if (i + 9 > b.length) return null;
      const size = { h: u16be(b, i + 5), w: u16be(b, i + 7) };
      return size.h > 0 ? size : null;
    }
    i += 2 + len;
  }
  return null;
}

/**
 * An image's width and height in pixels, read from the header of the declared type. Null when the bytes are not
 * that type, or the header is cut short.
 */
export function imageSize(bytes: Uint8Array, type: ImageType): ImageSize | null {
  const size = type === "png" ? png(bytes) : type === "gif" ? gif(bytes) : jpeg(bytes);
  return size && size.w > 0 && size.h > 0 ? size : null;
}
