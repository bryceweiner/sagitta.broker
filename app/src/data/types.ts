// The site's own view model, adapted to EVM: pots, fees and payouts in HYPE (wei strings; the API's `*_hype` numbers),
// and markets with `kind`, `status` and the oracle block. On Elysium every market is priced by relayed rounds: a stock
// token's own market (`kind: "stock"`, from the Solana line) or a copied Chainlink round (`kind: "feed"`), and each says
// how its prices are made (`badge`) and where its next reading stands (`reading`). The pool kind stays for the market
// kinds no Elysium market uses. In api mode ./api.ts builds these from packages/api-types' responses (validated against
// its zod schemas) and the chain's own views (@sagitta/sdk); the mock board builds them from its simulation. Pages read
// only these. Memecoins (docs/decisions.md, "Elysium memecoins") carry their origin chain (`origin`): a Pump.fun or Pons
// coin is a relayed feed market on its pool feed, priced in its quote (SOL, ETH), a Montra coin a v4 pool market in HYPE.

import type { OriginKey } from "@sagitta/config/origins";
import type { MarketCategory } from "@sagitta/sdk";

export type Address = `0x${string}`;
export type Hash = `0x${string}`;
/** 0 is UP, 1 is DOWN. */
export type Side = 0 | 1;
export const SIDE = ["UP", "DOWN"] as const;
export const SIDE_SYMBOL = ["UP", "DN"] as const;

/**
 * stock: a tokenized stock or ETF (one token of one issuer), priced from the token's own market through its relayed
 * feed. feed: a crypto feed, its Chainlink rounds relayed. pool: a memecoin on its canonical pool (a Uniswap V3 pool's
 * stored observations, or proven prices of past seconds of a Uniswap v4 pool), a kind no Elysium market uses.
 */
export type MarketKind = "pool" | "feed" | "stock";
/** How a market's readings are made: every market carries one. */
export type Badge = "history" | "relayed" | "chainlink";
/** A stock token's issuer. */
export type Issuer = "xstocks" | "ondo" | "backpack";
/** A stock's own trading session; null for tokens that trade around the clock. */
export type StockSession = "open" | "closed" | "weekend";
/** What a market trades, stocks first (@sagitta/sdk MARKET_CATEGORIES). */
export type Category = MarketCategory;
export type MarketStatus = "active" | "paused" | "sunset" | "frozen";

/** One price reading: an applied oracle point. Stocks and feeds quote USD, pool markets HYPE per coin. */
export type Pt = { ts: number; price: number };

export type SideView = {
  /** `<SYM>UP` / `<SYM>DN` */
  symbol: string;
  /** The side token's name, as the API gives it: `Sagitta <SYM> UP` (`<SYM> 100× UP` until the box has read it) */
  name: string;
  /** The side token: a plain ERC-20 at a CREATE2 address. */
  token: Address;
  /** The side's pot, wei. */
  pot: string;
  /** Shares outstanding, base units (18 decimals). */
  supply: string;
  /** HYPE per share at the pot's NAV, before the 4% out. */
  nav: number;
  /** 100 × the other pot ÷ this pot. Infinity when this pot is empty and the other is not; NaN when both are empty. */
  leverage: number;
  /** Real supply at or above MIN_LIVE_SUPPLY. A side below it takes no moves and no funding share. */
  live: boolean;
};

export type PoolOracle = {
  kind: "pool";
  /** uniswap-v3: the pool's stored observations; uniswap-v4: proven prices of past seconds (MarketView.v4 has the terms). */
  venue: "uniswap-v3" | "uniswap-v4";
  /** V3: the coin's canonical pool (V3Factory.getPool(coin, WETH, 10000)). v4: the pool's V4PoolOracle. */
  pool: Address;
  /** The V3 pool's fee tier; 0 for a v4 pool (the API does not carry its fee). */
  feeBps: number;
  /** What prices are in: HYPE, or a quote token's symbol (USDG, CBBTC) for a market priced against that token. */
  quote: string;
  /** A quote market's quote token; null when the market is priced in HYPE. Pots, fees and payouts are HYPE either way. */
  quoteToken: Address | null;
  /** Reference only: a quote market's newest price in HYPE, at Chainlink's USD prices. The market never reads it. */
  refEth: number | null;
  /** Observation slots the pool keeps; 0 while unreported. */
  cardinality: number;
  /** When the pool last wrote an observation (a swap, or a touch). */
  lastObsTs: number;
  /** Depth, shown as the manipulation cost (core.md §11.3) and never enforced. */
  depth: PoolDepth;
};

