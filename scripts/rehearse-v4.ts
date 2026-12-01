#!/usr/bin/env bun
// The version-2 half of Robinhood Chain's mainnet rehearsal, on an anvil fork of chain 4663 after the core's setup has
// executed there. Dormant on the Elysium line, with the v4 markets it lists: its driver, contracts/script/
// rehearse-mainnet.sh, was dropped in E3 (chain 4663 only); Elysium's deploy and burn are rehearsed by
// services/box/scripts/rehearse-elysium.ts
// (docs/port-map.md). Real transactions on the fork, in seconds the script sets
// (evm_setNextBlockTimestamp), with proofs fetched from the fork itself (eth_getProof) and posted:
//
//   install          the fork's hash source at 0x64 (contracts/script/RehearsalV4.sol's ForkHashSource; lib/fork-proof.ts)
//   tt               TT listed on its graduated Pons V2 pool (createV4Market, the seed proven in the same transaction);
//                    UP and DOWN committed in one second, a real buy on the pool in the next, that second proven and
//                    posted by a keeper, both mints filled at it with the keeper paid both proof fees; then a redeem
//                    filled the same way after a real sell; the keeper's claim and collectFees; I1 after every step
//   touch --coin c   a real buy on c's pool, so the fork's state holds the pool's slot0 (anvil proves only what it holds)
//   burn             the BurnVault's switch-on in force: four grid readings (grid(j) = j*600 - 1, j = k-3..k) proven and
//                    posted by the keeper, then buyAndBurn inside window k: the burn credits the keeper the vault's
//                    gridFee for each of the four readings before it sizes the spend, the tokens reach 0x...dEaD, the
//                    pool's sqrtP stays within 15 bp of the proven fresh price, and the spend is min(5% of the vault's
//                    free balance, maxSpend); then the keeper claims its grid fees
//
// usage: bun scripts/rehearse-v4.ts <install|tt|touch|burn> --rpc <anvil url> [--coin <address>]
// Reads DEPLOY_DIR/4663/core.json (as Deploy.s.sol writes it). Refuses any node that is not anvil.

import { parseArgs } from "node:util";
import { PONS_V2_POOLS, UNISWAP, type PoolKey } from "@sagitta/config";
import { encodeAbiParameters, getAddress, parseAbi, zeroAddress, type Abi, type Account, type Address, type Hex } from "viem";
import { anvilAccount, connectStaging, fail, wallet } from "./staging/lib/chain";
import { CONTRACTS, outputDir, parseCore } from "./staging/lib/files";
import { forkHeaders, installHashSource } from "./lib/fork-proof";
import { pairForSecond, proveSlot0, rootProof, type ProofRpc, type V4Proof } from "./lib/prove";
import { poolId } from "./lib/v4";

const { values: v, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { rpc: { type: "string" }, coin: { type: "string" } },
  allowPositionals: true,
  strict: true,
});
const command = positionals[0] ?? fail("usage: rehearse-v4.ts <install|tt|touch|burn> --rpc <anvil url>");
const s = await connectStaging(v.rpc ?? fail("--rpc <anvil url> is required"), 4663);
if (!s.anvil) fail("rehearse-v4.ts runs on an anvil fork only");
const rpc: ProofRpc = { call: (method, params) => s.client.request({ method: method as never, params: params as never }) as never };
const DEAD = "0x000000000000000000000000000000000000dEaD" as Address;
const PM = UNISWAP.v4.poolManager as Address;

const abiOf = async (file: string, name = file): Promise<Abi> => {
  const f = Bun.file(`${CONTRACTS}out/${file}.sol/${name}.json`);
  if (!(await f.exists())) fail(`contracts/out/${file}.sol/${name}.json is missing: forge build first`);
  return ((await f.json()) as { abi: Abi }).abi;
};
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const STATE_VIEW = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)"]);

const accounts = { rehearser: anvilAccount(s, 0), lister: anvilAccount(s, 2), alice: anvilAccount(s, 5), bob: anvilAccount(s, 6), keeper: anvilAccount(s, 9) };

