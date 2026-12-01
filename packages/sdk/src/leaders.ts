// Leaderboards, prize races, referral boards, activity and holder boards. Pure and platform-free.

import type { Side } from "./names";
import type { Position, PositionEvent, Realized } from "./pnl";

const DAY = 86_400;

const desc = (a: bigint, b: bigint) => (b > a ? 1 : b < a ? -1 : 0);

function lowerSet(xs: Iterable<string> | undefined): Set<string> {
  return new Set([...(xs ?? [])].map((x) => x.toLowerCase()));
}

// ---------------------------------------------------------------------------------------------------------------
// Net P&L boards and prize races (winners.ts)
// ---------------------------------------------------------------------------------------------------------------

/**
 * One signed HYPE result. `redeem`: a redeem ticket's realized result. `referral`: a referral fee, which counts toward
 * net P&L but is not a trade. `sale`: a transfer that carried a price. Boards and races count redeems and referral
 * fees only, because a sale's price is whatever its two parties set: one owner could pay itself a prize.
 */
export interface GainRow {
  id: string;
  ts: number;
  wallet: string;
  gain: bigint;
  kind: Realized["kind"] | "referral";
}

/** One mint that paid its referrer. */
export interface ReferralHit {
  id: string;
  ts: number;
  referrer: string;
  /** The ticket's recipient, the referred wallet. */
  funder: string;
  /** The referred mint's filled gross. */
  eth: bigint;
  /** The referrer's share of its fee, owed in HYPE. */
  fee: bigint;
}

/** Board rows from realized records. Sales keep their kind, and boards skip them. */
export function tradeRows(realized: Iterable<Realized>): GainRow[] {
  return [...realized].map((r) => ({ id: r.id, ts: r.ts, wallet: r.account, gain: r.gain, kind: r.kind }));
}

/** Board rows from referral fees, leaving out `exclude` (the house's own referrer, bots). */
export function referralRows(hits: Iterable<ReferralHit>, exclude?: Iterable<string>): GainRow[] {
  const skip = lowerSet(exclude);
  return [...hits]
    .filter((h) => !skip.has(h.referrer.toLowerCase()))
    .map((h) => ({ id: h.id, ts: h.ts, wallet: h.referrer, gain: h.fee, kind: "referral" as const }));
}

/** One wallet on a board. */
export interface BoardRow {
  wallet: string;
  net: bigint;
  won: bigint;
  /** Losses, as a positive amount. */
  lost: bigint;
  /** Referral fees, inside `net`. */
  ref: bigint;
  /** Redeems counted. */
  trades: number;
  best: bigint;
  /** The id of the best trade, "" when no trade won. */
  bestId: string;
  /** The earliest and latest result counted, trades and referral fees alike. */
  first: number;
  last: number;
}

/**
 * Net P&L per wallet over [start, end), best first, from redeems and referral fees only: a sale never counts.
 * Ties go to whoever got there first (the earlier last result); `first` does not depend on the order of the rows.
 */
export function board(rows: Iterable<GainRow>, start: number, end: number): BoardRow[] {
  const by = new Map<string, BoardRow>();
  for (const r of rows) {
    if ((r.kind !== "redeem" && r.kind !== "referral") || r.ts < start || r.ts >= end) continue;
    const wallet = r.wallet.toLowerCase();
    const b = by.get(wallet) ?? { wallet, net: 0n, won: 0n, lost: 0n, ref: 0n, trades: 0, best: 0n, bestId: "", first: r.ts, last: r.ts };
    by.set(wallet, b);
    b.net += r.gain;
    if (r.kind === "referral") {
      b.ref += r.gain;
      b.first = Math.min(b.first, r.ts);
      b.last = Math.max(b.last, r.ts);
      continue;
    }
    if (r.gain > 0n) b.won += r.gain;
    else b.lost -= r.gain;
    b.trades++;
    if (r.gain > b.best) {
      b.best = r.gain;
      b.bestId = r.id;
    }
    b.first = Math.min(b.first, r.ts);
    b.last = Math.max(b.last, r.ts);
  }
  return [...by.values()].sort((x, y) => desc(x.net, y.net) || x.last - y.last);
}