/** The manipulation cost the API computes each block from the pool's thinnest tick profile of the last 24 h. Wei. */
export type PoolDepth = {
  /** In-range WETH-side virtual reserve; null while the API does not report it. */
  eth: string | null;
  /** Q: the quote that moves the pool 1% in its cheaper direction; null while unmeasured. */
  move1pctEth: string | null;
  /** The round-trip fee of a 1% push held across an observation, 2f/(1 − f)·Q. */
  pushCostEth: string | null;
  /** a = 2f/((1 − f)·0.96)·Q: a losing pot above this pays a holder of the other side who pushes the pool. */
  pushableAboveEth: string | null;
  /** Null while unreported. */
  lockedPct: number | null;
  verified: boolean;
};

/** A 24/5 feed's market hours, from the API: whether rounds are expected now, why not, and when that next changes. */
export type FeedSession = {
  open: boolean;
  /** The next open or close, unix seconds; null for 24/7. */
  next: number | null;
  why: "weekend" | "holiday" | null;
  /** The holiday this closure includes, if any ("Thanksgiving"). */
  holiday: string | null;
};

export type FeedOracle = {
  kind: "feed";
  venue: "chainlink";
  /** The feed the market reads: on Elysium a relayed feed copying a Chainlink feed's rounds. */
  feed: Address;
  /** "BTC / USD" */
  pair: string;
  /** The unit of the feed's prices: USD, or an exchange-rate feed's other token (BTC for LBTC/BTC), as the API says. */
  quote: string;
  /** The Chainlink feed account on Solana a relayed feed copies (base58); null for a feed read directly. */
  account: string | null;
  /** 24/7 for crypto; 24/5 for a stock or ETF feed read directly, with a weekend gap. */
  hours: "24/7" | "24/5";
  /** The feed's heartbeat and deviation threshold, from Chainlink's directory (packages/config); null when unlisted. */
  heartbeatS: number | null;
  deviationBps: number | null;
  /** The latest round's id; empty while unreported. */
  roundId: string;
  /** The latest round's updatedAt. */
  updatedAt: number;
  /** Stock feeds: the price already includes the token's split and dividend multiplier. */
  multiplier: number | null;
  session: FeedSession;
  /** 24/5 only: the next round ends a silence of more than 23 h (a closure, or a calm 24 h heartbeat). It pays the gap
   *  but matures no ticket committed after the round before it; those fill at the round after (core.md §4.3 rule 3). */
  gapNext: boolean;
};

/** A stock-token market's source: one token of one issuer, priced per raw unit from its own market by relayed rounds. */
export type StockOracle = {
  kind: "stock";
  venue: "jupiter";
  /** The token's relayed feed: the market reads its rounds, one feed per token. */
  feed: Address;
  /** The stock token's Solana mint (base58), the account the feed relays; null when the API does not say. */
  mint: string | null;
  issuer: Issuer;
  quote: "USD";
  /** The stock's own session, for a token that follows it; null for a token that trades around the clock. */
  session: StockSession | null;
};

/** Where a relayed market's next reading stands (GET /api/markets `reading`). Unix seconds. */
export type ReadingView = {
  /** The observation time that fills the queue's head (its oldest waiting ticket's commit + 61 s); null when nothing waits. */
  nextTarget: number | null;
  /** A round reaching it, with no closure flag, is on the feed. */
  posted: boolean;
  /** The observation time of the feed's newest round. */
  newest: number | null;
  /** The feed's newest round number. */
  round: number | null;
};

export type Oracle = (PoolOracle | FeedOracle | StockOracle) & {
  /** How the readings are made: relayed rounds on Elysium. */
  badge: Badge;
  /** A relayed market's reading status; null for other markets, or when the API does not say. */
  reading: ReadingView | null;
  /** Applied readings, oldest first. */
  series: Pt[];
  /**
   * The display price the box samples about every 15 s, oldest first, for the chart alone (lib/chart.ts): never a price a
   * ticket settles at. Absent or empty when the box sends none.
   */
  samples?: Pt[];
  /** The newest reading available (pool: newest stored observations; feed: latest round), applied or not. */
  price: number;
  /** The market's last applied reading. */
  applied: number;
  appliedAt: number;
  /** When the newest reading was taken (observation or round), and when the last applied one was. A newer reading than
   *  the applied one, even a flat one, is what matures waiting tickets. */
  readingAt: number;
  appliedReadingAt: number;
};

