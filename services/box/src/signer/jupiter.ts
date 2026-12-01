// The Jupiter stock relay's local sampler (plan, "Keeper lanes": signer; "Reading paths": stocks). The signer samples
// Jupiter's Price API v3 itself and keeps a short history per token, so it signs only observations it made: a stock
// ticket fills at the first Jupiter price whose `blockId` slot comes after its commit slot plus the lag, and the signer
// signs (token, blockId slot, price) and keeps a hash of Jupiter's answer. Tokens with open targets are sampled often
// (the hot set, which each stock request refreshes); the rest of the tracked tokens in a rotation capped at one pass per
// `rotationEveryMs` (S9b review: an always-full rotation spent the key's whole rate on idle tokens, read as demand by the
// paid-Jupiter trigger and left the API box's shared key no room for token searches). The sampler reports what the hot
// set needs (`needRps`) and what it calls (`callRps`) for /v1/health and the daily report. Only targets post.
//
// Prices are read exactly as Jupiter wrote them: each token's `usdPricePrescaled` (its `scaledUiConfig`, present when
// the ScaledUiAmount multiplier is not 1) or else its `usdPrice`, taken from the answer's text as a decimal literal
// (never through a float), so a second signer reading the same answer signs the same tick. A sample with no blockId, no
// usable price, or below the liquidity floor is not kept.

import { JUPITER } from "@sagitta/config/solana";
import { decimalTickWad } from "@sagitta/sdk";

export interface Sample {
  readonly mint: string;
  /** Jupiter's `blockId`: the slot the price was computed at. A stock reading's target. */
  readonly blockId: bigint;
  /** The price literal signed (usdPricePrescaled, else usdPrice). */
  readonly price: string;
  readonly tickWad: bigint;
  /** USD liquidity behind it, as Jupiter states it. */
  readonly liquidity: number;
  /** sha256 (hex) of the token's whole entry in Jupiter's answer, as received. */
  readonly hash: string;
  /** The token's entry, as received (the audit log keeps it). */
  readonly answer: string;
  /** Box time it was sampled (ms). */
  readonly at: number;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** The text of each mint's object in a Price API answer, by mint (brace matching over the JSON text, strings respected). */
export function entriesOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /"([1-9A-HJ-NP-Za-km-z]{32,44})"\s*:\s*\{/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (c === "\\") i++;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    out.set(m[1]!, text.slice(start, end + 1));
    re.lastIndex = end + 1;
  }
  return out;
}

const NUMBER = "(-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)";
const field = (entry: string, name: string): string | null => new RegExp(`"${name}"\\s*:\\s*${NUMBER}`).exec(entry)?.[1] ?? null;

/** A sample from one token's entry, or null when it cannot sign one. */
export async function sampleOf(mint: string, entry: string, at: number, minLiquidityUsd = 0): Promise<Sample | null> {
  const block = field(entry, "blockId");
  const prescaled = field(entry, "usdPricePrescaled");
  const price = prescaled ?? field(entry, "usdPrice");
  if (!block || !/^\d+$/.test(block) || !price) return null;
  const tickWad = decimalTickWad(price);
  if (tickWad === null) return null;
  const liquidity = Number(field(entry, "liquidity") ?? "0");
  if (!(liquidity >= minLiquidityUsd)) return null;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(entry)));
  return { mint, blockId: BigInt(block), price, tickWad, liquidity, hash: Buffer.from(digest).toString("hex"), answer: entry, at };
}

/**
 * Where the sampler keeps each token's newest observed blockId across restarts (the signer's sqlite), so the first sample
 * after a restart still knows the observation before it: a closure is measured between consecutive observations.
 */
export interface SampleStore {
  last(mint: string): bigint | null;
  put(mint: string, blockId: bigint): void;
}

/** The store in the signer's database: one row per token, its newest kept blockId. */
export function sqliteSampleStore(db: import("bun:sqlite").Database): SampleStore {
  db.exec("CREATE TABLE IF NOT EXISTS sampled (mint TEXT PRIMARY KEY, block INTEGER NOT NULL) STRICT");
  const get = db.query<{ block: number }, [string]>("SELECT block FROM sampled WHERE mint = ?");
  const set = db.query("INSERT INTO sampled (mint, block) VALUES (?, ?) ON CONFLICT (mint) DO UPDATE SET block = excluded.block WHERE excluded.block > block");
  return {
    last: (mint) => {
      const r = get.get(mint);
      return r ? BigInt(r.block) : null;
    },
    put: (mint, blockId) => void set.run(mint, Number(blockId)),
  };
}

