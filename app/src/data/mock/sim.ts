// The mock board: a deterministic simulation of Sagitta's mechanism, so every page runs on realistic data before the
// API exists. It uses @sagitta/sdk's math, which is bit-exact with the contracts: the keep factor
// 1.0001^(-L·|Δtick|) on each applied reading, the 4% fee split with its funding share, NAV mints and redeems. The
// reading rules follow docs/design/core.md v2 (under review):
//
// - Pool markets store their canonical pool's observations. A write records the tick from before its swap, so a pair
//   (a, b) reads the pool's closing price of second a.ts (§4.1). An idle market pays one merged move to the newest
//   pair per commit or poke. A ticket committed at c matures at the first stored pair whose older write is after c
//   (§4.2), and while tickets wait only the head's maturing pair applies (rule A, §5.3): whoever pokes, and whenever,
//   every ticket fills at the same NAV. A ticket whose anchor observation is overwritten before it fills is refunded.
//   A quiet pool writes nothing until someone swaps, or burns 1 unit of an in-range position (a touch).
// - Feed markets read relayed rounds, one at a time and in order, never merged, by the chain's flag rule (docs/decisions.md,
//   "Flags"; @sagitta/sdk relayedTime): a round's maturity time is its observation less FEED_LAG (60 s), so a ticket fills
//   at the first round observed more than 60 s after its commit, and a round flagged CLOSURE takes the market's last time:
//   it pays its move and matures nothing new. Silence closes nothing. Ondo's 24/5 tokens publish nothing over weekends and
//   holidays, and the board's signer flags CLOSURE on such a token's first round after a gap in its own rounds longer than
//   MAX_SILENCE (23 h), as the price signer does (services/box signer), so weekend tickets fill at the round after.
// - The keeper (core.md §11.1) executes every 30 s and touches a pool whose ticket has waited 10 minutes with no write.
//   The MAX_WAIT freeze (7 days) cannot happen inside one simulated day, so the mock leaves it out.
// - Several markets can sit on one coin or one feed (owner, 2026-11-04). Siblings share one Source, the pool's writes
//   or the feed's rounds, so they read the same prices; each applies them to its own pots, tickets and holders.
//
// The day is replayed from a fixed anchor (the top of the hour, 24 h back), so reloads within the hour agree, and the
// visitor's own actions are logged and replayed on top; an action that no longer fits (the hour re-seeded the board) is
// dropped and counted in `dropped`. V, A, DUST and the bounty cap are placeholders until docs/params.md fixes them.
import { ethForRedeem, FeedClass, keepWad, lossPayment, mintSplit, READING_FLAGS, redeemSplit, relayedTime, sharesForMint } from "@sagitta/sdk";
import { isOpen, isRegularHours } from "../../lib/hours";
import { A, DUST, L as LEVERAGE, MIN_LIVE, V } from "../../lib/params";
import type { Address, Category, Ev, EvKind, Hash, Pt, Side, Ticket, TicketState } from "../types";
import { fakeAddress, fakeHash, hash53, Rng } from "./rng";
import { AGENTS, COINS, KEEPER, MARKETS, symbolOf, UNLISTED_FEEDS, WALLETS, type CoinDef, type MarketDef } from "./universe";

export const STEP = 15;
export const HISTORY_S = 24 * 3600;
const POKE_EVERY = 2;
/** The executor bounty's fixed cap; the ticket's own 10% share caps it too. */
export const EXEC_BOUNTY = 5n * 10n ** 13n;
/** Every wallet the simulation has not seen starts with this much mock HYPE. */
export const FAUCET = 10n ** 18n;
/** The factory raises a listed pool's observation cardinality to this, and the lister pays (core.md §4.2). */
export const MIN_CARDINALITY = 1_024;
/** The keeper touches a pool whose head ticket has waited this long with no write (core.md §11.1). */
export const TOUCH_AFTER_S = 600;
/**
 * The price signer's MAX_SILENCE (82,800 s): it flags CLOSURE on an Ondo token's first round after a longer gap in its
 * own rounds. The signer's rule, which sets the flag; the market reads only the flag.
 */
export const CLOSURE_GAP_S = 82_800;
/** Rounds or pairs one poke applies at most (core.md §5.3, MAX_READINGS). */
const MAX_READINGS = 32;
/** Writes the mock keeps per pool; it never needs more, since the keeper executes every 30 s. */
const RING = 4_096;

const MAX_SERIES = 2_400;
const MAX_MARKET_EVENTS = 900;
const MAX_FEED = 2_500;
const MAX_TRADES = 8_000;
const MAX_WINS = 700;

export const wei = (eth: number): bigint => BigInt(Math.round(eth * 1e9)) * 10n ** 9n;
export const toEth = (w: bigint): number => Number(w) / 1e18;
const ln10001 = Math.log(1.0001);
/** Chainlink round ids carry the phase in their top bits: (phase << 64) | aggregator round. */
export const roundIdOf = (n: number): string => ((1n << 64n) | BigInt(n)).toString();

export type SimTicket = Ticket & { gross: bigint; shares: bigint; referrer: Address | null; /** Pool: the newest write's number at the commit. */ anchor: number };
type Basis = { cost: bigint; shares: bigint; first: number };
export type Realized = { wallet: Address; ts: number; pnl: number; cost: number; out: number; market: Address; side: Side };
export type Trade = { ts: number; wallet: Address; market: Address; ticker: string; side: Side; ethIn: bigint; ethOut: bigint };
export type RefEntry = { ts: number; tx: Hash; wallet: Address; gross: bigint; fee: bigint };

/** A stored V3 observation: the write's second and the pool price that held up to it (the tick before its swap). */
export type Obs = { seq: number; ts: number; before: number };
/** A relayed round: its round number, its observation time, its answer and its flags (READING_FLAGS: CLOSURE, STEP). */
export type Round = { id: number; obs: number; price: number; flags: number };
/** A reading as the Market applies it (core.md §5.3): the level, its maturity time, its observation time and its flags. */
export type Reading = { price: number; time: number; obs: number; flags?: number };
type Find = { kind: "found"; r: Reading } | { kind: "lost" } | { kind: "none" };

/**
 * A price source: a coin's canonical pool or a Chainlink feed. Every market on it (its siblings) reads the same writes
 * or rounds, and each applies them to its own pots.
 */
