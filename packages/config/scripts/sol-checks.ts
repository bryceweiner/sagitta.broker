// Pure checks for scripts/sol-snapshot.ts: no network and no side effects, so scripts/sol-checks.test.ts runs them
// offline on real account bytes. Everything the snapshot fetches (Chainlink's directory, feed and mint accounts, the
// candidate stock mints) goes through these before it is used or written out. Port of scripts/checks.ts's discipline
// (an unexpected field is a problem, never a guess) onto Solana's accounts.

import { base58Bytes } from "../src/base58";
import { CHAINLINK, issuerOf, SOLANA_PROGRAMS as PROGRAMS, STOCK_ISSUERS, type IssuerKey, type Pubkey } from "../src/solana";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** A base58 key of exactly 32 bytes (the Solana line's deployments/solana.ts isPubkey; this line has no Solana deployment). */
export function isPubkey(v: unknown): v is Pubkey {
  return typeof v === "string" && BASE58.test(v) && base58Bytes(v) === 32;
}

/** An untrusted value for a message: JSON-escaped, so no control character reaches the terminal, and cut short. */
export const show = (v: unknown): string => (JSON.stringify(v) ?? String(v)).slice(0, 80);

// ---------------------------------------------------------------------------------------------------------------
// base58
// ---------------------------------------------------------------------------------------------------------------

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** base58 (Bitcoin alphabet) of raw bytes, leading zero bytes as "1". */
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)]! + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

const key = (data: Uint8Array, at: number): Pubkey => base58(data.subarray(at, at + 32));
const u32 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset).getUint32(at, true);
const u64 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset).getBigUint64(at, true);
const i128 = (d: Uint8Array, at: number) => {
  const v = new DataView(d.buffer, d.byteOffset);
  return (v.getBigInt64(at + 8, true) << 64n) | v.getBigUint64(at, true);
};

// ---------------------------------------------------------------------------------------------------------------
// Chainlink: the directory and the feed (transmissions) accounts
// ---------------------------------------------------------------------------------------------------------------

/** The classes the snapshot gives a feed, from the directory's labels. */
export type SolFeedClass = "crypto" | "stablecoin" | "exchange-rate";

/** One directory entry after its checks. */
export interface DirFeed {
  readonly name: string;
  /** The account `read_feed_v2` reads: the directory's `transmissionsAccount`. */
  readonly feed: Pubkey;
  /** The OCR2 aggregator state (`contractAddress`), owned by the OCR2 program; recorded, never read by Sagitta. */
  readonly aggregator: Pubkey;
  readonly decimals: number;
  readonly heartbeat: number;
  readonly deviationPct: number;
  readonly class: SolFeedClass;
}

/** The directory labels seen on 2026-11-12. A new label is a problem until someone decides how to class it. */
const KNOWN = {
  assetSubClass: [undefined, "Stablecoin", "Pegged Asset"],
  attributeType: ["cex_price", "dex_state_price", "exchange_rate"],
  marketHours: ["Crypto"],
} as const;

/**
 * Equity feeds (Chainlink's `equity_price`, on an exchange's hours: "Bullish BLSH" on NYSE hours since 2026-11): left
 * out, never a problem. Stocks on this line are the stock tokens, priced from Jupiter (docs/decisions.md, "Prices"), and
 * the relay copies crypto feeds only (every one Crypto class).
 */
export const EQUITY_ATTRIBUTE = "equity_price";

/**
 * Checks Chainlink's Solana directory field by field. An entry with any unexpected field is left out and reported in
 * `problems`, and the snapshot then writes nothing. An equity feed is left out and named in `skipped`.
 */
