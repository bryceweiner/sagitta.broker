// Simple or Pro (lib/mode.ts): new visitors start in Simple, a ?view= link names either, and anything else is ignored.
import { describe, expect, test } from "bun:test";
import { getMode, modeFromSearch, parseMode, setMode } from "./mode";

describe("the view", () => {
  test("a new visitor starts in Simple", () => {
    expect(getMode()).toBe("simple");
  });

  test("only simple and pro are views", () => {
    expect(parseMode("simple")).toBe("simple");
    expect(parseMode("pro")).toBe("pro");
    for (const s of ["", "Pro", "advanced", null, undefined]) expect(parseMode(s)).toBeNull();
  });

  test("a ?view= link names the view, and other links name none", () => {
    expect(modeFromSearch("?view=pro")).toBe("pro");
    expect(modeFromSearch("?cat=stock&view=simple")).toBe("simple");
    expect(modeFromSearch("?view=terminal")).toBeNull();
    expect(modeFromSearch("")).toBeNull();
  });

  test("switching changes the view, even where the browser keeps no storage", () => {
    setMode("pro");
    expect(getMode()).toBe("pro");
    setMode("simple");
    expect(getMode()).toBe("simple");
  });
});
