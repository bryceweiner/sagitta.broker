// Every display helper's outputs, pinned (ETH in wei).

import { describe, expect, test } from "bun:test";
import * as F from "./format";

const E18 = 10n ** 18n;

describe("ETH and base units (fly-trader sol, solDelta, token)", () => {
  test("eth", () => {
    expect(F.eth(1_234_500_000_000_000_000n)).toBe("1.2345");
    expect(F.eth(0n)).toBe("0.00");
    expect(F.eth(-2_000_000_000_000_000n)).toBe("−0.002");
    // fly-trader rounds this to 12,345.68; amounts here truncate, so a balance never shows more than is held
    expect(F.eth(12_345_678_900_000_000_000_000n, 2)).toBe("12,345.67");
    expect(F.eth(null)).toBe("—");
    expect(F.eth("garbage")).toBe("—");
    expect(F.ethDelta(42_000_000_000_000_000n)).toBe("+0.042");
    expect(F.ethDelta(-10_000_000_000_000_000n)).toBe("−0.01");
    expect(F.ethDelta(0n)).toBe("0.00");
  });
  test("eth never shows a non-zero amount as zero", () => {
    expect(F.eth(400_000_000_000n)).toBe("0.0000004"); // a minimum mint's bounty share
    expect(F.eth(-400_000_000_000n)).toBe("−0.0000004");
    expect(F.eth(123_456_789_000n)).toBe("0.00000012"); // two significant digits, truncated
    expect(F.eth(1n)).toBe("0.000000000000000001");
    expect(F.eth(500_000_000_000_000_000n, 0)).toBe("0.5");
    expect(F.eth(1_500_000_000_000_000_000n, 0)).toBe("1");
    expect(F.eth(1_500_000_000_000_000_000n)).toBe("1.50");
    expect(F.eth(99_999_999_999_999_999n)).toBe("0.0999");
  });
  test("units (wei strings above 2^53)", () => {
    expect(F.units("412750000000000000123456789")).toBe("412,750,000");
    expect(F.units(1_500_000_000_000_000_000n)).toBe("1.5");
    expect(F.units("1234567", 6, 2)).toBe("1.23");
    expect(F.units("not a number")).toBe("—");
    expect(F.units("")).toBe("—");
    expect(F.units(null)).toBe("—");
  });
  test("units truncates (never rounds up) so a displayed minimum is never more than what is enforced", () => {
    expect(F.units(999_999_999_999_999_999n, 18, 2)).toBe("0.99");
    expect(F.units(1_999_999n, 6, 6)).toBe("1.999999");
    expect(F.units(19_999_999n, 6, 6)).toBe("19.999999");
  });
  test("units handles negatives, garbage and huge values", () => {
    expect(F.units(-1_500_000_000_000_000_000n)).toBe("−1.5");
    expect(F.units(-1n)).toBe("0"); // shows as zero, so no sign
    expect(F.units("0x10", 0)).toBe("16"); // BigInt reads hex strings: fine for relay wei strings, noted
    expect(F.units(2n ** 200n, 18, 0)).toMatch(/^[\d,]+$/);
  });
  test("unitsFloat is only approximate (USD maths), so nothing on chain may use it", () => {
    expect(F.unitsFloat(123456789012345678901234567n)).toBeCloseTo(123456789.0123456789, 3);
    expect(F.unitsFloat(1_500_000n, 6)).toBe(1.5);
  });
  test("formatUnits is exact and matches viem's output", () => {
    expect(F.formatUnits(0n, 18)).toBe("0");
    expect(F.formatUnits(1n, 18)).toBe("0.000000000000000001");
    expect(F.formatUnits(-1_500_000n, 6)).toBe("-1.5");
    expect(F.formatUnits(123n, 0)).toBe("123");
    expect(F.formatUnits(10n ** 30n, 18)).toBe("1000000000000");
    expect(() => F.formatUnits(1n, -1)).toThrow(RangeError);
    expect(() => F.formatUnits(1n, 1.5)).toThrow(RangeError);
  });
});

