// The pieces Simple mode is built from (lib/mode.ts): a market card (price, the day's move, a sparkline, where the money
// sits and an Up and a Down button), the money split, the session in plain words, and a clean price chart. Every number
// here is one the Pro terminal also shows; Simple only says less, in plainer words.
import { READING } from "@sagitta/copy";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { MarketView, Pt, Side } from "../data/types";
import { usePrices } from "../hooks/price";
import { CAT_LABEL } from "../lib/category";
import { chartLine, windowed } from "../lib/chart";
import { hype, hypeNum, short, usdPrice } from "../lib/format";
import { sessionView, stockName } from "../lib/stocks";
import { markKind, TokenMark } from "./Brand";
import { isPool, isRelayed } from "./Oracle";
import { OriginBadge, originTitle } from "./Origin";
import { Sparkline } from "./Pulse";
import { moveOver } from "./Terminal";

// ---------------------------------------------------------------- words

/** What people call it: the company for a stock, the coin's name otherwise. */
export const displayName = (v: Pick<MarketView, "category" | "ticker" | "asset" | "name">) => (v.category === "stock" ? (stockName(v) ?? v.name) : v.name) || v.ticker;

/**
 * "Tokenized stock · Relayed price from its own market", "Crypto · Relayed price from Chainlink's feed", in the words of the
 * badge beside it (READING.badge: "Relayed price"); a pool market "Memecoin · Price from its Uniswap pool", and a feed read
 * directly "Price from Chainlink".
 */
export function kindLine(v: MarketView): string {
  const what = v.category === "stock" ? "Tokenized stock" : CAT_LABEL[v.category];
  // a memecoin of an origin: where it comes from and what it is priced in
  if (v.category === "memecoin" && v.origin) return `${what} · ${originTitle(v.origin)}`;
  if (isPool(v.oracle)) return `${what} · Price from its Uniswap pool`;
  if (v.oracle.kind === "stock") return `${what} · ${READING.badge.relayed} from its own market`;
  return `${what} · ${isRelayed(v.oracle) ? `${READING.badge.relayed} from Chainlink's feed` : "Price from Chainlink"}`;
}

/** The chip by a market's heading that says what it is: Stock, Memecoin (any pool-priced coin), else its category. */
export function KindChip({ v }: { v: MarketView }) {
  const stock = v.category === "stock";
  const label = stock ? "Stock" : isPool(v.oracle) || v.category === "memecoin" ? "Memecoin" : CAT_LABEL[v.category];
  return (
    <>
      <span className={`s-pill ${stock ? "kind-stock" : "kind-coin"}`}>{label}</span>
      <OriginBadge v={v} />
    </>
  );
}

/** A pool-priced coin's own address, short ("Coin 0x1234…abcd"): its name is the lister's word, the address is not. */
export const coinLine = (v: Pick<MarketView, "oracle" | "asset">): string | null => (isPool(v.oracle) && v.asset ? `Coin ${short(v.asset)}` : null);

/**
 * A price people read in dollars: a feed's own USD, a USDG market's own price (USDG is a dollar), a HYPE-priced pool's
 * price at the site's HYPE/USD (HYPE while unknown). A cbBTC market reads in BTC, its own unit.
 */
export function useDisplayPrice() {
  const px = usePrices();
  return (v: MarketView, x = v.oracle.price) => {
    const q = v.oracle.quote.toUpperCase();
    if (q === "USD" || q === "USDG") return usdPrice(x);
    if (q !== "HYPE") return px.quote(x, v.oracle.quote);
    return px.hypeUsd ? usdPrice(x * px.hypeUsd) : px.quote(x, "HYPE");
  };
}

const spanWords = (secs: number) => (secs >= 20 * 3600 ? "today" : secs >= 5400 ? `in ${Math.round(secs / 3600)}h` : `in ${Math.max(1, Math.round(secs / 60))}m`);

