// The production shipping check over a built site: `bun scripts/check-shipping.ts dist`, the last step of
// `bun run build` (and so of CI's docs build and the Cloudflare Pages build).
//
// The owner's rule: when the production site goes live, nothing shipped may indicate testnet or staging. So no file
// a visitor can fetch may contain, in any letter case:
//
// - the words "testnet", "test network" (or "test net", "test-net"), "faucet", "sepolia", "staging", "mock" or
//   "draft";
// - the testnet's chain ID as a number of its own, in decimal (46630, also 46,630) or hex (0xb626);
// - anything @sagitta/config knows about the testnet, read at check time so a new value is covered the day it lands:
//   the host of every URL in a TESTNET* export (its RPC and explorer), every 20- or 32-byte hex value in a TESTNET* or
//   STAGING* export that is not also a mainnet value (today the testnet WETH), and every such value in a deployment
//   record for any chain but a mainnet (packages/config/src/deployments/<chainId>.json, such as 46630.json; the
//   mainnets are Elysium, whose record the Contracts page renders, and Robinhood Chain, whose record this tree still
//   carries). A hex value is matched without its 0x and in any case, so a checksummed, lowercased or zero-padded copy
//   is caught too;
// - Elysium's testnet: its chain ID (99801, also 99,801, or 0x185d9) and, once packages/config/src/elysium-testnet.ts
//   is in the checkout, every hex value it holds that neither a mainnet export nor packages/config/src/elysium.ts also
//   holds (its WHYPE). Its RPC and explorer URLs carry the word "testnet", which the words above already catch.
//
// Every file in the build is read: pages, scripts, style sheets, data, SVG and the Pagefind search index (gzipped;
// read after decompression). Fonts and raster images are binary and skipped, and a file of any other type fails the
// check until it is classified below, so nothing ships unread.
//
// ALLOWED lists the occurrences that may ship anyway, each with its reason. An entry that matches nothing fails the
// check too, so the list never outlives the occurrence it was written for.
import * as mainConfig from "@sagitta/config";
import { MAINNET } from "@sagitta/config";
import * as testnetConfig from "@sagitta/config/testnet";
import { TESTNET } from "@sagitta/config/testnet";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";

/** Every @sagitta/config export: the main entry plus the testnet module, whose TESTNET* exports supply the forbidden terms. */
const config: Readonly<Record<string, unknown>> = { ...mainConfig, ...testnetConfig };
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

/** One forbidden term and how it is matched. */
export interface Forbidden {
  term: string;
  /** Global and case-insensitive. */
  pattern: RegExp;
  /** Where a term built from @sagitta/config came from, for the report. */
  source?: string;
}

/** The words, in any letter case and inside longer words too. */
export const WORDS: readonly Forbidden[] = [
  { term: "testnet", pattern: /testnet/gi },
  { term: "test network", pattern: /(?<![a-z])test[\s_-]+net/gi },
  { term: "faucet", pattern: /faucet/gi },
  { term: "sepolia", pattern: /sepolia/gi },
  { term: "staging", pattern: /staging/gi },
  { term: "mock", pattern: /mock/gi },
  { term: "draft", pattern: /draft/gi },
];

/** A chain ID as a number of its own: not part of a longer number, hex string, hash or identifier. */
export function chainIdTerms(id: number, name = "TESTNET"): Forbidden[] {
  const decimal = String(id).replace(/\B(?=(\d{3})+(?!\d))/g, ",?");
  const hex = id.toString(16);
  return [
    { term: String(id), pattern: new RegExp(`(?<![\\w])${decimal}(?![\\w])`, "gi"), source: `${name}.id` },
    { term: `0x${hex}`, pattern: new RegExp(`(?<![\\w])0x0*${hex}(?![\\w])`, "gi"), source: `${name}.id, in hex` },
  ];
}

/** A deployment record as read from packages/config: its chain (from the file name) and its parsed JSON. */
export interface DeploymentRecord {
  file: string;
  chainId: number;
  raw: unknown;
}

/** packages/config's deployment records, one `<chainId>.json` per chain, written by the deploy scripts. */
export const DEPLOYMENTS_DIR = fileURLToPath(new URL("./deployments/", import.meta.resolve("@sagitta/config")));

/** Every `<chainId>.json` in `dir`; none if the directory does not exist yet. */
export function readRecords(dir: string = DEPLOYMENTS_DIR): DeploymentRecord[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d+\.json$/.test(f))
    .sort()
    .map((f) => ({ file: f, chainId: Number(f.slice(0, -5)), raw: JSON.parse(readFileSync(join(dir, f), "utf8")) }));
}

