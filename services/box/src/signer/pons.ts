// Pons V2 on Robinhood Chain (chain 4663) for the signer and the watchdog (docs/params-elysium.md, "Memecoins"): a coin's
// launch record and its canonical pool, FactoryBase's coin refusals, and each mark's slot0 proven from a header pair.
//
// - The record and the canonical pool: a TypeScript port of the Robinhood Chain line's contracts/src/core/lib/PonsV2.sol
//   (tryStackLaunch, tryLaunch, hookLaunch: each reply of its exact size with clean words, else the probe failed) and of
//   main's V4MarketFactory._canonical for the native-ETH route (the owner's default: Pons V2 coins on native-ETH pools
//   only), from the pool's side: the stack hook that registers the PoolId names the coin; the coin's record, stack A
//   then stack B as `_record` reads it, must be at phase PoolCreated with native ETH as its pair and its stack's tick
//   spacing; its key (ETH, the coin, the record's fee and spacing, the stack's hook) must hash to the PoolId; and that
//   hook must register it for the coin and ETH. A route pin or binding (the Registry's) has no counterpart here: the
//   pool feed's source names the pool, and the signers attest only the coin's canonical one.
// - The coin refusals: FactoryBase._checkCoin on Robinhood Chain's terms: not WETH, has code, not a token the Robinhood
//   Chain line's bootstrap blocks (FEED_PRICED_TOKENS, config's), not a Robinhood stock token (StockFactory's
//   tokenAddress(coin.uid()) is the coin, failing closed once uid() answers), and no wrapper (asset(), underlying() or
//   UNDERLYING_ASSET_ADDRESS() naming another address). The Registry's side-token and listed-coin tests read Robinhood
//   Chain's own deployment, which no relayed coin passes through, so a wrapper is refused whatever it wraps.
// - The marks: the slot0 of the last block with a timestamp at or before the mark, proven from that block and its child
//   (packages/sdk proof.ts pairForSecond, and proveSlot0's steps keyed by the PoolId, every trie walk checked locally); a
//   pair is signable once its
//   child's timestamp is at least 2 s below the head's (the sequencer's confirmation the owner signed off). ETH is
//   currency0, so the coin's price in ETH is 1.0001^−tick (sdk ponsTickWad). The pool's Swap logs serve as a cross-check:
//   the tick after the pool's last Swap at or before the mark's block must be the proven one.
// Rule zero holds: no price comes from a live slot0 read; each mark is a proof at a block below the head.

import { FEED_PRICED_TOKENS, PONS, ROBINHOOD, TOKENS, UNISWAP, type PoolKey } from "@sagitta/config";
import { decodeHeader, decodeV4Slot0, getRpcBlock, nodeHeaders, pairForSecond, poolId, type RpcBlock, v4Slots, verifyAccountProof, verifyStorageProof } from "@sagitta/sdk";
import { type Address, decodeAbiParameters, encodeFunctionData, getAddress, type Hex, hexToString, keccak256, parseAbi, stringToHex } from "viem";

/** The JSON-RPC calls the Pons reads make (the box's bound RPC client, or a test's fake). */
export interface EvmCalls {
  call<T>(method: string, params: readonly unknown[], o?: { signal?: AbortSignal }): Promise<T>;
}

/** Pons V2's reply sizes and the phase that lists (PonsV2.sol). */
export const PONS_V2 = { launchBytes: 480, hookBytes: 416, factoryBytes: 32, poolCreated: PONS.v2.phase.PoolCreated } as const;
/** A pair is signable once its child's timestamp is at least this far below the head's (docs/params-elysium.md). */
export const RH_CONFIRM_S = 2;
/** Blocks below a mark's block the Swap cross-check reads back (about a minute at 10 blocks a second). */
export const SWAP_CHECK_BLOCKS = 600n;
/** Uniswap v4's Swap(id indexed, sender indexed, amount0, amount1, sqrtPriceX96, liquidity, tick, fee). */
export const V4_SWAP = keccak256(stringToHex("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"));
/** Uniswap v4's Initialize(id indexed, currency0 indexed, currency1 indexed, fee, tickSpacing, hooks, sqrtPriceX96, tick). */
export const V4_INITIALIZE = keccak256(stringToHex("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"));

