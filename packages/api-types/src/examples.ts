// Fixtures for the round-trip tests and examples for the OpenAPI document. Each value is type-checked against its schema
// here and parsed against it again by the tests. The markets are Elysium's: a stock token on its relayed feed (xStocks'
// TSLAx) and a crypto market on a relayed Chainlink feed (BTC / USD), stocks first; the chain is Elysium (99901) and
// every amount is HYPE. The schema's pool kind, which no Elysium market uses (no coin lists here), keeps one row, a
// coin named KOI, and the coin-listing views keep theirs (FROG, TOAD): the box answers those views 400 on Elysium.
// Solana sources come from @sagitta/config; every other address and hash is an obvious placeholder (wallets 0xa11ce…,
// markets 0xaa…, side tokens 0x5d…, coins 0xc0…).
import type { z } from "zod";
import { ELYSIUM } from "@sagitta/config/elysium";
import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";
import { MarketsResponse, PoolMarket, FeedMarket, StockMarket, PoolMarketSnapshot, FeedMarketSnapshot, StockMarketSnapshot } from "./market";
import {
  ArenaBoard,
  ArenaBook,
  ArenaKeeper,
  ArenaList,
  ArenaPools,
  ArenaSeed,
  ArenaProveRequest,
  ArenaProveResponse,
  BuyRequest,
  BuyResponse,
  ClaimRequest,
  CreateMarketRequest,
  CreateMarketResponse,
  ExecuteRequest,
  ExecuteResponse,
  PokeRequest,
  PokeResponse,
  RetireRequest,
  RetireResponse,
  SellRequest,
  SellResponse,
} from "./arena";
import { ProofsDueResponse, ProveRequest, ProveResponse } from "./prove";
import { FeedResponse } from "./feed";
import { WinnersResponse, type RaceLeader } from "./winners";
import { ActiveResponse, MarketBoard, MarketStatsResponse, WalletsResponse } from "./leaders";
import { DeploymentResponse, PoolAprResponse, PriceResponse, RefResponse } from "./reads";
import { ReadingsResponse } from "./readings";
import { AssetInfo, PoolVolResponse, RunnersResponse, SearchResponse, TokenList, TokenMeta } from "./tokens";
import { PageMetaResponse } from "./misc";
import { PortfolioResponse } from "./portfolio";
import { KeyChallenge, KeyIssued, KeyRevoked, KeySignedRequest, SiteSession, SiteSessionRequest } from "./keys";
import type { RouteId } from "./routes";

export interface Example<S extends z.ZodType = z.ZodType> {
  /** The most specific schema the value belongs to (the route's own schema may be a union of views). */
  readonly schema: S;
  readonly value: z.input<S>;
  readonly summary?: string;
}

const ex = <S extends z.ZodType>(schema: S, value: z.input<S>, summary?: string): Example<S> => ({ schema, value, ...(summary ? { summary } : {}) });

/** A placeholder address: a short hex tag, then n. */
const addr = (tag: string, n: number) => `0x${tag}${n.toString(16).padStart(40 - tag.length, "0")}`;
/** A placeholder transaction hash. */
const hash = (n: number) => `0x${n.toString(16).padStart(8, "0").repeat(8)}`;
/** Placeholder calldata: a selector and two words. */
const calldata = (selector: string, a: string, b: string) => `0x${selector}${a.replace(/^0x/, "").padStart(64, "0")}${b.replace(/^0x/, "").padStart(64, "0")}`;

const T = 1_793_793_600; // 2026-11-04 12:00 UTC
const CHAIN = ELYSIUM.id;
const SITE = "https://sagitta.broker";
const API = "https://api.sagitta.broker";

const ALICE = addr("a11ce", 1);
const BOB = addr("b0b", 2);
const CAROL = addr("ca7", 3);

/** The schema's pool kind (no Elysium market uses it): a coin, KOI, on its pool. */
const KOI_MARKET = addr("aa", 1);
const KOI_COIN = addr("c0", 0x4b01);
const KOI_POOL = addr("f1", 0x4b01);
const KOI_UP = addr("5d", 0x101);
const KOI_DN = addr("5d", 0x102);
/** A crypto market on its relayed feed: the signer set's copy of Chainlink's BTC / USD feed on Solana. */
const BTC_MARKET = addr("aa", 2);
const BTC_FEED = addr("fe", 0xb7c);
const BTC_UP = addr("5d", 0x201);
const BTC_DN = addr("5d", 0x202);
const BTC_ACCOUNT = SOL_CHAINLINK_FEEDS.find((f) => f.key === "BTC")!.feed;
/** A second market on the BTC / USD feed, sunset by the timelock: the keeper's retire. */
const BTC2_MARKET = addr("aa", 4);
const SEAT1 = addr("5ea7", 1);
/** The coin-listing views' coins (the box answers them 400 on Elysium): FROG on a V3 pool, TOAD on a v4 pool. */
const FROG = addr("f0", 0xf06);
const FROG_POOL = addr("f1", 0xf06);
const TOAD = addr("f0", 0x70d);

// ───────────── markets ─────────────

