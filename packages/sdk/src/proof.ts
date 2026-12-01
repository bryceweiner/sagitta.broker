// Builds the proof a V4PoolOracle reading needs, from any JSON-RPC node that serves eth_getProof: the last L2 block of a
// second and its child (both headers' RLP, keccak-checked against their hashes), the PoolManager's account proof at that
// block and the pool's slot0 storage proof. Everything is verified locally before it is returned (trie.ts), so a proof
// the contract would refuse never leaves here. Moved from scripts/lib/prove.ts (which re-exports it) so the box's
// prover, the API's POST prove and the app's self-proving share one implementation. Platform-free: viem only.
//
// V4StateRoots proves second tau with block b, the last block whose timestamp is at most tau, and its child b + 1:
// ts(b) <= tau < ts(b + 1). The child's hash comes from ArbSys (the last 256 blocks) or EIP-2935 on chain, so the post
// must land while b + 1 is that recent, and within PROOF_WINDOW (120 s) of tau.
//
// A HeaderAdapter replaces the two headers for a node whose headers cannot carry the proof's root: anvil in fork mode
// writes a zero state root into the blocks it mines (scripts/lib/fork-proof.ts, rehearsals only). On a real node there
// is none.

import { UNISWAP, type PoolKey } from "@sagitta/config";
import type { Address, Hex } from "viem";
import { encodeHeader, type RpcBlock } from "./header";
import { verifyAccountProof, verifyStorageProof } from "./trie";
import { decodeV4Slot0, poolId, v4Slots, type PostProof } from "./v4";

/** The one JSON-RPC call this module needs (a box RpcClient, scripts/lib/rpc.ts's Rpc, or a viem client wrapped). */
export interface ProofRpc {
  call<T>(method: string, params: readonly unknown[]): Promise<T>;
}

export type V4Proof = PostProof & {
  readonly blockNumber: bigint;
  readonly poolId: Hex;
  /** What the proof shows, decoded and checked here. */
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
  readonly stateRoot: Hex;
  readonly storageRoot: Hex;
};

/** The two headers V4StateRoots receives, and the state root the account proof must hash to. */
export type HeaderAdapter = (b: RpcBlock, next: RpcBlock, accountProof: readonly Hex[]) => Promise<{ headerB: Hex; headerNext: Hex; stateRoot: Hex }>;

type RpcProof = { accountProof: Hex[]; storageHash: Hex; storageProof: { key: Hex; value: Hex; proof: Hex[] }[] };

const hex = (n: bigint): Hex => `0x${n.toString(16)}`;

/** eth_getBlockByNumber without transactions; throws when the node has no such block. */
export async function getRpcBlock(rpc: ProofRpc, n: bigint | "latest"): Promise<RpcBlock> {
  const b = await rpc.call<RpcBlock | null>("eth_getBlockByNumber", [n === "latest" ? n : hex(n), false]);
  if (!b) throw new Error(`block ${String(n)} does not exist on this node`);
  return b;
}

const ts = (b: RpcBlock): number => Number(BigInt(b.timestamp as string));

/**
 * The block pair that proves second `tau`: b, the last block with ts(b) <= tau, and its child, with ts > tau. Searched
 * back from the head (blocks are a few per second, so the walk is short for a recent tau). Throws when the second has no
 * child yet (it is not over) or is older than `maxBack` blocks.
 */
export async function pairForSecond(rpc: ProofRpc, tau: number, maxBack = 4_096n): Promise<{ b: RpcBlock; next: RpcBlock }> {
  const head = await getRpcBlock(rpc, "latest");
  if (ts(head) <= tau) throw new Error(`second ${tau} is not over on this node yet (its head is at ${ts(head)})`);
  // binary search in [head - maxBack, head] for the last block with ts <= tau
  let hi = BigInt(head.number);
  let lo = hi > maxBack ? hi - maxBack : 0n;
  if (ts(await getRpcBlock(rpc, lo)) > tau) throw new Error(`second ${tau} is more than ${maxBack} blocks back`);
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (ts(await getRpcBlock(rpc, mid)) <= tau) lo = mid;
    else hi = mid;
  }
  const b = await getRpcBlock(rpc, lo);
  const next = await getRpcBlock(rpc, lo + 1n);
  if (!(ts(b) <= tau && tau < ts(next))) throw new Error(`no block pair brackets second ${tau}`);
  return { b, next };
}