export interface SamplerOptions {
  readonly fetch?: FetchLike;
  /** Keeps each token's newest blockId across restarts (closures are measured from the observation before). */
  readonly store?: SampleStore;
  /** The box's free Jupiter key (x-api-key), or null: keyless at half the rate. */
  readonly key: string | null;
  /** Every token the relay may be asked for (config's stock tokens, core's listed ones). */
  readonly tracked: () => readonly string[];
  readonly now?: () => number;
  /** A hot token is sampled again after this long. Default 2 s. */
  readonly hotEveryMs?: number;
  /** A token stays hot this long after a request names it. Default 10 min. */
  readonly hotForMs?: number;
  /** Samples kept per token. Default 256. */
  readonly keep?: number;
  /** A sample needs at least this much USD liquidity behind it. Default 0 (the listing floor decides who lists). */
  readonly minLiquidityUsd?: number;
  /**
   * A pass of the rotation over every tracked token starts at most this often. Default 5 minutes; the standby signer on
   * the API box, which shares its key with the API's token search, 15 (main.ts).
   */
  readonly rotationEveryMs?: number;
  readonly onError?: (err: unknown) => void;
}

/** A call's worth of tokens: due hot tokens first, then the rotation's next ones (how many it advances the pass by). */
interface Plan {
  readonly ids: string[];
  readonly rotated: number;
  readonly startsPass: boolean;
}

export class StockSampler {
  readonly #o: SamplerOptions;
  readonly #now: () => number;
  readonly #fetch: FetchLike;
  readonly #history = new Map<string, Sample[]>();
  /** The blockId of the observation just before each token's oldest kept sample (pruned, or before a restart), or null. */
  readonly #before = new Map<string, bigint | null>();
  readonly #hot = new Map<string, number>();
  readonly #lastAsked = new Map<string, number>();
  /** When each call went out over the last 10 minutes (callRps). */
  readonly #calls: number[] = [];
  #cursor = 0;
  /** Tokens left in the rotation's current pass, and when it started. */
  #passLeft = 0;
  #passAt = Number.NEGATIVE_INFINITY;
  #lastCall = Number.NEGATIVE_INFINITY;

  constructor(o: SamplerOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
  }

