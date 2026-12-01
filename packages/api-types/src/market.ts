// One market shape for the board (/api/markets) and everything that embeds a market.
// Field values follow the core's views (docs/design/core.md v2, IMarket and IRegistry): `kind` is config().kind,
// `status` is status(), `mint_open` is the Registry's mintGate(), a side's `live` is isLive(side), and a feed's
// `feed_class` is config().feedClass.
// Renames: price_rfstacc -> nav_hype, pot_sol -> pot_hype. Dropped with the bonding curves: curve_rfstacc, owed, at_floor.
// Dropped with the depth tiers (owner, 2026-11-04): pool_tvl_usd, thin, thin_oracle_usd. Added: kind, status, version,
// mint_open, mint_closed, each side's live, and either manipulation_cost_hype (pool) or feed (Chainlink). C3 adds the
// venue (a pool market reads a Uniswap V3 pool or, through proven readings, a Uniswap v4 pool), a v4 market's terms
// (v4: its oracle, pool and proof fee), its proof status (proof), the house token's burn panel (burn), and quote
// markets: priced in their quote token, with a HYPE-equivalent reference price that is for reference only. Each row also
// carries accrued_burn_hype, which the arena's keeper view carried before the arena was dropped (owner, 2026-11-09).
// Elysium (from the Solana line): every row names how it is priced (`badge`: relayed, history or chainlink) and a
// relayed market's reading status (`reading`); a stock-token market is its own kind, `stock`, with its issuer and
// session beside the feed it reads, its own symbol (TSLAx) and the underlying's ticker (TSLA), and its price shown as
// the share price (the signed per-raw-unit price divided by the token's ScaledUiAmount multiplier in force now). The public
// *_eth fields became *_hype (owner, 2026-11-28). Memecoins (docs/decisions.md, "Elysium memecoins"): a memecoin row
// carries its origin chain (`origin`: solana, robinhood or elysium), the badge the site shows on memecoin rows only. A
// Pump.fun or Pons coin is a feed row on its pool feed (feed_class pool, venue pumpswap or uniswap-v4, badge relayed), a
// Montra coin a pool row on its v4 pool's proven readings; each is priced in its own quote (SOL, ETH or HYPE). The board's
// snapshot carries, beside the applied readings (`series`), the display samples (`samples`, owner 2026-12-01): the price
// about every 15 s for the chart, so a market nobody trades still moves; never a price anything settles at.
import { z } from "zod";
import { CategoryIn } from "./legacy";
import { Address, Bytes32, nullableNumber, Side, UnixMillis, UnixSeconds, ChainId } from "./primitives";

/**
 * The market's family. pool: a memecoin priced from its canonical pool, a Uniswap V3 pool (config().kind Pool) or a
 * Uniswap v4 pool through proven readings (config().kind V4); `venue` tells them apart. feed: a Chainlink feed.
 */
export const MarketKind = z
  .enum(["pool", "feed", "stock"])
  .meta({
    description:
      "pool: a memecoin, priced from its canonical pool (venue uniswap-v4: proven readings of its v4 pool, a Montra coin on Elysium; venue uniswap-v3: the coin/WHYPE or coin/quote V3 pool); feed: priced from a relayed feed (a crypto feed's copied Chainlink rounds, or a Pump.fun or Pons coin's pool rounds, category memecoin), or a Chainlink feed; stock: a tokenized stock or ETF (xStocks, Ondo, Backpack), priced per raw unit from its own market through a relayed feed",
  });
export type MarketKind = z.output<typeof MarketKind>;

/**
 * status(), forward only: active -> sunset -> frozen, or active -> frozen. Markets start active: seed() takes the first
 * reading, and there is no warm-up. sunset: retire() ran after the timelock sunset the market or its version; no new
 * mints, and it freezes at the first reading after retireTime. frozen: final, after that reading or after a waiting
 * ticket heard no maturing reading for 7 days; pending tickets settle at the frozen NAV (mints refund). Redemptions
 * never close.
 */
export const MarketStatus = z
  .enum(["active", "sunset", "frozen"])
  .meta({ description: "Lifecycle: active, sunset (retire() ran: no new mints, freezes at the next reading), frozen (final: settles at its frozen NAV)" });
export type MarketStatus = z.output<typeof MarketStatus>;

