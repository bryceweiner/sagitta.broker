// The whole box process against fakes: the real Bun.serve on a random port, real TCP, fake RPC upstreams (the box on
// Elysium: its provider endpoint and Kinetiq's, both fakes answering chain 99901), Telegram and Healthchecks. Nothing
// leaves 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { KeyIssued, RateLimited, SiteSession } from "@sagitta/api-types";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { json } from "../src/api/http";
import { SITEVERIFY_URL } from "../src/api/session";
import { type Box, createBox } from "../src/app";
import { loadConfig } from "../src/config";
import { silentLogger } from "../src/log";
import type { BoxModule } from "../src/module";
import { boxPublicClient } from "../src/rpc/viem";
import { sagittaApi } from "../src/sagitta/module";
import { elysiumHandler, eventually, FAKE, type FakeHttpLog, fakeHttpLog, type FakeRpc, fakeRpc, type FakeTelegram, fakeTelegram, tempDir } from "./fakes";

let box: Box;
let official: FakeRpc;
let publicnode: FakeRpc;
let telegram: FakeTelegram;
let hc: FakeHttpLog;
let tmp: ReturnType<typeof tempDir>;
const lifecycle: string[] = [];
/** What Cloudflare's siteverify (a fake: nothing leaves 127.0.0.1) was asked. */
const siteverify: Record<string, string>[] = [];

const testModule: BoxModule = {
  name: "demo",
  migrations: [{ version: 1, name: "demo table", up: "CREATE TABLE demo_rows (id INTEGER PRIMARY KEY) STRICT;" }],
  routes: (router) =>
    router
      .get("/api/demo", () => json({ demo: true }), { cache: "public, max-age=5, s-maxage=10" })
      // a per-caller answer (no-store): the one kind that carries the RateLimit headers
      .get("/api/demo/mine", () => json({ mine: true })),
  chores: () => [{ name: "demo-chore", run: async () => void lifecycle.push("chore") }],
  start: () => void lifecycle.push("start"),
  stop: () => void lifecycle.push("stop"),
};

beforeAll(async () => {
  official = fakeRpc(elysiumHandler);
  publicnode = fakeRpc(elysiumHandler);
  telegram = fakeTelegram();
  hc = fakeHttpLog();
  tmp = tempDir();
  const config = loadConfig({
    BOX_PORT: "0",
    BOX_DATA_DIR: tmp.dir,
    BOX_REVISION: "abc123",
    ELYSIUM_RPC_URL: official.url,
    ELYSIUM_PUBLIC_RPC_URL: publicnode.url,
    TELEGRAM_BOT_TOKEN: FAKE.telegramToken,
    TELEGRAM_OPS_CHAT_ID: "-1001",
    TELEGRAM_API_URL: telegram.url,
    HC_PING_BASE_URL: hc.url,
    HC_PING_KEEPER: FAKE.hcUuid,
    KEEPER_LOOP_MS: "60000",
    TURNSTILE_SECRET_KEY: "0x4AAAAAAA-app-test-secret",
  });
  // every outbound call goes where it went, but siteverify, which answers as Cloudflare would for the site's host
  const fetchFn = async (url: string, init: RequestInit) => {
    if (url !== SITEVERIFY_URL) return fetch(url, init);
    siteverify.push(Object.fromEntries(new URLSearchParams(String(init.body))));
    return Response.json({ success: true, hostname: "sagitta.broker", "error-codes": [] });
  };
  box = await createBox(config, { log: silentLogger, modules: [testModule], fetch: fetchFn, rpcOptions: { probeIntervalMs: 0 }, telegramOptions: { gatherMs: 0 } });
});

afterAll(async () => {
  await box?.stop();
  for (const s of [official, publicnode, telegram, hc]) s?.stop();
  tmp?.cleanup();
});