export type Source = {
  /** The pool or the feed. */
  address: Address;
  /** The first market's definition: the asset's walk, the pool's swaps and pushes, the feed's settings. */
  def: MarketDef;
  /** The walk's randomness: the first market's own generator, so a market alone on its source draws as it always did. */
  rng: Rng;
  /** Where the asset trades elsewhere: a swap pulls the pool there, and a round prints it. */
  price: number;
  push: number;
  /** Pool: the live price (slot0's tick). Only a swap moves it, and no reading reads it (rule zero). */
  spot: number;
  /** Pool: the stored observations, oldest first; `seq` numbers every write. */
  obs: Obs[];
  seq: number;
  /** Feed: the newest round published. */
  round: Round;
  /** The markets that read it, in listing order. */
  markets: MState[];
};

export type MState = {
  def: MarketDef;
  key: Address;
  tokens: [Address, Address];
  pool: Address | null;
  feed: Address | null;
  createdAt: number;
  rng: Rng;
  /** The pool or feed it reads, shared with its siblings. */
  src: Source;
  /** Feed: rounds published but not applied by this market yet, in order. */
  rounds: Round[];
  /** The Market's own state: the applied level (lastTickWad), lastTime (the largest maturity time), lastObs. */
  last: number;
  lastTime: number;
  lastObs: number;
  /** When a reading was last applied, by the clock. */
  appliedAt: number;
  series: Pt[];
  /** The clock times (series points) at which a round flagged CLOSURE was applied: the readings ledger shows its flag. */
  closedAt: Set<number>;
  pots: [bigint, bigint];
  supply: [bigint, bigint];
  escrow: bigint;
  holders: Map<Address, [bigint, bigint]>;
  basis: Map<string, Basis>;
  tickets: SimTicket[];
  done: SimTicket[];
  events: Ev[];
};

export type Action =
  | { t: number; kind: "commitMint"; wallet: Address; market: Address; side: Side; gross: string; referrer: Address | null; refundTo?: Address | null }
  | { t: number; kind: "commitRedeem"; wallet: Address; market: Address; side: Side; shares: string; refundTo?: Address | null }
  | { t: number; kind: "execute" | "poke" | "touch"; wallet: Address; market: Address }
  | { t: number; kind: "donate"; wallet: Address; market: Address; side: Side | "both"; value: string }
  | { t: number; kind: "claim"; wallet: Address; to?: Address }
  | { t: number; kind: "createMarket"; wallet: Address; coin: Address }
  | { t: number; kind: "createFeedMarket"; wallet: Address; feed: Address };

export class Sim {
  readonly t0: number;
  t: number;
  private k = 0;
  readonly markets: MState[] = [];
  readonly byKey = new Map<string, MState>();
  /** Pools and feeds by address: siblings share one. */
  readonly sources = new Map<string, Source>();
  readonly eth = new Map<Address, bigint>();
  readonly owed = new Map<Address, bigint>();
  readonly referrer = new Map<Address, Address>();
  readonly refs = new Map<Address, RefEntry[]>();
  readonly feed: Ev[] = [];
  readonly mine = new Map<Address, Ev[]>();
  readonly trades: Trade[] = [];
  readonly wins: import("../types").Win[] = [];
  readonly realized: Realized[] = [];
  readonly past = new Map<Address, { d7: number; d30: number; all: number; trades: [number, number, number] }>();
  burnVault = 0n;
  burnAccrued: { ts: number; amount: bigint }[] = [];
  bountyPool = 0n;
  /** Logged actions that failed on replay: the board was re-seeded since, and they no longer fit. */
  readonly dropped: Action[] = [];
  /** Wallets with an injected balance (the sagittarii start funded; visitors get the faucet). */
  private seen = new Set<Address>();
  private evSeq = 0;
  private pending: Action[];
  private readonly simWallets = new Set<Address>(WALLETS);

  /** `markets`: the universe the board starts with (the Elysium board by default; the pool tests pass their own). */
  constructor(anchor: number, actions: Action[] = [], markets: readonly MarketDef[] = MARKETS) {
    this.t0 = Math.floor(anchor / 3600) * 3600 - HISTORY_S;
    this.t = this.t0;
    this.pending = actions.filter((a) => a.t >= this.t0).sort((a, b) => a.t - b.t);
    const seed = new Rng(hash53(`wallets:${this.t0}`));
    for (const w of WALLETS) {
      this.eth.set(w, wei(Math.min(25, seed.lognormal(1.1, 0.9))));
      this.seen.add(w);
      this.past.set(w, {
        d7: seed.normal() * 0.3,
        d30: 0,
        all: 0,
        trades: [2 + seed.int(30), 0, 0],
      });
      const p = this.past.get(w)!;
      p.d30 = p.d7 + seed.normal() * 0.5;
      p.all = p.d30 + seed.normal() * 0.4;
      p.trades[1] = p.trades[0] + seed.int(60);
      p.trades[2] = p.trades[1] + seed.int(40);
    }
    for (const a of AGENTS) this.eth.set(a.wallet, wei(a.seed * (0.2 + seed.next() * 0.5)));
    for (const d of markets) this.addMarket(d, this.t0 - d.bornH * 3600, false);
    // some of the crowd arrived through a referral link
    for (let i = 20; i < WALLETS.length; i += 3) this.referrer.set(WALLETS[i]!, WALLETS[(i * 7) % 20]!);
  }

  /** The block timestamp: whole seconds. */
  private now(): number {
    return Math.floor(this.t);
  }

  // ------------------------------------------------------------------ setup

