// The HYPE/USD display feed's source (docs/decisions.md, "HYPE/USD"; owner, 2026-11-28: "Use a free public source and
// create our own oracle on-chain to be consumed"). No market reads the feed: the box's /api/price, the app, the share
// cards and the CLIs show its answer as USD per HYPE.
//
// - The sampler: Hyperliquid's public info API, POST {"type":"allMids"} every few seconds, HYPE's mid kept with its
//   fetch time (when the request was sent). A round's answer is floor(mid × 1e8) in integers (sdk hypeAnswer), its
//   observedAt the fetch time in unix seconds, its ref the fetch time in milliseconds, its flags 0. A mid whose answer
//   took longer than HYPE_FETCH_MAX_MS is not kept: its moment is known only to lie between the request and the answer,
//   and the watchdog checks a round against the candles of that window.
// - The cross-check: CoinGecko's free simple price for `hyperliquid`, read before a round is signed and kept a minute.
//   A mid more than 2% from it is refused; when CoinGecko does not answer (its free tier limits callers), the round is
//   signed on Hyperliquid's mid alone.
// - The watchdog's check: Hyperliquid's 1-minute candles (candleSnapshot) of the minutes a round's mid can come from
//   (from its ref less the clock gate's 3 s to HYPE_FETCH_MAX_MS and 3 s after it), one of whose [low, high] widened by
//   1% must hold the posted answer: a fetch that spans a minute's end, or a box clock a little off Hyperliquid's, never
//   reads a mid from the next minute against the minute before.
// Every answer is parsed as JSON and its numbers taken as decimal strings: nothing fetched is ever run, and nothing
// signed passes through a float.

import { ELYSIUM_HYPE_USD } from "@sagitta/config/elysium";
import { decimalRatio, hypeAnswer } from "@sagitta/sdk";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const HEADERS = { "content-type": "application/json", accept: "application/json" } as const;

/**
 * The longest an allMids answer may take and its mid still be kept: the mid is Hyperliquid's at some moment between the
 * request (the sample's time) and the answer, and the watchdog reads every 1-minute candle of that window.
 */
export const HYPE_FETCH_MAX_MS = 3_000;

/** One HYPE mid as the sampler fetched it. */
export interface HypeSample {
  /** HYPE's mid as Hyperliquid wrote it (a decimal string). */
  readonly mid: string;
  /** floor(mid × 1e8). */
  readonly answer: bigint;
  /** The fetch time (ms): the round's ref. */
  readonly fetchedMs: number;
  /** The fetch time in unix seconds: the round's observedAt. */
  readonly observedAt: number;
}

/** HYPE's mid in an allMids answer ({ "HYPE": "62.8635", … }), or null when it is missing or not a decimal. */
export function hypeMidOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const mid = (body as Record<string, unknown>)[ELYSIUM_HYPE_USD.coin];
  if (typeof mid !== "string" || hypeAnswer(mid) === null) return null;
  return mid;
}

/** A sample from a fetch's mid and time, or null when the mid gives no answer. */
export function hypeSampleOf(mid: string, fetchedMs: number): HypeSample | null {
  const answer = hypeAnswer(mid);
  if (answer === null || !Number.isSafeInteger(fetchedMs) || fetchedMs <= 0) return null;
  return { mid, answer, fetchedMs, observedAt: Math.floor(fetchedMs / 1000) };
}

