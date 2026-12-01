// Average-cost positions and P&L, in wei and share base units. Pure and platform-free.
//
// The rules:
// - The basis is a running average, so round trips come out right: buy at 1, sell at 2, buy at 3, sell at 3 is +1
//   and 0, where an all-time average would show +1 and +1.
// - UP/DOWN are plain ERC-20s, so transfers count: the cost basis moves with the shares, and a transfer that
//   carries a price (`eth`) is a sale for the sender and a purchase for the receiver.
// - Shares that arrive with no basis (in kind from an excluded account) are kept apart from the costed ones. They
//   never realize a gain or a loss, and their value is left out of unrealized P&L.
// - A realized record's `holdS` counts from when the holding last opened.
// - Exact bigint wei instead of floats.

import type { Side } from "./names";

/**
 * A mint ticket executed: `account` (the ticket's recipient) received `shares` for `eth`, the filled gross it paid,
 * the 4% fee included and any fee-free refund left out.
 */
export interface MintEvent {
  kind: "mint";
  /** Unique per event, e.g. `<txHash>:<logIndex>`. A repeated id is ignored. */
  id: string;
  ts: number;
  account: string;
  market: string;
  side: Side;
  shares: bigint;
  eth: bigint;
}

/**
 * A redeem ticket executed: `account` gave up `shares` and was paid `eth`, net of the 4% fee. `account` is the wallet
 * whose shares the ticket took, normally the committer (README).
 */
export interface RedeemEvent {
  kind: "redeem";
  id: string;
  ts: number;
  account: string;
  market: string;
  side: Side;
  shares: bigint;
  eth: bigint;
}

/**
 * Side tokens moved from one wallet to another. Without `eth` the known basis moves with the shares; with `eth` it is
 * a sale at that price, and the price becomes the receiver's basis. The indexer sets `eth` only from a price it can
 * verify, never from one the two parties chose. Mints, burns and moves into or out of the market's custody are not
 * transfers here; the README's event contract lists the one custody exception.
 */
export interface TransferEvent {
  kind: "transfer";
  id: string;
  ts: number;
  from: string;
  to: string;
  market: string;
  side: Side;
  shares: bigint;
  eth?: bigint;
}

export type PositionEvent = MintEvent | RedeemEvent | TransferEvent;

/** One wallet's shares of one side of one market, at average cost. Addresses are lowercase. */
export interface Position {
  account: string;
  market: string;
  side: Side;
  /** Shares held now, `unbased` ones included. */
  shares: bigint;
  /**
   * The part of `shares` with no known basis: shares that arrived in kind from an excluded account or from the zero
   * address. They carry no cost and realize nothing, and they leave pro rata.
   */
  unbased: bigint;
  /** What the costed shares held (`shares − unbased`) cost, at the average price paid for them. */
  cost: bigint;
  /** ETH put in by mints and purchases, plus basis carried in by transfers, less basis carried out. */
  paidIn: bigint;
  /** ETH taken out by redemptions and sales, for unbased shares too. */
  paidOut: bigint;
  /** Proceeds less the basis of every share disposed of. */
  realized: bigint;
  /** When the current holding began: the last time the position went from no shares to some. */
  opened: number;
  /** First and last event (unix seconds) and the number of events. */
  first: number;
  last: number;
  n: number;
}

/** One exit that paid more or less than its shares cost. */
export interface Realized {
  id: string;
  ts: number;
  account: string;
  market: string;
  side: Side;
  /** `redeem`: a redeem ticket executed. `sale`: a transfer that carried a price. */
  kind: "redeem" | "sale";
  /** Shares disposed of with a known basis. */
  shares: bigint;
  /** Their basis. */
  cost: bigint;
  /** The part of the proceeds those shares account for. */
  out: bigint;
  /** out − cost. */
  gain: bigint;
  /** gain / cost. */
  ret: number;
  /** Seconds since the holding last opened (went from no shares to some). */
  holdS: number;
}