  private addMarket(d: MarketDef, createdAt: number, fresh: boolean): MState {
    const id = d.id ?? symbolOf(d);
    const rng = new Rng(hash53(`${id}:${this.t0}`));
    const key = fakeAddress(`market:${id}`);
    const o = d.oracle;
    // every pool and feed in the mock is invented
    const pool = o.kind === "pool" ? fakeAddress(`pool:${d.ticker}`) : null;
    // one feed per token or crypto feed: a stock token's keyed by its own symbol (TSLAx and TSLAon read two feeds)
    const feed = o.kind === "feed" ? fakeAddress(`feed:${symbolOf(d)}`) : null;
    const src = this.sources.get((pool ?? feed!).toLowerCase()) ?? this.addSource(d, pool ?? feed!, rng, fresh);
    const pots: [bigint, bigint] = fresh ? [0n, 0n] : [wei(d.pots[0]), wei(d.pots[1])];
    const supply: [bigint, bigint] = [0n, 0n];
    const t = fresh ? this.now() : this.t0;
    // a market starts at its source's newest reading: a pool's newest stored pair, a feed's latest round
    const pair = o.kind === "pool" ? this.newest(src)! : null;
    const m: MState = {
      def: d,
      key,
      tokens: [fakeAddress(`side:${id}:UP`), fakeAddress(`side:${id}:DN`)],
      pool,
      feed,
      createdAt,
      rng,
      src,
      rounds: [],
      last: pair ? pair.price : src.round.price,
      lastTime: pair ? pair.time : src.round.obs,
      lastObs: pair ? pair.obs : src.round.obs,
      appliedAt: t,
      series: [{ ts: t, price: pair ? pair.price : src.round.price }],
      closedAt: new Set(),
      pots,
      supply,
      escrow: 0n,
      holders: new Map(),
      basis: new Map(),
      tickets: [],
      done: [],
      events: [],
    };
    if (!fresh) {
      // spread each side's starting shares over its holders, Pareto-ish, with a cost basis around its NAV
      const order = [...WALLETS].sort((a, b) => hash53(`${id}${a}`) - hash53(`${id}${b}`));
      for (const side of [0, 1] as const) {
        const nav = d.nav[side];
        const total = BigInt(Math.round((d.pots[side] / nav) * 1e6)) * 10n ** 12n;
        const n = d.holders[side];
        const weights = Array.from({ length: n }, () => 1 / Math.pow(1 - rng.next() * 0.92, 1.3));
        const sum = weights.reduce((a, b) => a + b, 0);
        let left = total;
        for (let i = 0; i < n; i++) {
          const w = order[(i * 2 + side) % order.length]!;
          const shares = i === n - 1 ? left : (total * BigInt(Math.round((weights[i]! / sum) * 1e6))) / 1_000_000n;
          if (shares <= 0n) continue;
          left -= shares;
          this.credit(m, w, side, shares);
          const cost = wei(toEth(shares) * nav * (0.55 + rng.next() * 0.95));
          m.basis.set(`${w}:${side}`, { cost, shares, first: createdAt + Math.floor(rng.next() * (this.t0 - createdAt)) });
        }
        supply[side] = total - (left > 0n ? left : 0n);
      }
    }
    this.markets.push(m);
    src.markets.push(m);
    this.byKey.set(key.toLowerCase(), m);
    return m;
  }

  /** A pool or feed's first market brings it: the walk starts near its price0, seeded by the market's own generator. */
  private addSource(d: MarketDef, address: Address, rng: Rng, fresh: boolean): Source {
    const o = d.oracle;
    const drift = fresh ? 1 : Math.exp(rng.normal() * d.vol * 0.5);
    const price = o.price0 * drift;
    const t = fresh ? this.now() : this.t0;
    // a pool starts with a stored pair, a feed with its latest round
    const obs: Obs[] = o.kind === "pool" ? [{ seq: 0, ts: t - 95, before: price }, { seq: 1, ts: t - 35, before: price }] : [];
    const roundObs = o.kind === "feed" ? lastPrint(o.hours, t) : t;
    const src: Source = {
      address,
      def: d,
      rng,
      price,
      push: 0,
      spot: price,
      obs,
      seq: obs.length - 1,
      round: { id: 41_000 + (hash53(d.ticker) % 9_000), obs: roundObs, price, flags: 0 },
      markets: [],
    };
    this.sources.set(address.toLowerCase(), src);
    return src;
  }

  // ------------------------------------------------------------------ time

  /** Runs the board forward to `now` (unix seconds), replaying logged actions at their times. */
  advanceTo(now: number): void {
    while (this.t + STEP <= now) {
      this.t += STEP;
      this.k++;
      while (this.pending.length && this.pending[0]!.t < this.t) this.replay(this.pending.shift()!);
      for (const m of this.markets) this.step(m);
    }
    // actions since the last step happened after it, as they did live
    while (this.pending.length && this.pending[0]!.t <= now) this.replay(this.pending.shift()!);
  }

  /** Runs one of the visitor's actions at its own timestamp, so a replay matches the run that logged it. */
  act(a: Action): string {
    // live, a.t is the wall clock just past the last step; on replay it is just before the next one. Either way the
    // action runs between the same two steps, at its own time.
    const now = this.t;
    this.t = a.t;
    try {
      return this.apply(a);
    } finally {
      this.t = now;
    }
  }

  private replay(a: Action): void {
    try {
      this.act(a);
    } catch {
      // it succeeded when it was logged, so the board changed under it (a new hour re-seeds the day)
      this.dropped.push(a);
    }
  }

  private step(m: MState): void {
    const d = m.def;
    const r = m.rng;
    const t = this.t;
    const o = d.oracle;
    const open = o.kind === "pool" || isOpen(o.hours, t);
    // the source moves once a step, with its first market (so a market alone on its source draws as it always did)
    if (m.src.markets[0] === m) this.stepSource(m.src);
    const pace = o.kind === "pool" || o.hours === "24/7" ? 1 : !open ? 0.35 : isRegularHours(t) ? 1 : 0.3;
    // the crowd follows the session, and few commit into a closed feed: the ticket waits past the reopening round
    const crowd = pace === 1 ? 1 : open ? 0.3 : 0.04;
    if (r.chance((crowd * d.activity * STEP) / 3600)) this.crowdTrade(m);
    if (this.k % POKE_EVERY === 0) this.keeper(m);
  }

