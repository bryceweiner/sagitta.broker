#!/usr/bin/env bun
// Governance through the 1-of-1 Safe: each Safe transaction for the timelock's schedule and execute steps, built here,
// signed by the owner's Ledger (`cast wallet sign --ledger` on the EIP-712 SafeTx) and submitted by a separate account
// that pays the gas. The Ledger never sends a transaction for these; it signs typed data only. The same tool runs the
// testnet rehearsal and every mainnet change after the launch, so what the owner rehearses is what mainnet runs. On
// mainnet the launch setup itself is no Safe transaction: Deploy.s.sol's run() applies it with Registry.bootstrap and
// seals the Registry (owner, 2026-11-10), so status, schedule and execute (the staging setup's) refuse --chain 4663.
//
// usage: bun scripts/staging/safe.ts <command> [--chain 99901|99801|4663|46630] [--rpc <url>] [--signer ledger|fork]
//
//   status                         every staging setup operation's state on the timelock (46630 only)
//   schedule                       one Safe transaction (MultiSendCallOnly) scheduling the staging setup batch and
//                                  every setFeed not yet scheduled (46630 only)
//   execute                        once the delay has passed: the setup batch, then each setFeed, each its own
//                                  transaction. The executor is open (EXECUTOR_ROLE on address(0)), so the submitter
//                                  sends each one straight to the timelock and the Ledger signs nothing; on a timelock
//                                  whose executor is the Safe, each goes through the Safe as before. Each is simulated
//                                  first: one that would revert (a feed that no longer passes §7.4) is skipped, the
//                                  rest go on, and the run exits 1 naming what it skipped
//   op schedule --call <hex>       one Registry call through the timelock, e.g. an unpause after a guardian pause, under
//                                  a fresh salt (or --salt <bytes32>). The salt is written to <outputs>/salts/<op id>.txt
//                                  before the Ledger is asked, and printed. It takes no BurnVault call (--to
//                                  burnVault is refused whatever the call, C3a verify-f3 VF3-2): setToken,
//                                  setPriceSource and setBurner go through the switch-on batch, setMaxSpend through
//                                  sagitta-max-spend.ts's and setBurner(0) through sagitta-burn-stop.ts's, each a
//                                  checked `batch` shape (lib/batch.ts opRefusal)
//   op schedule --to signerSet --call <hex>   (99901, 99801) one SignerSet call through the timelock: addSigner (a
//                                  signer back after the sentinel removed it, or a rotated key), removeSigner,
//                                  setThreshold, setGuardian or setSentinel (a leaked key replaced). The record's
//                                  SignerSet must be the timelock's and the Registry's feed owner; the call must change
//                                  something and keep the deploy's rules for these keys (lib/batch.ts
//                                  signerSetProblem), and must succeed as the timelock's send now (eth_call); the set
//                                  is printed as it stands. op execute takes the same --to
//   op execute --call <hex> --salt-file <file>   the file `op schedule` wrote (or --salt <bytes32>); sent by the
//                                  submitter when the executor is open. A BurnVault call is refused here too: one
//                                  scheduled through op earlier is stopped with `cancel`
//   batch --file <safe.json>       a governance batch, the only path to sign one: a listing batch (the box writes one for
//                                  new Robinhood stock feeds; listing-batch.ts builds one by hand), or the version-2
//                                  shapes (sagitta-switch-on.ts writes the $SAGITTA one). It fetches Chainlink's
//                                  directory itself, over HTTPS from this machine (never through the box), and checks
//                                  every call for what it does (lib/batch.ts): a listable setFeed of a primary
//                                  proxyAddress the directory names (or a pinned feed) whose aggregator() is the entry's
//                                  contractAddress, with the class and stem the entry fixes; a blockCoin of a Robinhood
//                                  stock token; the "24/7 only" pair as one operation; addVersion of core.json's
//                                  V4MarketFactory; setQuote of a pinned quote token; setProofFee within its bounds; the
//                                  BurnVault switch-on (the token's Pons V2 pool, contracts/out checked to be the
//                                  deployed build (lib/build.ts), the price source's and the burner's code rebuilt from
//                                  it, maxSpend from the locked depth); a later setMaxSpend alone (sagitta-max-spend.ts
//                                  writes it), checked against the same bound; the salts (fixed per feed and token; from the
//                                  content, at the first bump the timelock has not done, for the version-2 shapes);
//                                  each call simulated as the timelock; a file written in the last 7 days. Each is
//                                  printed in words (read them: with the directory they are what decides), then all go
//                                  in one Safe transaction
//   batch-execute --file <safe.json>   after the delay: the same checks again (each operation now ready), then each
//                                  execution from the submitter (the executor is open); prints the createFeedMarket
//                                  command for each listed feed
//   cancel --id <bytes32>          cancels a scheduled operation (one Safe transaction): the way to stop an operation
//                                  anyone could otherwise execute once it is ready
//   make-whole --file <forfeits.json>   the weekly make-whole refunds (boxcli lost-report writes the file on the API
//                                  box; copy it here): the only path to sign them. Every refund is read again from the
//                                  chain, never from the file (lib/makewhole.ts): the market is a v4 market the
//                                  Registry knows, the forfeit transaction's own Forfeited gives the amount and its
//                                  Refunded the address, both must equal the file's, and no forfeit is paid twice
//                                  (<outputs>/make-whole-paid.json, written once the Safe transaction lands). Each
//                                  refund is printed in words with the box's reason, then all go in one Safe
//                                  transaction from the governance Safe (MultiSendCallOnly of ETH transfers)
//
// While the Ledger signs, nothing else may open it: macOS gives the device to one process at a time. Quit Ledger Wallet
// (formerly Ledger Live) fully and run no other cast or safe.ts meanwhile; a try that finds the device busy waits and
// tries again, five times, saying so (lib/safe.ts castSign).
//
// Chains: --chain 99901 (Elysium mainnet, the default: this line's) and 99801 (its testnet) read Elysium's deployment
// record (below). --chain 46630 reads the Robinhood Chain testnet's record and STAGING_DIR's operations.json, and --chain
// 4663 script/Deploy.s.sol's DEPLOY_DIR/4663/core.json with SAFE_ADDRESS to match: the Robinhood Chain line's, dormant
// here (its testnet stack left this tree in E9). --chain 99901 and 99801 read Elysium's deployment record (packages/config deployments/<chain>.json; DEPLOY_DIR/<chain>/core.json
// while the record is still the pending stub) and need ELYSIUM_SAFE_ADDRESS to match; there `batch` checks each setFeed
// by the relayed feed identity against the record's SignerSet (lib/batch.ts: the box's listings, the stock watch's
// delistings and a delisted token's relisting), and the BurnVault's shapes on the house token's Montra pool (a
// setMaxSpend against the seed's depth, sagitta-max-spend.ts --chain 99901; the burn stop, sagitta-burn-stop.ts --chain
// 99901; a new burner batch, its modules rebuilt from contracts/out against core.json's switchOnSources), and `cancel`,
// `op` (which takes no setFeed there: `batch` checks it) and `batch-execute` work as on 4663. Nothing else is accepted,
// and the node must report the chain asked for. On the testnet (99801), which has no Safe 1.4.1, the record's proposer is
// staging's own account (StagingDeploy's ELYSIUM_STAGING_PROPOSER, which must match): schedules and cancels go from it
// (ELYSIUM_STAGING_PROPOSER_ACCOUNT, a keystore account; --signer fork on anvil), one transaction a call, after the same
// checks (propose()); everywhere else the proposer must be a Safe.
//
// Environment: LEDGER_RH_ADDRESS (the Safe's one owner), OWNER_HD_PATH (the Ledger's derivation path, optional); the
// submitter: on 46630 STAGING_ACCOUNT (the staging deployer's keystore, lib/keys.ts), on 4663 SAFE_SUBMITTER_ACCOUNT
// (a keystore account that pays the gas, e.g. the deployer's); on an anvil fork, anvil account 0 when unset.
// RH_TESTNET_RPC_URL / RH_RPC_URL, STAGING_DIR, STAGING_RECORD, DEPLOY_DIR, SAFE_ADDRESS. On Elysium their own names
// (CLAUDE.md's env-name rule): ELYSIUM_LEDGER_ADDRESS, ELYSIUM_OWNER_HD_PATH, ELYSIUM_SAFE_SUBMITTER_ACCOUNT (99901's
// submitter; on 99801 staging's deployer, ELYSIUM_STAGING_DEPLOYER_ACCOUNT, sends and pays for the executions, and
// staging's proposer, ELYSIUM_STAGING_PROPOSER_ACCOUNT, for the schedules: both names `. ../scripts/staging/env.sh`
// loads, each refused when it is one of mainnet's identities, lib/keys.ts), ELYSIUM_SAFE_ADDRESS,
// ELYSIUM_RPC_URL / ELYSIUM_TESTNET_RPC_URL (else Kinetiq's public endpoint) and ELYSIUM_RECORD_FILE (over the
// committed record).
// --signer fork (anvil only) signs with anvil's public development mnemonic, account SAFE_FORK_SIGNER_INDEX
// (default 1), in place of the Ledger: the rehearsal's Safe is created with that account as owner.

