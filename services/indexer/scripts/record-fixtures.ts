// Records real, read-only mainnet responses as test fixtures (services/indexer/test/fixtures/*.json).
//
//   bun scripts/record-fixtures.ts [--out <dir>]
//
// Keyless: it talks only to the official RPC (explicit User-Agent, paced), so no key can end up in a fixture. Every value
// written is chain data (logs, headers, eth_call results); no URL is written. Block numbers are written as decimal
// strings and timestamps as numbers.

import { decodeFunctionResult, encodeFunctionData, numberToHex, parseAbi, type Hex } from "viem";
import { MAINNET, PONS, TOKENS, UNISWAP } from "@sagitta/config";
import { blockNumber, ethCall, getBlockHeader, getLogs, officialUpstream, type BlockHeader, type RpcLog } from "../src/rpc";
import { ERC20_ABI, POOL_ABI, SWAP_TOPIC } from "../src/uniswap/abi";
import { ANSWER_UPDATED_TOPIC, PROXY_ABI } from "../src/chainlink/abi";
import { targetSqrtPrice } from "../src/uniswap/depth";
import { EIP2935_HISTORY } from "../src/reorg";

const outArg = process.argv.indexOf("--out");
const OUT = outArg > 0 ? new URL(`file://${process.argv[outArg + 1]!.replace(/\/?$/, "/")}`) : new URL("../test/fixtures/", import.meta.url);
const u = officialUpstream({ minIntervalMs: 400 });