/** Why mintGate() reports closed: commitMint then reverts MintClosed or WrongStatus, and a queued mint refunds. */
export const MintClosedReason = z
  .enum(["paused", "sunset", "frozen"])
  .meta({
    description:
      "paused: the guardian paused mints on this market, its version or everything; sunset: the timelock sunset the market or its version, or the Registry closed its pricing route: it blocked its coin, delisted its quote, pinned another pool for its route, or turned its feed off (retire() follows; `risk` says which); frozen: final",
  });

/** Where a market's readings come from. */
export const Venue = z
  .enum(["uniswap-v3", "uniswap-v4", "chainlink", "jupiter", "pumpswap"])
  .meta({
    description:
      "uniswap-v3: the stored observations of a V3 pool; uniswap-v4: proven slot0 readings of past seconds of a v4 pool (a Montra coin on Elysium: a ticket committed at second c fills at the reading of c + 1), or a Pons coin's v4 pool on Robinhood Chain, read behind its head and relayed as pool rounds; chainlink: a Chainlink feed's rounds; jupiter: a stock token's own market price, from Jupiter's price API; pumpswap: a Pump.fun coin's PumpSwap pool on Solana, read from Solana's finalized history and relayed as pool rounds",
  });
export type Venue = z.output<typeof Venue>;

/** A memecoin's origin chain: the badge memecoin rows carry. */
export const Origin = z
  .enum(["solana", "robinhood", "elysium"])
  .meta({ description: 'A memecoin\'s origin chain: "solana" (a Pump.fun coin, priced in SOL), "robinhood" (a Pons coin on Robinhood Chain, priced in ETH) or "elysium" (a Montra coin, priced in HYPE)' });
export type Origin = z.output<typeof Origin>;

/** How a market's readings are made: the badge every market carries. */
export const Badge = z
  .enum(["relayed", "history", "chainlink"])
  .meta({
    description:
      "relayed: rounds of a relayed feed (a stock token's Jupiter price at its blockId, a copied round of a Chainlink feed on Solana, or a memecoin's pool round: the mean of three marks 5 s apart of its pool's history on its origin chain), signed by Sagitta's price signers and posted on chain, each one listed by GET /api/readings; history: a pool's own record of its past prices, read by the market with no one's signature; chainlink: a Chainlink feed's own rounds",
  });
export type Badge = z.output<typeof Badge>;

/** Where a relayed market's next reading stands: the observation time its queue's head waits for. */
export const ReadingStatus = z
  .object({
    next_target: UnixSeconds.nullable().meta({
      description:
        "The first observation time that fills the queue's head: its oldest waiting ticket's commit time + 61 s (a round observed more than 60 s after the commit), on a memecoin's pool feed the first time on the 5 s grid more than 15 s after it, or the retire barrier's; null when nothing waits",
    }),
    posted: z.boolean().meta({ description: "A round observed at or after next_target, with no closure flag, is on the feed (as indexed): the next execute applies it" }),
    newest: UnixSeconds.nullable().meta({ description: "The observation time of the feed's newest round" }),
    round: z.int().positive().nullable().meta({ description: "The feed's newest round number; GET /api/readings lists every round" }),
  })
  .meta({ description: "A relayed market's reading status. Rounds post on demand: a ticket's round is signed and posted once its time comes" });
export type ReadingStatus = z.output<typeof ReadingStatus>;

/** A stock token's issuer. */
export const Issuer = z.enum(["xstocks", "ondo", "backpack"]).meta({ description: "The stock token's issuer: xStocks, Ondo Global Markets or Backpack" });
export type Issuer = z.output<typeof Issuer>;
export type MintClosedReason = z.output<typeof MintClosedReason>;

/**
 * config().feedClass: the class the Registry lists a feed under. On Elysium it changes no rule (FeedReading reads every
 * relayed round with the crypto class's maturity; a closure is the signed CLOSURE flag).
 */
export const FeedClass = z
  .enum(["crypto", "equity24x5", "pool"])
  .meta({
    description:
      "The class the Registry lists the feed under: crypto for a copied Chainlink feed, equity24x5 for a stock token's feed, pool for a memecoin's pool feed. A round matures tickets committed more than 60 s before its observation time, or more than 15 s on a pool feed; only a round the price signers flag as a closure (an Ondo token's first reading more than 23 h after its previous one) pays its move but matures nothing new, and a pool round carries no flags",
  });
export type FeedClass = z.output<typeof FeedClass>;

