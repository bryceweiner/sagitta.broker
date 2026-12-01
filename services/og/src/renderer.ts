// The box's entry point for cards: caches in front of a Bun Worker that renders, with the static fallback card
// whenever a render fails, times out or finds its queue full. The box pre-renders on state change (prerender)
// and serves from the caches (latest, render); see README.md.
//
// Anyone can ask for a fresh card (every owner address is one), so request traffic is kept away from the box's
// own cards:
// - prerender() pins each card id's newest PNG in a store of its own. Request traffic never evicts it.
// - render() shares an LRU and a queue cap with every other request.
// - The worker runs one render at a time, and the two queues take turns, so a request flood slows prerenders
//   down but cannot shut them out.
// - A render's clock starts when it starts, so a burst of prerenders waits instead of timing out. A request also
//   answers with the fallback once it has waited timeoutMs in all, so a crawler is never kept waiting longer.
import { Inflight, LruCache, stableJson } from "./cache";
import { marketPrint } from "./cards/market";

export { marketPrint, type MarketPrint } from "./cards/market";
import type { Card } from "./types";
import type { RenderReply, RenderRequest } from "./worker";

/** The static card served when rendering is not possible. `bun run fallback` regenerates it. */
export const FALLBACK_PNG = `${import.meta.dir}/../static/fallback.png`;

const MiB = 1024 * 1024;

export interface RendererOptions {
  /** Render in a Bun Worker (default), or in this thread with `renderFn`. */
  worker?: boolean;
  /** In-thread render function; the default is render.ts's renderCard. Tests inject their own. */
  renderFn?: (card: Card) => Promise<Uint8Array>;
  /**
   * A render running longer than this is stuck: it answers with the fallback card and the worker is replaced. A
   * request also falls back once it has waited this long in all. Default 4,000 ms.
   */
  timeoutMs?: number;
  /** Requests allowed to wait or run at once; past this, callers get the fallback at once. Default 32. */
  maxQueue?: number;
  /** Prerenders allowed to wait or run at once. Default 256. */
  maxPrerenderQueue?: number;
  /** Request cache caps. Defaults: 256 cards, 32 MiB. */
  maxEntries?: number;
  maxBytes?: number;
  /** Pinned store caps: the newest prerendered card per id. Defaults: 256 ids, 32 MiB (about 300 cards). */
  maxPinned?: number;
  maxPinnedBytes?: number;
  /** Path of the fallback PNG. */
  fallbackPath?: string;
}

export interface Rendered {
  png: Uint8Array;
  /** The cache key: cardKey(card). */
  key: string;
  source: "cache" | "render" | "fallback";
  /** Why the fallback was served. */
  error?: string;
}

/** Which card this is, whatever its data: "market:tslax", "wallet:0xabc…" (lowercased), "site". */
export function cardId(card: Card): string {
  switch (card.kind) {
    case "market":
      return `market:${card.data.key}`;
    case "wallet":
      return `wallet:${card.data.address.toLowerCase()}`;
    case "site":
      return card.data && Object.keys(card.data).length ? `site:${Bun.hash(stableJson(card.data)).toString(16)}` : "site";
    case "doc":
      return `doc:${Bun.hash(stableJson(card.data)).toString(16)}`;
  }
}

/**
 * The cache key: the card's id plus a hash of everything it shows. A market card is keyed on what it prints
 * (cards/market.ts marketPrint), so two cards that print the same are one picture, one render, one state tag; any other
 * card on its data.
 */
export function cardKey(card: Card): string {
  const shown = card.kind === "market" ? marketPrint(card.data) : card;
  return `${cardId(card)}#${Bun.hash(stableJson(shown)).toString(16)}`;
}

type Lane = "request" | "prerender";

interface Job {
  card: Card;
  lane: Lane;
  resolve: (png: Uint8Array) => void;
  reject: (e: Error) => void;
  /** The caller has its answer (a PNG, or an error that becomes the fallback). */
  answered: boolean;
  /** It queued behind other renders rather than starting at once. */
  waited: boolean;
  /** Requests only: timeoutMs after the request, while it waits or runs. */
  deadline?: ReturnType<typeof setTimeout>;
  /** timeoutMs after the render started: past it, the render is stuck. */
  stuck?: ReturnType<typeof setTimeout>;
  /** The worker message id, once sent. */
  id?: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const toError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

export class OgRenderer {
  /** Cards rendered for requests, by cardKey. */
  private readonly cache: LruCache<Uint8Array>;
  /** cardId → its newest prerendered card. Only prerender() writes here. */
  private readonly pinned: LruCache<{ key: string; png: Uint8Array }>;
  private readonly inflight = new Inflight<Uint8Array>();
  /** cardId → the key of its most recent render, so a request can be served without rebuilding its data. */
  private readonly latestKey = new Map<string, string>();
  private readonly queues: Record<Lane, Job[]> = { request: [], prerender: [] };
  /** The one render in progress. */
  private running: Job | null = null;
  /** The queue that goes first next time both have work. */
  private turn: Lane = "prerender";
  private readonly opts: Required<Omit<RendererOptions, "renderFn">> & Pick<RendererOptions, "renderFn">;
  private worker: Worker | null = null;
  private seq = 0;
  private fallbackPng: Uint8Array | null = null;
  private readonly counters = { hits: 0, renders: 0, fallbacks: 0, timeouts: 0, workerRestarts: 0 };

