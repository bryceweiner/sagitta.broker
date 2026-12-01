// The live tape thrown at you: every real buy, cash-out and listing from /api/feed and every win from /api/winners becomes
// a hype toast (a display-size headline over a mono subline). Never on first load, only what arrived since the last
// poll; your own moves are skipped (the send flow narrates them). The app owns the timers and storage; this file owns
// the words and the rules, as pure functions.
// EVM changes: one transaction can carry many events, so feed events key on sig:log_index; addresses compare without
// case; amounts are wei and HYPE. Only fills toast (buy, sell): a commit has moved no money yet.
import type { FeedEvent, Win } from "@sagitta/api-types";
import { heldStr, hype, short, usd } from "./format";

export type ToastState = "pending" | "ok" | "err";
export type ToastTone = "up" | "down" | "signal";

/** A toast as the app renders it, minus its id. */
export interface ToastCopy {
  readonly s: ToastState;
  readonly title: string;
  readonly body?: string;
  /** The transaction hash to link. */
  readonly sig?: string;
  /** The display-size headline of a hype toast. */
  readonly big?: string;
  readonly tone?: ToastTone;
  readonly ttl?: number;
}

export const HYPE = {
  /** One hype toast every 2.2 s, so a burst reads as a drumroll, not a wall. */
  gapMs: 2200,
  /** Keep only the newest four waiting. */
  maxQueue: 4,
  /** Trades under $5 don't toast. */
  minUsd: 5,
  /**
   * The live tape's floor where it counts HYPE (the site's tape, which needs no price): trades under 0.1 HYPE don't toast.
   * At or above minMint (0.05 HYPE), twice it, so the smallest tickets stay quiet: the $5 rule at docs/params-elysium.md's
   * reference price, rounded up, and the ticket's smallest quick amount.
   */
  minHype: 0.1,
  /** Wins stay up a little longer. */
  winTtlMs: 5200,
  /**
   * A multiplier needs a real cost basis; below this the toast leads with the HYPE instead. On the HYPE scale: under the
   * smallest real cost basis (minMint's 0.05 HYPE less the 4% fee), so every ticket a market takes shows its multiple, and
   * well above dust (a cost basis from tokens sent in): one fifth of minMint, about the Solana line's 0.005 SOL in dollars
   * at docs/params-elysium.md's reference price.
   */
  costFloorHype: 0.01,
  /** Wins at 10× and up earn the archer's word. */
  bullseyeAt: 10,
  /** Keys remembered per stream: the widest window (a wallet's 200 events) plus a stale cached copy of it. */
  maxSeen: 512,
} as const;

const sideWord = (side: 0 | 1 | undefined) => (side === 1 ? "DOWN" : "UP");
const toneOf = (side: 0 | 1 | undefined): ToastTone => (side === 1 ? "down" : "up");
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The key a feed event is seen by. */
export const eventKey = (e: Pick<FeedEvent, "sig" | "log_index">) => `${e.sig}:${e.log_index}`;
/** The key a win is seen by. */
export const winKey = (w: Pick<Win, "sig" | "log_index">) => `${w.sig}:${w.log_index}`;

export interface FeedToastContext {
  /** The connected wallet: its own moves are skipped. */
  readonly me?: string;
  /** USD value of a wei amount, or null while the price is unknown. */
  readonly usdOfWei: (wei: string) => number | null;
  /** Whether a market is a stock (its category, from the board the app has read): a stock's ticker reads plain. */
  readonly isStock?: (market: string) => boolean;
}

/** A ticker as the site writes it: a stock plainly (NVDA), as a brokerage shows it; a coin as a cashtag ($PONS). */
export const ticker = (symbol: string, stock: boolean) => (stock ? symbol : `$${symbol}`);

/** One feed event as a hype toast, or null when it should not toast. */
export function feedToast(e: FeedEvent, ctx: FeedToastContext): ToastCopy | null {
  if (same(e.actor, ctx.me)) return null;
  if (e.kind !== "buy" && e.kind !== "sell" && e.kind !== "listed") return null;
  const value = e.quote ? ctx.usdOfWei(e.quote) : null;
  if (e.kind !== "listed" && (value === null || value < HYPE.minUsd)) return null;
  const side = sideWord(e.side);
  const money = value !== null && value > 0 ? usd(value) : "";
  const who = short(e.actor);
  const tick = ticker(e.ticker, ctx.isStock?.(e.market) ?? false);
  if (e.kind === "buy") return { s: "ok", tone: toneOf(e.side), big: `Bought ${side} · ${tick}`, title: `${who} · ${money}`, sig: e.sig };
  if (e.kind === "sell") return { s: "ok", tone: toneOf(e.side), big: `Cashed out ${side} · ${tick}`, title: `${who} · ${money}`, sig: e.sig };
  return { s: "ok", tone: "signal", big: `New market · ${tick}`, title: `${who} listed it`, body: "the first commit on the empty side earns the biggest multiple", sig: e.sig };
}

/** One realized win as a hype toast, or null for your own. */
export function winToast(w: Win, ctx: { readonly me?: string }): ToastCopy | null {
  if (same(w.wallet, ctx.me)) return null;
  const m = w.ret + 1;
  const tick = ticker(w.ticker, w.category === "stock");
  const big = w.cost_hype >= HYPE.costFloorHype ? `${m >= 10 ? m.toFixed(0) : m.toFixed(1)}× on ${tick}` : `+${hype(w.gain_hype)} on ${tick}`;
  return {
    s: "ok",
    tone: toneOf(w.side),
    big,
    title: `${short(w.wallet)} ${sideWord(w.side)} · +${hype(w.gain_hype)} in ${heldStr(w.hold_s)}`,
    ...(m >= HYPE.bullseyeAt && w.cost_hype >= HYPE.costFloorHype ? { body: "Bullseye." } : {}),
    sig: w.sig,
    ttl: HYPE.winTtlMs,
  };
}

/**
 * What arrived since the last poll. The first call only remembers (nothing toasts on first load); later calls return
 * the unseen items in the order given, plus the next seen-set. Pass feed events oldest first.
 * The set stays bounded: it keeps this poll's keys and the newest of the rest, up to `max` in all. The feed only ever
 * returns its newest events, so a key that has left the window never comes back, except in a stale cached answer,
 * which the kept keys cover.
 */
export function unseen<T>(
  seen: ReadonlySet<string> | null,
  items: readonly T[],
  key: (item: T) => string,
  max: number = HYPE.maxSeen,
): { seen: Set<string>; fresh: T[] } {
  const now = new Set<string>();
  const fresh: T[] = [];
  for (const it of items) {
    const k = key(it);
    if (now.has(k)) continue;
    now.add(k);
    if (seen && !seen.has(k)) fresh.push(it);
  }
  // oldest first and this poll's keys last, so the trim drops the keys that left the window longest ago
  const older = seen ? [...seen].filter((k) => !now.has(k)) : [];
  const room = Math.max(0, max - now.size);
  return { seen: new Set([...older.slice(older.length - Math.min(room, older.length)), ...now]), fresh };
}

/** Queue a toast, keeping only the newest `max` waiting. */
export const enqueue = <T>(queue: readonly T[], item: T, max: number = HYPE.maxQueue): T[] => [...queue, item].slice(-max);
