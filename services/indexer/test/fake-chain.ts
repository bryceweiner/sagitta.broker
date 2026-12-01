// A deterministic in-memory chain and JSON-RPC upstream for the tests: mine blocks with logs, reorg them, serve
// eth_blockNumber / eth_getBlockByNumber / eth_getLogs / eth_call (Multicall3, EIP-2935 and fake contracts), with
// lagging heads, range and address limits and injected failures.

import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  keccak256,
  numberToHex,
  stringToHex,
  type Abi,
} from "viem";
import { ANSWER_UPDATED_EVENT, PROXY_ABI } from "../src/chainlink/abi";
import { MULTICALL3, MULTICALL3_ABI } from "../src/multicall";
import { EIP2935_HISTORY } from "../src/reorg";
import { RpcError, type Address, type Hex, type RpcLog, type RpcUpstream } from "../src/rpc";
import { BURN_EVENT, MINT_EVENT, SWAP_EVENT } from "../src/uniswap/abi";

export type LogSpec = { address: Address; topics: Hex[]; data: Hex };
export type FakeHeader = { number: number; hash: Hex; parentHash: Hex; timestamp: number };

/** What an upstream serves from: a head, headers and logs. */
export interface ChainView {
  readonly head: number;
  header(n: number): FakeHeader | undefined;
  /** Logs in [from, to], in (block, logIndex) order. */
  logsIn(from: number, to: number): RpcLog[];
}

const hx = (n: number | bigint) => numberToHex(n);

export class FakeChain implements ChainView {
  private readonly blocks = new Map<number, FakeHeader & { logs: RpcLog[] }>();
  private salt = 0;

  constructor(
    readonly first = 1_000,
    readonly startTs = 1_793_000_000,
    /** Seconds per block. */
    readonly blockTime = 1,
  ) {
    this.blocks.set(first, { number: first, hash: this.hashOf(first), parentHash: `0x${"0".repeat(64)}`, timestamp: startTs, logs: [] });
  }

  get head(): number {
    return this.first + this.blocks.size - 1;
  }

  header(n: number): FakeHeader | undefined {
    return this.blocks.get(n);
  }

  logsIn(from: number, to: number): RpcLog[] {
    const out: RpcLog[] = [];
    for (let n = Math.max(from, this.first); n <= Math.min(to, this.head); n++) out.push(...this.blocks.get(n)!.logs);
    return out;
  }

  private hashOf(n: number): Hex {
    return keccak256(stringToHex(`block ${n} salt ${this.salt}`));
  }

  /** Append `n` blocks; `logs(number)` gives each one's logs. */
  mine(n: number, logs?: (number: number) => LogSpec[]): void {
    for (let i = 0; i < n; i++) {
      const number = this.head + 1;
      const parent = this.blocks.get(number - 1)!;
      const hash = this.hashOf(number);
      const specs = logs?.(number) ?? [];
      this.blocks.set(number, {
        number,
        hash,
        parentHash: parent.hash,
        timestamp: this.startTs + (number - this.first) * this.blockTime,
        logs: specs.map((s, logIndex) => ({
          address: s.address.toLowerCase() as Address,
          topics: s.topics,
          data: s.data,
          blockNumber: hx(number),
          blockHash: hash,
          transactionHash: keccak256(stringToHex(`tx ${hash} ${logIndex}`)),
          transactionIndex: hx(logIndex),
          logIndex: hx(logIndex),
          removed: false,
          blockTimestamp: "0x0",
        })),
      });
    }
  }

  /** Replace every block above `forkPoint` with `n` fresh ones (new hashes, new logs). */
  reorg(forkPoint: number, n: number, logs?: (number: number) => LogSpec[]): void {
    for (let b = this.head; b > forkPoint; b--) this.blocks.delete(b);
    this.salt++;
    this.mine(n, logs);
  }
}

/** A recorded chain (fixtures): recorded headers and logs, synthetic headers for every other block in the range. */
export class RecordedChain implements ChainView {
  private readonly headers = new Map<number, FakeHeader>();
  private readonly logs: RpcLog[];
  private readonly firstTs: number;

  constructor(
    headers: readonly { number: string | number; hash: Hex; parentHash: Hex; timestamp: number }[],
    logs: readonly RpcLog[],
    readonly head: number,
  ) {
    for (const h of headers) this.headers.set(Number(h.number), { number: Number(h.number), hash: h.hash.toLowerCase() as Hex, parentHash: h.parentHash, timestamp: h.timestamp });
    this.logs = [...logs].sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
    this.firstTs = Math.min(...[...this.headers.values()].map((h) => h.timestamp), 1_793_000_000);
  }

