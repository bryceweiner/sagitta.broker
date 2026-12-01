// The link preview of the pages whose cards follow live state (a market, /m/*, and a wallet, /p/*), written into the SPA
// shell at the edge, so a shared link unfurls into its own card on X, Telegram, Discord and Slack (their crawlers run no
// JavaScript). app/functions/_middleware.ts runs this as a Cloudflare Pages Function on just those routes
// (public/_routes.json), for every visitor alike: there is no user-agent check, so a crawler sees what a browser gets.
// Every other page is a static file with its preview baked in at build time (scripts/static-pages.ts), so it costs no
// Function call.
//
// For each GET it takes the shell Pages would serve (index.html), asks the build's API for the page's meta
// (GET /api/page?path=…, at most TIMEOUT_MS, held briefly in the isolate and at the edge), and replaces the shell's
// title, description and Open Graph and X tags with the page's own, escaped by @sagitta/og's headHtml. When the API
// cannot answer in time, or answers anything but well-formed meta on our hosts, it writes the site card's static meta
// instead (the site card served from the build itself, SITE_CARD_PATH), and stops asking for BREAKER_MS, so a slow API
// adds its timeout to one request, not to every one. Anything else that goes wrong serves the shell untouched, which
// already carries the same static card. Only the parameters that change a page (og's PREVIEW_PARAMS) reach the API and
// the cache keys, so `?x=<anything>` is the same page.
//
// Which API: the shell names its build's (API_META, which vite.config.ts writes from scripts/build-mode.ts for each
// build), so the production build's Function asks api.sagitta.broker and the staging build's api-staging.sagitta.broker.
// The Function's bundle names no host but our domain: it imports none of the build config but ./shell.ts.
//
// Security headers: Pages applies `_headers` to static files only, so every answer the Function writes carries the
// shell's own Content-Security-Policy (its CSP_META, written from the same policy as the build's `_headers`), never
// framed (frame-ancestors 'none', X-Frame-Options DENY), with the same companions (secure()).
//
// The production site is served by the box (owner, 2026-11-09), which writes the same previews with a port of this file
// (services/box/src/site/preview.ts); services/box/test/site.test.ts holds the two to the same HTML. Change both.
import { esc, headHtml, pageMeta, PAGE_CACHE, previewPath, type PageMeta } from "@sagitta/og/meta";
import { plain } from "@sagitta/og/text";
import { API_META, CSP_META, FALLBACK_CSP, SECURITY_HEADERS, SITE_CARD_PATH } from "./shell";

/** How long the API may take before the static card is written instead. */
export const TIMEOUT_MS = 600;
/** After a failure (a timeout, an error, an answer it can't use), how long the Function stops asking the API. */
export const BREAKER_MS = 15_000;
/** How long a page's meta is held at the edge (Cache API) and in the isolate. */
export const EDGE_TTL_S = 60;
const ISOLATE_TTL_MS = 30_000;
const ISOLATE_ENTRIES = 256;
/** A page path (with its query) longer than this is asked for without its query. */
const MAX_PATH = 512;

/** The site's X account, for twitter:site (the API sends the same). */
export const X_HANDLE = "@sagittabroker";

/** Our hosts: sagitta.broker and its subdomains. Every URL the Function writes or asks must be https on one. */
export const OUR_HOST = /^(?:[a-z0-9-]+\.)*sagitta\.broker$/;

/** What the Function needs of Cloudflare's Cache API (caches.default). */
export interface EdgeCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, res: Response): Promise<void>;
}

/** What a Pages Function gets that this one uses. */
export interface PagesContext {
  request: Request;
  next(): Promise<Response>;
  waitUntil?(p: Promise<unknown>): void;
}

export interface CardDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** caches.default at the edge; none in tests. */
  cache: EdgeCache | null;
  timeoutMs: number;
  now: () => number;
}

/** Where the preview came from: the API's meta, or the static site card. */
export type CardSource = "api" | "static";

/** The shell's build: its API (API_META) and its site (the static og:url), each https on our hosts, or null. */
export function shellConfig(html: string): { api: string | null; site: string | null } {
  const attr = (re: RegExp) => re.exec(html)?.[1] ?? null;
  const api = attr(new RegExp(`<meta\\s+name="${API_META}"\\s+content="([^"]*)"`, "i"));
  const site = attr(/<meta\s+property="og:url"\s+content="([^"]*)"/i);
  return { api: ourOrigin(api), site: ourOrigin(site) };
}

