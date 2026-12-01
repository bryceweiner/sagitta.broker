// The trading-terminal pieces shared by the board, the market page and the leaderboard: the market strip, the oracle
// chart (wordmark behind the line, range chips, live trade chips floating up), "your PnL", the house rules, wallet
// avatars, the sort chips, the trader lists and the market switcher. Everything is drawn from polled data. The
// switcher puts a market's siblings (other markets on its coin, its stock ticker or its feed) first, labelled, and the all-markets sheet
// groups them under their lead; each shows its version, listing age, address tag and own pots.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAccount } from "wagmi";
import { HYPE } from "@sagitta/copy";
import { slugTag } from "@sagitta/sdk";
import { client, SIDE, type Ev, type MarketStat, type MarketView, type Period, type Pt, type Win } from "../data";
import { usePoll } from "../hooks";
import { usePrices } from "../hooks/price";
import { nowSec } from "../lib/clock";
import { age, hype, hypeNum, hypeWei, lev, quoteLabel, shares, short, usdShort } from "../lib/format";
import { oracleTag, pots, relation, siblingGroups, siblingsOf, siblingTag, sortMarkets, SORTS, type Sort } from "../lib/order";
import { chartLine, windowed } from "../lib/chart";
import { realizedFrom } from "../lib/pnl";
import { stockName, tickerFor, tickerOf } from "../lib/stocks";
import { markKind, SideWord, TokenMark } from "./Brand";
import { SessionChip, StockBadge, StockName } from "./Stock";
import { OriginBadge } from "./Origin";
import { WalletButton } from "./bits";
import { RefPrice } from "./V4";
import { Delta, Flash } from "./Pulse";

const reduced = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------------------------------------------------------------- market header

const spanLabel = (secs: number) => (secs >= 5400 ? `${Math.round(secs / 3600)}h` : `${Math.max(1, Math.round(secs / 60))}m`);
/** The best payout on offer right now: the thin side's leverage. */
export const bestLev = (v: MarketView) => {
  const xs = v.side.map((s) => s.leverage).filter((x) => !Number.isNaN(x));
  return xs.length ? Math.max(...xs) : NaN;
};
/** The newest reading against the last applied one: the move the next poke prices in. */
export const sinceReading = (v: MarketView) => (v.oracle.applied > 0 ? v.oracle.price / v.oracle.applied - 1 : 0);

/** The move over the last `secs` of applied readings, to the newest reading (the whole series when it is shorter). */
export function moveOver(v: MarketView, secs = 3600): number {
  const ps = v.oracle.series;
  const last = ps[ps.length - 1];
  if (!last) return 0;
  const from = ps.find((p) => p.ts >= last.ts - secs) ?? ps[0]!;
  return from.price > 0 ? v.oracle.price / from.price - 1 : 0;
}

/** A price in the market's own quote: HYPE per coin for pool markets (or their quote token), USD for feeds. */
export function Mark({ v, x }: { v: MarketView; x?: number }) {
  const px = usePrices();
  return <>{px.quote(x ?? v.oracle.price, v.oracle.quote)}</>;
}

/**
 * The market strip: coin and its best payout, the mark (the newest reading), the move since the last applied reading,
 * 24h volume, the window's high and low, and when it was listed. `children` trails it (pills, actions).
 */