  header(n: number): FakeHeader | undefined {
    if (n > this.head || n < 0) return undefined;
    return this.headers.get(n) ?? { number: n, hash: keccak256(stringToHex(`synthetic ${n}`)), parentHash: keccak256(stringToHex(`synthetic ${n - 1}`)), timestamp: this.firstTs };
  }

  logsIn(from: number, to: number): RpcLog[] {
    return this.logs.filter((l) => {
      const n = Number(BigInt(l.blockNumber));
      return n >= from && n <= to;
    });
  }
}

export type FakeUpstreamOptions = {
  readonly name?: string;
  /** This upstream's head trails the chain by `lag` blocks. */
  readonly lag?: number;
  /** Advertised limits (what the indexer plans around). */
  readonly maxLogRange?: number;
  readonly maxLogAddresses?: number;
  /** Enforced limits (what the server rejects): range → -32005, addresses → -32602. */
  readonly enforceRange?: number;
  readonly enforceAddresses?: number;
  /** Send real blockTimestamps in logs (OrbitFlare) instead of 0x0 (official RPC). */
  readonly blockTimestamps?: boolean;
  /** eth_call to Multicall3 works (default true). */
  readonly ethCall?: boolean;
  /** Extra eth_call targets: lowercase address → handler. A thrown error is a revert. */
  readonly contracts?: ReadonlyMap<string, (data: Hex) => Hex>;
  /** Return an error to fail that call. */
  readonly fail?: (method: string, params: readonly unknown[], n: number) => Error | undefined;
};

export class FakeUpstream implements RpcUpstream {
  readonly name: string;
  readonly maxLogRange?: number;
  readonly maxLogAddresses?: number;
  readonly calls: { method: string; params: readonly unknown[] }[] = [];
  /** Set to make every call fail, as if the endpoint went down. */
  down = false;
  /** How far this upstream's head trails the chain. */
  lag: number;

  constructor(
    private readonly chain: ChainView,
    private readonly o: FakeUpstreamOptions = {},
  ) {
    this.name = o.name ?? "fake";
    this.maxLogRange = o.maxLogRange;
    this.maxLogAddresses = o.maxLogAddresses;
    this.lag = o.lag ?? 0;
  }

  get head(): number {
    return this.chain.head - this.lag;
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  async request(method: string, params: readonly unknown[]): Promise<unknown> {
    this.calls.push({ method, params });
    if (this.down) throw new RpcError(`${this.name}: HTTP 503`, undefined, 503);
    const err = this.o.fail?.(method, params, this.calls.length);
    if (err) throw err;
    switch (method) {
      case "eth_blockNumber":
        return hx(this.head);
      case "eth_getBlockByNumber": {
        const n = Number(BigInt(params[0] as string));
        const h = n <= this.head ? this.chain.header(n) : undefined;
        return h ? { number: hx(h.number), hash: h.hash, parentHash: h.parentHash, timestamp: hx(h.timestamp) } : null;
      }
      case "eth_getLogs":
        return this.getLogs(params[0] as { address: Address | Address[]; topics: (Hex | Hex[])[]; fromBlock: Hex; toBlock: Hex });
      case "eth_call":
        return this.call(params[0] as { to: Address; data: Hex });
      default:
        throw new RpcError(`${this.name}: method ${method} not found`, -32601);
    }
  }

  private getLogs(f: { address: Address | Address[]; topics: (Hex | Hex[])[]; fromBlock: Hex; toBlock: Hex }): RpcLog[] {
    const from = Number(BigInt(f.fromBlock));
    const to = Number(BigInt(f.toBlock));
    const addresses = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
    const t0 = f.topics[0];
    const topics = (Array.isArray(t0) ? t0 : [t0]).map((t) => t!.toLowerCase());
    if (to < from) throw new RpcError("invalid block range", -32602);
    if (to > this.head) throw new RpcError(`block ${to} is beyond this upstream's head ${this.head}`, -32000);
    if (this.o.enforceRange && to - from + 1 > this.o.enforceRange) throw new RpcError(`block range too large: max ${this.o.enforceRange}`, -32005);
    if (this.o.enforceAddresses && addresses.length > this.o.enforceAddresses) throw new RpcError("too many addresses in filter", -32602);
    return this.chain
      .logsIn(from, to)
      .filter((l) => addresses.includes(l.address.toLowerCase()) && topics.includes(l.topics[0]!.toLowerCase()))
      .map((l) => {
        if (!this.o.blockTimestamps) return l;
        const h = this.chain.header(Number(BigInt(l.blockNumber)))!;
        return { ...l, blockTimestamp: hx(h.timestamp) };
      });
  }

  private call(c: { to: Address; data: Hex }): Hex {
    const to = c.to.toLowerCase();
    if (to === MULTICALL3.toLowerCase()) {
      if (this.o.ethCall === false) throw new RpcError("execution reverted", -32000);
      const { args } = decodeFunctionData({ abi: MULTICALL3_ABI, data: c.data });
      const results = args[0].map((sub) => {
        try {
          return { success: true, returnData: this.contract(sub.target.toLowerCase(), sub.callData) };
        } catch {
          return { success: false, returnData: "0x" as Hex };
        }
      });
      return encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result: results });
    }
    return this.contract(to, c.data);
  }

  private contract(to: string, data: Hex): Hex {
    if (to === EIP2935_HISTORY.toLowerCase()) {
      // get(n): the hash of block n, for head − 393,168 <= n < head (the call executes in the head's context).
      const n = Number(BigInt(data));
      if (data.length !== 66 || n >= this.head || n < this.head - 393_168) throw new Error("revert");
      return this.chain.header(n)!.hash;
    }
    const h = this.o.contracts?.get(to);
    if (!h) throw new Error("revert: no code");
    return h(data);
  }
}