  constructor(opts: RendererOptions = {}) {
    this.opts = {
      worker: opts.worker ?? true,
      renderFn: opts.renderFn,
      timeoutMs: opts.timeoutMs ?? 4000,
      maxQueue: opts.maxQueue ?? 32,
      maxPrerenderQueue: opts.maxPrerenderQueue ?? 256,
      maxEntries: opts.maxEntries ?? 256,
      maxBytes: opts.maxBytes ?? 32 * MiB,
      maxPinned: opts.maxPinned ?? 256,
      maxPinnedBytes: opts.maxPinnedBytes ?? 32 * MiB,
      fallbackPath: opts.fallbackPath ?? FALLBACK_PNG,
    };
    this.cache = new LruCache<Uint8Array>({ maxEntries: this.opts.maxEntries, maxBytes: this.opts.maxBytes, sizeOf: (b) => b.byteLength });
    this.pinned = new LruCache<{ key: string; png: Uint8Array }>({
      maxEntries: this.opts.maxPinned,
      maxBytes: this.opts.maxPinnedBytes,
      sizeOf: (p) => p.png.byteLength,
    });
  }

  /** The card's PNG for a request: pinned or cached, else rendered (once, however many ask at once), else the fallback. */
  render(card: Card): Promise<Rendered> {
    return this.serve(card, "request");
  }

  /**
   * Renders ahead of any request and pins the result as its card id's newest: call it when a market's state
   * changes. Same result as render().
   */
  prerender(card: Card): Promise<Rendered> {
    return this.serve(card, "prerender");
  }

  /** Whether a request for this card is a cache hit (pinned or held), without touching the cache's order. */
  has(card: Card): boolean {
    const key = cardKey(card);
    return this.pinned.peek(cardId(card))?.key === key || this.cache.peek(key) !== undefined;
  }

  /** The most recent PNG rendered for a card id (cardId) that is still held, if any. */
  latest(id: string): Uint8Array | null {
    const key = this.latestKey.get(id);
    const pin = this.pinned.peek(id);
    if (key && pin?.key !== key) {
      const newer = this.cache.peek(key);
      if (newer) return newer;
    }
    return pin?.png ?? null;
  }

  /** The static fallback card. */
  async fallback(): Promise<Uint8Array> {
    this.fallbackPng ??= new Uint8Array(await Bun.file(this.opts.fallbackPath).arrayBuffer());
    return this.fallbackPng;
  }

  stats() {
    return {
      ...this.counters,
      entries: this.cache.size + this.pinned.size,
      bytes: this.cache.bytes + this.pinned.bytes,
      pinned: this.pinned.size,
      queued: this.queues.request.length + this.queues.prerender.length + (this.running ? 1 : 0),
      workerAlive: this.worker !== null,
    };
  }

  /** Stops the worker. Renders running or waiting get the fallback. */
  close(): void {
    this.stopWorker(false);
    const jobs = [this.running, ...this.queues.prerender.splice(0), ...this.queues.request.splice(0)];
    this.running = null;
    const why = new Error("renderer closed");
    for (const job of jobs) {
      if (!job) continue;
      clearTimeout(job.stuck);
      this.answer(job, why);
    }
  }

  private async serve(card: Card, lane: Lane): Promise<Rendered> {
    const id = cardId(card);
    const key = cardKey(card);
    const pin = this.pinned.get(id);
    const hit = pin?.key === key ? pin.png : this.cache.get(key);
    if (hit) {
      this.counters.hits++;
      if (lane === "prerender") this.pin(id, key, hit);
      this.remember(id, key);
      return { png: hit, key, source: "cache" };
    }
    try {
      // Shared per queue: a prerender never inherits a queued request's timeout or a full request queue.
      const png = await this.inflight.run(`${lane} ${key}`, () => this.enqueue(card, lane));
      if (lane === "prerender") this.pin(id, key, png);
      else this.cache.set(key, png);
      this.remember(id, key);
      return { png, key, source: "render" };
    } catch (e) {
      this.counters.fallbacks++;
      return { png: await this.fallback(), key, source: "fallback", error: message(e) };
    }
  }

  private pin(id: string, key: string, png: Uint8Array): void {
    this.pinned.set(id, { key, png });
    this.cache.delete(key);
  }

  private remember(id: string, key: string): void {
    this.latestKey.delete(id);
    this.latestKey.set(id, key);
    // Bounded like the cache: ids whose cards were long evicted go first.
    const cap = this.opts.maxEntries * 4;
    for (const k of this.latestKey.keys()) {
      if (this.latestKey.size <= cap) break;
      this.latestKey.delete(k);
    }
  }

