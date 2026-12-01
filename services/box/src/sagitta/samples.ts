// Display samples: every listed market's price about every 15 s, for its chart alone (owner, 2026-12-01). Rounds post on
// demand, since each one costs gas, so a quiet market's applied readings stand still; its chart draws these samples,
// with the applied readings marked on them. Nothing that settles reads them: no ticket, round, settlement, keeper or
// signer path touches this table, and a row's prices (oracle.spot and twap) stay its readings' (rule zero).
//
// A tick reads the sources the price signer reads, one batched call each (`liveSampleSources`):
// - stock tokens: Jupiter's Price API, 50 mints a call, read as the signer reads it (signer/jupiter.ts sampleOf: the
//   price literal usdPricePrescaled, else usdPrice, per raw unit, so a stock's samples take its row's share-price scale
//   as its applied readings do);
// - the copied Chainlink feeds: their feed accounts on Solana (getMultipleAccounts, decoded as signer/chainlink.ts does);
// - Pump.fun coins: Jupiter's USD price of the coin over wrapped SOL's, in the stocks' call (each pool's coin is read once
//   from its PumpSwap pool account, in the feeds' call);
// - Pons coins: the newest Swap of each pool on Robinhood Chain's v4 PoolManager since the last tick (one eth_getLogs),
//   else the feed's newest round;
// - Montra coins: the newest proven reading of the market's pool, else its last applied reading;
// - any other market: its newest round or applied reading.
// A read that fails writes nothing for its markets that tick. A sample is stored as its source's raw price (a relayed
// feed's answer at its decimals, before the row's display scale; a Montra coin's price as its row shows it), and the
// samples thin as they age: every one for 15 minutes, then the last of each 4 minutes to 4 hours, then the last of each
// hour to 7 days, after which they are dropped. The API serves them beside the applied readings (reads.ts markets).

import type { Database } from "bun:sqlite";
import { UNISWAP } from "@sagitta/config";
import { CHAINLINK, JUPITER, WSOL } from "@sagitta/config/solana";
import { sagittaMarkets, v4Readings, type SagittaMarket } from "@sagitta/indexer";
import { decodeAbiParameters, type Hex } from "viem";
import type { Migration } from "../db/sqlite";
import { errorMessage, type Logger } from "../log";
import type { BoundRpc as SolanaRpc } from "../rpc/solana";
import { decodeFeed } from "../signer/chainlink";
import { entriesOf, sampleOf, type FetchLike } from "../signer/jupiter";
import { SWAP_CHECK_BLOCKS, V4_SWAP, type EvmCalls } from "../signer/pons";
import { poolFacts } from "../signer/pumpswap";
import { poolScale, relayedRows } from "./relayed";
import { priceAt, type RelayedRow } from "./rows";

/** How often every market is sampled. */
export const SAMPLE_EVERY_MS = 15_000;
/** How long samples are kept. */
export const SAMPLE_KEEP_S = 7 * 86_400;
/** Every sample is kept this long; then the last of each MID_BUCKET_S, to MID_S; then the last of each hour. */
export const SAMPLE_FINE_S = 900;
export const SAMPLE_MID_S = 14_400;
const MID_BUCKET_S = 240;
const OLD_BUCKET_S = 3_600;
/** Solana accounts per getMultipleAccounts. */
const ACCOUNTS_PER_CALL = 100;
/** A Pons read after a gap starts at most this far back (the gap's swaps are not read). */
const PONS_GAP_BLOCKS = SWAP_CHECK_BLOCKS * 4n;

/** The api module's own scope (sagitta/module.ts): an older box without it never runs it, so a rollback still starts. */
export const SAMPLE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "display samples",
    up: `
      CREATE TABLE display_sample (
        market TEXT NOT NULL,
        ts INTEGER NOT NULL,
        price REAL NOT NULL,
        PRIMARY KEY (market, ts)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX display_sample_by_ts ON display_sample (ts);
    `,
  },
];