export function readDirectory(raw: unknown, problems: string[], skipped: string[] = []): DirFeed[] {
  if (!Array.isArray(raw)) {
    problems.push(`the directory is not a list: ${show(raw)}`);
    return [];
  }
  const out: DirFeed[] = [];
  for (const e of raw as Record<string, unknown>[]) {
    const name = typeof e?.name === "string" ? e.name : "";
    const bad = (what: string) => problems.push(`${show(name)}: ${what}`);
    if (!/^[A-Z0-9][A-Za-z0-9 ./-]{2,60}$/.test(name)) {
      bad("the name is not a plain feed name");
      continue;
    }
    const docs = (e.docs ?? {}) as Record<string, unknown>;
    if (!isPubkey(e.transmissionsAccount) || !isPubkey(e.contractAddress)) {
      bad("transmissionsAccount or contractAddress is not a base58 key");
      continue;
    }
    if (!Number.isInteger(e.decimals) || (e.decimals as number) < 0 || (e.decimals as number) > 18) {
      bad(`decimals ${show(e.decimals)}`);
      continue;
    }
    if (!Number.isInteger(e.heartbeat) || (e.heartbeat as number) <= 0) {
      bad(`heartbeat ${show(e.heartbeat)}`);
      continue;
    }
    if (typeof e.threshold !== "number" || !(e.threshold > 0) || e.threshold > 10) {
      bad(`threshold ${show(e.threshold)}`);
      continue;
    }
    const sub = docs.assetSubClass;
    const attr = docs.attributeType;
    if (attr === EQUITY_ATTRIBUTE) {
      skipped.push(`${show(name)}: an equity feed (${show(docs.marketHours)} hours)`);
      continue;
    }
    if (!(KNOWN.assetSubClass as readonly unknown[]).includes(sub)) {
      bad(`an unknown assetSubClass ${show(sub)}`);
      continue;
    }
    if (!(KNOWN.attributeType as readonly unknown[]).includes(attr)) {
      bad(`an unknown attributeType ${show(attr)}`);
      continue;
    }
    if (!(KNOWN.marketHours as readonly unknown[]).includes(docs.marketHours)) {
      bad(`unknown market hours ${show(docs.marketHours)}`);
      continue;
    }
    const cls: SolFeedClass = attr === "exchange_rate" ? "exchange-rate" : sub === "Stablecoin" ? "stablecoin" : "crypto";
    out.push({
      name,
      feed: e.transmissionsAccount as Pubkey,
      aggregator: e.contractAddress as Pubkey,
      decimals: e.decimals as number,
      heartbeat: e.heartbeat as number,
      deviationPct: e.threshold,
      class: cls,
    });
  }
  const feeds = out.map((f) => f.feed);
  if (new Set(feeds).size !== feeds.length) problems.push("two directory entries share a feed account");
  return out;
}

/** The store's Transmissions account discriminator (`sha256("account:Transmissions")[..8]`). */
export const TRANSMISSIONS_DISCRIMINATOR = Uint8Array.from([96, 179, 69, 66, 128, 129, 73, 117]);
/** 8-byte discriminator, the 192-byte header, then one 48-byte transmission (the only live one on every feed). */
export const FEED_ACCOUNT_SIZE = 248;

/** A feed account as `chainlink_solana` 2.0.8's `read_feed_v2` sees it, plus the header fields the snapshot checks. */
export interface FeedAccount {
  readonly version: number;
  readonly description: string;
  readonly decimals: number;
  readonly liveLength: number;
  readonly latestRoundId: number;
  /** The slot the store received the round in. */
  readonly slot: bigint;
  /** The oracles' observation time, unix seconds. */
  readonly timestamp: number;
  readonly answer: bigint;
}

/**
 * Decodes a feed account the way `read_feed_v2` does: the discriminator, the store as owner, exactly one live
 * transmission and a nonzero latest round. Throws on anything else: the store is upgradeable, so a reader fails closed
 * on a layout it does not know.
 */
export function decodeFeedAccount(owner: Pubkey, data: Uint8Array): FeedAccount {
  if (owner !== CHAINLINK.store) throw new Error(`the feed is owned by ${owner}, not Chainlink's store`);
  if (data.length !== FEED_ACCOUNT_SIZE) throw new Error(`a feed account is ${FEED_ACCOUNT_SIZE} bytes, not ${data.length}`);
  if (!TRANSMISSIONS_DISCRIMINATOR.every((b, i) => data[i] === b)) throw new Error("not a Transmissions account");
  // Borsh, packed: version u8 @8, state u8 @9, owner @10, proposed_owner @42, writer @74, description [32] @106,
  // decimals u8 @138, flagging_threshold u32 @139, latest_round_id u32 @143, granularity u8 @147, live_length u32
  // @148, live_cursor u32 @152, historical_cursor u32 @156; the transmission at 8 + 192 = 200: slot u64, timestamp u32,
  // padding u32, answer i128, padding.
  const desc = data.subarray(106, 138);
  const end = desc.indexOf(0);
  const description = new TextDecoder().decode(end < 0 ? desc : desc.subarray(0, end));
  const liveLength = u32(data, 148);
  const latestRoundId = u32(data, 143);
  if (liveLength !== 1) throw new Error(`live_length is ${liveLength}: read_feed_v2 reads single-transmission feeds only`);
  if (latestRoundId === 0) throw new Error("the feed has no round yet");
  return {
    version: data[8]!,
    description,
    decimals: data[138]!,
    liveLength,
    latestRoundId,
    slot: u64(data, 200),
    timestamp: u32(data, 208),
    answer: i128(data, 216),
  };
}

