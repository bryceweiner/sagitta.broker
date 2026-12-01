#!/usr/bin/env bun
// Elysium staging's smoke flow (chain 99801, docs/runbooks/testnet-staging.md), against the staging deployment and its
// running boxes: on one stock token's launch feed and one crypto launch feed of the record, a market (the box's
// listings-launch lists the launch markets; else this lists one), a mint committed on each, then nothing but waiting:
// staging's relay posts a round observed more than 60 s after each commit and its keeper executes, so each ticket must
// fill on a reading observed at least 61 s after its commit (the Executed event's readingTime is that observation less
// FEED_LAG, so it is past the commit time). Then each mint's shares
// are redeemed the same way and the proceeds claimed. Every transaction's gas goes to gas.jsonl (gas-summary.ts).
//
// usage: bun scripts/staging/smoke.ts [--rpc <url>] [--wait <s>] [--self-execute] [--amount <wei>]
//
//   --wait          how long each ticket may wait for its fill (default 600 s)
//   --self-execute  once a ticket's round has landed, execute it from the trader when the keeper has not (the relay's
//                   round is still the box's: nothing here signs a price)
//   --amount        each mint, in wei (default the record's minMint, 0.05 HYPE)
//
// Actors: on the testnet the staging deployer (ELYSIUM_STAGING_DEPLOYER_ACCOUNT, a Foundry keystore account; lib/keys.ts
// asks for its password) trades and lists; on an anvil node, anvil's development account 2. The record is packages/
// config's 99801.json (ELYSIUM_RECORD_FILE over it), else, while that is pending, StagingDeploy's core.json in
// DEPLOY_DIR. Environment: ELYSIUM_TESTNET_RPC_URL (never printed; else Kinetiq's public endpoint).

import { parseArgs } from "node:util";
import { parseElysiumDeployment, type ElysiumDeployment, type ElysiumFeed } from "@sagitta/config/deployments";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { feedId, marketAbi, marketFactoryAbi, registryAbi, sideTokenAbi, tx } from "@sagitta/sdk";
import { type Account, type Address, getAddress, type Hex, type Log, zeroAddress } from "viem";
import { buildElysiumRecord } from "../../packages/config/scripts/elysium-record";
import { anvilAccount, connectStaging, fail, GasLog, hostOf, rpcFor, type Staging, wallet } from "./lib/chain";
import { elysiumRecordPath, outputDir } from "./lib/files";
import { keystoreAccount, refuseMainnet } from "./lib/keys";

const FEED_LAG = 60;
const UP = 0;
const DOWN = 1;

/** The staging record: the committed one once deployed, else StagingDeploy's core.json through the record writer. */
export async function stagingRecord(chainId = ELYSIUM_TESTNET.id): Promise<ElysiumDeployment> {
  const file = Bun.file(elysiumRecordPath(chainId));
  if (await file.exists()) {
    const rec = parseElysiumDeployment(await file.json(), chainId);
    if (rec) return rec;
  }
  const core = Bun.file(`${outputDir(chainId)}/core.json`);
  if (!(await core.exists())) fail(`the ${chainId} record is pending and ${outputDir(chainId)}/core.json does not exist: run StagingDeploy first`);
  const rec = parseElysiumDeployment(buildElysiumRecord((await core.json()) as Record<string, unknown>), chainId);
  if (!rec) fail(`${outputDir(chainId)}/core.json is not deployed yet: run StagingDeploy's pass 2 and recordBootstrap() first`);
  return rec;
}

/** One ticket's fill: the Executed event for `id` on `market` from `fromBlock` on, or null. */
export async function executedOf(s: Staging, market: Address, id: bigint, fromBlock: bigint): Promise<{ readingTime: number; shares: bigint; net: bigint; log: Log } | null> {
  const logs = await s.client.getContractEvents({ address: market, abi: marketAbi, eventName: "Executed", args: { id }, fromBlock });
  const l = logs[0];
  if (!l) return null;
  const e = (l.args as { execution: { readingTime: number; shares: bigint; net: bigint } }).execution;
  return { readingTime: Number(e.readingTime), shares: BigInt(e.shares), net: BigInt(e.net), log: l };
}

