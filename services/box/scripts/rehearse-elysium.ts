// The Elysium rehearsal (docs/runbooks/elysium.md, "The rehearsal"): launch day end to end on an anvil fork of Elysium
// mainnet, with the tools launch day runs and the box's own code, and nothing sent to Elysium itself.
//
//   bun services/box/scripts/rehearse-elysium.ts [--fork-url <url>] [--port <n>] [--stocks <n>] [--house <token>] [--keep]
//
//  1. anvil forks Elysium mainnet (Kinetiq's public endpoint unless --fork-url) and mines a block a second, so its clock
//     follows the price signer's. Nitro's ArbGasInfo gets a stand-in answering a zero minimum gas price, and ArbSys
//     contracts/script/RehearsalV4.sol's ForkHashSource, which certifies the headers the prover rebuilds (anvil writes a
//     zero state root into the headers it mines in fork mode; scripts/lib/fork-proof.ts).
//  2. A 1-of-1 Safe 1.4.1 on anvil's account 1, through Safe's own ProxyFactory, as the owner makes the Ledger's.
//  3. The launch list from services/box/scripts/launch-feeds.ts: the 13 Chainlink feeds and the most liquid stock
//     tokens that pass the listing floor now (--stocks, default 3; one more is kept for the timelock listing below).
//  4. Deploy.s.sol's pass 1 (DRY_RUN) without ELYSIUM_HOUSE_TOKEN ($SAGITTA launches on Montra last, after the first
//     rounds: owner, 2026-12-01), which stops while the launch feeds hold no round. It deploys version 2
//     (V4MarketFactory, Montra coins) on the burn's V4StateRoots.
//  5. The price signer as its unit runs it (src/signer/main.ts, a local test key) and first-rounds.ts as the keeper:
//     every launch feed's first round, HYPE/USD's too.
//  6. $SAGITTA on Montra: a live Montra coin stands in for the launch (--house), checked by scripts/sagitta-token.ts,
//     which prints the ELYSIUM_HOUSE_TOKEN pass 2 takes; a pass 2 run without it first, refused before anything is sent.
//  7. Pass 2 (the burn's launch setup, the bootstrap with both versions and the house token's pin, and the seal),
//     recordBootstrap() and verify() (each with ELYSIUM_HOUSE_TOKEN; verify() checks that version 2 takes the pinned
//     house pool); the pin read back from the Registry (the burn's pool oracle); the record built from core.json by
//     packages/config's writer (with core.v4Factory) and checked against the fork (elysium-record.ts --check).
//  8. The launch batch: launch-batch.ts lists one market on each launch feed.
//  9. The memecoin batch (meme-batch.ts --fork, Elysium's runners only): the top Montra runner of GeckoTerminal's
//     trending pools, classified on the fork, listed on version 2 with a proof of its pool's slot0, then $SAGITTA's own
//     market through the house pin. Each pool's slot0 is written back first (anvil's eth_getProof, as in step 13).
// 10. The Safe flow's first part: a stock token outside the launch list taken to the timelock (its feed deployed, its
//     first round, listing-batch.ts's batch scheduled through the Safe by safe.ts batch).
// 11. A ticket filled through the box: the keeper box's own wiring on the record (buildCore), a mint committed on a
//     stock token's market and one on BTC's, then the relay's round, observed more than 60 s after each commit, and the
//     execute chore's fill.
// 12. HYPE/USD: the relay's round on the display feed, served by the API box's GET /api/price.
// 13. The burn: the vault funded, then four windows on the fork's clock, the box's burn lane proving each grid second
//     through its prover and posting it, and buyAndBurn on the live Montra pool in the fourth. First the house pool's
//     slot0 is written back with its own word: after the fork block anvil's eth_getProof walks only what was written on
//     the fork, where an account merely read proves absent.
// 14. The Safe flow's second part, on the burn's proven prices: a setMaxSpend batch (sagitta-max-spend.ts) scheduled and
//     cancelled through the Safe (safe.ts cancel), and a new burner deployed (NewBurner.s.sol) with its batch scheduled
//     (sagitta-new-burner.ts, safe.ts batch).
// 15. 72 h later on the fork: a fresh grid reading, then the listing and the new burner executed (safe.ts batch-execute).
// It writes <run>/rehearsal.json (each step's outcome, the addresses, and each step's gas from the fork's receipts, by
// sender) under contracts/deployments/dry-run/, and removes the fork and its scratch data when it ends (--keep leaves
// anvil running). It reads Jupiter, Solana's public
// endpoints, Hyperliquid, CoinGecko and GeckoTerminal (public reads); JUPITER_API_KEY and HELIUS_API_KEY are passed on
// only when this process has them.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseElysiumDeployment, type ElysiumDeployment, type ElysiumFeed } from "@sagitta/config/deployments";
import { ELYSIUM, ELYSIUM_HYPE_USD, ELYSIUM_INFRA, MONTRA } from "@sagitta/config/elysium";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, SOLANA_RPC } from "@sagitta/config/solana";
import { accountOfSource, burnVaultAbi, coinKey, feedId, marketAbi, marketFactoryAbi, registryAbi, relayedFeedAbi, sideTokenAbi, signerSetAbi, v4PoolOracleAbi, v4Slots } from "@sagitta/sdk";
import type { Subprocess } from "bun";
import { type Address, createPublicClient, createWalletClient, encodeFunctionData, getAddress, type Hex, http, parseAbi, parseEther, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildElysiumRecord } from "../../../packages/config/scripts/elysium-record";
import { forkHeaders, installHashSource } from "../../../scripts/lib/fork-proof";
import { buildCore, createBox } from "../src/app";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/log";
import { MODULES } from "../src/modules";
import { floorOf } from "../src/listings/chores";
import { elysium } from "../src/rpc/viem";
import { launchList } from "./launch-feeds";

const REPO = resolve(import.meta.dir, "..", "..", "..");
const CONTRACTS = join(REPO, "contracts");
const BOX = join(REPO, "services", "box");
/** anvil's public development keys (accounts 0 to 9): throwaway keys everyone knows. */
const ANVIL_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
  "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
] as const satisfies readonly Hex[];
const ROLE = { deployer: 0, safeOwner: 1, guardian: 2, peer: 3, keeper: 4, trader: 5, signer: 6, standby: 7, sentinel: 8, certifier: 9 } as const;
const key = (r: keyof typeof ROLE): Hex => ANVIL_KEYS[ROLE[r]];
const addr = (r: keyof typeof ROLE): Address => privateKeyToAccount(key(r)).address;
/** A graduated Montra coin standing in for $SAGITTA (the burn fork tests' pool, test/fork/ElysiumBurn.t.sol). */
const DEFAULT_HOUSE = "0x597E37295E8Ee74d55969def5007dD5Afb3A6b2a" as Address;
/** ArbGasInfo (0x…6C) answering getMinimumGasPrice() with 0: PUSH1 32, PUSH1 0, RETURN. */
const ARB_GAS_INFO_STUB: Hex = "0x60206000f3";
const PERIOD = 600;
/** Liquid stock tokens the keyless launch list reads the floor of: xStocks', Ondo's and Backpack's. */
const CANDIDATES = ["TSLAx", "NVDAx", "SPYx", "AAPLx", "TSLAon", "NVDAon", "QQQx", "TSLA"];
const SAFE_ABI = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ProxyCreation(address indexed proxy, address singleton)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
]);

