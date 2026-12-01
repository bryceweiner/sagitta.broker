// The one typed data client every page reads through. Two implementations share this interface:
// - ApiClient (./api): the public API (packages/api-types' client and schemas) for what the indexer knows, which is
//   most of every page, plus the chain's own views (@sagitta/sdk) where freshness matters: the open market's pots,
//   NAVs and queue, and the visitor's own holdings, tickets, owed HYPE and balance before a commit;
// - MockClient (./mock): a deterministic simulation of the stock and feed markets, a dev mode that only `--mode mock`
//   bundles.
// Pages never fetch on their own.
import type {
  Active,
  Address,
  ArenaBoard,
  Book,
  Ev,
  FeedListing,
  Hash,
  HolderBoard,
  MarketStat,
  MarketView,
  MarketsSnapshot,
  PoolInfo,
  Price,
  RefStats,
  Runner,
  SearchHit,
  Side,
  WalletRow,
  Winners,
} from "./types";

export type FeedQuery = { market?: Address; actor?: Address; n?: number };

/** Which book: by default the wallet's whole portfolio (GET /api/portfolio); `market`: that one market's, read from the chain (the open market's ticket). */
export type BookScope = { readonly market?: Address };

/** One relayed round as GET /api/readings lists it, for the readings ledger. */
export type PostedReading = {
  /** The round's number on the feed. */
  round: number;
  /** The answer exactly as signed, at the feed's decimals. */
  answer: string;
  /** The answer for display: a stock's share price, a feed's answer in its quote. */
  price: number | null;
  /** When it was observed: a stock reading's Solana block time, a copied round's own timestamp. */
  observedAt: number;
  /** The source's own reference: a stock reading's Jupiter blockId, or a copied round's Chainlink round id. */
  ref: string;
  /**
   * 1: a stock's first reading after a closure; 2: a step (a move of 2,000 ticks or more applies unpaid), on a stock across
   * a corporate action, on a copied Chainlink round when its move is its own.
   */
  flags: number;
  poster: Address;
  /** The signers the post carried; null while not read. */
  signers: Address[] | null;
  tx: Hash;
  block: number;
  postedAt: number;
};

export interface DataClient {
  readonly mode: "mock" | "api";
  /** GET /api/markets */
  markets(): Promise<MarketsSnapshot>;
  /** One market: its /api/markets row, with its live state from the chain */
  market(key: Address): Promise<MarketView | null>;
  /** The market's best view already in memory, asking nothing (the market page renders from it before `market` answers). */
  peek?(key: Address): MarketView | null;
  /** Forgets every answer shared between polls: a transaction just landed, so the next poll of each asks again. */
  forget?(): void;
  /** GET /api/feed, ?m= or ?w=&n= */
  feed(q?: FeedQuery): Promise<Ev[]>;
  /** GET /api/winners */
  winners(): Promise<Winners>;
  /** GET /api/leaders?m= */
  holders(market: Address): Promise<HolderBoard>;
  /** GET /api/leaders */
  wallets(): Promise<WalletRow[]>;
  /** GET /api/leaders?active= */
  active(hours: number): Promise<Active[]>;
  /** GET /api/leaders?markets= */
  marketStats(hours: number): Promise<Map<string, MarketStat>>;
  /** GET /api/price */
  price(): Promise<Price>;
  /** GET /api/arena: the agents' board, for the /arena page (in no menu: reachable by URL only) */
  arena(): Promise<ArenaBoard>;
  /** A wallet's book: its whole portfolio in one API call, or one market's from the chain (BookScope) */
  book(wallet: Address, scope?: BookScope): Promise<Book>;
  /** GET /api/readings?market=: every relayed round posted to the market's feed, newest first */
  readings(market: Address): Promise<PostedReading[]>;
  /** GET /api/ref?w= */
  refs(wallet: Address): Promise<RefStats>;
  /** GET /api/search?q= */
  search(q: string): Promise<SearchHit[]>;
  /** A coin's canonical pool and listing check for /new, read from the chain */
  pool(coin: Address): Promise<PoolInfo | null>;
  /** GET /api/runners */
  runners(): Promise<Runner[]>;
  /** The Chainlink feeds a market can list on, stocks first: the deployment's allowlist (the launch list before it). */
  feeds(): Promise<FeedListing[]>;
}

/**
 * What a ticket or chore sends. src/chain/writes.ts turns each into transactions with @sagitta/sdk's builders, checks
 * every payee through the SDK's payee guard (verifyTx) and hands the wallet only VerifiedTxs; the mock board applies it
 * to the simulation instead. Every payee is explicit: a commit names its recipient and its refundTo (where a whole
 * refund goes), and `beneficiary` null means the sender. A split tip is one `donate` per side. A touch is the sender's
 * own 1-unit liquidity burn (no toucher contract), so only the mock board offers it. A v4 market's commits carry its
 * proof fee, and `prove` posts one of its price proofs, which the API fetches.
 */
export type Write =
  /** `proofFee`: a v4 market's fee as the page showed it, sent on top of the gross (the chain's own figure wins when read).
   *  `shown`: the kind of market the page showed (a Chainlink feed or a pool); nothing is sent when the chain's differs. */
  | { kind: "commitMint"; market: Address; side: Side; gross: bigint; recipient: Address; referrer: Address | null; refundTo: Address; proofFee?: bigint; shown?: "pool" | "feed" }
  /** `proofFee`: a v4 market's fee, the transaction's whole value (0 on a frozen market). */
  | { kind: "commitRedeem"; market: Address; side: Side; shares: bigint; recipient: Address; refundTo: Address; proofFee?: bigint }
  /** Redeem a closed epoch's tokens directly: the execution converts them first. */
  | { kind: "commitRedeemEpoch"; market: Address; side: Side; epoch: number; shares: bigint; recipient: Address; refundTo: Address; proofFee?: bigint }
  /** Post a v4 market's price proof for second `tau` (its next target when null), from the sender, who earns its fees. */
  | { kind: "prove"; market: Address; tau: number | null }
  /** A closed epoch's tokens into the current epoch's, for the sender. */
  | { kind: "convert"; market: Address; side: Side; epoch: number; amount: bigint }
  | { kind: "execute"; market: Address; max: number; beneficiary: Address | null }
  | { kind: "poke"; market: Address }
  | { kind: "touch"; market: Address }
  | { kind: "donate"; market: Address; side: Side | "both"; value: bigint }
  /** Market.claim(to): what that market owes the sender. The mock keeps one total (market null). */
  | { kind: "claim"; market: Address | null; to: Address }
  /** MarketFactory.createPoolMarket(coin, fee, upSalt, downSalt) with the factory's seed. `fee` is the pool's tier, in pips. */
  | { kind: "createMarket"; coin: Address; fee: number }
  /** MarketFactory.createFeedMarket(feedId, upSalt, downSalt) with the factory's seed: a market on an allowlisted feed. */
  | { kind: "createFeedMarket"; feedId: Hash }
  /**
   * V4MarketFactory.createV4Market(coin, upSalt, downSalt, rootProof, slot0Proof) with the factory's seed: a market on
   * the coin's Uniswap v4 pool, its seed proof (the pool's price at the newest second) fetched from the API.
   */
  | { kind: "createV4Market"; coin: Address };