/**
 * Waits up to `waitS` for ticket `id` to fill, and requires its reading to be observed at least FEED_LAG + 1 s after its
 * commit: Execution.readingTime is a Feed reading's time, its observation less FEED_LAG, so it must be past the commit
 * time. With `selfExecute`, executes it from `from` once a round past its threshold has landed and nobody has.
 */
export async function waitFill(
  s: Staging,
  o: { market: Address; id: bigint; commitTime: number; fromBlock: bigint; waitS: number; label: string; from?: Account; gas?: GasLog; tick?: () => Promise<void> },
): Promise<{ readingTime: number; shares: bigint; net: bigint }> {
  const deadline = Date.now() + o.waitS * 1000;
  let tried = false;
  for (;;) {
    const done = await executedOf(s, o.market, o.id, o.fromBlock);
    if (done) {
      const observed = done.readingTime + FEED_LAG;
      if (done.readingTime <= o.commitTime) fail(`${o.label}: ticket ${o.id} filled on a reading observed at ${observed}, less than ${FEED_LAG + 1} s after its commit at ${o.commitTime}`);
      console.log(`  ${o.label}: ticket ${o.id} filled on a reading observed ${observed - o.commitTime} s after its commit`);
      return done;
    }
    if (o.tick) await o.tick();
    if (o.from && !tried) {
      const head = Number((await s.client.getBlock()).timestamp);
      if (head > o.commitTime + FEED_LAG + 30) {
        const w = wallet(s, o.from);
        try {
          const hash = await w.writeContract({ account: o.from, chain: w.chain, address: o.market, abi: marketAbi, functionName: "execute", args: [10n, o.from.address] });
          const r = await s.client.waitForTransactionReceipt({ hash });
          o.gas?.add(`${o.label}: execute`, r);
        } catch (err) {
          console.log(`  ${o.label}: execute not yet possible (${(err as Error).message.split("\n")[0]})`);
        }
        tried = true;
      }
    }
    if (Date.now() > deadline) fail(`${o.label}: ticket ${o.id} did not fill within ${o.waitS} s (is staging's relay running, and its keeper live: ELYSIUM_STAGING_DRY_RUN=0 on both staging boxes?)`);
    await Bun.sleep(s.anvil ? 500 : 5_000);
  }
}

/** A market on `f`: the first one the Registry has for its feed, else one listed now by `lister`. */
export async function marketOn(s: Staging, rec: ElysiumDeployment, f: ElysiumFeed, lister: Account, gas: GasLog): Promise<Address> {
  const id = feedId(f.feed);
  const nonce = BigInt((await s.client.readContract({ address: rec.core.registry, abi: registryAbi, functionName: "listingNonce", args: [id] })) as number);
  if (nonce > 0n) {
    const logs = await s.client.getContractEvents({ address: rec.core.factory, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: BigInt(rec.startBlock) });
    const hit = logs.find((l) => String((l.args as { listingKey?: Hex }).listingKey ?? "").toLowerCase() === id.toLowerCase());
    if (hit) return getAddress((hit.args as { market: Address }).market);
  }
  const [upSalt, downSalt] = tx.listingSalts(lister.address, id, nonce);
  const seed = (await s.client.readContract({ address: rec.core.factory, abi: marketFactoryAbi, functionName: "seedWei" })) as bigint;
  const w = wallet(s, lister);
  const hash = await w.writeContract({ account: lister, chain: w.chain, address: rec.core.factory, abi: marketFactoryAbi, functionName: "createFeedMarket", args: [id, upSalt, downSalt], value: seed });
  const r = await s.client.waitForTransactionReceipt({ hash });
  gas.add(`list a market on ${f.description}`, r);
  const created = (await s.client.getContractEvents({ address: rec.core.factory, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: r.blockNumber, toBlock: r.blockNumber }))[0];
  if (!created) fail(`no MarketCreated in ${hash}`);
  return getAddress((created.args as { market: Address }).market);
}