async function rpcRaw(method: string, params: unknown[] = []): Promise<unknown> {
  return s.client.request({ method: method as never, params: params as never });
}
// chain 4663 carries EIP-7702 delegations on anvil's development accounts: ETH sent to them would run the delegate's
// code. Plain accounts on the fork (rehearse-mainnet.sh clears them in its step 0 too).
for (const a of Object.values(accounts)) {
  const code = await s.client.getCode({ address: a.address });
  if (code && code !== "0x") await rpcRaw("anvil_setCode", [a.address, "0x"]);
}
const head = async () => s.client.getBlock();

/** One block at exactly `ts` holding `txs` (sent with automine off), each checked to succeed. */
async function blockAt(ts: number, txs: (() => Promise<Hex>)[] = [], label = ""): Promise<bigint> {
  await rpcRaw("evm_setAutomine", [false]);
  const hashes: Hex[] = [];
  try {
    for (const t of txs) hashes.push(await t());
    await rpcRaw("evm_setNextBlockTimestamp", [ts]);
    await rpcRaw("evm_mine", []);
  } finally {
    await rpcRaw("evm_setAutomine", [true]);
  }
  const b = await head();
  if (Number(b.timestamp) !== ts) fail(`block ${b.number} is at ${b.timestamp}, not ${ts}`);
  for (const h of hashes) {
    const r = await s.client.getTransactionReceipt({ hash: h });
    if (r.status !== "success") fail(`${label}: ${h} reverted`);
    if (r.blockNumber !== b.number) fail(`${label}: ${h} landed in block ${r.blockNumber}, not ${b.number}`);
  }
  return b.number;
}

const send = (from: Account, to: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], value = 0n) => () =>
  wallet(s, from).writeContract({ account: from, chain: s.chain, address: to, abi, functionName, args, value, gas: 8_000_000n } as never);
const read = <T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
  s.client.readContract({ address, abi, functionName, args } as never) as Promise<T>;

/** Proves `tau` of `key` (blocks already mined), certifying its child at the fork's hash source in second `certifyAt`. */
async function prove(key: PoolKey, tau: number, certifyAt: number): Promise<V4Proof> {
  const { b, next } = await pairForSecond(rpc, tau);
  return proveSlot0(rpc, key, tau, b, next, forkHeaders(rpc, async (to, data) => {
    await blockAt(certifyAt, [() => wallet(s, accounts.keeper).sendTransaction({ account: accounts.keeper, chain: s.chain, to, data })], "certify");
  }));
}

function core() {
  const file = `${outputDir(4663)}/core.json`;
  return Bun.file(file)
    .json()
    .then((raw) => {
      const g = parseCore(raw, 4663);
      if (!g.burnVault || !g.v4Factory || !g.stateRoots) fail(`${file} has no version 2`);
      return g as Required<typeof g>;
    });
}

async function solvent(market: Address, abi: Abi, when: string) {
  const [bal, liab] = [await s.client.getBalance({ address: market }), await read<bigint>(market, abi, "liabilities")];
  if (bal < liab) fail(`I1 broken ${when}: balance ${bal} < liabilities ${liab}`);
}

async function swapper(): Promise<Address> {
  const art = (await Bun.file(`${CONTRACTS}out/RehearsalV4.sol/RehearsalV4Swapper.json`).json()) as { bytecode: { object: Hex } };
  const data = `${art.bytecode.object}${encodeAbiParameters([{ type: "address" }], [PM]).slice(2)}` as Hex;
  const hash = await wallet(s, accounts.rehearser).sendTransaction({ account: accounts.rehearser, chain: s.chain, data });
  const r = await s.client.waitForTransactionReceipt({ hash });
  return getAddress(r.contractAddress ?? fail("the swapper did not deploy"));
}

const ethKey = (coin: Address, hooks: Address = getAddress(PONS_V2_POOLS[1].key.hooks), tickSpacing = 200): PoolKey => ({ currency0: zeroAddress, currency1: coin, fee: 0, tickSpacing, hooks });

switch (command) {
  case "install":
    await installHashSource(rpc, CONTRACTS.replace(/\/$/, ""));
    console.log("installed the fork's hash source at 0x64 (ForkHashSource)");
    break;
  case "touch": {
    const coin = getAddress(v.coin ?? fail("touch needs --coin"));
    const sw = await swapper();
    const swAbi = await abiOf("RehearsalV4", "RehearsalV4Swapper");
    const t = Number((await head()).timestamp) + 5;
    await blockAt(t, [send(accounts.rehearser, sw, swAbi, "buy", [ethKey(coin), accounts.rehearser.address], 10n ** 16n)], "touch");
    await blockAt(t + 1);
    console.log(`touched ${coin}'s pool: a 0.01 ETH buy at second ${t}`);
    break;
  }
  case "tt":
    await tt();
    break;
  case "burn":
    await burn();
    break;
  default:
    fail(`unknown command ${command}`);
}

