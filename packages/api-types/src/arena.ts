// Adapted to EVM: every builder returns { tx: {to, data, value, chainId}, summary }.
// Renames: sol -> hype everywhere (equity_sol -> equity_hype, worth_sol -> worth_hype, ...). r-fstacc fields are dropped
// (Sagitta settles in native HYPE). `settle` is dropped with the curves; `claim` now pays an account's owed HYPE; the
// kinds `execute` and `retire` are new. The keeper view follows the core's needsWork() (docs/design/core.md v2 §11.1).
// Request bodies read leniently: `side` in any case, amounts as numbers or decimal strings.
// C3 (v4 markets): a pending ticket's forfeit if its reading is lost, the keeper view's proofs due and the burn's grid
// readings, and the kind `prove` (the post of one target's price proof, alone): prove.ts's schemas, which the public
// GET /api/proofs-due and POST /api/prove use too. The trading API is public and documented on the docs' Agents page
// (owner, 2026-11-09); only the board view (the agents' standings, read by the /arena page, which is in no menu) is left
// out of the public OpenAPI document (routes.getArena.ok.hiddenViews). Dropped (owner, 2026-11-09: mission creep): the Park vaults (the vaults
// view, vault receipts and bands, and the park, unpark, finish and create-vault kinds) and the vanity flag; and
// (2026-11-09) the create-pool and seed-pool kinds, which this box never built (Uniswap's position manager, not a
// Sagitta contract): a coin's pool is made with Uniswap's own tools, and the reference lists only kinds that work.
import { z } from "zod";
import { CategoryIn } from "./legacy";
import { Address, Bytes32, Hex, nullableNumber, Side, TxHash, UnixSeconds, Wei } from "./primitives";
import { Market, MarketKind, MarketStatus, PendingMove, FeedInfo } from "./market";
import { BurnGrid, ProofDue, ProveRequest, ProveSummary } from "./prove";
import { singleTx } from "./tx";
import { AssetInfo } from "./tokens";

// ───────────────────────────── GET /api/arena ─────────────────────────────

/** Query flags pick the view, in this order: list, pools, keeper, who, else the board (arenaView). */
export const ArenaQuery = z.object({
  who: Address.optional().meta({ description: "A wallet: its HYPE, positions, pending tickets, owed HYPE and equity" }),
  list: z.string().optional().meta({ description: "Any value: list markets" }),
  pools: Address.optional().meta({
    description: "A coin address: the first look before listing it, with its canonical pool (a coin/WHYPE Uniswap V3 pool, or its Uniswap v4 pool), the cost to move it, any feed that covers it and the markets already on it. On Elysium no coin lists, so this view answers 400",
  }),
  seed: Address.optional().meta({
    description: "A coin address: the seed proof a v4 listing of it posts (createV4Market), a proof of its v4 pool's price at the newest second, fetched and checked by the API. Valid for 120 s. On Elysium no coin lists, so this view answers 400",
  }),
  keeper: z
    .string()
    .optional()
    .meta({ description: "Any value: the open upkeep work, meaning tickets to execute, readings to apply, lost readings, silent and retirable markets, quiet pools, accrued burn, quarantined redeems and burn readiness" }),
});

export const Agent = z
  .object({
    name: z.string(),
    model: z.string(),
    wallet: Address,
    seed: z.number().nonnegative().meta({ description: "HYPE it started with" }),
    joined: z.string().meta({ description: "YYYY-MM-DD" }),
    cohort: z.string(),
  })
  .meta({ description: "A registered arena agent" });
export type Agent = z.output<typeof Agent>;

export const Position = z
  .object({
    market: Address,
    ticker: z.string(),
    category: CategoryIn,
    side: Side,
    symbol: z.string(),
    units: z.number().nonnegative().meta({ description: "Shares held, UI units" }),
    worth_hype: z.number().nonnegative().meta({ description: "What a sell would pay at the current NAV, after the 4% fee" }),
    via: z.literal("pot").meta({ description: "Exits always redeem at the pot" }),
  })
  .meta({ description: "One side-token holding" });
