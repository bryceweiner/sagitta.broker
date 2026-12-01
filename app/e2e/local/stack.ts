// The local stack the opt-in end-to-end run drives (playwright.local.config.ts, `bun run e2e:local`): Sagitta deployed
// afresh on a local Elysium testnet, the box on it, and the staging build pointed at both. Nothing here needs the
// owner's testnet deploy, and nothing leaves 127.0.0.1 but the box's own reads of public price sources it may make.
// 1. anvil as chain 99801, mining a block a second, with Elysium's CreateX and Multicall3 runtime code at their
//    addresses (recorded from Elysium, code hashes checked), a stub ArbGasInfo answering a zero minimum gas price, a
//    stand-in ArbSys at 0x64 (arbBlockNumber, arbBlockHash, arbOSVersion) and the EIP-2935 history ring written after
//    every mined block, as Nitro's system call does, so the indexer's reorg check reads real hashes;
// 2. contracts/script/staging/StagingDeploy.s.sol's two passes as forge script runs them (DRY_RUN, which refuses any
//    node but anvil) with two launch feeds, xStocks' TSLAx and the copied BTC feed (the launch-list writer's rows), and
//    the local price signer (e2e/local/relay.ts): pass 1 deploys the core and the feeds and stops; each feed's first
//    round is signed and posted; pass 2 bootstraps and seals; recordBootstrap() marks core.json deployed;
// 3. packages/config's record writer turns core.json into the Elysium record, which this run writes into
//    packages/config/src/deployments/99801.json just long enough for the box to load it and the staging build to bundle
//    it, then puts the file's own bytes back; a run cut short in between leaves a copy that the next run restores first;
// 4. one market listed on TSLAx's feed (so the board has a row), then the box (services/box) on the local node: its
//    indexer and API, with the keeper off (the browser executes); then the staging-mode build into app/dist-local/,
//    pointed at that box and node (the page reads the node itself, as it reads the public endpoints in a deployed
//    build: SAGITTA_CHAIN_RPC), which playwright.local.config.ts previews;
// 5. a ready probe on STACK_PORT that answers 200 once the box's indexer has caught up and serves the market.
// Stopping this process stops anvil and the box and deletes the run's data. It needs anvil and forge on PATH and forge's
// artifacts (`cd contracts && forge build`).
//
//   bun e2e/local/stack.ts      # then: bunx playwright test -c playwright.local.config.ts

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELYSIUM_INFRA, ELYSIUM_NITRO } from "@sagitta/config/elysium";
import { chainlinkEntry, launchSpecOf, stockEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { feedId, marketFactoryAbi, tx } from "@sagitta/sdk";
import { createPublicClient, createWalletClient, getAddress, http, keccak256, numberToHex, padHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildElysiumRecord, formatElysiumRecord } from "../../../packages/config/scripts/elysium-record";

import { ANVIL, ANVIL_PORT, BOX, BOX_PORT, STACK_PORT } from "./ports";
import { CHAIN_ID, GUARDIAN, KEYS, localChain, postRound, PROPOSER, SENTINEL, SIGNER } from "./relay";

const READY_TIMEOUT_MS = Number(process.env.LOCAL_READY_TIMEOUT_MS ?? 10 * 60_000);
const ROOT = new URL("../../../", import.meta.url).pathname;
const APP = join(ROOT, "app");
const CONTRACTS = join(ROOT, "contracts");
/** Every run's own deploy and broadcast directories are named with this, so a run cut short is cleared by the next. */
const RUN_PREFIX = "sagitta-e2e-local-";
const BOX_MAIN = join(ROOT, "services/box/src/main.ts");
const FIXTURES = join(ROOT, "services/box/test/fixtures");
/** The staging record the staging build and the box read; this run's own record stands in it while the run lasts. */
const RECORD = join(ROOT, "packages/config/src/deployments/99801.json");
/** The record file's own bytes while a run holds it (a run cut short leaves this, and the next run restores it first). */
const RECORD_BACKUP = join(tmpdir(), "sagitta-e2e-local-99801.json");

/** ArbSys at 0x64: arbBlockNumber() is the node's block number, arbBlockHash(n) its BLOCKHASH, arbOSVersion() 0x74. */
export const ARBSYS = ELYSIUM_NITRO.arbSys;
export const ARBSYS_CODE: Hex =
  "0x60003560e01c8063a3b1b31d1460275780632b407a821460315763051038f214603e57600080fd5b4360005260206000f35b6004354060005260206000f35b607460005260206000f3";
/** ArbGasInfo (0x…6C) answering getMinimumGasPrice() with 0: PUSH1 32, PUSH1 0, RETURN (32 zero bytes). */
const ARB_GAS_INFO_STUB: Hex = "0x60206000f3";
/** CreateX's and Multicall3's runtime code, recorded from Elysium (services/box/test/fixtures), with their hashes. */
const CODE = [
  { at: ELYSIUM_INFRA.createX, file: "createx-runtime.hex", hash: "0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f" },
  { at: ELYSIUM_INFRA.multicall3, file: "multicall3-runtime.hex", hash: "0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891" },
] as const;
const HISTORY = ELYSIUM_NITRO.blockHashHistory;
const HISTORY_LENGTH = BigInt(ELYSIUM_NITRO.blockHashHistoryLength);

/** The two launch feeds, as the launch-list writer emits them, with their first answers at their decimals. */
export const TSLAX = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!;
export const BTC = SOL_CHAINLINK_FEEDS.find((f) => f.key === "BTC")!;
export const LAUNCH = [
  { spec: launchSpecOf(stockEntry(TSLAX)), answer: 412n * 10n ** 18n },
  { spec: launchSpecOf(chainlinkEntry(BTC)), answer: 96_400n * 10n ** BigInt(BTC.decimals) },
];

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

async function until(what: string, check: () => Promise<boolean>, timeoutMs: number, stepMs = 1_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await check().catch(() => false)) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(stepMs);
  }
}