  /** The least time between two calls: 1 s with a free key, 2 s keyless. */
  get minGapMs(): number {
    return Math.ceil(1000 / (this.#o.key ? JUPITER.freeRps : JUPITER.keylessRps));
  }

  /** Marks tokens as having open targets: they are sampled every hotEveryMs for a while. */
  hot(mints: readonly string[]): void {
    const until = this.#now() + (this.#o.hotForMs ?? 600_000);
    for (const m of mints) this.#hot.set(m, until);
  }

  /** The tokens marked hot and not yet expired (the signer's walker walks their mints first). */
  hotMints(): string[] {
    const now = this.#now();
    return [...this.#hot].filter(([, until]) => until >= now).map(([m]) => m);
  }

  #plan(now: number): Plan {
    const ids: string[] = [];
    for (const [m, until] of this.#hot) {
      if (until < now) continue;
      const asked = this.#lastAsked.get(m);
      if (asked === undefined || now - asked >= (this.#o.hotEveryMs ?? 2_000)) ids.push(m);
      if (ids.length >= JUPITER.maxIds) return { ids, rotated: 0, startsPass: false };
    }
    const tracked = this.#o.tracked();
    if (!tracked.length) return { ids, rotated: 0, startsPass: false };
    const startsPass = this.#passLeft === 0 && now - this.#passAt >= (this.#o.rotationEveryMs ?? 300_000);
    let left = startsPass ? tracked.length : this.#passLeft;
    let rotated = 0;
    while (left > 0 && ids.length < JUPITER.maxIds) {
      const m = tracked[(this.#cursor + rotated) % tracked.length]!;
      rotated++;
      left--;
      if (!ids.includes(m)) ids.push(m);
    }
    return { ids, rotated, startsPass };
  }

  /** The ids of the next call (without making it): due hot tokens first, then the rotation while a pass is due, at most 50. */
  nextBatch(): string[] {
    return this.#plan(this.#now()).ids;
  }

  /** The hot set's size, what it needs of Jupiter and what the sampler called, for /v1/health and the daily report. */
  stats(): { sampled: number; hot: number; needRps: number; callRps: number } {
    const now = this.#now();
    let hot = 0;
    for (const [m, until] of this.#hot) {
      if (until >= now) hot++;
      else this.#hot.delete(m);
    }
    while (this.#calls.length && now - this.#calls[0]! > 600_000) this.#calls.shift();
    const needRps = Math.ceil(hot / JUPITER.maxIds) / ((this.#o.hotEveryMs ?? 2_000) / 1000);
    return { sampled: this.#history.size, hot, needRps, callRps: Math.round((this.#calls.length / 600) * 1000) / 1000 };
  }

  /** One Price API call (when the rate allows and a token is due): its samples kept. Returns how many tokens it sampled. */
  async tick(signal?: AbortSignal): Promise<number> {
    const now = this.#now();
    if (now - this.#lastCall < this.minGapMs) return 0;
    for (const [m, until] of this.#hot) if (until < now) this.#hot.delete(m);
    const plan = this.#plan(now);
    const ids = plan.ids;
    if (!ids.length) return 0;
    const tracked = this.#o.tracked();
    if (plan.startsPass) {
      this.#passAt = now;
      this.#passLeft = tracked.length;
    }
    this.#passLeft = Math.max(0, this.#passLeft - plan.rotated);
    this.#cursor = tracked.length ? (this.#cursor + plan.rotated) % tracked.length : 0;
    this.#lastCall = now;
    this.#calls.push(now);
    while (this.#calls.length && now - this.#calls[0]! > 600_000) this.#calls.shift();
    for (const m of ids) this.#lastAsked.set(m, now);
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (this.#o.key) headers[JUPITER.keyHeader] = this.#o.key;
      const res = await this.#fetch(`${JUPITER.price}?ids=${ids.join(",")}`, { headers, ...(signal ? { signal } : {}) });
      if (!res.ok) throw new Error(`Jupiter Price API: HTTP ${res.status}`);
      const text = await res.text();
      let n = 0;
      for (const [mint, entry] of entriesOf(text)) {
        if (!ids.includes(mint)) continue;
        const s = await sampleOf(mint, entry, now, this.#o.minLiquidityUsd ?? 0);
        if (s && this.#keep(s)) n++;
      }
      return n;
    } catch (err) {
      this.#o.onError?.(err);
      return 0;
    }
  }

  #keep(s: Sample): boolean {
    const list = this.#history.get(s.mint) ?? [];
    const last = list.at(-1);
    if (last && last.blockId >= s.blockId) return false; // Jupiter repeats its last price until a new swap: one sample per blockId
    if (!list.length && !this.#before.has(s.mint)) {
      // the first sample since the process started: the observation before it is the store's newest, if older
      const stored = this.#o.store?.last(s.mint) ?? null;
      this.#before.set(s.mint, stored !== null && stored < s.blockId ? stored : null);
    }
    list.push(s);
    const keep = this.#o.keep ?? 256;
    if (list.length > keep) {
      const cut = list.splice(0, list.length - keep);
      this.#before.set(s.mint, cut.at(-1)!.blockId);
    }
    this.#history.set(s.mint, list);
    this.#o.store?.put(s.mint, s.blockId);
    return true;
  }

  /**
   * The blockId of the token's observation just before `s` (consecutive observations: one sample per blockId), or null
   * when none is known (the signer never saw an earlier one).
   */
  previous(mint: string, s: Sample): bigint | null {
    const list = this.history(mint);
    const i = list.indexOf(s);
    if (i > 0) return list[i - 1]!.blockId;
    if (i === 0) return this.#before.get(mint) ?? null;
    const earlier = list.filter((x) => x.blockId < s.blockId).at(-1);
    return earlier?.blockId ?? this.#before.get(mint) ?? null;
  }

  /** Records a sample read elsewhere (tests; a restart's audit log). */
  add(s: Sample): void {
    this.#keep(s);
  }

  history(mint: string): readonly Sample[] {
    return this.#history.get(mint) ?? [];
  }

  /** The first sample of a token whose blockId is at or after `after`, or null (the signer passes the postable floor). */
  first(mint: string, after: bigint): Sample | null {
    return this.history(mint).find((s) => s.blockId >= after) ?? null;
  }

  /** The token's sample at exactly `blockId` (or null), and its samples either side of it: the watchdog's comparison. */
  at(mint: string, blockId: bigint): { sample: Sample | null; before: Sample | null; after: Sample | null } {
    const list = this.history(mint);
    return {
      sample: list.find((s) => s.blockId === blockId) ?? null,
      before: list.filter((s) => s.blockId < blockId).at(-1) ?? null,
      after: list.find((s) => s.blockId > blockId) ?? null,
    };
  }

  /** The newest sample of a token, or null. */
  newest(mint: string): Sample | null {
    return this.history(mint).at(-1) ?? null;
  }
}