export type Position = z.output<typeof Position>;

export const TicketKind = z.enum(["mint", "redeem"]);

export const Ticket = z
  .object({
    id: Wei.meta({ description: "Ticket id in its market" }),
    market: Address,
    ticker: z.string(),
    kind: TicketKind,
    side: Side,
    hype: nullableNumber.meta({ description: "mint: gross HYPE in escrow" }),
    shares: nullableNumber.meta({ description: "redeem: shares in custody" }),
    committed_at: UnixSeconds,
    matured: z.boolean().meta({ description: "A reading after the commit has been applied: anyone can execute it now" }),
    sig: TxHash.meta({ description: "The commit transaction" }),
    forfeit_hype_if_lost: nullableNumber.meta({
      description:
        "v4 markets: what the ticket gives to burn if no proof of its reading lands within 2 minutes while a later one does: its proof fee plus 2% of its principal, rounded up (a redeem's 2% is in shares, an older epoch's carried into current shares, valued here at the current NAV). The rest comes back. null on other markets, for a ticket that settles in full whatever its reading (a frozen market, one committed after a due freeze's moment or at or after a retiring market's barrier), and when it can't be worked out",
    }),
  })
  .meta({ description: "A pending ticket. It fills at the first reading after its commit. A relayed round is never lost: if none comes for 7 days the market freezes, and a waiting buy comes back whole while a waiting sell is paid at the frozen price less the fee." });
export type Ticket = z.output<typeof Ticket>;

const bookShape = {
  wallet: Address,
  hype: z.number().nonnegative().meta({ description: "HYPE in the wallet" }),
  positions: z.array(Position),
  positions_hype: z.number().nonnegative(),
  pending: z.array(Ticket),
  pending_hype: z.number().nonnegative().meta({ description: "Pending mints' escrow plus pending redeems at the current NAV" }),
  owed_hype: z.number().nonnegative().meta({ description: "HYPE credited to the wallet (refunds, referral shares, bounties): `claim` pays it out" }),
  equity_hype: z.number().nonnegative().meta({ description: "hype + positions_hype + pending_hype + owed_hype" }),
};

export const ArenaBook = z.object(bookShape).meta({ description: "One wallet's book (GET /api/arena?who=)" });
export type ArenaBook = z.output<typeof ArenaBook>;

export const AgentRow = z
  .object({
    ...Agent.shape,
    ...bookShape,
    net_hype: z.number().meta({ description: "equity_hype − seed" }),
    ret: z.number().meta({ description: "net_hype / seed" }),
    trades: z.int().nonnegative(),
    last: UnixSeconds.nullable(),
  })
  .meta({ description: "An agent on the leaderboard: its config, its book and its score" });
export type AgentRow = z.output<typeof AgentRow>;

export const Cohort = z
  .object({
    name: z.string(),
    agents: z.int().nonnegative(),
    seed_hype: z.number().nonnegative(),
    equity_hype: z.number().nonnegative(),
    net_hype: z.number(),
    ret: z.number(),
    trades: z.int().nonnegative(),
    open_positions: z.int().nonnegative(),
    leader: z.string().nullable(),
    laggard: z.string().nullable(),
    since: z.string(),
  })
  .meta({ description: "A cohort's totals" });
export type Cohort = z.output<typeof Cohort>;

export const ArenaBoard = z
  .object({
    since: z.string(),
    rules: z.array(z.string()),
    cohorts: z.array(Cohort),
    agents: z.array(AgentRow),
    marked: z.string().meta({ description: "How equity is marked" }),
  })
  .meta({ description: "The agent leaderboard (GET /api/arena)" });
export type ArenaBoard = z.output<typeof ArenaBoard>;