/** The move over the last day of readings (or all of them, when the market is younger), and how to say its window. */
export function dayMove(v: MarketView): { x: number; when: string } {
  const ps = v.oracle.series;
  const first = ps[0];
  const last = ps[ps.length - 1];
  const span = first && last ? Math.min(86_400, last.ts - first.ts) : 0;
  return { x: moveOver(v, 86_400), when: spanWords(span) };
}

export const signedPct = (x: number, dp = 2) => (Number.isFinite(x) ? `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(dp)}%` : "—");
const tone = (x: number) => (x > 1e-6 ? "up" : x < -1e-6 ? "down" : "flat");

/** The share of the money on Up, or null while both pots are empty. */
export function upShare(v: MarketView): number | null {
  const up = hypeNum(v.side[0].pot);
  const down = hypeNum(v.side[1].pot);
  return up + down > 0 ? up / (up + down) : null;
}

// ---------------------------------------------------------------- small parts

/** Open, closed for the weekend, or 24/7, in words. */
export function StatusPill({ v }: { v: MarketView }) {
  const s = sessionView(v);
  if (!s || s.state === "always") return <span className="s-pill always">24/7</span>;
  const text = s.state === "open" ? "Open" : s.state === "weekend" ? "Closed for the weekend" : s.text.replace(/^closed/, "Closed");
  return (
    <span className={`s-pill ${s.state === "open" ? "open" : "closed"}`} title={s.title}>
      <i aria-hidden />
      {text}
    </span>
  );
}

/** Where the money sits: a bar split between Up and Down, with each side's share (and its HYPE, when `detail`). */
export function Split({ v, detail = false }: { v: MarketView; detail?: boolean }) {
  const u = upShare(v);
  if (u === null) return <div className="s-split empty">No one has picked a side yet. The first buyer decides where it starts.</div>;
  const up = Math.round(u * 100);
  return (
    <div className="s-split" aria-label={`${up}% of the money is on Up, ${100 - up}% on Down`}>
      <div className="s-split-labels">
        <span className="up">
          {up}% on Up{detail && ` · ${hype(hypeNum(v.side[0].pot), 3)}`}
        </span>
        <span className="down">
          {100 - up}% on Down{detail && ` · ${hype(hypeNum(v.side[1].pot), 3)}`}
        </span>
      </div>
      <div className="s-split-bar" aria-hidden>
        <i className="up" style={{ flexGrow: Math.max(u, 0.02) }} />
        <i className="down" style={{ flexGrow: Math.max(1 - u, 0.02) }} />
      </div>
    </div>
  );
}

export function UpArrow() {
  return (
    <svg className="s-arrow" viewBox="0 0 16 16" width="16" height="16" aria-hidden>
      <path d="M8 2.5L13.5 9H10V13.5H6V9H2.5Z" fill="currentColor" />
    </svg>
  );
}
export function DownArrow() {
  return (
    <svg className="s-arrow" viewBox="0 0 16 16" width="16" height="16" aria-hidden>
      <path d="M8 13.5L2.5 7H6V2.5H10V7H13.5Z" fill="currentColor" />
    </svg>
  );
}
export const SideArrow = ({ side }: { side: Side }) => (side === 0 ? <UpArrow /> : <DownArrow />);

// ---------------------------------------------------------------- the card