/** The board windows: 24h, 7d, 30d and all time. */
export const WINDOWS = { "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY, all: Infinity } as const;
export type BoardWindow = keyof typeof WINDOWS;

function perWindow<T>(f: (start: number) => T): Record<BoardWindow, T> {
  return Object.fromEntries(Object.entries(WINDOWS).map(([k, s]) => [k, f(-s)])) as Record<BoardWindow, T>;
}

/** The top `limit` of each window's board, ending now. Like `board`, it counts redeems and referral fees only. */
export function boards(rows: Iterable<GainRow>, now: number, limit = 50): Record<BoardWindow, BoardRow[]> {
  const all = [...rows];
  return perWindow((back) => board(all, now + back, now + 1).slice(0, limit));
}

/** A prize round: net P&L over [start, end), 24 h unless `start` says otherwise. Prizes are wei, first place first. */
export interface RaceRound {
  start?: number;
  end: number;
  prizes: readonly bigint[];
}

export interface RaceView {
  start: number;
  end: number;
  prizes: bigint[];
  prize: bigint;
  /** The round is over and the data covers its end. */
  final: boolean;
  leaders: BoardRow[];
}

export interface Race {
  /** The next round to end. */
  live: RaceView | null;
  /** The latest round that ended. */
  last: RaceView | null;
  /** The trailing 24 h board, between rounds. */
  rolling: BoardRow[] | null;
}

/** What a race ranks, for the API's `rule` field. */
export const RACE_RULE =
  "each wallet's closed HYPE P&L during the round: UP and DOWN cash-outs (gains less losses) plus referral fees; any address on chain may place, except the keeper; on a tie the earlier finisher places higher";

/**
 * The prize race (winners.ts `race`): the round still running, the last one finished, and between rounds a rolling
 * 24 h board. `scannedTo` is how far the data reaches (unix seconds), so a round is final only once it is covered.
 * As RACE_RULE says, only redeems and referral fees count.
 */
export function race(rows: Iterable<GainRow>, rounds: readonly RaceRound[], now: number, scannedTo: number, limit = 50): Race {
  const all = [...rows];
  const sorted = [...rounds].sort((a, b) => a.end - b.end);
  const live = sorted.find((r) => now < r.end);
  const done = [...sorted].reverse().find((r) => now >= r.end);
  const view = (r: RaceRound): RaceView => {
    const start = r.start ?? r.end - DAY;
    return {
      start,
      end: r.end,
      prizes: [...r.prizes],
      prize: r.prizes.reduce((a, b) => a + b, 0n),
      final: now >= r.end && scannedTo >= r.end,
      leaders: board(all, start, r.end).slice(0, limit),
    };
  };
  return {
    live: live ? view(live) : null,
    last: done ? view(done) : null,
    rolling: live ? null : board(all, now - DAY, now + 1).slice(0, limit),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Referral boards (winners.ts `refBoard`)
// ---------------------------------------------------------------------------------------------------------------

export interface RefRow {
  wallet: string;
  /** Fees earned. */
  earned: bigint;
  /** HYPE the referred mints filled. */
  referred: bigint;
  deposits: number;
  /** Distinct referred wallets. */
  wallets: number;
  last: number;
}

/** Referral earnings per referrer since `start`, most earned first (then most referred). */
export function refBoard(
  hits: Iterable<ReferralHit>,
  start: number,
  opts: { limit?: number; exclude?: Iterable<string> } = {},
): RefRow[] {
  const skip = lowerSet(opts.exclude);
  const by = new Map<string, { row: RefRow; funders: Set<string> }>();
  for (const h of hits) {
    const wallet = h.referrer.toLowerCase();
    if (h.ts < start || skip.has(wallet)) continue;
    const b = by.get(wallet) ?? { row: { wallet, earned: 0n, referred: 0n, deposits: 0, wallets: 0, last: h.ts }, funders: new Set<string>() };
    by.set(wallet, b);
    b.row.earned += h.fee;
    b.row.referred += h.eth;
    b.row.deposits++;
    b.funders.add(h.funder.toLowerCase());
    b.row.last = Math.max(b.row.last, h.ts);
  }
  return [...by.values()]
    .map(({ row, funders }) => ({ ...row, wallets: funders.size }))
    .sort((x, y) => desc(x.earned, y.earned) || desc(x.referred, y.referred))
    .slice(0, opts.limit ?? 50);
}

/** Each window's referral board, ending now. */
export function refBoards(
  hits: Iterable<ReferralHit>,
  now: number,
  opts: { limit?: number; exclude?: Iterable<string> } = {},
): Record<BoardWindow, RefRow[]> {
  const all = [...hits];
  return perWindow((back) => refBoard(all, now + back, opts));
}

// ---------------------------------------------------------------------------------------------------------------
// Activity (feed.ts `activeWallets`, `marketStats`)
// ---------------------------------------------------------------------------------------------------------------

function trades(events: Iterable<PositionEvent>, since: number, skip: Set<string>) {
  const out: { account: string; market: string; side: Side; eth: bigint; mint: boolean; ts: number }[] = [];
  for (const e of events) {
    if (e.kind === "transfer" || e.ts < since) continue;
    const account = e.account.toLowerCase();
    if (skip.has(account)) continue;
    out.push({ account, market: e.market.toLowerCase(), side: e.side, eth: e.eth, mint: e.kind === "mint", ts: e.ts });
  }
  return out;
}

/** One wallet's trading in a window, closed positions included. */
export interface ActiveRow {
  wallet: string;
  /** HYPE minted with. */
  in: bigint;
  /** HYPE redeemed for. */
  out: bigint;
  /** out − in. */
  net: bigint;
  trades: number;
  markets: number;
  last: number;
  /** The side it moved the most HYPE through. */
  top: { market: string; side: Side; eth: bigint } | null;
}

/** Who traded since `since`, by HYPE moved (in + out), then by trade count. Mints and redeems only. */
export function activeWallets(
  events: Iterable<PositionEvent>,
  since: number,
  opts: { limit?: number; exclude?: Iterable<string> } = {},
): ActiveRow[] {
  type Acc = { in: bigint; out: bigint; trades: number; markets: Set<string>; last: number; tops: Map<string, { market: string; side: Side; eth: bigint }> };
  const by = new Map<string, Acc>();
  for (const t of trades(events, since, lowerSet(opts.exclude))) {
    const a = by.get(t.account) ?? { in: 0n, out: 0n, trades: 0, markets: new Set<string>(), last: 0, tops: new Map() };
    by.set(t.account, a);
    if (t.mint) a.in += t.eth;
    else a.out += t.eth;
    a.trades++;
    a.markets.add(t.market);
    a.last = Math.max(a.last, t.ts);
    const k = `${t.market}:${t.side}`;
    const top = a.tops.get(k) ?? { market: t.market, side: t.side, eth: 0n };
    top.eth += t.eth;
    a.tops.set(k, top);
  }
  const rows = [...by].map(([wallet, a]): ActiveRow => {
    const top = [...a.tops.values()].sort((x, y) => desc(x.eth, y.eth))[0] ?? null;
    return { wallet, in: a.in, out: a.out, net: a.out - a.in, trades: a.trades, markets: a.markets.size, last: a.last, top };
  });
  return rows.sort((x, y) => desc(x.in + x.out, y.in + y.out) || y.trades - x.trades).slice(0, opts.limit ?? 20);
}

/** One market's trading in a window. */
export interface MarketStat {
  market: string;
  /** HYPE minted plus HYPE redeemed. */
  vol: bigint;
  trades: number;
  traders: number;
  last: number | null;
}

/**
 * Per-market volume, trades and traders since `since`, by volume. `markets` adds rows for markets with no trades.
 */
export function marketStats(
  events: Iterable<PositionEvent>,
  since: number,
  opts: { markets?: Iterable<string>; exclude?: Iterable<string> } = {},
): MarketStat[] {
  const by = new Map<string, { stat: MarketStat; who: Set<string> }>();
  const row = (market: string) => {
    const r = by.get(market) ?? { stat: { market, vol: 0n, trades: 0, traders: 0, last: null }, who: new Set<string>() };
    by.set(market, r);
    return r;
  };
  for (const m of opts.markets ?? []) row(m.toLowerCase());
  for (const t of trades(events, since, lowerSet(opts.exclude))) {
    const r = row(t.market);
    r.stat.vol += t.eth;
    r.stat.trades++;
    r.who.add(t.account);
    r.stat.last = Math.max(r.stat.last ?? 0, t.ts);
  }
  return [...by.values()]
    .map(({ stat, who }) => ({ ...stat, traders: who.size }))
    .sort((x, y) => desc(x.vol, y.vol) || y.trades - x.trades || (x.market < y.market ? -1 : x.market > y.market ? 1 : 0));
}

// ---------------------------------------------------------------------------------------------------------------
// Holders (feed.ts `marketLeaders`, `globalLeaders`)
// ---------------------------------------------------------------------------------------------------------------

/** One holder of one side. */
export interface Holder {
  wallet: string;
  shares: bigint;
  /** What the shares redeem for (the `value` callback), 0 without one. */
  value: bigint;
  /** Fraction of the side's supply. */
  share: number;
}

/**
 * The largest holders of one side, by shares. `supply` defaults to the shares the positions hold; `value` prices a
 * holding (for example `(s) => exitValue(pots, params, side, s)`).
 */
export function holders(
  positions: Iterable<Position>,
  market: string,
  side: Side,
  opts: { supply?: bigint; value?: (shares: bigint) => bigint; limit?: number; exclude?: Iterable<string> } = {},
): Holder[] {
  const m = market.toLowerCase();
  const skip = lowerSet(opts.exclude);
  const held = [...positions].filter((p) => p.market === m && p.side === side && p.shares > 0n && !skip.has(p.account));
  const supply = opts.supply ?? held.reduce((s, p) => s + p.shares, 0n);
  return held
    .sort((x, y) => desc(x.shares, y.shares))
    .slice(0, opts.limit ?? 10)
    .map((p) => ({
      wallet: p.account,
      shares: p.shares,
      value: opts.value?.(p.shares) ?? 0n,
      share: supply > 0n ? Number(p.shares) / Number(supply) : 0,
    }));
}

/** One wallet across every market. */
export interface WalletRow {
  wallet: string;
  value: bigint;
  positions: number;
  biggest: { market: string; side: Side; value: bigint } | null;
}

/** Wallets by what their open positions are worth (`value` prices each), largest first. */
export function walletBoard(
  positions: Iterable<Position>,
  value: (p: Position) => bigint,
  opts: { limit?: number; exclude?: Iterable<string> } = {},
): WalletRow[] {
  const skip = lowerSet(opts.exclude);
  const by = new Map<string, WalletRow>();
  for (const p of positions) {
    if (p.shares <= 0n || skip.has(p.account)) continue;
    const v = value(p);
    const w = by.get(p.account) ?? { wallet: p.account, value: 0n, positions: 0, biggest: null };
    by.set(p.account, w);
    w.value += v;
    w.positions++;
    if (!w.biggest || v > w.biggest.value) w.biggest = { market: p.market, side: p.side, value: v };
  }
  return [...by.values()].sort((x, y) => desc(x.value, y.value)).slice(0, opts.limit ?? 20);
}