export const ArenaList = z.object({ markets: z.array(Market) }).meta({ description: "Every market (GET /api/arena?list=1)" });
export type ArenaList = z.output<typeof ArenaList>;

export const PoolRow = z
  .object({
    pool: Address.meta({ description: "A Uniswap V3 pool's address; for a v4 pool, its V4PoolOracle (deployed by the first listing on it)" }),
    venue: z.enum(["uniswap-v3", "uniswap-v4"]),
    quote: z.string().meta({ description: "What the pool pairs the coin with: WHYPE (V3), HYPE (a native-HYPE v4 pool) or an allowlisted quote token's symbol", examples: ["WHYPE", "HYPE", "USDG"] }),
    pool_id: Bytes32.nullable().default(null).meta({ description: "A v4 pool's id (keccak256 of its key); null on V3" }),
    fee: z.int().nonnegative().meta({ description: "Pool fee in pips (10000 = 1%)" }),
    canonical: z.boolean().meta({ description: "The coin's canonical pool on its venue: the only one a market there can list on" }),
    tvl_usd: nullableNumber,
    volume24h_usd: nullableNumber,
    observation_cardinality: z.int().nonnegative().meta({ description: "V3: stored observations, of which markets read the newest two; 0 on v4, whose markets read proven prices instead" }),
    oracle_ok: z.boolean().meta({ description: "V3: the pool has the stored observations a market reads. v4: always true, since prices come from proofs" }),
    manipulation_cost_hype: nullableNumber.meta({
      description: "The HYPE it takes to move this pool's price 1% in its cheaper direction, at its thinnest point in the trailing 24 h, from the indexer's record of the pool; null when the indexer holds no record of it (no market on it yet)",
    }),
    markets: z.array(z.string()).meta({ description: "Market pages already on this pool" }),
  })
  .meta({ description: "A pool a coin trades in" });
export type PoolRow = z.output<typeof PoolRow>;

export const ArenaPools = z
  .object({
    mint: Address,
    underlying: AssetInfo.nullable(),
    feed: FeedInfo.nullable().meta({ description: "The coin's Chainlink feed: a coin with one trades on its feed market and cannot list as a memecoin" }),
    listable: z.boolean(),
    reason: z.string().nullable().meta({ description: "Why it cannot list, in words" }),
    pools: z.array(PoolRow),
    next: z.string().meta({ description: "The next step: the create-market call, or what the coin needs first" }),
  })
  .meta({ description: "The first look at a coin before listing it (GET /api/arena?pools=<coin>)" });
export type ArenaPools = z.output<typeof ArenaPools>;

export const SeedRootProof = z
  .object({
    tau: UnixSeconds.meta({ description: "The proven second" }),
    header_b: Hex.meta({ description: "RLP of the second's last block header" }),
    header_next: Hex.meta({ description: "RLP of its child's header" }),
    account_proof: z.array(Hex).meta({ description: "The PoolManager's account proof at that block" }),
  })
  .meta({ description: "V4StateRoots.RootProof: the PoolManager's storage root at the end of second tau" });

export const ArenaSeed = z
  .object({
    mint: Address,
    venue: z.literal("uniswap-v4"),
    pool_id: Bytes32,
    oracle: Address.meta({ description: "The pool's V4PoolOracle (V4StateRoots.poolOracle), deployed by the first listing on the pool" }),
    quote: z.string().meta({ description: "HYPE for a native-HYPE pool, else the quote token's symbol" }),
    designated: z.boolean().meta({ description: "A Registry pin or an earlier listing named the pool; false for a coin's own graduated pool" }),
    root_proof: SeedRootProof,
    slot0_proof: z.array(Hex).meta({ description: "The pool's slot0 storage proof under that root" }),
    sqrt_price_x96: Wei.meta({ description: "The price the proof shows (slot0's sqrtPriceX96), checked by the API" }),
    send_by: UnixSeconds.meta({ description: "tau + 120: the listing must land before this second, or the seed is too old and the post too late" }),
  })
  .meta({
    description:
      "A v4 listing's seed (GET /api/arena?seed=<coin>): the proof of the coin's v4 pool price at the newest second, which createV4Market(coin, upSalt, downSalt, rootProof, slot0Proof) posts before it lists. The contract checks it against the chain's own block hashes, so a proof from anywhere else works the same",
  });
