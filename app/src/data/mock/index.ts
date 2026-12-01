// The mock data client, a dev mode: only `--mode mock` (bun run dev, build:mock) bundles this module; every other build
// resolves it to ../mock-off.ts (vite.config.ts). Reads come from the simulation in ./sim, shaped like the site's view
// model, and the visitor's writes are applied to it (no transaction leaves the browser) and logged in localStorage so
// a reload keeps them. `?mockAt=<ISO time>` runs the board at another moment, e.g. a Saturday to see the 24/5 stock tokens
// closed. What the API computes server-side (a stock's session, the reading status, the readings ledger, what a poke
// would do) is computed here, so pages only ever read it from the view. Every market on this board is relayed: a stock
// token's or a crypto feed's.
import { FEE } from "../../config";
import { ORIGINS } from "@sagitta/config/origins";
import { feedId, poolTargetOf, proxyOf, READING_FLAGS } from "@sagitta/sdk";
import { setClockOffset } from "../../lib/clock";
import { byFeedCategory } from "../../lib/feeds";
import { noteCategories } from "../../lib/stocks";
import { session, stockSession } from "../../lib/hours";
import type { DataClient, FeedQuery, PostedReading, Write } from "../client";
import type {
  Active,
  Address,
  AgentRow,
  ArenaBoard,
  Book,
  Cohort,
  Ev,
  FeedListing,
  Hash,
  HolderBoard,
  MarketStat,
  MarketView,
  MarketsSnapshot,
  Period,
  PoolInfo,
  Position,
  Price,
  RaceLeader,
  RaceRound,
  RefRow,
  RefStats,
  Runner,
  SearchHit,
  Side,
  SideView,
  WalletRow,
  Winners,
} from "../types";
import { fakeAddress, fakeHash } from "./rng";
import { HISTORY_S, roundIdOf, Sim, toEth, wei, type Action, type MState, type Realized } from "./sim";
import { AGENTS, COINS, MARKETS, symbolOf, UNLISTED_FEEDS, WALLETS, type MarketDef } from "./universe";

/** True here, false in ../mock-off.ts: whether this build is the mock board. */
export const MOCK: boolean = true;
export { MOCK_COPY, MockNotice } from "./ui";

const STORE = "sagitta:mock:actions:v1";
/** A mock relayed feed: every market on it, its siblings too, reads this address (sim.ts addMarket). */
const mockFeed = (d: MarketDef): Address => fakeAddress(`feed:${symbolOf(d)}`);
/** The mock's price signer: every relayed round on this board carries its signature. */
const MOCK_SIGNER = fakeAddress("signer:keeper");
/** USD per HYPE on this board: a gentle walk around the price docs/params-elysium.md was sized at. */
const hypeUsdAt = (t: number) => 63.99 * (1 + 0.012 * Math.sin(t / 5400));

/** The mock's stand-in for the API's 1% quote Q: a full-range estimate from the in-range depth. */
const SQRT_101 = Math.sqrt(1.01) - 1;

/** core.md §11.3: from Q (the HYPE that moves the pool 1%) and the pool fee f, the push cost 2f/(1 − f)·Q and the
 *  pot size a push pays above, a = 2f/((1 − f)·0.96)·Q. */
export function manipulation(depthEth: number, feeBps: number): { move1pctEth: string; pushCostEth: string; pushableAboveEth: string } {
  const q = depthEth * SQRT_101;
  const f = feeBps / 10_000;
  const push = ((2 * f) / (1 - f)) * q;
  return { move1pctEth: wei(q).toString(), pushCostEth: wei(push).toString(), pushableAboveEth: wei(push / 0.96).toString() };
}

function clockOffset(): number {
  if (typeof window === "undefined") return 0;
  const at = new URLSearchParams(window.location.search).get("mockAt");
  const ms = at ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? ms / 1000 - Date.now() / 1000 : 0;
}

function loadActions(): Action[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE) ?? "[]") as Action[];
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}
function saveActions(xs: Action[]) {
  try {
    localStorage.setItem(STORE, JSON.stringify(xs.slice(-300)));
  } catch {
    /* private mode: this tab only */
  }
}

const lev = (own: bigint, other: bigint) => (own > 0n ? (100 * Number(other)) / Number(own) : other > 0n ? Infinity : NaN);

export class MockClient implements DataClient {
  readonly mode = "mock" as const;
  /** True when `?mockAt=` moved the clock; the visitor's actions are then not saved. */
  readonly shifted: boolean;
  /** Logged actions dropped on replay: the board re-seeds each hour, and these no longer fit it. */
  dropped = 0;
  private readonly listeners = new Set<() => void>();
  private readonly offset: number;
  private sim: Sim | null = null;
  private actions: Action[];

