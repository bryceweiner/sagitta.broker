// The memecoin part of the launch batch (docs/params-elysium.md, "Launch batch"; owner: "the last 15 runners of the 24
// hours before launch day"), after the deploy's second pass and the stock and crypto launch batch (launch-batch.ts):
//
// 1. The runners: GeckoTerminal's trending pools (duration 24h, pages 1 to 5) of `solana`, `robinhood` and `elysium`,
//    read when this runs, so their window is the 24 hours before the run (on launch day the cut is the run itself, not
//    00:00 UTC: docs/decisions.md, "Elysium memecoins"). Every answer is saved beside the plan.
// 2. Each pool classified on chain, never by GeckoTerminal's labels: a pump.fun coin on its canonical WSOL pool, or a Pons
//    V2 coin on its native-ETH pool, each by the signers' own listing rules (src/signer/pool.ts listingRefusal: the
//    canonical pool, the coin's refusals, a stem that names the coin and is not reserved, the pool at least 60 s old); a
//    Montra coin by version 2's rule (packages/sdk montraLaunchRefusal on the hook's own replies: native HYPE, stage at
//    least 2, its early-buy window over), its stem by relayedStemProblem and its pool's age by its Initialize log.
// 3. Ranked by GeckoTerminal's 24 h volume in USD; the top five of each launchpad, a launchpad's unused places to the next
//    highest of the others; fifteen in all. The plan is written (meme-plan.json) and printed.
// 4. Unless --dry-run, each runner listed from this box's keeper key: a relayed coin (Pump.fun, Pons) by
//    SignerSet.deployFeed, a listing round its price signer signs (the /v1/pool request the relay makes for a listing
//    ask, posted by the keeper) and MarketFactory.createPoolFeedMarket; a Montra coin by V4MarketFactory.createV4Market
//    (version 2), seeded with a proof of its pool's slot0 taken now; then $SAGITTA's own market, through the bootstrap's
//    house pin, once its early-buy window is over. A runner already listed is skipped, so a run may be repeated.
//
//   bun services/box/scripts/meme-batch.ts [--plan <file>] [--out <dir>] [--record <file>] [--only <networks>]
//                                          [--per <n>] [--total <n>] [--no-house] [--dry-run] [--fork]
//
// --plan lists a reviewed plan instead of reading the runners again; --out is where a new plan and GeckoTerminal's
// answers go (default ./meme-batch-<stamp>); --record names a deployment record file in place of packages/config's (a
// rehearsal's); --only reads only these networks (comma-separated); --per and --total change the rule's 5 and 15 (the
// rehearsal lists one Montra coin); --no-house leaves $SAGITTA's market out; --dry-run prints the plan and what would be
// sent, and sends nothing; --fork is the rehearsal's (an anvil fork only, refused elsewhere): each Montra pool's slot0
// word is written back before it is proven, so anvil's eth_getProof holds it, and the proof's headers are rebuilt and
// certified at the fork's hash source (scripts/lib/fork-proof.ts).
// It runs as the API box's keeper, beside its price signer, with the box stopped (as launch-batch.ts: the same keeper
// key; a sending run refuses while the box answers on its port). Environment: the box's (BOX_NETWORK, KEEPER_PRIVATE_KEY,
// the Elysium upstreams, ELYSIUM_SIGNER_SOCKET, HELIUS_API_KEY or ELYSIUM_SOLANA_RPC_URL, ELYSIUM_RH_RPC_URL); a dry run
// needs none of it (public endpoints).
// Exit codes: 0 the plan listed (or printed), 1 some runner did not list, 64 bad usage, 78 a bad environment or record.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { PoolKey } from "@sagitta/config";
import { parseElysiumDeployment, type ElysiumDeployment } from "@sagitta/config/deployments";
import { ELYSIUM_DEPLOYMENT } from "@sagitta/config/deployments/99901";
import { ELYSIUM_TESTNET_DEPLOYMENT } from "@sagitta/config/deployments/99801";
import { MONTRA } from "@sagitta/config/elysium";
import { ORIGINS, type OriginKey, poolDescription, poolSource, poolWordOf, type RelayedOriginKey } from "@sagitta/config/origins";
import { WSOL } from "@sagitta/config/solana";
import {
  coinKey,
  feedId,
  getRpcBlock,
  type HeaderAdapter,
  latestPair,
  marketFactoryAbi,
  MONTRA_HOOK_ABI,
  montraLaunchKey,
  montraLaunchRefusal,
  montraRefusalText,
  nodeHeaders,
  poolId,
  type ProofRpc,
  proveSlot0,
  registryAbi,
  relayedStemProblem,
  signerSetAbi,
  tx,
  v4MarketFactoryAbi,
  v4Slots,
} from "@sagitta/sdk";
import { type Address, BaseError, type Chain, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodeFunctionData, getAddress, type Hex, isAddress, keccak256, stringToHex, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ConfigError, loadConfig, type BoxConfig } from "../src/config";
import { createLogger, errorMessage } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { isSolanaUpstreamFault } from "../src/rpc/errors";
import { bindRpc as bindEvm, type LogFilter } from "../src/rpc/logs";
import { bindRpc as bindSolana } from "../src/rpc/solana";
import { boxTransport, elysium, elysiumTestnet } from "../src/rpc/viem";
import { liveElysiumReads, type ElysiumReads } from "../src/signer/chain";
import { SignerClient, type SignerApi } from "../src/signer/client";
import { blockAtOrBefore, erc20SymbolBytes, type EvmCalls, ponsCanonical } from "../src/signer/pons";
import { LISTING_AGE_S, listingRefusal, type PoolSources, stemOfSymbol } from "../src/signer/pool";
import type { RoundJson } from "../src/signer/protocol";
import { coinSymbolBytes, LedgerReader, metaplexMetadata, pumpswapCanonical } from "../src/signer/pumpswap";
import { keeperPoster } from "./first-rounds";
import { boxRunning } from "./launch-batch";

