// The live data client: packages/api-types' typed client (every response checked against its zod schema) for what the
// indexer knows, which is most of what a page shows (the board's markets and their readings, the feed, the boards,
// wallets' histories, search), and the chain's own views (@sagitta/sdk, chain/reads.ts) where freshness matters (owner,
// 2026-11-07): the open market's pots, supplies, NAVs, status, mint gate, queue and work, and the visitor's own shares
// across epochs, pending tickets, owed HYPE and balance on the open market before a commit. A wallet's whole book is
// one API call (GET /api/portfolio: the indexer's holdings at the board's NAV, owner 2026-11-09), never a scan of every
// market on the chain; a coin's pool for /new is read from the chain (the arena's pools view is dropped, owner
// 2026-11-09: mission creep). Where both know a value, the chain's wins. Where the chain cannot be read (no deployment on this build's
// chain, or the public endpoints fail or rest after a rate limit), the API's snapshot stands in for a market, and the
// view says so (`source`).
//
// The /api responses are parsed, then mapped onto the site's
// view model (data/types.ts). What the API does not carry yet is derived in this file, never in a page: a pool's push
// cost from its manipulation cost and fee tier (core.md §11.3), a 24/5 feed's next open or close (lib/hours.ts) beside
// the API's `closed`, the 23 h gap rule from the feed's last update, and the feed's heartbeat from packages/config.
// v4 markets carry their terms, proof status and (the house token's market) burn panel from the API, with the chain's
// proof fee and loss run over them where read; a pending v4 ticket's forfeit comes from the SDK's mirror of the Market
// for a ticket read on chain; a lost ticket's refund carries its forfeit from the feed. The board's burn vault is the
// API's read of its balance and BurnVault.totals() (else the market rows' accrued_burn_hype, summed).
import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";
import { entryOfAccount, relayedEntries } from "@sagitta/config/feed-identity";
import { humanError as copyHumanError } from "@sagitta/copy";
import {
  createClient,
  type Fetch,
  type FeedEvent,
  type Market as ApiMarket,
  type MarketSnapshot as ApiMarketSnapshot,
  type PortfolioResponse,
  type ArenaSeed,
  type ProveResponse,
  type SagittaClient,
  type WinnersResponse,
} from "@sagitta/api-types";
import {
  cleanName,
  cleanSymbol,
  errorSelectors,
  lossRunOpen,
  marketFactoryAbi,
  quoteRedeem,
  read,
  readAllSettled,
  readV4Listing,
  registryAbi,
  settleConsts,
  waitedOut,
  type MarketView as ChainView,
  type V4Listing,
} from "@sagitta/sdk";
import { erc20Abi, getAddress, type Hash } from "viem";
import { CHAIN_VIEW_MS, DEPLOYMENT, MIN_MINT_WEI } from "../config";
import { nowSec } from "../lib/clock";
import { feedCatalog } from "../lib/feeds";
import { Shared } from "../lib/shared";
import { noteCategories, stockHours } from "../lib/stocks";
import { boardRunners, isRunnerBadge } from "../lib/runners";
import { session as calendar, stockSession } from "../lib/hours";
import { mintForfeit, redeemForfeitEth } from "../lib/v4";
import type { ChainAccount, ChainMarket, ChainReader, ChainTicket } from "../chain/reads";
import type { BookScope, DataClient, FeedQuery, PostedReading } from "./client";
import type {
  Active,
  Address,
  ArenaBoard,
  Book,
  BurnPanel,
  Category,
  Ev,
  EvKind,
  FeedListing,
  FeedSession,
  Forfeit,
  HolderBoard,
  MarketStat,
  MarketStatus,
  MarketView,
  MarketsSnapshot,
  OldEpoch,
  OwedRow,
  PoolInfo,
  Position,
  Price,
  RefStats,
  Runner,
  SearchHit,
  Side,
  SideView,
  Ticket,
  V4Terms,
  WalletRow,
  Winners,
} from "./types";

const lc = (a: string) => a.toLowerCase();
/** The API names a side "UP" or "DOWN" in books and moves, and 0 or 1 in events. */
const sideOf = (s: "UP" | "DOWN"): Side => (s === "UP" ? 0 : 1);
const hashOf = (h: string) => h as Hash;
const STATUS: readonly MarketStatus[] = ["active", "sunset", "frozen"];
/** The API's stand-in for an unbounded leverage (an empty own pot). */
const LEVERAGE_INFINITY = 1e9;
/** Equity feeds: a round after this much silence pays the gap but matures nothing new (core.md §4.3 rule 3). */
const GAP_RULE_S = 23 * 3600;

/** HYPE (a JSON number) as a wei string, to 1e-9 HYPE; never negative. */
export function weiOf(eth: number | null | undefined): string {
  if (eth === null || eth === undefined || !Number.isFinite(eth) || eth <= 0) return "0";
  return (BigInt(Math.round(eth * 1e9)) * 10n ** 9n).toString();
}

/** UI units (18 decimals) as base units. */
const unitsOf = (x: number | null | undefined) => weiOf(x);

/** navE36 (wei per base unit × 1e36) as HYPE per share. */
export const navEth = (navE36: bigint) => Number(navE36 / 10n ** 18n) / 1e18;

const toEth = (wei: bigint) => Number(wei) / 1e18;

const leverageOf = (x: number | null) => (x === null ? NaN : x >= LEVERAGE_INFINITY ? Infinity : x);

/** "TSLA/USD" as Chainlink and the deployment records spell a pair: "TSLA / USD". */
export const pairOf = (id: string) => (/\s\/\s/.test(id) ? id : id.replace(/\s*\/\s*/, " / "));

/**
 * Tickers, symbols and names come from each coin's own symbol() and name(): every one shown goes through the SDK's
 * cleaning first (cleanSymbol keeps [A-Za-z0-9] as the factory does; cleanName drops invisible, control and bidi
 * characters), so a look-alike can't hide characters in what the board, toasts, titles and shares print.
 */
const sym = (s: string) => cleanSymbol(s);
const named = (s: string, fallback: string) => cleanName(s, fallback);

/**
 * The coin's name from a side's display name ("Koi 100× UP" → "Koi"). A side token the factory named from the
 * Registry's stem ("Sagitta TSLA UP", ListingLib.sideNames, a later epoch's with " #n") names nothing beyond its stem, so
 * the ticker stands in.
 */
