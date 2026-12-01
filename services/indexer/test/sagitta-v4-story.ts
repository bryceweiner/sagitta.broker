// A local fixture chain for the V4 handlers (C3): version 2's factory, the Registry's quote and proof-fee events, a V4
// market on its pool oracle (the roots and the oracle's readings), two mints whose reading pays its poster, a Lost
// mint and a Lost redeem (each with its forfeit), a Silent freeze that refunds a pending mint with its fee and settles a
// pending redeem Forced (its fee credited back), and the BurnVault's burner and a burn. The numbers follow the events,
// not the Market's math: the fold is checked against what the events say (sagitta-v4.test.ts).
//
// Also the box API's tests' fixture for V4 markets (services/box/test imports it).

import { burnVaultAbi, marketAbi, marketFactoryAbi, registryAbi, sideTokenAbi, v4BurnerAbi, v4PoolOracleAbi, v4StateRootsAbi } from "@sagitta/sdk";
import { decodeFunctionData, encodeFunctionResult, type Abi, type Hex } from "viem";
import type { Address } from "../src/rpc";
import { FakeChain, type LogSpec } from "./fake-chain";
import { A, DUST, E, logOf } from "./sagitta-story";

export const V = {
  factory: "0x000000000000000000000000000000000000fac4",
  roots: "0x0000000000000000000000000000000000004007",
  oracle: "0x0000000000000000000000000000000000000c1e",
  market: "0x5a9177a00000000000000000000000000000c0d4",
  up: "0x5a9177a0000000000000000000000000000000a4",
  down: "0x5a9177a0000000000000000000000000000000d4",
  burner: "0x000000000000000000000000000000000000b4e5",
  usdg: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
  usdgPool: "0x00000000000000000000000000000000000000b2",
  marketImpl: "0x0000000000000000000000000000000000003333",
  sideImpl: "0x0000000000000000000000000000000000004444",
} as const satisfies Record<string, Address>;

const ZERO = "0x0000000000000000000000000000000000000000";
const KEY = `0x${A.coin.slice(2).padStart(64, "0")}` as Hex;
export const POOL_KEY = { currency0: ZERO, currency1: A.coin, fee: 0, tickSpacing: 200, hooks: ZERO } as const;
export const POOL_ID = "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;

/** The proof fee (1.2e14 wei). */
export const F = 120_000_000_000_000n;
export const G0 = 10n ** 17n;
export const G1 = 5n * 10n ** 16n;
export const G2 = 2n * 10n ** 16n;
export const G4 = 10n ** 16n;
export const S0 = 8n * E;
export const S1 = 5n * E;
export const R3 = 2n * E;
export const FS3 = 4n * 10n ** 16n; // ceil(2% of R3)
export const ETH3 = 480_000_000_000_000n; // the slice's ETH at NAV (the event's number)
export const R5 = E;
export const SLICE2 = 400_000_000_000_000n; // ceil(2% of G2)
export const SQRT = 79_228_162_514_264_337_593_543_950_336n; // 2^96

const m = (event: string, args: Record<string, unknown>) => logOf(marketAbi as Abi, V.market, event, args);
const o = (event: string, args: Record<string, unknown>) => logOf(v4PoolOracleAbi as Abi, V.oracle, event, args);
const roots = (event: string, args: Record<string, unknown>) => logOf(v4StateRootsAbi as Abi, V.roots, event, args);
const transfer = (token: Address, from: Address, to: Address, amount: bigint) => logOf(sideTokenAbi as Abi, token, "Transfer", { from, to, amount });

const split = (kind: number, side: number, f: Partial<Record<string, bigint>>) => ({
  kind,
  side,
  fee: 0n,
  toOwnPot: 0n,
  toOtherPot: 0n,
  burn: 0n,
  bountyShare: 0n,
  executorBounty: 0n,
  referrerAmount: 0n,
  mechToBurn: 0n,
  ...f,
});

const info = (kind: number, side: number, amount: bigint, value: bigint, owner: Address, ts: number, fee: bigint) => ({
  kind,
  side,
  amount,
  value,
  commitTime: ts,
  anchor: 0,
  referrer: ZERO,
  refundTo: owner,
  epoch: 0,
  fee,
});

const exec = (kind: number, side: number, e: { shares: bigint; gross: bigint; fee: bigint; net: bigint; pots: [bigint, bigint]; ts: number; forced?: boolean }) => ({
  kind,
  side,
  forced: e.forced ?? false,
  shares: e.shares,
  gross: e.gross,
  fee: e.fee,
  net: e.net,
  navE36: 12_000_000_000_000_000n,
  readingTime: e.ts,
  upPot: e.pots[0],
  downPot: e.pots[1],
  epoch: 0,
});