/** The freshest provable second: the head's parent's second if the head is the next second's, walking back otherwise. */
export async function latestPair(rpc: ProofRpc): Promise<{ tau: number; b: RpcBlock; next: RpcBlock }> {
  let next = await getRpcBlock(rpc, "latest");
  for (let i = 0; i < 64; i++) {
    const b = await getRpcBlock(rpc, BigInt(next.number) - 1n);
    if (ts(b) < ts(next)) return { tau: ts(next) - 1, b, next };
    next = b;
  }
  throw new Error("no block in the last 64 starts a new second");
}

/** The node's own headers, each keccak-checked against its block hash (the chain's case). */
export const nodeHeaders: HeaderAdapter = async (b, next) => ({ headerB: encodeHeader(b).rlp, headerNext: encodeHeader(next).rlp, stateRoot: b.stateRoot as Hex });

/**
 * The proof of `key`'s slot0 at second `tau` from blocks b and next: eth_getProof at b, the headers, and a local check
 * of the parent link, the timing, both trie walks and the slot0 word (an initialized pool: sqrtPriceX96 nonzero).
 * `poolManager` defaults to Robinhood Chain's.
 */
export async function proveSlot0(
  rpc: ProofRpc,
  key: PoolKey,
  tau: number,
  b: RpcBlock,
  next: RpcBlock,
  adapt: HeaderAdapter = nodeHeaders,
  poolManager: Address = UNISWAP.v4.poolManager as Address,
): Promise<V4Proof> {
  if (!(ts(b) <= tau && tau < ts(next))) throw new Error(`blocks ${BigInt(b.number)} and ${BigInt(next.number)} do not bracket second ${tau}`);
  if (BigInt(next.number) !== BigInt(b.number) + 1n) throw new Error("the second block is not the first's child");
  // the parent link, checked here as the oracle checks it: next's parentHash is b's hash (each header's RLP is then
  // keccak-checked against its own hash by the adapter, so a node can't hand over a pair from two different chains)
  if (typeof next.parentHash !== "string" || next.parentHash.toLowerCase() !== b.hash.toLowerCase()) throw new Error(`block ${BigInt(next.number)}'s parentHash is not block ${BigInt(b.number)}'s hash`);
  const id = poolId(key);
  const slot = v4Slots(id).slot0;
  const p = await rpc.call<RpcProof>("eth_getProof", [poolManager, [slot], hex(BigInt(b.number))]);
  const sp = p.storageProof[0];
  if (!sp) throw new Error("eth_getProof returned no storage proof");
  const { headerB, headerNext, stateRoot } = await adapt(b, next, p.accountProof);
  const account = verifyAccountProof(stateRoot, poolManager, p.accountProof);
  if (!account) throw new Error("the account proof shows no PoolManager at this block");
  if (account.storageRoot.toLowerCase() !== p.storageHash.toLowerCase()) throw new Error("the account proof's storage root is not the node's storageHash");
  const word = verifyStorageProof(account.storageRoot, slot, sp.proof);
  const slot0 = decodeV4Slot0(word.value);
  if (!word.present || slot0.sqrtPriceX96 === 0n) throw new Error(`the pool ${id} has no slot0 at block ${BigInt(b.number)} (not initialized)`);
  return {
    tau,
    blockNumber: BigInt(b.number),
    poolId: id,
    headerB,
    headerNext,
    accountProof: p.accountProof,
    slot0Proof: sp.proof,
    sqrtPriceX96: slot0.sqrtPriceX96,
    tick: slot0.tick,
    stateRoot,
    storageRoot: account.storageRoot,
  };
}

/**
 * fetchProof: the block pair of second `tau` and the pool's slot0 proof there, checked locally. `maxBack` bounds the
 * search for the pair (a few blocks a second: the default reaches about 15 minutes back on Robinhood Chain).
 */
export async function fetchProof(rpc: ProofRpc, key: PoolKey, tau: number, o: { maxBack?: bigint; adapt?: HeaderAdapter; poolManager?: Address } = {}): Promise<V4Proof> {
  const { b, next } = await pairForSecond(rpc, tau, o.maxBack);
  return proveSlot0(rpc, key, tau, b, next, o.adapt, o.poolManager);
}