describe("the box process", () => {
  test("GET /health: 200, CORS *, no-store, names and states only", async () => {
    const res = await fetch(`${box.url}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, service: "sagitta-box", revision: "abc123", network: "mainnet", chain_id: 99_901 });
    expect(body.checks).toMatchObject({ db: "ok", backup: "off" });
    expect((body.upstreams as { name: string }[]).map((u) => u.name)).toEqual(["provider", "kinetiq"]);
    const text = JSON.stringify(body);
    for (const v of [FAKE.telegramToken, FAKE.hcUuid, official.url, "127.0.0.1"]) expect(text).not.toContain(v);
  });

  test("/api/rpc is a plain 404, the same answer as a path the box never served", async () => {
    // each from its own address: the front gate counts unknown paths too, 2 a minute without a key
    let n = 20;
    const ask = (path: string, method: string) =>
      fetch(`${box.url}${path}`, {
        method,
        headers: { "content-type": "application/json", "cf-connecting-ip": `192.0.2.${n++}` },
        ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "eth_chainId", params: [] }) } : {}),
      });
    for (const method of ["POST", "GET", "OPTIONS"]) {
      const [rpc, never] = await Promise.all([ask("/api/rpc", method), ask("/api/never-served", method)]);
      expect(rpc.status, method).toBe(404);
      expect(await rpc.text(), method).toBe(await never.text());
      const headers = (r: Response) => [...r.headers.keys()].filter((k) => k !== "date" && !k.startsWith("ratelimit")).sort();
      expect(headers(rpc), method).toEqual(headers(never));
    }
  });

  test("the box's own reads reach the upstream with our User-Agent", async () => {
    const client = boxPublicClient(box.deps.rpc, box.deps.config, "api");
    expect(client.chain.id).toBe(99_901);
    expect(await client.getChainId()).toBe(99_901);
    expect([...official.calls, ...publicnode.calls].some((c) => c.method === "eth_chainId" && c.userAgent?.startsWith("sagitta-box/"))).toBe(true);
  });

  test("viem reads through the box's routing", async () => {
    const client = boxPublicClient(box.deps.rpc, box.deps.config, "api");
    expect(await client.getBlockNumber()).toBe(4096n);
    expect(await client.getChainId()).toBe(99_901);
  });

  test("modules plug in: migrations under their own scope, routes, chores, lifecycle", async () => {
    const res = await fetch(`${box.url}/api/demo`);
    expect(await res.json()).toEqual({ demo: true });
    expect(res.headers.get("cache-control")).toBe("public, max-age=5, s-maxage=10");
    expect(box.deps.db.query("SELECT scope, version FROM _migrations ORDER BY scope, version").all()).toEqual([
      { scope: "box", version: 1 },
      { scope: "box", version: 2 },
      { scope: "box", version: 3 },
      { scope: "box", version: 4 },
      { scope: "box", version: 5 },
      { scope: "demo", version: 1 },
    ]);
    expect(box.router.list().map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /health",
      "GET /api/keys/challenge",
      "POST /api/keys",
      "DELETE /api/keys",
      "POST /api/session",
      "GET /api/demo",
      "GET /api/demo/mine",
    ]);
    await eventually(() => lifecycle.includes("chore"));
    expect(lifecycle[0]).toBe("start");
  });

  test("the keeper's first round ran: recorded, chain head stored, Healthchecks pinged", async () => {
    await eventually(() => hc.hits.length > 0);
    expect(hc.hits[0]?.path).toBe(`/${FAKE.hcUuid}`);
    // each lane records its own rounds: chain-head's lane ran once (KEEPER_LOOP_MS is a minute)
    expect(box.deps.db.query("SELECT COUNT(*) AS n FROM keeper_rounds WHERE ok = 1 AND lane = 'chain-head'").get()).toEqual({ n: 1 });
    expect(box.deps.kv.getJson<{ block: number }>("chain.head")?.block).toBe(4096);
    const health = (await (await fetch(`${box.url}/health`)).json()) as { checks: { keeper: string } };
    expect(health.checks.keeper).toBe("ok");
  });

  test("ops alerts reach the ops chat through the batched sender", async () => {
    box.deps.alerts.warn({ headline: "integration alert", todo: "No action needed." });
    await eventually(() => telegram.messages.length > 0);
    expect(telegram.messages[0]).toMatchObject({ chatId: "-1001", text: "[mainnet] Watch: integration alert\nNo action needed." });
  });

  test("unknown paths are 404 no-store", async () => {
    const res = await fetch(`${box.url}/nope`);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("the front gate over real TCP: 2 calls a minute per caller without a key, the site's budget for a site token, exemptions", async () => {
    const from = (ip: string, extra: Record<string, string> = {}) => ({ headers: { "cf-connecting-ip": ip, ...extra } });
    const a = await fetch(`${box.url}/api/demo/mine`, from("198.51.100.20"));
    expect(a.status).toBe(200);
    expect(a.headers.get("ratelimit-limit")).toBe("2");
    expect(a.headers.get("ratelimit-policy")).toBe("2;w=60");
    // a public answer the edge may keep carries none, though it counts
    const shared = await fetch(`${box.url}/api/demo`, from("198.51.100.20"));
    expect(shared.status).toBe(200);
    expect(shared.headers.get("ratelimit-remaining")).toBeNull();
    const over = await fetch(`${box.url}/api/demo`, from("198.51.100.20"));
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(over.headers.get("access-control-expose-headers")).toContain("Retry-After");
    expect(RateLimited.parse(await over.json())).toMatchObject({ tier: "external", limit: 2 });
    // the site's Origin alone buys nothing
    expect((await fetch(`${box.url}/api/demo/mine`, from("198.51.100.20", { origin: "https://sagitta.broker" }))).status).toBe(429);
    // the same address with a site token from a passed Turnstile check: the site's budget
    const minted = await fetch(`${box.url}/api/session`, { method: "POST", ...from("198.51.100.20", { origin: "https://sagitta.broker", "content-type": "application/json" }), body: JSON.stringify({ turnstile: "0.page-token" }) });
    expect(minted.status).toBe(200);
    const session = SiteSession.parse(await minted.json());
    expect(siteverify).toEqual([{ secret: "0x4AAAAAAA-app-test-secret", response: "0.page-token", remoteip: "198.51.100.20" }]);
    const site = await fetch(`${box.url}/api/demo/mine`, from("198.51.100.20", { "x-sagitta-site": session.token }));
    expect(site.status).toBe(200);
    expect(site.headers.get("ratelimit-limit")).toBe("300");
    // from another address the token is worth nothing, and the answer asks for a new one
    const moved = await fetch(`${box.url}/api/demo/mine`, from("198.51.100.30", { "x-sagitta-site": session.token }));
    expect(moved.headers.get("ratelimit-limit")).toBe("2");
    expect(moved.headers.get("x-sagitta-site")).toBe("refresh");
    // never counted
    for (let i = 0; i < 5; i++) expect((await fetch(`${box.url}/health`, from("198.51.100.20"))).status).toBe(200);
  });

  test("a free key over real TCP: challenge, sign, issue, and 30 calls a minute with it", async () => {
    const me = privateKeyToAccount(generatePrivateKey());
    const ip = { "cf-connecting-ip": "198.51.100.21" };
    const challenge = (await (await fetch(`${box.url}/api/keys/challenge?address=${me.address}`, { headers: ip })).json()) as { message: string };
    const res = await fetch(`${box.url}/api/keys`, {
      method: "POST",
      headers: { ...ip, "content-type": "application/json" },
      body: JSON.stringify({ address: me.address, message: challenge.message, signature: await me.signMessage({ message: challenge.message }) }),
    });
    expect(res.status).toBe(200);
    const issued = KeyIssued.parse(await res.json());
    expect(issued).toMatchObject({ limit: 30, window_s: 60 });
    // this IP's own budget is spent on the two key calls; the key has its own
    expect((await fetch(`${box.url}/api/demo`, { headers: ip })).status).toBe(429);
    const keyed = await fetch(`${box.url}/api/demo/mine`, { headers: { ...ip, authorization: `Bearer ${issued.key}` } });
    expect(keyed.status).toBe(200);
    expect(keyed.headers.get("ratelimit-limit")).toBe("30");
    expect(keyed.headers.get("ratelimit-remaining")).toBe("29");
  });

  test("in-process callers never pass the gate: the keeper, the RPC routing and module code", async () => {
    // 127.0.0.1 (no CF-Connecting-IP) has spent its 2 calls over HTTP on /api/demo and /nope by now
    expect((await fetch(`${box.url}/api/demo`)).status).toBe(429);
    const client = boxPublicClient(box.deps.rpc, box.deps.config, "indexer");
    for (let i = 0; i < 5; i++) expect(await client.getBlockNumber()).toBe(4096n);
    for (let i = 0; i < 5; i++) expect(await box.deps.rpc.call("eth_chainId", [], { priority: "keeper" })).toBe("0x1863d");
    expect((await box.keeper.runOnce()).ok).toBe(true);
    // the API's data read in-process, as the OG cards will: no request, so nothing to count
    const api = sagittaApi(box.deps, () => null);
    for (let i = 0; i < 5; i++) expect((await api.snapshot()).markets).toEqual([]);
    // its own timeout: a loaded machine runs the keeper's whole first round past bun's default 5 s
  }, 30_000);

  test("stop closes the server, stops modules and the keeper", async () => {
    await box.stop();
    expect(lifecycle.at(-1)).toBe("stop");
    expect(await fetch(`${box.url}/health`).catch(() => "closed")).toBe("closed");
    expect(box.keeper.status().running).toBe(false);
  });
});
