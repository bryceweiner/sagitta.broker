// A memecoin pool feed's rounds (docs/params-elysium.md, "Memecoins": the reading rule the owner signed off on
// 2026-12-01), as the signer signs them and the watchdog recomputes them: the marks of a round at T on the 5 s grid
// (T − 10, T − 5, T; packages/sdk relayed.ts poolMarks), each the pool's price after the last final origin-chain
// transaction at or before it, and the listing round's pool rules. The Solana line's pool path (service.ts `pool`,
// `poolReading`, `followTick`, chain.ts `canonicalPool`), re-expressed for marks: a Pump.fun mark reads the PumpSwap
// vaults' finalized histories (signer/pumpswap.ts), a Pons mark is its slot0 proven from a header pair (signer/pons.ts).
//
// - Finality: a Pump.fun mark is read once Solana's finalized tip has a block time past it (every transaction at or
//   before it is then final); a Pons mark once its pair's child is RH_CONFIRM_S below Robinhood Chain's head.
// - The followers (service.ts FOLLOW and followTick): each pool a ticket's round waits on, as the keeper's relay names
//   it, and each pool a listing ask names, is followed. A Pump.fun pool's two vaults are read as their blocks finalize
//   (FOLLOW's limits, unchanged), and each due round's marks once final, so a sign request finds them read. A Pons
//   pool's marks are proven as they close (PONS_FOLLOW), since public endpoints keep only about 64 to 110 blocks of state
//   and a mark ten seconds old may no longer prove; a mark older than that is proven from the archive endpoint when the
//   box has one.
// - The listing round's rules (`listingRefusal`): the pool is the coin's canonical pool (pump.fun's graduation pool in
//   WSOL; a Pons V2 coin's native-ETH pool), the coin passes the origin's refusals (a Pump.fun mint with no freeze
//   authority, permanent delegate, transfer hook or pause, and not a coin the Solana line's bootstrap blocked; a Pons
//   coin past FactoryBase's refusals), the description's stem is the coin's symbol's letters and digits and is neither a
//   stock's, a crypto feed's nor a house stem (sdk relayedStemProblem), and the pool was at least LISTING_AGE_S old at the
//   round's first mark's window (T − 60).

import { BOOTSTRAP_COIN_BLOCKS, WSOL } from "@sagitta/config/solana";
import type { PoolKey } from "@sagitta/config";
import { poolStemOf, type RelayedOriginKey } from "@sagitta/config/origins";
import { ceilGrid, POOL_GRID_S, poolMarks, ponsTickWad, relayedStemProblem, type PoolMark, type RpcBlock } from "@sagitta/sdk";
import type { Hex } from "viem";
import { blockAtOrBefore, cachedBlocks, erc20SymbolBytes, type EvmCalls, initializedAfter, MarkNotReady, ponsCanonical, ponsCoinRefusal, type PonsMarkProof, proveMark, swapTickAt } from "./pons";
import { canonicalRefusal, coinSymbolBytes, FOLLOW, LedgerNotRead, type LedgerReader, type LedgerTx, metaplexMetadata, mintRefusal, pumpswapAnchored, pumpswapMark } from "./pumpswap";
import type { RefusalCause } from "./protocol";

/** A listing round's pool must have existed at least this long before the round (docs/params-elysium.md, "Listing asks"). */
export const LISTING_AGE_S = 60;
/**
 * Following a Pons pool (no Solana counterpart): the prover's cadence, how long a named pool stays followed after the
 * keeper or an ask last named it, how far back its first tick tries (a node may still hold that state), how long a proof
 * is kept (the round's post window, its retries and the watchdog's check fit in it), the most pools one tick proves, and
 * how long a mark that failed to prove is tried again each tick (past it, its state is likely gone: a request proves it
 * from the archive).
 */