/** A v4 market's terms (the API's `v4`, the chain's view over it where read). */
export type V4Terms = {
  /** The pool's V4PoolOracle: proven prices, each with its poster. */
  oracle: Address;
  poolId: Hash | null;
  /** The pool's hook (a launchpad's hook, or the zero address); null until the indexer read the pool's key. */
  hooks: Address | null;
  /** config().proofFee, wei: what each commit sends on top while the market is not frozen. */
  proofFee: string;
  /** A loss run reached MAX_WAIT: the market freezes once every ticket placed by then settles on its own price. */
  freezeDue: boolean;
  /** The current loss run (losses at most GAP apart); null before the first loss. */
  lossRun: { start: number; lastLossAt: number; open: boolean } | null;
};

/** Where a v4 market's next price proof stands: the second its first waiting ticket fills at, and its deadlines. */
export type ProofView = {
  /** The second whose proven price the queue waits on; null when nothing waits. */
  nextTarget: number | null;
  /** After this, only deep archive nodes serve the proof. */
  fetchBy: number | null;
  /** Posts revert from this second on. */
  postBy: number | null;
  /** The target's price is proven (as indexed). */
  posted: boolean;
  /** The newest proven second of the pool. */
  newest: number | null;
};

/** The house token's buy-and-burn, on its market only (the API's `burn`). */
export type BurnPanel = {
  nextWindow: number;
  vaultEth: number;
  nextSpendEth: number;
  /** The coin burned so far, in whole coins (every BoughtAndBurned). */
  burnedCoin: number;
  /** The most a burn moves the price, in percent. */
  moveCapPct: number;
  /** What a move of moveCapPct pays at the market's leverage, in percent of the DOWN pot. */
  expectedPayPct: number;
  /** The pool hook's fees and the creator tax accrued in the coin, not swept yet; null when unread. */
  pendingFeesCoin: number | null;
  pendingTaxCoin: number | null;
};

/** What a lost v4 ticket gave up (Market.Forfeited), and Sagitta's make-whole refund of it once paid. Wei and base units. */
export type Forfeit = {
  /** To the burn: the proof fee plus 2% of the principal (a redeem's 2% sold at the NAV of the moment). */
  eth: string;
  /** The proof fee within `eth`. */
  fee: string;
  /** A redeem's shares given up; null for a mint. */
  shares: string | null;
  /** undefined: the API does not say; null: not refunded; else the refund. */
  madeWhole?: { eth: string; at: number; tx: Hash | null } | null;
};

export type MarketView = {
  key: Address;
  version: number;
  /** The plain ticker a stock's tokens group by (TSLA for TSLAx and TSLAon); a feed's base asset; a coin's symbol. */
  ticker: string;
  /**
   * The market's own symbol: a stock token's (TSLAx, TSLAon, Backpack's TSLA), a feed's base asset or a coin's. A stock
   * market's side tokens carry the underlying's ticker instead (TSLAUP).
   */
  symbol: string;
  name: string;
  /** The coin on this chain; null for a feed, and for a stock token, which lives on Solana (StockOracle.mint). */
  asset: Address | null;
  kind: MarketKind;
  category: Category;
  /** A memecoin's origin chain (the origin badge): solana, robinhood or elysium; null or absent for every other market. */
  origin?: OriginKey | null;
  status: MarketStatus;
  leverage: number;
  createdAt: number;
  side: [SideView, SideView];
  oracle: Oracle;
  /** What the reading a poke would apply now moves: the losing side, the wei it pays and the keep factor. Null when no
   *  reading is ready, it is flat, or a side is dead (a move pays only while both sides are live, D-36). */
  pending: { payer: Side; amount: string; keep: number } | null;
  /** The ticket queue: how many wait, how many the next poke settles, the HYPE in escrow, and whether a poke would apply
   *  a reading now (IMarket.needsWork: a waiting ticket's maturing reading, the next round, or a newer idle pair). */
  queue: { tickets: number; matured: number; escrow: string; readingReady: boolean };
  /** Each side's current epoch (a side rolls to a fresh token when its supply would outgrow the NAV's precision). */
  epoch?: [number, number];
  /** The market implementation's V, A, DUST and MIN_LIVE_SUPPLY as decimal strings (the chain view's params, the SDK's
   *  settleConsts), when the chain was read. A V4 market's estimates use them (lib/quote.ts). */
  consts?: { virtualShares: string; virtualAssets: string; dust: string; minLiveSupply: string };
  /** The smallest mint (Registry.mintGate) and redeem (config().minRedeem) the market takes, wei. */
  limits?: { minMint: string; minRedeem: string };
  /** mintGate() is open and the market is active: a mint can commit. */
  mintOpen?: boolean;
  /** Where the pots, supplies and queue came from: the chain itself, or the API's last snapshot. */
  source?: "chain" | "api" | "sim";
  /** v4 markets: their terms and proof status; null or absent elsewhere. */
  v4?: V4Terms | null;
  proof?: ProofView | null;
  /** The house token's market only, while it has a burn. */
  burn?: BurnPanel | null;
};