describe("parseAmount (fly-trader, with its 2026-09-25 audit fixes)", () => {
  test("plain decimals", () => {
    expect(F.parseAmount("1.5", 18)).toBe(1_500_000_000_000_000_000n);
    expect(F.parseAmount("1,000", 6)).toBe(1_000_000_000n);
    expect(F.parseAmount(".5", 6)).toBe(500_000n);
    expect(F.parseAmount("0", 18)).toBeNull();
    expect(F.parseAmount("-1", 18)).toBeNull();
    expect(F.parseAmount("1e5", 18)).toBeNull();
    expect(F.parseAmount("0.1234567", 6)).toBeNull();
    expect(F.parseAmount("", 18)).toBeNull();
    expect(F.parseEth("0.05")).toBe(50_000_000_000_000_000n);
  });
  test.each([
    "1e1", "1E18", "0x10", "Infinity", "-Infinity", "NaN", "-1", "+1", "1.2.3", ".", "", "   ", "1 000", "١", "１", "0",
    "0.0", "000", "1_000", "--1", "0b1",
  ])("%j is refused", (s) => expect(F.parseAmount(s, 18)).toBeNull());
  test("trims whitespace", () => expect(F.parseAmount("  5 ", 18)).toBe(5n * E18));
  test("accepts a trailing or leading dot", () => {
    expect(F.parseAmount("5.", 18)).toBe(5n * E18);
    expect(F.parseAmount(".000000000000000001", 18)).toBe(1n);
  });
  test("refuses more fraction digits than the token has (never rounds a wei away or up)", () => {
    expect(F.parseAmount("1.0000000000000000001", 18)).toBeNull();
    expect(F.parseAmount("0.0000001", 6)).toBeNull();
    expect(F.parseAmount("0.000001", 6)).toBe(1n);
  });
  test("long hostile input is refused fast (no backtracking)", () => {
    const t = performance.now();
    expect(F.parseAmount(`${"1".repeat(200_000)}x`, 18)).toBeNull();
    expect(F.parseAmount(`1,${"000,".repeat(50_000)}x`, 18)).toBeNull();
    expect(performance.now() - t < 500).toBe(true); // `\d*\.?\d*` took 0.8 s at 40k characters
  });
  test("keeps full precision above 2^53 (no Number round trip)", () => {
    expect(F.parseAmount("123456789012345678901234567.123456789012345678", 18)).toBe(123456789012345678901234567123456789012345678n);
  });
  test("the Max buttons round-trip exactly: formatUnits(balance) parses back to balance, no dust, never above", () => {
    for (const bal of [1n, 999n, E18 - 1n, 123456789012345678901234567n, 2n ** 255n]) expect(F.parseAmount(F.formatUnits(bal, 18), 18)).toBe(bal);
    for (const bal of [1n, 1_000_001n, 5_000_000n]) expect(F.parseAmount(F.formatUnits(bal, 6), 6)).toBe(bal);
  });
  test("Max of a zero balance gives 0, which is refused rather than sent", () => {
    expect(F.parseAmount(F.formatUnits(0n, 18), 18)).toBeNull();
  });
  test("thousands grouping with commas still works", () => {
    expect(F.parseAmount("1,000", 18)).toBe(1000n * E18);
    expect(F.parseAmount("1,234,567.5", 18)).toBe(1_234_567_500_000_000_000_000_000n);
  });
  test("a decimal comma is never silently read as a thousands separator", () => {
    expect(F.parseAmount("0,5", 18)).toBeNull();
    expect(F.parseAmount("1,5", 18)).toBeNull();
    expect(F.parseAmount("1,25", 18)).toBeNull();
    expect(F.parseAmount("12,34,5", 18)).toBeNull();
  });
});

