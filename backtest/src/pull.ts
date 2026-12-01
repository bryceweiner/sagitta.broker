// P0.5 data pulls (read-only; never sends a transaction). Every mode is resumable: rerun the same command and it
// continues where it stopped. Raw output goes to backtest/data/ (gitignored).
//
//   bun src/pull.ts logs [--source pinax|official|orbitflare] [--from B] [--to B] [--span N]
//       Swap, Mint and Burn logs of every pool in POOLS, one multi-address filter, adaptive block spans.
//       Block timestamps come from the log's blockTimestamp (Pinax, OrbitFlare); when the source reports 0
//       (official RPC) they are interpolated per block between the chunk's two boundary headers.
//   bun src/pull.ts state [--every MIN] [--from TS] [--to TS]
//       Archive eth_call samples on OrbitFlare every MIN minutes (default 60): slot0, liquidity, the newest
//       observation, and the initialized-tick liquidity profile within ±SAMPLE_RANGE ticks of the live tick.
//   bun src/pull.ts chainlink
//       Chainlink ETH/USD AnswerUpdated logs (QuoteDepth's feed leg).
//   bun src/pull.ts basefee [--source official]
//       baseFeePerGas at every archive sample block (data/state/basefee.jsonl).
//   bun src/pull.ts verify [--every K]
//       Recounts every K-th completed Pinax chunk against the official RPC.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scrub } from "./env";
import { encodeLog, listChunks, type RawLog, TOPIC } from "./logs";
import { CHAINLINK_ETH_USD, POOLS, WINDOW } from "./pools";
import { endpointByName, hex, orbitflare, official, Rpc, RpcError } from "./rpc";
import { pullState } from "./state";

