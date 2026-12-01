// The launch list the deploy reads (script/Deploy.s.sol's ELYSIUM_LAUNCH_FEEDS: docs/decisions.md, "Deploy"), written
// from config's lists: the 13 Chainlink feeds and the stock tokens of the stock list that pass the listing floor now,
// up to the deploy's cap (the Solana line's launch batch: every qualifying stock token and all 13 feeds, here at most
// the cap less the 13; the rest follow as they qualify, through the box's listings). Each row is the entry feed
// identity fixes (@sagitta/config/feed-identity launchSpecOf): its stem, its Solana source, its class, its decimals and
// its description, so every feed the deploy makes at the SignerSet's predicted address is one the box's checks accept.
// Reads Jupiter's prices and Solana's tip; sends nothing anywhere.
//
//   bun scripts/launch-feeds.ts --out ../../contracts/deployments/99901/launch-feeds.json [--max <stocks>]
//
// JUPITER_API_KEY raises Jupiter's rate and HELIUS_API_KEY gives Solana's tip through Helius (each read by name, never
// printed); without them the keyless rate and the public endpoint serve. The list holds at most the deploy's cap,
// @sagitta/config/elysium ELYSIUM_LAUNCH.maxFeeds (contracts/script/LaunchConfig.sol MAX_LAUNCH_FEEDS: one bootstrap
// transaction carries the whole list, under Elysium's gas cap on a transaction), so the stock tokens stop at the cap
// less the 13 feeds, the most liquid first; --max keeps fewer. A qualifying token past it lists later through the
// timelock, as any new token does, and the run says how many. --out's directory is made when it is missing (no checkout
// holds contracts/deployments/<chain id>/ before the first deploy). Exit 0 when the list was written, 1 when it could
// not be written, 2 when a source could not be read, 64 on bad usage.

import { keyedRpcUrl, SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, SOLANA_RPC, type SolChainlinkFeed, type SolStockToken } from "@sagitta/config/solana";
import { chainlinkEntry, launchSpecOf, stockEntry, type LaunchFeedSpec } from "@sagitta/config/feed-identity";
import { ELYSIUM_LAUNCH } from "@sagitta/config/elysium";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { floorOf, passes, type FloorCheck } from "../src/listings/chores";

/** The most stock tokens a launch list holds beside `feeds`: the deploy's cap (ELYSIUM_LAUNCH.maxFeeds) less the feeds. */
export const launchStockRoom = (feeds: readonly SolChainlinkFeed[]): number => Math.max(0, ELYSIUM_LAUNCH.maxFeeds - feeds.length);

/** The stock tokens whose floor passes, most liquid first (ties by symbol). */
export function qualifying(tokens: readonly SolStockToken[], floor: ReadonlyMap<string, FloorCheck>): SolStockToken[] {
  return tokens.filter((t) => passes(floor.get(t.mint))).sort((a, b) => floor.get(b.mint)!.liquidity - floor.get(a.mint)!.liquidity || (a.symbol < b.symbol ? -1 : 1));
}

/**
 * Writes the launch list to `path`, making its directory first: the deploy reads contracts/deployments/<chain id>/,
 * which no checkout holds before the first deploy writes there.
 */
export function writeLaunchList(path: string, list: readonly LaunchFeedSpec[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(list, null, 2)}\n`);
}

/**
 * The launch list: the 13 Chainlink feeds first, then each stock token whose floor passes, most liquid first (at most
 * `max`, which may not pass the deploy's cap less the feeds: launchStockRoom), each as its entry fixes it.
 */
export function launchList(feeds: readonly SolChainlinkFeed[], tokens: readonly SolStockToken[], floor: ReadonlyMap<string, FloorCheck>, max = launchStockRoom(feeds)): LaunchFeedSpec[] {
  const room = launchStockRoom(feeds);
  if (max > room) throw new RangeError(`at most ${room} stock tokens fit beside the ${feeds.length} feeds: the deploy takes ${ELYSIUM_LAUNCH.maxFeeds} launch feeds (one bootstrap transaction carries them all)`);
  return [...feeds.map((f) => launchSpecOf(chainlinkEntry(f))), ...qualifying(tokens, floor).slice(0, max).map((t) => launchSpecOf(stockEntry(t)))];
}

async function main(): Promise<number> {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: { out: { type: "string" }, max: { type: "string" } }, strict: true });
  if (!values.out) {
    console.error("--out <path> is where the launch list goes (the deploy's ELYSIUM_LAUNCH_FEEDS)");
    return 64;
  }
  const room = launchStockRoom(SOL_CHAINLINK_FEEDS);
  const max = values.max === undefined ? room : Number(values.max);
  if (!(Number.isInteger(max) && max >= 0 && max <= room)) {
    console.error(`--max is a count of stock tokens, at most ${room}: the deploy takes ${ELYSIUM_LAUNCH.maxFeeds} launch feeds with the ${SOL_CHAINLINK_FEEDS.length} Chainlink feeds (LaunchConfig.MAX_LAUNCH_FEEDS)`);
    return 64;
  }
  const helius = SOLANA_RPC.keyed.map((k) => keyedRpcUrl(k, process.env)).find((k) => k !== null);
  const endpoint = helius?.url ?? SOLANA_RPC.public[0]!;
  let slot: bigint;
  let floor: Map<string, FloorCheck>;
  try {
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }), signal: AbortSignal.timeout(20_000) });
    const body = (await res.json()) as { result?: number };
    if (typeof body.result !== "number") throw new Error("getSlot answered no slot");
    slot = BigInt(body.result);
    floor = await floorOf({ jupiterKey: process.env.JUPITER_API_KEY || null }, SOL_STOCK_TOKENS.map((t) => t.mint), slot);
  } catch (err) {
    console.error(`the floor could not be read (${(err as Error).message.split("\n")[0]}): nothing was written`);
    return 2;
  }
  const list = launchList(SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, floor, max);
  try {
    writeLaunchList(values.out, list);
  } catch (err) {
    console.error(`the launch list could not be written to ${values.out} (${(err as Error).message.split("\n")[0]})`);
    return 1;
  }
  const stocks = list.length - SOL_CHAINLINK_FEEDS.length;
  const later = qualifying(SOL_STOCK_TOKENS, floor).length - stocks;
  const past = later > 0 ? `; ${later} more pass the floor and list later through the timelock (the launch list stops at ${SOL_CHAINLINK_FEEDS.length + max} feeds)` : "";
  console.log(`launch list: ${SOL_CHAINLINK_FEEDS.length} Chainlink feeds and ${stocks} stock tokens (of ${SOL_STOCK_TOKENS.length}, at Solana slot ${slot}) written to ${values.out}${past}`);
  return 0;
}

if (import.meta.main) process.exit(await main());