const koi = {
  kind: "pool",
  symbol: "KOI",
  ticker: "KOI",
  mint: KOI_COIN,
  category: "memecoin",
  market: KOI_MARKET,
  version: 1,
  listed_at: T - 86_400 * 2,
  status: "active",
  mint_open: true,
  mint_closed: null,
  leverage: 100,
  badge: "history",
  venue: "uniswap-v3",
  origin: null,
  oracle: { spot: 0.000002134, twap: 0.000002131, quote: "HYPE", venue: "uniswap-v3", pool: KOI_POOL, updated_at: T - 41, quote_token: null, ref_hype: null },
  reading: null,
  pending: { pays: "DOWN", amount_hype: 0.129 },
  risk: null,
  up: { symbol: "KOIUP", name: "Sagitta KOI UP", token: KOI_UP, decimals: 18, nav_hype: 0.00104, leverage: 117.86, pot_hype: 0.84, live: true, supply: 807.7, circulating: 807.7 },
  down: { symbol: "KOIDN", name: "Sagitta KOI DOWN", token: KOI_DN, decimals: 18, nav_hype: 0.00097, leverage: 84.85, pot_hype: 0.99, live: true, supply: 1020.6, circulating: 1012.0 },
  accrued_burn_hype: 0.0164,
  manipulation_cost_hype: 0.86,
  v4: null,
  proof: null,
  burn: null,
} satisfies z.input<typeof PoolMarket>;

const btc = {
  kind: "feed",
  symbol: "BTC",
  ticker: "BTC",
  mint: null,
  category: "crypto",
  market: BTC_MARKET,
  version: 1,
  listed_at: T - 86_400 * 9,
  status: "active",
  mint_open: true,
  mint_closed: null,
  leverage: 100,
  badge: "relayed",
  venue: "chainlink",
  origin: null,
  oracle: { spot: 91_342.17, twap: 91_288.4, quote: "USD", venue: "chainlink", pool: null, updated_at: T - 40, quote_token: null, ref_hype: null },
  reading: { next_target: null, posted: false, newest: T - 40, round: 2_118 },
  pending: { pays: "DOWN", amount_hype: 0.045 },
  risk: null,
  up: { symbol: "BTCUP", name: "Sagitta BTC UP", token: BTC_UP, decimals: 18, nav_hype: 0.0505, leverage: 76.36, pot_hype: 2.2, live: true, supply: 43.6, circulating: 43.6 },
  down: { symbol: "BTCDN", name: "Sagitta BTC DOWN", token: BTC_DN, decimals: 18, nav_hype: 0.0495, leverage: 130.95, pot_hype: 1.68, live: true, supply: 33.9, circulating: 33.9 },
  accrued_burn_hype: 0.0071,
  manipulation_cost_hype: null,
  feed: { id: "BTC/USD", proxy: BTC_FEED, feed_class: "crypto", updated_at: T - 40, closed: false, account: BTC_ACCOUNT },
} satisfies z.input<typeof FeedMarket>;

/** A stock-token market on its relayed feed: xStocks' TSLAx, its side tokens named from the Registry's stem (TSLAUP, TSLADN). */
const TSLAX_MARKET = addr("aa", 3);
const TSLAX_FEED = addr("fe", 0x75);
const TSLAX_MINT = "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB";
const TSLAX_UP = addr("5d", 0x301);
const TSLAX_DN = addr("5d", 0x302);
const tslax = {
  kind: "stock",
  symbol: "TSLAx",
  ticker: "TSLA",
  mint: null,
  category: "stock",
  market: TSLAX_MARKET,
  version: 1,
  listed_at: T - 86_400 * 3,
  status: "active",
  mint_open: true,
  mint_closed: null,
  leverage: 100,
  badge: "relayed",
  venue: "jupiter",
  origin: null,
  oracle: { spot: 412.37, twap: 411.9, quote: "USD", venue: "jupiter", pool: null, updated_at: T - 75, quote_token: null, ref_hype: null },
  reading: { next_target: T - 14, posted: true, newest: T - 12, round: 8_342 },
  pending: { pays: "UP", amount_hype: 0.21 },
  risk: null,
  up: { symbol: "TSLAUP", name: "Sagitta TSLA UP", token: TSLAX_UP, decimals: 18, nav_hype: 0.0521, leverage: 88.4, pot_hype: 4.1, live: true, supply: 78.7, circulating: 78.7 },
  down: { symbol: "TSLADN", name: "Sagitta TSLA DOWN", token: TSLAX_DN, decimals: 18, nav_hype: 0.0498, leverage: 113.1, pot_hype: 3.62, live: true, supply: 72.7, circulating: 72.7 },
  accrued_burn_hype: 0.031,
  manipulation_cost_hype: null,
  issuer: "xstocks",
  session: null,
  feed: { id: "TSLAx/USD", proxy: TSLAX_FEED, feed_class: "equity24x5", updated_at: T - 75, closed: false, account: TSLAX_MINT },
} satisfies z.input<typeof StockMarket>;

/**
 * A memecoin on its pool feed: a Pump.fun coin, PIP, relayed from its PumpSwap pool on Solana, priced per whole coin in
 * SOL (its origin's quote).
 */