/** What one exit took out of a position. */
export interface Disposal {
  /** Shares that left with a known basis: the costed part of what left, never unbased shares or ones beyond the book's. */
  shares: bigint;
  /** Their basis. */
  cost: bigint;
  /** The proceeds those shares account for, or null when the basis moved on unrealized. */
  out: bigint | null;
  /** out − cost, or 0 when nothing was realized. */
  gain: bigint;
  holdS: number;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const ratio = (a: bigint, b: bigint) => Number(a) / Number(b);

/** The book's key for a position: `<market>:<side>:<account>`, lowercase. */
export function positionKey(account: string, market: string, side: Side): string {
  return `${market.toLowerCase()}:${side}:${account.toLowerCase()}`;
}

export function emptyPosition(account: string, market: string, side: Side): Position {
  return {
    account: account.toLowerCase(),
    market: market.toLowerCase(),
    side,
    shares: 0n,
    unbased: 0n,
    cost: 0n,
    paidIn: 0n,
    paidOut: 0n,
    realized: 0n,
    opened: 0,
    first: 0,
    last: 0,
    n: 0,
  };
}

/**
 * How many of `shares` of the position's shares carry a basis. Unbased shares are taken pro rata, and shares beyond
 * what is held carry none.
 */
export function costedOf(p: Position, shares: bigint): bigint {
  if (shares <= 0n || p.shares <= 0n) return 0n;
  const costed = p.shares - p.unbased;
  return shares >= p.shares ? costed : (costed * shares) / p.shares;
}

/** The average-cost basis of `shares` of the position (its costed part): all of it once `shares` reaches what is held. */
export function basisOf(p: Position, shares: bigint): bigint {
  const n = costedOf(p, shares);
  const costed = p.shares - p.unbased;
  if (n <= 0n) return 0n;
  return n >= costed ? p.cost : (p.cost * n) / costed;
}

function stamp(p: Position, ts: number): Pick<Position, "first" | "last" | "n"> {
  return { first: p.n === 0 ? ts : Math.min(p.first, ts), last: p.n === 0 ? ts : Math.max(p.last, ts), n: p.n + 1 };
}

function nonNegative(name: string, v: bigint) {
  if (v < 0n) throw new RangeError(`${name} must not be negative: ${v}`);
}

/**
 * `shares` in, `unbased` of them with no basis and the rest at `cost`: a mint's fill, a purchase, or what a transfer
 * carries in.
 */
export function addShares(p: Position, shares: bigint, cost: bigint, ts: number, unbased = 0n): Position {
  nonNegative("shares", shares);
  nonNegative("cost", cost);
  nonNegative("unbased", unbased);
  if (unbased > shares) throw new RangeError(`unbased must not exceed shares: ${unbased} > ${shares}`);
  if (cost > 0n && unbased === shares) throw new RangeError(`a cost needs costed shares to carry it: ${cost}`);
  return {
    ...p,
    ...stamp(p, ts),
    shares: p.shares + shares,
    unbased: p.unbased + unbased,
    cost: p.cost + cost,
    paidIn: p.paidIn + cost,
    opened: p.shares === 0n ? ts : p.opened,
  };
}

/**
 * Shares out at their average cost. With `proceeds` (the ETH received) the difference is realized; with null the
 * basis leaves unrealized, as a gift or a move to another wallet, and takes its share of `paidIn` along. Only the
 * costed part realizes, against its share of the proceeds: unbased shares (taken pro rata) and shares beyond what is
 * held have no known basis, so they realize nothing.
 */
export function removeShares(
  p: Position,
  shares: bigint,
  proceeds: bigint | null,
  ts: number,
): { position: Position; disposal: Disposal } {
  nonNegative("shares", shares);
  if (proceeds !== null) nonNegative("proceeds", proceeds);
  const known = shares < p.shares ? shares : p.shares;
  const costed = costedOf(p, known);
  const cost = basisOf(p, known);
  const out = proceeds === null ? null : shares === 0n ? 0n : costed === shares ? proceeds : (proceeds * costed) / shares;
  const gain = out === null ? 0n : out - cost;
  const position: Position = {
    ...p,
    ...stamp(p, ts),
    shares: p.shares - known,
    unbased: p.unbased - (known - costed),
    cost: p.cost - cost,
    paidIn: proceeds === null ? p.paidIn - cost : p.paidIn,
    paidOut: proceeds === null ? p.paidOut : p.paidOut + proceeds,
    realized: p.realized + gain,
  };
  return { position, disposal: { shares: costed, cost, out, gain, holdS: Math.max(0, ts - p.opened) } };
}

export interface BookOptions {
  /**
   * Accounts that hold side tokens without trading them: the market's custody, the keeper, and contracts that hold
   * side tokens for others. Their own events are left out, and a transfer to or from one counts for the other party
   * only. Shares sent to one take their basis with them, unrealized; shares from one arrive unbased unless the
   * transfer carries `eth`. The zero address is always excluded.
   */
  exclude?: Iterable<string>;
  /**
   * Ignore an event whose id was applied before (default true), so an overlapping re-read cannot double a position.
   * The book then keeps every id, about 100 bytes each; a long-running process that tracks its own cursor (the
   * indexer) can turn this off.
   */
  dedupe?: boolean;
  /**
   * Where the positions live, keyed by `positionKey`: a Map by default. The indexer passes its SQLite table, so the
   * book survives a restart and a reorg can rebuild one market's positions; `Map` satisfies the interface.
   */
  store?: PositionStore;
}

/** The book's storage: what `Map<string, Position>` offers that the book uses. */
export interface PositionStore {
  get(key: string): Position | undefined;
  set(key: string, p: Position): unknown;
  values(): Iterable<Position>;
}

/**
 * Every position in a stream of events. The realized records (its `wins` and
 * `losses`) come back from `apply` and `applyAll`, and the book keeps none of them, so a long run stays bounded.
 */
export class PositionBook {
  private readonly book: PositionStore;
  private readonly seen: Set<string> | null;
  private readonly skip: Set<string>;