export function MarketBar({ v, stat, to, children }: { v: MarketView; stat?: MarketStat | null; to?: string; children?: ReactNode }) {
  const px = usePrices();
  const chg = moveOver(v, 3600);
  const dir = chg > 1e-9 ? "up" : chg < -1e-9 ? "down" : "";
  // the high and low of what the chart draws (lib/chart.ts)
  const ps = chartLine(v).line;
  const span = ps.length >= 2 ? ps[ps.length - 1]!.ts - ps[0]!.ts : 0;
  const hi = ps.length ? Math.max(...ps.map((p) => p.price)) : null;
  const lo = ps.length ? Math.min(...ps.map((p) => p.price)) : null;
  const id = (
    <>
      <TokenMark ticker={v.ticker} kind={markKind(v)} size={30} />
      <b className="mbar-tick">{tickerOf(v)}</b>
      <span className="muted">/{quoteLabel(v.oracle.quote)}</span>
      <StockBadge v={v} />
      <OriginBadge v={v} />
      <StockName v={v} className="mbar-co" />
      <SessionChip v={v} />
      <span className="lev-pill num" title="Highest multiple on this market now: the lighter side's leverage">
        {lev(bestLev(v))}
      </span>
    </>
  );
  return (
    <div className="mbar">
      {to ? (
        <Link to={to} className="mbar-id">
          {id}
        </Link>
      ) : (
        <div className="mbar-id">{id}</div>
      )}
      <div className="mbar-cells">
        <div className="mbar-cell">
          <span
            className="micro"
            title={v.v4 ? "The pool's newest proven price, never its live price" : v.kind === "pool" ? "The pool's newest stored observations, never its live price" : "The latest relayed reading"}
          >
            Mark
          </span>
          <Flash watch={v.oracle.price} className={`num mark ${dir}`}>
            <Mark v={v} />
          </Flash>
          <RefPrice v={v} />
        </div>
        <div className="mbar-cell">
          <span className="micro">1h</span>
          <Delta x={chg} dp={2} />
        </div>
        <div className="mbar-cell">
          <span className="micro">24h vol</span>
          <b className="num">{stat?.vol ? hypeWei(stat.vol, 2) : "—"}</b>
        </div>
        <div className="mbar-cell hide-sm">
          <span className="micro">{span ? `${spanLabel(span)} high` : "High"}</span>
          <b className="num">{hi !== null ? <Mark v={v} x={hi} /> : "—"}</b>
        </div>
        <div className="mbar-cell hide-sm">
          <span className="micro">{span ? `${spanLabel(span)} low` : "Low"}</span>
          <b className="num">{lo !== null ? <Mark v={v} x={lo} /> : "—"}</b>
        </div>
        <div className="mbar-cell hide-sm">
          <span className="micro">Pots</span>
          <b className="num">{usdShort(px.weiUsd(BigInt(v.side[0].pot) + BigInt(v.side[1].pot)))}</b>
        </div>
        <div className="mbar-cell hide-md">
          <span className="micro">Listed</span>
          <b className="num">{age(stat?.born ?? v.createdAt)} ago</b>
        </div>
      </div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- chart

const RANGES: { id: string; label: string; secs: number }[] = [
  { id: "15m", label: "15m", secs: 900 },
  { id: "1h", label: "1h", secs: 3600 },
  { id: "4h", label: "4h", secs: 14_400 },
  { id: "all", label: "All", secs: Infinity },
];
const hhmm = (ts: number, secs: boolean) =>
  new Date(ts * 1000).toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", ...(secs ? { second: "2-digit" } : {}) });

/** A floating chip on the chart: one fill, payout or win that landed while you were watching. */
type Chip = { id: string; tone: "up" | "down" | "signal"; kind: "trade" | "paid" | "win"; arrow: string; head: string; money: string; tail?: string };

/**
 * The price, big: the display price the box samples about every 15 s with the applied readings marked on it (the
 * applied readings alone until the box sends samples, lib/chart.ts), price axis on the right, the last applied reading
 * dashed, a crosshair on hover, the wordmark faint behind the line, and every fill, pot payout and win on this market
 * floating up as it lands.
 */
export function TermChart({ v, events, wins }: { v: MarketView; events?: Ev[]; wins?: Win[] }) {
  const oracle = v.oracle;
  const { line: all, applied, sampled } = useMemo(() => chartLine({ oracle }), [oracle]);
  const first = all[0];
  const last = all[all.length - 1];
  const span = first && last ? last.ts - first.ts : 0;
  const ranges = RANGES.filter((r) => r.secs === Infinity || r.secs < span * 0.9);
  const [rid, setRid] = useState("1h");
  const range = ranges.find((r) => r.id === rid) ?? ranges[ranges.length - 1]!;
  const pts = useMemo(() => (last && range.secs !== Infinity ? windowed(all, last.ts - range.secs) : all), [all, last, range.secs]);
  // the applied readings in view, marked on the sampled line
  const marks = useMemo(() => (sampled && pts.length ? applied.filter((p) => p.ts >= pts[0]!.ts && p.ts <= pts[pts.length - 1]!.ts) : []), [sampled, applied, pts]);
  const chips = useLiveChips(v, events, wins);
  const px = usePrices();
  const fmt = (p: number) => px.quote(p, v.oracle.quote);
  const readings = v.v4 ? "proven prices" : v.kind === "pool" ? "readings" : "rounds";
  return (
    <section className="tchart" aria-label={`${v.ticker} oracle chart`}>
      <div className="tchart-bar">
        <div className="seg" role="tablist" aria-label="Chart range">
          {ranges.map((r) => (
            <button key={r.id} role="tab" aria-selected={r.id === range.id} onClick={() => setRid(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
        <span className="micro tchart-cap">
          {sampled ? (
            <>
              display price · <i className="sw-mark" aria-hidden /> {applied.length} {readings} applied · <i className="sw-dash" aria-hidden /> last applied
            </>
          ) : (
            <>
              {readings} · {all.length} applied · <i className="sw-dash" aria-hidden /> last applied
            </>
          )}
        </span>
      </div>
      <div className="tchart-body">
        <div className="wm" aria-hidden>
          SAGITTA
        </div>
        <Plot pts={pts} marks={marks} now={sampled ? last!.price : v.oracle.price} ref0={v.oracle.applied} fmt={fmt} label={sampled ? "Display price" : "Oracle price"} />
        <ol className="tchips" aria-live="polite" aria-label="Latest fills on this market">
          {chips.map((c) => (
            <li key={c.id} className={`tchip ${c.tone} ${c.kind}`}>
              <span className="arrow" aria-hidden>
                {c.arrow}
              </span>
              <b>{c.head}</b>
              <span className="num">{c.money}</span>
              {c.tail && <span className="tail num">{c.tail}</span>}
            </li>
          ))}
        </ol>
      </div>
      {sampled && <p className="note tchart-note">The line is the display price, read about every 15 s. Tickets settle only on the applied readings, the marked points.</p>}
    </section>
  );
}

function Plot({ pts, marks = [], now, ref0, fmt, label }: { pts: Pt[]; marks?: Pt[]; now: number; ref0: number; fmt: (p: number) => string; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  if (pts.length < 2)
    return (
      <div className="plot plot-empty">
        <p className="note">Waiting for the second reading.</p>
      </div>
    );
  const W = 1000;
  const H = 400;
  const prices = pts.map((p) => p.price).concat(marks.map((p) => p.price), now, ref0);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  if (hi - lo <= Math.abs(hi) * 1e-9) {
    const mid = hi || 1;
    lo = mid * 0.998;
    hi = mid * 1.002;
  }
  const padY = (hi - lo) * 0.12;
  lo -= padY;
  hi += padY;
  const t0 = pts[0]!.ts;
  const t1 = pts[pts.length - 1]!.ts;
  const fx = (ts: number) => ((ts - t0) / Math.max(1, t1 - t0)) * W;
  const fy = (p: number) => H - ((p - lo) / (hi - lo)) * H;
  const d = pts.map((p, i) => `${i ? "L" : "M"}${fx(p.ts).toFixed(1)},${fy(p.price).toFixed(1)}`).join("");
  const dir = now > ref0 * (1 + 1e-9) ? "up" : now < ref0 * (1 - 1e-9) ? "down" : "flat";
  const yt = [0, 1, 2, 3, 4].map((i) => lo + ((hi - lo) * (i + 0.5)) / 5);
  const xt = [0.08, 0.3, 0.52, 0.74, 0.96].map((f) => t0 + (t1 - t0) * f);
  const withSecs = t1 - t0 < 1200;
  const hp = hover !== null ? pts[hover] : null;
  const lastPt = pts[pts.length - 1]!;
  const onMove = (e: React.PointerEvent) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const ts = t0 + ((e.clientX - r.left) / r.width) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i]!.ts - ts) < Math.abs(pts[best]!.ts - ts)) best = i;
    setHover(best);
  };
  return (
    <div className={`plot ${dir}`}>
      <div className="plot-area" ref={box} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${label}, ${fmt(now)} now`}>
          {yt.map((p) => (
            <line key={p} className="grid" x1={0} x2={W} y1={fy(p)} y2={fy(p)} />
          ))}
          <line className="ref" x1={0} x2={W} y1={fy(ref0)} y2={fy(ref0)} />
          <path className="area" d={`${d}L${W},${H}L0,${H}Z`} />
          <path className="line" d={d} />
          {hp && <line className="cross" x1={fx(hp.ts)} x2={fx(hp.ts)} y1={0} y2={H} />}
        </svg>
        {marks.map((p, i) => (
          <span key={`${p.ts}:${i}`} className="amark" style={{ left: `${(fx(p.ts) / W) * 100}%`, top: `${(fy(p.price) / H) * 100}%` }} aria-hidden />
        ))}
        <span className="dot" style={{ left: "100%", top: `${(fy(lastPt.price) / H) * 100}%` }} aria-hidden />
        {hp && (
          <span className="hover-tag num" style={{ left: `${(fx(hp.ts) / W) * 100}%`, top: `${(fy(hp.price) / H) * 100}%` }}>
            {fmt(hp.price)} · {hhmm(hp.ts, true)}
          </span>
        )}
      </div>
      <div className="y-axis num" aria-hidden>
        {yt.map((p) => (
          <span key={p} style={{ top: `${(fy(p) / H) * 100}%` }}>
            {fmt(p)}
          </span>
        ))}
        <span className={`now-tag ${dir}`} style={{ top: `${Math.min(97, Math.max(3, (fy(now) / H) * 100))}%` }}>
          {fmt(now)}
        </span>
      </div>
      <div className="x-axis num" aria-hidden>
        {xt.map((t) => (
          <span key={t} style={{ left: `${((t - t0) / Math.max(1, t1 - t0)) * 100}%` }}>
            {hhmm(t, withSecs)}
          </span>
        ))}
      </div>
    </div>
  );
}

/** New fills, pot payouts and wins on this market since the page opened, as short-lived chips (never the backlog). */
function useLiveChips(v: MarketView, events: Ev[] | undefined, wins: Win[] | undefined): Chip[] {
  const seenEv = useRef<Set<string> | null>(null);
  const seenWin = useRef<Set<string> | null>(null);
  const [chips, setChips] = useState<Chip[]>([]);
  const add = (c: Chip) => {
    setChips((xs) => [...xs.filter((x) => x.id !== c.id), c].slice(-4));
    setTimeout(() => setChips((xs) => xs.filter((x) => x.id !== c.id)), reduced() ? 4000 : 6500);
  };
  useEffect(() => {
    seenEv.current = null;
    seenWin.current = null;
    setChips([]);
  }, [v.key]);
  useEffect(() => {
    if (!events) return;
    const mine = events.filter((e) => e.market === v.key);
    if (!seenEv.current) {
      seenEv.current = new Set(mine.map((e) => e.id));
      return;
    }
    for (const e of [...mine].reverse()) {
      if (seenEv.current.has(e.id)) continue;
      seenEv.current.add(e.id);
      const money = e.eth ? hypeWei(e.eth, 3) : "";
      if (e.paid) add({ id: `${e.id}:p`, tone: e.paid.to === 0 ? "up" : "down", kind: "paid", arrow: "⇢", head: `${SIDE[e.paid.from]} paid ${SIDE[e.paid.to]}`, money: hypeWei(e.paid.amount, 4) });
      if (e.side === undefined) continue;
      const tone = e.side === 0 ? "up" : "down";
      if (e.kind === "mint") add({ id: e.id, tone, kind: "trade", arrow: e.side === 0 ? "▲" : "▼", head: SIDE[e.side], money, tail: lev(v.side[e.side].leverage) });
      else if (e.kind === "redeem") add({ id: e.id, tone, kind: "trade", arrow: "↩", head: `${SIDE[e.side]} cashed out`, money });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, v.key]);
  useEffect(() => {
    if (!wins) return;
    const mine = wins.filter((w) => w.market === v.key);
    if (!seenWin.current) {
      seenWin.current = new Set(mine.map((w) => w.id));
      return;
    }
    for (const w of mine) {
      if (seenWin.current.has(w.id)) continue;
      seenWin.current.add(w.id);
      add({ id: `${w.id}:w`, tone: "signal", kind: "win", arrow: "★", head: `${short(w.wallet)} won`, money: `+${hype(w.gain_hype, 3)}`, tail: w.cost_hype >= HYPE.costFloorHype ? `${(w.ret + 1).toFixed(w.ret >= 9 ? 0 : 1)}×` : undefined });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wins, v.key]);
  return chips;
}

// ---------------------------------------------------------------- people

/** A wallet's colour: two hashed tones from the house palette (copper to lavender), the same everywhere on the site. */
export function Avatar({ wallet, size = 28 }: { wallet: string; size?: number }) {
  let h = 0;
  for (let i = 0; i < wallet.length; i++) h = (h * 31 + wallet.charCodeAt(i)) >>> 0;
  const hues = [32, 48, 268, 286, 300, 20];
  const a = hues[h % hues.length]!;
  const b = hues[(h >>> 5) % hues.length]!;
  const l1 = 0.62 + ((h >>> 9) % 20) / 100;
  return (
    <span
      className="avatar"
      aria-hidden
      style={{ width: size, height: size, background: `linear-gradient(135deg, oklch(${l1} 0.13 ${a}), oklch(0.42 0.12 ${b}))` }}
    />
  );
}

// ---------------------------------------------------------------- your PnL

export const PERIOD_SECS: Record<Period, number> = { "24h": 86_400, "7d": 604_800, "30d": 2_592_000, all: Infinity };
export const PERIOD_LABEL: Record<Period, string> = { "24h": "24H", "7d": "7D", "30d": "30D", all: "All time" };

/** The connected wallet's realized P&L over 24H / 7D / All time: the big number, its rank, a curve and three tiles. */
export function PnlCard({ initial = "all", periods = ["24h", "7d", "all"] }: { initial?: Period; periods?: Period[] }) {
  const { address: me } = useAccount();
  const [period, setPeriod] = useState<Period>(initial);
  const winners = usePoll(() => client.winners(), [], 60_000);
  const feed = usePoll(() => (me ? client.feed({ actor: me, n: 200 }) : Promise.resolve(null)), [me], 20_000);
  const now = Math.floor(nowSec());
  const since = PERIOD_SECS[period] === Infinity ? 0 : now - PERIOD_SECS[period];
  const r = useMemo(() => (me && feed.data ? realizedFrom(feed.data, me, since) : null), [feed.data, me, since]);
  const board = winners.data?.boards?.[period];
  const rank = me && board ? board.findIndex((b) => b.wallet.toLowerCase() === me.toLowerCase()) : -1;
  const row = rank >= 0 && board ? board[rank]! : null;
  const net = row ? row.net_hype : r ? r.net : null;
  let body: ReactNode;
  if (!me)
    body = (
      <div className="pnl-empty">
        <p>Connect a wallet and see where you rank: realized PnL and win rate.</p>
        <WalletButton solo />
      </div>
    );
  else if (feed.loading && !feed.data) body = <span className="skeleton" style={{ height: 132 }} />;
  else if (!r) body = <p className="note err">{feed.error ? "Couldn't load your history. Trying again…" : "Nothing to show."}</p>;
  else if (r.closed === 0 && !row)
    body = (
      <div className="pnl-empty">
        <b>No closed trades {period === "all" ? "yet" : `in the last ${PERIOD_LABEL[period]}`}</b>
        <p>Cash out a position and your realized PnL appears here.</p>
      </div>
    );
  else
    body = (
      <>
        <div className={`pnl-big num ${net !== null && net < 0 ? "down" : "up"}`}>{net === null ? "—" : `${net >= 0 ? "+" : "−"}${Math.abs(net).toFixed(4)} HYPE`}</div>
        <div className="micro pnl-sub">
          Realized · {PERIOD_LABEL[period].toLowerCase()}
          {row ? " · leaderboard" : " · this wallet's fills"}
        </div>
        {rank >= 0 && (
          <Link className="rank-chip chip" to={`/winners?period=${period}`}>
            #{rank + 1} PnL ›
          </Link>
        )}
        <div className="tiles">
          <div>
            <span className="micro">Volume</span>
            <b className="num">{hype(r.vol, 3)}</b>
          </div>
          <div>
            <span className="micro">Closed</span>
            <b className="num">{row ? row.trades : r.closed}</b>
          </div>
          <div>
            <span className="micro">Win rate</span>
            <b className="num">{r.closed ? `${Math.round((r.won / r.closed) * 100)}%` : "—"}</b>
          </div>
        </div>
      </>
    );
  return (
    <section className="tcard pnl-card" aria-label="Your PnL">
      <header>
        <h2 className="card-h">Your PnL</h2>
        <div className="seg" role="tablist" aria-label="PnL window">
          {periods.map((p) => (
            <button key={p} role="tab" aria-selected={p === period} onClick={() => setPeriod(p)}>
              {PERIOD_LABEL[p]}
            </button>
          ))}
        </div>
      </header>
      {body}
    </section>
  );
}

// ---------------------------------------------------------------- rules

/** The ground rules in four lines. The other side is the crowd, never the house. */
export function HouseRules({ ticker, rulesHref = "/#math" }: { ticker?: string; rulesHref?: string }) {
  return (
    <aside className="tcard house-rules" aria-label="Ground rules">
      <h2 className="card-h">Ground rules</h2>
      <p>
        <b className="up">▲ UP</b> if {ticker ?? "it"} rises, <b className="down">▼ DOWN</b> if it falls. At each reading the losing pot transfers to the
        winning one, and a 1% move shifts about 63% of it. Nothing liquidates; you can leave at the pot's NAV whenever you like, less 4%.
      </p>
      <p className="warn-line">Tickets fill at the first reading after you commit, never at a price you could see. The lighter side carries the biggest multiple, and can lose it just as quickly.</p>
      {rulesHref.startsWith("#") ? (
        <a href={rulesHref} className="more">
          All the rules →
        </a>
      ) : (
        <Link to={rulesHref} className="more">
          See the numbers →
        </Link>
      )}
    </aside>
  );
}

// ---------------------------------------------------------------- ordering

/** Volume · Newest · Oldest · Disparity. Without the server's stats the order is by pots, and the chips say so. */
export function SortChips({ sort, onChange, stats = "ok" }: { sort: Sort; onChange: (s: Sort) => void; stats?: "ok" | "loading" | "error" }) {
  return (
    <div className="sort-chips">
      <span className="micro">Sort</span>
      <span className="seg" role="radiogroup" aria-label="Sort markets">
        {SORTS.map((s) => (
          <button key={s.id} type="button" role="radio" aria-checked={s.id === sort} title={s.hint} onClick={() => onChange(s.id)}>
            {s.label}
          </button>
        ))}
      </span>
      {stats !== "ok" && sort !== "disparity" && (
        <span className="micro sort-note" role="note">
          {stats === "loading" ? "volume & age loading · sorted by pots meanwhile" : "volume & age unavailable · by pots"}
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- trader list (left rail)

export type TRow = { id: string; wallet?: string; title: ReactNode; sub?: ReactNode; value: ReactNode; valueSub?: ReactNode; tone?: "up" | "down" | ""; to?: string };

/** A ranked, scrolling list of wallets or moves under a row of tabs; every row opens its wallet (or its market). */
export function TraderList<T extends string>({
  tabs,
  tab,
  onTab,
  rows,
  loading,
  error,
  empty,
  ranked = true,
  footer,
}: {
  tabs: { id: T; label: string }[];
  tab: T;
  onTab: (t: T) => void;
  rows: TRow[] | undefined;
  loading: boolean;
  error?: string | null;
  empty: ReactNode;
  ranked?: boolean;
  footer?: ReactNode;
}) {
  return (
    <section className="tcard tlist" aria-label="Traders">
      <div className="seg seg-full" role="tablist" aria-label="List">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={t.id === tab} onClick={() => onTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {loading && !rows ? (
        <div className="tlist-rows">
          {[0, 1, 2, 3, 4].map((i) => (
            <span key={i} className="skeleton" style={{ height: 40 }} />
          ))}
        </div>
      ) : !rows?.length ? (
        <div className="tlist-empty">{error ? <span className="err">Didn't load: {error}</span> : empty}</div>
      ) : (
        <ol className="tlist-rows">
          {rows.map((r, i) => {
            const inner = (
              <>
                {ranked && <span className="rk num">{i + 1}</span>}
                {r.wallet ? <Avatar wallet={r.wallet} size={26} /> : <span className={`ev-dot ${r.tone ?? ""}`} aria-hidden />}
                <span className="who">
                  <b className="num">{r.title}</b>
                  {r.sub && <span className={`sub ${r.tone ?? ""}`}>{r.sub}</span>}
                </span>
                <span className="val">
                  <b className={`num ${r.tone ?? ""}`}>{r.value}</b>
                  {r.valueSub && <span className="sub num">{r.valueSub}</span>}
                </span>
              </>
            );
            return <li key={r.id}>{r.to ? <Link to={r.to}>{inner}</Link> : <div>{inner}</div>}</li>;
          })}
        </ol>
      )}
      {footer && <div className="tlist-foot">{footer}</div>}
    </section>
  );
}

const agoShort = (ts: number) => {
  const s = Math.max(0, Math.round(nowSec() - ts));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

/** One feed event as a list row: who, what, how much, when. Commits are the queue, not trades, so they are left out. */
export function eventRow(e: Ev, withTicker: boolean): TRow | null {
  const side = e.side !== undefined ? SIDE[e.side] : "";
  const tone = e.side === 0 ? "up" : e.side === 1 ? "down" : "";
  const where = withTicker ? ` · ${tickerFor(e)}` : "";
  const base = { id: e.id, wallet: e.actor, title: short(e.actor), valueSub: agoShort(e.ts), to: withTicker ? `/m/${e.market}` : `/p/${e.actor}` };
  const money = e.eth ? hypeWei(e.eth, 3) : "—";
  switch (e.kind) {
    case "mint":
      return { ...base, sub: `bought ${side}${where}`, value: money, tone };
    case "redeem":
      return { ...base, sub: `cashed out ${side}${where}`, value: money, tone };
    case "refund":
      return { ...base, sub: `refunded · ${e.reason ?? "reading lost"}${where}`, value: money, tone: "" };
    case "roll":
      return { ...base, wallet: undefined, title: `${side} → epoch ${e.epoch ?? "?"}`, sub: `rolled to a fresh token${where}`, value: "roll", tone };
    case "convert":
      return { ...base, sub: `converted epoch-${e.epoch ?? "?"} ${side}${where}`, value: e.shares ? `${shares(e.shares)} sh` : "—", tone };
    case "listed":
      return { ...base, sub: `listed a market${where}`, value: "new", tone: "" };
    case "donate":
      return { ...base, sub: `tipped the pots${where}`, value: money, tone: "" };
    case "rebalance":
      return e.paid
        ? { ...base, wallet: undefined, title: `${SIDE[e.paid.from]} → ${SIDE[e.paid.to]}`, sub: `pot payout${where}`, value: hypeWei(e.paid.amount, 4), tone: e.paid.to === 0 ? "up" : "down" }
        : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- market switcher (header pills + the "All markets" sheet)

/** Both pots of a market, in HYPE: what makes a sibling obviously a market of its own. */
const potsLabel = (v: MarketView) => `pots ${hype(hypeNum(pots(v)), 2)}`;

/** One market as a pill: coin, move since the last reading. Siblings say how they relate, how old they are and their pots. */
function Pill({ v, note, search }: { v: MarketView; note?: string; search: string }) {
  return (
    <Link to={`/m/${v.key}${search}`} className={note ? "mpill sib" : "mpill"} title={note ? `Sibling, ${note}: ${siblingTag(v)} · ${potsLabel(v)}` : undefined}>
      <TokenMark ticker={v.ticker} kind={markKind(v)} size={18} />
      <b>{tickerOf(v)}</b>
      {note && (
        <span className="mpill-note">
          {note} · {age(v.createdAt)} · {potsLabel(v)}
        </span>
      )}
      <Delta x={moveOver(v)} dp={2} />
    </Link>
  );
}

/**
 * The header's market pills: this market's siblings first (same coin or same feed, labelled), then the rest in the
 * board's order (?sort=), then "All markets" for the full sorted, grouped list.
 */
export function MarketPills({ current, all, stats, statsState, sort, onSort }: { current: MarketView; all: MarketView[]; stats: Map<string, MarketStat> | null | undefined; statsState: "ok" | "loading" | "error"; sort: Sort; onSort: (s: Sort) => void }) {
  const sibs = sortMarkets(siblingsOf(current, all), stats, sort).rows;
  const sibKeys = new Set(sibs.map((s) => s.key.toLowerCase()));
  const rest = sortMarkets(
    all.filter((o) => o.key.toLowerCase() !== current.key.toLowerCase() && !sibKeys.has(o.key.toLowerCase())),
    stats,
    sort,
  ).rows.slice(0, sibs.length ? 6 : 7);
  // the order travels with you from market to market
  const search = sort === "volume" ? "" : `?sort=${sort}`;
  return (
    <div className="mpills" role="navigation" aria-label="Switch market">
      {sibs.map((s) => (
        <Pill key={s.key} v={s} note={relation(s, current)} search={search} />
      ))}
      {sibs.length > 0 && rest.length > 0 && <span className="mpills-sep" aria-hidden />}
      {rest.map((o) => (
        <Pill key={o.key} v={o} search={search} />
      ))}
      <AllMarkets current={current} all={all} stats={stats} statsState={statsState} sort={sort} onSort={onSort} />
    </div>
  );
}

/** Every market in one sheet: search, the four sorts, siblings grouped under their lead, and a door to list a new one. */
export function AllMarkets({ current, all, stats, statsState, sort, onSort }: { current: MarketView | null; all: MarketView[]; stats: Map<string, MarketStat> | null | undefined; statsState: "ok" | "loading" | "error"; sort: Sort; onSort: (s: Sort) => void }) {
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  // the sheet is fixed (the pills strip scrolls sideways and would clip it), so it opens under the button, left edges
  // aligned, kept inside the viewport (owner, 2026-11-09)
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = box.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(560, window.innerWidth - 24);
      setAt({ left: Math.max(12, Math.min(r.left, window.innerWidth - width - 12)), top: r.bottom + 6 });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const out = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("keydown", esc);
    document.addEventListener("mousedown", out);
    return () => {
      document.removeEventListener("keydown", esc);
      document.removeEventListener("mousedown", out);
    };
  }, [open]);
  const needle = find.trim().toLowerCase();
  const groups = siblingGroups(sortMarkets(all, stats, sort).rows).filter(
    (g) => !needle || [g.lead, ...g.siblings].some((v) => `${v.ticker} ${v.name} ${stockName(v) ?? ""} ${v.key} ${v.asset ?? ""} ${slugTag(v.key)}`.toLowerCase().includes(needle)),
  );
  const search = sort === "volume" ? "" : `?sort=${sort}`;
  return (
    <div className="allm" ref={box}>
      <button type="button" className="allm-btn chip" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}>
        All markets <span className="num">{all.length}</span> ▾
      </button>
      {open && (
        <div className="allm-sheet" role="dialog" aria-label="All markets" style={at ? { left: at.left, top: at.top } : undefined}>
          <div className="allm-top">
            <input autoFocus value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search a stock, coin or address" aria-label="Search markets" />
            <Link to="/new" className="btn primary small">
              + New market
            </Link>
          </div>
          <SortChips sort={sort} onChange={onSort} stats={statsState} />
          <ol className="allm-list" aria-label="Markets">
            {groups.map((g) =>
              [g.lead, ...g.siblings].map((v, i) => (
                <SheetRow
                  key={v.key}
                  v={v}
                  lead={i ? g.lead : null}
                  sibs={i ? 0 : g.siblings.length}
                  on={!!current && v.key.toLowerCase() === current.key.toLowerCase()}
                  vol={stats?.get(v.key)?.vol ?? null}
                  search={search}
                />
              )),
            )}
            {!groups.length && (
              <li className="allm-empty">
                No market matches “{find}”. <Link to="/new">List it →</Link>
              </li>
            )}
          </ol>
        </div>
      )}
    </div>
  );
}

/**
 * One market in the sheet. Siblings sit right under their group's lead, marked ↳ and labelled with how they relate;
 * every member of a group shows what tells it apart (version, listing age, address tag) and its own pots.
 */
function SheetRow({ v, lead, sibs, on, vol, search }: { v: MarketView; lead: MarketView | null; sibs: number; on: boolean; vol: string | null; search: string }) {
  const grouped = !!lead || sibs > 0;
  return (
    <li className={`${lead ? "sib" : ""} ${on ? "on" : ""}`}>
      <Link to={`/m/${v.key}${search}`} aria-current={on ? "page" : undefined}>
        <span className="allm-id">
          {lead && (
            <span className="sib-mark" aria-hidden>
              ↳
            </span>
          )}
          <TokenMark ticker={v.ticker} kind={markKind(v)} size={22} />
          <span>
            <b>{tickerOf(v)}</b> <span className="muted">/{quoteLabel(v.oracle.quote)}</span> <StockBadge v={v} /> <OriginBadge v={v} />{" "}
            {lead ? (
              <span className="chip sib-chip">
                <span className="sr-only">sibling · </span>
                {relation(v, lead)}
              </span>
            ) : (
              sibs > 0 && <span className="chip sib-chip">+{sibs} sibling{sibs > 1 ? "s" : ""}</span>
            )}
            {!grouped && <span className="micro allm-tag">{oracleTag(v)}</span>}
          </span>
        </span>
        <span className="num allm-px">
          <Mark v={v} />
        </span>
        <Delta x={moveOver(v)} dp={2} />
        <span className="num allm-lev">
          <span className="up">{lev(v.side[0].leverage)}</span> / <span className="down">{lev(v.side[1].leverage)}</span>
        </span>
        <span className="num allm-vol">{vol ? hype(hypeNum(vol), 1) : "—"}</span>
        {/* siblings share their oracle; what tells them apart gets the row's full width */}
        {grouped && <span className="micro allm-tag allm-sib">{`${siblingTag(v)} · ${potsLabel(v)}`}</span>}
      </Link>
    </li>
  );
}

/** ▲ UP / ▼ DOWN chips for a holder or win row. */
export function SideChip({ side, ticker, market }: { side: 0 | 1; ticker: string; market: string }) {
  return (
    <Link to={`/m/${market}?side=${side}`} className={`chip ${side === 0 ? "up" : "down"}`}>
      {tickerFor({ ticker, market })} <SideWord side={side} short />
    </Link>
  );
}