/** Reads Hyperliquid's info API once: HYPE's mid now. Throws when it does not answer, or answers no HYPE mid. */
export async function fetchHypeMid(fetch: FetchLike, signal?: AbortSignal): Promise<string> {
  const res = await fetch(ELYSIUM_HYPE_USD.info, { method: "POST", headers: HEADERS, body: JSON.stringify({ type: "allMids" }), ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error(`Hyperliquid's info API answered HTTP ${res.status}`);
  const mid = hypeMidOf(await res.json().catch(() => null));
  if (mid === null) throw new Error("Hyperliquid's allMids answer has no HYPE mid: a malformed answer");
  return mid;
}

export interface HypeSamplerOptions {
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  /** A fetch at most this often. Default 5 s. */
  readonly everyMs?: number;
  /** Samples kept this long. Default 2 h. */
  readonly keepMs?: number;
  readonly onError?: (err: unknown) => void;
}

/** HYPE's mid every few seconds, the last two hours kept in memory (the cadence and the standby's delay read them). */
export class HypeSampler {
  readonly #o: HypeSamplerOptions;
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  readonly #history: HypeSample[] = [];
  #last = Number.NEGATIVE_INFINITY;
  #busy = false;

  constructor(o: HypeSamplerOptions = {}) {
    this.#o = o;
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.#now = o.now ?? Date.now;
  }

  /** One fetch when one is due: true when it kept a new sample. */
  async tick(signal?: AbortSignal): Promise<boolean> {
    const now = this.#now();
    if (this.#busy || now - this.#last < (this.#o.everyMs ?? 5_000)) return false;
    this.#busy = true;
    this.#last = now;
    try {
      const at = this.#now();
      const mid = await fetchHypeMid(this.#fetch, AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]));
      // a slow answer's mid may come from a later minute than its request: not a sample the watchdog can check
      const took = this.#now() - at;
      if (took > HYPE_FETCH_MAX_MS) throw new Error(`Hyperliquid's allMids answered after ${took} ms (more than ${HYPE_FETCH_MAX_MS}): its mid is not kept`);
      const s = hypeSampleOf(mid, at);
      return s !== null && this.add(s);
    } catch (err) {
      this.#o.onError?.(err);
      return false;
    } finally {
      this.#busy = false;
    }
  }

  /** Keeps a sample (a fetch's, or a test's): false when it is not after the newest. */
  add(s: HypeSample): boolean {
    const last = this.#history.at(-1);
    if (last && s.fetchedMs <= last.fetchedMs) return false;
    this.#history.push(s);
    const keepFrom = s.fetchedMs - (this.#o.keepMs ?? 2 * 3_600_000);
    while (this.#history.length && this.#history[0]!.fetchedMs < keepFrom) this.#history.shift();
    if (this.#history.length > 10_000) this.#history.splice(0, this.#history.length - 10_000);
    return true;
  }

  /** The samples kept, oldest first. */
  history(): readonly HypeSample[] {
    return this.#history;
  }

  newest(): HypeSample | null {
    return this.#history.at(-1) ?? null;
  }
}

/**
 * Why a mid is refused against CoinGecko's price (more than `crossCheckBps` from it), or null when it is within. Both
 * are decimal literals; the comparison is exact: |mid − usd| · 10,000 ≤ usd · crossCheckBps.
 */
export function crossCheckProblem(mid: string, usd: string): string | null {
  const m = decimalRatio(mid);
  const u = decimalRatio(usd);
  if (!m || !u) return `the mid ${mid} or CoinGecko's ${usd} is not a price`;
  // mid = m.num / m.den, usd = u.num / u.den: |m.num·u.den − u.num·m.den| · 10,000 ≤ u.num·m.den · bps
  const a = m.num * u.den;
  const b = u.num * m.den;
  const d = a > b ? a - b : b - a;
  if (d * 10_000n <= b * BigInt(ELYSIUM_HYPE_USD.crossCheckBps)) return null;
  return `Hyperliquid's HYPE mid ${mid} is more than ${ELYSIUM_HYPE_USD.crossCheckBps / 100}% from CoinGecko's ${usd}`;
}

/** CoinGecko's price in its simple-price answer ({ "hyperliquid": { "usd": 62.88 } }) as a decimal literal, or null. */
export function coingeckoUsdOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const row = (body as Record<string, unknown>)[ELYSIUM_HYPE_USD.crossCheckId];
  if (typeof row !== "object" || row === null) return null;
  const usd = (row as Record<string, unknown>).usd;
  // a JSON number prints back as the literal CoinGecko wrote for any price it quotes (a few significant digits)
  const literal = typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? String(usd) : typeof usd === "string" ? usd : null;
  return literal !== null && decimalRatio(literal) !== null ? literal : null;
}

/** CoinGecko's free simple price, read at most once a minute; null while it does not answer. */
export class CoinGeckoCheck {
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  readonly #ttlMs: number;
  #kept: { usd: string | null; at: number } | null = null;

  constructor(o: { fetch?: FetchLike; now?: () => number; ttlMs?: number } = {}) {
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.#now = o.now ?? Date.now;
    this.#ttlMs = o.ttlMs ?? 60_000;
  }

  /** CoinGecko's HYPE price as a decimal literal, or null when it does not answer (any error, status or shape). */
  async usd(signal?: AbortSignal): Promise<string | null> {
    const now = this.#now();
    if (this.#kept && now - this.#kept.at < this.#ttlMs) return this.#kept.usd;
    let usd: string | null = null;
    try {
      const res = await this.#fetch(ELYSIUM_HYPE_USD.crossCheck, { headers: { accept: "application/json" }, signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]) });
      usd = res.ok ? coingeckoUsdOf(await res.json().catch(() => null)) : null;
    } catch {
      usd = null;
    }
    this.#kept = { usd, at: now };
    return usd;
  }
}

/** One of Hyperliquid's 1-minute candles: its open and close times (ms) and its low and high (decimal literals). */
export interface Candle {
  readonly t: number;
  readonly T: number;
  readonly low: string;
  readonly high: string;
}

/** The candles of a candleSnapshot answer ([{ t, T, s, i, o, c, h, l, v, n }, …]); a malformed one throws. */
export function candlesOf(body: unknown): Candle[] {
  if (!Array.isArray(body)) throw new Error("Hyperliquid's candleSnapshot answer is not a list: a malformed answer");
  return body.map((c) => {
    const x = c as Record<string, unknown>;
    if (typeof x.t !== "number" || typeof x.T !== "number" || typeof x.l !== "string" || typeof x.h !== "string" || !decimalRatio(x.l) || !decimalRatio(x.h)) {
      throw new Error("a candle in Hyperliquid's candleSnapshot answer is malformed: a malformed answer");
    }
    return { t: x.t, T: x.T, low: x.l, high: x.h };
  });
}

/**
 * How far back candleSnapshot reaches: Hyperliquid serves only the 5,000 newest candles of an interval, so a 1-minute
 * candle older than 5,000 minutes (about 3.5 days) is never served again (checked live on 2026-11-29: 3.5 days back
 * answered its candle, 3.6 days an empty list).
 */
export const CANDLE_HISTORY_MS = 5_000 * 60_000;

/** HYPE's 1-minute candle holding `atMs`, or null when Hyperliquid has none for it (yet). Throws when it does not read. */
export async function fetchCandleAt(fetch: FetchLike, atMs: number, signal?: AbortSignal): Promise<Candle | null> {
  const req = { coin: ELYSIUM_HYPE_USD.coin, interval: "1m", startTime: atMs - 60_000, endTime: atMs + 60_000 };
  const res = await fetch(ELYSIUM_HYPE_USD.info, { method: "POST", headers: HEADERS, body: JSON.stringify({ type: "candleSnapshot", req }), ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error(`Hyperliquid's info API answered HTTP ${res.status}`);
  return candlesOf(await res.json().catch(() => null)).find((c) => c.t <= atMs && atMs <= c.T) ?? null;
}

/**
 * Whether a posted answer (at 8 decimals) lies inside the candle's [low, high] widened by `candleSlackBps`, exactly:
 * answer / 1e8 ≥ low · (1 − slack) and answer / 1e8 ≤ high · (1 + slack).
 */
export function inCandle(answer: bigint, c: Pick<Candle, "low" | "high">): boolean {
  const lo = decimalRatio(c.low);
  const hi = decimalRatio(c.high);
  if (!lo || !hi) return false;
  const scale = 10n ** BigInt(ELYSIUM_HYPE_USD.decimals);
  const slack = BigInt(ELYSIUM_HYPE_USD.candleSlackBps);
  // answer · den · 10,000 against num · 1e8 · (10,000 ∓ slack)
  const above = answer * lo.den * 10_000n >= lo.num * scale * (10_000n - slack);
  const below = answer * hi.den * 10_000n <= hi.num * scale * (10_000n + slack);
  return above && below;
}
