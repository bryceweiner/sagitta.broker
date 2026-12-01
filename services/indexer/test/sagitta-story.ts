// A local fixture chain for the Sagitta handlers: the core's own events, encoded with the SDK's generated ABIs, for one
// Pool market's whole life (listing, referred and plain mints, a reading, a wallet transfer, a win, a lost redeem whose
// shares go to its refundTo and a loss, a claim, collectFees, a tip, an epoch roll and a convert, retire and freeze) and
// one Feed market (a skipped round and an applied one). The numbers follow the events, not the Market's math: the fold
// is checked against what the events say, and the live test checks it against state() on chain.
//
// Also the box API's tests' fixture (services/box/test imports it).

import { burnVaultAbi, marketAbi, marketFactoryAbi, registryAbi, sideTokenAbi } from "@sagitta/sdk";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionResult, type Abi, type AbiEvent, type Hex } from "viem";
import type { Address } from "../src/rpc";
import { FakeChain, type LogSpec } from "./fake-chain";

export const A = {
  registry: "0x00000000000000000000000000000000000e6157",
  factory: "0x000000000000000000000000000000000000fac7",
  burnVault: "0x00000000000000000000000000000000000b0bb1",
  marketImpl: "0x0000000000000000000000000000000000001111",
  sideImpl: "0x0000000000000000000000000000000000002222",
  market: "0x5a9177a00000000000000000000000000000c0de",
  up: "0x5a9177a0000000000000000000000000000000a1",
  down: "0x5a9177a0000000000000000000000000000000d1",
  down1: "0x00000000000000000000000000000000000000d2",
  coin: "0x39dbed3a2bd333467115de45665cc57f813c4571",
  pool: "0x00000000000000000000000000000000000000b1",
  feedMarket: "0x5a9177a00000000000000000000000000000feed",
  feedUp: "0x5a9177a0000000000000000000000000000000f1",
  feedDown: "0x5a9177a0000000000000000000000000000000f2",
  proxy: "0x00000000000000000000000000000000000f33d0",
  alice: "0x00000000000000000000000000000000000a11ce",
  bob: "0x0000000000000000000000000000000000000b0b",
  carol: "0x00000000000000000000000000000000000ca201",
  dave: "0x000000000000000000000000000000000000da7e",
  erin: "0x00000000000000000000000000000000000e1210",
  keeper: "0x000000000000000000000000000000000000beef",
} as const satisfies Record<string, Address>;

export const E = 10n ** 18n;
export const DUST = 1_000_000_000n;
export const T0 = 100n * E;
export const S1 = 8n * E;
export const ROUND_SKIPPED = (1n << 64n) | 5n;
export const ROUND_APPLIED = (1n << 64n) | 6n;
const ZERO = "0x0000000000000000000000000000000000000000";
const KEY = `0x${A.coin.slice(2).padStart(64, "0")}` as Hex;
const FEED_ID = `0x534147495454412e46454544${A.proxy.slice(2)}` as Hex;

/** One log of `eventName` from `address`, its indexed arguments as topics and the rest as data. */
export function logOf(abi: Abi, address: Address, eventName: string, args: Record<string, unknown>): LogSpec {
  const ev = abi.find((x): x is AbiEvent => x.type === "event" && x.name === eventName);
  if (!ev) throw new Error(`no event ${eventName}`);
  const indexed = Object.fromEntries(ev.inputs.filter((i) => i.indexed).map((i) => [i.name!, args[i.name!]]));
  const rest = ev.inputs.filter((i) => !i.indexed);
  return {
    address,
    topics: encodeEventTopics({ abi: [ev], eventName, args: indexed } as never) as Hex[],
    data: encodeAbiParameters(rest, rest.map((i) => args[i.name!])),
  };
}

const m = (event: string, args: Record<string, unknown>, at: Address = A.market) => logOf(marketAbi as Abi, at, event, args);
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

const info = (kind: number, side: number, amount: bigint, owner: Address, o: { referrer?: Address; refundTo?: Address; epoch?: number; ts: number }) => ({
  kind,
  side,
  amount,
  value: amount,
  commitTime: o.ts,
  anchor: 7,
  referrer: o.referrer ?? ZERO,
  refundTo: o.refundTo ?? owner,
  epoch: o.epoch ?? 0,
  // C3: the V4 proof fee the commit paid (none on these Pool and Feed markets)
  fee: 0n,
});

