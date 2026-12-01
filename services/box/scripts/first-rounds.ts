// The launch feeds' first rounds, between the deploy's two passes (contracts/script/Deploy.s.sol): pass 1 deploys every
// launch feed through the SignerSet and stops while any has no round, since the bootstrap's setFeed needs a positive
// latest answer; this posts each one's first round, and pass 2 then bootstraps and seals. It runs on the keeper box,
// beside the price signer, as the keeper: the signer signs only for its own box's keeper (ELYSIUM_SIGNER_POSTERS).
//
//   bun services/box/scripts/first-rounds.ts --core <contracts/deployments/<chainId>/core.json> [--hours 1] [--dry-run]
//
// For each feed in core.json's `feeds` rows (and the HYPE/USD display feed, `hypeUsd`) that holds no round yet, it asks
// the signer for a listing round over its socket (ELYSIUM_SIGNER_SOCKET): a stock token's newest Jupiter sample that can
// still post, a Chainlink feed's newest copied round inside its 60 s window, HYPE's mid. It names them to the signer's
// samplers as hot, asks again every 2 s while any is waiting, and posts each round the signer signs with the keeper's
// key (KEEPER_PRIVATE_KEY) at once. A copied feed's round can only post within 60 s of its observation, so a copied feed
// whose round is older waits for its next Chainlink round, which comes at least once a heartbeat (180 to 600 s for this
// line's feeds, sol-chainlink.ts): the default deadline, DEFAULT_HOURS, is six of the slowest heartbeats rounded up to
// a whole hour, so an hour.
// It prints the relay's settings for the box (ELYSIUM_SIGNER_SET, ELYSIUM_REGISTRY, ELYSIUM_FROM_BLOCK) from core.json.
// Exit codes: 0 every feed holds a round, 1 some still wait at the deadline, 64 bad usage, 78 a bad environment or
// core.json. --dry-run asks the signer to compute without signing and sends nothing.

import { readFileSync } from "node:fs";
import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";
import { accountOfSource, HYPE_USD, relayedFeedAbi, short } from "@sagitta/sdk";
import { type Address, type Chain, createPublicClient, createWalletClient, getAddress, type Hex, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ConfigError, loadConfig } from "../src/config";
import { createLogger, errorMessage } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import { boxTransport, elysium, elysiumTestnet } from "../src/rpc/viem";
import { liveElysiumReads, type ElysiumReads } from "../src/signer/chain";
import { SignerClient, type SignerApi } from "../src/signer/client";
import type { RoundJson, SignResponse } from "../src/signer/protocol";

const USAGE = "usage: bun services/box/scripts/first-rounds.ts --core <core.json> [--hours <h>] [--dry-run]";

/**
 * The default deadline in hours: six heartbeats of the slowest copied Chainlink feed (sol-chainlink.ts, the line's 13
 * feeds: 180 to 600 s), rounded up to a whole hour. A stock token's first round and HYPE's come from the newest sample
 * at once; only a copied feed waits, for its next Chainlink round.
 */
export const DEFAULT_HOURS = Math.max(1, Math.ceil((6 * Math.max(...SOL_CHAINLINK_FEEDS.map((f) => f.heartbeat))) / 3_600));

/** A launch feed as core.json names it: its address, stem, description and source word. */
export interface LaunchFeed {
  readonly feed: Address;
  readonly symbol: string;
  readonly description: string;
  readonly source: Hex;
}

/** What one feed's first round is asked as: a stock token's sample, a copied Chainlink round, or HYPE's mid. */
export type FirstRoundKind = "stock" | "feed" | "hype";

export function kindOf(source: Hex): FirstRoundKind {
  if (source.toLowerCase() === HYPE_USD.source.toLowerCase()) return "hype";
  return SOL_CHAINLINK_FEEDS.some((f) => f.feed === accountOfSource(source)) ? "feed" : "stock";
}