export const P = {
  filled: [DUST + 96n * 10n ** 15n + 24n * 10n ** 14n, DUST + 48n * 10n ** 15n] as [bigint, bigint],
  frozen: [DUST + 9n * 10n ** 16n, DUST + 5n * 10n ** 16n] as [bigint, bigint],
  last: [DUST + 78n * 10n ** 15n, DUST + 5n * 10n ** 16n + 4n * 10n ** 14n] as [bigint, bigint],
};

/** Fees each settled ticket accrued to burn (the FeesAccrued numbers) and the executor bounties. */
export const BURN = { id0: 4n * 10n ** 14n + 3n * 10n ** 14n, id1: 2n * 10n ** 14n + 10n ** 14n, id5: 10n ** 14n };
export const BOUNTY = 10n ** 14n;

function listing(ts: number): LogSpec[] {
  return [
    logOf(marketFactoryAbi as Abi, V.factory, "MarketCreated", {
      market: V.market,
      listingKey: KEY,
      source: V.oracle,
      created: {
        kind: 2,
        source: V.oracle,
        coin: A.coin,
        feedId: `0x${"0".repeat(64)}`,
        listingKey: KEY,
        upToken: V.up,
        downToken: V.down,
        upOnRise: false,
        feedClass: 0,
        quote: ZERO,
        fee: 0,
        designated: false,
        symbol: "PONS",
        upName: "PONS 100x UP",
        upSymbol: "PONSUP",
        downName: "PONS 100x DOWN",
        downSymbol: "PONSDN",
        upSalt: `0x${"1".repeat(64)}`,
        downSalt: `0x${"2".repeat(64)}`,
        version: 2,
        lister: A.alice,
      },
    }),
    logOf(registryAbi as Abi, A.registry, "MarketRegistered", {
      market: V.market,
      version: 2,
      listingKey: KEY,
      record: {
        listing: {
          market: V.market,
          kind: 2,
          listingKey: KEY,
          source: V.oracle,
          coin: A.coin,
          feedId: `0x${"0".repeat(64)}`,
          upToken: V.up,
          downToken: V.down,
          lister: A.alice,
          underlying: ZERO,
          quote: ZERO,
        },
        version: 2,
        createdAt: ts,
        paused: false,
        sunset: false,
      },
    }),
    m("Seeded", { dust: DUST, tickWad: 1000n * E, time: ts - 1, obs: ts - 1 }),
  ];
}