/** 20-byte addresses and 32-byte words, as hex of their own. */
const HEX_VALUE = /(?<![0-9a-z])0x([0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-z])/gi;

/** Every 20- or 32-byte hex value in `value`, lowercased without 0x, mapped to the first path it was found at. */
export function hexValues(value: unknown, path: string, out: Map<string, string> = new Map()): Map<string, string> {
  if (typeof value === "string") {
    for (const m of value.matchAll(HEX_VALUE)) {
      const body = m[1]!.toLowerCase();
      if (!out.has(body)) out.set(body, path);
    }
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => hexValues(v, `${path}[${i}]`, out));
  } else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) hexValues(v, `${path}.${k}`, out);
  }
  return out;
}

/** The host of every http(s) URL in `value`, mapped to the path it was found at. */
function urlHosts(value: unknown, path: string, out: Map<string, string>): void {
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value)) {
      const host = new URL(value).host.toLowerCase();
      if (!out.has(host)) out.set(host, path);
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) urlHosts(v, `${path}.${k}`, out);
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a @sagitta/config export describes the testnet or the staging build. */
const isTestnetExport = (name: string) => /^(TESTNET|STAGING)/.test(name);

/**
 * The chains whose deployment records are a mainnet's: Elysium, whose record the Contracts page renders
 * (src/lib/deployments.ts), and Robinhood Chain, whose record this tree carries from the line it was cut from. Every
 * other record is a testnet's.
 */
export const MAINNET_IDS: readonly number[] = [ELYSIUM.id, MAINNET.id];

/**
 * The terms @sagitta/config gives: the testnet's chain ID, the hosts of its URLs, and every hex value of its exports and
 * of every non-mainnet deployment record that no mainnet export or mainnet record also holds. `exports` is the
 * package's module namespace.
 */
export function configTerms(
  exports: Readonly<Record<string, unknown>>,
  records: readonly DeploymentRecord[],
  mainnetIds: readonly number[] = MAINNET_IDS,
  testnetId: number = TESTNET.id,
): Forbidden[] {
  const mainnet = new Map<string, string>();
  const testnet = new Map<string, string>();
  const hosts = new Map<string, string>();
  for (const [name, value] of Object.entries(exports)) {
    if (typeof value === "function") continue;
    if (isTestnetExport(name)) {
      hexValues(value, name, testnet);
      urlHosts(value, name, hosts);
    } else {
      hexValues(value, name, mainnet);
    }
  }
  for (const r of records) hexValues(r.raw, `deployments/${r.file}`, mainnetIds.includes(r.chainId) ? mainnet : testnet);
  return [
    ...chainIdTerms(testnetId),
    ...[...hosts].map(([host, source]) => ({ term: host, pattern: new RegExp(escape(host), "gi"), source })),
    ...[...testnet]
      .filter(([body]) => !mainnet.has(body))
      .map(([body, source]) => ({ term: `0x${body}`, pattern: new RegExp(body, "gi"), source })),
  ];
}

/** packages/config's source directory, where its Elysium modules sit once the checkout carries them. */
export const CONFIG_SRC = fileURLToPath(new URL("./", import.meta.resolve("@sagitta/config")));

/** Every hex value of @sagitta/config's mainnet exports (everything but TESTNET* and STAGING*). */
export function mainnetHexValues(exports: Readonly<Record<string, unknown>> = config): Map<string, string> {
  const mainnet = new Map<string, string>();
  for (const [name, value] of Object.entries(exports)) if (typeof value !== "function" && !isTestnetExport(name)) hexValues(value, name, mainnet);
  return mainnet;
}

/**
 * Elysium's testnet terms: its chain ID, and every hex value packages/config/src/elysium-testnet.ts holds that no
 * mainnet export and no value of packages/config/src/elysium.ts also holds. Both files are read as text, so a value is
 * covered the day it lands; before the testnet module is in the checkout only the chain ID is.
 */
export function elysiumTestnetTerms(dir: string = CONFIG_SRC, mainnet: ReadonlyMap<string, string> = mainnetHexValues()): Forbidden[] {
  const terms = chainIdTerms(ELYSIUM_TESTNET.id, "ELYSIUM_TESTNET");
  const testnetFile = join(dir, "elysium-testnet.ts");
  if (!existsSync(testnetFile)) return terms;
  const shared = new Map(mainnet);
  const mainFile = join(dir, "elysium.ts");
  if (existsSync(mainFile)) hexValues(readFileSync(mainFile, "utf8"), "elysium.ts", shared);
  for (const [body, source] of hexValues(readFileSync(testnetFile, "utf8"), "elysium-testnet.ts")) {
    if (!shared.has(body)) terms.push({ term: `0x${body}`, pattern: new RegExp(body, "gi"), source });
  }
  return terms;
}