const say = (s: string) => console.log(`[stack] ${s}`);
const procs: { kill(): void }[] = [];
const dirs: string[] = [];
let ready = false;
let stopping = false;
let holdsRecord = false;

/** Puts the record file's own bytes back, once. */
function restoreRecord(): void {
  if (!existsSync(RECORD_BACKUP)) return;
  writeFileSync(RECORD, readFileSync(RECORD_BACKUP));
  rmSync(RECORD_BACKUP, { force: true });
  holdsRecord = false;
}

function stop(code = 0): never {
  stopping = true;
  for (const p of procs.reverse()) {
    try {
      p.kill();
    } catch {
      // already gone
    }
  }
  if (holdsRecord) restoreRecord();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

/** After every mined block n, store its hash in the EIP-2935 ring (slot n mod length), as Nitro does. */
async function historyLoop(from: bigint): Promise<void> {
  let next = from;
  while (!stopping) {
    try {
      const head = BigInt(await rpc<Hex>("eth_blockNumber"));
      for (; next <= head; next++) {
        const b = await rpc<{ hash: Hex }>("eth_getBlockByNumber", [numberToHex(next), false]);
        await rpc("anvil_setStorageAt", [HISTORY, padHex(numberToHex(next % HISTORY_LENGTH), { size: 32 }), b.hash]);
      }
    } catch {
      // anvil busy or restarting: try again
    }
    await Bun.sleep(250);
  }
}

/** StagingDeploy's run(), one pass, against the local node; with `sig`, another entry point (recordBootstrap()). */
async function pass(deployDir: string, broadcastDir: string, sig?: string): Promise<string> {
  const p = Bun.spawn(["forge", "script", "script/staging/StagingDeploy.s.sol", "--rpc-url", ANVIL, ...(sig ? ["--sig", sig] : ["--broadcast", "--slow", "--private-key", KEYS.deployer])], {
    cwd: CONTRACTS,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      DRY_RUN: "true",
      ELYSIUM_STAGING_PROPOSER: PROPOSER,
      GUARDIAN,
      ELYSIUM_SENTINEL: SENTINEL,
      ELYSIUM_SIGNERS: SIGNER,
      DEPLOY_DIR: deployDir,
      FOUNDRY_BROADCAST: broadcastDir,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) throw new Error(`forge script failed:\n${out.slice(-3_000)}\n${err.slice(-2_000)}`);
  return out;
}

async function main(): Promise<void> {
  if (!Bun.which("anvil") || !Bun.which("forge")) throw new Error("anvil and forge must be on PATH (Foundry)");
  if (!existsSync(join(CONTRACTS, "out", "StagingDeploy.s.sol")) || !existsSync(join(CONTRACTS, "out", "MarketExec.sol"))) throw new Error("forge's artifacts are missing: run `cd contracts && forge build` first");
  // a run cut short left the record file's bytes behind: put them back before anything else, and clear its directories
  if (existsSync(RECORD_BACKUP)) {
    say(`a run cut short left ${RECORD_BACKUP}: restoring the record file from it first`);
    restoreRecord();
  }
  for (const d of ["deployments/dry-run", "broadcast/dry-run"]) {
    const at = join(CONTRACTS, d);
    if (existsSync(at)) for (const n of readdirSync(at)) if (n.startsWith(RUN_PREFIX)) rmSync(join(at, n), { recursive: true, force: true });
  }

  // 1. anvil, as Elysium's testnet with its Nitro pieces
  say(`starting anvil as chain ${CHAIN_ID} on ${ANVIL}`);
  const anvil = Bun.spawn(["anvil", "--chain-id", String(CHAIN_ID), "--host", "127.0.0.1", "--port", String(ANVIL_PORT), "--block-time", "1", "--silent"], { stdout: "ignore", stderr: "inherit" });
  procs.push(anvil);
  void anvil.exited.then((c) => {
    if (!stopping) {
      say(`anvil exited (${c})`);
      stop(1);
    }
  });
  await until("anvil", async () => BigInt(await rpc<Hex>("eth_chainId")) === BigInt(CHAIN_ID), 60_000, 250);
  for (const c of CODE) {
    const code = readFileSync(join(FIXTURES, c.file), "utf8").trim() as Hex;
    if (keccak256(code) !== c.hash) throw new Error(`${c.file} is not the code recorded from Elysium`);
    await rpc("anvil_setCode", [c.at, code]);
  }
  await rpc("anvil_setCode", [ELYSIUM_NITRO.arbGasInfo, ARB_GAS_INFO_STUB]);
  await rpc("anvil_setCode", [ARBSYS, ARBSYS_CODE]);
  void historyLoop(0n);

  // 2. the deploy's two passes, with the launch feeds' first rounds between them
  const run = mkdtempSync(join(tmpdir(), RUN_PREFIX));
  dirs.push(run);
  const name = run.split("/").pop()!;
  const deployDir = `deployments/dry-run/${name}`;
  const broadcastDir = `broadcast/dry-run/${name}`;
  dirs.push(join(CONTRACTS, deployDir), join(CONTRACTS, broadcastDir));
  mkdirSync(join(CONTRACTS, deployDir, String(CHAIN_ID)), { recursive: true });
  writeFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "launch-feeds.json"), JSON.stringify(LAUNCH.map((l) => l.spec)));
  say("pass 1: the core and the launch feeds");
  await pass(deployDir, broadcastDir);
  const core = JSON.parse(readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8")) as { feeds: { source: Hex; feed: Address }[]; factory: Address };
  for (const l of LAUNCH) {
    const feed = core.feeds.find((f) => f.source.toLowerCase() === l.spec.source.toLowerCase())!.feed;
    await postRound(ANVIL, feed, l.answer);
  }
  say("pass 2: the bootstrap and the seal");
  await pass(deployDir, broadcastDir);
  await pass(deployDir, broadcastDir, "recordBootstrap()");
  const deployed = JSON.parse(readFileSync(join(CONTRACTS, deployDir, String(CHAIN_ID), "core.json"), "utf8")) as Record<string, unknown>;
  if (deployed.status !== "deployed") throw new Error("core.json does not say deployed after recordBootstrap()");

  // 3. this run's record in the staging record's file, its own bytes kept aside until the box and the build have it
  const record = buildElysiumRecord(deployed);
  writeFileSync(RECORD_BACKUP, readFileSync(RECORD));
  holdsRecord = true;
  writeFileSync(RECORD, formatElysiumRecord(record));
  say(`the local deployment's record stands in ${RECORD} until the box and the build have read it`);

  // 4. a market on TSLAx's feed, from the lister, as listings-launch would list it
  const chain = localChain(ANVIL);
  const pub = createPublicClient({ chain, transport: http(ANVIL), pollingInterval: 200 });
  const lister = createWalletClient({ chain, account: privateKeyToAccount(KEYS.lister), transport: http(ANVIL) });
  const tslaFeed = core.feeds.find((f) => f.source.toLowerCase() === LAUNCH[0]!.spec.source.toLowerCase())!.feed;
  const id = feedId(tslaFeed);
  const [upSalt, downSalt] = tx.listingSalts(lister.account.address, id, 0n);
  const factory = getAddress(core.factory);
  const seed = (await pub.readContract({ address: factory, abi: marketFactoryAbi, functionName: "seedWei" })) as bigint;
  const listed = await pub.waitForTransactionReceipt({ hash: await lister.writeContract({ address: factory, abi: marketFactoryAbi, functionName: "createFeedMarket", args: [id, upSalt, downSalt], value: seed }) });
  if (listed.status !== "success") throw new Error("the TSLAx market did not list");
  say(`TSLAx's market listed at block ${listed.blockNumber}`);

  // the box on the local node: Elysium's testnet from this run's record, the keeper off
  const boxDir = mkdtempSync(join(tmpdir(), "sagitta-e2e-local-box-"));
  dirs.push(boxDir);
  const box = Bun.spawn(["bun", BOX_MAIN], {
    cwd: boxDir, // no .env is read from here
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      BOX_NETWORK: "testnet",
      // both of the box's Elysium upstreams on the local node
      ELYSIUM_TESTNET_RPC_URL: ANVIL,
      ELYSIUM_TESTNET_PUBLIC_RPC_URL: ANVIL,
      // the share prices' multiplier reads go nowhere: a stock price shows unscaled
      ELYSIUM_SOLANA_RPC_URL: "http://127.0.0.1:9",
      INDEXER_CHUNK_BLOCKS: "1000",
      BOX_HOST: "127.0.0.1",
      BOX_PORT: String(BOX_PORT),
      BOX_DATA_DIR: boxDir,
      BOX_TRUST_CLOUDFLARE: "0",
      BOX_REVISION: "local-e2e",
      KEEPER_ENABLED: "0",
      DRY_RUN: "1",
      // no TURNSTILE_SECRET_KEY: site sessions are off (the browser here reaches no Cloudflare host anyway), so the app
      // runs on the budget for callers without a key, as do the stack and the flow: lifted, so no tier refuses them
      API_EXTERNAL_LIMIT: "100000",
      API_SITE_LIMIT: "100000",
      LOG_LEVEL: process.env.LOCAL_BOX_LOG ?? "warn",
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  procs.push(box);
  void box.exited.then((c) => {
    if (!stopping) {
      say(`the box exited (${c})`);
      stop(1);
    }
  });
  await until("the box", async () => (await fetch(`${BOX}/health`)).ok, 60_000, 500);
  say(`box on ${BOX}; indexing the local deployment`);

  // the staging-mode build, pointed at the box and the node, with this run's record bundled; then the file goes back
  say("building the staging-mode site into app/dist-local");
  const build = Bun.spawn([join(APP, "node_modules/.bin/vite"), "build", "--mode", "staging", "--outDir", "dist-local", "--emptyOutDir"], {
    cwd: APP,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", REOWN_PROJECT_ID: "", SAGITTA_API: BOX, SAGITTA_CHAIN_RPC: ANVIL },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [buildOut, buildErr] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text()]);
  if ((await build.exited) !== 0) throw new Error(`the staging-mode build failed:\n${buildOut.slice(-2_000)}\n${buildErr.slice(-2_000)}`);
  restoreRecord();
  say(`the site is built; ${RECORD} holds its own bytes again`);

  // 5. ready once the indexer has the market
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: STACK_PORT,
    fetch: (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/ready") return new Response(ready ? "ready" : "indexing", { status: ready ? 200 : 503 });
      if (u.pathname === "/stack") return Response.json({ anvil: ANVIL, box: BOX, record, ready });
      return new Response("not found", { status: 404 });
    },
  });
  procs.push({ kill: () => server.stop(true) });
  const t0 = Date.now();
  const store = join(boxDir, "indexer.sqlite");
  const lowest = () => {
    const db = new Database(store, { readonly: true });
    try {
      return db.query<{ b: number | null }, []>("SELECT MIN(block) AS b FROM cursor").get()?.b ?? 0;
    } finally {
      db.close();
    }
  };
  await until(
    "the indexer to catch up",
    async () => {
      if (lowest() < Number(listed.blockNumber)) return false;
      const m = (await (await fetch(`${BOX}/api/markets`)).json()) as { markets?: unknown[] };
      return (m.markets?.length ?? 0) > 0;
    },
    READY_TIMEOUT_MS,
    2_000,
  );
  ready = true;
  say(`ready in ${Math.round((Date.now() - t0) / 1000)} s: ${STACK_PORT}/ready answers 200`);
}

if (import.meta.main) {
  main().catch((err) => {
    say(`failed: ${err instanceof Error ? err.message : String(err)}`);
    stop(1);
  });
}
