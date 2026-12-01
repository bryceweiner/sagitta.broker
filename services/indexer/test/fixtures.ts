// Typed loaders for the recorded mainnet fixtures (scripts/record-fixtures.ts writes them; keyless, read-only).

import type { Hex, RpcLog } from "../src/rpc";

type Header = { number: string; hash: Hex; parentHash: Hex; timestamp: number };

export type V3Fixture = {
  chainId: number;
  pool: { address: Hex; token0: Hex; token1: Hex; fee: number; tickSpacing: number; coin: Hex; coinDecimals: number; symbol: string };
  range: { fromBlock: string; toBlock: string };
  logs: RpcLog[];
  headers: Header[];
  state: {
    block: string;
    sqrtPriceX96: string;
    tick: number;
    liquidity: string;
    quotes: {
      direction: "up" | "down";
      bps: number;
      sqrtPriceLimitX96: string;
      amountIn: string;
      sqrtPriceX96After: string;
      initializedTicksCrossed: number;
    }[];
  };
};

export type FeedFixture = {
  chainId: number;
  feed: {
    proxy: Hex;
    description: string;
    decimals: number;
    phaseId: number;
    aggregator: Hex;
    phases: { phase: number; aggregator: Hex }[];
    schedule: "crypto" | "us_equities_24/5";
    heartbeat: number;
  };
  range: { fromBlock: string; toBlock: string; fromTs?: number; toTs?: number };
  latestRoundData?: { block: string; roundId: string; answer: string; startedAt: string; updatedAt: string };
  logs: RpcLog[];
};

export type Eip2935Fixture = { chainId: number; headers: Header[]; direct: { number: string; hash: Hex } };

const load = <T>(name: string): T => JSON.parse(require("node:fs").readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")) as T;

export const loadV3Fixture = () => load<V3Fixture>("v3-pons-swaps.json");
export const loadEthUsdFixture = () => load<FeedFixture>("chainlink-eth-usd.json");
export const loadAaplWeekendFixture = () => load<FeedFixture>("chainlink-aapl-weekend.json");
export const loadEip2935Fixture = () => load<Eip2935Fixture>("eip2935.json");
