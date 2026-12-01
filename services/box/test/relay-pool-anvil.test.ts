// M3's done-when, "a ticket fills on a local node": the whole Elysium deploy on anvil (E4's relay-fill-anvil.test.ts
// harness: StagingDeploy's two passes around the launch feed's first round), then a Pump.fun coin's pool feed end to end:
//
// - the lister deploys the coin's pool feed (SignerSet.deployFeed, "TEST / SOL");
// - a listing ask in the box's kv (keeper/asks.ts): the box's relay asks the price signer for the feed's listing round,
//   which the signer signs only after the listing rules (the feed's identity, pump.fun's canonical WSOL pool, the mint,
//   the stem, the pool's age), and posts it;
// - the lister lists the feed and a market on it in one call (MarketFactory.createPoolFeedMarket: listPoolFeed, then the
//   market), and a trader commits a mint at c;
// - the round before poolTargetOf(c) is posted and fills nothing; then the box's relay posts the round at
//   poolTargetOf(c) = ceil5(c + 16), and the execute chore fills the ticket: the trader holds UP tokens.
// The origin is M0's recorded PumpSwap pool (services/box/test/fixtures/meme), served by test/meme-chains.ts with every
// block time shifted onto the local node's clock (a multiple of 5 s, so every mark reads as recorded), and its finalized
// tip moved with the test's clock. Skipped where anvil, forge or forge's artifacts (run `forge build` in contracts/ first)
// are missing. Nothing leaves 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { ORIGINS, poolSource, poolWordOf } from "@sagitta/config/origins";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { parseElysiumDeployment } from "@sagitta/config/deployments";
import { buildElysiumRecord } from "../../../packages/config/scripts/elysium-record";
import { feedId, marketAbi, marketFactoryAbi, poolReading, poolTargetOf, postDigest, relayedFeedAbi, sideTokenAbi, signerSetAbi, sourceOf, tx } from "@sagitta/sdk";
import type { Subprocess } from "bun";
import { type Address, createPublicClient, createWalletClient, defineChain, getAddress, type Hex, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildCore } from "../src/app";
import { loadConfig } from "../src/config";
import { openDatabase } from "../src/db/sqlite";
import { listingAsks, recordListingAsk } from "../src/keeper/asks";
import { SEND_LANE } from "../src/keeper/loop";
import { RELAY_LANE } from "../src/keeper/relay";
import { createLogger, silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import type { BoundRpc as SolanaRpc } from "../src/rpc/solana";
import { liveElysiumReads, RegistryMarkets } from "../src/signer/chain";
import { FeedSampler } from "../src/signer/chainlink";
import { SignerClient } from "../src/signer/client";
import { ClockGate } from "../src/signer/clock";
import { sampleOf, StockSampler } from "../src/signer/jupiter";
import { pumpMarks } from "../src/signer/pool";
import { LedgerReader, type SolanaCalls } from "../src/signer/pumpswap";
import { serveSigner, signerHandler } from "../src/signer/server";
import { AuditLog, PoolAudit, SignerService } from "../src/signer/service";
import { firstRounds, keeperPoster, readCore } from "../scripts/first-rounds";
import { spec } from "./fakes";
import { fakeIssuer, timeOf } from "./issuer";
import { type FakeSolana, loadPump, pumpSolana } from "./meme-chains";

const CONTRACTS = join(import.meta.dir, "..", "..", "..", "contracts");
const available = Bun.which("anvil") !== null && Bun.which("forge") !== null && existsSync(join(CONTRACTS, "out", "Deploy.s.sol", "Deploy.json")) && existsSync(join(CONTRACTS, "out", "MarketExec.sol"));
// CI's local-node job sets ELYSIUM_LOCAL_NODE=1: there a missing anvil, forge or artifact fails instead of skipping
if (process.env.ELYSIUM_LOCAL_NODE === "1" && !available) throw new Error("ELYSIUM_LOCAL_NODE=1, but anvil, forge or forge's artifacts (contracts/out) are missing");

// anvil's public development accounts: throwaway keys everyone knows
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  keeper: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  lister: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  trader: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
} as const satisfies Record<string, Hex>;
const PROPOSER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const GUARDIAN = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const SENTINEL = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const PEER = "0x00000000000000000000000000000000000000ab" as Address;
const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
const CHAIN_ID = 99_801;
const TOKEN = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks" && t.ticker === "AAPL")!;
const CODE = {
  createX: { at: ELYSIUM_INFRA.createX, file: "createx-runtime.hex", hash: "0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f" },
  multicall3: { at: ELYSIUM_INFRA.multicall3, file: "multicall3-runtime.hex", hash: "0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891" },
} as const;
const ARB_GAS_INFO_STUB: Hex = "0x60206000f3";
const slotAt = (t: number): bigint => BigInt(Math.ceil((t - 1_786_000_000) / 0.4));
/** M0's PumpSwap pool, and the fixture's listing round: its marks 465, 470 and 475, its oldest transaction at 415. */
const PUMP = loadPump();
const FIXTURE_LISTING_T = 1_796_049_475;