  /** One step of the asset's price where it trades, and what the pool or the feed writes of it. */
  private stepSource(s: Source): void {
    const d = s.def;
    const r = s.rng;
    const t = this.t;
    const o = d.oracle;
    const open = o.kind === "pool" || isOpen(o.hours, t);
    // a closed feed's asset still moves elsewhere, so the first round after a closure gaps; the stock feeds move
    // most in the regular session, so their last print usually lands near Friday's 16:00 close
    const pace = o.kind === "pool" || o.hours === "24/7" ? 1 : !open ? 0.35 : isRegularHours(t) ? 1 : 0.3;
    let dlog = d.vol * pace * Math.sqrt(STEP / 3600) * r.normal();
    if (o.kind === "pool") {
      // a held push: someone leans on the pool, and the crowd partly unwinds it over the next ten minutes
      if (r.chance(o.pushP)) {
        const j = (r.chance(0.5) ? 1 : -1) * o.pushSize * (0.4 + r.next());
        s.push += j;
        dlog += j;
      }
      const back = s.push * (STEP / 600);
      s.push -= back;
      dlog -= back * 0.7;
    }
    s.price *= Math.exp(dlog);
    if (o.kind === "pool") {
      if (r.chance(o.swapP)) this.swap(s);
    } else if (open) {
      const dev = Math.abs(s.price / s.round.price - 1) * 10_000;
      if (dev >= o.deviationBps || t - s.round.obs >= o.heartbeatS) {
        // the signer flags CLOSURE on a 24/5 token's first round after a gap in its own rounds longer than MAX_SILENCE
        const closure = o.hours === "24/5" && this.now() - s.round.obs > CLOSURE_GAP_S;
        s.round = { id: s.round.id + 1, obs: this.now(), price: s.price, flags: closure ? READING_FLAGS.CLOSURE : 0 };
        // every market on the feed applies every round, in order
        for (const m of s.markets) m.rounds.push(s.round);
      }
    }
  }

  /** The keeper's chores (core.md §11.1): touch a pool whose waiting ticket has seen no write for 10 minutes, then execute. */
  private keeper(m: MState): void {
    if (m.def.oracle.kind === "pool") {
      const head = this.barrier(m);
      const lastWrite = m.src.obs[m.src.obs.length - 1]!.ts;
      if (head && this.maturing(m, head).kind === "none" && this.now() - Math.max(head.committedAt, lastWrite) >= TOUCH_AFTER_S) this.touch(m.src);
    }
    this.advance(m, KEEPER);
  }

  // ------------------------------------------------------------------ the pool and the feed

  /** Oracle.write: at most one observation per second, holding the tick from before the write. */
  private write(s: Source, ts: number): boolean {
    const last = s.obs[s.obs.length - 1]!;
    if (ts <= last.ts) return false;
    s.obs.push({ seq: ++s.seq, ts, before: s.spot });
    if (s.obs.length > RING) s.obs.splice(0, s.obs.length - RING);
    return true;
  }

  /** A swap writes the pre-swap tick (when it is the second's first write), then moves the pool to the price. */
  private swap(s: Source): void {
    this.write(s, this.now());
    s.spot = s.price;
  }

  /** Two 1-unit burns of an in-range position, a second apart: two writes at the live tick, nothing moved (§4.2). It
   *  writes to the pool, so every market on the coin sees the pair. */
  private touch(s: Source): void {
    this.write(s, this.now());
    this.write(s, this.now() + 1);
  }

  /** The pool's newest stored pair (o', o): the closing price of o'.ts, which o holds. */
  private newest(s: Source): Reading | null {
    const n = s.obs.length;
    if (n < 2) return null;
    return { price: s.obs[n - 1]!.before, time: s.obs[n - 2]!.ts, obs: s.obs[n - 1]!.ts };
  }

  /** V3Oracle.maturing (core.md §4.2): the first stored pair whose older write falls after the commit's second. */
  private maturing(m: MState, t: SimTicket): Find {
    const o = m.def.oracle;
    const cardinality = Math.min(Math.max(o.kind === "pool" ? o.cardinality : 0, MIN_CARDINALITY), RING);
    const obs = m.src.obs;
    // the anchor's slot is overwritten after `cardinality` more writes: the reading may be gone, so it refunds
    if (m.src.seq - t.anchor >= cardinality) return { kind: "lost" };
    let i = t.anchor + 1 - obs[0]!.seq;
    if (i < 0) return { kind: "lost" };
    while (i < obs.length && obs[i]!.ts <= t.committedAt) i++;
    if (i + 1 >= obs.length) return { kind: "none" };
    const a = obs[i]!;
    const b = obs[i + 1]!;
    return { kind: "found", r: { price: b.before, time: a.ts, obs: b.ts } };
  }

  /**
   * A relayed round as the Market reads it (FeedReading.next, @sagitta/sdk relayedTime) on market `m`'s feed class (a
   * stock token's 24/5 feed Equity24x5, a memecoin's Pool, any other Crypto): its maturity time is its observation less
   * FEED_LAG (POOL_LAG on a memecoin's), or the market's last time when it carries CLOSURE (it pays its move, matures
   * nothing new).
   */
  private roundReading(m: MState, rd: Round, lastTime: number): Reading {
    const o = m.def.oracle;
    const cls = m.def.origin ? FeedClass.Pool : o.kind === "feed" && o.hours === "24/5" ? FeedClass.Equity24x5 : FeedClass.Crypto;
    return { price: rd.price, time: Number(relayedTime(BigInt(rd.obs), BigInt(lastTime), rd.flags, cls)), obs: rd.obs, flags: rd.flags };
  }

  /** The newest reading the source holds, applied or not. */
  latest(m: MState): { price: number; obs: number } {
    if (m.def.oracle.kind === "feed") return { price: m.src.round.price, obs: m.src.round.obs };
    const r = this.newest(m.src)!;
    return { price: r.price, obs: r.obs };
  }

  // ------------------------------------------------------------------ the crowd

  private crowdTrade(m: MState): void {
    const r = m.rng;
    const holders = [...m.holders.entries()].filter(([w, s]) => this.simWallets.has(w) && (s[0] > 0n || s[1] > 0n));
    if (holders.length && r.chance(0.42)) {
      const [w, held] = r.pick(holders);
      const side: Side = held[0] > 0n && (held[1] === 0n || r.chance(0.5)) ? 0 : 1;
      const all = held[side];
      const shares = r.chance(0.45) ? all : (all * BigInt(25 + r.int(60))) / 100n;
      if (shares > 0n) this.commitRedeem(m, w, side, shares, w);
      return;
    }
    const w = r.chance(0.18) ? r.pick(AGENTS).wallet : r.pick(WALLETS);
    const thin: Side = m.pots[0] <= m.pots[1] ? 0 : 1;
    const trend: Side = this.latest(m).price >= m.last ? 0 : 1;
    const side: Side = r.chance(0.55) ? thin : r.chance(0.6) ? trend : ((1 - thin) as Side);
    const bal = this.eth.get(w) ?? 0n;
    let gross = wei(Math.max(0.002, Math.min(4, r.lognormal(m.def.size, 0.9))));
    if (gross > bal / 2n) gross = bal / 2n;
    if (gross < 10n ** 15n) return;
    this.commitMint(m, w, side, gross, this.referrer.get(w) ?? null, w);
  }

