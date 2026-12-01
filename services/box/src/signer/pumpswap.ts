// PumpSwap's price rule, pump.fun's canonical pool, a Pump.fun coin's mint checks and the finalized ledger reader the
// signer prices a Pump.fun coin's marks from (docs/params-elysium.md, "Memecoins"). Taken from the Solana line
// (origin/solana-main): `pumpswapPrice`, `pumpswapAnchored` and the PumpSwap half of `ledgerTx` from
// services/box/src/signer/venues.ts, `pumpswapCanonical` and the PumpSwap branch of `canonicalPool` from
// services/box/src/signer/chain.ts, `LedgerReader`, `WALK` and `FOLLOW` from services/box/src/signer/service.ts, the coin
// rule `coin_listable` from crates/sagitta-market-interface/src/token.rs and the symbol read of
// services/box/src/sagitta/meta.ts `coinNames`; the program ids and seeds are packages/config's (`@sagitta/config/solana`
// VENUES.pumpswap, LAUNCHPADS.pumpFun, WSOL and METAPLEX, the Solana line's); docs/port-map.md, "Memecoins", lists them.
// The memecoin probes (scripts/elysium/meme.ts) read this file through scripts/elysium/pumpswap.ts, where M0 wrote it.
// The rules' text is kept; what changed is the plumbing: @solana/kit's base58 and PDA helpers become the SDK's base58 and
// a local PDA search (sha256 and an ed25519 on-curve test, both platform-free), a transaction is kept as the rule reads it
// (`LedgerTx`), so a fixture carries no more than that, and the reader walks a vault's history to a mark's block time
// where the Solana line walked to a target slot. It imports nothing of the box's own, so the probes take it whole.
//
// The price (venues.ts): (quote vault + virtual quote reserves) ÷ base vault, in raw units. The vaults' balances are the
// post balances of the newest transaction at or before the mark that touched each vault; the virtual quote reserve moves
// only with v2 trades' kept fees, sweeps and boosts, so it is carried from the newest anchor at or before the mark in the
// quote vault's history: a Buy or Sell event (its pre-trade raw reserve and virtual reserve, plus or minus what the
// trade moved, give the effective reserve after it, and so the virtual reserve against the transaction's post balance),
// or a boost event (which states it); each sweep after the anchor adds its amount back (it moves the fee out of the vault
// without moving the price). Rule zero holds: a finalized ledger replayed, never live state.

import { LAUNCHPADS, METAPLEX, SOLANA_PROGRAMS, VENUES, WSOL } from "@sagitta/config/solana";
import { base58Decode, base58Encode, pumpswapTickWad } from "@sagitta/sdk";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";

/** PumpSwap's program, pump.fun's, wrapped SOL and the seeds of a graduation pool (packages/config/src/solana.ts). */
export const PUMPSWAP = {
  program: VENUES.pumpswap.program,
  pumpFun: LAUNCHPADS.pumpFun.program,
  poolAuthoritySeed: LAUNCHPADS.pumpFun.poolAuthoritySeed,
  poolSeed: LAUNCHPADS.pumpFun.poolSeed,
  wsol: WSOL.mint,
} as const;

/** The event-CPI tag Anchor programs prefix their self-CPI events with (sha256("anchor:event")[..8], as stored). */
export const EVENT_TAG = "e445a52e51cb9a1d";
/** PumpSwap's Anchor event discriminators: sha256("event:<Name>")[..8]. */
export const EVENTS = {
  pumpBuy: "67f4521f2cf57777",
  pumpSell: "3e2f370aa503dc2a",
  pumpSweep: "82a42461e48287a5",
  pumpInitBoost: "ae7c4af90451f611",
  pumpBoostBurn: "3f451c16305cc2b9",
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Program-derived addresses
// ---------------------------------------------------------------------------------------------------------------

const P = (1n << 255n) - 19n;
const modp = (x: bigint) => ((x % P) + P) % P;
function powmod(b: bigint, e: bigint): bigint {
  let r = 1n;
  b = modp(b);
  for (; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P;
  return r;
}
/** Ed25519's d = -121665 / 121666. */
const D = modp(-121_665n * powmod(121_666n, P - 2n));

/**
 * Whether 32 bytes decompress to an ed25519 point, as curve25519-dalek's `CompressedEdwardsY::decompress` (which the
 * runtime's PDA search calls) decides: y is the bytes little-endian with the sign bit cleared, reduced mod p; the point
 * exists when (y² − 1) / (d·y² + 1) is a square mod p.
 */
export function onCurve(bytes: Uint8Array): boolean {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]!);
  y = modp(y & ((1n << 255n) - 1n));
  const yy = (y * y) % P;
  const u = modp(yy - 1n);
  const v = modp(D * yy + 1n);
  const x2 = (u * powmod(v, P - 2n)) % P;
  return x2 === 0n || powmod(x2, (P - 1n) / 2n) === 1n;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/** findProgramAddress: the first bump from 255 down whose sha256(seeds, bump, program, "ProgramDerivedAddress") is off the curve. */
export function findProgramAddress(seeds: readonly Uint8Array[], program: string): { address: string; bump: number } {
  const prog = base58Decode(program);
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, Uint8Array.of(bump), prog, utf8("ProgramDerivedAddress")];
    const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      buf.set(p, at);
      at += p.length;
    }
    const h = hexToBytes(sha256(buf));
    if (!onCurve(h)) return { address: base58Encode(h), bump };
  }
  throw new Error("no off-curve bump");
}