/** The V4 story: block -> logs, from block 1_001 of a FakeChain that starts at 1_000. */
export function v4Story(chain: { startTs: number; first: number }): (b: number) => LogSpec[] {
  const ts = (b: number) => chain.startTs + (b - chain.first);
  return (b: number) => {
    const t = ts(b);
    switch (b) {
      case 1_001:
        return [logOf(registryAbi as Abi, A.registry, "VersionAdded", { version: 2, factory: V.factory, marketImpl: V.marketImpl, sideImpl: V.sideImpl })];
      case 1_002:
        return [
          logOf(registryAbi as Abi, A.registry, "ProofFeeSet", { proofFee: F }),
          logOf(registryAbi as Abi, A.registry, "QuoteSet", { token: V.usdg, listable: true }),
          logOf(registryAbi as Abi, A.registry, "QuotePoolPinned", { coin: A.coin, quote: V.usdg, pool: V.usdgPool }),
        ];
      case 1_003:
        return [
          roots("PoolOracleDeployed", { poolId: POOL_ID, oracle: V.oracle, key: POOL_KEY }),
          roots("RootPosted", { tau: t - 1, blockNumber: 50_000n, blockHash: `0x${"a".repeat(64)}`, storageRoot: `0x${"b".repeat(64)}`, poster: A.alice }),
          o("ReadingPosted", { tau: t - 1, tick: 1000, sqrtPriceX96: SQRT, poster: A.alice }),
          ...listing(t),
        ];
      case 1_005:
        return [
          m("Committed", { id: 0n, owner: A.alice, recipient: A.alice, info: info(0, 0, G0, G0, A.alice, t, F) }),
          m("Committed", { id: 1n, owner: A.bob, recipient: A.bob, info: info(0, 1, G1, G1, A.bob, t, F) }),
        ];
      case 1_007: {
        const tau = ts(1_005) + 1;
        return [
          roots("RootPosted", { tau, blockNumber: 50_010n, blockHash: `0x${"c".repeat(64)}`, storageRoot: `0x${"d".repeat(64)}`, poster: A.keeper }),
          o("ReadingPosted", { tau, tick: 1010, sqrtPriceX96: SQRT + 1n, poster: A.keeper }),
          m("Credited", { account: A.keeper, id: 0n, reason: 4, amount: 2n * F }),
          m("ProofFeesPaid", { tau, poster: A.keeper, tickets: 2n, amount: 2n * F }),
          m("Rebalanced", { time: tau, obs: tau, roundId: 0n, tickWad: 1010n * E, duWad: 10n * E, upWins: false, paid: 0n, upPot: DUST, downPot: DUST }),
          m("SideLive", { side: 0, live: true, supply: S0 }),
          m("FeesAccrued", { id: 0n, referrer: ZERO, split: split(0, 0, { fee: 4n * 10n ** 15n, toOwnPot: 24n * 10n ** 14n, burn: 4n * 10n ** 14n, bountyShare: 4n * 10n ** 14n, executorBounty: BOUNTY }) }),
          m("Executed", { id: 0n, recipient: A.alice, beneficiary: A.keeper, execution: exec(0, 0, { shares: S0, gross: G0, fee: 4n * 10n ** 15n, net: 96n * 10n ** 15n, pots: [P.filled[0], DUST], ts: tau }) }),
          transfer(V.up, ZERO, A.alice, S0),
          m("SideLive", { side: 1, live: true, supply: S1 }),
          m("FeesAccrued", { id: 1n, referrer: ZERO, split: split(0, 1, { fee: 2n * 10n ** 15n, burn: 2n * 10n ** 14n, bountyShare: 2n * 10n ** 14n, executorBounty: BOUNTY }) }),
          m("Executed", { id: 1n, recipient: A.bob, beneficiary: A.keeper, execution: exec(0, 1, { shares: S1, gross: G1, fee: 2n * 10n ** 15n, net: 48n * 10n ** 15n, pots: P.filled, ts: tau }) }),
          transfer(V.down, ZERO, A.bob, S1),
          m("Credited", { account: A.keeper, id: 1n, reason: 0, amount: 2n * BOUNTY }),
        ];
      }
      case 1_009:
        return [m("Committed", { id: 2n, owner: A.carol, recipient: A.carol, info: info(0, 0, G2, G2, A.carol, t, F) })];
      case 1_011:
        // nobody posted id 2's target; a later reading makes it Lost
        return [
          o("ReadingPosted", { tau: t - 1, tick: 1020, sqrtPriceX96: SQRT + 2n, poster: A.dave }),
          m("Forfeited", { id: 2n, ethToBurn: SLICE2 + F, sharesForfeited: 0n, proofFee: F }),
          m("Refunded", { id: 2n, to: A.carol, amount: G2 - SLICE2, reason: 4 }),
        ];
      case 1_013:
        return [
          m("Committed", { id: 3n, owner: A.alice, recipient: A.alice, info: info(1, 0, R3, 24n * 10n ** 15n, A.alice, t, F) }),
          transfer(V.up, A.alice, V.market, R3),
        ];
      case 1_015:
        return [
          o("ReadingPosted", { tau: t - 1, tick: 1030, sqrtPriceX96: SQRT + 3n, poster: A.dave }),
          m("Forfeited", { id: 3n, ethToBurn: ETH3 + F, sharesForfeited: FS3, proofFee: F }),
          m("Refunded", { id: 3n, to: A.alice, amount: R3 - FS3, reason: 4 }),
          transfer(V.up, V.market, ZERO, FS3),
          transfer(V.up, V.market, A.alice, R3 - FS3),
        ];
      case 1_017:
        return [
          m("Committed", { id: 4n, owner: A.bob, recipient: A.bob, info: info(0, 1, G4, G4, A.bob, t, F) }),
          m("Committed", { id: 5n, owner: A.alice, recipient: A.alice, info: info(1, 0, R5, 12n * 10n ** 15n, A.alice, t, F) }),
          transfer(V.up, A.alice, V.market, R5),
        ];
      case 1_019:
        // the head's target never came: Silent; the pending mint refunds gross + fee, the redeem settles Forced
        return [
          m("Frozen", { reason: 1, upPot: P.frozen[0], downPot: P.frozen[1] }),
          m("Refunded", { id: 4n, to: A.bob, amount: G4 + F, reason: 0 }),
          m("Credited", { account: A.alice, id: 5n, reason: 5, amount: F }),
          m("FeesAccrued", { id: 5n, referrer: ZERO, split: split(1, 0, { fee: 5n * 10n ** 14n, toOtherPot: 4n * 10n ** 14n, burn: 10n ** 14n, bountyShare: 0n }) }),
          m("Executed", { id: 5n, recipient: A.alice, beneficiary: A.keeper, execution: exec(1, 0, { shares: R5, gross: 12n * 10n ** 15n, fee: 5n * 10n ** 14n, net: 115n * 10n ** 14n, pots: P.last, ts: ts(1_007), forced: true }) }),
          transfer(V.up, V.market, ZERO, R5),
        ];
      case 1_021:
        return [
          logOf(burnVaultAbi as Abi, A.burnVault, "BurnerSet", { burner: V.burner }),
          logOf(burnVaultAbi as Abi, A.burnVault, "MaxSpendSet", { maxSpend: 6n * 10n ** 15n }),
          logOf(burnVaultAbi as Abi, A.burnVault, "Deposited", { from: V.market, amount: 2n * 10n ** 17n }),
        ];
      case 1_023:
        // the burn credits its four grid readings' posters first (three the keeper's, one alice's), then buys
        return [
          ...GRID_TAUS.map((tau, i) => logOf(burnVaultAbi as Abi, A.burnVault, "GridFeeCredited", { tau, poster: i === 3 ? A.alice : A.keeper, amount: GRID_FEE })),
          logOf(v4BurnerAbi as Abi, V.burner, "Burned", { ethIn: 5n * 10n ** 15n, tokensOut: 7n * 10n ** 21n }),
          logOf(burnVaultAbi as Abi, A.burnVault, "BoughtAndBurned", { caller: A.keeper, burner: V.burner, ethSpent: 5n * 10n ** 15n, burned: 7n * 10n ** 21n, minOut: 6n * 10n ** 21n, floorOut: 6n * 10n ** 21n }),
        ];
      case 1_025:
        // the keeper collects its three
        return [logOf(burnVaultAbi as Abi, A.burnVault, "Claimed", { account: A.keeper, to: A.keeper, amount: 3n * GRID_FEE })];
      default:
        return [];
    }
  };
}

