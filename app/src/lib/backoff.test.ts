// lib/backoff.ts: a 429 from the API pauses every poll on the page for its Retry-After, quietly, through the real
// data client (a fake fetch; nothing reaches a network).
import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, type Fetch } from "@sagitta/api-types";
import { ApiClient } from "../data/api";
import { nextPollIn, noteRateLimit, pausedFor, rateLimitPause, resetRateLimitPause } from "./backoff";

afterEach(resetRateLimitPause);

const tooMany = (retryAfter?: string): Fetch => async () => ({
  ok: false,
  status: 429,
  text: async () => JSON.stringify({ error: "rate limited", tier: "site", limit: 300, window_s: 60 }),
  headers: new Headers(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
});

describe("a 429 pauses the page's polls", () => {
  test("for the answer's Retry-After, read through the data client", async () => {
    const api = new ApiClient("https://api.example", null, tooMany("7"));
    const err = await api.price().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(rateLimitPause(err)).toBe(7_000);
    const now = 1_000_000;
    expect(noteRateLimit(err, now)).toBe(true);
    expect(pausedFor(now)).toBe(7_000);
    // every poll, whatever its own interval, waits for the end of the pause, then goes back to its own pace
    expect(nextPollIn(5_000, now)).toBe(7_000);
    expect(nextPollIn(60_000, now)).toBe(60_000);
    expect(nextPollIn(5_000, now + 7_000)).toBe(5_000);
    expect(pausedFor(now + 7_000)).toBe(0);
  });

  test("without a readable Retry-After, 30 seconds; never more than two minutes", async () => {
    const none = await new ApiClient("https://api.example", null, tooMany()).price().catch((e: unknown) => e);
    expect(rateLimitPause(none)).toBe(30_000);
    const long = await new ApiClient("https://api.example", null, tooMany("3600")).price().catch((e: unknown) => e);
    expect(rateLimitPause(long)).toBe(120_000);
  });

  test("a later, shorter 429 never shortens the pause", () => {
    const e = (s: number) => Object.assign(new ApiError("http", 429, "rate limited", "https://api.example/api/feed"), { retryAfterS: s });
    noteRateLimit(e(40), 0);
    noteRateLimit(e(5), 1_000);
    expect(pausedFor(1_000)).toBe(39_000);
  });

  test("any other failure is an error to show, and pauses nothing", () => {
    expect(noteRateLimit(new ApiError("http", 500, "internal error", "https://api.example/api/feed"))).toBe(false);
    expect(noteRateLimit(new ApiError("network", 0, "offline", "https://api.example/api/feed"))).toBe(false);
    expect(noteRateLimit(new Error("boom"))).toBe(false);
    expect(pausedFor()).toBe(0);
  });
});
