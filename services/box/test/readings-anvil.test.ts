// The readings ledger against a local node: a SignerSet and two RelayedFeeds deployed on anvil from forge's artifacts
// (contracts/out: run `forge build` in contracts/ first), rounds posted by two posters under one signer, the other or
// both, with flags; then the indexer's fold (SagittaPlugin with the SignerSet, over anvil's JSON-RPC) and GET
// /api/readings (the box's route on that store) are each checked against the chain itself: every feed the SignerSet
// deployed, and every round's number, answer, observation time, ref (read from the round's storage word), flags, landing
// time, block, poster, transaction and signers. Skipped where anvil or the artifacts are missing (nothing here reaches a
// network but 127.0.0.1); CI's local-node job runs it (the listings milestone's done-when: the ledger matches the
// chain on a local node).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ReadingsResponse } from "@sagitta/api-types";
import { sourceOfAccount } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { httpUpstream, Indexer, openDb, relayedFeeds, relayedRounds, SagittaPlugin, silentLogger, type Database } from "@sagitta/indexer";
import { decodeStoredRound, packSignatures, postDigest, READING_FLAGS, relayedFeedAbi, roundIdOf, roundSlotOf, signerSetAbi } from "@sagitta/sdk";
import type { Subprocess } from "bun";
import { type Abi, type Address, createPublicClient, createWalletClient, defineChain, getAddress, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { createLogger } from "../src/log";
import { SagittaApi } from "../src/sagitta/context";
import { sagittaRoutes } from "../src/sagitta/module";

const OUT = join(import.meta.dir, "..", "..", "..", "contracts", "out");
const ARTIFACTS = { set: join(OUT, "SignerSet.sol", "SignerSet.json"), feed: join(OUT, "RelayedFeed.sol", "RelayedFeed.json") };
const available = Bun.which("anvil") !== null && existsSync(ARTIFACTS.set) && existsSync(ARTIFACTS.feed);
// CI's local-node job sets ELYSIUM_LOCAL_NODE=1: there a missing anvil or artifact fails instead of skipping
if (process.env.ELYSIUM_LOCAL_NODE === "1" && !available) throw new Error("ELYSIUM_LOCAL_NODE=1, but anvil or forge's artifacts (contracts/out) are missing");

// anvil's public development accounts: throwaway keys everyone knows
const DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const POSTER_KEYS = ["0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"] as Hex[];
const SIGNER_A = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000a11ce");
const SIGNER_B = privateKeyToAccount("0x0000000000000000000000000000000000000000000000000000000000000b0b");
const CHAIN_ID = 99_801;
const STUB_INIT: Hex = "0x600a600c600039600a6000f3602a60005260206000f3";
const TSLAX = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!;
const SOL = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;
const MARKET = getAddress("0x00000000000000000000000000000000000c0ffe");
const quiet = createLogger({ level: "error", sink: () => {} });

const artifact = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };

describe.skipIf(!available)("the readings ledger on a local node", () => {
  let anvil: Subprocess | null = null;
  let url = "";

  beforeAll(async () => {
    for (let attempt = 0; attempt < 3 && !url; attempt++) {
      const port = 20_000 + Math.floor(Math.random() * 20_000);
      const p = Bun.spawn(["anvil", "--port", String(port), "--chain-id", String(CHAIN_ID), "--silent"], { stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 100; i++) {
        const ok = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }).then(
          (r) => r.ok,
          () => false,
        );
        if (ok) {
          anvil = p;
          url = `http://127.0.0.1:${port}`;
          break;
        }
        if (p.exitCode !== null) break;
        await Bun.sleep(100);
      }
      if (!url) p.kill();
    }
    if (!url) throw new Error("anvil did not start");
  });

  afterAll(() => {
    anvil?.kill();
  });

  test("the indexer's fold and GET /api/readings hold exactly the rounds the feeds hold", async () => {
    const chain = defineChain({ id: CHAIN_ID, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    const pub = createPublicClient({ chain, transport: http(url) });
    const deployer = createWalletClient({ account: privateKeyToAccount(DEPLOYER_KEY), chain, transport: http(url) });
    const posters = POSTER_KEYS.map((k) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(url) }));
    const mined = async (hash: Hex) => {
      const r = await pub.waitForTransactionReceipt({ hash, pollingInterval: 50 });
      expect(r.status).toBe("success");
      return r;
    };
    const rpc = (method: string, params: unknown[] = []) => pub.request({ method, params } as never);

    // the SignerSet (two signers, threshold 1) and its two feeds: xStocks' TSLAx and Chainlink's SOL / USD
    const stub = (await mined(await deployer.sendTransaction({ data: STUB_INIT }))).contractAddress!;
    const setArt = artifact(ARTIFACTS.set);
    const set = (await mined(await deployer.deployContract({ abi: setArt.abi, bytecode: setArt.bytecode.object, args: [stub, deployer.account.address, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", [SIGNER_A.address, SIGNER_B.address], 1n] }))).contractAddress!;
    const specs = [
      { source: sourceOfAccount(TSLAX.mint)!, decimals: 18, description: "TSLAx / USD" },
      { source: sourceOfAccount(SOL.feed)!, decimals: 8, description: "SOL / USD" },
    ];
    const feeds: Address[] = [];
    for (const s of specs) {
      feeds.push(getAddress((await pub.readContract({ address: set, abi: signerSetAbi, functionName: "predictFeed", args: [s.source, s.decimals, s.description] })) as Address));
      await mined(await deployer.writeContract({ address: set, abi: signerSetAbi, functionName: "deployFeed", args: [s.source, s.decimals, s.description] }));
    }
    const [tsla, sol] = feeds as [Address, Address];

    // rounds: each observed a few seconds before its block, signed by A, B or both, posted by one poster or the other
    const plan = [
      { feed: tsla, answer: 412_250_000_000_000_000_000n, ref: 470_000_001n, flags: 0, signers: [SIGNER_A], poster: 0 },
      { feed: sol, answer: 14_212_345_678n, ref: 9_001n, flags: 0, signers: [SIGNER_B], poster: 1 },
      { feed: tsla, answer: 520_000_000_000_000_000_000n, ref: 470_000_090n, flags: READING_FLAGS.STEP, signers: [SIGNER_A, SIGNER_B], poster: 0 },
      { feed: sol, answer: 14_300_000_000n, ref: 9_007n, flags: 0, signers: [SIGNER_A], poster: 0 },
      { feed: tsla, answer: 525_100_000_000_000_000_000n, ref: 470_090_000n, flags: READING_FLAGS.CLOSURE, signers: [SIGNER_B], poster: 1 },
    ];
    const sent: { feed: Address; n: number; tx: Hex; poster: Address; signers: Address[] }[] = [];
    const count = new Map<Address, number>();
    for (const r of plan) {
      await rpc("evm_increaseTime", [10]);
      await rpc("evm_mine");
      const tip = Number((await pub.getBlock()).timestamp);
      const observedAt = tip - 3;
      const poster = posters[r.poster]!;
      const digest = postDigest({ feed: r.feed, chainId: CHAIN_ID, answer: r.answer, observedAt, ref: r.ref, flags: r.flags, poster: poster.account.address });
      const sigs = packSignatures(await Promise.all(r.signers.map(async (k) => ({ signer: k.address, signature: await k.sign({ hash: digest }) }))));
      const tx = await poster.writeContract({ address: r.feed, abi: relayedFeedAbi, functionName: "post", args: [r.answer, observedAt, r.ref, r.flags, sigs] });
      await mined(tx);
      const n = (count.get(r.feed) ?? 0) + 1;
      count.set(r.feed, n);
      sent.push({ feed: r.feed, n, tx, poster: poster.account.address, signers: r.signers.map((k) => k.address) });
    }

    // the indexer, folding the SignerSet's feeds and their rounds over anvil's JSON-RPC
    const db: Database = openDb();
    const ix = new Indexer({ db, upstreams: [httpUpstream({ name: "anvil", url })], log: silentLogger, confirmations: 0 });
    ix.use(new SagittaPlugin({ registry: stub, startBlock: 0, chainId: CHAIN_ID, signerSet: set }));
    await ix.syncToHead();
    await ix.tick();
    await ix.tick();

    // what the chain holds, read back from it
    const onChain = async (feed: Address) => {
      const latest = (await pub.readContract({ address: feed, abi: relayedFeedAbi, functionName: "latestRoundData" })) as readonly [bigint, bigint, bigint, bigint, bigint];
      const rounds = [];
      for (let n = 1n; n <= (latest[0] & ((1n << 64n) - 1n)); n++) {
        const rd = (await pub.readContract({ address: feed, abi: relayedFeedAbi, functionName: "getRoundData", args: [roundIdOf(n)] })) as readonly [bigint, bigint, bigint, bigint, bigint];
        const word = decodeStoredRound((await pub.getStorageAt({ address: feed, slot: roundSlotOf(n) }))!);
        const s = sent.find((x) => x.feed === feed && x.n === Number(n))!;
        const receipt = await pub.getTransactionReceipt({ hash: s.tx });
        rounds.push({ round: Number(n), answer: rd[1], observedAt: Number(rd[2]), postedAt: Number(rd[3]), flags: Number(rd[4]), ref: word.ref, block: Number(receipt.blockNumber), tx: s.tx, poster: s.poster, signers: s.signers });
      }
      return rounds;
    };

    // 1. the fold: every feed the SignerSet deployed, and every round as the chain holds it
    expect(relayedFeeds(db).map((f) => [getAddress(f.feed), f.source, f.decimals, f.description])).toEqual(feeds.map((f, i) => [f, specs[i]!.source, specs[i]!.decimals, specs[i]!.description]));
    for (const feed of feeds) {
      const chainRounds = await onChain(feed);
      expect(chainRounds.length).toBe(count.get(feed)!);
      const folded = relayedRounds(db, feed, { n: 500 }).reverse();
      expect(
        folded.map((r) => ({ round: r.round, answer: r.answer, observedAt: r.observedAt, postedAt: r.ts, flags: r.flags, ref: r.ref, block: r.blockNumber, tx: r.txHash, poster: getAddress(r.poster), signers: (r.signers ?? []).map((x) => getAddress(x)) })),
      ).toEqual(chainRounds.map((r) => ({ ...r, signers: [...r.signers].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)) })));
    }

    // 2. GET /api/readings on the same store: a market reading TSLAx's feed answers its rounds, newest first, as the chain holds them
    db.query("INSERT INTO market (address, kind, source, symbol, feed_id, listing_key, created_block, created_at, created_tx) VALUES (?, 1, ?, 'TSLA', ?, ?, 1, 1, ?)").run(
      MARKET.toLowerCase(),
      tsla.toLowerCase(),
      `0x534147495454412e46454544${tsla.slice(2).toLowerCase()}`,
      `0x534147495454412e46454544${tsla.slice(2).toLowerCase()}`,
      `0x${"00".repeat(32)}`,
    );
    const api = new SagittaApi({ db: () => db, deployment: { chainId: CHAIN_ID, weth: stub, core: { timelock: stub, burnVault: stub, registry: stub, marketImpl: stub, factory: stub, sideImpl: stub } }, chainId: CHAIN_ID, client: null, memo: new Memo(), log: quiet });
    const router = new Router(quiet);
    sagittaRoutes(router, api);
    const res = await router.handle(new Request(`http://box/api/readings?market=${MARKET}`), "127.0.0.1");
    expect(res.status).toBe(200);
    const body = ReadingsResponse.parse(await res.json());
    expect([body.market, body.feed, body.path, body.source, body.decimals]).toEqual([MARKET, tsla, "stock", TSLAX.mint, 18]);
    const chainRounds = (await onChain(tsla)).reverse();
    expect(
      body.readings.map((r) => ({ round: r.round, answer: BigInt(r.answer), observedAt: r.observed_at, postedAt: r.posted_at, flags: r.flags, ref: BigInt(r.ref), block: r.block, tx: r.tx, poster: r.poster, signers: r.signers })),
    ).toEqual(chainRounds.map((r) => ({ ...r, signers: [...r.signers].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)) })));
    for (const r of body.readings) expect(r.price).toBeCloseTo(Number(BigInt(r.answer)) / 1e18, 6);
    db.close();
  });
});
