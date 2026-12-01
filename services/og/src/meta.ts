// Link previews: the <title>, description and Open Graph / X tags that make /m/:key, /p/:wallet and the site's other
// pages unfurl into cards, for the SPA shell's <head>.
// Changes:
// - Pure. The caller passes the data in (the box's /api/page from SQLite, or a Pages Function from a small meta
//   JSON), so nothing here reads the chain or fetches the shell; injectHead() does page.ts's shell rewrite.
// - EVM: wallet and referrer addresses are 0x…; amounts are HYPE; "settles on every transfer" becomes "settles on
//   every reading". A market is named as the API's rows name it: a stock token by its own symbol (TSLAx), a coin by its
//   cashtag, a feed by its pair.
// - og:image points at the API host (every client uses https://api.sagitta.broker), which serves /api/og.
// - og:url comes from configured origins (resolveOrigins), never from the request. page.ts used the Host header,
//   which on Vercel only ever named our own domains. Behind the box's tunnel, /api/page arrives at the API host
//   over plain http, and a Host header can say anything.
// - Adds og:image:alt, twitter:image:alt and (when configured) twitter:site; escapes > and ' as well, and every
//   tag metaElements() returns is escaped, because ERC-20 symbols (anyone's contract) reach the titles.
// - Not ported yet: /meta (with the curated list). Dropped (owner, 2026-11-09): /w/:id and the /a action links (Stars
//   War), /yield/:vault (the Park vaults) and /ngu.
// Platform-free: plain ES2022 (tsconfig.platform-free.json).
import { hype, lev, payout, price as priceText, short } from "./format";
import { marketLabel, plain } from "./text";
import type { MarketCardData, Side } from "./types";

export const SITE_NAME = "sagitta.broker";
/** Where pages live (decisions.md, "Hosts"): the site, and the API host serving /api/og. */
export const ORIGINS = { site: "https://sagitta.broker", api: "https://api.sagitta.broker" } as const;
export type Origins = { -readonly [K in keyof typeof ORIGINS]: string };

/** Cache-Control for preview HTML: never cache the shell across deploys (its asset hashes change). */
export const PAGE_CACHE = "public, max-age=0, must-revalidate";

/**
 * A market key's shape: a 0x address or a slug (`sol-usd`, `sol-usd-1a2b3c4d5e6f`, `tslax`, `koi-1a2b3c4d5e6f`). Only a
 * loose filter: `previewMarket` (resolve.ts) parses the key exactly and finds its market.
 */
export const MARKET_KEY = /^[A-Za-z0-9._-]{1,66}$/;
export const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export type PageRoute =
  | { kind: "market"; key: string; side: Side | null }
  | { kind: "wallet"; address: string }
  | { kind: "site" };

export interface PageMetaInput {
  /**
   * The URL asked for, absolute or path-only: https://sagitta.broker/m/pons?ref=0x… or /api/page?key=pons. Only
   * its path and query are read. Its scheme and host never reach the tags; `origins` decides those.
   */
  url: string;
  /**
   * /m/:key: the market, or null when it is unknown or the key leaves a choice (the page then gets the site's tags).
   * Resolve the route's key with `previewMarket` (resolve.ts), which applies the sdk's /m/:key rules to the board.
   */
  market?: MarketCardData | null;
  /** A state tag for the card image URL (`&v=`), so a new state is a new image to X's cache. */
  tag?: string | null;
  /** Configuration, never the request's own Host or scheme. Defaults to ORIGINS; see resolveOrigins(). */
  origins?: Partial<Origins>;
  /** The site's X handle, "@sagittabroker", once the account exists. */
  xHandle?: string | null;
}

export interface PageMeta {
  title: string;
  description: string;
  /** Canonical: the page's public URL on its configured host, without the rewrite's own parameters. */
  url: string;
  image: string;
  imageAlt: string;
  siteName: string;
  xHandle: string | null;
  cacheControl: string;
}

// ---------- URL handling without URL (not in ES2022, and absent on some mobile runtimes) ----------

interface SplitUrl {
  origin: string | null;
  path: string;
  query: [string, string][];
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
};