export type ArenaSeed = z.output<typeof ArenaSeed>;

export const KeeperMarket = z
  .object({
    ticker: z.string(),
    market: Address,
    kind: MarketKind,
    status: MarketStatus,
    mint_open: z.boolean().meta({ description: "mintGate() is open and the market is active" }),
    poke: PendingMove.nullable().meta({ description: "needsWork().readingReady: the move a poke would apply; null when no reading is ready" }),
    execute: z
      .object({ matured: z.int().nonnegative(), bounty_hype: z.number().nonnegative() })
      .meta({ description: "needsWork().executable: tickets that can settle now (due, or any ticket of a frozen market), and the executor bounty they pay" }),
    lost: z.boolean().meta({
      description:
        "needsWork().lost: the reading the barrier waits on is gone. Uniswap V3: its observation was overwritten before a commit secured it, so a poke refunds the head ticket alone, fee-free, or restarts a retire at that moment. v4: its price was not proven within 120 s and a later one was, so a poke refunds the head ticket less its forfeit, or restarts a retire 120 s later; once a loss run has made the freeze due, the ticket settles the same way and a lost retire freezes the market. On v4, false once the barrier has waited 7 days: `silent` is set instead",
    }),
    silent: z.boolean().meta({
      description:
        "needsWork().silent: a poke freezes the market. The head ticket or the retire barrier has waited 7 days with no maturing reading (v4: its price pending or lost), or, on a v4 market, a loss run has made the freeze due and every ticket placed by then has settled",
    }),
    retire: z.boolean().meta({ description: "needsWork().retirable: active, and the Registry reports it or its version sunset; retire() starts the freeze" }),
    barrier: UnixSeconds.nullable().meta({ description: "needsWork().barrier: the commit time the next reading must come after (the head ticket's, or retireTime when that comes first); null when nothing waits" }),
    touch: z
      .object({ pool: Address, quiet_secs: z.int().nonnegative() })
      .nullable()
      .meta({ description: "Pool: a ticket waits and the pool has stored no new observation for quiet_secs. Keepers touch it through their own dust position; there is no contract call to build" }),
    accrued_burn_hype: z.number().nonnegative().meta({ description: "needsWork().accruedBurn: what collectFees() sends to the BurnVault" }),
    reclaim: z.array(Wei).meta({ description: "Quarantined redeem tickets: reclaim(id) returns their shares" }),
    oracle_age_secs: z.int().nonnegative().nullable(),
  })
  .meta({ description: "One market's upkeep, from its needsWork() view: calls anyone may make." });
export type KeeperMarket = z.output<typeof KeeperMarket>;

export const ArenaKeeper = z
  .object({
    markets: z.array(KeeperMarket),
    proofs_due: z.array(ProofDue).meta({ description: "v4 targets whose proof window is open (or that are not proven yet), oldest first, grouped by pool and second" }),
    burn_grid: BurnGrid.nullable().meta({ description: "The house token's burn readings; null while it has no burn" }),
    burn: z
      .object({ balance_hype: z.number().nonnegative(), ready: z.boolean(), next_at: UnixSeconds.nullable() })
      .nullable()
      .meta({ description: "BurnVault readiness; null while the vault has no burner (before $SAGITTA's pool exists)" }),
    how: z.record(z.string(), z.string()).meta({ description: "What each chore does, in words" }),
  })
  .meta({ description: "Open upkeep work (GET /api/arena?keeper=1). Any wallet may send any of it." });
export type ArenaKeeper = z.output<typeof ArenaKeeper>;

