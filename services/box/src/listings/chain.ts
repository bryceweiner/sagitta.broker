// Everything the automatic listings read from Elysium, behind one interface, so the chores run unchanged on a fake in
// the tests (test/listings.test.ts). Live: viem over the box's RPC routing, Multicall3 for the views (allowFailure: a
// view that reverts reads as missing, never as a value), eth_call for simulations. A read that fails (no upstream
// answered, a timeout) throws: only the chain's own answer reads as missing, and only a revert fails a simulation.
//
// A relayed feed is read as feed identity takes it (@sagitta/config/feed-identity): its code, owner(), source(),
// decimals() and description(), and the SignerSet's predictFeed for the listed entry its source names, with that entry's
// decimals and description. The governance alerts read a scheduled setFeed's feed the same way (readRelayedFeed).

import { entryOfSource, type RelayedEntry, type RelayedFeedReading } from "@sagitta/config/feed-identity";
import { feedId as feedIdOf, marketAbi, marketFactoryAbi, registryAbi, relayedFeedAbi, roundNumberOf, signerSetAbi, timelockAbi } from "@sagitta/sdk";
import { createPublicClient, custom, decodeFunctionResult, encodeFunctionData, getAddress, type Address, type Chain, type Hex } from "viem";
import { RpcError } from "../rpc/errors";
import type { BoundRpc } from "../rpc/logs";
import { quantity, toQuantity } from "../util";

export { feedIdOf };

export interface RegistryFeed {
  readonly proxy: Address;
  readonly listable: boolean;
  readonly symbol: Hex;
  /** IMarket.FeedClass: 0 Crypto, 1 Equity24x5. */
  readonly feedClass: number;
}

export type Simulation = { ok: true } | { ok: false; error: string };

/** A relayed feed as the listings read it: feed identity's reading and its newest round (null before the first). */
export interface FeedFacts extends RelayedFeedReading {
  readonly latest: { readonly round: bigint; readonly answer: bigint; readonly observedAt: number } | null;
}

export interface ListingChain {
  /** The chain head (block number) and its timestamp. */
  head(): Promise<{ block: number; time: number }>;
  /** Registry.feed(feedId) for each id: proxy 0 when there is no entry. */
  registryFeeds(ids: readonly Hex[]): Promise<Map<Hex, RegistryFeed>>;
  minDelay(): Promise<bigint>;
  /** TimelockController.getTimestamp(id): 0 unset, 1 done, else the time it is ready from. */
  opTimestamps(ids: readonly Hex[]): Promise<Map<Hex, bigint>>;
  listingNonce(feedId: Hex): Promise<bigint>;
  seedWei(): Promise<bigint>;
  /** SignerSet.predictFeed(source, decimals, description) of each entry: where its feed is, or will be once deployed. */
  predict(entries: readonly RelayedEntry[]): Promise<Address[]>;
  /** A feed as feed identity reads it, and its newest round. */
  feed(feed: Address): Promise<FeedFacts>;
  /** Each market's kind (IMarket.MarketKind), the source it reads (a Feed market's feed) and its status, at one block. */
  markets(markets: readonly Address[]): Promise<{ readonly market: Address; readonly kind: number; readonly feed: Address; readonly status: number }[]>;
  /** An eth_call: ok, or the chain's revert (`error`); a call that did not read throws. */
  simulate(from: Address, to: Address, data: Hex, value?: bigint): Promise<Simulation>;
  estimateGas(from: Address, to: Address, data: Hex, value?: bigint): Promise<bigint>;
}

export interface LiveListingChainOptions {
  rpc: BoundRpc;
  chain: Chain;
  registry: Address;
  timelock: Address;
  factory: Address;
  signerSet: Address;
  multicall3: Address;
  signal?: AbortSignal;
}

const ZERO = "0x0000000000000000000000000000000000000000";

/** SignerSet.deployFeed(source, decimals, description) for an entry: anyone may send it, and a second send is a no-op. */
export function deployFeedCall(e: Pick<RelayedEntry, "source" | "decimals" | "description">): Hex {
  return encodeFunctionData({ abi: signerSetAbi, functionName: "deployFeed", args: [e.source, e.decimals, e.description] });
}

