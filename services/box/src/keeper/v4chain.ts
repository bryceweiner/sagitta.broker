// What the v4 lanes (the prover, the burn, the make-whole check) read from the chain, behind one interface, so they run
// unchanged on a fake chain in the tests (a v4 market waits on proven readings).
//
// The prover decides from the chain, never from the indexer (seconds behind): each round is one multicall at one block
// with every v4 market's state() and freezeDue(), each open target's readingAt, the block's timestamp and its L2 number
// (ArbSys.arbBlockNumber: block.number is the L1 block on this chain). A proof is fetched with @sagitta/sdk's proof.ts
// (proveSlot0: both headers keccak-checked, both trie walks checked locally), and the block pair that brackets a
// second comes from a rolling map of block timestamps: each round's head is a sample, so the binary search for the
// last block of a second runs over a few blocks, not thousands, and every header it reads is kept for the next pool of
// the same second. Every call goes through the box's RPC routing (its token buckets: the RPC budget): the prover's reads
// (the round's snapshot, tickets, a pool's key, the block pair and eth_getProof) at the "prover" priority, which each
// upstream holds a share back for, so an indexer backfill on a shared upstream cannot starve a proof due in seconds; the
// rest (estimates, the gas price, receipts, the new-market scan) at keeper priority.

import { ARBITRUM, INFRA, UNISWAP, type PoolKey } from "@sagitta/config";
import {
  burnVaultAbi,
  marketAbi,
  proveSlot0,
  read,
  readAllSettled,
  registryAbi,
  v4BurnPriceAbi,
  v4PoolOracleAbi,
  v4StateRootsAbi,
  type HeaderAdapter,
  type ReadClient,
  type RpcBlock,
  type V4Proof,
} from "@sagitta/sdk";
import { type Chain, createPublicClient, custom, decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { RpcError } from "../rpc/errors";
import type { BoundRpc } from "../rpc/logs";
import { MARKET_CREATED_TOPIC } from "./chain";
import { COMMITTED_TOPIC } from "./makewhole";
import { quantity, toQuantity } from "../util";

const MULTICALL_VIEWS = parseAbi(["function getCurrentBlockTimestamp() view returns (uint256)", "function getEthBalance(address) view returns (uint256)"]);
const ARBSYS = parseAbi(["function arbBlockNumber() view returns (uint256)"]);
/** A Pons V2 hook's factory() (the stack probe requires it to name the stack's factory, C3a C3). */
export const HOOK_VIEWS = parseAbi(["function factory() view returns (address)"]);
/** Uniswap V3 views the thin-pool watch reads (an alert's depth, never a market price). */
export const V3_VIEWS = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
]);

/** The head the snapshot was read at: its L2 number (null when ArbSys cannot be read, e.g. on anvil) and timestamp. */
export interface ChainClock {
  readonly block: number | null;
  readonly ts: number;
}

/** What the prover needs of one v4 market, at one block. */
export interface V4State {
  readonly status: number;
  readonly head: bigint;
  readonly tail: bigint;
  /** The last applied reading's time: tickets committed before it have matured. */
  readonly lastTime: number;
  /** cursor on V4: the open loss run's start. */
  readonly runStart: number;
  readonly lastLossAt: number;
  readonly retireTime: number;
  readonly freezeDue: boolean;
  readonly pots: readonly [bigint, bigint];
  readonly supply: readonly [bigint, bigint];
}

export interface V4Config {
  /** The market's pool oracle (config().source). */
  readonly oracle: Address;
  readonly proofFee: bigint;
  readonly kind: number;
  /** Its coin (config().coin), for the thin-pool watch and the house market. */
  readonly coin: Address;
  /** Its quote (config().quote): 0 for native ETH. */
  readonly quote: Address;
}

export interface V4Ticket {
  readonly id: bigint;
  readonly commitTime: number;
  readonly kind: number;
  readonly side: number;
  /** Mint: gross wei. Redeem: shares. */
  readonly amount: bigint;
  readonly recipient: Address;
  readonly refundTo: Address;
  readonly feePaid: boolean;
}

/** V4PoolOracle.readingAt: 0 Pending, 1 Ready, 2 Lost. */
export interface ReadingAt {
  readonly status: number;
  readonly sqrtPriceX96: bigint;
  readonly poster: Address;
}

