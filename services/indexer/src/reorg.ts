// Reorg detection: compare the hashes the indexer stored with the chain as the serving upstream sees it now.
//
// What each check covers (the plan's "re-check the last ~50 hashes"):
// - the newest `window` stored hashes, by count, not by block range, so sparse logs or a lagging cursor never leave the
//   window empty;
// - the links: every chunk end stored since the previous check, plus the newest block that check verified.
// Every chunk stores its end block's hash, so the newest stored hash is the cursor's own block, and a block hash commits
// to its whole ancestry: a reorg anywhere below it changes it. The links cover what that argument can't, a chunk read
// from a branch that later lost while newer chunks came from the winner (a reorg between two chunks of one tick, or
// between a check and the next chunk), however many hashes were stored after it.
//
// Fast path: one eth_call to Multicall3 that reads the EIP-2935 history contract for every block checked. On chain 4663
// that contract is indexed by L2 block number and keeps 393,168 blocks (~11 h). A number it can't answer (newer than
// the upstream's head, or older than its history) comes back as a failed sub-call, which reads as "unknown", never as a
// mismatch. Fallback (an upstream that refuses the call): eth_getBlockByNumber for the newest stored block and the links,
// not the window. It can't see a lone stale log block under a matching tip that is not a link; the fast path can.

import { numberToHex } from "viem";
import { ARBITRUM } from "@sagitta/config";
import type { Database } from "./db";
import { multicall } from "./multicall";
import { getBlockHeader, type Address, type Hex, type RpcUpstream } from "./rpc";

export const EIP2935_HISTORY = ARBITRUM.blockHashHistory as Address;

const PER_CALL = 100;
const ZERO_HASH = `0x${"0".repeat(64)}`;

/** Canonical hashes for `numbers` as the upstream sees them; null where it can't say. */
export type HashOracle = (numbers: readonly number[]) => Promise<Map<number, Hex | null>>;

export function eip2935Oracle(u: RpcUpstream): HashOracle {
  return async (numbers) => {
    const got = await multicall(
      u,
      numbers.map((n) => ({ target: EIP2935_HISTORY, data: numberToHex(n, { size: 32 }) })),
      { perCall: PER_CALL },
    );
    const out = new Map<number, Hex | null>();
    numbers.forEach((n, i) => {
      const h = got[i];
      out.set(n, h && h.length === 66 && h !== ZERO_HASH ? (h.toLowerCase() as Hex) : null);
    });
    return out;
  };
}

export function headerOracle(u: RpcUpstream): HashOracle {
  return async (numbers) => {
    const out = new Map<number, Hex | null>();
    for (const n of numbers) out.set(n, (await getBlockHeader(u, n))?.hash ?? null);
    return out;
  };
}

export class DeepReorgError extends Error {
  constructor(
    readonly lowestMismatch: number,
    readonly searchedTo: number,
  ) {
    super(`reorg below block ${lowestMismatch} with no stored block matching down to ${searchedTo}: refusing to guess a fork point`);
    this.name = "DeepReorgError";
  }
}

export type ForkCheck = {
  /** The newest stored block still canonical, below every checked block that is not; null when nothing moved. */
  readonly fork: number | null;
  /** The newest checked block the upstream vouched for (null when it vouched for none, or when there is a fork). */
  readonly verified: number | null;
  /** Checked blocks the upstream could not vouch for: they stay links until a check can. */
  readonly unknown: readonly number[];
};

type Stored = { number: number; hash: Hex };

/**
 * Check the stored hashes at or below `tip` and find the fork point if the chain moved.
 *
 * `mode: "window"` checks the newest `window` stored blocks by count plus `links`, in one go (the EIP-2935 path);
 * `"tip"` checks the newest stored block plus `links` (the header path). On a mismatch, the walk back from the lowest
 * one looks no deeper than tip − maxRollback. `base` is the block below the earliest source start: nothing is stored
 * below it, so when no stored block matches it is still a safe fork point (re-index from the start). Past both,
 * DeepReorgError.
 */
export async function findForkPoint(
  db: Database,
  oracle: HashOracle,
  o: { tip: number; window: number; maxRollback: number; mode: "window" | "tip"; base?: number; links?: Iterable<number> },
): Promise<ForkCheck> {
  const newest = db
    .query<Stored, [number, number]>("SELECT number, hash FROM block WHERE number <= ? ORDER BY number DESC LIMIT ?")
    .all(o.tip, o.mode === "window" ? Math.max(1, o.window) : 1);
  const check = new Map<number, Hex>(newest.map((b) => [b.number, b.hash]));
  const one = db.query<Stored, [number]>("SELECT number, hash FROM block WHERE number = ?");
  for (const n of o.links ?? []) {
    if (n > o.tip || check.has(n)) continue;
    const b = one.get(n);
    if (b) check.set(b.number, b.hash);
  }
  if (check.size === 0) return { fork: null, verified: null, unknown: [] };

  const numbers = [...check.keys()].sort((a, b) => b - a);
  const canon = await oracle(numbers);
  let lowestBad: number | null = null;
  let verified: number | null = null;
  const unknown: number[] = [];
  for (const n of numbers) {
    const h = canon.get(n);
    if (!h) unknown.push(n);
    else if (h !== check.get(n)) lowestBad = n;
    else verified ??= n;
  }
  if (lowestBad === null) return { fork: null, verified, unknown };

  // Walk back from the lowest mismatch to the newest stored block that still matches.
  const floor = o.tip - o.maxRollback;
  const below = db
    .query<Stored, [number, number]>("SELECT number, hash FROM block WHERE number < ? AND number >= ? ORDER BY number DESC")
    .all(lowestBad, floor);
  const step = o.mode === "window" ? PER_CALL : 1;
  for (let i = 0; i < below.length; i += step) {
    const part = below.slice(i, i + step);
    const got = await oracle(part.map((b) => b.number));
    for (const b of part) {
      const h = got.get(b.number);
      if (!h) continue; // unknown: not an anchor either way
      if (h === b.hash) return { fork: b.number, verified: null, unknown: [] };
      lowestBad = b.number;
    }
  }
  if (o.base !== undefined && o.base >= floor && o.base < lowestBad) return { fork: o.base, verified: null, unknown: [] };
  throw new DeepReorgError(lowestBad, floor);
}