const USAGE =
  "usage: bun services/box/scripts/meme-batch.ts [--plan <file>] [--out <dir>] [--record <file>] [--only solana,robinhood,elysium] [--per <n>] [--total <n>] [--no-house] [--dry-run] [--fork]";

/** GeckoTerminal's public API: the trending pools both reference lines' runners read, paced under its public rate (it answers 429 at one call every 2.5 s). */
export const GECKO = { api: "https://api.geckoterminal.com/api/v2", duration: "24h", pages: 5, spacingMs: 4_000, retryMs: 20_000 } as const;
/** The owner's rule (docs/params-elysium.md, "Launch batch"): five per launchpad, fifteen in all. */
export const RULE = { perLaunchpad: 5, total: 15 } as const;
/** A relayed coin's listing round: asked for every 2 s until it is signed, for at most this long. */
export const LISTING_ROUND_MS = 180_000;
/** A pool feed's round lists as it is while it is at most this old (the relay's listing-round rule). */
export const LIST_ON_ROUND_S = 600;
const NETWORKS = ["solana", "robinhood", "elysium"] as const satisfies readonly OriginKey[];
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
/** Uniswap v4's Initialize(id, ...): a Montra pool's birth on Elysium's PoolManager. */
const V4_INITIALIZE = keccak256(stringToHex("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"));

/** One trending pool as GeckoTerminal answered it (its own words: only the volume ranks, the chain classifies). */
export interface GeckoPool {
  readonly network: OriginKey;
  readonly page: number;
  readonly position: number;
  readonly pool: string;
  readonly name: string;
  readonly base: string;
  readonly quote: string;
  readonly dex: string;
  readonly volumeUsdH24: number;
}

/** A trending page's pools, in its order. */
export function geckoPools(network: OriginKey, page: number, body: unknown): GeckoPool[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error(`GeckoTerminal's ${network} page ${page} has no data list`);
  return data.map((row, i) => {
    const d = row as { attributes?: Record<string, unknown>; relationships?: Record<string, { data?: { id?: string } }> };
    const a = d.attributes ?? {};
    const tokenOf = (rel: string) => String(d.relationships?.[rel]?.data?.id ?? "").replace(new RegExp(`^${network}_`), "");
    const vol = Number((a.volume_usd as { h24?: unknown } | undefined)?.h24 ?? 0);
    return { network, page, position: i + 1, pool: String(a.address ?? ""), name: String(a.name ?? ""), base: tokenOf("base_token"), quote: tokenOf("quote_token"), dex: tokenOf("dex"), volumeUsdH24: Number.isFinite(vol) ? vol : 0 };
  });
}