const { values: opt } = parseArgs({
  args: Bun.argv.slice(2),
  options: { "fork-url": { type: "string" }, port: { type: "string" }, stocks: { type: "string" }, house: { type: "string" }, keep: { type: "boolean", default: false } },
  strict: true,
});
const forkUrl = opt["fork-url"] ?? ELYSIUM.publicRpc;
const port = Number(opt.port ?? 28_645);
const stocks = Number(opt.stocks ?? 3);
const house = getAddress(opt.house ?? DEFAULT_HOUSE);
const url = `http://127.0.0.1:${port}`;
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
const run = `rehearsal-${stamp}`;
const deployDir = `deployments/dry-run/${run}`;
const runDir = join(CONTRACTS, deployDir, String(ELYSIUM.id));
const broadcastDir = `broadcast/dry-run/${run}`;
mkdirSync(runDir, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), "sagitta-rehearsal-"));
/** An in-process box's log, kept in <run>/logs/<name>.log. */
const boxLog = (name: string) => {
  mkdirSync(join(runDir, "logs"), { recursive: true });
  const file = join(runDir, "logs", `${name}.log`);
  return createLogger({ sink: (line) => appendFileSync(file, `${line}\n`), journald: false, level: "info" });
};

type Step = { step: string; ok: boolean; ms: number; notes: string[]; blocks: [number, number] | null };
const steps: Step[] = [];
const facts: Record<string, unknown> = { run, forkedFrom: new URL(forkUrl).host, house };
let anvil: Subprocess | null = null;
let signerProc: Subprocess | null = null;
const closers: (() => unknown)[] = [];

function log(line: string) {
  console.log(line);
}

async function step(name: string, fn: (notes: string[]) => Promise<void>): Promise<void> {
  const t0 = Date.now();
  const notes: string[] = [];
  log(`\n== ${name}`);
  // the fork's blocks the step mined (none before anvil is up): its gas is summed from their receipts at the end
  const head = () => rpc<string>("eth_blockNumber").then((h) => Number(BigInt(h)), () => null);
  const from = await head();
  try {
    await fn(notes);
    const to = await head();
    steps.push({ step: name, ok: true, ms: Date.now() - t0, notes, blocks: to === null ? null : [from ?? to, to] });
    for (const n of notes) log(`   ${n}`);
  } catch (err) {
    const to = await head();
    steps.push({ step: name, ok: false, ms: Date.now() - t0, notes: [...notes, `FAILED: ${(err as Error).message.slice(0, 2_000)}`], blocks: to === null ? null : [from ?? to, to] });
    for (const n of notes) log(`   ${n}`);
    log(`   FAILED: ${(err as Error).message.slice(0, 4_000)}`);
    throw err;
  }
}

/**
 * The gas of every transaction a step mined, from the fork's receipts: in all and by sender (named by role), with what
 * it cost at the fork's own fees.
 */
async function stepGas(blocks: [number, number]): Promise<{ txs: number; gas: string; costWei: string; by: Record<string, { txs: number; gas: string }> }> {
  const names = new Map<string, string>(Object.keys(ROLE).map((r) => [addr(r as keyof typeof ROLE).toLowerCase(), r]));
  let txs = 0;
  let gas = 0n;
  let cost = 0n;
  const by: Record<string, { txs: number; gas: bigint }> = {};
  for (let n = blocks[0] + 1; n <= blocks[1]; n++) {
    const receipts = (await rpc<{ from: string; gasUsed: string; effectiveGasPrice: string }[] | null>("eth_getBlockReceipts", [`0x${n.toString(16)}`])) ?? [];
    for (const r of receipts) {
      const who = names.get(r.from.toLowerCase()) ?? "other";
      const o = (by[who] ??= { txs: 0, gas: 0n });
      o.txs++;
      o.gas += BigInt(r.gasUsed);
      txs++;
      gas += BigInt(r.gasUsed);
      cost += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
    }
  }
  return { txs, gas: gas.toString(), costWei: cost.toString(), by: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { txs: v.txs, gas: v.gas.toString() }])) };
}

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

/** A subprocess to its end: its exit code and output (both streams kept in <run>/logs/<name>.log). */
async function sh(name: string, cmd: string[], o: { cwd: string; env: Record<string, string | undefined>; expect?: RegExp; allowFail?: boolean }): Promise<{ code: number; out: string }> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };
  for (const [k, v] of Object.entries(o.env)) if (v !== undefined) env[k] = v;
  const p = Bun.spawn(cmd, { cwd: o.cwd, env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  mkdirSync(join(runDir, "logs"), { recursive: true });
  writeFileSync(join(runDir, "logs", `${name}.log`), `$ ${cmd.join(" ")}\n\n${out}\n--- stderr ---\n${err}`);
  if (code !== 0 && !o.allowFail) throw new Error(`${name} exited ${code}:\n${out.slice(-2_500)}\n${err.slice(-1_500)}`);
  if (o.expect && !o.expect.test(out)) throw new Error(`${name}: its output lacks ${o.expect}:\n${out.slice(-2_500)}`);
  return { code, out: `${out}\n${err}` };
}

/** Keys the subprocesses take from this process only when it has them (never from a file). */
function sharedKeys(): Record<string, string | undefined> {
  return { JUPITER_API_KEY: process.env.JUPITER_API_KEY, HELIUS_API_KEY: process.env.HELIUS_API_KEY };
}

const pub = createPublicClient({ chain: { ...elysium, rpcUrls: { default: { http: [url] } } }, transport: http(url), pollingInterval: 250 });
const walletOf = (r: keyof typeof ROLE) => createWalletClient({ account: privateKeyToAccount(key(r)), chain: { ...elysium, rpcUrls: { default: { http: [url] } } }, transport: http(url) });
async function send(r: keyof typeof ROLE, to: Address, data: Hex, value = 0n): Promise<Hex> {
  const w = walletOf(r);
  const hash = await w.sendTransaction({ account: w.account!, chain: w.chain, to, data, value });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`a transaction to ${to} reverted (${hash})`);
  return hash;
}
const chainNow = async () => Number((await pub.getBlock()).timestamp);
const forge = (sig: string | null, extra: Record<string, string | undefined> = {}, allowFail = false) =>
  sh(sig ? `forge-${sig.replace(/\W/g, "")}` : `forge-pass-${steps.length}${allowFail ? "-refused" : ""}`, ["forge", "script", "script/Deploy.s.sol", "--rpc-url", url, ...(sig ? ["--sig", sig] : ["--broadcast", "--slow", "--private-key", key("deployer")])], {
    cwd: CONTRACTS,
    allowFail,
    env: {
      DRY_RUN: "true",
      SAFE: facts.safe as string,
      GUARDIAN: addr("guardian"),
      ELYSIUM_SENTINEL: addr("sentinel"),
      ELYSIUM_SIGNERS: `${addr("signer")},${addr("standby")}`,
      ELYSIUM_HOUSE_TOKEN: house,
      DEPLOY_DIR: deployDir,
      FOUNDRY_BROADCAST: broadcastDir,
      ...extra,
    },
  });
