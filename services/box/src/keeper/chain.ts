// Everything the market chores read from the chain, behind one interface, so the chores run unchanged on a fake chain
// in the tests. A Sagitta market answers its own views, so this is @sagitta/sdk's typed reads (readWork, readMarkets, readTickets, readOwed),
// its simulateTx (eth_call) and the factory's MarketCreated logs, all through the box's RPC routing at keeper priority.
// New: credits(), the owed(account) a call adds, read in one eth_call of Multicall3's aggregate3 around the call (a v4
// execute credits its poster's proof fees besides its bounty), and txCost(), a receipt's cost.
// Dropped with Solana: the TWAP ring arithmetic (twapNow, sampledTwapNow) and the venue ticks: a market's needsWork()
// says what is due, and an eth_call of the call itself says what it would pay.

import {
  marketAbi,
  type MarketView,
  type PendingTicket,
  type SagittaDeployment,
  type Simulated,
  type UnsignedTx,
  type Work,
  marketFactoryAbi,
  read,
  readAll,
  readMarkets,
  readOwed,
  readTickets,
  readWork,
  simulateTx,
} from "@sagitta/sdk";
import { type Chain, createPublicClient, custom, decodeFunctionResult, encodeFunctionData, type Hex, parseAbi, toEventSelector } from "viem";
import type { BoundRpc } from "../rpc/logs";
import { quantity, toQuantity } from "../util";
import type { Address } from "./loop";

/** MarketFactory's MarketCreated(market indexed, listingKey indexed, source indexed, created). */
export const MARKET_CREATED_TOPIC = toEventSelector(marketFactoryAbi.find((x) => x.type === "event" && x.name === "MarketCreated")!);

/** What a chore needs to know of a market with work, beside needsWork(). */
export type MarketFacts = Pick<MarketView, "address" | "kind" | "status" | "head" | "tail" | "navE36" | "accruedBurn">;

/** A market's pending ticket, as much as the chores use. */
export type TicketFacts = Pick<PendingTicket, "id" | "kind" | "side" | "amount" | "commitTime" | "maturity">;

/** A head, and the upstream that served it (null: the chain cannot say), so a scan reads its logs from that one. */
export interface ScanHead {
  block: number;
  upstream: string | null;
}

export interface KeeperChain {
  /** The chain head (eth_blockNumber), with the upstream that answered. */
  head(): Promise<ScanHead>;
  /** The markets the deployment's factory created in [from, to], in log order; from `upstream` alone when given. */
  marketsCreated(from: number, to: number, upstream?: string | null): Promise<Address[]>;
  /**
   * Whether `upstream` (any, when null) serves block `n` (eth_getBlockByNumber is not null). A Nitro node answers
   * eth_getLogs past its own head with the logs it has and no error, so a scan checks this before its cursor moves.
   */
  hasBlock(n: number, upstream?: string | null): Promise<boolean>;
  /** factory.isMarket of each address, in order. */
  isMarket(markets: readonly Address[]): Promise<boolean[]>;
  /** needsWork() of every market, at one block. */
  work(markets: readonly Address[]): Promise<Map<Address, Work>>;
  /** The views of a few markets, at one block. */
  facts(markets: readonly Address[]): Promise<Map<Address, MarketFacts>>;
  /** Up to `max` pending tickets from the head. */
  tickets(market: Address, max: number): Promise<TicketFacts[]>;
  /** owed(account) on each market. */
  owed(markets: readonly Address[], account: Address): Promise<Map<Address, bigint>>;
  /** eth_call of the transaction from `from`: what it returns, or why it reverts. */
  simulate(from: Address, tx: UnsignedTx): Promise<Simulated>;
  /**
   * What the transaction (a call to `market`) adds to owed(account) there: owed after less owed before, in one eth_call of
   * Multicall3's aggregate3 [owed, the call, owed] from `from`. Null when it cannot say (the call fails inside it).
   */
  credits(from: Address, market: Address, account: Address, tx: UnsignedTx): Promise<bigint | null>;
  /** eth_estimateGas of the transaction from `from`. Throws when it would revert. */
  estimateGas(from: Address, tx: UnsignedTx): Promise<bigint>;
  /** eth_gasPrice: what a unit of gas costs now. */
  gasPrice(): Promise<bigint>;
  /** What a mined transaction cost: its receipt's gasUsed × effectiveGasPrice (null when there is no receipt yet). */
  txCost(hash: Hex): Promise<bigint | null>;
}