// ───────────────────────────── TT/ETH: list, commit, prove, fill, redeem ─────────────────────────────

async function tt() {
  const g = await core();
  const [factoryAbi, marketAbi, oracleAbi, swAbi] = await Promise.all([abiOf("V4MarketFactory"), abiOf("Market"), abiOf("V4PoolOracle"), abiOf("RehearsalV4", "RehearsalV4Swapper")]);
  const TT = getAddress(PONS_V2_POOLS[1].coin);
  const key = PONS_V2_POOLS[1].key as PoolKey;
  const sw = await swapper();
  const fee = await read<bigint>(g.registry, parseAbi(["function proofFee() view returns (uint256)"]) as Abi, "proofFee");

  // the listing: a buy puts the pool's slot0 in the fork's state; its second is proven and posted as the seed
  let t = Number((await head()).timestamp) + 10;
  await blockAt(t, [send(accounts.rehearser, sw, swAbi, "buy", [key, sw], 2n * 10n ** 16n)], "buy TT");
  await blockAt(t + 1);
  const seedProof = await prove(key, t, t + 2);
  const seed = await read<bigint>(g.v4Factory, factoryAbi, "seedWei");
  const salt = (n: number) => `${accounts.lister.address.toLowerCase()}${n.toString(16).padStart(24, "0")}` as Hex;
  const { result } = await s.client.simulateContract({ account: accounts.lister, address: g.v4Factory, abi: factoryAbi, functionName: "createV4Market", args: [TT, salt(11), salt(12), rootProof(seedProof), seedProof.slot0Proof], value: seed } as never);
  const market = getAddress((result as readonly Address[])[0]!);
  await blockAt(t + 3, [send(accounts.lister, g.v4Factory, factoryAbi, "createV4Market", [TT, salt(11), salt(12), rootProof(seedProof), seedProof.slot0Proof], seed)], "createV4Market");
  const cfg = await read<{ kind: number; source: Address; proofFee: bigint }>(market, marketAbi, "config");
  if (Number(cfg.kind) !== 2 || cfg.proofFee !== fee) fail("the TT market is not V4 with the Registry's proof fee");
  const st0 = await read<{ lastTickWad: bigint; lastTime: bigint }>(market, marketAbi, "state");
  if (st0.lastTickWad !== BigInt(seedProof.tick) * 10n ** 18n) fail("the TT market did not seed at the proven tick");
  console.log(`listed TT/ETH on its Pons V2 pool: market ${market}, oracle ${cfg.source}, seeded at the proven tick ${seedProof.tick} (second ${seedProof.tau}, posted in the listing), proof fee ${fee} wei`);
  await solvent(market, marketAbi, "after the listing");

  // UP and DOWN in second c; a real buy in c + 1; c + 1 proven and posted by the keeper; both fill at it
  const c = t + 10;
  await blockAt(c, [
    send(accounts.alice, market, marketAbi, "commitMint", [0, accounts.alice.address, zeroAddress, accounts.alice.address], 10n ** 16n + fee),
    send(accounts.bob, market, marketAbi, "commitMint", [1, accounts.bob.address, zeroAddress, accounts.bob.address], 10n ** 16n + fee),
  ], "commits");
  await solvent(market, marketAbi, "after the commits");
  await blockAt(c + 1, [send(accounts.rehearser, sw, swAbi, "buy", [key, sw], 5n * 10n ** 15n)], "buy TT");
  await blockAt(c + 2);
  const p1 = await prove(key, c + 1, c + 3);
  await blockAt(c + 4, [send(accounts.keeper, cfg.source, oracleAbi, "postWithRoot", [rootProof(p1), p1.slot0Proof, accounts.keeper.address])], "post");
  const owed0 = await read<bigint>(market, marketAbi, "owed", [accounts.keeper.address]);
  await blockAt(c + 5, [send(accounts.keeper, market, marketAbi, "execute", [16n, accounts.keeper.address])], "execute");
  const st1 = await read<{ lastTickWad: bigint; lastTime: bigint; upSupply: bigint; downSupply: bigint }>(market, marketAbi, "state");
  if (Number(st1.lastTime) !== c + 1) fail(`the mints filled at ${st1.lastTime}, not the proven second ${c + 1}`);
  if (st1.lastTickWad !== BigInt(p1.tick) * 10n ** 18n) fail("the mints did not fill at the proven tick");
  if (st1.upSupply === 0n || st1.downSupply === 0n) fail("a side holds no shares after the fill");
  const owed1 = await read<bigint>(market, marketAbi, "owed", [accounts.keeper.address]);
  if (owed1 - owed0 < 2n * fee) fail("the poster was not paid both proof fees");
  console.log(`committed UP and DOWN in second ${c}; a real buy in ${c + 1} moved TT to tick ${p1.tick}; the keeper proved and posted ${c + 1} (fetched from the fork); both mints filled at it; the keeper earned ${owed1 - owed0} wei (bounties and two proof fees)`);
  await solvent(market, marketAbi, "after the mints filled");

  // a redeem of all of alice's UP shares: committed with the proof fee, a real sell, proven, filled
  const upToken = (await read<{ upToken: Address }>(market, marketAbi, "config")).upToken;
  const shares = await read<bigint>(upToken, ERC20, "balanceOf", [accounts.alice.address]);
  const c2 = c + 20;
  await blockAt(c2, [send(accounts.alice, market, marketAbi, "commitRedeem", [0, shares, accounts.alice.address, accounts.alice.address], fee)], "commitRedeem");
  // a small sell: each side moves 100 times the price
  const held = await read<bigint>(TT, ERC20, "balanceOf", [sw]);
  await blockAt(c2 + 1, [send(accounts.rehearser, sw, swAbi, "sell", [key, held / 100n, sw])], "sell TT");
  await blockAt(c2 + 2);
  const p2 = await prove(key, c2 + 1, c2 + 3);
  await blockAt(c2 + 4, [send(accounts.keeper, cfg.source, oracleAbi, "postWithRoot", [rootProof(p2), p2.slot0Proof, accounts.keeper.address])], "post");
  const before = await s.client.getBalance({ address: accounts.alice.address });
  await blockAt(c2 + 5, [send(accounts.keeper, market, marketAbi, "execute", [16n, accounts.keeper.address])], "execute");
  const paid = (await s.client.getBalance({ address: accounts.alice.address })) - before;
  if (paid <= 0n) fail("the redeem did not pay alice");
  if (Number((await read<{ lastTime: bigint }>(market, marketAbi, "state")).lastTime) !== c2 + 1) fail("the redeem did not fill at its proven second");
  console.log(`redeemed alice's ${shares} UP shares: a real sell in ${c2 + 1} (tick ${p2.tick}), proven and posted; filled at it, ${paid} wei pushed to alice`);
  await solvent(market, marketAbi, "after the redeem filled");

  const owed = await read<bigint>(market, marketAbi, "owed", [accounts.keeper.address]);
  await blockAt(c2 + 6, [send(accounts.keeper, market, marketAbi, "claim", [accounts.keeper.address]), send(accounts.rehearser, market, marketAbi, "collectFees")], "claims");
  await solvent(market, marketAbi, "after the claim and collectFees");
  console.log(`claimed by the keeper: ${owed} wei; collectFees swept the burn share to the BurnVault`);
  await Bun.write(`${outputDir(4663)}/v4.json`, `${JSON.stringify({ TT: market }, null, 2)}\n`);
  console.log("v4 TT rehearsal OK: listed with a proven seed, 2 mints and 1 redeem filled at proven seconds, proof fees paid, every balance >= liabilities");
}