import { parseArgs } from "node:util";
import { CHAINLINK, codeContainsAddress, INFRA, parseChainlinkDirectory, STOCKS, UNISWAP, type DirectoryFeed, type PoolKey } from "@sagitta/config";
import {
  BaseError,
  concat,
  ContractFunctionRevertedError,
  decodeFunctionData,
  domainSeparator,
  encodeFunctionData,
  formatEther,
  getAddress,
  hashStruct,
  keccak256,
  parseAbi,
  recoverAddress,
  toEventSelector,
  zeroAddress,
  zeroHash,
  type Account,
  type Address,
  type Hex,
} from "viem";
import { ELYSIUM, ELYSIUM_INFRA, MONTRA } from "@sagitta/config/elysium";
import { entryOfSource } from "@sagitta/config/feed-identity";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { ANVIL_MNEMONIC, anvilAccount, chainFlag, connectStaging, fail, GasLog, hostOf, isElysium, rpcFor, STAGING_CHAIN_ID, wallet } from "./lib/chain";
import { CONTRACTS, outputDir, readGoverned, readOperations, readSaltFile, saltFilePath, writeSaltFile, type Governed, type Operations } from "./lib/files";
import { BatchRefused, checkBatch, describeSetup, opRefusal, SIGNER_SET_CALLS, signerSetProblem, type BatchReads, type CheckedCall, type FactoryInfo, type StorageOverride } from "./lib/batch";
import { buildMismatch, buildProbes, type RuntimeArtifact } from "./lib/build";
import { HOUSE_ABI, lockedDepth } from "../lib/house";
import { decodeV4Slot0, poolId, v4Slots } from "../lib/v4";
import { marketAbi, MONTRA_HOOK_ABI, montraDepth, registryAbi, v3QuoteDepth } from "@sagitta/sdk";
import { deployerAccount, keystoreAccount, refuseMainnet } from "./lib/keys";
import { checkRefunds, type MakeWholeReads } from "./lib/makewhole";
import { signerSetAbi } from "@sagitta/sdk";
import {
  castSign,
  encodeMultiSend,
  encodeTransfers,
  freshSalt,
  Operation,
  SAFE_ABI,
  SAFE_TX_TYPES,
  safeTx,
  safeTxHash,
  typedDataJson,
  type Call,
  type Signer,
} from "./lib/safe";

const TIMELOCK_ABI = parseAbi([
  "function getMinDelay() view returns (uint256)",
  "function PROPOSER_ROLE() view returns (bytes32)",
  "function EXECUTOR_ROLE() view returns (bytes32)",
  "function CANCELLER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
  "function isOperationExpired(bytes32 id) view returns (bool)",
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
]);

const EXECUTION_SUCCESS = toEventSelector("ExecutionSuccess(bytes32,uint256)");
const INFRA_STOCK_FACTORY = STOCKS.factory as Address;

const READS_ABI = parseAbi([
  "function feed(bytes32 feedId) view returns ((address proxy, uint8 feedClass, bool listable, bytes12 symbol))",
  "function poolFeedOf(bytes32 source) view returns (bytes32)",
  // pinQuotePool: the route, the V3 pool and its depth
  "function coinPoolFor(address coin, address quote) view returns (address)",
  "function pinnedPoolFor(address coin, address quote) view returns (address)",
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function balanceOf(address) view returns (uint256)",
  "function feedOwner() view returns (address)",
  "function coinBlocked(address token) view returns (bool)",
  "function owner() view returns (address)",
  "function aggregator() view returns (address)",
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function uid() view returns (bytes32)",
  "function tokenAddress(bytes32 uid) view returns (address)",
  "function cancel(bytes32 id)",
  // Elysium: a relayed feed's source and the SignerSet's prediction of a listed source's feed (feed identity)
  "function source() view returns (bytes32)",
  "function predictFeed(bytes32 source, uint8 decimals, string description) view returns (address)",
  // version 2 and the BurnVault (lib/batch.ts's new shapes)
  "function versionCount() view returns (uint16)",
  "function proofFee() view returns (uint256)",
  "function version(uint16 id) view returns ((address factory, address marketImpl, address sideImpl, uint40 addedAt, bool paused, bool sunset))",
  "function versionOfFactory(address factory) view returns (uint16)",
  "function quoteListable(address token) view returns (bool)",
  "function version() view returns (uint16)",
  "function registry() view returns (address)",
  "function roots() view returns (address)",
  "function marketImpl() view returns (address)",
  "function sideImpl() view returns (address)",
  "function seedWei() view returns (uint256)",
  "function factory() view returns (address)",
  "function poolManager() view returns (address)",
  "function token() view returns (address)",
  "function priceSource() view returns (address)",
  "function burner() view returns (address)",
  "function maxSpend() view returns (uint256)",
  "function maxSpendCeiling() view returns (uint256)",
  "function gridFee() view returns (uint256)",
  "function oracleOf(bytes32 poolId) view returns (address)",
  // Elysium: a new burner's skim (V4Burner.skimBps: Montra's buy fee as it was built)
  "function skimBps() view returns (uint256)",
  "function canonicalV4(address coin) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool designated)",
  "error NotGraduated(address coin, uint256 phase)",
  "error BadStack(address coin)",
  "error HookNotRegistered(bytes32 poolId)",
  "error BadPin(address pin)",
  "error QuoteNotListable(address quote)",
  "error NoPool()",
  "error NotCanonical(address pool)",
  "error PonsProbeFailed(address target)",
  "error InsufficientGas(uint256 needed, uint256 available)",
]);

/** One timelock operation: a batch (several Registry calls) or a single call, with its id and salt. */
type TimelockOp = { readonly label: string; readonly id: Hex; readonly salt: Hex; readonly target: Address; readonly payloads: readonly Hex[]; readonly batch: boolean };

const { values: opts, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    chain: { type: "string" },
    rpc: { type: "string" },
    signer: { type: "string", default: "ledger" },
    call: { type: "string" },
    salt: { type: "string" },
    "salt-file": { type: "string" },
    file: { type: "string" },
    to: { type: "string" },
    id: { type: "string" },
  },
  allowPositionals: true,
  strict: true,
});

const command = positionals.join(" ");
let chainId: number;
try {
  // Elysium mainnet unless --chain says otherwise: the Robinhood Chain testnet's 46630, chainFlag's own default, is
  // dormant on this line
  chainId = chainFlag(opts.chain ?? String(ELYSIUM.id), [ELYSIUM.id, ELYSIUM_TESTNET.id, 4663, STAGING_CHAIN_ID]);
} catch (err) {
  fail((err as Error).message);
}
// mainnet's launch setup (and Elysium's, both networks) was applied and sealed by the deploy (Registry.bootstrap):
// there is no setup to schedule
if (chainId !== STAGING_CHAIN_ID && ["status", "schedule", "execute"].includes(command)) {
  fail(`${command}: on chain ${chainId} the deploy applied the launch setup and sealed the Registry (Registry.bootstrap); every later change is a batch (batch, batch-execute), an op (op schedule, op execute) or a cancel`);
}
// no v4 markets on Elysium: no forfeit to make whole
if (isElysium(chainId) && command === "make-whole") fail("make-whole: there are no v4 markets on Elysium, so no forfeit to make whole");
/** MultiSendCallOnly 1.4.1 on this chain (the canonical address on both chains, each from its own config). */
const MULTI_SEND = isElysium(chainId) ? ELYSIUM_INFRA.safe.multiSendCallOnlyV141 : INFRA.safe.multiSendCallOnlyV141;
const s = await connectStaging(rpcFor(chainId, opts.rpc), chainId);
const g: Governed = await readGoverned(chainId);
/**
 * Whether the proposer is an account, not a Safe: staging on Elysium's testnet alone (StagingDeploy's proposer; the
 * testnet has no Safe 1.4.1). Anywhere else the proposer must be the Safe.
 */
const proposerEoa = await (async () => {
  const code = await s.client.getCode({ address: g.safe });
  const eoa = !code || code === "0x";
  if (eoa && chainId !== ELYSIUM_TESTNET.id) fail(`the record's Safe ${g.safe} has no code on chain ${chainId}: only Elysium's testnet takes an account as its proposer`);
  return eoa;
})();
console.log(`chain ${chainId}${s.anvil ? " (anvil fork)" : ""} at ${hostOf(s.url)}; ${proposerEoa ? "staging's proposer" : "Safe"} ${g.safe}; timelock ${g.timelock}`);
/** Whether anyone may execute a ready operation (EXECUTOR_ROLE held by address(0)); set by checkRoles. */
let openExecutor = false;
await checkWiring();
await checkRoles();

