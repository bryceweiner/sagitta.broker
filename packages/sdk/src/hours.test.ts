// The stock session calendar: Ondo's 24/5 tokens close from Friday 20:00 to Sunday 20:00 US Eastern and on US market
// holidays (each session runs from 20:00 ET the evening before); every other issuer's tokens trade around the clock.
import { describe, expect, test } from "bun:test";
import { closure, HOLIDAYS, isSessionOpen, session, stockHours, stockSession } from "./hours";

/** Unix seconds of a US Eastern wall-clock time in November 2026 (EST, UTC-5) or July 2027 (EDT, UTC-4). */
const est = (d: string, h: number) => Date.parse(`${d}T${String(h).padStart(2, "0")}:00:00-05:00`) / 1000;
const edt = (d: string, h: number) => Date.parse(`${d}T${String(h).padStart(2, "0")}:00:00-04:00`) / 1000;

describe("stock sessions", () => {
  test("only Ondo's tokens follow the session", () => {
    expect([stockHours("ondo"), stockHours("xstocks"), stockHours("backpack")]).toEqual(["24/5", "24/7", "24/7"]);
    expect(stockSession("24/7", est("2026-11-28", 12))).toBeNull();
    expect(isSessionOpen("24/7", est("2026-11-28", 12))).toBe(true);
  });

  test("the weekend runs from Friday 20:00 to Sunday 20:00 Eastern", () => {
    // Friday 2026-11-20: open until 20:00, then the weekend
    expect(stockSession("24/5", est("2026-11-20", 19))).toBe("open");
    expect(stockSession("24/5", est("2026-11-20", 20))).toBe("weekend");
    expect(stockSession("24/5", est("2026-11-21", 12))).toBe("weekend");
    expect(stockSession("24/5", est("2026-11-22", 19))).toBe("weekend");
    // Sunday 20:00 opens Monday's session
    expect(stockSession("24/5", est("2026-11-22", 20))).toBe("open");
    // in summer time too: Friday 2027-07-09, 20:00 EDT
    expect(stockSession("24/5", edt("2027-07-09", 19))).toBe("open");
    expect(stockSession("24/5", edt("2027-07-09", 20))).toBe("weekend");
  });

  test("a holiday closes its session, from 20:00 the evening before, and is named", () => {
    expect(HOLIDAYS["2026-11-26"]).toBe("Thanksgiving");
    expect(stockSession("24/5", est("2026-11-25", 19))).toBe("open");
    expect(stockSession("24/5", est("2026-11-25", 20))).toBe("closed");
    expect(closure(est("2026-11-26", 12))).toBe("holiday");
    expect(stockSession("24/5", est("2026-11-26", 20))).toBe("open");
    expect(session("24/5", est("2026-11-26", 12))).toEqual({ open: false, next: est("2026-11-26", 20), why: "holiday", holiday: "Thanksgiving" });
    // a weekend that runs into a holiday is one closure, named for the holiday: Labor Day 2027 is a Monday
    expect(session("24/5", edt("2027-09-04", 12))).toEqual({ open: false, next: edt("2027-09-06", 20), why: "weekend", holiday: "Labor Day" });
    // open: its next change is the close
    expect(session("24/5", est("2026-11-24", 12))).toEqual({ open: true, next: est("2026-11-25", 20), why: null, holiday: null });
    expect(session("24/7", est("2026-11-24", 12))).toEqual({ open: true, next: null, why: null, holiday: null });
  });
});
