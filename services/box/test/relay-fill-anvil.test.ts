// E4's done-when, "a ticket fills on a local node": the whole Elysium deploy on anvil, the launch feed's first round,
// a market listed and a mint committed, then the box's own wiring posts the round the ticket needs and fills it.
//
// - anvil as chain 99801, with CreateX's and Multicall3's runtime code set at their addresses (both recorded from
//   Elysium, their code hashes checked) and a stub ArbGasInfo answering a zero minimum gas price;
// - contracts/script/staging/StagingDeploy.s.sol's two passes (mainnet's Deploy.s.sol with the testnet's WHYPE, no
//   Montra and a short delay), as forge script runs them (DRY_RUN, which refuses any node but anvil): pass 1 deploys the
//   core and the launch feed and stops; scripts/first-rounds.ts asks the price signer (over its unix socket) for the
//   feed's listing round and posts it as the keeper; pass 2 bootstraps and seals;
// - a market listed on the feed through MarketFactory and a mint committed on it, then 75 s of chain time;
// - recordBootstrap() marks core.json deployed, and packages/config's record writer turns it into the Elysium record
//   (shared decision 2) the box loads;
// - the box on Elysium's testnet from that record (config.ts loadConfig, the box's adapter, relayRuns; no chain or
//   deployment patched in): its relay chore asks the signer for the round the ticket needs and posts it through the
//   keeper's KeySigner, and the execute chore fills the ticket: the trader holds UP tokens, from a round observed more
//   than 60 s after the commit.
// The price is a recorded Jupiter answer; Solana's block times come from the test's fake issuer. Skipped where anvil,
// forge or forge's artifacts (run `forge build` in contracts/ first) are missing. Nothing leaves 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { parseElysiumDeployment } from "@sagitta/config/deployments";
import { ELYSIUM_TESTNET_CONTRACTS } from "@sagitta/config/elysium-testnet";
import { buildElysiumRecord } from "../../../packages/config/scripts/elysium-record";
import { feedId, marketAbi, marketFactoryAbi, relayedFeedAbi, sideTokenAbi, signerSetAbi, sourceOf, tx } from "@sagitta/sdk";
import type { Subprocess } from "bun";
import { type Address, createPublicClient, createWalletClient, defineChain, encodeFunctionData, getAddress, type Hex, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildCore } from "../src/app";
import { loadConfig } from "../src/config";
import { openDatabase } from "../src/db/sqlite";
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
import { serveSigner, signerHandler } from "../src/signer/server";
import { AuditLog, SignerService } from "../src/signer/service";
import { firstRounds, keeperPoster, readCore } from "../scripts/first-rounds";
import { spec } from "./fakes";
import { fakeIssuer, timeOf } from "./issuer";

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
const PROPOSER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address; // staging's proposer: the testnet has no Safe
const GUARDIAN = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const SENTINEL = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const PEER = "0x00000000000000000000000000000000000000ab" as Address;
const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
const CHAIN_ID = 99_801;
const TOKEN = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks" && t.ticker === "AAPL")!;
/** CreateX's and Multicall3's runtime code hashes (both read from Elysium, where they sit at the canonical addresses). */
const CODE = {
  createX: { at: ELYSIUM_INFRA.createX, file: "createx-runtime.hex", hash: "0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f" },
  multicall3: { at: ELYSIUM_INFRA.multicall3, file: "multicall3-runtime.hex", hash: "0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891" },
} as const;
/** ArbGasInfo (0x…6C) answering getMinimumGasPrice() with 0: PUSH1 32, PUSH1 0, RETURN (32 zero bytes). */
const ARB_GAS_INFO_STUB: Hex = "0x60206000f3";
/** A Solana slot whose block time (the fake issuer's: 400 ms a slot) is `t`. */
const slotAt = (t: number): bigint => BigInt(Math.ceil((t - 1_786_000_000) / 0.4));

