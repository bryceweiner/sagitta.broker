// Reads over the Sagitta tables, for the box API (/api/markets, /api/feed, /api/leaders, /api/winners, /api/ref,
// /api/deployment and the rest). Every array read is bounded, because the API passes user ranges straight in, and a
// bounded read keeps the newest rows: it reads newest first under its LIMIT and hands them back oldest first. What
// has to see every row of a window (the boards, the races, a referrer's totals, activity, the wallets board) streams
// it instead (the each* generators: one row at a time, nothing held), to be folded synchronously by the SDK. Amounts
// come back as bigints, addresses lowercase.

import type { Database } from "../db";
import type { Address, Hex } from "../rpc";
import { positionOf, stateOf, type FoldState } from "./plugin";
import type { GainRow, Position, PositionEvent, ReferralHit } from "@sagitta/sdk";

const lowerSet = (xs: Iterable<string> | undefined) => new Set([...(xs ?? [])].map((x) => x.toLowerCase()));
const bounded = (limit: number | undefined, dflt: number, max: number) => Math.min(Math.max(Math.floor(limit ?? dflt), 1), max);

export type SagittaMarket = {
  readonly address: Address;
  /** 0 Pool, 1 Feed, 2 V4. */
  readonly kind: 0 | 1 | 2;
  readonly source: Address;
  readonly coin: Address | null;
  readonly feedId: Hex | null;
  readonly listingKey: Hex | null;
  readonly tokens: readonly [Address, Address];
  readonly upOnRise: boolean;
  readonly feedClass: 0 | 1 | 2;
  readonly fee: number | null;
  readonly designated: boolean;
  readonly symbol: string | null;
  readonly names: readonly [string | null, string | null];
  readonly symbols: readonly [string | null, string | null];
  readonly version: number | null;
  readonly factory: Address | null;
  readonly lister: Address | null;
  readonly underlying: Address | null;
  /** The listing's quote: WETH (Pool), native ETH = 0x0 (V4) or an allowlisted quote token; null for a Feed. */
  readonly quote: Address | null;
  /** V4: the proof fee each commit pays (config().proofFee, read in a refresh); null until read, and on other kinds. */
  readonly proofFee: bigint | null;
  readonly createdBlock: number;
  readonly createdAt: number;
  readonly createdTx: Hex;
  readonly params: { readonly dust: bigint; readonly virtualShares: bigint; readonly virtualAssets: bigint; readonly minLiveSupply: bigint } | null;
  readonly coinDecimals: number | null;
  /** The fold's state() as of `stateBlock`, NAV (navE36) and liveness once the params are read. */
  readonly state: (FoldState & { readonly navE36: readonly [bigint, bigint] | null; readonly live: readonly [boolean, boolean] | null }) | null;
  readonly stateBlock: number | null;
};

type MarketRow = Record<string, string | number | null>;

function marketOf(r: MarketRow): SagittaMarket {
  const s = r.status === null || r.status === undefined ? null : stateOf(r as never);
  const str = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    address: String(r.address) as Address,
    kind: Number(r.kind ?? 0) === 1 ? 1 : Number(r.kind ?? 0) === 2 ? 2 : 0,
    source: String(r.source) as Address,
    coin: str("coin") as Address | null,
    feedId: str("feed_id") as Hex | null,
    listingKey: str("listing_key") as Hex | null,
    tokens: [String(r.up_token) as Address, String(r.down_token) as Address],
    upOnRise: Number(r.up_on_rise ?? 1) === 1,
    feedClass: Number(r.feed_class ?? 0) === 1 ? 1 : Number(r.feed_class ?? 0) === 2 ? 2 : 0,
    fee: r.fee === null ? null : Number(r.fee),
    designated: Number(r.designated ?? 0) === 1,
    symbol: str("symbol"),
    names: [str("up_name"), str("down_name")],
    symbols: [str("up_symbol"), str("down_symbol")],
    version: r.version === null ? null : Number(r.version),
    factory: str("factory") as Address | null,
    lister: str("lister") as Address | null,
    underlying: str("underlying") as Address | null,
    quote: str("quote") as Address | null,
    proofFee: r.proof_fee === null || r.proof_fee === undefined ? null : BigInt(String(r.proof_fee)),
    createdBlock: Number(r.created_block),
    createdAt: Number(r.created_at),
    createdTx: String(r.created_tx) as Hex,
    params:
      r.virtual_shares !== null && r.virtual_assets !== null && r.min_live_supply !== null
        ? { dust: BigInt(String(r.dust ?? "0")), virtualShares: BigInt(String(r.virtual_shares)), virtualAssets: BigInt(String(r.virtual_assets)), minLiveSupply: BigInt(String(r.min_live_supply)) }
        : null,
    coinDecimals: r.coin_decimals === null ? null : Number(r.coin_decimals),
    state: s
      ? {
          ...s,
          navE36: r.up_nav_e36 !== null && r.down_nav_e36 !== null ? [BigInt(String(r.up_nav_e36)), BigInt(String(r.down_nav_e36))] : null,
          live: r.up_live !== null && r.down_live !== null ? [Number(r.up_live) === 1, Number(r.down_live) === 1] : null,
        }
      : null,
    stateBlock: r.state_block === null ? null : Number(r.state_block),
  };
}

const MARKET_SELECT = `SELECT m.*, s.block_number AS state_block, s.status, s.up_pot, s.down_pot, s.up_supply, s.down_supply, s.up_escrow_shares, s.down_escrow_shares,
  s.escrow, s.total_owed, s.accrued_burn, s.head, s.tail, s.last_tick_wad, s.last_time, s.last_obs, s.cursor, s.retire_time, s.up_epoch, s.down_epoch,
  s.readings, s.last_loss_at, s.up_nav_e36, s.down_nav_e36, s.up_live, s.down_live FROM market m LEFT JOIN market_state s ON s.market = m.address`;

/** Every market, in listing order (created block, then address). */
export function sagittaMarkets(db: Database): SagittaMarket[] {
  return db.query<MarketRow, []>(`${MARKET_SELECT} ORDER BY m.created_block, m.address LIMIT 5000`).all().map(marketOf);
}

export function sagittaMarket(db: Database, market: Address): SagittaMarket | null {
  const r = db.query<MarketRow, [string]>(`${MARKET_SELECT} WHERE m.address = ?`).get(market.toLowerCase());
  return r ? marketOf(r) : null;
}