export function splitUrl(url: string): SplitUrl {
  const noHash = url.split("#")[0] ?? "";
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)?([^?]*)(?:\?(.*))?$/i.exec(noHash);
  const origin = m?.[1] ?? null;
  const path = m?.[2] || "/";
  const query: [string, string][] = [];
  for (const part of (m?.[3] ?? "").split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    query.push(eq < 0 ? [decode(part), ""] : [decode(part.slice(0, eq)), decode(part.slice(eq + 1))]);
  }
  return { origin, path, query };
}

const param = (u: SplitUrl, name: string): string | null => u.query.find(([k]) => k === name)?.[1] ?? null;

/** A path segment, percent-decoded ("+" is literal in a path). */
const decodeSegment = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The path's segments, decoded. */
const segments = (u: SplitUrl) => u.path.split("/").filter(Boolean).map(decodeSegment);
/** The rewrite form: /api/page?key=… */
const isApiPage = (seg: string[]) => seg.length === 2 && seg[0] === "api" && seg[1] === "page";

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** encodeURIComponent, which throws on a lone surrogate; those become U+FFFD instead. */
const enc = (s: string) => encodeURIComponent(s.replace(LONE_SURROGATE, "\ufffd"));

const ORIGIN = /^(https?):\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[::1\])(?::(\d{1,5}))?\/?$/i;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * The origins pageMeta builds its URLs from, defaults filled in. Each must be https://host[:port] with no path;
 * plain http passes only for a loopback host (the dev server). Anything else throws, so the box can check its
 * config at startup. Never build these from the request: a client can send any Host header, and behind the
 * tunnel the scheme is http.
 */
export function resolveOrigins(o: Partial<Origins> = {}): Origins {
  const one = (name: keyof Origins): string => {
    const v = o[name];
    if (v === undefined) return ORIGINS[name];
    const m = ORIGIN.exec(v);
    const scheme = m?.[1]?.toLowerCase();
    const host = m?.[2]?.toLowerCase() ?? "";
    if (!m || (scheme !== "https" && !LOOPBACK.test(host))) {
      throw new Error(`origins.${name} must be https://host with no path (http only on a loopback host), not ${JSON.stringify(v)}`);
    }
    return `${scheme}://${host}${m[3] ? `:${m[3]}` : ""}`;
  };
  return { site: one("site"), api: one("api") };
}

/**
 * The query parameters that change what a page previews, by route, in this order. Every other one (the rewrite's own
 * key, owner and the rest, tracking tags, cache-busters) is dropped from og:url and the canonical link, and from every
 * cache key built with previewPath, so `?x=<anything>` is the same page. `ref` names who shared the link, `side` which
 * side of a market, and `s` the share's own tag.
 */
export const PREVIEW_PARAMS: Readonly<Record<PageRoute["kind"], readonly string[]>> = {
  market: ["ref", "side", "s"],
  wallet: ["ref", "s"],
  site: ["ref", "s"],
};

const SHARE_TAG = /^[A-Za-z0-9._-]{1,64}$/;
/** What each kept parameter may hold; anything else is dropped like an unknown parameter. */
const PARAM_SHAPE: Readonly<Record<string, RegExp>> = {
  ref: ADDRESS,
  side: /^(?:0|1|up|down)$/,
  s: SHARE_TAG,
};

/** The route's kept parameters, in PREVIEW_PARAMS order, first value of each, each of its expected shape. */
function previewQuery(u: SplitUrl, route: PageRoute): [string, string][] {
  const out: [string, string][] = [];
  for (const k of PREVIEW_PARAMS[route.kind]) {
    const v = param(u, k);
    if (v !== null && PARAM_SHAPE[k]!.test(v)) out.push([k, v]);
  }
  return out;
}

const queryText = (q: [string, string][]) => q.map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");

/**
 * A page's path with only the parameters that change its preview, in a fixed order: the key the box and the site's Pages
 * Function hold a page's meta under, and what the Function asks the box for. `/m/pons?utm=x&ref=0x…` and
 * `/m/pons?ref=0x…` are one page.
 */
export function previewPath(url: string): string {
  const u = splitUrl(url);
  const q = queryText(previewQuery(u, routeOf(url)));
  const path = u.path.startsWith("/") ? u.path : `/${u.path}`;
  return `${path}${q ? `?${q}` : ""}`;
}

