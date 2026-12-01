// The P0.5 scout's pool set and pull window (Robinhood Chain mainnet, chain 4663).

import { TOKENS } from "@sagitta/config";

export type Quote = "WETH" | "USDG";

export type PoolSpec = {
  /** Short label used in file names and charts. */
  readonly name: string;
  readonly address: `0x${string}`;
  readonly pair: string;
  /** Swap fee in pips (1e-6). */
  readonly fee: number;
  readonly quote: Quote;
  /** Scout classification: Pons V1 coin, other memecoin, WETH/USDG reference, or RH stock token. */
  readonly kind: "pons" | "meme" | "major" | "stock";
};

export const POOLS: readonly PoolSpec[] = [
  { name: "PONS", address: "0x10CC6BD38112cAc182db90B6a71d8Bb5939526bA", pair: "PONS/WETH", fee: 10_000, quote: "WETH", kind: "pons" },
  { name: "DELTA", address: "0xd64fbda67e1015df43fa5e49f02ca844729e5f94", pair: "DELTA/WETH", fee: 10_000, quote: "WETH", kind: "pons" },
  { name: "HMM", address: "0x2b0d0183d017c58b924401ca8ac362f6e01f0e9e", pair: "HMM/WETH", fee: 10_000, quote: "WETH", kind: "pons" },
  { name: "FUGUI", address: "0xec52a53d7aa278b2027c83449b425cde8ff8015b", pair: "FUGUI/WETH", fee: 10_000, quote: "WETH", kind: "pons" },
  { name: "TYGR", address: "0x94fc447f9e93b05af8ad8fbcac3549508cda0346", pair: "TYGR/WETH", fee: 10_000, quote: "WETH", kind: "pons" },
  { name: "CASHCAT", address: "0xa70fc67c9f69da90b63a0e4c05d229954574e313", pair: "CASHCAT/WETH", fee: 10_000, quote: "WETH", kind: "meme" },
  { name: "WETHUSDG", address: "0x69bfaf19c9f377bb306a89aed9f6b07e2c1a8d9a", pair: "WETH/USDG", fee: 500, quote: "USDG", kind: "major" },
  { name: "NVDA", address: "0xd4eb21209c4d6093f80b5b84f5c45cc093ea14a3", pair: "NVDA/USDG", fee: 500, quote: "USDG", kind: "stock" },
  { name: "CRCL", address: "0x654e4143e82a5824445ade0824351c2a9acd95a8", pair: "CRCL/USDG", fee: 3_000, quote: "USDG", kind: "stock" },
  { name: "MSTR", address: "0x17578c0e0d15da44f31677263114f71ae76653ea", pair: "MSTR/USDG", fee: 10_000, quote: "USDG", kind: "stock" },
];

export const QUOTE_ADDRESS: Record<Quote, `0x${string}`> = { WETH: TOKENS.weth, USDG: TOKENS.usdg };
export const QUOTE_DECIMALS: Record<Quote, number> = { WETH: 18, USDG: 6 };

/** The WETH/USDG 0.05% pool doubles as QuoteDepth's TWAP leg. */
export const REFERENCE_POOL = "WETHUSDG";

/**
 * The pull. Logs run from the first pool's creation (CASHCAT's PoolCreated, block 88,836, 2026-06-18) so every pool's
 * replay starts at its own Initialize event with an empty profile. Hourly archive samples run from 2026-08-15 00:00 UTC
 * (k = 0 at fromBlock − 1) to 2026-11-03 00:00 UTC (k = 1,920 at block 104,623,432); they validate the rebuild.
 */
export const WINDOW = {
  /** Earliest PoolCreated among POOLS (CASHCAT). */
  historyFromBlock: 88_836,
  fromBlock: 36_666_993,
  toBlock: 104_623_299,
  fromTs: Date.UTC(2026, 7, 15) / 1000,
  toTs: Date.UTC(2026, 10, 3) / 1000,
  /** Calibration core: Sep 4 to Nov 3. Results are also reported for each pool's earlier life (PERIODS). */
  coreFromBlock: 53_821_289,
  /** BACKTEST_CORE_FROM_TS moves the core start, for dry runs on a partial pull. */
  coreFromTs: Number(process.env.BACKTEST_CORE_FROM_TS ?? Date.UTC(2026, 8, 4) / 1000),
} as const;

/** Scoring periods: each pool's early life (first covered hour to Aug 15), the lead-in (Aug 15 to Sep 4), the core. */
export const PERIODS = [
  { name: "early", from: 0, to: WINDOW.fromTs },
  { name: "leadin", from: WINDOW.fromTs, to: WINDOW.coreFromTs },
  { name: "core", from: WINDOW.coreFromTs, to: Number.POSITIVE_INFINITY },
] as const;
export type PeriodName = (typeof PERIODS)[number]["name"] | "all";
export const periodOf = (t: number): "early" | "leadin" | "core" => (t < WINDOW.fromTs ? "early" : t < WINDOW.coreFromTs ? "leadin" : "core");

/** Chainlink ETH/USD on Robinhood Chain: the proxy and its current aggregator (AnswerUpdated source). */
export const CHAINLINK_ETH_USD = {
  proxy: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9",
  aggregator: "0x6091e64eb7138eef066a80fd3a0d7427b91f2721",
  decimals: 8,
} as const;

export const poolIndex = (name: string): number => {
  const i = POOLS.findIndex((p) => p.name === name);
  if (i < 0) throw new Error(`unknown pool ${name}`);
  return i;
};
