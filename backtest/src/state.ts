// Archive state samples (OrbitFlare eth_call through Multicall3), every N minutes of chain time.
//
// Each sample reads, at one block, for every pool: slot0, liquidity, the quote token's balance, the newest two
// observations, and the initialized ticks (with liquidityNet) within ±SAMPLE_RANGE ticks of the live tick, found by
// scanning tickBitmap words. Three multicalls per sample. Sample 0 sits at WINDOW.fromBlock − 1 so the replay starts
// from the state just before the first pulled log.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INFRA } from "@sagitta/config";
import { decodeFunctionResult, encodeFunctionData, type Hex, parseAbi } from "viem";
import { POOLS as DEFAULT_POOLS, POOLS, QUOTE_ADDRESS, WINDOW } from "./pools";
import { hex, type Rpc } from "./rpc";

/** Ticks either side of the live tick: covers a ±1,100-tick band around a centre up to 137 ticks away, and 2% pushes. */
export const SAMPLE_RANGE = 1_300;

export const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function observations(uint256) view returns (uint32 blockTimestamp, int56 tickCumulative, uint160 secondsPerLiquidityCumulativeX128, bool initialized)",
  "function tickBitmap(int16) view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
]);
const ERC20_ABI = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);
const MC_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
  "function getCurrentBlockTimestamp() view returns (uint256 timestamp)",
]);

export type Call = { target: `0x${string}`; callData: Hex; decode: (data: Hex) => unknown };

export async function multicall(rpc: Rpc, block: number, calls: Call[], chunk = 400): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < calls.length; i += chunk) {
    const part = calls.slice(i, i + chunk);
    const data = encodeFunctionData({
      abi: MC_ABI,
      functionName: "aggregate3",
      args: [part.map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }))],
    });
    const { result } = await rpc.call<Hex>("eth_call", [{ to: INFRA.multicall3, data }, hex(block)]);
    const res = decodeFunctionResult({ abi: MC_ABI, functionName: "aggregate3", data: result }) as readonly {
      success: boolean;
      returnData: Hex;
    }[];
    res.forEach((r, j) => out.push(r.success && r.returnData !== "0x" ? part[j]!.decode(r.returnData) : null));
  }
  return out;
}

export const poolCall = <F extends "slot0" | "liquidity" | "observations" | "tickBitmap" | "ticks" | "token0" | "token1" | "fee" | "tickSpacing">(
  pool: `0x${string}`,
  functionName: F,
  args: readonly unknown[] = [],
): Call => ({
  target: pool,
  callData: encodeFunctionData({ abi: POOL_ABI, functionName, args } as never),
  decode: (data) => decodeFunctionResult({ abi: POOL_ABI, functionName, data } as never),
});

export type PoolMeta = { token0: string; token1: string; fee: number; tickSpacing: number; quoteIsToken0: boolean };

export type PoolSample = {
  sqrtPriceX96: string;
  tick: number;
  observationIndex: number;
  cardinality: number;
  cardinalityNext: number;
  unlocked: boolean;
  liquidity: string;
  /** Quote-token balance of the pool (real reserve, raw units). */
  quoteBalance: string;
  /** The newest observation and the one before it: [blockTimestamp, tickCumulative, secondsPerLiquidityX128]. */
  obs: [number, string, string][];
  /** Initialized ticks within ±SAMPLE_RANGE of `tick`, ascending: [tick, liquidityNet]. */
  ticks: [number, string][];
  range: [number, number];
};

export type Sample = {
  k: number;
  t: number;
  block: number;
  ts: number;
  /** baseFeePerGas at the sample block, wei (samplers since the P0.5 revision; older rows: data/state/basefee.jsonl). */
  baseFee?: number;
  pools: (PoolSample | null)[];
};

/** The pool metadata the state sampler wrote (data/state/meta.json). */
export function loadMetaFile(dir = join(import.meta.dir, "..", "data", "state")): PoolMeta[] {
  return JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as PoolMeta[];
}

export async function readMeta(rpc: Rpc, block: number): Promise<PoolMeta[]> {
  const calls = POOLS.flatMap((p) => [
    poolCall(p.address, "token0"),
    poolCall(p.address, "token1"),
    poolCall(p.address, "fee"),
    poolCall(p.address, "tickSpacing"),
  ]);
  const r = await multicall(rpc, block, calls);
  return POOLS.map((p, i) => {
    const token0 = (r[4 * i] as string).toLowerCase();
    const token1 = (r[4 * i + 1] as string).toLowerCase();
    const quote = QUOTE_ADDRESS[p.quote].toLowerCase();
    if (quote !== token0 && quote !== token1) throw new Error(`${p.name}: quote ${p.quote} not in pool`);
    return { token0, token1, fee: Number(r[4 * i + 2]), tickSpacing: Number(r[4 * i + 3]), quoteIsToken0: quote === token0 };
  });
}

