// The API's limits and free API keys (owner, 2026-11-07: "all API calls should be rate limited for external callers to
// a maximum of 2 per minute").
//
// Every request is counted against one tier before any handler runs:
// - site: a request carrying a valid site token (SITE_HEADER), which only sagitta.broker's own pages can get: the page
//   passes a Cloudflare Turnstile check and trades its token for one at POST /api/session (owner, 2026-11-07). Counted
//   per token, under a per-IP ceiling across tokens; the request's Origin grants nothing;
// - key: a valid key in `Authorization: Bearer <key>` or `X-Api-Key`, counted per key;
// - external: everything else, counted per IP.
// A few paths are never counted (LIMIT_EXEMPT), /api/keys always counts against the caller's external budget, and
// /api/session has a small per-IP budget of its own.
// Platform-free: the box's gate, the OpenAPI builder, the client, the app and the docs read these values from here.
// The free keys are public and documented on the Agents page (owner, 2026-11-09: "we still need API access which
// requires a key"); a 429 and a bad key's 401 point there.
import { z } from "zod";
import { Address, ChainId, Hex, UnixSeconds } from "./primitives";

/** The tiers, from the most to the least generous per caller. */
export const TIERS = ["site", "key", "external"] as const;
export const Tier = z.enum(TIERS).meta({ description: "The limit a request was counted against: site (sagitta.broker's own pages), key (an API key) or external (anyone else, per IP)" });
export type Tier = z.output<typeof Tier>;

/** Every tier counts calls in a fixed window of this many seconds, from the caller's first call in it. */
export const LIMIT_WINDOW_S = 60;

/**
 * Calls per window by default. A box may be configured otherwise (API_SITE_LIMIT, API_KEY_LIMIT, API_EXTERNAL_LIMIT).
 * site is per site token, and each browser tab gets its own (kept across its reloads): a new tab may start with another
 * tab's token for a moment while it gets its own, so every tab has this budget to itself. Measured 2026-11-07, after the site
 * stopped relaying chain reads through the API (it reads the public endpoints itself), in headless Chromium against
 * the e2e fixture API with the browser cache off, in a steady minute after the first 15 seconds: the board makes 52
 * calls, the visitor's own portfolio 46, and a market page with a wallet connected 58, the busiest, plus about 20 in
 * any page's first 15 seconds (30 on the portfolio). 300 is about five of the busiest minutes, page load included, so
 * a tab can also move through several pages in a minute.
 */
export const TIER_DEFAULTS: Readonly<Record<Tier, number>> = { site: 300, key: 30, external: 2 };

/**
 * The site tier's other bounds, by default:
 * - perIp: site calls per window from one IP address across all its tokens (API_SITE_IP_LIMIT), so minting many tokens
 *   from one address does not multiply the budget, while several people behind one address are not refused;
 * - sessionsPerIp: POST /api/session calls per window per IP, an IPv6 caller by its /48 (API_SESSION_LIMIT): each
 *   visitor behind a shared address can get a token, and nobody can use it to flood the Turnstile check;
 * - sessionsGlobal: Turnstile checks per window for the whole server (API_SESSION_GLOBAL_LIMIT), and verifyInFlight
 *   the most at once: past either, /api/session answers 503 without asking Cloudflare. Each IP's first verifyFreePerIp
 *   checks in a window are outside sessionsGlobal, so a few busy addresses cannot spend everyone else's turn;
 * - ttlS: a site token's life. The app asks for a new one a few minutes before it ends.
 */
export const SITE_DEFAULTS = { perIp: 3_000, sessionsPerIp: 20, sessionsGlobal: 600, verifyFreePerIp: 2, verifyInFlight: 32, ttlS: 1_800 } as const;

/** /api/session's 503 `error` when the server issues no site sessions at all (none configured, or its secret refused). */
export const SESSIONS_OFF = "site sessions are off on this server";

/** Free keys issued per caller per day, by default (API_KEY_ISSUE_IP_LIMIT, API_KEY_ISSUE_ADDRESS_LIMIT). */
export const ISSUE_DEFAULTS = { perIp: 3, perAddress: 3, windowS: 86_400 } as const;

/** How long a key challenge may be signed and sent back, seconds. */
export const CHALLENGE_TTL_S = 300;