export const FeedInfo = z
  .object({
    id: z.string().min(1).meta({ description: "The feed's pair, from its description (a memecoin's stem and its quote)", examples: ["TSLA/USD"] }),
    proxy: Address.meta({ description: "The feed the market reads (AggregatorV3Interface): a relayed feed, or a Chainlink proxy" }),
    feed_class: FeedClass,
    updated_at: UnixSeconds.meta({ description: "updatedAt of the newest round" }),
    closed: z.boolean().meta({ description: "Always false for a relayed feed, which is every feed on Elysium: rounds post whenever tickets need them. Where a stock's market is closed, its row's session says so" }),
    account: z
      .string()
      .nullable()
      .default(null)
      .meta({ description: "What a relayed feed relays: a stock token's mint or a Chainlink feed account on Solana, or a memecoin's pool (a PumpSwap pool account, or a Robinhood Chain v4 PoolId); null for a feed read directly" }),
  })
  .meta({ description: "The feed a market reads: a relayed feed (its rounds signed by Sagitta's price signers), or a Chainlink feed." });
export type FeedInfo = z.output<typeof FeedInfo>;

export const SideRow = z
  .object({
    symbol: z.string().meta({ description: "<SYM>UP or <SYM>DN", examples: ["TSLAUP"] }),
    name: z.string().meta({ description: "The side token's name: Sagitta <SYM> UP or Sagitta <SYM> DOWN, with #n for a later epoch's tokens (<SYM> 100× UP or DOWN until the box has read it)", examples: ["Sagitta TSLA UP"] }),
    token: Address.meta({ description: "The side token (ERC-20)" }),
    decimals: z.int().min(0).max(36),
    nav_hype: z.number().nonnegative().meta({ description: "HYPE per share if redeemed at the next reading, before the 4% fee" }),
    leverage: nullableNumber.meta({ description: "Leverage now if this side wins the next move: L · other pot / own pot. null when undefined (both pots empty); 1e9 stands in for an empty own pot" }),
    pot_hype: z.number().nonnegative().meta({ description: "HYPE in this side's pot" }),
    live: z.boolean().meta({ description: "isLive(side): supply is at least MIN_LIVE_SUPPLY. On V3 pool and Chainlink markets a reading pays nothing while either side is below it, and a big enough mint revives it; on a v4 market a side below it plays at reduced size" }),
    supply: z.number().nonnegative().meta({ description: "Shares outstanding, UI units" }),
    circulating: z.number().nonnegative().meta({ description: "Shares outside the market's custody (supply minus shares held for pending redeems)" }),
  })
  .meta({ description: "One side of a market" });
export type SideRow = z.output<typeof SideRow>;

export const OracleInfo = z
  .object({
    spot: nullableNumber.meta({ description: "Newest reading: the coin in its quote (pool) or the feed's answer in its quote (feed)" }),
    twap: nullableNumber.meta({ description: "The last reading the market applied (V3: the 2-observation mean tick of a stored pair; v4: the proven slot0 of its second)" }),
    quote: z
      .string()
      .min(1)
      .max(16)
      .meta({
        description:
          "Unit of spot and twap: a feed's quote (USD for a stock token or a USD feed; an exchange-rate feed's other token, as feed.id names it: BTC for LBTC/BTC), a memecoin's own quote (SOL, ETH or HYPE, per whole coin), or the quote token's symbol (a quote market, e.g. USDG or CBBTC)",
        examples: ["USD", "BTC", "HYPE"],
      }),
    venue: Venue,
    pool: Address.nullable().meta({ description: "Pool markets: the canonical V3 pool (uniswap-v3), or the pool's V4PoolOracle, its source (uniswap-v4); null for feed markets" }),
    updated_at: UnixSeconds.nullable().meta({ description: "state().lastObs: the data time of the last applied reading (V3: its newer observation; v4: its second; feed: the round's observation time)" }),
    quote_token: Address.nullable().meta({ description: "A quote market's quote token (an allowlisted quote, e.g. USDG); null when the market is priced in HYPE or USD. Pots, fees and payouts stay in HYPE" }),
    ref_hype: nullableNumber.meta({
      description:
        "Reference only: a quote market's spot converted to HYPE at the quote's and HYPE's USD prices. The market never reads it: every move is measured in the quote. null for HYPE-quoted and feed markets, or when a price is unavailable",
    }),
  })
  .meta({ description: "Where a market's price comes from. Prices are never read from live slot0, reserves or balances." });
