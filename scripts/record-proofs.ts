#!/usr/bin/env bun
// Records storage-proof fixtures for the v4 proof sampler (P4) from Robinhood Chain mainnet. Read-only JSON-RPC.
//
// For one block b (default: head - 20, moved forward to the last block of its second) it:
//   1. calls eth_getProof on the v4 PoolManager for the slot0 and liquidity words of every PONS_V2_POOLS pool, plus one
//      slot that cannot exist (an exclusion proof), and on the PONS/WETH V3 pool for its slot0 and liquidity words;
//   2. reads StateView and the V3 pool through Multicall3 at the same block to cross-check the decoded words;
//   3. fetches the block and its child b + 1, rebuilds both headers' RLP from the 16 London fields and checks
//      keccak(RLP) == block hash and b + 1's parent == b (C3: V4StateRoots proves second tau = ts(b) from the pair,
//      since ts(b) <= tau < ts(b + 1));
//   4. verifies every proof against the header's stateRoot;
//   5. writes contracts/test/fixtures/proofs/<block>.json.
//
// Public endpoints serve proofs only for recent blocks (PublicNode ~64, the official RPC ~110), so proofs come first.
// Endpoints are tried in order: --rpc if given, else RH_RPC_URL (our node), PublicNode, then the official RPC.
//
// --grid <n> (C3) records the next n burn-grid seconds instead: for each window j it waits until j·600 + 2, then
// records tau = j·600 - 1 (the last block with timestamp <= tau and its child) into <out>/grid/, with grid/index.json
// listing them in order (V4BurnPrice reads four consecutive grid readings).
//
// usage: bun scripts/record-proofs.ts [--block <n>] [--lag <blocks>] [--grid <n>] [--rpc <url>] [--out <dir>] [--force]

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { INFRA, MAINNET, PONS, PONS_V2_POOLS, UNISWAP } from "@sagitta/config";
import {
  decodeFunctionResult,
  encodeFunctionData,
  keccak256,
  pad,
  parseAbi,
  stringToBytes,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { encodeHeader, headerItems, type RpcBlock } from "./lib/header";
import { verifyAccountProof, verifyStorageProof } from "./lib/mpt";
import { envEndpoint, OFFICIAL, PUBLICNODE, Rpc, type Endpoint } from "./lib/rpc";
import { decodeUint128, decodeV3Slot0, decodeV4Slot0, poolId, V3_SLOTS, v4Slots } from "./lib/v4";

const USAGE = `usage: bun scripts/record-proofs.ts [--block <n>] [--lag <blocks>] [--grid <n>] [--rpc <url>] [--out <dir>] [--force]

  --block <n>     block to record (default: head - lag on the endpoint used); it must be the last of its second
  --lag <blocks>  distance from head when --block is not given (default 20)
  --grid <n>      record the next n burn-grid seconds (j*600 - 1) into <out>/grid, waiting for each
  --rpc <url>     use only this endpoint (default: RH_RPC_URL if set, then PublicNode, then the official RPC)
  --out <dir>     output directory (default: contracts/test/fixtures/proofs)
  --force         overwrite an existing fixture`;

const REPO_ROOT = resolve(import.meta.dir, "..");
const DEFAULT_OUT = join(REPO_ROOT, "contracts/test/fixtures/proofs");

/** A slot no pool can occupy: its poolId is not the hash of any PoolKey, so the proof must show it absent. */
const ABSENT_POOL_ID = keccak256(stringToBytes("sagitta.fixtures.absent-pool"));

const V3_POOL = { name: "PONS/WETH 1%", address: PONS.tokenPool as Address };

const multicallAbi = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);
const stateViewAbi = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)",
]);
const v3PoolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
]);

type RpcStorageProof = { key: Hex; value: Hex; proof: Hex[] };
type RpcProof = {
  address: Address;
  accountProof: Hex[];
  balance: Hex;
  codeHash: Hex;
  nonce: Hex;
  storageHash: Hex;
  storageProof: RpcStorageProof[];
};

type Options = { block?: bigint; lag: bigint; grid?: number; out: string; force: boolean };

function fail(message: string): never {
  console.error(`record-proofs: ${message}`);
  process.exit(1);
}

function blockNumberArg(name: string, value: string): bigint {
  if (!/^\d+$/.test(value)) fail(`--${name} must be a non-negative integer, got "${value}"`);
  return BigInt(value);
}

function endpointArg(variable: string, url: string): Endpoint {
  try {
    return envEndpoint(variable, url);
  } catch {
    fail(`${variable} is not a valid URL`);
  }
}

