// A v4 listing through the API, on the recorded mainnet proofs (contracts/test/fixtures/proofs): GET /api/arena?seed=
// fetches and checks the seed proof of TT/ETH with the prover's code (sdk proof.ts), refuses a coin the v4 factory
// refuses in words, and is charged to the caller's IP; the v4 depth's state proof (depth.ts) reads the pool's price and
// in-range liquidity from the same block, and refuses another slot's proof. Nothing calls out.

import { ArenaSeed, ErrorBody } from "@sagitta/api-types";
import { PONS_V2_POOLS, type PoolKey } from "@sagitta/config";
import { decodeHeader, LONDON_FIELDS, poolId, v4MarketFactoryAbi, type RpcBlock } from "@sagitta/sdk";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { encodeErrorResult, getAddress, type Address, type Hex } from "viem";
import { Memo } from "../src/api/memo";
import { WindowLimiter } from "../src/api/ratelimit";
import { Router } from "../src/api/router";
import { createLogger } from "../src/log";
import { proveV4State } from "../src/sagitta/depth";
import { SagittaApi, type ApiDeployment } from "../src/sagitta/context";
import { sagittaRoutes } from "../src/sagitta/module";

type Proofs = { key: Hex; value: Hex; proof: Hex[] }[];
type Fixture = {
  block: { number: number; hash: Hex; timestamp: number; stateRoot: Hex; header: Record<string, Hex>; next: { headerRlp: Hex; hash: Hex } };
  poolManager: { address: Address; accountProof: Hex[]; storageHash: Hex; storageProofs: Proofs };
  pools: { name: string; slot0: { sqrtPriceX96: string; tick: number }; liquidity: { value: string } }[];
};

const DIR = resolve(import.meta.dir, "../../../contracts/test/fixtures/proofs");
const fixture = JSON.parse(readFileSync(join(DIR, readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()[0]!), "utf8")) as Fixture;
const TT = PONS_V2_POOLS[1];
const TT_POOL = fixture.pools.find((p) => p.name === "TT/ETH")!;
const quiet = createLogger({ level: "error", sink: () => {} });

const QUANTITIES = new Set(["difficulty", "number", "gasLimit", "gasUsed", "timestamp", "baseFeePerGas"]);
/** A header RLP back into eth_getBlockByNumber's shape (the fixture keeps the child as RLP only). */
function blockFromRlp(rlp: Hex, hash: Hex): RpcBlock {
  const { items } = decodeHeader(rlp);
  const o: Record<string, unknown> = {};
  LONDON_FIELDS.forEach((name, i) => {
    const v = items[i]!;
    o[name] = QUANTITIES.has(name) ? (v === "0x" ? "0x0" : `0x${BigInt(v).toString(16)}`) : v;
  });
  return { ...o, hash, number: o.number as Hex } as RpcBlock;
}

const B: RpcBlock = { ...fixture.block.header, hash: fixture.block.hash, number: fixture.block.header.number as Hex };
const NEXT = blockFromRlp(fixture.block.next.headerRlp, fixture.block.next.hash);

/** The node: the recorded block as `latest`'s parent (or as `latest`, for the depth's proof), and its storage proofs. */
function node(latest: RpcBlock, o: { swapSlots?: boolean } = {}) {
  const calls: string[] = [];
  const request = async ({ method, params }: { method: string; params: readonly unknown[] }) => {
    calls.push(method);
    if (method === "eth_getBlockByNumber") {
      const want = params[0] === "latest" ? BigInt(latest.number) : BigInt(params[0] as string);
      return want === BigInt(B.number) ? B : want === BigInt(NEXT.number) ? NEXT : null;
    }
    if (method === "eth_getProof") {
      const keys = params[1] as Hex[];
      const by = (k: Hex) => fixture.poolManager.storageProofs.find((p) => p.key.toLowerCase() === k.toLowerCase())!;
      const proofs = keys.map(by);
      return { accountProof: fixture.poolManager.accountProof, storageHash: fixture.poolManager.storageHash, storageProof: o.swapSlots ? [...proofs].reverse() : proofs };
    }
    throw new Error(`unexpected ${method}`);
  };
  return { request, calls };
}

const V4F = "0x000000000000000000000000000000000000f4f4" as Address;
const ROOTS = "0x000000000000000000000000000000000000b2b2" as Address;
const ORACLE = "0x000000000000000000000000000000000000cccc" as Address;
const DEPLOYMENT: ApiDeployment = {
  chainId: 4663,
  weth: "0x00000000000000000000000000000000000000e1",
  core: {
    timelock: "0x00000000000000000000000000000000000000c1",
    burnVault: "0x00000000000000000000000000000000000000c2",
    registry: "0x00000000000000000000000000000000000000c3",
    marketImpl: "0x00000000000000000000000000000000000000c4",
    factory: "0x00000000000000000000000000000000000000c5",
    sideImpl: "0x00000000000000000000000000000000000000c6",
  },
  v4: { factory: V4F, sideImpl: "0x00000000000000000000000000000000000000c7", poolManager: fixture.poolManager.address },
};