/** The BurnVault's grid fee, and the grid seconds the story's burn pays. */
export const GRID_FEE = 160_000_000_000_000n;
export const GRID_TAUS = [1_800_000_599n, 1_799_999_999n, 1_799_999_399n, 1_799_998_799n];

/** A chain with the V4 story mined, plus `extra` quiet blocks. */
export function v4StoryChain(extra = 60): FakeChain {
  const chain = new FakeChain(1_000);
  chain.mine(1_023 - 1_000 + extra, v4Story(chain));
  return chain;
}

/** eth_call handlers: the V4 market's params() and config(), the oracle's key(), the coin's decimals(). */
export function v4StoryContracts(): Map<string, (data: Hex) => Hex> {
  const market = (data: Hex): Hex => {
    const fn = decodeFunctionData({ abi: marketAbi, data }).functionName;
    if (fn === "params") {
      return encodeFunctionResult({
        abi: marketAbi,
        functionName: "params",
        result: { registry: A.registry, burnVault: A.burnVault, weth: ZERO, dust: DUST, virtualShares: DUST, virtualAssets: DUST, minLiveSupply: 10n ** 12n, minMintFloor: 10n ** 14n },
      });
    }
    if (fn === "config") {
      return encodeFunctionResult({
        abi: marketAbi,
        functionName: "config",
        result: {
          factory: V.factory,
          kind: 2,
          source: V.oracle,
          coin: A.coin,
          upToken: V.up,
          downToken: V.down,
          upOnRise: false,
          feedClass: 0,
          minRedeem: 5_000_000_000_000n,
          execBountyCap: 300_000_000_000_000n,
          pushStipend: 50_000,
          version: 2,
          proofFee: F,
          quote: ZERO,
        },
      });
    }
    throw new Error(`no ${fn} here`);
  };
  const key = () => encodeFunctionResult({ abi: v4PoolOracleAbi, functionName: "key", result: POOL_KEY });
  const decimals = () => encodeFunctionResult({ abi: [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] }] as const, functionName: "decimals", result: 18 });
  return new Map<string, (data: Hex) => Hex>([
    [V.market, market],
    [V.oracle, key],
    [A.coin, decimals],
  ]);
}
