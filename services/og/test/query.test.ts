import { describe, expect, test } from "bun:test";
import { CARD_CACHE, CARD_CACHE_TAGGED, cardCacheControl, parseCardQuery, placeholderCard } from "../src/query";

const A = "0x5a9177aB0c1D2e3F405162738495a6B7c8D9e0F1";
const q = (s: string) => parseCardQuery(new URLSearchParams(s));

describe("parseCardQuery (og.ts's order)", () => {
  test.each([
    ["", { kind: "site" }],
    ["m=pons", { kind: "market", key: "pons", side: null, owner: null, tag: null }],
    [`m=pons&side=1&owner=${A}`, { kind: "market", key: "pons", side: "down", owner: A, tag: null }],
    [`m=pons&side=up&owner=${A}&v=r12`, { kind: "market", key: "pons", side: "up", owner: A, tag: "r12" }],
    ["m=pons&side=1", { kind: "market", key: "pons", side: null, owner: null, tag: null }],
    [`m=pons&owner=${A}`, { kind: "market", key: "pons", side: null, owner: null, tag: null }],
    [`owner=${A}`, { kind: "wallet", owner: A, tag: null }],
    [`owner=${A}&v=7`, { kind: "wallet", owner: A, tag: "7" }],
    // `v` is only ever a state tag: alone, or with an address, it asks for nothing
    [`v=${A}&ref=${A}`, { kind: "site" }],
    ["v=not-an-address", { kind: "site" }],
    // unknown parameters are ignored
    ["war=7", { kind: "site" }],
    ["war=3&m=pons", { kind: "market", key: "pons", side: null, owner: null, tag: null }],
    ["meta=1&s=5", { kind: "meta" }],
    ["m=../../etc", { kind: "site" }],
    ["m=pons&v=x%26y", { kind: "market", key: "pons", side: null, owner: null, tag: null }],
    // the slug forms (packages/sdk names.ts): a feed's lead, a feed sibling by its tag, a coin market by its tag
    ["m=eth-usd", { kind: "market", key: "eth-usd", side: null, owner: null, tag: null }],
    ["m=eth-usd-e71100000002&v=r3", { kind: "market", key: "eth-usd-e71100000002", side: null, owner: null, tag: "r3" }],
    [`m=pons-2b3c4d5e6f70&side=0&owner=${A}`, { kind: "market", key: "pons-2b3c4d5e6f70", side: "up", owner: A, tag: null }],
    [`m=${A}`, { kind: "market", key: A, side: null, owner: null, tag: null }],
    ["owner=0x123", { kind: "site" }],
  ])("?%s", (s, want) => {
    expect(q(s)).toEqual(want as ReturnType<typeof q>);
  });

  test("a plain record works as well as URLSearchParams", () => {
    expect(parseCardQuery({ m: "pons", side: "0", owner: A })).toEqual({ kind: "market", key: "pons", side: "up", owner: A, tag: null });
    expect(parseCardQuery({})).toEqual({ kind: "site" });
  });
});

describe("cache headers and placeholders", () => {
  test("a state tag makes the image immutable", () => {
    expect(cardCacheControl(q("m=pons"))).toBe(CARD_CACHE);
    expect(cardCacheControl(q("m=pons&v=r1"))).toBe(CARD_CACHE_TAGGED);
    expect(cardCacheControl(q(`owner=${A}&v=b1`))).toBe(CARD_CACHE_TAGGED);
    expect(cardCacheControl(q(""))).toBe(CARD_CACHE);
  });

  test("cards not drawn yet get a branded site card; drawn ones get none", () => {
    expect(placeholderCard(q("meta=1"))).toMatchObject({ kind: "site", data: { eyebrow: "Where our own bot trades" } });
    expect(placeholderCard(q("m=pons"))).toBeNull();
    expect(placeholderCard(q(`owner=${A}`))).toBeNull();
    expect(placeholderCard(q(""))).toBeNull();
  });

  test("a placeholder is one card whatever the query, so a million variants are one render and one cache entry", () => {
    expect(placeholderCard(q("meta=1&s=5"))).toEqual(placeholderCard(q("meta=1&s=6")));
  });
});