function parseCli() {
  try {
    return parseArgs({
      args: Bun.argv.slice(2),
      options: {
        block: { type: "string" },
        lag: { type: "string", default: "20" },
        grid: { type: "string" },
        rpc: { type: "string" },
        out: { type: "string" },
        force: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    });
  } catch (err) {
    fail(`${(err as Error).message}\n\n${USAGE}`);
  }
}

function parseOptions(): { options: Options; endpoints: Endpoint[] } {
  const { values } = parseCli();
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const options: Options = {
    block: values.block === undefined ? undefined : blockNumberArg("block", values.block),
    lag: blockNumberArg("lag", values.lag),
    grid: values.grid === undefined ? undefined : Number(blockNumberArg("grid", values.grid)),
    out: resolve(values.out ?? DEFAULT_OUT),
    force: values.force,
  };
  let endpoints: Endpoint[];
  if (values.rpc !== undefined) {
    const known = [PUBLICNODE, OFFICIAL].find((e) => e.url === values.rpc);
    endpoints = [known ?? endpointArg("--rpc", values.rpc)];
  } else {
    endpoints = [PUBLICNODE, OFFICIAL];
    const ours = process.env.RH_RPC_URL?.trim();
    if (ours) endpoints.unshift(endpointArg("RH_RPC_URL", ours));
  }
  return { options, endpoints };
}

function fixturePath(options: Options, number: bigint): string {
  const file = join(options.out, `${number}.json`);
  if (existsSync(file) && !options.force) fail(`${relative(process.cwd(), file)} exists; pass --force to overwrite`);
  return file;
}

const word = (value: bigint): Hex => toHex(value, { size: 32 });
const sameHex = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`check failed: ${what}`);
}

/** Verifies an eth_getProof response against a state root and returns its storage words keyed by 32-byte slot. */
function verifyAccount(stateRoot: Hex, proof: RpcProof, slots: readonly Hex[]) {
  const account = verifyAccountProof(stateRoot, proof.address, proof.accountProof);
  if (account === null) throw new Error(`check failed: ${proof.address} exists under stateRoot`);
  check(account.nonce === BigInt(proof.nonce), `${proof.address} nonce matches its proof`);
  check(account.balance === BigInt(proof.balance), `${proof.address} balance matches its proof`);
  check(sameHex(account.storageRoot, proof.storageHash), `${proof.address} storageHash matches its proof`);
  check(sameHex(account.codeHash, proof.codeHash), `${proof.address} codeHash matches its proof`);

  check(proof.storageProof.length === slots.length, `${proof.address}: one storage proof per requested slot`);
  return proof.storageProof.map((sp, i) => {
    const slot = slots[i] as Hex;
    check(sameHex(pad(sp.key, { size: 32 }), slot), `${proof.address}: storage proof ${i} is for ${slot}`);
    const verified = verifyStorageProof(proof.storageHash, slot, sp.proof);
    check(verified.value === BigInt(sp.value), `${proof.address} slot ${slot}: proven value matches the reported value`);
    return { key: slot, value: word(verified.value), present: verified.present, proof: sp.proof };
  });
}

type Views = {
  pools: { sqrtPriceX96: bigint; tick: number; protocolFee: number; lpFee: number; liquidity: bigint }[];
  v3: {
    sqrtPriceX96: bigint;
    tick: number;
    observationIndex: number;
    observationCardinality: number;
    observationCardinalityNext: number;
    feeProtocol: number;
    unlocked: boolean;
    liquidity: bigint;
  };
};