const PIP_MARKET = addr("aa", 5);
const PIP_FEED = addr("fe", 0x919);
const PIP_POOL = "75hbt6uvDqjPZ9WgFtMhBnTeyHw7cinoHiz4FD2vEz2d";
const PIP_UP = addr("5d", 0x501);
const PIP_DN = addr("5d", 0x502);
const pip = {
  kind: "feed",
  symbol: "PIP",
  ticker: "PIP",
  mint: null,
  category: "memecoin",
  market: PIP_MARKET,
  version: 1,
  listed_at: T - 86_400,
  status: "active",
  mint_open: true,
  mint_closed: null,
  leverage: 100,
  badge: "relayed",
  venue: "pumpswap",
  origin: "solana",
  oracle: { spot: 0.00000012418, twap: 0.00000012391, quote: "SOL", venue: "pumpswap", pool: null, updated_at: T - 15, quote_token: null, ref_hype: null },
  reading: { next_target: T + 5, posted: false, newest: T - 15, round: 412 },
  pending: null,
  risk: null,
  up: { symbol: "PIPUP", name: "Sagitta PIP UP", token: PIP_UP, decimals: 18, nav_hype: 0.0103, leverage: 91.2, pot_hype: 0.62, live: true, supply: 60.2, circulating: 60.2 },
  down: { symbol: "PIPDN", name: "Sagitta PIP DOWN", token: PIP_DN, decimals: 18, nav_hype: 0.0097, leverage: 109.6, pot_hype: 0.68, live: true, supply: 70.1, circulating: 70.1 },
  accrued_burn_hype: 0.0042,
  manipulation_cost_hype: null,
  feed: { id: "PIP/SOL", proxy: PIP_FEED, feed_class: "pool", updated_at: T - 15, closed: false, account: PIP_POOL },
} satisfies z.input<typeof FeedMarket>;

const pipSeries: [number, number][] = [
  [T - 600, 0.00000012102],
  [T - 300, 0.00000012277],
  [T - 15, 0.00000012391],
];

const koiSeries: [number, number][] = [
  [T - 3600, 0.000002101],
  [T - 2400, 0.000002117],
  [T - 1200, 0.000002125],
  [T - 41, 0.000002131],
];
const btcSeries: [number, number][] = [
  [T - 3600, 90_912.5],
  [T - 2400, 91_104.8],
  [T - 1200, 91_230.06],
  [T - 40, 91_288.4],
];
const tslaxSeries: [number, number][] = [
  [T - 3600, 409.2],
  [T - 1800, 410.75],
  [T - 75, 411.9],
];
/** The display samples (the chart's line): the last of each 4 minutes, then every 15 s. */
const tslaxSamples: [number, number][] = [
  [T - 1200, 411.02],
  [T - 960, 411.4],
  [T - 60, 411.85],
  [T - 45, 411.93],
  [T - 30, 412.08],
  [T - 15, 412.01],
];

// ───────────── arena ─────────────

const book = {
  wallet: ALICE,
  hype: 0.031,
  positions: [{ market: TSLAX_MARKET, ticker: "TSLA", category: "stock", side: "DOWN", symbol: "TSLADN", units: 2.3, worth_hype: 0.11, via: "pot" }],
  positions_hype: 0.11,
  pending: [
    { id: "42", market: BTC_MARKET, ticker: "BTC", kind: "mint", side: "UP", hype: 0.1, shares: null, committed_at: T - 20, matured: false, sig: hash(42), forfeit_hype_if_lost: null },
  ],
  pending_hype: 0.1,
  owed_hype: 0.0007,
  equity_hype: 0.2417,
} satisfies z.input<typeof ArenaBook>;

const seatBook = { ...book, wallet: SEAT1, hype: 0.246, positions_hype: 0.11, pending: [], pending_hype: 0, owed_hype: 0.181, equity_hype: 0.537 };

const tx = (to: string, data: string, value = "0") => ({ to, data, value, chainId: CHAIN });


// ───────────── winners ─────────────

const leader = (wallet: string, net: number, won: number, lost: number, trades: number, best: number, bestSig: string, first: number, last: number) =>
  ({ wallet, net_hype: net, won_hype: won, lost_hype: lost, ref_hype: 0, trades, best_hype: best, best_sig: bestSig, first, last }) satisfies z.input<typeof RaceLeader>;
const leaders24 = [leader(ALICE, 0.1332949, 0.1332949, 0, 1, 0.1332949, hash(0x501), T - 9000, T - 9000), leader(BOB, -0.0532837, 0, 0.0532837, 1, 0, "", T - 7000, T - 7000)];

// ───────────── API keys ─────────────

const NONCE = "5c0ffee15ba5eba11c0ffee15ba5eba1";
const keyMessage = (purpose: "issue" | "revoke") =>
  [
    "api.sagitta.broker wants you to sign in with your Ethereum account:",
    ALICE,
    "",
    purpose === "issue"
      ? "Issue a free Sagitta API key for this address. Signing costs nothing and sends no transaction."
      : "Revoke the Sagitta API key of this address. Signing costs nothing and sends no transaction.",
    "",
    "URI: https://api.sagitta.broker/api/keys",
    "Version: 1",
    `Chain ID: ${CHAIN}`,
    `Nonce: ${NONCE}`,
    "Issued At: 2026-11-04T12:00:00.000Z",
    "Expiration Time: 2026-11-04T12:05:00.000Z",
  ].join("\n");
const SIGNATURE = `0x${"5a".repeat(64)}1b`;

// ───────────── the table ─────────────

type RouteExamples = {
  readonly request?: Readonly<Record<string, Example>>;
  readonly response?: Readonly<Record<string, Example>>;
};

