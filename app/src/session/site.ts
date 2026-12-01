// The page's site session (owner, 2026-11-07).
//
// The API gives sagitta.broker's own pages a large budget only for calls that carry a site token (X-Sagitta-Site). The
// page gets one by passing Cloudflare Turnstile's invisible check and posting its token to /api/session; the token is
// good for about 30 minutes from the address that asked. This class:
// - asks for the first token when the page starts, and lets every poll wait for it (at most `waitMs`, 8 s by default);
// - sends it on every API call through `fetch` (the data client; never a chain read, which goes to the public endpoints
//   with nothing of ours), and keeps it in memory, with this tab's storage (`tabStorage`, sessionStorage) as the cache
//   across its reloads;
// - gives each tab its own token, since the site's budget is counted per token: a new tab may start at once with a token
//   another tab holds (the shared `storage`, localStorage, or an answer over `share`, a BroadcastChannel), while it gets
//   its own in the background, and uses its own from then on. A tab with a token of its own never takes another's. Each
//   token carries when it was made, so a token refused at once is a failure in every tab that used it, never a reason
//   to ask again at once;
// - starts loading Turnstile's script at once (`warm`), even with a token in hand, so the next refresh runs at once;
// - asks for a new one a few minutes before it ends, and at once when an answer says `X-Sagitta-Site: refresh` (it
//   expired, or the page's address changed). A hint within a minute of getting a token is a failure, not a reason to
//   ask again at once: a network whose calls leave by several addresses would otherwise loop. Such failures back off,
//   and from the second in a row the page shows the notice;
// - when Turnstile cannot run (a content blocker, a network that drops it) or the API will not give a token, the page
//   carries on without one, on the budget for callers without a key: polls wait out 429s (lib/backoff.ts), a small
//   notice says why (`reason`), and it tries again later. It is never an error.
// Everything outside the browser (Turnstile, fetch, storage, timers, the clock) is passed in, so the tests drive it.

import { ApiError, createClient, type Fetch, SESSIONS_OFF, SITE_HEADER, SITE_REFRESH } from "@sagitta/api-types";

export type SiteStatus = "idle" | "pending" | "ready" | "off";

/**
 * Why the page has no site token: Turnstile did not run in this browser (check), the API issues no sessions (server), a
 * passing failure (temporary: the network, a busy server, a 429), or something else (unknown).
 */
export type SiteOffReason = "check" | "server" | "temporary" | "unknown";

/** The status and, while off, why: one object per change, so React can compare snapshots. */
export type SiteState = { readonly status: SiteStatus; readonly reason: SiteOffReason | null };

/** The parts of localStorage this uses. */
export type SiteStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** A token as the tabs share it: when it ends and when it was made, on the browser's clock. */
export type SharedToken = { readonly token: string; readonly expiresAt: number; readonly mintedAt?: number };

/** What the site's tabs tell each other: a token one of them holds, or a new tab asking for one. */
export type SiteMessage = { readonly type: "token"; readonly held: SharedToken } | { readonly type: "ask" };

/** The other tabs of the site. Messages come from the same origin, but are checked like anything else read in. */
export interface SiteShare {
  post(m: SiteMessage): void;
  /** Calls `fn` with each message another tab sends; returns the stop. */
  listen(fn: (m: unknown) => void): () => void;
}

/** Where a token is cached, by API. */
export const siteKey = (api: string) => `sagitta:site:${api}`;

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SiteSessionOptions {
  /** The API's base URL. */
  api: string;
  /** A fresh Turnstile token (each works once); rejects when Turnstile cannot run. */
  turnstile: () => Promise<string>;
  /** Default: globalThis.fetch, looked up at call time. */
  fetch?: FetchFn;
  /** The site's shared cache (localStorage): the newest token any tab got, for a new tab to start with. */
  storage?: SiteStorage | null;
  /** This tab's own cache (sessionStorage): its own token, kept across its reloads. Default: none. */
  tabStorage?: SiteStorage | null;
  /** The site's other tabs; none by default. */
  share?: SiteShare | null;
  /** Starts loading what a token needs (Turnstile's script), whether or not one is needed now. */
  warm?: () => void;
  now?: () => number;
  /** Runs `fn` after `ms`; returns a cancel. Default setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** How long the first calls wait for the first token. Default 8 s. */
  waitMs?: number;
}