/** StateView and V3 pool reads through one Multicall3 eth_call at `tag`. */
async function readViews(rpc: Rpc, tag: Hex): Promise<Views> {
  const stateView = UNISWAP.v4.stateView as Address;
  const calls = PONS_V2_POOLS.flatMap((pool) => {
    const id = poolId(pool.key);
    return [
      { target: stateView, allowFailure: false, callData: encodeFunctionData({ abi: stateViewAbi, functionName: "getSlot0", args: [id] }) },
      { target: stateView, allowFailure: false, callData: encodeFunctionData({ abi: stateViewAbi, functionName: "getLiquidity", args: [id] }) },
    ];
  });
  calls.push(
    { target: V3_POOL.address, allowFailure: false, callData: encodeFunctionData({ abi: v3PoolAbi, functionName: "slot0" }) },
    { target: V3_POOL.address, allowFailure: false, callData: encodeFunctionData({ abi: v3PoolAbi, functionName: "liquidity" }) },
  );
  const data = encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [calls] });
  const raw = await rpc.call<Hex>("eth_call", [{ to: INFRA.multicall3, data }, tag]);
  const results = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: raw });
  const at = (i: number) => (results[i] as { returnData: Hex }).returnData;

  const pools = PONS_V2_POOLS.map((_, p) => {
    const [sqrtPriceX96, tick, protocolFee, lpFee] = decodeFunctionResult({ abi: stateViewAbi, functionName: "getSlot0", data: at(2 * p) });
    const liquidity = decodeFunctionResult({ abi: stateViewAbi, functionName: "getLiquidity", data: at(2 * p + 1) });
    return { sqrtPriceX96, tick, protocolFee, lpFee, liquidity };
  });
  const n = 2 * PONS_V2_POOLS.length;
  const [sqrtPriceX96, tick, observationIndex, observationCardinality, observationCardinalityNext, feeProtocol, unlocked] =
    decodeFunctionResult({ abi: v3PoolAbi, functionName: "slot0", data: at(n) });
  const liquidity = decodeFunctionResult({ abi: v3PoolAbi, functionName: "liquidity", data: at(n + 1) });
  return {
    pools,
    v3: { sqrtPriceX96, tick, observationIndex, observationCardinality, observationCardinalityNext, feeProtocol, unlocked, liquidity },
  };
}

const blockAt = async (rpc: Rpc, n: bigint) => {
  const b = await rpc.call<RpcBlock | null>("eth_getBlockByNumber", [toHex(n), false]);
  if (b === null) throw new Error(`block ${n} not found`);
  return b;
};
const timeOf = (b: RpcBlock) => BigInt(b.timestamp as Hex);