const exec = (kind: number, side: number, e: { shares: bigint; gross: bigint; fee: bigint; net: bigint; pots: [bigint, bigint]; epoch?: number; ts: number }) => ({
  kind,
  side,
  forced: false,
  shares: e.shares,
  gross: e.gross,
  fee: e.fee,
  net: e.net,
  navE36: 12_000_000_000_000_000n,
  readingTime: e.ts,
  upPot: e.pots[0],
  downPot: e.pots[1],
  epoch: e.epoch ?? 0,
});

function listing(market: Address, up: Address, down: Address, kind: 0 | 1, ts: number): LogSpec[] {
  const source = kind === 0 ? A.pool : A.proxy;
  const listingKey = kind === 0 ? KEY : FEED_ID;
  const symbol = kind === 0 ? "PONS" : "ETH";
  return [
    logOf(marketFactoryAbi as Abi, A.factory, "MarketCreated", {
      market,
      listingKey,
      source,
      created: {
        kind,
        source,
        coin: kind === 0 ? A.coin : ZERO,
        feedId: kind === 0 ? `0x${"0".repeat(64)}` : FEED_ID,
        listingKey,
        upToken: up,
        downToken: down,
        upOnRise: true,
        feedClass: 0,
        // C3: the listing's quote term (WETH for a Pool listing, 0 for a Feed)
        quote: ZERO,
        fee: kind === 0 ? 10_000 : 0,
        designated: kind === 0,
        symbol,
        upName: `${symbol} 100x UP`,
        upSymbol: `${symbol}UP`,
        downName: `${symbol} 100x DOWN`,
        downSymbol: `${symbol}DN`,
        upSalt: `0x${"1".repeat(64)}`,
        downSalt: `0x${"2".repeat(64)}`,
        version: 1,
        lister: A.alice,
      },
    }),
    logOf(registryAbi as Abi, A.registry, "MarketRegistered", {
      market,
      version: 1,
      listingKey,
      record: {
        listing: {
          market,
          kind,
          listingKey,
          source,
          coin: kind === 0 ? A.coin : ZERO,
          feedId: kind === 0 ? `0x${"0".repeat(64)}` : FEED_ID,
          upToken: up,
          downToken: down,
          lister: A.alice,
          underlying: ZERO,
          quote: ZERO,
        },
        version: 1,
        createdAt: ts,
        paused: false,
        sunset: false,
      },
    }),
    m("Seeded", { dust: DUST, tickWad: T0, time: ts - 2, obs: ts - 1 }, market),
  ];
}

// Pots after each step (the events carry them)
const P = {
  t0: [DUST + 2_400_000_000_000_000n + 96_000_000_000_000_000n, DUST + 400_000_000_000_000n] as [bigint, bigint],
  t1: [DUST + 98_400_000_000_000_000n + 200_000_000_000_000n, DUST + 400_000_000_000_000n + 49_200_000_000_000_000n] as [bigint, bigint],
  reading: [0n, 0n] as [bigint, bigint],
};
P.reading = [P.t1[0] + 10n ** 16n, P.t1[1] - 10n ** 16n];