  // ------------------------------------------------------------------ the mechanism

  live(m: MState, side: Side): boolean {
    return m.supply[side] >= MIN_LIVE;
  }

  /** The first ticket not yet due (`commitTime < lastTime` makes one due): what the next reading must mature. */
  private barrier(m: MState): SimTicket | undefined {
    return m.tickets.find((t) => !(t.committedAt < m.lastTime));
  }

  /** _next (core.md §5.3): the reading a poke would apply next, for the given barrier ticket. */
  private next(m: MState, head: SimTicket | undefined, lastObs = m.lastObs, j = 0, lastTime = m.lastTime): Find {
    if (m.def.oracle.kind === "feed") {
      const rd = m.rounds[j];
      return rd ? { kind: "found", r: this.roundReading(m, rd, lastTime) } : { kind: "none" };
    }
    if (head) return this.maturing(m, head);
    const r = this.newest(m.src);
    return r && r.obs > lastObs ? { kind: "found", r } : { kind: "none" };
  }

  /**
   * The advance loop (core.md §5.3): settle every due ticket at the current NAV, then apply the next reading, and
   * repeat. An idle pool pays one merged move to its newest pair; with tickets waiting, only the head's maturing pair
   * applies (rule A); a feed applies its rounds in order. A head whose anchor was overwritten is refunded.
   */
  advance(m: MState, executor: Address, max = 64): number {
    let n = 0;
    for (let readings = 0; readings < MAX_READINGS; readings++) {
      while (m.tickets.length && m.tickets[0]!.committedAt < m.lastTime) {
        if (n === max) return n;
        this.fill(m, m.tickets.shift()!, executor);
        n++;
      }
      const head = m.tickets[0];
      const f = this.next(m, head);
      if (f.kind === "none") return n;
      if (f.kind === "lost") {
        if (n === max) return n;
        this.refund(m, m.tickets.shift()!);
        n++;
        continue;
      }
      if (m.def.oracle.kind === "feed") m.rounds.shift();
      this.applyReading(m, f.r, executor);
      if (m.def.oracle.kind === "pool" && !head) return n;
    }
    return n;
  }

  /** What a poke would do now, without doing it: the tickets it settles, and whether a reading is ready. */
  preview(m: MState): { matured: number; readingReady: boolean } {
    let lastTime = m.lastTime;
    let lastObs = m.lastObs;
    let i = 0;
    let readingReady = false;
    for (let j = 0; j < MAX_READINGS; ) {
      while (i < m.tickets.length && m.tickets[i]!.committedAt < lastTime) i++;
      const head = m.tickets[i];
      const f = this.next(m, head, lastObs, j, lastTime);
      if (f.kind === "none") break;
      if (f.kind === "lost") {
        i++;
        continue;
      }
      if (j === 0) readingReady = true;
      lastTime = Math.max(lastTime, f.r.time);
      lastObs = f.r.obs;
      j++;
      if (m.def.oracle.kind === "pool" && !head) break;
    }
    return { matured: i, readingReady };
  }

  /** What the reading a poke would apply now moves: the loser, its payment and the keep factor. */
  move(m: MState): { payer: Side; amount: bigint; keep: number } | null {
    const f = this.next(m, this.barrier(m));
    return f.kind === "found" ? this.moveOf(m, f.r) : null;
  }

  private moveOf(m: MState, r: Reading): { payer: Side; amount: bigint; keep: number } | null {
    const dTick = Math.log(r.price / m.last) / ln10001;
    const dWad = BigInt(Math.round(Math.abs(dTick) * 1e6)) * 10n ** 12n;
    if (dWad === 0n) return null;
    const payer: Side = dTick > 0 ? 1 : 0;
    const keep = keepWad(LEVERAGE, dWad);
    // a move pays only while both sides are live (D-36); one made while a side is dead is never paid later
    const amount = this.live(m, 0) && this.live(m, 1) ? lossPayment(m.pots[payer], keep, DUST) : 0n;
    return { payer, amount, keep: Number(keep) / 1e18 };
  }

  private applyReading(m: MState, r: Reading, actor: Address): void {
    const mv = this.moveOf(m, r);
    if (mv && mv.amount > 0n) {
      const to = (1 - mv.payer) as Side;
      m.pots[mv.payer] -= mv.amount;
      m.pots[to] += mv.amount;
      this.event(m, "rebalance", actor, { paid: { from: mv.payer, to, amount: mv.amount.toString() } });
    }
    m.last = r.price;
    m.lastTime = Math.max(m.lastTime, r.time);
    m.lastObs = r.obs;
    m.appliedAt = this.t;
    if (r.flags && r.flags & READING_FLAGS.CLOSURE) m.closedAt.add(this.t);
    m.series.push({ ts: this.t, price: r.price });
    if (m.series.length > MAX_SERIES) m.series.splice(0, m.series.length - MAX_SERIES);
  }

  /** _sync (core.md §5.2): an idle Active pool pays its newest pair first; a waiting queue and a feed apply nothing. */
  private sync(m: MState, actor: Address): number {
    if (m.def.oracle.kind === "feed") return 0;
    if (m.tickets.length === 0) {
      const r = this.newest(m.src);
      if (r && r.obs > m.lastObs) this.applyReading(m, r, actor);
    }
    return m.src.seq;
  }

  private ensure(w: Address): void {
    if (this.seen.has(w)) return;
    this.seen.add(w);
    this.eth.set(w, (this.eth.get(w) ?? 0n) + FAUCET);
  }