export type Reading = {
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly ts: number;
  readonly kind: "seed" | "rebalance" | "skip";
  readonly time: number | null;
  readonly obs: number | null;
  readonly roundId: bigint | null;
  readonly tickWad: bigint | null;
  readonly duWad: bigint | null;
  readonly upWins: boolean | null;
  readonly paid: bigint | null;
  readonly pots: readonly [bigint, bigint] | null;
  readonly skipReason: number | null;
};

/** A market's readings, oldest first: the newest `limit` (at most 2,000) of the applied ones (`applied`, default) or all. */
export function marketReadings(db: Database, market: Address, o: { limit?: number; applied?: boolean } = {}): Reading[] {
  const limit = Math.min(Math.max(o.limit ?? 500, 1), 2_000);
  const rows = db
    .query<Record<string, string | number | null>, [string, number]>(
      `SELECT * FROM reading WHERE market = ? ${o.applied === false ? "" : "AND kind != 'skip'"} ORDER BY block_number DESC, log_index DESC LIMIT ?`,
    )
    .all(market.toLowerCase(), limit);
  const b = (v: string | number | null | undefined) => (v === null || v === undefined ? null : BigInt(v));
  return rows.reverse().map((r) => ({
    blockNumber: Number(r.block_number),
    logIndex: Number(r.log_index),
    ts: Number(r.ts),
    kind: r.kind as Reading["kind"],
    time: r.time === null ? null : Number(r.time),
    obs: r.obs === null ? null : Number(r.obs),
    roundId: b(r.round_id),
    tickWad: b(r.tick_wad),
    duWad: b(r.du_wad),
    upWins: r.up_wins === null ? null : Number(r.up_wins) === 1,
    paid: b(r.paid),
    pots: r.up_pot === null || r.up_pot === undefined || r.down_pot === null || r.down_pot === undefined ? null : [BigInt(r.up_pot), BigInt(r.down_pot)],
    skipReason: r.skip_reason === null ? null : Number(r.skip_reason),
  }));
}

export type TicketRow = {
  readonly market: Address;
  readonly id: bigint;
  readonly kind: 0 | 1;
  readonly side: 0 | 1;
  readonly owner: Address;
  readonly recipient: Address;
  readonly refundTo: Address;
  readonly referrer: Address | null;
  readonly amount: bigint;
  readonly value: bigint;
  readonly epoch: number;
  readonly commitTime: number;
  readonly commitBlock: number;
  readonly commitTx: Hex;
  readonly status: "pending" | "filled" | "refunded" | "lost" | "quarantined";
  readonly settledBlock: number | null;
  readonly settledTx: Hex | null;
  readonly shares: bigint | null;
  readonly gross: bigint | null;
  readonly net: bigint | null;
  readonly navE36: bigint | null;
  readonly refundReason: number | null;
  readonly reclaimed: boolean;
  /** V4: the proof fee the commit paid (0 on Pool and Feed markets and for a Frozen commit). */
  readonly proofFee: bigint;
  /** V4: Forfeited.ethToBurn and sharesForfeited when its own target was Lost; null otherwise. */
  readonly forfeitEth: bigint | null;
  readonly forfeitShares: bigint | null;
};

/** Tickets by market, wallet (owner or recipient) and status; newest first, at most 500. */
export function sagittaTickets(db: Database, o: { market?: Address; wallet?: Address; status?: TicketRow["status"]; limit?: number } = {}): TicketRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (o.market) {
    where.push("market = ?");
    args.push(o.market.toLowerCase());
  }
  if (o.wallet) {
    where.push("(owner = ? OR recipient = ?)");
    args.push(o.wallet.toLowerCase(), o.wallet.toLowerCase());
  }
  if (o.status) {
    where.push("status = ?");
    args.push(o.status);
  }
  args.push(Math.min(Math.max(o.limit ?? 100, 1), 500));
  return db
    .query<Record<string, string | number | null>, (string | number)[]>(
      `SELECT * FROM ticket ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY commit_block DESC, commit_log DESC LIMIT ?`,
    )
    .all(...args)
    .map(ticketOf);
}

/**
 * A market's oldest pending ticket (the queue's order, by id) committed at or after `sinceTime`, or null: the first
 * ticket a reading has not matured yet, read directly however long the queue is (a newest-first page of it can miss it).
 */
export function firstPendingTicket(db: Database, market: Address, sinceTime: number): TicketRow | null {
  const r = db
    .query<Record<string, string | number | null>, [string, number]>("SELECT * FROM ticket WHERE market = ? AND status = 'pending' AND commit_time >= ? ORDER BY id ASC LIMIT 1")
    .get(market.toLowerCase(), sinceTime);
  return r ? ticketOf(r) : null;
}

function ticketOf(r: Record<string, string | number | null>): TicketRow {
  const b = (v: unknown) => (v === null || v === undefined ? null : BigInt(v as string));
  return ({
      market: String(r.market) as Address,
      id: BigInt(r.id!),
      kind: Number(r.kind) === 1 ? 1 : 0,
      side: Number(r.side) === 1 ? 1 : 0,
      owner: String(r.owner) as Address,
      recipient: String(r.recipient) as Address,
      refundTo: String(r.refund_to) as Address,
      referrer: (r.referrer as Address | null) ?? null,
      amount: BigInt(r.amount!),
      value: BigInt(r.value!),
      epoch: Number(r.epoch),
      commitTime: Number(r.commit_time),
      commitBlock: Number(r.commit_block),
      commitTx: String(r.commit_tx) as Hex,
      status: r.status as TicketRow["status"],
      settledBlock: r.settled_block === null ? null : Number(r.settled_block),
      settledTx: (r.settled_tx as Hex | null) ?? null,
      shares: b(r.shares),
      gross: b(r.gross),
      net: b(r.net),
      navE36: b(r.nav_e36),
      refundReason: r.refund_reason === null ? null : Number(r.refund_reason),
      reclaimed: r.reclaimed_block !== null,
      proofFee: r.proof_fee === null || r.proof_fee === undefined ? 0n : BigInt(r.proof_fee),
      forfeitEth: b(r.forfeit_eth),
      forfeitShares: b(r.forfeit_shares),
    });
}

export type SagittaPosition = Position & { readonly epoch: number; readonly base: string };

function positionWhere(o: { account?: Address; market?: Address; open?: boolean }): { sql: string; args: string[] } {
  const where: string[] = [];
  const args: string[] = [];
  if (o.account) {
    where.push("account = ?");
    args.push(o.account.toLowerCase());
  }
  if (o.market) {
    where.push("market = ?");
    args.push(o.market.toLowerCase());
  }
  if (o.open) where.push("shares != '0'");
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
}

