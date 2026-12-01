// A JSON-RPC chain in memory for the SDK's tests: eth_call goes through viem's real encoding, Multicall3's aggregate3
// included, to handler functions keyed by contract address. An address with no handler answers 0x, as an account with
// no code does. A handler throws `revert(...)` to revert with one of its ABI's errors. An eth_call that overrides its
// target's code with tx.ts's PUSH_PROBE_CODE runs the probe's push: a contract takes it when it has a `receive`
// handler and its `receiveGas` fits the stipend plus 2,300.

import {
  type Abi,
  type Address,
  type Hex,
  createPublicClient,
  custom,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  multicall3Abi,
} from "viem";
import { PUSH_PROBE_CODE } from "../src/tx";

export const MULTICALL3: Address = "0xca11bde05977b3631167028862be2a173976ca11";

export class Revert extends Error {
  constructor(
    readonly errorName: string,
    readonly args: readonly unknown[] = [],
  ) {
    super(`revert ${errorName}`);
  }
}

export const revert = (name: string, ...args: unknown[]): never => {
  throw new Revert(name, args);
};

export type Handler = (...args: never[]) => unknown;
export interface FakeContract {
  readonly abi: Abi;
  readonly fns: Readonly<Record<string, Handler>>;
  /** The gas its `receive` needs (default 0). */
  readonly receiveGas?: number;
}

/** The block number eth_blockNumber answers. */
export const HEAD = 100n;

export interface FakeChain {
  readonly client: ReturnType<typeof createPublicClient>;
  /** eth_call requests so far (a multicall counts once). */
  readonly ethCalls: () => number;
  /** Function calls dispatched so far, inside multicalls too, as "address.fn". */
  readonly dispatched: string[];
  /** Each eth_call's from, to, data, value, block tag and state override. */
  readonly calls: readonly { from?: Address; to: Address; data: Hex; value: bigint; block: string; override?: Record<string, { code?: Hex; balance?: Hex }> }[];
  set(address: Address, c: FakeContract): void;
  /** Fails the eth_calls `fault` returns an error for, as the transport would (a rate limit, a timeout). */
  fault(fault: ((call: { to: Address; data: Hex }) => Error | null) | null): void;
}

type Outcome = { ok: true; data: Hex } | { ok: false; data: Hex };

/**
 * `geth`: a revert with no data answers code -32000 "execution reverted", as geth and Nitro do; anything else (the
 * default) answers code 3 with the data.
 */
export type RevertStyle = "code3" | "geth";

export function fakeChain(o: { chainId: number; contracts?: Record<string, FakeContract>; multicall3?: boolean; reverts?: RevertStyle }): FakeChain {
  const contracts = new Map<string, FakeContract>(Object.entries(o.contracts ?? {}).map(([a, c]) => [a.toLowerCase(), c]));
  const dispatched: string[] = [];
  const calls: FakeChain["calls"][number][] = [];
  let ethCalls = 0;
  let fault: ((call: { to: Address; data: Hex }) => Error | null) | null = null;
  const reverted = (data: Hex) =>
    o.reverts === "geth" && data === "0x" ? Object.assign(new Error("execution reverted"), { code: -32000 }) : Object.assign(new Error("execution reverted"), { code: 3, data });

  const call = (to: string, data: Hex): Outcome => {
    const c = contracts.get(to.toLowerCase());
    if (!c) return { ok: true, data: "0x" };
    if (!data || data === "0x") {
      // a plain ETH transfer: only a contract with a receive handler takes it
      if (!c.fns.receive) return { ok: false, data: "0x" };
      (c.fns.receive as () => void)();
      return { ok: true, data: "0x" };
    }
    let decoded: { functionName: string; args?: readonly unknown[] | undefined };
    try {
      decoded = decodeFunctionData({ abi: c.abi, data }) as typeof decoded;
    } catch {
      // no such function and no fallback: Solidity's dispatcher reverts with no data
      return { ok: false, data: "0x" };
    }
    const { functionName, args } = decoded;
    dispatched.push(`${to.toLowerCase()}.${functionName}`);
    const fn = c.fns[functionName];
    if (!fn) return { ok: false, data: "0x" };
    try {
      const result = (fn as (...a: unknown[]) => unknown)(...((args ?? []) as unknown[]));
      return { ok: true, data: encodeFunctionResult({ abi: c.abi, functionName, result } as never) };
    } catch (e) {
      if (e instanceof Revert) return { ok: false, data: encodeErrorResult({ abi: c.abi, errorName: e.errorName, args: e.args } as never) };
      throw e;
    }
  };

  /** PUSH_PROBE_CODE's push: call(stipend, to, 1 wei), the callee getting stipend + 2,300. */
  const probe = (data: Hex): Hex => {
    const [to, stipend] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }], data);
    const c = contracts.get(to.toLowerCase());
    const ok = !c || (!!c.fns.receive && stipend + 2_300n >= BigInt(c.receiveGas ?? 0) && ((c.fns.receive as () => void)(), true));
    return encodeAbiParameters([{ type: "bool" }], [ok]);
  };

  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === "eth_chainId") return `0x${o.chainId.toString(16)}`;
    if (method === "eth_blockNumber") return `0x${HEAD.toString(16)}`;
    if (method !== "eth_call") throw new Error(`fake chain: ${method} is not served`);
    ethCalls++;
    const [{ to, data, from, value }, block, override] = params as [{ to: Address; data?: Hex; from?: Address; value?: Hex }, string, Record<string, { code?: Hex; balance?: Hex }>?];
    calls.push({ from, to, data: data ?? "0x", value: value ? BigInt(value) : 0n, block, ...(override ? { override } : {}) });
    const failed = fault?.({ to, data: data ?? "0x" });
    if (failed) throw failed;
    const code = override && Object.entries(override).find(([a]) => a.toLowerCase() === to.toLowerCase())?.[1].code;
    if (code === PUSH_PROBE_CODE) return probe(data ?? "0x");
    if (o.multicall3 && to.toLowerCase() === MULTICALL3) {
      const { args } = decodeFunctionData({ abi: multicall3Abi, data: data ?? "0x" });
      const inner = (args as unknown as [readonly { target: Address; allowFailure: boolean; callData: Hex }[]])[0];
      const results = inner.map((x) => {
        const r = call(x.target, x.callData);
        if (!r.ok && !x.allowFailure) throw Object.assign(new Error("execution reverted"), { code: 3, data: r.data });
        return { success: r.ok, returnData: r.data };
      });
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
    }
    const r = call(to, data ?? "0x");
    if (!r.ok) throw reverted(r.data);
    return r.data;
  };

  const client = createPublicClient({
    chain: {
      id: o.chainId,
      name: "fake",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [] } },
      ...(o.multicall3 ? { contracts: { multicall3: { address: MULTICALL3 } } } : {}),
    },
    transport: custom({ request }, { retryCount: 0 }),
  });
  return {
    client,
    ethCalls: () => ethCalls,
    dispatched,
    calls,
    set: (address, c) => void contracts.set(address.toLowerCase(), c),
    fault: (f) => void (fault = f),
  };
}