/** Reads pages 1 to `pages` of each network's trending pools (duration 24h), each answer handed to `save` as it came. */
export async function readTrending(o: {
  readonly networks: readonly OriginKey[];
  readonly pages?: number;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly save?: (name: string, text: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}): Promise<GeckoPool[]> {
  const fetchFn = o.fetch ?? ((u, i) => globalThis.fetch(u, i));
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const pools: GeckoPool[] = [];
  let first = true;
  for (const network of o.networks) {
    for (let page = 1; page <= (o.pages ?? GECKO.pages); page++) {
      const url = `${GECKO.api}/networks/${network}/trending_pools?duration=${GECKO.duration}&page=${page}`;
      for (let attempt = 0; ; attempt++) {
        if (!first) await sleep(GECKO.spacingMs);
        first = false;
        const res = await fetchFn(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
        if ((res.status === 429 || res.status >= 500) && attempt < 4) {
          o.log?.(`GeckoTerminal answered ${res.status} for ${network} page ${page}: again in ${GECKO.retryMs / 1000} s`);
          await sleep(GECKO.retryMs);
          continue;
        }
        if (!res.ok) throw new Error(`GeckoTerminal answered ${res.status} for ${network} page ${page}`);
        const text = await res.text();
        o.save?.(`${network}-${page}.json`, text);
        pools.push(...geckoPools(network, page, JSON.parse(text)));
        break;
      }
    }
  }
  return pools;
}

/** A pool that passes its launchpad's rules on chain: the coin, its stem and (relayed coins) its pool feed's description. */
export interface Runner {
  readonly origin: OriginKey;
  readonly launchpad: string;
  /** A PumpSwap pool account (base58) or a v4 PoolId (lower-case hex). */
  readonly pool: string;
  /** The coin: a mint, or an address. */
  readonly coin: string;
  readonly stem: string;
  /** The pool feed's description ("STEM / SOL", "STEM / ETH"); null for a Montra coin, which lists on its own pool. */
  readonly description: string | null;
  /** The Montra launch key (Montra coins), else null. */
  readonly key: PoolKey | null;
  readonly volumeUsdH24: number;
  /** GeckoTerminal's name of the pool and where it stood (shown only). */
  readonly name: string;
  readonly page: number;
  readonly position: number;
}

export type Classified = Runner | { readonly refused: string };

/** Where the classification reads each chain, and the time it holds the rules to (a grid second of the read). */
export interface ClassifyDeps {
  /** Solana (a Pump.fun pool, its mint and history) and Robinhood Chain (a Pons record), as the signer reads them. */
  readonly sources: PoolSources;
  /**
   * Elysium: Montra's hook, the coin's symbol and the pool's Initialize log (`getLogs`, the box's bound RPC, splits a
   * span into each upstream's eth_getLogs limit; without it one eth_getLogs is asked).
   */
  readonly elysium: (EvmCalls & { getLogs?: (f: LogFilter) => Promise<readonly { removed?: boolean }[]> }) | null;
  /** The rules' time T: a pool must be LISTING_AGE_S old at T. */
  readonly T: number;
  /** Elysium's head and its block time (the early-buy window), and the last block at or before T − LISTING_AGE_S. */
  readonly elysiumHead?: bigint;
  readonly elysiumNow?: number;
  readonly elysiumBefore?: bigint;
}

const refuse = (refused: string): Classified => ({ refused });
const runnerOf = (p: GeckoPool, r: Omit<Runner, "origin" | "launchpad" | "volumeUsdH24" | "name" | "page" | "position">): Runner => ({
  origin: p.network,
  launchpad: ORIGINS[p.network].launchpad,
  ...r,
  volumeUsdH24: p.volumeUsdH24,
  name: p.name,
  page: p.page,
  position: p.position,
});

/** Whether `p` is a runner by its launchpad's rules, read on chain (see the file's notes), or why not. */
export async function classify(p: GeckoPool, d: ClassifyDeps): Promise<Classified> {
  if (p.network === "solana") {
    // pump.fun's graduation pool of its coin in WSOL: GeckoTerminal's tokens only name the candidate whose canonical
    // pool is derived; the pool's own account, read on Solana, decides (listingRefusal)
    const coin = p.quote === WSOL.mint ? p.base : p.base === WSOL.mint ? p.quote : null;
    if (!coin) return refuse("not quoted in wrapped SOL");
    let canonical: string;
    try {
      canonical = pumpswapCanonical(coin, WSOL.mint).pool;
    } catch {
      return refuse(`${coin} is not a mint address`);
    }
    if (canonical !== p.pool) return refuse("not pump.fun's graduation pool of its coin in WSOL");
    const reader = d.sources.solana;
    if (!reader) return refuse("this run reads no Solana");
    const mint = await reader.account(coin);
    if (!mint) return refuse(`the mint ${coin} does not read`);
    const meta = await reader.account(metaplexMetadata(coin));
    const symbol = coinSymbolBytes(mint.data, meta?.data ?? null);
    const stem = symbol ? stemOfSymbol(symbol) : "";
    if (!stem) return refuse(`the coin ${coin} has no symbol that gives a stem`);
    const description = poolDescription(stem, "solana")!;
    const v = await listingRefusal(d.sources, "solana", p.pool, description, d.T);
    if ("refused" in v) return refuse(v.refused);
    return runnerOf(p, { pool: p.pool, coin: v.coin, stem, description, key: null });
  }
  if (p.network === "robinhood") {
    if (!HEX32.test(p.pool)) return refuse("not a Uniswap v4 pool (a Pons V2 coin's pool is one)");
    const rpc = d.sources.robinhood;
    if (!rpc) return refuse("this run reads no Robinhood Chain");
    const id = p.pool.toLowerCase() as Hex;
    const c = await ponsCanonical(rpc, id);
    if ("refused" in c) return refuse(c.refused);
    const symbol = await erc20SymbolBytes(rpc, c.coin);
    const stem = symbol ? stemOfSymbol(symbol) : "";
    if (!stem) return refuse(`the coin ${c.coin} has no symbol that gives a stem`);
    const description = poolDescription(stem, "robinhood")!;
    const v = await listingRefusal(d.sources, "robinhood", id, description, d.T);
    if ("refused" in v) return refuse(v.refused);
    return runnerOf(p, { pool: id, coin: getAddress(c.coin), stem, description, key: null });
  }
  // Montra: version 2's own rule on the hook's replies (native HYPE, stage at least 2, the early-buy window over)
  if (!HEX32.test(p.pool)) return refuse("not a Uniswap v4 pool (a Montra coin's pool is one)");
  const ely = d.elysium;
  if (!ely) return refuse("this run reads no Elysium");
  const id = p.pool.toLowerCase() as Hex;
  const cand = [p.base, p.quote].filter((t) => isAddress(t, { strict: false })).find((t) => poolId(montraLaunchKey(getAddress(t))) === id);
  if (!cand) return refuse("not a coin's Montra launch pool in native HYPE");
  const coin = getAddress(cand);
  const call = (functionName: "poolKey" | "quoteOf" | "poolConfig") =>
    ely.call<Hex>("eth_call", [{ to: MONTRA.hook, data: encodeFunctionData({ abi: MONTRA_HOOK_ABI, functionName, args: [id] }) }, "latest"]).catch(() => null);
  const [poolKey, quoteOf, poolConfig] = [await call("poolKey"), await call("quoteOf"), await call("poolConfig")];
  const now = d.elysiumNow ?? Number(BigInt((await getRpcBlock(ely, "latest")).timestamp as string));
  const bad = montraLaunchRefusal(coin, { poolKey, quoteOf, poolConfig }, now);
  if (bad) return refuse(montraRefusalText(bad));
  const symbol = await erc20SymbolBytes(ely, coin);
  const stem = symbol ? stemOfSymbol(symbol) : "";
  if (!stem) return refuse(`the coin ${coin} has no symbol that gives a stem`);
  const reserved = relayedStemProblem(stem);
  if (reserved) return refuse(reserved);
  const before = d.elysiumBefore ?? (await blockAtOrBefore(ely, d.T - LISTING_AGE_S, 16_384n));
  const head = d.elysiumHead ?? BigInt((await getRpcBlock(ely, "latest")).number as string);
  const filter = { address: MONTRA.poolManager as Address, topics: [V4_INITIALIZE, id] as const, fromBlock: before + 1n, toBlock: head };
  const logs =
    head <= before
      ? []
      : ely.getLogs
        ? await ely.getLogs(filter)
        : await ely.call<{ removed?: boolean }[]>("eth_getLogs", [{ ...filter, fromBlock: `0x${filter.fromBlock.toString(16)}`, toBlock: `0x${head.toString(16)}` }]);
  if ((logs ?? []).some((l) => !l.removed)) return refuse(`the pool was not ${LISTING_AGE_S} s old at ${d.T} (initialized after block ${before})`);
  return runnerOf(p, { pool: id, coin, stem, description: null, key: montraLaunchKey(coin) });
}

/**
 * The owner's rule on the eligible runners: ranked by 24 h volume (highest first), each coin once (by its canonical
 * pool, the only one that passes); the top `per` of each launchpad, then the unused places to the next highest of the
 * others, `total` in all. Returned in ranking order.
 */
export function pickRunners(eligible: readonly Runner[], per: number = RULE.perLaunchpad, total: number = RULE.total): Runner[] {
  const seen = new Set<string>();
  const ranked = [...eligible]
    .sort((a, b) => b.volumeUsdH24 - a.volumeUsdH24 || a.page - b.page || a.position - b.position)
    .filter((r) => {
      const k = `${r.origin}:${r.coin.toLowerCase()}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  const picked = new Set<Runner>();
  for (const origin of NETWORKS) for (const r of ranked.filter((x) => x.origin === origin).slice(0, per)) picked.add(r);
  for (const r of ranked) {
    if (picked.size >= total) break;
    picked.add(r);
  }
  return ranked.filter((r) => picked.has(r)).slice(0, total);
}

/** The plan as written to meme-plan.json and reviewed before any listing transaction. */
export interface Plan {
  readonly rule: string;
  /** When the runners were read: their window is the 24 hours before it. */
  readonly readAt: string;
  readonly T: number;
  readonly networks: readonly OriginKey[];
  readonly per: number;
  readonly total: number;
  readonly runners: readonly Runner[];
  readonly refused: readonly { network: OriginKey; pool: string; name: string; volumeUsdH24: number; why: string }[];
  readonly answers: readonly string[];
}

export const RULE_TEXT =
  "GeckoTerminal's trending pools (duration 24h, pages 1 to 5) read at the run, so the 24 hours before it; each classified on chain; ranked by 24 h volume in USD; the top five of each launchpad, unused places to the next highest of the others; fifteen in all (docs/params-elysium.md, \"Launch batch\")";

/** Reads, classifies and picks: the plan (the caller writes it). */
export async function planRunners(o: {
  readonly networks: readonly OriginKey[];
  readonly deps: ClassifyDeps;
  readonly pools: readonly GeckoPool[];
  readonly per?: number;
  readonly total?: number;
  readonly answers?: readonly string[];
  readonly log?: (line: string) => void;
  readonly readAt?: string;
  /** The house token ($SAGITTA): its own market lists beside the batch, never in it. */
  readonly house?: string | null;
}): Promise<Plan> {
  const eligible: Runner[] = [];
  const refused: Plan["refused"][number][] = [];
  const done = new Set<string>();
  for (const p of o.pools) {
    const k = `${p.network}:${p.pool.toLowerCase()}`;
    if (done.has(k)) continue;
    done.add(k);
    let c: Classified;
    try {
      c = await classify(p, o.deps);
    } catch (err) {
      c = { refused: `a read failed: ${errorMessage(err).split("\n")[0]}` };
    }
    if (!("refused" in c) && o.house && c.coin.toLowerCase() === o.house.toLowerCase()) c = { refused: "the house token: its own market lists beside the batch, not in it" };
    if ("refused" in c) refused.push({ network: p.network, pool: p.pool, name: p.name, volumeUsdH24: p.volumeUsdH24, why: c.refused });
    else {
      eligible.push(c);
      o.log?.(`eligible: ${c.launchpad} ${c.stem} (${c.pool}), $${Math.round(c.volumeUsdH24).toLocaleString("en-US")} in 24 h`);
    }
  }
  const per = o.per ?? RULE.perLaunchpad;
  const total = o.total ?? RULE.total;
  return { rule: RULE_TEXT, readAt: o.readAt ?? new Date().toISOString(), T: o.deps.T, networks: o.networks, per, total, runners: pickRunners(eligible, per, total), refused, answers: o.answers ?? [] };
}

/** The plan as lines: one per runner, then the refusals by count. */
export function planText(plan: Plan): string[] {
  const lines = [`${plan.runners.length} runners (read at ${plan.readAt}, the 24 hours before it; ${plan.per} per launchpad, ${plan.total} in all):`];
  plan.runners.forEach((r, i) => {
    const what = r.description ? `pool feed "${r.description}"` : `Montra pool ${r.pool}`;
    lines.push(`${String(i + 1).padStart(2)}. ${r.launchpad.padEnd(8)} ${r.stem.padEnd(12)} $${Math.round(r.volumeUsdH24).toLocaleString("en-US").padStart(12)}  ${what}  coin ${r.coin}  pool ${r.pool}`);
  });
  const byPad = (o: OriginKey) => plan.runners.filter((r) => r.origin === o).length;
  lines.push(`by launchpad: ${NETWORKS.filter((n) => plan.networks.includes(n)).map((n) => `${ORIGINS[n].launchpad} ${byPad(n)}`).join(", ")}; ${plan.refused.length} pools refused`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------------------------------------------

/** What a listing needs: the record, the keeper's clients, the price signer, the proofs' headers. */
export interface ListDeps {
  readonly record: ElysiumDeployment;
  readonly chain: Chain;
  readonly keeper: Address;
  /** A contract write from the keeper's key, resolved once mined (throws when it reverts). */
  readonly send: (to: Address, data: Hex, value?: bigint) => Promise<Hex>;
  readonly read: <T>(to: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]) => Promise<T>;
  readonly code: (at: Address) => Promise<Hex | undefined>;
  /** The feeds' newest rounds (signer/chain.ts). */
  readonly reads: Pick<ElysiumReads, "feed">;
  /** The box's price signer (a relayed coin's listing round), or null when none is reachable. */
  readonly signer: SignerApi | null;
  /** Posts a signed round as the keeper (first-rounds.ts keeperPoster). */
  readonly post: (feed: Address, round: RoundJson, signature: Hex) => Promise<Hex>;
  /** Elysium for the proofs (eth_getProof and headers). */
  readonly proofRpc: ProofRpc;
  readonly headers: HeaderAdapter;
  /** Rehearsal only (--fork): run before a Montra pool is proven. */
  readonly beforeProof?: (id: Hex) => Promise<void>;
  readonly log: (line: string) => void;
  readonly dryRun: boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly listingRoundMs?: number;
}

/** The revert a read or a send met, by its error's name and arguments when the ABI knows it. */
function revertText(err: unknown): string {
  if (err instanceof BaseError) {
    const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError && r.data?.errorName) return `${r.data.errorName}(${(r.data.args ?? []).map(String).join(", ")})`;
    return err.shortMessage;
  }
  return errorMessage(err).split("\n")[0]!;
}

/** A relayed coin: its feed deployed, a listing round signed and posted, then createPoolFeedMarket. Returns the note. */
export async function listRelayed(r: Runner, d: ListDeps): Promise<string> {
  if (r.origin === "elysium" || !r.description) throw new Error(`${r.stem} is not a relayed coin`);
  const origin = r.origin as RelayedOriginKey;
  const word = poolWordOf(origin, r.pool);
  if (!word) throw new Error(`${r.pool} is not a ${origin} pool`);
  const source = poolSource(origin, word);
  const { signerSet, registry, factory } = d.record.core;
  const label = `${r.launchpad} ${r.stem} ("${r.description}")`;
  const feed = getAddress(await d.read<Address>(signerSet, signerSetAbi, "predictFeed", [source, 18, r.description]));
  const id = feedId(feed);
  const nonce = BigInt(await d.read<number | bigint>(registry, registryAbi, "listingNonce", [id]));
  if (nonce > 0n) return `${label}: already listed (feed ${feed}, ${nonce} listing(s))`;
  const held = await d.read<Hex>(registry, registryAbi, "poolFeedOf", [source]);
  if (!/^0x0{64}$/.test(held) && held.toLowerCase() !== id.toLowerCase()) return `${label}: refused, the pool's one feed is another (${held})`;
  if (d.dryRun) return `${label}: would deploy feed ${feed} (SignerSet.deployFeed), post its listing round and list it (createPoolFeedMarket)`;
  const code = await d.code(feed);
  if (!code || code === "0x") {
    await d.send(signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "deployFeed", args: [source, 18, r.description] }));
    d.log(`${label}: feed ${feed} deployed`);
  }
  // the listing round: the feed's own when fresh enough to list on, else one the signer signs after the listing rules
  const now = d.now ?? (() => Math.floor(Date.now() / 1000));
  const latest = (await d.reads.feed(feed)).latest;
  if (!latest || now() - Number(latest.observedAt) > LIST_ON_ROUND_S) {
    if (!d.signer) throw new Error(`${label}: no price signer to sign its listing round`);
    const sleep = d.sleep ?? ((ms: number) => Bun.sleep(ms));
    const end = Date.now() + (d.listingRoundMs ?? LISTING_ROUND_MS);
    let why = "nothing signed";
    for (;;) {
      const res = await d.signer.pool({ kind: "pool", feed, poster: d.keeper, origin, pool: r.pool, listing: true }).catch((err: unknown) => ({ round: null, signature: null, refused: [{ why: `the signer did not answer: ${errorMessage(err)}` }] }));
      if (res.round && res.signature) {
        const hash = await d.post(feed, res.round, res.signature as Hex);
        d.log(`${label}: listing round posted, answer ${res.round.answer} observed at ${res.round.observedAt} (${hash})`);
        break;
      }
      why = (res.refused ?? []).map((x: { why: string }) => x.why).join("; ") || why;
      if (Date.now() >= end) throw new Error(`${label}: no listing round within ${(d.listingRoundMs ?? LISTING_ROUND_MS) / 1000} s: ${why}`);
      await sleep(2_000);
    }
  }
  const seed = await d.read<bigint>(factory, marketFactoryAbi, "seedWei");
  const [upSalt, downSalt] = tx.listingSalts(d.keeper, id, nonce);
  const hash = await d.send(factory, encodeFunctionData({ abi: marketFactoryAbi, functionName: "createPoolFeedMarket", args: [feed, ORIGINS[origin].id, word, r.description, upSalt, downSalt] }), seed);
  return `${label}: listed on feed ${feed} (createPoolFeedMarket ${hash})`;
}

/**
 * A coin on version 2 (a Montra coin, or the house token through its pin): canonicalV4's pool, a proof of its slot0 at
 * the freshest provable second, then createV4Market seeded with it. Returns the note.
 */
export async function listV4(coin: Address, label: string, d: ListDeps): Promise<string> {
  const v4 = d.record.core.v4Factory;
  if (!v4) throw new Error("the record has no V4MarketFactory (version 2)");
  let key: PoolKey;
  let designated: boolean;
  try {
    [key, designated] = await d.read<readonly [PoolKey, boolean]>(v4, v4MarketFactoryAbi, "canonicalV4", [coin]);
  } catch (err) {
    return `${label}: refused by version 2 (${revertText(err)})`;
  }
  const lkey = coinKey(coin);
  const nonce = BigInt(await d.read<number | bigint>(d.record.core.registry, registryAbi, "listingNonce", [lkey]));
  const id = poolId(key);
  if (nonce > 0n) return `${label}: already listed (${nonce} listing(s) of ${coin})`;
  if (d.dryRun) return `${label}: would list ${coin} on pool ${id}${designated ? " (its pin)" : ""} (createV4Market, seeded with a proof of its slot0 now)`;
  await d.beforeProof?.(id);
  const { tau, b, next } = await latestPair(d.proofRpc);
  const p = await proveSlot0(d.proofRpc, key, tau, b, next, d.headers, MONTRA.poolManager);
  const seed = await d.read<bigint>(v4, v4MarketFactoryAbi, "seedWei");
  const [upSalt, downSalt] = tx.listingSalts(d.keeper, lkey, nonce);
  const data = encodeFunctionData({ abi: v4MarketFactoryAbi, functionName: "createV4Market", args: [coin, upSalt, downSalt, { tau: p.tau, headerB: p.headerB, headerNext: p.headerNext, accountProof: [...p.accountProof] }, [...p.slot0Proof]] });
  const hash = await d.send(v4, data, seed);
  return `${label}: listed on pool ${id}${designated ? " (its pin)" : ""}, seeded at tick ${p.tick} of second ${tau} (createV4Market ${hash})`;
}

/** Every runner of the plan, then (unless `house` is false) $SAGITTA's market; a failure is noted and the rest go on. */
export async function listPlan(plan: Pick<Plan, "runners">, d: ListDeps, o: { house: boolean }): Promise<{ notes: string[]; failed: string[] }> {
  const notes: string[] = [];
  const failed: string[] = [];
  const one = async (label: string, f: () => Promise<string>) => {
    try {
      const note = await f();
      notes.push(note);
      d.log(note);
      if (/: refused/.test(note)) failed.push(note);
    } catch (err) {
      const note = `${label}: FAILED: ${errorMessage(err).split("\n")[0]}`;
      notes.push(note);
      failed.push(note);
      d.log(note);
    }
  };
  const house = d.record.burn?.token ?? null;
  for (const r of plan.runners) {
    const label = `${r.launchpad} ${r.stem}`;
    if (house && r.coin.toLowerCase() === house.toLowerCase()) {
      notes.push(`${label}: the house token, listed below through its pin`);
      continue;
    }
    await one(label, () => (r.origin === "elysium" ? listV4(getAddress(r.coin), `${label} (Montra)`, d) : listRelayed(r, d)));
  }
  if (o.house) {
    if (!house) {
      const note = "$SAGITTA: the record names no house token (no burn block)";
      notes.push(note);
      failed.push(note);
      d.log(note);
    } else await one("$SAGITTA", () => listV4(getAddress(house), `$SAGITTA ${house} (the house pin)`, d));
  }
  return { notes, failed };
}

// ---------------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------------

async function main(argv: readonly string[]): Promise<number> {
  let v: { plan?: string; out?: string; record?: string; only?: string; per?: string; total?: string; "no-house"?: boolean; "dry-run"?: boolean; fork?: boolean };
  try {
    v = parseArgs({
      args: [...argv],
      options: { plan: { type: "string" }, out: { type: "string" }, record: { type: "string" }, only: { type: "string" }, per: { type: "string" }, total: { type: "string" }, "no-house": { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false }, fork: { type: "boolean", default: false } },
      strict: true,
    }).values;
  } catch {
    console.error(USAGE);
    return 64;
  }
  const networks = (v.only ? v.only.split(",").map((s) => s.trim()) : [...NETWORKS]) as OriginKey[];
  const per = Number(v.per ?? RULE.perLaunchpad);
  const total = Number(v.total ?? RULE.total);
  if (!networks.length || networks.some((n) => !(NETWORKS as readonly string[]).includes(n)) || !Number.isSafeInteger(per) || per < 0 || !Number.isSafeInteger(total) || total < 1) {
    console.error(USAGE);
    return 64;
  }
  const dryRun = !!v["dry-run"];
  const dataDir = mkdtempSync(join(tmpdir(), "sagitta-meme-batch-"));
  try {
    let config: BoxConfig;
    try {
      config = loadConfig({ BOX_NETWORK: "mainnet", ...process.env, BOX_ROLE: "api", BOX_DATA_DIR: dataDir, DRY_RUN: dryRun ? "1" : "0" });
    } catch (err) {
      console.error(err instanceof ConfigError ? err.message : `meme-batch: ${errorMessage(err)}`);
      return 78;
    }
    const chain = config.network === "mainnet" ? elysium : elysiumTestnet;
    const log = createLogger({ level: "warn" });
    const ua = config.userAgent;
    const elyClient = new RpcClient(config.elysium.upstreams, { userAgent: ua, log: log.child("elysium-rpc"), probeIntervalMs: 0 });
    const ely = bindEvm(elyClient, "keeper");

    // the record: a sending run lists on it; a dry run without one only plans
    let record: ElysiumDeployment | null = null;
    try {
      if (v.record) record = parseElysiumDeployment(JSON.parse(readFileSync(v.record, "utf8")), chain.id);
      else record = (chain.id === 99_901 ? ELYSIUM_DEPLOYMENT : ELYSIUM_TESTNET_DEPLOYMENT) ?? null;
    } catch (err) {
      console.error(`meme-batch: ${v.record}: ${errorMessage(err)}`);
      return 78;
    }
    if (!record && !dryRun) {
      console.error("meme-batch: the deployment record is pending: the batch lists after the deploy's second pass and recordBootstrap()");
      return 78;
    }

    // the plan: a reviewed one, or the runners read now
    let plan: Plan;
    if (v.plan) {
      plan = JSON.parse(readFileSync(v.plan, "utf8")) as Plan;
      console.log(`the plan ${v.plan}, read at ${plan.readAt}`);
    } else {
      const out = resolve(v.out ?? `meme-batch-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}`);
      mkdirSync(join(out, "geckoterminal"), { recursive: true });
      const solClient = networks.includes("solana") ? new RpcClient(config.solana.upstreams, { userAgent: ua, log: log.child("solana-rpc"), probeIntervalMs: 0, faults: isSolanaUpstreamFault }) : null;
      const rhClient = networks.includes("robinhood") ? new RpcClient(config.rhOrigin.upstreams, { userAgent: ua, log: log.child("rh-rpc"), probeIntervalMs: 0 }) : null;
      const sources: PoolSources = { solana: solClient ? new LedgerReader(bindSolana(solClient, "keeper")) : null, robinhood: rhClient ? bindEvm(rhClient, "keeper") : null, pons: null };
      const answers: string[] = [];
      console.log(`reading GeckoTerminal's trending pools (24h, pages 1 to ${GECKO.pages}) of ${networks.join(", ")}`);
      const readAt = new Date().toISOString();
      const pools = await readTrending({
        networks,
        save: (name, text) => {
          writeFileSync(join(out, "geckoterminal", name), text);
          answers.push(join("geckoterminal", name));
        },
        log: (l) => console.log(l),
      });
      // the rules' time: a grid second the origins' finalized views have passed (Solana's tip runs about 1 s behind)
      const T = Math.floor((Date.now() / 1000 - 10) / 5) * 5;
      const head = await getRpcBlock(ely, "latest");
      const elysiumHead = BigInt(head.number as string);
      const elysiumNow = Number(BigInt(head.timestamp as string));
      const elysiumBefore = networks.includes("elysium") ? await blockAtOrBefore(ely, Math.min(T, elysiumNow) - LISTING_AGE_S, 16_384n) : 0n;
      console.log(`${pools.length} pools read; classifying each on chain at T = ${T}`);
      const house = record?.burn?.token ?? (process.env.ELYSIUM_HOUSE_TOKEN && isAddress(process.env.ELYSIUM_HOUSE_TOKEN) ? process.env.ELYSIUM_HOUSE_TOKEN : null);
      plan = await planRunners({ networks, deps: { sources, elysium: ely, T: Math.min(T, elysiumNow), elysiumHead, elysiumNow, elysiumBefore }, pools, per, total, answers, readAt, house, log: (l) => console.log(l) });
      writeFileSync(join(out, "meme-plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
      console.log(`the plan: ${join(out, "meme-plan.json")} (GeckoTerminal's answers beside it)`);
    }
    for (const line of planText(plan)) console.log(line);
    if (dryRun && !record) {
      console.log("dry run: no deployment record yet, so nothing more is checked");
      return 0;
    }

    // the listings
    const keyHex = config.keeper.privateKey?.reveal() as Hex | undefined;
    if (!dryRun && (!keyHex || !config.keeper.address)) {
      console.error("meme-batch: KEEPER_PRIVATE_KEY is not set: the batch lists from this box's keeper key");
      return 78;
    }
    const running = dryRun ? null : await boxRunning(config);
    if (running) {
      console.error(`meme-batch: ${running}`);
      return 78;
    }
    const transport = boxTransport(elyClient, "keeper");
    const pub = createPublicClient({ chain, transport, pollingInterval: 500 });
    const account = keyHex ? privateKeyToAccount(keyHex) : null;
    const wallet = account ? createWalletClient({ account, chain, transport }) : null;
    const send = async (to: Address, data: Hex, value = 0n): Promise<Hex> => {
      if (!wallet || !account) throw new Error("no keeper key");
      const hash = await wallet.sendTransaction({ account, chain, to, data, value });
      const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (rc.status !== "success") throw new Error(`the transaction ${hash} to ${to} reverted`);
      return hash;
    };
    const proofRpc: ProofRpc = { call: <T>(m: string, p: readonly unknown[]) => ely.call<T>(m, p) };
    let headers: HeaderAdapter = nodeHeaders;
    let beforeProof: ((id: Hex) => Promise<void>) | undefined;
    if (v.fork) {
      // the rehearsal's stand-ins for anvil (scripts/lib/fork-proof.ts), refused on any other node
      const { forkHeaders, isAnvil } = await import("../../../scripts/lib/fork-proof");
      if (!(await isAnvil(proofRpc))) {
        console.error("meme-batch: --fork runs on an anvil fork only");
        return 78;
      }
      headers = forkHeaders(proofRpc, async (to, data) => {
        await send(to, data);
      });
      beforeProof = async (id) => {
        const slot = v4Slots(id).slot0;
        await proofRpc.call("anvil_setStorageAt", [MONTRA.poolManager, slot, await proofRpc.call<Hex>("eth_getStorageAt", [MONTRA.poolManager, slot, "latest"])]);
        // two blocks in two seconds after the write (whether the fork mines on an interval or on each transaction), so
        // the freshest provable second's pair holds it
        await proofRpc.call("evm_mine", []);
        await Bun.sleep(1_100);
        await proofRpc.call("evm_mine", []);
      };
    }
    const deps: ListDeps = {
      record: record!,
      chain,
      keeper: (config.keeper.address ?? zeroAddress) as Address,
      send,
      read: <T>(to: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: to, abi, functionName, args } as never) as Promise<T>,
      code: (at) => pub.getCode({ address: at }),
      reads: liveElysiumReads({ rpc: ely, chain, markets: null }),
      signer: new SignerClient({ socket: config.elysium.signerSocket }),
      post: keyHex ? keeperPoster({ rpc: elyClient, chain, key: keyHex }) : async () => Promise.reject(new Error("no keeper key")),
      proofRpc,
      headers,
      ...(beforeProof ? { beforeProof } : {}),
      log: (l) => console.log(l),
      dryRun,
    };
    const r = await listPlan(plan, deps, { house: !v["no-house"] });
    console.log(dryRun ? `dry run: ${r.notes.length} listings planned, nothing sent` : `meme batch: ${r.notes.length - r.failed.length} of ${r.notes.length} done`);
    return r.failed.length && !dryRun ? 1 : 0;
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
