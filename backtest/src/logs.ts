// Uniswap V3 pool events: topics, decoding, and the compact on-disk record the pulls write and the replay reads.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toEventSelector } from "viem";

export const TOPIC = {
  swap: toEventSelector("Swap(address,address,int256,int256,uint160,uint128,int24)"),
  mint: toEventSelector("Mint(address,address,int24,int24,uint128,uint256,uint256)"),
  burn: toEventSelector("Burn(address,int24,int24,uint128,uint256,uint256)"),
  initialize: toEventSelector("Initialize(uint160,int24)"),
  answerUpdated: toEventSelector("AnswerUpdated(int256,uint256,uint256)"),
} as const;

export const KIND = { swap: 0, mint: 1, burn: 2, initialize: 3 } as const;

/** A raw log as JSON-RPC returns it. */
export type RawLog = {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockTimestamp?: string;
  transactionIndex: string;
  logIndex: string;
  transactionHash: string;
};

/**
 * One pool event in pull order. Swap: amount0, amount1, sqrtPriceX96, liquidity (post-swap, in range), tick (post-swap).
 * Mint/Burn: tickLower, tickUpper, amount (liquidity delta, unsigned), amount0, amount1. Initialize: the pool's first
 * sqrtPriceX96 and tick (V3 then stores observation 0 at this block's timestamp with zero cumulatives).
 */
export type PoolEvent =
  | {
      kind: 0;
      pool: number;
      block: number;
      ts: number;
      txIndex: number;
      logIndex: number;
      amount0: bigint;
      amount1: bigint;
      sqrtPriceX96: bigint;
      liquidity: bigint;
      tick: number;
      tx: string;
    }
  | {
      kind: 3;
      pool: number;
      block: number;
      ts: number;
      txIndex: number;
      logIndex: number;
      sqrtPriceX96: bigint;
      tick: number;
      tx: string;
    }
  | {
      kind: 1 | 2;
      pool: number;
      block: number;
      ts: number;
      txIndex: number;
      logIndex: number;
      tickLower: number;
      tickUpper: number;
      amount: bigint;
      amount0: bigint;
      amount1: bigint;
      tx: string;
    };

const word = (data: string, i: number) => BigInt(`0x${data.slice(2 + 64 * i, 2 + 64 * (i + 1))}`);
const sword = (data: string, i: number) => BigInt.asIntN(256, word(data, i));
const topicInt = (t: string) => Number(BigInt.asIntN(256, BigInt(t)));

/** Compact line: [pool, kind, block, ts, txIndex, logIndex, tx16, ...fields as decimal strings or numbers]. */
export function encodeLog(raw: RawLog, pool: number, ts: number): string {
  const t0 = raw.topics[0]?.toLowerCase();
  const head = [
    pool,
    -1,
    Number.parseInt(raw.blockNumber, 16),
    ts,
    Number.parseInt(raw.transactionIndex, 16),
    Number.parseInt(raw.logIndex, 16),
    raw.transactionHash.slice(0, 18),
  ] as (number | string)[];
  const d = raw.data;
  if (t0 === TOPIC.swap) {
    head[1] = KIND.swap;
    head.push(
      sword(d, 0).toString(),
      sword(d, 1).toString(),
      word(d, 2).toString(),
      word(d, 3).toString(),
      Number(sword(d, 4)),
    );
  } else if (t0 === TOPIC.mint) {
    // Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, ...)
    head[1] = KIND.mint;
    head.push(
      topicInt(raw.topics[2]!),
      topicInt(raw.topics[3]!),
      word(d, 1).toString(),
      word(d, 2).toString(),
      word(d, 3).toString(),
    );
  } else if (t0 === TOPIC.burn) {
    head[1] = KIND.burn;
    head.push(
      topicInt(raw.topics[2]!),
      topicInt(raw.topics[3]!),
      word(d, 0).toString(),
      word(d, 1).toString(),
      word(d, 2).toString(),
    );
  } else if (t0 === TOPIC.initialize) {
    head[1] = KIND.initialize;
    head.push(word(d, 0).toString(), Number(sword(d, 1)));
  } else {
    throw new Error(`unexpected topic ${t0}`);
  }
  return JSON.stringify(head);
}