// ---------- log and contract builders ----------

const word = (a: Address) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex;

export function swapLog(
  pool: Address,
  s: { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; liquidity: bigint; tick: number; sender?: Address; recipient?: Address },
): LogSpec {
  const sender = s.sender ?? "0x1111111111111111111111111111111111111111";
  const recipient = s.recipient ?? "0x2222222222222222222222222222222222222222";
  const topics = encodeEventTopics({ abi: [SWAP_EVENT], eventName: "Swap", args: { sender, recipient } }) as Hex[];
  const data = encodeAbiParameters(
    [{ type: "int256" }, { type: "int256" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }],
    [s.amount0, s.amount1, s.sqrtPriceX96, s.liquidity, s.tick],
  );
  return { address: pool, topics, data };
}

export type PositionChange = { owner?: Address; tickLower: number; tickUpper: number; amount: bigint; amount0?: bigint; amount1?: bigint };

export function mintLog(pool: Address, p: PositionChange): LogSpec {
  const owner = p.owner ?? "0x3333333333333333333333333333333333333333";
  const topics = encodeEventTopics({ abi: [MINT_EVENT], eventName: "Mint", args: { owner, tickLower: p.tickLower, tickUpper: p.tickUpper } }) as Hex[];
  const data = encodeAbiParameters(
    [{ type: "address" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
    ["0x4444444444444444444444444444444444444444", p.amount, p.amount0 ?? 1n, p.amount1 ?? 1n],
  );
  return { address: pool, topics, data };
}

export function burnLog(pool: Address, p: PositionChange): LogSpec {
  const owner = p.owner ?? "0x3333333333333333333333333333333333333333";
  const topics = encodeEventTopics({ abi: [BURN_EVENT], eventName: "Burn", args: { owner, tickLower: p.tickLower, tickUpper: p.tickUpper } }) as Hex[];
  const data = encodeAbiParameters([{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }], [p.amount, p.amount0 ?? 1n, p.amount1 ?? 1n]);
  return { address: pool, topics, data };
}

export function answerLog(aggregator: Address, r: { answer: bigint; roundId: bigint; updatedAt: number }): LogSpec {
  const topics = encodeEventTopics({ abi: [ANSWER_UPDATED_EVENT], eventName: "AnswerUpdated", args: { current: r.answer, roundId: r.roundId } }) as Hex[];
  return { address: aggregator, topics, data: encodeAbiParameters([{ type: "uint256" }], [BigInt(r.updatedAt)]) };
}

export type ProxyState = {
  phases: Address[];
  decimals: number;
  description: string;
  latest: { roundId: bigint; answer: bigint; startedAt: bigint; updatedAt: bigint };
};

/** An EACAggregatorProxy whose state the test can change. */
export function fakeProxy(state: ProxyState): (data: Hex) => Hex {
  return (data) => {
    const { functionName, args } = decodeFunctionData({ abi: PROXY_ABI, data });
    const r = (result: unknown) => encodeFunctionResult({ abi: PROXY_ABI as Abi, functionName, result } as never);
    switch (functionName) {
      case "phaseId":
        return r(state.phases.length);
      case "phaseAggregators": {
        const p = Number((args as readonly [number])[0]);
        return r(state.phases[p - 1] ?? "0x0000000000000000000000000000000000000000");
      }
      case "aggregator":
        return r(state.phases[state.phases.length - 1]);
      case "decimals":
        return r(state.decimals);
      case "description":
        return r(state.description);
      case "latestRoundData":
        return r([state.latest.roundId, state.latest.answer, state.latest.startedAt, state.latest.updatedAt, state.latest.roundId]);
    }
    throw new Error("revert");
  };
}

export { word };
