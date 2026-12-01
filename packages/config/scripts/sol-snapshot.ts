// Regenerates packages/config/src/sol-chainlink.ts and src/sol-stocks.ts from public sources, every value checked on
// Solana mainnet first, or checks the committed files against today's chain (the default: read-only, exits 1 on drift).
//
//   bun run --cwd packages/config sol-snapshot           # check
//   bun run --cwd packages/config sol-snapshot --write   # regenerate both files (only when every check passes)
//   ... --only chainlink | --only stocks                 # one of the two
//   ... --candidates <file>                              # more candidate stock mints, one base58 key per line
//
// Chainlink: Chainlink's Solana directory, each feed account read on chain with getMultipleAccounts and decoded the
// way `read_feed_v2` does (owner, discriminator, one live transmission, a fresh round, description and decimals
// matching the directory).
// Stocks: every Solana mint CoinGecko lists, the committed list's own (so a refresh only adds) and --candidates (e.g.
// Ondo's token CSV), read on chain; a mint is a stock token only when an issuer's authority controls it (src/solana.ts
// STOCK_ISSUERS), never by its symbol. Its symbol and name come from its own TokenMetadata. Whether a token is fresh
// and liquid enough to list is not a snapshot fact: the keeper checks Jupiter daily (decisions.md, Stock prices).
// Equity feeds in Chainlink's directory are left out (sol-checks.ts EQUITY_ATTRIBUTE): stocks here are stock tokens.
//
// It uses the relay's Helius endpoint when the environment names one (ELYSIUM_SOLANA_RPC_URL, else the shared
// HELIUS_API_KEY, as the box reads them: src/solana.ts SOLANA_RPC; printed by name only, never its value), else the public
// mainnet endpoint at about two requests a second, and sends an explicit User-Agent. Every value written is a JSON
// literal, so nothing fetched can become code. It sends no transactions.
//
// On the Elysium line the stock list feeds the signer (which tokens it samples and signs for) and the listing pipeline
// (which tokens it checks each day against the listing floor): a stock token issued after the committed snapshot is
// listed once this has been run with --write and the box runs the new list.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CHAINLINK, keyedRpcUrl, SOL_STOCK_TOKENS, SOLANA_PROGRAMS as PROGRAMS, SOLANA_RPC, type Pubkey } from "../src/solana";
import { classifyStock, coinGeckoSolanaMints, decodeFeedAccount, decodeMint, feedKey, feedProblems, isPubkey, readDirectory, show, type StockRow } from "./sol-checks";

const USER_AGENT = "sagitta-config/0.1 (+https://sagitta.broker)";
const COINGECKO_LIST = "https://api.coingecko.com/api/v3/coins/list?include_platform=true";
const SRC = join(import.meta.dir, "../src");

type Endpoint = { readonly name: string; readonly url: string; readonly gapMs: number; last: number };

function endpoint(): Endpoint {
  for (const k of SOLANA_RPC.keyed) {
    const keyed = keyedRpcUrl(k, process.env);
    if (keyed) return { name: keyed.from, url: keyed.url, gapMs: 100, last: 0 };
  }
  return { name: "public mainnet", url: SOLANA_RPC.public[0]!, gapMs: 500, last: 0 };
}

let nextId = 0;