/** pump.fun's graduated pool of `base` in `quote`: PDA(["pool", 0u16, PDA(["pool-authority", base], pump.fun), base, quote]). */
export function pumpswapCanonical(base: string, quote: string): { poolAuthority: string; pool: string } {
  const { address: poolAuthority } = findProgramAddress([utf8(PUMPSWAP.poolAuthoritySeed), base58Decode(base)], PUMPSWAP.pumpFun);
  const { address: pool } = findProgramAddress([utf8(PUMPSWAP.poolSeed), new Uint8Array(2), base58Decode(poolAuthority), base58Decode(base), base58Decode(quote)], PUMPSWAP.program);
  return { poolAuthority, pool };
}

/** A coin's Metaplex metadata account: PDA(["metadata", Metaplex, mint], Metaplex). */
export function metaplexMetadata(mint: string): string {
  return findProgramAddress([utf8(METAPLEX.seed), base58Decode(METAPLEX.program), base58Decode(mint)], METAPLEX.program).address;
}

// ---------------------------------------------------------------------------------------------------------------
// The pool's static facts, and whether it is the coin's graduation pool
// ---------------------------------------------------------------------------------------------------------------

const key = (d: Uint8Array, at: number) => base58Encode(d.subarray(at, at + 32));
const u64 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(at, true);
const u32 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(at, true);
const u16 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint16(at, true);
const i128 = (d: Uint8Array, at: number) => BigInt.asIntN(128, (u64(d, at + 8) << 64n) | u64(d, at));

/** A PumpSwap pool account's static fields: base and quote mints, their vaults, its index and creator. Prices never come from here. */
export interface PoolFacts {
  readonly pool: string;
  readonly index: number;
  readonly creator: string;
  /** Base (the coin) and quote: the price is the quote per base. */
  readonly mint0: string;
  readonly mint1: string;
  readonly vault0: string;
  readonly vault1: string;
}

export function poolFacts(pool: string, owner: string, data: Uint8Array): PoolFacts | { refused: string } {
  if (owner !== PUMPSWAP.program) return { refused: `the pool is owned by ${owner}, not PumpSwap` };
  if (data.length < 203) return { refused: "a PumpSwap pool account shorter than its fixed fields" };
  return { pool, index: new DataView(data.buffer, data.byteOffset).getUint16(9, true), creator: key(data, 11), mint0: key(data, 43), mint1: key(data, 75), vault0: key(data, 139), vault1: key(data, 171) };
}

