// Who earns the swap fee a push pays on a Pons V1 pool (core.md D-62, Q-18, OD-33). Read-only eth_call.
//
//   bun src/pons.ts
//
// For each Pons V1 coin in POOLS: the factory's launch record (positionId), the locked NPM position (range and
// liquidity), its owner (the factory's locker), the locker's protocol share of the position's fees and the coin's fee
// redirect. Writes backtest/data/pons/locked.json; push.ts turns it into the fee recipient's share s of each push's
// fee: s = (1 − protocolShare)·L_locked / L_inRange while the locked range holds the live tick.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionResult, encodeFunctionData, type Hex, parseAbi } from "viem";
import { scrub } from "./env";
import { POOLS } from "./pools";
import { hex, orbitflare, Rpc } from "./rpc";
import { loadMetaFile } from "./state";

export const PONS_DIR = join(import.meta.dir, "..", "data", "pons");

/** Pons V1 factories (CLAUDE task brief): PONS launched on the legacy one, the other four on the active one. */
export const PONS_FACTORY = {
  legacy: "0x0c37a24F5D23A486FA692d1500881d698B1F77a4",
  active: "0xA5aAb3F0c6EeadF30Ef1D3Eb997108E976351feB",
} as const;
const FACTORY_OF: Record<string, keyof typeof PONS_FACTORY> = { PONS: "legacy", DELTA: "active", HMM: "active", FUGUI: "active", TYGR: "active" };
const NPM = "0x73991a25C818Bf1F1128dEAaB1492D45638DE0D3";

const FACTORY_ABI = parseAbi(["function locker() view returns (address)"]);
const LOCKER_ABI = parseAbi([
  "function tokenProtocolFeeShares(address) view returns (uint256)",
  "function feeRedirects(address) view returns (address)",
  "function protocolFeeRecipient() view returns (address)",
]);
const NPM_ABI = parseAbi([
  "function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function ownerOf(uint256) view returns (address)",
]);

export type LockedPosition = {
  pool: string;
  coin: string;
  factory: string;
  locker: string;
  positionId: string;
  tickLower: number;
  tickUpper: number;
  liquidity: string;
  owner: string;
  /** The locker's protocol cut of the position's fees, as a fraction (rawProtocolShare is the percent it returns). */
  protocolShare: number;
  rawProtocolShare: string;
  feeRedirect: string;
  block: number;
};

async function call<T>(rpc: Rpc, to: string, data: Hex, block: number, decode: (d: Hex) => T): Promise<T> {
  const { result } = await rpc.call<Hex>("eth_call", [{ to, data }, hex(block)]);
  return decode(result);
}

async function main() {
  const rpc = new Rpc(orbitflare());
  const meta = loadMetaFile();
  const { result: head } = await rpc.call<string>("eth_blockNumber", []);
  const block = Number.parseInt(head, 16) - 20;
  const out: LockedPosition[] = [];
  for (const [i, spec] of POOLS.entries()) {
    const which = FACTORY_OF[spec.name];
    if (!which) continue;
    const m = meta[i]!;
    const coin = m.quoteIsToken0 ? m.token1 : m.token0;
    const factory = PONS_FACTORY[which];
    const locker = await call(rpc, factory, encodeFunctionData({ abi: FACTORY_ABI, functionName: "locker" }), block, (d) =>
      decodeFunctionResult({ abi: FACTORY_ABI, functionName: "locker", data: d }) as string,
    );
    // getLaunchedToken(address): the record's fifth word is positionId (token, deployer, pairedToken, positionManager,
    // positionId, ...), on both V1 factories.
    const rec = await call(rpc, factory, `0x3cf28b5a${coin.slice(2).padStart(64, "0")}` as Hex, block, (d) => d);
    const word = (j: number) => BigInt(`0x${rec.slice(2 + 64 * j, 2 + 64 * (j + 1))}`);
    // The record is a static tuple, so it is returned inline; positionManager must be the NPM.
    const pm = `0x${word(3).toString(16).padStart(40, "0")}`;
    const positionId = word(4);
    if (pm.toLowerCase() !== NPM.toLowerCase()) throw new Error(`${spec.name}: unexpected launch record (positionManager ${pm})`);
    const pos = await call(rpc, NPM, encodeFunctionData({ abi: NPM_ABI, functionName: "positions", args: [positionId] }), block, (d) =>
      decodeFunctionResult({ abi: NPM_ABI, functionName: "positions", data: d }),
    );
    const owner = await call(rpc, NPM, encodeFunctionData({ abi: NPM_ABI, functionName: "ownerOf", args: [positionId] }), block, (d) =>
      decodeFunctionResult({ abi: NPM_ABI, functionName: "ownerOf", data: d }) as string,
    );
    let raw = 0n;
    let redirect = "0x0000000000000000000000000000000000000000";
    try {
      raw = await call(rpc, locker, encodeFunctionData({ abi: LOCKER_ABI, functionName: "tokenProtocolFeeShares", args: [coin as `0x${string}`] }), block, (d) =>
        decodeFunctionResult({ abi: LOCKER_ABI, functionName: "tokenProtocolFeeShares", data: d }) as bigint,
      );
      redirect = await call(rpc, locker, encodeFunctionData({ abi: LOCKER_ABI, functionName: "feeRedirects", args: [coin as `0x${string}`] }), block, (d) =>
        decodeFunctionResult({ abi: LOCKER_ABI, functionName: "feeRedirects", data: d }) as string,
      );
    } catch (err) {
      console.log(`${spec.name}: locker share read failed: ${scrub(err).slice(0, 160)}`);
    }
    // A percent: FeesClaimed events on both lockers split each claim 90/10 (PONS, legacy locker) and 70/30 (HMM,
    // active locker) between the coin's fee recipient and the protocol, matching raw values 10 and 30.
    if (raw > 100n) throw new Error(`${spec.name}: protocol share ${raw} is not a percent`);
    const share = Number(raw) / 100;
    const row: LockedPosition = {
      pool: spec.address,
      coin,
      factory,
      locker,
      positionId: positionId.toString(),
      tickLower: Number(pos[5]),
      tickUpper: Number(pos[6]),
      liquidity: pos[7].toString(),
      owner,
      protocolShare: share,
      rawProtocolShare: raw.toString(),
      feeRedirect: redirect,
      block,
    };
    out.push(row);
    console.log(`${spec.name}: position ${row.positionId} [${row.tickLower}, ${row.tickUpper}) L ${row.liquidity} owner ${owner === locker ? "locker" : owner} protocol share ${share} (raw ${raw})`);
  }
  mkdirSync(PONS_DIR, { recursive: true });
  writeFileSync(join(PONS_DIR, "locked.json"), JSON.stringify(out, null, 1));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(scrub(err));
    process.exit(1);
  });
}