export type OracleInfo = z.output<typeof OracleInfo>;

export const PendingMove = z
  .object({
    pays: Side.meta({ description: "The side that pays" }),
    amount_hype: z.number().nonnegative(),
  })
  .meta({ description: "The move the next poke or trade would apply: the newest stored pair on an idle pool market, else the waiting ticket's maturing reading" });
export type PendingMove = z.output<typeof PendingMove>;

/** A v4 market's terms (config().kind V4). */
export const V4Info = z
  .object({
    oracle: Address.meta({ description: "The pool's V4PoolOracle: proven readings, each with its poster" }),
    pool_id: Bytes32.nullable().meta({ description: "keccak256 of the pool key; null until the indexer has read the key" }),
    hooks: Address.nullable().meta({ description: "The pool's hook (a launchpad's hook, or 0x0 for none); null until read" }),
    proof_fee_hype: z.number().nonnegative().meta({ description: "config().proofFee: what each commit pays on top, outside Frozen, to the poster of the reading that matures it. Forfeited if the ticket's own reading is lost" }),
    freeze_due: z.boolean().meta({ description: "freezeDue(): a loss run reached 7 days, so the market freezes once every ticket committed by then has settled on its own reading" }),
    loss_run: z
      .object({
        start: UnixSeconds.meta({ description: "state().cursor: the barrier time of the loss that opened the run" }),
        last_loss_at: UnixSeconds.meta({ description: "state().lastLossAt: the latest loss" }),
        open: z.boolean().meta({ description: "A loss within the last 6 h (or a due freeze): idle readings do not apply" }),
      })
      .nullable()
      .meta({ description: "The current loss run; null before the first loss" }),
  })
  .meta({ description: "A v4 market: readings are proven slot0 values of past seconds, posted by anyone for the proof fee" });
export type V4Info = z.output<typeof V4Info>;

/** Where the market's next reading stands: the target the head of its queue waits on. */
export const ProofStatus = z
  .object({
    next_target: UnixSeconds.nullable().meta({ description: "The second whose reading the market waits on: the first unmatured ticket's commit time + 1, or the retire barrier's; null when nothing waits" }),
    fetch_by: UnixSeconds.nullable().meta({ description: "next_target + 10 s: past it only a deep archive serves the proof's eth_getProof" }),
    post_by: UnixSeconds.nullable().meta({ description: "next_target + 120 s: posts revert from this second on, and once a later reading exists the target is lost (refund less the fee and 2%)" }),
    posted: z.boolean().meta({ description: "The target's reading is stored (as indexed)" }),
    newest: UnixSeconds.nullable().meta({ description: "The newest proven second of the pool" }),
  })
  .meta({ description: "A v4 market's proof status (a market kind no Elysium market uses). Anyone may post a target's proof and earn its tickets' proof fees" });
export type ProofStatus = z.output<typeof ProofStatus>;

/** The house token's burn (its market only). */
export const BurnPanel = z
  .object({
    next_window: UnixSeconds.meta({ description: "BurnVault.nextBurnWindow(): the next second a burn may run (the first 10 s of each 10-minute window, 60 s after the last burn)" }),
    vault_hype: z.number().nonnegative().meta({ description: "HYPE in the BurnVault, the grid fees it owes posters included" }),
    next_spend_hype: z
      .number()
      .nonnegative()
      .meta({ description: "What the next burn spends (BurnVault.previewSpend()): 5% of the vault's free balance, its HYPE less the grid fees it owes posters (totalOwed), capped at maxSpend" }),
    burned_coin: z.number().nonnegative().meta({ description: "The coin bought and burned so far, in whole coins: the sum of every burn (BurnVault.BoughtAndBurned)" }),
    move_cap_pct: z.number().nonnegative().meta({ description: "The most a burn moves the price, in percent: the swap's sqrtP may fall at most 15 bps (about 0.30%)" }),
    expected_pay_pct: z.number().nonnegative().meta({ description: "What a move of move_cap_pct pays at 100×, in percent of the DOWN pot: the most a burn pays (about 26%)" }),
    pending_fees_coin: nullableNumber.meta({ description: "The pool hook's fees accrued in the coin, not yet swept (a sweep sells them into the pool: a push); null when unread" }),
    pending_tax_coin: nullableNumber.meta({ description: "The creator tax accrued in the coin, not yet swept; null when unread" }),
  })
  .meta({ description: "The house token's buy-and-burn, as its market page shows it. Burns move the price up, so DOWN pays" });