/** core.json's launch feeds and HYPE/USD feed, and the relay's settings, checked field by field. */
export function readCore(json: string): { chainId: number; signerSet: Address; registry: Address; startBlock: number; feeds: LaunchFeed[]; hypeUsd: Address | null } {
  const c = JSON.parse(json) as Record<string, unknown>;
  const addr = (v: unknown, what: string): Address => {
    if (typeof v !== "string" || !isAddress(v, { strict: false })) throw new Error(`core.json: ${what} is not an address`);
    return getAddress(v);
  };
  if (!Number.isSafeInteger(c.chainId)) throw new Error("core.json: chainId is not a number");
  if (!Number.isSafeInteger(c.startBlock) || (c.startBlock as number) < 0) throw new Error("core.json: startBlock is not a block number");
  if (!Array.isArray(c.feeds)) throw new Error("core.json: feeds is not a list");
  const feeds = c.feeds.map((r: unknown, i: number) => {
    const row = r as Record<string, unknown>;
    if (typeof row.symbol !== "string" || typeof row.description !== "string" || typeof row.source !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(row.source)) throw new Error(`core.json: feeds[${i}] is not a {symbol, source, feed, description} row`);
    return { feed: addr(row.feed, `feeds[${i}].feed`), symbol: row.symbol, description: row.description, source: row.source as Hex };
  });
  const hype = c.hypeUsd === undefined || c.hypeUsd === null ? null : addr(c.hypeUsd, "hypeUsd");
  return { chainId: c.chainId as number, signerSet: addr(c.signerSet, "signerSet"), registry: addr(c.registry, "registry"), startBlock: c.startBlock as number, feeds, hypeUsd: hype };
}

export interface FirstRoundsDeps {
  readonly feeds: readonly LaunchFeed[];
  readonly poster: Address;
  readonly signer: SignerApi;
  /** The feeds' newest rounds (signer/chain.ts). */
  readonly reads: Pick<ElysiumReads, "feed">;
  /** Posts a signed round to its feed and resolves once it is mined (throws when it reverts or does not send). */
  readonly post: (feed: Address, round: RoundJson, signature: Hex) => Promise<Hex>;
  readonly log: (line: string) => void;
  readonly deadlineMs: number;
  readonly dryRun?: boolean;
  readonly everyMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Asks for and posts every feed's first round until each holds one or the deadline passes; returns what still waits. */
export async function firstRounds(d: FirstRoundsDeps): Promise<{ posted: Address[]; held: Address[]; waiting: { feed: LaunchFeed; why: string }[] }> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => Bun.sleep(ms));
  const end = now() + d.deadlineMs;
  const posted: Address[] = [];
  const held: Address[] = [];
  const why = new Map<Address, string>();
  let pending = [...d.feeds];
  let hotAt = Number.NEGATIVE_INFINITY;
  for (;;) {
    const still: LaunchFeed[] = [];
    for (const f of pending) {
      const facts = await d.reads.feed(f.feed).catch((err: unknown) => err as Error);
      if (facts instanceof Error) {
        why.set(f.feed, `the feed did not read: ${errorMessage(facts)}`);
        still.push(f);
        continue;
      }
      if (facts.latest) {
        if (!posted.includes(f.feed)) held.push(f.feed);
        continue;
      }
      still.push(f);
    }
    pending = still;
    if (!pending.length || now() >= end) break;
    // the samplers read the waiting tokens and Chainlink feeds often while they are hot
    if (now() - hotAt >= 60_000) {
      const accounts = (k: FirstRoundKind) => pending.filter((f) => kindOf(f.source) === k).map((f) => accountOfSource(f.source));
      await d.signer.hot(accounts("stock"), accounts("feed")).catch(() => {});
      hotAt = now();
    }
    for (const f of pending) {
      const kind = kindOf(f.source);
      let r: SignResponse;
      try {
        r =
          kind === "hype"
            ? await d.signer.hype({ kind: "hype", feed: f.feed, poster: d.poster, ...(d.dryRun ? { dryRun: true } : {}) })
            : await d.signer[kind]({ kind, feed: f.feed, poster: d.poster, listing: true, ...(d.dryRun ? { dryRun: true } : {}) } as never);
      } catch (err) {
        why.set(f.feed, `the signer did not answer: ${errorMessage(err)}`);
        continue;
      }
      if (!r.round) {
        why.set(f.feed, r.refused.map((x) => x.why).join("; ") || "nothing signed");
        continue;
      }
      if (d.dryRun || !r.signature) {
        d.log(`${f.symbol} (${f.description}) ${short(f.feed)}: would post answer ${r.round.answer} observed at ${r.round.observedAt} (dry run)`);
        why.set(f.feed, "dry run: computed, not posted");
        continue;
      }
      try {
        const hash = await d.post(f.feed, r.round, r.signature as Hex);
        posted.push(f.feed);
        d.log(`${f.symbol} (${f.description}) ${short(f.feed)}: first round posted, answer ${r.round.answer} observed at ${r.round.observedAt} (${hash})`);
      } catch (err) {
        why.set(f.feed, `the post did not land: ${errorMessage(err).split("\n")[0]}`);
      }
    }
    if (d.dryRun) {
      pending = pending.filter((f) => why.get(f.feed) !== "dry run: computed, not posted");
      if (!pending.length) break;
    }
    await sleep(d.everyMs ?? 2_000);
  }
  return { posted, held, waiting: pending.map((feed) => ({ feed, why: why.get(feed.feed) ?? "no round signed yet" })) };
}