const QUOTER_ABI = parseAbi([
  "struct QuoteExactOutputSingleParams { address tokenIn; address tokenOut; uint256 amount; uint24 fee; uint160 sqrtPriceLimitX96; }",
  "function quoteExactOutputSingle(QuoteExactOutputSingleParams params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

type AnyAbi = typeof POOL_ABI | typeof ERC20_ABI | typeof PROXY_ABI;
async function read(abi: AnyAbi, to: Hex, fn: string, args: readonly unknown[] = [], block: number | "latest" = "latest"): Promise<unknown> {
  // viem's generics can't follow a runtime function name; the fixture only needs the decoded values.
  const data = encodeFunctionData({ abi, functionName: fn, args } as never);
  return decodeFunctionResult({ abi, functionName: fn, data: await ethCall(u, to, data, block) } as never);
}

const headerJson = (h: BlockHeader) => ({ number: String(h.number), hash: h.hash, parentHash: h.parentHash, timestamp: h.timestamp });

async function headersOf(logs: RpcLog[]) {
  const out = [];
  for (const n of [...new Set(logs.map((l) => Number(BigInt(l.blockNumber))))]) {
    const h = await getBlockHeader(u, n);
    if (!h) throw new Error(`no header for block ${n}`);
    out.push(headerJson(h));
  }
  return out;
}

/** First block whose timestamp is >= ts, by binary search over headers. */
async function blockAt(ts: number, head: BlockHeader): Promise<number> {
  let lo = Math.max(1, head.number - Math.ceil(((head.timestamp - ts) / MAINNET.blockTime) * 2));
  let hi = head.number;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const h = await getBlockHeader(u, mid);
    if (!h) throw new Error(`no header for block ${mid}`);
    if (h.timestamp < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function logsIn(address: Hex, topic: Hex, from: number, to: number, span = 200_000): Promise<RpcLog[]> {
  const out: RpcLog[] = [];
  for (let a = from; a <= to; a += span) {
    out.push(...(await getLogs(u, { addresses: [address], topic0: [topic], fromBlock: a, toBlock: Math.min(a + span - 1, to) })));
  }
  return out;
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 1) + "\n";
const write = (name: string, v: unknown) => Bun.write(new URL(name, OUT), json(v));

const head = await blockNumber(u);
const tip = (await getBlockHeader(u, head - 20))!;
console.log(`head ${head}; recording at or below ${tip.number}`);

// ---------- Uniswap V3: PONS/WETH 1% ----------
{
  const pool = PONS.tokenPool as Hex;
  const token0 = (await read(POOL_ABI, pool, "token0")) as Hex;
  const token1 = (await read(POOL_ABI, pool, "token1")) as Hex;
  const fee = Number(await read(POOL_ABI, pool, "fee"));
  const tickSpacing = Number(await read(POOL_ABI, pool, "tickSpacing"));
  const wethIsToken0 = token0.toLowerCase() === TOKENS.weth.toLowerCase();
  const coin = wethIsToken0 ? token1 : token0;
  const coinDecimals = Number(await read(ERC20_ABI, coin, "decimals"));
  const symbol = (await read(ERC20_ABI, coin, "symbol")) as string;

  // The newest ~40 swaps, searching back in 50k-block spans.
  const swaps: RpcLog[] = [];
  let to = tip.number;
  for (let i = 0; i < 12 && swaps.length < 40; i++) {
    const from = to - 49_999;
    swaps.unshift(...(await getLogs(u, { addresses: [pool], topic0: [SWAP_TOPIC], fromBlock: from, toBlock: to })));
    to = from - 1;
  }
  const kept = swaps.slice(-40);
  const range = { fromBlock: String(Number(BigInt(kept[0]!.blockNumber))), toBlock: String(Number(BigInt(kept[kept.length - 1]!.blockNumber))) };

  // Pool state at the tip, and QuoterV2's exact cost to push the price ±1% from it (price limit = our target), to check
  // the depth math against.
  const at = tip.number;
  const [sqrtPriceX96, tick] = (await read(POOL_ABI, pool, "slot0", [], at)) as [bigint, number];
  const liquidity = (await read(POOL_ABI, pool, "liquidity", [], at)) as bigint;
  const quotes = [];
  for (const dir of ["up", "down"] as const) {
    const target = targetSqrtPrice(sqrtPriceX96, wethIsToken0, dir === "up" ? 100 : -100);
    // ETH in pushes the coin up; coin in pushes it down.
    const [tokenIn, tokenOut] = dir === "up" ? [TOKENS.weth, coin] : [coin, TOKENS.weth];
    const data = encodeFunctionData({
      abi: QUOTER_ABI,
      functionName: "quoteExactOutputSingle",
      args: [{ tokenIn, tokenOut, amount: 10n ** 40n, fee, sqrtPriceLimitX96: target }],
    });
    const out = await ethCall(u, UNISWAP.v3.quoterV2 as Hex, data, at);
    const [amountIn, sqrtPriceX96After, initializedTicksCrossed] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: "quoteExactOutputSingle", data: out });
    quotes.push({ direction: dir, bps: 100, sqrtPriceLimitX96: target, amountIn, sqrtPriceX96After, initializedTicksCrossed });
  }

  await write("v3-pons-swaps.json", {
    chainId: MAINNET.id,
    recordedFrom: "official",
    pool: { address: pool, token0, token1, fee, tickSpacing, coin, coinDecimals, symbol },
    range,
    logs: kept,
    headers: await headersOf(kept),
    state: { block: String(at), sqrtPriceX96, tick, liquidity, quotes },
  });
  console.log(`v3: ${kept.length} swaps in blocks ${range.fromBlock}-${range.toBlock}`);
}

// ---------- Chainlink ----------
async function feedMeta(proxy: Hex) {
  const phaseId = Number(await read(PROXY_ABI, proxy, "phaseId"));
  const phases: { phase: number; aggregator: Hex }[] = [];
  for (let p = 1; p <= phaseId; p++) phases.push({ phase: p, aggregator: (await read(PROXY_ABI, proxy, "phaseAggregators", [p])) as Hex });
  return {
    proxy,
    description: (await read(PROXY_ABI, proxy, "description")) as string,
    decimals: Number(await read(PROXY_ABI, proxy, "decimals")),
    phaseId,
    aggregator: (await read(PROXY_ABI, proxy, "aggregator")) as Hex,
    phases,
  };
}

// ETH / USD: crypto hours (24/7).
{
  const meta = await feedMeta("0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9");
  const latest = (await read(PROXY_ABI, meta.proxy, "latestRoundData", [], tip.number)) as bigint[];
  const from = tip.number - 400_000;
  const logs = await logsIn(meta.aggregator, ANSWER_UPDATED_TOPIC, from, tip.number);
  await write("chainlink-eth-usd.json", {
    chainId: MAINNET.id,
    recordedFrom: "official",
    feed: { ...meta, schedule: "crypto", heartbeat: 86_400 },
    range: { fromBlock: String(from), toBlock: String(tip.number) },
    latestRoundData: { block: String(tip.number), roundId: latest[0], answer: latest[1], startedAt: latest[2], updatedAt: latest[3] },
    logs,
  });
  console.log(`eth/usd: ${logs.length} rounds`);
}

// Robinhood AAPL / USD: us_equities_24/5, across the weekend of 2026-10-31.
{
  const meta = await feedMeta("0x6B22A786bAa607d76728168703a39Ea9C99f2cD0");
  // Friday 2026-10-30 12:00 UTC to Monday 2026-11-02 12:00 UTC. The documented close is Friday 17:00 ET (21:00 UTC,
  // EDT) and the open Sunday 18:00 ET (23:00 UTC, EST: DST ended that morning).
  const fromTs = Date.UTC(2026, 9, 30, 12) / 1000;
  const toTs = Date.UTC(2026, 10, 2, 12) / 1000;
  const fromBlock = await blockAt(fromTs, tip);
  const toBlock = (await blockAt(toTs, tip)) - 1;
  const logs = await logsIn(meta.aggregator, ANSWER_UPDATED_TOPIC, fromBlock, toBlock, 250_000);
  await write("chainlink-aapl-weekend.json", {
    chainId: MAINNET.id,
    recordedFrom: "official",
    feed: { ...meta, schedule: "us_equities_24/5", heartbeat: 86_400 },
    range: { fromBlock: String(fromBlock), toBlock: String(toBlock), fromTs, toTs },
    logs,
  });
  console.log(`aapl: ${logs.length} rounds in blocks ${fromBlock}-${toBlock}`);
}

// ---------- EIP-2935 canonical hashes (the reorg check's fast path) ----------
{
  const hdrs = [];
  for (const n of [tip.number - 2, tip.number - 1, tip.number]) hdrs.push(headerJson((await getBlockHeader(u, n))!));
  const direct = await ethCall(u, EIP2935_HISTORY, numberToHex(tip.number, { size: 32 }));
  await write("eip2935.json", { chainId: MAINNET.id, recordedFrom: "official", headers: hdrs, direct: { number: String(tip.number), hash: direct } });
  console.log("eip-2935: ok");
}
