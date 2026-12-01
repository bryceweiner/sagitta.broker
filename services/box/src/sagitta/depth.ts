// The manipulation cost every pool market publishes (api-types `manipulation_cost_hype`; core.md §11.3): the ETH that
// moves the coin's own pool 1% in its cheaper direction, at the pool's thinnest point in the trailing 24 h. Each moment's
// in-range liquidity is held fixed for the push, the indexer's estimate (indexer uniswap/depth.ts pushCost): exact while
// the push crosses no initialized tick, too high where liquidity thins along the path, so no copy calls it a floor.
//
// - Uniswap V3: from the indexer's record of the pool alone (rule zero: never live slot0, reserves or balances): the
//   state each Swap left (its price and in-range liquidity), moved by every later Mint and Burn whose range holds the
//   current tick (as pool_depth keeps it), replayed over the trailing 24 h from the last state before it. Both pushes
//   scale with L·√P when WETH is token1 and with L/√P when it is token0, so the thinnest state is the one where that
//   figure is least; its cost is then worked out exactly, fee included.
// - Uniswap v4: from proven state. The PoolManager's slot0 and liquidity words for the pool come from one eth_getProof
//   at a recent block, both trie walks checked against that block's state root, whose header is keccak-checked against
//   its hash (the prover's own checks, sdk proof.ts and trie.ts). The thinnest point is the least of: every such sample
//   in the trailing 24 h (kept while the box runs), and each proven reading of the trailing 24 h (V4PoolOracle, as
//   indexed) at the newest proven liquidity. A pool quoted in a token other than ETH (a quote market) costs its quote,
//   converted to ETH at the Chainlink USD prices for reference, as the row's ref_hype is.
// - Chainlink feed markets have no pool: their rows carry null.

import type { Database } from "bun:sqlite";
import { pushCost } from "@sagitta/indexer";
import { UNISWAP } from "@sagitta/config";
import { encodeHeader, getRpcBlock, poolId, v4Slots, verifyAccountProof, verifyStorageProof, decodeV4Slot0, type PoolKey, type ProofRpc } from "@sagitta/sdk";
import type { Address, Hex } from "viem";

export const DEPTH_WINDOW_S = 86_400;
/** The move the cost is quoted for, in basis points: 1%. */
export const DEPTH_BPS = 100;
const ZERO = "0x0000000000000000000000000000000000000000";
const Q96 = 2 ** 96;
const MASK_128 = (1n << 128n) - 1n;
/** v4-core's dynamic-fee flag in a pool key's fee: the pool's lpFee then lives in slot0. */
const DYNAMIC_FEE_FLAG = 0x800000;

const lc = (a: string) => a.toLowerCase();

/** One state of a pool: its price and in-range liquidity. */
export type PoolState = { readonly sqrtPriceX96: bigint; readonly liquidity: bigint };

/**
 * How thin a state is, as a float that orders states the way their push cost does (both directions scale with it):
 * L·√P with the quote as token1, L/√P with the quote as token0.
 */
export function thinness(s: PoolState, quoteIsToken0: boolean): number {
  const p = Number(s.sqrtPriceX96) / Q96;
  const L = Number(s.liquidity);
  if (!(p > 0)) return Infinity;
  return quoteIsToken0 ? L / p : L * p;
}

/** The thinnest of `states` (null for none), by `thinness`. */
export function thinnest(states: Iterable<PoolState>, quoteIsToken0: boolean): PoolState | null {
  let best: PoolState | null = null;
  let low = Infinity;
  for (const s of states) {
    if (s.sqrtPriceX96 <= 0n) continue;
    const t = thinness(s, quoteIsToken0);
    if (best === null || t < low) [best, low] = [s, t];
  }
  return best;
}

/** The cheaper 1% push of a state, in the quote's raw units (wei for ETH and WETH), fee included. */
export function costOf(s: PoolState, quoteIsToken0: boolean, feePips: number): bigint {
  return pushCost({ wethIsToken0: quoteIsToken0, feePips }, s.sqrtPriceX96, s.liquidity, DEPTH_BPS).costWei;
}

// ───────────── Uniswap V3: the indexer's record ─────────────

type SwapState = { block_number: number; log_index: number; ts: number; sqrt_price_x96: string; liquidity: string; tick: number };
type LiquidityEvent = { block_number: number; log_index: number; ts: number; kind: "mint" | "burn"; tick_lower: number; tick_upper: number; liquidity: string };

/**
 * A V3 pool's thinnest state in the window ending at `now` (unix seconds) and its cost in wei, from the indexer's tables
 * alone (v3_pool, pool_swap, pool_liquidity, pool_depth). Null when the indexer does not hold the pool or has no state
 * of it yet (no swap since it began indexing it), or holds it against a quote other than WETH.
 */