/** The last block whose timestamp is at most `tau`, searched in [head - 1,000, head - 1]: its child must exist. */
async function lastOfSecond(rpc: Rpc, tau: bigint, head: bigint): Promise<bigint> {
  let lo = head - 1_000n;
  let hi = head - 1n;
  check(timeOf(await blockAt(rpc, lo)) <= tau, `second ${tau} is within 1,000 blocks of head`);
  check(timeOf(await blockAt(rpc, hi + 1n)) > tau, `second ${tau} has ended at head ${head}`);
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (timeOf(await blockAt(rpc, mid)) <= tau) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

async function record(endpoint: Endpoint, options: Options, tau?: bigint) {
  const rpc = new Rpc(endpoint);
  const head = BigInt(await rpc.call<Hex>("eth_blockNumber", []));
  let number = options.block ?? head - options.lag;
  if (tau !== undefined) number = await lastOfSecond(rpc, tau, head);
  else if (options.block === undefined) {
    // the default block moves forward to the last block of its second, so that it proves a whole second
    const t = timeOf(await blockAt(rpc, number));
    while (number + 1n < head && timeOf(await blockAt(rpc, number + 1n)) === t) number += 1n;
  }
  check(number < head, `block ${number} is below head ${head}, so its child exists`);
  const tag = toHex(number);
  console.log(`${endpoint.name}: head ${head}, recording block ${number}${tau === undefined ? "" : ` for second ${tau}`}`);

  // The PoolManager words: slot0 and liquidity per pool, then the absent slot.
  const pools = PONS_V2_POOLS.map((pool) => {
    const id = poolId(pool.key);
    return { pool, id, slots: v4Slots(id) };
  });
  const absent = { label: "absent pool slot0", poolId: ABSENT_POOL_ID, slot: v4Slots(ABSENT_POOL_ID).slot0 };
  const pmSlots: Hex[] = [...pools.flatMap((p) => [p.slots.slot0, p.slots.liquidity]), absent.slot];
  const pmLabels = [...pools.flatMap((p) => [`${p.pool.name} slot0`, `${p.pool.name} liquidity`]), absent.label];
  const v3Slots: Hex[] = [word(V3_SLOTS.slot0), word(V3_SLOTS.liquidity)];
  const v3Labels = ["slot0", "liquidity"];

  // 1. Proofs first: they age out fastest.
  const pmProof = await rpc.call<RpcProof>("eth_getProof", [UNISWAP.v4.poolManager, pmSlots, tag]);
  const v3Proof = await rpc.call<RpcProof>("eth_getProof", [V3_POOL.address, v3Slots, tag]);

  // 2. Cross-check reads. Best effort: the endpoint may already have pruned this block's state.
  let views: Views | null = null;
  try {
    views = await readViews(rpc, tag);
  } catch (err) {
    console.warn(`  StateView cross-check skipped: ${(err as Error).message}`);
  }

  // 3. The header and its child's (C3).
  const block = await blockAt(rpc, number);
  const { rlp, fieldCount } = encodeHeader(block);
  const stateRoot = block.stateRoot as Hex;
  const nextBlock = await blockAt(rpc, number + 1n);
  const next = encodeHeader(nextBlock);
  check(sameHex(nextBlock.parentHash as Hex, block.hash), `block ${number + 1n}'s parent is block ${number}`);
  const second = tau ?? timeOf(block);
  check(timeOf(block) <= second && second < timeOf(nextBlock), `block ${number} is the last block of second ${second}`);

  // 4. Every proof against the header's stateRoot.
  const pmWords = verifyAccount(stateRoot, pmProof, pmSlots);
  const v3Words = verifyAccount(stateRoot, v3Proof, v3Slots);
  const absentWord = pmWords[pmWords.length - 1];
  check(absentWord !== undefined && !absentWord.present && absentWord.value === word(0n), "the absent slot has an exclusion proof");

  const poolEntries = pools.map(({ pool, id, slots }, p) => {
    const slot0Word = BigInt((pmWords[2 * p] as { value: Hex }).value);
    const liquidityWord = BigInt((pmWords[2 * p + 1] as { value: Hex }).value);
    const slot0 = decodeV4Slot0(slot0Word);
    const liquidity = decodeUint128(liquidityWord);
    check(slot0.sqrtPriceX96 !== 0n, `${pool.name} is initialized at block ${number}`);
    const view = views?.pools[p];
    if (view) {
      check(view.sqrtPriceX96 === slot0.sqrtPriceX96, `${pool.name}: StateView sqrtPriceX96 equals the proven slot0`);
      check(view.tick === slot0.tick, `${pool.name}: StateView tick equals the proven slot0`);
      check(view.protocolFee === slot0.protocolFee && view.lpFee === slot0.lpFee, `${pool.name}: StateView fees equal the proven slot0`);
      check(view.liquidity === liquidity, `${pool.name}: StateView liquidity equals the proven word`);
    }
    return {
      name: pool.name,
      coin: pool.coin,
      quote: pool.quote,
      key: pool.key,
      poolId: id,
      slot0Key: slots.slot0,
      liquidityKey: slots.liquidity,
      slot0: {
        raw: word(slot0Word),
        sqrtPriceX96: slot0.sqrtPriceX96.toString(),
        tick: slot0.tick,
        protocolFee: slot0.protocolFee,
        lpFee: slot0.lpFee,
      },
      liquidity: { raw: word(liquidityWord), value: liquidity.toString() },
      stateViewChecked: view !== undefined,
    };
  });

  const v3Slot0Word = BigInt((v3Words[0] as { value: Hex }).value);
  const v3LiquidityWord = BigInt((v3Words[1] as { value: Hex }).value);
  const v3Slot0 = decodeV3Slot0(v3Slot0Word);
  const v3Liquidity = decodeUint128(v3LiquidityWord);
  if (views) {
    const v = views.v3;
    check(
      v.sqrtPriceX96 === v3Slot0.sqrtPriceX96 &&
        v.tick === v3Slot0.tick &&
        v.observationIndex === v3Slot0.observationIndex &&
        v.observationCardinality === v3Slot0.observationCardinality &&
        v.observationCardinalityNext === v3Slot0.observationCardinalityNext &&
        v.feeProtocol === v3Slot0.feeProtocol &&
        v.unlocked === v3Slot0.unlocked,
      `${V3_POOL.name}: slot0() equals the proven slot 0`,
    );
    check(v.liquidity === v3Liquidity, `${V3_POOL.name}: liquidity() equals the proven slot 4`);
  }

  const { names } = headerItems(block);
  const account = (proof: RpcProof) => ({
    address: proof.address,
    nonce: Number(BigInt(proof.nonce)),
    balance: BigInt(proof.balance).toString(),
    codeHash: proof.codeHash,
    storageHash: proof.storageHash,
    accountProof: proof.accountProof,
  });

  const fixture = {
    description:
      "Robinhood Chain mainnet header and eth_getProof output for the v4 proof sampler. Written by scripts/record-proofs.ts; see contracts/test/README.md.",
    chainId: MAINNET.id,
    recordedAt: new Date().toISOString(),
    rpc: endpoint.name === PUBLICNODE.name || endpoint.name === OFFICIAL.name ? endpoint.url : endpoint.name,
    headAtRecording: Number(head),
    block: {
      number: Number(number),
      hash: block.hash,
      parentHash: block.parentHash,
      stateRoot,
      timestamp: Number(BigInt(block.timestamp as Hex)),
      headerFieldCount: fieldCount,
      headerRlp: rlp,
      header: Object.fromEntries(names.map((name) => [name, block[name]])),
      nitro: { l1BlockNumber: block.l1BlockNumber ?? null, sendCount: block.sendCount ?? null, sendRoot: block.sendRoot ?? null },
      tau: Number(second),
      next: {
        number: Number(number + 1n),
        hash: nextBlock.hash,
        parentHash: nextBlock.parentHash,
        timestamp: Number(timeOf(nextBlock)),
        headerFieldCount: next.fieldCount,
        headerRlp: next.rlp,
      },
    },
    poolManager: {
      ...account(pmProof),
      storageProofs: pmWords.map((w, i) => ({ label: pmLabels[i] as string, ...w })),
    },
    pools: poolEntries,
    absent: [{ label: absent.label, poolId: absent.poolId, slot0Key: absent.slot, derivation: 'poolId = keccak256("sagitta.fixtures.absent-pool")' }],
    v3Pools: [
      {
        name: V3_POOL.name,
        ...account(v3Proof),
        storageProofs: v3Words.map((w, i) => ({ label: v3Labels[i] as string, ...w })),
        slot0: {
          raw: word(v3Slot0Word),
          sqrtPriceX96: v3Slot0.sqrtPriceX96.toString(),
          tick: v3Slot0.tick,
          observationIndex: v3Slot0.observationIndex,
          observationCardinality: v3Slot0.observationCardinality,
          observationCardinalityNext: v3Slot0.observationCardinalityNext,
          feeProtocol: v3Slot0.feeProtocol,
          unlocked: v3Slot0.unlocked,
        },
        liquidity: { raw: word(v3LiquidityWord), value: v3Liquidity.toString() },
        onChainChecked: views !== null,
      },
    ],
  };
  return { fixture, number };
}

/** --grid: the next `n` grid seconds, each recorded once its window has opened. */
async function recordGrid(options: Options, endpoints: Endpoint[]) {
  const out = { ...options, out: join(options.out, "grid"), force: true };
  mkdirSync(out.out, { recursive: true });
  const index: { tau: number; file: string }[] = [];
  let j = BigInt(Math.floor(Date.now() / 1000 / 600)) + 1n;
  for (let i = 0; i < (options.grid ?? 0); i++, j++) {
    const tau = j * 600n - 1n;
    const waitMs = Number((tau + 3n) * 1000n) - Date.now();
    if (waitMs > 0) {
      console.log(`waiting ${Math.ceil(waitMs / 1000)} s for grid second ${tau}`);
      await Bun.sleep(waitMs);
    }
    let done = false;
    for (const endpoint of endpoints) {
      try {
        const { fixture, number } = await record(endpoint, out, tau);
        const file = `${number}.json`;
        writeFileSync(join(out.out, file), `${JSON.stringify(fixture, null, 2)}\n`);
        index.push({ tau: Number(tau), file });
        writeFileSync(join(out.out, "index.json"), `${JSON.stringify({ period: 600, grid: index }, null, 2)}\n`);
        console.log(`  grid second ${tau}: block ${number}`);
        done = true;
        break;
      } catch (err) {
        console.warn(`${endpoint.name}: ${(err as Error).message}`);
      }
    }
    if (!done) fail(`no endpoint could record grid second ${tau}`);
  }
}

async function main() {
  const { options, endpoints } = parseOptions();
  if (options.grid !== undefined) return recordGrid(options, endpoints);
  if (options.block !== undefined) fixturePath(options, options.block); // fail before any RPC call
  for (const endpoint of endpoints) {
    let recorded: Awaited<ReturnType<typeof record>>;
    try {
      recorded = await record(endpoint, options);
    } catch (err) {
      console.warn(`${endpoint.name}: ${(err as Error).message}`);
      continue;
    }
    const { fixture, number } = recorded;
    const file = fixturePath(options, number);
    mkdirSync(options.out, { recursive: true });
    writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`  header: ${fixture.block.headerFieldCount} fields, keccak == ${fixture.block.hash}`);
    console.log(`  stateRoot ${fixture.block.stateRoot}; every proof verified against it`);
    for (const p of fixture.pools) {
      console.log(`  ${p.name}: tick ${p.slot0.tick}, liquidity ${p.liquidity.value}${p.stateViewChecked ? " (StateView agrees)" : ""}`);
    }
    console.log(`wrote ${relative(process.cwd(), file)}`);
    return;
  }
  console.error(
    "no endpoint could record the fixture. Public endpoints serve proofs only ~64-110 blocks back; set RH_RPC_URL to our node for older blocks.",
  );
  process.exit(1);
}

await main();