export type BurnPanel = z.output<typeof BurnPanel>;

const marketBase = {
  symbol: z.string().meta({
    description: "The market's own symbol: a stock token's own (xStocks' TSLAx, Ondo's TSLAon, Backpack's TSLA), a feed's, or a coin's. A stock market's side tokens carry the underlying's ticker instead (up.symbol, down.symbol)",
    examples: ["TSLAx"],
  }),
  ticker: z.string().meta({ description: "The underlying's ticker, which every issuer's token on it shares (TSLA for TSLAx, TSLAon and Backpack's TSLA); else the symbol", examples: ["TSLA"] }),
  mint: Address.nullable().meta({ description: "The underlying token (the coin, or a stock token). null for a feed with no token on chain." }),
  category: CategoryIn,
  market: Address,
  version: z.int().positive().meta({ description: "Factory version that created the market" }),
  listed_at: UnixSeconds.meta({ description: "When it was listed: Registry.record(market).createdAt, the block time of its MarketCreated event. Siblings' listing order (the /m/:key lead), so it never changes" }),
  status: MarketStatus,
  mint_open: z.boolean().meta({ description: "mintGate() is open and the market is active: buy can commit" }),
  mint_closed: MintClosedReason.nullable().meta({ description: "Why mints are closed; null while open. Exits always work" }),
  leverage: z.number().positive().meta({ description: "L, fixed at 100", examples: [100] }),
  badge: Badge,
  venue: Venue,
  origin: Origin.nullable()
    .default(null)
    .meta({ description: "A memecoin's origin chain, the badge the site shows on memecoin rows only; null for every other market (and from a box that predates the field)" }),
  oracle: OracleInfo,
  reading: ReadingStatus.nullable().meta({ description: "A relayed market's reading status; null for other markets" }),
  pending: PendingMove.nullable(),
  risk: z.string().nullable().meta({ description: "A warning in words, or null" }),
  up: SideRow,
  down: SideRow,
  accrued_burn_hype: z
    .number()
    .nonnegative()
    .default(0)
    .meta({ description: "state().accruedBurn: the burn share of fees the market holds; collectFees() sends it to the BurnVault (0 from a box that predates the field)" }),
};

export const PoolMarket = z
  .object({
    kind: z.literal("pool"),
    ...marketBase,
    manipulation_cost_hype: nullableNumber.meta({
      description:
        "The cost to move the price: the HYPE it takes to move the coin's own pool 1% in its cheaper direction, at the pool's thinnest point in the trailing 24 h, fee included. Uniswap V3: from the indexer's record of the pool's swaps, mints and burns. Uniswap v4: from proven state (storage proofs of the pool's price and liquidity, and its proven readings). Each moment's in-range liquidity is held fixed, so it is an estimate, never a floor. A quote market's figure is converted to HYPE at Chainlink USD prices, for reference. Pushing the coin's own pool is part of the game. null while unmeasured.",
    }),
    v4: V4Info.nullable().meta({ description: "A v4 market's terms; null on a V3 market" }),
    proof: ProofStatus.nullable().meta({ description: "A v4 market's proof status; null on a V3 market" }),
    burn: BurnPanel.nullable().meta({ description: "The house token's burn panel, on its market only; null elsewhere" }),
  })
  .meta({ description: "A memecoin market: fixed 100×, uncapped, priced from the coin's canonical pool (a Uniswap V3 pool, or proven readings of a Uniswap v4 pool) in HYPE or an allowlisted quote" });
export type PoolMarket = z.output<typeof PoolMarket>;

export const FeedMarket = z
  .object({
    kind: z.literal("feed"),
    ...marketBase,
    manipulation_cost_hype: z
      .null()
      .default(null)
      .meta({ description: "Always null: a Chainlink market has no pool to push, and its price moves only with the feed's rounds" }),
    feed: FeedInfo,
  })
  .meta({ description: "A Chainlink market: fixed 100×, uncapped, priced from Chainlink rounds" });
export type FeedMarket = z.output<typeof FeedMarket>;