/** chain.ts canonicalPool's PumpSwap branch: the coin's graduation pool is index 0, created by its pool-authority PDA, and re-derives. */
export function canonicalRefusal(f: PoolFacts, coin: string, quote: string): string | null {
  if (f.mint0 !== coin) return "the coin is not this PumpSwap pool's base: not a graduation pool";
  const want = pumpswapCanonical(coin, quote);
  if (f.index !== 0 || f.creator !== want.poolAuthority || f.pool !== want.pool) return "not the coin's graduated PumpSwap pool (index 0, created by its pool-authority PDA, re-deriving)";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The coin's mint: the listing rule and its symbol
// ---------------------------------------------------------------------------------------------------------------

/** The SPL Token and Token-2022 layouts the coin rule reads (crates/sagitta-market-interface consts.rs, token2022). */
export const MINT_LAYOUT = {
  baseLen: 82,
  accountLen: 165,
  accountTypeAt: 165,
  accountTypeMint: 1,
  isInitialized: 45,
  freezeAuthority: 46,
  tlvHeader: 4,
  extPermanentDelegate: 12,
  extTransferHook: 14,
  extTokenMetadata: 19,
  extPausable: 26,
} as const;

/** Whether `data`, owned by `owner`, is an initialized SPL Token or Token-2022 mint (token.rs is_initialized_mint). */
export function isInitializedMint(owner: string, data: Uint8Array): boolean {
  const L = MINT_LAYOUT;
  const legacy = owner === SOLANA_PROGRAMS.token && data.length === L.baseLen;
  const t22 = owner === SOLANA_PROGRAMS.token2022 && (data.length === L.baseLen || (data.length > L.accountLen && data[L.accountTypeAt] === L.accountTypeMint));
  return (legacy || t22) && data[L.isInitialized] === 1;
}

/** A Token-2022 mint's TLV extension of type `ext`, or null (token.rs mint_extension). */
export function mintExtension(data: Uint8Array, ext: number): Uint8Array | null {
  const L = MINT_LAYOUT;
  if (data.length <= L.accountLen || data[L.accountTypeAt] !== L.accountTypeMint) return null;
  let at = L.accountLen + 1;
  while (at + L.tlvHeader <= data.length) {
    const t = u16(data, at);
    const len = u16(data, at + 2);
    if (t === 0) return null;
    if (at + L.tlvHeader + len > data.length) return null;
    const value = data.subarray(at + L.tlvHeader, at + L.tlvHeader + len);
    if (t === ext) return value;
    at += L.tlvHeader + len;
  }
  return null;
}

/**
 * Why a coin mint may not list, or null (token.rs coin_listable, the plan's pricing-integrity rule): it keeps no freeze
 * authority (legacy SPL or Token-2022), and no Token-2022 permanent delegate, transfer hook (authority or program) or
 * pause authority, each of which would let its holder move or stop pool balances for free. `data` must be an initialized
 * mint (`isInitializedMint`), checked here first.
 */
export function mintRefusal(owner: string, data: Uint8Array): string | null {
  const L = MINT_LAYOUT;
  if (!isInitializedMint(owner, data)) return "the coin's mint is not an initialized SPL Token or Token-2022 mint";
  if (u32(data, L.freezeAuthority) !== 0) return "the coin's mint keeps a freeze authority";
  if (owner !== SOLANA_PROGRAMS.token2022 || data.length <= L.accountLen) return null;
  const set = (v: Uint8Array | null, len: number) => v !== null && (v.length < len || v.subarray(0, len).some((b) => b !== 0));
  if (set(mintExtension(data, L.extPermanentDelegate), 32)) return "the coin's mint names a permanent delegate";
  if (set(mintExtension(data, L.extTransferHook), 64)) return "the coin's mint names a transfer hook";
  if (set(mintExtension(data, L.extPausable), 33)) return "the coin's mint names a pause authority";
  return null;
}

/**
 * A coin's symbol bytes (meta.ts coinNames): its Token-2022 TokenMetadata extension's symbol, else its Metaplex
 * metadata's (each a u32-length string; Metaplex's zero-padded), or null when neither reads.
 */
export function coinSymbolBytes(mint: Uint8Array | null, metaplex: Uint8Array | null): Uint8Array | null {
  const str = (d: Uint8Array, at: number): { s: Uint8Array; next: number } | null => {
    if (at + 4 > d.length) return null;
    const n = u32(d, at);
    if (at + 4 + n > d.length || n > 200) return null;
    return { s: d.subarray(at + 4, at + 4 + n), next: at + 4 + n };
  };
  // Token-2022: the TokenMetadata extension (type 19): update authority (32), mint (32), name, symbol, uri
  const tm = mint ? mintExtension(mint, MINT_LAYOUT.extTokenMetadata) : null;
  if (tm) {
    const name = str(tm, 64);
    const symbol = name ? str(tm, name.next) : null;
    if (symbol) return symbol.s;
  }
  // Metaplex: key (1), update authority (32), mint (32), name, symbol
  if (metaplex && metaplex.length > 69) {
    const name = str(metaplex, 65);
    const symbol = name ? str(metaplex, name.next) : null;
    if (symbol) {
      const end = symbol.s.indexOf(0);
      return end < 0 ? symbol.s : symbol.s.subarray(0, end);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// A finalized transaction as the rule reads it
// ---------------------------------------------------------------------------------------------------------------

/** A finalized transaction, as much of it as the PumpSwap rule reads (venues.ts LedgerTx, without the CPMM fields). */
export interface LedgerTx {
  readonly signature: string;
  readonly slot: bigint;
  /** The block's time (getTransaction's blockTime), which places it against a mark. */
  readonly blockTime: number;
  /** Post token balances by token-account address (raw amounts). */
  readonly balances: ReadonlyMap<string, bigint>;
  /** Self-CPI events in execution order: the emitting program and the bytes after the event-CPI tag. */
  readonly events: readonly { readonly program: string; readonly data: Uint8Array }[];
}

/** What getTransaction answers (json encoding) that the rule reads. */
export interface RawTx {
  readonly slot: number;
  readonly blockTime?: number | null;
  readonly meta: {
    readonly err: unknown;
    readonly postTokenBalances?: readonly { readonly accountIndex: number; readonly uiTokenAmount: { readonly amount: string } }[] | null;
    readonly innerInstructions?: readonly { readonly index: number; readonly instructions: readonly { readonly programIdIndex: number; readonly data: string }[] }[] | null;
    readonly loadedAddresses?: { readonly writable: readonly string[]; readonly readonly: readonly string[] } | null;
  } | null;
  readonly transaction: { readonly message: { readonly accountKeys: readonly (string | { readonly pubkey: string })[] } };
}

/** venues.ts ledgerTx's balances and events: null when the transaction failed (its changes were rolled back) or does not read. */
export function ledgerTx(signature: string, raw: RawTx | null): LedgerTx | null {
  if (!raw?.meta || raw.meta.err || typeof raw.blockTime !== "number") return null;
  const keys = [
    ...raw.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)),
    ...(raw.meta.loadedAddresses?.writable ?? []),
    ...(raw.meta.loadedAddresses?.readonly ?? []),
  ];
  const balances = new Map<string, bigint>();
  for (const b of raw.meta.postTokenBalances ?? []) {
    const k = keys[b.accountIndex];
    if (k !== undefined && /^\d+$/.test(b.uiTokenAmount.amount)) balances.set(k, BigInt(b.uiTokenAmount.amount));
  }
  const events: { program: string; data: Uint8Array }[] = [];
  const groups = [...(raw.meta.innerInstructions ?? [])].sort((a, b) => a.index - b.index);
  for (const g of groups) {
    for (const ix of g.instructions) {
      const program = keys[ix.programIdIndex];
      if (!program) continue;
      let data: Uint8Array;
      try {
        data = base58Decode(ix.data);
      } catch {
        continue;
      }
      if (data.length >= 16 && bytesToHex(data.subarray(0, 8)).slice(2) === EVENT_TAG) events.push({ program, data: data.subarray(8) });
    }
  }
  return { signature, slot: BigInt(raw.slot), blockTime: raw.blockTime, balances, events };
}

/** The event's name (by discriminator) and its body, for PumpSwap's events. */
function eventsOf(tx: LedgerTx): { name: string; body: Uint8Array }[] {
  const out: { name: string; body: Uint8Array }[] = [];
  for (const e of tx.events) {
    if (e.program !== PUMPSWAP.program) continue;
    const disc = bytesToHex(e.data.subarray(0, 8)).slice(2);
    const name = (Object.entries(EVENTS) as [string, string][]).find(([, v]) => v === disc)?.[0];
    if (name) out.push({ name, body: e.data.subarray(8) });
  }
  return out;
}

/**
 * PumpSwap's events of one pool in a transaction, in order: a Buy or Sell names its pool at body offset 112, a boost at
 * 72, a sweep at 8. Another pool's events are never this pool's.
 */
export function pumpswapEventsOf(f: Pick<PoolFacts, "pool">, t: LedgerTx): { name: string; body: Uint8Array }[] {
  return eventsOf(t).filter((e) => {
    const at = e.name === "pumpSweep" ? 8 : e.name === "pumpBuy" || e.name === "pumpSell" ? 112 : 72;
    return e.body.length >= at + 32 && key(e.body, at) === f.pool;
  });
}

/** Whether a transaction anchors the pool's virtual quote reserve: a Buy, Sell or boost event of this pool. */
export function pumpswapAnchored(f: Pick<PoolFacts, "pool">, t: LedgerTx): boolean {
  return pumpswapEventsOf(f, t).some((e) => e.name !== "pumpSweep");
}

export type Price = { readonly num: bigint; readonly den: bigint } | { readonly refused: string };

/**
 * PumpSwap's effective price at the mark: `quoteTxs` and `baseTxs` are the vaults' successful transactions at or before
 * it, newest first.
 */
export function pumpswapPrice(f: PoolFacts, quoteTxs: readonly LedgerTx[], baseTxs: readonly LedgerTx[]): Price {
  const q = quoteTxs.find((t) => t.balances.has(f.vault1));
  const b = baseTxs.find((t) => t.balances.has(f.vault0));
  if (!q || !b) return { refused: "no transaction at or before the target shows both vaults' balances" };
  const qraw = q.balances.get(f.vault1)!;
  const base = b.balances.get(f.vault0)!;
  if (base === 0n) return { refused: "the base vault is empty" };
  let sweeps = 0n;
  for (const t of quoteTxs) {
    const evs = pumpswapEventsOf(f, t);
    // the newest anchor in this transaction, and the sweeps after it
    let anchor = -1;
    for (let i = evs.length - 1; i >= 0; i--)
      if (evs[i]!.name !== "pumpSweep") {
        anchor = i;
        break;
      }
    if (anchor < 0) {
      for (const e of evs) sweeps += u64(e.body, 168);
      continue;
    }
    const e = evs[anchor]!;
    const post = t.balances.get(f.vault1);
    if (post === undefined) return { refused: `the anchor ${t.signature} does not show the quote vault's balance` };
    let effAfter: bigint;
    if (e.name === "pumpBuy" || e.name === "pumpSell") {
      const preRaw = u64(e.body, 48);
      let vqrPre: bigint;
      let moved: bigint;
      if (e.name === "pumpSell") {
        vqrPre = i128(e.body, 384);
        moved = -u64(e.body, 96);
      } else {
        // ix_name: a Borsh string at 393, then cashback_fee_basis_points, cashback, buyback_fee_basis_points,
        // buyback_fee (4 × u64), then virtual_quote_reserves
        const len = u32(e.body, 393);
        const at = 393 + 4 + len + 32;
        if (e.body.length < at + 16) return { refused: `a malformed BuyEvent in ${t.signature}` };
        vqrPre = i128(e.body, at);
        moved = u64(e.body, 96);
      }
      effAfter = preRaw + vqrPre + moved;
    } else if (e.name === "pumpInitBoost") {
      effAfter = u64(e.body, 120) + i128(e.body, 104);
    } else {
      effAfter = u64(e.body, 176) + i128(e.body, 160);
    }
    const vqrAfter = effAfter - post;
    const eff = qraw + vqrAfter + sweeps;
    if (eff <= 0n) return { refused: "a non-positive effective quote reserve" };
    return { num: eff, den: base };
  }
  return { refused: "no trade or boost event within the history walked" };
}

// ---------------------------------------------------------------------------------------------------------------
// A fixture's transactions
// ---------------------------------------------------------------------------------------------------------------

/** A LedgerTx in a fixture: its vault balances and this pool's events only, as hex. */
export interface StoredTx {
  readonly signature: string;
  readonly slot: number;
  readonly blockTime: number;
  readonly balances: Record<string, string>;
  readonly events: readonly Hex[];
}

/** A transaction cut to what the rule reads of `f`: the two vaults' balances and PumpSwap's events of this pool. */
export function storeTx(f: PoolFacts, t: LedgerTx): StoredTx {
  const balances: Record<string, string> = {};
  for (const v of [f.vault0, f.vault1]) if (t.balances.has(v)) balances[v] = t.balances.get(v)!.toString();
  const events = t.events.filter((e) => e.program === PUMPSWAP.program && pumpswapEventsOf(f, { ...t, events: [e] }).length > 0).map((e) => bytesToHex(e.data));
  return { signature: t.signature, slot: Number(t.slot), blockTime: t.blockTime, balances, events };
}

export function loadTx(s: StoredTx): LedgerTx {
  return {
    signature: s.signature,
    slot: BigInt(s.slot),
    blockTime: s.blockTime,
    balances: new Map(Object.entries(s.balances).map(([k, v]) => [k, BigInt(v)])),
    events: s.events.map((e) => ({ program: PUMPSWAP.program, data: hexToBytes(e) })),
  };
}

/**
 * The price at mark `m` (unix seconds): the rule on each vault's history at or before it, each newest first in the
 * vault's own order (getSignaturesForAddress's), so no order between the two histories is assumed.
 */
export function priceAt(f: PoolFacts, quoteHistory: readonly LedgerTx[], baseHistory: readonly LedgerTx[], m: number): Price {
  return pumpswapPrice(
    f,
    quoteHistory.filter((t) => t.blockTime <= m),
    baseHistory.filter((t) => t.blockTime <= m),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The finalized ledger, read for marks (service.ts LedgerReader, walked to a block time)
// ---------------------------------------------------------------------------------------------------------------

/** The one Solana JSON-RPC call the reader makes (the box's bound RPC client, or a test's fake). */
export interface SolanaCalls {
  call<T>(method: string, params: readonly unknown[], o?: { signal?: AbortSignal }): Promise<T>;
}

/**
 * The history walk's bounds (service.ts WALK, unchanged): transactions fetched per walk (cached ones are free; past it
 * the walk stops for now and a later ask goes on from the cache), signatures at or before the mark walked before the
 * rule refuses, the page size, how many fetched transactions the reader keeps, and the pages of signatures after the
 * mark a walk passes (no fetches) before it stops for now.
 */
export const WALK = { fetchBudget: 100, depth: 5_000, page: 1_000, cache: 20_000, newerPages: 50 } as const;
/**
 * Following the held pools (service.ts FOLLOW, unchanged): the timer's cadence, the pools one tick visits at most, how
 * long a pool with nothing due and nothing left unread rests between visits, the fetches a visit makes on each address
 * from its frontier, how many of its rule's anchors in a visit's unread stretch make a pool busy (not chased for busyMs:
 * its own trades keep any mark's walk short), and the transactions the follower fetches in any minute across every pool.
 */
export const FOLLOW = { everyMs: 5_000, poolsPerTick: 4, restMs: 60_000, budget: 100, busyAnchors: 10, busyMs: 10 * 60_000, perMinute: 120 } as const;

/**
 * The ledger could not be read now (a transaction a node does not serve yet, a walk that used its fetch budget): asked
 * again later, it reads again. Never a refusal of the reading itself.
 */
export class LedgerNotRead extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerNotRead";
  }
}

/** A walk's transactions (newest first) and how it ended: its stop found, its depth reached, or the history listed ran out. */
export interface Walk {
  readonly txs: LedgerTx[];
  readonly end: "stop" | "depth" | "exhausted";
}

/** What a reader's views share: everything read and kept, and the followed addresses' frontiers. */
interface LedgerShared {
  /** Fetched transactions by signature (null: it failed), oldest use first: the least recently used go past WALK.cache. */
  readonly txs: Map<string, LedgerTx | null>;
  readonly facts: Map<string, PoolFacts | { refused: string }>;
  /** Each followed address's frontier: the newest signature read, and the stretch below it a visit left unread. */
  readonly frontier: Map<string, { top: string | null; gap: { before: string | null; until: string | null } | null }>;
}

type SigRow = { signature: string; slot: number; err: unknown; blockTime?: number | null };

/** Whether an RPC error is a node answering below the minimum context slot it was asked for (behind the tip read). */
const behindContext = (err: unknown): boolean => /minimum context slot/i.test(err instanceof Error ? err.message : String(err));
type RawAccount = { value: { owner: string; data: [string, string] } | null } | null;

/**
 * The finalized history of an address, newest first from a mark, read lazily and kept by signature. `via` gives a view
 * of the same reader (everything it read and kept) through another RPC binding: the follower's, at a background priority,
 * so what it reads is kept for the marks' own walks while its calls never queue ahead of a sign request's. A view may
 * carry a fetch cap (`cap`): past it, a fetch throws LedgerNotRead. A mark's walk lists the address's finalized
 * signatures from the newest down and passes those whose block time is after the mark (the Solana line anchored the walk
 * at the first block after a target slot; a mark is a block time, and the follower keeps the newest pages read).
 */
export class LedgerReader {
  readonly #rpc: SolanaCalls;
  readonly #s: LedgerShared;
  /** Transactions this view fetched so far (for the follower's note and its budget). */
  #fetched = 0;
  /** Fetches this view may still make (null: no cap). */
  #cap: { left: number } | null = null;

  /** Transactions this view fetched so far. */
  get fetched(): number {
    return this.#fetched;
  }

  constructor(rpc: SolanaCalls, shared?: LedgerShared) {
    this.#rpc = rpc;
    this.#s = shared ?? { txs: new Map(), facts: new Map(), frontier: new Map() };
  }

  /** The same reader through another RPC binding (the follower's), its caches and frontiers shared. */
  via(rpc: SolanaCalls): LedgerReader {
    return new LedgerReader(rpc, this.#s);
  }

  /** Caps the fetches this view may make from now on (null: none). */
  cap(left: number | null): void {
    this.#cap = left === null ? null : { left };
  }

  /**
   * A transaction as the rule reads it, or null when it failed (its changes were rolled back). A null answer, or one
   * without meta or block time, is a node that does not hold it (not rooted there yet, or not served): that throws
   * LedgerNotRead and is never kept, so it is read again next time. `budget` counts the fetches a walk may still make.
   */
  async tx(signature: string, signal?: AbortSignal, budget?: { left: number }): Promise<LedgerTx | null> {
    const hit = this.#s.txs.get(signature);
    if (hit !== undefined) {
      this.#s.txs.delete(signature);
      this.#s.txs.set(signature, hit);
      return hit;
    }
    if (budget) {
      if (budget.left <= 0) throw new LedgerNotRead(`the history walk fetched ${WALK.fetchBudget} transactions this time; asked again it goes on from where it stopped`);
      budget.left--;
    }
    if (this.#cap) {
      if (this.#cap.left <= 0) throw new LedgerNotRead("this reader's fetch budget is spent; it goes on from where it stopped at its next run");
      this.#cap.left--;
    }
    const raw = await this.#rpc.call<RawTx | null>("getTransaction", [signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 1 }], signal ? { signal } : {});
    if (!raw || !raw.meta) throw new LedgerNotRead(`transaction ${signature} is not served yet`);
    if (!raw.meta.err && typeof raw.blockTime !== "number") throw new LedgerNotRead(`transaction ${signature} is served without its block time`);
    this.#fetched++;
    const t = ledgerTx(signature, raw);
    this.#s.txs.set(signature, t);
    while (this.#s.txs.size > WALK.cache) this.#s.txs.delete(this.#s.txs.keys().next().value!);
    return t;
  }

  /**
   * One page of `address`'s finalized signatures, listed by a node whose finalized view reaches `minContextSlot` (the
   * tip the caller read before it): a node behind it answers an error, which throws LedgerNotRead, never a short list
   * the caller would take for the whole history (Solana's getTransaction takes no minimum context slot: a transaction a
   * node behind lacks answers null, which LedgerReader.tx takes for not served).
   */
  async #page<T>(address: string, opts: Record<string, unknown>, minContextSlot: bigint | undefined, signal?: AbortSignal): Promise<T[] | null> {
    try {
      return await this.#rpc.call<T[] | null>("getSignaturesForAddress", [address, { commitment: "finalized", ...opts, ...(minContextSlot !== undefined ? { minContextSlot: Number(minContextSlot) } : {}) }], signal ? { signal } : {});
    } catch (err) {
      if (behindContext(err)) throw new LedgerNotRead(`a node listed ${address}'s history below the finalized slot ${minContextSlot} the tip read: asked again`);
      throw err;
    }
  }

  /**
   * Successful transactions touching `address` with a block time at or before mark `m`, newest first, until `stop` says
   * so, WALK.depth signatures at or before the mark are walked ("depth"), or the history listed ends ("exhausted": a
   * node's ledger may end before the chain's). Throws LedgerNotRead when it cannot read on now (its fetch budget used, a
   * transaction not served, a signature listed without its block time, a node behind `minContextSlot`): the transactions
   * read so far are kept, so the next walk goes further. The caller reads a mark only once Solana's finalized tip is past
   * it and passes that tip's slot as `minContextSlot`, so every transaction at or before the mark is listed.
   */
  async walk(address: string, m: number, stop: (t: LedgerTx, seen: readonly LedgerTx[]) => boolean, signal?: AbortSignal, minContextSlot?: bigint): Promise<Walk> {
    const out: LedgerTx[] = [];
    const budget = { left: WALK.fetchBudget };
    let before: string | undefined;
    let depth = 0;
    let newerPages = 0;
    for (;;) {
      const sigs = await this.#page<SigRow>(address, { limit: WALK.page, ...(before ? { before } : {}) }, minContextSlot, signal);
      if (!sigs?.length) return { txs: out, end: "exhausted" };
      const lastTime = sigs.at(-1)!.blockTime;
      if (typeof lastTime === "number" && lastTime > m && ++newerPages > WALK.newerPages) throw new LedgerNotRead(`more than ${WALK.newerPages * WALK.page} of ${address}'s transactions came after ${m}`);
      for (const s of sigs) {
        if (typeof s.blockTime !== "number") throw new LedgerNotRead(`${address}'s signature ${s.signature} is listed without its block time`);
        if (s.blockTime > m) continue;
        if (++depth > WALK.depth) return { txs: out, end: "depth" };
        if (s.err) continue;
        const t = await this.tx(s.signature, signal, budget);
        if (!t) continue;
        out.push(t);
        if (stop(t, out)) return { txs: out, end: "stop" };
      }
      before = sigs.at(-1)!.signature;
      if (sigs.length < WALK.page) return { txs: out, end: "exhausted" };
    }
  }

  /**
   * Whether `address` was touched by a finalized transaction with a block time at or before `t` (a pool's age: it
   * existed then). Pages down from the newest at most `pages` pages; null when that did not reach so far back.
   */
  async touchedBy(address: string, t: number, pages = 5, signal?: AbortSignal, minContextSlot?: bigint): Promise<boolean | null> {
    let before: string | undefined;
    for (let page = 0; page < pages; page++) {
      const sigs = await this.#page<SigRow>(address, { limit: WALK.page, ...(before ? { before } : {}) }, minContextSlot, signal);
      if (!sigs?.length) return false;
      for (const s of sigs) if (typeof s.blockTime === "number" && s.blockTime <= t) return true;
      if (sigs.length < WALK.page) return false;
      before = sigs.at(-1)!.signature;
    }
    return null;
  }

  /**
   * Reads what landed on `address` since an earlier call (owner, 2026-11-15: the held pools followed as their blocks
   * finalize; S11e review: from a frontier, never stopping at the newest anchor, so a burst of transactions below a later
   * swap is read too): newest first, every successful transaction fetched and kept, at most `budget` fetches; the stretch
   * an earlier call left unread first, then the signatures since its frontier, at most WALK.depth of them (no mark's
   * walk reads deeper). The first call only sets the frontier at the newest signature (what landed before is a mark's
   * own walk's). Returns what it fetched, the anchors (`isAnchor`) among what it read, and whether a stretch is left.
   */
  async followFrom(address: string, isAnchor: (t: LedgerTx) => boolean, budget: number, signal?: AbortSignal, minContextSlot?: bigint): Promise<{ fetched: number; anchors: number; more: boolean }> {
    const fetched = this.#fetched;
    const st = this.#s.frontier.get(address);
    if (!st || budget <= 0) {
      // the first visit, or a busy pool's: the frontier moves to the newest signature, nothing fetched
      const newest = await this.#page<{ signature: string }>(address, { limit: 1 }, minContextSlot, signal);
      this.#s.frontier.set(address, { top: newest?.[0]?.signature ?? st?.top ?? null, gap: null });
      return { fetched: 0, anchors: 0, more: false };
    }
    const left = { left: budget };
    let anchors = 0;
    /** Reads (before, until) newest first: whether it reached `until` (or the depth), and the last signature read. */
    const range = async (before: string | null, until: string | null, onFirst?: (sig: string) => void): Promise<{ reached: boolean; last: string | null }> => {
      let last = before;
      let listed = 0;
      for (;;) {
        let sigs: { signature: string; err: unknown }[] | null;
        try {
          sigs = await this.#page<{ signature: string; err: unknown }>(address, { limit: WALK.page, ...(last ? { before: last } : {}), ...(until ? { until } : {}) }, minContextSlot, signal);
        } catch (err) {
          if (err instanceof LedgerNotRead) return { reached: false, last };
          throw err;
        }
        if (!sigs?.length) return { reached: true, last };
        if (!last && onFirst) onFirst(sigs[0]!.signature);
        for (const s of sigs) {
          if (++listed > WALK.depth) return { reached: true, last };
          if (!s.err) {
            try {
              const t = await this.tx(s.signature, signal, left);
              if (t && isAnchor(t)) anchors++;
            } catch (err) {
              if (err instanceof LedgerNotRead) return { reached: false, last };
              throw err;
            }
          }
          last = s.signature;
        }
        if (sigs.length < WALK.page) return { reached: true, last };
      }
    };
    if (st.gap) {
      const r = await range(st.gap.before, st.gap.until);
      st.gap = r.reached ? null : { before: r.last, until: st.gap.until };
    }
    if (!st.gap && left.left > 0) {
      const until = st.top;
      let top = st.top;
      const r = await range(null, until, (sig) => (top = sig));
      st.top = top;
      if (!r.reached) st.gap = { before: r.last, until };
    }
    return { fetched: this.#fetched - fetched, anchors, more: st.gap !== null };
  }

  /** Leaves the stretch a visit left unread on `address` (a busy pool, whose own swaps keep any mark's walk short). */
  dropGap(address: string): void {
    const st = this.#s.frontier.get(address);
    if (st) st.gap = null;
  }

  /** Forgets `address`'s frontier (a pool no longer followed). */
  unfollow(address: string): void {
    this.#s.frontier.delete(address);
  }

  /** Forgets a pool no longer followed: its static facts and both its vaults' frontiers (read again if it is asked for). */
  forget(pool: string): void {
    const f = this.#s.facts.get(pool);
    if (f && !("refused" in f)) {
      this.#s.frontier.delete(f.vault0);
      this.#s.frontier.delete(f.vault1);
    }
    this.#s.facts.delete(pool);
  }

  /** An account's owner and bytes at finalized, or null when it does not exist. */
  async account(address: string, signal?: AbortSignal): Promise<{ owner: string; data: Uint8Array } | null> {
    const r = await this.#rpc.call<RawAccount>("getAccountInfo", [address, { encoding: "base64", commitment: "finalized" }], signal ? { signal } : {});
    return r?.value ? { owner: r.value.owner, data: Uint8Array.from(Buffer.from(r.value.data[0], "base64")) } : null;
  }

  /** A pool's static facts (mints, vaults, index, creator), read once. `missing`: no pool account. */
  async facts(pool: string, signal?: AbortSignal): Promise<PoolFacts | { refused: string; missing?: true }> {
    const hit = this.#s.facts.get(pool);
    if (hit) return hit;
    const a = await this.account(pool, signal);
    if (!a) return { refused: "no pool account", missing: true };
    const f = poolFacts(pool, a.owner, a.data);
    if (this.#s.facts.size > 4_096) this.#s.facts.clear();
    this.#s.facts.set(pool, f);
    return f;
  }

  /** Solana's finalized tip: its slot and that block's time. */
  async finalizedTip(signal?: AbortSignal): Promise<{ slot: bigint; time: number }> {
    const so = signal ? { signal } : {};
    const slot = await this.#rpc.call<number>("getSlot", [{ commitment: "finalized" }], so);
    const time = await this.#rpc.call<number | null>("getBlockTime", [slot], so);
    if (typeof time !== "number") throw new LedgerNotRead(`the finalized slot ${slot} has no block time yet`);
    return { slot: BigInt(slot), time };
  }
}

/** One Pump.fun mark as the reader reads it: its tick, its ref and what it read, or why it has none. */
export type PumpswapMark =
  | { readonly tickWad: bigint; readonly ref: bigint; readonly num: bigint; readonly den: bigint; readonly inputs: string }
  | { readonly refused: string; readonly walk?: "depth" | "exhausted"; readonly missing?: true };

const walkEnd = (...walks: Walk[]): { walk?: "depth" | "exhausted" } =>
  walks.some((w) => w.end === "exhausted") ? { walk: "exhausted" } : walks.some((w) => w.end === "depth") ? { walk: "depth" } : {};

/**
 * A Pump.fun coin's mark at `m` (service.ts poolReading's PumpSwap branch, at a mark's block time): the quote vault's
 * history walked to its newest anchor at or before the mark and the base vault's to its newest balance, priced by
 * pumpswapPrice and its tick taken as the SDK's pumpswapTickWad (quote per base in raw units). Its ref is the newest slot
 * among the two vaults' transactions at or before the mark: the slot the pool's price stood at then. Throws LedgerNotRead
 * (ask again); the caller reads a mark only once the finalized tip is past it, listing at that tip's slot
 * (`minContextSlot`).
 */
export async function pumpswapMark(reader: LedgerReader, f: PoolFacts, m: number, signal?: AbortSignal, minContextSlot?: bigint): Promise<PumpswapMark> {
  const quoteWalk = await reader.walk(f.vault1, m, (t) => pumpswapAnchored(f, t), signal, minContextSlot);
  const baseWalk = await reader.walk(f.vault0, m, (t) => t.balances.has(f.vault0), signal, minContextSlot);
  const price = pumpswapPrice(f, quoteWalk.txs, baseWalk.txs);
  if ("refused" in price) return { refused: price.refused, ...walkEnd(quoteWalk, baseWalk) };
  const tickWad = pumpswapTickWad(price.num, price.den);
  if (tickWad === null) return { refused: `the price ${price.num} / ${price.den} has no tick` };
  const slots = [quoteWalk.txs[0]?.slot ?? 0n, baseWalk.txs[0]?.slot ?? 0n];
  const ref = slots[0]! > slots[1]! ? slots[0]! : slots[1]!;
  return { tickWad, ref, num: price.num, den: price.den, inputs: [quoteWalk.txs[0]?.signature, quoteWalk.txs.at(-1)?.signature, baseWalk.txs[0]?.signature].join(",") };
}
