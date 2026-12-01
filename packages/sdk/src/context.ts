// What the chain-facing modules (views, quote, payee, tx) share: the deployment a caller passes in, the read client,
// and batched reads through Multicall3.
//
// The SDK names no address of its own. Every address comes from the caller, normally a record of @sagitta/config's
// deployments (`Deployment` there is a superset of `SagittaDeployment` here), so a production build carries only the
// records its own code imports. Platform-free: viem only.

import type { Abi, Address, Chain, ContractFunctionArgs, ContractFunctionName, ContractFunctionReturnType, PublicClient } from "viem";

export type { Address, Hex } from "viem";

/** The Sagitta contracts on one chain. @sagitta/config's `Deployment` satisfies it. */
export interface SagittaDeployment {
  readonly chainId: number;
  readonly weth: Address;
  readonly core: {
    readonly timelock: Address;
    readonly burnVault: Address;
    readonly registry: Address;
    readonly marketImpl: Address;
    /**
     * The Market implementation's four facets, in the router's order, when the record names them (the Market split:
     * `marketImpl` is a router over them). The payee guard refuses each, as Market._badAccount does.
     */
    readonly marketFacets?: readonly Address[];
    readonly factory: Address;
    readonly sideImpl: Address;
  };
  /**
   * Multicall3 on this chain (@sagitta/config's INFRA.multicall3). Reads batch through it, and the payee guard refuses
   * it, as Market._badAccount does. Optional: without it, reads go one call each (or through the client's own
   * `batch.multicall`) and the guard leaves it to the Market.
   */
  readonly multicall3?: Address;
  /**
   * Version 2, when the deployment has it: the V4MarketFactory that lists coins on their Uniswap v4 pools and its
   * side-token implementation (@sagitta/config's `v4`). Absent: no v4 listing is built or verified.
   */
  readonly v4?: { readonly factory: Address; readonly sideImpl: Address };
  /**
   * Elysium's relay, when the record names it (`elysiumSagittaDeployment`): the SignerSet, which deploys and owns every
   * relayed feed, and the relayed feeds the record lists (the HYPE/USD display feed and the launch feeds). None of them
   * has a receive(), so the payee guard refuses each, and verifyPayees also refuses any address whose owner() is the
   * SignerSet (a feed listed after the record was written).
   */
  readonly relay?: { readonly signerSet: Address; readonly feeds: readonly Address[] };
  /**
   * Elysium's burn contracts, when the record names them (`elysiumSagittaDeployment`): V4StateRoots, the burn's proven
   * pool prices, and the modules the BurnVault's launch setup set (the house pool's V4PoolOracle, V4BurnPrice and
   * V4Burner, the record's burn block). None has a receive(), so the payee guard refuses each. A module the timelock
   * names later is not in the record; a payment to it would be the payer's own loss, as to any other contract.
   */
  readonly burn?: { readonly stateRoots: Address | null; readonly oracle: Address | null; readonly priceSource: Address | null; readonly burner: Address | null };
}

/**
 * The structural part of @sagitta/config's ElysiumDeployment this module reads (kept structural so a caller's own copy
 * of the record type fits).
 */
export interface ElysiumRecordLike {
  readonly chainId: number;
  readonly weth: Address;
  readonly core: {
    readonly timelock: Address;
    readonly burnVault: Address;
    readonly registry: Address;
    readonly signerSet: Address;
    readonly marketImpl: Address;
    readonly marketFacets: readonly Address[];
    readonly factory: Address;
    readonly sideImpl: Address;
    readonly hypeUsd: Address;
    /** V4StateRoots on Montra's PoolManager, or null on a deploy without one (testnet staging). */
    readonly v4StateRoots?: Address | null;
  };
  readonly feeds: readonly { readonly feed: Address }[];
  /** The burn the vault's launch setup started (the record's burn block), or null with no house token. */
  readonly burn?: { readonly oracle: Address; readonly priceSource: Address; readonly burner: Address } | null;
}