export function v3Depth(db: Database, pool: Address, now: number, windowS = DEPTH_WINDOW_S): { costWei: bigint; state: PoolState } | null {
  try {
    const p = db.query<{ token0: string; weth: string; fee: number }, [string]>("SELECT token0, weth, fee FROM v3_pool WHERE address = ?").get(lc(pool));
    if (!p) return null;
    const wethIsToken0 = lc(p.token0) === lc(p.weth);
    const since = now - windowS;
    const before = db
      .query<SwapState, [string, number]>("SELECT block_number, log_index, ts, sqrt_price_x96, liquidity, tick FROM pool_swap WHERE pool = ? AND ts < ? ORDER BY block_number DESC, log_index DESC LIMIT 1")
      .get(lc(pool), since);
    const swaps = db
      .query<SwapState, [string, number]>("SELECT block_number, log_index, ts, sqrt_price_x96, liquidity, tick FROM pool_swap WHERE pool = ? AND ts >= ? ORDER BY block_number, log_index")
      .all(lc(pool), since);
    const moves = db
      .query<LiquidityEvent, [string, number]>(
        "SELECT block_number, log_index, ts, kind, tick_lower, tick_upper, liquidity FROM pool_liquidity WHERE pool = ? AND ts >= ? ORDER BY block_number, log_index",
      )
      .all(lc(pool), since);
    const states = replay(before ?? null, swaps, moves);
    // the pool_depth row is the record's state now; the replay ends there too, and it costs nothing to be sure
    const now0 = db.query<{ sqrt_price_x96: string; liquidity: string }, [string]>("SELECT sqrt_price_x96, liquidity FROM pool_depth WHERE pool = ?").get(lc(pool));
    if (now0) states.push({ sqrtPriceX96: BigInt(now0.sqrt_price_x96), liquidity: BigInt(now0.liquidity) });
    const t = thinnest(states, wethIsToken0);
    return t ? { costWei: costOf(t, wethIsToken0, p.fee), state: t } : null;
  } catch {
    // an indexer without the Uniswap V3 plugin's tables
    return null;
  }
}

/**
 * Every state a pool passed through: the last swap's before the window, then each swap's, and each in-range Mint or
 * Burn applied to the state before it (tickLower <= tick < tickUpper, as the pool decides), in (block, logIndex) order.
 * A Mint or Burn before the first known swap has no state to move and is skipped.
 */
export function replay(start: SwapState | null, swaps: readonly SwapState[], moves: readonly LiquidityEvent[]): PoolState[] {
  const out: PoolState[] = [];
  let cur: { sqrtPriceX96: bigint; liquidity: bigint; tick: number } | null = start
    ? { sqrtPriceX96: BigInt(start.sqrt_price_x96), liquidity: BigInt(start.liquidity), tick: start.tick }
    : null;
  if (cur) out.push({ sqrtPriceX96: cur.sqrtPriceX96, liquidity: cur.liquidity });
  let i = 0;
  let j = 0;
  const before = (a: { block_number: number; log_index: number }, b: { block_number: number; log_index: number }) =>
    a.block_number < b.block_number || (a.block_number === b.block_number && a.log_index < b.log_index);
  while (i < swaps.length || j < moves.length) {
    const s = swaps[i];
    const m = moves[j];
    if (s && (!m || before(s, m))) {
      cur = { sqrtPriceX96: BigInt(s.sqrt_price_x96), liquidity: BigInt(s.liquidity), tick: s.tick };
      i++;
    } else if (m) {
      j++;
      if (!cur || !(m.tick_lower <= cur.tick && cur.tick < m.tick_upper)) continue;
      const d = BigInt(m.liquidity);
      const L = m.kind === "mint" ? cur.liquidity + d : cur.liquidity - d;
      cur = { ...cur, liquidity: L < 0n ? 0n : L };
    }
    if (cur) out.push({ sqrtPriceX96: cur.sqrtPriceX96, liquidity: cur.liquidity });
  }
  return out;
}

// ───────────── Uniswap v4: proven state ─────────────

type RpcProof = { accountProof: Hex[]; storageHash: Hex; storageProof: { key: Hex; value: Hex; proof: Hex[] }[] };

/** A v4 pool's slot0 and liquidity at one block, both proven against the block's state root. */
export type ProvenV4State = PoolState & { readonly blockNumber: bigint; readonly ts: number; readonly lpFee: number };

/**
 * The pool's slot0 and in-range liquidity at the node's latest block, from one eth_getProof of the PoolManager's two
 * words, each checked locally: the header's keccak against the block hash, the account proof against its state root,
 * the node's storageHash against the account, and both storage walks. Throws when any check fails or the pool has no
 * slot0 (not initialized).
 */