/**
 * Paths no tier counts (GET and HEAD only; any query): the health check, the reference page and its spec (the page
 * fetches its spec same-origin, so without an Origin), and the link-preview routes, so a crawler always gets a card.
 * A CORS preflight (OPTIONS) is never counted either: it does no work and the browser sends it on its own.
 */
export const LIMIT_EXEMPT: readonly `/${string}`[] = ["/health", "/api", "/api/og", "/api/page"];

/** The key endpoints: always counted against the caller's per-IP external budget, whatever its Origin or key. */
export const KEYS_PATH = "/api/keys";

/** Where a page trades a Turnstile token for a site token: counted per IP against its own budget (SITE_DEFAULTS). */
export const SESSION_PATH = "/api/session";

/** The request header that carries a site token, and the response header that asks the page for a new one. */
export const SITE_HEADER = "X-Sagitta-Site";
/** SITE_HEADER's value on an answer to a request whose site token was not valid: get a new one, then retry. */
export const SITE_REFRESH = "refresh";

/** A path as the box's router reads it: empty segments dropped, so `/api/` is `/api`. */
export function normalPath(pathname: string): string {
  return `/${pathname.split("/").filter((s) => s.length > 0).join("/")}`;
}

/** Whether a request is never counted against a tier. */
export function isLimitExempt(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (m === "OPTIONS") return true;
  if (m !== "GET" && m !== "HEAD") return false;
  return (LIMIT_EXEMPT as readonly string[]).includes(normalPath(pathname));
}

/** Whether a request is to the key endpoints (counted per IP on the external budget). */
export function isKeyPath(pathname: string): boolean {
  const p = normalPath(pathname);
  return p === KEYS_PATH || p.startsWith(`${KEYS_PATH}/`);
}

/** Whether a request is to the session endpoint (counted per IP on its own budget). */
export function isSessionPath(pathname: string): boolean {
  return normalPath(pathname) === SESSION_PATH;
}

/** The response headers every counted request carries (IETF draft-ietf-httpapi-ratelimit-headers), and Retry-After on a 429. */
export const RATE_LIMIT_HEADERS = ["RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset", "RateLimit-Policy"] as const;
/** What a browser may read cross-origin (Access-Control-Expose-Headers): the limits, and the site token's refresh hint. */
export const EXPOSED_HEADERS = [...RATE_LIMIT_HEADERS, "Retry-After", SITE_HEADER] as const;
/** Where the docs explain the tiers and how to get a key: the Agents page. */
export const KEYS_DOCS = "https://docs.sagitta.broker/agents/#api-keys";

/** What a browser may send cross-origin (Access-Control-Allow-Headers): a JSON body's type, a key, a site token. */
export const ALLOWED_HEADERS = ["Content-Type", "Authorization", "X-Api-Key", SITE_HEADER] as const;


// ───────────── keys ─────────────

/** Every key starts with this, so a leaked one is easy to recognize and search for. */
export const API_KEY_PREFIX = "sk_sag_";
/** A key: the prefix, then 32 random bytes in base64url (43 characters). */
export const API_KEY_PATTERN = /^sk_sag_[A-Za-z0-9_-]{43}$/;
/** The part of a key that may be shown, logged and searched for: the prefix and the first 8 characters after it. */
export const API_KEY_SHOWN = API_KEY_PREFIX.length + 8;

export const ApiKeyPrefix = z
  .string()
  .regex(/^sk_sag_[A-Za-z0-9_-]{8}$/, "a key's first 15 characters")
  .meta({ description: "The start of a key (sk_sag_ and 8 more characters): enough to tell keys apart, never enough to use one", examples: ["sk_sag_Qm9fWx3a"] });

export const KeyPurpose = z.enum(["issue", "revoke"]).meta({ description: "What the signature will do: issue (or rotate) the address's key, or revoke it" });
export type KeyPurpose = z.output<typeof KeyPurpose>;

export const KeyChallengeQuery = z.object({
  address: Address.meta({ description: "The wallet that will sign: its key is the one issued, rotated or revoked" }),
  purpose: KeyPurpose.optional().meta({ description: "issue (default) or revoke" }),
});