const floorDiv = (a: number, b: number) => Math.floor(a / b);

/** The fields a sampler needs per pool: its address and quote token. */
export type SamplePool = { readonly address: `0x${string}`; readonly quote: keyof typeof QUOTE_ADDRESS };

export async function sampleAt(
  rpc: Rpc,
  block: number,
  meta: PoolMeta[],
  POOLS: readonly SamplePool[] = DEFAULT_POOLS,
  chunk = 400,
): Promise<{ ts: number; pools: (PoolSample | null)[] }> {
  // Phase A: timestamp, slot0, liquidity, quote balance.
  const tsCall: Call = {
    target: INFRA.multicall3,
    callData: encodeFunctionData({ abi: MC_ABI, functionName: "getCurrentBlockTimestamp" }),
    decode: (data) => decodeFunctionResult({ abi: MC_ABI, functionName: "getCurrentBlockTimestamp", data }),
  };
  const a = await multicall(rpc, block, [
    tsCall,
    ...POOLS.flatMap((p) => [
      poolCall(p.address, "slot0"),
      poolCall(p.address, "liquidity"),
      {
        target: QUOTE_ADDRESS[p.quote],
        callData: encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [p.address] }),
        decode: (data: Hex) => decodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", data }),
      } satisfies Call,
    ]),
  ], chunk);
  const ts = Number(a[0] as bigint);
  type S0 = readonly [bigint, number, number, number, number, number, boolean];
  const slot0s = POOLS.map((_, i) => a[1 + 3 * i] as S0 | null);
  // Phase B: the newest two observations and the bitmap words around the live tick.
  const bCalls: Call[] = [];
  const wordRanges: [number, number][] = [];
  POOLS.forEach((p, i) => {
    const s = slot0s[i];
    if (!s) {
      wordRanges.push([0, -1]);
      return;
    }
    const [, tick, idx, card] = s;
    bCalls.push(poolCall(p.address, "observations", [BigInt(idx)]));
    bCalls.push(poolCall(p.address, "observations", [BigInt((idx + card - 1) % Math.max(1, card))]));
    const sp = meta[i]!.tickSpacing;
    const w0 = floorDiv(tick - SAMPLE_RANGE, sp) >> 8;
    const w1 = floorDiv(tick + SAMPLE_RANGE, sp) >> 8;
    wordRanges.push([w0, w1]);
    for (let w = w0; w <= w1; w++) bCalls.push(poolCall(p.address, "tickBitmap", [w]));
  });
  const b = await multicall(rpc, block, bCalls, chunk);
  // Phase C: liquidityNet of every initialized tick in range.
  let cursor = 0;
  const cCalls: Call[] = [];
  const perPool: { obs: [number, string, string][]; ticks: number[]; range: [number, number] }[] = [];
  POOLS.forEach((p, i) => {
    const s = slot0s[i];
    if (!s) {
      perPool.push({ obs: [], ticks: [], range: [0, 0] });
      return;
    }
    const obs: [number, string, string][] = [];
    for (let j = 0; j < 2; j++) {
      const o = b[cursor++] as readonly [number, bigint, bigint, boolean] | null;
      if (o?.[3]) obs.push([Number(o[0]), o[1].toString(), o[2].toString()]);
    }
    const sp = meta[i]!.tickSpacing;
    const lo = s[1] - SAMPLE_RANGE;
    const hi = s[1] + SAMPLE_RANGE;
    const ticks: number[] = [];
    const [w0, w1] = wordRanges[i]!;
    for (let w = w0; w <= w1; w++) {
      const bits = (b[cursor++] as bigint | null) ?? 0n;
      if (bits === 0n) continue;
      for (let bit = 0; bit < 256; bit++) {
        if (((bits >> BigInt(bit)) & 1n) === 0n) continue;
        const t = (w * 256 + bit) * sp;
        if (t >= lo && t <= hi) ticks.push(t);
      }
    }
    for (const t of ticks) cCalls.push(poolCall(p.address, "ticks", [t]));
    perPool.push({ obs, ticks, range: [lo, hi] });
  });
  const c = await multicall(rpc, block, cCalls, chunk);
  let ci = 0;
  const pools = POOLS.map((_, i): PoolSample | null => {
    const s = slot0s[i];
    if (!s) return null;
    const pp = perPool[i]!;
    const ticks: [number, string][] = pp.ticks.map((t) => {
      const r = c[ci++] as readonly [bigint, bigint, ...unknown[]] | null;
      return [t, (r?.[1] ?? 0n).toString()];
    });
    return {
      sqrtPriceX96: s[0].toString(),
      tick: s[1],
      observationIndex: s[2],
      cardinality: s[3],
      cardinalityNext: s[4],
      unlocked: s[6],
      liquidity: ((a[2 + 3 * i] as bigint | null) ?? 0n).toString(),
      quoteBalance: ((a[3 + 3 * i] as bigint | null) ?? 0n).toString(),
      obs: pp.obs,
      ticks,
      range: pp.range,
    };
  });
  return { ts, pools };
}