/** Positions, narrowed by account, market (any epoch) and openness, in key order; at most 5,000. */
export function sagittaPositions(db: Database, o: { account?: Address; market?: Address; open?: boolean } = {}): SagittaPosition[] {
  const w = positionWhere(o);
  return db
    .query<Parameters<typeof positionOf>[0], string[]>(`SELECT * FROM position ${w.sql} ORDER BY market, side, epoch, account LIMIT 5000`)
    .all(...w.args)
    .map(positionOf);
}

/** Every position the filter picks, streamed (the wallets board ranks every open one). */
export function* eachPosition(db: Database, o: { account?: Address; market?: Address; open?: boolean } = {}): Generator<SagittaPosition> {
  const w = positionWhere(o);
  for (const r of db.query<Parameters<typeof positionOf>[0], string[]>(`SELECT * FROM position ${w.sql}`).iterate(...w.args)) yield positionOf(r);
}

export type RealizedRow = {
  readonly market: Address;
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly ts: number;
  readonly txHash: Hex;
  readonly side: 0 | 1;
  readonly epoch: number;
  readonly account: Address;
  readonly kind: "redeem" | "sale";
  readonly shares: bigint;
  readonly cost: bigint;
  readonly out: bigint;
  readonly gain: bigint;
  readonly ret: number;
  readonly holdS: number;
};

const realizedOf = (r: Record<string, string | number>): RealizedRow => ({
  market: String(r.market) as Address,
  blockNumber: Number(r.block_number),
  logIndex: Number(r.log_index),
  ts: Number(r.ts),
  txHash: String(r.tx_hash) as Hex,
  side: Number(r.side) === 1 ? 1 : 0,
  epoch: Number(r.epoch),
  account: String(r.account) as Address,
  kind: r.kind as "redeem" | "sale",
  shares: BigInt(r.shares!),
  cost: BigInt(r.cost!),
  out: BigInt(r.out!),
  gain: BigInt(r.gain!),
  ret: Number(r.ret),
  holdS: Number(r.hold_s),
});

/**
 * Realized results since `since` (unix seconds); `sign` 1 for wins, -1 for losses, `kind` redeem or sale. The newest
 * `limit` (default and at most 20,000), oldest first.
 */
export function sagittaRealized(
  db: Database,
  o: { since?: number; sign?: 1 | -1; account?: Address; kind?: "redeem" | "sale"; limit?: number } = {},
): RealizedRow[] {
  const where = ["ts >= ?"];
  const args: (string | number)[] = [o.since ?? 0];
  if (o.sign) {
    where.push("sign = ?");
    args.push(o.sign);
  }
  if (o.account) {
    where.push("account = ?");
    args.push(o.account.toLowerCase());
  }
  if (o.kind) {
    where.push("kind = ?");
    args.push(o.kind);
  }
  args.push(bounded(o.limit, 20_000, 20_000));
  return db
    .query<Record<string, string | number>, (string | number)[]>(
      `SELECT * FROM realized WHERE ${where.join(" AND ")} ORDER BY block_number DESC, log_index DESC, seq DESC LIMIT ?`,
    )
    .all(...args)
    .reverse()
    .map(realizedOf);
}

/**
 * Every board row (leaders.ts GainRow) since `since`: each redeem's realized result and each referral fee, wallets in
 * `exclude` left out, streamed in no particular order (a board does not depend on it). Sales are not read: no board
 * counts them.
 */
export function* eachGainRow(db: Database, o: { since?: number; exclude?: Iterable<string> } = {}): Generator<GainRow> {
  const skip = lowerSet(o.exclude);
  const since = o.since ?? 0;
  for (const r of db
    .query<{ tx_hash: string; log_index: number; ts: number; account: string; gain: string }, [number]>(
      "SELECT tx_hash, log_index, ts, account, gain FROM realized WHERE kind = 'redeem' AND ts >= ?",
    )
    .iterate(since)) {
    if (!skip.has(r.account)) yield { id: `${r.tx_hash}:${r.log_index}`, ts: r.ts, wallet: r.account, gain: BigInt(r.gain), kind: "redeem" };
  }
  for (const h of eachReferralHit(db, { since })) {
    if (!skip.has(h.referrer)) yield { id: h.id, ts: h.ts, wallet: h.referrer, gain: h.fee, kind: "referral" };
  }
}

