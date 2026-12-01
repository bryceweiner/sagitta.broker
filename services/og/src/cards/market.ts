// One market: the asset and its kind, the price and its 24 h move, the sparkline, the UP and DOWN pots with NAV,
// "leverage now" and the side tokens' symbols, and either the manipulation cost (memecoin) or whether readings are
// coming in (a stock token's relayed price, a Chainlink feed).
// Two columns (the asset on the left, its two pots on the right) in the house panels; pots and NAV in HYPE; a label
// for the market kind and a status badge.
import type { Assets } from "../assets";
import { col, display, dot, fitMicro, h, micro, mono, row, tri, txt, type El } from "../el";
import { age, hype, lev, pct, payout, price, quoteName, until } from "../format";
import { imageSize, type ImageType } from "../image";
import { spark, sparkSvg } from "../spark";
import { drawable, marketLabel, plain } from "../text";
import { C, COL, F, H, HARD_SHADOW, PAD } from "../theme";
import type { MarketCardData, Side } from "../types";
import { FOOTER, frame, panel } from "./frame";

/** IBM Plex Mono advances are 0.6 em for every glyph, so mono text can be fitted exactly. */
export const fitMono = (s: string, width: number, max: number, min = 18) =>
  Math.max(min, Math.min(max, Math.floor(width / (0.6 * [...s].length))));

/** Cinzel capitals run up to ~0.85 em with the display tracking; fit conservatively. */
export const fitDisplay = (s: string, width: number, max: number, min = 28) =>
  Math.max(min, Math.min(max, Math.floor(width / (0.87 * [...s].length))));