/** The public path a route is served at. */
function publicPath(r: PageRoute): string {
  switch (r.kind) {
    case "market":
      return `/m/${encodeURIComponent(r.key)}`;
    case "wallet":
      return `/p/${r.address}`;
    case "site":
      return "/";
  }
}

/** Any other page's own path, every segment re-encoded, so og:url is well formed whatever was asked for. */
function ownPath(path: string): string {
  return (path.startsWith("/") ? path : `/${path}`)
    .split("/")
    .map((s) => enc(decodeSegment(s)))
    .join("/");
}

/**
 * og:url: the site's host from config, the route's public path and only the parameters that change the page
 * (PREVIEW_PARAMS), whatever host, scheme or rewrite form the request came in on. The request's origin is ignored.
 */
function canonical(u: SplitUrl, route: PageRoute, o: Origins): string {
  const q = queryText(previewQuery(u, route));
  // Vercel handed page.ts the public path. Rebuild it from the route, which also covers /api/page?key=….
  const path = route.kind !== "site" ? publicPath(route) : isApiPage(segments(u)) ? "/" : ownPath(u.path);
  return `${o.site}${path}${q ? `?${q}` : ""}`;
}

const sideOf = (s: string | null): Side | null => (s === "0" || s === "up" ? "up" : s === "1" || s === "down" ? "down" : null);

/** The page a path is: /m/:key, /p/:wallet, or the rewrite form /api/page?key=… */
export function routeOf(url: string): PageRoute {
  const u = splitUrl(url);
  const seg = segments(u);
  const [head, arg] = seg;
  const side = sideOf(param(u, "side"));
  if (seg.length === 2 && head === "m" && MARKET_KEY.test(arg!)) return { kind: "market", key: arg!, side };
  if (seg.length === 2 && head === "p" && ADDRESS.test(arg!)) return { kind: "wallet", address: arg! };
  if (isApiPage(seg)) {
    const key = param(u, "key");
    const owner = param(u, "owner");
    if (owner && ADDRESS.test(owner)) return { kind: "wallet", address: owner };
    if (key && MARKET_KEY.test(key)) return { kind: "market", key, side };
  }
  return { kind: "site" };
}

// ---------- copy ----------

const DEFAULT_TITLE = `${SITE_NAME} — call the move at 100×`;
/** The site's own line (app/index.html carries the same). */
export const DEFAULT_DESC =
  "Go long or short at 100× on tokenized stocks and crypto, settled in HYPE on Elysium. Nothing liquidates: each reading moves the losing pot to the winning one.";

/** A stock's or a feed's market closed, or its price late, as a sentence of its own ("" otherwise). */
function statusSentence(m: MarketCardData): string {
  const s = m.feed?.state;
  if (s === "closed") return " Its market is closed until the next session.";
  if (s === "stale") return m.kind === "feed" ? " Its feed is stale." : " Its readings are late.";
  return "";
}

/** What the market is, in a clause ahead of its pots: a stock token by its name, a coin by its pool, a feed by its pair. */
function whatItIs(m: MarketCardData, label: string, sym: string): string {
  const name = plain(m.name ?? "", 40);
  const named = name && name.toUpperCase() !== sym.toUpperCase() ? name : "";
  // a name that carries its own parentheses (Ondo's "Tesla (Ondo Tokenized)") takes the symbol ahead of it instead
  if (m.kind === "stock") return `${!named ? label : named.includes("(") ? `${label}, ${named}` : `${named} (${label})`}, a tokenized stock priced by its own market.`;
  if (m.kind === "feed") return `${label}${named ? ` (${named})` : ""}, priced by its Chainlink feed.`;
  return `${label}${named ? ` (${named})` : ""}, a memecoin priced by its Uniswap pool.`;
}

/** What a market's siblings share, in the preview's words. */
const SHARED: Readonly<Record<MarketCardData["kind"], string>> = { coin: "coin", stock: "stock token", feed: "feed" };

