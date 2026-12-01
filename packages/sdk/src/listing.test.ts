// Replays contracts/test/vectors/listing.json, which contracts/test/unit/ListingVectors.t.sol replays against
// ListingLib.sol, plus independent checks of the hashing and the name bounds.

import { describe, expect, test } from "bun:test";
import * as L from "./listing";
import type { Hex } from "./market";

type Row = Record<string, string | boolean>;
const vectors = (await Bun.file(`${import.meta.dir}/../../../contracts/test/vectors/listing.json`).json()) as Record<
  string,
  Row[]
>;

function rows(name: string, atLeast: number): Row[] {
  const r = vectors[name];
  expect(r, name).toBeDefined();
  expect(r!.length, name).toBeGreaterThan(atLeast);
  return r!;
}

function bytes(hex: string): Uint8Array {
  const body = hex.slice(2);
  const out = new Uint8Array(body.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(body.slice(2 * i, 2 * i + 2), 16);
  return out;
}

describe("listing vectors", () => {
  test("coinKey", () => {
    for (const r of rows("coinKey", 40)) expect(L.coinKey(r.coin as Hex)).toBe(r.key as Hex);
  });

  test("feedId and proxyOf", () => {
    for (const r of rows("feedId", 40)) {
      expect(L.feedId(r.proxy as Hex)).toBe(r.id as Hex);
      expect(L.proxyOf(r.id as Hex)).toBe(r.proxy as Hex);
    }
  });

  test("isFeedId", () => {
    for (const r of rows("isFeedId", 100)) expect(L.isFeedId(r.id as Hex)).toBe(r.isFeed as boolean);
  });

  test("marketSalt", () => {
    for (const r of rows("marketSalt", 40)) expect(L.marketSalt(r.listingKey as Hex, BigInt(r.nonce as string))).toBe(r.salt as Hex);
  });

  test("sanitizeSymbol", () => {
    for (const r of rows("sanitizeSymbol", 60)) expect(L.sanitizeSymbol(bytes(r.raw as string))).toBe(r.sym as string);
  });

  test("sideNames", () => {
    for (const r of rows("sideNames", 20)) {
      expect(L.sideNames(r.sym as string)).toEqual({
        upName: r.upName as string,
        upSymbol: r.upSymbol as string,
        downName: r.downName as string,
        downSymbol: r.downSymbol as string,
      });
    }
  });
});

describe("epochs (fix round 4, core.md §5.12)", () => {
  test("epochNames", () => {
    for (const r of rows("epochNames", 200)) {
      expect(L.epochNames(r.name0 as string, r.symbol0 as string, BigInt(r.n as string))).toEqual({
        name: r.name as string,
        symbol: r.symbol as string,
      });
    }
  });

  test("epochSalt", () => {
    for (const r of rows("epochSalt", 19)) {
      expect(L.epochSalt(Number(r.side) as 0 | 1, BigInt(r.n as string))).toBe(r.salt as Hex);
    }
  });

  test("every epoch name fits 31 bytes, keeps its epoch whole and the stem's start, and the salt's first 20 bytes are 0", () => {
    for (const r of rows("epochNames", 200)) {
      const name = r.name as string;
      const symbol = r.symbol as string;
      expect(name.length).toBeLessThanOrEqual(L.TOKEN_NAME_MAX);
      expect(symbol.length).toBeLessThanOrEqual(L.TOKEN_NAME_MAX);
      expect(name.endsWith(` #${r.n as string}`)).toBe(true);
      expect(symbol.endsWith(r.n as string)).toBe(true);
      expect((r.name0 as string).startsWith(name.slice(0, name.length - ` #${r.n as string}`.length))).toBe(true);
    }
    expect(L.epochSalt(1, 0xffff_ffffn).slice(2, 42)).toBe("00".repeat(20));
    expect(() => L.epochSalt(0, 1n << 32n)).toThrow(RangeError);
    expect(() => L.epochNames("Sagitta ÜBER UP", "UBERUP", 1n)).toThrow(RangeError);
  });
});

describe("listing helpers", () => {
  test("keccak of abi.encode(0, 0) is the well-known 64-zero-byte hash", () => {
    expect(L.marketSalt(`0x${"00".repeat(32)}`, 0n)).toBe(
      "0xad3228b676f7d3cd4284a5443f17f1962b36e491b30a40b2405849e597ba5fb5",
    );
  });

  test("the feed tag is SAGITTA.FEED", () => {
    expect(new TextDecoder().decode(bytes(L.FEED_TAG))).toBe("SAGITTA.FEED");
    expect(L.feedId("0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9")).toBe(
      "0x534147495454412e4645454478f3556b67e17df817d51ef5a990cdaf09e8d3a9",
    );
  });

  test("every stem is 1-12 letters or digits and every name packs into 31 bytes", () => {
    for (const r of rows("sanitizeSymbol", 60)) {
      const sym = L.sanitizeSymbol(bytes(r.raw as string));
      expect(sym).toMatch(/^[A-Za-z0-9]{1,12}$/);
      const n = L.sideNames(sym);
      for (const s of [n.upName, n.upSymbol, n.downName, n.downSymbol]) expect(s.length).toBeLessThanOrEqual(31);
    }
  });

  test("inputs outside their Solidity types throw", () => {
    expect(() => L.coinKey("0x1234")).toThrow(RangeError);
    expect(() => L.marketSalt(`0x${"00".repeat(32)}`, 1n << 32n)).toThrow(RangeError);
    expect(() => L.proxyOf("0x00")).toThrow(RangeError);
  });
});
