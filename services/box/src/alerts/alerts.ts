// Alerts: every alert is logged, and goes to the private ops chat when Telegram is configured. Feed posts go to the
// public channel. Every ops alert has one shape (./format.ts): a headline opening with how urgent it is (Action needed,
// Watch, FYI, Resolved), a few plain lines, explorer links and a short detail line, and is tagged with the network, so
// mainnet and staging alerts stay apart in one chat. The same alert repeated within `dedupeMs` is held back and
// counted, and the next copy that goes out says how many were held back.
//
// error() is a page: only for what can cost users or the platform, or needs a human soon. warn() is a "Watch:" for
// what is off but recovering by itself, info() an "FYI:", and resolved() the follow-up that closes an earlier alert.

import type { Logger } from "../log";
import { scrub } from "../secret";
import { type AlertKind, type AlertLevel, type AlertText, EXPLORER_LINK, formatAlert, LEVEL_OF, oneLine, secs } from "./format";
import { AlertNames } from "./names";
import type { TelegramSender } from "./telegram";

export type { AlertKind, AlertLevel, AlertText } from "./format";

/** One alert as it went out (the tests' tap). */
export interface SentAlert {
  readonly level: AlertLevel;
  readonly kind: AlertKind;
  /** The formatted alert, without the network tag. */
  readonly text: string;
}

export interface AlertsOptions {
  log: Logger;
  telegram: TelegramSender | null;
  /** Tag in front of every ops alert, e.g. "mainnet". */
  label: string;
  /** Names for addresses and calls, and the explorer the links go to. Default: the network named by `label`, no record. */
  names?: AlertNames;
  dedupeMs?: number;
  now?: () => number;
  /** Called with every alert that goes out (after the repeat check). */
  tap?: (a: SentAlert) => void;
}

export class Alerts {
  readonly names: AlertNames;
  readonly #log: Logger;
  readonly #telegram: TelegramSender | null;
  readonly #label: string;
  readonly #dedupeMs: number;
  readonly #now: () => number;
  readonly #tap: ((a: SentAlert) => void) | null;
  readonly #seen = new Map<string, { at: number; held: number }>();

  constructor(o: AlertsOptions) {
    this.#log = o.log;
    this.#telegram = o.telegram;
    this.#label = o.label;
    this.#dedupeMs = o.dedupeMs ?? 10 * 60_000;
    this.#now = o.now ?? Date.now;
    this.#tap = o.tap ?? null;
    this.names = o.names ?? new AlertNames({ network: o.label === "mainnet" ? "mainnet" : "testnet" });
  }

  /** "FYI:": something expected happened; no action. */
  info(a: AlertText): void {
    this.send("fyi", a);
  }

  /** "Watch:": something is off but recovering by itself, or worth a look. */
  warn(a: AlertText): void {
    this.send("watch", a);
  }

  /** "Action needed:": a page. It can cost users or the platform, or needs a human soon. */
  error(a: AlertText): void {
    this.send("action", a);
  }

  /** "Resolved:": the follow-up that closes an earlier alert. */
  resolved(a: AlertText): void {
    this.send("resolved", a);
  }

  /**
   * A post for the public feed channel. Not deduplicated: the feed decides what it posts. Links stay; only
   * registered secret values are removed (see TelegramSender.send).
   */
  feed(text: string): void {
    this.#log.debug("feed post", { chars: text.length });
    this.#telegram?.send("feed", text);
  }

  send(kind: AlertKind, a: AlertText): void {
    const level = LEVEL_OF[kind];
    // URLs may carry a key: every one is scrubbed but an explorer link
    const text = scrub(formatAlert(kind, a), { keep: EXPLORER_LINK }).trim();
    const now = this.#now();
    const key = `${kind}:${text}`;
    const seen = this.#seen.get(key);
    if (seen && now - seen.at < this.#dedupeMs) {
      seen.held++;
      this.#log.debug("alert held back (repeat)", { level });
      return;
    }
    const held = seen?.held ?? 0;
    this.#seen.delete(key);
    this.#seen.set(key, { at: now, held: 0 });
    if (this.#seen.size > 1_000) {
      for (const [k, v] of this.#seen) if (now - v.at >= this.#dedupeMs) this.#seen.delete(k);
      for (const k of this.#seen.keys()) {
        if (this.#seen.size <= 900) break;
        this.#seen.delete(k);
      }
    }
    const [head, ...rest] = text.split("\n");
    const out = held > 0 ? [`${head} (and ${held} more like it in the last ${secs(this.#dedupeMs / 1000)})`, ...rest].join("\n") : text;
    this.#log[level](`alert: ${oneLine(out)}`);
    this.#tap?.({ level, kind, text: out });
    this.#telegram?.send("ops", `[${this.#label}] ${out}`);
  }
}
