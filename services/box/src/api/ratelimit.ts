// A fixed window per key: `max` units per `windowMs`, counted from the key's first hit in the window. The box sits
// behind the Cloudflare Tunnel on loopback, so the caller's address is
// CF-Connecting-IP, and IPv6 callers are keyed by their /48 so one site cannot rotate through its own subnets.
// New here: a cap on tracked keys, which drops expired entries and never a live one (a new key is refused while every
// tracked one is live, so no counter is ever reset early); and each answer says when the key's window resets, for the
// RateLimit-* headers.

/** remaining: units left in the window; resetS: seconds until it resets (at least 1). */
export type Take = { ok: true; remaining: number; resetS: number } | { ok: false; retryAfterS: number };

export interface WindowLimiterOptions {
  windowMs: number;
  max: number;
  maxKeys?: number;
  now?: () => number;
}

export class WindowLimiter {
  readonly #hits = new Map<string, { n: number; at: number }>();
  readonly #windowMs: number;
  readonly #max: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  #sweptAt = Number.NEGATIVE_INFINITY;

  constructor(o: WindowLimiterOptions) {
    this.#windowMs = o.windowMs;
    this.#max = o.max;
    this.#maxKeys = o.maxKeys ?? 50_000;
    this.#now = o.now ?? Date.now;
  }

  get size(): number {
    return this.#hits.size;
  }

  /** Units per window. */
  get limit(): number {
    return this.#max;
  }

  get windowMs(): number {
    return this.#windowMs;
  }

  /** Whether `n` units are left for `key`, without spending them. */
  peek(key: string, n = 1): boolean {
    const h = this.#hits.get(key);
    const now = this.#now();
    return (h !== undefined && now - h.at < this.#windowMs ? h.n : 0) + n <= this.#max;
  }

  /** Seconds until `key`'s window resets (at least 1). */
  resetIn(key: string): number {
    const h = this.#hits.get(key);
    const now = this.#now();
    return h !== undefined && now - h.at < this.#windowMs ? Math.max(1, Math.ceil((h.at + this.#windowMs - now) / 1000)) : Math.ceil(this.#windowMs / 1000);
  }

  /** Spends `n` units for `key` (a batch counts every call in it). */
  take(key: string, n = 1): Take {
    const now = this.#now();
    const h = this.#hits.get(key);
    const live = h !== undefined && now - h.at < this.#windowMs;
    const used = live ? h.n : 0;
    // a key not tracked yet, with the table full of live windows: refused, never at the cost of another key's count
    if (h === undefined && this.#hits.size >= this.#maxKeys && !this.#sweep(now)) return { ok: false, retryAfterS: Math.max(1, Math.ceil(this.#windowMs / 1000)) };
    if (used + n > this.#max) {
      const resetAt = (live ? h.at : now) + this.#windowMs;
      return { ok: false, retryAfterS: Math.max(1, Math.ceil((resetAt - now) / 1000)) };
    }
    const at = live ? h.at : now;
    this.#hits.delete(key);
    this.#hits.set(key, { n: used + n, at });
    return { ok: true, remaining: this.#max - used - n, resetS: Math.max(1, Math.ceil((at + this.#windowMs - now) / 1000)) };
  }

  /** Drops the expired entries (at most once a second) and says whether there is room for a new key now. */
  #sweep(now: number): boolean {
    if (now - this.#sweptAt >= 1_000) {
      this.#sweptAt = now;
      for (const [k, h] of this.#hits) if (now - h.at >= this.#windowMs) this.#hits.delete(k);
    }
    return this.#hits.size < this.#maxKeys;
  }
}

const IP_CHARS = /^[0-9a-fA-F:.]{2,45}$/;

/** The caller's address: CF-Connecting-IP when the box trusts Cloudflare (it listens on loopback), else the peer. */
export function clientIp(req: Request, peer: string | null | undefined, trustCloudflare: boolean): string {
  if (trustCloudflare) {
    const cf = req.headers.get("cf-connecting-ip")?.trim();
    if (cf && IP_CHARS.test(cf)) return cf;
  }
  return peer ?? "unknown";
}

/**
 * The rate-limit key for an address: IPv4 as is (also when IPv4-mapped), IPv6 by its /48 prefix, the block one site is
 * usually given, so one host cannot rotate through its site's subnets for a fresh budget. /64 only where asked.
 */
export function ipKey(ip: string, prefix: 48 | 64 = 48): string {
  if (!ip.includes(":")) return ip;
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped?.[1]) return mapped[1];
  const halves = s.split("::");
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return ip;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  return `${groups
    .slice(0, prefix / 16)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/${prefix}`;
}
