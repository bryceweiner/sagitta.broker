// The memecoin launch batch's relayed listing (scripts/meme-batch.ts listRelayed) on a local node, in
// relay-pool-anvil.test.ts's harness: the whole Elysium deploy on anvil (StagingDeploy's two passes around the launch
// feed's first round), the price signer on a unix socket with M0's recorded PumpSwap pool shifted onto the node's clock,
// then one runner listed as the batch lists it from the keeper's key:
//
// - SignerSet.deployFeed for the pool's feed ("TEST / SOL");
// - the listing round, asked of the signer over its socket as the relay asks it for a listing ask (/v1/pool, listing),
//   signed only after the listing rules, and posted by the keeper;
// - MarketFactory.createPoolFeedMarket: the feed listed in the Pool class and a market on it.
// A second run of the same runner finds it listed and sends nothing. Skipped where anvil, forge or forge's artifacts (run
// `forge build` in contracts/ first) are missing. Nothing leaves 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { parseElysiumDeployment } from "@sagitta/config/deployments";
import { poolSource, poolWordOf } from "@sagitta/config/origins";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { feedId, marketFactoryAbi, nodeHeaders, registryAbi, signerSetAbi, sourceOf } from "@sagitta/sdk";
import type { Subprocess } from "bun";
import { type Address, createPublicClient, createWalletClient, defineChain, getAddress, type Hex, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildElysiumRecord } from "../../../packages/config/scripts/elysium-record";
import { openDatabase } from "../src/db/sqlite";
import { silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import type { BoundRpc as SolanaRpc } from "../src/rpc/solana";
import { liveElysiumReads, RegistryMarkets } from "../src/signer/chain";
import { FeedSampler } from "../src/signer/chainlink";
import { SignerClient } from "../src/signer/client";
import { ClockGate } from "../src/signer/clock";
import { sampleOf, StockSampler } from "../src/signer/jupiter";
import { LedgerReader, type SolanaCalls } from "../src/signer/pumpswap";
import { serveSigner, signerHandler } from "../src/signer/server";
import { AuditLog, PoolAudit, SignerService } from "../src/signer/service";
import { firstRounds, keeperPoster, readCore } from "../scripts/first-rounds";
import { type ListDeps, listRelayed, type Runner } from "../scripts/meme-batch";
import { spec } from "./fakes";
import { fakeIssuer } from "./issuer";
import { type FakeSolana, loadPump, pumpSolana } from "./meme-chains";

const CONTRACTS = join(import.meta.dir, "..", "..", "..", "contracts");
const available = Bun.which("anvil") !== null && Bun.which("forge") !== null && existsSync(join(CONTRACTS, "out", "Deploy.s.sol", "Deploy.json")) && existsSync(join(CONTRACTS, "out", "MarketExec.sol"));
if (process.env.ELYSIUM_LOCAL_NODE === "1" && !available) throw new Error("ELYSIUM_LOCAL_NODE=1, but anvil, forge or forge's artifacts (contracts/out) are missing");

// anvil's public development accounts: throwaway keys everyone knows
const KEYS = { deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", keeper: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" } as const satisfies Record<string, Hex>;
const PROPOSER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const GUARDIAN = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const SENTINEL = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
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

describe.skipIf(!available)("the meme batch lists a relayed coin on a local node", () => {
  let anvil: Subprocess | null = null;
  let url = "";
  const run = `box-meme-batch-test-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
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
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DRY_RUN: "true", ELYSIUM_STAGING_PROPOSER: PROPOSER, GUARDIAN, ELYSIUM_SENTINEL: SENTINEL, ELYSIUM_SIGNERS: signer, DEPLOY_DIR: deployDir, FOUNDRY_BROADCAST: `broadcast/dry-run/${run}` },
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

  test("deployFeed, the signer's listing round posted by the keeper, createPoolFeedMarket; a second run sends nothing", async () => {
    const chain = defineChain({ id: CHAIN_ID, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    const pub = createPublicClient({ chain, transport: http(url), pollingInterval: 100 });
    const signerKey = privateKeyToAccount(SIGNER_KEY);
    const keeper = privateKeyToAccount(KEYS.keeper);
    const tip = async () => Number((await pub.getBlock()).timestamp);

    // the deploy: one stock launch feed, its first round between the two passes
    writeFileSync(
      join(CONTRACTS, deployDir, String(CHAIN_ID), "launch-feeds.json"),
      JSON.stringify([{ symbol: TOKEN.ticker, source: sourceOf(TOKEN.mint), feedClass: "Equity24x5", decimals: 18, description: `${TOKEN.symbol} / USD` }]),
    );
    expect(await pass(signerKey.address)).toContain("1 of 1 launch feeds have no round yet");
    const core = readCore(readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8"));

    // the price signer on a unix socket: the stock path's recorded sample, and the pool path on M0's PumpSwap pool
    let skewMs = 0;
    const now = () => Date.now() + skewMs;
    const dir = mkdtempSync(join(tmpdir(), "sagitta-meme-batch-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "signer.sqlite"));
    cleanups.push(() => db.close());
    const rpc = new RpcClient([spec("anvil", url)], { userAgent: "t", log: silentLogger, probeIntervalMs: 0 });
    const reads = liveElysiumReads({ rpc: bindRpc(rpc, "keeper"), chain, markets: new RegistryMarkets(db, { registry: core.registry, fromBlock: core.startBlock }) });
    const sampler = new StockSampler({ key: null, tracked: () => [], fetch: async () => new Response("{}"), now });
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
      issuer: fakeIssuer({ mintAuthority: "7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj" }),
      clock: new ClockGate({ solana: async () => (shift ? sol.tip : Math.floor(now() / 1000)), elysium: tip, now }),
      now,
      pools: { sources: { solana: new LedgerReader(solana), robinhood: null, pons: null }, audit: new PoolAudit(db), follower: null },
    });
    const socket = join(dir, "signer.sock");
    const server = serveSigner(socket, signerHandler({ service, sampler, feeds, audit: new AuditLog(db), log: silentLogger }));
    cleanups.push(() => server.stop());

    await rpcCall("anvil_setBalance", [keeper.address, "0x56bc75e2d63100000"]);
    sampler.add((await sampleOf(TOKEN.mint, `{"usdPrice":229.13,"blockId":${slotAt((await tip()) - 2)},"decimals":8,"liquidity":812345.25}`, now()))!);
    const first = await firstRounds({ feeds: core.feeds, poster: keeper.address, signer: new SignerClient({ socket }), reads, post: keeperPoster({ rpc, chain, key: KEYS.keeper }), log: () => {}, deadlineMs: 30_000, everyMs: 200 });
    expect(first.waiting).toEqual([]);
    expect(await pass(signerKey.address)).toContain("bootstrap: sealed with version 1");
    expect(await pass(signerKey.address, "recordBootstrap()")).toContain("its input is exactly the launch setup");
    const record = parseElysiumDeployment(buildElysiumRecord(JSON.parse(readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8")) as Record<string, unknown>), CHAIN_ID)!;

    // the recorded pool onto the node's clock: the fixture's listing round (marks 465 to 475) at T_L, a grid time past
    // the chain's tip; the chain, Solana's finalized tip and the signer's clock within the clock gate's 3 s of each other
    const TL = Math.ceil(((await tip()) + 10) / 5) * 5;
    shift = TL - FIXTURE_LISTING_T;
    sol = pumpSolana(PUMP, { shift, tip: TL + 1 });
    await rpcCall("evm_setNextBlockTimestamp", [TL + 1]);
    await rpcCall("evm_mine", []);
    skewMs = (TL + 2) * 1000 + 500 - Date.now();

    // the runner as the plan names it, listed from the keeper's key as the batch lists it
    const wallet = createWalletClient({ account: keeper, chain, transport: http(url) });
    const sent: string[] = [];
    const deps: ListDeps = {
      record,
      chain,
      keeper: keeper.address,
      send: async (to, data, value = 0n) => {
        const hash = await wallet.sendTransaction({ account: keeper, chain, to, data, value });
        const rc = await pub.waitForTransactionReceipt({ hash });
        if (rc.status !== "success") throw new Error(`${hash} reverted`);
        sent.push(to);
        return hash;
      },
      read: <T>(to: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: to, abi, functionName, args } as never) as Promise<T>,
      code: (at) => pub.getCode({ address: at }),
      reads,
      signer: new SignerClient({ socket }),
      post: keeperPoster({ rpc, chain, key: KEYS.keeper }),
      proofRpc: { call: (m, p) => rpcCall(m, [...p]) },
      headers: nodeHeaders,
      log: () => {},
      dryRun: false,
      now: () => Math.floor(now() / 1000),
      sleep: (ms) => Bun.sleep(Math.min(ms, 200)),
      listingRoundMs: 20_000,
    };
    const runner: Runner = { origin: "solana", launchpad: "Pump.fun", pool: PUMP.pool.address, coin: PUMP.pool.facts.mint0, stem: "TEST", description: "TEST / SOL", key: null, volumeUsdH24: 1, name: "TEST / SOL", page: 1, position: 1 };
    const note = await listRelayed(runner, deps);
    expect(note).toContain("listed on feed");

    // the feed: the SignerSet's for the pool's source word, its listing round (observed at T_L, flags 0), listed in the
    // Pool class with one market
    const source = poolSource("solana", poolWordOf("solana", PUMP.pool.address)!);
    const feed = getAddress((await pub.readContract({ address: core.signerSet, abi: signerSetAbi, functionName: "predictFeed", args: [source, 18, "TEST / SOL"] })) as Address);
    expect(sent.map((a) => getAddress(a))).toEqual([getAddress(core.signerSet), getAddress(record.core.factory)]);
    expect((await reads.feed(feed)).latest).toMatchObject({ n: 1n, observedAt: TL, flags: 0 });
    expect(await pub.readContract({ address: core.registry, abi: registryAbi, functionName: "poolFeedOf", args: [source] })).toBe(feedId(feed));
    expect(Number(await pub.readContract({ address: core.registry, abi: registryAbi, functionName: "listingNonce", args: [feedId(feed)] }))).toBe(1);
    const created = await pub.getContractEvents({ address: record.core.factory, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: 0n });
    expect(created.some((l) => String((l.args as { listingKey: Hex }).listingKey).toLowerCase() === feedId(feed).toLowerCase())).toBe(true);
    // the signer logged a listing round for the coin the rules named
    expect((await new SignerClient({ socket }).poolLog(feed, TL))[0]).toMatchObject({ listing: true, coin: PUMP.pool.facts.mint0, origin: "solana" });

    // a second run finds the runner listed and sends nothing
    expect(await listRelayed(runner, deps)).toContain("already listed");
    expect(sent).toHaveLength(2);
  }, 300_000);
});