export const PONS_FOLLOW = { everyMs: 1_000, holdMs: 150_000, askHoldMs: 10 * 60_000, backS: 10, keepMs: 10 * 60_000, poolsPerTick: 16, retryForS: 30 } as const;
/**
 * How long a pool named by the keeper or an ask stays followed after it was last named (Pump.fun). The relay names its
 * pools again each minute while a ticket waits, so a named hold outlasts that.
 */
export const PUMP_HOLD_MS = { named: 150_000, asked: 10 * 60_000 } as const;

/** Where the pool path reads its origins. */
export interface PoolSources {
  /** Solana at finalized (Helius first, as the stock relay reads it): a Pump.fun coin's pool, mint and vault histories. */
  readonly solana: LedgerReader | null;
  /** Robinhood Chain (ELYSIUM_RH_RPC_URL, then the official endpoint): a Pons coin's record, its logs and its marks. */
  readonly robinhood: EvmCalls | null;
  /** The follower's proofs of Pons marks (`PonsMarks`), shared by the signer's requests and its follower. */
  readonly pons: PonsMarks | null;
}

/** A pool round's marks as read, each with what it read (logged with the round), or why there are none yet. */
export type MarksRead =
  | { readonly marks: PoolMark[]; readonly inputs: string[]; readonly proofs?: readonly PonsMarkProof[] }
  | { readonly refused: string; readonly cause: RefusalCause };

/** A Pump.fun mark's refusal as the signer's cause: an account that did not read, a ledger a node lists short, or the rule's. */
const pumpCause = (r: { walk?: "depth" | "exhausted"; missing?: true }): RefusalCause => (r.missing || r.walk === "exhausted" ? "rpc" : "rule");

/** A read that failed (ask again): the ledger or a node not answering now. */
export function poolReadFailure(err: unknown): boolean {
  return err instanceof LedgerNotRead || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
}

/**
 * The three marks of a Pump.fun round at T: refused (`window`) until Solana's finalized tip has a block time past T,
 * then each mark by pumpswapMark. A pool that is not PumpSwap's, or a mark the rule refuses, is refused (`rule`).
 */
export async function pumpMarks(reader: LedgerReader, pool: string, T: number, signal?: AbortSignal): Promise<MarksRead> {
  const tip = await reader.finalizedTip(signal);
  if (tip.time <= T) return { refused: `the round at ${T} is not final on Solana yet (its finalized tip is at ${tip.time})`, cause: "window" };
  const f = await reader.facts(pool, signal);
  if ("refused" in f) return { refused: `the pool ${pool}: ${f.refused}`, cause: f.missing ? "rpc" : "rule" };
  const marks: PoolMark[] = [];
  const inputs: string[] = [];
  for (const m of poolMarks(T)) {
    // the vaults' histories listed by a node whose finalized view reaches the tip read above (one view): a node behind it
    // is a read that failed, never a short history taken for the whole
    let r: Awaited<ReturnType<typeof pumpswapMark>>;
    try {
      r = await pumpswapMark(reader, f, m, signal, tip.slot);
    } catch (err) {
      if (err instanceof LedgerNotRead) return { refused: `the mark at ${m}: ${err.message}`, cause: "rpc" };
      throw err;
    }
    if ("refused" in r) return { refused: `the mark at ${m}: ${r.refused}`, cause: pumpCause(r) };
    marks.push({ m, tickWad: r.tickWad, ref: r.ref });
    inputs.push(`pumpswap:${r.num}/${r.den}:${r.inputs}`);
  }
  return { marks, inputs };
}

/**
 * The three marks of a Pons round at T on the pool `id`: each mark's proof from the follower's store, else proven now;
 * refused (`window`) while a pair is not yet RH_CONFIRM_S below the head, and (`rpc`) while a mark's state no longer reads
 * anywhere. The pool's Swap logs cross-check each proven tick: the last Swap at or before a mark's block must show the
 * same tick (a disagreement is refused, `rule`; logs that do not read are noted, never a refusal).
 */
