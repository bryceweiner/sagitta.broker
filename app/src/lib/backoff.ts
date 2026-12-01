// The API's 429, met quietly. The box counts the site's calls per IP address; when many people share one (an office,
// a carrier's NAT), that budget can run out. Then every poll on the page waits out the answer's Retry-After together,
// keeps showing what it last had, and shows no error: one pause for the page, not one retry per poll.
import { ApiError } from "@sagitta/api-types";

/** Without a Retry-After (a browser that cannot read it), wait this long. */
const DEFAULT_PAUSE_MS = 30_000;
/** Never wait longer than this: the budget is per minute. */
const MAX_PAUSE_MS = 120_000;

let pausedUntil = 0;

/** How long a 429 asks every poll to wait, in ms; null for any other failure. */
export function rateLimitPause(e: unknown): number | null {
  if (!(e instanceof ApiError) || e.status !== 429) return null;
  const s = e.retryAfterS;
  return s === undefined ? DEFAULT_PAUSE_MS : Math.min(MAX_PAUSE_MS, Math.max(1_000, s * 1000));
}

/** Records a 429's pause for every poll. Returns whether `e` was one (and so is no error to show). */
export function noteRateLimit(e: unknown, now = Date.now()): boolean {
  const p = rateLimitPause(e);
  if (p === null) return false;
  pausedUntil = Math.max(pausedUntil, now + p);
  return true;
}

/** Milliseconds until the API may be asked again (0: now). */
export function pausedFor(now = Date.now()): number {
  return Math.max(0, pausedUntil - now);
}

/** When a poll that runs every `every` ms runs next: its own interval, or the end of a pause, whichever is later. */
export function nextPollIn(every: number, now = Date.now()): number {
  return Math.max(every, pausedFor(now));
}

/** Tests only: forget any pause. */
export function resetRateLimitPause(): void {
  pausedUntil = 0;
}