/**
 * Elysium's deployment record (@sagitta/config's mainnet or testnet record, shared decision 2) as the SDK takes it: the
 * core with the Market's four facets, the relay (the SignerSet and every relayed feed it lists) and the burn's
 * contracts (V4StateRoots and the burn block's modules), so the payee guard refuses each; no `v4`, since Elysium deploys
 * no V4MarketFactory. Multicall3 when given.
 */
export function elysiumSagittaDeployment(e: ElysiumRecordLike, multicall3?: Address): SagittaDeployment {
  const c = e.core;
  const b = e.burn ?? null;
  const stateRoots = c.v4StateRoots ?? null;
  return {
    chainId: e.chainId,
    weth: e.weth,
    core: { timelock: c.timelock, burnVault: c.burnVault, registry: c.registry, marketImpl: c.marketImpl, marketFacets: [...c.marketFacets], factory: c.factory, sideImpl: c.sideImpl },
    ...(multicall3 ? { multicall3 } : {}),
    relay: { signerSet: c.signerSet, feeds: [c.hypeUsd, ...e.feeds.map((f) => f.feed)] },
    ...(stateRoots || b ? { burn: { stateRoots, oracle: b?.oracle ?? null, priceSource: b?.priceSource ?? null, burner: b?.burner ?? null } } : {}),
  };
}

/** The part of a viem PublicClient the reads use (`getBlockNumber` pins a read that takes more than one call). */
export type ReadClient = Pick<PublicClient, "readContract" | "multicall" | "getBlockNumber"> & { readonly chain?: Chain | undefined };

export interface ReadOptions {
  /** Read at this block (default: latest). */
  readonly blockNumber?: bigint;
  /** Multicall3's address; default: the deployment's, then the client chain's `contracts.multicall3`. */
  readonly multicall3?: Address;
}

/** One typed read, for `readAll`. `R` is its decoded return type. */
export interface Read<R = unknown> {
  readonly address: Address;
  readonly abi: Abi;
  readonly functionName: string;
  readonly args?: readonly unknown[];
  /** Type only: never set. */
  readonly _returns?: R;
}

type ViewName<abi extends Abi> = ContractFunctionName<abi, "view" | "pure">;

/** A typed read of a view of `abi`. */
export function read<
  const abi extends Abi,
  const fn extends ViewName<abi>,
  const args extends ContractFunctionArgs<abi, "view" | "pure", fn>,
>(address: Address, abi: abi, functionName: fn, args?: args): Read<ContractFunctionReturnType<abi, "view" | "pure", fn, args>> {
  return args === undefined ? { address, abi, functionName } : { address, abi, functionName, args: args as readonly unknown[] };
}

export type Results<C extends readonly Read[]> = { -readonly [K in keyof C]: C[K] extends Read<infer R> ? R : never };

export type Settled<R> = { readonly ok: true; readonly value: R } | { readonly ok: false; readonly error: unknown };
type SettledResults<C extends readonly Read[]> = { -readonly [K in keyof C]: C[K] extends Read<infer R> ? Settled<R> : never };

/** Multicall3's address for these reads, or undefined. */
export function multicallAddress(client: ReadClient, o: ReadOptions = {}, d?: Pick<SagittaDeployment, "multicall3">): Address | undefined {
  return o.multicall3 ?? d?.multicall3 ?? client.chain?.contracts?.multicall3?.address;
}

/**
 * The most reads one Multicall3 call carries. A larger set splits into calls of this size, all at one pinned block.
 * viem's own chunking (1,024 bytes of calldata) is off: it would read the parts at whatever block each one lands on.
 */
export const BATCH_LIMIT = 128;

/**
 * `o` with its block pinned: the caller's, else the latest block, read once. Every call of a read that takes more than
 * one then sees the same state (a market's epoch and supply around a roll, a ticket executed between two batches).
 */
