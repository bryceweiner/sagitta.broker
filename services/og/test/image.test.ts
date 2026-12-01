import { describe, expect, test } from "bun:test";
import { MAX_IMAGE_SIDE, safeImage } from "../src/cards/market";
import { KOI } from "../src/fixtures";
import { imageSize } from "../src/image";
import { cardSvg } from "../src/render";

const u16le = (n: number) => [n & 0xff, n >> 8];
const u16be = (n: number) => [n >> 8, n & 0xff];
const u32be = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const bytes = (...parts: number[][]) => new Uint8Array(parts.flat());
const dataUri = (type: string, b: Uint8Array) => `data:image/${type};base64,${Buffer.from(b).toString("base64")}`;

/** A PNG's signature and IHDR: all safeImage reads. */
const png = (w: number, h: number) =>
  bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], u32be(13), [0x49, 0x48, 0x44, 0x52], u32be(w), u32be(h), [8, 6, 0, 0, 0], u32be(0));

/** A GIF: a screen, a graphic control extension, then one frame per size, then the trailer (unless cut). */
function gif(screen: [number, number], frames: [number, number][], trailer = true) {
  const parts = [[...new TextEncoder().encode("GIF89a")], u16le(screen[0]), u16le(screen[1]), [0x80, 0, 0], [0, 0, 0, 255, 255, 255]];
  for (const [w, h] of frames) {
    parts.push([0x21, 0xf9, 0x04, 0x01, 0, 0, 0, 0x00]);
    parts.push([0x2c], u16le(0), u16le(0), u16le(w), u16le(h), [0x00], [0x02, 0x02, 0x44, 0x01, 0x00]);
  }
  if (trailer) parts.push([0x3b]);
  return bytes(...parts);
}

/** A JPEG: SOI, an APP0 segment, then SOF0 with the size, then the scan. */
const jpeg = (w: number, h: number, before: number[][] = []) =>
  bytes([0xff, 0xd8], [0xff, 0xe0], u16be(16), [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0], ...before, [0xff, 0xc0], u16be(17), [8], u16be(h), u16be(w), [3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1], [0xff, 0xda]);

// The well-known 1 × 1 GIF and a real 1 × 1 PNG.
const GIF_1X1 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4P3HifwAImgO2XfL6kQAAAABJRU5ErkJggg==";

describe("imageSize", () => {
  test("reads PNG, GIF and JPEG headers", () => {
    expect(imageSize(png(160, 90), "png")).toEqual({ w: 160, h: 90 });
    expect(imageSize(Buffer.from(PNG_1X1, "base64"), "png")).toEqual({ w: 1, h: 1 });
    expect(imageSize(Buffer.from(GIF_1X1, "base64"), "gif")).toEqual({ w: 1, h: 1 });
    expect(imageSize(gif([160, 160], [[160, 160]]), "gif")).toEqual({ w: 160, h: 160 });
    expect(imageSize(jpeg(160, 120), "jpeg")).toEqual({ w: 160, h: 120 });
    // Fill bytes and a restart marker before the frame header.
    expect(imageSize(jpeg(64, 32, [[0xff, 0xff], [0xff, 0xd0]]), "jpeg")).toEqual({ w: 64, h: 32 });
  });

  test("a GIF is as large as its largest frame, whatever its screen says", () => {
    expect(imageSize(gif([16, 16], [[16, 16], [4000, 3000]]), "gif")).toEqual({ w: 4000, h: 3000 });
  });

  test("bytes of another type, cut short, or with no size are refused", () => {
    expect(imageSize(png(10, 10), "gif")).toBeNull();
    expect(imageSize(png(10, 10), "jpeg")).toBeNull();
    expect(imageSize(jpeg(10, 10), "png")).toBeNull();
    expect(imageSize(png(10, 10).subarray(0, 20), "png")).toBeNull();
    expect(imageSize(png(0, 10), "png")).toBeNull();
    expect(imageSize(gif([16, 16], [[16, 16]], false), "gif")).toBeNull();
    expect(imageSize(gif([16, 16], [[16, 16]]).subarray(0, 30), "gif")).toBeNull();
    expect(imageSize(jpeg(10, 0), "jpeg")).toBeNull();
    // A scan before any frame header.
    expect(imageSize(bytes([0xff, 0xd8, 0xff, 0xda, 0, 2]), "jpeg")).toBeNull();
    expect(imageSize(new Uint8Array(0), "png")).toBeNull();
  });
});

describe("safeImage", () => {
  test(`token images up to ${MAX_IMAGE_SIDE} px a side pass`, () => {
    for (const src of [
      dataUri("png", png(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE)),
      dataUri("jpeg", jpeg(160, 160)),
      `data:image/gif;base64,${GIF_1X1}`,
      `data:image/png;base64,${PNG_1X1}`,
    ]) {
      expect(safeImage(src)).toBe(src);
    }
  });

  test("a small file that declares a huge bitmap is refused before anything decodes it", () => {
    expect(safeImage(dataUri("png", png(MAX_IMAGE_SIDE + 1, 1)))).toBeNull();
    expect(safeImage(dataUri("png", png(40_000, 40_000)))).toBeNull();
    expect(safeImage(dataUri("jpeg", jpeg(1000, 1000)))).toBeNull();
    expect(safeImage(dataUri("gif", gif([16, 16], [[16, 16], [16, 4000]])))).toBeNull();
  });

  test("the declared type must match the bytes", () => {
    expect(safeImage(dataUri("jpeg", png(16, 16)))).toBeNull();
    expect(safeImage(dataUri("gif", jpeg(16, 16)))).toBeNull();
    expect(safeImage("data:image/png;base64,AAAA")).toBeNull();
  });

  test("a refused image leaves the card's letter mark in its place", async () => {
    const huge = dataUri("png", png(40_000, 40_000));
    const svg = await cardSvg({ kind: "market", data: { ...KOI, image: huge } });
    expect(svg).not.toContain(huge.slice(22, 60));
  });
});
