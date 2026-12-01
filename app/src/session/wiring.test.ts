// The app's own wiring of the site session: the page's one session (./index.ts) sends its token to the API and nowhere
// else. The chain transport the reads and the wallet use (wallet/chain.ts) calls the network's public endpoints with
// nothing of ours: no site token, no header but the content type, no credentials, no referrer. The session config names
// Turnstile's script the way the builds check it. Turnstile's browser loader is replaced (it needs a DOM) and fetch is a
// fake: nothing reaches a network.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { ELYSIUM } from "@sagitta/config/elysium";
import { createPublicClient } from "viem";
import { TURNSTILE_HEAD, TURNSTILE_LOAD_URL as BUILD_LOAD_URL, TURNSTILE_SCRIPT as BUILD_SCRIPT, TURNSTILE_TEST_SITE_KEY } from "../../scripts/build-mode";
import { API_URL, CHAIN_RPCS, TURNSTILE_LOAD_URL, TURNSTILE_SCRIPT, TURNSTILE_SITE_KEY } from "../config";

const keys: string[] = [];
let warmed = 0;
mock.module("./turnstile", () => ({
  turnstileToken: async (siteKey: string) => {
    keys.push(siteKey);
    return "XXXX.DUMMY.TOKEN.XXXX";
  },
  warmTurnstile: () => void warmed++,
}));

type Seen = { url: string; site: string | null; headers: string[]; credentials: RequestCredentials | undefined; referrerPolicy: ReferrerPolicy | undefined };
const seen: Seen[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).replace(/\/$/, "");
    const headers = new Headers(init?.headers);
    seen.push({ url, site: headers.get("x-sagitta-site"), headers: [...headers.keys()].sort(), credentials: init?.credentials, referrerPolicy: init?.referrerPolicy });
    if (url === `${API_URL}/api/session`) return Response.json({ token: "page-token", expires_at: 2_000_000_000, ttl_s: 1_800, limit: 300, window_s: 60 });
    if (url === `${API_URL}/api/price`) return Response.json({ hypeUsd: 3_000, at: 1 });
    const body = JSON.parse(String(init?.body)) as { id: number } | { id: number }[];
    const one = (b: { id: number }) => ({ jsonrpc: "2.0", id: b.id, result: "0x2a" });
    return Response.json(Array.isArray(body) ? body.map(one) : one(body));
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("the page's session", () => {
  test("unbuilt code carries Cloudflare's always-pass test key, and the script both sides name", () => {
    expect(TURNSTILE_SITE_KEY).toBe(TURNSTILE_TEST_SITE_KEY);
    expect(TURNSTILE_SCRIPT).toBe(BUILD_SCRIPT);
    expect(TURNSTILE_SCRIPT).toBe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
    // index.html preloads the very URL the loader asks for, or the preload is wasted
    expect(TURNSTILE_LOAD_URL).toBe(BUILD_LOAD_URL);
    expect(TURNSTILE_HEAD).toContain(`href="${BUILD_LOAD_URL.replace(/&/g, "&amp;")}"`);
    expect(TURNSTILE_HEAD).toContain('<link rel="preconnect" href="https://challenges.cloudflare.com" />');
  });

  test("unbuilt code reads mainnet's public endpoint: Elysium's own", () => {
    expect(CHAIN_RPCS).toEqual([ELYSIUM.publicRpc]);
  });

  test("started, it runs Turnstile with the build's key; the token goes to the API, never to a chain endpoint", async () => {
    const { site, siteFetch } = await import("./index");
    const { elysium, transport } = await import("../wallet/chain");
    site.start();
    await site.ready();
    expect(keys).toEqual([TURNSTILE_SITE_KEY]);
    // the script starts loading as the session starts
    expect(warmed).toBe(1);
    expect(site.status).toBe("ready");
    await siteFetch(`${API_URL}/api/price`);
    const client = createPublicClient({ chain: elysium, transport: transport() });
    expect(await client.getChainId()).toBe(42);
    expect(seen.map(({ url, site }) => ({ url, site }))).toEqual([
      { url: `${API_URL}/api/session`, site: null },
      { url: `${API_URL}/api/price`, site: "page-token" },
      { url: ELYSIUM.publicRpc, site: null },
    ]);
    // the chain call: viem's content type and nothing else, no cookies, no referrer
    expect(seen.at(-1)).toMatchObject({ headers: ["content-type"], credentials: "omit", referrerPolicy: "no-referrer" });
  });
});