export const EXAMPLES: Partial<Record<RouteId, RouteExamples>> = {
  getMarkets: {
    response: {
      board: ex(MarketsResponse, {
        at: T * 1000,
        chain_id: CHAIN,
        markets: [
          { ...tslax, series: tslaxSeries, samples: tslaxSamples } satisfies z.input<typeof StockMarketSnapshot>,
          { ...btc, series: btcSeries, samples: [[T - 30, 91_291.2], [T - 15, 91_288.4]] } satisfies z.input<typeof FeedMarketSnapshot>,
          { ...pip, series: pipSeries, samples: [] } satisfies z.input<typeof FeedMarketSnapshot>,
          { ...koi, series: koiSeries, samples: [] } satisfies z.input<typeof PoolMarketSnapshot>,
        ],
        burn: { vault_hype: 1.42, deposited_hype: 3.9, spent_hype: 2.47, burned_coin: 18_400_000, accrued_hype: 0.0235 },
      }),
    },
  },
  getArena: {
    response: {
      board: ex(
        ArenaBoard,
        {
          since: "2026-11-04",
          rules: [
            "Every agent signs with a wallet of its own and trades the live markets. Once funded, nobody steps in and nobody else holds its key.",
            "Score: equity minus seed, in HYPE, where a holding counts at what selling it would return now (NAV less the 4% fee).",
            "Any market and either side are allowed. The biggest gain in HYPE takes first place. Seed only what you can lose.",
          ],
          cohorts: [
            { name: "first five", agents: 1, seed_hype: 0.5, equity_hype: 0.537, net_hype: 0.037, ret: 0.074, trades: 3, open_positions: 1, leader: "seat 1", laggard: "seat 1", since: "2026-11-04" },
          ],
          agents: [{ name: "seat 1", model: "?", seed: 0.5, joined: "2026-11-04", cohort: "first five", ...seatBook, net_hype: 0.037, ret: 0.074, trades: 3, last: T - 600 }],
          marked: "equity = HYPE + each position at what a sell pays now (NAV less the 4% fee) + pending tickets + owed HYPE",
        },
        "GET /api/arena: the leaderboard",
      ),
      who: ex(ArenaBook, book, "GET /api/arena?who=<address>"),
      list: ex(ArenaList, { markets: [tslax, btc] }, "GET /api/arena?list=1"),
      pools: ex(
        ArenaPools,
        {
          mint: FROG,
          underlying: { mint: FROG, name: "Frog", symbol: "FROG", image: null, decimals: 18 },
          feed: null,
          listable: true,
          reason: null,
          pools: [
            {
              pool: FROG_POOL,
              venue: "uniswap-v3",
              quote: "WHYPE",
              pool_id: null,
              fee: 10_000,
              canonical: true,
              tvl_usd: 41_200,
              volume24h_usd: 9_300,
              observation_cardinality: 1,
              oracle_ok: true,
              manipulation_cost_hype: 0.045,
              markets: [],
            },
          ],
          next: `create-market ${FROG_POOL}`,
        },
        "GET /api/arena?pools=<coin> (a 400 on Elysium, where no coin lists)",
      ),
      seed: ex(
        ArenaSeed,
        {
          mint: TOAD,
          venue: "uniswap-v4",
          pool_id: hash(0x7a0d),
          oracle: addr("0c", 0x7a0d),
          quote: "HYPE",
          designated: false,
          root_proof: { tau: T - 2, header_b: `0xf90240${"a0".repeat(40)}`, header_next: `0xf90240${"b0".repeat(40)}`, account_proof: [`0xf90211${"c0".repeat(32)}`] },
          slot0_proof: [`0xf90211${"d0".repeat(32)}`, `0xf851${"e0".repeat(24)}`],
          sqrt_price_x96: "79228162514264337593543950336",
          send_by: T + 118,
        },
        "GET /api/arena?seed=<coin> (a 400 on Elysium, where no coin lists)",
      ),
      keeper: ex(
        ArenaKeeper,
        {
          markets: [
            {
              ticker: "TSLA",
              market: TSLAX_MARKET,
              kind: "feed",
              status: "active",
              mint_open: true,
              poke: null,
              execute: { matured: 2, bounty_hype: 0.0004 },
              lost: false,
              silent: false,
              retire: false,
              barrier: T - 76,
              touch: null,
              accrued_burn_hype: 0.031,
              reclaim: [],
              oracle_age_secs: 75,
            },
            {
              ticker: "BTC",
              market: BTC2_MARKET,
              kind: "feed",
              status: "active",
              mint_open: false,
              poke: null,
              execute: { matured: 0, bounty_hype: 0 },
              lost: false,
              silent: false,
              retire: true,
              barrier: null,
              touch: null,
              accrued_burn_hype: 0,
              reclaim: ["7"],
              oracle_age_secs: 86_400,
            },
          ],
          proofs_due: [],
          burn_grid: null,
          burn: null,
          how: {
            execute: "execute(max, bounty_to): settles due tickets FIFO at their own readings and pays the executor bounty (anyone)",
            poke: "poke(): applies the next reading, so the losing pot pays the winner, and settles up to 16 tickets (anyone)",
            retire: "retire(): once the timelock sunset a market or its version, starts its freeze (anyone)",
            claim: "claimFor(account): pays an account's owed HYPE to that account (anyone)",
            collect: "collectFees(): sends accrued burn to the BurnVault (anyone, from any wallet; no kind builds it)",
            reclaim: "reclaim(id): returns a quarantined redeem's shares to its refundTo (anyone, from any wallet; no kind builds it)",
            burn: "buyAndBurn() on the BurnVault: in the first 10 s of a window once its four grid readings are proven (anyone)",
          },
        },
        "GET /api/arena?keeper=1",
      ),
    },
  },
  postArena: {
    request: {
      buy: ex(BuyRequest, { kind: "buy", market: "TSLAx", side: "UP", hype: 0.1, payer: ALICE }),
      sell: ex(SellRequest, { kind: "sell", market: "TSLAx", side: "DOWN", pct: 100, payer: ALICE }),
      execute: ex(ExecuteRequest, { kind: "execute", market: "TSLAx", payer: ALICE }),
      poke: ex(PokeRequest, { kind: "poke", market: "BTC", payer: ALICE }),
      claim: ex(ClaimRequest, { kind: "claim", account: SEAT1, payer: ALICE }),
      retire: ex(RetireRequest, { kind: "retire", market: BTC2_MARKET, payer: ALICE }),
      prove: ex(ArenaProveRequest, { kind: "prove", market: "FROGE", payer: ALICE }, "Post a v4 market's price proof (no v4 market lists on Elysium)"),
      "create-market": ex(CreateMarketRequest, { kind: "create-market", pool: FROG_POOL, payer: ALICE }, "List a coin on its V3 pool (a 400 on Elysium, where no coin lists)"),
      "create-market-v4": ex(CreateMarketRequest, { kind: "create-market", mint: TOAD, venue: "uniswap-v4", payer: ALICE }, "List a coin on its Uniswap v4 pool (a 400 on Elysium, where no coin lists)"),
    },
    response: {
      buy: ex(BuyResponse, {
        tx: tx(TSLAX_MARKET, calldata("a7c3e1f0", "0", ALICE), "100000000000000000"),
        summary: {
          kind: "buy",
          ticker: "TSLA",
          market: TSLAX_MARKET,
          side: "UP",
          symbol: "TSLAUP",
          hype: 0.1,
          fee_hype: 0.004,
          expect_tokens: 1.8426,
          nav_hype: 0.0521,
          leverage: 88.4,
          recipient: ALICE,
          referrer: null,
          matures: "fills at NAV at the first relayed round observed more than 60 s after this commit (4% fee); a round that marks a market closure fills nothing",
          risk: null,
          proof_fee_hype: null,
        },
      }),
      sell: ex(SellResponse, {
        tx: tx(TSLAX_MARKET, calldata("5b2f8e91", "1", "1feb3dd067660000")),
        summary: {
          kind: "sell",
          ticker: "TSLA",
          market: TSLAX_MARKET,
          side: "DOWN",
          symbol: "TSLADN",
          units: 2.3,
          pct: 100,
          via: "pot",
          expect_hype: 0.11,
          fee_hype: 0.004583,
          recipient: ALICE,
          matures: "fills at NAV at the first relayed round observed more than 60 s after this commit (4% fee); a round that marks a market closure fills nothing",
          proof_fee_hype: null,
        },
      }),
      execute: ex(ExecuteResponse, {
        tx: tx(TSLAX_MARKET, calldata("c0ffee01", "2", ALICE)),
        summary: { kind: "execute", ticker: "TSLA", market: TSLAX_MARKET, matured: 2, bounty_hype: 0.0004 },
      }),
      poke: ex(PokeResponse, {
        tx: tx(BTC_MARKET, calldata("9e5faafc", ALICE, "0")),
        summary: { kind: "poke", ticker: "BTC", market: BTC_MARKET, pending: { pays: "DOWN", amount_hype: 0.045 } },
      }),
      retire: ex(RetireResponse, {
        tx: tx(BTC2_MARKET, "0xa4874d77"),
        summary: { kind: "retire", ticker: "BTC", market: BTC2_MARKET, freezes: "freezes at the first reading after this call; redemptions stay open" },
      }),
      prove: ex(ArenaProveResponse, {
        tx: tx(addr("0c1e", 1), calldata("6d1f2a37", "1", ALICE)),
        summary: {
          kind: "prove",
          ticker: "FROGE",
          market: addr("aa", 4),
          oracle: addr("0c1e", 1),
          tau: T - 4,
          post_by: T + 116,
          tickets: 2,
          earns_hype: 0.00032,
          beneficiary: ALICE,
          root_stored: false,
        },
      }),
      "create-market": ex(CreateMarketResponse, {
        tx: tx(addr("fac", 1), calldata("3d1f00c2", FROG_POOL, "5a9177a")),
        summary: {
          kind: "create-market",
          mint: FROG,
          symbol: "FROG",
          venue: "uniswap-v3",
          pool: FROG_POOL,
          pool_id: null,
          fee: 10_000,
          send_by: null,
          market: addr("aa", 3),
          up_token: addr("5d", 0x301),
          down_token: addr("5d", 0x302),
          up_symbol: "FROGUP",
          down_symbol: "FROGDN",
          url: `${SITE}/m/${addr("aa", 3)}`,
          next: "live now: buy or sell it",
        },
      }),
      "create-market-v4": ex(
        CreateMarketResponse,
        {
          tx: tx(addr("fac", 2), calldata("5b2e09a1", TOAD, "1"), "2000000000"),
          summary: {
            kind: "create-market",
            mint: TOAD,
            symbol: "TOAD",
            venue: "uniswap-v4",
            pool: addr("0c", 0x7a0d),
            pool_id: hash(0x7a0d),
            fee: 10_000,
            send_by: T + 118,
            market: addr("aa", 4),
            up_token: addr("5d", 0x401),
            down_token: addr("5d", 0x402),
            up_symbol: "TOADUP",
            down_symbol: "TOADDN",
            url: `${SITE}/m/${addr("aa", 4)}`,
            next: `land it before ${T + 118} (unix seconds), then buy ${addr("aa", 4)} UP <hype>`,
          },
        },
        "A v4 listing, its seed proof inside (a 400 on Elysium, where no coin lists)",
      ),
    },
  },
  getFeed: {
    response: {
      global: ex(FeedResponse, {
        at: T * 1000,
        events: [
          { sig: hash(0x101), log_index: 3, block: 104_221_906, ts: T - 12, kind: "buy", market: TSLAX_MARKET, ticker: "TSLA", actor: BOB, side: 0, tokens: 1.84, quote: "100000000000000000", ticket: "41" },
          { sig: hash(0x101), log_index: 1, block: 104_221_906, ts: T - 12, kind: "rebalance", market: TSLAX_MARKET, ticker: "TSLA", actor: CAROL, paid: { from: 1, to: 0, amount: "210000000000000000" } },
          { sig: hash(0x0fe), log_index: 0, block: 104_221_874, ts: T - 20, kind: "commit", market: BTC_MARKET, ticker: "BTC", actor: ALICE, side: 0, quote: "100000000000000000", ticket: "42" },
          { sig: hash(0x0fa), log_index: 2, block: 104_221_101, ts: T - 95, kind: "sell", market: BTC_MARKET, ticker: "BTC", actor: CAROL, side: 1, tokens: 2, quote: "95040000000000000", ticket: "17" },
          { sig: hash(0x0f0), log_index: 0, block: 104_219_440, ts: T - 300, kind: "listed", market: addr("aa", 5), ticker: "NVDA", actor: BOB },
          { sig: hash(0x0e8), log_index: 5, block: 104_219_002, ts: T - 410, kind: "roll", market: TSLAX_MARKET, ticker: "TSLA", actor: CAROL, side: 0, epoch: 1 },
          { sig: hash(0x0e4), log_index: 0, block: 104_218_960, ts: T - 450, kind: "convert", market: TSLAX_MARKET, ticker: "TSLA", actor: ALICE, side: 0, tokens: 0.5, epoch: 0 },
        ],
      }),
    },
  },
  getWinners: {
    response: {
      winners: ex(WinnersResponse, {
        at: T,
        count: 1,
        wallets: 1,
        total_hype: 0.1332949,
        exits: 1,
        race: {
          rule: "each wallet's closed HYPE P&L during the round: UP and DOWN cash-outs (gains less losses) plus referral fees; any address on chain may place, except the keeper; on a tie the earlier finisher places higher",
          live: { start: T - 43_200, end: T + 43_200, prizes_hype: [0.2, 0.1, 0.05], prize_hype: 0.35, final: false, leaders: leaders24 },
          last: null,
          rolling: null,
        },
        boards: { "24h": leaders24, "7d": leaders24, "30d": leaders24, all: leaders24 },
        refs: {
          at: T,
          "24h": [{ wallet: CAROL, earned_hype: 0.0006, referred_hype: 0.15, deposits: 2, referred_wallets: 2, last: T - 4000 }],
          "7d": [],
          "30d": [],
          all: [],
        },
        wins: [
          // a DOWN exit that more than doubled (ret 1.3236, held 30.8 h)
          { sig: hash(0x501), log_index: 4, ts: T - 9000, wallet: ALICE, kind: "exit", market: TSLAX_MARKET, ticker: "TSLA", side: 1, cost_hype: 0.1007053, out_hype: 0.2340002, gain_hype: 0.1332949, ret: 1.323611696, hold_s: 110_908, per_hour_hype: 0.0043266, category: "stock" },
        ],
      }),
    },
  },
  getLeaders: {
    response: {
      wallets: ex(WalletsResponse, { wallets: [{ owner: ALICE, value_hype: 0.4335, valueUsd: 27.25, positions: 1, biggest: { ticker: "TSLA", side: 1, value_hype: 0.4335, valueUsd: 27.25 } }] }, "GET /api/leaders"),
      market: ex(
        MarketBoard,
        {
          market: TSLAX_MARKET,
          ticker: "TSLA",
          sides: [
            [{ owner: BOB, tokens: 46.8, valueUsd: 153.27, redeemUsd: 147.14, redeem_hype: 2.3407, share: 0.5947 }],
            [{ owner: CAROL, tokens: 72.7, valueUsd: 227.58, redeemUsd: 218.48, redeem_hype: 3.4756, share: 1 }],
          ],
          leverage: [88.4, 113.1],
        },
        "GET /api/leaders?m=<market>",
      ),
      active: ex(
        ActiveResponse,
        {
          hours: 24,
          active: [
            { owner: BOB, in: "50000000000000000", out: "0", net: "-50000000000000000", trades: 1, markets: 1, last: T - 12, top: { market: TSLAX_MARKET, ticker: "TSLA", side: 0, quote: "50000000000000000" } },
          ],
        },
        "GET /api/leaders?active=24",
      ),
      markets: ex(
        MarketStatsResponse,
        { hours: 24, markets: [{ market: TSLAX_MARKET, vol: "6900000000000000000", trades: 14, traders: 6, last: T - 12, born: T - 86_400 * 3 }] },
        "GET /api/leaders?markets=24",
      ),
    },
  },
  getPortfolio: {
    response: {
      portfolio: ex(PortfolioResponse, {
        wallet: ALICE,
        at: T - 2,
        block: 104_221_910,
        hype: 0.031,
        owed: [{ market: TSLAX_MARKET, ticker: "TSLA", wei: "700000000000000", hype: 0.0007 }],
        referrer: CAROL,
        positions: [
          { market: TSLAX_MARKET, ticker: "TSLA", category: "stock", side: "DOWN", symbol: "TSLADN", epoch: 0, current: true, token: TSLAX_DN, shares: "2300000000000000000", converted: "2300000000000000000", value_hype: 0.11454, worth_hype: 0.10996, cost_hype: 0.1 },
          { market: BTC_MARKET, ticker: "BTC", category: "crypto", side: "UP", symbol: "BTCUP", epoch: 0, current: false, token: BTC_UP, shares: "2000000000000000000", converted: "1500000000000000000", value_hype: 0.07575, worth_hype: 0.07272, cost_hype: 0.08 },
        ],
        pending: [
          { id: "42", market: BTC_MARKET, ticker: "BTC", kind: "mint", side: "UP", epoch: 1, amount: "100000000000000000", recipient: ALICE, refund_to: ALICE, committed_at: T - 20, matured: false, sig: hash(42), forfeit_hype_if_lost: null },
        ],
        totals: { positions_hype: 0.18268, pending_hype: 0.1, owed_hype: 0.0007, equity_hype: 0.31438, equity_usd: 19.76 },
      }),
    },
  },
  getRef: {
    response: {
      ref: ex(RefResponse, {
        wallet: CAROL,
        referrals: 2,
        deposits: "150000000000000000",
        earned: "600000000000000",
        recent: [
          { sig: hash(0x601), log_index: 2, ts: T - 4000, funder: BOB, deposit: "100000000000000000", fee: "400000000000000" },
          { sig: hash(0x602), log_index: 0, ts: T - 5200, funder: ALICE, deposit: "50000000000000000", fee: "200000000000000" },
        ],
      }),
    },
  },
  getPrice: { response: { price: ex(PriceResponse, { hypeUsd: 62.86, at: T * 1000 }) } },
  getReadings: {
    response: {
      stock: ex(
        ReadingsResponse,
        {
          at: T * 1000,
          market: TSLAX_MARKET,
          feed: TSLAX_FEED,
          path: "stock",
          source: TSLAX_MINT,
          origin: null,
          decimals: 18,
          readings: [
            {
              round: 8_342,
              answer: "411900000000000000000",
              price: 412.37,
              observed_at: T - 12,
              ref: "470123912",
              flags: 0,
              poster: addr("6ee9", 1),
              signers: [addr("516", 1)],
              tx: hash(0x8342),
              log_index: 2,
              block: 7_204_331,
              posted_at: T - 9,
            },
            {
              round: 8_341,
              answer: "410750000000000000000",
              price: 411.21,
              observed_at: T - 1800,
              ref: "470119401",
              flags: 0,
              poster: addr("6ee9", 1),
              signers: [addr("516", 1)],
              tx: hash(0x8341),
              log_index: 0,
              block: 7_190_002,
              posted_at: T - 1797,
            },
          ],
        },
        "GET /api/readings?market=tslax",
      ),
    },
  },
  getPage: {
    response: {
      stock: ex(PageMetaResponse, {
        title: "TSLAx · Tesla xStock · ±100× UP and DOWN pots",
        description:
          "Tesla xStock (TSLAx), a tokenized stock priced by its own market. UP pot 4.1 HYPE (88× payout) · DOWN pot 3.62 HYPE (113× payout) · price $412.37. Nothing liquidates; every reading settles in HYPE.",
        url: "https://sagitta.broker/m/tslax",
        image: "https://api.sagitta.broker/api/og?m=tslax&v=1f3a9c2b7d4e",
        imageAlt: "TSLAx ±100× market card: price, 24 h chart, and the UP and DOWN pots",
        siteName: "sagitta.broker",
        xHandle: "@sagittabroker",
        cacheControl: "public, max-age=0, must-revalidate",
      }),
    },
  },
  getSearch: {
    response: {
      search: ex(SearchResponse, {
        q: "koi",
        cat: null,
        tokens: [{ mint: KOI_COIN, symbol: "KOI", name: "Koi", logo: null, price: 0.004888, mc: 4_888_000, liq: 790_000, vol24: 51_000, chg24: 6.2, verified: true, launchpad: true, category: "memecoin" }],
      }),
    },
  },
  getRunners: {
    response: {
      runners: ex(RunnersResponse, {
        at: T * 1000,
        cat: null,
        runners: [
          {
            mint: KOI_COIN,
            symbol: "KOI",
            name: "Koi",
            logo: null,
            price: 0.004888,
            mc: 4_888_000,
            vol24: 51_000,
            chg24: 6.2,
            liq: 790_000,
            rank: 1,
            launchpad: true,
            category: "memecoin",
            badge: "launchpad",
            market: { key: KOI_MARKET, levUp: 117.86, levDown: 84.85 },
            listable: { id: KOI_POOL, venue: "uniswap-v3", quote: "WHYPE", tvl: 790_000 },
            feed: null,
            reason: null,
            venue_hint: "uniswap-v3",
          },
        ],
      }),
    },
  },
  getPoolVol: { response: { poolvol: ex(PoolVolResponse, { [KOI_POOL]: { vol24: 51_000, liq: 790_000 }, [FROG_POOL]: { vol24: null, liq: null } }) } },
  getAsset: { response: { asset: ex(AssetInfo, { mint: KOI_COIN, name: "Koi", symbol: "KOI", image: `${API}/api/icon?mint=${KOI_COIN}`, decimals: 18 }) } },
  getMeta: {
    response: {
      up: ex(TokenMeta, {
        name: "Sagitta TSLA UP",
        symbol: "TSLAUP",
        description: "Gains 100× power when Tesla xStock (TSLAx) rises against USD: every reading that moves the price makes the DOWN pot pay the UP pot. Redeemable for its share of the pot. sagitta.broker",
        image: `${API}/api/img?mint=${TSLAX_UP}&s=up`,
        external_url: SITE,
        attributes: [
          { trait_type: "underlying", value: "TSLAx" },
          { trait_type: "side", value: "UP" },
          { trait_type: "leverage", value: "100× power" },
          { trait_type: "quote", value: "USD" },
        ],
      }),
    },
  },
  getTokenList: {
    response: {
      list: ex(TokenList, {
        name: "Sagitta side tokens",
        timestamp: "2026-11-04T12:00:00.000Z",
        version: { major: 1, minor: 0, patch: 0 },
        tokens: [
          { chainId: CHAIN, address: TSLAX_UP, name: "Sagitta TSLA UP", symbol: "TSLAUP", decimals: 18, tags: ["sagitta", "up"], extensions: { market: TSLAX_MARKET, side: "UP", underlying: null } },
          { chainId: CHAIN, address: TSLAX_DN, name: "Sagitta TSLA DOWN", symbol: "TSLADN", decimals: 18, tags: ["sagitta", "down"], extensions: { market: TSLAX_MARKET, side: "DOWN", underlying: null } },
        ],
      }),
    },
  },
  getDeployment: {
    response: {
      prelaunch: ex(DeploymentResponse, { chain_id: CHAIN, available: false, reason: "Not deployed on this chain.", registry: null, timelock: null, guardian: null, versions: [] }),
      live: ex(DeploymentResponse, {
        chain_id: CHAIN,
        available: true,
        reason: null,
        registry: addr("4e9", 1),
        timelock: addr("71c", 1),
        guardian: addr("9a4d", 1),
        versions: [{ version: 1, factory: addr("fac", 1), live: true, sunset: false, paused: false, markets: 3 }],
      }),
    },
  },
  getProofsDue: {
    response: {
      due: ex(ProofsDueResponse, {
        at: T * 1000,
        proofs_due: [
          {
            oracle: addr("0c1e", 1),
            pool_id: hash(0x4f),
            tau: T - 4,
            fetch_by: T + 6,
            post_by: T + 116,
            markets: [{ market: addr("aa", 4), ticker: "FROGE", kind: "ticket", tickets: 2, exposure_hype: 0.04, earns_hype: 0.00032, freeze_due: false }],
            posted: false,
          },
        ],
        burn_grid: {
          oracle: addr("0c1e", 2),
          next_window: T + 600,
          grid: [
            { tau: T - 1, posted: false },
            { tau: T - 601, posted: true },
            { tau: T - 1_201, posted: true },
            { tau: T - 1_801, posted: true },
          ],
          ready: false,
        },
      }),
    },
  },
  postProve: {
    request: { prove: ex(ProveRequest, { market: "FROGE", payer: ALICE }, "Post a v4 market's price proof") },
    response: {
      prove: ex(ProveResponse, {
        tx: tx(addr("0c1e", 1), calldata("6d1f2a37", "1", ALICE)),
        summary: {
          ticker: "FROGE",
          market: addr("aa", 4),
          oracle: addr("0c1e", 1),
          tau: T - 4,
          post_by: T + 116,
          tickets: 2,
          earns_hype: 0.00032,
          beneficiary: ALICE,
          root_stored: false,
        },
      }),
    },
  },
  getKeyChallenge: {
    response: {
      issue: ex(KeyChallenge, { address: ALICE, purpose: "issue", message: keyMessage("issue"), domain: "api.sagitta.broker", chain_id: CHAIN, nonce: NONCE, expires_at: T + 300 }),
    },
  },
  postKeys: {
    request: { issue: ex(KeySignedRequest, { address: ALICE, message: keyMessage("issue"), signature: SIGNATURE }) },
    response: {
      issued: ex(KeyIssued, {
        key: "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw",
        prefix: "sk_sag_Qm9fWx3a",
        address: ALICE,
        tier: "key",
        limit: 30,
        window_s: 60,
        created_at: T,
        rotated: false,
      }),
    },
  },
  deleteKeys: {
    request: { revoke: ex(KeySignedRequest, { address: ALICE, message: keyMessage("revoke"), signature: SIGNATURE }) },
    response: { revoked: ex(KeyRevoked, { address: ALICE, revoked: true, prefix: "sk_sag_Qm9fWx3a" }) },
  },
  postSession: {
    request: { session: ex(SiteSessionRequest, { turnstile: "0.Zm9yIGV4YW1wbGUgb25seQ.example-turnstile-token" }) },
    response: {
      session: ex(SiteSession, {
        token: "v1.eyJpZCI6IkV4YW1wbGVPbmx5X19fX19fX19fXyIsImlwIjoiMjAzLjAuMTEzLjEiLCJuZXQiOiJtYWlubmV0IiwiZXhwIjoxNzkzNzk1NDAwfQ.ZXhhbXBsZS1zaWduYXR1cmUtbm90LXJlYWwtYXQtYWxsLTAwMDAw",
        expires_at: T + 1_800,
        ttl_s: 1_800,
        limit: 300,
        window_s: 60,
      }),
    },
  },
  getPoolApr: { response: { apr: ex(PoolAprResponse, { day: 41.2, week: 37.9, tvl: 790_000, feeRate: 0.01 }) } },
};