/** Every redeem that won (the winner feed): how many, by how many wallets, and their total gain in wei (a float). */
export function winsSummary(db: Database, o: { exclude?: Iterable<string> } = {}): { count: number; wallets: number; gainWei: number } {
  const skip = [...lowerSet(o.exclude)];
  const r = db
    .query<{ n: number; w: number; g: number }, string[]>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT account) AS w, TOTAL(CAST(gain AS REAL)) AS g FROM realized WHERE kind = 'redeem' AND sign > 0
         ${skip.length ? `AND account NOT IN (${skip.map(() => "?").join(", ")})` : ""}`,
    )
    .get(...skip);
  return { count: r?.n ?? 0, wallets: r?.w ?? 0, gainWei: r?.g ?? 0 };
}

/** The newest `limit` (default 1,000, at most 5,000) winning redeems, newest first, wallets in `exclude` left out. */
export function recentWins(db: Database, o: { exclude?: Iterable<string>; limit?: number } = {}): RealizedRow[] {
  const skip = [...lowerSet(o.exclude)];
  return db
    .query<Record<string, string | number>, (string | number)[]>(
      `SELECT * FROM realized WHERE kind = 'redeem' AND sign > 0 ${skip.length ? `AND account NOT IN (${skip.map(() => "?").join(", ")})` : ""}
         ORDER BY block_number DESC, log_index DESC, seq DESC LIMIT ?`,
    )
    .all(...skip, bounded(o.limit, 1_000, 5_000))
    .map(realizedOf);
}

export type ReferralHitRow = {
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly ts: number;
  readonly txHash: Hex;
  readonly market: Address;
  readonly ticket: bigint;
  readonly referrer: Address;
  readonly funder: Address;
  readonly deposit: bigint;
  readonly fee: bigint;
};

function hitWhere(o: { referrer?: Address; since?: number }): { sql: string; args: (string | number)[] } {
  const where = ["ts >= ?"];
  const args: (string | number)[] = [o.since ?? 0];
  if (o.referrer) {
    where.push("referrer = ?");
    args.push(o.referrer.toLowerCase());
  }
  return { sql: where.join(" AND "), args };
}

/** Referral hits by referrer and since: the newest `limit` (default and at most 20,000), oldest first. */
export function referralHits(db: Database, o: { referrer?: Address; since?: number; limit?: number } = {}): ReferralHitRow[] {
  const w = hitWhere(o);
  return db
    .query<Record<string, string | number>, (string | number)[]>(`SELECT * FROM referral_hit WHERE ${w.sql} ORDER BY block_number DESC, log_index DESC LIMIT ?`)
    .all(...w.args, bounded(o.limit, 20_000, 20_000))
    .reverse()
    .map((r) => ({
      blockNumber: Number(r.block_number),
      logIndex: Number(r.log_index),
      ts: Number(r.ts),
      txHash: String(r.tx_hash) as Hex,
      market: String(r.market) as Address,
      ticket: BigInt(r.ticket!),
      referrer: String(r.referrer) as Address,
      funder: String(r.funder) as Address,
      deposit: BigInt(r.deposit!),
      fee: BigInt(r.fee!),
    }));
}

/** Every referral hit by referrer and since, streamed as leaders.ts ReferralHit (`eth` is the referred deposit). */
export function* eachReferralHit(db: Database, o: { referrer?: Address; since?: number } = {}): Generator<ReferralHit> {
  const w = hitWhere(o);
  for (const r of db
    .query<{ tx_hash: string; log_index: number; ts: number; referrer: string; funder: string; deposit: string; fee: string }, (string | number)[]>(
      `SELECT tx_hash, log_index, ts, referrer, funder, deposit, fee FROM referral_hit WHERE ${w.sql}`,
    )
    .iterate(...w.args)) {
    yield { id: `${r.tx_hash}:${r.log_index}`, ts: r.ts, referrer: r.referrer, funder: r.funder, eth: BigInt(r.deposit), fee: BigInt(r.fee) };
  }
}

/** A referrer's all-time totals, exact: hits, the deposits they referred and the fees they earned (wei). */
export function referralTotals(db: Database, referrer: Address): { hits: number; deposits: bigint; earned: bigint } {
  let hits = 0;
  let deposits = 0n;
  let earned = 0n;
  for (const h of eachReferralHit(db, { referrer })) {
    hits++;
    deposits += h.eth;
    earned += h.fee;
  }
  return { hits, deposits, earned };
}

/** Distinct wallets bound to `referrer` on any market. */
export function referredWallets(db: Database, referrer: Address): number {
  return db.query<{ n: number }, [string]>("SELECT COUNT(DISTINCT recipient) AS n FROM referral WHERE referrer = ?").get(referrer.toLowerCase())?.n ?? 0;
}

export type TradeRow = { readonly kind: "mint" | "redeem"; readonly id: string; readonly ts: number; readonly account: Address; readonly market: Address; readonly side: 0 | 1; readonly shares: bigint; readonly eth: bigint };

const tradeOf = (r: Record<string, string | number | null>): TradeRow => ({
  kind: r.kind as "mint" | "redeem",
  id: `${r.tx_hash}:${r.log_index}`,
  ts: Number(r.ts),
  account: String(r.account) as Address,
  market: String(r.market) as Address,
  side: Number(r.side) === 1 ? 1 : 0,
  shares: BigInt(r.shares!),
  eth: BigInt(r.eth ?? "0"),
});

/** Filled mints and redeems since `since` (the position events): the newest `limit` (default and at most 50,000), oldest first. */
export function sagittaTrades(db: Database, since = 0, limit?: number): TradeRow[] {
  return db
    .query<Record<string, string | number | null>, [number, number]>(
      "SELECT * FROM pos_event WHERE kind IN ('mint', 'redeem') AND ts >= ? ORDER BY block_number DESC, log_index DESC, seq DESC LIMIT ?",
    )
    .all(since, bounded(limit, 50_000, 50_000))
    .reverse()
    .map(tradeOf);
}

/** Every filled mint and redeem since `since`, streamed as pnl.ts PositionEvents (leaders.ts activeWallets and marketStats). */
export function* eachTrade(db: Database, since = 0): Generator<PositionEvent> {
  for (const r of db
    .query<Record<string, string | number | null>, [number]>("SELECT * FROM pos_event WHERE ts >= ? AND kind IN ('mint', 'redeem')")
    .iterate(since)) {
    const t = tradeOf(r);
    yield { kind: t.kind, id: t.id, ts: t.ts, account: t.account, market: t.market, side: t.side, shares: t.shares, eth: t.eth };
  }
}

/** Balances of one side token, largest first (custody and the zero address left out by the caller). At most 500. */
export function tokenHolders(db: Database, token: Address, limit = 100): { account: Address; amount: bigint }[] {
  return db
    .query<{ account: string; amount: string }, [string]>("SELECT account, amount FROM balance WHERE token = ?")
    .all(token.toLowerCase())
    .map((r) => ({ account: r.account as Address, amount: BigInt(r.amount) }))
    .filter((r) => r.amount > 0n)
    .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))
    .slice(0, Math.min(Math.max(limit, 1), 500));
}

/** Every token balance an account holds, with the token's market, side and epoch. */
export function accountBalances(db: Database, account: Address): { token: Address; market: Address; side: 0 | 1; epoch: number; amount: bigint }[] {
  return db
    .query<{ token: string; market: string; side: number; epoch: number; amount: string }, [string]>(
      "SELECT b.token, s.market, s.side, s.epoch, b.amount FROM balance b JOIN side_token s ON s.token = b.token WHERE b.account = ?",
    )
    .all(account.toLowerCase())
    .map((r) => ({ token: r.token as Address, market: r.market as Address, side: r.side === 1 ? 1 : 0, epoch: r.epoch, amount: BigInt(r.amount) }));
}

export type RegistryState = {
  readonly versions: { version: number; factory: Address; marketImpl: Address; sideImpl: Address; sunset: boolean; paused: boolean; addedBlock: number }[];
  /** Global pause (Scope.Global). */
  readonly paused: boolean;
  readonly pausedMarkets: ReadonlySet<string>;
  /** Feed ids (lowercase) paused at Scope.Feed: every market on one has its mints closed, one listed later too. */
  readonly pausedFeeds: ReadonlySet<string>;
  readonly sunsetMarkets: ReadonlySet<string>;
  readonly guardian: Address | null;
  readonly blockedCoins: ReadonlySet<string>;
  /** Feed ids (lowercase) whose newest FeedSet turned listing off: every market on one has its mints closed. */
  readonly closedFeeds: ReadonlySet<string>;
  readonly minMint: bigint | null;
  /** The proof fee the next V4 listing copies (ProofFeeSet), null before the Registry's first. */
  readonly proofFee: bigint | null;
  /** Quote tokens (lowercase) and whether each is listable now (QuoteSet). */
  readonly quotes: ReadonlyMap<string, boolean>;
  /** The ETH route's pins (PoolPinned): coin -> pool, lowercase; 0x0 for a pin removed. */
  readonly pins: ReadonlyMap<string, string>;
  /** Quote routes' pins (QuotePoolPinned): `${coin}:${quote}` -> pool, lowercase. */
  readonly quotePins: ReadonlyMap<string, string>;
};

/** The Registry's state as its log leaves it (what /api/deployment and a market's mint_closed reason show). */
export function registryState(db: Database): RegistryState {
  const rows = db.query<{ event: string; args: string; block_number: number }, []>("SELECT event, args, block_number FROM registry_log ORDER BY block_number, log_index").all();
  const versions = new Map<number, RegistryState["versions"][number]>();
  let paused = false;
  const pausedMarkets = new Set<string>();
  const pausedFeeds = new Set<string>();
  const sunsetMarkets = new Set<string>();
  const blockedCoins = new Set<string>();
  const closedFeeds = new Set<string>();
  let guardian: Address | null = null;
  let minMint: bigint | null = null;
  let proofFee: bigint | null = null;
  const quotes = new Map<string, boolean>();
  const pins = new Map<string, string>();
  const quotePins = new Map<string, string>();
  const versionOf = (target: string) => Number(BigInt(target));
  const marketOf = (target: string) => `0x${target.slice(-40)}`.toLowerCase();
  for (const r of rows) {
    const a = JSON.parse(r.args) as Record<string, string | number | boolean>;
    switch (r.event) {
      case "VersionAdded":
        versions.set(Number(a.version), {
          version: Number(a.version),
          factory: String(a.factory).toLowerCase() as Address,
          marketImpl: String(a.marketImpl).toLowerCase() as Address,
          sideImpl: String(a.sideImpl).toLowerCase() as Address,
          sunset: false,
          paused: false,
          addedBlock: r.block_number,
        });
        break;
      case "VersionSunset": {
        const v = versions.get(Number(a.version));
        if (v) v.sunset = true;
        break;
      }
      case "MarketSunset":
        sunsetMarkets.add(String(a.market).toLowerCase());
        break;
      case "Paused":
      case "Unpaused": {
        const on = r.event === "Paused";
        const scope = Number(a.scope);
        const target = String(a.target);
        if (scope === 0) paused = on;
        else if (scope === 1) {
          const v = versions.get(versionOf(target));
          if (v) v.paused = on;
        } else if (scope === 3) {
          // Scope.Feed (the memecoins plan, M1): the target is a feed id
          if (on) pausedFeeds.add(target.toLowerCase());
          else pausedFeeds.delete(target.toLowerCase());
        } else if (on) pausedMarkets.add(marketOf(target));
        else pausedMarkets.delete(marketOf(target));
        break;
      }
      case "GuardianSet":
        guardian = String(a.guardian).toLowerCase() as Address;
        break;
      case "CoinBlocked":
        blockedCoins.add(String(a.token).toLowerCase());
        break;
      case "MinMintSet":
        minMint = BigInt(a.minMint!);
        break;
      case "FeedSet": {
        const id = String(a.feedId).toLowerCase();
        if (a.listable === true || String(a.listable) === "true") closedFeeds.delete(id);
        else closedFeeds.add(id);
        break;
      }
      case "ProofFeeSet":
        proofFee = BigInt(a.proofFee!);
        break;
      case "QuoteSet":
        quotes.set(String(a.token).toLowerCase(), a.listable === true || String(a.listable) === "true");
        break;
      case "PoolPinned":
        pins.set(String(a.coin).toLowerCase(), String(a.pool).toLowerCase());
        break;
      case "QuotePoolPinned":
        quotePins.set(`${String(a.coin).toLowerCase()}:${String(a.quote).toLowerCase()}`, String(a.pool).toLowerCase());
        break;
    }
  }
  return {
    versions: [...versions.values()].sort((x, y) => x.version - y.version),
    paused,
    pausedMarkets,
    pausedFeeds,
    sunsetMarkets,
    guardian,
    blockedCoins,
    closedFeeds,
    minMint,
    proofFee,
    quotes,
    pins,
    quotePins,
  };
}

/** Markets per version. */
/**
 * Every Pool market's Uniswap V3 pool, from its first listing block: what the box hands UniswapV3Plugin's `discover`,
 * so each pool's Swap, Mint and Burn events are indexed (its volume, candles and depth).
 */
export function sagittaPoolSources(db: Database): { address: Address; startBlock: number }[] {
  return db
    .query<{ source: string; first: number }, []>("SELECT source, MIN(created_block) AS first FROM market WHERE kind = 0 AND source IS NOT NULL GROUP BY source ORDER BY first")
    .all()
    .map((r) => ({ address: r.source as Address, startBlock: r.first }));
}

export function marketsPerVersion(db: Database): Map<number, number> {
  return new Map(db.query<{ version: number; n: number }, []>("SELECT version, COUNT(*) AS n FROM market WHERE version IS NOT NULL GROUP BY version").all().map((r) => [r.version, r.n]));
}

/** The newest block every Sagitta source has indexed, and its time when the store still holds its hash (winners' `at`). */
export function foldedAt(db: Database): { block: number | null; ts: number | null } {
  const block = db.query<{ b: number | null }, []>("SELECT MIN(block) AS b FROM cursor WHERE source LIKE 'sagitta%'").get()?.b ?? null;
  if (block === null) return { block, ts: null };
  const ts = db.query<{ t: number | null }, [number]>("SELECT timestamp AS t FROM block WHERE number <= ? ORDER BY number DESC LIMIT 1").get(block)?.t ?? null;
  return { block, ts };
}

// ───────────── V4 (C3) ─────────────

export type V4Pool = {
  readonly oracle: Address;
  readonly poolId: Hex;
  readonly currency0: Address;
  readonly currency1: Address;
  readonly fee: number;
  readonly tickSpacing: number;
  readonly hooks: Address;
};

/** A V4 market's pool, by its oracle (V4StateRoots.PoolOracleDeployed, or the oracle's key() read in a refresh). */
export function v4Pool(db: Database, oracle: Address): V4Pool | null {
  const r = db.query<Record<string, string | number>, [string]>("SELECT * FROM v4_pool WHERE oracle = ?").get(oracle.toLowerCase());
  return r
    ? {
        oracle: String(r.oracle) as Address,
        poolId: String(r.pool_id) as Hex,
        currency0: String(r.currency0) as Address,
        currency1: String(r.currency1) as Address,
        fee: Number(r.fee),
        tickSpacing: Number(r.tick_spacing),
        hooks: String(r.hooks) as Address,
      }
    : null;
}

export type V4ReadingRow = {
  readonly oracle: Address;
  readonly tau: number;
  readonly tick: number;
  readonly sqrtPriceX96: bigint;
  readonly poster: Address;
  readonly blockNumber: number;
  readonly ts: number;
  readonly txHash: Hex;
};

const v4ReadingOf = (r: Record<string, string | number>): V4ReadingRow => ({
  oracle: String(r.oracle) as Address,
  tau: Number(r.tau),
  tick: Number(r.tick),
  sqrtPriceX96: BigInt(r.sqrt_price_x96!),
  poster: String(r.poster) as Address,
  blockNumber: Number(r.block_number),
  ts: Number(r.ts),
  txHash: String(r.tx_hash) as Hex,
});

/** An oracle's proven readings, newest first: those at or after `sinceTau`, at most `limit` (default 100, max 2,000). */
export function v4Readings(db: Database, oracle: Address, o: { sinceTau?: number; limit?: number } = {}): V4ReadingRow[] {
  return db
    .query<Record<string, string | number>, [string, number, number]>("SELECT * FROM v4_reading WHERE oracle = ? AND tau >= ? ORDER BY tau DESC LIMIT ?")
    .all(oracle.toLowerCase(), o.sinceTau ?? 0, bounded(o.limit, 100, 2_000))
    .map(v4ReadingOf);
}

/** The readings of `oracle` at the given seconds that are stored (the rest are not proven, as far as the store knows). */
export function v4ReadingsAt(db: Database, oracle: Address, taus: readonly number[]): Map<number, V4ReadingRow> {
  const out = new Map<number, V4ReadingRow>();
  if (taus.length === 0) return out;
  const list = [...new Set(taus)].slice(0, 500);
  for (const r of db
    .query<Record<string, string | number>, (string | number)[]>(`SELECT * FROM v4_reading WHERE oracle = ? AND tau IN (${list.map(() => "?").join(", ")})`)
    .all(oracle.toLowerCase(), ...list)) {
    const x = v4ReadingOf(r);
    out.set(x.tau, x);
  }
  return out;
}

export type ProofDueRow = {
  readonly market: Address;
  readonly oracle: Address;
  readonly tau: number;
  readonly kind: "ticket" | "retire" | "relatch";
  readonly ticket: bigint | null;
  /** The ticket's value at commit (a mint's gross, a redeem's shares at NAV), wei; 0 for a barrier. */
  readonly value: bigint;
  /** A reading of (oracle, tau) is stored. */
  readonly posted: boolean;
  /** Who posted it, when posted. */
  readonly poster: Address | null;
};

/**
 * The targets V4 markets wait on with seconds at or after `sinceTau` (every one by default), oldest first: each with
 * whether its reading is stored. At most `limit` (default 500, max 5,000).
 */
export function proofsDue(db: Database, o: { sinceTau?: number; market?: Address; limit?: number } = {}): ProofDueRow[] {
  const where = ["d.tau >= ?"];
  const args: (string | number)[] = [o.sinceTau ?? 0];
  if (o.market) {
    where.push("d.market = ?");
    args.push(o.market.toLowerCase());
  }
  args.push(bounded(o.limit, 500, 5_000));
  return db
    .query<Record<string, string | number | null>, (string | number)[]>(
      `SELECT d.market, d.oracle, d.tau, d.kind, d.ticket, d.value, r.poster FROM proof_due d
       LEFT JOIN v4_reading r ON r.oracle = d.oracle AND r.tau = d.tau
       WHERE ${where.join(" AND ")} ORDER BY d.tau, d.block_number, d.log_index LIMIT ?`,
    )
    .all(...args)
    .map((r) => ({
      market: String(r.market) as Address,
      oracle: String(r.oracle) as Address,
      tau: Number(r.tau),
      kind: r.kind as ProofDueRow["kind"],
      ticket: r.ticket === null || r.ticket === undefined ? null : BigInt(r.ticket),
      value: BigInt(String(r.value)),
      posted: r.poster !== null,
      poster: (r.poster as Address | null) ?? null,
    }));
}

/** A market's newest target of one kind (by tau) at or after `sinceTau`, posted or not; null when none. */
export function newestProofDue(db: Database, market: Address, kind: ProofDueRow["kind"], sinceTau = 0): ProofDueRow | null {
  const r = db
    .query<Record<string, string | number | null>, [string, string, number]>(
      `SELECT d.market, d.oracle, d.tau, d.kind, d.ticket, d.value, r.poster FROM proof_due d
       LEFT JOIN v4_reading r ON r.oracle = d.oracle AND r.tau = d.tau
       WHERE d.market = ? AND d.kind = ? AND d.tau >= ? ORDER BY d.tau DESC, d.block_number DESC, d.log_index DESC LIMIT 1`,
    )
    .get(market.toLowerCase(), kind, sinceTau);
  if (!r) return null;
  return {
    market: String(r.market) as Address,
    oracle: String(r.oracle) as Address,
    tau: Number(r.tau),
    kind: r.kind as ProofDueRow["kind"],
    ticket: r.ticket === null || r.ticket === undefined ? null : BigInt(r.ticket),
    value: BigInt(String(r.value)),
    posted: r.poster !== null,
    poster: (r.poster as Address | null) ?? null,
  };
}

export type ProverEarning = {
  readonly market: Address;
  readonly tau: number;
  readonly poster: Address;
  readonly tickets: number;
  readonly amount: bigint;
  readonly fromBurn: bigint;
  readonly credited: boolean;
  readonly blockNumber: number;
  readonly ts: number;
  readonly txHash: Hex;
};

/** What readings paid their posters (ProofFeesPaid), newest first, by poster and market; at most `limit` (max 2,000). */
export function proverEarnings(db: Database, o: { poster?: Address; market?: Address; since?: number; limit?: number } = {}): ProverEarning[] {
  const where = ["ts >= ?"];
  const args: (string | number)[] = [o.since ?? 0];
  if (o.poster) {
    where.push("poster = ?");
    args.push(o.poster.toLowerCase());
  }
  if (o.market) {
    where.push("market = ?");
    args.push(o.market.toLowerCase());
  }
  args.push(bounded(o.limit, 200, 2_000));
  return db
    .query<Record<string, string | number>, (string | number)[]>(`SELECT * FROM prover_earnings WHERE ${where.join(" AND ")} ORDER BY block_number DESC, log_index DESC LIMIT ?`)
    .all(...args)
    .map((r) => ({
      market: String(r.market) as Address,
      tau: Number(r.tau),
      poster: String(r.poster) as Address,
      tickets: Number(r.tickets),
      amount: BigInt(r.amount!),
      fromBurn: BigInt(r.from_burn!),
      credited: Number(r.credited) === 1,
      blockNumber: Number(r.block_number),
      ts: Number(r.ts),
      txHash: String(r.tx_hash) as Hex,
    }));
}

export type ForfeitRow = {
  readonly market: Address;
  readonly ticket: bigint;
  readonly kind: 0 | 1;
  readonly side: 0 | 1;
  readonly owner: Address;
  readonly refundTo: Address;
  readonly ethToBurn: bigint;
  readonly sharesForfeited: bigint;
  readonly proofFee: bigint;
  readonly mode: "lost" | "forced_lost" | null;
  readonly blockNumber: number;
  readonly ts: number;
  readonly txHash: Hex;
};

/** Forfeits (Forfeited), newest first, by market and by account (owner or refundTo); at most `limit` (max 2,000). */
export function forfeits(db: Database, o: { market?: Address; account?: Address; since?: number; limit?: number } = {}): ForfeitRow[] {
  const where = ["ts >= ?"];
  const args: (string | number)[] = [o.since ?? 0];
  if (o.market) {
    where.push("market = ?");
    args.push(o.market.toLowerCase());
  }
  if (o.account) {
    where.push("(owner = ? OR refund_to = ?)");
    args.push(o.account.toLowerCase(), o.account.toLowerCase());
  }
  args.push(bounded(o.limit, 200, 2_000));
  return db
    .query<Record<string, string | number | null>, (string | number)[]>(`SELECT * FROM forfeit WHERE ${where.join(" AND ")} ORDER BY block_number DESC, log_index DESC LIMIT ?`)
    .all(...args)
    .map((r) => ({
      market: String(r.market) as Address,
      ticket: BigInt(r.ticket!),
      kind: Number(r.kind) === 1 ? 1 : 0,
      side: Number(r.side) === 1 ? 1 : 0,
      owner: String(r.owner) as Address,
      refundTo: String(r.refund_to) as Address,
      ethToBurn: BigInt(String(r.eth_to_burn)),
      sharesForfeited: BigInt(String(r.shares_forfeited)),
      proofFee: BigInt(String(r.proof_fee)),
      mode: (r.mode as ForfeitRow["mode"]) ?? null,
      blockNumber: Number(r.block_number),
      ts: Number(r.ts),
      txHash: String(r.tx_hash) as Hex,
    }));
}

export type BurnVaultState = {
  readonly token: Address | null;
  readonly priceSource: Address | null;
  readonly burner: Address | null;
  readonly maxSpend: bigint | null;
  /** The newest buyAndBurn's block time (BoughtAndBurned), 0 before the first: BurnVault.lastBurnAt. */
  readonly lastBurnAt: number;
  /** ETH deposited (every Deposited) and spent (every BoughtAndBurned), wei, and tokens burned. */
  readonly deposited: bigint;
  readonly spent: bigint;
  readonly burned: bigint;
  /** Grid fees credited (every GridFeeCredited) and claimed (every Claimed), wei; totalOwed = credited − claimed. */
  readonly gridCredited: bigint;
  readonly gridClaimed: bigint;
  readonly totalOwed: bigint;
  /** The ETH the vault holds by its events: deposited − spent − claimed. */
  readonly balance: bigint;
};

/** The BurnVault as its events leave it: the timelock's settings, the newest burn, and the running totals. */
export function burnVaultState(db: Database): BurnVaultState {
  let token: Address | null = null;
  let priceSource: Address | null = null;
  let burner: Address | null = null;
  let maxSpend: bigint | null = null;
  for (const r of db.query<{ event: string; args: string }, []>("SELECT event, args FROM vault_log ORDER BY block_number, log_index").all()) {
    const a = JSON.parse(r.args) as Record<string, string>;
    if (r.event === "TokenSet") token = String(a.token).toLowerCase() as Address;
    else if (r.event === "PriceSourceSet") priceSource = String(a.source).toLowerCase() as Address;
    else if (r.event === "BurnerSet") burner = String(a.burner).toLowerCase() as Address;
    else if (r.event === "MaxSpendSet") maxSpend = BigInt(a.maxSpend!);
  }
  const t = db
    .query<{ kind: string; eth: string; burned: string | null; ts: number }, []>("SELECT kind, eth, burned, ts FROM burn WHERE kind IN ('deposit', 'burn') ORDER BY block_number, log_index")
    .all();
  let deposited = 0n;
  let spent = 0n;
  let burned = 0n;
  let lastBurnAt = 0;
  for (const r of t) {
    if (r.kind === "deposit") deposited += BigInt(r.eth);
    else {
      spent += BigInt(r.eth);
      burned += BigInt(r.burned ?? "0");
      lastBurnAt = r.ts;
    }
  }
  let gridCredited = 0n;
  let gridClaimed = 0n;
  for (const r of db.query<{ kind: string; amount: string }, []>("SELECT kind, amount FROM grid_fee").all()) {
    if (r.kind === "credit") gridCredited += BigInt(r.amount);
    else gridClaimed += BigInt(r.amount);
  }
  const held = deposited - spent - gridClaimed;
  return { token, priceSource, burner, maxSpend, lastBurnAt, deposited, spent, burned, gridCredited, gridClaimed, totalOwed: gridCredited - gridClaimed, balance: held > 0n ? held : 0n };
}

/** One account's grid fees by the BurnVault's events: credited, claimed, and owed (BurnVault.owed). */
export function gridFeesOf(db: Database, account: Address): { credited: bigint; claimed: bigint; owed: bigint; credits: number } {
  let credited = 0n;
  let claimed = 0n;
  let credits = 0;
  for (const r of db.query<{ kind: string; amount: string }, [string]>("SELECT kind, amount FROM grid_fee WHERE account = ?").all(account.toLowerCase())) {
    if (r.kind === "credit") {
      credited += BigInt(r.amount);
      credits++;
    } else claimed += BigInt(r.amount);
  }
  return { credited, claimed, owed: credited - claimed, credits };
}

// ---------- Elysium: the readings ledger ----------

/** A relayed feed the SignerSet deployed: the Solana account it relays (its 32-byte source), decimals, description. */
export type RelayedFeedRow = {
  readonly feed: Address;
  readonly source: Hex;
  readonly decimals: number;
  readonly description: string;
  readonly blockNumber: number;
  readonly ts: number;
  readonly txHash: Hex;
};

/** One round posted to a relayed feed, as signed and as it landed. */
export type RelayedRoundRow = {
  readonly feed: Address;
  /** Its number on the feed (1, 2, …); the proxy's round id is (1 << 64) | round. */
  readonly round: number;
  readonly answer: bigint;
  readonly observedAt: number;
  /** A Jupiter blockId (a stock reading) or a copied Chainlink round's id. */
  readonly ref: bigint;
  readonly flags: number;
  readonly poster: Address;
  /** The price signers whose signatures the post carried; null while not recovered, or when they cannot be. */
  readonly signers: readonly Address[] | null;
  readonly blockNumber: number;
  readonly logIndex: number;
  /** The block time it landed at. */
  readonly ts: number;
  readonly txHash: Hex;
};

type FeedSql = { feed: string; source: string; decimals: number; description: string; block_number: number; ts: number; tx_hash: string };
const feedRow = (r: FeedSql): RelayedFeedRow => ({ feed: r.feed as Address, source: r.source as Hex, decimals: r.decimals, description: r.description, blockNumber: r.block_number, ts: r.ts, txHash: r.tx_hash as Hex });

/** The relayed feed at `feed`, as the SignerSet's FeedDeployed named it, or null. */
export function relayedFeed(db: Database, feed: Address): RelayedFeedRow | null {
  const r = db.query<FeedSql, [string]>("SELECT * FROM relayed_feed WHERE feed = ?").get(feed.toLowerCase());
  return r ? feedRow(r) : null;
}

/** Every relayed feed the SignerSet deployed, in deployment order. */
export function relayedFeeds(db: Database): RelayedFeedRow[] {
  return db.query<FeedSql, []>("SELECT * FROM relayed_feed ORDER BY block_number, log_index").all().map(feedRow);
}

type RoundSql = {
  feed: string;
  round: number;
  answer: string;
  observed_at: number;
  ref: string;
  flags: number;
  poster: string;
  block_number: number;
  log_index: number;
  ts: number;
  tx_hash: string;
  signers: string | null;
};
const roundRow = (r: RoundSql): RelayedRoundRow => ({
  feed: r.feed as Address,
  round: r.round,
  answer: BigInt(r.answer),
  observedAt: r.observed_at,
  ref: BigInt(r.ref),
  flags: r.flags,
  poster: r.poster as Address,
  signers: r.signers === null ? null : (JSON.parse(r.signers) as Address[]),
  blockNumber: r.block_number,
  logIndex: r.log_index,
  ts: r.ts,
  txHash: r.tx_hash as Hex,
});

/** A feed's rounds, newest first: `n` of them (1 to 500, default 100), numbered below `before` when it is set (paging). */
export function relayedRounds(db: Database, feed: Address, o: { n?: number; before?: number } = {}): RelayedRoundRow[] {
  return db
    .query<RoundSql, [string, number, number]>("SELECT * FROM relayed_round WHERE feed = ? AND round < ? ORDER BY round DESC LIMIT ?")
    .all(feed.toLowerCase(), o.before ?? Number.MAX_SAFE_INTEGER, bounded(o.n, 100, 500))
    .map(roundRow);
}

/** A feed's newest round as indexed, or null before its first. */
export function newestRelayedRound(db: Database, feed: Address): RelayedRoundRow | null {
  const r = db.query<RoundSql, [string]>("SELECT * FROM relayed_round WHERE feed = ? ORDER BY round DESC LIMIT 1").get(feed.toLowerCase());
  return r ? roundRow(r) : null;
}

/** A memecoin's pool feed, as the Registry's PoolFeedListed named it: its origin and pool words exactly as the event gave them. */
export type PoolFeedRow = {
  readonly feed: Address;
  readonly feedId: Hex;
  /** keccak256 of the origin's CAIP-2 id (@sagitta/config/origins originOfId reads it). */
  readonly origin: Hex;
  /** A PumpSwap pool account's 32 bytes, or a Robinhood Chain v4 PoolId. */
  readonly pool: Hex;
  readonly blockNumber: number;
  readonly ts: number;
  readonly txHash: Hex;
};

type PoolFeedSql = { feed: string; feed_id: string; origin: string; pool: string; block_number: number; ts: number; tx_hash: string };
const poolFeedRow = (r: PoolFeedSql): PoolFeedRow => ({
  feed: r.feed as Address,
  feedId: r.feed_id as Hex,
  origin: r.origin as Hex,
  pool: r.pool as Hex,
  blockNumber: r.block_number,
  ts: r.ts,
  txHash: r.tx_hash as Hex,
});

/** Every pool feed the Registry listed, in listing order. */
export function poolFeeds(db: Database): PoolFeedRow[] {
  return db.query<PoolFeedSql, []>("SELECT * FROM pool_feed ORDER BY block_number, log_index").all().map(poolFeedRow);
}

/** The pool feed at `feed`, as PoolFeedListed named it, or null for a feed the Registry did not list as one. */
export function poolFeedOf(db: Database, feed: Address): PoolFeedRow | null {
  const r = db.query<PoolFeedSql, [string]>("SELECT * FROM pool_feed WHERE feed = ?").get(feed.toLowerCase());
  return r ? poolFeedRow(r) : null;
}

/** The SQL of firstRoundFrom, for its query-plan test. */
export const FIRST_ROUND_FROM_SQL = "SELECT * FROM relayed_round WHERE feed = ? AND observed_at >= ? AND (flags & 1) = 0 ORDER BY observed_at LIMIT 1";

/**
 * The feed's first round observed at or after `t` (unix seconds) that carries no CLOSURE: what a threshold waits for.
 * A feed's rounds are observed in round order (RelayedFeed.post refuses an observation not newer than the last), so the
 * first by observation time is the first by round, and ordering by it walks the (feed, observed_at) index from `t`
 * instead of the feed's every round.
 */
export function firstRoundFrom(db: Database, feed: Address, t: number): RelayedRoundRow | null {
  const r = db.query<RoundSql, [string, number]>(FIRST_ROUND_FROM_SQL).get(feed.toLowerCase(), t);
  return r ? roundRow(r) : null;
}