/** A commit from `from`, its ticket id, its commit time and its block. */
export async function commit(s: Staging, from: Account, market: Address, call: { kind: "mint"; side: number; value: bigint } | { kind: "redeem"; side: number; shares: bigint }, gas: GasLog, label: string) {
  const w = wallet(s, from);
  const hash =
    call.kind === "mint"
      ? await w.writeContract({ account: from, chain: w.chain, address: market, abi: marketAbi, functionName: "commitMint", args: [call.side, from.address, zeroAddress, from.address], value: call.value })
      : await w.writeContract({ account: from, chain: w.chain, address: market, abi: marketAbi, functionName: "commitRedeem", args: [call.side, call.shares, from.address, from.address] });
  const r = await s.client.waitForTransactionReceipt({ hash });
  gas.add(label, r);
  const ev = (await s.client.getContractEvents({ address: market, abi: marketAbi, eventName: "Committed", fromBlock: r.blockNumber, toBlock: r.blockNumber })).find((l) => l.transactionHash === hash);
  if (!ev) fail(`${label}: no Committed event in ${hash}`);
  const a = ev.args as { id: bigint; info: { commitTime: number } };
  return { id: BigInt(a.id), commitTime: Number(a.info.commitTime), block: r.blockNumber };
}

if (import.meta.main) {
  const { values: opts } = parseArgs({
    args: Bun.argv.slice(2),
    options: { rpc: { type: "string" }, wait: { type: "string" }, "self-execute": { type: "boolean", default: false }, amount: { type: "string" } },
    strict: true,
  });
  const chainId = ELYSIUM_TESTNET.id;
  const s = await connectStaging(rpcFor(chainId, opts.rpc), chainId);
  const rec = await stagingRecord(chainId);
  const gas = new GasLog();
  const name = process.env.ELYSIUM_STAGING_DEPLOYER_ACCOUNT?.trim();
  const trader: Account = s.anvil && !name ? anvilAccount(s, 2) : name ? refuseMainnet(await keystoreAccount(name), `ELYSIUM_STAGING_DEPLOYER_ACCOUNT ${name}`) : fail("set ELYSIUM_STAGING_DEPLOYER_ACCOUNT to the staging deployer's Foundry keystore account");
  const waitS = Number(opts.wait ?? 600);
  console.log(`chain ${chainId}${s.anvil ? " (anvil)" : ""} at ${hostOf(s.url)}; Registry ${rec.core.registry}; trader ${trader.address}`);
  const stock = rec.feeds.find((f) => f.feedClass === "Equity24x5") ?? fail("the record names no stock token's launch feed");
  const crypto = rec.feeds.find((f) => f.feedClass === "Crypto") ?? fail("the record names no crypto launch feed");
  const amount = opts.amount ? BigInt(opts.amount) : 5n * 10n ** 16n;
  for (const f of [stock, crypto]) {
    const market = await marketOn(s, rec, f, trader, gas);
    console.log(`\n${f.description}: market ${market}`);
    const c = await commit(s, trader, market, { kind: "mint", side: UP, value: amount }, gas, `${f.description}: commitMint UP`);
    const fill = await waitFill(s, { market, id: c.id, commitTime: c.commitTime, fromBlock: c.block, waitS, label: `${f.description} mint`, ...(opts["self-execute"] ? { from: trader } : {}), gas });
    const cfg = (await s.client.readContract({ address: market, abi: marketAbi, functionName: "config" })) as { upToken: Address };
    const shares = (await s.client.readContract({ address: cfg.upToken, abi: sideTokenAbi, functionName: "balanceOf", args: [trader.address] })) as bigint;
    if (shares < fill.shares) fail(`${f.description}: the trader holds ${shares} UP, less than the ${fill.shares} the fill minted`);
    const r = await commit(s, trader, market, { kind: "redeem", side: UP, shares }, gas, `${f.description}: commitRedeem UP`);
    await waitFill(s, { market, id: r.id, commitTime: r.commitTime, fromBlock: r.block, waitS, label: `${f.description} redeem`, ...(opts["self-execute"] ? { from: trader } : {}), gas });
    const owed = (await s.client.readContract({ address: market, abi: marketAbi, functionName: "owed", args: [trader.address] })) as bigint;
    if (owed > 0n) {
      const w = wallet(s, trader);
      const hash = await w.writeContract({ account: trader, chain: w.chain, address: market, abi: marketAbi, functionName: "claim", args: [trader.address] });
      gas.add(`${f.description}: claim`, await s.client.waitForTransactionReceipt({ hash }));
    }
    void DOWN;
  }
  await gas.save(`${outputDir(chainId)}/gas.jsonl`);
  console.log(`\nsmoke passed: ${gas.rows.length} transactions; a stock token's and a crypto feed's tickets each filled on a relayed round at least ${FEED_LAG + 1} s after its commit, and redeemed`);
}