export const DATA_DIR = join(import.meta.dir, "..", "data");

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const log = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${scrub(msg)}`);

type Header = { number: string; timestamp: string };

async function blockTs(rpc: Rpc, block: number): Promise<number> {
  const { result } = await rpc.call<Header>("eth_getBlockByNumber", [hex(block), false]);
  return Number.parseInt(result.timestamp, 16);
}

/** Per-block timestamps for a chunk: real ones when the source has them, else linear between boundary headers. */
async function timestampsFor(rpc: Rpc, raws: RawLog[], from: number, to: number): Promise<(b: number) => number> {
  const real = new Map<number, number>();
  let missing = false;
  for (const r of raws) {
    const ts = r.blockTimestamp ? Number.parseInt(r.blockTimestamp, 16) : 0;
    if (ts > 0) real.set(Number.parseInt(r.blockNumber, 16), ts);
    else missing = true;
  }
  if (!missing) return (b) => real.get(b)!;
  const [ta, tb] = [await blockTs(rpc, from), await blockTs(rpc, to)];
  return (b) => real.get(b) ?? ta + Math.floor(((b - from) * (tb - ta)) / Math.max(1, to - from));
}

async function pullLogs(): Promise<void> {
  const source = arg("source", "pinax")!;
  const from = Number(arg("from", String(WINDOW.fromBlock)));
  const to = Number(arg("to", String(WINDOW.toBlock)));
  let span = Number(arg("span", "150000"));
  // Per-call targets: Pinax's upstream gives up near 15 s; dense stretches pay ~2-3 s of fixed latency per call,
  // so larger responses pull faster there.
  const maxMs = Number(arg("max-ms", "8000"));
  const maxBytes = Number(arg("max-mb", "10")) * 1_000_000;
  // Parallel pullers each write their own directory (logs/<out>); the replay merges every pinax* directory.
  const dir = join(DATA_DIR, "logs", arg("out", source)!);
  mkdirSync(dir, { recursive: true });
  const progress = join(dir, "progress.jsonl");
  const done = listChunks(dir);
  let cursor = done.length ? Math.max(...done.map((c) => c.to)) + 1 : from;
  if (cursor < from) cursor = from;
  const rpc = new Rpc(endpointByName(source));
  const addresses = POOLS.map((p) => p.address.toLowerCase());
  const index = new Map(addresses.map((a, i) => [a, i]));
  // Initialize appears once per pool, at creation: a pull that starts before a pool exists seeds its replay from it.
  const topics = [[TOPIC.swap, TOPIC.mint, TOPIC.burn, TOPIC.initialize]];
  if (source === "official") span = Math.min(span, 2_000_000);
  log(`logs from ${source}: blocks ${cursor}..${to} (${done.length} chunks done), span ${span}`);
  const t0 = Date.now();
  let total = done.reduce((s, c) => s + c.count, 0);
  let sessionLogs = 0;
  let failures = 0;
  while (cursor <= to) {
    const end = Math.min(to, cursor + span - 1);
    let raws: RawLog[];
    let ms: number;
    let bytes: number;
    try {
      const r = await rpc.call<RawLog[]>("eth_getLogs", [
        { address: addresses, topics, fromBlock: hex(cursor), toBlock: hex(end) },
      ]);
      raws = r.result;
      ms = r.ms;
      bytes = r.bytes;
    } catch (err) {
      const e = err as RpcError;
      // A reset or closed connection on a wide query is a size signal too: the server drops oversized responses.
      const dropped = e instanceof RpcError && /ECONNRESET|closed unexpectedly|socket/i.test(e.message);
      if (e instanceof RpcError && (e.tooBig || dropped) && span > 500) {
        span = Math.max(500, Math.floor(span / 2));
        log(`shrink span to ${span}: ${e.message.slice(0, 120)}`);
        continue;
      }
      if (++failures > 20) throw err;
      log(`retry after error: ${scrub(err).slice(0, 200)}`);
      await Bun.sleep(5_000 * Math.min(failures, 6));
      continue;
    }
    failures = 0;
    if (source === "official" && raws.length >= 10_000) {
      span = Math.max(500, Math.floor(span / 2));
      continue;
    }
    const tsOf = await timestampsFor(rpc, raws, cursor, end);
    const lines: string[] = [];
    for (const r of raws) {
      const i = index.get(r.address.toLowerCase());
      if (i === undefined) continue;
      lines.push(encodeLog(r, i, tsOf(Number.parseInt(r.blockNumber, 16))));
    }
    const file = `c${String(cursor).padStart(9, "0")}-${end}.jsonl`;
    const tmp = join(dir, `${file}.tmp`);
    writeFileSync(tmp, lines.length ? `${lines.join("\n")}\n` : "");
    renameSync(tmp, join(dir, file));
    appendFileSync(progress, `${JSON.stringify({ from: cursor, to: end, count: lines.length, ms: Math.round(ms), bytes, file })}\n`);
    total += lines.length;
    sessionLogs += lines.length;
    const el = (Date.now() - t0) / 1000;
    const pct = (100 * (end - from + 1)) / (to - from + 1);
    log(
      `${cursor}-${end} ${lines.length} logs ${(ms / 1000).toFixed(1)} s ${(bytes / 1e6).toFixed(1)} MB | ` +
        `${pct.toFixed(1)}% total ${total} | ${(sessionLogs / el).toFixed(0)} logs/s`,
    );
    cursor = end + 1;
    // Grow while responses are small (a call then costs mostly its fixed latency); halve past either target.
    if (bytes < maxBytes / 4 && ms < maxMs * 0.6) span = Math.min(5_000_000, Math.floor(span * 1.5));
    else if (ms > maxMs || bytes > maxBytes) span = Math.max(500, Math.floor(span / 2));
  }
  log(`logs done: ${total} logs in ${listChunks(dir).length} chunks`);
}

async function pullChainlink(): Promise<void> {
  const rpc = new Rpc(endpointByName(arg("source", "pinax")!));
  const dir = join(DATA_DIR, "chainlink");
  mkdirSync(dir, { recursive: true });
  // From the first pool's creation, so USDG depth converts at a real price over every pool's whole history.
  const from = WINDOW.historyFromBlock;
  const to = WINDOW.toBlock;
  const out: { block: number; ts: number; answer: string; roundId: string; updatedAt: number }[] = [];
  let span = 5_000_000;
  for (let a = from; a <= to; ) {
    const b = Math.min(to, a + span - 1);
    let raws: RawLog[];
    try {
      raws = (
        await rpc.call<RawLog[]>("eth_getLogs", [
          { address: CHAINLINK_ETH_USD.aggregator, topics: [TOPIC.answerUpdated], fromBlock: hex(a), toBlock: hex(b) },
        ])
      ).result;
    } catch (err) {
      if (err instanceof RpcError && err.tooBig && span > 10_000) {
        span = Math.floor(span / 2);
        continue;
      }
      throw err;
    }
    for (const r of raws) {
      out.push({
        block: Number.parseInt(r.blockNumber, 16),
        ts: r.blockTimestamp ? Number.parseInt(r.blockTimestamp, 16) : 0,
        answer: BigInt.asIntN(256, BigInt(r.topics[1]!)).toString(),
        roundId: BigInt(r.topics[2]!).toString(),
        updatedAt: Number(BigInt(r.data)),
      });
    }
    log(`chainlink ${a}-${b}: ${raws.length} updates`);
    a = b + 1;
  }
  writeFileSync(join(dir, "eth_usd.json"), JSON.stringify(out));
  log(`chainlink done: ${out.length} updates`);
}

/** Recounts completed chunks against the official RPC (10k logs per call cap: splits as needed). */
async function verify(): Promise<void> {
  const every = Number(arg("every", "10"));
  const source = arg("source", "pinax")!;
  const dir = join(DATA_DIR, "logs", source);
  const outFile = join(DATA_DIR, "logs", `verify-${source}.jsonl`);
  const seen = new Set<number>();
  if (existsSync(outFile)) {
    for (const l of readFileSync(outFile, "utf8").split("\n")) if (l.trim()) seen.add(JSON.parse(l).from as number);
  }
  const rpc = new Rpc(official());
  const addresses = POOLS.map((p) => p.address.toLowerCase());
  const topics = [[TOPIC.swap, TOPIC.mint, TOPIC.burn]];
  const chunks = listChunks(dir).filter((_, i) => i % every === 0);
  for (const c of chunks) {
    if (seen.has(c.from)) continue;
    let count = 0;
    const stack: [number, number][] = [[c.from, c.to]];
    while (stack.length) {
      const [a, b] = stack.pop()!;
      try {
        const r = await rpc.call<RawLog[]>("eth_getLogs", [{ address: addresses, topics, fromBlock: hex(a), toBlock: hex(b) }]);
        if (r.result.length >= 10_000 && b > a) {
          const m = Math.floor((a + b) / 2);
          stack.push([m + 1, b], [a, m]);
          continue;
        }
        count += r.result.length;
      } catch (err) {
        if (err instanceof RpcError && b > a) {
          const m = Math.floor((a + b) / 2);
          stack.push([m + 1, b], [a, m]);
          continue;
        }
        throw err;
      }
    }
    const ok = count === c.count;
    appendFileSync(outFile, `${JSON.stringify({ from: c.from, to: c.to, pinax: c.count, official: count, ok })}\n`);
    log(`verify ${c.from}-${c.to}: ${source} ${c.count} official ${count} ${ok ? "OK" : "MISMATCH"}`);
  }
}

/**
 * baseFeePerGas at every archive sample block (one header read each; resumable). Writes data/state/basefee.jsonl:
 * {block, ts, baseFee} with baseFee in wei. The keeper budget and the bounty bounds are sized from this series.
 */
async function pullBaseFee(): Promise<void> {
  const rpc = new Rpc(endpointByName(arg("source", "official")!));
  const dir = join(DATA_DIR, "state");
  const file = join(dir, "basefee.jsonl");
  const seen = new Set<number>();
  if (existsSync(file)) for (const l of readFileSync(file, "utf8").split("\n")) if (l.trim()) seen.add((JSON.parse(l) as { block: number }).block);
  const { readdirSync } = await import("node:fs");
  const blocks = new Set<number>();
  for (const f of readdirSync(dir).filter((x) => x.startsWith("samples-") && x.endsWith(".jsonl"))) {
    for (const l of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!l) continue;
      const m = /"block":(\d+)/.exec(l.slice(0, 120));
      if (m) blocks.add(Number(m[1]));
    }
  }
  const todo = [...blocks].filter((b) => !seen.has(b)).sort((a, b) => a - b);
  log(`basefee: ${blocks.size} sample blocks, ${todo.length} to read`);
  let n = 0;
  for (const b of todo) {
    const { result } = await rpc.call<{ timestamp: string; baseFeePerGas?: string }>("eth_getBlockByNumber", [hex(b), false]);
    const row = { block: b, ts: Number.parseInt(result.timestamp, 16), baseFee: Number.parseInt(result.baseFeePerGas ?? "0x0", 16) };
    appendFileSync(file, `${JSON.stringify(row)}\n`);
    if (++n % 200 === 0) log(`basefee ${n}/${todo.length}`);
  }
  log(`basefee done: ${seen.size + n} rows`);
}

async function main() {
  const mode = process.argv[2];
  if (mode === "logs") return pullLogs();
  if (mode === "chainlink") return pullChainlink();
  if (mode === "verify") return verify();
  if (mode === "basefee") return pullBaseFee();
  if (mode === "state") {
    // OrbitFlare by default; a second sampler can run on Pinax's archive eth_call over a later stretch
    // (--source pinax --from-k K --suffix b) while the first is capped with --to.
    const fromK = arg("from-k");
    return pullState(new Rpc(arg("source") ? endpointByName(arg("source")!) : orbitflare()), {
      everyMin: Number(arg("every", "60")),
      fromTs: WINDOW.fromTs,
      toTs: Number(arg("to", String(WINDOW.toTs))),
      dir: join(DATA_DIR, "state"),
      log,
      ...(fromK ? { fromK: Number(fromK), suffix: arg("suffix", "b")! } : {}),
    });
  }
  console.error("usage: bun src/pull.ts logs|state|chainlink|verify [options]");
  process.exit(2);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(scrub(err));
    process.exit(1);
  });
}