export async function ponsMarks(sources: PoolSources, id: Hex, T: number, signal?: AbortSignal): Promise<MarksRead> {
  const rpc = sources.robinhood;
  const store = sources.pons;
  if (!rpc || !store) return { refused: "this box reads no Robinhood Chain (ELYSIUM_RH_RPC_URL)", cause: "rule" };
  const proofs: PonsMarkProof[] = [];
  for (const m of poolMarks(T)) {
    try {
      proofs.push(await store.mark(id, m, signal));
    } catch (err) {
      if (err instanceof MarkNotReady) return { refused: `the mark at ${m}: ${err.message}`, cause: "window" };
      if (signal?.aborted) throw err;
      return { refused: `the mark at ${m} did not prove: ${err instanceof Error ? err.message : String(err)}`, cause: "rpc" };
    }
  }
  const inputs: string[] = proofs.map((p) => `pons:${p.block.number}:${p.block.hash}:${p.next.hash}:tick=${p.tick}`);
  // the cross-check: the tick after the pool's last Swap at or before each mark's block
  for (const [k, p] of proofs.entries()) {
    let s: Awaited<ReturnType<typeof swapTickAt>>;
    try {
      s = await swapTickAt(rpc, id, p.block.number, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      inputs[k] += ":swap=unread";
      continue;
    }
    if (s && s.tick !== p.tick) return { refused: `the mark at ${p.m}: the pool's last Swap at or before block ${p.block.number} (block ${s.block}) shows tick ${s.tick}, the proof ${p.tick}`, cause: "rule" };
    inputs[k] += s ? `:swap=${s.block}` : ":swap=none";
  }
  return { marks: proofs.map((p) => ({ m: p.m, tickWad: ponsTickWad(p.tick), ref: p.block.number })), inputs, proofs };
}

// ---------------------------------------------------------------------------------------------------------------
// The listing round's pool rules
// ---------------------------------------------------------------------------------------------------------------

/** The stem a coin's symbol gives: its ASCII letters and digits, at most 12 (the side tokens' rule), or "" when none. */
export function stemOfSymbol(symbol: Uint8Array): string {
  return new TextDecoder().decode(symbol).replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
}

/** A pool that passes the listing rules: its coin (a mint or an address) and, for Pons, its key. */
export type ListingVerdict = { readonly coin: string; readonly symbol: string; readonly key?: PoolKey } | { readonly refused: string; readonly cause: RefusalCause };

/**
 * Whether a pool feed's listing round may be signed for this pool and description (the Solana line's "first reading only
 * for a canonical pool", with the Elysium memecoins' rules): the canonical pool, the coin's refusals, the stem that names
 * the coin and is not reserved, and the pool's age at T − 60. Reads fail as throws (asked again).
 */
export async function listingRefusal(sources: PoolSources, origin: RelayedOriginKey, pool: string, description: string, T: number, signal?: AbortSignal): Promise<ListingVerdict> {
  const stem = poolStemOf(description, origin);
  if (stem === null) return { refused: `the description "${description}" is not a pool feed's for ${origin}`, cause: "rule" };
  const reserved = relayedStemProblem(stem);
  if (reserved) return { refused: reserved, cause: "rule" };
  let coin: string;
  let symbol: Uint8Array | null;
  let key: PoolKey | undefined;
  if (origin === "solana") {
    const reader = sources.solana;
    if (!reader) return { refused: "this box reads no Solana", cause: "rule" };
    const f = await reader.facts(pool, signal);
    if ("refused" in f) return { refused: `the pool ${pool}: ${f.refused}`, cause: f.missing ? "rpc" : "rule" };
    if (f.mint1 !== WSOL.mint) return { refused: `the pool quotes ${f.mint1}, not wrapped SOL: a Pump.fun coin lists on its WSOL pool only`, cause: "rule" };
    // chain.ts canonicalPool's PumpSwap branch: pump.fun's graduation pool of its base in WSOL (index 0, its
    // pool-authority PDA as creator, re-deriving)
    const canonical = canonicalRefusal(f, f.mint0, WSOL.mint);
    if (canonical) return { refused: canonical, cause: "rule" };
    coin = f.mint0;
    if ((BOOTSTRAP_COIN_BLOCKS as readonly string[]).includes(coin)) return { refused: `the coin ${coin} is a crypto feed's asset, which the signers never attest as a relayed coin`, cause: "rule" };
    const mint = await reader.account(coin, signal);
    if (!mint) return { refused: `the coin's mint ${coin} does not read`, cause: "rpc" };
    const bad = mintRefusal(mint.owner, mint.data);
    if (bad) return { refused: bad, cause: "rule" };
    const meta = await reader.account(metaplexMetadata(coin), signal);
    symbol = coinSymbolBytes(mint.data, meta?.data ?? null);
    const age = await reader.touchedBy(pool, T - LISTING_AGE_S, 5, signal, (await reader.finalizedTip(signal)).slot);
    if (age === null) return { refused: `the pool's history did not reach back to ${T - LISTING_AGE_S} in the pages read: its age is not known yet`, cause: "rpc" };
    if (!age) return { refused: `the pool was not ${LISTING_AGE_S} s old at the round (no transaction on it at or before ${T - LISTING_AGE_S})`, cause: "rule" };
  } else {
    const rpc = sources.robinhood;
    if (!rpc) return { refused: "this box reads no Robinhood Chain (ELYSIUM_RH_RPC_URL)", cause: "rule" };
    const c = await ponsCanonical(rpc, pool as Hex, signal);
    if ("refused" in c) return { refused: c.refused, cause: "rule" };
    coin = c.coin;
    key = c.key;
    const bad = await ponsCoinRefusal(rpc, c.coin, signal);
    if (bad) return { refused: bad, cause: "rule" };
    symbol = await erc20SymbolBytes(rpc, c.coin, signal);
    // its Initialize lies at or before the last block of T − 60: no Initialize of the pool after that block
    const blocks = cachedBlocks(rpc);
    const before = await blockAtOrBefore(blocks, T - LISTING_AGE_S, 8_192n, signal);
    const at = await blockAtOrBefore(blocks, T, 8_192n, signal);
    if (await initializedAfter(rpc, pool as Hex, before, at, signal)) return { refused: `the pool was not ${LISTING_AGE_S} s old at the round (initialized after block ${before}, the last at or before ${T - LISTING_AGE_S})`, cause: "rule" };
  }
  if (!symbol) return { refused: `the coin ${coin}'s symbol does not read, so no stem is known to name it`, cause: "rule" };
  const want = stemOfSymbol(symbol);
  if (!want) return { refused: `the coin ${coin}'s symbol has no letter or digit, so no stem names it`, cause: "rule" };
  if (stem !== want) return { refused: `the description's stem ${stem} does not name the coin ${coin}, whose symbol gives ${want}`, cause: "rule" };
  return { coin, symbol: want, ...(key ? { key } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// The followers
// ---------------------------------------------------------------------------------------------------------------

/** A followed pool's state: when it was last visited, whether a stretch is left unread, busy vaults, due rounds, until when. */
interface PumpFollowed {
  at: number;
  more: boolean;
  busyUntil: Map<string, number>;
  due: number[];
  until: number;
}

/**
 * Following the Pump.fun pools a ticket's round waits on, or a listing ask names, as their blocks finalize (service.ts
 * followTick, owner 2026-11-15; S11e reviews): at most FOLLOW.poolsPerTick pools a tick, first those with a round due or
 * a stretch their last visit left unread, then the rest once each has rested FOLLOW.restMs. A visit reads each due
 * round's marks once final (as the round's own request will, so the request finds them read), then what landed on each
 * vault since its last visit from its frontier, every transaction, at most FOLLOW.budget fetches an address a visit. A
 * vault whose unread stretch shows FOLLOW.busyAnchors of its rule's anchors is busy for FOLLOW.busyMs: its frontier only
 * moves. At most FOLLOW.perMinute transactions in any minute; nothing is signed.
 */
export class PumpFollower {
  readonly #reader: LedgerReader;
  readonly #now: () => number;
  readonly #followed = new Map<string, PumpFollowed>();
  readonly #walked = new Set<string>();
  #spent: { at: number; n: number }[] = [];

  constructor(o: { reader: LedgerReader; now?: () => number }) {
    this.#reader = o.reader;
    this.#now = o.now ?? Date.now;
  }

  /** The pools followed now. */
  get pools(): string[] {
    return [...this.#followed.keys()];
  }

  /** Follows `pool` for `holdMs` from now (or longer, if it already is), with the rounds due on it (grid times only). */
  follow(pool: string, due: readonly number[], holdMs: number): void {
    const now = this.#now();
    const s = this.#followed.get(pool) ?? { at: 0, more: false, busyUntil: new Map<string, number>(), due: [], until: 0 };
    s.until = Math.max(s.until, now + holdMs);
    s.due = [...new Set([...s.due, ...due.filter(dueRound)])].filter((t) => !this.#walked.has(`${pool}:${t}`)).sort((a, b) => a - b).slice(0, 64);
    this.#followed.set(pool, s);
    if (this.#walked.size > 20_000) this.#walked.clear();
  }

  async tick(signal?: AbortSignal): Promise<{ visited: number; fetched: number }> {
    const now = this.#now();
    for (const [p, s] of this.#followed) {
      if (s.until > now) continue;
      this.#followed.delete(p);
      // a pool no longer followed: its facts and both vaults' frontiers go (read again if it is asked for)
      this.#reader.forget(p);
    }
    this.#spent = this.#spent.filter((x) => now - x.at < 60_000);
    const left = FOLLOW.perMinute - this.#spent.reduce((sum, x) => sum + x.n, 0);
    if (left <= 0) return { visited: 0, fetched: 0 };
    const urgent = (s: PumpFollowed) => s.more || s.due.length > 0;
    const visit = [...this.#followed]
      .filter(([, s]) => urgent(s) || now - s.at >= FOLLOW.restMs)
      .sort(([, a], [, b]) => Number(urgent(b)) - Number(urgent(a)) || a.at - b.at)
      .slice(0, FOLLOW.poolsPerTick);
    if (!visit.length) return { visited: 0, fetched: 0 };
    let finalTime: number;
    let finalSlot: bigint;
    try {
      ({ time: finalTime, slot: finalSlot } = await this.#reader.finalizedTip(signal));
    } catch {
      return { visited: 0, fetched: 0 };
    }
    const reader = this.#reader;
    reader.cap(left);
    const before = reader.fetched;
    try {
      for (const [pool, s] of visit) {
        s.at = now;
        try {
          const f = await reader.facts(pool, signal);
          if ("refused" in f) continue;
          // each due round's marks once final, as its own request will read them (nothing is signed here)
          for (const T of [...s.due]) {
            if (T >= finalTime) break;
            try {
              for (const m of poolMarks(T)) await pumpswapMark(reader, f, m, signal, finalSlot);
            } catch (err) {
              if (err instanceof LedgerNotRead) break; // its budget used, or a read that failed: next tick
              if (!(err instanceof RangeError)) throw err;
              // not a round's time (follow() takes grid times only): dropped, never a stall of the pool's visits
            }
            s.due = s.due.filter((x) => x !== T);
            this.#walked.add(`${pool}:${T}`);
          }
          const addresses: [string, (t: LedgerTx) => boolean][] = [
            [f.vault1, (t) => pumpswapAnchored(f, t)],
            [f.vault0, (t) => t.balances.has(f.vault0)],
          ];
          // each address on its own: a base vault's rule takes any transaction naming it as its anchor, so padding there
          // makes only that address busy, never the quote vault beside it
          let more = false;
          for (const [address, isAnchor] of addresses) {
            const busy = (s.busyUntil.get(address) ?? 0) > now;
            const r = await reader.followFrom(address, isAnchor, busy ? 0 : FOLLOW.budget, signal, finalSlot);
            if (!busy && r.more && r.anchors >= FOLLOW.busyAnchors) {
              s.busyUntil.set(address, now + FOLLOW.busyMs);
              reader.dropGap(address);
            } else more ||= r.more;
          }
          s.more = more;
        } catch (err) {
          if (signal?.aborted) throw err;
          // a read that failed: what was read is kept, and the next visit goes on
        }
      }
    } finally {
      // what this tick fetched counts against the minute's budget, whatever ended it
      reader.cap(null);
      this.#spent.push({ at: now, n: reader.fetched - before });
    }
    return { visited: visit.length, fetched: reader.fetched - before };
  }
}

/**
 * A followed Pons pool: the first mark to prove, until when it is followed, whether the keeper's relay named it (a
 * ticket waits; an asked pool is not), and when a tick last took it (proved or tried its marks).
 */
interface PonsFollowed {
  from: number;
  until: number;
  named: boolean;
  triedAt: number;
}

/**
 * The proofs of Pons marks, taken as each mark closes (PONS_FOLLOW): the pools a ticket's round waits on, as the keeper's
 * relay names them, and those a listing ask or a request names. Each tick reads Robinhood Chain's head once and proves,
 * for each followed pool, every grid mark whose pair is now RH_CONFIRM_S below it and not yet proven (a mark that fails
 * to prove is not tried again by the tick: a request proves it then, from the archive when the box has one). A
 * request's mark comes from here, else is proven at once (the main endpoint, then the archive). Proofs are kept
 * PONS_FOLLOW.keepMs. Both signers prove (the standby may stand in, and its box's watchdog checks the primary's rounds
 * against these proofs).
 */
export class PonsMarks {
  readonly #rpc: EvmCalls;
  readonly #archive: EvmCalls | null;
  readonly #now: () => number;
  readonly #proofs = new Map<string, { p: PonsMarkProof; at: number }>();
  readonly #followed = new Map<string, PonsFollowed>();
  /** The pair found for each mark (the main endpoint's): every pool's proof at that mark takes the same. */
  readonly #pairs = new Map<number, { b: RpcBlock; next: RpcBlock }>();

  constructor(o: { rpc: EvmCalls; archive?: EvmCalls | null; now?: () => number }) {
    this.#rpc = cachedBlocks(o.rpc);
    this.#archive = o.archive ? cachedBlocks(o.archive) : null;
    this.#now = o.now ?? Date.now;
  }

  /** The pools followed now, by PoolId. */
  get pools(): string[] {
    return [...this.#followed.keys()];
  }

  /**
   * Follows the pool `id` for `holdMs` from now, its first mark PONS_FOLLOW.backS before now; `named` when the keeper's
   * relay named it (a ticket waits on it), which a tick proves before the pools a listing ask named.
   */
  follow(id: Hex, holdMs: number, named = true): void {
    const k = id.toLowerCase();
    const now = this.#now();
    const s = this.#followed.get(k);
    if (s) {
      s.until = Math.max(s.until, now + holdMs);
      s.named ||= named;
      return;
    }
    this.#followed.set(k, { from: ceilGrid(Math.floor(now / 1000) - PONS_FOLLOW.backS), until: now + holdMs, named, triedAt: 0 });
  }

  /** A kept proof of `id` at mark `m`, or null. */
  get(id: Hex, m: number): PonsMarkProof | null {
    return this.#proofs.get(`${id.toLowerCase()}:${m}`)?.p ?? null;
  }

  /** The mark's proof: kept, else proven now from the main endpoint, then the archive. Throws MarkNotReady before it closes. */
  async mark(id: Hex, m: number, signal?: AbortSignal): Promise<PonsMarkProof> {
    const kept = this.get(id, m);
    if (kept) return kept;
    let p: PonsMarkProof;
    try {
      p = await proveMark(this.#rpc, id, m, { maxBack: 8_192n, pairs: this.#pairs, ...(signal ? { signal } : {}) });
    } catch (err) {
      if (err instanceof MarkNotReady || !this.#archive || signal?.aborted) throw err;
      p = await proveMark(this.#archive, id, m, { maxBack: 1n << 20n, ...(signal ? { signal } : {}) });
    }
    this.#keep(p);
    return p;
  }

  #keep(p: PonsMarkProof): void {
    const now = this.#now();
    this.#proofs.set(`${p.poolId.toLowerCase()}:${p.m}`, { p, at: now });
    if (this.#proofs.size > 4_096) for (const [k, v] of this.#proofs) if (now - v.at > PONS_FOLLOW.keepMs) this.#proofs.delete(k);
  }

  /**
   * One tick: the followed pools' closed marks proven, at most PONS_FOLLOW.poolsPerTick pools, those the relay named
   * first, then the least recently taken (so pools whose marks keep failing never crowd out the rest); a mark that failed
   * is tried again on the next tick while it is younger than PONS_FOLLOW.retryForS.
   */
  async tick(signal?: AbortSignal): Promise<{ proven: number; failed: number }> {
    const now = this.#now();
    for (const [k, s] of this.#followed) if (s.until <= now) this.#followed.delete(k);
    for (const [k, v] of this.#proofs) if (now - v.at > PONS_FOLLOW.keepMs) this.#proofs.delete(k);
    if (!this.#followed.size) return { proven: 0, failed: 0 };
    let headTime: number;
    try {
      const b = await this.#rpc.call<{ timestamp?: Hex } | null>("eth_getBlockByNumber", ["latest", false], signal ? { signal } : {});
      if (!b?.timestamp) return { proven: 0, failed: 0 };
      headTime = Number(BigInt(b.timestamp));
    } catch {
      return { proven: 0, failed: 0 };
    }
    // the newest mark whose pair can be below the head by the margin: the child's time is at least m + 1
    const last = Math.floor((headTime - 1 - 2) / POOL_GRID_S) * POOL_GRID_S;
    let proven = 0;
    let failed = 0;
    const order = [...this.#followed].sort(([, a], [, b]) => Number(b.named) - Number(a.named) || a.triedAt - b.triedAt).slice(0, PONS_FOLLOW.poolsPerTick);
    for (const [id, s] of order) {
      s.triedAt = now;
      // the marks past the retry window that never proved are left to a request (the archive's)
      const retryFrom = ceilGrid(Math.max(0, headTime - PONS_FOLLOW.retryForS));
      if (s.from < retryFrom) s.from = retryFrom;
      for (let m = s.from; m <= last; m += POOL_GRID_S) {
        if (this.get(id as Hex, m)) continue;
        try {
          this.#keep(await proveMark(this.#rpc, id as Hex, m, { maxBack: 8_192n, pairs: this.#pairs, ...(signal ? { signal } : {}) }));
          proven++;
        } catch (err) {
          if (err instanceof MarkNotReady) break;
          if (signal?.aborted) throw err;
          failed++; // tried again on the next tick, while the mark is inside the retry window
        }
      }
    }
    return { proven, failed };
  }
}

/** Whether `t` can be a pool round's time: a whole second on the 5 s grid, with a window (the relay's `due`, /v1/hot's). */
export const dueRound = (t: number): boolean => Number.isSafeInteger(t) && t >= 2 * POOL_GRID_S && t % POOL_GRID_S === 0;

/** The address a Pump.fun or Pons pool is followed by: the PumpSwap pool account, or the PoolId in lower case. */
export const poolKeyOf = (origin: RelayedOriginKey, pool: string): string => (origin === "robinhood" ? pool.toLowerCase() : pool);