  constructor(opts: BookOptions = {}) {
    this.book = opts.store ?? new Map<string, Position>();
    this.skip = new Set([ZERO_ADDRESS, ...[...(opts.exclude ?? [])].map((a) => a.toLowerCase())]);
    this.seen = opts.dedupe === false ? null : new Set<string>();
  }

  /** Folds one event in. Events must arrive in chain order. Returns the realized records it produced. */
  apply(e: PositionEvent): Realized[] {
    if (this.seen) {
      if (this.seen.has(e.id)) return [];
      this.seen.add(e.id);
    }
    if (e.shares <= 0n) return [];
    const out: Realized[] = [];
    if (e.kind === "mint") {
      if (!this.excluded(e.account)) this.put(addShares(this.pos(e.account, e.market, e.side), e.shares, e.eth, e.ts));
    } else if (e.kind === "redeem") {
      if (!this.excluded(e.account)) this.dispose(e, e.account, e.eth, "redeem", out);
    } else {
      const from = e.from.toLowerCase();
      const to = e.to.toLowerCase();
      if (from === to) return [];
      const price = e.eth ?? null;
      const left = this.excluded(from) ? null : this.dispose(e, from, price, "sale", out);
      if (!this.excluded(to)) {
        const p = this.pos(to, e.market, e.side);
        // A price is the basis of every share bought. Otherwise the known basis moves with its shares, and the rest
        // (the sender's unbased shares, shares beyond its book, anything from an excluded account) arrive unbased.
        const carried = left?.shares ?? 0n;
        this.put(price !== null ? addShares(p, e.shares, price, e.ts) : addShares(p, e.shares, left?.cost ?? 0n, e.ts, e.shares - carried));
      }
    }
    return out;
  }

  /** Folds a stream in, in order. Returns every realized record it produced. */
  applyAll(events: Iterable<PositionEvent>): Realized[] {
    const out: Realized[] = [];
    for (const e of events) out.push(...this.apply(e));
    return out;
  }

  get(account: string, market: string, side: Side): Position | undefined {
    return this.book.get(positionKey(account, market, side));
  }

  /** Positions, optionally narrowed; `open` keeps only those still holding shares. */
  positions(filter: { account?: string; market?: string; side?: Side; open?: boolean } = {}): Position[] {
    const account = filter.account?.toLowerCase();
    const market = filter.market?.toLowerCase();
    return [...this.book.values()].filter(
      (p) =>
        (account === undefined || p.account === account) &&
        (market === undefined || p.market === market) &&
        (filter.side === undefined || p.side === filter.side) &&
        (!filter.open || p.shares > 0n),
    );
  }

  private excluded(account: string): boolean {
    return this.skip.has(account.toLowerCase());
  }