  commitMint(m: MState, w: Address, side: Side, gross: bigint, referrer: Address | null, refundTo: Address): SimTicket | null {
    this.ensure(w);
    const bal = this.eth.get(w) ?? 0n;
    if (gross <= 0n || gross > bal) return null;
    const anchor = this.sync(m, w);
    if (referrer && referrer.toLowerCase() !== w.toLowerCase() && !this.referrer.has(w)) this.referrer.set(w, referrer);
    this.eth.set(w, bal - gross);
    m.escrow += gross;
    const ticket = this.ticket(m, w, side, "mint", gross, 0n, refundTo, anchor);
    this.event(m, "commit", w, { side, op: "mint", eth: gross.toString(), ticket: ticket.id });
    return ticket;
  }

  commitRedeem(m: MState, w: Address, side: Side, shares: bigint, refundTo: Address): SimTicket | null {
    this.ensure(w);
    const held = m.holders.get(w);
    if (!held || shares <= 0n || shares > held[side]) return null;
    const anchor = this.sync(m, w);
    held[side] -= shares;
    if (held[0] === 0n && held[1] === 0n) m.holders.delete(w);
    const ticket = this.ticket(m, w, side, "redeem", 0n, shares, refundTo, anchor);
    this.event(m, "commit", w, { side, op: "redeem", shares: shares.toString(), ticket: ticket.id });
    return ticket;
  }

  private ticket(m: MState, w: Address, side: Side, op: "mint" | "redeem", gross: bigint, shares: bigint, refundTo: Address, anchor: number): SimTicket {
    const t: SimTicket = {
      id: `${m.def.ticker}-${this.evSeq + 1}`,
      market: m.key,
      ticker: m.def.ticker,
      side,
      op,
      owner: w,
      recipient: w,
      refundTo,
      amount: (op === "mint" ? gross : shares).toString(),
      committedAt: this.now(),
      state: "pending",
      filledAt: null,
      fill: null,
      gross,
      shares,
      referrer: this.referrer.get(w) ?? null,
      anchor,
    };
    m.tickets.push(t);
    return t;
  }

  nav(m: MState, side: Side): number {
    return Number(m.pots[side] + A) / Number(m.supply[side] + V);
  }

  private fill(m: MState, t: SimTicket, executor: Address): void {
    const own = t.side;
    const other = (1 - own) as Side;
    const w = t.recipient;
    const k = `${w}:${own}`;
    let bounty = 0n;
    if (t.op === "mint") {
      const ref = this.referrer.get(w) ?? null;
      const s = mintSplit(t.gross, m.pots[own], m.pots[other], !!ref, this.live(m, other));
      // a revival (a mint into a dead side) is priced before its own mech credit (D-37)
      const base = this.live(m, own) ? m.pots[own] + s.toOwn : m.pots[own];
      const shares = sharesForMint(s.net, base, m.supply[own], V, A);
      m.escrow -= t.gross;
      m.pots[own] += s.toOwn + s.net;
      m.pots[other] += s.toOther;
      m.supply[own] += shares;
      this.credit(m, w, own, shares);
      this.burn(s.burn);
      bounty = s.bounty;
      if (ref) {
        this.owe(ref, s.referrer);
        const list = this.refs.get(ref) ?? [];
        list.push({ ts: this.t, tx: fakeHash(`${t.id}:ref`), wallet: w, gross: t.gross, fee: s.referrer });
        if (list.length > 200) list.shift();
        this.refs.set(ref, list);
      }
      const b = m.basis.get(k) ?? { cost: 0n, shares: 0n, first: this.t };
      if (b.shares === 0n) b.first = this.t;
      b.cost += t.gross;
      b.shares += shares;
      m.basis.set(k, b);
      t.fill = { shares: shares.toString(), eth: t.gross.toString(), nav: this.nav(m, own) };
      this.trade(m, w, own, t.gross, 0n);
      this.event(m, "mint", w, { side: own, shares: shares.toString(), eth: t.gross.toString(), ticket: t.id });
    } else {
      // never below DUST, and funding only between live sides (core.md §5.8)
      const cap = m.pots[own] > DUST ? m.pots[own] - DUST : 0n;
      let payout = ethForRedeem(t.shares, m.pots[own], m.supply[own], V, A);
      if (payout > cap) payout = cap;
      const liveAfter = m.supply[own] - t.shares >= MIN_LIVE;
      const s = redeemSplit(payout, m.pots[own], m.pots[other], this.live(m, other) && liveAfter);
      m.pots[own] = m.pots[own] - payout + s.toOwn;
      m.pots[other] += s.toOther;
      m.supply[own] -= t.shares;
      this.eth.set(w, (this.eth.get(w) ?? 0n) + s.net);
      this.burn(s.burn);
      bounty = s.bounty;
      const b = m.basis.get(k);
      let cost = 0n;
      if (b && b.shares > 0n) {
        cost = (b.cost * (t.shares < b.shares ? t.shares : b.shares)) / b.shares;
        b.cost -= cost;
        b.shares = t.shares < b.shares ? b.shares - t.shares : 0n;
      }
      const pnl = toEth(s.net) - toEth(cost);
      const hold = b ? Math.max(1, this.t - b.first) : 0;
      this.realized.push({ wallet: w, ts: this.t, pnl, cost: toEth(cost), out: toEth(s.net), market: m.key, side: own });
      if (this.realized.length > MAX_TRADES) this.realized.shift();
      t.fill = { shares: t.shares.toString(), eth: s.net.toString(), nav: this.nav(m, own) };
      const ev = this.event(m, "redeem", w, { side: own, shares: t.shares.toString(), eth: s.net.toString(), ticket: t.id });
      if (pnl > 0 && cost > 0n) {
        this.wins.push({
          id: ev.id,
          tx: ev.tx,
          ts: this.t,
          wallet: w,
          market: m.key,
          ticker: m.def.ticker,
          side: own,
          category: m.def.category,
          cost_hype: toEth(cost),
          out_hype: toEth(s.net),
          gain_hype: pnl,
          ret: pnl / toEth(cost),
          hold_s: hold,
          per_hour_hype: hold >= 60 ? pnl / (hold / 3600) : null,
        });
        if (this.wins.length > MAX_WINS) this.wins.shift();
      }
      this.trade(m, w, own, 0n, s.net);
    }
    // the executor's bounty: min(fixed, the ticket's own 10% share); the rest stays in the bounty pool
    const pay = bounty < EXEC_BOUNTY ? bounty : EXEC_BOUNTY;
    this.owe(executor, pay);
    this.bountyPool += bounty - pay;
    this.finish(m, t, "filled");
  }

