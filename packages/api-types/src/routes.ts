// Every endpoint in one table: method, path, parameters, body, response schema, tags and the Cache-Control header the
// server sends. The OpenAPI document (./openapi.ts) and the client cross-check (client.test.ts) both read it, and the
// box API can take its cache policy from here.
import type { z } from "zod";
import { ErrorBody } from "./primitives";
import { MarketsResponse } from "./market";
import { ARENA_VIEWS, ArenaPostResponse, ArenaQuery, ArenaRequest } from "./arena";
import { PortfolioQuery, PortfolioResponse } from "./portfolio";
import { ProofsDueResponse, ProveRequest, ProveResponse } from "./prove";
import { FeedQuery, FeedResponse } from "./feed";
import { WinnersResponse } from "./winners";
import { LeadersQuery, LeadersResponse } from "./leaders";
import { DeploymentResponse, PoolAprQuery, PoolAprResponse, PriceResponse, RefQuery, RefResponse } from "./reads";
import { ReadingsQuery, ReadingsResponse } from "./readings";
import { AssetInfo, AssetQuery, PoolVolQuery, PoolVolResponse, RunnersQuery, RunnersResponse, SearchQuery, SearchResponse, SideImageQuery, TokenList, TokenMeta } from "./tokens";
import { OgQuery, PageMetaResponse, PageQuery, SpecQuery } from "./misc";
import { CHALLENGE_TTL_S, ISSUE_DEFAULTS, KeyChallenge, KeyChallengeQuery, KeyIssued, KeyRevoked, KeySignedRequest, LIMIT_WINDOW_S, SITE_DEFAULTS, SITE_HEADER, SITE_REFRESH, SiteSession, SiteSessionRequest, TIER_DEFAULTS } from "./keys";

/** The tag names, one per group of endpoints. */
export const TAGS = {
  history: "What already happened: fills, closed gains and referral earnings",
  read: "The data behind sagitta.broker's own pages, open to anyone",
  tokens: "Every side token, as a token list",
  arena: "For programs that trade: the market list, a wallet's holdings, a coin's pools, open upkeep, and transactions to sign. Nothing is signed on the server",
  provers: "For anyone who posts v4 price proofs: the proofs due and the post transactions to sign. Nothing is signed on the server",
  tools: "This document, free API keys and the site's own sessions",
} as const;
export type Tag = keyof typeof TAGS;

export type Media = "application/json" | "image/png" | "text/html";

export interface RouteResponse {
  readonly description: string;
  /** JSON body schema; omitted for images and HTML, and for routes that answer with `views`. */
  readonly schema?: z.ZodType;
  /**
   * One schema per view, for a route whose query picks among open objects with overlapping keys (keyed like `cache`).
   * A union would let zod return the first view that parses and drop the rest, so parse with the view's own schema.
   */
  readonly views?: Readonly<Record<string, z.ZodType>>;
  /**
   * Views the route serves that the public document leaves out: the agents' board, which only the /arena page reads, and
   * that page is reachable by URL alone (owner, 2026-11-09).
   */
  readonly hiddenViews?: readonly string[];
  readonly media?: Media;
  /** Further media types the same response may carry (GET /api: HTML or JSON). */
  readonly alt?: readonly Media[];
}

/** 501: the endpoint (or a POST kind) is specified here but this box does not serve it yet; the body says why. */
export type ErrorStatus = 400 | 401 | 403 | 404 | 405 | 409 | 429 | 500 | 501 | 502 | 503;

