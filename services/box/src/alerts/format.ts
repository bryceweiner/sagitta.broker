// The one shape of every ops alert, built for a phone: a headline that opens with how urgent it is, then a line or
// three in plain words (what happened, what it means for users, what to do), then explorer links and one short line of
// raw detail for debugging. Every alert the box sends is built here, so they all read the same way.
//
//   Action needed: …  a page (error): it can cost users or the platform, or it needs a human soon
//   Watch: …          a warning: something is off but recovering by itself, or worth a look
//   FYI: …            information: expected, no action
//   Resolved: …       the follow-up that closes an earlier alert
//
// The helpers below put numbers, times and errors into words. Internal names (a lane, a chore, an error class) stay
// out of the plain lines; the raw error goes in the detail line, which is cut short.

import { MAINNET } from "@sagitta/config";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { TESTNET } from "@sagitta/config/testnet";
import { formatEther } from "viem";

export type AlertLevel = "info" | "warn" | "error";
export type AlertKind = "action" | "watch" | "fyi" | "resolved";

/** The headline's opening words, by kind. */
export const OPENER: Record<AlertKind, string> = { action: "Action needed:", watch: "Watch:", fyi: "FYI:", resolved: "Resolved:" };
/** The log and Telegram level of each kind. */
export const LEVEL_OF: Record<AlertKind, AlertLevel> = { action: "error", watch: "warn", fyi: "info", resolved: "info" };
/** The kind an info, warn or error alert takes. */
export const KIND_OF: Record<AlertLevel, AlertKind> = { info: "fyi", warn: "watch", error: "action" };

/** One alert, before it is laid out. Every line but the headline is optional; empty ones are left out. */
export interface AlertText {
  /** The plain headline, without its opener ("the price for 11:42:47 UTC is late"). */
  readonly headline: string;
  /** What happened, in plain words. */
  readonly what?: string | null | undefined;
  /** What it means for users: does a ticket, pot or fee change, is money at risk. */
  readonly users?: string | null | undefined;
  /** What to do, or "No action needed." */
  readonly todo?: string | null | undefined;
  /** Explorer links and short facts, one per line ("tx https://…"). */
  readonly links?: readonly (string | null | undefined | false)[] | undefined;
  /** The raw error or the internal detail, for debugging: one short trailing line. */
  readonly detail?: string | null | undefined;
}

/** The detail line is cut to this many characters. */
export const DETAIL_MAX = 220;
/** A plain line is cut to this many characters: a safety net only, since a line that tells what to do must arrive whole. */
export const LINE_MAX = 1_500;

/**
 * A line as a sentence: a full stop added, unless it ends in one already, or in something to copy (an address, a hash,
 * an operation id, a path or a command's last argument), where a full stop would be copied with it.
 */
const sentence = (s: string) => {
  const t = s.trim();
  if (!t || /[.!?…)]$/.test(t)) return t;
  if (/0x[0-9a-fA-F]{8,}$/.test(t) || /(?:^|\s)(?:--?[\w-]+|\S*\/\S+)$/.test(t)) return t;
  return `${t}.`;
};
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const capital = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The alert as the ops chat shows it, without the network tag: the headline, the plain lines, the links, the detail. */
export function formatAlert(kind: AlertKind, a: AlertText): string {
  const lines = [`${OPENER[kind]} ${cut(a.headline.trim().replace(/\.$/, ""), 200)}`];
  for (const l of [a.what, a.users, a.todo]) if (l && l.trim()) lines.push(cut(capital(sentence(l)), LINE_MAX));
  for (const l of a.links ?? []) if (l && l.trim()) lines.push(l.trim());
  if (a.detail && a.detail.trim()) lines.push(`Detail: ${cut(a.detail.trim().replace(/\s+/g, " "), DETAIL_MAX)}`);
  return lines.join("\n");
}

/** The alert on one line, for the log. */
export const oneLine = (text: string) => text.split("\n").join(" | ");

// ───────────────────────────── numbers, times, money ─────────────────────────────

/** A duration in seconds as words: "9 s", "4 min", "2 h", "72 h" (the timelock's delay reads as it is known), "6 days". */
export function secs(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 120) return `${s} s`;
  if (s < 2 * 3600) return `${Math.round(s / 60)} min`;
  if (s <= 4 * 86_400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
}

/** A unix second as the clock time it names, in UTC: "11:42:47 UTC". */
export function clock(unixS: number): string {
  return `${new Date(unixS * 1000).toISOString().slice(11, 19)} UTC`;
}

