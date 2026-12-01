// The relay's small sampler for the 13 Chainlink feeds (docs/decisions.md, "Markets"): each feed (transmissions) account
// on Solana read as chainlink_solana 2.0.8's read_feed_v2 reads it, the layout the Solana line's box decodes
// (sagitta/chainlink.ts there), and every round it shows kept by id. A Solana feed account holds one live transmission,
// so a round is known only if a read caught it: the sampler reads the feeds tickets wait on often (the hot set, which
// each request refreshes) and the rest on a slower pass, and the relay's copy policy (service.ts) reads its history to
// tell whether a price-moving round was skipped. The store program is upgradeable, so anything but the expected shape is
// refused: no price beats a wrong one.

import type { Database } from "bun:sqlite";
import { CHAINLINK } from "@sagitta/config/solana";
import type { BoundRpc } from "../rpc/solana";

/** Anchor's discriminator of a Transmissions account. */
export const TRANSMISSIONS_DISCRIMINATOR = Uint8Array.from([96, 179, 69, 66, 128, 129, 73, 117]);
/** 8-byte discriminator, the 192-byte header, then one 48-byte transmission (the only live one on every feed). */
export const FEED_ACCOUNT_SIZE = 248;

export interface FeedReading {
  readonly description: string;
  readonly decimals: number;
  readonly latestRoundId: number;
  readonly slot: bigint;
  /** Unix seconds of the round's observation. */
  readonly timestamp: number;
  readonly answer: bigint;
}

/**
 * Borsh, packed: version u8 @8, state u8 @9, owner @10, proposed_owner @42, writer @74, description [32] @106, decimals
 * u8 @138, flagging_threshold u32 @139, latest_round_id u32 @143, granularity u8 @147, live_length u32 @148, live_cursor
 * u32 @152, historical_cursor u32 @156; the transmission at 200: slot u64, timestamp u32, padding u32, answer i128.
 */
export function decodeFeed(data: Uint8Array): FeedReading {
  if (data.length !== FEED_ACCOUNT_SIZE) throw new Error(`a feed account is ${FEED_ACCOUNT_SIZE} bytes, not ${data.length}`);
  if (!TRANSMISSIONS_DISCRIMINATOR.every((b, i) => data[i] === b)) throw new Error("not a Transmissions account");
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const desc = data.subarray(106, 138);
  const end = desc.indexOf(0);
  const liveLength = v.getUint32(148, true);
  const latestRoundId = v.getUint32(143, true);
  if (liveLength !== 1) throw new Error(`live_length is ${liveLength}: read_feed_v2 reads single-transmission feeds only`);
  if (latestRoundId === 0) throw new Error("the feed has no round yet");
  const lo = v.getBigUint64(216, true);
  const hi = v.getBigInt64(224, true);
  return {
    description: new TextDecoder().decode(end < 0 ? desc : desc.subarray(0, end)),
    decimals: data[138]!,
    latestRoundId,
    slot: v.getBigUint64(200, true),
    timestamp: v.getUint32(208, true),
    answer: (hi << 64n) | lo,
  };
}

/** A feed account's bytes for a reading (the tests' stand-in for Chainlink's store). */
export function encodeFeed(r: { description: string; decimals: number; roundId: number; slot: bigint; timestamp: number; answer: bigint }): Uint8Array {
  const data = new Uint8Array(FEED_ACCOUNT_SIZE);
  const v = new DataView(data.buffer);
  data.set(TRANSMISSIONS_DISCRIMINATOR, 0);
  data[8] = 2;
  data.set(new TextEncoder().encode(r.description).subarray(0, 32), 106);
  data[138] = r.decimals;
  v.setUint32(143, r.roundId, true);
  v.setUint32(148, 1, true);
  v.setBigUint64(200, r.slot, true);
  v.setUint32(208, r.timestamp, true);
  v.setBigUint64(216, r.answer & ((1n << 64n) - 1n), true);
  v.setBigInt64(224, r.answer >> 64n, true);
  return data;
}

/** One round of a feed account, as a read caught it. */
export interface ObservedRound {
  readonly feed: string;
  readonly round: bigint;
  readonly answer: bigint;
  readonly timestamp: number;
  readonly decimals: number;
  /** Box time it was read (ms). */
  readonly at: number;
}

/** Where the sampler keeps the rounds it caught across restarts (the signer's sqlite), so the skip check survives one. */
export interface RoundStore {
  put(r: ObservedRound): void;
  rounds(feed: string, limit: number): ObservedRound[];
}

export function sqliteRoundStore(db: Database): RoundStore {
  db.exec(`CREATE TABLE IF NOT EXISTS feed_rounds (
    feed TEXT NOT NULL, round INTEGER NOT NULL, answer TEXT NOT NULL, ts INTEGER NOT NULL, decimals INTEGER NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (feed, round)
  ) STRICT`);
  const put = db.query("INSERT OR IGNORE INTO feed_rounds (feed, round, answer, ts, decimals, at) VALUES (?, ?, ?, ?, ?, ?)");
  const get = db.query<{ feed: string; round: number; answer: string; ts: number; decimals: number; at: number }, [string, number]>("SELECT * FROM feed_rounds WHERE feed = ? ORDER BY round DESC LIMIT ?");
  return {
    put: (r) => void put.run(r.feed, Number(r.round), r.answer.toString(), r.timestamp, r.decimals, r.at),
    rounds: (feed, limit) => get.all(feed, limit).reverse().map((x) => ({ feed: x.feed, round: BigInt(x.round), answer: BigInt(x.answer), timestamp: x.ts, decimals: x.decimals, at: x.at })),
  };
}