/** Gas for a feed's deployment (RelayedFeed's creation through the SignerSet, with headroom). */
export const DEPLOY_FEED_GAS = 1_500_000n;

/**
 * One eth_call's return data, or null when the chain answered with an error (a revert: the view is not there). A read
 * that failed (no upstream answered, a timeout, the run's abort) is thrown, never taken for the chain's answer.
 */
async function callOrRevert(rpc: Pick<BoundRpc, "call">, to: Address, data: Hex, opts: { signal?: AbortSignal }): Promise<Hex | null> {
  try {
    return await rpc.call<Hex>("eth_call", [{ to, data }, "latest"], opts);
  } catch (err) {
    if (err instanceof RpcError) return null;
    throw err;
  }
}

/**
 * A relayed feed as feed identity reads it, over plain eth_calls: its code, owner(), source(), decimals(),
 * description(), and `signerSet`'s predictFeed for the listed entry its source names (with that entry's values). A view
 * that reverts or does not decode reads as null; a read that fails (UpstreamsFailed, a timeout, the run's abort) throws,
 * so a caller asks again instead of taking a feed that did not read for one that is not the signer set's own (the
 * governance alerts' "cancel it", a listing's "do NOT sign", a candidate held to the next poll).
 */
export async function readRelayedFeed(rpc: Pick<BoundRpc, "call">, feed: Address, signerSet: Address, signal?: AbortSignal): Promise<RelayedFeedReading> {
  const opts = signal ? { signal } : {};
  const code = await rpc.call<Hex>("eth_getCode", [feed, "latest"], opts);
  const hasCode = typeof code === "string" && code.length > 2;
  const view = async <T>(to: Address, functionName: "owner" | "source" | "decimals" | "description", abi: typeof relayedFeedAbi = relayedFeedAbi): Promise<T | null> => {
    const data = await callOrRevert(rpc, to, encodeFunctionData({ abi, functionName }), opts);
    if (data === null) return null;
    try {
      return decodeFunctionResult({ abi, functionName, data }) as T;
    } catch {
      return null; // a reply that does not decode: not this view
    }
  };
  if (!hasCode) return { code: false, owner: null, source: null, decimals: null, description: null, predicted: null };
  const [owner, source, decimals, description] = [await view<Address>(feed, "owner"), await view<Hex>(feed, "source"), await view<number>(feed, "decimals"), await view<string>(feed, "description")];
  const entry = source ? entryOfSource(source) : null;
  let predicted: string | null = null;
  if (entry) {
    const data = await callOrRevert(rpc, signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "predictFeed", args: [entry.source, entry.decimals, entry.description] }), opts);
    try {
      predicted = data === null ? null : getAddress(decodeFunctionResult({ abi: signerSetAbi, functionName: "predictFeed", data }));
    } catch {
      predicted = null;
    }
  }
  return { code: true, owner: owner ? getAddress(owner) : null, source, decimals: decimals === null ? null : Number(decimals), description, predicted };
}

