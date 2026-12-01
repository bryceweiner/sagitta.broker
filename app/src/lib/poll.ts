// The poll loop behind usePoll (hooks.ts), apart from React so the tests can drive it. It
// waits for the site token and waits out 429s.
// - The first load waits for `ready` (the page's site token, src/session: at most 8 s), so it counts on the site's
//   budget rather than spending the budget for callers without a key.
// - A 429 is a pause for every poll on the page (lib/backoff.ts), never an error: the last value stays.
// - Each next run comes after `every()` ms, or after the pause, whichever is later.
import { nextPollIn, noteRateLimit, pausedFor } from "./backoff";

export interface PollOptions<T> {
  load: () => Promise<T>;
  /** Resolves when the first load may run. */
  ready: () => Promise<void>;
  /** The interval before the next run, ms (read after each run, so a hidden tab can slow down). */
  every: () => number;
  onData: (value: T) => void;
  /** A failure that is not a 429. */
  onError: (err: unknown) => void;
  /** After each load, whatever its outcome. */
  onSettled?: () => void;
  /** Runs `fn` after `ms`; returns a cancel. Default setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

/** Starts polling; returns the stop. */
export function pollLoop<T>(o: PollOptions<T>): () => void {
  const schedule =
    o.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  let alive = true;
  let cancel: () => void = () => {};
  const run = async () => {
    const wait = pausedFor();
    if (wait > 0) {
      // another poll met a 429: wait it out with the rest of the page
      cancel = schedule(() => void run(), wait);
      return;
    }
    try {
      const v = await o.load();
      if (alive) o.onData(v);
    } catch (e) {
      // a 429 is a pause, not a failure: keep what is shown and say nothing
      if (alive && !noteRateLimit(e)) o.onError(e);
    } finally {
      if (alive) {
        o.onSettled?.();
        cancel = schedule(() => void run(), nextPollIn(o.every()));
      }
    }
  };
  void o.ready().then(() => {
    if (alive) void run();
  });
  return () => {
    alive = false;
    cancel();
  };
}