/**
 * A feed's key and side-token stem, by RH's rule (rh.ts `feedSymbol`): a USD price feed is named by its asset ("SOL /
 * USD" is SOL), an exchange rate by its base asset and XR ("LBTC-BTC Exchange Rate" is LBTCXR). Letters and digits,
 * at most 12: core's FeedSet symbol.
 */
export function feedKey(name: string): string {
  const rate = /\s+Exchange Rate$/i.test(name);
  const pair = name.replace(/\s+Exchange Rate$/i, "").trim();
  const base = (pair.includes("/") ? pair.split("/")[0]! : pair.includes("-") ? pair.slice(0, pair.lastIndexOf("-")) : pair).trim();
  const k = `${base.replace(/[^A-Za-z0-9]/g, "").toUpperCase()}${rate ? "XR" : ""}`;
  if (!/^[A-Z0-9]{1,12}$/.test(k)) throw new Error(`${show(name)} gives no stem core accepts: ${show(k)}`);
  return k;
}

/** Every check the snapshot makes of one feed against its directory entry. Returns the problems, empty when it passes. */
export function feedProblems(d: DirFeed, a: FeedAccount, nowUnix: number): string[] {
  const out: string[] = [];
  const want = d.name.replace(/\s+Exchange Rate$/i, "").replace(/\s*\/\s*/g, " / ");
  const got = a.description.replace(/\s*\/\s*/g, " / ").replace(/\s+Exchange Rate$/i, "");
  if (got.toUpperCase() !== want.toUpperCase() && got.replace(/[^A-Za-z0-9]/g, "").toUpperCase() !== want.replace(/[^A-Za-z0-9]/g, "").toUpperCase())
    out.push(`${d.name}: the account describes itself as ${show(a.description)}`);
  if (a.decimals !== d.decimals) out.push(`${d.name}: ${a.decimals} decimals on chain, ${d.decimals} in the directory`);
  if (a.version !== 2) out.push(`${d.name}: version ${a.version}, not 2`);
  // rounds come every heartbeat at most; a day of silence on any of these means something changed
  if (nowUnix - a.timestamp > Math.max(86_400, 4 * d.heartbeat)) out.push(`${d.name}: the latest round is ${nowUnix - a.timestamp} s old`);
  if (a.answer <= 0n) out.push(`${d.name}: answer ${a.answer}`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Mints: SPL Token and Token-2022, with Token-2022's extensions
// ---------------------------------------------------------------------------------------------------------------

/** The Token-2022 extension types the snapshot reads or reports (spl-token-2022 `ExtensionType`). */
export const EXTENSION = {
  TransferFeeConfig: 1,
  MintCloseAuthority: 3,
  ConfidentialTransferMint: 4,
  DefaultAccountState: 6,
  NonTransferable: 9,
  InterestBearingConfig: 10,
  PermanentDelegate: 12,
  TransferHook: 14,
  MetadataPointer: 18,
  TokenMetadata: 19,
  ScaledUiAmount: 25,
  Pausable: 26,
} as const;

export interface MintAccount {
  readonly program: "token" | "token2022";
  readonly mintAuthority: Pubkey | null;
  readonly freezeAuthority: Pubkey | null;
  readonly supply: bigint;
  readonly decimals: number;
  /** Token-2022's extension types present, in order. */
  readonly extensions: readonly number[];
  /** The in-mint TokenMetadata (Token-2022), or null. */
  readonly metadata: { readonly name: string; readonly symbol: string; readonly uri: string } | null;
}

function coption(data: Uint8Array, at: number): Pubkey | null {
  const tag = u32(data, at);
  if (tag === 0) return null;
  if (tag !== 1) throw new Error(`a COption tag of ${tag}`);
  return key(data, at + 4);
}

function borshString(data: Uint8Array, at: number): [string, number] {
  const n = u32(data, at);
  if (at + 4 + n > data.length) throw new Error("a metadata string runs past its extension");
  return [new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(at + 4, at + 4 + n)), at + 4 + n];
}

/**
 * Decodes a mint: the 82-byte base (COption mint authority, supply, decimals, initialized, COption freeze authority),
 * and for Token-2022 the account type at byte 165 and the TLV extensions after it. Throws on a malformed account.
 */
export function decodeMint(owner: Pubkey, data: Uint8Array): MintAccount {
  const program = owner === PROGRAMS.token ? "token" : owner === PROGRAMS.token2022 ? "token2022" : null;
  if (!program) throw new Error(`owned by ${owner}, not a token program`);
  if (data.length < 82) throw new Error(`a mint is at least 82 bytes, not ${data.length}`);
  if (data[45] !== 1) throw new Error("not an initialized mint");
  const base = {
    program,
    mintAuthority: coption(data, 0),
    supply: u64(data, 36),
    decimals: data[44]!,
    freezeAuthority: coption(data, 46),
  } as const;
  if (program === "token" || data.length === 82) {
    if (program === "token" && data.length !== 82) throw new Error(`an SPL Token mint is 82 bytes, not ${data.length}`);
    return { ...base, extensions: [], metadata: null };
  }
  if (data.length < 166 || data[165] !== 1) throw new Error("not a Token-2022 mint (account type)");
  const extensions: number[] = [];
  let metadata: MintAccount["metadata"] = null;
  let at = 166;
  while (at + 4 <= data.length) {
    const type = data[at]! | (data[at + 1]! << 8);
    const len = data[at + 2]! | (data[at + 3]! << 8);
    if (type === 0) break;
    if (at + 4 + len > data.length) throw new Error(`extension ${type} runs past the account`);
    extensions.push(type);
    if (type === EXTENSION.TokenMetadata) {
      // update authority (32), mint (32), name, symbol, uri (Borsh strings), additional metadata
      const [name, a1] = borshString(data, at + 4 + 64);
      const [symbol, a2] = borshString(data, a1);
      const [uri] = borshString(data, a2);
      metadata = { name, symbol, uri };
    }
    at += 4 + len;
  }
  return { ...base, extensions, metadata };
}

// ---------------------------------------------------------------------------------------------------------------
// Stock tokens
// ---------------------------------------------------------------------------------------------------------------

/** One verified stock token, as sol-stocks.ts writes it. */
export interface StockRow {
  readonly mint: Pubkey;
  /** The token's own symbol, from its in-mint metadata ("TSLAx", "TSLAon", "BA"). */
  readonly symbol: string;
  /** The underlying ticker siblings share ("TSLA"): the symbol without its issuer's suffix. */
  readonly ticker: string;
  readonly name: string;
  readonly issuer: IssuerKey;
  readonly decimals: number;
  /** The mint carries ScaledUiAmount: prices are read per raw unit, so a multiplier change never moves a market. */
  readonly scaled: boolean;
}

/** core's SetStock ticker rule: 1–12 ASCII letters, digits, `.` or `-`. */
export const TICKER = /^[A-Za-z0-9.-]{1,12}$/;

/**
 * Classifies a candidate mint: a stock token when one issuer's authority controls it (never by symbol: copycats reuse
 * every ticker), with in-mint metadata, the issuer's decimals and a ticker core accepts. Returns the row, or the reason
 * it is not one (null reason: simply not an issuer's mint, which is most candidates).
 */
export function classifyStock(mint: Pubkey, m: MintAccount): { row: StockRow } | { reason: string | null } {
  const issuer = issuerOf(m.mintAuthority, m.freezeAuthority);
  if (!issuer) return { reason: null };
  const i = STOCK_ISSUERS[issuer];
  if (m.program !== "token2022") return { reason: `${mint}: an ${i.name} authority on an SPL Token mint` };
  if (!m.metadata) return { reason: `${mint}: no in-mint metadata` };
  if (m.decimals !== i.decimals) return { reason: `${mint}: ${m.decimals} decimals, ${i.name} uses ${i.decimals}` };
  const symbol = m.metadata.symbol.trim();
  const ticker = i.suffix && symbol.endsWith(i.suffix) ? symbol.slice(0, -i.suffix.length) : symbol;
  if (!TICKER.test(symbol) || !TICKER.test(ticker)) return { reason: `${mint}: the symbol ${show(symbol)} is not a ticker core accepts` };
  if (i.suffix && !symbol.endsWith(i.suffix)) return { reason: `${mint}: ${show(symbol)} lacks ${i.name}'s ${show(i.suffix)} suffix` };
  const name = m.metadata.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  if (!name) return { reason: `${mint}: an empty name` };
  return {
    row: { mint, symbol, ticker: ticker.toUpperCase(), name, issuer, decimals: m.decimals, scaled: m.extensions.includes(EXTENSION.ScaledUiAmount) },
  };
}

/** The candidate mints in CoinGecko's `coins/list?include_platform=true`: each coin's Solana address, deduplicated. */
export function coinGeckoSolanaMints(raw: unknown, problems: string[]): Pubkey[] {
  if (!Array.isArray(raw)) {
    problems.push(`CoinGecko's list is not a list: ${show(raw)}`);
    return [];
  }
  const out = new Set<Pubkey>();
  for (const c of raw as { platforms?: Record<string, unknown> }[]) {
    const a = c?.platforms?.solana;
    if (typeof a === "string" && isPubkey(a.trim())) out.add(a.trim());
  }
  return [...out];
}