/** The story: block -> logs, from block 1_001 of a FakeChain that starts at 1_000. */
export function story(chain: { startTs: number; first: number }): (b: number) => LogSpec[] {
  const ts = (b: number) => chain.startTs + (b - chain.first);
  return (b: number) => {
    const t = ts(b);
    switch (b) {
      case 1_001:
        return [logOf(registryAbi as Abi, A.registry, "VersionAdded", { version: 1, factory: A.factory, marketImpl: A.marketImpl, sideImpl: A.sideImpl })];
      case 1_003:
        return listing(A.market, A.up, A.down, 0, t);
      case 1_005:
        return [
          m("ReferrerBound", { recipient: A.alice, referrer: A.carol }),
          m("Committed", { id: 0n, owner: A.alice, recipient: A.alice, info: info(0, 0, 10n ** 17n, A.alice, { referrer: A.carol, ts: t }) }),
        ];
      case 1_008:
        return [
          m("Rebalanced", { time: t - 3, obs: t - 2, roundId: 0n, tickWad: T0 + E, duWad: E, upWins: true, paid: 0n, upPot: DUST, downPot: DUST }),
          m("Credited", { account: A.carol, id: 0n, reason: 1, amount: 400_000_000_000_000n }),
          m("SideLive", { side: 0, live: true, supply: S1 }),
          m("FeesAccrued", {
            id: 0n,
            referrer: A.carol,
            split: split(0, 0, { fee: 4n * 10n ** 15n, toOwnPot: 24n * 10n ** 14n, toOtherPot: 4n * 10n ** 14n, burn: 4n * 10n ** 14n, bountyShare: 4n * 10n ** 14n, executorBounty: 10n ** 14n, referrerAmount: 4n * 10n ** 14n }),
          }),
          m("Executed", { id: 0n, recipient: A.alice, beneficiary: A.keeper, execution: exec(0, 0, { shares: S1, gross: 10n ** 17n, fee: 4n * 10n ** 15n, net: 96n * 10n ** 15n, pots: P.t0, ts: t - 3 }) }),
          transfer(A.up, ZERO, A.alice, S1),
          m("Credited", { account: A.keeper, id: 0n, reason: 0, amount: 10n ** 14n }),
        ];
      case 1_010:
        return [m("Committed", { id: 1n, owner: A.bob, recipient: A.bob, info: info(0, 1, 5n * 10n ** 16n, A.bob, { ts: t }) })];
      case 1_012:
        return [
          m("SideLive", { side: 1, live: true, supply: 5n * E }),
          m("FeesAccrued", { id: 1n, referrer: ZERO, split: split(0, 1, { fee: 2n * 10n ** 15n, burn: 4n * 10n ** 14n, bountyShare: 2n * 10n ** 14n, executorBounty: 10n ** 14n }) }),
          m("Executed", { id: 1n, recipient: A.bob, beneficiary: A.keeper, execution: exec(0, 1, { shares: 5n * E, gross: 5n * 10n ** 16n, fee: 2n * 10n ** 15n, net: 48n * 10n ** 15n, pots: P.t1, ts: t - 2 }) }),
          transfer(A.down, ZERO, A.bob, 5n * E),
          m("Credited", { account: A.keeper, id: 1n, reason: 0, amount: 10n ** 14n }),
        ];
      case 1_015:
        return [m("Rebalanced", { time: t - 2, obs: t - 1, roundId: 0n, tickWad: T0 + 2n * E, duWad: E, upWins: true, paid: 10n ** 16n, upPot: P.reading[0], downPot: P.reading[1] })];
      case 1_016:
        return [transfer(A.up, A.alice, A.dave, 4n * E)];
      case 1_018:
        return [
          m("Committed", { id: 2n, owner: A.alice, recipient: A.alice, info: info(1, 0, 2n * E, A.alice, { ts: t }) }),
          transfer(A.up, A.alice, A.market, 2n * E),
        ];
      case 1_020:
        return [
          m("FeesAccrued", { id: 2n, referrer: ZERO, split: split(1, 0, { fee: 12n * 10n ** 14n, burn: 10n ** 14n, bountyShare: 10n ** 14n, executorBounty: 10n ** 14n }) }),
          m("Executed", { id: 2n, recipient: A.alice, beneficiary: A.keeper, execution: exec(1, 0, { shares: 2n * E, gross: 3n * 10n ** 16n, fee: 12n * 10n ** 14n, net: 288n * 10n ** 14n, pots: [P.reading[0] - 3n * 10n ** 16n, P.reading[1]], ts: t - 2 }) }),
          transfer(A.up, A.market, ZERO, 2n * E),
          m("Credited", { account: A.keeper, id: 2n, reason: 0, amount: 10n ** 14n }),
        ];
      case 1_022:
        return [
          m("Committed", { id: 3n, owner: A.dave, recipient: A.dave, info: info(1, 0, 4n * E, A.dave, { refundTo: A.erin, ts: t }) }),
          transfer(A.up, A.dave, A.market, 4n * E),
        ];
      case 1_025:
        return [m("Refunded", { id: 3n, to: A.erin, amount: 4n * E, reason: 4 }), transfer(A.up, A.market, A.erin, 4n * E)];
      case 1_026:
        return [
          m("Committed", { id: 4n, owner: A.erin, recipient: A.erin, info: info(1, 0, 4n * E, A.erin, { ts: t }) }),
          transfer(A.up, A.erin, A.market, 4n * E),
        ];
      case 1_027:
        return [
          m("FeesAccrued", { id: 4n, referrer: ZERO, split: split(1, 0, { fee: 16n * 10n ** 14n, burn: 10n ** 14n, bountyShare: 10n ** 14n, executorBounty: 10n ** 14n }) }),
          m("Executed", { id: 4n, recipient: A.erin, beneficiary: A.keeper, execution: exec(1, 0, { shares: 4n * E, gross: 416n * 10n ** 14n, fee: 16n * 10n ** 14n, net: 4n * 10n ** 16n, pots: [P.reading[0] - 7n * 10n ** 16n, P.reading[1]], ts: t - 1 }) }),
          transfer(A.up, A.market, ZERO, 4n * E),
          m("Credited", { account: A.keeper, id: 4n, reason: 0, amount: 10n ** 14n }),
          m("Claimed", { account: A.carol, to: A.carol, amount: 4n * 10n ** 14n }),
        ];
      case 1_028:
        return [m("FeesCollected", { amount: 14n * 10n ** 14n }), logOf(burnVaultAbi as Abi, A.burnVault, "Deposited", { from: A.market, amount: 14n * 10n ** 14n })];
      case 1_030:
        return [m("Donated", { from: A.bob, side: 1, amount: 10n ** 15n, upPot: P.reading[0] - 7n * 10n ** 16n, downPot: P.reading[1] + 10n ** 15n })];
      case 1_031:
        return [m("Committed", { id: 5n, owner: A.bob, recipient: A.bob, info: info(0, 1, 10n ** 17n, A.bob, { ts: t }) })];
      case 1_032:
        return [
          m("EpochRolled", { side: 1, epoch: 1, token: A.down1, rest: 5n * E, claim: 3n * E }),
          m("FeesAccrued", { id: 5n, referrer: ZERO, split: split(0, 1, { fee: 4n * 10n ** 15n, burn: 10n ** 14n, bountyShare: 10n ** 14n, executorBounty: 10n ** 14n }) }),
          m("Executed", { id: 5n, recipient: A.bob, beneficiary: A.keeper, execution: exec(0, 1, { shares: 2n * E, gross: 10n ** 17n, fee: 4n * 10n ** 15n, net: 96n * 10n ** 15n, pots: [P.reading[0] - 7n * 10n ** 16n, P.reading[1] + 10n ** 15n + 10n ** 17n], epoch: 1, ts: t - 1 }) }),
          transfer(A.down1, ZERO, A.bob, 2n * E),
          m("Credited", { account: A.keeper, id: 5n, reason: 0, amount: 10n ** 14n }),
        ];
      case 1_034:
        return [
          m("Converted", { account: A.bob, side: 1, fromEpoch: 0, toEpoch: 1, amount: 5n * E, shares: 3n * E }),
          transfer(A.down, A.bob, A.market, 5n * E),
          transfer(A.down, A.market, ZERO, 5n * E),
          transfer(A.down1, ZERO, A.bob, 3n * E),
        ];
      case 1_036:
        return [m("Retired", { retireTime: t })];
      case 1_038:
        return [m("Frozen", { reason: 0, upPot: 11n * 10n ** 15n, downPot: 9n * 10n ** 16n })];
      case 1_040:
        return listing(A.feedMarket, A.feedUp, A.feedDown, 1, t);
      case 1_042:
        return [m("ReadingSkipped", { roundId: ROUND_SKIPPED, reason: 2 }, A.feedMarket)];
      case 1_044:
        return [m("Rebalanced", { time: t - 61, obs: t - 1, roundId: ROUND_APPLIED, tickWad: 80n * E, duWad: -E, upWins: false, paid: 0n, upPot: DUST, downPot: DUST }, A.feedMarket)];
      default:
        return [];
    }
  };
}

/** A chain with the whole story mined, plus `extra` quiet blocks so the confirmations cap passes the last event. */
export function storyChain(extra = 60): FakeChain {
  const chain = new FakeChain(1_000);
  chain.mine(1_044 - 1_000 + extra, story(chain));
  return chain;
}

/** eth_call handlers for the markets' params() (the refresh's metadata read) and the coin's decimals(). */
export function storyContracts(): Map<string, (data: Hex) => Hex> {
  const params = () =>
    encodeFunctionResult({
      abi: marketAbi,
      functionName: "params",
      result: { registry: A.registry, burnVault: A.burnVault, weth: ZERO, dust: DUST, virtualShares: DUST, virtualAssets: DUST, minLiveSupply: 10n ** 12n, minMintFloor: 10n ** 14n },
    });
  const decimals = () => encodeAbiParameters([{ type: "uint8" }], [18]);
  return new Map([
    [A.market, params],
    [A.feedMarket, params],
    [A.coin, decimals],
  ]);
}