async function rpc<T>(e: Endpoint, method: string, params: readonly unknown[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = e.last + e.gapMs - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    let res: Response;
    try {
      res = await fetch(e.url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": USER_AGENT },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      e.last = Date.now();
      if (attempt < 3) continue;
      throw new Error(`${e.name} ${method}: ${(err as Error).name}`);
    } finally {
      e.last = Date.now();
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await Bun.sleep(3_000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`${e.name} ${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (body.error) throw new Error(`${e.name} ${method}: ${body.error.code} ${show(body.error.message)}`);
    return body.result as T;
  }
}

type RpcAccount = { owner: string; data: [string, "base64"]; lamports: number } | null;

/** Every account, 100 per getMultipleAccounts, all at one minimum context slot. Returns them and the slot read at. */
async function accounts(e: Endpoint, keys: readonly Pubkey[]): Promise<{ slot: number; list: RpcAccount[] }> {
  const list: RpcAccount[] = [];
  let slot = 0;
  for (let i = 0; i < keys.length; i += 100) {
    const r = await rpc<{ context: { slot: number }; value: RpcAccount[] }>(e, "getMultipleAccounts", [
      keys.slice(i, i + 100),
      { encoding: "base64", commitment: "finalized", ...(slot > 0 ? { minContextSlot: slot } : {}) },
    ]);
    slot = Math.max(slot, r.context.slot);
    list.push(...r.value);
  }
  return { slot, list };
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return res.json();
}

const bytes = (a: NonNullable<RpcAccount>) => new Uint8Array(Buffer.from(a.data[0], "base64"));
const lit = (v: unknown) => JSON.stringify(v);

// ---------------------------------------------------------------------------------------------------------------

async function chainlink(e: Endpoint, problems: string[]): Promise<string> {
  const skipped: string[] = [];
  const dir = readDirectory(await getJson(CHAINLINK.directory), problems, skipped);
  for (const s of skipped) console.warn(`left out ${s}`);
  const { slot, list } = await accounts(
    e,
    dir.map((d) => d.feed),
  );
  const now = Math.floor(Date.now() / 1000);
  const rows: string[] = [];
  for (const [i, d] of dir.entries()) {
    const a = list[i];
    if (!a) {
      problems.push(`${d.name}: no account at ${d.feed}`);
      continue;
    }
    try {
      const f = decodeFeedAccount(a.owner, bytes(a));
      problems.push(...feedProblems(d, f, now));
      rows.push(
        `  { key: ${lit(feedKey(d.name))}, name: ${lit(d.name)}, feed: ${lit(d.feed)}, aggregator: ${lit(d.aggregator)}, decimals: ${lit(d.decimals)}, class: ${lit(d.class)}, heartbeat: ${lit(d.heartbeat)}, deviationPct: ${lit(d.deviationPct)} },`,
      );
    } catch (err) {
      problems.push(`${d.name}: ${(err as Error).message}`);
    }
  }
  const keys = rows.map((r) => /key: "([^"]+)"/.exec(r)![1]);
  if (new Set(keys).size !== keys.length) problems.push(`two feeds share a key: ${keys.join(", ")}`);
  const at = new Date().toISOString().replace(/\.\d+Z$/, ".000Z");
  return `// Generated by packages/config/scripts/sol-snapshot.ts. Do not edit by hand.
// Chainlink's push feeds on Solana mainnet: Chainlink's directory, each feed (transmissions) account read on chain and
// decoded the way chainlink_solana's read_feed_v2 does (owned by the store, one live transmission, its description and
// decimals matching the directory) at slot ${slot} (${at}). heartbeat and deviationPct are the directory's figures.
// \`key\` is the side-token stem core's SetFeed records (a USD price feed by its asset, a ratio by both sides). No feed
// is an equity feed: Solana's stock markets read relayed Jupiter prices instead.
import type { Pubkey } from "./solana";

export type SolFeedClass = "crypto" | "stablecoin" | "exchange-rate";

export type SolChainlinkFeed = {
  readonly key: string;
  readonly name: string;
  /** The account read_feed_v2 reads (the directory's transmissionsAccount), owned by CHAINLINK.store. */
  readonly feed: Pubkey;
  /** The OCR2 aggregator state account (the directory's contractAddress). Recorded, never read by Sagitta. */
  readonly aggregator: Pubkey;
  readonly decimals: number;
  readonly class: SolFeedClass;
  readonly heartbeat: number;
  readonly deviationPct: number;
};

export const SOL_CHAINLINK_SNAPSHOT = { slot: ${slot}, at: ${lit(at)} } as const;

export const SOL_CHAINLINK_FEEDS: readonly SolChainlinkFeed[] = [
${rows.join("\n")}
];
`;
}

async function stocks(e: Endpoint, problems: string[], extra: readonly Pubkey[]): Promise<string> {
  // the committed list's own mints stay candidates: a token CoinGecko stops listing is still read on chain and kept while
  // an issuer controls it, so a refresh only adds (the snapshot is a lower bound of each issuer's tokens)
  const committed = SOL_STOCK_TOKENS.map((t) => t.mint);
  const candidates = [...new Set([...coinGeckoSolanaMints(await getJson(COINGECKO_LIST), problems), ...committed, ...extra])].sort();
  const { slot, list } = await accounts(e, candidates);
  const rows: StockRow[] = [];
  const skipped: string[] = [];
  for (const [i, mint] of candidates.entries()) {
    const a = list[i];
    if (!a || (a.owner !== PROGRAMS.token2022 && a.owner !== PROGRAMS.token)) continue;
    let m;
    try {
      m = decodeMint(a.owner, bytes(a));
    } catch {
      continue; // not a mint, or a malformed one: no issuer's
    }
    const c = classifyStock(mint, m);
    if ("row" in c) rows.push(c.row);
    else if (c.reason) skipped.push(c.reason);
  }
  rows.sort((x, y) => (x.ticker < y.ticker ? -1 : x.ticker > y.ticker ? 1 : x.issuer < y.issuer ? -1 : x.issuer > y.issuer ? 1 : x.mint < y.mint ? -1 : 1));
  if (rows.length < 100) problems.push(`only ${rows.length} stock tokens found: a source is down or changed`);
  for (const s of skipped.slice(0, 20)) console.warn(`skipped ${s}`);
  if (skipped.length > 20) console.warn(`… and ${skipped.length - 20} more skipped`);
  const count = (k: string) => rows.filter((r) => r.issuer === k).length;
  const at = new Date().toISOString().replace(/\.\d+Z$/, ".000Z");
  return `// Generated by packages/config/scripts/sol-snapshot.ts. Do not edit by hand.
// Stock tokens on Solana: every mint CoinGecko lists, the last snapshot's own and any extra candidates passed, read on chain at slot ${slot}
// (${at}), kept when an issuer's authority controls it (solana.ts STOCK_ISSUERS: never by its symbol, which copycats
// reuse). Symbol and name are the mint's own TokenMetadata; \`ticker\` is the symbol without its issuer's suffix, the
// key siblings group by (one market per token). ${count("xstocks")} xStocks, ${count("ondo")} Ondo, ${count("backpack")} Backpack. A snapshot is a lower bound
// of each issuer's tokens. Which tokens list is not decided here: only fresh, liquid tokens do, and the keeper checks
// Jupiter daily.
import type { IssuerKey, Pubkey } from "./solana";

export type SolStockToken = {
  readonly mint: Pubkey;
  readonly symbol: string;
  readonly ticker: string;
  readonly name: string;
  readonly issuer: IssuerKey;
  readonly decimals: number;
  /** The mint carries ScaledUiAmount: the relay prices it per raw unit (usdPricePrescaled). */
  readonly scaled: boolean;
};

export const SOL_STOCKS_SNAPSHOT = { slot: ${slot}, at: ${lit(at)} } as const;

export const SOL_STOCK_TOKENS: readonly SolStockToken[] = [
${rows.map((r) => `  { mint: ${lit(r.mint)}, symbol: ${lit(r.symbol)}, ticker: ${lit(r.ticker)}, name: ${lit(r.name)}, issuer: ${lit(r.issuer)}, decimals: ${lit(r.decimals)}, scaled: ${lit(r.scaled)} },`).join("\n")}
];
`;
}

/** The generated body without its slot and time lines, so a check compares content, not when it was read. */
const content = (s: string) =>
  s
    .replace(/slot \d+ \(\d{4}-[^)]*\)/g, "")
    .replace(/at slot \d+\n\/\/ \([^)]*\)/g, "")
    .replace(/SNAPSHOT = \{ slot: \d+, at: "[^"]*" \}/g, "");

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { write: { type: "boolean" }, only: { type: "string" }, candidates: { type: "string" } },
  });
  const e = endpoint();
  console.log(`reading ${e.name}`);
  const extra = values.candidates
    ? readFileSync(values.candidates, "utf8")
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(isPubkey)
    : [];
  const problems: string[] = [];
  const out: [string, string][] = [];
  if (values.only !== "stocks") out.push(["sol-chainlink.ts", await chainlink(e, problems)]);
  if (values.only !== "chainlink") out.push(["sol-stocks.ts", await stocks(e, problems, extra)]);
  for (const p of problems) console.error(`problem: ${p}`);
  if (problems.length) {
    console.error(`${problems.length} problem(s): nothing written`);
    process.exit(1);
  }
  let drift = 0;
  for (const [file, text] of out) {
    const path = join(SRC, file);
    let current = "";
    try {
      current = readFileSync(path, "utf8");
    } catch {
      /* new */
    }
    if (values.write) {
      writeFileSync(path, text);
      console.log(`wrote src/${file}`);
    } else if (content(current) !== content(text)) {
      drift++;
      console.error(`src/${file} differs from today's chain: run with --write`);
    } else console.log(`src/${file} matches today's chain`);
  }
  if (drift) process.exit(1);
}

if (import.meta.main) await main();