const nameOf = (sideName: string, ticker: string) =>
  /^\s*Sagitta\s+[A-Za-z0-9]+\s+(?:UP|DOWN)(?:\s+#\d+)?\s*$/i.test(sideName) ? named("", ticker) : named(sideName.replace(/\s*100×\s*(?:UP|DOWN)\s*$/i, ""), ticker);

/**
 * A stock token's own name ("Tesla xStock"), from config's stock list: by the mint its feed relays, else by the token's
 * own symbol. Its side tokens carry only the stem (TSLAUP, "Sagitta TSLA UP"), so they cannot name it.
 */
function stockTokenName(mint: string | null, symbol: string): string | null {
  const e = (mint ? entryOfAccount(mint) : null) ?? relayedEntries().find((x) => x.kind === "stock" && x.symbol === symbol) ?? null;
  return e?.kind === "stock" ? e.name : null;
}

/** A 24/5 feed's session: open or closed as the API reads it, the next change and the closure's name from the calendar. */
export function feedSession(closed: boolean, now: number): FeedSession {
  const cal = calendar("24/5", now);
  if (cal.open === !closed) return cal;
  // the API and the calendar disagree (an early close, an unlisted holiday, a late print): the API's word stands
  return { open: !closed, next: null, why: null, holiday: null };
}

/** core.md §11.3: from Q (the HYPE that moves the pool 1%) and the fee f, the push cost 2f/(1 − f)·Q and a = that ÷ 0.96. */
export function pushFigures(move1pctEth: number | null, feePips: number): { pushCostEth: string | null; pushableAboveEth: string | null } {
  if (move1pctEth === null || !(feePips > 0)) return { pushCostEth: null, pushableAboveEth: null };
  const f = feePips / 1e6;
  const push = ((2 * f) / (1 - f)) * move1pctEth;
  return { pushCostEth: weiOf(push), pushableAboveEth: weiOf(push / 0.96) };
}

/** A pool's fee tier as the chain read it, else 1%: every canonical listing pool so far (Elysium's record lists no coins). */
function feeTier(_coin: Address | null, c: ChainMarket | undefined): number {
  return c?.poolFee || 10_000;
}

type ApiPool = Extract<ApiMarket, { kind: "pool" }>;

/** A v4 market's terms: the API's, with the chain's proof fee, freeze and loss run over them when `v` was read. */
export function v4Terms(a: NonNullable<ApiPool["v4"]>, v: ChainView | undefined, now: number): V4Terms {
  const chain = v && v.kind === 2 ? v : undefined;
  const lastLossAt = chain ? chain.lastLossAt : (a.loss_run?.last_loss_at ?? 0);
  const start = chain ? Number(chain.cursor) : (a.loss_run?.start ?? 0);
  return {
    oracle: getAddress(a.oracle),
    poolId: (a.pool_id ?? null) as Hash | null,
    hooks: a.hooks ? getAddress(a.hooks) : null,
    proofFee: (chain ? chain.proofFee : BigInt(weiOf(a.proof_fee_hype))).toString(),
    freezeDue: chain ? chain.freezeDue : a.freeze_due,
    lossRun: lastLossAt > 0 ? { start, lastLossAt, open: chain ? lossRunOpen({ lastLossAt, runStart: start }, now) : (a.loss_run?.open ?? false) } : null,
  };
}

/** The house token's burn panel, as the API sends it on its market. */
export function burnPanel(b: NonNullable<ApiPool["burn"]>): BurnPanel {
  return {
    nextWindow: b.next_window,
    vaultEth: b.vault_hype,
    nextSpendEth: b.next_spend_hype,
    burnedCoin: b.burned_coin,
    moveCapPct: b.move_cap_pct,
    expectedPayPct: b.expected_pay_pct,
    pendingFeesCoin: b.pending_fees_coin,
    pendingTaxCoin: b.pending_tax_coin,
  };
}

/** A lost ticket's forfeit, as the feed carries it on its refund. */
export function forfeitOf(f: NonNullable<FeedEvent["forfeit"]>): Forfeit {
  return {
    eth: f.hype,
    fee: f.proof_fee,
    shares: f.shares === null ? null : unitsOf(f.shares),
    ...(f.made_whole === undefined ? {} : { madeWhole: f.made_whole === null ? null : { eth: f.made_whole.hype, at: f.made_whole.at, tx: f.made_whole.sig ? hashOf(f.made_whole.sig) : null } }),
  };
}

/**
 * One market: the API's row and readings, with the chain's live state over it when `c` is given. `now` is unix seconds.
 * The listing time (the slugs' listing order) is immutable: the chain's read, else `listedAt` (the reader's cache of an
 * earlier read), else the API's `listed_at`. Never 0 for a listed market, so a failed chain read can't reorder siblings.
 */
export function toView(m: ApiMarketSnapshot | ApiMarket, c: ChainMarket | undefined, now: number, listedAt?: number): MarketView {
  const v: ChainView | undefined = c?.view;
  const key = getAddress(m.market);
  const statusAt = v ? STATUS[v.status]! : m.status;
  const gateOpen = v?.gate ? v.gate.open : m.mint_open;
  // the market's family as the chain has it (config().kind: Feed 1; Pool 0 and V4 2 both read a pool), once read: a row
  // whose kind the chain contradicts takes no mints here (a commit carries the kind it was shown, and writes.ts checks it).
  // A stock market is a Feed market on chain, reading its token's relayed feed.
  const chainKind = v ? (v.kind === 1 ? "feed" : "pool") : null;
  const rowChainKind = m.kind === "pool" ? "pool" : "feed";
  const kindAgrees = chainKind === null || chainKind === rowChainKind;
  const mintOpen = statusAt === "active" && gateOpen && kindAgrees;
  const status: MarketStatus = statusAt === "active" && !gateOpen ? "paused" : statusAt;
  const rows = [m.up, m.down] as const;
  const side = (i: Side): SideView => {
    const r = rows[i];
    return {
      symbol: sym(r.symbol),
      name: named(r.name, sym(r.symbol)),
      token: v ? v.token[i] : getAddress(r.token),
      pot: v ? v.pot[i].toString() : weiOf(r.pot_hype),
      supply: v ? v.supply[i].toString() : unitsOf(r.supply),
      nav: v ? navEth(v.navE36[i]) : r.nav_hype,
      leverage: v ? v.leverageNow[i] : leverageOf(r.leverage),
      live: v ? v.live[i] : r.live,
    };
  };
  const series = "series" in m ? m.series.map(([ts, price]) => ({ ts, price })) : [];
  // the chart's display samples (never a settlement price): the mark, the move and the applied readings stay the rounds'
  const samples = "samples" in m ? m.samples.map(([ts, price]) => ({ ts, price })) : [];
  const last = series.at(-1);
  const spot = m.oracle.spot ?? last?.price ?? 0;
  const appliedReadingAt = v ? v.lastObs : (m.oracle.updated_at ?? 0);
  const base = {
    series,
    samples,
    price: spot,
    applied: m.oracle.twap ?? last?.price ?? spot,
    appliedAt: v ? v.lastTime : (m.oracle.updated_at ?? last?.ts ?? 0),
    readingAt: m.kind !== "pool" ? Math.max(m.feed.updated_at, appliedReadingAt) : Math.max(m.oracle.updated_at ?? 0, appliedReadingAt),
    appliedReadingAt,
    badge: m.badge,
    reading: m.reading ? { nextTarget: m.reading.next_target, posted: m.reading.posted, newest: m.reading.newest, round: m.reading.round } : null,
  };
  let oracle: MarketView["oracle"];
  // a stock-token market is a stock by its own row; a relayed crypto feed keeps the API's category (null: no override)
  const stockFeed: boolean | null = null;
  if (m.kind === "stock") {
    oracle = {
      ...base,
      kind: "stock",
      venue: "jupiter",
      feed: getAddress(m.feed.proxy),
      mint: m.feed.account,
      issuer: m.issuer,
      quote: "USD",
      // the box sends the session from the SDK's calendar (null for a token that trades around the clock); an answer that
      // leaves it null is read from the same calendar here, so the page, the share card and the mock board agree
      session: m.session ?? stockSession(stockHours(m.issuer), now),
    };
  } else if (m.kind === "pool") {
    const isV4 = m.venue === "uniswap-v4";
    // a v4 pool's fee isn't on the API's row: no fee tier, so no push-cost figures derived from one
    const fee = isV4 ? 0 : feeTier(m.mint ? getAddress(m.mint) : null, c);
    const q = m.manipulation_cost_hype;
    oracle = {
      ...base,
      kind: "pool",
      venue: isV4 ? "uniswap-v4" : "uniswap-v3",
      pool: getAddress(m.oracle.pool ?? v?.source ?? m.market),
      feeBps: fee / 100,
      quote: m.oracle.quote,
      quoteToken: m.oracle.quote_token ? getAddress(m.oracle.quote_token) : null,
      refEth: m.oracle.ref_hype,
      cardinality: 0,
      lastObsTs: Math.max(m.oracle.updated_at ?? 0, appliedReadingAt),
      depth: { eth: null, move1pctEth: q === null ? null : weiOf(q), ...pushFigures(q, fee), lockedPct: null, verified: false },
    };
  } else {
    const proxy = getAddress(m.feed.proxy);
    const record = DEPLOYMENT?.feeds.find((f) => lc(f.feed) === lc(proxy));
    // the Chainlink feed on Solana a relayed feed copies (config's list, by its account): its name, heartbeat and deviation
    const source = m.feed.account ? SOL_CHAINLINK_FEEDS.find((f) => f.feed === m.feed.account) : undefined;
    // a relayed feed copies its Chainlink feed's rounds around the clock; a feed read directly keeps its class's hours
    const hours = m.feed.feed_class === "equity24x5" && m.badge !== "relayed" ? "24/5" : "24/7";
    oracle = {
      ...base,
      kind: "feed",
      venue: "chainlink",
      feed: proxy,
      pair: record?.description ?? source?.name ?? pairOf(m.feed.id),
      // the feed's own quote (an exchange-rate feed's prices are in its other token: LBTC/BTC in BTC), never always USD
      quote: m.oracle.quote,
      account: m.feed.account,
      hours,
      heartbeatS: source?.heartbeat ?? null,
      deviationBps: source ? Math.round(source.deviationPct * 100) : null,
      roundId: "",
      updatedAt: m.feed.updated_at,
      multiplier: null,
      session: hours === "24/7" ? { open: true, next: null, why: null, holiday: null } : feedSession(m.feed.closed, now),
      gapNext: hours === "24/5" && !m.feed.closed && now - m.feed.updated_at > GAP_RULE_S,
    };
  }
  const sides: [SideView, SideView] = [side(0), side(1)];
  const pending = m.pending
    ? (() => {
        const amount = weiOf(m.pending.amount_hype);
        const payer = sideOf(m.pending.pays);
        const pot = BigInt(sides[payer].pot);
        return { payer, amount, keep: pot > 0n ? 1 - Number(BigInt(amount)) / Number(pot) : 1 };
      })()
    : null;
  return {
    key,
    version: v?.version ?? m.version,
    ticker: sym(m.ticker),
    symbol: sym(m.symbol),
    name: (m.kind === "stock" ? stockTokenName(m.feed.account, m.symbol) : null) ?? nameOf(m.up.name, sym(m.ticker)),
    asset: m.mint ? getAddress(m.mint) : null,
    kind: m.kind,
    category: categoryOf(m.category as Category, chainKind ?? rowChainKind, m.kind === "stock" ? true : stockFeed),
    // a memecoin's origin chain (its badge), as the API names it on memecoin rows
    origin: m.origin ?? null,
    status,
    leverage: v ? Number(v.leverage) : m.leverage,
    createdAt: c?.createdAt || listedAt || m.listed_at,
    side: sides,
    oracle,
    pending,
    queue: {
      tickets: v ? Number(v.tail - v.head) : 0,
      matured: c?.work.executable ? 1 : 0,
      escrow: v ? v.escrow.toString() : "0",
      readingReady: c ? c.work.readingReady : !!m.pending,
    },
    epoch: v ? [v.epoch[0], v.epoch[1]] : [0, 0],
    ...(v ? { consts: constsOf(v) } : {}),
    limits: { minMint: (v?.gate?.minMint ?? MIN_MINT_WEI).toString(), minRedeem: (v?.minRedeem ?? 0n).toString() },
    mintOpen,
    source: v ? "chain" : "api",
    v4: m.kind === "pool" && m.v4 ? v4Terms(m.v4, v, now) : null,
    proof:
      m.kind === "pool" && m.proof
        ? { nextTarget: m.proof.next_target, fetchBy: m.proof.fetch_by, postBy: m.proof.post_by, posted: m.proof.posted, newest: m.proof.newest }
        : null,
    burn: m.kind === "pool" && m.burn ? burnPanel(m.burn) : null,
  };
}

/**
 * The API's category, held to what the chain confirms: "stock" only for a market on a feed (by the chain's kind once read):
 * a stock token's relayed feed. `stockFeed` false (a feed known not to price a stock) makes it "other"; null keeps the
 * API's word. A pool-priced market is never a stock.
 */
export function categoryOf(api: Category, kind: MarketView["kind"], stockFeed: boolean | null): Category {
  if (api !== "stock") return api;
  if (kind !== "feed") return "memecoin";
  return stockFeed === false ? "other" : "stock";
}

/** The implementation's settlement constants (the SDK's settleConsts) as decimal strings, for MarketView.consts. */
function constsOf(v: ChainView): NonNullable<MarketView["consts"]> {
  const k = settleConsts(v);
  return { virtualShares: k.virtualShares.toString(), virtualAssets: k.virtualAssets.toString(), dust: k.dust.toString(), minLiveSupply: k.minLiveSupply.toString() };
}

const KINDS: Record<FeedEvent["kind"], EvKind> = {
  buy: "mint",
  sell: "redeem",
  claim: "claim",
  rebalance: "rebalance",
  listed: "listed",
  burn: "burn",
  commit: "commit",
  refund: "refund",
  donate: "donate",
  reanchor: "reanchor",
  roll: "roll",
  convert: "convert",
};

/** One feed event. A commit or refund names no ticket kind, so a quote marks a mint and shares a redeem. */
export function toEv(e: FeedEvent): Ev {
  const kind = KINDS[e.kind];
  const op = kind === "commit" || kind === "refund" ? (e.quote !== undefined && e.tokens === undefined ? "mint" : "redeem") : kind === "mint" ? "mint" : kind === "redeem" ? "redeem" : undefined;
  return {
    id: `${e.sig}:${e.log_index}`,
    tx: hashOf(e.sig),
    ts: e.ts,
    kind,
    market: getAddress(e.market),
    ticker: sym(e.ticker),
    actor: getAddress(e.actor),
    ...(e.side !== undefined ? { side: e.side } : {}),
    ...(op ? { op } : {}),
    ...(e.tokens !== undefined ? { shares: unitsOf(e.tokens) } : {}),
    ...(e.quote !== undefined ? { eth: e.quote } : {}),
    ...(e.paid ? { paid: { from: e.paid.from, to: e.paid.to, amount: e.paid.amount } } : {}),
    ...(e.ticket !== undefined ? { ticket: e.ticket } : {}),
    ...(e.epoch !== undefined ? { epoch: e.epoch } : {}),
    ...(e.reason !== undefined ? { reason: e.reason } : {}),
    ...(e.forfeit ? { forfeit: forfeitOf(e.forfeit) } : {}),
  };
}

export function toWinners(w: WinnersResponse): Winners {
  const leader = (r: WinnersResponse["boards"]["24h"][number]) => ({
    wallet: getAddress(r.wallet),
    net_hype: r.net_hype,
    won_hype: r.won_hype,
    lost_hype: r.lost_hype,
    ref_hype: r.ref_hype,
    trades: r.trades,
    best_hype: r.best_hype,
    first: r.first,
    last: r.last,
  });
  const round = (r: WinnersResponse["race"]["live"]) =>
    r ? { start: r.start, end: r.end, prize_hype: r.prize_hype, prizes_hype: r.prizes_hype, final: r.final, leaders: r.leaders.map(leader) } : null;
  const ref = (r: WinnersResponse["refs"]["24h"][number]) => ({ wallet: getAddress(r.wallet), earned_hype: r.earned_hype, referred_hype: r.referred_hype, mints: r.deposits, referred_wallets: r.referred_wallets, last: r.last });
  const periods = ["24h", "7d", "30d", "all"] as const;
  return {
    at: w.at,
    count: w.count,
    wallets: w.wallets,
    total_hype: w.total_hype,
    exits: w.exits,
    wins: w.wins
      .filter((x) => x.kind === "exit" && x.side !== undefined)
      .map((x) => ({
        id: `${x.sig}:${x.log_index}`,
        tx: hashOf(x.sig),
        ts: x.ts,
        wallet: getAddress(x.wallet),
        market: getAddress(x.market),
        ticker: sym(x.ticker),
        side: x.side as Side,
        category: (x.category ?? "other") as Category,
        cost_hype: x.cost_hype,
        out_hype: x.out_hype,
        gain_hype: x.gain_hype,
        ret: x.ret,
        hold_s: x.hold_s,
        per_hour_hype: x.per_hour_hype,
      })),
    race: { rule: w.race.rule, live: round(w.race.live), last: round(w.race.last) },
    boards: Object.fromEntries(periods.map((p) => [p, w.boards[p].map(leader)])) as Winners["boards"],
    refs: Object.fromEntries(periods.map((p) => [p, w.refs[p].map(ref)])) as Winners["refs"],
  };
}

type ForfeitTicket = Pick<ChainTicket, "kind" | "side" | "amount" | "epoch" | "feePaid" | "maturity" | "sliceUnits" | "commitTime">;

/**
 * What a pending ticket gives to the burn if its own price goes unproven, on a v4 market (null elsewhere, once it
 * matured, and once it has waited 7 days: an unproven price then freezes the market with no forfeit): a mint's ceil(2%)
 * of its gross plus the fee it paid; a cash-out's ceil(2%) of its shares at the NAV plus its fee, an older epoch's slice
 * first carried into current shares (`sliceUnits`, the market's previewConvert). Null when that can't be worked out (an
 * older epoch's slice unread); `ticketForfeitUnknown` says so.
 */
export function ticketForfeit(t: ForfeitTicket, v: MarketView, now = nowSec()): string | null {
  if (!v.v4 || t.maturity !== "waiting" || waitedOut(t.commitTime, now)) return null;
  const fee = t.feePaid ? BigInt(v.v4.proofFee) : 0n;
  if (t.kind === 0) return mintForfeit(t.amount, fee)?.toString() ?? null;
  if (t.epoch !== (v.epoch?.[t.side] ?? t.epoch)) return t.sliceUnits === undefined ? null : (redeemForfeitEth(v, t.side, t.amount, fee, t.sliceUnits)?.toString() ?? null);
  return redeemForfeitEth(v, t.side, t.amount, fee)?.toString() ?? null;
}

/** A waiting v4 ticket whose forfeit can't be worked out (ticketForfeit is null): the site says so in words. */
export function ticketForfeitUnknown(t: ForfeitTicket, v: MarketView, now = nowSec()): boolean {
  return !!v.v4 && t.maturity === "waiting" && !waitedOut(t.commitTime, now) && ticketForfeit(t, v, now) === null;
}

/** A pending ticket from the chain, as the site shows it. */
export function chainTicket(t: ChainTicket, v: MarketView, owner: Address, now = nowSec()): Ticket {
  return {
    id: `${lc(v.key)}:${t.id}`,
    market: v.key,
    ticker: v.ticker,
    side: t.side,
    op: t.kind === 0 ? "mint" : "redeem",
    owner,
    recipient: getAddress(t.recipient),
    refundTo: getAddress(t.refundTo),
    amount: t.amount.toString(),
    committedAt: t.commitTime,
    state: t.maturity === "waiting" ? "pending" : "matured",
    filledAt: null,
    fill: null,
    maturity: t.maturity,
    epoch: t.epoch,
    forfeitIfLost: ticketForfeit(t, v, now),
    ...(ticketForfeitUnknown(t, v, now) ? { forfeitUnknown: true } : {}),
  };
}

/** A refund from the feed (the reading was lost, the gate closed, the market froze first), as a ticket. */
export function refundTicket(e: Ev, owner: Address): Ticket {
  return {
    id: e.id,
    market: e.market,
    ticker: e.ticker,
    side: e.side ?? 0,
    op: e.op ?? "mint",
    owner,
    recipient: owner,
    refundTo: owner,
    amount: e.op === "redeem" ? (e.shares ?? "0") : (e.eth ?? "0"),
    committedAt: e.ts,
    state: "refunded",
    filledAt: e.ts,
    fill: null,
    reason: e.reason ?? null,
    forfeit: e.forfeit ?? null,
  };
}

/** One wallet's holdings on one market, from the chain: current shares at NAV, and closed epochs' tokens at conversion. */
export function chainPositions(a: ChainAccount, cv: ChainView, v: MarketView): Position[] {
  const out: Position[] = [];
  for (const s of [0, 1] as const) {
    const pos = a.account.sides[s];
    const old: OldEpoch[] = pos.old.map((o) => ({
      epoch: o.epoch,
      token: getAddress(o.token),
      balance: o.balance.toString(),
      converted: o.converted.toString(),
      valueEth: o.converted > 0n ? toEth(quoteRedeem(cv, s, o.converted).payout) : 0,
    }));
    if (pos.shares === 0n && old.length === 0) continue;
    out.push({
      market: v.key,
      ticker: v.ticker,
      side: s,
      symbol: v.side[s].symbol,
      shares: pos.shares.toString(),
      valueEth: toEth(pos.payout) + old.reduce((t, o) => t + o.valueEth, 0),
      category: v.category,
      epoch: cv.epoch[s],
      old,
    });
  }
  return out;
}

/**
 * GET /api/portfolio as the site's book: each market and side's holdings (the current epoch's shares, older epochs'
 * tokens under `old` at their conversion), the pending tickets, owed HYPE per market, the referrer, and the refunds from
 * the wallet's feed. Values are the API's, after the 4% fee. `eth` is "0" when the box could not read the wallet's HYPE
 * (`ethKnown` false).
 */
export function portfolioBook(p: PortfolioResponse, moves: readonly Ev[]): Book {
  const owner = getAddress(p.wallet);
  const bySide = new Map<string, Position>();
  for (const r of p.positions) {
    const key = `${lc(r.market)}:${r.side}`;
    const pos =
      bySide.get(key) ??
      ({ market: getAddress(r.market), ticker: sym(r.ticker), side: sideOf(r.side), symbol: sym(r.symbol), shares: "0", valueEth: 0, category: r.category, old: [] } satisfies Position);
    pos.valueEth += r.worth_hype;
    if (r.current) {
      pos.shares = r.shares;
      pos.epoch = r.epoch;
    } else pos.old!.push({ epoch: r.epoch, token: getAddress(r.token), balance: r.shares, converted: r.converted, valueEth: r.worth_hype });
    bySide.set(key, pos);
  }
  for (const pos of bySide.values()) pos.old!.sort((a, b) => a.epoch - b.epoch);
  const pending: Ticket[] = p.pending.map((t) => ({
    id: `${lc(t.market)}:${t.id}`,
    market: getAddress(t.market),
    ticker: sym(t.ticker),
    side: sideOf(t.side),
    op: t.kind,
    owner,
    recipient: getAddress(t.recipient),
    refundTo: getAddress(t.refund_to),
    amount: t.amount,
    committedAt: t.committed_at,
    state: t.matured ? "matured" : "pending",
    filledAt: null,
    fill: null,
    maturity: t.matured ? "due" : "waiting",
    epoch: t.epoch,
    forfeitIfLost: t.matured || t.forfeit_hype_if_lost === null ? null : weiOf(t.forfeit_hype_if_lost),
  }));
  pending.sort((a, b) => b.committedAt - a.committedAt);
  const refunds = moves.filter((e) => e.kind === "refund" && lc(e.actor) === lc(owner)).slice(0, 12).map((e) => refundTicket(e, owner));
  const owed = p.owed ?? [];
  return {
    wallet: owner,
    eth: p.hype === null ? "0" : weiOf(p.hype),
    ethKnown: p.hype !== null,
    owed: owed.reduce((t, o) => t + BigInt(o.wei), 0n).toString(),
    positions: [...bySide.values()],
    tickets: [...pending, ...refunds],
    equity_hype: p.totals.equity_hype,
    referrer: p.referrer ? getAddress(p.referrer) : null,
    owedBy: owed.map((o) => ({ market: getAddress(o.market), ticker: sym(o.ticker), owed: o.wei })),
    asOf: p.at,
  };
}

/** The fee tiers a coin's canonical WETH pool may sit in, in pips: the factory answers per tier. */
const POOL_TIERS = [100, 500, 3_000, 10_000] as const;
/**
 * IUniswapV3Pool.fee() and slot0, for the pool's own tier and its observation cardinality only: no price is read from
 * it (CLAUDE.md rule zero).
 */
const poolAbi = [
  { type: "function", name: "fee", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint24" }] },
  {
    type: "function",
    name: "slot0",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
  },
] as const;
const ZERO = /^0x0{40}$/i;

/**
 * A coin's first look for /new, from the chain, in two batches: the coin's name and symbol, the factory's canonical
 * coin/WHYPE pool and the Registry's block and pin; then the pool's own fee tier and its stored observations. A pinned,
 * bound (already listed) or coin-named pool answers every tier, so the listing takes the fee the pool itself reports,
 * never the tier it was found at (the factory refuses any other: NotCanonical). The factory's refusals it can see cheaply
 * come back as not listable before anything is simulated: a blocked coin and a Sagitta side token. A coin with no V3
 * pool lists on its Uniswap v4 pool when version 2's factory names one. Null when nothing names the coin. No coin lists
 * on Elysium (COIN_LISTINGS is off, so /new never asks): this stays for the dormant coin path's tests.
 */
export async function readPoolInfo(chain: Pick<ChainReader, "client" | "deployment">, coin: Address, board: readonly MarketView[]): Promise<PoolInfo | null> {
  const d = chain.deployment;
  const [name, symbol, blocked, ...rest] = await readAllSettled(
    chain.client,
    [
      read(coin, erc20Abi, "name"),
      read(coin, erc20Abi, "symbol"),
      read(d.core.registry, registryAbi, "coinBlocked", [coin]),
      ...POOL_TIERS.map((fee) => read(d.core.factory, marketFactoryAbi, "canonicalPool", [coin, fee])),
    ] as const,
    {},
    d,
  );
  const pools = rest.slice(0, POOL_TIERS.length) as { ok: boolean; value?: readonly [Address, boolean] }[];
  const found = pools.find((p) => p.ok && p.value && !ZERO.test(p.value[0]));
  const pool = found?.value ? getAddress(found.value[0]) : null;
  const sym0 = symbol.ok ? sym(String(symbol.value)) : null;
  if (!sym0 && !pool) return null;
  let cardinality = 0;
  let fee: number | null = null;
  if (pool) {
    const [f, s0] = await readAllSettled(chain.client, [read(pool, poolAbi, "fee"), read(pool, poolAbi, "slot0")] as const, {}, d);
    if (f.ok) fee = Number(f.value);
    if (s0.ok) cardinality = Number(s0.value[3]);
  }
  const lcCoin = lc(coin);
  const side = board.some((v) => lc(v.side[0].token) === lcCoin || lc(v.side[1].token) === lcCoin);
  const refused = blocked.ok && blocked.value === true ? "the Registry blocks this coin (feed-priced, or held by a protocol contract)" : side ? "a Sagitta side token" : null;
  // a coin with no V3 pool lists on its Uniswap v4 pool when version 2's factory names one (a pool the timelock pinned)
  let v4: V4Listing | null = null;
  let v4Why: string | null = null;
  if (refused === null && !pool && d.v4) {
    try {
      v4 = await readV4Listing(chain.client, d, coin);
    } catch (e) {
      v4Why = copyHumanError(e, { selectors: errorSelectors() });
    }
  }
  const reason =
    refused ??
    (v4
      ? null
      : !pool
        ? `no canonical Uniswap V3 pool${v4Why ? `, and on Uniswap v4: ${v4Why}` : ""}`
        : fee === null
          ? "its pool's fee tier could not be read right now"
          : null);
  const tier = v4 ? v4.key.fee : (fee ?? 10_000);
  const at = v4 ? getAddress(v4.oracle) : pool;
  const on = at ? board.filter((v) => v.oracle.kind === "pool" && lc(v.oracle.pool) === lc(at)).sort((a, b) => a.createdAt - b.createdAt) : [];
  // the cost to move the pool, as a market already on it measured it (the API's thinnest point of the last 24 h)
  const move1 = on.map((v) => (v.oracle.kind === "pool" ? v.oracle.depth.move1pctEth : null)).find((x) => x !== null) ?? null;
  const push = pushFigures(move1 === null ? null : Number(move1) / 1e18, v4 ? 0 : tier);
  return {
    coin: getAddress(coin),
    symbol: sym0 ?? "?",
    name: name.ok ? named(String(name.value), sym0 ?? "?") : "",
    venue: v4 ? "uniswap-v4" : "uniswap-v3",
    pool: at,
    v4: v4 ? { poolId: v4.poolId, hooks: getAddress(v4.key.hooks), quote: ZERO.test(v4.quote) ? "HYPE" : quoteSymbolOf(v4.quote), designated: v4.designated } : null,
    feeBps: tier / 100,
    priceEth: 0,
    depthEth: "0",
    move1pctEth: move1,
    pushCostEth: push.pushCostEth ?? "0",
    pushableAboveEth: push.pushableAboveEth ?? "0",
    lockedPct: 0,
    verified: false,
    cardinality,
    lastObsTs: 0,
    vol24Eth: "0",
    launchpad: v4 ? "launchpad-v2" : "uniswap",
    markets: on.map((v) => v.key),
    listable: reason === null,
    reason,
  };
}

/** A quote token's short form (no quote market lists on Elysium; Robinhood Chain's quote list stays out of this bundle). */
function quoteSymbolOf(q: Address): string {
  return `${q.slice(0, 6)}…`;
}

/**
 * How long each polled answer is shared (lib/shared.ts), ms: under the fastest poll of it, so every poll still gets its
 * own interval's news. The board: the board page's 6 s. The feed: a market's 4 s (its page polls every 5 s), the site's
 * 5 s (the board and the live toasts poll it every 6 s), a wallet's 5 s (the portfolio's activity polls every 6 s). The
 * winners: the leaderboard's 15 s.
 * The price, the market stats and the runners: 30 s polls. The active wallets: 60 s polls.
 */
export const SHARE_MS = {
  markets: 5_000,
  feedMarket: 4_000,
  feed: 5_000,
  feedWallet: 5_000,
  winners: 12_000,
  price: 25_000,
  marketStats: 25_000,
  runners: 25_000,
  active: 50_000,
  /** A wallet's portfolio (GET /api/portfolio): its pages poll it every 30 s (PORTFOLIO_MS). */
  portfolio: 25_000,
  /** A market's readings ledger (GET /api/readings): polled every 15 s while open. */
  readings: 10_000,
} as const;

/**
 * After a transaction lands, how long no shared answer is reused (only requests in flight are shared): the indexer
 * takes a moment to see the new event, and a refresh must not keep a pre-trade answer for a whole TTL.
 */
export const FORGET_MS = 15_000;

/** The wallet history a live book reads its refunds from: the same page the market page and the portfolio poll. */
const HISTORY_N = 200;

export interface ApiClientOptions {
  /** The clock for what is shared, ms. Default Date.now. */
  readonly now?: () => number;
}

export class ApiClient implements DataClient {
  readonly mode = "api" as const;
  readonly api: SagittaClient;
  /** The last board, from the API alone: the views, the rows they were built from, and the snapshot. */
  private board: { at: number; views: Map<string, MarketView>; rows: Map<string, ApiMarketSnapshot>; snap: MarketsSnapshot } | null = null;
  /** The open markets' last views read live from the chain, and when. */
  private readonly open = new Map<string, { at: number; view: MarketView }>();
  /** Each open market's count of due tickets, read in the background, for the queue it was read at (`sig`). */
  private readonly due = new Map<string, { sig: string; n: number | null }>();
  /** Every polled answer, shared by the polls that ask for it (SHARE_MS). */
  private readonly shared: Shared;
  private readonly now: () => number;

  constructor(
    baseUrl: string,
    readonly chain: ChainReader | null,
    fetchFn?: Fetch,
    o: ApiClientOptions = {},
  ) {
    this.api = createClient({ baseUrl, ...(fetchFn ? { fetch: fetchFn } : {}) });
    this.now = o.now ?? Date.now;
    this.shared = new Shared({ now: this.now });
  }

  /** Forgets every shared answer (a transaction landed): the next poll of each asks again, and for FORGET_MS reuses none. */
  forget(): void {
    this.shared.clear(FORGET_MS);
  }

  /** GET /api/markets: the board from the API alone (shared for SHARE_MS.markets). No chain read. */
  markets(): Promise<MarketsSnapshot> {
    return this.shared.get("markets", SHARE_MS.markets, () => this.loadBoard());
  }

  private async loadBoard(): Promise<MarketsSnapshot> {
    const r = await this.api.markets();
    const now = nowSec();
    const views = r.markets.map((m) => toView(m, undefined, now, this.chain?.listedAt(getAddress(m.market))));
    // the burn vault's balance and BurnVault.totals() as the API read them; without them, the burn share the markets
    // hold (the rows' accrued burn, summed)
    const accrued = r.markets.reduce((t, m) => t + BigInt(weiOf(m.accrued_burn_hype)), 0n);
    const vault = r.burn ? weiOf(r.burn.vault_hype) : accrued.toString();
    const burned = r.burn?.burned_coin ?? null;
    const snap: MarketsSnapshot = {
      at: Math.floor(r.at / 1000),
      markets: views,
      burn: { vaultEth: vault, accrued24hEth: "0", burned: burned === null ? "0" : String(burned), buyAndBurn: (r.burn?.spent_hype ?? 0) > 0 },
    };
    this.board = { at: this.now(), views: new Map(views.map((v) => [lc(v.key), v])), rows: new Map(r.markets.map((m) => [lc(m.market), m])), snap };
    noteCategories(views);
    return snap;
  }

  /**
   * The market's best view already in memory, asking nothing: its last live view while it is as fresh as the page's own
   * poll would be (read after the last board, at most CHAIN_VIEW_MS ago), else its row on the last board. The market page
   * renders from it at once, before its own poll answers. Null when neither is held.
   */
  peek(key: Address): MarketView | null {
    const k = lc(key);
    if (!this.board) return null;
    const open = this.open.get(k);
    if (open && open.at >= this.board.at && this.now() - open.at <= CHAIN_VIEW_MS) return open.view;
    return this.board.views.get(k) ?? null;
  }

  /**
   * One market: the API's row, with its live state read from the chain (pots, NAV, supplies, status, queue and work, at
   * one block; the page polls it every 10 s). When the chain can't be read, the API's snapshot (`source: "api"`).
   * The chain read starts with the board's, not after it, for any market the last board listed (and for any key before
   * the first board). The exact count of due tickets is read in the background: until it lands, a market with work
   * shows at least one, and the next poll carries the count.
   */
  async market(key: Address): Promise<MarketView | null> {
    const k = lc(key);
    const chain = this.chain;
    const read = (): Promise<ChainMarket | null> => chain!.markets([getAddress(key)]).then((m) => m.get(k as Address) ?? null, () => null);
    const early = chain && (!this.board || this.board.rows.has(k)) ? read() : null;
    const snap = await this.markets();
    const v = snap.markets.find((m) => lc(m.key) === k) ?? null;
    const row = this.board?.rows.get(k);
    if (!v || !row || !chain) return v;
    // null: the public endpoints didn't answer, or rest after a rate limit: the API's snapshot stands in
    const cm = await (early ?? read());
    if (!cm) return v;
    let live = toView(row, cm, nowSec(), chain.listedAt(getAddress(key)));
    const due = this.dueCount(cm);
    if (due !== null) live = { ...live, queue: { ...live.queue, matured: Math.max(due, 1) } };
    this.open.set(k, { at: this.now(), view: live });
    return live;
  }

  /** The queue's exact count of due tickets, when a background read has it for the queue as it stands; else null. */
  private dueCount(cm: ChainMarket): number | null {
    const v = cm.view;
    if (v.tail === v.head || !cm.work.executable || !this.chain) return null;
    const k = lc(v.address);
    const sig = `${v.head}-${v.tail}:${v.lastTime}`;
    const held = this.due.get(k);
    if (held?.sig === sig) return held.n;
    this.due.set(k, { sig, n: null });
    this.chain.dueTickets(v).then(
      (n) => {
        if (this.due.get(k)?.sig === sig) this.due.set(k, { sig, n });
      },
      () => {
        if (this.due.get(k)?.sig === sig) this.due.delete(k);
      },
    );
    return null;
  }

  feed(q: FeedQuery = {}): Promise<Ev[]> {
    const params = q.market ? { m: q.market } : q.actor ? { w: q.actor, ...(q.n ? { n: q.n } : {}) } : {};
    const ttl = q.market ? SHARE_MS.feedMarket : q.actor ? SHARE_MS.feedWallet : SHARE_MS.feed;
    const key = `feed?${new URLSearchParams(Object.entries(params).map(([a, b]) => [a, lc(String(b))]))}`;
    return this.shared.get(key, ttl, async () => (await this.api.feed(params)).events.map(toEv));
  }

  winners(): Promise<Winners> {
    return this.shared.get("winners", SHARE_MS.winners, async () => toWinners(await this.api.winners()));
  }

  async holders(market: Address): Promise<HolderBoard> {
    // the holders' values in HYPE as the API gives them (redeem_hype): no price is needed to show them
    const b = await this.api.leaders.market(market);
    const side = (hs: typeof b.sides[0]): HolderBoard["sides"][0] =>
      hs.map((h) => ({ owner: getAddress(h.owner), shares: unitsOf(h.tokens), valueEth: h.redeem_hype, share: h.share }));
    return { market: getAddress(b.market), ticker: sym(b.ticker), sides: [side(b.sides[0]), side(b.sides[1])] };
  }

  async wallets(): Promise<WalletRow[]> {
    // the board's values in HYPE as the API gives them: no price is needed to show them
    const r = await this.api.leaders.wallets();
    return r.wallets.map((w) => ({
      owner: getAddress(w.owner),
      valueEth: w.value_hype,
      positions: w.positions,
      biggest: w.biggest ? { ticker: sym(w.biggest.ticker), side: w.biggest.side, valueEth: w.biggest.value_hype } : null,
    }));
  }

  active(hours: number): Promise<Active[]> {
    return this.shared.get(`active:${hours}`, SHARE_MS.active, () => this.loadActive(hours));
  }

  private async loadActive(hours: number): Promise<Active[]> {
    const r = await this.api.leaders.active(hours);
    return r.active.map((a) => ({
      owner: getAddress(a.owner),
      in: a.in,
      out: a.out,
      net: a.net,
      trades: a.trades,
      markets: a.markets,
      last: a.last,
      top: a.top ? { market: getAddress(a.top.market), ticker: sym(a.top.ticker), side: a.top.side, eth: a.top.quote } : null,
    }));
  }

  marketStats(hours: number): Promise<Map<string, MarketStat>> {
    return this.shared.get(`marketStats:${hours}`, SHARE_MS.marketStats, async () => {
      const r = await this.api.leaders.markets(hours);
      return new Map(r.markets.map((s) => [getAddress(s.market), { market: getAddress(s.market), vol: s.vol, trades: s.trades, traders: s.traders, last: s.last, born: s.born }]));
    });
  }

  price(): Promise<Price> {
    return this.shared.get("price", SHARE_MS.price, async () => {
      // USD per HYPE, or null while the HYPE/USD feed's newest round is over 2 h old: a stale price is never shown
      const p = await this.api.price();
      return { hypeUsd: p.hypeUsd, at: p.at === null ? null : Math.floor(p.at / 1000) };
    });
  }

  /** GET /api/readings: the market's relayed rounds, newest first, each with its signers and transaction. */
  readings(market: Address): Promise<PostedReading[]> {
    return this.shared.get(`readings:${lc(market)}`, SHARE_MS.readings, async () =>
      (await this.api.readings(market)).readings.map((r) => ({
        round: r.round,
        answer: r.answer,
        price: r.price,
        observedAt: r.observed_at,
        ref: r.ref,
        flags: r.flags,
        poster: getAddress(r.poster),
        signers: r.signers === null ? null : r.signers.map((s) => getAddress(s)),
        tx: hashOf(r.tx),
        block: r.block,
        postedAt: r.posted_at,
      })),
    );
  }

  async arena(): Promise<ArenaBoard> {
    const b = await this.api.arena.board();
    return {
      since: b.since,
      rules: b.rules,
      marked: b.marked,
      cohorts: b.cohorts.map((c) => ({ name: c.name, agents: c.agents, seed_hype: c.seed_hype, equity_hype: c.equity_hype, net_hype: c.net_hype, ret: c.ret, trades: c.trades, open_positions: c.open_positions, since: c.since })),
      agents: b.agents.map((a) => ({
        name: a.name,
        model: a.model,
        wallet: getAddress(a.wallet),
        seed: a.seed,
        joined: a.joined,
        cohort: a.cohort,
        eth: a.hype,
        positions: a.positions.map((p) => ({ market: getAddress(p.market), ticker: sym(p.ticker), side: p.side, symbol: sym(p.symbol), shares: unitsOf(p.units), worth_hype: p.worth_hype, category: p.category })),
        positions_hype: a.positions_hype,
        equity_hype: a.equity_hype,
        net_hype: a.net_hype,
        ret: a.ret,
        trades: a.trades,
        last: a.last,
      })),
    };
  }

  /**
   * One wallet's book. By default its whole portfolio, in one API call (GET /api/portfolio, shared for
   * SHARE_MS.portfolio, refunds from the wallet's feed): anyone's, the visitor's own included, with no chain read. With
   * `market`, the wallet's HYPE and its holdings, tickets and owed HYPE on that one market, read from the chain (the open
   * market's ticket); that throws when the chain can't be read.
   */
  async book(wallet: Address, scope: BookScope = {}): Promise<Book> {
    const owner = getAddress(wallet);
    if (!scope.market) return this.portfolio(owner);
    if (!this.chain) throw new Error("this build reads no chain, so a wallet's holdings on this market can't be shown");
    const book = await this.marketBook(owner, getAddress(scope.market), this.chain);
    return book ?? { wallet: owner, eth: (await this.chain.balance(owner)).toString(), owed: "0", positions: [], tickets: [], equity_hype: 0, referrer: null, owedBy: [] };
  }

  /** GET /api/portfolio with the wallet's feed (for its refunds), shared by every poll of it for SHARE_MS.portfolio. */
  private portfolio(owner: Address): Promise<Book> {
    return this.shared.get(`portfolio:${lc(owner)}`, SHARE_MS.portfolio, async () => {
      const [p, moves] = await Promise.all([this.api.portfolio(owner), this.feed({ actor: owner, n: HISTORY_N }).catch(() => [] as Ev[])]);
      return portfolioBook(p, moves);
    });
  }

  private async marketBook(owner: Address, market: Address, chain: ChainReader): Promise<Book | null> {
    // the market page reads the view every 10 s; read it here only when that read is older than the poll
    const cv = chain.recent(market, 20_000) ?? (await chain.markets([market])).get(lc(market) as Address)?.view;
    const v = this.open.get(lc(market))?.view ?? (await this.market(market));
    if (!cv || !v) return null;
    const [eth, accounts, moves] = await Promise.all([chain.balance(owner), chain.accounts([cv], owner), this.feed({ actor: owner, n: HISTORY_N }).catch(() => [] as Ev[])]);
    return this.assemble(owner, eth, accounts, (m) => (lc(m) === lc(market) ? { v, cv } : null), moves.filter((e) => lc(e.market) === lc(market)));
  }

  /** A book from the chain's accounts (HYPE, holdings across epochs at NAV, tickets, owed per market) and the feed's refunds. */
  private assemble(owner: Address, eth: bigint, accounts: Map<Address, ChainAccount>, viewOf: (m: string) => { v: MarketView; cv: ChainView } | null, moves: readonly Ev[]): Book {
    const positions: Position[] = [];
    const tickets: Ticket[] = [];
    const owedBy: OwedRow[] = [];
    let referrer: Address | null = null;
    for (const [m, a] of accounts) {
      const both = viewOf(m);
      if (!both) continue;
      const { v, cv } = both;
      positions.push(...chainPositions(a, cv, v));
      tickets.push(...a.tickets.map((t) => chainTicket(t, v, owner)));
      if (a.account.owed > 0n) owedBy.push({ market: v.key, ticker: v.ticker, owed: a.account.owed.toString() });
      if (!referrer && !/^0x0{40}$/i.test(a.account.referrer)) referrer = getAddress(a.account.referrer);
    }
    const refunds = moves.filter((e) => e.kind === "refund" && lc(e.actor) === lc(owner)).slice(0, 12);
    tickets.sort((a, b) => b.committedAt - a.committedAt);
    tickets.push(...refunds.map((e) => refundTicket(e, owner)));
    const owed = owedBy.reduce((t, r) => t + BigInt(r.owed), 0n);
    const pendingEth = tickets.filter((t) => t.state !== "refunded" && t.op === "mint").reduce((t, x) => t + BigInt(x.amount), 0n);
    return {
      wallet: owner,
      eth: eth.toString(),
      owed: owed.toString(),
      positions,
      tickets,
      equity_hype: toEth(eth + owed + pendingEth) + positions.reduce((t, p) => t + p.valueEth, 0),
      referrer,
      owedBy,
    };
  }

  async refs(wallet: Address): Promise<RefStats> {
    const r = await this.api.ref(wallet);
    return {
      wallet: getAddress(r.wallet),
      referrals: r.referrals,
      referred_hype: r.deposits,
      earned: r.earned,
      recent: r.recent.map((h) => ({ tx: hashOf(h.sig), ts: h.ts, wallet: getAddress(h.funder), gross: h.deposit, fee: h.fee })),
    };
  }

  async search(q: string): Promise<SearchHit[]> {
    const r = await this.api.search(q);
    const listed = new Map([...(this.board?.views.values() ?? [])].filter((v) => v.asset).map((v) => [lc(v.asset!), v.key]));
    return r.tokens.map((t) => ({
      address: getAddress(t.mint),
      symbol: sym(t.symbol),
      name: named(t.name, sym(t.symbol)),
      kind: t.category,
      mc: t.mc,
      vol24: t.vol24,
      chg24: t.chg24,
      market: listed.get(lc(t.mint)) ?? null,
      listable: t.category === "memecoin",
      reason: t.category === "memecoin" ? null : "It has a Chainlink feed, so its markets read the feed, not a pool.",
    }));
  }

  /** A coin's first look for /new, read from the chain (null without one). */
  async pool(coin: Address): Promise<PoolInfo | null> {
    if (!this.chain) return null;
    const board = await this.markets().catch(() => null);
    return readPoolInfo(this.chain, getAddress(coin), board?.markets ?? []);
  }

  runners(): Promise<Runner[]> {
    return this.shared.get("runners", SHARE_MS.runners, () => this.loadRunners());
  }

  private async loadRunners(): Promise<Runner[]> {
    // Elysium: the box reads no token data here and answers /api/runners 400, so the board's memecoins from all three
    // origins stand in (lib/runners.ts boardRunners)
    const r = await this.api.runners().catch(() => null);
    if (!r || r.runners.length === 0) {
      const board = await this.markets().catch(() => null);
      return board ? boardRunners(board.markets, Math.floor(Date.now() / 1000)) : [];
    }
    // Stock, launchpad coin and Major only: a runner with any other badge is left out (the API sends none today)
    return r.runners.filter((x) => isRunnerBadge(x.badge)).map((x) => ({
      address: getAddress(x.mint),
      symbol: sym(x.symbol),
      name: named(x.name, sym(x.symbol)),
      priceUsd: x.price,
      mc: x.mc,
      vol24: x.vol24,
      chg24: x.chg24,
      category: x.category,
      badge: x.badge,
      market: x.market ? { key: getAddress(x.market.key), levUp: x.market.levUp, levDown: x.market.levDown } : null,
      listable: x.listable ? { pool: getAddress(x.listable.id), depthEth: 0 } : null,
      feed: x.feed ? getAddress(x.feed) : null,
    }));
  }

  async feeds(): Promise<FeedListing[]> {
    // the record's feeds, plus any feed a listed market reads that the record does not name (a stock the box listed
    // after this build); the board failing leaves the record's list
    const board = await this.markets().catch(() => null);
    return feedCatalog(DEPLOYMENT, board?.markets ?? []);
  }

  /**
   * POST /api/prove: the post of a v4 market's price proof for second `tau` (its next target when null). The box
   * fetches the proof and checks it; the site verifies the transaction again (chain/writes.ts) before the wallet sees
   * it. Never shared: each answer is fresh.
   */
  prove(market: Address, payer: Address, tau: number | null): Promise<ProveResponse> {
    return this.api.prove({ payer, market, ...(tau ? { tau } : {}) });
  }

  /** GET /api/arena?seed=: the seed proof a v4 listing of `coin` posts, fetched and checked by the API (120 s fresh). */
  seed(coin: Address): Promise<ArenaSeed> {
    return this.api.arena.seed(coin);
  }

  /** Every market view read from the chain so far (the payee guard's known markets; its chain half checks the rest). */
  knownViews(): ChainView[] {
    return [...(this.chain?.seen.values() ?? [])];
  }
}