export interface Snapshot {
  readonly clock: ChainClock;
  readonly states: ReadonlyMap<Address, V4State>;
  /** By `${oracle}:${tau}`. */
  readonly readings: ReadonlyMap<string, ReadingAt>;
  /** V4StateRoots.rootAt(tau) is stored, for each second asked. */
  readonly roots: ReadonlyMap<number, boolean>;
}

/** The BurnVault and its modules, as the burn lane reads them. */
export interface VaultState {
  readonly token: Address;
  readonly priceSource: Address;
  readonly burner: Address;
  readonly maxSpend: bigint;
  readonly ceiling: bigint;
  /**
   * previewSpend(): min(5% of the free balance, maxSpend), the free balance being balance − totalOwed (what the vault
   * holds less the grid fees it owes). It ignores the grid fees the burn would credit first (at most four), which come
   * out of the free balance too, and a burn that would spend less than them reverts NothingToSpend.
   */
  readonly previewSpend: bigint;
  readonly lastBurnAt: number;
  readonly nextBurnWindow: number;
  readonly balance: bigint;
  /** gridFee(): what each grid reading a burn uses credits its poster, fixed at deploy. */
  readonly gridFee: bigint;
  /** totalOwed(): the grid fees credited and not yet claimed, all posters. */
  readonly totalOwed: bigint;
  /** owed(account) of the account the read named (the keeper): its unclaimed grid fees; 0 when none was named. */
  readonly owed: bigint;
}

export interface ProverChain {
  configs(markets: readonly Address[]): Promise<Map<Address, V4Config>>;
  snapshot(markets: readonly Address[], readings: readonly { oracle: Address; tau: number }[], roots?: readonly number[]): Promise<Snapshot>;
  /** Up to `max` tickets from `fromId` (the Market returns at most 256). */
  tickets(market: Address, fromId: bigint, max: number): Promise<V4Ticket[]>;
  poolKey(oracle: Address): Promise<PoolKey>;
  rootStored(tau: number): Promise<boolean>;
  /**
   * The slot0 proof of `key` at second `tau`, checked locally (proof.ts), from the block pair that brackets it. `deep`:
   * the eth_getProof from the deep archive (Pinax), past the public RPCs' reach.
   */
  proof(key: PoolKey, tau: number, o?: { deep?: boolean }): Promise<V4Proof>;
  /** eth_estimateGas from `from`; throws (with the revert) when the call would fail. */
  estimateGas(from: Address, tx: { to: Address; data: Hex; value: bigint }): Promise<bigint>;
  /** The BurnVault's state (with owed(account) when named), and its price source's oracle (null when none or unread). */
  vault(burnVault: Address, account?: Address): Promise<{ vault: VaultState; oracle: Address | null }>;
  /** readingAt of each second on one oracle. */
  readingsOf(oracle: Address, taus: readonly number[]): Promise<Map<number, ReadingAt>>;
  /** The newest block's timestamp and L2 number. */
  clock(): Promise<ChainClock>;
  /** What a mined transaction cost: its receipt's gasUsed × effectiveGasPrice (null when there is no receipt). */
  txCost(hash: Hex): Promise<bigint | null>;
  /** The gas price now (eth_gasPrice): a post's expected cost while the spend cap holds. */
  gasPrice(): Promise<bigint>;
  /**
   * A factory's nonce (it moves with each contract the factory creates) at a pinned block N, and N: both from one
   * upstream, so a market created after N is always after the read.
   */
  factoryNonceAt(factory: Address): Promise<{ value: number; block: number }>;
  /** The markets `factory` created in blocks [from, to] (MarketCreated): one bounded log read. */
  marketsCreated(factory: Address, from: number, to: number): Promise<Address[]>;
  /**
   * The head N, and the addresses that emitted Committed (any market's ticket) in blocks [from, N], both from one
   * upstream; [from, N] is cut to its last COMMIT_SCAN_BLOCKS. No addresses when `from` is null (the first read).
   */
  committed?(from: number | null): Promise<{ block: number; markets: Address[] }>;
  /** The head's L2 block number (eth_blockNumber). */
  blockNumber(): Promise<number>;
  /** Plain contract reads (the depth check, the watches): viem's readContract through the same routing. */
  readContract<T>(address: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]): Promise<T>;
}