export async function proveV4State(rpc: ProofRpc, key: PoolKey, poolManager: Address = UNISWAP.v4.poolManager as Address): Promise<ProvenV4State> {
  const b = await getRpcBlock(rpc, "latest");
  encodeHeader(b); // throws unless keccak(header RLP) is the block's hash
  const id = poolId(key);
  const slots = v4Slots(id);
  const p = await rpc.call<RpcProof>("eth_getProof", [poolManager, [slots.slot0, slots.liquidity], `0x${BigInt(b.number).toString(16)}`]);
  const account = verifyAccountProof(b.stateRoot as Hex, poolManager, p.accountProof);
  if (!account) throw new Error("the account proof shows no PoolManager at this block");
  if (lc(account.storageRoot) !== lc(p.storageHash)) throw new Error("the account proof's storage root is not the node's storageHash");
  const [s0, sl] = [p.storageProof[0], p.storageProof[1]];
  if (!s0 || !sl) throw new Error("eth_getProof returned too few storage proofs");
  const w0 = verifyStorageProof(account.storageRoot, slots.slot0, s0.proof);
  const w1 = verifyStorageProof(account.storageRoot, slots.liquidity, sl.proof);
  const slot0 = decodeV4Slot0(w0.value);
  if (!w0.present || slot0.sqrtPriceX96 === 0n) throw new Error(`the pool ${id} has no slot0 (not initialized)`);
  return { blockNumber: BigInt(b.number), ts: Number(BigInt(b.timestamp as string)), sqrtPriceX96: slot0.sqrtPriceX96, liquidity: w1.value & MASK_128, lpFee: slot0.lpFee };
}

/** What a v4 market's depth works from: its pool key, its coin, and the samples kept so far. */
export interface V4DepthInput {
  readonly key: PoolKey;
  readonly coin: Address;
  /** The proven readings' sqrtPriceX96 in the window (V4PoolOracle readings, as indexed). */
  readonly readings: readonly bigint[];
  /** The proven samples kept so far (newest last), each with its block time. */
  readonly samples: readonly ProvenV4State[];
}

/**
 * A v4 pool's thinnest point and its cost in the quote's raw units (wei for a native-ETH pool): the least of the samples
 * and of each reading at the newest sample's liquidity. Null without a sample.
 */
export function v4Depth(i: V4DepthInput): { cost: bigint; quote: Address; quoteIsToken0: boolean; state: PoolState } | null {
  const last = i.samples.at(-1);
  if (!last) return null;
  const quote = lc(i.key.currency0) === lc(i.coin) ? i.key.currency1 : i.key.currency0;
  const quoteIsToken0 = lc(i.key.currency0) === lc(quote);
  const states: PoolState[] = [...i.samples, ...i.readings.map((sqrtPriceX96) => ({ sqrtPriceX96, liquidity: last.liquidity }))];
  const t = thinnest(states, quoteIsToken0);
  if (!t) return null;
  const fee = (i.key.fee & DYNAMIC_FEE_FLAG) !== 0 ? last.lpFee : i.key.fee;
  return { cost: costOf(t, quoteIsToken0, fee), quote: quote as Address, quoteIsToken0, state: t };
}

/** The proven readings' prices of `oracle` in the window ending at `now`. */
export function v4WindowReadings(db: Database, oracle: Address, now: number, windowS = DEPTH_WINDOW_S): bigint[] {
  try {
    return db
      .query<{ sqrt_price_x96: string }, [string, number]>("SELECT sqrt_price_x96 FROM v4_reading WHERE oracle = ? AND tau >= ?")
      .all(lc(oracle), now - windowS)
      .map((r) => BigInt(r.sqrt_price_x96));
  } catch {
    return [];
  }
}

/** Keep the samples of the window ending at `now`, adding `next` (one per block at most). */
export function keepSamples(prev: readonly ProvenV4State[], next: ProvenV4State | null, now: number, windowS = DEPTH_WINDOW_S): ProvenV4State[] {
  const kept = prev.filter((s) => s.ts >= now - windowS);
  if (next && !kept.some((s) => s.blockNumber === next.blockNumber)) kept.push(next);
  return kept;
}

/**
 * A cost in a quote's raw units as ETH: wei as is for native ETH (and WETH), else through the quote's and ETH's USD
 * prices (reference only). Null when a price is missing.
 */
export function costEth(cost: bigint, quote: Address, quoteDecimals: number, usd: { readonly quote: number | null; readonly eth: number | null }): number | null {
  if (lc(quote) === ZERO) return Number(cost) / 1e18;
  if (!usd.quote || !usd.eth) return null;
  return ((Number(cost) / 10 ** quoteDecimals) * usd.quote) / usd.eth;
}