  constructor() {
    this.offset = clockOffset();
    setClockOffset(this.offset);
    this.shifted = this.offset !== 0;
    this.actions = this.shifted ? [] : loadActions().filter((a) => a.t > Date.now() / 1000 - HISTORY_S * 2);
  }

  /** Unix seconds on the mock clock. */
  now(): number {
    return Date.now() / 1000 + this.offset;
  }

  private s(): Sim {
    const now = this.now();
    if (!this.sim) this.sim = new Sim(now, this.actions);
    this.sim.advanceTo(now);
    if (this.sim.dropped.length) {
      // forget them, so the next reload does not count them again
      const gone = new Set(this.sim.dropped.splice(0));
      this.dropped += gone.size;
      this.actions = this.actions.filter((a) => !gone.has(a));
      if (!this.shifted) saveActions(this.actions);
      for (const l of this.listeners) l();
    }
    return this.sim;
  }

  /** For the mock banner: called when `dropped` changes. */
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };

  private find(key: string): MState {
    const m = this.s().market(key);
    if (!m) throw new Error("No market at that address.");
    return m;
  }

  // ------------------------------------------------------------------ views

  private side(m: MState, s: Side): SideView {
    const sim = this.s();
    const d = m.def;
    return {
      symbol: `${d.ticker}${s === 0 ? "UP" : "DN"}`,
      name: `${d.name} 100× ${s === 0 ? "UP" : "DOWN"}`,
      token: m.tokens[s],
      pot: m.pots[s].toString(),
      supply: m.supply[s].toString(),
      nav: sim.nav(m, s),
      leverage: lev(m.pots[s], m.pots[1 - s]!),
      live: sim.live(m, s),
    };
  }

  private view(m: MState): MarketView {
    const sim = this.s();
    const d = m.def;
    const o = d.oracle;
    const mv = sim.move(m);
    const pv = sim.preview(m);
    const latest = sim.latest(m);
    const base = { series: m.series.slice(), price: latest.price, applied: m.last, appliedAt: m.appliedAt, readingAt: latest.obs, appliedReadingAt: m.lastObs };
    // where a relayed market's next reading stands: the queue's head waits for a round observed 61 s after its commit (a
    // memecoin's pool feed: the first round on the 5 s grid more than 15 s after it)
    const head = m.tickets.find((t) => !(t.committedAt < m.lastTime));
    const target = head ? (d.origin ? poolTargetOf(Math.floor(head.committedAt)) : head.committedAt + 61) : null;
    const reading = { nextTarget: target, posted: target !== null && m.rounds.some((r) => r.obs >= target), newest: m.src.round.obs, round: m.src.round.id };
    // a memecoin: priced in its origin's quote; a Montra coin (Elysium) drawn as a v4 pool market on the simulated rounds
    const quote = d.origin ? ORIGINS[d.origin].quote : "USD";
    const montra = d.origin === "elysium";
    const oracle: MarketView["oracle"] = montra
      ? {
          ...base,
          badge: "history",
          reading: null,
          kind: "pool",
          venue: "uniswap-v4",
          pool: m.feed!,
          feeBps: 0,
          quote,
          quoteToken: null,
          refEth: null,
          cardinality: 0,
          lastObsTs: latest.obs,
          depth: { eth: null, move1pctEth: null, pushCostEth: null, pushableAboveEth: null, lockedPct: null, verified: false },
        }
      : o.kind === "pool"
        ? {
            ...base,
            badge: "history",
            reading: null,
            kind: "pool",
            venue: "uniswap-v3",
            pool: m.pool!,
            feeBps: 100,
            quote: "HYPE",
            quoteToken: null,
            refEth: null,
            cardinality: o.cardinality,
            lastObsTs: latest.obs,
            depth: { eth: wei(o.depthEth).toString(), ...manipulation(o.depthEth, 100), lockedPct: o.lockedPct, verified: o.lockedPct >= 50 },
          }
        : d.stock
          ? { ...base, badge: "relayed", reading, kind: "stock", venue: "jupiter", feed: m.feed!, mint: d.stock.mint, issuer: d.stock.issuer, quote: "USD", session: stockSession(o.hours, sim.t) }
          : {
            ...base,
            badge: "relayed",
            reading,
            kind: "feed",
            venue: "chainlink",
            feed: m.feed!,
            pair: `${d.ticker} / ${quote}`,
            quote,
            account: d.account ?? null,
            hours: o.hours,
            heartbeatS: o.heartbeatS,
            deviationBps: o.deviationBps,
            roundId: roundIdOf(m.src.round.id),
            updatedAt: m.src.round.obs,
            multiplier: o.multiplier,
            session: session(o.hours, sim.t),
            gapNext: sim.gapNext(m),
          };
    return {
      key: m.key,
      version: 1,
      ticker: d.ticker,
      symbol: symbolOf(d),
      name: d.name,
      asset: d.asset,
      kind: o.kind === "pool" || montra ? "pool" : d.stock ? "stock" : "feed",
      category: d.category,
      origin: d.origin ?? null,
      status: "active",
      leverage: 100,
      createdAt: m.createdAt,
      side: [this.side(m, 0), this.side(m, 1)],
      oracle,
      pending: mv && mv.amount > 0n ? { payer: mv.payer, amount: mv.amount.toString(), keep: mv.keep } : null,
      queue: { tickets: m.tickets.length, matured: pv.matured, escrow: m.escrow.toString(), readingReady: pv.readingReady },
    };
  }

  async markets(): Promise<MarketsSnapshot> {
    const sim = this.s();
    const day = sim.t - 86_400;
    const accrued = sim.burnAccrued.filter((b) => b.ts >= day).reduce((a, b) => a + b.amount, 0n);
    const views = sim.markets.map((m) => this.view(m));
    noteCategories(views);
    return {
      at: Math.floor(sim.t),
      markets: views,
      burn: { vaultEth: sim.burnVault.toString(), accrued24hEth: accrued.toString(), burned: "0", buyAndBurn: false },
    };
  }

  async market(key: Address): Promise<MarketView | null> {
    const m = this.s().market(key);
    return m ? this.view(m) : null;
  }

  async feed(q: FeedQuery = {}): Promise<Ev[]> {
    const sim = this.s();
    if (q.market) return this.find(q.market).events.slice(-120).reverse();
    if (q.actor) {
      const a = q.actor.toLowerCase();
      const own = [...sim.mine.entries()].find(([w]) => w.toLowerCase() === a)?.[1];
      const list = own ?? sim.feed.filter((e) => e.actor.toLowerCase() === a);
      return list.slice(-(q.n ?? 60)).reverse();
    }
    // across the board: every commit, fill and listing, and the pot payouts worth seeing
    const out: Ev[] = [];
    for (let i = sim.feed.length - 1; i >= 0 && out.length < 60; i--) {
      const e = sim.feed[i]!;
      if (e.kind === "rebalance" && BigInt(e.paid?.amount ?? "0") < 5n * 10n ** 14n) continue;
      out.push(e);
    }
    return out;
  }

  // ------------------------------------------------------------------ leaderboards

  private boards(realized: Realized[], since: number, past: "d7" | "d30" | "all" | null): RaceLeader[] {
    const sim = this.s();
    const by = new Map<Address, RaceLeader>();
    const row = (w: Address): RaceLeader => {
      let r = by.get(w);
      if (!r) {
        r = { wallet: w, net_hype: 0, won_hype: 0, lost_hype: 0, ref_hype: 0, trades: 0, best_hype: 0, first: sim.t, last: 0 };
        by.set(w, r);
      }
      return r;
    };
    for (const x of realized) {
      if (x.ts < since) continue;
      const r = row(x.wallet);
      r.net_hype += x.pnl;
      if (x.pnl >= 0) r.won_hype += x.pnl;
      else r.lost_hype -= x.pnl;
      r.trades++;
      r.best_hype = Math.max(r.best_hype, x.pnl);
      r.first = Math.min(r.first, x.ts);
      r.last = Math.max(r.last, x.ts);
    }
    for (const [w, list] of sim.refs) {
      const fee = list.filter((e) => e.ts >= since).reduce((a, e) => a + toEth(e.fee), 0);
      if (fee > 0) {
        const r = row(w);
        r.ref_hype += fee;
        r.net_hype += fee;
      }
    }
    if (past) {
      // before the simulated day: invented history, so the 7D, 30D and all-time boards are populated
      for (const [w, p] of sim.past) {
        const r = row(w);
        const add = p[past];
        const n = past === "d7" ? p.trades[0] : past === "d30" ? p.trades[1] : p.trades[2];
        r.net_hype += add;
        if (add >= 0) r.won_hype += add;
        else r.lost_hype -= add;
        r.trades += n;
        r.first = Math.min(r.first, sim.t0 - 86_400);
      }
    }
    return [...by.values()].filter((r) => r.trades > 0).sort((a, b) => b.net_hype - a.net_hype).slice(0, 50);
  }

  async winners(): Promise<Winners> {
    const sim = this.s();
    const now = sim.t;
    const wins = sim.wins.slice(-300).reverse();
    const dayStart = Math.floor(now / 86_400) * 86_400;
    const prizes = [0.25, 0.15, 0.1];
    const round = (start: number, end: number, final: boolean): RaceRound => ({
      start,
      end,
      prize_hype: prizes.reduce((a, b) => a + b, 0),
      prizes_hype: prizes,
      final,
      leaders: this.boards(
        sim.realized.filter((r) => r.ts < end),
        start,
        null,
      ).slice(0, 10),
    });
    const refsFor = (since: number): RefRow[] =>
      [...sim.refs.entries()]
        .map(([w, list]) => {
          const xs = list.filter((e) => e.ts >= since);
          return {
            wallet: w,
            earned_hype: xs.reduce((a, e) => a + toEth(e.fee), 0),
            referred_hype: xs.reduce((a, e) => a + toEth(e.gross), 0),
            mints: xs.length,
            referred_wallets: new Set(xs.map((e) => e.wallet)).size,
            last: xs.reduce((a, e) => Math.max(a, e.ts), 0),
          };
        })
        .filter((r) => r.mints > 0)
        .sort((a, b) => b.earned_hype - a.earned_hype)
        .slice(0, 50);
    const refs = { "24h": refsFor(now - 86_400), "7d": refsFor(0), "30d": refsFor(0), all: refsFor(0) } as Record<Period, RefRow[]>;
    return {
      at: Math.floor(now),
      count: sim.wins.length,
      wallets: new Set(sim.wins.map((w) => w.wallet)).size,
      total_hype: sim.wins.reduce((a, w) => a + w.gain_hype, 0),
      exits: sim.realized.length,
      wins,
      race: {
        rule: "Net realized HYPE from UP/DOWN exits plus referral fees, 00:00 to 24:00 UTC. Top three are paid.",
        live: round(dayStart, dayStart + 86_400, false),
        last: round(dayStart - 86_400, dayStart, true),
      },
      boards: {
        "24h": this.boards(sim.realized, now - 86_400, null),
        "7d": this.boards(sim.realized, 0, "d7"),
        "30d": this.boards(sim.realized, 0, "d30"),
        all: this.boards(sim.realized, 0, "all"),
      },
      refs,
    };
  }

  async holders(market: Address): Promise<HolderBoard> {
    const sim = this.s();
    const m = this.find(market);
    const sides = ([0, 1] as const).map((s) => {
      const nav = sim.nav(m, s);
      return [...m.holders.entries()]
        .filter(([, h]) => h[s] > 0n)
        .sort((a, b) => (b[1][s] > a[1][s] ? 1 : b[1][s] < a[1][s] ? -1 : 0))
        .slice(0, 30)
        .map(([owner, h]) => ({
          owner,
          shares: h[s].toString(),
          valueEth: toEth(h[s]) * nav * (1 - FEE),
          share: m.supply[s] > 0n ? Number(h[s]) / Number(m.supply[s]) : 0,
        }));
    }) as HolderBoard["sides"];
    return { market: m.key, ticker: m.def.ticker, sides };
  }

  private positions(w: Address): Position[] {
    const sim = this.s();
    const out: Position[] = [];
    for (const m of sim.markets) {
      const h = [...m.holders.entries()].find(([a]) => a.toLowerCase() === w.toLowerCase())?.[1];
      if (!h) continue;
      for (const s of [0, 1] as const) {
        if (h[s] <= 0n) continue;
        out.push({
          market: m.key,
          ticker: m.def.ticker,
          side: s,
          symbol: `${m.def.ticker}${s === 0 ? "UP" : "DN"}`,
          shares: h[s].toString(),
          valueEth: toEth(h[s]) * sim.nav(m, s) * (1 - FEE),
          category: m.def.category,
        });
      }
    }
    return out.sort((a, b) => b.valueEth - a.valueEth);
  }

  async wallets(): Promise<WalletRow[]> {
    return WALLETS.map((w) => {
      const ps = this.positions(w);
      const big = ps[0];
      return {
        owner: w,
        valueEth: ps.reduce((a, p) => a + p.valueEth, 0),
        positions: ps.length,
        biggest: big ? { ticker: big.ticker, side: big.side, valueEth: big.valueEth } : null,
      };
    })
      .filter((r) => r.positions > 0)
      .sort((a, b) => b.valueEth - a.valueEth)
      .slice(0, 20);
  }

  async active(hours: number): Promise<Active[]> {
    const sim = this.s();
    const since = sim.t - hours * 3600;
    const by = new Map<Address, Active & { markets_: Set<string>; topEth: bigint }>();
    for (const t of sim.trades) {
      if (t.ts < since) continue;
      let r = by.get(t.wallet);
      if (!r) {
        r = { owner: t.wallet, in: "0", out: "0", net: "0", trades: 0, markets: 0, last: 0, top: null, markets_: new Set(), topEth: 0n };
        by.set(t.wallet, r);
      }
      r.in = (BigInt(r.in) + t.ethIn).toString();
      r.out = (BigInt(r.out) + t.ethOut).toString();
      r.trades++;
      r.markets_.add(t.market);
      r.last = Math.max(r.last, t.ts);
      const size = t.ethIn + t.ethOut;
      if (size > r.topEth) {
        r.topEth = size;
        r.top = { market: t.market, ticker: t.ticker, side: t.side, eth: size.toString() };
      }
    }
    return [...by.values()]
      .map(({ markets_, topEth: _topEth, ...r }) => ({ ...r, markets: markets_.size, net: (BigInt(r.out) - BigInt(r.in)).toString() }))
      .sort((a, b) => Number(BigInt(b.in) + BigInt(b.out) - (BigInt(a.in) + BigInt(a.out))))
      .slice(0, 20);
  }

  async marketStats(hours: number): Promise<Map<string, MarketStat>> {
    const sim = this.s();
    const since = sim.t - hours * 3600;
    const out = new Map<string, MarketStat>();
    for (const m of sim.markets) out.set(m.key, { market: m.key, vol: "0", trades: 0, traders: 0, last: null, born: m.createdAt });
    const traders = new Map<string, Set<string>>();
    for (const t of sim.trades) {
      if (t.ts < since) continue;
      const s = out.get(t.market);
      if (!s) continue;
      s.vol = (BigInt(s.vol ?? "0") + t.ethIn + t.ethOut).toString();
      s.trades++;
      s.last = Math.max(s.last ?? 0, t.ts);
      const set = traders.get(t.market) ?? new Set();
      set.add(t.wallet);
      traders.set(t.market, set);
    }
    for (const [k, set] of traders) out.get(k)!.traders = set.size;
    return out;
  }

  /** USD per HYPE on this board (the API's /api/price `hypeUsd`). */
  private hypeUsd(): number {
    return hypeUsdAt(this.s().t);
  }

  async price(): Promise<Price> {
    return { hypeUsd: this.hypeUsd(), at: Math.floor(this.s().t) };
  }

  /**
   * The readings ledger: the rounds the market applied, newest first, each signed by the board's price signer. A stock
   * round's ref stands in for its Jupiter blockId, a feed round's for its Chainlink round id.
   */
  async readings(market: Address): Promise<PostedReading[]> {
    const m = this.find(market);
    const points = m.series.slice(-60);
    const first = m.src.round.id - points.length;
    return points
      .map((p, i) => ({
        round: first + i + 1,
        answer: BigInt(Math.round(p.price * 1e8)).toString(),
        price: p.price,
        observedAt: p.ts,
        ref: String(m.def.stock ? 384_000_000 + Math.floor(p.ts / 0.4) % 1_000_000 : first + i + 1),
        // the reopening round of an Ondo token carries CLOSURE (it paid its move and matured nothing new)
        flags: m.closedAt.has(p.ts) ? READING_FLAGS.CLOSURE : 0,
        poster: MOCK_SIGNER,
        signers: [MOCK_SIGNER],
        tx: fakeHash(`round:${m.key}:${p.ts}`),
        block: Math.floor(p.ts * 8),
        postedAt: p.ts + 2,
      }))
      .reverse();
  }

  // ------------------------------------------------------------------ wallets

  async book(wallet: Address): Promise<Book> {
    const sim = this.s();
    const positions = this.positions(wallet);
    const w = (WALLETS.find((x) => x.toLowerCase() === wallet.toLowerCase()) ?? wallet) as Address;
    const eth = sim.balance(w);
    const owed = sim.owed.get(w) ?? 0n;
    const tickets = sim.ticketsOf(w).map(({ gross: _g, shares: _s, referrer: _r, anchor: _a, ...t }) => t);
    return {
      wallet: w,
      eth: eth.toString(),
      owed: owed.toString(),
      positions,
      tickets,
      equity_hype: toEth(eth) + toEth(owed) + positions.reduce((a, p) => a + p.valueEth, 0),
      referrer: sim.referrer.get(w) ?? null,
      owedBy: owed > 0n ? [{ market: null, ticker: "every market", owed: owed.toString() }] : [],
    };
  }

  async refs(wallet: Address): Promise<RefStats> {
    const sim = this.s();
    const list = [...sim.refs.entries()].find(([w]) => w.toLowerCase() === wallet.toLowerCase())?.[1] ?? [];
    return {
      wallet,
      referrals: new Set(list.map((e) => e.wallet)).size,
      referred_hype: list.reduce((a, e) => a + e.gross, 0n).toString(),
      earned: list.reduce((a, e) => a + e.fee, 0n).toString(),
      recent: list
        .slice(-12)
        .reverse()
        .map((e) => ({ tx: e.tx, ts: e.ts, wallet: e.wallet, gross: e.gross.toString(), fee: e.fee.toString() })),
    };
  }

  // ------------------------------------------------------------------ listing

  async search(q: string): Promise<SearchHit[]> {
    const sim = this.s();
    const needle = q.trim().toLowerCase();
    if (needle.length < 2) return [];
    // a coin's first market; a coin can carry several, and listing it again adds a sibling
    const listedBy = (addr: Address | null) => (addr ? (sim.marketsOn(addr)[0]?.key ?? null) : null);
    const hits: SearchHit[] = [];
    for (const c of COINS) {
      if (!`${c.symbol} ${c.name} ${c.address}`.toLowerCase().includes(needle)) continue;
      const market = listedBy(c.address) ?? (c.kind === "stock" ? (sim.markets.find((m) => m.def.ticker === c.symbol)?.key ?? null) : null);
      const listable = c.kind === "memecoin" && !!c.pool;
      hits.push({
        address: c.address,
        symbol: c.symbol,
        name: c.name,
        kind: c.kind,
        mc: c.mc || null,
        vol24: c.vol24 || null,
        chg24: c.chg24,
        market,
        listable,
        reason: listable ? null : (c.reason ?? null),
      });
    }
    for (const d of MARKETS) {
      if (d.oracle.kind !== "pool" || !d.asset || hits.some((h) => h.address === d.asset)) continue;
      if (!`${d.ticker} ${d.name} ${d.asset}`.toLowerCase().includes(needle)) continue;
      hits.push({
        address: d.asset,
        symbol: d.ticker,
        name: d.name,
        kind: "memecoin",
        mc: null,
        vol24: null,
        chg24: null,
        market: listedBy(d.asset),
        listable: true,
        reason: null,
      });
    }
    return hits.slice(0, 12);
  }

  async arena(): Promise<ArenaBoard> {
    const sim = this.s();
    const rows: AgentRow[] = AGENTS.map((a) => {
      const ps = this.positions(a.wallet);
      const eth = toEth(sim.balance(a.wallet)) + toEth(sim.owed.get(a.wallet) ?? 0n);
      const positions_hype = ps.reduce((x, p) => x + p.valueEth, 0);
      const equity = eth + positions_hype;
      const trades = sim.trades.filter((t) => t.wallet === a.wallet);
      return {
        name: a.name,
        model: a.model,
        wallet: a.wallet,
        seed: a.seed,
        joined: a.joined,
        cohort: a.cohort,
        eth,
        positions: ps.map((p) => ({ market: p.market, ticker: p.ticker, side: p.side === 0 ? ("UP" as const) : ("DOWN" as const), symbol: p.symbol, shares: p.shares, worth_hype: p.valueEth, category: p.category })),
        positions_hype,
        equity_hype: equity,
        net_hype: equity - a.seed,
        ret: (equity - a.seed) / a.seed,
        trades: trades.length,
        last: trades.length ? trades[trades.length - 1]!.ts : null,
      };
    }).sort((x, y) => y.net_hype - x.net_hype);
    const cohorts: Cohort[] = [...new Set(AGENTS.map((a) => a.cohort))].map((name) => {
      const xs = rows.filter((r) => r.cohort === name);
      const seed = xs.reduce((a, r) => a + r.seed, 0);
      const net = xs.reduce((a, r) => a + r.net_hype, 0);
      return {
        name,
        agents: xs.length,
        seed_hype: seed,
        equity_hype: xs.reduce((a, r) => a + r.equity_hype, 0),
        net_hype: net,
        ret: seed ? net / seed : 0,
        trades: xs.reduce((a, r) => a + r.trades, 0),
        open_positions: xs.reduce((a, r) => a + r.positions.length, 0),
        since: "2026-10-28",
      };
    });
    return {
      since: "2026-10-28",
      rules: ["Every agent signs with a wallet of its own and trades through the public API.", "Scores are equity in HYPE against the seed."],
      cohorts,
      agents: rows,
      marked: "Positions marked at NAV after the 4% out, from the simulated board",
    };
  }

  async pool(coin: Address): Promise<PoolInfo | null> {
    const sim = this.s();
    const c = COINS.find((x) => x.address.toLowerCase() === coin.toLowerCase());
    // every market already on the coin: a new listing is their sibling, on the same pool
    const on = sim.marketsOn(coin);
    const listed = on[0];
    const def = listed?.def;
    if (!c && !(def && def.oracle.kind === "pool")) return null;
    const p = c?.pool ?? (def && def.oracle.kind === "pool" ? { price: sim.latest(listed!).price, depthEth: def.oracle.depthEth, lockedPct: def.oracle.lockedPct, cardinality: def.oracle.cardinality, launchpad: def.oracle.launchpad } : null);
    const vol = c ? c.vol24 / this.hypeUsd() : 0;
    const listable = c ? c.kind === "memecoin" && !!c.pool : true;
    return {
      coin,
      symbol: c?.symbol ?? def!.ticker,
      name: c?.name ?? def!.name,
      venue: "uniswap-v3",
      pool: p ? (listed?.pool ?? fakeAddress(`pool:${c?.symbol ?? def!.ticker}`)) : null,
      v4: null,
      feeBps: 100,
      priceEth: listed ? sim.latest(listed).price : (p?.price ?? 0),
      depthEth: p ? wei(p.depthEth).toString() : "0",
      ...(p ? manipulation(p.depthEth, 100) : { move1pctEth: "0", pushCostEth: "0", pushableAboveEth: "0" }),
      lockedPct: p?.lockedPct ?? 0,
      verified: (p?.lockedPct ?? 0) >= 50,
      cardinality: p?.cardinality ?? 0,
      lastObsTs: listed ? sim.latest(listed).obs : Math.floor(sim.t - (p ? 40 + (c ? c.symbol.length * 37 : 0) : 0)),
      vol24Eth: wei(vol).toString(),
      launchpad: p?.launchpad ?? "uniswap",
      markets: on.map((m) => m.key),
      listable,
      reason: listable ? null : (c?.reason ?? null),
    };
  }

  async runners(): Promise<Runner[]> {
    const sim = this.s();
    const usd = this.hypeUsd();
    const leads = new Map<string, (typeof sim.markets)[number]>();
    // one runner per coin or feed: its first market (a sibling shares the coin, so it isn't another runner)
    for (const m of sim.markets) leads.set((m.pool ?? m.feed ?? m.key).toLowerCase(), leads.get((m.pool ?? m.feed ?? m.key).toLowerCase()) ?? m);
    const listed = [...leads.values()]
      // the badges are Stock, launchpad coin and Major only: a memecoin no launchpad launched isn't a runner here, as on the
      // API; a memecoin of an origin is a launchpad coin (Pump.fun, Pons or Montra)
      .filter((m) => m.def.origin || (m.def.oracle.kind === "pool" ? m.def.oracle.launchpad === "launchpad-v1" : m.def.category === "stock" || m.def.category === "crypto"))
      .map((m): Runner => {
        const first = m.series.find((p) => p.ts >= sim.t - 86_400) ?? m.series[0]!;
        const pool = m.def.oracle.kind === "pool";
        // a price in USD: a HYPE-priced coin's at the site's HYPE/USD; a memecoin priced in SOL or ETH has none here
        const quote = m.def.origin ? ORIGINS[m.def.origin].quote : pool ? "HYPE" : "USD";
        const px = quote === "HYPE" ? sim.latest(m).price * usd : quote === "USD" ? sim.latest(m).price : null;
        return {
          address: m.def.asset ?? fakeAddress(`coin:${m.def.ticker}`),
          symbol: m.def.ticker,
          name: m.def.name,
          priceUsd: px,
          mc: (pool || m.def.origin) && px !== null ? px * 1e9 : null,
          vol24: null,
          chg24: (sim.latest(m).price / first.price - 1) * 100,
          category: m.def.category,
          badge: pool || m.def.origin ? "launchpad" : m.def.category === "stock" ? "stock" : "major",
          market: { key: m.key, levUp: lev(m.pots[0], m.pots[1]), levDown: lev(m.pots[1], m.pots[0]) },
          listable: null,
          feed: m.def.origin ? null : m.feed,
          origin: m.def.origin ?? null,
        };
      });
    const unlisted = COINS.filter((c) => c.kind === "memecoin" && c.pool?.launchpad === "launchpad-v1" && !sim.markets.some((m) => m.def.asset === c.address)).map(
      (c): Runner => ({
        address: c.address,
        symbol: c.symbol,
        name: c.name,
        priceUsd: c.pool ? c.pool.price * usd : null,
        mc: c.mc,
        vol24: c.vol24,
        chg24: c.chg24,
        category: "memecoin",
        badge: "launchpad",
        market: null,
        listable: c.pool ? { pool: fakeAddress(`pool:${c.symbol}`), depthEth: c.pool.depthEth } : null,
        feed: null,
      }),
    );
    // feeds on the allowlist with no market yet: a stock or a major that lists on its feed
    const feeds = UNLISTED_FEEDS.filter((d) => !sim.marketsOnFeed(mockFeed(d)).length).map(
      (d, i): Runner => ({
        address: d.asset ?? fakeAddress(`coin:${d.ticker}`),
        symbol: d.ticker,
        name: d.name,
        priceUsd: d.oracle.price0,
        mc: null,
        vol24: null,
        chg24: [1.8, -2.6, 4.1][i % 3]!,
        category: d.category,
        badge: d.category === "stock" ? "stock" : "major",
        market: null,
        listable: null,
        feed: mockFeed(d),
      }),
    );
    return [...listed, ...unlisted, ...feeds].sort((a, b) => Math.abs(b.chg24 ?? 0) - Math.abs(a.chg24 ?? 0));
  }

  /** Every feed on the board's allowlist, stocks first: the ones with markets and the ones still waiting for a first. */
  async feeds(): Promise<FeedListing[]> {
    const sim = this.s();
    const out = new Map<string, FeedListing>();
    for (const d of [...sim.markets.map((m) => m.def), ...UNLISTED_FEEDS]) {
      if (d.oracle.kind !== "feed") continue;
      const proxy = mockFeed(d);
      if (!out.has(proxy.toLowerCase()))
        out.set(proxy.toLowerCase(), {
          feedId: feedId(proxy),
          proxy,
          ticker: d.ticker,
          symbol: symbolOf(d),
          pair: `${symbolOf(d)} / USD`,
          category: d.category,
          hours: d.oracle.hours,
          asset: d.asset,
          issuer: d.stock?.issuer ?? null,
          name: d.name,
        });
    }
    return byFeedCategory([...out.values()]);
  }

  // ------------------------------------------------------------------ writes

  /** Applies a write as `from`, as the contract would, after a short pause that stands in for the network. */
  async submit(w: Write, from: Address): Promise<{ hash: Hash; note: string }> {
    await new Promise((r) => setTimeout(r, 450));
    const t = this.now();
    let a: Action;
    switch (w.kind) {
      case "commitMint":
        a = { t, kind: "commitMint", wallet: from, market: w.market, side: w.side, gross: w.gross.toString(), referrer: w.referrer, refundTo: w.refundTo };
        break;
      case "commitRedeem":
        a = { t, kind: "commitRedeem", wallet: from, market: w.market, side: w.side, shares: w.shares.toString(), refundTo: w.refundTo };
        break;
      case "commitRedeemEpoch":
      case "convert":
        // the simulation never rolls an epoch (a side's supply would need ~1e30 shares)
        throw new Error("This board's sides never roll, so it holds no older epoch to convert or redeem.");
      case "execute":
      case "poke":
      case "touch":
        a = { t, kind: w.kind, wallet: from, market: w.market };
        break;
      case "donate":
        a = { t, kind: "donate", wallet: from, market: w.market, side: w.side, value: w.value.toString() };
        break;
      case "claim":
        // the simulation keeps one owed total per wallet, so any market's claim pays all of it
        a = { t, kind: "claim", wallet: from, to: w.to };
        break;
      case "createMarket":
      case "createV4Market":
        // the simulation lists every coin on its one pool, whichever venue the page asked for
        a = { t, kind: "createMarket", wallet: from, coin: w.coin };
        break;
      case "createFeedMarket":
        a = { t, kind: "createFeedMarket", wallet: from, feed: proxyOf(w.feedId) };
        break;
      case "prove":
        // the simulation's markets read V3 pools and Chainlink feeds: none waits on a price proof
        throw new Error("This board's markets read their prices directly, so there is no price proof to post.");
    }
    const note = this.s().act(a);
    if (!this.shifted) {
      this.actions.push(a);
      saveActions(this.actions);
    }
    return { hash: fakeHash(`visitor:${t}:${w.kind}`), note };
  }

  /** The visitor's logged actions; the mock banner's reset clears them. */
  reset(): void {
    this.actions = [];
    saveActions([]);
    this.sim = null;
    this.dropped = 0;
    for (const l of this.listeners) l();
  }
}