/** The reads a tick makes: production's are live (liveSampleSources), the tests' are fakes. */
export interface SampleSources {
  /** Jupiter's price literal (usdPricePrescaled, else usdPrice) for each mint it answered for. */
  jupiter(mints: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, number>>;
  /** Solana accounts in order: each one's owner and data, or null for none. */
  accounts(addresses: readonly string[], signal?: AbortSignal): Promise<readonly ({ readonly owner: string; readonly data: Uint8Array } | null)[]>;
  /** The tick after each pool's newest Swap on Robinhood Chain's v4 PoolManager since the last call, by PoolId (lowercase). */
  ponsTicks(ids: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, number>>;
}

export interface LiveSourcesOptions {
  /** Solana mainnet at the API's priority, or null without upstreams. */
  readonly solana: SolanaRpc | null;
  /** Robinhood Chain at the API's priority, or null without upstreams. */
  readonly rh: EvmCalls | null;
  /** The box's Jupiter key (x-api-key), or null: keyless. */
  readonly jupiterKey: string | null;
  readonly fetch?: FetchLike;
}

export function liveSampleSources(o: LiveSourcesOptions): SampleSources {
  const f: FetchLike = o.fetch ?? ((url, init) => fetch(url, init));
  let ponsFrom: bigint | null = null;
  return {
    async jupiter(mints, signal) {
      const out = new Map<string, number>();
      for (let i = 0; i < mints.length; i += JUPITER.maxIds) {
        const ids = mints.slice(i, i + JUPITER.maxIds);
        const headers: Record<string, string> = { accept: "application/json" };
        if (o.jupiterKey) headers[JUPITER.keyHeader] = o.jupiterKey;
        const res = await f(`${JUPITER.price}?ids=${ids.join(",")}`, { headers, ...(signal ? { signal } : {}) });
        if (!res.ok) throw new Error(`Jupiter Price API: HTTP ${res.status}`);
        for (const [mint, entry] of entriesOf(await res.text())) {
          if (!ids.includes(mint)) continue;
          const s = await sampleOf(mint, entry, 0);
          const p = s ? Number(s.price) : Number.NaN;
          if (Number.isFinite(p) && p > 0) out.set(mint, p);
        }
      }
      return out;
    },
    async accounts(addresses, signal) {
      if (!o.solana) throw new Error("no Solana upstreams");
      const out: ({ owner: string; data: Uint8Array } | null)[] = [];
      for (let i = 0; i < addresses.length; i += ACCOUNTS_PER_CALL) {
        const part = addresses.slice(i, i + ACCOUNTS_PER_CALL);
        const r = await o.solana.call<{ value: ({ data: [string, string]; owner: string } | null)[] }>("getMultipleAccounts", [part, { encoding: "base64", commitment: "confirmed" }], signal ? { signal } : {});
        if (!r || !Array.isArray(r.value) || r.value.length !== part.length) throw new Error("getMultipleAccounts: a malformed answer");
        for (const a of r.value) out.push(a ? { owner: a.owner, data: Uint8Array.from(Buffer.from(a.data[0], "base64")) } : null);
      }
      return out;
    },
    async ponsTicks(ids, signal) {
      if (!o.rh) throw new Error("no Robinhood Chain upstreams");
      const opt = signal ? { signal } : {};
      const head = BigInt(await o.rh.call<Hex>("eth_blockNumber", [], opt));
      const back = head > SWAP_CHECK_BLOCKS ? head - SWAP_CHECK_BLOCKS : 0n;
      const from = ponsFrom !== null && ponsFrom <= head + 1n && head - ponsFrom <= PONS_GAP_BLOCKS ? ponsFrom : back;
      const out = new Map<string, number>();
      if (from > head) return out;
      const logs = await o.rh.call<{ topics: Hex[]; data: Hex; blockNumber: Hex; logIndex: Hex; removed?: boolean }[]>(
        "eth_getLogs",
        [{ address: UNISWAP.v4.poolManager, topics: [V4_SWAP, ids], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${head.toString(16)}` }],
        opt,
      );
      ponsFrom = head + 1n;
      const live = (logs ?? []).filter((l) => !l.removed).sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
      for (const l of live) {
        const [, , , , tick] = decodeAbiParameters([{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }], l.data);
        if (l.topics[1]) out.set(l.topics[1].toLowerCase(), Number(tick));
      }
      return out;
    },
  };
}

/** What one market's sample needs: a read of a batched source, or a price already known. */
type Need =
  | { readonly kind: "jupiter"; readonly mint: string }
  | { readonly kind: "chainlink"; readonly account: string }
  | { readonly kind: "pump"; readonly pool: string }
  | { readonly kind: "pons"; readonly id: string; readonly fallback: number | null }
  | { readonly kind: "known"; readonly price: number | null };

const WAD = 10n ** 18n;

/** A relayed feed's newest round at its decimals, before the row's display scale, or null. */
const newestRaw = (r: RelayedRow | undefined): number | null => (r?.newest ? Number(r.newest.answer) / 10 ** r.decimals : null);

/** The market's own price as it last knew it: a V4 market's newest proven reading, else its last applied reading. */
function knownPrice(ix: Database, m: SagittaMarket): number | null {
  if (m.kind === 2) {
    const r = v4Readings(ix, m.source, { limit: 1 })[0];
    if (r) return priceAt(m, BigInt(r.tick) * WAD);
  }
  return m.state && m.state.lastObs > 0 ? priceAt(m, m.state.lastTickWad) : null;
}

/** What `m` needs, from the relayed feed it reads (`r`), if any. */
function needOf(ix: Database, m: SagittaMarket, r: RelayedRow | undefined): Need {
  const e = r?.entry ?? null;
  if (m.kind === 1 && e?.kind === "stock") return { kind: "jupiter", mint: e.account };
  if (m.kind === 1 && e?.kind === "chainlink") return { kind: "chainlink", account: e.account };
  if (m.kind === 1 && e?.kind === "pool") return e.origin === "solana" ? { kind: "pump", pool: e.account } : { kind: "pons", id: e.account.toLowerCase(), fallback: newestRaw(r) };
  if (m.kind === 1) return { kind: "known", price: newestRaw(r) };
  return { kind: "known", price: knownPrice(ix, m) };
}

const ok = (p: number | null | undefined): p is number => typeof p === "number" && Number.isFinite(p) && p > 0;

export interface SamplerOptions {
  /** The box's database, where display_sample lives. */
  readonly db: Database;
  /** The indexer's store (the markets and their feeds), read only; null while there is none. */
  readonly indexer: () => Database | null;
  readonly sources: SampleSources;
  /** Unix ms. */
  readonly now?: () => number;
  readonly log?: Logger;
}

export class DisplaySampler {
  readonly #o: SamplerOptions;
  readonly #now: () => number;
  /** Each PumpSwap pool's coin, once read (a pool's base never changes). */
  readonly #coins = new Map<string, string>();
  /** Each Pons pool's newest Swap tick seen. */
  readonly #pons = new Map<string, number>();
  /** The sources whose last read failed (logged once until they read again). */
  readonly #failing = new Set<string>();
  #running = false;
  #closed = false;

  constructor(o: SamplerOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  /** No tick runs or writes after this (the box is stopping, its databases about to close). */
  close(): void {
    this.#closed = true;
  }

  /** One sample of every market not frozen, then the thinning. Returns how many samples it wrote. */
  async tick(signal?: AbortSignal): Promise<number> {
    const ix = this.#o.indexer();
    if (!ix || this.#running || this.#closed) return 0;
    this.#running = true;
    try {
      return await this.#tick(ix, signal);
    } finally {
      this.#running = false;
    }
  }

  async #tick(ix: Database, signal?: AbortSignal): Promise<number> {
    const nowS = Math.floor(this.#now() / 1000);
    const relayed = relayedRows(ix, new Map(), nowS);
    const needs = sagittaMarkets(ix)
      .filter((m) => m.state?.status !== 2)
      .map((m) => ({ m, need: needOf(ix, m, m.kind === 1 ? relayed.get(m.source.toLowerCase()) : undefined) }));
    const pools = [...new Set(needs.flatMap(({ need }) => (need.kind === "pump" ? [need.pool] : [])))];
    const coins = pools.flatMap((p) => (this.#coins.has(p) ? [this.#coins.get(p)!] : []));
    const mints = [...new Set([...needs.flatMap(({ need }) => (need.kind === "jupiter" ? [need.mint] : [])), ...coins, ...(coins.length ? [WSOL.mint] : [])])];
    const feeds = [...new Set(needs.flatMap(({ need }) => (need.kind === "chainlink" ? [need.account] : [])))];
    const unread = pools.filter((p) => !this.#coins.has(p));
    const accounts = [...feeds, ...unread];
    const ids = [...new Set(needs.flatMap(({ need }) => (need.kind === "pons" ? [need.id] : [])))];
    const [jup, acc, pons] = await Promise.all([
      mints.length ? this.#read("jupiter", () => this.#o.sources.jupiter(mints, signal)) : null,
      accounts.length ? this.#read("solana", () => this.#o.sources.accounts(accounts, signal)) : null,
      ids.length ? this.#read("robinhood", () => this.#o.sources.ponsTicks(ids, signal)) : null,
    ]);
    // each feed account decoded as the signer decodes it; each new pool's coin, for the next tick's Jupiter call
    const answers = new Map<string, number>();
    acc?.forEach((a, i) => {
      const key = accounts[i]!;
      if (!a) return;
      try {
        if (i < feeds.length) {
          if (a.owner !== CHAINLINK.store) return;
          const r = decodeFeed(a.data);
          answers.set(key, Number(r.answer) / 10 ** r.decimals);
        } else {
          const facts = poolFacts(key, a.owner, a.data);
          if (!("refused" in facts)) this.#coins.set(key, facts.mint0);
        }
      } catch {
        // not the shape the signer reads: no sample from it
      }
    });
    if (pons) for (const [id, tick] of pons) this.#pons.set(id, tick);
    const sol = jup?.get(WSOL.mint);
    const priceOf = (need: Need): number | null => {
      switch (need.kind) {
        case "jupiter":
          return jup?.get(need.mint) ?? null;
        case "chainlink":
          return answers.get(need.account) ?? null;
        case "pump": {
          const coin = this.#coins.get(need.pool);
          const usd = coin ? jup?.get(coin) : undefined;
          // SOL per whole coin, as the raw-unit price the pool feed's answer carries (its row scales it back)
          return ok(usd) && ok(sol) ? usd / sol / poolScale("solana") : null;
        }
        case "pons": {
          if (!pons) return null;
          const tick = this.#pons.get(need.id);
          return tick === undefined ? need.fallback : 1.0001 ** -tick;
        }
        case "known":
          return need.price;
      }
    };
    if (this.#closed) return 0;
    const insert = this.#o.db.query("INSERT OR REPLACE INTO display_sample (market, ts, price) VALUES (?, ?, ?)");
    let n = 0;
    this.#o.db.transaction(() => {
      for (const { m, need } of needs) {
        const p = priceOf(need);
        if (!ok(p)) continue;
        insert.run(m.address, nowS, p);
        n++;
      }
      thinSamples(this.#o.db, nowS);
    })();
    return n;
  }

  /** A source's read, or null when it fails (logged once until it reads again). */
  async #read<T>(source: string, read: () => Promise<T>): Promise<T | null> {
    try {
      const v = await read();
      if (this.#failing.delete(source)) this.#o.log?.info("display samples: a source reads again", { source });
      return v;
    } catch (err) {
      if (!this.#failing.has(source)) {
        this.#failing.add(source);
        this.#o.log?.warn("display samples: a source did not read; its markets' charts wait", { source, err: errorMessage(err) });
      }
      return null;
    }
  }
}

/**
 * Thins the samples as they age: past SAMPLE_FINE_S only the last of each 4 minutes stays, past SAMPLE_MID_S the last of
 * each hour, and past SAMPLE_KEEP_S none.
 */
export function thinSamples(db: Database, nowS: number): void {
  db.query("DELETE FROM display_sample WHERE ts < ?").run(nowS - SAMPLE_KEEP_S);
  const bucket = (older: number, younger: number | null, size: number) =>
    db
      .query(
        `DELETE FROM display_sample WHERE ts < ?1 AND ts >= ?2 AND EXISTS (
          SELECT 1 FROM display_sample b WHERE b.market = display_sample.market AND b.ts > display_sample.ts AND b.ts < ?1 AND b.ts / ${size} = display_sample.ts / ${size})`,
      )
      .run(older, younger ?? 0);
  bucket(nowS - SAMPLE_FINE_S, nowS - SAMPLE_MID_S, MID_BUCKET_S);
  bucket(nowS - SAMPLE_MID_S, null, OLD_BUCKET_S);
}

/** Drops the inside of each run of equal prices (its first and last points stay): a price that stands still costs two. */
export function thinRuns(series: readonly (readonly [number, number])[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < series.length; i++) {
    const [t, p] = series[i]!;
    if (i > 0 && i < series.length - 1 && series[i - 1]![1] === p && series[i + 1]![1] === p) continue;
    out.push([t, p]);
  }
  return out;
}

/** Every market's samples since `sinceS`, oldest first, runs thinned (thinRuns), by market address. One query. */
export function samplesByMarket(db: Database, sinceS: number): Map<string, [number, number][]> {
  const raw = new Map<string, [number, number][]>();
  for (const r of db.query<{ market: string; ts: number; price: number }, [number]>("SELECT market, ts, price FROM display_sample WHERE ts >= ? ORDER BY market, ts").all(sinceS)) {
    const list = raw.get(r.market) ?? [];
    list.push([r.ts, r.price]);
    raw.set(r.market, list);
  }
  return new Map([...raw].map(([m, s]) => [m, thinRuns(s)]));
}