/** The ListingChain on the live chain (or a local node), through the box's RPC routing. */
export function liveListingChain(o: LiveListingChainOptions): ListingChain {
  const opts = o.signal ? { signal: o.signal } : {};
  const client = createPublicClient({
    chain: o.chain,
    transport: custom(
      { request: ({ method, params }: { method: string; params?: unknown }) => o.rpc.call(method, Array.isArray(params) ? params : params === undefined ? [] : [params], opts) },
      { retryCount: 0, name: "sagitta listings" },
    ),
  });
  // allowFailure: each result is { status, result }; anything but success reads as null
  const many = async (contracts: readonly { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }[]) =>
    // biome-ignore lint: viem's multicall typing is per-call; the callers cast each result
    (await client.multicall({ contracts: contracts as never, allowFailure: true, multicallAddress: o.multicall3 })) as { status: "success" | "failure"; result?: unknown }[];
  const val = <T>(r: { status: string; result?: unknown } | undefined): T | null => (r && r.status === "success" ? (r.result as T) : null);
  const call = (from: Address, to: Address, data: Hex, value?: bigint) => ({ from, to, data, ...(value ? { value: toQuantity(value) } : {}) });

  return {
    async head() {
      const b = await o.rpc.call<{ number: Hex; timestamp: Hex } | null>("eth_getBlockByNumber", ["latest", false], opts);
      const block = quantity(b?.number);
      const time = quantity(b?.timestamp);
      if (block === null || time === null) throw new Error("eth_getBlockByNumber(latest) returned no block");
      return { block, time };
    },
    async registryFeeds(ids) {
      const out = new Map<Hex, RegistryFeed>();
      if (!ids.length) return out;
      const res = await many(ids.map((id) => ({ address: o.registry, abi: registryAbi, functionName: "feed", args: [id] })));
      ids.forEach((id, i) => {
        const f = val<{ proxy: Address; listable: boolean; symbol: Hex; feedClass: number }>(res[i]);
        out.set(id, f ? { proxy: getAddress(f.proxy), listable: f.listable, symbol: f.symbol, feedClass: Number(f.feedClass) } : { proxy: ZERO, listable: false, symbol: "0x", feedClass: 0 });
      });
      return out;
    },
    async minDelay() {
      return client.readContract({ address: o.timelock, abi: timelockAbi, functionName: "getMinDelay" });
    },
    async opTimestamps(ids) {
      const out = new Map<Hex, bigint>();
      if (!ids.length) return out;
      const res = await many(ids.map((id) => ({ address: o.timelock, abi: timelockAbi, functionName: "getTimestamp", args: [id] })));
      ids.forEach((id, i) => {
        const t = val<bigint>(res[i]);
        if (t === null) throw new Error(`timelock getTimestamp(${id}) failed`);
        out.set(id, t);
      });
      return out;
    },
    async listingNonce(feedId) {
      return BigInt(await client.readContract({ address: o.registry, abi: registryAbi, functionName: "listingNonce", args: [feedId] }));
    },
    async seedWei() {
      return client.readContract({ address: o.factory, abi: marketFactoryAbi, functionName: "seedWei" });
    },
    async predict(entries) {
      if (!entries.length) return [];
      const res = await many(entries.map((e) => ({ address: o.signerSet, abi: signerSetAbi, functionName: "predictFeed", args: [e.source, e.decimals, e.description] })));
      return entries.map((e, i) => {
        const a = val<Address>(res[i]);
        if (!a) throw new Error(`SignerSet.predictFeed did not read for ${e.symbol}`);
        return getAddress(a);
      });
    },
    async feed(feed) {
      const r = await readRelayedFeed(o.rpc, feed, o.signerSet, o.signal);
      if (!r.code) return { ...r, latest: null };
      const latest = val<readonly [bigint, bigint, bigint, bigint, bigint]>((await many([{ address: feed, abi: relayedFeedAbi, functionName: "latestRoundData" }]))[0]);
      const n = latest ? roundNumberOf(latest[0]) : 0n;
      return { ...r, latest: latest && n > 0n ? { round: n, answer: latest[1], observedAt: Number(latest[2]) } : null };
    },
    async markets(markets) {
      if (!markets.length) return [];
      const res = await many(markets.flatMap((m) => [{ address: m, abi: marketAbi, functionName: "config" }, { address: m, abi: marketAbi, functionName: "status" }]));
      return markets.flatMap((m, i) => {
        const cfg = val<{ kind: number; source: Address }>(res[2 * i]);
        const status = val<number>(res[2 * i + 1]);
        return cfg && status !== null ? [{ market: getAddress(m), kind: Number(cfg.kind), feed: getAddress(cfg.source), status: Number(status) }] : [];
      });
    },
    async simulate(from, to, data, value) {
      try {
        await o.rpc.call("eth_call", [call(from, to, data, value), "latest"], opts);
        return { ok: true };
      } catch (err) {
        // only the chain's own answer (a revert: RpcError) fails the simulation; a read that failed (no upstream
        // answered, a timeout, the run's abort) is thrown, so the caller asks again instead of paging "do NOT sign" or
        // "CANCEL" over a listing that may be sound (E5 fix round 5, as readRelayedFeed since E5 fix round 3)
        if (!(err instanceof RpcError)) throw err;
        return { ok: false, error: err.message.split("\n")[0]!.slice(0, 200) };
      }
    },
    async estimateGas(from, to, data, value) {
      return BigInt(await o.rpc.call<string>("eth_estimateGas", [call(from, to, data, value)], opts));
    },
  };
}
