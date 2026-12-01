// docs and the future Expo app. The trading API and the free keys are public (owner, 2026-11-09), documented on the
// docs' Agents page. The P5 calls (Park, Swap, companions, Stars War, NGU) are dropped (owner,
// 2026-11-09: mission creep).
// Platform-free: no DOM, window or Node APIs. fetch is injected (falling back to globalThis.fetch where one exists),
// query strings are built by hand, and every response is checked against its schema unless validate is false.
// GETs send no headers of their own, so browsers make simple CORS requests with no preflight.
import { z } from "zod";
import type { Address, Cat, MarketKey } from "./primitives";
import { MarketsResponse } from "./market";
import { ARENA_RESPONSES, ArenaBoard, ArenaBook, ArenaKeeper, ArenaList, ArenaPools, ArenaRequest, ArenaSeed, type ArenaKind, type ArenaResponses } from "./arena";
import { PortfolioResponse } from "./portfolio";
import { ProofsDueResponse, ProveRequest, ProveResponse } from "./prove";
import { FeedResponse } from "./feed";
import { WinnersResponse } from "./winners";
import { ActiveResponse, MarketBoard, MarketStatsResponse, WalletsResponse } from "./leaders";
import { DeploymentResponse, PoolAprResponse, PriceResponse, RefResponse } from "./reads";
import { ReadingsResponse } from "./readings";
import { AssetInfo, PoolVolResponse, RunnersResponse, SearchResponse, TokenList, TokenMeta } from "./tokens";
import { isKeyPath, isSessionPath, KeyChallenge, KeyIssued, KeyRevoked, KeySignedRequest, SiteSession, SiteSessionRequest, type KeyPurpose } from "./keys";

export const DEFAULT_BASE_URL = "https://api.sagitta.broker";

/** What the client hands to fetch. A caller's `signal` rides along at runtime when one is given. */
export interface FetchInit {
  method: "GET" | "POST" | "DELETE";
  headers: Record<string, string>;
  body?: string;
}

/** The parts of a fetch Response the client reads. */
export interface FetchResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
  /** Read for Retry-After on a 429, when the fetch gives headers. */
  readonly headers?: { get(name: string): string | null };
}

/** fetch, or anything shaped like it (the browser's, Bun's, React Native's, or a test double). */
export type Fetch = (url: string, init: FetchInit) => Promise<FetchResponse>;

export interface ClientOptions {
  /** Default https://api.sagitta.broker. Paths start with /api. */
  readonly baseUrl?: string;
  /** Default globalThis.fetch, looked up at call time. */
  readonly fetch?: Fetch;
  /**
   * Sent with every request, e.g. a real User-Agent from the CLIs. Browsers: a custom header on a GET makes the request
   * non-simple, so it is preflighted; keep GETs header-free there.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** Check request bodies and responses against their schemas (default true). */
  readonly validate?: boolean;
  /**
   * A free API key (POST /api/keys), sent as `Authorization: Bearer <key>` on every request but the key and session
   * endpoints'.
   * Browsers: it makes every request preflighted, and a key in a page is a key anyone can read.
   */
  readonly apiKey?: string;
}

/** Per-call options. */
export interface CallOptions {
  /** An AbortSignal, passed to fetch as init.signal. */
  readonly signal?: unknown;
}

export type ApiErrorKind = "http" | "network" | "parse" | "schema" | "request";