export const StockMarket = z
  .object({
    kind: z.literal("stock"),
    ...marketBase,
    manipulation_cost_hype: z
      .null()
      .default(null)
      .meta({ description: "Always null: a stock market has no pool to push, and its price moves only with its relayed rounds" }),
    issuer: Issuer,
    session: z
      .enum(["open", "closed", "weekend"])
      .nullable()
      .meta({ description: "The underlying's trading session, for tokens whose market follows it; null for tokens that trade around the clock" }),
    feed: FeedInfo,
  })
  .meta({
    description:
      "A stock-token market: fixed 100×, uncapped, priced per raw unit from the token's own market (so splits and dividend multipliers never move it), through rounds of its relayed feed",
  });
export type StockMarket = z.output<typeof StockMarket>;

export const Market = z.discriminatedUnion("kind", [PoolMarket, FeedMarket, StockMarket]).meta({ description: "A market, by kind" });
export type Market = z.output<typeof Market>;

/** [unix seconds, price] pairs, oldest first: the readings the market applied (the board's sparkline and chart). */
export const PriceSeries = z
  .array(z.tuple([UnixSeconds, z.number()]))
  .meta({ description: "[unix seconds, price] per applied reading, oldest first (a stock's every point a share price at the multiplier in force now)" });

/**
 * [unix seconds, price] pairs, oldest first: the display price the box samples about every 15 s for the chart, beside
 * the applied readings (series). Never a price a ticket settles at.
 */
export const DisplaySeries = z
  .array(z.tuple([UnixSeconds, z.number()]))
  .default([])
  .meta({
    description:
      "The display price for the chart, [unix seconds, price] oldest first, in the same unit and scale as series. The box samples it about every 15 s from the sources the price signers read: Jupiter for a stock token (its share price) and a Pump.fun coin, the Chainlink feed account on Solana for a crypto feed, a Pons coin's newest swap, a Montra coin's newest proven reading. Display only: tickets settle on the applied readings (series), never on these. Every sample of the last 15 minutes, then the last of each 4 minutes back to 4 hours, then the last of each hour back to 7 days; a run of one price keeps its first and last points. Empty from a box that predates the field",
  });

export const PoolMarketSnapshot = PoolMarket.extend({ series: PriceSeries, samples: DisplaySeries }).meta({ description: "A memecoin market with its price series" });
export const FeedMarketSnapshot = FeedMarket.extend({ series: PriceSeries, samples: DisplaySeries }).meta({ description: "A feed market with its price series" });
export const StockMarketSnapshot = StockMarket.extend({ series: PriceSeries, samples: DisplaySeries }).meta({ description: "A stock market with its price series" });
export const MarketSnapshot = z
  .discriminatedUnion("kind", [PoolMarketSnapshot, FeedMarketSnapshot, StockMarketSnapshot])
  .meta({ description: "A market as the board loads it: the market plus its applied readings (series) and its display samples (samples)" });
export type MarketSnapshot = z.output<typeof MarketSnapshot>;

/** The BurnVault's balance and running totals (BurnVault.totals()), as the board shows them. */
export const BurnTotals = z
  .object({
    vault_hype: z.number().nonnegative().meta({ description: "HYPE in the BurnVault now, the grid fees it owes posters included" }),
    deposited_hype: z.number().nonnegative().meta({ description: "BurnVault.totals().deposited: every burn share collected from the markets, and any other deposit" }),
    spent_hype: z.number().nonnegative().meta({ description: "BurnVault.totals().spent: the HYPE every burn has spent buying the house token" }),
    burned_coin: nullableNumber.meta({ description: "BurnVault.totals().burned in whole coins: the house token bought and burned so far; null until the house token is set" }),
    accrued_hype: z.number().nonnegative().meta({ description: "The burn share the markets still hold (the rows' accrued_burn_hype summed): collectFees() moves it into the vault" }),
  })
  .meta({ description: "The burn vault: what it holds, what it has received and spent, and what it has burned" });
export type BurnTotals = z.output<typeof BurnTotals>;

export const MarketsResponse = z
  .object({
    at: UnixMillis.meta({ description: "When the snapshot was taken" }),
    chain_id: ChainId,
    markets: z.array(MarketSnapshot),
    burn: BurnTotals.nullable().default(null).meta({ description: "The burn vault's balance and totals; null when it can't be read (no deployment, or no chain access and nothing indexed)" }),
  })
  .meta({ description: "All markets at once, as the board shows them" });
export type MarketsResponse = z.output<typeof MarketsResponse>;