const skipped: string[] = [];
let submitterCache: Account | undefined;
/** The transaction hash of the last Safe transaction viaSafe landed (declared before the commands run). */
let lastSafeTx: Hex | undefined;
switch (command) {
  case "status":
    await status(setupOps(await readOperations(chainId)));
    break;
  case "schedule":
    await scheduleAll(setupOps(await readOperations(chainId)), true);
    break;
  case "execute":
    await executeAll(setupOps(await readOperations(chainId)));
    break;
  case "op schedule":
    await scheduleOne();
    break;
  case "op execute":
    await executeOne();
    break;
  case "batch":
    await batchFile("schedule");
    break;
  case "batch-execute":
    await batchFile("execute");
    break;
  case "cancel":
    await cancelOne();
    break;
  case "make-whole":
    await makeWhole();
    break;
  default:
    fail(`unknown command "${command}": status | schedule | execute | op schedule --call <hex> | op execute --call <hex> --salt-file <file> | batch --file <safe.json> | batch-execute --file <safe.json> | cancel --id <bytes32> | make-whole --file <forfeits.json>`);
}
if (skipped.length) fail(`skipped ${skipped.length}: ${skipped.join(", ")} (each still waits on the timelock; fix the cause and run execute again)`);

// ───────────────────────────── operations ─────────────────────────────

/**
 * The addresses read from the local files must be the ones the chain wires together: the Registry names this timelock
 * as its own (Registry.timelock()), and each factory names this Registry. A wrong or stale core.json never gets a
 * signature.
 */
async function checkWiring() {
  const code = await s.client.getCode({ address: g.registry });
  if (!code || code === "0x") fail(`the Registry ${g.registry} has no code on chain ${chainId}`);
  const tl = await s.client.readContract({ address: g.registry, abi: registryAbi, functionName: "timelock" }).catch(() => null);
  if (!tl || getAddress(tl as Address) !== getAddress(g.timelock)) fail(`the Registry ${g.registry} names ${tl ?? "no"} timelock, not ${g.timelock}: check core.json`);
  for (const f of [g.factory, g.v4Factory].filter((x): x is Address => !!x)) {
    const reg = await s.client.readContract({ address: f, abi: READS_ABI, functionName: "registry" }).catch(() => null);
    if (!reg || getAddress(reg) !== getAddress(g.registry)) fail(`the factory ${f} names ${reg ?? "no"} Registry, not ${g.registry}: check core.json`);
  }
}

/**
 * A timelock payload in words: Registry.<function>(<arguments>), decoded with the Registry's ABI, or on Elysium
 * SignerSet.<function>(<arguments>) for one of the SignerSet's timelock calls; null if it is neither.
 */
function inWords(target: Address, payload: Hex): string | null {
  const signerSet = !!g.signerSet && getAddress(target) === getAddress(g.signerSet);
  if (getAddress(target) !== getAddress(g.registry) && !signerSet) return null;
  try {
    const d = signerSet ? decodeFunctionData({ abi: SIGNER_SET_CALLS, data: payload }) : decodeFunctionData({ abi: registryAbi, data: payload });
    const arg = (x: unknown): string => (typeof x === "bigint" ? x.toString() : Array.isArray(x) ? `[${x.map(arg).join(", ")}]` : x && typeof x === "object" ? `{ ${Object.entries(x).map(([k, v]) => `${k}: ${arg(v)}`).join(", ")} }` : String(x));
    return `${signerSet ? "SignerSet" : "Registry"}.${d.functionName}(${(d.args ?? []).map(arg).join(", ")})`;
  } catch {
    return null;
  }
}

/**
 * `op --to signerSet` (Elysium): the record's SignerSet must be this timelock's, bound to the record's Registry and its
 * feed owner; the call must change something and keep the deploy's rules for these keys (lib/batch.ts
 * signerSetProblem), and must succeed as the timelock's send now (an eth_call from the timelock). The set is printed as
 * it stands. At `op execute` a call that would now change nothing is only noted: the timelock runs what was scheduled,
 * and the simulation decides.
 */
async function checkSignerSetCall(call: Hex, executing: boolean) {
  const set = g.signerSet ?? fail("the record names no SignerSet");
  const read = <T>(functionName: string, args: readonly unknown[] = []) => s.client.readContract({ address: set, abi: signerSetAbi, functionName, args } as never) as Promise<T>;
  const [timelock, registry, guardian, sentinel, threshold, activeCount] = await Promise.all([
    read<Address>("timelock"),
    read<Address>("registry"),
    read<Address>("guardian"),
    read<Address>("sentinel"),
    read<bigint>("threshold"),
    read<bigint>("activeCount"),
  ]);
  if (getAddress(timelock) !== getAddress(g.timelock)) fail(`the SignerSet ${set} names the timelock ${timelock}, not ${g.timelock}: check the record`);
  if (getAddress(registry) !== getAddress(g.registry)) fail(`the SignerSet ${set} is bound to ${registry}, not the Registry ${g.registry}: check the record`);
  const owner = (await s.client.readContract({ address: g.registry, abi: READS_ABI, functionName: "feedOwner" })) as Address;
  if (getAddress(owner) !== getAddress(set)) fail(`the Registry ${g.registry}'s feed owner is ${owner}, not the SignerSet ${set}: check the record`);
  let named: Address | null = null;
  try {
    const d = decodeFunctionData({ abi: SIGNER_SET_CALLS, data: call });
    if (typeof d.args[0] === "string") named = getAddress(d.args[0]);
  } catch {
    // refused below by its shape
  }
  const roles = await Promise.all((["PROPOSER_ROLE", "EXECUTOR_ROLE", "CANCELLER_ROLE"] as const).map((r) => s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: r })));
  const [active, role] = named
    ? await Promise.all([
        read<boolean>("isSigner", [named]),
        Promise.all([...roles, zeroHash].map((r) => s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [r, named!] }))).then((x) => x.some(Boolean)),
      ])
    : [false, false];
  console.log(`  the SignerSet ${set}: ${activeCount} active signer${activeCount === 1n ? "" : "s"}, threshold ${threshold}; guardian ${guardian}; sentinel ${sentinel}`);
  if (named) console.log(`  ${named}: ${active ? "an active signer" : "not an active signer"}${role ? ", holds a timelock role" : ""}`);
  const same = (a: Address, b: Address | null) => !!b && getAddress(a) === getAddress(b);
  const why = signerSetProblem(call, { activeCount, threshold, guardian, sentinel, safe: g.safe, timelock: g.timelock, isSigner: (a) => same(a, named) && active, timelockRole: (a) => same(a, named) && role });
  if (why && !executing) fail(`${why}: nothing was signed`);
  if (why) console.log(`  note: ${why} (the timelock runs what was scheduled; the SignerSet's own checks decide)`);
  const reverts = await wouldRevert({ to: set, data: call }, g.timelock);
  if (reverts) fail(`the SignerSet refuses it as the timelock's send now (${reverts}): nothing was ${executing ? "sent" : "signed"}`);
}

/**
 * The Safe must hold PROPOSER on this timelock, and EXECUTOR must be open (address(0), Deploy.s.sol's §2 step 3 role
 * set) or, on an older deployment, held by the Safe.
 */
async function checkRoles() {
  const [proposer, executor] = await Promise.all([
    s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "PROPOSER_ROLE" }),
    s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "EXECUTOR_ROLE" }),
  ]);
  const has = (role: Hex, who: Address) => s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [role, who] });
  if (!(await has(proposer, g.safe))) fail(`the Safe ${g.safe} is not PROPOSER on the timelock ${g.timelock}`);
  openExecutor = await has(executor, zeroAddress);
  if (!openExecutor && !(await has(executor, g.safe))) fail(`neither anyone (address(0)) nor the Safe ${g.safe} is EXECUTOR on the timelock ${g.timelock}`);
  console.log(openExecutor ? "executor: open (anyone executes a ready operation; no Safe signature for executions)" : "executor: the Safe (each execution is a Safe transaction)");
}

function setupOps(o: Operations): TimelockOp[] {
  if (getAddress(o.timelock) !== getAddress(g.timelock)) fail("operations.json names another timelock than core.json / the record");
  if (getAddress(o.setupBatch.target) !== getAddress(g.registry)) fail("operations.json targets another Registry");
  return [
    { label: "setup batch", id: o.setupBatch.id, salt: o.setupBatch.salt, target: o.setupBatch.target, payloads: o.setupBatch.payloads, batch: true },
    ...o.feeds.map((f) => ({ label: `setFeed ${f.symbol}`, id: f.id, salt: f.salt, target: g.registry, payloads: [f.payload], batch: false })),
  ];
}

function callArg(): Hex {
  const call = opts.call as Hex | undefined;
  if (!call || !/^0x[0-9a-fA-F]{8,}$/.test(call)) fail("--call <hex>: the Registry calldata, e.g. cast calldata 'unpause(uint8,bytes32)' 2 <market>");
  return call;
}

/**
 * VF3-2: op sends no BurnVault call; each has a checked `safe.ts batch` shape (lib/batch.ts opRefusal). On Elysium a
 * SignerSet call is one of its five timelock calls, checked against the set before anything is signed or sent.
 */