const coreJson = () => JSON.parse(readFileSync(join(runDir, "core.json"), "utf8")) as Record<string, unknown>;
const boxEnv = (o: Record<string, string>) => ({ BOX_NETWORK: "mainnet", ELYSIUM_RPC_URL: url, ELYSIUM_PUBLIC_RPC_URL: url, ...sharedKeys(), ...o });
/** The fill's and the burn's box clock: Date.now() plus an offset the burn moves with the fork's clock. */
let clockOffsetMs = 0;
const boxNow = () => Date.now() + clockOffsetMs;

async function cleanup() {
  for (const c of closers.splice(0).reverse()) {
    try {
      await c();
    } catch {
      // best effort
    }
  }
  signerProc?.kill();
  if (!opt.keep) anvil?.kill();
  rmSync(scratch, { recursive: true, force: true });
}

let record: ElysiumDeployment;
const recordFile = join(runDir, "record.json");
let launchRows: { symbol: string; source: Hex; feedClass: string; decimals: number; description: string }[] = [];
let spare: { symbol: string; source: Hex; feedClass: string; decimals: number; description: string } | null = null;
const signerSocket = join(scratch, "signer.sock");
const files: Record<string, string> = {};

try {
  await step("1. anvil forks Elysium mainnet; the Nitro stand-ins", async (notes) => {
    if (!Bun.which("anvil") || !Bun.which("forge") || !Bun.which("cast")) throw new Error("anvil, forge and cast (Foundry) must be on PATH");
    for (const f of ["out/Deploy.s.sol/Deploy.json", "out/RehearsalV4.sol/ForkHashSource.json", "out/NewBurner.s.sol/NewBurner.json"]) {
      if (!existsSync(join(CONTRACTS, f))) throw new Error(`contracts/${f} is missing: run forge build in contracts/ first`);
    }
    // --disable-min-priority-fee: eth_gasPrice is the base fee, as on Nitro, which adds no tip (anvil's suggested tip of
    // about 1 gwei would read as a base fee above the burn lane's 1 gwei ceiling, and no grid second would post)
    anvil = Bun.spawn(["anvil", "--fork-url", forkUrl, "--port", String(port), "--block-time", "1", "--silent", "--disable-min-priority-fee", "--fork-retry-backoff", "1000", "--retries", "10"], { stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 200; i++) {
      const ok = await rpc<string>("eth_chainId").then(
        () => true,
        () => false,
      );
      if (ok) break;
      if (anvil.exitCode !== null) throw new Error("anvil exited");
      await Bun.sleep(150);
    }
    const id = Number(BigInt(await rpc<string>("eth_chainId")));
    if (id !== ELYSIUM.id) throw new Error(`the fork is chain ${id}, not ${ELYSIUM.id}`);
    const block = await pub.getBlock();
    facts.forkBlock = Number(block.number);
    facts.forkTime = new Date(Number(block.timestamp) * 1000).toISOString();
    await rpc("anvil_setCode", ["0x000000000000000000000000000000000000006C", ARB_GAS_INFO_STUB]);
    await installHashSource({ call: <T>(m: string, p: readonly unknown[]) => rpc<T>(m, [...p]) }, CONTRACTS);
    notes.push(`forked chain ${id} at block ${facts.forkBlock} (${facts.forkTime}); a block a second`);
    notes.push("ArbGasInfo answers a zero minimum gas price; ArbSys is the ForkHashSource (certified rebuilt headers)");
  });

  await step("2. a 1-of-1 Safe 1.4.1 on anvil's account 1", async (notes) => {
    const init = encodeFunctionData({ abi: SAFE_ABI, functionName: "setup", args: [[addr("safeOwner")], 1n, zeroAddress, "0x", ELYSIUM_INFRA.safe.compatibilityFallbackHandlerV141, zeroAddress, 0n, zeroAddress] });
    const hash = await send("deployer", ELYSIUM_INFRA.safe.proxyFactoryV141, encodeFunctionData({ abi: SAFE_ABI, functionName: "createProxyWithNonce", args: [ELYSIUM_INFRA.safe.singletonL2v141, init, BigInt(Date.now())] }));
    const rc = await pub.getTransactionReceipt({ hash });
    const ev = (await pub.getContractEvents({ address: ELYSIUM_INFRA.safe.proxyFactoryV141, abi: SAFE_ABI, eventName: "ProxyCreation", fromBlock: rc.blockNumber, toBlock: rc.blockNumber }))[0];
    const safe = getAddress((ev!.args as { proxy: Address }).proxy);
    const owners = (await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: "getOwners" })) as Address[];
    if (owners.length !== 1 || getAddress(owners[0]!) !== addr("safeOwner")) throw new Error("the Safe is not 1-of-1 on account 1");
    facts.safe = safe;
    notes.push(`Safe ${safe}: owner ${addr("safeOwner")}, threshold 1, SafeL2 1.4.1 and its fallback handler`);
  });

  await step("3. the launch list (launch-feeds.ts's launchList)", async (notes) => {
    // launch-feeds.ts's own rule (launchList: the 13 Chainlink feeds, then the stock tokens passing the floor, most liquid
    // first) over a handful of liquid candidates: the whole stock list is 28 Jupiter calls, which a keyless run cannot
    // make (launch day's has the box's JUPITER_API_KEY); --stocks of them launch, one more is kept for the timelock listing
    let all: typeof launchRows;
    if (process.env.JUPITER_API_KEY) {
      const out = join(scratch, "launch-feeds-all.json");
      await sh("launch-feeds", ["bun", "scripts/launch-feeds.ts", "--out", out, "--max", String(stocks + 1)], { cwd: BOX, env: sharedKeys() });
      all = JSON.parse(readFileSync(out, "utf8")) as typeof launchRows;
    } else {
      const candidates = SOL_STOCK_TOKENS.filter((t) => CANDIDATES.includes(t.symbol));
      const res = await fetch(SOLANA_RPC.public[0]!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }) });
      const slot = BigInt(((await res.json()) as { result: number }).result);
      const floor = await floorOf({ jupiterKey: null }, candidates.map((t) => t.mint), slot);
      all = launchList(SOL_CHAINLINK_FEEDS, candidates, floor, stocks + 1) as unknown as typeof launchRows;
      notes.push(`the floor read for ${candidates.length} candidates (${candidates.map((t) => t.symbol).join(", ")}) at Solana slot ${slot}, keyless`);
    }
    const crypto = all.filter((r) => r.feedClass === "Crypto");
    const equity = all.filter((r) => r.feedClass === "Equity24x5");
    if (crypto.length !== 13) throw new Error(`the list has ${crypto.length} Chainlink feeds, not 13`);
    if (equity.length < 2) throw new Error(`only ${equity.length} stock tokens pass the floor now`);
    spare = equity[equity.length - 1]!;
    launchRows = [...crypto, ...equity.slice(0, equity.length - 1)];
    writeFileSync(join(runDir, "launch-feeds.json"), `${JSON.stringify(launchRows, null, 2)}\n`);
    facts.launchFeeds = launchRows.map((r) => r.description);
    notes.push(`${launchRows.length} launch feeds: the 13 Chainlink feeds and ${launchRows.length - 13} stock tokens (${equity.slice(0, -1).map((r) => r.description).join(", ")}); kept for the timelock listing: ${spare.description}`);
  });

  await step("4. Deploy.s.sol pass 1, without ELYSIUM_HOUSE_TOKEN", async (notes) => {
    // $SAGITTA launches last (owner, 2026-12-01): pass 1 runs before it exists
    const r = await forge(null, { ELYSIUM_HOUSE_TOKEN: undefined });
    if (!/launch feeds have no round yet/.test(r.out)) throw new Error(`pass 1 did not stop for the first rounds:\n${r.out.slice(-2_000)}`);
    const c = coreJson();
    facts.core = { registry: c.registry, signerSet: c.signerSet, factory: c.factory, timelock: c.timelock, burnVault: c.burnVault, hypeUsd: c.hypeUsd, stateRoots: c.stateRoots, startBlock: c.startBlock };
    if (c.burn !== null && c.burn !== undefined) throw new Error("pass 1 wrote a burn block with no house token");
    notes.push(`the core, version 2 (${String(c.v4Factory)}), the HYPE/USD feed and ${(c.feeds as unknown[]).length} launch feeds deployed with no ELYSIUM_HOUSE_TOKEN; pass 1 stopped: no first rounds yet`);
  });

  await step("5. the price signer and first-rounds.ts", async (notes) => {
    const c = coreJson();
    const keyFile = join(scratch, "signer.key");
    writeFileSync(keyFile, `${key("signer")}\n`, { mode: 0o600 });
    const signerLog = Bun.file(join(runDir, "logs", "signer.log"));
    mkdirSync(join(runDir, "logs"), { recursive: true });
    signerProc = Bun.spawn(["bun", "--smol", "src/signer/main.ts"], {
      cwd: BOX,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ...boxEnv({
          BOX_DATA_DIR: join(scratch, "signer"),
          LOG_LEVEL: "info",
          ELYSIUM_SIGNER_SET: String(c.signerSet),
          ELYSIUM_REGISTRY: String(c.registry),
          ELYSIUM_FROM_BLOCK: String(c.startBlock),
          ELYSIUM_SIGNER_POSTERS: addr("keeper"),
          ELYSIUM_SIGNER_KEY_FILE: keyFile,
          ELYSIUM_SIGNER_SOCKET: signerSocket,
          ELYSIUM_SIGNER_ROLE: "primary",
        }),
      } as Record<string, string>,
      stdout: signerLog,
      stderr: signerLog,
    });
    mkdirSync(join(scratch, "signer"), { recursive: true });
    for (let i = 0; i < 300 && !existsSync(signerSocket); i++) {
      if (signerProc.exitCode !== null) throw new Error(`the signer exited ${signerProc.exitCode} (logs/signer.log)`);
      await Bun.sleep(200);
    }
    if (!existsSync(signerSocket)) throw new Error("the signer's socket never appeared (logs/signer.log)");
    notes.push(`the signer runs (src/signer/main.ts) as ${addr("signer")}, posting for the keeper ${addr("keeper")}`);
    const t0 = Date.now();
    const r = await sh("first-rounds", ["bun", "scripts/first-rounds.ts", "--core", join(runDir, "core.json"), "--hours", "1"], {
      cwd: BOX,
      env: boxEnv({ BOX_DATA_DIR: join(scratch, "first-rounds"), KEEPER_PRIVATE_KEY: key("keeper"), ELYSIUM_SIGNER_SOCKET: signerSocket }),
    });
    const posted = (r.out.match(/first round posted/g) ?? []).length;
    facts.firstRoundsS = Math.round((Date.now() - t0) / 1000);
    notes.push(`first-rounds.ts posted ${posted} first rounds in ${facts.firstRoundsS} s (every launch feed and HYPE/USD)`);
  });

  await step("6. $SAGITTA on Montra (the stand-in), and a pass 2 without it refused", async (notes) => {
    // pass 2 without the token stops before the burn modules, the bootstrap or the seal: nothing is sent
    const refused = await forge(null, { ELYSIUM_HOUSE_TOKEN: undefined }, true);
    if (refused.code === 0 || !/ELYSIUM_HOUSE_TOKEN/.test(refused.out)) throw new Error(`pass 2 without ELYSIUM_HOUSE_TOKEN was not refused:\n${refused.out.slice(-2_000)}`);
    const c = coreJson();
    const sealed = (await pub.readContract({ address: c.registry as Address, abi: registryAbi, functionName: "isSealed" })) as boolean;
    if (sealed) throw new Error("the Registry was sealed by a pass 2 without the house token");
    notes.push("pass 2 without ELYSIUM_HOUSE_TOKEN: refused before the burn modules, the bootstrap and the seal (the Registry stays unsealed)");
    // the owner's Montra launch: here a live Montra coin stands in; sagitta-token.ts checks its pool as pass 2 will and
    // prints the line pass 2 takes (its BurnVault check reads the run's core.json: the vault's token is unset)
    const t = await sh("sagitta-token", ["bun", "scripts/sagitta-token.ts", "--ca", house, "--rpc", url], { cwd: REPO, env: { DEPLOY_DIR: deployDir }, expect: /The deploy takes it as ELYSIUM_HOUSE_TOKEN=/ });
    const printed = t.out.match(/ELYSIUM_HOUSE_TOKEN=(0x[0-9a-fA-F]{40})/)?.[1];
    if (!printed || getAddress(printed) !== house) throw new Error(`sagitta-token.ts printed ${printed ?? "nothing"}, not ${house}`);
    notes.push(`the house token ${house} (a graduated Montra coin standing in for $SAGITTA): sagitta-token.ts checked its Montra pool and printed ELYSIUM_HOUSE_TOKEN; ${(t.out.match(/its token: [^\n]*/) ?? ["(no vault line)"])[0]}`);
  });

  await step("7. pass 2, recordBootstrap(), verify(), the record and its check", async (notes) => {
    const r = await forge(null);
    // M1: with Montra's PoolManager the bootstrap takes both versions (V4MarketFactory, version 2) and the house pin
    if (!/bootstrap: sealed with version 1 and version 2 \(Montra coins\)/.test(r.out)) throw new Error(`pass 2 did not bootstrap both versions:\n${r.out.slice(-2_000)}`);
    notes.push((r.out.match(/bootstrap: sealed[^\n]*/) ?? [""])[0]);
    notes.push((r.out.match(/burn: the BurnVault burns[^\n]*/) ?? ["(no burn line)"])[0]);
    await forge("recordBootstrap()").then((x) => notes.push((x.out.match(/its input is exactly the launch setup/) ?? ["(no record line)"])[0]));
    const v = await forge("verify()");
    notes.push((v.out.match(/bootstrap verified[^\n]*/) ?? ["(no verify line)"])[0]);
    if (!/the house token lists on its pinned Montra pool/.test(v.out)) throw new Error(`verify() did not check the house pin:\n${v.out.slice(-2_000)}`);
    notes.push("verify(): the house token lists on its pinned Montra pool (V4MarketFactory, version 2)");
    const core = coreJson();
    if (core.status !== "deployed") throw new Error(`core.json reads ${String(core.status)}, not deployed`);
    const built = buildElysiumRecord(core);
    writeFileSync(recordFile, `${JSON.stringify(built, null, 2)}\n`);
    record = parseElysiumDeployment(built, ELYSIUM.id)!;
    if (!record.burn) throw new Error("the record has no burn block");
    if (!record.core.v4Factory) throw new Error("the record has no core.v4Factory (version 2)");
    // the bootstrap's pin: the house token's HYPE route on the Registry is the burn's pool oracle
    const pin = getAddress((await pub.readContract({ address: record.core.registry, abi: registryAbi, functionName: "pinnedPool", args: [house] })) as Address);
    if (pin !== getAddress(record.burn.oracle)) throw new Error(`Registry.pinnedPool(house) is ${pin}, not the burn's pool oracle ${record.burn.oracle}`);
    notes.push(`the house pin: Registry.pinnedPool(${house}) is the burn's pool oracle ${pin}; version 2 is ${record.core.v4Factory}`);
    await sh("elysium-record-check", ["bun", "scripts/elysium-record.ts", "--core", join(runDir, "core.json"), "--check"], { cwd: join(REPO, "packages", "config"), env: { ELYSIUM_RPC_URL: url } });
    facts.record = { burn: record.burn, feeds: record.feeds.length, startBlock: record.startBlock, v4Factory: record.core.v4Factory, housePin: pin };
    notes.push(`the record (${record.feeds.length} feeds, version 2 ${record.core.v4Factory}, burn on ${record.burn.token} with skim ${record.burn.skimBps} bps) passes elysium-record.ts --check on the fork`);
  });

  await step("8. the launch batch (launch-batch.ts)", async (notes) => {
    const r = await sh("launch-batch", ["bun", "scripts/launch-batch.ts", "--record", recordFile, "--max", "10", "--every", "5"], {
      cwd: BOX,
      // the rehearsal runs no box beside the batch: port 0, so its check for a running box never meets another process
      env: boxEnv({ KEEPER_PRIVATE_KEY: key("keeper"), ELYSIUM_SIGNER_SOCKET: signerSocket, BOX_PORT: "0" }),
    });
    notes.push(r.out.split("\n").filter((l) => /^run \d+|launch batch/.test(l)).slice(-3).join(" | "));
    let listed = 0;
    for (const f of record.feeds) {
      const n = (await pub.readContract({ address: record.core.registry, abi: registryAbi, functionName: "listingNonce", args: [feedId(f.feed)] })) as number;
      if (Number(n) >= 1) listed++;
    }
    facts.launchMarkets = listed;
    if (listed !== record.feeds.length) throw new Error(`${listed} of ${record.feeds.length} launch feeds hold a market`);
    notes.push(`every launch feed holds a market (${listed})`);
  });

  await step("9. the memecoin batch (meme-batch.ts --fork): a Montra runner's market and $SAGITTA's", async (notes) => {
    const out = join(runDir, "memes");
    const r = await sh("meme-batch", ["bun", "scripts/meme-batch.ts", "--fork", "--record", recordFile, "--only", "elysium", "--per", "1", "--total", "1", "--out", out], {
      cwd: BOX,
      env: boxEnv({ KEEPER_PRIVATE_KEY: key("keeper"), ELYSIUM_SIGNER_SOCKET: signerSocket, BOX_PORT: "0" }),
    });
    const plan = JSON.parse(readFileSync(join(out, "meme-plan.json"), "utf8")) as { runners: { coin: string; stem: string; pool: string; volumeUsdH24: number }[]; refused: unknown[] };
    const runner = plan.runners[0];
    if (!runner) throw new Error(`the plan holds no Montra runner (${plan.refused.length} pools refused)`);
    const listed = async (coin: string) => Number(await pub.readContract({ address: record.core.registry, abi: registryAbi, functionName: "listingNonce", args: [coinKey(coin as Hex)] }));
    for (const [what, coin] of [[`${runner.stem} (Montra runner)`, runner.coin], ["$SAGITTA (the house pin)", house]] as const) {
      if ((await listed(coin)) < 1) throw new Error(`${what} ${coin} holds no market:\n${r.out.slice(-2_000)}`);
    }
    const made = await pub.getContractEvents({ address: record.core.v4Factory!, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: BigInt(record.startBlock) });
    facts.memes = { runner: { stem: runner.stem, coin: runner.coin, pool: runner.pool, volumeUsdH24: runner.volumeUsdH24 }, house, v4Markets: made.length, refused: plan.refused.length };
    notes.push(`the plan: ${runner.stem} (${runner.coin}, $${Math.round(runner.volumeUsdH24).toLocaleString("en-US")} in 24 h) of ${plan.refused.length + plan.runners.length} Elysium pools read (meme-plan.json and GeckoTerminal's answers in ${out})`);
    for (const l of r.out.split("\n").filter((x) => /: listed on pool|already listed|refused by version 2/.test(x))) notes.push(l.trim());
    notes.push(`version 2 holds ${made.length} markets: the Montra runner's and $SAGITTA's, each seeded with a proof of its pool's slot0`);
  });

  const safeEnv = () => ({ ELYSIUM_RPC_URL: url, ELYSIUM_SAFE_ADDRESS: facts.safe as string, ELYSIUM_LEDGER_ADDRESS: addr("safeOwner"), ELYSIUM_RECORD_FILE: recordFile, SAFE_FORK_SIGNER_INDEX: String(ROLE.safeOwner), DEPLOY_DIR: deployDir });

  await step("10. the Safe flow (1): a stock token outside the launch list scheduled for listing through the Safe", async (notes) => {
    const row = spare!;
    // the token's relayed feed, deployed through the SignerSet (anyone may), then its first round from the signer
    const feed = getAddress((await pub.readContract({ address: record.core.signerSet, abi: signerSetAbi, functionName: "predictFeed", args: [row.source, row.decimals, row.description] })) as Address);
    await send("deployer", record.core.signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "deployFeed", args: [row.source, row.decimals, row.description] }));
    const mini = { chainId: ELYSIUM.id, signerSet: record.core.signerSet, registry: record.core.registry, startBlock: record.startBlock, hypeUsd: null, feeds: [{ ...row, feed }] };
    const miniFile = join(scratch, "listing-core.json");
    writeFileSync(miniFile, JSON.stringify(mini));
    await sh("first-round-listing", ["bun", "scripts/first-rounds.ts", "--core", miniFile, "--hours", "1"], { cwd: BOX, env: boxEnv({ BOX_DATA_DIR: join(scratch, "first-rounds-2"), KEEPER_PRIVATE_KEY: key("keeper"), ELYSIUM_SIGNER_SOCKET: signerSocket }) });
    const delay = String(record.timelockDelay);
    files.listing = join(runDir, "listing.safe.json");
    await sh("listing-batch", ["bun", "scripts/listing-batch.ts", "--chain", String(ELYSIUM.id), "--registry", record.core.registry, "--timelock", record.core.timelock, "--delay", delay, "--feed", feed, "--stem", row.symbol, "--class", "equity", "--out", files.listing], { cwd: BOX, env: {} });
    await sh("safe-batch-listing", ["bun", "../scripts/staging/safe.ts", "batch", "--chain", String(ELYSIUM.id), "--signer", "fork", "--file", files.listing], { cwd: CONTRACTS, env: safeEnv(), expect: /scheduled/ });
    facts.listing = { token: row.description, feed };
    notes.push(`${row.description}: feed ${feed} deployed and given its first round; its setFeed scheduled through the Safe (safe.ts batch checked it by the relayed feed identity)`);
  });

  // the keeper box: the fill now, the burn later (its clock then follows the fork's)
  const boxDir = join(scratch, "keeper-box");
  mkdirSync(boxDir, { recursive: true });
  const keeperConfig = loadConfig(
    boxEnv({
      BOX_ROLE: "keeper",
      BOX_DATA_DIR: boxDir,
      DRY_RUN: "0",
      KEEPER_PRIVATE_KEY: key("keeper"),
      KEEPER_PEER_ADDRESS: addr("peer"),
      KEEPER_MARKETS_FROM_BLOCK: String(record!.startBlock),
      ELYSIUM_SIGNER_SOCKET: signerSocket,
      BURN_ENABLED: "1",
    }),
    { elysium: record! },
  );
  const rpcShim = { call: <T>(m: string, p: readonly unknown[]) => rpc<T>(m, [...p]) };
  const box = buildCore(keeperConfig, {
    log: boxLog("keeper-box"),
    backupInWorker: false,
    now: boxNow,
    proverHeaders: forkHeaders(rpcShim, async (to, data) => {
      await send("certifier", to, data);
    }),
  });
  closers.push(() => box.close());

  const burnRuns: string[] = [];
  /** Window j on the fork's clock: a block at its grid second tau = j * 600 - 1 and one at j * 600, the box's clock moved
   *  to the window, then the burn lane's chore until tau's reading is proven and posted (or it burns: returns tau). */
  const gridReading = async (j: number, onRun?: (note: string) => Promise<boolean>): Promise<number> => {
    const tau = j * PERIOD - 1;
    if ((await chainNow()) < tau) {
      await rpc("evm_setNextBlockTimestamp", [tau]);
      await rpc("evm_mine");
    }
    await rpc("evm_setNextBlockTimestamp", [j * PERIOD]);
    await rpc("evm_mine");
    for (let tries = 0; tries < 8; tries++) {
      clockOffsetMs = (j * PERIOD + 1 + tries) * 1000 - Date.now();
      const r = await box.keeper.runChore("burn");
      // each run of the burn lane, in <run>/logs/burn-lane.log, and the last ones for a failure's message
      const line = `window ${j}, run ${tries + 1}: ${r.outcome} in ${r.ms} ms${r.note ? `: ${r.note}` : ""}`;
      appendFileSync(join(runDir, "logs", "burn-lane.log"), `${line}\n`);
      burnRuns.push(line);
      if (onRun && (await onRun(r.note ?? ""))) return tau;
      const reading = (await pub.readContract({ address: record.burn!.oracle, abi: v4PoolOracleAbi, functionName: "readingAt", args: [tau] })) as readonly [number, number, bigint, Address];
      if (Number(reading[0]) === 1 && !onRun) return tau;
      await Bun.sleep(300);
    }
    if (onRun) return tau;
    throw new Error(`grid second ${tau} was not proven in window ${j}; the burn lane's last runs:\n${burnRuns.slice(-3).join("\n")}`);
  };

  await step("11. a ticket fills through the box's relay and keeper", async (notes) => {
    const lanes = box.keeper.status().lanes.map((l) => `${l.name}: ${l.chores.join(", ")}`);
    facts.keeperLanes = lanes;
    const markets = async (f: ElysiumFeed): Promise<Address> => {
      const logs = await pub.getContractEvents({ address: record.core.factory, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: BigInt(record.startBlock) });
      const hit = logs.find((l) => String((l.args as { listingKey: Hex }).listingKey).toLowerCase() === feedId(f.feed).toLowerCase());
      if (!hit) throw new Error(`no market on ${f.description}`);
      return getAddress((hit.args as { market: Address }).market);
    };
    const xstock = record.feeds.find((f) => f.feedClass === "Equity24x5" && SOL_STOCK_TOKENS.find((t) => t.mint === accountOfSource(f.source))?.issuer === "xstocks") ?? record.feeds.find((f) => f.feedClass === "Equity24x5")!;
    const btc = record.feeds.find((f) => f.description === "BTC / USD")!;
    const trader = walletOf("trader");
    const tickets: { label: string; market: Address; id: bigint; commitTime: number; block: bigint }[] = [];
    for (const f of [xstock, btc]) {
      const market = await markets(f);
      const hash = await trader.writeContract({ account: trader.account!, chain: trader.chain, address: market, abi: marketAbi, functionName: "commitMint", args: [0, addr("trader"), zeroAddress, addr("trader")], value: parseEther("0.1") });
      const rc = await pub.waitForTransactionReceipt({ hash });
      const ev = (await pub.getContractEvents({ address: market, abi: marketAbi, eventName: "Committed", fromBlock: rc.blockNumber, toBlock: rc.blockNumber }))[0]!;
      const a = ev.args as { id: bigint; info: { commitTime: number } };
      tickets.push({ label: f.description, market, id: BigInt(a.id), commitTime: Number(a.info.commitTime), block: rc.blockNumber });
      notes.push(`${f.description}: a 0.1 HYPE mint committed on ${market} (ticket ${a.id})`);
    }
    const filled = new Map<string, number>();
    const deadline = Date.now() + 420_000;
    while (filled.size < tickets.length) {
      if (Date.now() > deadline) throw new Error(`not filled within 7 minutes: ${tickets.filter((t) => !filled.has(t.label)).map((t) => t.label).join(", ")}`);
      await box.keeper.runChore("relay");
      await box.keeper.runChore("relay-hype");
      await box.keeper.runChore("markets");
      await box.keeper.runChore("execute");
      for (const t of tickets) {
        if (filled.has(t.label)) continue;
        const ev = (await pub.getContractEvents({ address: t.market, abi: marketAbi, eventName: "Executed", args: { id: t.id }, fromBlock: t.block }))[0];
        if (!ev) continue;
        // a Feed reading's time is its round's observation less FEED_LAG (60 s): past the commit, so observed 61 s or more after it
        const readingTime = Number((ev.args as { execution: { readingTime: number } }).execution.readingTime);
        const after = readingTime + 60 - t.commitTime;
        if (readingTime <= t.commitTime) throw new Error(`${t.label}: filled on a reading observed ${after} s after its commit`);
        filled.set(t.label, after);
        const cfg = (await pub.readContract({ address: t.market, abi: marketAbi, functionName: "config" })) as { upToken: Address };
        const up = (await pub.readContract({ address: cfg.upToken, abi: sideTokenAbi, functionName: "balanceOf", args: [addr("trader")] })) as bigint;
        notes.push(`${t.label}: ticket ${t.id} filled on a relayed round observed ${after} s after its commit; the trader holds ${up} UP`);
      }
      await Bun.sleep(2_000);
    }
    facts.fills = Object.fromEntries(filled);
  });

  await step("12. HYPE/USD: the relay's round, served by GET /api/price", async (notes) => {
    const hype = record.core.hypeUsd;
    let latest = (await pub.readContract({ address: hype, abi: relayedFeedAbi, functionName: "latestRoundData" })) as readonly [bigint, bigint, bigint, bigint, bigint];
    if (latest[1] <= 0n) throw new Error("the HYPE/USD feed holds no round");
    const apiDir = join(scratch, "api-box");
    mkdirSync(apiDir, { recursive: true });
    const apiConfig = loadConfig(boxEnv({ BOX_ROLE: "api", BOX_DATA_DIR: apiDir, BOX_PORT: "0", BOX_HOST: "127.0.0.1", BOX_TRUST_CLOUDFLARE: "0", KEEPER_ENABLED: "0" }), { elysium: record });
    const api = await createBox(apiConfig, { log: boxLog("api-box"), modules: MODULES, backupInWorker: false });
    try {
      const res = await fetch(`${api.url}/api/price`);
      const body = (await res.json()) as { hypeUsd: number | null; at: number | null };
      if (res.status !== 200 || body.hypeUsd === null) throw new Error(`/api/price answered ${res.status} ${JSON.stringify(body)}`);
      latest = (await pub.readContract({ address: hype, abi: relayedFeedAbi, functionName: "latestRoundData" })) as typeof latest;
      const mids = (await (await fetch(ELYSIUM_HYPE_USD.info, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }) })).json()) as Record<string, string>;
      const mid = Number(mids[ELYSIUM_HYPE_USD.coin]);
      const off = Math.abs(body.hypeUsd - mid) / mid;
      if (off > 0.02) throw new Error(`/api/price says ${body.hypeUsd}, Hyperliquid's mid is ${mid} (${(off * 100).toFixed(2)}% apart)`);
      facts.hypeUsd = { served: body.hypeUsd, hyperliquidMid: mid, round: String(latest[0] & ((1n << 64n) - 1n)) };
      notes.push(`/api/price: ${body.hypeUsd} USD per HYPE observed at ${new Date(body.at ?? 0).toISOString()}, round ${latest[0] & ((1n << 64n) - 1n)} of the display feed; Hyperliquid's mid now ${mid}`);
    } finally {
      await api.stop();
    }
  });

  await step("13. the burn: grid readings proven by the box's prover, then buyAndBurn on the live Montra pool", async (notes) => {
    const burn = record.burn!;
    // after the fork block, anvil builds eth_getProof from what was written on the fork only (an account it merely read
    // proves absent): the house pool's slot0 is written back with its own word, so the PoolManager and that slot are in
    // the trie the prover's proofs walk; nothing changes
    const slot0 = v4Slots(burn.poolId).slot0;
    await rpc("anvil_setStorageAt", [MONTRA.poolManager, slot0, await rpc<Hex>("eth_getStorageAt", [MONTRA.poolManager, slot0, "latest"])]);
    await rpc("evm_setIntervalMining", [0]);
    await rpc("evm_setAutomine", [true]);
    await send("deployer", record.core.burnVault, "0x", parseEther("5"));
    const before = (await pub.readContract({ address: burn.token, abi: sideTokenAbi, functionName: "balanceOf", args: ["0x000000000000000000000000000000000000dEaD"] })) as bigint;
    let j = Math.floor((await chainNow()) / PERIOD) + 1;
    const proven: number[] = [];
    let burned = null as { window: number; tx: string } | null;
    for (let w = 0; w < 8 && !burned; w++, j++) {
      const window = j;
      const tau = await gridReading(window, async (note) => {
        const reading = (await pub.readContract({ address: burn.oracle, abi: v4PoolOracleAbi, functionName: "readingAt", args: [window * PERIOD - 1] })) as readonly [number, number, bigint, Address];
        if (Number(reading[0]) === 1 && !proven.includes(window * PERIOD - 1)) proven.push(window * PERIOD - 1);
        if (/burn (sent|submitted)/.test(note)) {
          const last = (await pub.readContract({ address: record.core.burnVault, abi: burnVaultAbi, functionName: "lastBurnAt" })) as bigint | number;
          if (Number(last) >= window * PERIOD) {
            burned = { window, tx: note };
            return true;
          }
        }
        // three readings before the burn's window: once this window's is proven, move on
        return Number(reading[0]) === 1 && proven.length < 4;
      });
      void tau;
    }
    if (!burned) throw new Error(`no burn after ${proven.length} proven grid readings (${proven.join(", ")}); the burn lane's last runs:\n${burnRuns.slice(-3).join("\n")}`);
    const after = (await pub.readContract({ address: burn.token, abi: sideTokenAbi, functionName: "balanceOf", args: ["0x000000000000000000000000000000000000dEaD"] })) as bigint;
    facts.burn = { gridReadings: proven, window: burned.window, burnedToDead: (after - before).toString() };
    notes.push(`${proven.length} grid readings proven through the box's prover (seconds ${proven.join(", ")}) and posted to the pool oracle ${burn.oracle}`);
    notes.push(`buyAndBurn in window ${burned.window}: ${after - before} of the house token sent to 0x…dEaD from the live Montra pool`);
  });

  await step("14. the Safe flow (2): a setMaxSpend scheduled and cancelled, a new burner deployed and scheduled", async (notes) => {
    // a setMaxSpend batch, scheduled through the Safe and then cancelled through it: 90% of the launch setup's maxSpend
    // (a change, under the rule's bound; the suggestion may round to the launch value, which both tools refuse as no change)
    const launchSpend = BigInt(record.burn!.maxSpend);
    const lower = (launchSpend * 9n) / 10n - (((launchSpend * 9n) / 10n) % 1_000_000_000_000n);
    const ms = await sh("max-spend", ["bun", "scripts/sagitta-max-spend.ts", "--chain", String(ELYSIUM.id), "--wei", String(lower), "--write", "--out", runDir], { cwd: REPO, env: safeEnv() });
    files.maxSpend = join(runDir, "max-spend.safe.json");
    const msId = ms.out.match(/operation (0x[0-9a-fA-F]{64})/)?.[1];
    if (!msId) throw new Error("sagitta-max-spend.ts printed no operation id");
    await sh("safe-batch-maxspend", ["bun", "../scripts/staging/safe.ts", "batch", "--chain", String(ELYSIUM.id), "--signer", "fork", "--file", files.maxSpend], { cwd: CONTRACTS, env: safeEnv(), expect: /scheduled/ });
    await sh("safe-cancel", ["bun", "../scripts/staging/safe.ts", "cancel", "--chain", String(ELYSIUM.id), "--signer", "fork", "--id", msId], { cwd: CONTRACTS, env: safeEnv(), expect: /cancelled operation/ });
    notes.push(`a setMaxSpend batch scheduled and cancelled through the Safe (operation ${msId})`);
    // a new burner: its modules deployed, its batch written and scheduled through the Safe
    const nb = await sh("new-burner", ["forge", "script", "script/NewBurner.s.sol", "--rpc-url", url, "--broadcast", "--slow", "--private-key", key("deployer")], {
      cwd: CONTRACTS,
      // its broadcast record beside the deploy's, under the run's gitignored dry-run directory
      env: { DRY_RUN: "true", ELYSIUM_BURN_VAULT: record.core.burnVault, ELYSIUM_STATE_ROOTS: record.core.v4StateRoots ?? "", FOUNDRY_BROADCAST: broadcastDir },
    });
    const price = nb.out.match(/V4BurnPrice (0x[0-9a-fA-F]{40})/)?.[1];
    const burner = nb.out.match(/V4Burner +(0x[0-9a-fA-F]{40})/)?.[1];
    if (!price || !burner) throw new Error("NewBurner.s.sol printed no addresses");
    await sh("new-burner-batch", ["bun", "scripts/sagitta-new-burner.ts", "--chain", String(ELYSIUM.id), "--price", price, "--burner", burner, "--write", "--out", runDir], { cwd: REPO, env: safeEnv() });
    files.newBurner = join(runDir, "new-burner.safe.json");
    await sh("safe-batch-newburner", ["bun", "../scripts/staging/safe.ts", "batch", "--chain", String(ELYSIUM.id), "--signer", "fork", "--file", files.newBurner], { cwd: CONTRACTS, env: safeEnv(), expect: /scheduled/ });
    facts.newBurner = { price, burner };
    notes.push(`a new burner deployed (V4BurnPrice ${price}, V4Burner ${burner}) and its batch scheduled through the Safe (both rebuilt byte for byte)`);
  });

  await step("15. 72 h later: a fresh grid reading, then the listing and the new burner executed", async (notes) => {
    await rpc("evm_increaseTime", [Number(record.timelockDelay) + 120]);
    await rpc("evm_mine");
    // the new burner batch is checked again before it executes, against a proven price no older than its rule allows:
    // the burn lane posts the next window's grid reading first, as on any day the vault burns
    const j = Math.floor((await chainNow()) / PERIOD) + 1;
    const tau = await gridReading(j);
    notes.push(`a fresh grid reading proven and posted for second ${tau} (window ${j})`);
    await sh("safe-execute-listing", ["bun", "../scripts/staging/safe.ts", "batch-execute", "--chain", String(ELYSIUM.id), "--signer", "fork", "--file", files.listing!], { cwd: CONTRACTS, env: safeEnv() });
    const listing = facts.listing as { feed: Address; token: string };
    const entry = (await pub.readContract({ address: record.core.registry, abi: registryAbi, functionName: "feed", args: [feedId(listing.feed)] })) as { proxy: Address; listable: boolean };
    if (getAddress(entry.proxy) !== listing.feed || !entry.listable) throw new Error(`${listing.token}'s setFeed did not execute`);
    notes.push(`${listing.token} is listable on the Registry: a new stock token listed through the timelock and the Safe`);
    await sh("safe-execute-newburner", ["bun", "../scripts/staging/safe.ts", "batch-execute", "--chain", String(ELYSIUM.id), "--signer", "fork", "--file", files.newBurner!], { cwd: CONTRACTS, env: safeEnv() });
    const nb = facts.newBurner as { price: Address; burner: Address };
    const [b, p] = await Promise.all([
      pub.readContract({ address: record.core.burnVault, abi: burnVaultAbi, functionName: "burner" }) as Promise<Address>,
      pub.readContract({ address: record.core.burnVault, abi: burnVaultAbi, functionName: "priceSource" }) as Promise<Address>,
    ]);
    if (getAddress(b) !== getAddress(nb.burner) || getAddress(p) !== getAddress(nb.price)) throw new Error("the new burner batch did not execute");
    notes.push(`the BurnVault now burns through the new burner ${nb.burner} (price source ${nb.price})`);
  });

  facts.ok = true;
} catch {
  facts.ok = false;
} finally {
  // each step's gas from the fork's receipts, while the fork still runs
  const gas: Record<string, unknown> = {};
  for (const s of steps) {
    if (!s.blocks || s.blocks[1] <= s.blocks[0]) continue;
    gas[s.step] = await stepGas(s.blocks).catch((err: unknown) => ({ error: (err as Error).message }));
  }
  facts.gas = gas;
  const gasLog = join(runDir, "gas.jsonl");
  writeFileSync(join(runDir, "rehearsal.json"), `${JSON.stringify({ ...facts, steps, gasLog: existsSync(gasLog) ? gasLog : null }, null, 2)}\n`);
  log(`\n${facts.ok ? "REHEARSAL CLEAN" : "REHEARSAL FAILED"}: ${steps.filter((s) => s.ok).length} of ${steps.length} steps; ${join(runDir, "rehearsal.json")}`);
  await cleanup();
  process.exit(facts.ok ? 0 : 1);
}
