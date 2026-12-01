// The check each app build must pass before it ships (scripts/build-mode.ts describes the builds): a staging build
// needs every staging marker, and a production build may carry none, nor any mock board text, nor the words "mock" or
// "staging" anywhere outside MOCK_WORD_ALLOWED. Both must load Turnstile's script with the real widget's site key and
// never carry Cloudflare's test key, and both must read the chain from their network's public endpoints and name no
// RPC relay (the API serves none). The mock build (dev only) passes neither.
//
// Both must also ship their link previews (cardProblems): the shell names its own API for the Pages Function and carries
// the site card's full static meta on its own site; each static page carries its own; the card itself (a 1200 × 630
// PNG); _routes.json for the Function's two routes; and no top-level 404.html. Neither the shell's preview nor a static
// page's may name another line's unit, chain, venue or explorer (otherWordProblems, @sagitta/copy's OTHER_WORDS).
//
// No build may carry another line's markers anywhere it ships (otherLineProblems): Robinhood Chain's name, hosts and
// stock-token names, the Pons launchpad, the Solana line's launchpads, pools and lamports, strings only another line's
// data or copy would bring in (the wallet stack names ETH, SOL and validators, never these). The preview build, which
// cannot pass the production check while the mainnet record is pending, runs this check alone (`words`). The strings
// the app's own sources ship are held to the whole list by scripts/words.test.ts.
//
// Both must send the site's security headers (securityProblems): `_headers` gives every path the build's own
// Content-Security-Policy with frame-ancestors 'none' and its companions, and the shell and each static page carry the
// same policy for the Pages Function. A production build must not be a local preview (made from an incomplete mainnet
// record with SAGITTA_ALLOW_PENDING_MAINNET=1), and the checkout's mainnet record must be complete (recordProblems).
//
// usage: bun scripts/check-build.ts <production|staging|words> <dir>

import { join } from "node:path";
import { OTHER_WORDS } from "@sagitta/copy";
import { ELYSIUM_BROWSER_RPCS } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET, elysiumTestnetMarkers } from "@sagitta/config/elysium-testnet";
import { findTestnetMarkers } from "@sagitta/config/testnet";
import { checkHead, pngProblems, readHead } from "../../scripts/cards/check";
import { API_META, SITE_CARD_PATH } from "../edge/shell";
import { STATIC_PAGES } from "./static-pages";
import {
  type BuildMode,
  contentSecurityPolicy,
  cspMeta,
  headersForAll,
  MAINNET_RECORD_PATH,
  mainnetRecordProblems,
  MOCK_MARKERS,
  MOCK_WORD_ALLOWED,
  NETWORK_RPCS,
  NOINDEX,
  PENDING_MAINNET_ENV,
  PREVIEW_META,
  PRODUCTION_API,
  PRODUCTION_SITE,
  SECURITY_HEADERS,
  STAGING_API,
  STAGING_API_HOST,
  STAGING_SITE,
  TURNSTILE_SCRIPT,
  TURNSTILE_SITE_KEYS,
  TURNSTILE_TEST_SITE_KEY,
} from "./build-mode";

/** One marker of the staging build, and whether `dir` carries it. */
export type Marker = { readonly name: string; readonly found: boolean; readonly where?: string };

async function text(path: string): Promise<string | null> {
  const f = Bun.file(path);
  return (await f.exists()) ? f.text() : null;
}