export type StateOptions = {
  everyMin: number;
  fromTs: number;
  toTs: number;
  dir: string;
  log: (m: string) => void;
  /** A second sampler (another endpoint) can take a later stretch: start at sample fromK, write samples-<m>m<suffix>. */
  fromK?: number;
  suffix?: string;
};

const lastSample = (file: string): Sample | null => {
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
  return lines.length ? (JSON.parse(lines[lines.length - 1]!) as Sample) : null;
};

/** Every sample of a cadence, merged across sampler files, ascending by k (later files win a duplicate k). */
export function readSamples(dir: string, everyMin: number): Sample[] {
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(`samples-${everyMin}m`) && f.endsWith(".jsonl"))
    .sort();
  const byK = new Map<number, Sample>();
  for (const f of files) {
    for (const l of readFileSync(join(dir, f), "utf8").split("\n")) if (l) byK.set((JSON.parse(l) as Sample).k, JSON.parse(l) as Sample);
  }
  return [...byK.values()].sort((a, b) => a.k - b.k);
}

/** Sample k sits at fromTs + k·every (k ≥ 1); sample 0 is the state just before WINDOW.fromBlock. */
export async function pullState(rpc: Rpc, o: StateOptions): Promise<void> {
  mkdirSync(o.dir, { recursive: true });
  const metaFile = join(o.dir, "meta.json");
  const file = join(o.dir, `samples-${o.everyMin}m${o.suffix ?? ""}.jsonl`);
  let meta: PoolMeta[];
  if (existsSync(metaFile)) meta = JSON.parse(readFileSync(metaFile, "utf8")) as PoolMeta[];
  else {
    meta = await readMeta(rpc, WINDOW.fromBlock);
    writeFileSync(metaFile, JSON.stringify(meta, null, 1));
  }
  let k = o.fromK ?? 0;
  let prevBlock = WINDOW.fromBlock - 1;
  let prevTs = WINDOW.fromTs;
  // Resume from this file, or anchor a fresh later stretch on the main sampler's newest sample.
  const resume = lastSample(file) ?? (o.suffix ? lastSample(join(o.dir, `samples-${o.everyMin}m.jsonl`)) : null);
  if (resume) {
    if (lastSample(file)) k = resume.k + 1;
    prevBlock = resume.block;
    prevTs = resume.ts;
  }
  let rate = 9.7; // blocks per second; refined as samples come in
  const step = o.everyMin * 60;
  const total = Math.floor((o.toTs - o.fromTs) / step);
  const t0 = Date.now();
  let done = 0;
  for (; k <= total; k++) {
    const target = o.fromTs + k * step;
    let block = k === 0 ? WINDOW.fromBlock - 1 : prevBlock + Math.round((target - prevTs) * rate);
    let s = await sampleAt(rpc, block, meta);
    // Re-aim when the guess landed more than 90 s off (rare: block production follows transactions).
    for (let tries = 0; k > 0 && Math.abs(s.ts - target) > 90 && tries < 4; tries++) {
      const localRate = s.ts !== prevTs ? (block - prevBlock) / (s.ts - prevTs) : rate;
      if (localRate > 0.5 && localRate < 50) rate = localRate;
      block = block + Math.round((target - s.ts) * rate);
      s = await sampleAt(rpc, block, meta);
    }
    if (k > 0 && s.ts > prevTs) rate = 0.8 * rate + 0.2 * ((block - prevBlock) / (s.ts - prevTs));
    const { result: hdr } = await rpc.call<{ baseFeePerGas?: string }>("eth_getBlockByNumber", [hex(block), false]);
    const sample: Sample = { k, t: target, block, ts: s.ts, baseFee: Number.parseInt(hdr.baseFeePerGas ?? "0x0", 16), pools: s.pools };
    appendFileSync(file, `${JSON.stringify(sample)}\n`);
    prevBlock = block;
    prevTs = s.ts;
    done++;
    if (k % 24 === 0) {
      const el = (Date.now() - t0) / 1000;
      const ticks = s.pools.reduce((n, p) => n + (p?.ticks.length ?? 0), 0);
      o.log(`state k=${k}/${total} block ${block} ts ${new Date(s.ts * 1000).toISOString()} ticks ${ticks} | ${(done / el).toFixed(2)} samples/s`);
    }
  }
  o.log(`state done: ${total + 1} samples in ${file}`);
}