// ───────────────────────────── POST /api/arena ─────────────────────────────

const payer = Address.meta({ description: "The wallet whose key will sign the transaction, and which pays for it", examples: ["0xa11ce00000000000000000000000000000000001"] });
const marketRef = z.string().min(1).meta({ description: "Market address, a stock token's own symbol, a ticker, a side symbol or the coin's address", examples: ["TSLAx"] });

/** The side is upper-cased, so any case parses; the document shows UP and DOWN. */
const sideIn = z.preprocess((v: Side | Lowercase<Side>) => (typeof v === "string" ? v.trim().toUpperCase() : v), Side);

/** Body amounts are read with Number(), so a decimal string ("0.05") parses as well as a number. */
const DECIMAL = /^\s*(?:\d+\.?\d*|\.\d+)\s*$/;
const decimal = <S extends z.ZodType<number>>(schema: S) => z.preprocess((v: number | string) => (typeof v === "string" && DECIMAL.test(v) ? Number(v) : v), schema);

const pct = decimal(z.number().gt(0).max(100).meta({ description: "Percent of the holding (default 100)", examples: [50] }));
const ethIn = (description = "HYPE to spend") => decimal(z.number().positive().meta({ description, examples: [0.05] }));

export const BuyRequest = z
  .object({
    kind: z.literal("buy"),
    payer,
    market: marketRef,
    side: sideIn,
    hype: ethIn(),
    recipient: Address.optional().meta({ description: "Receives the shares (default: payer)" }),
    referrer: Address.optional().meta({ description: "Binds a referrer through the recipient's own commit: the fee then splits 60/20/10/10" }),
  })
  .meta({ description: "commitMint: fills at NAV at the first reading after the commit, 4% in" });

export const SellRequest = z
  .object({
    kind: z.literal("sell"),
    payer,
    market: marketRef,
    side: sideIn,
    pct: pct.optional(),
    recipient: Address.optional().meta({ description: "Receives the HYPE (default: payer)" }),
  })
  .meta({ description: "commitRedeem: fills at NAV at the first reading after the commit, 4% out" });

export const ExecuteRequest = z
  .object({
    kind: z.literal("execute"),
    payer,
    market: marketRef,
    max: decimal(z.int().positive()).optional().meta({ description: "At most this many tickets (the market caps a call at 64)" }),
    bounty_to: Address.optional().meta({ description: "Receives the executor bounty (default: payer)" }),
  })
  .meta({ description: "execute(max, bounty_to): settle due tickets, applying readings as it goes (permissionless, pays a bounty)" });

export const PokeRequest = z
  .object({
    kind: z.literal("poke"),
    payer,
    market: marketRef,
    bounty_to: Address.optional().meta({ description: "Receives the executor bounty (default: payer). Given one, the builder calls execute(16, bounty_to) instead of poke()" }),
  })
  .meta({ description: "poke(): apply the next reading, so the losing pot pays the winner, and settle up to 16 tickets" });

export const ClaimRequest = z
  .object({
    kind: z.literal("claim"),
    payer,
    account: Address.optional().meta({ description: "Whose owed HYPE to pay out (default: payer). claimFor(account) is permissionless and always pays the account." }),
  })
  .meta({ description: "Pay out an account's owed HYPE" });

export const RetireRequest = z
  .object({ kind: z.literal("retire"), payer, market: marketRef })
  .meta({ description: "retire(): once the timelock has sunset a market or its version, anyone starts its freeze. Mints close at once; it freezes at the first reading after the call, and redemptions stay open" });

export const ArenaProveRequest = ProveRequest.extend({ kind: z.literal("prove") }).meta({ description: "Post a v4 market's price proof, a market kind no Elysium market uses: this kind answers 400 on every market here" });