/**
 * The most recent blocks one Committed read covers (OrbitFlare's span, about 16 s): read every 2 s, so a lane that
 * stalls longer leaves the gap to the prover's rotating read of idle markets, never a wider log read.
 */
export const COMMIT_SCAN_BLOCKS = 150;

/** Most headers the block-time map keeps (a few minutes of blocks at ~10 a second). */
const HEADER_CACHE = 4_096;
/** Samples (number → timestamp) kept: one a round, plus every header read. */
const SAMPLE_CACHE = 20_000;

/**
 * The rolling block-time map: block numbers with their timestamps (each round's head, and every header read), and the
 * headers themselves. bracket(tau) gives the tightest known [lo, hi] with ts(lo) ≤ tau < ts(hi), so the search for the
 * last block of second tau reads only the blocks between them.
 */
export class BlockTimes {
  readonly #ts = new Map<number, number>();
  readonly #headers = new Map<number, RpcBlock>();

  note(n: number, ts: number): void {
    if (this.#ts.get(n) === ts) return;
    this.#ts.set(n, ts);
    if (this.#ts.size > SAMPLE_CACHE) {
      const drop = [...this.#ts.keys()].sort((a, b) => a - b).slice(0, this.#ts.size - SAMPLE_CACHE / 2);
      for (const k of drop) this.#ts.delete(k);
    }
  }

  keep(b: RpcBlock): void {
    const n = Number(BigInt(b.number));
    this.#headers.delete(n);
    this.#headers.set(n, b);
    this.note(n, Number(BigInt(b.timestamp as string)));
    if (this.#headers.size > HEADER_CACHE) for (const k of [...this.#headers.keys()].slice(0, this.#headers.size - HEADER_CACHE)) this.#headers.delete(k);
  }

  header(n: number): RpcBlock | undefined {
    return this.#headers.get(n);
  }

  /** Forgets every header (a proof the chain refused: a header may be from an orphaned block). */
  forgetHeaders(): void {
    this.#headers.clear();
  }

  /** The tightest known blocks around second tau: lo with ts ≤ tau, hi with ts > tau (either null when unknown). */
  bracket(tau: number): { lo: number | null; hi: number | null } {
    let lo: number | null = null;
    let hi: number | null = null;
    for (const [n, ts] of this.#ts) {
      if (ts <= tau) {
        if (lo === null || n > lo) lo = n;
      } else if (hi === null || n < hi) hi = n;
    }
    return { lo, hi };
  }

  get size(): number {
    return this.#ts.size;
  }
}

export interface LiveProverChainOptions {
  rpc: BoundRpc;
  /**
   * The prover's reads (the snapshot, tickets, pool keys, the block pair, eth_getProof): the box binds them to the
   * "prover" priority, which every upstream holds a share back for. Default `rpc`.
   */
  proverRpc?: BoundRpc;
  chain: Chain;
  /** V4StateRoots (rootAt). */
  stateRoots: Address;
  poolManager?: Address;
  signal?: AbortSignal;
  /** Shared across rounds: the block-time map and its headers. */
  times: BlockTimes;
  /** How far back a pair search may go without a sample below it. Default 4,096 blocks (~7 minutes). */
  maxBack?: number;
  /** Upstreams to ask first (PROVER_PREFER): the standby prefers another primary than the keeper box. */
  prefer?: readonly string[];
  /** The deep archive's upstream name (Pinax), asked for a proof only with `deep`; unset or absent: the public ones. */
  deepUpstream?: string | null;
  /** Per-attempt timeout of a prover call, one try per upstream. Default 1.5 s (a proof is fetchable for ~10 s). */
  timeoutMs?: number;
  /** How long a hedged read (a header, eth_getProof) waits on the first upstream before asking the second. Default 300 ms. */
  hedgeMs?: number;
  /**
   * How long a prover call waits for capacity on one upstream before it moves to the next. Default PROVER_WAIT_MS
   * (300 ms): the keeper priority's 20 s would queue a standby's every call behind the official upstream's
   * 2 calls a second (its preferred one) while the other upstreams sit idle.
   */
  maxWaitMs?: number;
  /**
   * Rehearsals only: the headers a proof is built on, in place of the node's own (an anvil fork writes zero state roots
   * into the headers it mines; scripts/lib/fork-proof.ts rebuilds them around its account trie and certifies the child's
   * hash at the fork's stand-in for ArbSys). Unset everywhere else: the node's headers, keccak-checked.
   */
  headers?: HeaderAdapter;
}

/** A prover call's wait for capacity on one upstream before it tries the next (LiveProverChainOptions.maxWaitMs). */
export const PROVER_WAIT_MS = 300;
/** Where a read pinned to one upstream (factoryNonceAt, committed) runs again when its first try fails, in order (the
 * upstream names config.ts gives). */
export const PINNED_FALLBACK_UPSTREAMS = ["orbitflare", "publicnode"] as const;

/**
 * The public RPCs first; only when every one of them failed (a fault, not the chain's own error answer) the deep archive,
 * once. Without a deep call, the public answer or failure as it is.
 */
export async function withDeepFallback<T>(publicCall: () => Promise<T>, deepCall: (() => Promise<T>) | null): Promise<T> {
  try {
    return await publicCall();
  } catch (err) {
    if (!deepCall || err instanceof RpcError) throw err;
    return deepCall();
  }
}

/**
 * The block pair that brackets second tau (ts(b) ≤ tau < ts(b + 1)), searched between the block-time map's tightest
 * known blocks, so a recent second costs a few header reads. `block(n)` reads (and keeps) a header; `head()` the newest.
 */
export async function pairFor(times: BlockTimes, block: (n: number) => Promise<RpcBlock>, head: () => Promise<RpcBlock>, tau: number, maxBack = 4_096): Promise<{ b: RpcBlock; next: RpcBlock; reads: number }> {
  const ts = (b: RpcBlock) => Number(BigInt(b.timestamp as string));
  let reads = 0;
  const get = async (n: number) => {
    if (!times.header(n)) reads++;
    return block(n);
  };
  let { lo, hi } = times.bracket(tau);
  if (hi === null) {
    const h = await head();
    reads++;
    times.keep(h);
    if (ts(h) <= tau) throw new Error(`second ${tau} is not over yet (the head is at ${ts(h)})`);
    hi = Number(BigInt(h.number));
    ({ lo } = times.bracket(tau));
  }
  if (lo === null || lo >= hi) {
    lo = Math.max(0, hi - maxBack);
    if (ts(await get(lo)) > tau) throw new Error(`second ${tau} is more than ${maxBack} blocks back`);
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (ts(await get(mid)) <= tau) lo = mid;
    else hi = mid;
  }
  const b = await get(lo);
  const next = await get(lo + 1);
  if (!(ts(b) <= tau && tau < ts(next))) throw new Error(`no block pair brackets second ${tau}`);
  return { b, next, reads };
}

const toAddress = (a: unknown): Address => String(a).toLowerCase() as Address;

/** The ProverChain on the live chain: the SDK's reads and proof.ts over the box's RPC routing (the prover's reads at their own priority). */
export function liveProverChain(o: LiveProverChainOptions): ProverChain {
  const reads = o.proverRpc ?? o.rpc;
  const opts = o.signal ? { signal: o.signal } : {};
  // a prover call races a deadline: one try per upstream, a short timeout, the role's preferred upstream first
  // and waits at most PROVER_WAIT_MS for capacity on each, so a busy preferred upstream costs 300 ms, not a queue: the
  // standby prefers official (2 calls a second), which alone cannot carry a round a second
  const fast = { ...opts, timeoutMs: o.timeoutMs ?? 1_500, primaryTries: 1, maxWaitMs: o.maxWaitMs ?? PROVER_WAIT_MS, ...(o.prefer?.length ? { prefer: o.prefer } : {}) };
  // A read whose calls must all come from one upstream (a block number, then a read pinned to it). The first
  // upstream's budget can run out between the calls: the official RPC (about 20 calls a minute) turned the pinned
  // read away busy most rounds on mainnet (2026-11-11). So a failed read runs again, whole, on each fallback upstream
  // in turn; never on the reserved deep archive, whose quota is for late proofs.
  const onOneUpstream = async <T>(read: (only?: string) => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (err) {
      for (const name of PINNED_FALLBACK_UPSTREAMS) {
        if (o.rpc.has && !o.rpc.has(name)) continue;
        try {
          return await read(name);
        } catch {
          // the next
        }
      }
      throw err;
    }
  };
  const client = createPublicClient({
    chain: o.chain,
    transport: custom(
      { request: ({ method, params }: { method: string; params?: unknown }) => reads.call(method, Array.isArray(params) ? params : params === undefined ? [] : [params], fast) },
      { retryCount: 0, name: "sagitta prover" },
    ),
  });
  const rc = client as unknown as ReadClient;
  const d = { multicall3: INFRA.multicall3 as Address };
  const rpc = { call: <T>(method: string, params: readonly unknown[]) => o.rpc.call<T>(method, params, fast) };
  // headers and eth_getProof are hedged to a second upstream: a stalled primary costs hedgeMs, not a timeout
  const hedged = <T>(method: string, params: readonly unknown[]) =>
    reads.hedged ? reads.hedged<T>(method, params, { ...fast, hedgeMs: o.hedgeMs ?? 300 }) : reads.call<T>(method, params, fast);
  const deepName = o.deepUpstream && reads.has?.(o.deepUpstream) ? o.deepUpstream : null;
  const block = async (n: number): Promise<RpcBlock> => {
    const cached = o.times.header(n);
    if (cached) return cached;
    const b = await hedged<RpcBlock | null>("eth_getBlockByNumber", [toQuantity(n), false]);
    if (!b) throw new Error(`block ${n} is not served yet`);
    o.times.keep(b);
    return b;
  };
  const head = async () => {
    const h = await hedged<RpcBlock | null>("eth_getBlockByNumber", ["latest", false]);
    if (!h) throw new Error("the node has no head block");
    return h;
  };
  const ts = (b: RpcBlock) => Number(BigInt(b.timestamp as string));

  const readingCall = (oracle: Address, tau: number) => read(oracle, v4PoolOracleAbi, "readingAt", [tau]);
  const asReading = (v: unknown): ReadingAt => {
    const [status, , sqrtPriceX96, poster] = v as readonly [number, number, bigint, Address];
    return { status: Number(status), sqrtPriceX96: BigInt(sqrtPriceX96), poster: toAddress(poster) };
  };

  return {
    async configs(markets) {
      const out = await readAllSettled(rc, markets.map((m) => read(m, marketAbi, "config")), {}, d);
      const map = new Map<Address, V4Config>();
      out.forEach((r, i) => {
        if (!r.ok) return;
        const c = r.value as { kind: number; source: Address; proofFee: bigint; coin: Address; quote: Address };
        map.set(markets[i]!, { oracle: toAddress(c.source), proofFee: BigInt(c.proofFee), kind: Number(c.kind), coin: toAddress(c.coin), quote: toAddress(c.quote) });
      });
      return map;
    },
    async snapshot(markets, readings, roots = []) {
      const calls = [
        read(d.multicall3, MULTICALL_VIEWS, "getCurrentBlockTimestamp"),
        read(ARBITRUM.arbSys as Address, ARBSYS, "arbBlockNumber"),
        ...markets.flatMap((m) => [read(m, marketAbi, "state"), read(m, marketAbi, "freezeDue")]),
        ...readings.map((r) => readingCall(r.oracle, r.tau)),
        ...roots.map((t) => read(o.stateRoots, v4StateRootsAbi, "rootAt", [t])),
      ];
      const out = await readAllSettled(rc, calls, {}, d);
      if (!out[0]!.ok) throw new Error("the block timestamp could not be read");
      const clock: ChainClock = { ts: Number(out[0]!.value as bigint), block: out[1]!.ok ? Number(out[1]!.value as bigint) : null };
      if (clock.block !== null) o.times.note(clock.block, clock.ts);
      const states = new Map<Address, V4State>();
      markets.forEach((m, i) => {
        const s = out[2 + 2 * i]!;
        const f = out[3 + 2 * i]!;
        if (!s.ok || !f.ok) return;
        const v = s.value as Record<string, unknown>;
        states.set(m, {
          status: Number(v.status),
          head: BigInt(v.head as bigint),
          tail: BigInt(v.tail as bigint),
          lastTime: Number(v.lastTime),
          runStart: Number(v.cursor),
          lastLossAt: Number(v.lastLossAt ?? 0),
          retireTime: Number(v.retireTime),
          freezeDue: Boolean(f.value),
          pots: [BigInt(v.upPot as bigint), BigInt(v.downPot as bigint)],
          supply: [BigInt(v.upSupply as bigint), BigInt(v.downSupply as bigint)],
        });
      });
      const rs = new Map<string, ReadingAt>();
      const base = 2 + 2 * markets.length;
      readings.forEach((r, i) => {
        const x = out[base + i]!;
        if (x.ok) rs.set(`${r.oracle}:${r.tau}`, asReading(x.value));
      });
      const stored = new Map<number, boolean>();
      roots.forEach((t, i) => {
        const x = out[base + readings.length + i]!;
        if (x.ok) stored.set(t, BigInt(x.value as Hex) !== 0n);
      });
      return { clock, states, readings: rs, roots: stored };
    },
    async tickets(market, fromId, max) {
      const [first, entries] = (await client.readContract({ address: market, abi: marketAbi, functionName: "tickets", args: [fromId, BigInt(max)] })) as readonly [bigint, readonly Record<string, unknown>[]];
      return entries.map((t, i) => ({
        id: first + BigInt(i),
        commitTime: Number(t.commitTime),
        kind: Number(t.kind),
        side: Number(t.side),
        amount: BigInt(t.amount as bigint),
        recipient: toAddress(t.recipient),
        refundTo: toAddress(t.refundTo),
        feePaid: Boolean(t.feePaid),
      }));
    },
    async poolKey(oracle) {
      return (await client.readContract({ address: oracle, abi: v4PoolOracleAbi, functionName: "key" })) as PoolKey;
    },
    async rootStored(tau) {
      const r = (await client.readContract({ address: o.stateRoots, abi: v4StateRootsAbi, functionName: "rootAt", args: [tau] })) as Hex;
      return BigInt(r) !== 0n;
    },
    async proof(key, tau, po = {}) {
      const { b, next } = await pairFor(o.times, block, head, tau, o.maxBack);
      // eth_getProof: hedged across the public upstreams while they serve the block's state; past their reach (deep),
      // from the deep archive alone, at its own low rate
      // from tau + 8 (deep) the public RPCs are still asked first; only when they all fail is the deep archive asked, once
      // (its limiter never waits long, and a resting deep archive fails at once)
      const proofRpc = {
        call: <T>(method: string, params: readonly unknown[]): Promise<T> =>
          withDeepFallback(
            () => hedged<T>(method, params),
            po.deep && deepName ? () => reads.call<T>(method, params, { ...opts, only: deepName, timeoutMs: 4_000, primaryTries: 1, maxWaitMs: 500 }) : null,
          ),
      };
      try {
        return await proveSlot0(proofRpc, key, tau, b, next, o.headers, o.poolManager ?? (UNISWAP.v4.poolManager as Address));
      } catch (err) {
        // a header from an orphaned block fails the local checks: read the pair again next time
        if (/hash|parent|child|root/i.test(err instanceof Error ? err.message : String(err))) o.times.forgetHeaders();
        throw err;
      }
    },
    async estimateGas(from, tx) {
      return BigInt(await rpc.call<string>("eth_estimateGas", [{ from, to: tx.to, data: tx.data, value: `0x${tx.value.toString(16)}` }]));
    },
    async vault(burnVault, account) {
      const fns = ["token", "priceSource", "burner", "maxSpend", "maxSpendCeiling", "previewSpend", "lastBurnAt", "nextBurnWindow"] as const;
      const out = await readAllSettled(
        rc,
        [
          ...fns.map((f) => read(burnVault, burnVaultAbi, f)),
          read(d.multicall3, MULTICALL_VIEWS, "getEthBalance", [burnVault]),
          read(burnVault, burnVaultAbi, "gridFee"),
          read(burnVault, burnVaultAbi, "totalOwed"),
          ...(account ? [read(burnVault, burnVaultAbi, "owed", [account])] : []),
        ],
        {},
        d,
      );
      const v = (i: number) => (out[i]!.ok ? out[i]!.value : null);
      const vault: VaultState = {
        token: toAddress(v(0) ?? "0x0000000000000000000000000000000000000000"),
        priceSource: toAddress(v(1) ?? "0x0000000000000000000000000000000000000000"),
        burner: toAddress(v(2) ?? "0x0000000000000000000000000000000000000000"),
        maxSpend: BigInt((v(3) as bigint | null) ?? 0n),
        ceiling: BigInt((v(4) as bigint | null) ?? 0n),
        previewSpend: BigInt((v(5) as bigint | null) ?? 0n),
        lastBurnAt: Number((v(6) as number | bigint | null) ?? 0),
        nextBurnWindow: Number((v(7) as bigint | null) ?? 0n),
        balance: BigInt((v(8) as bigint | null) ?? 0n),
        gridFee: BigInt((v(9) as bigint | null) ?? 0n),
        totalOwed: BigInt((v(10) as bigint | null) ?? 0n),
        owed: account ? BigInt((v(11) as bigint | null) ?? 0n) : 0n,
      };
      let oracle: Address | null = null;
      if (BigInt(vault.priceSource) !== 0n) {
        try {
          oracle = toAddress(await client.readContract({ address: vault.priceSource, abi: v4BurnPriceAbi, functionName: "oracle" }));
        } catch {
          oracle = null;
        }
      }
      return { vault, oracle };
    },
    async readingsOf(oracle, taus) {
      const out = await readAllSettled(rc, taus.map((t) => readingCall(oracle, t)), {}, d);
      const map = new Map<number, ReadingAt>();
      out.forEach((r, i) => {
        if (r.ok) map.set(taus[i]!, asReading(r.value));
      });
      return map;
    },
    async clock() {
      const b = await rpc.call<RpcBlock | null>("eth_getBlockByNumber", ["latest", false]);
      if (!b) throw new Error("the node has no head block");
      o.times.keep(b);
      return { block: quantity(b.number) ?? null, ts: ts(b) };
    },
    async txCost(hash) {
      const r = await rpc.call<{ gasUsed?: string; effectiveGasPrice?: string } | null>("eth_getTransactionReceipt", [hash]);
      return r?.gasUsed && r.effectiveGasPrice ? BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) : null;
    },
    async gasPrice() {
      return BigInt(await rpc.call<string>("eth_gasPrice", []));
    },
    async factoryNonceAt(factory) {
      // N and the nonce at N from one upstream, so N is a block that upstream has
      return onOneUpstream(async (only) => {
        const { result, via } = await o.rpc.callWithMeta<string>("eth_blockNumber", [], only ? { ...fast, only } : fast);
        const block = quantity(result);
        if (block === null) throw new Error("eth_blockNumber returned no block number");
        const n = quantity(await o.rpc.call<string>("eth_getTransactionCount", [factory, toQuantity(block)], { ...fast, only: via }));
        if (n === null) throw new Error("eth_getTransactionCount returned no count");
        return { value: n, block };
      });
    },
    async marketsCreated(factory, from, to) {
      if (to < from) return [];
      const logs = await o.rpc.getLogs({ fromBlock: Math.max(0, from), toBlock: to, address: factory, topics: [MARKET_CREATED_TOPIC] }, { ...fast, timeoutMs: 3_000 });
      return logs.filter((l) => !l.removed && l.topics[1]).map((l) => `0x${l.topics[1]!.slice(26)}`.toLowerCase() as Address);
    },
    async committed(from) {
      // the head and the logs up to it from one upstream, as factoryNonceAt
      return onOneUpstream(async (only) => {
        const { result, via } = await o.rpc.callWithMeta<string>("eth_blockNumber", [], only ? { ...fast, only } : fast);
        const block = quantity(result);
        if (block === null) throw new Error("eth_blockNumber returned no block number");
        if (from === null || from > block) return { block, markets: [] };
        const lo = Math.max(from, block - COMMIT_SCAN_BLOCKS + 1);
        // every market's Committed (no address filter): a handful of logs a second, whatever the number of markets
        const logs = await o.rpc.getLogs({ fromBlock: lo, toBlock: block, topics: [COMMITTED_TOPIC] }, { ...fast, only: via, timeoutMs: 3_000 });
        return { block, markets: [...new Set(logs.filter((l) => !l.removed).map((l) => l.address.toLowerCase() as Address))] };
      });
    },
    async blockNumber() {
      const h = quantity(await rpc.call<string>("eth_blockNumber", []));
      if (h === null) throw new Error("eth_blockNumber returned no block number");
      return h;
    },
    async readContract<T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) {
      const data = encodeFunctionData({ abi, functionName, args } as never);
      const raw = await rpc.call<Hex>("eth_call", [{ to: address, data }, "latest"]);
      return decodeFunctionResult({ abi, functionName, data: raw } as never) as T;
    },
  };
}

/** The Registry's views the watches read. */
export const REGISTRY_VIEWS = registryAbi;