describe("money and prices", () => {
  test("usd (fly-trader)", () => {
    expect(F.usd(1234.5)).toBe("$1,234.50");
    expect(F.usd(0.0000412497)).toBe("$0.00004125");
    expect(F.usd(-3)).toBe("−$3.00");
    expect(F.usd(null)).toBe("—");
    expect(F.usd(Number.NaN)).toBe("—");
  });
  test("usd keeps cents from a cent up, and four significant digits below", () => {
    expect(F.usd(0.5)).toBe("$0.50");
    expect(F.usd(0)).toBe("$0.00");
    expect(F.usd(-0)).toBe("$0.00");
    expect(F.usd(-0.001)).toBe("−$0.001");
    expect(F.usd(1.2e-7)).toBe("$0.00000012"); // never exponent form
    expect(F.usd(1e22)).toBe("$10,000,000,000,000,000,000,000.00");
    expect(F.signedUsd(1.234)).toBe("+$1.23");
    expect(F.signedUsd(-1.234)).toBe("−$1.23");
    // a value that shows as zero carries no sign, as signedPct(0) and ethDelta(0n) do
    expect(F.signedUsd(0)).toBe("$0.00");
    expect(F.signedUsd(-0)).toBe("$0.00");
    expect(F.signedUsd(0.004)).toBe("+$0.004"); // below a cent still shows its digits, so its sign
    expect(F.signedUsd(-0.004)).toBe("−$0.004");
    expect(F.signedUsd(Number.NaN)).toBe("—");
  });
  test("grouping stays linear on very long integers", () => {
    expect(F.units("1234567", 0)).toBe("1,234,567");
    expect(F.units("123", 0)).toBe("123");
    expect(F.units("1000", 0)).toBe("1,000");
    const t = performance.now();
    const big = F.units(`1${"0".repeat(200_000)}`, 0); // 200,001 digits take 66,666 commas
    expect([big.length, big.slice(0, 8), big.slice(-8)]).toEqual([200_001 + 66_666, "100,000,", ",000,000"]);
    // The lookahead regex this replaced is quadratic: 1 s at 40k digits, about 25 s here. The loop takes ~30 ms on
    // the Mac and ~0.6 s on CI's 1-vCPU runner, where every workspace's tests run at once, so 5 s still catches it.
    expect(performance.now() - t < 5_000).toBe(true);
  });
  test("compact (fly-trader usdCompact)", () => {
    expect(F.usdCompact(41249.79)).toBe("$41.25K");
    expect(F.usdCompact(1_350_000)).toBe("$1.35M");
    expect(F.usdCompact(-2e9)).toBe("−$2B");
    expect(F.compact(999)).toBe("999");
    expect(F.compact(12.345)).toBe("12.35");
    expect(F.compact(1000)).toBe("1K");
    expect(F.compact(999_999)).toBe("1M"); // rounds up into the next unit, as Intl does
    expect(F.compact(999.996)).toBe("1K");
    expect(F.compact(1e15)).toBe("1000T");
    expect(F.compact(Infinity)).toBe("—");
  });
  test("num", () => {
    expect(F.num(1234)).toBe("1,234");
    expect(F.num(1234.56, 1)).toBe("1,234.6");
    expect(F.num(-0.4)).toBe("0");
  });
  test("price: six digits of precision, a subscript zero count when tiny", () => {
    expect(F.price(1.23456e-7)).toBe("0.0₆123456");
    expect(F.price(0.0000123456)).toBe("0.0₄123456");
    expect(F.price(0.000123456)).toBe("0.000123456");
    expect(F.price(0.00123456)).toBe("0.00123456");
    expect(F.price(1.2e-12)).toBe("0.0₁₁120000");
    expect(F.price(1234.5678)).toBe("1,234.57");
    expect(F.price(412.5)).toBe("412.500");
    expect(F.price(1)).toBe("1.00000");
    expect(F.price(999999.7)).toBe("1,000,000");
    expect(F.price(1234567.8)).toBe("1,234,568");
    expect(F.price(-0.5)).toBe("−0.500000");
    expect(F.price(0)).toBe("0");
    expect(F.usdPrice(0.0000412497)).toBe("$0.0₄412497");
    expect(F.usdPrice(-412.53)).toBe("−$412.530");
  });
});

describe("ratios", () => {
  test("pct", () => {
    expect(F.pct(0.123)).toBe("12.3%");
    expect(F.pct(0.5, 0)).toBe("50%");
    expect(F.pct(-0.05)).toBe("−5.0%");
    expect(F.pct(-0.00001)).toBe("0.0%");
    expect(F.pct(null)).toBe("—");
  });
  test("signedPct (fly-trader pct)", () => {
    expect(F.signedPct(0.27897)).toBe("+27.90%");
    expect(F.signedPct(-0.0344)).toBe("−3.44%");
    expect(F.signedPct(-0.00001)).toBe("0.00%");
    expect(F.signedPct(12.345)).toBe("+1,234.50%");
    expect(F.signedPct(null)).toBe("—");
  });
  test("movePct carries its arrow", () => {
    expect(F.movePct(0.01)).toBe("▲ 1.00%");
    expect(F.movePct(-0.005)).toBe("▼ 0.50%");
    expect(F.movePct(0)).toBe("0.00%");
    expect(F.movePct(-0.00001)).toBe("0.00%");
  });
  test("annual: capped, not hidden", () => {
    expect(F.annual(0.123)).toBe("+12.3%");
    expect(F.annual(-0.041)).toBe("−4.10%");
    expect(F.annual(0.0042)).toBe("+0.42%");
    expect(F.annual(12.34)).toBe("+1,234%");
    expect(F.annual(0)).toBe("0.00%"); // a value that shows as zero carries no sign
    expect(F.annual(-0.00001)).toBe("0.00%");
    expect(F.annual(100)).toBe(">9,999%");
    expect(F.annual(Infinity)).toBe(">9,999%");
    expect(F.annual(-100)).toBe("<−9,999%");
    expect(F.annual(null)).toBe("—");
    expect(F.annual(Number.NaN)).toBe("—");
  });
  test("lev", () => {
    expect(F.lev(100)).toBe("100×");
    expect(F.lev(2.5)).toBe("2.5×");
    expect(F.lev(1234.4)).toBe("1,234×");
    expect(F.lev(9_999.4)).toBe("9,999×");
    expect(F.lev(10_000)).toBe(">10,000×");
    expect(F.lev(Infinity)).toBe(">10,000×");
    expect(F.lev(Number.NaN)).toBe("—");
  });
});

