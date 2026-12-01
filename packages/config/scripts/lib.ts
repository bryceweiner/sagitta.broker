// Read-only JSON-RPC and HTTP helpers for the config snapshot scripts. Bun only (dev tooling, not part of src/).
// Never prints an endpoint URL: one taken from the environment may carry a key.

import { decodeFunctionResult, encodeFunctionData, parseAbi, type Abi, type Hex } from "viem";
import { ELYSIUM } from "../src/elysium";
import { ELYSIUM_TESTNET } from "../src/elysium-testnet";
import { INFRA, MAINNET } from "../src/rh";

export const USER_AGENT = "sagitta-config/0.1 (+https://sagitta.broker)";

export type Endpoint = { readonly name: string; readonly url: string; readonly gapMs: number; last: number };

/** `RH_RPC_URL` if set (printed by name only), else the official endpoint at about 2 requests a second. */
export function endpoint(): Endpoint {
  const env = process.env.RH_RPC_URL;
  if (env) return { name: "RH_RPC_URL", url: env, gapMs: 100, last: 0 };
  return { name: "official", url: MAINNET.publicRpc, gapMs: 500, last: 0 };
}

/**
 * Elysium's chain `chainId` (99901, or the testnet 99801): the box's provider endpoint, ELYSIUM_RPC_URL (or
 * ELYSIUM_TESTNET_RPC_URL), if set (printed by name only), else Kinetiq's public endpoint at about 2 requests a second.
 */
export function elysiumEndpoint(chainId: number): Endpoint {
  const testnet = chainId === ELYSIUM_TESTNET.id;
  const name = testnet ? "ELYSIUM_TESTNET_RPC_URL" : "ELYSIUM_RPC_URL";
  const env = process.env[name];
  if (env) return { name, url: env, gapMs: 100, last: 0 };
  return { name: "kinetiq", url: testnet ? ELYSIUM_TESTNET.publicRpc : ELYSIUM.publicRpc, gapMs: 500, last: 0 };
}

let nextId = 0;

export async function rpc<T>(e: Endpoint, method: string, params: readonly unknown[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = e.last + e.gapMs - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    let res: Response;
    try {
      res = await fetch(e.url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": USER_AGENT },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      e.last = Date.now();
      if (attempt < 3) continue;
      throw new Error(`${e.name} ${method}: ${(err as Error).name}`);
    } finally {
      e.last = Date.now();
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await Bun.sleep(3_000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`${e.name} ${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (body.error) throw new Error(`${e.name} ${method}: ${body.error.code} ${body.error.message}`);
    return body.result as T;
  }
}

export type Read = { readonly to: string; readonly sig: string; readonly args?: readonly unknown[] };
export type ReadResult = { readonly ok: boolean; readonly value?: unknown };

const MULTICALL_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);

/** Batched view calls through Multicall3.aggregate3 (allowFailure), `size` calls per eth_call. */
export async function multiRead(e: Endpoint, reads: readonly Read[], block: Hex | "latest", size = 120): Promise<ReadResult[]> {
  const out: ReadResult[] = [];
  for (let i = 0; i < reads.length; i += size) {
    const chunk = reads.slice(i, i + size).map((r) => {
      const abi = parseAbi([`function ${r.sig}`] as readonly string[]) as Abi;
      const functionName = (abi[0] as { name: string }).name;
      return { abi, functionName, target: r.to as Hex, data: encodeFunctionData({ abi, functionName, args: r.args ?? [] } as never) };
    });
    const data = encodeFunctionData({
      abi: MULTICALL_ABI,
      functionName: "aggregate3",
      args: [chunk.map((c) => ({ target: c.target, allowFailure: true, callData: c.data }))],
    });
    const raw = await rpc<Hex>(e, "eth_call", [{ to: INFRA.multicall3, data }, block]);
    const results = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "aggregate3", data: raw }) as readonly {
      success: boolean;
      returnData: Hex;
    }[];
    results.forEach((r, j) => {
      const c = chunk[j]!;
      if (!r.success || r.returnData === "0x") return void out.push({ ok: false });
      try {
        out.push({ ok: true, value: decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data: r.returnData } as never) });
      } catch {
        out.push({ ok: false });
      }
    });
  }
  return out;
}

export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`GET ${new URL(url).host}${new URL(url).pathname}: HTTP ${res.status}`);
  return (await res.json()) as T;
}
