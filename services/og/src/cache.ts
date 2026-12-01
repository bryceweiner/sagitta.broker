// The render cache. memo.ts kept a Map in insertion order and re-set entries on write to approximate LRU, then
// evicted oldest-first past MAX_ENTRIES, and shared one in-flight promise between concurrent callers. This keeps
// those ideas with two changes: reads also refresh recency (a true LRU), and the cap counts bytes as well as
// entries, because PNGs are ~100 KB each and the box has 1 GB of RAM. No TTL: a card's key already changes with
// its data, so an entry is never stale, only unused.

export interface LruOptions<V> {
  maxEntries: number;
  maxBytes: number;
  sizeOf: (value: V) => number;
}

export class LruCache<V> {
  private readonly map = new Map<string, { value: V; size: number }>();
  private readonly opts: LruOptions<V>;
  private total = 0;

  constructor(opts: LruOptions<V>) {
    if (!(opts.maxEntries >= 1) || !(opts.maxBytes >= 1)) throw new Error("LruCache needs positive caps");
    this.opts = opts;
  }

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.total;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** The value, now the most recently used. */
  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  /** The value, recency unchanged. */
  peek(key: string): V | undefined {
    return this.map.get(key)?.value;
  }

  /** Stores the value as most recently used, then evicts least recently used entries past either cap. A value
   *  larger than the byte cap on its own is not stored. Returns whether it was stored. */
  set(key: string, value: V): boolean {
    const size = this.opts.sizeOf(value);
    this.delete(key);
    if (size > this.opts.maxBytes) return false;
    this.map.set(key, { value, size });
    this.total += size;
    for (const [k, e] of this.map) {
      if (this.map.size <= this.opts.maxEntries && this.total <= this.opts.maxBytes) break;
      this.map.delete(k);
      this.total -= e.size;
    }
    return true;
  }

  delete(key: string): boolean {
    const e = this.map.get(key);
    if (!e) return false;
    this.map.delete(key);
    this.total -= e.size;
    return true;
  }

  clear(): void {
    this.map.clear();
    this.total = 0;
  }

  keys(): string[] {
    return [...this.map.keys()];
  }
}

/** memo.ts's in-flight sharing: concurrent calls for one key run `fn` once and all get its result. */
export class Inflight<V> {
  private readonly running = new Map<string, Promise<V>>();

  get size(): number {
    return this.running.size;
  }

  run(key: string, fn: () => Promise<V>): Promise<V> {
    const hit = this.running.get(key);
    if (hit) return hit;
    const p = fn().finally(() => this.running.delete(key));
    this.running.set(key, p);
    return p;
  }
}

/** JSON with object keys sorted at every depth, so equal data gives an equal string whatever the key order. */
export function stableJson(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(",")}}`;
}