// ───────────────────────────── the burn: four grid readings, one burn in a window ─────────────────────────────

async function burn() {
  const g = await core();
  const [vaultAbi, oracleAbi, burnerAbi, priceAbi] = await Promise.all([abiOf("BurnVault"), abiOf("V4PoolOracle"), abiOf("V4Burner"), abiOf("V4BurnPrice")]);
  const coin = getAddress(await read<Address>(g.burnVault, vaultAbi, "token"));
  if (coin === zeroAddress) fail("the BurnVault has no token: execute the switch-on batch first");
  const price = getAddress(await read<Address>(g.burnVault, vaultAbi, "priceSource"));
  const burner = getAddress(await read<Address>(g.burnVault, vaultAbi, "burner"));
  const maxSpend = await read<bigint>(g.burnVault, vaultAbi, "maxSpend");
  const oracle = getAddress(await read<Address>(price, priceAbi, "oracle"));
  const key = (await read<PoolKey>(burner, burnerAbi, "key")) as PoolKey;
  if (getAddress(key.currency1) !== coin) fail("the burner's pool is not the vault token's");
  console.log(`the BurnVault burns ${coin}: price source ${price}, burner ${burner}, oracle ${oracle}, maxSpend ${maxSpend} wei`);
  // fund the vault so the spend is maxSpend (5% of 1 ETH is above it)
  let t = Number((await head()).timestamp) + 5;
  await blockAt(t, [send(accounts.rehearser, g.burnVault, vaultAbi, "deposit", [], 10n ** 18n)], "deposit");
  // four grid readings for window k: grid(j) = j*600 - 1 proven with blocks at grid(j) and grid(j) + 1
  const k = Math.floor((t + 60) / 600) + 4;
  let fresh: V4Proof | null = null;
  let prev: V4Proof | null = null;
  for (let j = k - 3; j <= k; j++) {
    const tau = j * 600 - 1;
    await blockAt(tau);
    await blockAt(tau + 1);
    const p = await prove(key, tau, tau + 2);
    await blockAt(tau + 3, [send(accounts.keeper, oracle, oracleAbi, "postWithRoot", [rootProof(p), p.slot0Proof, accounts.keeper.address])], `post grid ${tau}`);
    const [st] = await read<readonly [number, number, bigint, Address]>(oracle, oracleAbi, "readingAt", [tau]);
    if (Number(st) !== 1) fail(`grid reading ${tau} is not Ready`);
    console.log(`grid reading ${tau} (window ${j}) proven from the fork and posted: tick ${p.tick}`);
    prev = fresh;
    fresh = p;
  }
  t = k * 600 + 5;
  const spend = await read<bigint>(g.burnVault, vaultAbi, "previewSpend");
  const minOut = await read<bigint>(burner, burnerAbi, "minOut", [spend]);
  // C3a C1: the limit's proven term is min(grid k, grid k - 1), the fresh floor term's own pair
  const freshSp = await read<bigint>(price, priceAbi, "freshSqrtP");
  const provenMin = fresh!.sqrtPriceX96 < prev!.sqrtPriceX96 ? fresh!.sqrtPriceX96 : prev!.sqrtPriceX96;
  if (freshSp !== provenMin) fail("the price source's fresh sqrtP is not min(grid k, grid k - 1) of the proven readings");
  // the live price the burner reads in the burn; its limit is 15 bp under the higher of the two
  const [before] = await read<readonly [bigint, number, number, number]>(UNISWAP.v4.stateView as Address, STATE_VIEW as Abi, "getSlot0", [poolId(key)]);
  const base = before > freshSp ? before : freshSp;
  const limit = await read<bigint>(burner, burnerAbi, "priceLimit");
  if (limit !== (base * 9_985n) / 10_000n) fail(`the burner's limit ${limit} is not 15 bp under max(proven ${freshSp}, live ${before})`);
  const dead0 = await read<bigint>(coin, ERC20, "balanceOf", [DEAD]);
  const totals0 = await read<readonly [bigint, bigint, bigint]>(g.burnVault, vaultAbi, "totals");
  const burned0 = totals0[2];
  // grid fees (owner, 2026-11-08): the burn pays each of its four grid readings' poster, the keeper, once
  const gridFee = await read<bigint>(g.burnVault, vaultAbi, "gridFee");
  const owed0 = await read<bigint>(g.burnVault, vaultAbi, "owed", [accounts.keeper.address]);
  const balance0 = await s.client.getBalance({ address: g.burnVault });
  const burnBlock = await blockAt(t, [send(accounts.keeper, g.burnVault, vaultAbi, "buyAndBurn")], "buyAndBurn");
  const burnTx = (await s.client.getBlock({ blockNumber: burnBlock })).transactions[0]!;
  const burnGas = (await s.client.getTransactionReceipt({ hash: burnTx })).gasUsed;
  const dead1 = await read<bigint>(coin, ERC20, "balanceOf", [DEAD]);
  const totals = await read<readonly [bigint, bigint, bigint]>(g.burnVault, vaultAbi, "totals");
  const burned = totals[2] - burned0;
  const owed1 = await read<bigint>(g.burnVault, vaultAbi, "owed", [accounts.keeper.address]);
  const totalOwed = await read<bigint>(g.burnVault, vaultAbi, "totalOwed");
  const balance1 = await s.client.getBalance({ address: g.burnVault });
  if (owed1 - owed0 !== 4n * gridFee) fail(`the burn credited the keeper ${owed1 - owed0} wei, not four grid fees (4 x ${gridFee})`);
  for (let j = k - 3; j <= k; j++) {
    if (!(await read<boolean>(g.burnVault, vaultAbi, "gridPaid", [BigInt(j * 600 - 1)]))) fail(`grid second ${j * 600 - 1} is not settled after the burn`);
  }
  if (balance1 < totalOwed) fail(`the vault holds ${balance1} wei, less than it owes (${totalOwed})`);
  const spentNow = totals[1] - totals0[1];
  const free = balance0 - totalOwed;
  const want = (free * 500n) / 10_000n < maxSpend ? (free * 500n) / 10_000n : maxSpend;
  if (spentNow !== want) fail(`the spend ${spentNow} is not min(5% of the free balance ${free}, maxSpend ${maxSpend})`);
  if (dead1 - dead0 !== burned || burned === 0n) fail(`DEAD gained ${dead1 - dead0}, the vault counts ${burned}`);
  if (burned < minOut) fail(`burned ${burned} < the burner's minOut ${minOut}`);
  if (spend !== maxSpend) fail(`the spend ${spend} is not maxSpend ${maxSpend}`);
  const [after] = await read<readonly [bigint, number, number, number]>(UNISWAP.v4.stateView as Address, STATE_VIEW as Abi, "getSlot0", [poolId(key)]);
  if (after < limit) fail(`the burn moved sqrtP to ${after}, below its limit ${limit} (15 bp under max(proven, live))`);
  const moveBp = Number(((before - after) * 1_000_000n) / before) / 100;
  const provenBp = Number(((freshSp - after) * 1_000_000n) / freshSp) / 100;
  console.log(`buyAndBurn at ${t} (window ${k}, second ${t % 600} of it): spent ${spend} wei (maxSpend), ${burned} tokens reached 0x...dEaD (minOut ${minOut}); sqrtP moved ${moveBp} bp from the live price before it (cap 15 bp; ${provenBp} bp from the proven min(grid k, grid k - 1)); ${burnGas} gas`);
  console.log(`grid fees: the burn credited the keeper ${owed1 - owed0} wei (4 x gridFee ${gridFee}) for its four grid readings before sizing the spend from the free balance; the vault holds ${balance1} wei and owes ${totalOwed}`);
  // a second try in the same window meets the cooldown; the next window's needs its own fresh reading
  const again = await s.client.simulateContract({ account: accounts.keeper, address: g.burnVault, abi: vaultAbi, functionName: "buyAndBurn" } as never).then(
    () => null,
    (e: Error) => e.message,
  );
  if (again === null) fail("a second burn in the same window was accepted");
  console.log("checked: a second burn in the same window is refused (cooldown)");
  // the keeper claims its grid fees (the vault's ETH leaves only by a spend or a claim)
  const claimBlock = Number((await head()).timestamp) + 1;
  await blockAt(claimBlock, [send(accounts.keeper, g.burnVault, vaultAbi, "claim", [accounts.keeper.address])], "claim");
  const balance2 = await s.client.getBalance({ address: g.burnVault });
  const owed2 = await read<bigint>(g.burnVault, vaultAbi, "owed", [accounts.keeper.address]);
  if (owed2 !== 0n || balance1 - balance2 !== owed1) fail(`the claim moved ${balance1 - balance2} wei and left ${owed2} owed (credited ${owed1})`);
  console.log(`grid fees claimed: ${owed1} wei to the keeper; the vault owes ${await read<bigint>(g.burnVault, vaultAbi, "totalOwed")}`);
  console.log("v4 burn rehearsal OK: four proven grid readings, paid to their poster by the burn, one burn inside the window, tokens at 0x...dEaD, the move cap held from the live price, the grid fees claimed");
}
