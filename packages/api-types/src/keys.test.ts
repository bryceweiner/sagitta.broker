import { describe, expect, test } from "bun:test";
import { ALLOWED_HEADERS, API_KEY_PATTERN, API_KEY_SHOWN, ApiKeyPrefix, EXPOSED_HEADERS, isKeyPath, isLimitExempt, isSessionPath, LIMIT_EXEMPT, RateLimited, SITE_DEFAULTS, SITE_HEADER, SiteSessionRequest, TIER_DEFAULTS, TURNSTILE_TOKEN_MAX } from "./keys";
import { ErrorBody } from "./primitives";

describe("the exemption list", () => {
  test("is exactly /health, the reference and its spec, and the link-preview routes", () => {
    expect([...LIMIT_EXEMPT]).toEqual(["/health", "/api", "/api/og", "/api/page"]);
  });

  test("covers GET and HEAD on those paths, with any query or a trailing slash", () => {
    for (const path of LIMIT_EXEMPT) {
      expect(isLimitExempt("GET", path), path).toBe(true);
      expect(isLimitExempt("HEAD", path), path).toBe(true);
      expect(isLimitExempt("get", `${path}/`), path).toBe(true);
    }
  });

  test("covers every CORS preflight, and nothing else", () => {
    expect(isLimitExempt("OPTIONS", "/api/markets")).toBe(true);
    expect(isLimitExempt("OPTIONS", "/api/arena")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api"],
      ["POST", "/api/og"],
      ["DELETE", "/health"],
      ["GET", "/api/markets"],
      ["GET", "/api/feed"],
      ["GET", "/api/og/extra"],
      ["GET", "/healthz"],
      ["GET", "/api/pages"],
      ["GET", "/"],
      ["GET", "/api/keys/challenge"],
      ["GET", "/tokenlist.json"],
    ] as const) {
      expect(isLimitExempt(method, path), `${method} ${path}`).toBe(false);
    }
  });

  test("the key endpoints are recognised, and nothing that merely starts like them", () => {
    expect(isKeyPath("/api/keys")).toBe(true);
    expect(isKeyPath("/api/keys/")).toBe(true);
    expect(isKeyPath("/api/keys/challenge")).toBe(true);
    expect(isKeyPath("/api/keyset")).toBe(false);
    expect(isKeyPath("/api/markets")).toBe(false);
  });
});

describe("site sessions", () => {
  test("the session path is recognised exactly, and is no exemption", () => {
    expect(isSessionPath("/api/session")).toBe(true);
    expect(isSessionPath("/api/session/")).toBe(true);
    expect(isSessionPath("/api/sessions")).toBe(false);
    expect(isSessionPath("/api/session/x")).toBe(false);
    expect(isLimitExempt("POST", "/api/session")).toBe(false);
    expect(isLimitExempt("GET", "/api/session")).toBe(false);
  });

  test("a browser may send the site token and read the refresh hint", () => {
    expect(SITE_HEADER).toBe("X-Sagitta-Site");
    expect(ALLOWED_HEADERS).toContain(SITE_HEADER);
    expect(EXPOSED_HEADERS).toContain(SITE_HEADER);
  });

  test("defaults: 300 a window per token, a per-IP ceiling above it, a small budget for new sessions, 30-minute tokens", () => {
    expect(TIER_DEFAULTS.site).toBe(300);
    expect(SITE_DEFAULTS.perIp).toBeGreaterThan(TIER_DEFAULTS.site);
    expect(SITE_DEFAULTS.sessionsPerIp).toBe(20);
    expect(SITE_DEFAULTS.ttlS).toBe(1_800);
  });

  test("a Turnstile token: present, at most 2,048 characters", () => {
    expect(SiteSessionRequest.safeParse({ turnstile: "x" }).success).toBe(true);
    expect(SiteSessionRequest.safeParse({ turnstile: "" }).success).toBe(false);
    expect(SiteSessionRequest.safeParse({ turnstile: "x".repeat(TURNSTILE_TOKEN_MAX + 1) }).success).toBe(false);
    expect(SiteSessionRequest.safeParse({}).success).toBe(false);
  });
});

describe("keys and the 429 body", () => {
  test("a key is sk_sag_ and 43 base64url characters; only its first 15 characters are ever shown", () => {
    const key = "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw";
    expect(API_KEY_PATTERN.test(key)).toBe(true);
    expect(API_KEY_PATTERN.test(`${key}x`)).toBe(false);
    expect(API_KEY_PATTERN.test(key.replace("sk_sag_", "sk_xxx_"))).toBe(false);
    expect(ApiKeyPrefix.safeParse(key.slice(0, API_KEY_SHOWN)).success).toBe(true);
    expect(ApiKeyPrefix.safeParse(key).success).toBe(false);
  });

  test("the defaults: 2 a minute without a key, 30 with one", () => {
    expect(TIER_DEFAULTS.external).toBe(2);
    expect(TIER_DEFAULTS.key).toBe(30);
    expect(TIER_DEFAULTS.site).toBeGreaterThan(TIER_DEFAULTS.key);
  });

  test("every 429 body is also an error body", () => {
    const body = { error: "rate limited", tier: "external", limit: 2, window_s: 60, retry_after_s: 12, keys: "https://docs.sagitta.broker/agents/#api-keys" };
    expect(RateLimited.parse(body)).toEqual(body as never);
    expect(ErrorBody.safeParse(body).success).toBe(true);
    expect(RateLimited.safeParse({ error: "slow down" }).success).toBe(true);
  });
});
