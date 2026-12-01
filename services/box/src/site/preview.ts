// port of app/edge/cards.ts (the site's Pages Function), for the box's own site hosts
// A market's page (/m/*) and a wallet's (/p/*) get their own link preview written into the shell, as the Pages Function
// writes it at the edge: the page's meta from GET /api/page, the shell's title, description and Open Graph and X tags
// replaced by @sagitta/og's headHtml, and the site card's static meta whenever the meta cannot be had. Everything a
// crawler reads is the same HTML the Function would send (test/site.test.ts holds the two side by side).
//
// What differs from the edge: the box asks its own router for the meta in-process (no network hop, no Cache API, no
// breaker: the og service holds each page's meta itself), still with a deadline, and charged to the visitor's IP as
// a request to /api/page would be. app/edge cannot run here as it is: a release ships services/ and packages/, not
// app/, and app/edge resolves @sagitta/og through app's own node_modules, which the box's install does not make.
import { esc, headHtml, pageMeta, PAGE_CACHE, previewPath, type PageMeta } from "@sagitta/og/meta";
import { plain as plainText } from "@sagitta/og/text";

/** app/edge/shell.ts API_META: the meta tag naming the build's API. */
export const API_META = "sagitta:api";
/** app/edge/shell.ts SITE_CARD_PATH: the site card in the build's own public/. */
export const SITE_CARD_PATH = "/og/site.png";
/** app/edge/shell.ts CSP_META: the shell's copy of its build's policy. */
export const CSP_META = "sagitta:csp";
/** app/edge/shell.ts FALLBACK_CSP: the policy sent when a shell carries none. */
export const FALLBACK_CSP = "frame-ancestors 'none'";
/** app/edge/shell.ts SECURITY_HEADERS (= app/scripts/build-mode.ts SECURITY_HEADERS). */
export const SECURITY_HEADERS: readonly (readonly [string, string])[] = [
  ["X-Frame-Options", "DENY"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
];

/** How long the meta may take before the static card is written instead (the edge's is 600 ms over the network). */
export const TIMEOUT_MS = 1_000;
/** A page path (with its query) longer than this is asked for without its query. */
const MAX_PATH = 512;

/** The site's X account, for twitter:site. */
export const X_HANDLE = "@sagittabroker";

/** Our hosts: sagitta.broker and its subdomains. Every URL written must be https on one. */
export const OUR_HOST = /^(?:[a-z0-9-]+\.)*sagitta\.broker$/;

/** Where the preview came from: the API's meta, or the static site card. */
export type CardSource = "api" | "static";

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

/** The shell's build: its API (API_META) and its site (the static og:url), each https on our hosts, or null. */
export function shellConfig(html: string): { api: string | null; site: string | null } {
  const attr = (re: RegExp) => re.exec(html)?.[1] ?? null;
  const api = attr(new RegExp(`<meta\\s+name="${API_META}"\\s+content="([^"]*)"`, "i"));
  const site = attr(/<meta\s+property="og:url"\s+content="([^"]*)"/i);
  return { api: ourOrigin(api), site: ourOrigin(site) };
}

const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** The API's answer, if it is well-formed meta whose URLs are https on our hosts, cleaned again; else null. */
export function validMeta(x: unknown): PageMeta | null {
  if (!x || typeof x !== "object") return null;
  const m = x as Record<string, unknown>;
  if (!isText(m.title, 300) || !isText(m.description, 1_000) || !isText(m.imageAlt, 400) || !isText(m.url, 2_000) || !isText(m.image, 2_000)) return null;
  if (ourOrigin(m.url) === null || ourOrigin(m.image) === null) return null;
  const title = plainText(m.title, 200);
  const description = plainText(m.description, 600);
  const imageAlt = plainText(m.imageAlt, 300);
  if (!title || !description || !imageAlt) return null;
  return {
    title,
    description,
    url: m.url,
    image: m.image,
    imageAlt,
    siteName: isText(m.siteName, 100) ? plainText(m.siteName, 60) || "sagitta.broker" : "sagitta.broker",
    xHandle: typeof m.xHandle === "string" && /^@[A-Za-z0-9_]{1,15}$/.test(m.xHandle) ? m.xHandle : null,
    cacheControl: PAGE_CACHE,
  };
}

/** The site card's static meta for a page: its own title and canonical URL where it has them, and the build's card. */
export function staticMeta(path: string, site: string): PageMeta {
  const m = pageMeta({ url: path, origins: { site }, xHandle: X_HANDLE });
  const site0 = pageMeta({ url: "/", origins: { site } });
  return { ...m, image: `${site}${SITE_CARD_PATH}`, imageAlt: site0.imageAlt };
}

/** The page's path with only the parameters that change it (og's previewPath), as the meta is asked for it. */
export function pagePath(url: URL): string {
  const path = previewPath(`${url.pathname}${url.search}`);
  return path.length <= MAX_PATH ? path : url.pathname.slice(0, MAX_PATH);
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

/** A noindex shell keeps its X-Robots-Tag on the preview's answer. */
const NOINDEX = /<meta\s+name="robots"\s+content="(noindex[^"]*)"/i;
/** The shell's Content-Security-Policy (CSP_META), which the build wrote from the same policy as its `_headers`. */
const POLICY = new RegExp(`<meta\\s+name="${CSP_META}"\\s+content="([^"<>]+)"`, "i");

/** The site's security headers on a preview's answer: the shell's own policy (else frame-ancestors 'none') and the companions. */
export function secure(headers: Headers, html: string): Headers {
  headers.set("content-security-policy", POLICY.exec(html)?.[1] ?? FALLBACK_CSP);
  for (const [k, v] of SECURITY_HEADERS) headers.set(k, v);
  return headers;
}

/** The page's meta as GET /api/page answers it, or null (any failure, or past the deadline). */
export type MetaSource = (path: string) => Promise<unknown>;

/** Within `ms`, or null. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([p, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The shell (`html`, sent with `base`'s headers) with the page at `url`'s preview in its head, as the Pages Function
 * writes it: the API's meta when it answers in time and well-formed, else the site card's static meta; the shell as it
 * is when it names no site of ours.
 */
export async function previewPage(html: string, url: URL, base: Headers, meta: MetaSource, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const headers = new Headers(base);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const noindex = NOINDEX.exec(html)?.[1];
  if (noindex) headers.set("x-robots-tag", noindex);
  secure(headers, html);
  const shell = () => new Response(html, { status: 200, headers });
  try {
    const { api, site } = shellConfig(html);
    if (!site) return shell();
    const path = pagePath(url);
    const fromApi = api ? validMeta(await within(meta(path), timeoutMs)) : null;
    return fromApi ? inject(shell(), fromApi, "api") : inject(shell(), staticMeta(path, site), "static");
  } catch {
    return shell();
  }
}