function serve(o: { refuse?: boolean; limiter?: WindowLimiter } = {}) {
  const n = node(NEXT);
  const readContract = async (a: { address: Address; functionName: string; args?: readonly unknown[] }) => {
    if (a.address === V4F && a.functionName === "canonicalV4") {
      if (o.refuse) {
        const data = encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "NotGraduated", args: [a.args![0] as Address, 1n] });
        throw Object.assign(new Error("execution reverted"), { cause: { raw: data } });
      }
      return [TT.key, false] as const;
    }
    if (a.address === V4F && a.functionName === "roots") return ROOTS;
    if (a.address === ROOTS && a.functionName === "poolOracle") return ORACLE;
    throw new Error(`unexpected read ${a.functionName}`);
  };
  const api = new SagittaApi({
    db: () => null,
    deployment: DEPLOYMENT,
    chainId: 4663,
    client: { readContract, request: n.request } as never,
    memo: new Memo(),
    now: () => (fixture.block.timestamp + 5) * 1000,
    log: quiet,
    limiter: o.limiter ?? null,
  });
  const router = new Router(quiet);
  sagittaRoutes(router, api);
  return async (path: string, ip = "127.0.0.1") => {
    const res = await router.handle(new Request(`http://box${path}`), ip);
    return { status: res.status, body: JSON.parse(await res.text()) as unknown, cache: res.headers.get("cache-control") };
  };
}

describe("GET /api/arena?seed=<coin>: a v4 listing's seed proof", () => {
  test("the newest provable second of the coin's canonical v4 pool, checked by the prover's code, never cached", async () => {
    const call = serve();
    const r = await call(`/api/arena?seed=${TT.coin}`);
    expect(r.status).toBe(200);
    expect(r.cache).toBe("no-store");
    const s = ArenaSeed.parse(r.body);
    const tau = Number(BigInt(NEXT.timestamp as string)) - 1;
    expect(s).toMatchObject({ mint: getAddress(TT.coin), venue: "uniswap-v4", pool_id: poolId(TT.key as PoolKey), oracle: getAddress(ORACLE), quote: "ETH", designated: false, send_by: tau + 120 });
    expect(s.root_proof.tau).toBe(tau);
    expect(s.root_proof.account_proof).toEqual(fixture.poolManager.accountProof);
    expect(s.sqrt_price_x96).toBe(TT_POOL.slot0.sqrtPriceX96);
  });

  test("a coin the v4 factory refuses comes back as a 400 in words", async () => {
    const r = await serve({ refuse: true })(`/api/arena?seed=${TT.coin}`);
    expect(r.status).toBe(400);
    expect(ErrorBody.parse(r.body).error).toContain("still on its Pons launch curve");
  });

  test("charged to the caller's IP like a proof", async () => {
    const call = serve({ limiter: new WindowLimiter({ windowMs: 60_000, max: 30 }) });
    expect((await call(`/api/arena?seed=${TT.coin}`, "10.9.0.1")).status).toBe(200);
    expect((await call(`/api/arena?seed=${TT.coin}`, "10.9.0.1")).status).toBe(429);
    expect((await call(`/api/arena?seed=${TT.coin}`, "10.9.0.2")).status).toBe(200);
  });
});

describe("POST /api/arena create-market on Uniswap v4", () => {
  test("a coin the v4 factory refuses is a 400 in words, before anything is built", async () => {
    const n = node(NEXT);
    const api = new SagittaApi({
      db: () => null,
      deployment: DEPLOYMENT,
      chainId: 4663,
      client: {
        request: n.request,
        readContract: async () => {
          throw Object.assign(new Error("execution reverted"), { cause: { raw: encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "HookNotRegistered", args: [`0x${"11".repeat(32)}`] }) } });
        },
      } as never,
      memo: new Memo(),
      now: () => (fixture.block.timestamp + 5) * 1000,
      log: quiet,
    });
    const router = new Router(quiet);
    sagittaRoutes(router, api);
    const res = await router.handle(
      new Request("http://box/api/arena", { method: "POST", body: JSON.stringify({ kind: "create-market", payer: "0x00000000000000000000000000000000000a11ce", mint: TT.coin, venue: "uniswap-v4" }) }),
      "127.0.0.1",
    );
    expect(res.status).toBe(400);
    expect(ErrorBody.parse(JSON.parse(await res.text())).error).toContain("Pons hook has not registered");
    expect(n.calls).toEqual([]);
  });
});

describe("the v4 depth's state proof", () => {
  test("reads TT/ETH's price and in-range liquidity from one proof of the block, each word checked", async () => {
    const n = node(B);
    const s = await proveV4State({ call: <T>(method: string, params: readonly unknown[]) => n.request({ method, params }) as Promise<T> }, TT.key as PoolKey, fixture.poolManager.address);
    expect(s.sqrtPriceX96).toBe(BigInt(TT_POOL.slot0.sqrtPriceX96));
    expect(s.liquidity).toBe(BigInt(TT_POOL.liquidity.value));
    expect(s.blockNumber).toBe(BigInt(fixture.block.number));
    expect(n.calls).toEqual(["eth_getBlockByNumber", "eth_getProof"]);
  });

  test("refuses the words swapped (each walk checks its own slot)", async () => {
    const n = node(B, { swapSlots: true });
    await expect(proveV4State({ call: <T>(method: string, params: readonly unknown[]) => n.request({ method, params }) as Promise<T> }, TT.key as PoolKey, fixture.poolManager.address)).rejects.toThrow();
  });
});