/** Ask for a new token this long before the old one ends. */
export const REFRESH_BEFORE_MS = 5 * 60_000;
/** A cached or held token with less than this left is not used. */
const MIN_LEFT_MS = 30_000;
/** After a failure, try again after this long, doubling up to MAX_RETRY_MS (or the answer's Retry-After, if longer). */
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 15 * 60_000;
/** A refresh hint this soon after a token was made means the API refused it at once: a failure, backed off. */
export const QUICK_REFUSAL_MS = 60_000;
/** From this many such refusals in a row, the page says it is running without a token. */
const QUICK_REFUSALS_OFF = 2;

class TurnstileFailed extends Error {}

/** Why a session request failed, for the notice. */
function reasonOf(err: unknown): SiteOffReason {
  if (err instanceof TurnstileFailed) return "check";
  if (!(err instanceof ApiError)) return "unknown";
  if (err.status === 503 && (err.body as { error?: unknown } | undefined)?.error === SESSIONS_OFF) return "server";
  if (err.kind === "network" || err.status === 429 || err.status >= 500) return "temporary";
  return "unknown";
}

type Held = { token: string; expiresAt: number; mintedAt?: number };

/** A message's token, when it is one: a string token and finite times. */
function sharedToken(m: unknown): Held | null {
  if (!m || typeof m !== "object" || (m as { type?: unknown }).type !== "token") return null;
  const h = (m as { held?: unknown }).held as Partial<Held> | null | undefined;
  if (!h || typeof h.token !== "string" || !h.token || typeof h.expiresAt !== "number" || !Number.isFinite(h.expiresAt)) return null;
  return { token: h.token, expiresAt: h.expiresAt, ...(typeof h.mintedAt === "number" && Number.isFinite(h.mintedAt) ? { mintedAt: h.mintedAt } : {}) };
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export class SiteSession {
  readonly #o: SiteSessionOptions;
  readonly #now: () => number;
  readonly #schedule: (fn: () => void, ms: number) => () => void;
  readonly #key: string;
  readonly #listeners = new Set<() => void>();
  #state: SiteState = { status: "idle", reason: null };
  #held: Held | null = null;
  /** When the held token was made, on this clock; a cached token's is unknown, so taken as long ago. */
  #mintedAt = Number.NEGATIVE_INFINITY;
  /** Fresh tokens refused at once, in a row. */
  #quick = 0;
  #first: Promise<void> | null = null;
  #inflight: Promise<void> | null = null;
  #cancel: (() => void) | null = null;
  #retryMs = FIRST_RETRY_MS;
  /** The held token is this tab's own (it made it), not one borrowed from another tab to start with. */
  #own = false;
  /** Resolves the first wait when another tab's token arrives first. */
  #arrived: (() => void) | null = null;

  constructor(o: SiteSessionOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#schedule = o.schedule ?? defaultSchedule;
    this.#key = siteKey(o.api);
  }

  get status(): SiteStatus {
    return this.#state.status;
  }

  /** Why the page is off, while it is; null otherwise. */
  get reason(): SiteOffReason | null {
    return this.#state.reason;
  }

  /** The status with its reason, a new object on each change. */
  get state(): SiteState {
    return this.#state;
  }

  /** For React's useSyncExternalStore: called whenever `state` changes. */
  subscribe = (fn: () => void): (() => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };

  /**
   * Starts the session: this tab's cached token when still good; else another tab's to start with while it gets its own;
   * else a new one. Idempotent.
   */
  start(): void {
    if (this.#state.status !== "idle") return;
    try {
      this.#o.warm?.();
    } catch {
      // the script loads with the first run instead
    }
    try {
      this.#o.share?.listen((m) => this.#hear(m));
    } catch {
      // no other tabs to hear from
    }
    const mine = this.#read(this.#o.tabStorage);
    if (mine) {
      this.#mintedAt = mine.mintedAt ?? Number.NEGATIVE_INFINITY;
      this.#take(mine, true);
      this.#first = Promise.resolve();
      return;
    }
    const theirs = this.#read(this.#o.storage);
    if (theirs) {
      this.#borrow(theirs);
      this.#first = Promise.resolve();
      return;
    }
    this.#set("pending", null);
    let stopWaiting = () => {};
    const wait = new Promise<void>((resolve) => (stopWaiting = this.#schedule(resolve, this.#o.waitMs ?? 8_000)));
    const arrived = new Promise<void>((resolve) => (this.#arrived = resolve));
    this.#post({ type: "ask" });
    const first = this.refresh();
    const done = () => {
      stopWaiting();
      this.#arrived = null;
    };
    void first.then(done);
    void arrived.then(done);
    this.#first = Promise.race([first, wait, arrived]);
  }

  /** Resolves once the first token is in, or has failed, or after `waitMs`; at once when the session never started. */
  ready(): Promise<void> {
    return this.#first ?? Promise.resolve();
  }

  /** The token to send now, or null. A token that has run out is dropped, and a new one asked for. */
  token(): string | null {
    const h = this.#held;
    if (!h) return null;
    if (h.expiresAt - this.#now() > 0) return h.token;
    this.#drop();
    void this.refresh();
    return null;
  }

  /** The header to send with an API call: the site token, or nothing. */
  headers(): Record<string, string> {
    const t = this.token();
    return t ? { [SITE_HEADER]: t } : {};
  }

  /** Asks for a new token now; one request at a time, shared by every caller. */
  refresh(): Promise<void> {
    this.#inflight ??= this.#acquire().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  /** Reads an answer to a call that carried `sent` (a hint about an older token is stale, and ignored). */
  note(res: { headers: { get(name: string): string | null } }, sent: string | null): void {
    // about a token already dropped or replaced: its new one is on the way, or here
    if (sent === null || !this.#held || this.#held.token !== sent) return;
    const age = this.#now() - this.#mintedAt;
    if (res.headers.get(SITE_HEADER) !== SITE_REFRESH) {
      // a token that has worked for a minute ends a run of refusals
      if (this.#quick > 0 && age >= QUICK_REFUSAL_MS) {
        this.#quick = 0;
        this.#retryMs = FIRST_RETRY_MS;
        this.#set("ready", null);
      }
      return;
    }
    this.#drop();
    if (age < QUICK_REFUSAL_MS) {
      // refused as soon as it was made: the calls leave by another address than the one that asked (a network with
      // several exits), or the API will not take it. Asking again at once would loop, so this is a failure: back off.
      this.#quick++;
      if (this.#quick >= QUICK_REFUSALS_OFF) this.#set("off", "unknown");
      else this.#set("pending", null);
      this.#backOff(0);
      return;
    }
    this.#quick = 0;
    if (!this.#inflight) void this.refresh();
  }

  /**
   * fetch, with the site token: waits for the first token (bounded), sends the current one, and reads the answer's
   * refresh hint. For every call to the API (the data client), and nothing else: chain reads carry nothing of ours.
   */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    await this.ready();
    const sent = this.token();
    const headers = new Headers(init?.headers);
    if (sent) headers.set(SITE_HEADER, sent);
    const f = this.#o.fetch ?? (globalThis.fetch as FetchFn);
    const res = await f(input, { ...init, headers });
    this.note(res, sent);
    return res;
  };

  async #acquire(): Promise<void> {
    // while a run of refused tokens keeps the notice up, a retry does not take it down
    if (!this.#held && this.#quick < QUICK_REFUSALS_OFF) this.#set("pending", null);
    let failure: unknown;
    try {
      let turnstile: string;
      try {
        turnstile = await this.#o.turnstile();
      } catch (err) {
        throw new TurnstileFailed(err instanceof Error ? err.message : String(err));
      }
      const f = this.#o.fetch ?? (globalThis.fetch as FetchFn);
      // the session call itself carries no site token, and never waits for one
      const api = createClient({ baseUrl: this.#o.api, fetch: ((url, init) => f(url, init)) as Fetch });
      const s = await api.session(turnstile);
      // a run of tokens refused at once keeps its backoff until one has worked for a minute
      if (this.#quick === 0) this.#retryMs = FIRST_RETRY_MS;
      this.#mintedAt = this.#now();
      // its life on this clock, not the server's: a page whose clock is off still asks for a new one in time
      this.#take({ token: s.token, expiresAt: this.#now() + s.ttl_s * 1000, mintedAt: this.#mintedAt }, true);
      this.#write();
      this.#post({ type: "token", held: this.#held! });
      return;
    } catch (err) {
      failure = err;
    }
    // no token: the page goes on without one, and tries again later
    if (!this.#held || this.#held.expiresAt - this.#now() <= MIN_LEFT_MS) {
      this.#drop();
      this.#set("off", reasonOf(failure));
    }
    this.#backOff(failure instanceof ApiError && failure.retryAfterS !== undefined ? failure.retryAfterS * 1000 : 0);
  }

  /** The next try after a failure: the backoff, or the answer's Retry-After if longer; the backoff then doubles. */
  #backOff(retryAfterMs: number): void {
    const wait = Math.max(this.#retryMs, retryAfterMs);
    this.#retryMs = Math.min(MAX_RETRY_MS, this.#retryMs * 2);
    this.#later(wait);
  }

  /** A message from another tab: a new tab's ask is answered; a token is borrowed only by a tab without one of its own. */
  #hear(m: unknown): void {
    if (m && typeof m === "object" && (m as { type?: unknown }).type === "ask") {
      const h = this.#held;
      if (h && h.expiresAt - this.#now() > MIN_LEFT_MS) this.#post({ type: "token", held: h });
      return;
    }
    const h = sharedToken(m);
    if (!h || h.expiresAt - this.#now() <= MIN_LEFT_MS) return;
    if (this.#held && (this.#own || this.#held.token === h.token || this.#held.expiresAt >= h.expiresAt)) return;
    this.#borrow(h);
  }

  /**
   * Another tab's token, to start with at once. The tab then asks for its own at once (unless it is backing off after a
   * failure, when its scheduled retry does), so each tab keeps its own budget.
   */
  #borrow(h: Held): void {
    this.#mintedAt = h.mintedAt ?? Number.NEGATIVE_INFINITY;
    this.#take(h, false);
    this.#arrived?.();
    if (this.#quick === 0 && this.#retryMs === FIRST_RETRY_MS) void this.refresh();
  }

  #post(m: SiteMessage): void {
    try {
      this.#o.share?.post(m);
    } catch {
      // the other tabs find their own
    }
  }

  /** Holds `h` (this tab's own, or borrowed) and schedules its refresh, REFRESH_BEFORE_MS before it ends. */
  #take(h: Held, own: boolean): void {
    this.#held = h;
    this.#own = own;
    if (this.#quick < QUICK_REFUSALS_OFF) this.#set("ready", null);
    this.#later(Math.max(MIN_LEFT_MS, h.expiresAt - REFRESH_BEFORE_MS - this.#now()));
  }

  /** Lets the held token go: from this tab's cache when its own, from the shared one only while it holds that token. */
  #drop(): void {
    const h = this.#held;
    const own = this.#own;
    this.#held = null;
    this.#own = false;
    try {
      if (own) this.#o.tabStorage?.removeItem(this.#key);
    } catch {
      // storage refused: nothing to forget
    }
    try {
      const raw = h ? this.#o.storage?.getItem(this.#key) : null;
      if (raw && (JSON.parse(raw) as { token?: unknown }).token === h!.token) this.#o.storage?.removeItem(this.#key);
    } catch {
      // storage refused, or not ours: nothing to forget
    }
  }

  /** The next refresh, replacing any one scheduled. */
  #later(ms: number): void {
    this.#cancel?.();
    this.#cancel = this.#schedule(() => {
      this.#cancel = null;
      void this.refresh();
    }, ms);
  }

  #set(status: SiteStatus, reason: SiteOffReason | null): void {
    if (this.#state.status === status && this.#state.reason === reason) return;
    this.#state = { status, reason };
    for (const fn of this.#listeners) fn();
  }

  #read(storage: SiteStorage | null | undefined): Held | null {
    try {
      const raw = storage?.getItem(this.#key);
      if (!raw) return null;
      const h = sharedToken({ type: "token", held: JSON.parse(raw) });
      return h && h.expiresAt - this.#now() > MIN_LEFT_MS ? h : null;
    } catch {
      return null;
    }
  }

  /** Caches the token this tab just made: as its own, and as the newest for a new tab to start with. */
  #write(): void {
    if (!this.#held) return;
    const raw = JSON.stringify(this.#held);
    for (const storage of [this.#o.tabStorage, this.#o.storage]) {
      try {
        storage?.setItem(this.#key, raw);
      } catch {
        // private mode or a full store: memory is enough
      }
    }
  }
}