async function refuseUnchecked(call: Hex, hint = "", executing = false) {
  const t = opTarget();
  if (t.name === "SignerSet") return checkSignerSetCall(call, executing);
  const why = opRefusal(t.name === "BurnVault" ? "BurnVault" : "Registry", call, { relayed: isElysium(chainId) });
  if (why) fail(`${why}${hint}`);
}

/** --salt, or the salt in --salt-file (never both). */
async function saltArg(): Promise<{ salt: Hex; file?: string } | undefined> {
  if (opts.salt !== undefined && opts["salt-file"] !== undefined) fail("give --salt or --salt-file, not both");
  if (opts["salt-file"] !== undefined) {
    try {
      return { salt: await readSaltFile(opts["salt-file"]), file: opts["salt-file"] };
    } catch (err) {
      fail((err as Error).message);
    }
  }
  if (opts.salt === undefined) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(opts.salt)) fail("--salt takes 32 bytes of hex");
  return { salt: opts.salt as Hex };
}

/** A salt file is named after its operation's id: one that names another operation is the wrong file for this call. */
function checkSaltFile(file: string | undefined, id: Hex) {
  const base = file?.split("/").pop()?.replace(/\.txt$/, "");
  if (base && /^0x[0-9a-fA-F]{64}$/.test(base) && base.toLowerCase() !== id.toLowerCase()) {
    fail(`${file} is the salt of operation ${base}, but this call under that salt is operation ${id}: check --call`);
  }
}

/**
 * --to: the Registry (the default), the BurnVault or, on Elysium, the SignerSet, by name; the address comes from the
 * record or core.json.
 */
function opTarget(): { name: "Registry" | "BurnVault" | "SignerSet"; address: Address } {
  const to = opts.to ?? "registry";
  if (to === "registry") return { name: "Registry", address: g.registry };
  if (to === "burnVault") return g.burnVault ? { name: "BurnVault", address: g.burnVault } : fail("no BurnVault in core.json");
  if (to === "signerSet") return isElysium(chainId) && g.signerSet ? { name: "SignerSet", address: g.signerSet } : fail(`--to signerSet: chain ${chainId} has no SignerSet (Elysium's 99901 and 99801 do)`);
  fail(`--to is registry, burnVault or signerSet, not ${JSON.stringify(to)}`);
}

function singleOp(call: Hex, salt: Hex): TimelockOp {
  const t = opTarget();
  return { label: `${t.name} call ${call.slice(0, 10)}`, id: zeroHash, salt, target: t.address, payloads: [call], batch: false };
}

/**
 * `op schedule`: under a fresh salt unless --salt is given. An id the timelock already executed is never scheduled
 * again (OpenZeppelin refuses it), so the same call needs a new salt each time; a done id fails here, never "succeeds".
 */
async function scheduleOne() {
  const call = callArg();
  // VF2-3, VF3-2: every BurnVault call is checked by its `safe.ts batch` shape, never sent through op; a SignerSet call
  // against the set
  await refuseUnchecked(call);
  const said = inWords(opTarget().address, call) ?? fail(`--call ${call.slice(0, 10)}… is not a ${opTarget().name} function: nothing was signed`);
  console.log(`  the call: ${said}`);
  const given = await saltArg();
  const [op] = await withIds([singleOp(call, given?.salt ?? freshSalt(call))]);
  checkSaltFile(given?.file, op!.id);
  const { state } = await stateOf(op!.id);
  if (state === "done") fail(`${op!.label} under salt ${op!.salt} was already executed: schedule it again with a fresh salt (omit --salt)`);
  // written before the Ledger is asked, so a run that stops after the Safe transaction still leaves the salt behind
  const file = await writeSaltFile(chainId, op!.id, op!.salt);
  console.log(`  salt ${op!.salt}`);
  console.log(`  salt file ${file}`);
  if (state !== "unset") {
    console.log(`  ${op!.label}: already scheduled (${state}) under that salt`);
  } else {
    await scheduleAll([op!], false);
  }
  console.log(`  after the delay: safe.ts op execute --chain ${chainId} --call ${call} --salt-file ${file}${opts.to ? ` --to ${opts.to}` : ""}`);
}

/** `op execute`: the salt is required, and the operation must be scheduled and not yet executed. */
async function executeOne() {
  const call = callArg();
  await refuseUnchecked(call, " (an operation op scheduled on the BurnVault earlier is stopped with `safe.ts cancel --id <id>`)", true);
  const said = inWords(opTarget().address, call) ?? fail(`--call ${call.slice(0, 10)}… is not a ${opTarget().name} function: nothing was sent`);
  console.log(`  the call: ${said}`);
  const given = (await saltArg()) ?? fail(`op execute needs --salt-file: the file op schedule wrote (${saltFilePath(chainId, "<op id>" as Hex)})`);
  const salt = given.salt;
  const [op] = await withIds([singleOp(call, salt)]);
  checkSaltFile(given.file, op!.id);
  const { state } = await stateOf(op!.id);
  if (state === "done") fail(`${op!.label} under salt ${salt} was already executed; nothing was sent`);
  if (state === "unset") fail(`${op!.label} under salt ${salt} is not scheduled: run op schedule first`);
  await executeAll([op!]);
}

/** Each op's id, recomputed by the timelock itself: a mismatch with operations.json stops before anything is signed. */
async function withIds(ops: TimelockOp[]): Promise<TimelockOp[]> {
  const out: TimelockOp[] = [];
  for (const op of ops) {
    const id = op.batch
      ? await s.client.readContract({
          address: g.timelock,
          abi: TIMELOCK_ABI,
          functionName: "hashOperationBatch",
          args: [op.payloads.map(() => op.target), op.payloads.map(() => 0n), [...op.payloads], zeroHash, op.salt],
        })
      : await s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "hashOperation", args: [op.target, 0n, op.payloads[0]!, zeroHash, op.salt] });
    if (op.id !== zeroHash && id.toLowerCase() !== op.id.toLowerCase()) fail(`${op.label}: the timelock hashes it to ${id}, operations.json says ${op.id}`);
    out.push({ ...op, id });
  }
  return out;
}

/** "expired": ready longer than SagittaTimelock's GRACE, so it can no longer run; only a cancel clears it. */
type State = "unset" | "pending" | "ready" | "expired" | "done";

async function stateOf(id: Hex): Promise<{ state: State; at: bigint }> {
  const at = await s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "getTimestamp", args: [id] });
  if (at === 0n) return { state: "unset", at };
  if (at === 1n) return { state: "done", at };
  const now = (await s.client.getBlock()).timestamp;
  if (at > now) return { state: "pending", at };
  // a timelock without the ready window (an older deployment) reverts here: its operations never expire
  const expired = await s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "isOperationExpired", args: [id] }).catch(() => false);
  return { state: expired ? "expired" : "ready", at };
}

async function status(raw: TimelockOp[]) {
  for (const op of await withIds(raw)) {
    const { state, at } = await stateOf(op.id);
    console.log(`  ${op.label.padEnd(18)} ${state.padEnd(8)} ${state === "pending" ? `ready at ${new Date(Number(at) * 1000).toISOString()}` : ""} ${op.id}`);
  }
}

function scheduleCall(op: TimelockOp, delay: bigint): Call {
  const data = op.batch
    ? encodeFunctionData({
        abi: TIMELOCK_ABI,
        functionName: "scheduleBatch",
        args: [op.payloads.map(() => op.target), op.payloads.map(() => 0n), [...op.payloads], zeroHash, op.salt, delay],
      })
    : encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "schedule", args: [op.target, 0n, op.payloads[0]!, zeroHash, op.salt, delay] });
  return { to: g.timelock, data };
}

function executeCall(op: TimelockOp): Call {
  const data = op.batch
    ? encodeFunctionData({
        abi: TIMELOCK_ABI,
        functionName: "executeBatch",
        args: [op.payloads.map(() => op.target), op.payloads.map(() => 0n), [...op.payloads], zeroHash, op.salt],
      })
    : encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "execute", args: [op.target, 0n, op.payloads[0]!, zeroHash, op.salt] });
  return { to: g.timelock, data };
}

/**
 * Why `c` sent from `from` (the Safe by default) would revert (eth_call, nothing sent), or null when it would succeed.
 * The timelock bubbles the Registry's own error, so the data is that error (`cast decode-error <data>` names it).
 */
async function wouldRevert(c: Call, from: Address = g.safe, overrides: readonly StorageOverride[] = []): Promise<string | null> {
  try {
    const byAddress = new Map<Address, { slot: Hex; value: Hex }[]>();
    for (const o of overrides) byAddress.set(getAddress(o.address), [...(byAddress.get(getAddress(o.address)) ?? []), { slot: o.slot, value: o.value }]);
    const stateOverride = [...byAddress].map(([address, stateDiff]) => ({ address, stateDiff }));
    await s.client.call({ account: from, to: c.to, data: c.data, ...(stateOverride.length ? { stateOverride } : {}) });
    return null;
  } catch (err) {
    if (!(err instanceof BaseError)) return String(err);
    const raw = err.walk((x) => typeof (x as { data?: unknown }).data === "string") as { data?: Hex } | null;
    const data = raw?.data && /^0x[0-9a-fA-F]*$/.test(raw.data) ? raw.data : undefined;
    return data && data.length > 2 ? `error data ${data.length > 74 ? `${data.slice(0, 74)}…` : data}` : err.shortMessage;
  }
}