  private enqueue(card: Card, lane: Lane): Promise<Uint8Array> {
    const cap = lane === "request" ? this.opts.maxQueue : this.opts.maxPrerenderQueue;
    const used = this.queues[lane].length + (this.running?.lane === lane ? 1 : 0);
    if (used >= cap) return Promise.reject(new Error(`render queue full (${cap} ${lane}s)`));
    const waited = this.running !== null || this.queues.request.length + this.queues.prerender.length > 0;
    return new Promise<Uint8Array>((resolve, reject) => {
      const job: Job = { card, lane, resolve, reject, answered: false, waited };
      if (lane === "request") job.deadline = setTimeout(() => this.late(job), this.opts.timeoutMs);
      this.queues[lane].push(job);
      this.pump();
    });
  }

  /** Starts the next render if none is running, the queues taking turns. */
  private pump(): void {
    if (this.running) return;
    const other: Lane = this.turn === "prerender" ? "request" : "prerender";
    const lane = this.queues[this.turn].length ? this.turn : this.queues[other].length ? other : null;
    if (!lane) return;
    const job = this.queues[lane].shift()!;
    this.turn = lane === "prerender" ? "request" : "prerender";
    this.running = job;
    if (this.opts.worker) {
      job.id = ++this.seq;
      try {
        this.spawn().postMessage({ id: job.id, card: job.card } satisfies RenderRequest);
      } catch (e) {
        queueMicrotask(() => this.settle(job, toError(e)));
        return;
      }
      this.startClock(job);
      return;
    }
    const fn = this.opts.renderFn ?? (async (c: Card) => (await import("./render")).renderCard(c));
    // The render runs in a later task than this pump(), which may sit in the middle of a burst of enqueues. Its clock
    // starts in the render's own task, right before the call: started here, a stall between the two (a 1-vCPU host
    // descheduling the process) counted against the render, and a 15 ms render timed out behind it.
    void Promise.resolve().then(async () => {
      if (this.running !== job) return; // closed before it started
      this.startClock(job);
      let result: Uint8Array | Error;
      try {
        result = await fn(job.card);
      } catch (e) {
        result = toError(e);
      }
      this.settle(job, result);
    });
  }

  /** A render's own clock: past timeoutMs from its start, it is stuck. */
  private startClock(job: Job): void {
    job.stuck = setTimeout(() => this.stuck(job), this.opts.timeoutMs);
  }

  /** The render finished or failed: answer its caller and start the next. */
  private settle(job: Job, result: Uint8Array | Error): void {
    if (this.running !== job) return; // it was given up on already
    this.running = null;
    clearTimeout(job.stuck);
    if (!(result instanceof Error)) this.counters.renders++;
    this.answer(job, result);
    this.pump();
  }

  private answer(job: Job, result: Uint8Array | Error): void {
    if (job.answered) return;
    job.answered = true;
    clearTimeout(job.deadline);
    if (result instanceof Error) job.reject(result);
    else job.resolve(result);
  }

  private timedOut(job: Job): void {
    if (job.answered) return;
    this.counters.timeouts++;
    this.answer(job, new Error(`render timed out after ${this.opts.timeoutMs} ms`));
  }

  /**
   * A request has waited timeoutMs in all, and falls back. If it started at once, its render has run that long
   * and is stuck. If it queued first, its render runs on under its own clock.
   */
  private late(job: Job): void {
    if (this.running === job && !job.waited) return this.stuck(job);
    const q = this.queues[job.lane];
    const i = q.indexOf(job);
    if (i >= 0) q.splice(i, 1);
    this.timedOut(job);
  }

  /** A render ran timeoutMs. It cannot be interrupted, so the worker is replaced; queued renders go to the new one. */
  private stuck(job: Job): void {
    if (this.running !== job) return;
    this.running = null;
    clearTimeout(job.stuck);
    this.timedOut(job);
    if (this.opts.worker) this.stopWorker(true);
    this.pump();
  }

  private spawn(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL("./worker.ts", import.meta.url).href);
    w.onmessage = (e: MessageEvent<RenderReply>) => this.reply(w, e.data);
    w.onerror = (e: ErrorEvent) => this.workerFailed(w, new Error(`render worker failed: ${e.message}`));
    w.addEventListener("close", () => this.workerFailed(w, new Error("render worker exited")));
    this.worker = w;
    return w;
  }

  private reply(w: Worker, r: RenderReply): void {
    const job = this.running;
    if (w !== this.worker || !job || job.id !== r.id) return;
    this.settle(job, "png" in r ? r.png : new Error(r.error));
  }

  private workerFailed(w: Worker, why: Error): void {
    if (w !== this.worker) return; // one already replaced
    this.stopWorker(true);
    if (this.running) this.settle(this.running, why);
  }

  private stopWorker(count: boolean): void {
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    if (count) this.counters.workerRestarts++;
    w.terminate();
  }
}