  /** ReadingLost (core.md §5.3): the ticket's maturing observation was overwritten, so it is refunded fee-free to its
   *  refund address, as if it had never been committed. */
  private refund(m: MState, t: SimTicket): void {
    if (t.op === "mint") {
      m.escrow -= t.gross;
      this.ensure(t.refundTo);
      this.eth.set(t.refundTo, (this.eth.get(t.refundTo) ?? 0n) + t.gross);
    } else this.credit(m, t.refundTo, t.side, t.shares);
    this.event(m, "refund", t.refundTo, { side: t.side, op: t.op, eth: t.gross.toString(), shares: t.shares.toString(), ticket: t.id });
    this.finish(m, t, "refunded");
  }

  private finish(m: MState, t: SimTicket, state: TicketState): void {
    t.state = state;
    t.filledAt = this.t;
    m.done.push(t);
    if (m.done.length > 400) m.done.shift();
  }

  private credit(m: MState, w: Address, side: Side, shares: bigint): void {
    const h = m.holders.get(w) ?? [0n, 0n];
    h[side] += shares;
    m.holders.set(w, h);
  }

  private owe(w: Address, amount: bigint): void {
    if (amount > 0n) this.owed.set(w, (this.owed.get(w) ?? 0n) + amount);
  }

  private burn(amount: bigint): void {
    this.burnVault += amount;
    this.burnAccrued.push({ ts: this.t, amount });
    if (this.burnAccrued.length > MAX_TRADES) this.burnAccrued.shift();
  }

  private trade(m: MState, w: Address, side: Side, ethIn: bigint, ethOut: bigint): void {
    this.trades.push({ ts: this.t, wallet: w, market: m.key, ticker: m.def.ticker, side, ethIn, ethOut });
    if (this.trades.length > MAX_TRADES) this.trades.shift();
  }

  private event(m: MState, kind: EvKind, actor: Address, extra: Partial<Ev>): Ev {
    const n = ++this.evSeq;
    const ev: Ev = { id: `${m.def.ticker}-${n}`, tx: fakeHash(`tx:${this.t0}:${n}`), ts: this.t, kind, market: m.key, ticker: m.def.ticker, actor, ...extra };
    m.events.push(ev);
    if (m.events.length > MAX_MARKET_EVENTS) m.events.splice(0, m.events.length - MAX_MARKET_EVENTS);
    this.feed.push(ev);
    if (this.feed.length > MAX_FEED) this.feed.splice(0, this.feed.length - MAX_FEED);
    if (!this.simWallets.has(actor) && actor !== KEEPER) {
      const list = this.mine.get(actor) ?? [];
      list.push(ev);
      this.mine.set(actor, list);
    }
    return ev;
  }

  // ------------------------------------------------------------------ the visitor's actions

  /** What a commit's note says about when it fills. */
  private fillNote(m: MState): string {
    const o = m.def.oracle;
    if (o.kind === "pool") return "Committed. It fills at the pool's next trade.";
    if (this.gapNext(m)) return "Committed. The next reading ends a closure: it pays the move, and this ticket fills at the reading after.";
    return m.def.stock ? "Committed. It fills at the next relayed price." : "Committed. It fills at the next relayed round.";
  }

  /**
   * 24/5 only: the next round will carry CLOSURE (the token is closed now, or its rounds have been silent past the
   * signer's MAX_SILENCE), so it matures nothing committed now: the ticket fills at the round after.
   */
  gapNext(m: MState): boolean {
    const o = m.def.oracle;
    if (o.kind !== "feed" || o.hours !== "24/5") return false;
    return !isOpen(o.hours, this.t) || this.t - m.src.round.obs > CLOSURE_GAP_S;
  }

  /** Applies an action at the current time. Returns a short note or throws with the reason it would revert. */
  private apply(a: Action): string {
    if (a.kind === "claim") {
      const amount = this.owed.get(a.wallet) ?? 0n;
      if (amount === 0n) throw new Error("Nothing owed to this wallet.");
      const to = a.to ?? a.wallet;
      this.ensure(a.wallet);
      this.ensure(to);
      this.owed.delete(a.wallet);
      this.eth.set(to, (this.eth.get(to) ?? 0n) + amount);
      return `Claimed ${toEth(amount).toFixed(6)} HYPE.`;
    }
    if (a.kind === "createMarket") return this.list(a.coin, a.wallet);
    if (a.kind === "createFeedMarket") return this.listFeed(a.feed, a.wallet);
    const m = this.byKey.get(a.market.toLowerCase());
    if (!m) throw new Error("No market at that address.");
    switch (a.kind) {
      case "commitMint": {
        if (!this.commitMint(m, a.wallet, a.side, BigInt(a.gross), a.referrer, a.refundTo ?? a.wallet)) throw new Error("The wallet is short on HYPE for this, gas included.");
        return this.fillNote(m);
      }
      case "commitRedeem": {
        if (!this.commitRedeem(m, a.wallet, a.side, BigInt(a.shares), a.refundTo ?? a.wallet)) throw new Error("More shares than this wallet holds.");
        return this.fillNote(m);
      }
      case "poke": {
        const before = m.lastObs;
        const n = this.advance(m, a.wallet, 16);
        if (!n && m.lastObs === before) throw new Error("Nothing to do: no reading is ready and no ticket is due.");
        return n ? `Applied the reading and settled ${n} ticket${n === 1 ? "" : "s"}.` : "Applied the reading.";
      }
      case "execute": {
        const n = this.advance(m, a.wallet);
        if (!n) throw new Error("No ticket has matured yet: each waits for the first reading made after its commit.");
        return `Settled ${n} ticket${n === 1 ? "" : "s"}. The bounty is yours.`;
      }
      case "touch": {
        if (m.def.oracle.kind !== "pool") throw new Error("Only pool markets can be touched.");
        // the mock assumes the visitor holds an in-range dust position in the pool, as keepers do
        this.touch(m.src);
        return "Touched: two 1-unit burns a second apart wrote two observations at the live price.";
      }
      case "donate": {
        this.ensure(a.wallet);
        const value = BigInt(a.value);
        const bal = this.eth.get(a.wallet) ?? 0n;
        if (value <= 0n || value > bal) throw new Error("Not enough HYPE in the wallet.");
        // donate(side) reverts DeadSide on a side below MIN_LIVE_SUPPLY; a split is one donate per side
        for (const s of a.side === "both" ? ([0, 1] as const) : [a.side]) if (!this.live(m, s)) throw new Error(`${s === 0 ? "UP" : "DOWN"} has no live supply, so it takes no tips.`);
        this.eth.set(a.wallet, bal - value);
        if (a.side === "both") {
          m.pots[0] += value / 2n;
          m.pots[1] += value - value / 2n;
        } else m.pots[a.side] += value;
        this.event(m, "donate", a.wallet, { eth: value.toString(), ...(a.side === "both" ? {} : { side: a.side }) });
        return "Topped up. Deeper pots, bigger swings.";
      }
    }
  }