async function scheduleAll(raw: TimelockOp[], setup: boolean) {
  const ops = await withIds(raw);
  const delay = await s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "getMinDelay" });
  const todo: TimelockOp[] = [];
  for (const op of ops) {
    const { state } = await stateOf(op.id);
    if (state === "unset") todo.push(op);
    else console.log(`  ${op.label}: already ${state === "done" ? "executed" : "scheduled"}`);
  }
  if (todo.length === 0) return console.log("nothing to schedule");
  const calls = todo.map((op) => scheduleCall(op, delay));
  // every operation in words before the Ledger is asked (the setup batch call by call below)
  for (const op of todo) {
    if (op.batch && op.label === "setup batch") continue;
    for (const p of op.payloads) console.log(`  ${op.label}: ${inWords(op.target, p) ?? fail(`${op.label}: a payload that is not a Registry function (${p.slice(0, 10)}…); nothing was signed`)}`);
  }
  const batch = todo.find((op) => op.batch && op.label === "setup batch");
  if (setup && batch) {
    console.log(`  the setup batch, ${batch.payloads.length} calls to the Registry ${g.registry}:`);
    describeSetup(batch.payloads, { factory: g.factory, v4Factory: g.v4Factory }).forEach((l, i) => console.log(`    ${String(i + 1).padStart(2)}. ${l}`));
  }
  for (let i = 0; i < calls.length; i++) {
    const why = await wouldRevert(calls[i]!);
    if (why) fail(`${todo[i]!.label}: scheduling it would revert from the Safe (${why}); nothing was signed`);
  }
  const label = `schedule ${todo.length === 1 ? todo[0]!.label : `${todo.length} operations`}`;
  await propose(label, calls);
  for (const op of todo) {
    const { state, at } = await stateOf(op.id);
    if (state !== "pending" && state !== "ready") fail(`${op.label}: not scheduled after the Safe transaction`);
    console.log(`  ${op.label}: scheduled, ready at ${new Date(Number(at) * 1000).toISOString()} (delay ${delay} s)`);
  }
}

/**
 * Each ready operation as its own transaction: sent straight to the timelock by the submitter when the executor is
 * open (no signature), else as a Safe transaction. Each timelock call is simulated first, from whoever will send it:
 * one that would revert (a setFeed whose feed no longer passes §7.4, say) is skipped with its reason, as
 * Deploy.s.sol's execute() skips it, and the rest go on. Skipped operations stay ready on the timelock.
 */
async function executeAll(raw: TimelockOp[]) {
  let waiting = 0;
  for (const op of await withIds(raw)) {
    const { state, at } = await stateOf(op.id);
    if (state === "done") {
      console.log(`  ${op.label}: already executed`);
      continue;
    }
    if (state === "expired") {
      console.log(`  ${op.label}: expired (ready longer than the timelock's grace period): it can no longer run; cancel it with safe.ts cancel --id ${op.id}, and schedule it again if it is still wanted`);
      skipped.push(op.label);
      continue;
    }
    if (state !== "ready") {
      waiting++;
      console.log(`  ${op.label}: ${state}${state === "pending" ? `, ready at ${new Date(Number(at) * 1000).toISOString()}` : ""}`);
      continue;
    }
    const c = executeCall(op);
    const from = openExecutor ? (await submitter()).address : g.safe;
    const why = await wouldRevert(c, from);
    if (why) {
      console.log(`  ${op.label}: skipped, it would revert (${why}); nothing ${openExecutor ? "sent" : "signed"}`);
      skipped.push(op.label);
      continue;
    }
    if (openExecutor) await direct(`execute ${op.label}`, c);
    else await viaSafe(`execute ${op.label}`, c.to, c.data, Operation.Call);
    if ((await stateOf(op.id)).state !== "done") fail(`${op.label}: not done after the Safe transaction`);
  }
  if (waiting) fail(`${waiting} operation(s) not ready yet: run execute again once the delay has passed${skipped.length ? `; also skipped ${skipped.join(", ")}` : ""}`);
}

// ───────────────────────────── a listing batch file ─────────────────────────────