describe.skipIf(!available)("a pool feed's ticket fills on a local node (M3)", () => {
  let anvil: Subprocess | null = null;
  let url = "";
  const run = `box-pool-test-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  const deployDir = `deployments/dry-run/${run}`;
  const dirs: string[] = [];
  const cleanups: (() => unknown)[] = [];

  const rpcCall = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result as T;
  };

  const pass = async (signer: Address, sig?: string) => {
    const p = Bun.spawn(["forge", "script", "script/staging/StagingDeploy.s.sol", "--rpc-url", url, ...(sig ? ["--sig", sig] : ["--broadcast", "--slow", "--private-key", KEYS.deployer])], {
      cwd: CONTRACTS,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DRY_RUN: "true",
        ELYSIUM_STAGING_PROPOSER: PROPOSER,
        GUARDIAN,
        ELYSIUM_SENTINEL: SENTINEL,
        ELYSIUM_SIGNERS: signer,
        DEPLOY_DIR: deployDir,
        FOUNDRY_BROADCAST: `broadcast/dry-run/${run}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if ((await p.exited) !== 0) throw new Error(`forge script failed:\n${out.slice(-3_000)}\n${err.slice(-2_000)}`);
    return out;
  };

  beforeAll(async () => {
    for (let attempt = 0; attempt < 3 && !url; attempt++) {
      const port = 20_000 + Math.floor(Math.random() * 20_000);
      const p = Bun.spawn(["anvil", "--port", String(port), "--chain-id", String(CHAIN_ID), "--silent"], { stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 100; i++) {
        url = `http://127.0.0.1:${port}`;
        const ok = await rpcCall("eth_chainId").then(
          () => true,
          () => false,
        );
        if (ok) {
          anvil = p;
          break;
        }
        url = "";
        if (p.exitCode !== null) break;
        await Bun.sleep(100);
      }
      if (!url) p.kill();
    }
    if (!url) throw new Error("anvil did not start");
    for (const c of Object.values(CODE)) {
      const code = readFileSync(join(import.meta.dir, "fixtures", c.file), "utf8").trim() as Hex;
      expect(keccak256(code)).toBe(c.hash);
      await rpcCall("anvil_setCode", [c.at, code]);
    }
    await rpcCall("anvil_setCode", ["0x000000000000000000000000000000000000006C", ARB_GAS_INFO_STUB]);
    mkdirSync(join(CONTRACTS, deployDir, String(CHAIN_ID)), { recursive: true });
  });

  afterAll(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
    anvil?.kill();
    rmSync(join(CONTRACTS, deployDir), { recursive: true, force: true });
    rmSync(join(CONTRACTS, "broadcast", "dry-run", run), { recursive: true, force: true });
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("deploy; a pool feed's listing round for a listing ask; createPoolFeedMarket; the round at poolTargetOf(c) fills the ticket, the one before does not", async () => {
    const chain = defineChain({ id: CHAIN_ID, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    const pub = createPublicClient({ chain, transport: http(url), pollingInterval: 100 });
    const signerKey = privateKeyToAccount(SIGNER_KEY);
    const keeper = privateKeyToAccount(KEYS.keeper);
    const tip = async () => Number((await pub.getBlock()).timestamp);
    /** The next block's timestamp, exactly. */
    const at = (t: number) => rpcCall("evm_setNextBlockTimestamp", [t]);

    // the deploy, as E4's local-node test runs it: one stock launch feed, its first round between the two passes
    writeFileSync(
      join(CONTRACTS, deployDir, String(CHAIN_ID), "launch-feeds.json"),
      JSON.stringify([{ symbol: TOKEN.ticker, source: sourceOf(TOKEN.mint), feedClass: "Equity24x5", decimals: 18, description: `${TOKEN.symbol} / USD` }]),
    );
    expect(await pass(signerKey.address)).toContain("1 of 1 launch feeds have no round yet");
    const coreJson = readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8");
    const core = readCore(coreJson);
    const factory = getAddress((JSON.parse(coreJson) as { factory: string }).factory);

    // the price signer, on a unix socket as on the box: the stock path's recorded Jupiter answer and fake issuer, and
    // the pool path on M0's PumpSwap pool, shifted onto the local node's clock below
    let skewMs = 0;
    const now = () => Date.now() + skewMs;
    const dir = mkdtempSync(join(tmpdir(), "sagitta-pool-fill-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "signer.sqlite"));
    cleanups.push(() => db.close());
    const rpc = new RpcClient([spec("anvil", url)], { userAgent: "t", log: silentLogger, probeIntervalMs: 0 });
    const reads = liveElysiumReads({ rpc: bindRpc(rpc, "keeper"), chain, markets: new RegistryMarkets(db, { registry: core.registry, fromBlock: core.startBlock }) });
    const sampler = new StockSampler({ key: null, tracked: () => [], fetch: async () => new Response("{}"), now });
    const issuer = fakeIssuer({ mintAuthority: "7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj" });
    // Solana as the fixture recorded it: until the shift is set below, its tip stays before every recorded transaction
    let shift = 0;
    let sol: FakeSolana = pumpSolana(PUMP, { tip: 0 });
    const solana: SolanaCalls = { call: (method, params, o) => sol.call(method, params, o) };
    const feeds = new FeedSampler({ rpc: {} as SolanaRpc, tracked: () => [] });
    const service = new SignerService({
      key: signerKey,
      chainId: CHAIN_ID,
      signerSet: core.signerSet,
      registry: core.registry,
      reads,
      sampler,
      feeds,
      audit: new AuditLog(db),
      posters: [keeper.address],
      role: "primary",
      issuer,
      clock: new ClockGate({ solana: async () => (shift ? sol.tip : Math.floor(now() / 1000)), elysium: tip, now }),
      now,
      pools: { sources: { solana: new LedgerReader(solana), robinhood: null, pons: null }, audit: new PoolAudit(db), follower: null },
    });
    const socket = join(dir, "signer.sock");
    const server = serveSigner(socket, signerHandler({ service, sampler, feeds, audit: new AuditLog(db), log: silentLogger }));
    cleanups.push(() => server.stop());

    await rpcCall("anvil_setBalance", [keeper.address, "0x56bc75e2d63100000"]);
    const blockId = slotAt((await tip()) - 2);
    sampler.add((await sampleOf(TOKEN.mint, `{"usdPrice":229.13,"blockId":${blockId},"decimals":8,"liquidity":812345.25}`, now()))!);
    const first = await firstRounds({ feeds: core.feeds, poster: keeper.address, signer: new SignerClient({ socket }), reads, post: keeperPoster({ rpc, chain, key: KEYS.keeper }), log: () => {}, deadlineMs: 30_000, everyMs: 200 });
    expect(first).toMatchObject({ posted: [core.feeds[0]!.feed], held: [], waiting: [] });
    expect(timeOf(blockId)).toBeGreaterThan(0);
    expect(await pass(signerKey.address)).toContain("bootstrap: sealed with version 1");
    expect(await pass(signerKey.address, "recordBootstrap()")).toContain("its input is exactly the launch setup");
    const deployed = JSON.parse(readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8")) as Record<string, unknown>;
    const record = parseElysiumDeployment(buildElysiumRecord(deployed), CHAIN_ID)!;

    // the lister deploys the coin's pool feed (anyone may): the SignerSet's CREATE2 feed for the pool's source word
    const lister = createWalletClient({ account: privateKeyToAccount(KEYS.lister), chain, transport: http(url) });
    const word = poolWordOf("solana", PUMP.pool.address)!;
    const source = poolSource("solana", word);
    const description = "TEST / SOL";
    const feed = getAddress((await pub.readContract({ address: core.signerSet, abi: signerSetAbi, functionName: "predictFeed", args: [source, 18, description] })) as Address);
    const deployedFeed = await pub.waitForTransactionReceipt({ hash: await lister.writeContract({ address: core.signerSet, abi: signerSetAbi, functionName: "deployFeed", args: [source, 18, description] }) });
    expect(deployedFeed.status).toBe("success");

    // the recorded pool onto the local node's clock: the fixture's listing round (marks 465 to 475) at T_L, a grid time
    // past the chain's tip, every block time moved by the same multiple of 5 s
    const TL = Math.ceil(((await tip()) + 10) / 5) * 5;
    shift = TL - FIXTURE_LISTING_T;
    sol = pumpSolana(PUMP, { shift, tip: TL + 1 });
    const setClock = (t: number) => {
      sol.tip = t - 1;
      skewMs = t * 1000 + 500 - Date.now();
    };

    // the box on Elysium's testnet from the deployed record
    const boxDir = mkdtempSync(join(tmpdir(), "sagitta-pool-fill-box-"));
    dirs.push(boxDir);
    const config = loadConfig(
      { BOX_ROLE: "keeper", BOX_NETWORK: "testnet", BOX_DATA_DIR: boxDir, DRY_RUN: "0", KEEPER_PRIVATE_KEY: KEYS.keeper, KEEPER_PEER_ADDRESS: PEER, KEEPER_MARKETS_FROM_BLOCK: "0", ELYSIUM_TESTNET_RPC_URL: url, ELYSIUM_TESTNET_PUBLIC_RPC_URL: url, ELYSIUM_SIGNER_SOCKET: socket },
      { elysium: record },
    );
    const box = buildCore(config, { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false, fetch: (u, init) => (u.startsWith(url) ? fetch(u, init) : Promise.reject(new Error("no network beyond the local node in this test"))) });
    cleanups.push(() => box.close());

    // a listing ask (as a pool feed's create-market records it, M5): the relay buys the feed's listing round
    await at(TL + 1);
    await rpcCall("evm_mine", []);
    setClock(TL + 2);
    recordListingAsk(box.deps.kv, { feed, origin: "solana", pool: PUMP.pool.address, at: Date.now() });
    await at(TL + 2);
    const asked = await box.keeper.runLane(RELAY_LANE);
    expect(asked?.chores.find((c) => c.name === "relay")?.note).toContain("1 rounds posted");
    const listed = await reads.feed(feed);
    expect(listed.latest).toMatchObject({ n: 1n, observedAt: TL, flags: 0 });
    // the signer logged it as a listing round, with the coin the rules named
    const log = await new SignerClient({ socket }).poolLog(feed, TL);
    expect(log[0]).toMatchObject({ listing: true, coin: PUMP.pool.facts.mint0, origin: "solana" });

    // the feed and a market on it in one call, then a mint committed at c = T_L + 4
    const id = feedId(feed);
    const [upSalt, downSalt] = tx.listingSalts(lister.account.address, id, 0n);
    const seed = (await pub.readContract({ address: factory, abi: marketFactoryAbi, functionName: "seedWei" })) as bigint;
    await at(TL + 3);
    const made = await pub.waitForTransactionReceipt({ hash: await lister.writeContract({ address: factory, abi: marketFactoryAbi, functionName: "createPoolFeedMarket", args: [feed, ORIGINS.solana.id, word, description, upSalt, downSalt], value: seed }) });
    expect(made.status).toBe("success");
    const created = (await pub.getContractEvents({ address: factory, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: made.blockNumber, toBlock: made.blockNumber }))[0]!;
    const market = getAddress((created.args as { market: Address }).market);
    const trader = createWalletClient({ account: privateKeyToAccount(KEYS.trader), chain, transport: http(url) });
    await at(TL + 4);
    const committed = await pub.waitForTransactionReceipt({ hash: await trader.writeContract({ address: market, abi: marketAbi, functionName: "commitMint", args: [0, trader.account.address, "0x0000000000000000000000000000000000000000", trader.account.address], value: 10n ** 17n }) });
    expect(committed.status).toBe("success");
    const c = Number((await pub.getBlock({ blockNumber: committed.blockNumber })).timestamp);
    expect(c).toBe(TL + 4);
    const T = poolTargetOf(c);
    expect(T).toBe(TL + 20);
    const cfg = (await pub.readContract({ address: market, abi: marketAbi, functionName: "config" })) as { upToken: Address };
    const upOf = async () => (await pub.readContract({ address: cfg.upToken, abi: sideTokenAbi, functionName: "balanceOf", args: [trader.account.address] })) as bigint;
    expect(await upOf()).toBe(0n);

    // 25 blocks, a second apart (the box and the signer read markets 20 blocks below the head)
    await rpcCall("anvil_mine", ["0x19", "0x1"]);
    const head = await tip();
    setClock(head);

    // the round before poolTargetOf(c), at T − 5: its maturity (T − 20) is not past c, so it fills nothing
    const before = pumpMarks(new LedgerReader(solana), PUMP.pool.address, T - 5);
    const marks = await before;
    if ("refused" in marks) throw new Error(marks.refused);
    const r5 = poolReading(T - 5, marks.marks);
    if ("refused" in r5) throw new Error(r5.refused);
    const digest = postDigest({ feed, chainId: CHAIN_ID, answer: r5.answer, observedAt: T - 5, ref: r5.ref, flags: 0, poster: lister.account.address });
    const sig = await signerKey.sign({ hash: digest });
    const early = await pub.waitForTransactionReceipt({ hash: await lister.writeContract({ address: feed, abi: relayedFeedAbi, functionName: "post", args: [r5.answer, T - 5, r5.ref, 0, sig] }) });
    expect(early.status).toBe("success");
    expect((await box.keeper.runLane("markets"))?.chores[0]?.note).toStartWith("1 markets via factory");
    // the execute chore may apply the round (a move of the pots), but the ticket stays waiting for its own round
    await box.keeper.runLane(SEND_LANE);
    expect(await upOf()).toBe(0n);
    const waiting = (await pub.readContract({ address: market, abi: marketAbi, functionName: "needsWork" })) as { barrier: number; executable: boolean };
    expect([Number(waiting.barrier), waiting.executable]).toEqual([c, false]);

    // the box's relay posts the round at poolTargetOf(c), and the execute chore fills the ticket
    setClock((await tip()) + 1);
    const relayed = await box.keeper.runLane(RELAY_LANE);
    expect(relayed?.chores.find((x) => x.name === "relay")?.note).toContain("1 rounds posted");
    const after = await reads.feed(feed);
    expect(after.latest).toMatchObject({ n: 3n, observedAt: T, flags: 0 });
    expect(listingAsks(box.deps.kv, Date.now())).toEqual([]);
    // the execute chore now, whatever its schedule (the send lane ran a moment ago)
    expect(await box.keeper.runChore("execute")).toMatchObject({ outcome: "ok", sent: 1 });
    expect(await upOf()).toBeGreaterThan(0n);
    // the signer's log holds the ticket's round and its three marks, as the recorded readings read them
    const ticketRound = (await new SignerClient({ socket }).poolLog(feed, T))[0]!;
    expect(ticketRound).toMatchObject({ listing: false, observedAt: T, answer: after.latest!.answer.toString() });
    expect(ticketRound.marks.map((m) => m.m)).toEqual([T - 10, T - 5, T]);
    expect(ticketRound.meanTickWad).toBe(PUMP.readings.w15.find((w) => w.T === T - shift)!.tickWad);
  }, 300_000);
});