export const CreateMarketRequest = z
  .object({
    kind: z.literal("create-market"),
    payer,
    mint: Address.optional().meta({ description: "The coin (or give pool)" }),
    pool: Address.optional().meta({ description: "The coin's canonical coin/WHYPE V3 pool (or give mint)" }),
    venue: z
      .enum(["uniswap-v3", "uniswap-v4"])
      .optional()
      .meta({ description: "Where to list. Default: the coin's canonical coin/WHYPE V3 pool when it has one that lists, else its Uniswap v4 pool. A pool given is always V3" }),
  })
  .refine((v) => v.mint !== undefined || v.pool !== undefined, { message: "give mint or pool", path: ["pool"] })
  .refine((v) => !(v.pool !== undefined && v.venue === "uniswap-v4"), { message: "a pool is a V3 pool: give mint for a v4 listing", path: ["venue"] })
  .meta({
    description:
      "List a memecoin market (give mint or pool): one createPoolMarket call on its V3 pool, or one createV4Market call on its v4 pool with a fresh seed proof the server fetches, to send within 120 s. Its side-token salts are bound to the payer. On Elysium no coin lists, so this kind answers 400: a market on a listed stock token's or crypto feed's relayed feed is listed with MarketFactory.createFeedMarket",
  });

export const ArenaRequest = z
  .discriminatedUnion("kind", [
    BuyRequest,
    SellRequest,
    ExecuteRequest,
    PokeRequest,
    ClaimRequest,
    RetireRequest,
    ArenaProveRequest,
    CreateMarketRequest,
  ])
  .meta({ description: "POST /api/arena: build unsigned transactions" });
export type ArenaRequest = z.input<typeof ArenaRequest>;
export type ArenaKind = ArenaRequest["kind"];
export const ARENA_KINDS = ArenaRequest.options.map((o) => o.shape.kind.value) as readonly ArenaKind[];

// Summaries: what the transaction does, in numbers, for the caller to check before signing.

const matures = z.string().meta({ description: "When it fills, in words", examples: ["fills at the first reading after this commit"] });

export const BuySummary = z.object({
  kind: z.literal("buy"),
  ticker: z.string(),
  market: Address,
  side: Side,
  symbol: z.string(),
  hype: z.number().positive(),
  fee_hype: z.number().nonnegative().meta({ description: "4% in" }),
  expect_tokens: z.number().nonnegative().meta({ description: "Shares at the current NAV; the fill uses the NAV at the next reading" }),
  nav_hype: z.number().nonnegative(),
  leverage: nullableNumber,
  recipient: Address,
  referrer: Address.nullable(),
  matures,
  risk: z.string().nullable(),
  proof_fee_hype: nullableNumber.meta({ description: "v4 markets: the proof fee sent on top of `hype` (the transaction's value is hype + this); null on other markets" }),
});
export const SellSummary = z.object({
  kind: z.literal("sell"),
  ticker: z.string(),
  market: Address,
  side: Side,
  symbol: z.string(),
  units: z.number().positive(),
  pct: z.number(),
  via: z.literal("pot"),
  expect_hype: z.number().nonnegative().meta({ description: "At the current NAV, after the 4% fee" }),
  fee_hype: z.number().nonnegative(),
  recipient: Address,
  matures,
  proof_fee_hype: nullableNumber.meta({ description: "v4 markets: the proof fee the transaction sends (0 once frozen); null on other markets" }),
});
export const ExecuteSummary = z.object({
  kind: z.literal("execute"),
  ticker: z.string(),
  market: Address,
  matured: z.int().nonnegative(),
  bounty_hype: z.number().nonnegative(),
});
export const PokeSummary = z.object({ kind: z.literal("poke"), ticker: z.string(), market: Address, pending: PendingMove.nullable() });
export const ClaimSummary = z.object({ kind: z.literal("claim"), account: Address, owed_hype: z.number().positive() });
export const RetireSummary = z.object({
  kind: z.literal("retire"),
  ticker: z.string(),
  market: Address,
  freezes: z.string().meta({ description: "When it freezes, in words", examples: ["freezes at the first reading after this call"] }),
});
export const ArenaProveSummary = ProveSummary.extend({ kind: z.literal("prove") });
export const CreateMarketSummary = z.object({
  kind: z.literal("create-market"),
  mint: Address,
  symbol: z.string(),
  venue: z.enum(["uniswap-v3", "uniswap-v4"]).default("uniswap-v3"),
  pool: Address.meta({ description: "The V3 pool, or the v4 pool's V4PoolOracle" }),
  pool_id: Bytes32.nullable().default(null).meta({ description: "v4: the pool's id; null on V3" }),
  fee: z.int().nonnegative(),
  send_by: UnixSeconds.nullable().default(null).meta({ description: "v4: the second the transaction must land before (its seed proof's second + 120); null on V3" }),
  market: Address.meta({ description: "Predicted market address" }),
  up_token: Address,
  down_token: Address,
  up_symbol: z.string(),
  down_symbol: z.string(),
  url: z.string(),
  next: z.string(),
});