/** Every failure the client raises. `status` is 0 when no response arrived. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  /** On a 429 or a 503: the seconds Retry-After asked for, when the response carried it. */
  retryAfterS?: number;
  constructor(
    readonly kind: ApiErrorKind,
    readonly status: number,
    message: string,
    readonly url: string,
    readonly body?: unknown,
    readonly issues?: readonly z.core.$ZodIssue[],
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

type Query = Record<string, string | number | readonly string[] | undefined>;

const enc = encodeURIComponent;
function queryString(q: Query | undefined): string {
  if (!q) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined) continue;
    parts.push(`${enc(k)}=${typeof v === "object" ? v.map(enc).join(",") : enc(String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

const issueText = (issues: readonly z.core.$ZodIssue[]) =>
  issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");

export function createClient(options: ClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const validate = options.validate ?? true;
  const extra = { ...(options.headers ?? {}) };
  const bearer: Record<string, string> = options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {};

  const fetchFn = (): Fetch => {
    const f = options.fetch ?? (globalThis as { fetch?: Fetch }).fetch;
    if (!f) throw new ApiError("network", 0, "no fetch: pass one to createClient({ fetch })", baseUrl);
    return f;
  };

  const url = (path: string, query?: Query) => `${baseUrl}${path}${queryString(query)}`;

  async function call<S extends z.ZodType>(method: FetchInit["method"], path: string, query: Query | undefined, body: unknown, schema: S, opts?: CallOptions): Promise<z.output<S>> {
    const target = url(path, query);
    // the key and session endpoints never read a key: they count against the caller's IP whatever it sends
    const init: FetchInit = { method, headers: { ...extra, ...(isKeyPath(path) || isSessionPath(path) ? {} : bearer) } };
    if (method !== "GET") {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body ?? {});
    }
    if (opts?.signal !== undefined) (init as FetchInit & { signal?: unknown }).signal = opts.signal;
    let res: FetchResponse;
    try {
      // a plain call: fetch must not see the options object as `this`
      const f = fetchFn();
      res = await f(target, init);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError("network", 0, e instanceof Error ? e.message : String(e), target, undefined, undefined, { cause: e });
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      // the connection dropped, or the caller aborted, while the body was arriving
      throw new ApiError("network", res.status, `the response broke off: ${e instanceof Error ? e.message : String(e)}`, target, undefined, undefined, { cause: e });
    }
    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch (e) {
      if (!res.ok) throw new ApiError("http", res.status, `HTTP ${res.status}`, target, text);
      throw new ApiError("parse", res.status, "the response is not JSON", target, text, undefined, { cause: e });
    }
    if (!res.ok) {
      const msg = json && typeof json === "object" && typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : `HTTP ${res.status}`;
      const err = new ApiError("http", res.status, msg, target, json);
      const after = Number(res.headers?.get("retry-after") ?? Number.NaN);
      if ((res.status === 429 || res.status === 503) && Number.isFinite(after) && after >= 0) err.retryAfterS = after;
      throw err;
    }
    if (!validate) return json as z.output<S>;
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiError("schema", res.status, `unexpected response from ${path}: ${issueText(parsed.error.issues)}`, target, json, parsed.error.issues);
    return parsed.data;
  }

  const get = <S extends z.ZodType>(path: string, schema: S, query?: Query, opts?: CallOptions) => call("GET", path, query, undefined, schema, opts);

  function send<S extends z.ZodType>(method: "POST" | "DELETE", path: string, bodySchema: z.ZodType, body: unknown, schema: S, query?: Query, opts?: CallOptions) {
    if (validate) {
      const checked = bodySchema.safeParse(body);
      if (!checked.success) return Promise.reject(new ApiError("request", 0, `bad request to ${path}: ${issueText(checked.error.issues)}`, url(path, query), body, checked.error.issues));
    }
    // the caller's own object goes out (unknown keys kept, defaults left to the server)
    return call(method, path, query, body, schema, opts);
  }
  const post = <S extends z.ZodType>(path: string, bodySchema: z.ZodType, body: unknown, schema: S, query?: Query, opts?: CallOptions) => send("POST", path, bodySchema, body, schema, query, opts);

  const anyJson = z.record(z.string(), z.unknown());

  return {
    baseUrl,

    /** GET /api?spec=1: the OpenAPI document. */
    spec: (o?: CallOptions) => get("/api", anyJson, { spec: "1" }, o),

    /** GET /api/markets: every market's live state (the board's snapshot). */
    markets: (o?: CallOptions) => get("/api/markets", MarketsResponse, undefined, o),

    arena: {
      /** GET /api/arena: the agent leaderboard. */
      board: (o?: CallOptions) => get("/api/arena", ArenaBoard, undefined, o),
      /** GET /api/arena?who=: one wallet's book. */
      who: (wallet: Address, o?: CallOptions) => get("/api/arena", ArenaBook, { who: wallet }, o),
      /** GET /api/arena?list=1: every market. */
      list: (o?: CallOptions) => get("/api/arena", ArenaList, { list: "1" }, o),
      /** GET /api/arena?pools=: step 1 of listing a coin. */
      pools: (coin: Address, o?: CallOptions) => get("/api/arena", ArenaPools, { pools: coin }, o),
      /** GET /api/arena?seed=: the seed proof a v4 listing of the coin posts (good for 120 s). */
      seed: (coin: Address, o?: CallOptions) => get("/api/arena", ArenaSeed, { seed: coin }, o),
      /** GET /api/arena?keeper=1: the chores anyone may run. */
      keeper: (o?: CallOptions) => get("/api/arena", ArenaKeeper, { keeper: "1" }, o),
      /** POST /api/arena: unsigned transactions for one kind. */
      build: <K extends ArenaKind>(request: Extract<ArenaRequest, { kind: K }>, o?: CallOptions): Promise<ArenaResponses[K]> =>
        post("/api/arena", ArenaRequest, request, ARENA_RESPONSES[request.kind] as unknown as z.ZodType<ArenaResponses[K]>, undefined, o),
    },

    /** GET /api/feed: latest events, all markets or one market (m) or one wallet (w, up to n). */
    feed: (q: { m?: Address; w?: Address; n?: number } = {}, o?: CallOptions) => get("/api/feed", FeedResponse, q, o),

    /** GET /api/winners: every realized win, the race and the boards. */
    winners: (o?: CallOptions) => get("/api/winners", WinnersResponse, undefined, o),

    leaders: {
      /** GET /api/leaders: top wallets by value. */
      wallets: (o?: CallOptions) => get("/api/leaders", WalletsResponse, undefined, o),
      /** GET /api/leaders?m=: one market's top UP and DOWN holders. */
      market: (market: Address, o?: CallOptions) => get("/api/leaders", MarketBoard, { m: market }, o),
      /** GET /api/leaders?active=: the most active wallets over 1–168 h. */
      active: (hours = 24, o?: CallOptions) => get("/api/leaders", ActiveResponse, { active: hours }, o),
      /** GET /api/leaders?markets=: per-market volume, trades and traders over 1–168 h. */
      markets: (hours = 24, o?: CallOptions) => get("/api/leaders", MarketStatsResponse, { markets: hours }, o),
    },

    /** GET /api/portfolio?wallet=: one wallet's whole book, in one call. */
    portfolio: (wallet: Address, o?: CallOptions) => get("/api/portfolio", PortfolioResponse, { wallet }, o),
    /** GET /api/ref?w=: referral earnings. */
    ref: (wallet: Address, o?: CallOptions) => get("/api/ref", RefResponse, { w: wallet }, o),
    /** GET /api/price: HYPE/USD. */
    price: (o?: CallOptions) => get("/api/price", PriceResponse, undefined, o),
    /** GET /api/readings?market=: a relayed market's posted rounds, newest first, each with its signers and transaction. */
    readings: (market: MarketKey, q: { n?: number; before?: number } = {}, o?: CallOptions) => get("/api/readings", ReadingsResponse, { market, ...q }, o),
    /** GET /api/search?q=: tokens by name or symbol. */
    search: (q: string, cat?: Cat, o?: CallOptions) => get("/api/search", SearchResponse, { q, cat }, o),
    /** GET /api/runners: what's running now. */
    runners: (cat?: Cat, o?: CallOptions) => get("/api/runners", RunnersResponse, { cat }, o),
    /** GET /api/poolvol?ids=: volume and liquidity for up to 20 pools. */
    poolvol: (ids: readonly Address[], o?: CallOptions) => get("/api/poolvol", PoolVolResponse, { ids }, o),
    /** GET /api/asset?mint=: a token's metadata. */
    asset: (mint: Address, o?: CallOptions) => get("/api/asset", AssetInfo, { mint }, o),
    /** GET /api/meta?mint=&s=: a side token's metadata JSON. */
    meta: (mint: Address, side: "up" | "down" = "up", o?: CallOptions) => get("/api/meta", TokenMeta, { mint, s: side }, o),
    /** GET /tokenlist.json: every side token. */
    tokenList: (o?: CallOptions) => get("/tokenlist.json", TokenList, undefined, o),
    /** GET /api/deployment: versions and pause state. */
    deployment: (o?: CallOptions) => get("/api/deployment", DeploymentResponse, undefined, o),
    /** GET /api/poolapr?id=: a pool's fee APRs. */
    poolApr: (pool: Address, o?: CallOptions) => get("/api/poolapr", PoolAprResponse, { id: pool }, o),

    /** POST /api/session: a site token for a Turnstile token. Only sagitta.broker's own pages can pass the check. */
    session: (turnstile: string, o?: CallOptions) => post("/api/session", SiteSessionRequest, { turnstile }, SiteSession, undefined, o),
    /** GET /api/proofs-due: the v4 price proofs due now, and the house token's burn grid. */
    proofsDue: (o?: CallOptions) => get("/api/proofs-due", ProofsDueResponse, undefined, o),
    /** POST /api/prove: the unsigned post of one v4 market's price proof (its next target, or `tau`). */
    prove: (request: ProveRequest, o?: CallOptions) => post("/api/prove", ProveRequest, request, ProveResponse, undefined, o),

    /** Free API keys: sign the challenge's message with the address's wallet (personal_sign), then issue or revoke. */
    keys: {
      /** GET /api/keys/challenge: the message to sign, valid once for 5 minutes. */
      challenge: (address: Address, purpose: KeyPurpose = "issue", o?: CallOptions) => get("/api/keys/challenge", KeyChallenge, { address, purpose }, o),
      /** POST /api/keys: the key, shown once (issuing again rotates it). */
      issue: (signed: KeySignedRequest, o?: CallOptions) => post("/api/keys", KeySignedRequest, signed, KeyIssued, undefined, o),
      /** DELETE /api/keys: the address's key stops working. */
      revoke: (signed: KeySignedRequest, o?: CallOptions) => send("DELETE", "/api/keys", KeySignedRequest, signed, KeyRevoked, undefined, o),
    },

    /** URLs for the endpoints that answer with images or HTML. */
    urls: {
      icon: (mint: Address) => url("/api/icon", { mint }),
      img: (mint: Address, side: "up" | "down" = "up") => url("/api/img", { mint, s: side }),
      og: (q: { m?: MarketKey; side?: 0 | 1; owner?: Address; meta?: boolean } = {}) => url("/api/og", { m: q.m, side: q.side, owner: q.owner, meta: q.meta ? "1" : undefined }),
      page: (q: { path?: string; key?: MarketKey; wallet?: Address; ref?: Address } = {}) => url("/api/page", q),
      docs: () => url("/api"),
    },
  };
}

export type SagittaClient = ReturnType<typeof createClient>;