  /** The markets already on a coin, in listing order: a new listing there is their sibling. */
  marketsOn(coin: Address): MState[] {
    return this.markets.filter((m) => m.def.oracle.kind === "pool" && m.def.asset?.toLowerCase() === coin.toLowerCase());
  }

  /** Lists a market on a coin's canonical pool. A coin can carry several: a second one is a sibling with its own pots. */
  private list(coin: Address, wallet: Address): string {
    const c = COINS.find((x) => x.address.toLowerCase() === coin.toLowerCase());
    const on = this.marketsOn(coin);
    if (!c && !on.length) throw new Error("That coin isn't on this board's list.");
    if (c && (!c.pool || c.kind !== "memecoin")) throw new Error(c.reason ?? "This coin can't list.");
    const m = this.addMarket(on.length ? siblingDef(on[0]!.def, on.length) : defFromCoin(c!), this.t, true);
    this.event(m, "listed", wallet, {});
    return on.length ? `Another $${m.def.ticker} market is live, with its own empty pots.` : `$${m.def.ticker} is live.`;
  }

  /** The markets already on a feed, in listing order: a new listing there is their sibling. */
  marketsOnFeed(feed: Address): MState[] {
    return this.markets.filter((m) => m.feed?.toLowerCase() === feed.toLowerCase());
  }

  /** Lists a market on an allowlisted feed: a sibling of the markets already on it, or the feed's first. */
  private listFeed(feed: Address, wallet: Address): string {
    const on = this.marketsOnFeed(feed);
    const def = on.length ? siblingDef(on[0]!.def, on.length) : UNLISTED_FEEDS.find((d) => fakeAddress(`feed:${symbolOf(d)}`).toLowerCase() === feed.toLowerCase());
    if (!def) throw new Error("That feed isn't on this board's list.");
    const m = this.addMarket(def, this.t, true);
    this.event(m, "listed", wallet, {});
    return on.length ? `Another ${symbolOf(m.def)} market is live, with its own empty pots.` : `${symbolOf(m.def)} is live.`;
  }

  // ------------------------------------------------------------------ reads

  market(key: string): MState | undefined {
    return this.byKey.get(key.toLowerCase());
  }

  /** Every ticket a wallet owns that is still open, plus its recent fills and refunds. */
  ticketsOf(w: Address): SimTicket[] {
    const lw = w.toLowerCase();
    const out: SimTicket[] = [];
    for (const m of this.markets) {
      const { matured } = this.preview(m);
      m.tickets.forEach((t, i) => {
        if (t.owner.toLowerCase() === lw) out.push({ ...t, state: i < matured ? "matured" : "pending" });
      });
      for (const t of m.done) if (t.owner.toLowerCase() === lw && this.t - (t.filledAt ?? 0) < 6 * 3600) out.push(t);
    }
    return out.sort((a, b) => b.committedAt - a.committedAt);
  }

  balance(w: Address): bigint {
    return this.seen.has(w) ? (this.eth.get(w) ?? 0n) : FAUCET;
  }
}

/** A 24/5 feed's latest print before `t`: during a closure, about four hours before it began (near the 16:00 close). */
function lastPrint(hours: "24/7" | "24/5", t: number): number {
  if (isOpen(hours, t)) return t - 300;
  for (let h = Math.floor(t / 3600) * 3600; h > t - 8 * 86_400; h -= 3600) if (isOpen(hours, h - 1)) return h - 4 * 3600;
  return t - 300;
}

/** The id an asset's next market gets: its symbol for its first, then `SOL#2`, `SOL#3`… (keys, seeds and side tokens). */
export const siblingId = (ticker: string, existing: number) => (existing ? `${ticker}#${existing + 1}` : ticker);

/** Another market on a listed coin: the same pool, so the same oracle settings, with empty pots of its own. */
export function siblingDef(first: MarketDef, existing: number): MarketDef {
  return {
    ...first,
    id: siblingId(symbolOf(first), existing),
    pots: [0, 0],
    nav: [0.001, 0.001],
    activity: Math.max(2, first.activity / 3),
    bornH: 0,
    holders: [0, 0],
  };
}

/** A freshly listed coin: empty pots, so the first commit on either side sets the odds. */
export function defFromCoin(c: CoinDef): MarketDef {
  const p = c.pool!;
  const vol = p.depthEth > 40 ? 0.015 : p.depthEth > 10 ? 0.025 : 0.04;
  return {
    ticker: c.symbol,
    name: c.name,
    category: "memecoin" as Category,
    asset: c.address,
    vol,
    pots: [0, 0],
    nav: [0.001, 0.001],
    activity: Math.max(2, Math.min(20, p.depthEth / 3)),
    size: Math.max(0.01, Math.min(0.06, p.depthEth / 1000)),
    bornH: 0,
    holders: [0, 0],
    oracle: {
      kind: "pool",
      launchpad: p.launchpad,
      price0: p.price,
      depthEth: p.depthEth,
      lockedPct: p.lockedPct,
      // the factory raises the pool's cardinality at listing (the new slots fill as it writes)
      cardinality: Math.max(p.cardinality, MIN_CARDINALITY),
      swapP: Math.min(0.6, 0.02 + p.depthEth / 100),
      pushP: 0.004,
      pushSize: 0.05,
    },
  };
}