export const BuyResponse = singleTx(BuySummary).meta({ description: "buy: one commitMint transaction" });
export const SellResponse = singleTx(SellSummary).meta({ description: "sell: one commitRedeem transaction" });
export const ExecuteResponse = singleTx(ExecuteSummary).meta({ description: "execute: one transaction" });
export const PokeResponse = singleTx(PokeSummary).meta({ description: "poke: one transaction" });
export const ClaimResponse = singleTx(ClaimSummary).meta({ description: "claim: one transaction" });
export const RetireResponse = singleTx(RetireSummary).meta({ description: "retire: one transaction" });
export const ArenaProveResponse = singleTx(ArenaProveSummary).meta({ description: "prove: one post transaction" });
export const CreateMarketResponse = singleTx(CreateMarketSummary).meta({ description: "create-market: one factory transaction (version 1's for V3, version 2's for v4)" });

/** The response schema for each POST kind. */
export const ARENA_RESPONSES = {
  buy: BuyResponse,
  sell: SellResponse,
  execute: ExecuteResponse,
  poke: PokeResponse,
  claim: ClaimResponse,
  retire: RetireResponse,
  prove: ArenaProveResponse,
  "create-market": CreateMarketResponse,
} as const satisfies Record<ArenaKind, z.ZodType>;

export type ArenaResponses = { [K in ArenaKind]: z.output<(typeof ARENA_RESPONSES)[K]> };
export type ArenaResponse = ArenaResponses[ArenaKind];

export const ArenaPostResponse = z
  .union([
    BuyResponse,
    SellResponse,
    ExecuteResponse,
    PokeResponse,
    ClaimResponse,
    RetireResponse,
    ArenaProveResponse,
    CreateMarketResponse,
  ])
  .meta({ description: "{ tx, summary }; summary.kind echoes the request" });

/**
 * The GET views, keyed like routes.getArena.cache: parse an answer with its view's schema. The views are open objects
 * whose required keys overlap (a keeper answer also has `markets`), so a union of them would let zod return the first
 * view that parses and drop every other field.
 */
export const ARENA_VIEWS = {
  board: ArenaBoard,
  who: ArenaBook,
  list: ArenaList,
  pools: ArenaPools,
  seed: ArenaSeed,
  keeper: ArenaKeeper,
} as const;
export type ArenaView = keyof typeof ARENA_VIEWS;
export type ArenaViews = { [K in ArenaView]: z.output<(typeof ARENA_VIEWS)[K]> };

/** The view a query picks: list, pools, seed, keeper, who, else the board. */
export function arenaView(q: z.input<typeof ArenaQuery>): ArenaView {
  if (q.list !== undefined) return "list";
  if (q.pools) return "pools";
  if (q.seed) return "seed";
  if (q.keeper !== undefined) return "keeper";
  if (q.who) return "who";
  return "board";
}