const AGGREGATE3 = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);

export interface SdkChainOptions {
  rpc: BoundRpc;
  /** RPC for the factory-log scans (a background priority); default `rpc`. */
  bulk?: BoundRpc;
  /** With multicall3 set: every batched read goes through it. */
  deployment: SagittaDeployment;
  chain: Chain;
  signal?: AbortSignal;
  /** The factory whose MarketCreated logs and isMarket the directory reads. Default: the deployment's MarketFactory. */
  factory?: Address;
}

/** The KeeperChain on the live chain: the SDK over the box's RPC routing, every call carrying the chore's signal. */
export function sdkChain(o: SdkChainOptions): KeeperChain {
  const opts = o.signal ? { signal: o.signal } : {};
  const client = createPublicClient({
    chain: o.chain,
    transport: custom(
      { request: ({ method, params }: { method: string; params?: unknown }) => o.rpc.call(method, Array.isArray(params) ? params : params === undefined ? [] : [params], opts) },
      { retryCount: 0, name: "sagitta keeper" },
    ),
  });
  const d = o.deployment;
  const factory = o.factory ?? d.core.factory;
  const pin = (upstream: string | null | undefined) => (upstream ? { ...opts, only: upstream } : opts);
  const call = (from: Address, tx: UnsignedTx) => ({ from, to: tx.to, data: tx.data, value: `0x${tx.value.toString(16)}` });
  return {
    async head() {
      const { result, via } = await o.rpc.callWithMeta("eth_blockNumber", [], opts);
      const n = quantity(result);
      if (n === null) throw new Error("eth_blockNumber returned no block number");
      return { block: n, upstream: via };
    },
    async marketsCreated(from, to, upstream) {
      const logs = await (o.bulk ?? o.rpc).getLogs({ fromBlock: from, toBlock: to, address: factory, topics: [MARKET_CREATED_TOPIC] }, pin(upstream));
      return logs.filter((l) => !l.removed && l.topics[1]).map((l) => `0x${l.topics[1]!.slice(26)}`.toLowerCase() as Address);
    },
    async hasBlock(n, upstream) {
      return (await o.rpc.call<unknown>("eth_getBlockByNumber", [toQuantity(n), false], pin(upstream))) !== null;
    },
    async isMarket(markets) {
      return (await readAll(client, markets.map((m) => read(factory, marketFactoryAbi, "isMarket", [m])), {}, d)) as boolean[];
    },
    work: (markets) => readWork(client, markets, {}, d),
    async facts(markets) {
      const views = await readMarkets(client, markets, {}, d);
      return new Map(views.map((v) => [v.address, v]));
    },
    tickets: (market, max) => readTickets(client, market, { max: BigInt(max) }, {}, d),
    owed: (markets, account) => readOwed(client, markets, account, {}, d),
    simulate: (from, tx) => simulateTx(client, from, tx),
    async credits(from, market, account, tx) {
      if (!d.multicall3 || tx.value !== 0n) return null;
      const owed = encodeFunctionData({ abi: marketAbi, functionName: "owed", args: [account] });
      const data = encodeFunctionData({
        abi: AGGREGATE3,
        functionName: "aggregate3",
        args: [
          [
            { target: market, allowFailure: true, callData: owed },
            { target: tx.to, allowFailure: true, callData: tx.data },
            { target: market, allowFailure: true, callData: owed },
          ],
        ],
      });
      const sim = await simulateTx(client, from, { ...tx, to: d.multicall3, data, value: 0n });
      if (!sim.ok) return null;
      const [before, mid, after] = decodeFunctionResult({ abi: AGGREGATE3, functionName: "aggregate3", data: sim.data });
      if (!before?.success || !mid?.success || !after?.success) return null;
      const read = (r: Hex) => decodeFunctionResult({ abi: marketAbi, functionName: "owed", data: r });
      const delta = read(after.returnData) - read(before.returnData);
      return delta > 0n ? delta : 0n;
    },
    async estimateGas(from, tx) {
      return BigInt(await o.rpc.call<string>("eth_estimateGas", [call(from, tx)], opts));
    },
    async gasPrice() {
      return BigInt(await o.rpc.call<string>("eth_gasPrice", [], opts));
    },
    async txCost(hash) {
      const r = await o.rpc.call<{ gasUsed?: string; effectiveGasPrice?: string } | null>("eth_getTransactionReceipt", [hash], opts);
      return r?.gasUsed && r.effectiveGasPrice ? BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice) : null;
    },
  };
}