export interface FeedSamplerOptions {
  /** Solana mainnet, at the signer's priority. */
  readonly rpc: BoundRpc;
  /** The feed accounts the relay may be asked for (config's 13). */
  readonly tracked: () => readonly string[];
  readonly store?: RoundStore;
  readonly now?: () => number;
  /** A hot feed is read again after this long. Default 2 s. */
  readonly hotEveryMs?: number;
  /** A feed stays hot this long after a request names it. Default 10 min. */
  readonly hotForMs?: number;
  /** Every tracked feed is read at least this often. Default 30 s. */
  readonly everyMs?: number;
  /** Rounds kept per feed. Default 256. */
  readonly keep?: number;
  readonly onError?: (err: unknown) => void;
}

export class FeedSampler {
  readonly #o: FeedSamplerOptions;
  readonly #now: () => number;
  readonly #history = new Map<string, ObservedRound[]>();
  readonly #hot = new Map<string, number>();
  readonly #readAt = new Map<string, number>();
  readonly #seenAt = new Map<string, number>();
  #loaded = new Set<string>();

  constructor(o: FeedSamplerOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  /** Marks feed accounts as having open thresholds: read every hotEveryMs for a while. */
  hot(feeds: readonly string[]): void {
    const until = this.#now() + (this.#o.hotForMs ?? 600_000);
    for (const f of feeds) this.#hot.set(f, until);
  }

  /** The feeds due a read now: hot ones every hotEveryMs, the rest every everyMs. */
  due(): string[] {
    const now = this.#now();
    return this.#o.tracked().filter((f) => {
      const at = this.#readAt.get(f);
      if (at === undefined) return true;
      const hot = (this.#hot.get(f) ?? 0) >= now;
      return now - at >= (hot ? (this.#o.hotEveryMs ?? 2_000) : (this.#o.everyMs ?? 30_000));
    });
  }

  /** One getMultipleAccounts of the feeds due: each new round kept. Returns how many new rounds it caught. */
  async tick(signal?: AbortSignal): Promise<number> {
    const feeds = this.due();
    if (!feeds.length) return 0;
    const now = this.#now();
    for (const f of feeds) this.#readAt.set(f, now);
    try {
      const r = await this.#o.rpc.call<{ value: ({ data: [string, string]; owner: string } | null)[] }>("getMultipleAccounts", [feeds, { encoding: "base64", commitment: "confirmed" }], signal ? { signal } : {});
      if (!r || !Array.isArray(r.value) || r.value.length !== feeds.length) throw new Error("getMultipleAccounts: a malformed answer");
      let n = 0;
      r.value.forEach((a, i) => {
        if (!a || a.owner !== CHAINLINK.store) return;
        let f: FeedReading;
        try {
          f = decodeFeed(Uint8Array.from(Buffer.from(a.data[0], "base64")));
        } catch (err) {
          this.#o.onError?.(err);
          return;
        }
        if (this.add({ feed: feeds[i]!, round: BigInt(f.latestRoundId), answer: f.answer, timestamp: f.timestamp, decimals: f.decimals, at: now })) n++;
      });
      return n;
    } catch (err) {
      this.#o.onError?.(err);
      return 0;
    }
  }

  /**
   * Keeps a round (a read's, or a test's); false when it is not newer than the feed's newest. Either way the feed was
   * read at `r.at`, so `seenAt` moves up to it: every account a read decodes comes through here.
   */
  add(r: ObservedRound): boolean {
    if (r.at > (this.#seenAt.get(r.feed) ?? Number.NEGATIVE_INFINITY)) this.#seenAt.set(r.feed, r.at);
    const list = this.history(r.feed) as ObservedRound[];
    const last = list.at(-1);
    if (last && last.round >= r.round) return false;
    list.push(r);
    const keep = this.#o.keep ?? 256;
    if (list.length > keep) list.splice(0, list.length - keep);
    this.#history.set(r.feed, list);
    this.#o.store?.put(r);
    return true;
  }

  /** The rounds of a feed caught so far, oldest first (the store's, after a restart). */
  history(feed: string): readonly ObservedRound[] {
    if (!this.#loaded.has(feed)) {
      this.#loaded.add(feed);
      const stored = this.#o.store?.rounds(feed, this.#o.keep ?? 256) ?? [];
      if (stored.length) this.#history.set(feed, stored);
    }
    return this.#history.get(feed) ?? [];
  }

  newest(feed: string): ObservedRound | null {
    return this.history(feed).at(-1) ?? null;
  }

  /**
   * When this process last read the feed's account (ms, the sampler's clock), whether or not the read caught a new
   * round; null before its first read here (rounds restored from the store are not a read). While it is recent, `newest`
   * is the feed's live round.
   */
  seenAt(feed: string): number | null {
    return this.#seenAt.get(feed) ?? null;
  }

  /** The round with this id, as caught, or null. */
  round(feed: string, round: bigint): ObservedRound | null {
    return this.history(feed).find((r) => r.round === round) ?? null;
  }

  /** How many feeds have rounds caught. */
  get size(): number {
    return this.#history.size;
  }
}