export const KeyChallenge = z
  .object({
    address: Address,
    purpose: KeyPurpose,
    message: z.string().meta({
      description:
        "The exact text to sign with personal_sign (EIP-191), in the Sign-In with Ethereum format (EIP-4361): it names this API's domain, the chain id, the address, the nonce and when it expires",
    }),
    domain: z.string().meta({ examples: ["api.sagitta.broker"] }),
    chain_id: ChainId,
    nonce: z.string().meta({ description: "Single use" }),
    expires_at: UnixSeconds.meta({ description: "After this the signature is refused; ask for a new challenge" }),
  })
  .meta({ description: "GET /api/keys/challenge: a message to sign, valid once and for 5 minutes" });
export type KeyChallenge = z.output<typeof KeyChallenge>;

export const KeySignedRequest = z
  .object({
    address: Address,
    message: z.string().min(1).max(2_000).meta({ description: "The challenge's message, exactly as it was given" }),
    signature: Hex.max(1_000).meta({ description: "The address's personal_sign (EIP-191) signature of the message" }),
  })
  .meta({ description: "A signed challenge: issues a key (POST /api/keys) or revokes one (DELETE /api/keys), by the challenge's purpose" });
export type KeySignedRequest = z.input<typeof KeySignedRequest>;

export const KeyIssued = z
  .object({
    key: z.string().regex(API_KEY_PATTERN).meta({
      description: "The key, shown this once: only its SHA-256 hash is stored. Pass it as `Authorization: Bearer <key>` or `X-Api-Key: <key>`",
      examples: ["sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw"],
    }),
    prefix: ApiKeyPrefix,
    address: Address,
    tier: z.literal("key"),
    limit: z.int().positive().meta({ description: "Calls per window with this key" }),
    window_s: z.int().positive(),
    created_at: UnixSeconds,
    rotated: z.boolean().meta({ description: "true: the address's previous key stopped working now" }),
  })
  .meta({ description: "POST /api/keys: a new key for the address. One key per address: issuing again rotates it" });
export type KeyIssued = z.output<typeof KeyIssued>;

export const KeyRevoked = z
  .object({
    address: Address,
    revoked: z.boolean(),
    prefix: ApiKeyPrefix.nullable().meta({ description: "The key that stopped working" }),
  })
  .meta({ description: "DELETE /api/keys: the address's key no longer works" });
export type KeyRevoked = z.output<typeof KeyRevoked>;

/** A 429's body. The front gate's names the tier and how to get a key; a route's own budget (search, a call's chain reads) sends `error` alone. */
export const RateLimited = z
  .object({
    error: z.string().meta({ description: "What went wrong, in words" }),
    tier: Tier.optional(),
    limit: z.int().positive().optional().meta({ description: "Calls per window in that tier" }),
    window_s: z.int().positive().optional(),
    retry_after_s: z.int().nonnegative().optional().meta({ description: "The same as the Retry-After header" }),
    keys: z.string().optional().meta({ description: "Where to read how to get a free key", examples: [KEYS_DOCS] }),
  })
  .meta({ description: "429: over a limit. Retry-After says when to try again (sent with Cache-Control: no-store)" });
export type RateLimited = z.output<typeof RateLimited>;

// ───────────── site sessions ─────────────

/** A Turnstile token is at most 2,048 characters (Cloudflare's limit). */
export const TURNSTILE_TOKEN_MAX = 2_048;

export const SiteSessionRequest = z
  .object({
    turnstile: z.string().min(1).max(TURNSTILE_TOKEN_MAX).meta({ description: "The token Cloudflare Turnstile's widget gave the page. Each one works once" }),
  })
  .meta({ description: "POST /api/session: a page's Turnstile token, to be checked with Cloudflare" });
export type SiteSessionRequest = z.input<typeof SiteSessionRequest>;

export const SiteSession = z
  .object({
    token: z.string().min(1).meta({ description: `The site token, for \`${SITE_HEADER}: <token>\` on every call from the page, from the address that asked for it` }),
    expires_at: UnixSeconds.meta({ description: "After this the token counts for nothing: ask for a new one a few minutes before" }),
    ttl_s: z.int().positive().meta({ description: "The token's life, seconds" }),
    limit: z.int().positive().meta({ description: "Calls per window with this token" }),
    window_s: z.int().positive(),
  })
  .meta({ description: "POST /api/session: a site token for sagitta.broker's own pages" });
export type SiteSession = z.output<typeof SiteSession>;