/** The origin of an https URL on our hosts, else null. */
export function ourOrigin(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.port && OUR_HOST.test(u.hostname) ? u.origin : null;
  } catch {
    return null;
  }
}

const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/**
 * The API's answer, if it is well-formed meta whose page and card URLs are https on our hosts: its text cleaned again
 * (no control or bidi characters), its X handle only if well-formed, and PAGE_CACHE as its Cache-Control whatever the
 * API says (the one value a page is sent with). Else null.
 */
export function validMeta(x: unknown): PageMeta | null {
  if (!x || typeof x !== "object") return null;
  const m = x as Record<string, unknown>;
  if (!isText(m.title, 300) || !isText(m.description, 1_000) || !isText(m.imageAlt, 400) || !isText(m.url, 2_000) || !isText(m.image, 2_000)) return null;
  if (ourOrigin(m.url) === null || ourOrigin(m.image) === null) return null;
  const title = plain(m.title, 200);
  const description = plain(m.description, 600);
  const imageAlt = plain(m.imageAlt, 300);
  if (!title || !description || !imageAlt) return null;
  return {
    title,
    description,
    url: m.url,
    image: m.image,
    imageAlt,
    siteName: isText(m.siteName, 100) ? plain(m.siteName, 60) || "sagitta.broker" : "sagitta.broker",
    xHandle: typeof m.xHandle === "string" && /^@[A-Za-z0-9_]{1,15}$/.test(m.xHandle) ? m.xHandle : null,
    cacheControl: PAGE_CACHE,
  };
}

/**
 * The site card's static meta for a page: its own title and canonical URL where it has them (pageMeta's, without any
 * market or wallet data), and the site card served from the build.
 */
export function staticMeta(path: string, site: string): PageMeta {
  const m = pageMeta({ url: path, origins: { site }, xHandle: X_HANDLE });
  const site0 = pageMeta({ url: "/", origins: { site } });
  return { ...m, image: `${site}${SITE_CARD_PATH}`, imageAlt: site0.imageAlt };
}

/**
 * The page's path with only the parameters that change it (og's previewPath, in a fixed order), as the API is asked for
 * it and as every cache keys it: `/m/pons?utm=1&ref=0x…` and `/m/pons?ref=0x…` are one page, and `?x=<random>` can't
 * get past a cache.
 */
export function pagePath(url: URL): string {
  const path = previewPath(`${url.pathname}${url.search}`);
  return path.length <= MAX_PATH ? path : url.pathname.slice(0, MAX_PATH);
}

/**
 * Where a page's meta is held in the Cache API: a key on the site's own host under a path the site never serves, so it
 * can never collide with anything the API's CDN caches.
 */
export function cacheKey(site: string, path: string): string {
  return `${site}/__card-meta?path=${encodeURIComponent(path)}`;
}

const held = new Map<string, { at: number; meta: PageMeta }>();
/** The API's origin → until when (ms) the Function does not ask it, after a failure. */
const tripped = new Map<string, number>();

/** For tests: forget the isolate's held meta and any tripped breaker. */
export function forgetHeld(): void {
  held.clear();
  tripped.clear();
}

/**
 * The page's meta: held in the isolate, else at the edge, else asked of the API with a deadline, unless the API failed in
 * the last BREAKER_MS. Null on any failure, which also trips the breaker.
 */