/** The live reads lib/batch.ts checks a batch with. */
function batchReads(): BatchReads {
  // a read with the house token's ABI (lib/house.ts HOUSE_ABI: the locker, StateView, the oracle and the price source);
  // a local, since this file's commands run before its later consts
  const houseRead = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
    s.client.readContract({ address, abi: HOUSE_ABI, functionName, args } as never) as Promise<T>;
  const read = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
    s.client.readContract({ address, abi: READS_ABI, functionName, args } as never) as Promise<T>;
  const tryRead = async <T>(address: Address, functionName: string, args: readonly unknown[] = []): Promise<T | null> => {
    try {
      return await read<T>(address, functionName, args);
    } catch {
      return null;
    }
  };
  // Montra's hook and the PoolManager's extsload (@sagitta/sdk MONTRA_HOOK_ABI), for Elysium's BurnVault shapes
  const montraRead = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
    s.client.readContract({ address, abi: MONTRA_HOOK_ABI, functionName, args } as never) as Promise<T>;
  const tryMontra = async <T>(address: Address, functionName: string, args: readonly unknown[] = []): Promise<T | null> => {
    try {
      return await montraRead<T>(address, functionName, args);
    } catch {
      return null;
    }
  };
  let build: Promise<string | null> | undefined;
  return {
    minDelay: () => s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "getMinDelay" }),
    async opState(op) {
      const id = op.batch
        ? await s.client.readContract({
            address: g.timelock,
            abi: TIMELOCK_ABI,
            functionName: "hashOperationBatch",
            args: [op.payloads.map(() => op.target), op.payloads.map(() => 0n), [...op.payloads], zeroHash, op.salt],
          })
        : await s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "hashOperation", args: [op.target, 0n, op.payloads[0]!, zeroHash, op.salt] });
      return { id, state: (await stateOf(id)).state };
    },
    // Elysium: what feed identity reads of a feed (its code, owner, source, decimals and description) and the SignerSet's
    // predictFeed for the listed entry its source names
    async relayedFeed(feed) {
      const code = await s.client.getCode({ address: feed });
      const source = await tryRead<Hex>(feed, "source");
      const entry = source ? entryOfSource(source) : null;
      const signerSet = g.signerSet;
      const decimals = await tryRead<number>(feed, "decimals").then((d) => (d === null ? null : Number(d)));
      const description = await tryRead<string>(feed, "description");
      // a listed entry's own values; for a source no entry has (a memecoin's pool feed), the feed's own
      const want = entry ? ([entry.source, entry.decimals, entry.description] as const) : source && decimals !== null && description !== null ? ([source, decimals, description] as const) : null;
      return {
        code: !!code && code !== "0x",
        owner: await tryRead<Address>(feed, "owner"),
        source,
        decimals,
        description,
        predicted: want && signerSet ? await tryRead<Address>(signerSet, "predictFeed", [...want]) : null,
      };
    },
    // Elysium: the feed listPoolFeed listed for a pool source (0 for none)
    poolFeedOf: (source) => read<Hex>(g.registry, "poolFeedOf", [source]),
    async registryFeed(id) {
      const f = await read<{ proxy: Address; listable: boolean; feedClass: number; symbol: Hex }>(g.registry, "feed", [id]);
      return { proxy: getAddress(f.proxy), listable: f.listable, feedClass: Number(f.feedClass), symbol: f.symbol };
    },
    feedOwner: async () => getAddress(await read<Address>(g.registry, "feedOwner")),
    coinBlocked: (token) => read<boolean>(g.registry, "coinBlocked", [token]),
    async proxy(proxy) {
      const code = await s.client.getCode({ address: proxy });
      const aggregator = await tryRead<Address>(proxy, "aggregator");
      const aggCode = aggregator ? await s.client.getCode({ address: aggregator }) : undefined;
      return {
        codeHash: code && code !== "0x" ? keccak256(code) : null,
        owner: await tryRead<Address>(proxy, "owner"),
        aggregator,
        description: await tryRead<string>(proxy, "description"),
        decimals: await tryRead<number>(proxy, "decimals"),
        aggregatorEmbedsProxy: aggCode && aggCode !== "0x" ? codeContainsAddress(aggCode, proxy) : null,
      };
    },
    async stock(token) {
      const uid = await tryRead<Hex>(token, "uid");
      return { symbol: await tryRead<string>(token, "symbol"), factoryAddress: uid ? await tryRead<Address>(INFRA_STOCK_FACTORY, "tokenAddress", [uid]) : null };
    },
    asTimelock: (target, data, overrides) => wouldRevert({ to: target, data }, g.timelock, overrides),
    async registryState() {
      const [count, fee] = await Promise.all([read<number>(g.registry, "versionCount"), read<bigint>(g.registry, "proofFee")]);
      const v1 = await tryRead<{ marketImpl: Address }>(g.registry, "version", [1]);
      return { versionCount: Number(count), proofFee: fee, marketImpl1: v1 ? getAddress(v1.marketImpl) : null };
    },
    versionOf: async (f) => Number(await read<number>(g.registry, "versionOfFactory", [f])),
    async factory(f): Promise<FactoryInfo | null> {
      try {
        const [version, registry, marketImpl, sideImpl, seedWei] = await Promise.all([
          read<number>(f, "version"),
          read<Address>(f, "registry"),
          read<Address>(f, "marketImpl"),
          read<Address>(f, "sideImpl"),
          read<bigint>(f, "seedWei"),
        ]);
        return { version: Number(version), registry, roots: await tryRead<Address>(f, "roots"), marketImpl, sideImpl, sideImplFactory: await tryRead<Address>(sideImpl, "factory"), seedWei };
      } catch {
        return null;
      }
    },
    rootsPoolManager: (roots) => tryRead<Address>(roots, "poolManager"),
    async v3Pool(pool) {
      const [token0, token1, fee] = await Promise.all([tryRead<Address>(pool, "token0"), tryRead<Address>(pool, "token1"), tryRead<number>(pool, "fee")]);
      return token0 && token1 && fee !== null ? { token0: getAddress(token0), token1: getAddress(token1), fee: Number(fee) } : null;
    },
    v3GetPool: async (a, b, fee) => getAddress(await read<Address>(UNISWAP.v3.factory as Address, "getPool", [a, b, fee])),
    async route(coin, quote) {
      const [bound, pin] = await Promise.all([read<Address>(g.registry, "coinPoolFor", [coin, quote]), read<Address>(g.registry, "pinnedPoolFor", [coin, quote])]);
      return { bound: getAddress(bound), pin: getAddress(pin) };
    },
    async quoteDepth(pool, quote) {
      const [slot0, liquidity, token0, balance] = await Promise.all([
        tryRead<readonly [bigint]>(pool, "slot0"),
        tryRead<bigint>(pool, "liquidity"),
        tryRead<Address>(pool, "token0"),
        tryRead<bigint>(quote, "balanceOf", [pool]),
      ]);
      if (!slot0 || liquidity === null || !token0) return null;
      return v3QuoteDepth({ sqrtPriceX96: slot0[0], liquidity, quoteIsToken0: getAddress(token0) === getAddress(quote), balance });
    },
    quoteListable: (token) => read<boolean>(g.registry, "quoteListable", [token]),
    async token(token) {
      const code = await s.client.getCode({ address: token });
      return { hasCode: !!code && code !== "0x", symbol: await tryRead<string>(token, "symbol"), decimals: await tryRead<number>(token, "decimals") };
    },
    async burnVault() {
      const bv = g.burnVault ?? fail("no BurnVault in core.json");
      const [token, priceSource, burner, maxSpend, ceiling, gridFee] = await Promise.all([
        read<Address>(bv, "token"),
        read<Address>(bv, "priceSource"),
        read<Address>(bv, "burner"),
        read<bigint>(bv, "maxSpend"),
        read<bigint>(bv, "maxSpendCeiling"),
        read<bigint>(bv, "gridFee"),
      ]);
      return { token, priceSource, burner, maxSpend, ceiling, gridFee };
    },
    async canonicalV4(coin) {
      const f = g.v4Factory ?? fail("no V4MarketFactory in core.json");
      try {
        const [key, designated] = await read<readonly [PoolKey, boolean]>(f, "canonicalV4", [coin]);
        return { key, designated };
      } catch (err) {
        const reverted = err instanceof BaseError ? (err.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null) : null;
        const d = reverted?.data;
        return { error: d ? `${d.errorName}(${(d.args ?? []).map(String).join(", ")})` : err instanceof BaseError ? err.shortMessage : String(err) };
      }
    },
    oracleOf: (id) => read<Address>(g.stateRoots ?? fail("no V4StateRoots in core.json"), "oracleOf", [id]),
    // once per run: core.json's BurnVault and V4StateRoots against contracts/out, immutables masked
    build: () =>
      (build ??= buildMismatch(buildProbes(g), {
        code: (address) => s.client.getCode({ address }),
        async artifact(contract) {
          try {
            return (await Bun.file(`${CONTRACTS}out/${contract}.sol/${contract}.json`).json()) as RuntimeArtifact;
          } catch {
            return null;
          }
        },
      }, g.switchOnSources)),
    async deployedAs(address, contract, args) {
      try {
        const art = (await Bun.file(`${CONTRACTS}out/${contract}.sol/${contract}.json`).json()) as { bytecode: { object: Hex } };
        const code = await s.client.getCode({ address });
        if (!code || code === "0x") return false;
        const { data } = await s.client.call({ data: concat([art.bytecode.object, args]) });
        return data ? data.toLowerCase() === code.toLowerCase() : null;
      } catch {
        return null;
      }
    },
    async lockedDepth(coin, key, sqrtPriceX96) {
      try {
        const d = await lockedDepth(houseRead, coin, key, sqrtPriceX96);
        return { depthWei: d.depthWei, liquidity: d.liquidity, tokenId: d.tokenId };
      } catch {
        return null;
      }
    },
    // VF2-3: the live price (StateView on 4663; on Elysium the PoolManager's slot0, which has no StateView), the
    // oracle's newest reading and the price source's freshSqrtP
    async sqrtPrices(key, oracle, priceSource) {
      const tryHouse = async <T>(address: Address, functionName: string, args: readonly unknown[] = []): Promise<T | null> => {
        try {
          return await houseRead<T>(address, functionName, args);
        } catch {
          return null;
        }
      };
      let live: bigint | null;
      if (isElysium(chainId)) {
        const w = await tryMontra<Hex>(MONTRA.poolManager as Address, "extsload", [v4Slots(poolId(key)).slot0]);
        const sp = w ? decodeV4Slot0(BigInt(w)).sqrtPriceX96 : 0n;
        live = sp > 0n ? sp : null;
      } else {
        const slot0 = await tryHouse<readonly [bigint, number, number, number]>(UNISWAP.v4.stateView as Address, "getSlot0", [poolId(key)]);
        live = slot0 && slot0[0] > 0n ? slot0[0] : null;
      }
      const newest = await tryHouse<readonly [boolean, number, number, bigint]>(oracle, "newest");
      const fresh = await tryHouse<bigint>(priceSource, "freshSqrtP");
      return { live, newest: newest && newest[0] ? newest[3] : null, fresh: fresh && fresh > 0n ? fresh : null };
    },
    // Elysium's BurnVault shapes (lib/batch.ts): Montra's hook on the house pool, its seed's depth, a burner's skim
    async montraPool(key) {
      const id = poolId(key);
      return { known: await tryMontra<PoolKey>(MONTRA.hook as Address, "poolKey", [id]), quote: await tryMontra<Address>(MONTRA.hook as Address, "quoteOf", [id]) };
    },
    async montraDepth(key, sqrtPriceX96) {
      try {
        const d = await montraDepth(montraRead, MONTRA.poolManager as Address, key, sqrtPriceX96);
        return { depthWei: d.depthWei, inRange: d.inRange, atTop: d.atTop };
      } catch {
        return null;
      }
    },
    burnerSkim: (burner) => tryRead<bigint>(burner, "skimBps"),
  };
}

/**
 * Chainlink's directory for chain 4663 (CHAINLINK.directory), fetched here on the Mac over HTTPS, never through the box,
 * read through a 4 MiB cap and parsed; null when it cannot be read (then only the pinned feeds pass).
 */
async function chainlinkDirectory(): Promise<DirectoryFeed[] | null> {
  // the most it may weigh (about 300 KiB on 2026-11-07); a local, since this file's commands run before its later consts
  const maxBytes = 4 * 1024 * 1024;
  try {
    const res = await fetch(CHAINLINK.directory, { signal: AbortSignal.timeout(30_000), headers: { "user-agent": "sagitta-safe/1.0", accept: "application/json" } });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("larger than 4 MiB");
      }
      parts.push(value);
    }
    const { feeds, problems } = parseChainlinkDirectory(JSON.parse(new TextDecoder().decode(Buffer.concat(parts))));
    console.log(`Chainlink's directory, fetched now from ${CHAINLINK.directory}: ${feeds.length} feeds${problems.length ? ` (${problems.length} malformed entries left out)` : ""}`);
    return feeds;
  } catch (err) {
    console.log(`Chainlink's directory could not be read (${(err as Error).message}): only the pinned feeds (CHAINLINK_FEEDS) can pass`);
    return null;
  }
}

/**
 * `batch --file` (schedule) and `batch-execute --file` (execute): lib/batch.ts's checks on every call, a line each in
 * words, then one Safe transaction for the schedules, or one direct execution per operation once ready.
 */
/**
 * The recorded $SAGITTA token a mainnet setToken must name: the committed sagitta.json's (lib/batch.ts's default), and on
 * an anvil fork alone the outputs directory's sagitta.json, which sagitta-switch-on.ts writes for the rehearsal's
 * stand-in coin. A live chain never reads the outputs directory's.
 */