export interface Route {
  readonly method: "get" | "post" | "delete";
  readonly path: `/${string}`;
  readonly tags: readonly Tag[];
  readonly summary: string;
  readonly description?: string;
  /** Query parameters; numeric ones coerce from strings, so servers can parse URLSearchParams directly. */
  readonly query?: z.ZodObject;
  /** JSON request body. */
  readonly body?: z.ZodType;
  readonly ok: RouteResponse;
  /** Error statuses this endpoint uses, each with an { error } body. */
  readonly errors?: Partial<Record<ErrorStatus, string>>;
  /** Cache-Control sent with 200s, per view when it varies. Errors always send no-store. */
  readonly cache: string | Readonly<Record<string, string>>;
  /**
   * Left out of the public OpenAPI document (see RouteResponse.hiddenViews for one view). On Elysium: the routes no
   * Elysium market uses, which the box serves for the dormant Robinhood Chain paths (the coin search and runners, which
   * answer 400; pool volume and APR; v4 proofs), and the ones it never mounts (404): docs/decisions.md, "Hidden routes".
   */
  readonly hidden?: true;
}

const LONG = "public, max-age=3600, s-maxage=2592000, stale-while-revalidate=604800";

export const routes = {
  getSpec: {
    method: "get",
    path: "/api",
    tags: ["tools"],
    summary: "This reference: an interactive page in a browser, the OpenAPI 3.1 JSON with ?spec=1 or Accept: application/json. Never counted against a limit",
    query: SpecQuery,
    ok: { description: "Swagger UI (HTML), or this document (JSON)", media: "text/html", alt: ["application/json"] },
    cache: "public, max-age=300, s-maxage=3600",
  },
  getMarkets: {
    method: "get",
    path: "/api/markets",
    tags: ["read"],
    summary: "All markets at once: pots, share values, payout multiples, readings and status",
    ok: { description: "{ at, chain_id, markets }", schema: MarketsResponse },
    errors: { 500: "upstream failure" },
    cache: "public, max-age=5, s-maxage=10, stale-while-revalidate=60",
  },
  getArena: {
    method: "get",
    path: "/api/arena",
    tags: ["arena"],
    summary: "A wallet's holdings, the market list, a coin's pools, or open upkeep work",
    description:
      "The query picks the view. `who=<address>`: that wallet's HYPE, holdings, open tickets and unclaimed HYPE. `list`: every market. `pools=<coin>`: the first step of a listing. `seed=<coin>`: the seed proof a v4 listing posts. `keeper`: tickets to execute and other upkeep. When several are given, `list` beats `pools`, then `seed`, `keeper` and `who`. On Elysium no coin lists, so `pools` and `seed` answer 400.",
    query: ArenaQuery,
    ok: { description: "The view the query picks: who, list, pools, seed or keeper", views: ARENA_VIEWS, hiddenViews: ["board"] },
    errors: { 400: "bad address or unknown view, or a coin that can't list on v4 (seed)", 429: "slow down: who, pools and seed are charged to the caller's IP" },
    cache: {
      board: "public, max-age=10, s-maxage=60, stale-while-revalidate=600",
      who: "no-store",
      list: "public, max-age=10, s-maxage=20, stale-while-revalidate=60",
      pools: "public, max-age=10, s-maxage=20, stale-while-revalidate=60",
      seed: "no-store",
      keeper: "public, max-age=10, s-maxage=30, stale-while-revalidate=60",
    },
  },
  postArena: {
    method: "post",
    path: "/api/arena",
    tags: ["arena"],
    summary: "Transactions to sign yourself: trades (buy, sell), upkeep (execute, poke, claim, retire) and listings (create-market)",
    description:
      "The answer is never signed: sign it with the `payer` key and submit it through any Elysium RPC endpoint, such as the public one or a node of your own. Every kind answers one `tx`. `create-market` lists a memecoin on its canonical pool, a market kind no Elysium market uses. " +
      "A market may be named by its address, its ticker, a side symbol or the underlying token. `buy` and `sell` open a ticket priced by the first reading after it is committed, at NAV, with a 4% fee each way. A relayed round is never lost: if none comes for 7 days the market freezes, and a waiting buy comes back whole while a waiting sell is paid at the frozen price less the fee. A committed ticket cannot be withdrawn. `prove` posts a v4 market's price proof, a market kind no Elysium market uses, so it answers 400.",
    body: ArenaRequest,
    ok: { description: "{ tx, summary }", schema: ArenaPostResponse },
    errors: {
      400: "the request cannot be built: an unknown kind, no such market, too little HYPE, no shares to sell…",
      429: "too many requests from this IP; every kind counts",
    },
    cache: "no-store",
  },
  getFeed: {
    method: "get",
    path: "/api/feed",
    tags: ["history"],
    summary: "Recent activity for all markets, a single market, or a single wallet",
    query: FeedQuery,
    ok: { description: "{ events, at }", schema: FeedResponse },
    errors: { 500: "upstream failure" },
    cache: "public, max-age=5, s-maxage=8, stale-while-revalidate=60",
  },
  getWinners: {
    method: "get",
    path: "/api/winners",
    tags: ["history"],
    summary: "Closed gains since launch, with the 24 h race, the profit boards and the referral boards",
    ok: { description: "{ at, count, wallets, total_hype, exits, race, boards, refs, wins }", schema: WinnersResponse },
    errors: { 500: "upstream failure" },
    cache: "public, max-age=30, s-maxage=60, stale-while-revalidate=600",
  },
  getLeaders: {
    method: "get",
    path: "/api/leaders",
    tags: ["read"],
    summary: "Largest wallets, a market's holders, the busiest wallets, or statistics per market",
    query: LeadersQuery,
    ok: { description: "By query", schema: LeadersResponse },
    errors: { 500: "upstream failure" },
    cache: "public, max-age=15, s-maxage=30, stale-while-revalidate=120",
  },
  getPortfolio: {
    method: "get",
    path: "/api/portfolio",
    tags: ["read"],
    summary: "One wallet's whole book in one call: every holding valued at the board's NAV, its pending tickets, its HYPE and the HYPE each market owes it",
    description:
      "Holdings and tickets are the indexer's, a few seconds behind the chain, valued the way the largest-wallets board values them. The wallet's HYPE and each market's owed HYPE are read live in one batch.",
    query: PortfolioQuery,
    ok: { description: "{ wallet, at, block, hype, owed, referrer, positions, pending, totals }", schema: PortfolioResponse },
    errors: { 400: "bad wallet", 429: "this IP has made too many chain reads: try again after Retry-After" },
    cache: "public, max-age=5, s-maxage=5, stale-while-revalidate=30",
  },
  getRef: {
    method: "get",
    path: "/api/ref",
    tags: ["read"],
    summary: "Referral earnings of one wallet: the wallets it referred and the fees it earned from them",
    query: RefQuery,
    ok: { description: "{ wallet, referrals, deposits, earned, recent }", schema: RefResponse },
    errors: { 400: "bad wallet" },
    cache: "public, max-age=0, s-maxage=60, stale-while-revalidate=120",
  },
  getReadings: {
    method: "get",
    path: "/api/readings",
    tags: ["read"],
    summary: "Every round posted to a market's relayed feed: its answer, observation time, reference, flags, poster, signers and the transaction that posted it",
    description:
      "Relayed prices are signed by Sagitta's price signers and posted on chain as rounds of the market's relayed feed, whose post() checks every signature against the signer set. A stock round is Jupiter's price per raw unit at its blockId, observed at that block's time on Solana; a copied round keeps the Chainlink round's own answer, time and id. Each entry names the transaction that posted it, so anyone can replay the ledger and check it.",
    query: ReadingsQuery,
    ok: { description: "{ at, market, feed, path, source, decimals, readings }", schema: ReadingsResponse },
    errors: {
      400: "no market named, or a market whose feed is not relayed",
      404: "no such market",
      503: "no deployment is indexed yet",
    },
    cache: "public, max-age=5, s-maxage=10, stale-while-revalidate=60",
  },
  getPrice: {
    method: "get",
    path: "/api/price",
    tags: ["read"],
    summary: "The HYPE price in USD, for display, from Sagitta's HYPE/USD display feed",
    ok: { description: "{ hypeUsd, at }", schema: PriceResponse },
    errors: { 502: "price unavailable" },
    cache: "public, max-age=15, s-maxage=30, stale-while-revalidate=120",
  },
  getSearch: {
    method: "get",
    path: "/api/search",
    tags: ["tokens"],
    summary: "Find tokens by name or symbol: most traded first, each checked on chain and given a category (stock, crypto, memecoin, stable or other)",
    description: "A coin search, for a chain where coins list. On Elysium no coin lists, so it answers 400; every market is in /api/markets.",
    query: SearchQuery,
    ok: { description: "{ q, cat, tokens }", schema: SearchResponse },
    errors: {
      400: "bad query",
      429: "this IP has made too many chain reads, or too many new searches this minute: try again after Retry-After",
      503: "every token data source failed and nothing is cached for this search: try again after Retry-After",
    },
    cache: "public, max-age=30, s-maxage=120, stale-while-revalidate=600",
    hidden: true,
  },
  getRunners: {
    method: "get",
    path: "/api/runners",
    tags: ["tokens"],
    summary: "The most active tokens on the chain, each badged stock, launchpad coin or major, with its market or what a listing needs",
    description:
      "Each token is identified on chain, not from the data provider's labels: a stock by its issuer's factory, a launchpad coin by the factory that launched it, a major by the feed that prices it. Tokens that are none of the three are left out. A stock or a major carries its `feed`; a launchpad coin carries its canonical pool as `listable`, or a `reason` when it has none yet. `market` is set when a market is already open on the token. On Elysium no coin lists, so it answers 400; every market is in /api/markets.",
    query: RunnersQuery,
    ok: { description: "{ at, cat, runners }", schema: RunnersResponse },
    errors: { 400: "bad query" },
    cache: "public, max-age=30, s-maxage=60, stale-while-revalidate=600",
    hidden: true,
  },
  getPoolVol: {
    method: "get",
    path: "/api/poolvol",
    tags: ["tokens"],
    summary: "24 h volume and liquidity in USD, from Sagitta's own index of trades, for as many as 20 pools",
    query: PoolVolQuery,
    ok: { description: "{ [pool]: { vol24, liq } }", schema: PoolVolResponse },
    errors: { 400: "bad or too many ids" },
    cache: "public, max-age=60, s-maxage=120, stale-while-revalidate=600",
    hidden: true,
  },
  getAsset: {
    method: "get",
    path: "/api/asset",
    tags: ["tokens"],
    summary: "Name, symbol, decimals and image of a token, read from its contract",
    query: AssetQuery,
    ok: { description: "{ mint, name, symbol, image, decimals }", schema: AssetInfo },
    errors: { 404: "not a token" },
    cache: LONG,
    hidden: true,
  },
  getMeta: {
    method: "get",
    path: "/api/meta",
    tags: ["tokens"],
    summary: "Token metadata for an UP or DOWN side token, built from the token it tracks",
    query: SideImageQuery,
    ok: { description: "Token metadata JSON", schema: TokenMeta },
    errors: { 404: "not a token" },
    cache: LONG,
    hidden: true,
  },
  getImg: {
    method: "get",
    path: "/api/img",
    tags: ["tokens"],
    summary: "The image of an UP or DOWN side token: the tracked token's image in the side's colour, marked 100×",
    query: SideImageQuery,
    ok: { description: "PNG", media: "image/png" },
    errors: { 404: "not a token" },
    cache: LONG,
    hidden: true,
  },
  getIcon: {
    method: "get",
    path: "/api/icon",
    tags: ["tokens"],
    summary: "A 128-pixel PNG icon for any token, cached for a month",
    query: AssetQuery,
    ok: { description: "PNG", media: "image/png" },
    errors: { 404: "no image" },
    cache: "public, max-age=86400, s-maxage=2592000, stale-while-revalidate=604800",
    hidden: true,
  },
  getTokenList: {
    method: "get",
    path: "/tokenlist.json",
    tags: ["tokens"],
    summary: "All side tokens, as a Uniswap token list",
    ok: { description: "A token list", schema: TokenList },
    cache: "public, max-age=300, s-maxage=3600",
  },
  getOg: {
    method: "get",
    path: "/api/og",
    tags: ["read"],
    summary: "Share images (PNG) for a market, a holding, a wallet or the /meta page",
    description: "A key that names no market, and any card that cannot be drawn in time, answer the site's card (that answer is never cached). A `v` state tag that matches the card is cached for a day.",
    query: OgQuery,
    ok: { description: "PNG, 1200 × 630", media: "image/png" },
    cache: "public, max-age=30, s-maxage=60, stale-while-revalidate=600",
  },
  getPage: {
    method: "get",
    path: "/api/page",
    tags: ["read"],
    summary: "The link-preview meta of one page of the site: title, description, canonical URL and its card",
    description: "The site writes it into each page's head, for every visitor, so a shared link unfurls into its card.",
    query: PageQuery,
    ok: { description: "The page's meta", schema: PageMetaResponse },
    errors: { 400: "not a site path" },
    cache: "public, max-age=15, s-maxage=30, stale-while-revalidate=300",
  },
  getDeployment: {
    method: "get",
    path: "/api/deployment",
    tags: ["read"],
    summary: "The deployed factory versions, the governance addresses and whether new buys are paused",
    ok: { description: "{ chain_id, available, reason, registry, timelock, guardian, versions }", schema: DeploymentResponse },
    errors: { 503: "the deployment's state could not be read, so trading is off until it can be read again" },
    cache: "no-store",
  },
  getProofsDue: {
    method: "get",
    path: "/api/proofs-due",
    tags: ["provers"],
    summary: "The v4 price proofs due now, grouped by pool and second, and the readings the house token's next burn needs",
    description:
      "Each entry is a target second on one pool: when to fetch its proof by, when posts stop (120 s after the second), whether it is posted yet, and what posting it earns from each market waiting on it. `POST /api/prove` builds the post of any of them.",
    ok: { description: "{ at, proofs_due, burn_grid }", schema: ProofsDueResponse },
    cache: "public, max-age=5, s-maxage=5, stale-while-revalidate=10",
    hidden: true,
  },
  postProve: {
    method: "post",
    path: "/api/prove",
    tags: ["provers"],
    summary: "The post of one v4 market's price proof, for you to sign: it earns the proof fees of the tickets the reading matures",
    description:
      "The box fetches the block pair and `eth_getProof` for the second through its own RPC, checks both trie walks and the slot0 word, and answers `postWithRoot` on the pool's V4PoolOracle (`post` alone when the second's root is stored already), checked on chain before it leaves. It is never signed: sign it with the `payer` key and submit it through any Elysium RPC endpoint before `post_by`. " +
      "A market may be named by its address, its ticker, a side symbol or the coin; a stock or feed ticker names only its stock or feed market, and a name several markets share is refused with their addresses. A second that is not over, one whose 120-second window has closed, and one already proven are refused: a post would pay nothing. One fetch serves every request for the same second for a few seconds.",
    body: ProveRequest,
    ok: { description: "{ tx, summary }", schema: ProveResponse },
    errors: {
      400: "no such v4 market, no second waiting, the window closed, proven already, or no proof could be fetched",
      429: "the box is fetching other proofs at the moment, a proof this IP asked for is still being fetched, or this IP has made too many chain reads: try again after Retry-After",
    },
    cache: "no-store",
    hidden: true,
  },
  getKeyChallenge: {
    method: "get",
    path: "/api/keys/challenge",
    tags: ["tools"],
    summary: "A message for your wallet to sign: the first step to a free API key, or to revoking one",
    description:
      `The message names this API's domain, the chain id, your address, a single-use nonce and an expiry ${CHALLENGE_TTL_S / 60} minutes out. Sign it with personal_sign (EIP-191) and return it to \`POST /api/keys\` (purpose \`issue\`) or \`DELETE /api/keys\` (purpose \`revoke\`). The key endpoints always count against your IP's budget for callers without a key (${TIER_DEFAULTS.external} calls a minute by default): one challenge and one answer.`,
    query: KeyChallengeQuery,
    ok: { description: "{ address, purpose, message, domain, chain_id, nonce, expires_at }", schema: KeyChallenge },
    errors: { 400: "bad address or purpose" },
    cache: "no-store",
  },
  postKeys: {
    method: "post",
    path: "/api/keys",
    tags: ["tools"],
    summary: "A free API key for the address that signed the challenge; issuing again rotates it",
    description:
      `The answer carries the key once: the server keeps only its SHA-256 hash. Pass it as \`Authorization: Bearer <key>\` (or \`X-Api-Key: <key>\`) for ${TIER_DEFAULTS.key} calls per ${LIMIT_WINDOW_S} seconds instead of ${TIER_DEFAULTS.external}. One key per address: a new one stops the old one at once. At most ${ISSUE_DEFAULTS.perIp} keys a day per IP and ${ISSUE_DEFAULTS.perAddress} per address.`,
    body: KeySignedRequest,
    ok: { description: "{ key, prefix, address, tier, limit, window_s, created_at, rotated }", schema: KeyIssued },
    errors: {
      400: "malformed address, message or signature",
      401: "the signature does not match: the challenge expired, was used already, was for another purpose, or another address signed it",
      403: "this address may not have a key: the operators revoked its key",
      429: "too many keys issued today for this IP or this address",
    },
    cache: "no-store",
  },
  deleteKeys: {
    method: "delete",
    path: "/api/keys",
    tags: ["tools"],
    summary: "Revoke the address's API key, with a fresh signature from that address",
    description: "Ask `GET /api/keys/challenge?address=<you>&purpose=revoke` for the message. The key stops working at once.",
    body: KeySignedRequest,
    ok: { description: "{ address, revoked, prefix }", schema: KeyRevoked },
    errors: {
      400: "malformed address, message or signature",
      401: "the signature does not match: the challenge expired, was used already, was for another purpose, or another address signed it",
      404: "this address has no key to revoke",
    },
    cache: "no-store",
  },
  postSession: {
    method: "post",
    path: "/api/session",
    tags: ["tools"],
    summary: "A site token for sagitta.broker's own pages, for a Cloudflare Turnstile token. Programs use a free API key instead",
    description:
      `The page sends the token its Turnstile widget gave it; the server checks it with Cloudflare, once, and that it was given on one of the site's own hosts. The answer's \`token\` goes in \`${SITE_HEADER}\` on the page's calls for ${SITE_DEFAULTS.ttlS / 60} minutes, from the same IP address. A token that is no longer valid (expired, or sent from another address) counts the call as one without a key and the answer carries \`${SITE_HEADER}: ${SITE_REFRESH}\`: ask for a new one. Send the body as \`Content-Type: application/json\` with the page's \`Origin\`; a request from another site's page, or with no \`Origin\`, is refused before it is counted. This endpoint has its own budget, ${SITE_DEFAULTS.sessionsPerIp} calls per ${LIMIT_WINDOW_S} seconds per IP (an IPv6 caller by its /48), within a limit for the whole server.`,
    body: SiteSessionRequest,
    ok: { description: "{ token, expires_at, ttl_s, limit, window_s }", schema: SiteSession },
    errors: {
      400: "the body is not { turnstile }",
      403: "the Turnstile check failed, expired, was used already, or was passed on another site; or the request came from another site's page, without an Origin, or without a JSON body (not counted)",
      503: "site sessions are off on this server, too many are being set up at once, or Cloudflare could not be asked: try again after Retry-After",
    },
    cache: "no-store",
  },
  getPoolApr: {
    method: "get",
    path: "/api/poolapr",
    tags: ["read"],
    summary: "Fee APR of a Uniswap V3 pool over the last day and week, with its liquidity",
    query: PoolAprQuery,
    ok: { description: "{ day, week, tvl, feeRate }", schema: PoolAprResponse },
    errors: { 400: "bad id", 404: "pool not found" },
    cache: "public, max-age=60, s-maxage=600, stale-while-revalidate=3600",
    hidden: true,
  },
} as const satisfies Record<string, Route>;

export type RouteId = keyof typeof routes;

/** The body every error status carries. */
export const ERROR_BODY = ErrorBody;