function marketCopy(m: MarketCardData, key: string, via: string) {
  const sym = plain(m.symbol, 16) || "COIN";
  const L = m.leverage ?? 100;
  const upPay = payout(L, m.pots.up, m.pots.down);
  const dnPay = payout(L, m.pots.down, m.pots.up);
  const pay = (x: number) => (Number.isNaN(x) ? "empty" : `${lev(x)} payout`);
  const source =
    m.kind !== "coin"
      ? statusSentence(m)
      : m.manipulationCostHype !== null && m.manipulationCostHype !== undefined && Number.isFinite(m.manipulationCostHype)
        ? ` Moving its pool 1% costs ${hype(m.manipulationCostHype)}.`
        : "";
  // Several markets can sit on one coin, stock token or feed: say so, so a sibling's preview is plainly its own market.
  const others = typeof m.siblings === "number" && Number.isFinite(m.siblings) && m.siblings >= 1 ? Math.floor(m.siblings) : 0;
  const label = marketLabel(m, sym);
  const company = m.kind === "stock" ? plain(m.name ?? "", 40) : "";
  const siblings = others ? ` One of ${others + 1} ${label} markets on this ${SHARED[m.kind]}, each with its own pots.` : "";
  return {
    title: `${label}${company && company.toUpperCase() !== sym.toUpperCase() ? ` · ${company}` : ""} · ±100× UP and DOWN pots`,
    description: `${whatItIs(m, label, sym)} UP pot ${hype(m.pots.up)} (${pay(upPay)}) · DOWN pot ${hype(m.pots.down)} (${pay(dnPay)}) · price ${priceText(m.price, m.quote)}.${siblings}${source} Nothing liquidates; every reading settles in HYPE.${via}`,
    alt: `${label} ±100× market card: price, 24 h chart, and the UP and DOWN pots`,
    key,
  };
}

/**
 * The app's other pages, by path: the title each sets for itself and a line on what it holds. Their picture is the site
 * card. Any path not here (and not a market or a wallet) previews as the site.
 */
export const PAGES: Readonly<Record<string, { readonly title: string; readonly description: string }>> = {
  "/trade": {
    title: "Trade · Sagitta",
    description: "Opens the market that leads the board, ready to back UP or DOWN at ±100×. Nothing liquidates, and every reading settles in HYPE.",
  },
  "/new": {
    title: "List a market · Sagitta",
    description: "List a ±100× UP and DOWN market on a tokenized stock or a crypto feed, settled in HYPE.",
  },
  "/me": {
    title: "Your portfolio · Sagitta",
    description: "Every side you hold across Sagitta's markets, valued at pot NAV, with your pending tickets and the HYPE you can claim.",
  },
  "/winners": {
    title: "Leaderboard · Sagitta",
    description: "Rankings by realized profit, volume, time held and referrals over the day, week, month and all time, with every win listed.",
  },
};

/** A path as PAGES keys it: no trailing slash, lowercase. */
const pageKey = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path).toLowerCase();

// ---------- the tags ----------

export function pageMeta(input: PageMetaInput): PageMeta {
  const origins = resolveOrigins(input.origins);
  const api = origins.api;
  const u = splitUrl(input.url);
  const route = routeOf(input.url);
  const refRaw = param(u, "ref");
  const ref = refRaw && ADDRESS.test(refRaw) ? refRaw : null;
  const via = ref ? ` Shared by ${short(ref)}.` : "";
  const tag = input.tag && /^[A-Za-z0-9._-]{1,64}$/.test(input.tag) ? input.tag : null;
  const v = tag ? `&v=${tag}` : "";

  let title = DEFAULT_TITLE;
  let description = `${DEFAULT_DESC}${via}`;
  let image = `${api}/api/og`;
  let imageAlt = "sagitta.broker: call the move at 100×";

  if (route.kind === "market" && input.market) {
    const c = marketCopy(input.market, route.key, via);
    title = c.title;
    description = c.description;
    imageAlt = c.alt;
    const owner = route.side && ref ? `&side=${route.side === "up" ? 0 : 1}&owner=${ref}` : "";
    image = `${api}/api/og?m=${encodeURIComponent(route.key)}${owner}${v}`;
  } else if (route.kind === "wallet") {
    const who = short(route.address);
    title = `${who}'s 100× positions`;
    description = `${who}'s open sides at ±100×, valued at pot NAV. Nothing liquidates, and the other side is the one paying.${via}`;
    image = `${api}/api/og?owner=${route.address}${v}`;
    imageAlt = `${who}'s 100× positions and their worth at pot NAV`;
  } else if (route.kind === "site" && PAGES[pageKey(u.path)]) {
    const page = PAGES[pageKey(u.path)]!;
    title = page.title;
    description = `${page.description}${via}`;
  }

  return {
    title: plain(title, 120),
    description: plain(description, 400),
    url: canonical(u, route, origins),
    image,
    imageAlt: plain(imageAlt, 200),
    siteName: SITE_NAME,
    xHandle: input.xHandle && /^@[A-Za-z0-9_]{1,15}$/.test(input.xHandle) ? input.xHandle : null,
    cacheControl: PAGE_CACHE,
  };
}