async function forkHouseToken(): Promise<{ houseToken?: Address | null }> {
  if (!s.anvil) return {};
  const f = Bun.file(`${outputDir(chainId)}/sagitta.json`);
  if (!(await f.exists())) return {};
  const token = ((await f.json()) as { token?: unknown }).token;
  return typeof token === "string" && /^0x[0-9a-fA-F]{40}$/.test(token) ? { houseToken: getAddress(token) } : {};
}

async function batchFile(mode: "schedule" | "execute") {
  const file = opts.file ?? fail(`${mode === "schedule" ? "batch" : "batch-execute"} needs --file <safe.json> (infra/box/deploy.sh listings pull fetches the box's)`);
  let doc: unknown;
  try {
    doc = JSON.parse(await Bun.file(file).text());
  } catch (err) {
    fail(`${file}: not a readable JSON file (${(err as Error).message})`);
  }
  let calls: CheckedCall[];
  try {
    calls = await checkBatch(
      doc,
      {
        chainId,
        timelock: g.timelock,
        registry: g.registry,
        mode,
        // Elysium's feeds are relayed: checked by feed identity against the record's SignerSet, never Chainlink's directory
        directory: isElysium(chainId) ? null : await chainlinkDirectory(),
        ...(isElysium(chainId) ? { relayed: { signerSet: g.signerSet ?? fail("the record names no SignerSet") } } : {}),
        nowMs: Date.now(),
        ...(g.burnVault ? { burnVault: g.burnVault } : {}),
        ...(g.v4Factory && g.stateRoots ? { v4Factory: g.v4Factory, stateRoots: g.stateRoots } : {}),
        // Elysium: V4StateRoots without a V4MarketFactory, for the BurnVault's shapes on the house pool
        ...(isElysium(chainId) && g.stateRoots ? { stateRoots: g.stateRoots } : {}),
        ...(await forkHouseToken()),
      },
      batchReads(),
    );
  } catch (err) {
    if (err instanceof BatchRefused) fail(`${file}: ${err.message}; nothing was ${mode === "schedule" ? "signed" : "sent"}`);
    throw err;
  }
  console.log(`${file}: ${calls.length} operation(s), every check passed:`);
  calls.forEach((c, i) => console.log(`  ${i + 1}. ${c.line}`));
  if (mode === "schedule") {
    for (const [i, c] of calls.entries()) {
      const why = await wouldRevert(c);
      if (why) fail(`transaction ${i}: scheduling it would revert from the Safe (${why}); nothing was signed`);
    }
    const label = `schedule a governance batch (${calls.length} operation${calls.length === 1 ? "" : "s"})`;
    await propose(label, calls);
    const delay = await s.client.readContract({ address: g.timelock, abi: TIMELOCK_ABI, functionName: "getMinDelay" });
    console.log(`  scheduled; after ${delay} s: safe.ts batch-execute --chain ${chainId} --file ${file} (or the box's keeper, for its own batches)`);
    return;
  }
  const ops: TimelockOp[] = calls.map((c) => ({ label: c.line.split(":")[0]!, id: c.id, salt: c.salt, target: c.target, payloads: c.payloads, batch: c.batch }));
  await executeAll(ops);
  for (const c of calls.filter((x) => x.feedId)) {
    const label = c.line.split(":")[0];
    // Elysium: the API box's listings-execute lists the market of a batch it wrote once its setFeed is done, whoever ran
    // it; chain 4663's runbook keeps its own procedure
    if (isElysium(chainId)) {
      console.log(`  ${label} is listable: the API box's listings-execute lists its first market at its next run, as for every batch it wrote, once its listings send (their dry run off); or list one by hand with createFeedMarket(${c.feedId}, upSalt, downSalt) and the factory's seedWei, salts starting with the sender's address`);
    } else {
      console.log(`  ${label} is listable: list its first market with createFeedMarket(${c.feedId}, upSalt, downSalt) and the factory's seedWei, salts starting with the sender's address (docs/runbooks/mainnet.md, section 6.5)`);
    }
  }
}

/** `cancel --id`: one Safe transaction cancelling a pending or ready operation. */
async function cancelOne() {
  const id = opts.id;
  if (!id || !/^0x[0-9a-fA-F]{64}$/.test(id)) fail("cancel needs --id <bytes32>: the operation id (safe.ts status, or the box's alert)");
  const { state } = await stateOf(id as Hex);
  if (state === "unset" || state === "done") fail(`operation ${id} is ${state === "done" ? "already executed" : "not scheduled"}; nothing to cancel`);
  await propose(`cancel operation ${id.slice(0, 10)}`, [{ to: g.timelock, data: encodeFunctionData({ abi: READS_ABI, functionName: "cancel", args: [id as Hex] }) }]);
  if ((await stateOf(id as Hex)).state !== "unset") fail(`operation ${id} is still on the timelock after the ${proposerEoa ? "proposer's transaction" : "Safe transaction"}`);
  console.log(`  cancelled operation ${id}`);
}

// ───────────────────────────── the make-whole refunds ─────────────────────────────

/** The refunds already made whole from this machine: "<market>:<ticket>" → the Safe transaction that paid it. */
function paidLedgerPath(): string {
  return `${outputDir(chainId)}/make-whole-paid.json`;
}

async function makeWhole() {
  const file = opts.file ?? fail("make-whole needs --file <forfeits.json>: the file boxcli lost-report wrote on the API box");
  let raw: unknown;
  try {
    raw = await Bun.file(file).json();
  } catch (err) {
    fail(`${file}: ${(err as Error).message}`);
  }
  const ledgerFile = Bun.file(paidLedgerPath());
  const ledger: Record<string, string> = (await ledgerFile.exists()) ? ((await ledgerFile.json()) as Record<string, string>) : {};
  const reads: MakeWholeReads = {
    async receipt(tx) {
      try {
        const r = await s.client.getTransactionReceipt({ hash: tx });
        return { status: r.status, logs: r.logs.map((l) => ({ address: l.address, topics: l.topics as Hex[], data: l.data })) };
      } catch {
        return null;
      }
    },
    isMarket: (m) => s.client.readContract({ address: g.registry, abi: registryAbi, functionName: "isMarket", args: [m] }) as Promise<boolean>,
    kind: async (m) => Number(((await s.client.readContract({ address: m, abi: marketAbi, functionName: "config" })) as { kind: number }).kind),
  };
  let checked: Awaited<ReturnType<typeof checkRefunds>>;
  try {
    checked = await checkRefunds(raw, { chainId, treasury: g.safe, paid: new Set(Object.keys(ledger)), reads });
  } catch (err) {
    fail(`${(err as Error).message}; nothing was signed`);
  }
  console.log(`\nMake-whole: ${checked.transfers.length} refund(s), ${formatEther(checked.total)} ETH in all, from the Safe ${g.safe}, each read again from the chain:`);
  checked.lines.forEach((l, i) => console.log(`  ${String(i + 1).padStart(2)}. ${l}`));
  const balance = await s.client.getBalance({ address: g.safe });
  if (balance < checked.total) fail(`the Safe holds ${formatEther(balance)} ETH, less than the ${formatEther(checked.total)} ETH to refund; nothing was signed`);
  await viaSafe(`make-whole ${checked.transfers.length} refund(s)`, MULTI_SEND, encodeTransfers(checked.transfers), Operation.DelegateCall);
  const tx = lastSafeTx ?? "";
  for (const k of checked.keys) ledger[k] = tx;
  await Bun.write(paidLedgerPath(), `${JSON.stringify(ledger, null, 2)}\n`);
  console.log(`  recorded in ${paidLedgerPath()}`);
  console.log(`  on the API box: boxcli make-whole paid --file <the forfeits file's path there> --tx ${tx}`);
}

// ───────────────────────────── one direct execution (open executor) ─────────────────────────────

/** A timelock execution sent by the submitter itself: the executor is open, so no Safe and no Ledger are involved. */
async function direct(label: string, c: Call) {
  const from = await submitter();
  const w = wallet(s, from);
  const hash = await w.sendTransaction({ account: from, chain: w.chain, to: c.to, data: c.data });
  const receipt = await s.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") fail(`${label}: the transaction ${hash} reverted`);
  console.log(`\nExecuted (open executor, sent by ${from.address}): ${label}\n  transaction ${hash}`);
  const gas = new GasLog();
  gas.add(`Execute ${label}`, receipt);
  await gas.save(`${outputDir(chainId)}/gas.jsonl`);
}

// ───────────────────────────── the proposer: the Safe, or staging's proposer on the testnet ─────────────────────────────

/**
 * Sends the proposer's calls (a schedule, a batch's schedules, a cancel): as one Safe transaction (MultiSendCallOnly for
 * several) wherever the record's proposer is the Safe, and on Elysium's testnet, which has no Safe 1.4.1, from
 * staging's proposer itself (StagingDeploy's ELYSIUM_STAGING_PROPOSER, an account), one transaction per call, after the
 * same checks. The Safe flow itself is rehearsed on a mainnet fork (docs/decisions.md, "Staging").
 */