const IMAGE = /^data:image\/(png|jpeg|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_IMAGE = 350_000; // ~256 KiB of image in base64
/** Pixels a side. The coin is drawn at 88 px and the box sends 160 px; a bitmap this size decodes to about 1 MiB. */
export const MAX_IMAGE_SIDE = 512;

/**
 * Only small inline images: the renderer never fetches, and an unbounded image could stall a render. The bytes
 * must be the declared type, and its header must say at most MAX_IMAGE_SIDE pixels a side, because a few hundred
 * KiB of PNG or GIF can declare a bitmap of gigabytes.
 */
export function safeImage(src: string | null | undefined): string | null {
  if (!src || src.length > MAX_IMAGE) return null;
  const m = IMAGE.exec(src);
  if (!m) return null;
  const size = imageSize(Buffer.from(m[2]!, "base64"), m[1] as ImageType);
  return size && size.w <= MAX_IMAGE_SIDE && size.h <= MAX_IMAGE_SIDE ? src : null;
}

/** What a feed market trades, by its category. */
const FEED_CATEGORY = { crypto: "Crypto", stable: "Stablecoin", other: "Chainlink feed", stock: "Stock", memecoin: "Chainlink feed" } as const;

function defaultSource(sym: string, quote: string): string {
  return `${sym}/${quote || "HYPE"}`;
}

/**
 * The line under the market's name: a stock token's label and name ("Stock · Tesla xStock"), a memecoin's pool
 * ("Memecoin · KOI/WHYPE · Uniswap V3 1%"), a feed's category and asset ("Crypto · Bitcoin"; its pair is the headline).
 */
export function kindLine(m: MarketCardData, sym: string, has: Assets["has"]): string {
  const name = drawable(m.name ?? "", has, 30);
  if (m.kind === "stock") return name && name.toUpperCase() !== sym.toUpperCase() ? `Stock · ${name}` : `Stock · ${drawable(m.source ?? "", has, 30) || "tokenized stock"}`;
  if (m.kind === "coin") return `Memecoin · ${drawable(m.source ?? "", has, 40) || defaultSource(sym, m.quote)}`;
  const what = FEED_CATEGORY[m.category ?? "crypto"];
  return name && name.toUpperCase() !== sym.toUpperCase() ? `${what} · ${name}` : `${what} · Chainlink feed`;
}

function badge(m: MarketCardData): string | null {
  if (m.status === "sunset") return "Sunset · redeem only";
  if (m.status === "frozen") return "Frozen · redeem only";
  if (m.mintsPaused) return "Mints paused";
  return null;
}

function coin(m: MarketCardData, sym: string, size: number): El {
  const img = safeImage(m.image);
  if (img) return h("img", { src: img, width: size, height: size, style: { border: `2px solid ${C.ruleBright}` } });
  return row(
    { width: size, height: size, alignItems: "center", justifyContent: "center", background: C.elevated, border: `2px solid ${C.ruleBright}` },
    display([...sym][0] ?? "?", size * 0.55, C.accent),
  );
}

function head(m: MarketCardData, sym: string, has: Assets["has"]): El {
  const size = 88;
  const width = COL.left - size - 22;
  const ticker = marketLabel(m, sym);
  const kind = plain(kindLine(m, sym, has), 44);
  return row(
    { alignItems: "center", gap: 22 },
    coin(m, sym, size),
    col({ gap: 10, width }, display(ticker, fitDisplay(ticker, width, 72, 40)), micro(kind, C.textSecondary, fitMicro(kind, width))),
  );
}

function quote(m: MarketCardData): El {
  const p = price(m.price, m.quote);
  const ch = m.change24h ?? null;
  const upMove = ch === null || ch >= 0;
  const color = ch === null ? C.textSecondary : upMove ? C.up : C.down;
  const b = badge(m);
  return col(
    { gap: 8 },
    row(
      { justifyContent: "space-between", alignItems: "center" },
      micro(`Price in ${quoteName(m.quote)}`),
      b ? txt(b.toUpperCase(), { fontFamily: F.mono, fontWeight: 600, fontSize: 17, letterSpacing: 2.5, color: C.warn, border: `2px solid ${C.warn}`, padding: "3px 10px" }) : null,
    ),
    row(
      { alignItems: "flex-end", justifyContent: "space-between" },
      mono(p, fitMono(p, 400, 54, 30), C.textPrimary),
      row(
        { alignItems: "center", gap: 10, paddingBottom: 6 },
        ch === null ? null : tri(upMove, 20, color),
        mono(pct(ch), 30, color),
        micro("24h"),
      ),
    ),
  );
}

/**
 * A stock's or a feed's status line, in two parts: `head` ("Open", "Stale", "Market closed", "Status unknown") and
 * `tail`, the relative time after it (" · last reading 3 min ago"), which moves with the clock alone. Readings post
 * when a ticket needs one, so a quiet market's last reading can be old while its price source is fine: "Open" says
 * only that the market takes tickets now.
 */
function statusText(m: MarketCardData): { head: string; tail: string; color: string } {
  const f = m.feed;
  const last = f?.updatedAt ? ` · last reading ${age(m.asOf - f.updatedAt)} ago` : "";
  if (f?.state === "closed") return { head: "Market closed", tail: f.reopensAt ? ` · reopens in ${until(f.reopensAt - m.asOf)}` : "", color: C.warn };
  if (f?.state === "stale") return { head: "Stale", tail: last, color: C.down };
  if (f?.state === "live") return { head: "Open", tail: last, color: C.up };
  return { head: "Status unknown", tail: "", color: C.textSecondary };
}

/** A memecoin's manipulation cost as printed, or null while it is not measured. */
function costText(m: MarketCardData): string | null {
  const cost = m.manipulationCostHype;
  return cost !== null && cost !== undefined && Number.isFinite(cost) ? hype(cost) : null;
}

/** What prices a stock or feed market, as its status panel names it. */
const PRICED_BY = { stock: "Relayed price", feed: "Chainlink feed" } as const;

function sourceLine(m: MarketCardData): El {
  if (m.kind !== "coin") {
    const { head, tail, color } = statusText(m);
    return panel(
      { padding: "12px 20px", gap: 8 },
      micro(PRICED_BY[m.kind]),
      row({ alignItems: "center", gap: 12 }, dot(12, color), mono(`${head}${tail}`.toUpperCase(), 22, color)),
    );
  }
  const cost = costText(m);
  const known = cost !== null;
  return panel(
    { padding: "12px 20px", gap: 8 },
    micro("Manipulation cost"),
    row(
      { alignItems: "flex-end", gap: 12 },
      mono(cost ?? "—", 28, C.accent),
      txt(known ? "moves the price 1%" : "still measuring", { fontFamily: F.body, fontSize: 22, color: C.textSecondary, paddingBottom: 2 }),
    ),
  );
}

/**
 * One side's printed figures: its pot, its share of both pots (as labelled and as the bar's width), NAV, payout, and
 * its token's symbol beside the leverage.
 */
function sideText(s: Side, m: MarketCardData, L: number) {
  const up = s === "up";
  const own = up ? m.pots.up : m.pots.down;
  const other = up ? m.pots.down : m.pots.up;
  const total = own + other;
  const share = total > 0 ? own / total : 0;
  const pays = payout(L, own, other);
  const symbol = plain((up ? m.sides?.up : m.sides?.down) ?? "", 16);
  const pot = `Pot · ${own > 0 ? `${Math.round(share * 100)}%` : "empty"}`;
  return {
    pot: hype(own),
    share: symbol ? `${symbol} · ${pot}` : pot,
    bar: `${(share * 100).toFixed(2)}%`,
    nav: `NAV ${hype(up ? m.nav.up : m.nav.down)}`,
    payout: Number.isNaN(pays) ? null : `${lev(pays)} payout`,
  };
}

function side(s: Side, m: MarketCardData, L: number, has: Assets["has"]): El {
  const up = s === "up";
  const color = up ? C.up : C.down;
  const t = sideText(s, m, L);
  const pot = t.pot;
  return col(
    { flex: 1, padding: "18px 26px 20px", justifyContent: "space-between" },
    row(
      { alignItems: "center", justifyContent: "space-between" },
      row({ alignItems: "center", gap: 14 }, tri(up, 24, color), display(up ? "UP" : "DOWN", 40, color)),
      micro(`${L}×`),
    ),
    col(
      { gap: 6 },
      micro(drawable(t.share, has, 40)),
      mono(pot, fitMono(pot, COL.right - 56, 44, 26), C.textPrimary),
    ),
    row(
      { justifyContent: "space-between", alignItems: "center" },
      mono(t.nav, 20, C.textSecondary, 400),
      t.payout === null ? mono("no live side", 20, C.textSecondary, 400) : mono(t.payout, 20, color),
    ),
    row(
      { height: 6, width: "100%", background: C.rule },
      h("div", { style: { display: "flex", width: t.bar, background: color } }),
    ),
  );
}

/** The chart's size on the card. */
const CHART_H = 92;

/** What a market card prints, as it prints it (marketPrint). */
export interface MarketPrint {
  /** Every figure through the card's own formatting, the chart as its drawn SVG, every other field as given. */
  readonly face: Readonly<Record<string, unknown>>;
  /** The relative times the card prints ("updated 3 min ago", "reopens in 41 h"), which move with the clock alone. */
  readonly clock: readonly string[];
}

/**
 * Everything the market card prints, as it prints it: two cards with the same print are the same picture, whatever
 * their raw numbers (pots of 1.23401 and 1.23402 HYPE both print 1.234 HYPE). The renderer's cache key and the box's
 * "has this card changed" check both read it, so a card is drawn again only when what it shows changes. Text is taken
 * before the fonts' glyph filter, so a print can differ where the pictures do not, never the other way round.
 */
export function marketPrint(m: MarketCardData): MarketPrint {
  const L = m.leverage ?? 100;
  const ch = m.change24h ?? null;
  const feed = m.kind !== "coin" ? statusText(m) : null;
  return {
    face: {
      symbol: m.symbol,
      name: m.name ?? null,
      category: m.category ?? null,
      kind: m.kind,
      quote: m.quote,
      source: m.source ?? null,
      image: m.image ?? null,
      badge: badge(m),
      price: price(m.price, m.quote),
      change: pct(ch),
      trend: ch === null ? null : ch >= 0 ? "up" : "down",
      leverage: L,
      up: sideText("up", m, L),
      down: sideText("down", m, L),
      chart: sparkSvg(m.series ?? [], COL.left, CHART_H),
      feed: feed ? { head: feed.head, timed: feed.tail !== "" } : null,
      cost: m.kind === "coin" ? costText(m) : null,
    },
    clock: feed?.tail ? [feed.tail] : [],
  };
}

export function marketCard(m: MarketCardData, a: Assets): El {
  const L = m.leverage ?? 100;
  const sym = drawable(m.symbol, a.has, 12) || "COIN";
  const mainH = H - PAD.top - PAD.bottom - FOOTER;
  const chart = spark(m.series, COL.left, CHART_H) ?? txt("No readings in the last 24 h yet", { fontFamily: F.body, fontSize: 22, color: C.textSecondary, height: CHART_H, alignItems: "center" });
  const left = col({ width: COL.left, height: mainH, justifyContent: "space-between" }, head(m, sym, a.has), quote(m), chart, sourceLine(m));
  const right = panel(
    { width: COL.right, height: mainH, boxShadow: HARD_SHADOW },
    side("up", m, L, a.has),
    h("div", { style: { display: "flex", height: 2, background: C.rule } }),
    side("down", m, L, a.has),
  );
  return frame(a, "Nothing liquidates · settles in HYPE", row({ gap: COL.gap, height: mainH }, left, right));
}