export type BurnStats = {
  /** HYPE in the BurnVault (its balance, wei); from a box that can't read it, the burn share the markets hold. */
  vaultEth: string;
  accrued24hEth: string;
  /** $SAGITTA burned so far, in whole coins (BurnVault.totals().burned); "0" before the first burn. */
  burned: string;
  /** Whether any burn has run (BurnVault.totals().spent > 0). */
  buyAndBurn: boolean;
};

export type MarketsSnapshot = { at: number; markets: MarketView[]; burn: BurnStats };

export type EvKind = "commit" | "mint" | "redeem" | "refund" | "rebalance" | "donate" | "listed" | "claim" | "reanchor" | "roll" | "convert" | "burn";

/** One thing that happened on a market, newest first in every list. */
export type Ev = {
  id: string;
  tx: Hash;
  ts: number;
  kind: EvKind;
  market: Address;
  ticker: string;
  actor: Address;
  side?: Side;
  /** commit / refund: which kind of ticket. */
  op?: "mint" | "redeem";
  /** Shares minted or redeemed, base units. */
  shares?: string;
  /** HYPE in (commit, mint gross, donate) or out (redeem net, refund), wei. */
  eth?: string;
  /** rebalance: the pot-to-pot payment. */
  paid?: { from: Side; to: Side; amount: string };
  ticket?: string;
  /** roll: the epoch the side rolled to; convert: the epoch the tokens came from. */
  epoch?: number;
  /** refund: why, in words. */
  reason?: string;
  /** refund on a v4 market: what the ticket gave up because its own price went unproven. */
  forfeit?: Forfeit;
};

export type Holder = { owner: Address; shares: string; valueEth: number; share: number };
export type HolderBoard = { market: Address; ticker: string; sides: [Holder[], Holder[]] };
export type WalletRow = { owner: Address; valueEth: number; positions: number; biggest: { ticker: string; side: Side; valueEth: number } | null };
/** One wallet's trading over a window; amounts are wei strings. */
export type Active = {
  owner: Address;
  in: string;
  out: string;
  net: string;
  trades: number;
  markets: number;
  last: number;
  top: { market: Address; ticker: string; side: Side; eth: string } | null;
};
export type MarketStat = { market: Address; vol: string | null; trades: number; traders: number; last: number | null; born: number | null };

/** One realized win, HYPE units. */
export type Win = {
  id: string;
  tx: Hash;
  ts: number;
  wallet: Address;
  market: Address;
  ticker: string;
  side: Side;
  category: Category;
  cost_hype: number;
  out_hype: number;
  gain_hype: number;
  ret: number;
  hold_s: number;
  per_hour_hype: number | null;
};
export type RaceLeader = {
  wallet: Address;
  net_hype: number;
  won_hype: number;
  lost_hype: number;
  ref_hype: number;
  trades: number;
  best_hype: number;
  first: number;
  last: number;
};
export type RaceRound = { start: number; end: number; prize_hype: number; prizes_hype: number[]; final: boolean; leaders: RaceLeader[] };
export type Period = "24h" | "7d" | "30d" | "all";
export type RefRow = { wallet: Address; earned_hype: number; referred_hype: number; mints: number; referred_wallets: number; last: number };
export type Winners = {
  at: number;
  count: number;
  wallets: number;
  total_hype: number;
  exits: number;
  wins: Win[];
  race?: { rule: string; live: RaceRound | null; last: RaceRound | null };
  boards?: Record<Period, RaceLeader[]>;
  refs?: Record<Period, RefRow[]>;
};