/** Everything a production build may not contain. */
export const FORBIDDEN: readonly Forbidden[] = [...WORDS, ...configTerms(config, readRecords()), ...elysiumTestnetTerms()];

/** An occurrence that may ship. */
export interface Allowed {
  /** The forbidden term it allows. */
  term: string;
  /** The files it covers: a pattern on the path relative to the build directory, with "/" separators. */
  file: RegExp;
  /** The surrounding text that makes it legitimate. A match of this must contain the occurrence. */
  context: RegExp;
  /** Why it is legitimately shipped. */
  reason: string;
}

/**
 * Nothing is allowed today: the 2026-11-06 build has no occurrence of any term. Add an entry only for a term inside
 * something unrelated, such as a library identifier, never for page text, and say why.
 */
export const ALLOWED: readonly Allowed[] = [];

/** Text files, read as UTF-8. Files with no extension (`_headers`) are text too. */
export const TEXT_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".json", ".xml", ".txt", ".svg", ".map", ""]);
/** Pagefind's gzipped index: the search fragments, metadata and word index. */
export const GZIP_EXTENSIONS = new Set([".pf_fragment", ".pf_meta", ".pf_index"]);
/** Binary files, not read: fonts, raster images and Pagefind's gzipped WebAssembly runtime. */
export const BINARY_EXTENSIONS = new Set([".woff", ".woff2", ".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".ico", ".pagefind"]);

/** How far either side of an occurrence the reported excerpt and the allow-list context reach. */
const WINDOW = 60;

export interface Hit {
  file: string;
  term: string;
  /** The term's Forbidden.source, when it has one. */
  source?: string;
  /** The occurrence with up to WINDOW characters either side, whitespace collapsed. */
  excerpt: string;
}

export interface Report {
  /** Files read, by extension ("" for none, "gz" for the Pagefind index). */
  read: Record<string, number>;
  skipped: number;
  hits: Hit[];
  /** Files of a type this check does not know. */
  unknown: string[];
  /** ALLOWED entries that matched nothing. */
  unused: Allowed[];
}

/** Every occurrence of a forbidden term in `text`, less the allowed ones; marks the entries it used in `used`. */
export function findForbidden(
  file: string,
  text: string,
  allowed: readonly Allowed[] = ALLOWED,
  used: Set<Allowed> = new Set(),
  forbidden: readonly Forbidden[] = FORBIDDEN,
): Hit[] {
  const hits: Hit[] = [];
  for (const { term, pattern, source } of forbidden) {
    for (const m of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
      const start = m.index;
      const end = start + m[0].length;
      const from = Math.max(0, start - WINDOW);
      const window = text.slice(from, end + WINDOW);
      const entry = allowed.find(
        (a) => a.term === term && a.file.test(file) && covers(a.context, window, start - from, end - from),
      );
      if (entry) {
        used.add(entry);
        continue;
      }
      const excerpt = window.replace(/\s+/g, " ").trim();
      hits.push(source === undefined ? { file, term, excerpt } : { file, term, source, excerpt });
    }
  }
  return hits;
}

/** Whether some match of `context` in `window` contains [start, end). */
function covers(context: RegExp, window: string, start: number, end: number): boolean {
  const flags = context.flags.includes("g") ? context.flags : `${context.flags}g`;
  for (const m of window.matchAll(new RegExp(context.source, flags))) {
    if (m.index <= start && m.index + m[0].length >= end) return true;
  }
  return false;
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
}

/** The longest a shared cache may keep an HTML page (seconds): a removed or changed page must not linger for days. */
export const HTML_MAX_SHARED_AGE = 3600;

/**
 * What is wrong with a Pages `_headers` file's caching: every page must get a short shared cache (the `/*` rule's
 * Cache-Control, with max-age and s-maxage at most HTML_MAX_SHARED_AGE), and only the hashed assets (`/_astro/*`) may be
 * cached for long, detaching the `/*` value first (`! Cache-Control`) so the two are not joined.
 */
export function cacheProblems(headers: string): string[] {
  const rules = new Map<string, string[]>();
  let path: string | null = null;
  for (const raw of headers.split("\n")) {
    if (/^\s*#/.test(raw) || raw.trim() === "") continue;
    if (!/^\s/.test(raw)) {
      path = raw.trim();
      // a path may have several blocks: Cloudflare applies them all, so they are read together
      if (!rules.has(path)) rules.set(path, []);
    } else if (path) rules.get(path)!.push(raw.trim());
  }
  const problems: string[] = [];
  const ages = (v: string) => [...v.matchAll(/(?:s-maxage|max-age)=(\d+)/g)].map((m) => Number(m[1]));
  const cc = (lines: readonly string[]) => lines.filter((l) => /^cache-control:/i.test(l)).map((l) => l.slice(l.indexOf(":") + 1).trim());
  const all = rules.get("/*") ?? [];
  const page = cc(all);
  if (page.length !== 1) problems.push(`the /* rule must set one Cache-Control for pages (found ${page.length})`);
  else if (!/s-maxage=\d+/.test(page[0]!) || ages(page[0]!).some((a) => a > HTML_MAX_SHARED_AGE)) problems.push(`pages are cached too long: "${page[0]}" (at most ${HTML_MAX_SHARED_AGE} s, with an s-maxage)`);
  for (const [p, lines] of rules) {
    if (p === "/*") continue;
    const values = cc(lines);
    if (values.length === 0) continue;
    const long = values.some((v) => ages(v).some((a) => a > HTML_MAX_SHARED_AGE));
    if (long && p !== "/_astro/*") problems.push(`${p} is cached for long, but only the hashed assets (/_astro/*) may be`);
    if (!lines.some((l) => /^!\s*cache-control$/i.test(l))) problems.push(`${p} sets Cache-Control without detaching the /* value first (! Cache-Control)`);
  }
  return problems;
}

/** Checks every file under `dir` (a finished build). */
export async function checkShipping(
  dir: string,
  allowed: readonly Allowed[] = ALLOWED,
  forbidden: readonly Forbidden[] = FORBIDDEN,
): Promise<Report> {
  const report: Report = { read: {}, skipped: 0, hits: [], unknown: [], unused: [] };
  const used = new Set<Allowed>();
  for (const file of await listFiles(dir)) {
    const ext = extname(file).toLowerCase();
    let text: string;
    if (BINARY_EXTENSIONS.has(ext)) {
      report.skipped++;
      continue;
    } else if (GZIP_EXTENSIONS.has(ext)) {
      text = new TextDecoder().decode(gunzipSync(await readFile(join(dir, file))));
      report.read.gz = (report.read.gz ?? 0) + 1;
    } else if (TEXT_EXTENSIONS.has(ext)) {
      text = await readFile(join(dir, file), "utf8");
      report.read[ext] = (report.read[ext] ?? 0) + 1;
    } else {
      report.unknown.push(file);
      continue;
    }
    report.hits.push(...findForbidden(file, text, allowed, used, forbidden));
  }
  report.unused = allowed.filter((a) => !used.has(a));
  return report;
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "dist";
  const report = await checkShipping(dir);
  const files = Object.values(report.read).reduce((a, b) => a + b, 0);
  for (const h of report.hits) {
    console.error(`✗ ${h.file}: "${h.term}"${h.source ? ` (${h.source})` : ""} in …${h.excerpt}…`);
  }
  for (const f of report.unknown) console.error(`✗ ${f}: unknown file type; classify it in scripts/check-shipping.ts`);
  for (const a of report.unused) console.error(`✗ allow-list entry for "${a.term}" matched nothing; remove it (${a.reason})`);
  const summary =
    `${FORBIDDEN.length} terms, ${files} files read, ${report.skipped} binary files skipped, ${report.hits.length} forbidden, ` +
    `${report.unknown.length} unknown, ${report.unused.length} stale allow-list entries`;
  if (!report.read[".html"]) {
    console.error(`check-shipping: no HTML pages in ${dir}; build the site first`);
    process.exit(1);
  }
  const headersFile = join(dir, "_headers");
  const caching = existsSync(headersFile) ? cacheProblems(await readFile(headersFile, "utf8")) : ["no _headers in the build"];
  for (const c of caching) console.error(`✗ _headers: ${c}`);
  if (caching.length > 0) process.exit(1);
  if (report.hits.length > 0 || report.unknown.length > 0 || report.unused.length > 0) {
    console.error(`check-shipping: ${summary}`);
    process.exit(1);
  }
  console.log(`check-shipping: ${summary}`);
}
