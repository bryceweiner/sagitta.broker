// Telegram through one bot (@SagittaBrokerBot): ops alerts to the private SagittaOps channel and the public feed
// to @sagittabroker. A bot may send at most 20 messages a minute to one chat (Telegram's bot FAQ), so each chat has
// its own queue: messages that arrive close together are joined into one, sends stay at or below 18 in any
// sliding minute, and a 429 pauses that chat for the retry_after Telegram gives.
//
// The bot token is part of every API URL, so no URL, request or raw error is ever logged; chats are logged by
// name ("ops", "feed"), never by id. Ops messages are scrubbed of secrets and of every URL but an explorer link (a tx,
// block or address on Blockscout). Feed posts are public and carry links (cards, markets), so they lose only registered
// secret values.

import type { TelegramConfig } from "../config";
import { errorMessage, type Logger } from "../log";
import { redact, scrub } from "../secret";
import { EXPLORER_LINK } from "./format";

export type Chat = "ops" | "feed";

export interface TelegramOptions {
  log: Logger;
  userAgent: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  /** Sends per chat in any sliding window. Default 18 (Telegram allows 20 a minute). */
  maxPerWindow?: number;
  windowMs?: number;
  /** After the first message of a burst, wait this long so the burst goes out as one. Default 1.5 s. */
  gatherMs?: number;
  maxQueue?: number;
  /** Characters per message; Telegram allows 4096. */
  maxChars?: number;
  /** Transient failures (network, 5xx) before a batch is dropped. */
  maxAttempts?: number;
  timeoutMs?: number;
}

interface ChatState {
  name: Chat;
  id: string;
  queue: string[];
  sent: number[];
  pausedUntil: number;
  timer: ReturnType<typeof setTimeout> | null;
  sending: boolean;
  dropped: number;
  failures: number;
}

type TelegramReply = { ok?: boolean; description?: string; parameters?: { retry_after?: number } } | null;

export class TelegramSender {
  readonly #url: string;
  readonly #chats = new Map<Chat, ChatState>();
  readonly #log: Logger;
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly #now: () => number;
  readonly #headers: Record<string, string>;
  readonly #max: number;
  readonly #windowMs: number;
  readonly #gatherMs: number;
  readonly #maxQueue: number;
  readonly #maxChars: number;
  readonly #maxAttempts: number;
  readonly #timeoutMs: number;
  #stopped = false;

  constructor(cfg: TelegramConfig, o: TelegramOptions) {
    this.#url = `${cfg.apiBase}/bot${cfg.token.reveal()}/sendMessage`;
    const add = (name: Chat, id: string | null) => {
      if (id) this.#chats.set(name, { name, id, queue: [], sent: [], pausedUntil: 0, timer: null, sending: false, dropped: 0, failures: 0 });
    };
    add("ops", cfg.chats.ops);
    add("feed", cfg.chats.feed);
    this.#log = o.log;
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.#now = o.now ?? Date.now;
    this.#headers = { "content-type": "application/json", "user-agent": o.userAgent };
    this.#max = o.maxPerWindow ?? 18;
    this.#windowMs = o.windowMs ?? 60_000;
    this.#gatherMs = o.gatherMs ?? 1_500;
    this.#maxQueue = o.maxQueue ?? 500;
    this.#maxChars = Math.min(4096, o.maxChars ?? 4000);
    this.#maxAttempts = o.maxAttempts ?? 5;
    this.#timeoutMs = o.timeoutMs ?? 10_000;
  }

  has(chat: Chat): boolean {
    return this.#chats.has(chat);
  }