export function decodeLine(line: string): PoolEvent {
  const a = JSON.parse(line) as (number | string)[];
  const base = {
    pool: a[0] as number,
    block: a[2] as number,
    ts: a[3] as number,
    txIndex: a[4] as number,
    logIndex: a[5] as number,
    tx: a[6] as string,
  };
  if (a[1] === KIND.initialize) return { ...base, kind: 3, sqrtPriceX96: BigInt(a[7] as string), tick: a[8] as number };
  if (a[1] === KIND.swap) {
    return {
      ...base,
      kind: 0,
      amount0: BigInt(a[7] as string),
      amount1: BigInt(a[8] as string),
      sqrtPriceX96: BigInt(a[9] as string),
      liquidity: BigInt(a[10] as string),
      tick: a[11] as number,
    };
  }
  return {
    ...base,
    kind: a[1] as 1 | 2,
    tickLower: a[7] as number,
    tickUpper: a[8] as number,
    amount: BigInt(a[9] as string),
    amount0: BigInt(a[10] as string),
    amount1: BigInt(a[11] as string),
  };
}

export type ChunkInfo = { from: number; to: number; count: number; file: string };

/** Completed chunks of a log pull, in block order (from the progress file). */
export function listChunks(dir: string): ChunkInfo[] {
  const progress = join(dir, "progress.jsonl");
  if (!existsSync(progress)) return [];
  const out: ChunkInfo[] = [];
  for (const line of readFileSync(progress, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as { from: number; to: number; count: number; file: string };
    out.push({ from: r.from, to: r.to, count: r.count, file: join(dir, r.file) });
  }
  out.sort((x, y) => x.from - y.from);
  return out;
}

/**
 * Every completed chunk under `base` from directories named `prefix*` (parallel pullers write one directory each),
 * in block order. Throws on an overlap or a gap: the replay must see every block exactly once.
 */
export function coveredChunks(base: string, prefix: string, fromBlock: number): { chunks: ChunkInfo[]; toBlock: number } {
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => d.startsWith(prefix) && !d.includes(".")) : [];
  const all = dirs.flatMap((d) => listChunks(join(base, d))).sort((x, y) => x.from - y.from);
  const chunks: ChunkInfo[] = [];
  let next = fromBlock;
  for (const c of all) {
    if (c.from < next) throw new Error(`overlapping chunks at block ${c.from}`);
    if (c.from > next) break; // a gap: stop at the contiguous prefix
    chunks.push(c);
    next = c.to + 1;
  }
  return { chunks, toBlock: next - 1 };
}

/** Streams every event of the given chunks in block order. */
export function* readChunkEvents(chunks: ChunkInfo[], toBlock = Number.POSITIVE_INFINITY): Generator<PoolEvent> {
  for (const c of chunks) {
    if (c.from > toBlock) return;
    const text = readFileSync(c.file, "utf8");
    let start = 0;
    while (start < text.length) {
      let end = text.indexOf("\n", start);
      if (end < 0) end = text.length;
      if (end > start) {
        const ev = decodeLine(text.slice(start, end));
        if (ev.block > toBlock) return;
        yield ev;
      }
      start = end + 1;
    }
  }
}

/** Streams every event of one pull directory in block order, chunk by chunk. */
export function* readEvents(dir: string, toBlock = Number.POSITIVE_INFINITY): Generator<PoolEvent> {
  for (const c of listChunks(dir)) {
    if (c.from > toBlock) return;
    const text = readFileSync(c.file, "utf8");
    let start = 0;
    while (start < text.length) {
      let end = text.indexOf("\n", start);
      if (end < 0) end = text.length;
      if (end > start) {
        const ev = decodeLine(text.slice(start, end));
        if (ev.block > toBlock) return;
        yield ev;
      }
      start = end + 1;
    }
  }
}

export function chunkFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== "progress.jsonl") : [];
}