describe.skipIf(!available)("a ticket fills on a local node", () => {
  let anvil: Subprocess | null = null;
  let url = "";
  const run = `box-test-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  const deployDir = `deployments/dry-run/${run}`;
  const dirs: string[] = [];
  const cleanups: (() => unknown)[] = [];

  const rpcCall = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result as T;
  };

  /** StagingDeploy's run(), one pass, against the local node; with `sig`, another entry point (recordBootstrap()). */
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
    // Elysium's CreateX and Multicall3, byte for byte, and a stub ArbGasInfo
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

  test("deploy, first round, bootstrap; then a committed mint fills on the round the box's relay posts", async () => {
    const chain = defineChain({ id: CHAIN_ID, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    const pub = createPublicClient({ chain, transport: http(url), pollingInterval: 100 });
    const signerKey = privateKeyToAccount(SIGNER_KEY);
    const keeper = privateKeyToAccount(KEYS.keeper);
    const tip = async () => Number((await pub.getBlock()).timestamp);

    // the launch list: one stock token (xStocks' AAPL), as the launch-list writer emits it
    writeFileSync(
      join(CONTRACTS, deployDir, String(CHAIN_ID), "launch-feeds.json"),
      JSON.stringify([{ symbol: TOKEN.ticker, source: sourceOf(TOKEN.mint), feedClass: "Equity24x5", decimals: 18, description: `${TOKEN.symbol} / USD` }]),
    );

    // pass 1: the core and the launch feed, then a stop: the feed has no round yet
    expect(await pass(signerKey.address)).toContain("1 of 1 launch feeds have no round yet");
    const coreJson = readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8");
    const core = readCore(coreJson);
    const raw = JSON.parse(coreJson) as Record<string, unknown>;
    const factory = getAddress(raw.factory as string);
    expect(core.feeds).toHaveLength(1);
    const feed = core.feeds[0]!.feed;

    // the price signer, on a unix socket as on the box: the recorded Jupiter answers, the fake issuer's block times, a
    // clock the test moves with the chain's
    let skewMs = 0;
    const now = () => Date.now() + skewMs;
    const dir = mkdtempSync(join(tmpdir(), "sagitta-fill-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "signer.sqlite"));
    cleanups.push(() => db.close());
    const rpc = new RpcClient([spec("anvil", url)], { userAgent: "t", log: silentLogger, probeIntervalMs: 0 });
    const reads = liveElysiumReads({ rpc: bindRpc(rpc, "keeper"), chain, markets: new RegistryMarkets(db, { registry: core.registry, fromBlock: core.startBlock }) });
    const sampler = new StockSampler({ key: null, tracked: () => [], fetch: async () => new Response("{}"), now });
    const issuer = fakeIssuer({ mintAuthority: TOKEN.issuer === "xstocks" ? "7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj" : null });
    const service = new SignerService({
      key: signerKey,
      chainId: CHAIN_ID,
      signerSet: core.signerSet,
      registry: core.registry,
      reads,
      sampler,
      feeds: new FeedSampler({ rpc: {} as SolanaRpc, tracked: () => [] }),
      audit: new AuditLog(db),
      posters: [keeper.address],
      role: "primary",
      issuer,
      clock: new ClockGate({ solana: async () => Math.floor(now() / 1000), elysium: tip, now }),
      now,
    });
    const socket = join(dir, "signer.sock");
    const server = serveSigner(socket, signerHandler({ service, sampler, feeds: new FeedSampler({ rpc: {} as SolanaRpc, tracked: () => [] }), audit: new AuditLog(db), log: silentLogger }));
    cleanups.push(() => server.stop());
    const sample = async (t: number, price: string) => {
      const blockId = slotAt(t);
      sampler.add((await sampleOf(TOKEN.mint, `{"usdPrice":${price},"blockId":${blockId},"decimals":8,"liquidity":812345.25}`, now()))!);
      return { blockId, time: timeOf(blockId) };
    };

    // the first round: scripts/first-rounds.ts asks for the listing round and posts it as the keeper
    await rpcCall("anvil_setBalance", [keeper.address, "0x56bc75e2d63100000"]);
    const first = await sample((await tip()) - 2, "229.13");
    const lines: string[] = [];
    const r = await firstRounds({ feeds: core.feeds, poster: keeper.address, signer: new SignerClient({ socket }), reads, post: keeperPoster({ rpc, chain, key: KEYS.keeper }), log: (l) => lines.push(l), deadlineMs: 30_000, everyMs: 200 });
    expect(r).toMatchObject({ posted: [feed], held: [], waiting: [] });
    expect(lines.join("\n")).toContain("first round posted");
    const one = await reads.feed(feed);
    expect(one.latest).toMatchObject({ n: 1n, ref: first.blockId, observedAt: first.time, flags: 0 });

    // pass 2: everything reused, the feed checked, the bootstrap and the seal
    expect(await pass(signerKey.address)).toContain("bootstrap: sealed with version 1, the SignerSet as guardian and 1 of 1 feeds");
    // recordBootstrap(): core.json records the bootstrap and reads "deployed"; the record writer takes it from there
    expect(await pass(signerKey.address, "recordBootstrap()")).toContain("its input is exactly the launch setup");
    const deployed = JSON.parse(readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8")) as Record<string, unknown>;
    expect(deployed.status).toBe("deployed");
    // StagingDeploy writes the testnet's own WHYPE and no V4StateRoots, so the record writer takes its core.json as it is
    expect(deployed.weth).toBe(ELYSIUM_TESTNET_CONTRACTS.whype);
    expect(deployed.stateRoots).toBeUndefined();
    const record = parseElysiumDeployment(buildElysiumRecord(deployed), CHAIN_ID)!;
    expect(record).toMatchObject({ chainId: CHAIN_ID, status: "deployed", timelockDelay: 300, weth: ELYSIUM_TESTNET_CONTRACTS.whype, core: { signerSet: core.signerSet, registry: core.registry, v4StateRoots: null }, feeds: [{ feed }], burn: null, governance: { safe: PROPOSER } });

    // a market on the feed, and a mint committed on it
    const lister = createWalletClient({ account: privateKeyToAccount(KEYS.lister), chain, transport: http(url) });
    const id = feedId(feed);
    const [upSalt, downSalt] = tx.listingSalts(lister.account.address, id, 0n);
    const seed = (await pub.readContract({ address: factory, abi: marketFactoryAbi, functionName: "seedWei" })) as bigint;
    const listed = await pub.waitForTransactionReceipt({ hash: await lister.writeContract({ address: factory, abi: marketFactoryAbi, functionName: "createFeedMarket", args: [id, upSalt, downSalt], value: seed }) });
    expect(listed.status).toBe("success");
    const created = (await pub.getContractEvents({ address: factory, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: listed.blockNumber, toBlock: listed.blockNumber }))[0]!;
    const market = getAddress((created.args as { market: Address }).market);
    const trader = createWalletClient({ account: privateKeyToAccount(KEYS.trader), chain, transport: http(url) });
    const committed = await pub.waitForTransactionReceipt({ hash: await trader.writeContract({ address: market, abi: marketAbi, functionName: "commitMint", args: [0, trader.account.address, "0x0000000000000000000000000000000000000000", trader.account.address], value: 10n ** 17n }) });
    expect(committed.status).toBe("success");
    const commitTime = Number((await pub.getBlock({ blockNumber: committed.blockNumber })).timestamp);
    const cfg = (await pub.readContract({ address: market, abi: marketAbi, functionName: "config" })) as { upToken: Address };
    expect(await pub.readContract({ address: cfg.upToken, abi: sideTokenAbi, functionName: "balanceOf", args: [trader.account.address] })).toBe(0n);

    // 75 s of chain time, 25 blocks (the box and the signer read markets 20 blocks below the head); the signer's clock
    // follows; a Jupiter sample observed after the ticket's threshold (commit + 61 s)
    await rpcCall("anvil_mine", ["0x19", "0x3"]);
    skewMs = (await tip()) * 1000 + 500 - Date.now();
    const second = await sample((await tip()) - 2, "231.07");
    expect(second.time).toBeGreaterThanOrEqual(commitTime + 61);

    // the box on Elysium: the relay posts the round through the keeper's KeySigner, the execute chore fills the ticket
    const boxDir = mkdtempSync(join(tmpdir(), "sagitta-fill-box-"));
    dirs.push(boxDir);
    const env = {
      BOX_ROLE: "keeper",
      BOX_NETWORK: "testnet",
      BOX_DATA_DIR: boxDir,
      DRY_RUN: "0",
      KEEPER_PRIVATE_KEY: KEYS.keeper,
      KEEPER_PEER_ADDRESS: PEER,
      KEEPER_MARKETS_FROM_BLOCK: "0",
      // both of the box's Elysium upstreams on the local node
      ELYSIUM_TESTNET_RPC_URL: url,
      ELYSIUM_TESTNET_PUBLIC_RPC_URL: url,
      ELYSIUM_SIGNER_SOCKET: socket,
    };
    const config = loadConfig(env, { elysium: record });
    expect([config.chain, config.chainId, config.deployment?.core.registry]).toEqual(["elysium", CHAIN_ID, core.registry]);
    const box = buildCore(config, { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false, fetch: (u, init) => (u.startsWith(url) ? fetch(u, init) : Promise.reject(new Error("no network beyond the local node in this test"))) });
    cleanups.push(() => box.close());
    expect(box.keeper.status().lanes.find((l) => l.name === RELAY_LANE)?.chores).toEqual(["relay", "relay-hype"]);
    const relayed = await box.keeper.runLane(RELAY_LANE);
    expect(relayed?.chores.find((c) => c.name === "relay")?.note).toContain("1 rounds posted");
    const two = await reads.feed(feed);
    expect(two.latest).toMatchObject({ n: 2n, ref: second.blockId, observedAt: second.time, flags: 0 });
    expect(two.latest!.observedAt).toBeGreaterThan(commitTime + 60);
    const posted = await pub.getContractEvents({ address: feed, abi: relayedFeedAbi, eventName: "Posted", fromBlock: 0n });
    expect(posted.map((e) => String((e.args as { poster: Address }).poster).toLowerCase())).toEqual([keeper.address.toLowerCase(), keeper.address.toLowerCase()]);
    // the execute: the ticket fills, and the trader holds UP tokens
    // the keeper's own market list (the factory's logs, as on a keeper box with no indexer), then the send lane
    expect((await box.keeper.runLane("markets"))?.chores[0]?.note).toStartWith("1 markets via factory");
    const sent = await box.keeper.runLane(SEND_LANE);
    expect(sent?.chores.find((c) => c.name === "execute")).toMatchObject({ outcome: "ok", sent: 1 });
    expect((await pub.readContract({ address: cfg.upToken, abi: sideTokenAbi, functionName: "balanceOf", args: [trader.account.address] })) as bigint).toBeGreaterThan(0n);

    // the SignerSet through the timelock (scripts/staging/safe.ts op --to signerSet): staging's proposer (anvil's account
    // 1, `--signer fork`) schedules an addSigner, anyone executes it after the delay; a call that would change nothing is
    // refused before anything is sent
    const recordFile = join(dir, `${CHAIN_ID}.json`);
    writeFileSync(recordFile, JSON.stringify(buildElysiumRecord(deployed)));
    const safe = async (...args: string[]) => {
      const p = Bun.spawn(["bun", join(CONTRACTS, "..", "scripts", "staging", "safe.ts"), ...args, "--chain", String(CHAIN_ID), "--rpc", url, "--signer", "fork"], {
        cwd: CONTRACTS,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ELYSIUM_RECORD_FILE: recordFile, ELYSIUM_STAGING_PROPOSER: PROPOSER, DEPLOY_DIR: deployDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code: await p.exited, out: `${out}${err}` };
    };
    const standby = getAddress("0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"); // anvil's account 5, a key no role holds
    const add = (k: Address) => encodeFunctionData({ abi: signerSetAbi, functionName: "addSigner", args: [k] });
    const twice = await safe("op", "schedule", "--to", "signerSet", "--call", add(signerKey.address));
    expect(twice.code, twice.out).not.toBe(0);
    expect(twice.out).toContain("is already an active signer: addSigner would change nothing: nothing was signed");
    const scheduled = await safe("op", "schedule", "--to", "signerSet", "--call", add(standby));
    expect(scheduled.code, scheduled.out).toBe(0);
    expect(scheduled.out).toContain(`the call: SignerSet.addSigner(${standby})`);
    expect(scheduled.out).toContain(`the SignerSet ${core.signerSet}: 1 active signer, threshold 1; guardian ${GUARDIAN}; sentinel ${SENTINEL}`);
    const saltFile = /salt file (\S+)/.exec(scheduled.out)![1]!;
    await rpcCall("evm_increaseTime", [301]);
    await rpcCall("anvil_mine", ["0x1"]);
    const executed = await safe("op", "execute", "--to", "signerSet", "--call", add(standby), "--salt-file", saltFile);
    expect(executed.code, executed.out).toBe(0);
    expect(await pub.readContract({ address: core.signerSet, abi: signerSetAbi, functionName: "isSigner", args: [standby] })).toBe(true);
    expect(await pub.readContract({ address: core.signerSet, abi: signerSetAbi, functionName: "activeCount" })).toBe(2n);
  }, 300_000);
});

