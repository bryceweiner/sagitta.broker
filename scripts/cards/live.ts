// The share-card check against a live deployment, as X's crawler sees it (Twitterbot's user agent):
//
//   bun run cards:check https://sagitta.broker [--docs https://docs.sagitta.broker] [--strict]
//
// Every page the router has is fetched: the fixed pages, which are files with their previews baked in (the app's
// STATIC_PAGES, and /), and the routes the deployment's own /_routes.json sends to its Pages Function, with real samples:
// a market of each category from the API's /api/markets (the API named in the page's own head), and a wallet. With
// --docs, every page in the docs site's sitemap too. Each head is checked like the offline crawls (check.ts), and each card is fetched and must be a PNG of exactly
// 1200 × 630 under 5 MB. A page route served the static card (x-sagitta-card: static: the box did not answer) is a
// warning, and a failure with --strict. Exits 1 on any problem.
//
// It reads public pages only. staging.sagitta.broker sits behind Cloudflare Access, so it cannot be crawled this way;
// its API host, api-staging.sagitta.broker, is public, and its cards can be fetched directly.
import { STATIC_PAGES } from "../../app/scripts/static-pages";
import { checkHead, pngProblems } from "./check";

export const TWITTERBOT = "Twitterbot/1.0";
/** Any wallet has a card; this one needs no history. */
export const SAMPLE_WALLET = "0x000000000000000000000000000000000000dEaD";
/**
 * The market page checked when the API lists no market yet: BTC / USD's lead market, one of the 13 Chainlink feeds every
 * Elysium launch lists (a key with no market still serves the site's card).
 */
export const SAMPLE_MARKET = "/m/btc-usd";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface PageResult {
  url: string;
  problems: string[];
  warnings: string[];
  image: string | null;
  source: string | null;
}

const get = (fetch: Fetch, url: string) => fetch(url, { headers: { "user-agent": TWITTERBOT, accept: "text/html,image/png,*/*" }, redirect: "follow" });

/** One page as X's crawler fetches it: its head, then its card. */
export async function checkPage(fetch: Fetch, url: string): Promise<PageResult> {
  const r: PageResult = { url, problems: [], warnings: [], image: null, source: null };
  let res: Response;
  try {
    res = await get(fetch, url);
  } catch (e) {
    r.problems.push(`could not be fetched: ${e instanceof Error ? e.message : String(e)}`);
    return r;
  }
  if (res.status !== 200) r.problems.push(`answers ${res.status}`);
  r.source = res.headers.get("x-sagitta-card");
  const head = await checkHead(await res.text());
  r.problems.push(...head.problems);
  r.image = head.image;
  if (!head.image || head.problems.some((p) => p.startsWith("og:image "))) return r;
  try {
    const img = await get(fetch, head.image);
    if (img.status !== 200) r.problems.push(`its card answers ${img.status}`);
    const type = img.headers.get("content-type") ?? "";
    if (!type.startsWith("image/png")) r.problems.push(`its card is ${type || "untyped"}, not image/png`);
    r.problems.push(...pngProblems(new Uint8Array(await img.arrayBuffer())).map((p) => `its card ${p}`));
  } catch (e) {
    r.problems.push(`its card could not be fetched: ${e instanceof Error ? e.message : String(e)}`);
  }
  return r;
}

/** The pages to check on the site: `/`, the fixed pages, and its _routes.json, each wildcard filled from the live API. */
export async function sitePages(fetch: Fetch, base: string): Promise<string[]> {
  const origin = new URL(base).origin;
  const routes = (await (await get(fetch, `${origin}/_routes.json`)).json()) as { include?: string[] };
  const include = routes.include ?? ["/"];
  const shell = await (await get(fetch, `${origin}/`)).text();
  const api = /<meta\s+name="sagitta:api"\s+content="([^"]+)"/.exec(shell)?.[1] ?? null;
  // a market of each category, as the board lists them (one call: the API's budget for callers without a key is small)
  let markets: string[] = [];
  if (api) {
    try {
      const body = (await (await fetch(`${api}/api/markets`, { headers: { accept: "application/json" } })).json()) as { markets?: { market: string; category: string }[] };
      const seen = new Set<string>();
      markets = (body.markets ?? []).filter((m) => !seen.has(m.category) && seen.add(m.category)).map((m) => m.market);
    } catch {
      markets = [];
    }
  }
  const out: string[] = ["/", ...STATIC_PAGES.map((p) => p.path)];
  for (const p of include) {
    if (p === "/m/*") out.push(...(markets.length ? markets.map((m) => `/m/${m}`) : [SAMPLE_MARKET]));
    else if (p === "/p/*") out.push(`/p/${SAMPLE_WALLET}`);
    else if (!p.includes("*") && !out.includes(p)) out.push(p);
  }
  return out.map((p) => `${origin}${p}`);
}

/** Every page in a docs site's sitemap. */
export async function docsPages(fetch: Fetch, docs: string): Promise<string[]> {
  const origin = new URL(docs).origin;
  const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!.trim());
  const index = await (await get(fetch, `${origin}/sitemap-index.xml`)).text();
  const pages: string[] = [];
  for (const map of locs(index)) pages.push(...locs(await (await get(fetch, map)).text()));
  return pages;
}

export interface LiveReport {
  pages: PageResult[];
  failed: number;
  warned: number;
}

export async function checkLive(fetch: Fetch, base: string, o: { docs?: string | null; strict?: boolean } = {}): Promise<LiveReport> {
  const urls = [...(await sitePages(fetch, base)), ...(o.docs ? await docsPages(fetch, o.docs) : [])];
  const pages: PageResult[] = [];
  for (const url of urls) {
    const r = await checkPage(fetch, url);
    if (r.source === "static") (o.strict ? r.problems : r.warnings).push("served the static card: the API did not answer in time");
    pages.push(r);
  }
  return { pages, failed: pages.filter((p) => p.problems.length).length, warned: pages.filter((p) => p.warnings.length).length };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const base = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--docs");
  const docsAt = args.indexOf("--docs");
  const docs = docsAt >= 0 ? (args[docsAt + 1] ?? null) : null;
  if (!base || !/^https?:\/\//.test(base)) {
    console.error("usage: bun run cards:check <base-url> [--docs <docs-url>] [--strict]");
    process.exit(64);
  }
  const report = await checkLive((url, init) => fetch(url, init), base, { docs, strict: args.includes("--strict") });
  for (const p of report.pages) {
    const mark = p.problems.length ? "✗" : p.warnings.length ? "!" : "✓";
    console.log(`${mark} ${p.url}${p.source ? ` (${p.source})` : ""}`);
    for (const x of [...p.problems, ...p.warnings]) console.log(`    ${x}`);
  }
  console.log(`cards:check: ${report.pages.length} pages, ${report.failed} with problems, ${report.warned} with warnings`);
  process.exit(report.failed ? 1 : 0);
}