describe("addresses and time", () => {
  test("short and utc (fly-trader)", () => {
    expect(F.utc(1790553600)).toBe("2026-09-28 00:00 UTC");
    expect(F.utc(1790553600, false)).toBe("2026-09-28");
    expect(F.utc(0)).toBe("—");
    expect(F.utc(1e15)).toBe("—");
    expect(F.short("0x2fC7f9E2911f20b2C4660d2AEf808aa91bDdb3D3")).toBe("0x2fC7…b3D3");
    expect(F.short("HdkTVFM1vaZYZeFc9YsDzPT8fmFgq1CL7z8g2m1ujHDo")).toBe("HdkT…jHDo");
    expect(F.short("0x1234")).toBe("0x1234");
    expect(F.short(null)).toBe("—");
  });
  test("durations (fly-trader)", () => {
    expect(F.duration(6 * 86400 + 23 * 3600 + 59 * 60 + 10)).toBe("6d 23h 59m");
    expect(F.duration(2 * 3600 + 5 * 60 + 10)).toBe("2h 05m 10s");
    expect(F.duration(5 * 60 + 10)).toBe("5m 10s");
    expect(F.duration(45)).toBe("45s");
    expect(F.duration(-5)).toBe("0s");
    expect(F.duration(Number.NaN)).toBe("—");
  });
  test("ago: short units, floored", () => {
    expect(F.ago(12)).toBe("12s ago");
    expect(F.ago(301)).toBe("5m ago");
    expect(F.ago(3 * 3600 + 59 * 60)).toBe("3h ago");
    expect(F.ago(2 * 86400 + 5)).toBe("2d ago");
    expect(F.ago(-5)).toBe("0s ago");
    expect(F.ago(null)).toBe("—");
  });
  test("age (in days)", () => {
    expect(F.age(0.0001)).toBe("1 min");
    expect(F.age(0.01)).toBe("14 min");
    expect(F.age(0.5)).toBe("12 h");
    expect(F.age(2.5)).toBe("2.5 d");
    expect(F.age(14)).toBe("14 d");
    expect(F.age(90)).toBe("3.0 mo");
    expect(F.age(Number.NaN)).toBe("—");
  });
  test("countdown: a race clock's cells", () => {
    expect(F.countdown(53 * 3600 + 9)).toEqual({ h: "53", m: "00", s: "09", text: "53:00:09", left: 190809 });
    expect(F.countdown(123 * 3600 + 61.9)).toEqual({ h: "123", m: "01", s: "01", text: "123:01:01", left: 442861 });
    expect(F.countdown(-1).text).toBe("00:00:00");
    expect(F.countdown(Number.NaN).left).toBe(0);
  });
  test("nextMondayUtc (fly-trader)", () => {
    const wed = Date.UTC(2026, 8, 23, 12) / 1000;
    const monday = Date.UTC(2026, 8, 28) / 1000;
    expect(F.nextMondayUtc(wed)).toBe(monday);
    expect(F.nextMondayUtc(monday)).toBe(monday + 7 * 86400); // strictly after
    expect(F.nextMondayUtc(monday - 1)).toBe(monday);
    expect(new Date(F.nextMondayUtc(wed) * 1000).getUTCDay()).toBe(1);
  });
});