export async function apiMeta(api: string, site: string, path: string, deps: CardDeps, waitUntil?: (p: Promise<unknown>) => void): Promise<PageMeta | null> {
  const key = cacheKey(site, path);
  const now = deps.now();
  const mine = held.get(key);
  if (mine && now - mine.at < ISOLATE_TTL_MS) return mine.meta;
  const hold = (meta: PageMeta) => {
    held.delete(key);
    held.set(key, { at: now, meta });
    for (const k of held.keys()) {
      if (held.size <= ISOLATE_ENTRIES) break;
      held.delete(k);
    }
    return meta;
  };
  try {
    const edge = await deps.cache?.match(new Request(key));
    const fromEdge = edge ? validMeta(await edge.json()) : null;
    if (fromEdge) return hold(fromEdge);
  } catch {
    // a cache miss, in effect
  }
  if ((tripped.get(api) ?? 0) > now) return null;
  const trip = () => {
    tripped.set(api, deps.now() + BREAKER_MS);
    return null;
  };
  try {
    const res = await deps.fetch(`${api}/api/page?path=${encodeURIComponent(path)}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(deps.timeoutMs) });
    if (!res.ok) return trip();
    const meta = validMeta(await res.json());
    if (!meta) return trip();
    tripped.delete(api);
    if (deps.cache) {
      const put = deps.cache.put(new Request(key), new Response(JSON.stringify(meta), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${EDGE_TTL_S}` } }));
      if (waitUntil) waitUntil(put.catch(() => {}));
      else await put.catch(() => {});
    }
    return hold(meta);
  } catch {
    return trip();
  }
}

/** The shell with this page's head: the shell's own title, description and Open Graph and X tags out, the page's in. */
export function inject(shell: Response, meta: PageMeta, source: CardSource): Response {
  const head = `${headHtml(meta)}\n<link rel="canonical" href="${esc(meta.url)}" />\n`;
  const out = new HTMLRewriter()
    .on('title, meta[name="description"], meta[property^="og:"], meta[name^="twitter:"], link[rel="canonical"]', { element: (el) => void el.remove() })
    .on("head", { element: (el) => void el.append(head, { html: true }) })
    .transform(shell);
  const headers = new Headers(out.headers);
  headers.delete("content-length");
  headers.delete("etag");
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", meta.cacheControl || PAGE_CACHE);
  headers.set("x-sagitta-card", source);
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}

/** A noindex shell (the staging build's) keeps its X-Robots-Tag on the Function's answers: Pages applies _headers to assets only. */
const NOINDEX = /<meta\s+name="robots"\s+content="(noindex[^"]*)"/i;

/** The shell's Content-Security-Policy (CSP_META), which the build wrote from the same policy as its `_headers`. */
const POLICY = new RegExp(`<meta\\s+name="${CSP_META}"\\s+content="([^"<>]+)"`, "i");

/**
 * The site's security headers on a Function answer, which `_headers` never reaches: the shell's own policy (or, from a
 * shell that names none, frame-ancestors 'none' alone) and the companions every page carries.
 */
export function secure(headers: Headers, html: string): Headers {
  headers.set("content-security-policy", POLICY.exec(html)?.[1] ?? FALLBACK_CSP);
  for (const [k, v] of SECURITY_HEADERS) headers.set(k, v);
  return headers;
}

const defaults = (): CardDeps => ({
  fetch: (input, init) => fetch(input, init),
  cache: (globalThis as { caches?: { default?: EdgeCache } }).caches?.default ?? null,
  timeoutMs: TIMEOUT_MS,
  now: () => Date.now(),
});

/** The Pages Function: each routed page's shell, with that page's link preview in its head. */
export function cardsMiddleware(over: Partial<CardDeps> = {}) {
  return async (ctx: PagesContext): Promise<Response> => {
    const res = await ctx.next();
    if (ctx.request.method !== "GET" || !res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
    let html: string;
    try {
      html = await res.clone().text();
    } catch {
      return res;
    }
    const headers = new Headers(res.headers);
    // the text is decoded: whatever length or encoding the asset was sent with no longer holds
    headers.delete("content-length");
    headers.delete("content-encoding");
    const noindex = NOINDEX.exec(html)?.[1];
    if (noindex) headers.set("x-robots-tag", noindex);
    secure(headers, html);
    const shell = () => new Response(html, { status: res.status, statusText: res.statusText, headers });
    try {
      const deps = { ...defaults(), ...over };
      const { api, site } = shellConfig(html);
      if (!site) return shell();
      const path = pagePath(new URL(ctx.request.url));
      const fromApi = api ? await apiMeta(api, site, path, deps, ctx.waitUntil?.bind(ctx)) : null;
      return fromApi ? inject(shell(), fromApi, "api") : inject(shell(), staticMeta(path, site), "static");
    } catch {
      return shell();
    }
  };
}