/** HTML-escapes text for an attribute or element body. */
export function esc(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * One <meta> tag, escaped. PageMeta's fields are plain text and carry untrusted ERC-20 symbols, so markup is
 * only ever built from these (or from metaTags/headHtml), never from those fields.
 */
export interface MetaElement {
  attr: "property" | "name";
  key: string;
  /** The value, HTML-escaped by esc(): safe inside a double-quoted attribute of markup you write. */
  content: string;
  /** The whole tag, `<meta property="og:title" content="…" />`, for HTMLRewriter's append(html, { html: true }). */
  html: string;
}

/** Every Open Graph and X tag in metaTags()'s order, each escaped and ready to write. */
export function metaElements(m: PageMeta): MetaElement[] {
  const tags: [MetaElement["attr"], string, string][] = [
    ["property", "og:type", "website"],
    ["property", "og:site_name", m.siteName],
    ["property", "og:title", m.title],
    ["property", "og:description", m.description],
    ["property", "og:url", m.url],
    ["property", "og:image", m.image],
    ["property", "og:image:width", "1200"],
    ["property", "og:image:height", "630"],
    ["property", "og:image:alt", m.imageAlt],
    ["name", "twitter:card", "summary_large_image"],
    ["name", "twitter:title", m.title],
    ["name", "twitter:description", m.description],
    ["name", "twitter:image", m.image],
    ["name", "twitter:image:alt", m.imageAlt],
  ];
  if (m.xHandle) tags.push(["name", "twitter:site", m.xHandle]);
  return tags.map(([attr, key, value]) => {
    const content = esc(value);
    return { attr, key, content, html: `<meta ${attr}="${key}" content="${content}" />` };
  });
}

/** The <meta> lines page.ts appended before </head>. */
export function metaTags(m: PageMeta): string {
  return metaElements(m)
    .map((t) => t.html)
    .join("\n");
}

/** The whole preview head: <title>, the description, and the tags. */
export function headHtml(m: PageMeta): string {
  return [`<title>${esc(m.title)}</title>`, `<meta name="description" content="${esc(m.description)}" />`, metaTags(m)].join("\n");
}

/**
 * The SPA shell with this page's head: its <title> and description replaced, the tags added before </head>.
 * Port of page.ts L107. Replacements go through functions: a ticker starts with "$", and "$&" or "$'" in a
 * replacement string would splice the matched text back in (page.ts had that bug).
 */
export function injectHead(shell: string, m: PageMeta): string {
  const title = `<title>${esc(m.title)}</title>`;
  const desc = `<meta name="description" content="${esc(m.description)}" />`;
  const TITLE = /<title>[\s\S]*?<\/title>/i;
  const DESC = /<meta\s+name="description"[^>]*>/i;
  const hadTitle = TITLE.test(shell);
  const hadDesc = DESC.test(shell);
  const html = shell
    .replace(TITLE, () => title)
    .replace(DESC, () => desc)
    // Drop any Open Graph or X tags the shell ships, so a crawler sees one set.
    .replace(/\s*<meta\s+(?:property|name)="(?:og|twitter):[^"]*"[^>]*>/gi, () => "");
  const add = [hadTitle ? null : title, hadDesc ? null : desc, metaTags(m)].filter((x) => x !== null).join("\n");
  return html.replace(/<\/head>/i, () => `${add}\n</head>`);
}
