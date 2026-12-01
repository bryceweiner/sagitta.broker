// What sagitta.mjs and nash.mjs share, bundled into each (cli/build.ts): the key, the API's reads, the chain, and one
// way to send. The API is not trusted with anything that is signed: every chain read and every send goes to an RPC
// of its own (Elysium's public RPC, or SAGITTA_RPC), checked against the pinned chain id; the Registry is
// pinned at build time (or chosen explicitly), and the deployment is read from it on chain. The API supplies the
// market list, books and feeds to show; a market it lists is traded only if the Registry confirms it. A transaction
// is built with the SDK's builders (every payee named), checked with verifyTx (the target is a registered market and
// no payee is a market or a side token), simulated, priced under the fee and gas caps, signed here and sent.
// No environment value is ever printed: a key given inline in SAGITTA_KEY never reaches stdout, stderr or a file name,
// and neither does an API key (SAGITTA_API_KEY, or ~/.sagitta/api-key), which only ever goes out as a bearer token.
// The API answers 2 calls a minute to a caller without an API key: each command makes as few calls as it can, and a
// 429 is waited out (Retry-After) rather than failed.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ArenaBook, ArenaKeeper, ArenaResponses, FeedResponse, KeyChallenge, KeyIssued, KeyPurpose, KeyRevoked, Market, MarketSnapshot } from "@sagitta/api-types";
import { ELYSIUM, ELYSIUM_INFRA as INFRA } from "@sagitta/config/elysium";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import {
  burnVaultAbi,
  isAddressLike,
  knownMarketOf,
  marketAbi,
  parseSideSymbol,
  proofFeeOf,
  PayeeRefused,
  readMarkets,
  readTicket,
  registryAbi,
  simulateTx,
  tx,
  txContext,
  v4BurnPriceAbi,
  v4PoolOracleAbi,
  verifyTx,
  ZERO_ADDRESS,
  type MarketView,
  type SagittaDeployment,
  type TxContext,
  UnknownMarket,
  type UnsignedTx,
} from "@sagitta/sdk";
import { createPublicClient, decodeEventLog, defineChain, encodeEventTopics, getAddress, http, numberToHex, parseAbi, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";

export const DEFAULT_API = "https://api.sagitta.broker";
const SITE = "https://sagitta.broker";

/** Registries pinned per chain id at bundle time (cli/build.ts) from @sagitta/config's deployment records. */
declare const __SAGITTA_PINNED__: Record<string, string> | undefined;
const PINNED: Record<string, string> = typeof __SAGITTA_PINNED__ === "undefined" ? {} : __SAGITTA_PINNED__;

// ───────────── output ─────────────

/** Every command ends with one JSON line on stdout; bigints become decimal strings. */
export function jsonLine(o: unknown): string {
  return JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

export class CliError extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

export const die = (msg: string, code = 1): never => {
  throw new CliError(msg, code);
};

/** Progress for people goes to stderr, so stdout carries nothing but the command's one JSON line. */
export const say = (s: string): void => console.error(s);
/** The command's result: its one line on stdout. */
export const emit = (o: Record<string, unknown>): void => console.log(jsonLine(o));

/**
 * The SDK's builders refuse a payee that could never claim what it is paid (another market, a side token, a Sagitta
 * contract) by throwing; say so in the guard's name, before anything is signed.
 */
export function guarded<T>(build: () => T): T {
  try {
    return build();
  } catch (err) {
    if (err instanceof PayeeRefused || err instanceof UnknownMarket) return die(`the payee guard refused it: ${err.message.split("\n")[0]}`);
    throw err;
  }
}

/** Run a command: a CliError (or any throw) prints `✗ message` on stderr and {ok:false} on stdout, and sets the exit code. */
export async function main(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    const msg = e instanceof Error ? e.message.split("\n")[0]! : String(e);
    console.error(`✗ ${msg}`);
    console.log(jsonLine({ ok: false, error: msg }));
    process.exitCode = e instanceof CliError ? e.code : 1;
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** SAGITTA_POLL_MS: how often to check a receipt or a ticket (tests set it low). */
export const pollMs = (env: NodeJS.ProcessEnv, dflt: number) => (Number(env.SAGITTA_POLL_MS) > 0 ? Number(env.SAGITTA_POLL_MS) : dflt);
export const fmt = (n: unknown, d = 4) => (typeof n === "number" && Number.isFinite(n) ? n.toFixed(d) : n === null || n === undefined ? "—" : String(n));
export const ethOf = (wei: bigint) => Number(wei) / 1e18;

// ───────────── args ─────────────

export interface Args {
  readonly pos: string[];
  /** --name value, or --name alone (true). */
  readonly flags: Map<string, string | true>;
}

/** Positional arguments and `--flag [value]` pairs; a value never starts with `--`. */
export function parseArgs(argv: readonly string[], booleans: readonly string[] = []): Args {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const name = a.slice(2);
    const next = argv[i + 1];
    if (booleans.includes(name) || next === undefined || next.startsWith("--")) flags.set(name, true);
    else {
      flags.set(name, next);
      i++;
    }
  }
  return { pos, flags };
}

export function num(a: Args, name: string, dflt: number): number {
  const v = a.flags.get(name);
  if (v === undefined) return dflt;
  const n = Number(v);
  if (v === true || !Number.isFinite(n)) die(`--${name} takes a number`);
  return n;
}

// ───────────── the key ─────────────

const HEX_KEY = /^(0x)?[0-9a-fA-F]{64}$/;
/** ~/.sagitta, where the key, nash's state and its log live by default. */
export const keyDir = (env: NodeJS.ProcessEnv = process.env) => join(env.HOME || homedir(), ".sagitta");

/**
 * Where the key comes from: SAGITTA_KEY (NASH_KEY for nash) is either the key itself (64 hex digits) or a key file's
 * path; unset, ~/.sagitta/key.json. Nothing an environment variable holds is ever printed: `label` names the source.
 */
export type KeySource =
  | { readonly kind: "inline"; readonly key: Hex; readonly label: string; readonly home: string }
  | { readonly kind: "file"; readonly path: string; readonly label: string; readonly home: string; readonly fromEnv: boolean };

export function keySource(env: NodeJS.ProcessEnv = process.env, name = "SAGITTA_KEY"): KeySource {
  const home = keyDir(env);
  const v = env[name]?.trim();
  if (v && HEX_KEY.test(v)) return { kind: "inline", key: (v.startsWith("0x") ? v : `0x${v}`) as Hex, label: `the key in ${name}`, home };
  if (v) return { kind: "file", path: v, label: `the key file ${name} names`, home, fromEnv: true };
  const path = join(home, "key.json");
  return { kind: "file", path, label: path, home, fromEnv: false };
}

/** The directory nash keeps its state and log in: the key file's, or ~/.sagitta for a key given inline. */
export const stateDir = (k: KeySource) => (k.kind === "file" ? dirname(k.path) : k.home);

/** The key file's text as a key: {"privateKey"} (what `wallet` writes) or a bare hex key. */
function parseKey(text: string, label: string): Hex {
  let pk: string | undefined;
  try {
    const j = JSON.parse(text) as { privateKey?: string } | string;
    pk = typeof j === "string" ? j : j.privateKey;
  } catch {
    pk = text.trim();
  }
  if (!pk || !HEX_KEY.test(pk)) return die(`${label} does not hold a private key`);
  return (pk.startsWith("0x") ? pk : `0x${pk}`) as Hex;
}

/** The account to sign with. A key file others can read is used, with a warning. */
export function loadKey(k: KeySource): PrivateKeyAccount {
  if (k.kind === "inline") return privateKeyToAccount(k.key);
  if (!existsSync(k.path)) die(`no key file at ${k.label}. Create one with: node sagitta.mjs wallet`);
  try {
    if ((statSync(k.path).mode & 0o077) !== 0) console.error(`⚠ ${k.label} can be read by other users of this machine: chmod 600 it`);
  } catch {
    // stat failed: the read below says why
  }
  return privateKeyToAccount(parseKey(readFileSync(k.path, "utf8"), k.label));
}

/**
 * The account, making a key file first when there is none: written 0600 with O_EXCL (`wx`), so it never follows a link
 * or replaces a file another process wrote first (that file is loaded instead). ~/.sagitta itself is kept at 0700.
 */
export function makeKey(k: KeySource): { account: PrivateKeyAccount; created: boolean } {
  if (k.kind === "inline" || existsSync(k.path)) return { account: loadKey(k), created: false };
  const dir = dirname(k.path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (dir === k.home) chmodSync(dir, 0o700);
  const pk = generatePrivateKey();
  const account = privateKeyToAccount(pk);
  try {
    writeFileSync(k.path, `${JSON.stringify({ address: account.address, privateKey: pk }, null, 1)}\n`, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return { account: loadKey(k), created: false };
    throw err;
  }
  return { account, created: true };
}

// ───────────── the API key ─────────────

/**
 * The API's calls per minute (api-types TIER_DEFAULTS; cli.test.ts checks they agree): without a key, per IP address,
 * and with a free key, per key. The CLIs stay within the first wherever they can.
 */
export const FREE_CALLS_PER_MIN = 2;
export const KEY_CALLS_PER_MIN = 30;

/** sk_sag_ and 43 base64url characters (api-types API_KEY_PATTERN). */
const API_KEY = /^sk_sag_[A-Za-z0-9_-]{43}$/;

/**
 * Where the API key comes from: SAGITTA_API_KEY is the key itself or a file holding it; unset, ~/.sagitta/api-key
 * (what `key` writes) when that file exists. Like SAGITTA_KEY, nothing it holds is ever printed: `label` names it.
 */
export type ApiKeySource =
  | { readonly kind: "inline"; readonly key: string; readonly label: string; readonly path: string }
  | { readonly kind: "file"; readonly path: string; readonly label: string; readonly fromEnv: boolean };

export function apiKeySource(env: NodeJS.ProcessEnv = process.env): ApiKeySource {
  const v = env.SAGITTA_API_KEY?.trim();
  const home = join(keyDir(env), "api-key");
  if (v && v.startsWith("sk_sag_")) return { kind: "inline", key: v, label: "the API key in SAGITTA_API_KEY", path: home };
  if (v) return { kind: "file", path: v, label: "the API key file SAGITTA_API_KEY names", fromEnv: true };
  return { kind: "file", path: home, label: home, fromEnv: false };
}

/** The API key, or null when there is none (no SAGITTA_API_KEY and no ~/.sagitta/api-key). A malformed one stops the run. */
export function loadApiKey(k: ApiKeySource): string | null {
  let key: string;
  if (k.kind === "inline") key = k.key;
  else if (!existsSync(k.path)) return k.fromEnv ? die(`no API key file at ${k.label}`) : null;
  else key = readFileSync(k.path, "utf8").trim();
  if (!API_KEY.test(key)) return die(`${k.label} does not hold an API key (one starts sk_sag_). Get one with: node sagitta.mjs key`);
  return key;
}

/** Writes a new API key where `key` keeps it (0600, replacing any older one in one step), and returns the file. */
export function saveApiKey(k: ApiKeySource, key: string): string {
  const path = k.path;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.new`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${key}\n`, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
  return path;
}

// ───────────── the API ─────────────

export interface Env {
  readonly api: string;
  readonly fetch: typeof fetch;
  /** Sent as a bearer token on every call but the key endpoints'. */
  readonly apiKey: string | null;
  readonly apiKeyLabel: string;
  /** How a 429's Retry-After is waited out (tests shorten nothing: the fake asks for a second). */
  readonly sleep: (ms: number) => Promise<void>;
}

/** The API, and the key to call it with. `apiKey: false` reads none (`key` itself, which may be making the first). */
export function envOf(env: NodeJS.ProcessEnv = process.env, o: { apiKey?: boolean } = {}): Env {
  const k = apiKeySource(env);
  return {
    api: (env.SAGITTA_API ?? DEFAULT_API).replace(/\/+$/, ""),
    fetch: globalThis.fetch.bind(globalThis),
    apiKey: (o.apiKey ?? true) ? loadApiKey(k) : null,
    apiKeyLabel: k.label,
    sleep,
  };
}

/** At most this many 429s are waited out in a row, each for its Retry-After (at most two minutes). */
const MAX_WAITS = 4;
const MAX_WAIT_S = 120;

async function call<T>(e: Env, path: string, o: { method?: "POST" | "DELETE"; body?: unknown } = {}): Promise<T> {
  const where = path.split("?")[0]!;
  // the key endpoints never read a key: they count against this IP whatever it sends
  const headers: Record<string, string> = { accept: "application/json" };
  if (e.apiKey && !where.startsWith("/api/keys")) headers.authorization = `Bearer ${e.apiKey}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method: o.method ?? "GET", headers };
  if (o.body !== undefined) init.body = JSON.stringify(o.body);
  for (let waits = 0; ; waits++) {
    let r: Response;
    try {
      r = await e.fetch(`${e.api}${path}`, init);
    } catch (err) {
      return die(`cannot reach ${e.api}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const j = (await r.json().catch(() => null)) as (T & { error?: unknown; tier?: unknown }) | null;
    const why = typeof j?.error === "string" ? j.error : `HTTP ${r.status}`;
    if (r.status === 429) {
      const after = Number(r.headers.get("retry-after") ?? Number.NaN);
      const s = Number.isFinite(after) && after >= 0 ? Math.ceil(after) : null;
      // only the gate's per-minute budget names a tier; any other 429 (a route's own budget, a day's key issues) is not waited out
      const tier = typeof j?.tier === "string" ? j.tier : null;
      const who = tier === "key" ? "this wallet's API key" : "this IP address";
      const hint = e.apiKey ? "" : ` (${FREE_CALLS_PER_MIN} a minute without an API key; a free key allows ${KEY_CALLS_PER_MIN}: node sagitta.mjs key)`;
      if (tier && s !== null && s <= MAX_WAIT_S && waits < MAX_WAITS) {
        say(`… the API's limit for ${who} is used up: waiting ${s}s, as it asks${hint}`);
        await e.sleep(s * 1000);
        continue;
      }
      if (tier && waits >= MAX_WAITS) die(`the API's limit for ${who} was still used up after ${MAX_WAITS} waits: try again later${hint}`);
      if (tier) die(`the API's limit for ${who} is used up${s !== null ? ` for ${s}s more` : ""}, longer than this CLI waits (${MAX_WAIT_S}s): try again then${hint}`);
      die(`${where}: ${why}${s !== null ? ` (the API asks to wait ${s}s)` : ""}`);
    }
    if (r.status === 401 && e.apiKey && !where.startsWith("/api/keys")) {
      die(`the API refused ${e.apiKeyLabel}: ${why.split(". ")[0]}. Get a new key with: node sagitta.mjs key`);
    }
    if (!r.ok || j === null) die(`${where}: ${why}`);
    return j as T;
  }
}

/**
 * USD per HYPE from GET /api/price's `hypeUsd` (the box's reading of the HYPE/USD display feed, which no market settles
 * on), or null while its newest round is over 2 h old, before its first, or when the API does not answer: a USD figure is
 * a side note here, so this never stops a command. Sent like any other call (with the API key when there is one).
 */
export async function hypeUsd(e: Env): Promise<number | null> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (e.apiKey) headers.authorization = `Bearer ${e.apiKey}`;
  try {
    const r = await e.fetch(`${e.api}/api/price`, { headers });
    if (!r.ok) return null;
    const j = (await r.json()) as { hypeUsd?: unknown } | null;
    return typeof j?.hypeUsd === "number" && Number.isFinite(j.hypeUsd) && j.hypeUsd > 0 ? j.hypeUsd : null;
  } catch {
    return null;
  }
}

/** " (≈ $1,234.56)" for a HYPE amount at `rate` USD per HYPE, or "" without a rate. */
export const usdNote = (hype: number, rate: number | null) =>
  rate === null || !Number.isFinite(hype) ? "" : ` (≈ $${(hype * rate).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`;

export const api = {
  list: (e: Env) => call<{ markets: Market[] }>(e, "/api/arena?list=1").then((r) => r.markets),
  markets: (e: Env) => call<{ markets: MarketSnapshot[]; chain_id: number }>(e, "/api/markets"),
  book: (e: Env, who: Address) => call<ArenaBook>(e, `/api/arena?who=${who}`),
  keeper: (e: Env) => call<ArenaKeeper>(e, "/api/arena?keeper=1"),
  board: (e: Env) => call<Record<string, unknown> & { agents: { name: string; model: string; equity_hype: number; net_hype: number; ret: number; trades: number; wallet: string }[] }>(e, "/api/arena"),
  feed: (e: Env, w: Address, n = 60) => call<FeedResponse>(e, `/api/feed?w=${w}&n=${n}`),
  /**
   * POST /api/arena kind prove: the API's proof of a v4 market's waiting second (or `tau`), as a post transaction. The
   * CLI takes only the proof out of it and rebuilds the post itself (sagitta.ts prove); the oracle checks the proof.
   */
  prove: (e: Env, body: { kind: "prove"; payer: Address; market: Address; tau?: number }) => call<ArenaResponses["prove"]>(e, "/api/arena", { method: "POST", body }),
  challenge: (e: Env, address: Address, purpose: KeyPurpose) => call<KeyChallenge>(e, `/api/keys/challenge?address=${address}&purpose=${purpose}`),
  issueKey: (e: Env, body: { address: Address; message: string; signature: Hex }) => call<KeyIssued>(e, "/api/keys", { method: "POST", body }),
  revokeKey: (e: Env, body: { address: Address; message: string; signature: Hex }) => call<KeyRevoked>(e, "/api/keys", { method: "DELETE", body }),
};

/**
 * Before a challenge is signed: it must be a Sign-In with Ethereum message for this API's own host and /api/keys, for
 * this address and the chain this run is pinned to, about a Sagitta API key, and expire within minutes. A faulty or
 * hostile API can then never get this key's signature for anything else.
 */
export function checkChallenge(e: Env, c: KeyChallenge, address: Address, chainId: number, purpose: KeyPurpose, now = Date.now()): void {
  const refuse = (why: string) => die(`the API's challenge ${why}: nothing was signed`);
  let m: ReturnType<typeof parseSiweMessage> | null = null;
  try {
    m = parseSiweMessage(c.message);
  } catch {
    m = null;
  }
  if (!m?.domain || !m.address || !m.nonce || !/ wants you to sign in with your Ethereum account:\n/.test(c.message)) return refuse("is not a sign-in message");
  const api = new URL(e.api);
  if (m.domain !== api.host || m.uri !== `${api.origin}/api/keys`) refuse(`names ${m.domain ?? "no host"}, not ${api.host}`);
  if (!m.address || m.address.toLowerCase() !== address.toLowerCase()) refuse("is for another address");
  if (m.chainId !== chainId) refuse(`is for chain ${m.chainId}, not chain ${chainId}`);
  const word = purpose === "issue" ? /^Issue a free Sagitta API key/ : /^Revoke the Sagitta API key/;
  if (!m.statement || !word.test(m.statement)) refuse(`does not say it will ${purpose} a Sagitta API key`);
  const exp = m.expirationTime?.getTime();
  if (exp === undefined || exp <= now || exp > now + 15 * 60_000) refuse("has no expiry within the next minutes");
}

// ───────────── the chain ─────────────

export interface Chain {
  /** Every chain read and every send: the independent RPC. The API serves no RPC. */
  readonly client: PublicClient;
  /** The chain id this run is pinned to (99901 unless SAGITTA_CHAIN opts into another). */
  readonly chainId: number;
  readonly deployment: SagittaDeployment;
  readonly limits: FeeLimits;
  readonly explorer: (hash: string) => string;
}

const EXPLORERS: Record<number, string> = { [ELYSIUM.id]: ELYSIUM.explorer };
const UA = "sagitta-cli (+https://sagitta.broker)";

/** Where this run reads and sends, and which Registry it trusts. */
export interface Network {
  readonly chainId: number;
  readonly rpc: string;
  readonly registry: Address | null;
}

const isUrl = (s: string) => /^https?:\/\/\S+$/.test(s);

/**
 * The network, from the build's pins and the environment. Mainnet (Elysium, 99901) is the default: reads go to its public RPC
 * (SAGITTA_RPC for your own node) and the Registry is the one this build pins. Any other chain is an explicit choice,
 * SAGITTA_CHAIN with SAGITTA_RPC and SAGITTA_REGISTRY, announced on stderr. SAGITTA_REGISTRY never silently loses to the
 * pin: on mainnet it must agree with it, or stand in for it (loudly) while the build pins none.
 */
export function networkOf(env: NodeJS.ProcessEnv = process.env, warn: (s: string) => void = say): Network {
  const reg = env.SAGITTA_REGISTRY?.trim();
  if (reg !== undefined && !isAddressLike(reg)) die("SAGITTA_REGISTRY is not an address");
  const rpc = env.SAGITTA_RPC?.trim();
  if (rpc !== undefined && !isUrl(rpc)) die("SAGITTA_RPC is not an http(s) URL");
  const chain = env.SAGITTA_CHAIN?.trim();
  if (chain !== undefined && chain !== String(ELYSIUM.id)) {
    const id = Number(chain);
    if (!Number.isSafeInteger(id) || id <= 0) die("SAGITTA_CHAIN is not a chain id");
    if (!rpc || !reg) die(`a chain other than Elysium (${ELYSIUM.id}) needs SAGITTA_RPC and SAGITTA_REGISTRY as well as SAGITTA_CHAIN`);
    warn(`⚠ chain ${id}, by your choice: every read and send goes to SAGITTA_RPC, and the Registry in SAGITTA_REGISTRY is trusted`);
    return { chainId: id, rpc: rpc!, registry: getAddress(reg!) };
  }
  const pin = PINNED[String(ELYSIUM.id)] ?? null;
  let registry = pin ? getAddress(pin) : null;
  if (reg) {
    if (pin && reg.toLowerCase() !== pin.toLowerCase()) die(`SAGITTA_REGISTRY disagrees with the Registry this build pins for chain ${ELYSIUM.id}: unset it, or set SAGITTA_CHAIN to use another deployment`);
    if (!pin) warn(`⚠ this build pins no Registry for chain ${ELYSIUM.id} yet: trusting the one in SAGITTA_REGISTRY`);
    registry = getAddress(reg);
  }
  return { chainId: ELYSIUM.id, rpc: rpc ?? ELYSIUM.publicRpc, registry };
}

/** What a send may cost: refused above these, before anything is signed. */
export interface FeeLimits {
  /** Highest base fee accepted, wei (SAGITTA_MAX_GWEI, default 5 gwei; Elysium's base fee never falls below 0.5). */
  readonly maxBaseFee: bigint;
  /** Highest priority fee offered, wei (0.01 gwei; Elysium orders transactions by it, and tips run near 0). */
  readonly maxPriorityFee: bigint;
}

/** Gas a transaction of each kind may use at most (an estimate above it is refused). Nitro counts L1 data in gas. */
export const GAS_CAP: Readonly<Record<string, bigint>> = {
  commitMint: 3_000_000n,
  commitRedeem: 3_000_000n,
  commitRedeemEpoch: 3_000_000n,
  convert: 3_000_000n,
  claim: 2_000_000n,
  claimFor: 2_000_000n,
  donate: 2_000_000n,
  reclaim: 3_000_000n,
  execute: 30_000_000n,
  poke: 30_000_000n,
  // a price proof carries a few kilobytes of trie nodes, which Nitro also charges as L1 data in gas
  postProof: 30_000_000n,
};
const GAS_CAP_OTHER = 5_000_000n;

export function feeLimits(env: NodeJS.ProcessEnv = process.env): FeeLimits {
  const g = env.SAGITTA_MAX_GWEI?.trim();
  const gwei = g === undefined ? 5 : Number(g);
  if (!(gwei > 0 && gwei <= 1_000)) die("SAGITTA_MAX_GWEI is a number of gwei above 0, at most 1000");
  return { maxBaseFee: BigInt(Math.round(gwei * 1e9)), maxPriorityFee: 10_000_000n };
}

/**
 * The chain through an RPC independent of the API, checked against the pinned chain id, and the deployment read from
 * the pinned (or explicitly chosen) Registry: WHYPE, the timelock, the burn vault and the newest version's factory and
 * implementations all come from the Registry. The API is only asked for the market list and other things to show.
 */
export async function connect(e: Env, env: NodeJS.ProcessEnv = process.env): Promise<Chain> {
  const n = networkOf(env);
  const transport = (url: string) => http(url, { retryCount: 2, fetchFn: e.fetch, fetchOptions: { headers: { "user-agent": UA } } });
  const probe = createPublicClient({ transport: transport(n.rpc) });
  let chainId: number;
  try {
    chainId = await probe.getChainId();
  } catch (err) {
    return die(`cannot reach the chain's RPC: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
  if (chainId !== n.chainId) die(`the RPC answers for chain ${chainId}, not chain ${n.chainId}: nothing will be signed`);
  if (!n.registry) die(`this build pins no Sagitta Registry for chain ${ELYSIUM.id} yet; until it does, set SAGITTA_REGISTRY to the deployment you trust`);
  const chain = defineChain({
    id: n.chainId,
    name: ELYSIUM.name,
    nativeCurrency: ELYSIUM.nativeCurrency,
    rpcUrls: { default: { http: [n.rpc] } },
    contracts: { multicall3: { address: INFRA.multicall3 as Address } },
  });
  const client = createPublicClient({ chain, transport: transport(n.rpc), pollingInterval: pollMs(env, 2_000) }) as PublicClient;
  const deployment = await deploymentOf(client, n.chainId, n.registry!);
  const base = EXPLORERS[n.chainId];
  return { client, chainId: n.chainId, deployment, limits: feeLimits(env), explorer: (h) => (base ? `${base}/tx/${h}` : h) };
}

/** The Market router's own view of its four facets (Market.sol), which the clones' interface (IMarketApi) leaves out. */
const ROUTER_ABI = parseAbi(["function facets() view returns (address exec, address commit, address settle, address misc)"]);

/**
 * The deployment as the Registry reports it: its newest version that is not sunset (else the newest), and what the
 * payee guard refuses beyond the core, read from the chain as the site's and the box's guard take it from the record:
 * the version's router's four facets; the relay, whose SignerSet is the Registry's feed owner (it deploys and owns every
 * relayed feed, so verifyPayees refuses any payee whose owner() it is: the HYPE/USD feed and every launch or later
 * feed); and the burn's contracts, from the BurnVault's price source and burner (V4BurnPrice and V4Burner), the price
 * source's pool oracle and that oracle's V4StateRoots. The reads fail closed: a Registry, router, vault or burn module
 * that does not answer them is not this line's, and nothing is signed.
 */
export async function deploymentOf(client: PublicClient, chainId: number, registry: Address): Promise<SagittaDeployment> {
  const c = { address: registry, abi: registryAbi } as const;
  let base: readonly [Address, Address, Address, number];
  try {
    base = (await client.multicall({
      contracts: [
        { ...c, functionName: "weth" },
        { ...c, functionName: "timelock" },
        { ...c, functionName: "burnVault" },
        { ...c, functionName: "versionCount" },
      ],
      allowFailure: false,
    })) as unknown as readonly [Address, Address, Address, number];
  } catch {
    return die(`${registry} does not answer as a Sagitta Registry on chain ${chainId}`);
  }
  const [weth, timelock, burnVault, count] = base;
  if (!count) die(`the Registry ${registry} has no factory version yet`);
  const versions = (await client.multicall({
    contracts: Array.from({ length: count }, (_, i) => ({ ...c, functionName: "version" as const, args: [i + 1] as const })),
    allowFailure: false,
  })) as unknown as { factory: Address; marketImpl: Address; sideImpl: Address; sunset: boolean }[];
  const v = [...versions].reverse().find((x) => !x.sunset) ?? versions[versions.length - 1]!;
  let more: readonly [Address, readonly Address[], Address, Address];
  try {
    more = (await client.multicall({
      contracts: [
        { ...c, functionName: "feedOwner" },
        { address: v.marketImpl, abi: ROUTER_ABI, functionName: "facets" },
        { address: burnVault, abi: burnVaultAbi, functionName: "priceSource" },
        { address: burnVault, abi: burnVaultAbi, functionName: "burner" },
      ],
      allowFailure: false,
    })) as unknown as readonly [Address, readonly Address[], Address, Address];
  } catch {
    return die(`the Registry ${registry} on chain ${chainId} does not name its signer set, Market facets and burn modules as this line's does: nothing will be signed`);
  }
  const [signerSet, facets, priceSource, burner] = more;
  // the burn the vault's launch setup started (none before it, as on a testnet with no house token)
  let burn: SagittaDeployment["burn"];
  if (priceSource !== ZERO_ADDRESS || burner !== ZERO_ADDRESS) {
    try {
      const oracle = priceSource === ZERO_ADDRESS ? null : getAddress(await client.readContract({ address: priceSource, abi: v4BurnPriceAbi, functionName: "oracle" }));
      const stateRoots = oracle ? getAddress(await client.readContract({ address: oracle, abi: v4PoolOracleAbi, functionName: "roots" })) : null;
      burn = { stateRoots, oracle, priceSource: priceSource === ZERO_ADDRESS ? null : getAddress(priceSource), burner: burner === ZERO_ADDRESS ? null : getAddress(burner) };
    } catch {
      return die(`the BurnVault's price source ${priceSource} on chain ${chainId} does not name its pool oracle and state roots: nothing will be signed`);
    }
  }
  return {
    chainId,
    weth: getAddress(weth),
    core: {
      timelock: getAddress(timelock),
      burnVault: getAddress(burnVault),
      registry,
      marketImpl: getAddress(v.marketImpl),
      marketFacets: facets.map((f) => getAddress(f)),
      factory: getAddress(v.factory),
      sideImpl: getAddress(v.sideImpl),
    },
    multicall3: getAddress(INFRA.multicall3),
    relay: { signerSet: getAddress(signerSet), feeds: [] },
    ...(burn ? { burn } : {}),
  };
}

// ───────────── markets ─────────────

export const SIDES = ["UP", "DOWN"] as const;

export function sideOf(s: string | undefined): 0 | 1 {
  const x = (s ?? "").toUpperCase();
  if (x === "UP" || x === "LONG") return 0;
  if (x === "DOWN" || x === "DN" || x === "SHORT") return 1;
  return die(`side is UP or DOWN, not ${s ?? "nothing"}`);
}

/**
 * Stock-token names (packages/config's stock list): each token's own symbol and its stock's ticker, lowercase. Names only
 * a stock or feed market answers to.
 */
const STOCK_NAMES = new Set(SOL_STOCK_TOKENS.flatMap((t) => [t.symbol.toLowerCase(), t.ticker.toLowerCase()]));
/** A name as its stock token spells it (TSLAx), else in capitals. */
const spelled = (name: string) => SOL_STOCK_TOKENS.find((t) => t.symbol.toLowerCase() === name)?.symbol ?? name.toUpperCase();

/** One candidate in a "several markets match" error: its address, what kind of market it is, and its name. */
const candidate = (m: Market) => `${m.market} (${kindWord(m)}, ${m.kind === "stock" ? m.symbol : m.ticker || m.symbol})`;

/**
 * A market by address, ticker, handle, side symbol or coin address: one market, or an error naming the candidates.
 * Addresses (the market's, a side token's or the coin's) match as given. A name is read as a ticker or handle first,
 * then as a side symbol (TSLAUP, the UP side of every issuer's TSLA token). A stock token's own symbol (TSLAx) names that
 * token's markets before its stock's ticker (TSLA, which every issuer's token carries) does. A stock-token name, or a name of any stock
 * or feed market on the board, answers only to stock and feed markets: a coin listed under such a name is traded by its
 * address. Several matches are an error that lists each one, never a pick.
 */
export function resolve(markets: readonly Market[], ref: string): Market {
  const k = ref.trim().toLowerCase();
  const by = (f: (m: Market) => boolean) => markets.filter(f);
  const one = (hits: Market[]): Market | null => {
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) return die(`several markets match ${ref}: give one by address: ${hits.map(candidate).join(", ")}`);
    return null;
  };
  // addresses: the market's, a side token's, then the coin's (several markets can share a coin)
  const byAddress = one(by((m) => m.market.toLowerCase() === k)) ?? one(by((m) => m.up.token.toLowerCase() === k || m.down.token.toLowerCase() === k)) ?? one(by((m) => (m.mint ?? "").toLowerCase() === k));
  if (byAddress) return byAddress;
  const names = (m: Market) => [m.symbol, m.ticker].map((x) => (x ?? "").toLowerCase());
  const reserved = new Set([...STOCK_NAMES, ...markets.filter((m) => m.kind !== "pool").flatMap(names)]);
  // a ticker or handle first; only when no market carries it, a side symbol. A stock token's own symbol wins over a
  // ticker its siblings share: TSLA is Backpack's token, and the ticker of xStocks' TSLAx and Ondo's TSLAon
  const named = by((m) => names(m).includes(k));
  const own = named.filter((m) => m.kind === "stock" && m.symbol.toLowerCase() === k);
  const byName = own.length ? own : named;
  const sided = byName.length ? [] : by((m) => m.up.symbol.toLowerCase() === k || m.down.symbol.toLowerCase() === k);
  const name = byName.length ? k : (parseSideSymbol(ref.trim().toUpperCase())?.base.toLowerCase() ?? k);
  const hits = byName.length ? byName : sided;
  if (reserved.has(name)) {
    const feeds = hits.filter((m) => m.kind !== "pool");
    if (feeds.length === 0) return die(`no stock or feed market for ${spelled(name)} is listed. A coin market under that name can be traded only by its address. List them with: node sagitta.mjs markets`);
    return one(feeds)!;
  }
  return one(hits) ?? die(`no market matches ${ref}. List them with: node sagitta.mjs markets`);
}

/** Stock boards first, then the crypto feeds, then memecoins; deeper pots first within each. */
export function ordered<M extends Pick<Market, "category" | "kind" | "up" | "down">>(markets: readonly M[]): M[] {
  const rank = (m: M) => (m.category === "stock" ? 0 : m.kind !== "pool" ? 1 : 2);
  return [...markets].sort((a, b) => rank(a) - rank(b) || b.up.pot_hype + b.down.pot_hype - (a.up.pot_hype + a.down.pot_hype));
}

/** Plain words for a market's category. */
export const kindWord = (m: Pick<Market, "category" | "kind">) => (m.category === "stock" ? "stock" : m.category === "crypto" ? "crypto" : m.category === "stable" ? "stable" : m.kind === "pool" ? "memecoin" : "other");

/**
 * The markets the API lists that the Registry confirms (isMarket, read on chain), each read on chain in one batch: the
 * target's view and the guard's known markets. An address the API invented is dropped here, so it can never be traded.
 */
export async function views(c: Chain, markets: readonly Market[]): Promise<Map<string, MarketView>> {
  const listed = [...new Set(markets.map((m) => getAddress(m.market)))];
  const ok = listed.length
    ? ((await c.client.multicall({ contracts: listed.map((m) => ({ address: c.deployment.core.registry, abi: registryAbi, functionName: "isMarket" as const, args: [m] as const })), allowFailure: true })) as { status: string; result?: unknown }[])
    : [];
  const real = listed.filter((_, i) => ok[i]?.status === "success" && ok[i]?.result === true);
  const vs = real.length ? await readMarkets(c.client, real, { registry: c.deployment.core.registry }, c.deployment) : [];
  return new Map(vs.map((v) => [v.address.toLowerCase(), v]));
}

/** The market's view, or a refusal when the Registry does not know the address the API gave. */
export function viewOf(vs: ReadonlyMap<string, MarketView>, m: Pick<Market, "market" | "symbol">): MarketView {
  return vs.get(m.market.toLowerCase()) ?? die(`${m.symbol} (${m.market}) is not a market the Sagitta Registry knows: refusing it`);
}

export function ctxOf(c: Chain, vs: Iterable<MarketView>): TxContext {
  return txContext(c.deployment, { markets: [...vs].map(knownMarketOf) });
}

// ───────────── sending ─────────────

export interface Sent {
  readonly hash: Hex;
  readonly receipt: TransactionReceipt;
}

/**
 * The only way anything leaves. Checked first, on the independent RPC: the payee guard (verifyTx), a simulation from
 * the sender, the chain id against the pin, the base fee and the gas estimate against their caps. Then the transaction
 * is signed with the local key and sent to the same RPC; waits for its receipt.
 */
export async function send(c: Chain, account: PrivateKeyAccount, ctx: TxContext, t: UnsignedTx, o: { timeoutMs?: number } = {}): Promise<Sent> {
  let v: Awaited<ReturnType<typeof verifyTx>>;
  try {
    v = await verifyTx(c.client, ctx, t);
  } catch (err) {
    return die(`the payee guard refused it: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
  const sim = await simulateTx(c.client, account.address, t);
  if (!sim.ok) die(`it would revert${sim.error ? `: ${sim.error.name}${sim.error.args.length ? `(${sim.error.args.map(String).join(", ")})` : ""}` : `: ${sim.message}`}`);
  const [chainId, nonce, block, tip, gas] = await Promise.all([
    c.client.getChainId(),
    c.client.getTransactionCount({ address: account.address, blockTag: "pending" }),
    c.client.getBlock({ blockTag: "latest" }),
    c.client.estimateMaxPriorityFeePerGas().catch(() => 0n),
    c.client.estimateGas({ account: account.address, to: v.to, data: v.data, value: v.value }),
  ]);
  if (chainId !== c.chainId) die(`the RPC now answers for chain ${chainId}, not chain ${c.chainId}: nothing was signed`);
  const fees = feesFor(block.baseFeePerGas ?? null, tip, c.limits);
  const limit = (gas * 13n) / 10n;
  const cap = GAS_CAP[t.summary.action] ?? GAS_CAP_OTHER;
  if (limit > cap) die(`the gas estimate (${limit}) is above what a ${t.summary.action} may use (${cap}): nothing was signed`);
  const raw = await account.signTransaction({ type: "eip1559", chainId: c.chainId, nonce, to: v.to, data: v.data, value: v.value, gas: limit, ...fees });
  let hash: Hex;
  try {
    hash = await c.client.sendRawTransaction({ serializedTransaction: raw });
  } catch (err) {
    return die(`the RPC refused the transaction: ${err instanceof Error ? err.message.split("\n")[0]! : String(err)}`);
  }
  let receipt: TransactionReceipt;
  try {
    receipt = await c.client.waitForTransactionReceipt({ hash, timeout: o.timeoutMs ?? 90_000 });
  } catch {
    return die(`sent, but no receipt arrived in time: ${c.explorer(hash)}`);
  }
  if (receipt.status !== "success") die(`reverted on chain: ${c.explorer(hash)}`);
  return { hash, receipt };
}

/**
 * EIP-1559 fees from the block's base fee: at most twice it plus a priority fee capped at `maxPriorityFee`, so never
 * more than 3 × base + that cap. A missing base fee, or one above `maxBaseFee`, is refused.
 */
export function feesFor(baseFee: bigint | null, tip: bigint, l: FeeLimits): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } {
  if (baseFee === null) return die("the RPC's latest block has no base fee: nothing was signed");
  if (baseFee > l.maxBaseFee) die(`the base fee is ${Number(baseFee) / 1e9} gwei, above the ${Number(l.maxBaseFee) / 1e9} gwei limit (SAGITTA_MAX_GWEI): nothing was signed`);
  const maxPriorityFeePerGas = tip < 0n ? 0n : tip > l.maxPriorityFee ? l.maxPriorityFee : tip;
  const maxFeePerGas = 2n * baseFee + maxPriorityFeePerGas;
  if (maxFeePerGas > 3n * baseFee + l.maxPriorityFee) die("the fee came out above 3 × the base fee: nothing was signed");
  return { maxFeePerGas, maxPriorityFeePerGas };
}

/**
 * The proof fee a commit on `market` pays now, read on chain: a v4 market's config().proofFee while it is not frozen,
 * else 0. A buy sends it on top of its amount, a sell as its whole value.
 */
export async function proofFeeNow(c: Chain, market: Address): Promise<bigint> {
  const [cfg, status] = (await c.client.multicall({
    contracts: [
      { address: market, abi: marketAbi, functionName: "config" },
      { address: market, abi: marketAbi, functionName: "status" },
    ],
    allowFailure: false,
  })) as unknown as [{ kind: number; proofFee: bigint }, number];
  return proofFeeOf(Number(cfg.kind), Number(status), BigInt(cfg.proofFee ?? 0n));
}

/** The ticket a commit opened: its Committed event's id. */
export function committedId(market: Address, receipt: TransactionReceipt): bigint {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== market.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: marketAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "Committed") return (ev.args as { id: bigint }).id;
    } catch {
      // another event
    }
  }
  return die("the commit landed but its Committed event is missing");
}

export interface Fill {
  /**
   * filled or refunded: read from the ticket's own Executed or Refunded event. pending: the wait ran out first.
   * settled: it left the queue, but how it ended could not be read (the RPC serves no logs, and no key for the feed).
   */
  readonly status: "filled" | "refunded" | "pending" | "settled";
  readonly ticket: string;
  /** The shares a buy got, a sell gave, or a refunded sell got back, in token units. */
  readonly tokens?: number;
  /**
   * Wei: the HYPE a buy committed, a sell paid out, or a mint's refund returned. A refunded sell returns shares, in
   * `tokens`, never here.
   */
  readonly quote?: string;
  /** A v4 ticket refunded because its own price went unproven: what it gave to the burn (wei) and a sell's shares given. */
  readonly forfeit?: { readonly hype: string; readonly proofFee: string; readonly tokens?: number };
  /** A refund's reason, in words. */
  readonly reason?: string;
  /** The transaction that settled it. */
  readonly fillSig?: Hex;
  /** The execute this CLI sent for it, if any. */
  readonly executed?: Hex;
}

/** IMarket.RefundReason in words, as services/indexer's REFUND_REASONS and the API's feed spell them. */
const REFUND_REASONS = ["unmatured", "zero shares", "supply cap", "below live", "reading lost"] as const;

type Outcome = Omit<Fill, "ticket" | "executed">;
type RawLog = { address: string; topics: readonly Hex[]; data: Hex; transactionHash?: Hex | null };

/** How ticket `id` of `market` ended, from its Executed or Refunded event among `logs`; null when neither is there. */
/**
 * How ticket `id` ended, from logs: its Executed or Refunded event. A refunded mint returns HYPE (`quote`, wei); a refunded
 * sell returns its shares (`tokens`), whatever the reason (a lost reading, or Unmatured when a due loss-run freeze
 * settles it). `kind` (0 buy, 1 sell) is the ticket's, when the caller knows it; else a Forfeited event with shares
 * given marks a sell. A v4 ticket whose own price went unproven also carries its forfeit.
 */
export function outcomeOf(logs: readonly RawLog[], market: Address, id: bigint, kind?: 0 | 1): Outcome | null {
  let forfeit: { ethToBurn: bigint; sharesForfeited: bigint; proofFee: bigint } | null = null;
  let refund: { amount: bigint; reason: number; sig: { fillSig?: Hex } } | null = null;
  for (const log of logs) {
    if (log.address.toLowerCase() !== market.toLowerCase() || log.topics.length < 2) continue;
    let ev: ReturnType<typeof decodeEventLog<typeof marketAbi>>;
    try {
      ev = decodeEventLog({ abi: marketAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    } catch {
      continue;
    }
    const sig = log.transactionHash ? { fillSig: log.transactionHash } : {};
    if (ev.eventName === "Executed" && (ev.args as { id: bigint }).id === id) {
      const x = (ev.args as { execution: { kind: number; shares: bigint; gross: bigint; net: bigint } }).execution;
      return { status: "filled", tokens: ethOf(x.shares), quote: (x.kind === 0 ? x.gross : x.net).toString(), ...sig };
    }
    if (ev.eventName === "Forfeited" && (ev.args as { id: bigint }).id === id) forfeit = ev.args as { ethToBurn: bigint; sharesForfeited: bigint; proofFee: bigint };
    if (ev.eventName === "Refunded" && (ev.args as { id: bigint }).id === id) {
      const r = ev.args as { amount: bigint; reason: number };
      refund = { amount: r.amount, reason: r.reason, sig };
    }
  }
  if (!refund) return null;
  const sell = kind === undefined ? forfeit !== null && forfeit.sharesForfeited > 0n : kind === 1;
  return {
    status: "refunded",
    ...(sell ? { tokens: ethOf(refund.amount) } : { quote: refund.amount.toString() }),
    reason: REFUND_REASONS[refund.reason] ?? `reason ${refund.reason}`,
    ...(forfeit ? { forfeit: { hype: forfeit.ethToBurn.toString(), proofFee: forfeit.proofFee.toString(), ...(sell ? { tokens: ethOf(forfeit.sharesForfeited) } : {}) } } : {}),
    ...refund.sig,
  };
}

/** The blocks one eth_getLogs may span: 1,000, then 90 when an RPC refuses a wider one. */
const LOG_SPANS = [1_000n, 90n] as const;
/** Look back at most this many blocks from the head (about 50 minutes at Elysium's ten blocks a second). */
const LOG_LOOKBACK = 30_000n;

/**
 * How ticket `id` ended, read from the chain through the CLI's own RPC: its Executed or Refunded event, between the
 * commit's block and the head. Null when the RPC serves no logs or the event is not there.
 */
export async function chainOutcome(c: Chain, market: Address, id: bigint, fromBlock: bigint, kind?: 0 | 1): Promise<Outcome | null> {
  const head = await c.client.getBlockNumber();
  const topics = [
    [encodeEventTopics({ abi: marketAbi, eventName: "Executed" })[0]!, encodeEventTopics({ abi: marketAbi, eventName: "Refunded" })[0]!, encodeEventTopics({ abi: marketAbi, eventName: "Forfeited" })[0]!],
    numberToHex(id, { size: 32 }),
  ];
  const start = fromBlock > head - LOG_LOOKBACK ? fromBlock : head - LOG_LOOKBACK;
  for (const span of LOG_SPANS) {
    try {
      for (let from = start; from <= head; from += span) {
        const to = from + span - 1n < head ? from + span - 1n : head;
        const logs = (await c.client.request({ method: "eth_getLogs", params: [{ address: market, topics, fromBlock: numberToHex(from), toBlock: numberToHex(to) }] } as never)) as RawLog[];
        const o = outcomeOf(logs, market, id, kind);
        if (o) return o;
      }
      return null;
    } catch {
      // a span this RPC refuses: try the narrower one; an RPC with no logs at all ends at null
    }
  }
  return null;
}

/**
 * Wait for a ticket to leave the queue, then read how it ended from the chain: the execute this CLI sent, else the
 * ticket's event through the CLI's own RPC. Only with an API key, and only if the chain cannot say, is the API's feed
 * asked. A ticket that is due but still queued after `graceMs` is executed by this wallet (bounty to itself) unless
 * `execute` is off. `pending` when `timeoutMs` passes first: the commit stands and fills at its reading.
 */
export async function waitFill(
  c: Chain,
  e: Env,
  account: PrivateKeyAccount,
  ctx: TxContext,
  a: { market: Address; id: bigint; recipient: Address; fromBlock: bigint; timeoutMs: number; execute: boolean; graceMs?: number; pollMs?: number; say?: (s: string) => void; kind?: 0 | 1 },
): Promise<Fill> {
  const until = Date.now() + a.timeoutMs;
  const poll = a.pollMs ?? 3_000;
  const ticket = a.id.toString();
  let dueSince: number | null = null;
  let executed: Sent | undefined;
  for (;;) {
    const r = await readTicket(c.client, a.market, a.id, {}, c.deployment).catch(() => null);
    if (r && !r.pending) break;
    if (r && r.ticket.maturity !== "waiting") {
      dueSince ??= Date.now();
      if (a.execute && !executed && Date.now() - dueSince >= (a.graceMs ?? 15_000)) {
        a.say?.("  its reading is in but nobody has executed it: sending execute from this wallet, which keeps the bounty");
        try {
          executed = await send(c, account, ctx, tx.execute(ctx, { market: a.market, beneficiary: account.address }));
        } catch (err) {
          a.say?.(`  that execute did not go through (${err instanceof Error ? err.message : String(err)}); waiting on`);
          dueSince = Date.now();
        }
      }
    }
    if (Date.now() >= until) return { status: "pending", ticket, ...(executed ? { executed: executed.hash } : {}) };
    await sleep(poll);
  }
  const mine = executed ? { executed: executed.hash } : {};
  // out of the queue: the chain says how it ended, with no API call
  const o = (executed ? outcomeOf(executed.receipt.logs as RawLog[], a.market, a.id, a.kind) : null) ?? (await chainOutcome(c, a.market, a.id, a.fromBlock, a.kind).catch(() => null));
  if (o) return { ...o, ticket, ...mine };
  // the RPC serves no logs: with a key, the API's feed (the indexer is a few seconds behind the chain)
  if (e.apiKey) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      await sleep(Math.min(poll, 3_000));
      const f = await api.feed(e, a.recipient).catch(() => null);
      const ev = f?.events.find((x) => x.ticket === ticket && x.market.toLowerCase() === a.market.toLowerCase() && (x.kind === "buy" || x.kind === "sell" || x.kind === "refund"));
      if (ev) {
        return {
          status: ev.kind === "refund" ? "refunded" : "filled",
          ticket,
          ...(ev.tokens !== undefined ? { tokens: ev.tokens } : {}),
          ...(ev.quote !== undefined ? { quote: ev.quote } : {}),
          ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
          ...(ev.forfeit ? { forfeit: { hype: ev.forfeit.hype, proofFee: ev.forfeit.proof_fee, ...(ev.forfeit.shares !== null ? { tokens: ev.forfeit.shares } : {}) } } : {}),
          fillSig: ev.sig as Hex,
          ...mine,
        };
      }
      if (Date.now() >= deadline) break;
    }
  }
  return { status: "settled", ticket, ...mine };
}

export const marketUrl = (m: Pick<Market, "market">) => `${SITE}/m/${m.market}`;