/** Every text file the build ships, as [path relative to dir, contents]. */
async function shipped(dir: string): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for await (const rel of new Bun.Glob("**/*").scan({ cwd: dir, dot: true, onlyFiles: true })) {
    if (!/\.(?:html|m?js|css|json|txt|xml|svg|map|webmanifest)$|(?:^|\/)_(?:headers|redirects)$/.test(rel)) continue;
    out.push([rel, await Bun.file(`${dir}/${rel}`).text()]);
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * The staging markers in a built `dir`: the noindex meta, robots.txt, the X-Robots-Tag header, the staging API host,
 * the staging redirects, and the testnet itself (packages/config's Elysium testnet markers: chain 99801, the testnet's
 * endpoints and WHYPE, the staging contracts).
 */
export async function stagingMarkers(dir: string): Promise<Marker[]> {
  const files = await shipped(dir);
  const index = (await text(`${dir}/index.html`)) ?? "";
  const robots = await text(`${dir}/robots.txt`);
  const headers = await text(`${dir}/_headers`);
  const redirects = (await text(`${dir}/_redirects`)) ?? "";
  const first = (test: (body: string) => boolean) => files.find(([, body]) => test(body))?.[0];
  const testnet = elysiumTestnetMarkers();
  const testnetIn = first((body) => findTestnetMarkers(body, testnet).length > 0);
  const apiIn = first((body) => body.includes(STAGING_API_HOST));
  return [
    { name: "robots meta noindex", found: /<meta\s+name="robots"\s+content="noindex/i.test(index), where: "index.html" },
    { name: "robots.txt Disallow: /", found: robots !== null && /^Disallow:\s*\/\s*$/m.test(robots), where: "robots.txt" },
    { name: "X-Robots-Tag noindex", found: headers !== null && /X-Robots-Tag:\s*noindex/i.test(headers), where: "_headers" },
    { name: "staging API host", found: apiIn !== undefined, where: apiIn },
    { name: "redirects to the staging API", found: redirects.includes(`${STAGING_API}/api`), where: "_redirects" },
    { name: "testnet chain and contracts", found: testnetIn !== undefined, where: testnetIn },
  ];
}

/** The mock board's own text in a built `dir` (MOCK_MARKERS): which markers, and the first file holding each. */
export async function mockMarkers(dir: string): Promise<Marker[]> {
  const files = await shipped(dir);
  return MOCK_MARKERS.map((name) => {
    const where = files.find(([, body]) => body.includes(name))?.[0];
    return { name, found: where !== undefined, ...(where ? { where } : {}) };
  });
}

/**
 * The public endpoints each deployed build reads the chain from, in its network's order (src/network.ts,
 * src/network.staging.ts): straight from the visitor's browser, with nothing of ours attached. Mainnet's are
 * packages/config's ELYSIUM_BROWSER_RPCS: Kinetiq's, then the owner's second endpoint once it is set there.
 */
export const PUBLIC_RPCS: Readonly<Record<"production" | "staging", readonly string[]>> = {
  production: ELYSIUM_BROWSER_RPCS,
  staging: [ELYSIUM_TESTNET.publicRpc],
};

/**
 * Every absolute JSON-RPC relay URL (`<scheme>://<host>/api/rpc`) the shipped scripts name, with the first file naming
 * each. A deployed build names none: the API serves no RPC.
 */
export async function relays(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [rel, body] of await shipped(dir)) {
    if (!/\.m?js$/.test(rel)) continue;
    for (const m of body.matchAll(/https?:\/\/[^\s"'`<>()\\]+?\/api\/rpc(?![\w/-])/g)) if (!out.has(m[0])) out.set(m[0], rel);
  }
  return out;
}

/**
 * Why a deployed build's chain reads are wrong: its scripts must name its network's public endpoints (PUBLIC_RPCS) and
 * no RPC relay, and must name its own API. A build pointed elsewhere (SAGITTA_API, SAGITTA_CHAIN_RPC) also carries
 * Turnstile's test key, which turnstileProblems refuses.
 */
export async function chainProblems(dir: string, mode: "production" | "staging"): Promise<string[]> {
  const scripts = (await shipped(dir)).filter(([rel]) => /\.m?js$/.test(rel)).map(([, body]) => body);
  const problems = [...(await relays(dir))].map(([url, file]) => `the ${mode} build names an RPC relay: ${url} (${file}); the API serves none`);
  for (const url of PUBLIC_RPCS[mode]) if (!scripts.some((body) => body.includes(url))) problems.push(`the ${mode} build does not read the chain from ${url}`);
  const api = mode === "staging" ? STAGING_API : PRODUCTION_API;
  if (!scripts.some((body) => body.includes(api))) problems.push(`the ${mode} build does not read ${api}`);
  return problems;
}

/**
 * Why a deployed build's Turnstile is wrong: its scripts must name Turnstile's script and the real widget's site key,
 * and never Cloudflare's always-pass test key (a page with it gets no site token from a real box).
 */
export async function turnstileProblems(dir: string, mode: "production" | "staging"): Promise<string[]> {
  const scripts = (await shipped(dir)).filter(([rel]) => /\.m?js$/.test(rel)).map(([, body]) => body);
  const has = (text: string) => scripts.some((body) => body.includes(text));
  const problems: string[] = [];
  if (!has(TURNSTILE_SCRIPT.split("?")[0]!)) problems.push(`the ${mode} build does not load Turnstile's script`);
  if (!has(TURNSTILE_SITE_KEYS[mode])) problems.push(`the ${mode} build lacks its Turnstile site key`);
  if (has(TURNSTILE_TEST_SITE_KEY)) problems.push(`the ${mode} build carries Cloudflare's Turnstile test key`);
  return problems;
}

/** Every "mock" or "staging", in any case, outside MOCK_WORD_ALLOWED's contexts: [file, excerpt]. */
export async function forbiddenWords(dir: string): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const [rel, body] of await shipped(dir)) {
    for (const m of body.matchAll(/mock|staging/gi)) {
      const at = m.index ?? 0;
      const excerpt = body.slice(Math.max(0, at - 40), at + 40);
      if (MOCK_WORD_ALLOWED.some((a) => a.context.test(excerpt))) continue;
      out.push([rel, excerpt.replace(/\s+/g, " ")]);
    }
  }
  return out;
}

/**
 * Why `dir` may not ship as `mode`, or [] when it may: a staging build needs every staging marker, and a production
 * build may carry none of them, nor the production API's absence (its redirects must name the production API). Each
 * build must read the chain from its network's public endpoints and its own API, and name no RPC relay.
 */
export async function checkBuild(mode: BuildMode, dir: string): Promise<string[]> {
  if (!(await Bun.file(`${dir}/index.html`).exists())) return [`${dir}/index.html is missing: build first`];
  const markers = await stagingMarkers(dir);
  const problems: string[] = [];
  if (mode === "staging") {
    for (const m of markers) if (!m.found) problems.push(`the staging build lacks: ${m.name}`);
    for (const m of await mockMarkers(dir)) if (m.found) problems.push(`the staging build carries the mock board: ${m.name} (${m.where})`);
    const redirects = (await text(`${dir}/_redirects`)) ?? "";
    if (redirects.includes(PRODUCTION_API)) problems.push("_redirects sends /api to the production API");
    problems.push(...(await chainProblems(dir, mode)));
    problems.push(...(await turnstileProblems(dir, mode)));
    problems.push(...(await otherLineProblems(dir, mode)));
  } else {
    for (const m of markers) if (m.found) problems.push(`the production build carries a staging marker: ${m.name}${m.where ? ` (${m.where})` : ""}`);
    for (const m of await mockMarkers(dir)) if (m.found) problems.push(`the production build carries the mock board: ${m.name} (${m.where})`);
    for (const [file, excerpt] of (await forbiddenWords(dir)).slice(0, 5)) problems.push(`the production build says mock or staging: ${file}: …${excerpt}…`);
    if ((await text(`${dir}/index.html`))?.includes(PREVIEW_META)) problems.push(PREVIEW_REFUSAL);
    const redirects = (await text(`${dir}/_redirects`)) ?? "";
    if (!redirects.includes(`${PRODUCTION_API}/api`)) problems.push("_redirects does not send /api to the production API");
    problems.push(...(await chainProblems(dir, "production")));
    problems.push(...(await turnstileProblems(dir, "production")));
    problems.push(...(await otherLineProblems(dir, "production")));
  }
  return problems;
}

/**
 * Strings only another line's own data or copy would put in a bundle, and no third-party code the app ships carries (the
 * wallet stack names ETH, Ether, SOL and validators, never these): Robinhood Chain's hosts and stock tokens ("Tesla •
 * Robinhood Token") and Chainlink feeds ("Robinhood AAPL / USD"), the Solana line's other launchpads' pools, lamports,
 * and the words the first port removed. A stock token's company may be named Robinhood (Robinhood Markets): only the
 * chain's hosts, its tokens and its feeds are markers. The memecoin origins and launchpads are this line's own words now
 * (docs/decisions.md, "Guard words for memecoins"): Robinhood Chain, Pons, Pump.fun and PumpSwap pass. @sagitta/config
 * is marked free of side effects, so the bundle keeps only the config modules it reads, never Robinhood Chain's lists.
 */
export const OTHER_LINE_MARKERS = /Robinhood Token|Robinhood [A-Z0-9.]+(?: \/ |-)USD|chain\.robinhood\.com|\blamports?\b|Raydium|Meteora|r-fstacc|\bdegens\b/i;

/** Why a build carries another line's markers (OTHER_LINE_MARKERS): the first file and excerpt for each marker found. */
export async function otherLineProblems(dir: string, mode: string): Promise<string[]> {
  const seen = new Map<string, string>();
  const all = new RegExp(OTHER_LINE_MARKERS.source, "gi");
  for (const [rel, body] of await shipped(dir)) {
    for (const m of body.matchAll(all)) {
      const word = m[0].toLowerCase();
      if (seen.has(word)) continue;
      const at = m.index ?? 0;
      seen.set(word, `the ${mode} build carries another line's word "${m[0]}": ${rel}: …${body.slice(Math.max(0, at - 40), at + 40).replace(/\s+/g, " ")}…`);
    }
  }
  return [...seen.values()];
}

/** Why a production build made from an incomplete mainnet record (with PENDING_MAINNET_ENV) may not ship. */
export const PREVIEW_REFUSAL = `the production build is a local preview (made with ${PENDING_MAINNET_ENV}=1 from an incomplete mainnet record): it never ships`;

/**
 * Why the mainnet record at `root` (the checkout running this check) cannot ship in a production build, or [] when it
 * can: the file must be there and complete (build-mode.ts mainnetRecordProblems, which mirrors parseDeployment and
 * also requires the start block and the v4 block).
 */
export async function recordProblems(root: string): Promise<string[]> {
  const body = await text(`${root}/${MAINNET_RECORD_PATH}`);
  if (body === null) return [`${MAINNET_RECORD_PATH} is missing`];
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return [`${MAINNET_RECORD_PATH} is not JSON`];
  }
  return mainnetRecordProblems(raw).map((p) => `${MAINNET_RECORD_PATH}: ${p}`);
}

/** Cloudflare Pages reads at most this many characters on a `_headers` line. */
export const HEADER_LINE_MAX = 2_000;

export { headersForAll };

/**
 * Why a deployed build's security headers are wrong: `_headers` must give every path (`/*`) the build's own
 * Content-Security-Policy (contentSecurityPolicy for its API and its network's public endpoints), with frame-ancestors
 * 'none', and every header in SECURITY_HEADERS (staging also its noindex), each line within Pages' limit; and the shell
 * and every static page must carry the same policy in CSP_META, which the Pages Function sends on /m/* and /p/*.
 */
export async function securityProblems(mode: "production" | "staging", dir: string): Promise<string[]> {
  const policy = contentSecurityPolicy({ api: mode === "staging" ? STAGING_API : PRODUCTION_API, rpcs: NETWORK_RPCS[mode] });
  const file = await text(`${dir}/_headers`);
  if (file === null) return [`the ${mode} build has no _headers`];
  const problems: string[] = [];
  const all = headersForAll(file);
  if (!all) return [`the ${mode} build's _headers has no rule for every path (/*)`];
  const csp = all.get("content-security-policy");
  if (!csp) problems.push(`the ${mode} build's _headers sends no Content-Security-Policy`);
  else {
    if (csp !== policy) problems.push(`the ${mode} build's Content-Security-Policy is not its own: ${csp}`);
    if (!/(?:^|;)\s*frame-ancestors 'none'(?:;|$)/.test(csp)) problems.push(`the ${mode} build's Content-Security-Policy lets other sites frame it (frame-ancestors 'none' is missing)`);
  }
  for (const [k, v] of SECURITY_HEADERS) if (all.get(k.toLowerCase()) !== v) problems.push(`the ${mode} build's _headers lacks ${k}: ${v}`);
  if (mode === "staging" && all.get("x-robots-tag") !== NOINDEX) problems.push(`the staging build's _headers lacks X-Robots-Tag: ${NOINDEX}`);
  for (const l of file.split("\n")) if (l.length > HEADER_LINE_MAX) problems.push(`the ${mode} build's _headers has a line over ${HEADER_LINE_MAX} characters, which Pages would not read`);
  for (const page of ["index.html", ...STATIC_PAGES.map((p) => p.file)]) {
    const html = await text(`${dir}/${page}`);
    if (html !== null && !html.includes(cspMeta(policy))) problems.push(`the ${mode} build's ${page} does not carry its policy for the Pages Function`);
  }
  return problems;
}

/**
 * The other lines' units, chains, venues and explorer, which a deployed page's preview never carries: @sagitta/copy's
 * OTHER_WORDS, the one list every guard reads (the copy's voice test, the share cards' test less SOL, the app's words
 * test, the box's test of what its API serves).
 */
export { OTHER_WORDS };

/** The head's lines a link preview shows: the title, the description and the Open Graph and X text. */
const PREVIEW_TEXT = ["description", "og:title", "og:description", "og:image:alt", "og:site_name", "twitter:title", "twitter:description", "twitter:image:alt"] as const;

/** Every preview line of `html`'s head that names another line's word (OTHER_WORDS), as `label`'s problems. */
export async function otherWordProblems(label: string, html: string): Promise<string[]> {
  const head = await readHead(html);
  const lines: [string, string][] = [["title", head.title ?? ""], ...PREVIEW_TEXT.flatMap((k) => (head.tags.get(k) ?? []).map((v): [string, string] => [k, v]))];
  const problems: string[] = [];
  for (const [k, v] of lines) {
    const m = v.match(OTHER_WORDS);
    if (m) problems.push(`${label}'s ${k} says "${m[0]}", another line's word: ${v}`);
  }
  return problems;
}

/**
 * The routes public/_routes.json sends to the Pages Function: a market's page and a wallet's, whose cards follow live
 * state. Never an asset, never everything: every other page is a file with its preview baked in (STATIC_PAGES).
 */
export const FUNCTION_ROUTES = ["/m/*", "/p/*"] as const;

/**
 * Why a deployed build's link previews are wrong: its shell must name its own API (API_META, which the Pages Function
 * asks) and carry the site card's full static meta on its own site; each static page must be in the build with its own
 * correct preview; the card must be in the build, a 1200 × 630 PNG; _routes.json must send exactly FUNCTION_ROUTES to
 * the Function; and there must be no top-level 404.html, which would turn off Pages' single-page fallback.
 */
export async function cardProblems(mode: "production" | "staging", dir: string): Promise<string[]> {
  const api = mode === "staging" ? STAGING_API : PRODUCTION_API;
  const site = mode === "staging" ? STAGING_SITE : PRODUCTION_SITE;
  const html = (await text(`${dir}/index.html`)) ?? "";
  const problems: string[] = [];
  const head = await checkHead(html);
  for (const p of head.problems) problems.push(`the ${mode} build's shell: ${p}`);
  problems.push(...(await otherWordProblems(`the ${mode} build's shell`, html)));
  const tag = (k: string) => head.head.tags.get(k)?.[0] ?? null;
  if (tag(API_META) !== api) problems.push(`the ${mode} build's shell names ${tag(API_META) ?? "no API"} for its previews, not ${api}`);
  if (tag("og:url") !== `${site}/`) problems.push(`the ${mode} build's shell says og:url ${tag("og:url")}, not ${site}/`);
  if (head.image !== `${site}${SITE_CARD_PATH}`) problems.push(`the ${mode} build's shell shows ${head.image} as its card, not ${site}${SITE_CARD_PATH}`);
  for (const page of STATIC_PAGES) {
    const body = await text(`${dir}/${page.file}`);
    if (body === null) {
      problems.push(`the ${mode} build lacks ${page.file}, ${page.path} with its preview`);
      continue;
    }
    const h = await checkHead(body);
    for (const p of h.problems) problems.push(`the ${mode} build's ${page.file}: ${p}`);
    problems.push(...(await otherWordProblems(`the ${mode} build's ${page.file}`, body)));
    const url = h.head.tags.get("og:url")?.[0];
    if (url !== `${site}${page.path}`) problems.push(`the ${mode} build's ${page.file} says og:url ${url}, not ${site}${page.path}`);
    if (h.image !== `${site}${SITE_CARD_PATH}`) problems.push(`the ${mode} build's ${page.file} shows ${h.image} as its card`);
  }
  if (await Bun.file(`${dir}/404.html`).exists()) problems.push(`the ${mode} build has a top-level 404.html, which turns off Pages' single-page fallback`);
  const card = Bun.file(`${dir}${SITE_CARD_PATH}`);
  if (!(await card.exists())) problems.push(`the ${mode} build lacks its site card ${SITE_CARD_PATH}`);
  else for (const p of pngProblems(new Uint8Array(await card.arrayBuffer()))) problems.push(`the ${mode} build's site card ${p}`);
  const routes = await text(`${dir}/_routes.json`);
  let parsed: { version?: unknown; include?: unknown; exclude?: unknown } | null = null;
  try {
    parsed = routes === null ? null : JSON.parse(routes);
  } catch {
    parsed = null;
  }
  if (!parsed) problems.push(`the ${mode} build lacks a readable _routes.json`);
  else if (parsed.version !== 1 || JSON.stringify(parsed.include) !== JSON.stringify(FUNCTION_ROUTES) || JSON.stringify(parsed.exclude) !== "[]") {
    problems.push(`the ${mode} build's _routes.json must send exactly ${FUNCTION_ROUTES.join(" ")} to the Pages Function`);
  }
  return problems;
}

if (import.meta.main) {
  const [mode, dir] = Bun.argv.slice(2);
  if ((mode !== "production" && mode !== "staging" && mode !== "words") || !dir) {
    console.error("usage: bun scripts/check-build.ts <production|staging|words> <dir>");
    process.exit(64);
  }
  // the preview build (a production bundle from a pending record, which the production check refuses): the markers alone
  if (mode === "words") {
    const problems = await otherLineProblems(dir, "preview");
    for (const p of problems) console.error(`check-build: ${p}`);
    if (problems.length) process.exit(1);
    console.log(`check-build: ${dir} carries no other line's word`);
    process.exit(0);
  }
  // production also needs a complete mainnet record in this checkout (the one deploy.sh runs the check from)
  const root = join(import.meta.dir, "../..");
  const problems = [
    ...(await checkBuild(mode, dir)),
    ...(await cardProblems(mode, dir)),
    ...(await securityProblems(mode, dir)),
    ...(mode === "production" ? await recordProblems(root) : []),
  ];
  for (const p of problems) console.error(`check-build: ${p}`);
  if (problems.length) {
    console.error(`check-build: ${dir} may not ship as a ${mode} build`);
    process.exit(1);
  }
  console.log(`check-build: ${dir} is a clean ${mode} build`);
}
