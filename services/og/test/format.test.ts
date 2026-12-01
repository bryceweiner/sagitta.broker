import { describe, expect, test } from "bun:test";
import { age, amount, compact, hype, lev, money, payout, pct, price, quoteName, short, small, until, usd } from "../src/format";
import { plain } from "../src/text";
import { thin, sparkSvg } from "../src/spark";

describe("numbers (usd, money, lev, fmtPct, fmtAge)", () => {
  test.each([
    [0.00004123, "0.0₄4123"],
    [0.000000412, "0.0₆4120"], // fixed significant digits; amount() trims

    [0.004123, "0.004123"],
    [0.4123, "0.4123"],
    [0.99996, "1.000"],
  ])("small(%p)", (x, want) => expect(small(x)).toBe(want));

  test.each([
    [12_345.6, "12,346"],
    [123.45, "123.5"],
    [12.3456, "12.35"],
    [2.5, "2.5"],
    [1.0004, "1"],
    [0.75, "0.75"],
    [0.0315, "0.0315"],
    [3_400_000, "3.40M"],
  ])("amount(%p)", (x, want) => expect(amount(x)).toBe(want));

  test("hype, usd, money and price", () => {
    expect(hype(12.3456)).toBe("12.35 HYPE");
    expect(hype(-0.5)).toBe("−0.5 HYPE");
    expect(hype(0)).toBe("0 HYPE");
    expect(hype(null)).toBe("—");
    expect(hype(Number.NaN)).toBe("—");
    expect(usd(2325.814)).toBe("$2,325.81");
    expect(usd(0.0000412)).toBe("$0.0₄4120");
    expect(money(10_038.93)).toBe("$10,038.93");
    expect(money(0.5)).toBe("$0.50");
    expect(price(395.46, "USD")).toBe("$395.46");
    expect(price(0.0000427, "HYPE")).toBe("0.0₄427 HYPE");
    // a quote market prices in its quote token: USDG reads in dollars, cbBTC in bitcoin
    expect(price(0.0063, "USDG")).toBe("$0.006300");
    expect(price(0.0000427, "CBBTC")).toBe("0.0₄427 BTC");
    expect(quoteName("CBBTC")).toBe("cbBTC");
    expect(quoteName("USDG")).toBe("USDG");
  });

  test("leverage now and its text", () => {
    expect(payout(100, 12.3456, 3.2104)).toBeCloseTo(26.004, 3);
    expect(payout(100, 0, 1)).toBeNaN(); // an empty side earns nothing in Sagitta
    expect(payout(100, 1, 0)).toBe(0);
    expect(lev(26.004)).toBe("26×");
    expect(lev(4.25)).toBe("4.3×");
    expect(lev(1234.5)).toBe("1,235×");
    expect(lev(Infinity)).toBe(">10,000×");
    expect(lev(Number.NaN)).toBe("—");
  });

  test("percentages, ages and waits", () => {
    expect(pct(0.1234)).toBe("+12.3%");
    expect(pct(-0.0805)).toBe("−8.05%");
    expect(pct(1.5)).toBe("+150%");
    expect(pct(0.00001)).toBe("0.00%");
    expect(pct(100)).toBe(">9,999%");
    expect(pct(null)).toBe("—");
    expect(age(45)).toBe("45 s");
    expect(age(140)).toBe("2 min");
    expect(age(5 * 3600)).toBe("5 h");
    expect(age(2.5 * 86_400)).toBe("2.5 d");
    expect(until(41 * 3600)).toBe("41 h");
    expect(until(100)).toBe("2 min");
    expect(until(4 * 86_400)).toBe("4.0 d");
    expect(compact(864_196.9)).toBe("864K");
    expect(compact(12_345)).toBe("12.3K");
  });

  test("short addresses", () => {
    expect(short("0x5a9177aB0c1D2e3F405162738495a6B7c8D9e0F1")).toBe("0x5a91…e0F1");
    expect(short("pons")).toBe("pons");
  });
});

describe("text", () => {
  test("plain() strips controls, bidi and zero-width characters, collapses space and caps length", () => {
    expect(plain("  PE\u200bPE\u202e \n\t COIN\u0000 ", 20)).toBe("PEPE COIN");
    expect(plain("foo\nbar", 20)).toBe("foo bar");
    expect(plain("ABCDEFGHIJ", 5)).toBe("ABCD…");
    expect(plain("e\u0301", 5)).toBe("é");
  });

  test("plain() drops every invisible range, astral tags and variation selectors included", () => {
    const invisible = "\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200d\u202e\u2066\u3164\ufe0f\ufeff\uffa0\ufffb\u{e0041}\u{e0100}\u{e01ef}";
    expect(plain(`P${invisible}EPE`, 20)).toBe("PEPE");
    expect(plain("A\u{1f438}B", 20)).toBe("A\u{1f438}B"); // an emoji is visible: the fonts drop it on cards, the tags keep it
  });
});

describe("sparkline", () => {
  test("needs two usable points", () => {
    expect(sparkSvg([], 100, 50)).toBeNull();
    expect(sparkSvg([{ t: 1, p: 1 }], 100, 50)).toBeNull();
    expect(sparkSvg([{ t: 1, p: 1 }, { t: 2, p: Number.NaN }], 100, 50)).toBeNull();
    expect(sparkSvg([{ t: 2, p: 1 }, { t: 1, p: 2 }], 100, 50)).toContain("<path");
  });

  test("a flat series draws a level line; long series are thinned keeping spikes", () => {
    expect(sparkSvg([{ t: 1, p: 5 }, { t: 2, p: 5 }], 100, 50)).toContain("M6.0 25.0L94.0 25.0");
    const long = Array.from({ length: 5000 }, (_, i) => ({ t: i, p: i === 2500 ? 99 : 1 }));
    const thinned = thin(long);
    expect(thinned.length).toBeLessThanOrEqual(241);
    expect(thinned.some((p) => p.p === 99)).toBe(true);
    expect(thinned[thinned.length - 1]).toEqual(long[long.length - 1]!);
  });
});
