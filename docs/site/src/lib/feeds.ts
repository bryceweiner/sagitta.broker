// The Chainlink feeds the Chainlink markets follow: every crypto push feed Chainlink publishes on Solana (its equity
// feeds, a stock's on an exchange's hours, are left out), each relayed onto Elysium by the price signers as a feed of its
// own. The list, the decimals and Chainlink's published heartbeat and
// deviation are the Solana line's snapshot of Chainlink's directory and the feed accounts
// (packages/config/src/sol-chainlink.ts there, read at slot 476008895 on 2026-12-01). Addresses never go here: the
// relayed feeds' addresses come with the deployment record (src/lib/deployments.ts). src/lib/params.test.ts holds this
// list to packages/config/src/sol-chainlink.ts whenever that file is in the checkout.

export type FeedClass = "crypto" | "stablecoin" | "exchange-rate";

export interface ChainlinkFeed {
  /** The side tokens' stem: a USD price feed by its asset, a ratio by both sides' first asset and XR. */
  readonly key: string;
  /** Chainlink's name for the feed. */
  readonly name: string;
  readonly decimals: number;
  readonly class: FeedClass;
  /** Chainlink's published heartbeat, in seconds. */
  readonly heartbeat: number;
  /** Chainlink's published deviation threshold, in percent. */
  readonly deviationPct: number;
}

/** When the list was read. */
export const CHAINLINK_SNAPSHOT = { slot: 476_008_895, at: "2026-12-01T03:09:34.000Z" } as const;

export const CHAINLINK_FEEDS: readonly ChainlinkFeed[] = [
  { key: "USDAI", name: "USDAI / USD", decimals: 8, class: "stablecoin", heartbeat: 600, deviationPct: 0.05 },
  { key: "SYRUPUSDCXR", name: "SYRUPUSDC-USDC Exchange Rate", decimals: 6, class: "exchange-rate", heartbeat: 180, deviationPct: 0.05 },
  { key: "BTC", name: "BTC / USD", decimals: 8, class: "crypto", heartbeat: 180, deviationPct: 0.5 },
  { key: "EURC", name: "EURC / USD", decimals: 8, class: "stablecoin", heartbeat: 180, deviationPct: 0.3 },
  { key: "SOLVBTCXR", name: "SOLVBTC-BTC Exchange Rate", decimals: 18, class: "exchange-rate", heartbeat: 300, deviationPct: 0.01 },
  { key: "OUSD", name: "OUSD / USD", decimals: 8, class: "stablecoin", heartbeat: 480, deviationPct: 0.5 },
  { key: "LBTCXR", name: "LBTC-BTC Exchange Rate", decimals: 8, class: "exchange-rate", heartbeat: 180, deviationPct: 0.05 },
  { key: "SOL", name: "SOL / USD", decimals: 8, class: "crypto", heartbeat: 180, deviationPct: 0.5 },
  { key: "REUSDXR", name: "REUSD / USD Exchange Rate", decimals: 18, class: "exchange-rate", heartbeat: 600, deviationPct: 1e-7 },
  { key: "SUSDAIXR", name: "SUSDAI / USDAI Exchange Rate", decimals: 18, class: "exchange-rate", heartbeat: 480, deviationPct: 0.05 },
  { key: "JLP", name: "JLP / USD", decimals: 8, class: "crypto", heartbeat: 180, deviationPct: 0.5 },
  { key: "JUP", name: "JUP / USD", decimals: 8, class: "crypto", heartbeat: 180, deviationPct: 1.5 },
  { key: "WBTC", name: "WBTC / USD", decimals: 8, class: "crypto", heartbeat: 180, deviationPct: 0.5 },
];

/** The site's word for each class. */
export const FEED_KIND: Readonly<Record<FeedClass, string>> = { crypto: "Crypto", stablecoin: "Stablecoin", "exchange-rate": "Exchange rate" };

/** The board's order: crypto, then stablecoins, then exchange rates, each by name. */
const ORDER: Readonly<Record<FeedClass, number>> = { crypto: 0, stablecoin: 1, "exchange-rate": 2 };
export const FEEDS_IN_ORDER: readonly ChainlinkFeed[] = [...CHAINLINK_FEEDS].sort(
  (a, b) => ORDER[a.class] - ORDER[b.class] || a.name.localeCompare(b.name),
);

/** The feeds of one class. */
export const feedsOf = (c: FeedClass) => FEEDS_IN_ORDER.filter((f) => f.class === c);

/** A heartbeat as the table prints it: 180 → "3 min", 45 → "45 s". */
export const heartbeatText = (s: number) => (s % 60 === 0 ? `${s / 60} min` : `${s} s`);