  private pos(account: string, market: string, side: Side): Position {
    return this.get(account, market, side) ?? emptyPosition(account, market, side);
  }

  private put(p: Position) {
    this.book.set(positionKey(p.account, p.market, p.side), p);
  }

  /** Takes the event's shares out of `account`, records a realized result, and returns what left. */
  private dispose(
    e: RedeemEvent | TransferEvent,
    account: string,
    proceeds: bigint | null,
    kind: Realized["kind"],
    out: Realized[],
  ): Disposal {
    const { position, disposal: d } = removeShares(this.pos(account, e.market, e.side), e.shares, proceeds, e.ts);
    this.put(position);
    if (d.out !== null && d.cost > 0n && d.gain !== 0n) {
      out.push({
        id: e.id,
        ts: e.ts,
        account: position.account,
        market: position.market,
        side: e.side,
        kind,
        shares: d.shares,
        cost: d.cost,
        out: d.out,
        gain: d.gain,
        ret: ratio(d.gain, d.cost),
        holdS: d.holdS,
      });
    }
    return d;
  }
}

/** A position's P&L. ETH amounts are wei. */
export interface Pnl {
  /** ETH put in (`paidIn`). */
  cost: bigint;
  /** Basis of the shares valued. */
  held: bigint;
  /** Shares valued with no known basis (unbased, or beyond the book's). Their part of the value is left out. */
  unbased: bigint;
  realized: bigint;
  /** What the costed shares held are worth, less their basis. */
  unrealized: bigint;
  /** (realized + unrealized) / cost. */
  ret: number;
  /** Days since the first event. */
  days: number;
  /** Simple annualised return, or null under an hour. */
  apr: number | null;
  /** Compounded annualised return, or null under an hour. */
  apy: number | null;
}

const YEAR_DAYS = 365.25;

/** Simple and compounded annualisation of a return earned over `days`. Under an hour it is noise, so null. */
export function annualize(ret: number, days: number): { apr: number | null; apy: number | null } {
  if (!(days >= 1 / 24)) return { apr: null, apy: null };
  const apr = ret * (YEAR_DAYS / days);
  const apy = 1 + ret <= 0 ? -1 : Math.pow(1 + ret, YEAR_DAYS / days) - 1;
  return { apr, apy };
}

/**
 * Average-cost P&L of one position: realized on what was disposed of, unrealized on the shares held, worth `value`
 * wei (for example whatif.ts `exitValue`, which is net of the 4% exit fee). `heldShares` values a live balance
 * instead of the book's count. Only shares with a known basis count: the part of `value` that unbased shares, or
 * shares beyond the book's, account for is left out, as a redeem would leave it out. Null when no ETH went in.
 */
export function positionPnl(p: Position | undefined, value: bigint, now: number, heldShares?: bigint): Pnl | null {
  if (!p || p.paidIn <= 0n) return null;
  const n = heldShares ?? p.shares;
  const costed = costedOf(p, n);
  const held = basisOf(p, n);
  const counted = n <= 0n ? 0n : costed === n ? value : (value * costed) / n;
  const unrealized = counted - held;
  const ret = ratio(p.realized + unrealized, p.paidIn);
  const days = Math.max(0, (now - p.first) / 86400);
  const unbased = n > costed ? n - costed : 0n;
  return { cost: p.paidIn, held, unbased, realized: p.realized, unrealized, ret, days, ...annualize(ret, days) };
}

/** A whole bag as one position: sums, and a cost-weighted holding period. */
export function aggregatePnl(items: Iterable<Pnl | null | undefined>): Pnl | null {
  const xs = [...items].filter((x): x is Pnl => !!x);
  if (!xs.length) return null;
  const sum = (f: (x: Pnl) => bigint) => xs.reduce((s, x) => s + f(x), 0n);
  const cost = sum((x) => x.cost);
  if (cost <= 0n) return null;
  const held = sum((x) => x.held);
  const unbased = sum((x) => x.unbased);
  const realized = sum((x) => x.realized);
  const unrealized = sum((x) => x.unrealized);
  const days = xs.reduce((s, x) => s + x.days * Number(x.cost), 0) / Number(cost);
  const ret = ratio(realized + unrealized, cost);
  return { cost, held, unbased, realized, unrealized, ret, days, ...annualize(ret, days) };
}