const ABI = parseAbi([
  "function getLaunchedToken(address)",
  "function launches(bytes32)",
  "function factory()",
  "function uid()",
  "function tokenAddress(bytes32)",
  "function asset()",
  "function underlying()",
  "function UNDERLYING_ASSET_ADDRESS()",
  "function symbol()",
]);
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const word = (r: Hex, i: number) => BigInt(`0x${r.slice(2 + 64 * i, 2 + 64 * (i + 1))}`);
const asAddress = (w: bigint): Address => getAddress(`0x${w.toString(16).padStart(40, "0")}`);
const isInt24 = (w: bigint) => {
  const v = BigInt.asIntN(256, w);
  return v >= -(1n << 23n) && v < 1n << 23n;
};

/** One eth_call: its reply, or null when the call reverted or did not answer as a call (a probe that failed). */
async function probe(rpc: EvmCalls, to: Address, data: Hex, signal?: AbortSignal): Promise<Hex | null> {
  try {
    return await rpc.call<Hex>("eth_call", [{ to, data }, "latest"], signal ? { signal } : {});
  } catch (err) {
    // a revert is the probe's answer; a node that does not answer is not (asked again)
    if (/revert|execution/i.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
}

const sizeOf = (r: Hex | null): number => (r && r.startsWith("0x") ? (r.length - 2) / 2 : -1);

/** PonsV2.Launch: a coin's launch record on a stack's factory. */
export interface PonsLaunch {
  readonly exists: boolean;
  readonly pairToken: Address;
  readonly poolFee: number;
  readonly tickSpacing: number;
  readonly phase: number;
  readonly creatorTaxBps: number;
}

/** PonsV2.HookLaunch: a PoolId's launch on a stack's hook. */
export interface PonsHookLaunch {
  readonly registered: boolean;
  readonly memecoin: Address;
  readonly quoteToken: Address;
  readonly creatorTaxBps: number;
  readonly hookFeeBps: number;
}

/** PonsV2.tryLaunch's decode of getLaunchedToken's 15 words, or null for a reply it does not take. */
export function decodeLaunch(r: Hex | null): PonsLaunch | null {
  if (sizeOf(r) !== PONS_V2.launchBytes) return null;
  const pair = word(r!, 4);
  const fee = word(r!, 6);
  const ts = word(r!, 7);
  const tax = word(r!, 8);
  const phase = word(r!, 10);
  const exists = word(r!, 14);
  if (pair >> 160n !== 0n || fee >> 24n !== 0n || !isInt24(ts) || tax >> 16n !== 0n || phase > 3n || exists > 1n) return null;
  return { exists: exists === 1n, pairToken: asAddress(pair), poolFee: Number(fee), tickSpacing: Number(BigInt.asIntN(256, ts)), phase: Number(phase), creatorTaxBps: Number(tax) };
}

/** PonsV2.hookLaunch's decode of launches' 13 words, or null for a reply it does not take. */
export function decodeHookLaunch(r: Hex | null): PonsHookLaunch | null {
  if (sizeOf(r) !== PONS_V2.hookBytes) return null;
  const reg = word(r!, 0);
  const coin = word(r!, 2);
  const quote = word(r!, 3);
  const tax = word(r!, 7);
  const fee = word(r!, 10);
  if (reg > 1n || coin >> 160n !== 0n || quote >> 160n !== 0n || tax >> 16n !== 0n || fee >> 16n !== 0n) return null;
  return { registered: reg === 1n, memecoin: asAddress(coin), quoteToken: asAddress(quote), creatorTaxBps: Number(tax), hookFeeBps: Number(fee) };
}

/** Stack i's launch record of `coin` (PonsV2.tryStackLaunch): `failed` names a probe target whose reply did not read. */
export async function stackLaunch(rpc: EvmCalls, i: number, coin: Address, signal?: AbortSignal): Promise<{ failed: Address | null; launch: PonsLaunch | null }> {
  const s = PONS.v2.stacks[i]!;
  const f = await probe(rpc, s.hook as Address, encodeFunctionData({ abi: ABI, functionName: "factory" }), signal);
  if (sizeOf(f) !== PONS_V2.factoryBytes || word(f!, 0) !== BigInt(s.factory)) return { failed: s.hook as Address, launch: null };
  const l = decodeLaunch(await probe(rpc, s.factory as Address, encodeFunctionData({ abi: ABI, functionName: "getLaunchedToken", args: [coin] }), signal));
  return l ? { failed: null, launch: l } : { failed: s.factory as Address, launch: null };
}

/** A hook's launch of `id`, or null when its reply did not read (PonsProbeFailed). */
export async function hookLaunchOf(rpc: EvmCalls, hook: Address, id: Hex, signal?: AbortSignal): Promise<PonsHookLaunch | null> {
  return decodeHookLaunch(await probe(rpc, hook, encodeFunctionData({ abi: ABI, functionName: "launches", args: [id] }), signal));
}

/** A Pons V2 coin's canonical pool, or why the pool is none. */
export type PonsCanonical = { readonly coin: Address; readonly key: PoolKey; readonly stack: number; readonly launch: PonsLaunch } | { readonly refused: string };

/**
 * Whether the v4 pool `id` is a graduated Pons V2 coin's canonical native-ETH pool (V4MarketFactory._canonical's record
 * route, from the pool's side): the stack hook registering it names the coin; the coin's record (stack A, then B, each
 * hook still naming its stack's factory) exists, is at phase PoolCreated, pairs native ETH and carries its stack's tick
 * spacing; the key it gives hashes to `id`; the stack's hook registers that key for the coin and ETH.
 */
export async function ponsCanonical(rpc: EvmCalls, id: Hex, signal?: AbortSignal): Promise<PonsCanonical> {
  const want = id.toLowerCase();
  let coin: Address | null = null;
  for (const s of PONS.v2.stacks) {
    const h = await hookLaunchOf(rpc, s.hook as Address, id, signal);
    if (!h) return { refused: `Pons's hook ${s.hook} did not answer launches(${id}) as Pons V2 does (PonsProbeFailed)` };
    if (h.registered) {
      coin = h.memecoin;
      break;
    }
  }
  if (!coin) return { refused: `no Pons V2 hook registers the pool ${id}: not a Pons V2 coin's pool` };
  // _record: stack A's record, else stack B's
  for (const [i, s] of PONS.v2.stacks.entries()) {
    const { failed, launch } = await stackLaunch(rpc, i, coin, signal);
    if (failed) return { refused: `Pons's ${failed} did not answer as Pons V2 does (PonsProbeFailed)` };
    if (!launch?.exists) continue;
    if (launch.phase !== PONS_V2.poolCreated) return { refused: `the coin ${coin} has not graduated on Pons (phase ${launch.phase}; ${PONS_V2.poolCreated} is PoolCreated)` };
    if (BigInt(launch.pairToken) !== 0n) return { refused: `the coin ${coin} graduated against ${launch.pairToken}, not native ETH (QuoteNotListable)` };
    if (launch.tickSpacing !== s.tickSpacing) return { refused: `the coin ${coin}'s record names tick spacing ${launch.tickSpacing}, not its stack's ${s.tickSpacing} (BadStack)` };
    const key: PoolKey = { currency0: ZERO, currency1: getAddress(coin), fee: launch.poolFee, tickSpacing: launch.tickSpacing, hooks: getAddress(s.hook) };
    const canonical = poolId(key);
    if (canonical.toLowerCase() !== want) return { refused: `the coin ${coin}'s canonical pool is ${canonical}, not ${id}` };
    const h = await hookLaunchOf(rpc, s.hook as Address, canonical, signal);
    if (!h) return { refused: `Pons's hook ${s.hook} did not answer launches(${canonical}) as Pons V2 does (PonsProbeFailed)` };
    if (!h.registered || h.memecoin.toLowerCase() !== coin.toLowerCase() || BigInt(h.quoteToken) !== 0n) return { refused: `the hook does not register ${canonical} for ${coin} and native ETH (HookNotRegistered)` };
    return { coin: getAddress(coin), key, stack: i, launch };
  }
  return { refused: `the coin ${coin} has no Pons V2 launch record (NoPool)` };
}

/** One clean address from a one-word probe, else null (FactoryBase._probeAddress). */
async function probeAddress(rpc: EvmCalls, to: Address, fn: "asset" | "underlying" | "UNDERLYING_ASSET_ADDRESS" | "uid", signal?: AbortSignal): Promise<Address | null> {
  const r = await probe(rpc, to, encodeFunctionData({ abi: ABI, functionName: fn }), signal);
  if (sizeOf(r) !== 32 || word(r!, 0) >> 160n !== 0n) return null;
  return asAddress(word(r!, 0));
}

/** FactoryBase._isStockToken on Robinhood Chain: StockFactory's token for the coin's uid() is the coin (fail closed once uid() answers). */
async function isStockToken(rpc: EvmCalls, coin: Address, signal?: AbortSignal): Promise<boolean> {
  const uid = await probe(rpc, coin, encodeFunctionData({ abi: ABI, functionName: "uid" }), signal);
  if (sizeOf(uid) !== 32) return false;
  const r = await probe(rpc, ROBINHOOD.stockFactory as Address, encodeFunctionData({ abi: ABI, functionName: "tokenAddress", args: [uid!] }), signal);
  if (sizeOf(r) !== 32) return true;
  const w = word(r!, 0);
  return w >> 160n !== 0n || asAddress(w).toLowerCase() === coin.toLowerCase();
}

/** Why a Pons coin may not list (FactoryBase._checkCoin on Robinhood Chain's terms), or null. */
export async function ponsCoinRefusal(rpc: EvmCalls, coin: Address, signal?: AbortSignal): Promise<string | null> {
  if (coin.toLowerCase() === TOKENS.weth.toLowerCase()) return "the coin is Robinhood Chain's WETH (BadCoin)";
  const code = await rpc.call<Hex>("eth_getCode", [coin, "latest"], signal ? { signal } : {});
  if (!code || code === "0x") return `the coin ${coin} has no code (BadCoin)`;
  const blocked = Object.entries(FEED_PRICED_TOKENS).find(([, t]) => t.toLowerCase() === coin.toLowerCase());
  if (blocked) return `the coin is ${blocked[0]}'s token, which a feed prices (CoinBlocked)`;
  if (await isStockToken(rpc, coin, signal)) return `the coin ${coin} is a Robinhood stock token (StockToken)`;
  for (const fn of ["asset", "underlying", "UNDERLYING_ASSET_ADDRESS"] as const) {
    const u = await probeAddress(rpc, coin, fn, signal);
    if (u && BigInt(u) !== 0n && u.toLowerCase() !== coin.toLowerCase()) return `the coin ${coin} wraps ${u} (its ${fn}()): a wrapper carries another asset's price (WrappedCoin)`;
  }
  return null;
}

/** An ERC-20's symbol() as raw bytes: an ABI string, or a bytes32 (zero-padded) as older tokens answer; null otherwise. */
export async function erc20SymbolBytes(rpc: EvmCalls, token: Address, signal?: AbortSignal): Promise<Uint8Array | null> {
  const r = await probe(rpc, token, encodeFunctionData({ abi: ABI, functionName: "symbol" }), signal);
  if (!r || sizeOf(r) < 32) return null;
  if (sizeOf(r) === 32) {
    const s = hexToString(r).replace(/\0+$/, "");
    return new TextEncoder().encode(s);
  }
  try {
    const [s] = decodeAbiParameters([{ type: "string" }], r);
    return new TextEncoder().encode(s);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The marks: slot0 proven from a header pair
// ---------------------------------------------------------------------------------------------------------------

/** A block as a mark's proof names it. */
export interface MarkBlock {
  readonly number: bigint;
  readonly hash: Hex;
  readonly timestamp: number;
}

/** One Pons mark: the pair that brackets it, the proof, and the tick it shows. */
export interface PonsMarkProof {
  readonly m: number;
  readonly poolId: Hex;
  readonly block: MarkBlock;
  readonly next: MarkBlock;
  readonly headerB: Hex;
  readonly headerNext: Hex;
  readonly stateRoot: Hex;
  readonly storageRoot: Hex;
  readonly accountProof: readonly Hex[];
  readonly slot0Proof: readonly Hex[];
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
}

/** A mark whose pair is not yet RH_CONFIRM_S below the head, or whose second is not over: asked again in a moment. */
export class MarkNotReady extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarkNotReady";
  }
}

const ts = (b: RpcBlock): number => Number(BigInt(b.timestamp as string));
const blockOf = (b: RpcBlock): MarkBlock => ({ number: BigInt(b.number), hash: b.hash.toLowerCase() as Hex, timestamp: ts(b) });

/**
 * A view of `rpc` that keeps numbered blocks it read (a block well below the head is the sequencer's for good; a reorg of
 * one is the recheck's to find), so the pair searches of several marks and pools share their reads.
 */
export function cachedBlocks(rpc: EvmCalls, max = 4_096): EvmCalls {
  const kept = new Map<string, unknown>();
  return {
    async call<T>(method: string, params: readonly unknown[], o?: { signal?: AbortSignal }): Promise<T> {
      const k = method === "eth_getBlockByNumber" && typeof params[0] === "string" && params[0].startsWith("0x") && params[1] === false ? params[0].toLowerCase() : null;
      if (k && kept.has(k)) return kept.get(k) as T;
      const r = await rpc.call<T>(method, params, o);
      if (k && r) {
        kept.set(k, r);
        while (kept.size > max) kept.delete(kept.keys().next().value!);
      }
      return r;
    },
  };
}

type RpcProof = { accountProof: Hex[]; storageHash: Hex; storageProof: { key: Hex; value: Hex; proof: Hex[] }[] };

/**
 * The proof of the pool `id`'s slot0 at mark `m`: the last block with ts ≤ m and its child (pairForSecond, searched back
 * at most `maxBack` blocks from the head), the pair signable only once the child is RH_CONFIRM_S below the head's
 * timestamp (MarkNotReady otherwise), then proof.ts proveSlot0's steps for the PoolId itself (a mark needs no pool key):
 * eth_getProof of the PoolManager's slot0 word at the block, both headers keccak-checked, the parent link, and both trie
 * walks checked locally. Throws for a node that lost the block's state (it keeps only so many blocks): the archive's to
 * read then.
 */
export async function proveMark(rpc: EvmCalls, id: Hex, m: number, o: { maxBack?: bigint; signal?: AbortSignal; pairs?: Map<number, { b: RpcBlock; next: RpcBlock }> } = {}): Promise<PonsMarkProof> {
  const so = o.signal ? { signal: o.signal } : {};
  const proofRpc = { call: <T>(method: string, params: readonly unknown[]) => rpc.call<T>(method, params, so) };
  const head = await getRpcBlock(proofRpc, "latest");
  if (ts(head) < m + 1 + RH_CONFIRM_S) throw new MarkNotReady(`mark ${m}'s pair is not ${RH_CONFIRM_S} s below Robinhood Chain's head (at ${ts(head)}) yet`);
  // the pair search reaches back only as far as the mark can be (about 10 blocks a second, so 25 a second of margin),
  // and a pair found for another pool at this mark is the same pair
  const reach = BigInt(Math.max(64, (ts(head) - m + 5) * 25));
  const kept = o.pairs?.get(m);
  const { b, next } = kept ?? (await pairForSecond(proofRpc, m, o.maxBack !== undefined && o.maxBack < reach ? o.maxBack : reach));
  if (ts(next) > ts(head) - RH_CONFIRM_S) throw new MarkNotReady(`mark ${m}'s pair (child at ${ts(next)}) is not ${RH_CONFIRM_S} s below the head (at ${ts(head)}) yet`);
  if (!(ts(b) <= m && m < ts(next))) throw new Error(`blocks ${BigInt(b.number)} and ${BigInt(next.number)} do not bracket mark ${m}`);
  if (BigInt(next.number) !== BigInt(b.number) + 1n) throw new Error("the second block is not the first's child");
  if (typeof next.parentHash !== "string" || next.parentHash.toLowerCase() !== b.hash.toLowerCase()) throw new Error(`block ${BigInt(next.number)}'s parentHash is not block ${BigInt(b.number)}'s hash`);
  const slot = v4Slots(id).slot0;
  const pm = UNISWAP.v4.poolManager as Address;
  const p = await rpc.call<RpcProof>("eth_getProof", [pm, [slot], `0x${BigInt(b.number).toString(16)}`], so);
  const sp = p?.storageProof?.[0];
  if (!sp) throw new Error("eth_getProof returned no storage proof");
  const { headerB, headerNext, stateRoot } = await nodeHeaders(b, next, p.accountProof);
  const account = verifyAccountProof(stateRoot, pm, p.accountProof);
  if (!account) throw new Error("the account proof shows no PoolManager at this block");
  if (account.storageRoot.toLowerCase() !== p.storageHash.toLowerCase()) throw new Error("the account proof's storage root is not the node's storageHash");
  const w = verifyStorageProof(account.storageRoot, slot, sp.proof);
  const s0 = decodeV4Slot0(w.value);
  if (!w.present || s0.sqrtPriceX96 === 0n) throw new Error(`the pool ${id} has no slot0 at block ${BigInt(b.number)} (not initialized)`);
  if (o.pairs && !kept) {
    o.pairs.set(m, { b, next });
    while (o.pairs.size > 1_024) o.pairs.delete(o.pairs.keys().next().value!);
  }
  return {
    m,
    poolId: id.toLowerCase() as Hex,
    block: blockOf(b),
    next: blockOf(next),
    headerB,
    headerNext,
    stateRoot,
    storageRoot: account.storageRoot,
    accountProof: p.accountProof,
    slot0Proof: sp.proof,
    sqrtPriceX96: s0.sqrtPriceX96,
    tick: s0.tick,
  };
}

/**
 * A mark's proof checked with no node at all (the watchdog's check of a proof another process took): both headers hash to
 * the blocks they name, the child's parent is the block, it is the next number, the pair brackets the mark, and the
 * PoolManager's account and the pool's slot0 prove from the block's state root. The tick it shows, or why not. Whether
 * those blocks are the chain's is the caller's to read (their hashes at those heights).
 */
export function verifyMarkProof(p: PonsMarkProof, m: number, id: Hex): { tick: number; sqrtPriceX96: bigint } | { refused: string } {
  try {
    if (p.m !== m) return { refused: `the proof is of mark ${p.m}, not ${m}` };
    if (p.poolId.toLowerCase() !== id.toLowerCase()) return { refused: `the proof is of pool ${p.poolId}, not ${id}` };
    if (keccak256(p.headerB) !== p.block.hash.toLowerCase() || keccak256(p.headerNext) !== p.next.hash.toLowerCase()) return { refused: "a header does not hash to the block it names" };
    const b = decodeHeader(p.headerB);
    const n = decodeHeader(p.headerNext);
    if (n.items[0]!.toLowerCase() !== p.block.hash.toLowerCase()) return { refused: "the child's parent hash is not the block's" };
    if (b.number !== p.block.number || n.number !== b.number + 1n) return { refused: "the child is not the block's next" };
    if (!(Number(b.timestamp) <= m && m < Number(n.timestamp))) return { refused: `blocks ${b.number} and ${n.number} do not bracket mark ${m}` };
    const account = verifyAccountProof(b.stateRoot, UNISWAP.v4.poolManager as Address, [...p.accountProof]);
    if (!account) return { refused: "the account proof shows no PoolManager at the block" };
    const w = verifyStorageProof(account.storageRoot, v4Slots(id).slot0, [...p.slot0Proof]);
    const s0 = decodeV4Slot0(w.value);
    if (!w.present || s0.sqrtPriceX96 === 0n) return { refused: "the pool has no slot0 at the block" };
    return { tick: s0.tick, sqrtPriceX96: s0.sqrtPriceX96 };
  } catch (err) {
    return { refused: `the proof does not verify: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * The tick after the pool's last Swap at or before block `at`, from its logs over the SWAP_CHECK_BLOCKS before it, or
 * null when it did not swap there (the cross-check has nothing to say then).
 */
export async function swapTickAt(rpc: EvmCalls, id: Hex, at: bigint, signal?: AbortSignal): Promise<{ tick: number; block: bigint } | null> {
  const from = at > SWAP_CHECK_BLOCKS ? at - SWAP_CHECK_BLOCKS : 0n;
  const logs = await rpc.call<{ data: Hex; blockNumber: Hex; logIndex: Hex; removed?: boolean }[]>(
    "eth_getLogs",
    [{ address: UNISWAP.v4.poolManager, topics: [V4_SWAP, id], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${at.toString(16)}` }],
    signal ? { signal } : {},
  );
  const live = (logs ?? []).filter((l) => !l.removed).sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
  const last = live.at(-1);
  if (!last) return null;
  const [, , , , tick] = decodeAbiParameters([{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }], last.data);
  return { tick: Number(tick), block: BigInt(last.blockNumber) };
}

/** Whether the pool's Initialize lies after block `after` (up to `to`): a pool younger than the age a listing needs. */
export async function initializedAfter(rpc: EvmCalls, id: Hex, after: bigint, to: bigint, signal?: AbortSignal): Promise<boolean> {
  if (to <= after) return false;
  const logs = await rpc.call<{ removed?: boolean }[]>(
    "eth_getLogs",
    [{ address: UNISWAP.v4.poolManager, topics: [V4_INITIALIZE, id], fromBlock: `0x${(after + 1n).toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    signal ? { signal } : {},
  );
  return (logs ?? []).some((l) => !l.removed);
}

/** The block number of the last block at or before `t` (a header search, which every node keeps). */
export async function blockAtOrBefore(rpc: EvmCalls, t: number, maxBack = 4_096n, signal?: AbortSignal): Promise<bigint> {
  const proofRpc = { call: <T>(method: string, params: readonly unknown[]) => rpc.call<T>(method, params, signal ? { signal } : {}) };
  const { b } = await pairForSecond(proofRpc, t, maxBack);
  return BigInt(b.number);
}

/** The canonical hash at height `n` (a header read), or null when the node has no such block. */
export async function hashAt(rpc: EvmCalls, n: bigint, signal?: AbortSignal): Promise<Hex | null> {
  const b = await rpc.call<{ hash?: Hex } | null>("eth_getBlockByNumber", [`0x${n.toString(16)}`, false], signal ? { signal } : {});
  return b?.hash ? (b.hash.toLowerCase() as Hex) : null;
}

/** Robinhood Chain's head and finalized block numbers and the head's timestamp. */
export async function rhTips(rpc: EvmCalls, signal?: AbortSignal): Promise<{ head: bigint; headTime: number }> {
  const b = await rpc.call<{ number?: Hex; timestamp?: Hex } | null>("eth_getBlockByNumber", ["latest", false], signal ? { signal } : {});
  if (!b?.number || !b.timestamp) throw new Error("Robinhood Chain's newest block did not read");
  return { head: BigInt(b.number), headTime: Number(BigInt(b.timestamp)) };
}

/** Robinhood Chain's `finalized` block number (settled on its parent chain), or null when it does not read. */
export async function rhFinalized(rpc: EvmCalls, signal?: AbortSignal): Promise<bigint | null> {
  const b = await rpc.call<{ number?: Hex } | null>("eth_getBlockByNumber", ["finalized", false], signal ? { signal } : {});
  return b?.number ? BigInt(b.number) : null;
}
