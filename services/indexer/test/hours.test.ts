import { describe, expect, test } from "bun:test";
import { decodeEventLog, type Hex } from "viem";
import { ANSWER_UPDATED_EVENT } from "../src/chainlink/abi";
import { easter, easternDst, feedHealth, marketState, nthWeekday, nyseHolidays, openSecondsBetween, scheduleOf } from "../src/chainlink/hours";
import { loadAaplWeekendFixture } from "./fixtures";

const at = (iso: string) => Date.parse(iso) / 1000;
const E = "us_equities_24/5" as const;

describe("calendar rules", () => {
  test("nth and last weekdays", () => {
    expect(nthWeekday(2026, 2, 0, 2)).toBe(8); // 2nd Sunday of March 2026
    expect(nthWeekday(2026, 10, 0, 1)).toBe(1); // 1st Sunday of November 2026
    expect(nthWeekday(2026, 10, 4, 4)).toBe(26); // Thanksgiving 2026
    expect(nthWeekday(2026, 4, 1, -1)).toBe(25); // Memorial Day 2026
  });

  test("Easter", () => {
    expect(easter(2024)).toEqual([2, 31]);
    expect(easter(2025)).toEqual([3, 20]);
    expect(easter(2026)).toEqual([3, 5]);
    expect(easter(2027)).toEqual([2, 28]);
  });

  test("NYSE holidays 2026 and 2027", () => {
    expect([...nyseHolidays(2026)].sort()).toEqual([
      "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    ]);
    expect([...nyseHolidays(2027)].sort()).toEqual([
      "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
    ]);
  });

  test("New Year's Day on a Saturday is not observed; Juneteenth only from 2022", () => {
    expect(nyseHolidays(2027).has("2027-12-31")).toBe(false);
    expect([...nyseHolidays(2028)].some((d) => d.startsWith("2028-01-0"))).toBe(false);
    expect([...nyseHolidays(2021)].some((d) => d.startsWith("2021-06-1"))).toBe(false);
    expect(nyseHolidays(2022).has("2022-06-20")).toBe(true); // Sunday the 19th → Monday
  });

  test("US Eastern daylight time switches at 07:00 and 06:00 UTC", () => {
    expect(easternDst(Date.parse("2026-03-08T06:59:59Z"))).toBe(false);
    expect(easternDst(Date.parse("2026-03-08T07:00:00Z"))).toBe(true);
    expect(easternDst(Date.parse("2026-11-01T05:59:59Z"))).toBe(true);
    expect(easternDst(Date.parse("2026-11-01T06:00:00Z"))).toBe(false);
  });
});

describe("us_equities_24/5", () => {
  test("closes Friday 17:00 ET and reopens Sunday 18:00 ET, across the DST change", () => {
    // Friday 2026-10-30 is EDT (17:00 = 21:00 UTC); Sunday 2026-11-01 is EST (18:00 = 23:00 UTC).
    expect(marketState(E, at("2026-10-30T20:59:59Z"))).toEqual({ open: true, reason: null, next: at("2026-10-30T21:00:00Z") });
    expect(marketState(E, at("2026-10-30T21:00:00Z"))).toEqual({ open: false, reason: "weekend", next: at("2026-11-01T23:00:00Z") });
    expect(marketState(E, at("2026-10-31T12:00:00Z")).open).toBe(false);
    expect(marketState(E, at("2026-11-01T22:59:59Z")).open).toBe(false);
    expect(marketState(E, at("2026-11-01T23:00:00Z"))).toEqual({ open: true, reason: null, next: at("2026-11-06T22:00:00Z") });
  });

  test("open straight through weeknights (no daily break)", () => {
    for (const t of ["2026-11-03T22:30:00Z", "2026-11-04T03:00:00Z", "2026-11-04T09:00:00Z"]) expect(marketState(E, at(t)).open).toBe(true);
  });

  test("a holiday closes from 17:00 ET the evening before to 18:00 ET on the day", () => {
    // Thanksgiving, Thursday 2026-11-26 (EST).
    expect(marketState(E, at("2026-11-25T21:59:59Z")).open).toBe(true);
    expect(marketState(E, at("2026-11-25T22:00:00Z"))).toEqual({ open: false, reason: "holiday", next: at("2026-11-26T23:00:00Z") });
    expect(marketState(E, at("2026-11-26T23:00:00Z"))).toEqual({ open: true, reason: null, next: at("2026-11-27T22:00:00Z") });
    // Monday holiday (MLK 2027-01-18): the weekend runs on into Monday 18:00 ET.
    expect(marketState(E, at("2027-01-17T23:30:00Z"))).toEqual({ open: false, reason: "holiday", next: at("2027-01-18T23:00:00Z") });
    // Good Friday 2026-04-03 (EDT): closed from Thursday 17:00 ET through the weekend.
    expect(marketState(E, at("2026-04-02T21:00:00Z"))).toEqual({ open: false, reason: "holiday", next: at("2026-04-05T22:00:00Z") });
  });

  test("open seconds skip the closed hours", () => {
    // Friday 15:51 EDT to Monday 01:10 UTC: 69 min before the close plus 130 min after Sunday's open.
    expect(openSecondsBetween(E, at("2026-10-30T19:51:00Z"), at("2026-11-02T01:10:00Z"))).toBe((69 + 130) * 60);
    expect(openSecondsBetween("crypto", 100, 250)).toBe(150);
    expect(openSecondsBetween(E, 10, 5)).toBe(0);
  });
});

describe("feed health", () => {
  const friday = at("2026-10-30T19:51:13Z");

  test("closed over the weekend, open again Sunday evening without counting the weekend as staleness", () => {
    expect(feedHealth(E, 86_400, friday, at("2026-10-31T12:00:00Z")).state).toBe("closed");
    const sunday = feedHealth(E, 86_400, friday, at("2026-11-01T23:30:00Z"));
    expect(sunday.state).toBe("open");
    expect(sunday.age! / 3600).toBeGreaterThan(50);
    expect(sunday.openAge).toBe(69 * 60 - 13 + 30 * 60);
  });

  test("stale once open time since the last round passes heartbeat + grace", () => {
    // 4,127 s open on Friday after the round; 86,700 s of open time are reached Monday 21:56:13 UTC.
    expect(feedHealth(E, 86_400, friday, at("2026-11-02T21:56:13Z")).state).toBe("open");
    expect(feedHealth(E, 86_400, friday, at("2026-11-02T21:56:14Z")).state).toBe("stale");
    expect(feedHealth("crypto", 3_600, 1_000, 1_000 + 3_900).state).toBe("open");
    expect(feedHealth("crypto", 3_600, 1_000, 1_000 + 3_901).state).toBe("stale");
    expect(feedHealth("crypto", 3_600, null, 5).state).toBe("unknown");
  });

  test("maps Chainlink's marketHours attribute", () => {
    expect(scheduleOf("Crypto")).toBe("crypto");
    expect(scheduleOf("us_equities_24/5")).toBe(E);
    expect(() => scheduleOf("Forex")).toThrow();
  });
});

describe("recorded AAPL / USD weekend (mainnet)", () => {
  const fx = loadAaplWeekendFixture();
  const rounds = fx.logs.map((l) => decodeEventLog({ abi: [ANSWER_UPDATED_EVENT], data: l.data, topics: l.topics as [Hex, ...Hex[]] }).args);

  test("every round landed while the schedule says open, and none in the weekend closure", () => {
    expect(rounds.length).toBeGreaterThan(5);
    for (const r of rounds) expect(marketState(E, Number(r.updatedAt)).open).toBe(true);
    const closed = rounds.filter((r) => Number(r.updatedAt) >= at("2026-10-30T21:00:00Z") && Number(r.updatedAt) < at("2026-11-01T23:00:00Z"));
    expect(closed).toEqual([]);
  });

  test("the weekend gap is the ~53 h the owner measured", () => {
    let gap = 0;
    for (let i = 1; i < rounds.length; i++) gap = Math.max(gap, Number(rounds[i]!.updatedAt - rounds[i - 1]!.updatedAt));
    expect(gap / 3600).toBeCloseTo(53.2, 1);
  });

  test("rounds are consecutive aggregator rounds of one phase", () => {
    for (let i = 1; i < rounds.length; i++) expect(rounds[i]!.roundId).toBe(rounds[i - 1]!.roundId + 1n);
    expect(fx.feed.phases.length).toBe(1);
  });
});
