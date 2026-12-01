// In-process memo with stale-while-revalidate. On Vercel a module-level Map survived warm invocations; on the box
// the API is one long-lived process, so one store answers every request from one upstream load. Semantics of memo():
//   age < ttlMs            -> the cached value, no work
//   age < ttlMs + staleMs  -> the cached value now; one refresh runs in the background (errors keep the old value)
//   otherwise              -> await fn (concurrent callers share the one in-flight promise); a failed refresh falls back to
//                             whatever value is still held, and throws only when there is nothing at all
// A `pin`ned key (the shared snapshot and the other fixed keys) is never evicted, so a flood of one-off keys (a wallet,
// a coin) cannot push out what every request reads.
// fn receives the previous value so incremental loaders (log cursors, event buffers) can fold new data into it.
//
// The store is a class so tests (and separate components) can hold their own; memo(), peek() and forget() are a
// module-level API on a shared default instance. The clock is injectable for tests. A load that fails with nothing held
// leaves no entry behind, so keys a caller chooses (/api/coin/:addr) never pile up during an upstream outage: the box
// is
// never recycled.

type Entry = { at: number; has: boolean; v: unknown; exp: number; inflight: Promise<unknown> | null; pin: boolean };

export interface MemoOptions {
  /** Never evicted (a fixed, shared key). */
  pin?: boolean;
}

export class Memo {
  readonly #store = new Map<string, Entry>();
  readonly #max: number;
  readonly #now: () => number;

  constructor(opts: { maxEntries?: number; now?: () => number } = {}) {
    this.#max = opts.maxEntries ?? 2000;
    this.#now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.#store.size;
  }

  async memo<T>(key: string, ttlMs: number, staleMs: number, fn: (prev: T | undefined) => Promise<T>, o: MemoOptions = {}): Promise<T> {
    const now = this.#now();
    let e = this.#store.get(key);
    if (e?.has && now - e.at < ttlMs) return e.v as T;
    if (e?.has && now - e.at < ttlMs + staleMs) {
      if (!e.inflight) this.#start(key, e, fn).catch(() => {}); // background refresh; the stale value stands if it fails
      return e.v as T;
    }
    if (!e) {
      e = { at: 0, has: false, v: undefined, exp: ttlMs + staleMs, inflight: null, pin: false };
      this.#store.set(key, e);
    }
    e.exp = ttlMs + staleMs;
    if (o.pin) e.pin = true;
    const p = (e.inflight as Promise<T> | null) ?? this.#start(key, e, fn);
    try {
      return await p;
    } catch (err) {
      if (e.has) return e.v as T; // too old to serve silently, but better than an error
      throw err;
    }
  }

  /** The held value, fresh or stale, without triggering any work. */
  peek<T>(key: string): T | undefined {
    const e = this.#store.get(key);
    return e?.has ? (e.v as T) : undefined;
  }

  /** Drop one key (tests, or after a write the cache should not outlive). */
  forget(key: string): void {
    this.#store.delete(key);
  }

  #evict() {
    if (this.#store.size <= this.#max) return;
    const now = this.#now();
    for (const [k, e] of this.#store) if (!e.inflight && !e.pin && now - e.at > e.exp) this.#store.delete(k);
    if (this.#store.size <= this.#max) return;
    // still crowded: oldest first (Map iteration is insertion order; re-set on write keeps it roughly LRU)
    for (const [k, e] of this.#store) {
      if (this.#store.size <= this.#max * 0.9) break;
      if (!e.inflight && !e.pin) this.#store.delete(k);
    }
  }

  #start<T>(key: string, e: Entry, fn: (prev: T | undefined) => Promise<T>): Promise<T> {
    const prev = e.has ? (e.v as T) : undefined;
    const p = fn(prev).then(
      (v) => {
        e.v = v;
        e.has = true;
        e.at = this.#now();
        e.inflight = null;
        this.#store.delete(key);
        this.#store.set(key, e); // move to the back: most recently written
        this.#evict();
        return v;
      },
      (err) => {
        e.inflight = null;
        if (!e.has && this.#store.get(key) === e) this.#store.delete(key);
        throw err;
      },
    );
    e.inflight = p;
    return p;
  }
}

const shared = new Memo();

export function memo<T>(key: string, ttlMs: number, staleMs: number, fn: (prev: T | undefined) => Promise<T>, o: MemoOptions = {}): Promise<T> {
  return shared.memo(key, ttlMs, staleMs, fn, o);
}

export function peek<T>(key: string): T | undefined {
  return shared.peek<T>(key);
}

export function forget(key: string): void {
  shared.forget(key);
}