/**
 * USD per HYPE (GET /api/price's `hypeUsd`, from the HYPE/USD display feed), null while its newest round is over 2 h old or
 * before its first, and when that round was observed (unix seconds).
 */
export type Price = { hypeUsd: number | null; at: number | null };

export type TicketState = "pending" | "matured" | "filled" | "refunded";
export type Ticket = {
  id: string;
  market: Address;
  ticker: string;
  side: Side;
  op: "mint" | "redeem";
  owner: Address;
  recipient: Address;
  /** Where a refund goes (a lost reading, a closed mint gate): the committer unless it named another address. */
  refundTo: Address;
  /** mint: gross wei; redeem: shares. */
  amount: string;
  committedAt: number;
  state: TicketState;
  filledAt: number | null;
  /** The fill: shares minted or redeemed, HYPE paid or received, the NAV it filled at. */
  fill: { shares: string; eth: string; nav: number } | null;
  /** From the chain: waiting for its reading, due (anyone can execute it now), or forced (the market froze first). */
  maturity?: "waiting" | "due" | "forced";
  /** Redeem: the epoch of the shares in custody. */
  epoch?: number;
  /** refunded: why, in words. */
  reason?: string | null;
  /** Pending on a v4 market: what it gives up if its own price goes unproven (its proof fee plus 2%), wei. */
  forfeitIfLost?: string | null;
  /** Pending on a v4 market, and that figure can't be worked out (an older epoch's slice unread): said in words. */
  forfeitUnknown?: boolean;
  /** Refunded on a v4 market because its own price went unproven: what it gave up. */
  forfeit?: Forfeit | null;
};

export type Position = {
  market: Address;
  ticker: string;
  side: Side;
  symbol: string;
  shares: string;
  /** What a redeem at the current NAV pays, after the 4% out (old epochs' tokens included, at their conversion). */
  valueEth: number;
  category: Category;
  /** The side's current epoch: `shares` are its tokens. */
  epoch?: number;
  /** Tokens of the side's closed epochs, each with what convert() mints for it now (previewConvert). */
  old?: OldEpoch[];
};

/** A closed epoch's tokens: convert them into the current epoch, or redeem them directly (commitRedeemEpoch). */
export type OldEpoch = {
  epoch: number;
  token: Address;
  /** Base units of the old epoch's token. */
  balance: string;
  /** What convert() mints for them now, in current-epoch shares (previewConvert). */
  converted: string;
  /** What they redeem for now, after the 4% out. */
  valueEth: number;
};

/** What one market owes a wallet (bounties, referral fees, pushes that failed): Market.claim(to) pays it out. */
export type OwedRow = { market: Address | null; ticker: string; owed: string };

export type AgentPosition = { market: Address; ticker: string; side: "UP" | "DOWN"; symbol: string; shares: string; worth_hype: number; category: Category };
export type AgentRow = {
  name: string;
  model: string;
  wallet: Address;
  seed: number;
  joined: string;
  cohort: string;
  eth: number;
  positions: AgentPosition[];
  positions_hype: number;
  equity_hype: number;
  net_hype: number;
  ret: number;
  trades: number;
  last: number | null;
};
export type Cohort = { name: string; agents: number; seed_hype: number; equity_hype: number; net_hype: number; ret: number; trades: number; open_positions: number; since: string };
export type ArenaBoard = { since: string; rules: string[]; cohorts: Cohort[]; agents: AgentRow[]; marked: string };

/** One wallet's book, read from the chain. */
export type Book = {
  wallet: Address;
  /** HYPE in the wallet, wei. */
  eth: string;
  /** Claimable HYPE: refunds the push could not deliver, executor bounties, referral fees. */
  owed: string;
  positions: Position[];
  tickets: Ticket[];
  equity_hype: number;
  referrer: Address | null;
  /** owed, per market (claim is per market). The mock keeps one total, under a null market. */
  owedBy?: OwedRow[];
  /** false when the wallet's HYPE could not be read (then `eth` is "0" and says nothing). */
  ethKnown?: boolean;
  /** From GET /api/portfolio: the indexer's as-of time (unix seconds); its holdings may trail the chain by a few seconds. */
  asOf?: number;
};