/** A unix millisecond as a date and time in UTC: "2026-11-09 11:42 UTC". */
export function when(unixMs: number): string {
  const iso = new Date(unixMs).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Wei as HYPE, the coin of this line's chain (Elysium), trimmed: "0.0123 HYPE". */
export function eth(wei: bigint): string {
  const s = formatEther(wei);
  const [i, f = ""] = s.split(".");
  if (!f) return `${i} HYPE`;
  // four significant decimals past the leading zeros are enough on a phone
  const lead = f.match(/^0*/)![0].length;
  const kept = f.slice(0, Math.min(f.length, lead + 4)).replace(/0+$/, "");
  return kept ? `${i}.${kept} HYPE` : `${i} HYPE`;
}

/** n thing(s): "1 ticket", "3 tickets". */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ───────────────────────────── errors in words ─────────────────────────────

/**
 * What a raw error means, in words a reader on a phone understands. The raw text still goes in the detail line; this
 * is the plain line's half-sentence ("our RPC providers were rate-limiting us").
 */
export function plainError(raw: string | null | undefined): string {
  const e = String(raw ?? "");
  if (!e) return "an unknown error";
  if (/not over yet/i.test(e)) return "the chain had not moved past that second yet";
  if (/\bbusy\b|no capacity|rate.?limit|too many requests|HTTP 429|\b429\b|quota/i.test(e)) return "our RPC providers turned the request away (they were rate-limiting us)";
  if (/timeout|timed? ?out|no answer within/i.test(e)) return "our RPC providers did not answer in time";
  if (/missing trie node|historical state|pruned|archive|header not found|block not found|unknown block|not served yet|more than \d+ blocks back/i.test(e))
    return "our RPC providers no longer keep that block's data";
  if (/HTTP 5\d\d|internal error|bad-response|transport|ECONNREFUSED|ECONNRESET|fetch failed/i.test(e)) return "our RPC providers answered with errors";
  if (/every upstream failed|UpstreamsFailed/i.test(e)) return "none of our RPC providers could answer";
  if (/insufficient funds/i.test(e)) return "the keeper's account cannot pay for the gas";
  if (/nonce/i.test(e)) return "the transaction's nonce clashed with another one";
  if (/underpriced|max fee per gas less than|base fee/i.test(e)) return "the network's gas price was above what the keeper may pay";
  if (/HashMismatch|NotChild|NotLastOfSecond|BadAccount|stateRoot/i.test(e)) return "the chain reorganised the blocks the proof was built on";
  if (/TooLate/i.test(e)) return "the proof window had closed";
  if (/revert/i.test(e)) return "the contract refused the call (it would revert)";
  return "an unexpected error";
}

// ───────────────────────────── explorer links ─────────────────────────────

/**
 * The explorers the box links to, by chain and network: Elysium's (every production box's) and Robinhood Chain's (its
 * tests).
 */
export const EXPLORERS = {
  elysium: { mainnet: ELYSIUM.explorer, testnet: ELYSIUM_TESTNET.explorer },
  robinhood: { mainnet: MAINNET.explorer, testnet: TESTNET.explorer },
} as const;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * An explorer link the ops chat may keep: one of the explorers above, a tx, block or address path, and nothing else (no
 * query, no fragment). Every other URL in an ops alert is scrubbed, since a URL may carry a key.
 */
export const EXPLORER_LINK = new RegExp(`^(?:${Object.values(EXPLORERS).flatMap((n) => Object.values(n)).map(escape).join("|")})/(?:tx|block|address)/(?:0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{64}|[0-9]{1,12})$`);

/** Links into one network's explorer (Elysium's unless the box runs on Robinhood Chain for its tests). */
export class Explorer {
  readonly base: string;
  constructor(network: "mainnet" | "testnet", chain: "elysium" | "robinhood" = "elysium") {
    this.base = EXPLORERS[chain][network];
  }
  tx(hash: string | null | undefined): string | null {
    return hash && /^0x[0-9a-fA-F]{64}$/.test(hash) ? `${this.base}/tx/${hash}` : null;
  }
  block(n: number | null | undefined): string | null {
    return n !== null && n !== undefined && Number.isSafeInteger(n) && n >= 0 ? `${this.base}/block/${n}` : null;
  }
  address(a: string | null | undefined): string | null {
    return a && /^0x[0-9a-fA-F]{40}$/.test(a) ? `${this.base}/address/${a}` : null;
  }
}
