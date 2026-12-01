// One request for every caller that wants the same answer. The board, the masthead, the live toasts and a market's page
// each poll some of the same API paths (the feed, the winners, the price, the board itself); without this each poll is
// a request of its own.
// - Callers of a key while its request is in flight share that request.
// - Callers within `ttlMs` of its answer reuse the answer. Each key's TTL sits under the fastest poll of it, so every
//   poll still sees news at its own interval.
// - A failure is never kept: the next caller asks again. A 429 is still every poll's pause (lib/backoff.ts).
// - `clear(quietMs)` forgets every answer and every request in flight (a transaction just landed): the next call asks
//   again, and for `quietMs` after it no answer is reused (only requests in flight are shared), since the indexer may
//   not have the new event yet and a refresh would otherwise keep a pre-trade answer for a whole TTL.

export interface SharedOptions {
  /** The clock, ms. Default Date.now. */
  readonly now?: () => number;
  /** Answers held at most; the oldest go first. Default 64. */
  readonly max?: number;
}

export class Shared {
  readonly #now: () => number;
  readonly #max: number;
  readonly #held = new Map<string, { at: number; value: unknown }>();
  readonly #inflight = new Map<string, Promise<unknown>>();
  /** Bumped by clear(): an answer to a request sent before it is not kept. */
  #gen = 0;
  /** Until then (after a clear), answers are not reused: only requests in flight are shared. */
  #quietUntil = Number.NEGATIVE_INFINITY;

  constructor(o: SharedOptions = {}) {
    this.#now = o.now ?? Date.now;
    this.#max = o.max ?? 64;
  }

  /** The answer for `key`: held (younger than `ttlMs`), in flight, or asked for now with `load`. */
  get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const held = this.#held.get(key);
    const now = this.#now();
    if (held && now >= this.#quietUntil && now - held.at < ttlMs) return Promise.resolve(held.value as T);
    const running = this.#inflight.get(key);
    if (running) return running as Promise<T>;
    const gen = this.#gen;
    const p: Promise<T> = load()
      .then((value) => {
        if (gen === this.#gen) this.#keep(key, value);
        return value;
      })
      .finally(() => {
        if (this.#inflight.get(key) === p) this.#inflight.delete(key);
      });
    this.#inflight.set(key, p);
    return p;
  }

  /** Forgets every answer and every request in flight; for `quietMs` after, reuses no answer. */
  clear(quietMs = 0): void {
    this.#gen++;
    this.#quietUntil = this.#now() + quietMs;
    this.#held.clear();
    this.#inflight.clear();
  }

  #keep(key: string, value: unknown): void {
    this.#held.delete(key);
    this.#held.set(key, { at: this.#now(), value });
    for (const k of this.#held.keys()) {
      if (this.#held.size <= this.#max) break;
      this.#held.delete(k);
    }
  }
}