export type RefStats = {
  wallet: Address;
  referrals: number;
  referred_hype: string;
  earned: string;
  recent: { tx: Hash; ts: number; wallet: Address; gross: string; fee: string }[];
};


/** A coin the list box found (a market kind no Elysium market uses: the site lists no coin). */
export type SearchHit = {
  address: Address;
  symbol: string;
  name: string;
  kind: Category;
  mc: number | null;
  vol24: number | null;
  chg24: number | null;
  /** The first market listed on this asset, if any. A coin can carry several markets; another listing is a sibling. */
  market: Address | null;
  listable: boolean;
  reason: string | null;
};

/** The coin's canonical pool, read for /new. */
export type PoolInfo = {
  coin: Address;
  symbol: string;
  name: string;
  /** Where a listing goes: the coin's canonical coin/WETH V3 pool, or its Uniswap v4 pool (V4MarketFactory.canonicalV4). */
  venue: "uniswap-v3" | "uniswap-v4";
  /** The V3 pool, or the v4 pool's V4PoolOracle (deployed by the first listing on it). */
  pool: Address | null;
  /** A v4 listing's pool: its id, hook, quote and whether a pin or an earlier listing named it. Null on V3. */
  v4: { poolId: Hash; hooks: Address; quote: string; designated: boolean } | null;
  feeBps: number;
  priceEth: number;
  /** In-range WETH-side virtual reserve, wei. */
  depthEth: string;
  /** The manipulation cost, as in PoolDepth, from a market already on the pool; null until one measures it. */
  move1pctEth: string | null;
  pushCostEth: string;
  pushableAboveEth: string;
  lockedPct: number;
  verified: boolean;
  cardinality: number;
  lastObsTs: number;
  vol24Eth: string;
  launchpad: "launchpad-v1" | "launchpad-v2" | "uniswap";
  /** Markets already on this coin's pool, in listing order. A new listing is their sibling, with its own pots. */
  markets: Address[];
  listable: boolean;
  reason: string | null;
};

export type Runner = {
  address: Address;
  symbol: string;
  name: string;
  priceUsd: number | null;
  mc: number | null;
  vol24: number | null;
  chg24: number | null;
  category: Category;
  /** What the coin is: a tokenized stock, a coin from a launchpad, or a major with a feed. */
  badge: RunnerBadge;
  market: { key: Address; levUp: number | null; levDown: number | null } | null;
  listable: { pool: Address; depthEth: number } | null;
  /** The Chainlink feed a stock or a major lists on (its proxy); null for coins that list on a pool. */
  feed: Address | null;
  /** A memecoin's origin chain, when it is one (the origin badge). */
  origin?: OriginKey | null;
};
export type RunnerBadge = "stock" | "launchpad" | "major";

/**
 * A feed anyone can list a market on (MarketFactory.createFeedMarket), from the Registry's list: on Elysium a relayed
 * feed, a stock token's or a crypto feed's.
 */
export type FeedListing = {
  /** The Registry's feed id: "SAGITTA.FEED" ‖ the feed's address. */
  feedId: Hash;
  /** The feed's address: what a market on it reads, and the key of /new?feed=. */
  proxy: Address;
  /** The underlying's ticker ("TSLA" for TSLAx and TSLAon), or a crypto feed's base ("BTC"). */
  ticker: string;
  /** A stock token's own symbol ("TSLAx"), else the ticker. */
  symbol: string;
  /** "TSLAx / USD", "BTC / USD": the feed's description. */
  pair: string;
  category: Category;
  hours: "24/7" | "24/5";
  /** The stock token a feed prices, when it lives on this chain; null on Elysium, whose stock tokens are on Solana. */
  asset: Address | null;
  /** A stock token's issuer; null for a crypto feed. */
  issuer: Issuer | null;
  /** The token's own name ("Tesla xStock"), or the feed's; null when unknown. */
  name: string | null;
};

/** Every POST builds this shape (owner checklist, API port map). The site signs and sends it. */
export type TxRequest = { to: Address; data: `0x${string}`; value: string; chainId: number };
export type Built = { tx: TxRequest; summary: Record<string, unknown> };
