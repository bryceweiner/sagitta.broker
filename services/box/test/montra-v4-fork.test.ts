// Memecoins M4's done-when, "a V4 ticket fills on a fork through the prover": on an anvil fork of Elysium mainnet, the
// launch deploy (Deploy.s.sol's two passes around one launch feed's first round, a 1-of-1 Safe and a live graduated
// Montra coin standing in for $SAGITTA, as the rehearsal runs them), then:
//
// - another graduated Montra coin, quoted in native HYPE, lists through version 2 (V4MarketFactory.createV4Market, past
//   Montra's launch checks: no pin, no binding), seeded with a proof built by the prover's own code;
// - a trader commits a mint at c;
// - the keeper box's own wiring on the record (buildCore: the v4 markets from the Registry's scan, the prover's lanes on
//   the record's V4StateRoots and V4MarketFactory) proves second c + 1 and posts it, and the execute chore fills the
//   ticket: the trader holds UP tokens.
// Anvil writes a zero state root into the headers it mines in fork mode, so the prover builds on rebuilt headers
// certified at 0x64 (scripts/lib/fork-proof.ts, contracts/script/RehearsalV4.sol's ForkHashSource), as the rehearsal's
// burn lane does. It needs the network: FORK=1 (the forge fork tests' switch), anvil, forge and forge's artifacts (run
// `forge build` in contracts/ first); it forks ELYSIUM_RPC_URL, else Kinetiq's public endpoint. The box itself reaches
// nothing beyond the fork.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseElysiumDeployment } from "@sagitta/config/deployments";
import { ELYSIUM, ELYSIUM_INFRA, MONTRA } from "@sagitta/config/elysium";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { coinKey, elysiumSagittaDeployment, marketAbi, marketFactoryAbi, postDigest, PROOF_FEE_DEFAULT, relayedFeedAbi, sideTokenAbi, sourceOf, tx, txContext, v4MarketFactoryAbi, v4PoolOracleAbi, v4Slots } from "@sagitta/sdk";
import type { Subprocess } from "bun";
import { type Address, createPublicClient, createWalletClient, encodeFunctionData, getAddress, type Hex, http, parseAbi, parseEther, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildElysiumRecord } from "../../../packages/config/scripts/elysium-record";
import { forkHeaders, installHashSource } from "../../../scripts/lib/fork-proof";
import { buildCore } from "../src/app";
import { loadConfig } from "../src/config";
import { BlockTimes, liveProverChain } from "../src/keeper/v4chain";
import { createLogger, silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import { elysium } from "../src/rpc/viem";
import { readCore } from "../scripts/first-rounds";
import { spec } from "./fakes";

const CONTRACTS = join(import.meta.dir, "..", "..", "..", "contracts");
const tools = Bun.which("anvil") !== null && Bun.which("forge") !== null;
const artifacts = ["out/Deploy.s.sol/Deploy.json", "out/RehearsalV4.sol/ForkHashSource.json", "out/MarketExec.sol"].every((f) => existsSync(join(CONTRACTS, f)));
const enabled = process.env.FORK === "1" && tools && artifacts;

// anvil's public development accounts: throwaway keys everyone knows
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  safeOwner: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  keeper: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  lister: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  trader: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  certifier: "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
} as const satisfies Record<string, Hex>;
const GUARDIAN = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const SENTINEL = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const PEER = "0x00000000000000000000000000000000000000ab" as Address;
const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
/** The rehearsal's stand-in for $SAGITTA: a graduated Montra coin (the burn fork tests' pool). */
const HOUSE = "0x597E37295E8Ee74d55969def5007dD5Afb3A6b2a" as Address;
/** Graduated (stage 2 or 4) Montra pools quoted in native HYPE, from M0's probe (fixtures/meme/montra-13750208.json). */
const POOLS: readonly Hex[] = [
  "0x4226074a01c6b6259bebd14bc84beb40a9ebeeee44ab8997dc893e51ac98fc3d",
  "0xf8fd4b7062bba1c01d8d981e982cc80a8598a787280ce0c4ef08fee659a5217a",
  "0x42a4138eb4f156d5a49124f4e8d1851c8e4a3ec71c64d723bece07c59a8e3756",
  "0xea5ce625c5dc4d657755d526ca8ef16936ca1ba13d60cfe653c38048631f35f7",
  "0xe0248e28e356d07734d6e935d23727140c7f89d7687265caa546fe27f7c580ac",
  "0x3ef8e5806944564913da74bae7cf85be4804bc5535ba4ccdcc8ab47057995f94",
  "0x76323a720774aab3c7a309d5aa374cd09ac38caf500947ea4626649cf8a01b76",
];
const TOKEN = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks" && t.ticker === "AAPL")!;
const ARB_GAS_INFO_STUB: Hex = "0x60206000f3";
const SAFE_ABI = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ProxyCreation(address indexed proxy, address singleton)",
]);
const HOOK_ABI = parseAbi(["function poolKey(bytes32 id) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]);

describe.skipIf(!enabled)("a Montra coin's V4 ticket fills on a fork of Elysium through the box's prover (memecoins M4)", () => {
  let anvil: Subprocess | null = null;
  let url = "";
  const run = `box-montra-fork-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  const deployDir = `deployments/dry-run/${run}`;
  const dirs: string[] = [];
  const cleanups: (() => unknown)[] = [];

  const rpcCall = async <T>(method: string, params: unknown[] = []): Promise<T> => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result as T;
  };

  beforeAll(async () => {
    const forkUrl = process.env.ELYSIUM_RPC_URL || ELYSIUM.publicRpc;
    for (let attempt = 0; attempt < 3 && !url; attempt++) {
      const port = 20_000 + Math.floor(Math.random() * 20_000);
      // automine (each block's time set where it matters); eth_gasPrice the base fee, as on Nitro
      const p = Bun.spawn(["anvil", "--fork-url", forkUrl, "--port", String(port), "--silent", "--disable-min-priority-fee", "--fork-retry-backoff", "1000", "--retries", "10"], { stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 300; i++) {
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
        await Bun.sleep(150);
      }
      if (!url) p.kill();
    }
    if (!url) throw new Error("anvil did not fork Elysium");
    expect(Number(BigInt(await rpcCall<string>("eth_chainId")))).toBe(ELYSIUM.id);
    // Nitro's ArbGasInfo answers a zero minimum gas price; ArbSys is the ForkHashSource (certified rebuilt headers)
    await rpcCall("anvil_setCode", ["0x000000000000000000000000000000000000006C", ARB_GAS_INFO_STUB]);
    await installHashSource({ call: <T>(m: string, p: readonly unknown[]) => rpcCall<T>(m, [...p]) }, CONTRACTS);
    mkdirSync(join(CONTRACTS, deployDir, String(ELYSIUM.id)), { recursive: true });
  }, 120_000);

  afterAll(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
    anvil?.kill();
    rmSync(join(CONTRACTS, deployDir), { recursive: true, force: true });
    rmSync(join(CONTRACTS, "broadcast", "dry-run", run), { recursive: true, force: true });
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("deploy with version 2; a graduated Montra coin lists; a mint at c; the prover lane posts second c + 1 and the execute fills it", async () => {
    const chain = { ...elysium, rpcUrls: { default: { http: [url] } } };
    const pub = createPublicClient({ chain, transport: http(url), pollingInterval: 100 });
    const wallet = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(url) });
    const send = async (k: Hex, to: Address, data: Hex, value = 0n) => {
      const w = wallet(k);
      const rc = await pub.waitForTransactionReceipt({ hash: await w.sendTransaction({ account: w.account!, chain, to, data, value }) });
      if (rc.status !== "success") throw new Error(`a transaction to ${to} reverted (${rc.transactionHash})`);
      return rc;
    };
    const headTs = async () => Number((await pub.getBlock()).timestamp);
    /** One block at exactly `t`. */
    const mineAt = async (t: number) => {
      await rpcCall("evm_setNextBlockTimestamp", [t]);
      await rpcCall("evm_mine", []);
    };
    const signer = privateKeyToAccount(SIGNER_KEY);
    const keeper = privateKeyToAccount(KEYS.keeper);
    const lister = privateKeyToAccount(KEYS.lister);
    const trader = privateKeyToAccount(KEYS.trader);

    // a 1-of-1 Safe 1.4.1 through Safe's own ProxyFactory, as the owner makes the Ledger's
    const init = encodeFunctionData({ abi: SAFE_ABI, functionName: "setup", args: [[privateKeyToAccount(KEYS.safeOwner).address], 1n, zeroAddress, "0x", ELYSIUM_INFRA.safe.compatibilityFallbackHandlerV141, zeroAddress, 0n, zeroAddress] });
    const made = await send(KEYS.deployer, ELYSIUM_INFRA.safe.proxyFactoryV141, encodeFunctionData({ abi: SAFE_ABI, functionName: "createProxyWithNonce", args: [ELYSIUM_INFRA.safe.singletonL2v141, init, BigInt(Date.now())] }));
    const created = (await pub.getContractEvents({ address: ELYSIUM_INFRA.safe.proxyFactoryV141, abi: SAFE_ABI, eventName: "ProxyCreation", fromBlock: made.blockNumber, toBlock: made.blockNumber }))[0]!;
    const safe = getAddress((created.args as { proxy: Address }).proxy);

    // the deploy's passes (DRY_RUN: anvil only), one stock launch feed, a live graduated Montra coin as the house token
    const pass = async (sig?: string) => {
      const p = Bun.spawn(["forge", "script", "script/Deploy.s.sol", "--rpc-url", url, ...(sig ? ["--sig", sig] : ["--broadcast", "--slow", "--private-key", KEYS.deployer])], {
        cwd: CONTRACTS,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          DRY_RUN: "true",
          SAFE: safe,
          GUARDIAN,
          ELYSIUM_SENTINEL: SENTINEL,
          ELYSIUM_SIGNERS: signer.address,
          ELYSIUM_HOUSE_TOKEN: HOUSE,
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
    const coreFile = join(CONTRACTS, deployDir, String(ELYSIUM.id), "core.json");
    writeFileSync(
      join(CONTRACTS, deployDir, String(ELYSIUM.id), "launch-feeds.json"),
      JSON.stringify([{ symbol: TOKEN.ticker, source: sourceOf(TOKEN.mint), feedClass: "Equity24x5", decimals: 18, description: `${TOKEN.symbol} / USD` }]),
    );
    expect(await pass()).toContain("1 of 1 launch feeds have no round yet");
    // the launch feed's first round, signed by the signer set's one signer and posted by the keeper
    const feed = readCore(readFileSync(coreFile, "utf8")).feeds[0]!.feed;
    await rpcCall("anvil_setBalance", [keeper.address, "0x56bc75e2d63100000"]);
    const observedAt = (await headTs()) - 1;
    const answer = 229_130_000_000_000_000_000n;
    const digest = postDigest({ feed, chainId: ELYSIUM.id, answer, observedAt, ref: 1n, flags: 0, poster: keeper.address });
    await send(KEYS.keeper, feed, encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [answer, observedAt, 1n, 0, await signer.sign({ hash: digest })] }));
    expect(await pass()).toContain("bootstrap: sealed with version 1 and version 2 (Montra coins)");
    expect(await pass("recordBootstrap()")).toContain("its input is exactly the launch setup");
    const record = parseElysiumDeployment(buildElysiumRecord(JSON.parse(readFileSync(coreFile, "utf8")) as Record<string, unknown>), ELYSIUM.id)!;
    const v4Factory = record.core.v4Factory!;
    const roots = record.core.v4StateRoots!;
    expect(v4Factory).toMatch(/^0x[0-9a-fA-F]{40}$/);

    // a graduated Montra coin other than the house token, which V4MarketFactory takes by Montra's launch checks alone
    let pick: { id: Hex; coin: Address; key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address } } | null = null;
    for (const id of POOLS) {
      const k = await pub.readContract({ address: MONTRA.hook, abi: HOOK_ABI, functionName: "poolKey", args: [id] });
      if (getAddress(k.currency1) === HOUSE || k.currency0 !== zeroAddress) continue;
      try {
        const [key, designated] = (await pub.readContract({ address: v4Factory, abi: v4MarketFactoryAbi, functionName: "canonicalV4", args: [k.currency1] })) as readonly [typeof k, boolean];
        if (designated) continue;
        pick = { id, coin: getAddress(k.currency1), key: { currency0: key.currency0, currency1: key.currency1, fee: Number(key.fee), tickSpacing: Number(key.tickSpacing), hooks: key.hooks } };
        break;
      } catch {
        // refused (a stage below 2, an early-buy window): the next
      }
    }
    if (!pick) throw new Error("no graduated Montra coin among the candidates lists through version 2 at the fork");
    // after the fork block anvil proves only what was written on the fork: the pool's slot0 written back with its own word
    const slot0 = v4Slots(pick.id).slot0;
    await rpcCall("anvil_setStorageAt", [MONTRA.poolManager, slot0, await rpcCall<Hex>("eth_getStorageAt", [MONTRA.poolManager, slot0, "latest"])]);

    // the proofs on rebuilt headers, each pair's child certified at 0x64 by its own anvil account
    const rpcShim = { call: <T>(m: string, p: readonly unknown[]) => rpcCall<T>(m, [...p]) };
    const headers = forkHeaders(rpcShim, async (to, data) => {
      await send(KEYS.certifier, to, data);
    });
    const rpc = new RpcClient([spec("anvil", url)], { userAgent: "t", log: silentLogger, probeIntervalMs: 0 });
    const prover = liveProverChain({ rpc: bindRpc(rpc, "keeper"), chain, stateRoots: roots, poolManager: MONTRA.poolManager, times: new BlockTimes(), headers });

    // the listing, seeded with second s's proof (the seed needs a reading at most 120 s old)
    const s = (await headTs()) + 2;
    await mineAt(s);
    await mineAt(s + 1);
    const seed = await prover.proof(pick.key, s);
    const seedWei = (await pub.readContract({ address: v4Factory, abi: marketFactoryAbi, functionName: "seedWei" })) as bigint;
    const [upSalt, downSalt] = tx.listingSalts(lister.address, coinKey(pick.coin), 0n);
    const listing = tx.createV4Market(txContext(elysiumSagittaDeployment(record, ELYSIUM_INFRA.multicall3)), { coin: pick.coin, upSalt, downSalt, lister: lister.address, seedWei, proof: seed, factory: v4Factory });
    const listed = await send(KEYS.lister, listing.to, listing.data, listing.value);
    const ev = (await pub.getContractEvents({ address: v4Factory, abi: marketFactoryAbi, eventName: "MarketCreated", fromBlock: listed.blockNumber, toBlock: listed.blockNumber }))[0]!;
    const market = getAddress((ev.args as { market: Address }).market);
    const cfg = (await pub.readContract({ address: market, abi: marketAbi, functionName: "config" })) as { upToken: Address; source: Address; kind: number; proofFee: bigint };
    expect([Number(cfg.kind), BigInt(cfg.proofFee)]).toEqual([2, PROOF_FEE_DEFAULT]);
    const oracle = getAddress(cfg.source);
    // 25 blocks, a second apart: the Registry's scan reads 20 blocks below the head
    await rpcCall("anvil_mine", ["0x19", "0x1"]);

    // the keeper box on the record: the prover's lanes on the record's V4MarketFactory, with the fork's headers
    const boxDir = mkdtempSync(join(tmpdir(), "sagitta-montra-fork-box-"));
    dirs.push(boxDir);
    let offsetMs = 0;
    const config = loadConfig(
      {
        BOX_ROLE: "keeper",
        BOX_NETWORK: "mainnet",
        BOX_DATA_DIR: boxDir,
        DRY_RUN: "0",
        KEEPER_PRIVATE_KEY: KEYS.keeper,
        KEEPER_PEER_ADDRESS: PEER,
        KEEPER_MARKETS_FROM_BLOCK: String(record.startBlock),
        KEEPER_REQUIRE_PROFIT: "0",
        BURN_ENABLED: "0",
        ELYSIUM_RPC_URL: url,
        ELYSIUM_PUBLIC_RPC_URL: url,
        ELYSIUM_SIGNER_SOCKET: join(boxDir, "signer.sock"),
      },
      { elysium: record },
    );
    expect([config.prover.enabled, config.deployment?.v4?.factory]).toEqual([true, v4Factory]);
    const box = buildCore(config, {
      log: createLogger({ sink: () => undefined, journald: false }),
      backupInWorker: false,
      now: () => Date.now() + offsetMs,
      proverHeaders: headers,
      fetch: (u, init) => (u.startsWith(url) ? fetch(u, init) : Promise.reject(new Error("no network beyond the fork in this test"))),
    });
    cleanups.push(() => box.close());
    for (const lane of ["prove", "prove-fetch", "prove-markets", "prove-watch", "forfeit-watch"]) expect(box.keeper.status().chores.concat(box.keeper.status().lanes.map((l) => l.name))).toContain(lane);
    expect((await box.keeper.runLane("markets"))?.chores[0]?.note).toContain("markets");

    // a mint at c, then blocks at c + 1 and c + 2: second c + 1 is over
    const c = (await headTs()) + 1;
    await rpcCall("evm_setNextBlockTimestamp", [c]);
    const commit = await send(KEYS.trader, market, encodeFunctionData({ abi: marketAbi, functionName: "commitMint", args: [0, trader.address, zeroAddress, trader.address] }), parseEther("0.1"));
    expect(Number((await pub.getBlock({ blockNumber: commit.blockNumber })).timestamp)).toBe(c);
    await mineAt(c + 1);
    await mineAt(c + 2);
    const upOf = async () => (await pub.readContract({ address: cfg.upToken, abi: sideTokenAbi, functionName: "balanceOf", args: [trader.address] })) as bigint;
    expect(await upOf()).toBe(0n);

    // the prover's lanes until second c + 1 reads on the market's oracle: the box's own post
    const notes: string[] = [];
    let proven = false;
    for (let i = 0; i < 12 && !proven; i++) {
      offsetMs = ((await headTs()) + 1) * 1000 + 300 - Date.now();
      for (const chore of ["prove-markets", "prove", "prove-fetch", "prove"]) {
        const r = await box.keeper.runChore(chore);
        notes.push(`${chore}: ${r.outcome}${r.note ? ` ${r.note}` : ""}`);
      }
      const reading = (await pub.readContract({ address: oracle, abi: v4PoolOracleAbi, functionName: "readingAt", args: [c + 1] })) as readonly [number, number, bigint, Address];
      proven = Number(reading[0]) === 1;
      if (proven) expect(getAddress(reading[3])).toBe(keeper.address);
      else await Bun.sleep(400);
    }
    if (!proven) throw new Error(`second ${c + 1} was not proven; the prover's last runs:\n${notes.slice(-8).join("\n")}`);

    // the execute chore fills the ticket at the reading of second c + 1
    offsetMs = ((await headTs()) + 1) * 1000 + 300 - Date.now();
    expect(await box.keeper.runChore("execute")).toMatchObject({ outcome: "ok", sent: 1 });
    expect(await upOf()).toBeGreaterThan(0n);
    const executed = (await pub.getContractEvents({ address: market, abi: marketAbi, eventName: "Executed", fromBlock: commit.blockNumber }))[0]!;
    expect(Number((executed.args as { execution: { readingTime: number } }).execution.readingTime)).toBe(c + 1);
  }, 600_000);
});