/** One market: who it is, its price and day, the money split, and an Up and a Down button into its trade box. */
export function MarketCard({ v, featured = false }: { v: MarketView; featured?: boolean }) {
  const show = useDisplayPrice();
  const day = dayMove(v);
  const recent = useMemo(() => {
    const ps = v.oracle.series;
    const last = ps[ps.length - 1];
    return last ? ps.filter((p) => p.ts >= last.ts - 86_400) : ps;
  }, [v.oracle.series]);
  const name = displayName(v);
  const to = `/m/${v.key}`;
  return (
    <article className={`s-card ${featured ? "featured" : ""}`} aria-label={`${v.ticker} market`}>
      <Link to={to} className="s-card-main">
        <div className="s-card-top">
          <span className="s-id">
            <TokenMark ticker={v.ticker} kind={markKind(v)} size={featured ? 44 : 40} />
            <span className="s-id-text">
              <b>{v.ticker}</b>
              <span>{name !== v.ticker ? name : CAT_LABEL[v.category]}</span>
            </span>
          </span>
          <StatusPill v={v} />
        </div>
        <div className="s-card-price">
          <span>
            <b className="num">{show(v)}</b>
            <span className={`s-move ${tone(day.x)}`}>
              {signedPct(day.x)} {day.when}
            </span>
          </span>
          <Sparkline series={recent} w={featured ? 150 : 112} h={44} className="s-spark" />
        </div>
      </Link>
      <Split v={v} />
      <div className="s-card-actions">
        <Link to={`${to}?side=0`} className="s-side up" aria-label={`Up on ${v.ticker}`}>
          <UpArrow /> Up
        </Link>
        <Link to={`${to}?side=1`} className="s-side down" aria-label={`Down on ${v.ticker}`}>
          <DownArrow /> Down
        </Link>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------- the chart

const RANGES = [
  { id: "1h", label: "1H", secs: 3600 },
  { id: "1d", label: "1D", secs: 86_400 },
  { id: "1w", label: "1W", secs: 604_800 },
  { id: "all", label: "All", secs: Infinity },
] as const;

/**
 * The price, as an area: a few ranges, the high and low, no axes. The display price the box samples about every 15 s,
 * else the applied readings (lib/chart.ts).
 */
export function SimpleChart({ v }: { v: MarketView }) {
  const show = useDisplayPrice();
  const oracle = v.oracle;
  const all = useMemo(() => chartLine({ oracle }).line, [oracle]);
  const first = all[0];
  const last = all[all.length - 1];
  const span = first && last ? last.ts - first.ts : 0;
  const ranges = RANGES.filter((r) => r.secs === Infinity || r.secs < span * 0.9);
  const [rid, setRid] = useState<string>("1d");
  const range = ranges.find((r) => r.id === rid) ?? ranges[ranges.length - 1]!;
  const pts = useMemo(() => (last && range.secs !== Infinity ? windowed(all, last.ts - range.secs) : all), [all, last, range.secs]);
  return (
    <section className="s-panel s-chart" aria-label={`${v.ticker} price chart`}>
      <div className="s-panel-head">
        <h2>Price</h2>
        {ranges.length > 1 && (
          <div className="s-tabs" role="tablist" aria-label="Chart range">
            {ranges.map((r) => (
              <button key={r.id} role="tab" aria-selected={r.id === range.id} onClick={() => setRid(r.id)}>
                {r.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <Area pts={pts} fmt={(p) => show(v, p)} />
    </section>
  );
}

function Area({ pts, fmt }: { pts: Pt[]; fmt: (p: number) => string }) {
  const W = 720;
  const H = 280;
  if (pts.length < 2) return <div className="s-chart-empty">Not enough price history yet.</div>;
  const prices = pts.map((p) => p.price);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  if (hi - lo <= hi * 1e-9) {
    lo *= 0.995;
    hi *= 1.005;
  }
  const t0 = pts[0]!.ts;
  const t1 = pts[pts.length - 1]!.ts;
  const x = (ts: number) => ((ts - t0) / Math.max(1, t1 - t0)) * W;
  const y = (p: number) => 8 + (1 - (p - lo) / (hi - lo)) * (H - 16);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(p.ts).toFixed(1)} ${y(p.price).toFixed(1)}`).join(" ");
  const up = pts[pts.length - 1]!.price >= pts[0]!.price;
  return (
    <div className={`s-area ${up ? "up" : "down"}`}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`From ${fmt(pts[0]!.price)} to ${fmt(pts[pts.length - 1]!.price)}`}>
        <defs>
          <linearGradient id="s-area-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.25" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={`${d} L${W} ${H} L0 ${H} Z`} fill="url(#s-area-fill)" />
        <path d={d} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      </svg>
      <span className="s-area-hi num">High {fmt(Math.max(...prices))}</span>
      <span className="s-area-lo num">Low {fmt(Math.min(...prices))}</span>
    </div>
  );
}