async function propose(label: string, calls: readonly Call[]) {
  if (proposerEoa) {
    const from = await stagingProposer();
    for (const [i, c] of calls.entries()) {
      const w = wallet(s, from);
      const hash = await w.sendTransaction({ account: from, chain: w.chain, to: c.to, data: c.data });
      const receipt = await s.client.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") fail(`${label}: the proposer's transaction ${hash} reverted`);
      console.log(`\nSent by staging's proposer ${from.address}: ${label}${calls.length > 1 ? ` (${i + 1} of ${calls.length})` : ""}\n  transaction ${hash}`);
      const gas = new GasLog();
      gas.add(`Proposer ${label}`, receipt);
      await gas.save(`${outputDir(chainId)}/gas.jsonl`);
    }
    return;
  }
  if (calls.length === 1) await viaSafe(label, calls[0]!.to, calls[0]!.data, Operation.Call);
  else await viaSafe(label, MULTI_SEND, encodeMultiSend(calls), Operation.DelegateCall);
}

/**
 * Staging's proposer on the testnet: the Foundry keystore account ELYSIUM_STAGING_PROPOSER_ACCOUNT (lib/keys.ts, which
 * asks for its password), or with --signer fork on an anvil node anvil's development account SAFE_FORK_SIGNER_INDEX
 * (default 1). It must be the record's proposer.
 */
async function stagingProposer(): Promise<Account> {
  let a: Account;
  if (opts.signer === "fork") {
    if (!s.anvil) fail("--signer fork signs with anvil's development mnemonic: anvil nodes only");
    a = anvilAccount(s, Number(process.env.SAFE_FORK_SIGNER_INDEX ?? 1));
  } else {
    const name = process.env.ELYSIUM_STAGING_PROPOSER_ACCOUNT?.trim();
    if (!name) fail("set ELYSIUM_STAGING_PROPOSER_ACCOUNT to the Foundry keystore account of staging's proposer (StagingDeploy's ELYSIUM_STAGING_PROPOSER)");
    // a testnet-only key: never one of mainnet's identities (lib/keys.ts MAINNET_IDENTITIES, which env.sh loads)
    a = refuseMainnet(await keystoreAccount(name), `ELYSIUM_STAGING_PROPOSER_ACCOUNT ${name}`);
  }
  if (getAddress(a.address) !== getAddress(g.safe)) fail(`the proposer account is ${a.address}, not the record's proposer ${g.safe}`);
  return a;
}

// ───────────────────────────── one Safe transaction ─────────────────────────────

async function signer(): Promise<{ signer: Signer; owner: Address }> {
  // Elysium's variables carry its prefix: a Robinhood Chain name never stands in for them
  const ownerVar = isElysium(chainId) ? "ELYSIUM_LEDGER_ADDRESS" : "LEDGER_RH_ADDRESS";
  const owner = process.env[ownerVar];
  if (!owner || !/^0x[0-9a-fA-F]{40}$/.test(owner)) fail(`${ownerVar} is not set to an address`);
  const hdPath = (isElysium(chainId) ? process.env.ELYSIUM_OWNER_HD_PATH : process.env.OWNER_HD_PATH) || undefined;
  if (opts.signer === "ledger") return { signer: { kind: "ledger", hdPath }, owner: getAddress(owner) };
  if (opts.signer !== "fork") fail("--signer is ledger or fork");
  if (!s.anvil) fail("--signer fork signs with anvil's development mnemonic: anvil forks only");
  return { signer: { kind: "fork", mnemonic: ANVIL_MNEMONIC, index: Number(process.env.SAFE_FORK_SIGNER_INDEX ?? 1) }, owner: getAddress(owner) };
}

/**
 * Who pays for the Safe transaction, and for the executions an open executor lets anyone send: the staging deployer on
 * 46630; on Elysium's testnet, 99801, staging's deployer too (ELYSIUM_STAGING_DEPLOYER_ACCOUNT, which env.sh loads: a
 * testnet-only key, refused when it is one of mainnet's identities; ELYSIUM_SAFE_SUBMITTER_ACCOUNT, mainnet's, is never
 * read there); SAFE_SUBMITTER_ACCOUNT on 4663 and ELYSIUM_SAFE_SUBMITTER_ACCOUNT on 99901; anvil 0 on a fork with none set.
 */
async function submitter(): Promise<Account> {
  if (submitterCache) return submitterCache;
  if (chainId === STAGING_CHAIN_ID) return (submitterCache = await deployerAccount(s));
  if (chainId === ELYSIUM_TESTNET.id) {
    const name = process.env.ELYSIUM_STAGING_DEPLOYER_ACCOUNT?.trim();
    if (name) return (submitterCache = refuseMainnet(await keystoreAccount(name), `ELYSIUM_STAGING_DEPLOYER_ACCOUNT ${name}`));
    if (s.anvil) return (submitterCache = anvilAccount(s, 0));
    fail("set ELYSIUM_STAGING_DEPLOYER_ACCOUNT to staging's deployer's Foundry keystore account (`. ../scripts/staging/env.sh` loads it from .env): it pays for the executions on chain 99801");
  }
  const submitterVar = isElysium(chainId) ? "ELYSIUM_SAFE_SUBMITTER_ACCOUNT" : "SAFE_SUBMITTER_ACCOUNT";
  const name = process.env[submitterVar]?.trim();
  if (name) return (submitterCache = await keystoreAccount(name));
  if (s.anvil) return (submitterCache = anvilAccount(s, 0));
  fail(`set ${submitterVar} to the Foundry keystore account that pays for the Safe transactions on chain ${chainId}`);
}

async function viaSafe(label: string, to: Address, data: Hex, operation: Operation) {
  const safe = g.safe;
  const { signer: sg, owner } = await signer();
  const [owners, threshold, nonce] = await Promise.all([
    s.client.readContract({ address: safe, abi: SAFE_ABI, functionName: "getOwners" }),
    s.client.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold" }),
    s.client.readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce" }),
  ]);
  if (threshold !== 1n || owners.length !== 1 || getAddress(owners[0]!) !== owner) fail(`the Safe is not 1-of-1 on ${isElysium(chainId) ? "ELYSIUM_LEDGER_ADDRESS" : "LEDGER_RH_ADDRESS"} (${owner})`);
  const from = await submitter();
  const tx = safeTx(to, data, operation, nonce);
  const hash = safeTxHash(chainId, safe, tx);
  const onChain = await s.client.readContract({
    address: safe,
    abi: SAFE_ABI,
    functionName: "getTransactionHash",
    args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce],
  });
  if (onChain !== hash) fail(`the Safe hashes the transaction to ${onChain}, this script to ${hash}`);
  const dir = `${outputDir(chainId)}/safe-tx`;
  const file = `${dir}/${nonce}-${label.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 60)}.json`;
  await Bun.write(file, typedDataJson(chainId, safe, tx));
  const domainHash = domainSeparator({ domain: { chainId, verifyingContract: safe } });
  const messageHash = hashStruct({ data: tx, primaryType: "SafeTx", types: SAFE_TX_TYPES });

  console.log(`\nSafe transaction ${nonce} on chain ${chainId}: ${label}`);
  console.log(`  to ${to}${operation === Operation.DelegateCall ? " (DELEGATECALL: MultiSendCallOnly 1.4.1)" : ""}, ${(data.length - 2) / 2} bytes of data`);
  console.log(`  typed data   ${file}`);
  console.log(`  domain hash  ${domainHash}`);
  console.log(`  message hash ${messageHash}`);
  console.log(`  SafeTx hash  ${hash}`);
  if (sg.kind === "ledger") console.log("  Check the domain and message hashes on the Ledger's screen, then approve.");
  const sig = await castSign(sg, file);
  const recovered = await recoverAddress({ hash, signature: sig });
  if (recovered !== owner) fail(`the signature recovers to ${recovered}, not the Safe's owner ${owner}`);

  const args = [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, sig] as const;
  await s.client.simulateContract({ account: from, address: safe, abi: SAFE_ABI, functionName: "execTransaction", args });
  const w = wallet(s, from);
  const txHash = await w.writeContract({ account: from, chain: w.chain, address: safe, abi: SAFE_ABI, functionName: "execTransaction", args });
  const receipt = await s.client.waitForTransactionReceipt({ hash: txHash });
  // Safe 1.4.1: ExecutionSuccess(bytes32 indexed txHash, uint256 payment), emitted by the Safe for this SafeTx hash
  const ok = receipt.logs.some(
    (l) => getAddress(l.address) === getAddress(safe) && l.topics[0] === EXECUTION_SUCCESS && (l.topics[1] === hash || l.data.startsWith(hash)),
  );
  if (receipt.status !== "success" || !ok) fail(`${label}: the Safe reported no ExecutionSuccess for ${hash} (${txHash})`);
  lastSafeTx = txHash;
  const gas = new GasLog();
  gas.add(`Safe ${label}`, receipt);
  await gas.save(`${outputDir(chainId)}/gas.jsonl`);
}