  /** Queues a message. Never throws and never waits; false when that chat is not configured. */
  send(chat: Chat, text: string): boolean {
    const c = this.#chats.get(chat);
    if (!c || this.#stopped) return false;
    const t = (chat === "feed" ? redact(text) : scrub(text, { keep: EXPLORER_LINK })).trim();
    if (!t) return true;
    c.queue.push(t.length > this.#maxChars ? `${t.slice(0, this.#maxChars - 1)}…` : t);
    while (c.queue.length > this.#maxQueue) {
      c.queue.shift();
      c.dropped++;
    }
    this.#schedule(c, Math.max(this.#gatherMs, this.#waitMs(c, this.#now())));
    return true;
  }

  /** Messages queued or being sent. */
  pending(): number {
    let n = 0;
    for (const c of this.#chats.values()) n += c.queue.length + (c.sending ? 1 : 0);
    return n;
  }

  /** Sends what is queued, within the rate limits, until done or `timeoutMs` passes (shutdown). */
  async flush(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending() > 0 && Date.now() < deadline) {
      for (const c of this.#chats.values()) {
        if (c.queue.length > 0 && !c.sending && this.#waitMs(c, this.#now()) === 0) {
          if (c.timer) clearTimeout(c.timer);
          c.timer = null;
          await this.#pump(c);
        }
      }
      await Bun.sleep(25);
    }
  }

  stop(): void {
    this.#stopped = true;
    for (const c of this.#chats.values()) {
      if (c.timer) clearTimeout(c.timer);
      c.timer = null;
    }
  }

  #waitMs(c: ChatState, now: number): number {
    while (c.sent.length > 0 && c.sent[0]! <= now - this.#windowMs) c.sent.shift();
    let wait = 0;
    if (c.sent.length >= this.#max) wait = c.sent[0]! + this.#windowMs - now;
    if (c.pausedUntil > now) wait = Math.max(wait, c.pausedUntil - now);
    return Math.max(0, wait);
  }

  #schedule(c: ChatState, delayMs: number) {
    if (this.#stopped || c.timer || c.sending || c.queue.length === 0) return;
    c.timer = setTimeout(() => {
      c.timer = null;
      void this.#pump(c);
    }, Math.max(0, delayMs));
  }

  async #pump(c: ChatState): Promise<void> {
    if (c.sending || c.queue.length === 0) return;
    const now = this.#now();
    const wait = this.#waitMs(c, now);
    if (wait > 0) return this.#schedule(c, wait);

    const prefix = c.dropped > 0 ? `(${c.dropped} older messages dropped)\n\n` : "";
    const batch: string[] = [c.queue.shift()!];
    let length = prefix.length + batch[0]!.length;
    while (c.queue.length > 0 && length + 2 + c.queue[0]!.length <= this.#maxChars) {
      const next = c.queue.shift()!;
      length += 2 + next.length;
      batch.push(next);
    }
    const text = `${prefix}${batch.join("\n\n")}`.slice(0, 4096);

    c.sending = true;
    c.sent.push(now);
    let outcome: "ok" | "retry" | "throttled" | "refused";
    try {
      const res = await this.#fetch(this.#url, {
        method: "POST",
        headers: this.#headers,
        body: JSON.stringify({ chat_id: c.id, text, link_preview_options: { is_disabled: true } }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      const reply = (await res.json().catch(() => null)) as TelegramReply;
      if (res.ok && reply?.ok) outcome = "ok";
      else if (res.status === 429) {
        const secs = Number(reply?.parameters?.retry_after ?? 5);
        c.pausedUntil = this.#now() + Math.min(300, Math.max(1, Number.isFinite(secs) ? secs : 5)) * 1000;
        outcome = "throttled";
      } else if (res.status >= 500) outcome = "retry";
      else {
        outcome = "refused";
        this.#log.warn("telegram refused a message", { chat: c.name, status: res.status, reason: scrub(String(reply?.description ?? "")).slice(0, 120) });
      }
    } catch (err) {
      outcome = "retry";
      this.#log.debug("telegram send failed", { chat: c.name, err: errorMessage(err) });
    }
    c.sending = false;

    if (outcome === "ok") {
      c.dropped = 0;
      c.failures = 0;
    } else if (outcome === "throttled") {
      c.queue.unshift(...batch);
    } else if (outcome === "retry") {
      if (++c.failures >= this.#maxAttempts) {
        this.#log.warn("telegram: giving up on messages", { chat: c.name, messages: batch.length, attempts: c.failures });
        c.failures = 0;
      } else {
        c.queue.unshift(...batch);
        return this.#schedule(c, Math.min(60_000, 1_000 * 2 ** (c.failures - 1)));
      }
    }
    this.#schedule(c, 0);
  }
}