export async function pinned(client: ReadClient, o: ReadOptions = {}): Promise<ReadOptions> {
  return o.blockNumber !== undefined ? o : { ...o, blockNumber: await client.getBlockNumber({ cacheTime: 0 }) };
}

function single(client: ReadClient, c: Read, o: ReadOptions): Promise<unknown> {
  // The ABI is generic here: each Read was typed when it was built.
  return (client.readContract as (p: unknown) => Promise<unknown>)({
    address: c.address,
    abi: c.abi,
    functionName: c.functionName,
    args: c.args,
    blockNumber: o.blockNumber,
  });
}

type MulticallItem = { status: "success" | "failure"; result?: unknown; error?: unknown };

/** The reads through Multicall3 at `at`: one aggregate3 per BATCH_LIMIT reads, at one block. */
async function multicall(client: ReadClient, calls: readonly Read[], o: ReadOptions, at: Address, allowFailure: boolean): Promise<unknown[]> {
  const parts: Read[][] = [];
  for (let i = 0; i < calls.length; i += BATCH_LIMIT) parts.push(calls.slice(i, i + BATCH_LIMIT));
  const opts = parts.length > 1 ? await pinned(client, o) : o;
  const out = await Promise.all(
    parts.map((part) =>
      (client.multicall as (p: unknown) => Promise<unknown[]>)({
        contracts: part.map((c) => ({ address: c.address, abi: c.abi, functionName: c.functionName, args: c.args })),
        allowFailure,
        multicallAddress: at,
        blockNumber: opts.blockNumber,
        batchSize: 0,
      }),
    ),
  );
  return out.flat();
}

/**
 * Every read, in order, at one block: in one Multicall3 call when an address is known (up to BATCH_LIMIT reads; any
 * revert fails the whole batch), else one call each at a pinned block. Throws on the first failure.
 */
export async function readAll<const C extends readonly Read[]>(client: ReadClient, calls: C, o: ReadOptions = {}, d?: Pick<SagittaDeployment, "multicall3">): Promise<Results<C>> {
  if (calls.length === 0) return [] as Results<C>;
  const at = multicallAddress(client, o, d);
  if (at && calls.length > 1) return (await multicall(client, calls, o, at, false)) as Results<C>;
  const opts = calls.length > 1 ? await pinned(client, o) : o;
  return (await Promise.all(calls.map((c) => single(client, c, opts)))) as Results<C>;
}

/**
 * Like `readAll`, but each read settles on its own: a revert, an undecodable reply or a failed call is `{ ok: false }`
 * with viem's error, which says which (payee.ts tells a revert from a transport failure).
 */
export async function readAllSettled<const C extends readonly Read[]>(
  client: ReadClient,
  calls: C,
  o: ReadOptions = {},
  d?: Pick<SagittaDeployment, "multicall3">,
): Promise<SettledResults<C>> {
  if (calls.length === 0) return [] as SettledResults<C>;
  const at = multicallAddress(client, o, d);
  if (at) {
    const out = (await multicall(client, calls, o, at, true)) as MulticallItem[];
    return out.map((r) => (r.status === "success" ? { ok: true, value: r.result } : { ok: false, error: r.error })) as SettledResults<C>;
  }
  const opts = calls.length > 1 ? await pinned(client, o) : o;
  const out = await Promise.allSettled(calls.map((c) => single(client, c, opts)));
  return out.map((r) => (r.status === "fulfilled" ? { ok: true, value: r.value } : { ok: false, error: r.reason })) as SettledResults<C>;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** A 20-byte hex address, any case. */
export function isAddressLike(a: unknown): a is Address {
  return typeof a === "string" && ADDRESS.test(a);
}

/** The address, lowercase, or a TypeError naming `what`. */
export function lower(a: string, what = "address"): Address {
  if (!isAddressLike(a)) throw new TypeError(`${what} is not a 20-byte address: ${String(a)}`);
  return a.toLowerCase() as Address;
}

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