/** Posts a signed round as the keeper, over the box's RPC routing, and waits for its receipt. */
export function keeperPoster(o: { rpc: RpcClient; chain: Chain; key: Hex }): (feed: Address, round: RoundJson, signature: Hex) => Promise<Hex> {
  const transport = boxTransport(o.rpc, "keeper");
  const wallet = createWalletClient({ account: privateKeyToAccount(o.key), chain: o.chain, transport });
  const reads = createPublicClient({ chain: o.chain, transport, pollingInterval: 500 });
  return async (feed, round, signature) => {
    const hash = await wallet.writeContract({ address: feed, abi: relayedFeedAbi, functionName: "post", args: [BigInt(round.answer), round.observedAt, BigInt(round.ref), round.flags, signature], gas: 120_000n });
    const receipt = await reads.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error(`the post ${hash} reverted`);
    return hash;
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const at = (flag: string) => argv.indexOf(flag);
  const core = at("--core") >= 0 ? argv[at("--core") + 1] : undefined;
  const hours = at("--hours") >= 0 ? Number(argv[at("--hours") + 1]) : DEFAULT_HOURS;
  const dryRun = argv.includes("--dry-run");
  if (!core || core.startsWith("--") || !Number.isFinite(hours) || hours <= 0 || hours > 24 * 7) {
    console.error(USAGE);
    return 64;
  }
  let config: ReturnType<typeof loadConfig>;
  let record: ReturnType<typeof readCore>;
  try {
    config = loadConfig(process.env);
    record = readCore(readFileSync(core, "utf8"));
  } catch (err) {
    console.error(`first-rounds: ${err instanceof ConfigError ? err.message : errorMessage(err)}`);
    return 78;
  }
  if (record.chainId !== config.elysium.chainId) {
    console.error(`first-rounds: core.json is chain ${record.chainId}; BOX_NETWORK=${config.network} signs for ${config.elysium.chainId}`);
    return 78;
  }
  const key = config.keeper.privateKey;
  if (!dryRun && (!key || !config.keeper.address)) {
    console.error("first-rounds: KEEPER_PRIVATE_KEY is not set: the rounds post as this box's keeper, the poster its signer signs for");
    return 78;
  }
  if (!config.elysium.upstreams.length) {
    console.error("first-rounds: no Elysium upstream");
    return 78;
  }
  console.log(`the relay's settings for the box: ELYSIUM_SIGNER_SET=${record.signerSet} ELYSIUM_REGISTRY=${record.registry} ELYSIUM_FROM_BLOCK=${Math.max(1, record.startBlock)}`);
  const log = createLogger({ level: "warn" });
  const rpc = new RpcClient(config.elysium.upstreams, { userAgent: config.userAgent, log: log.child("elysium-rpc"), probeIntervalMs: 0 });
  const chain = config.network === "mainnet" ? elysium : elysiumTestnet;
  const feeds: LaunchFeed[] = [...record.feeds, ...(record.hypeUsd ? [{ feed: record.hypeUsd, symbol: "HYPE", description: HYPE_USD.description, source: HYPE_USD.source }] : [])];
  console.log(`${feeds.length} feeds (${record.feeds.length} launch feeds and the HYPE/USD feed); asking the signer at ${config.elysium.signerSocket} for each one's first round, for up to ${hours} h`);
  const r = await firstRounds({
    feeds,
    poster: config.keeper.address ?? "0x0000000000000000000000000000000000000000",
    signer: new SignerClient({ socket: config.elysium.signerSocket }),
    reads: liveElysiumReads({ rpc: bindRpc(rpc, "keeper"), chain, markets: null }),
    post: key ? keeperPoster({ rpc, chain, key: key.reveal() as Hex }) : async () => Promise.reject(new Error("no key")),
    log: (line) => console.log(line),
    deadlineMs: hours * 3_600_000,
    dryRun,
  });
  console.log(`${r.posted.length} first rounds posted, ${r.held.length} feeds already held one`);
  for (const w of r.waiting) console.error(`still waiting: ${w.feed.symbol} (${w.feed.description}) ${w.feed.feed}: ${w.why}`);
  return r.waiting.length && !dryRun ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
