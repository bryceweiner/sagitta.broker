// The Sagitta endpoints against api-types: every answer parses with its route's schema and round-trips with no field
// the schema does not know, with the route's Cache-Control. The fold-only half serves an indexer store built from the
// indexer's fixture chain; the live half serves the SDK's fake world (live views). POST /api/prove's builds are in
// sagitta-v4.test.ts.

import { buildOpenApi } from "@sagitta/api-types/openapi";
import { describe, expect, test } from "bun:test";
import {
  ARENA_RESPONSES,
  ARENA_VIEWS,
  DeploymentResponse,
  ErrorBody,
  FeedResponse,
  MarketsResponse,
  RefResponse,
  RunnersResponse,
  SearchResponse,
  TokenList,
  WinnersResponse,
  PortfolioResponse,
  ProofsDueResponse,
  routes,
  type ArenaKind,
} from "@sagitta/api-types";
import { ActiveResponse, MarketBoard, MarketStatsResponse, WalletsResponse } from "@sagitta/api-types";
import { Indexer, migrate, openDb, SAGITTA_MIGRATIONS, SagittaPlugin, silentLogger, type Database } from "@sagitta/indexer";
import { getAddress } from "viem";
import type { z } from "zod";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { createLogger } from "../src/log";
import { SagittaApi, type ApiDeployment } from "../src/sagitta/context";
import { sagittaRoutes } from "../src/sagitta/module";
import { FakeUpstream } from "../../indexer/test/fake-chain";
import { A, storyChain, storyContracts } from "../../indexer/test/sagitta-story";
import { DEPLOYMENT, give, marketModel, world } from "../../../packages/sdk/test/fake-sagitta";

const quiet = createLogger({ level: "error", sink: () => {} });
const T_NOW = 1_793_000_200_000;

async function storyDb(): Promise<Database> {
  const chain = storyChain();
  const db = openDb();
  const ix = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts: storyContracts() })], log: silentLogger, confirmations: 5 });
  ix.use(new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper] }));
  await ix.syncToHead();
  await ix.tick();
  return db;
}

const STORY_DEPLOYMENT: ApiDeployment = {
  chainId: 31_337,
  weth: "0x00000000000000000000000000000000000000e1",
  core: { timelock: "0x00000000000000000000000000000000000000c1", burnVault: A.burnVault, registry: A.registry, marketImpl: A.marketImpl, factory: A.factory, sideImpl: A.sideImpl },
  governance: { guardian: "0x00000000000000000000000000000000000000ad" },
};

function serve(api: SagittaApi) {
  const router = new Router(quiet);
  sagittaRoutes(router, api);
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await router.handle(new Request(`http://box${path}`, init), "127.0.0.1");
    const text = await res.text();
    const isJson = (res.headers.get("content-type") ?? "").includes("json");
    return { status: res.status, cache: res.headers.get("cache-control"), body: isJson && text ? (JSON.parse(text) as unknown) : null, text };
  };
  return { router, call };
}

/** Parses, and parses back to the same JSON: no field the schema does not know. */
function strict<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.parse(body);
  expect(JSON.parse(JSON.stringify(parsed))).toEqual(body as never);
  return parsed;
}

describe("Sagitta API on the indexer's fold (no chain access)", async () => {
  const db = await storyDb();
  const api = new SagittaApi({ db: () => db, deployment: STORY_DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), exclude: [A.keeper], now: () => T_NOW, log: quiet });
  const { call, router } = serve(api);

  test("/api/markets: both markets with their series, from the fold", async () => {
    const r = await call("/api/markets");
    expect(r.status).toBe(200);
    expect(r.cache).toBe(routes.getMarkets.cache);
    const body = strict(MarketsResponse, r.body);
    expect(body.chain_id).toBe(31_337);
    const [pool, feed] = body.markets;
    expect(pool).toMatchObject({ kind: "pool", ticker: "PONS", status: "frozen", mint_open: false, mint_closed: "frozen", category: "memecoin" });
    expect(pool!.up.pot_hype).toBeCloseTo(0.011, 9);
    expect(pool!.series.length).toBe(3);
    expect(feed).toMatchObject({ kind: "feed", manipulation_cost_hype: null, ticker: "ETH", status: "active", category: "crypto", feed: { feed_class: "crypto", closed: false } });
  });

  test("/api/feed: all, one market, one wallet", async () => {
    const all = strict(FeedResponse, (await call("/api/feed")).body);
    expect(all.events.map((e) => e.kind)).toContain("refund");
    // epoch rolls and conversions are public feed kinds (api-types FEED_KINDS, P2.5); the rest stay internal
    expect(all.events.every((e) => !["seed", "skip", "retire", "freeze", "collect"].includes(e.kind))).toBe(true);
    expect(all.events.map((e) => e.kind)).toEqual(expect.arrayContaining(["roll", "convert"]));
    const rebal = all.events.find((e) => e.kind === "rebalance")!;
    expect(rebal.paid).toEqual({ from: 1, to: 0, amount: String(10n ** 16n) });
    const refund = all.events.find((e) => e.kind === "refund")!;
    expect(refund.reason).toBe("reading lost");
    const w = strict(FeedResponse, (await call(`/api/feed?w=${A.alice}&n=3`)).body);
    expect(w.events.length).toBe(3);
    const bad = await call("/api/feed?m=nope");
    expect(bad.status).toBe(400);
    strict(ErrorBody, bad.body);
    expect(bad.cache).toBe("no-store");
  });

  test("/api/winners: the win, the loss on the boards, the referral board", async () => {
    const r = await call("/api/winners");
    expect(r.cache).toBe(routes.getWinners.cache);
    const body = strict(WinnersResponse, r.body);
    expect(body.count).toBe(1);
    expect(body.wins[0]).toMatchObject({ kind: "exit", ticker: "PONS", category: "memecoin", cost_hype: 0.025, out_hype: 0.0288 });
    expect(body.wins[0]!.wallet.toLowerCase()).toBe(A.alice);
    expect(body.boards.all.map((b) => b.wallet.toLowerCase()).sort()).toEqual([A.alice, A.carol, A.erin].sort());
    expect(body.refs.all[0]).toMatchObject({ earned_hype: 0.0004, deposits: 1, referred_wallets: 1 });
    expect(body.race.live).toBeNull();
    expect(body.race.rolling).not.toBeNull();
  });

  test("/api/ref", async () => {
    const body = strict(RefResponse, (await call(`/api/ref?w=${A.carol}`)).body);
    expect(body).toMatchObject({ referrals: 1, deposits: String(10n ** 17n), earned: String(4n * 10n ** 14n) });
    expect(body.recent.length).toBe(1);
  });

  test("/api/leaders: holders, stats, activity; top wallets without a price (their USD figures null, never a 500)", async () => {
    const m = strict(MarketBoard, (await call(`/api/leaders?m=${A.market}`)).body);
    expect(m.sides[0].map((h) => h.owner.toLowerCase())).toEqual([A.alice]);
    expect(m.sides[0][0]!.valueUsd).toBeNull();
    const stats = strict(MarketStatsResponse, (await call("/api/leaders?markets=168")).body);
    expect(stats.hours).toBe(168);
    expect(stats.markets.map((x) => x.market.toLowerCase())).toContain(A.market);
    strict(ActiveResponse, (await call("/api/leaders?active=0")).body);
    const top = await call("/api/leaders");
    expect(top.status).toBe(200);
    const wallets = strict(WalletsResponse, top.body);
    expect(wallets.wallets.length).toBeGreaterThan(0);
    for (const w of wallets.wallets) {
      expect(w.valueUsd).toBeNull();
      if (w.biggest) expect(w.biggest.valueUsd).toBeNull();
    }
  });

  test("/api/deployment, /tokenlist.json, /api (the document)", async () => {
    const d = strict(DeploymentResponse, (await call("/api/deployment")).body);
    expect(d).toMatchObject({ available: true, reason: null, versions: [{ version: 1, live: true, sunset: false, paused: false, markets: 2 }] });
    const tl = strict(TokenList, (await call("/tokenlist.json")).body);
    expect(tl.tokens.length).toBe(5);
    expect(tl.tokens.find((t) => t.address.toLowerCase() === A.down1)?.symbol).toBe("PONSDN1");
    const doc = await call("/api?spec=1");
    expect((doc.body as { openapi: string }).openapi).toStartWith("3.1");
    const html = await call("/api");
    expect(html.text).toContain("swagger");
  });

  test("/api serves the reference built once, and sends any other query to its canonical form", async () => {
    const { REFERENCE } = await import("../src/sagitta/reads");
    // the same prebuilt text every time, by query or by Accept
    expect((await call("/api?spec=1")).text).toBe(REFERENCE.json);
    expect((await call("/api", { headers: { accept: "application/json" } })).text).toBe(REFERENCE.json);
    expect((await call("/api")).text).toBe(REFERENCE.html);
    expect(JSON.parse(REFERENCE.json)).toEqual(buildOpenApi());
    // cache-busting queries cost a redirect, never a build: to ?spec=1 when they ask for the spec, else to /api
    for (const [q, to] of [
      ["?spec=2", "/api?spec=1"],
      ["?spec=1&x=1", "/api?spec=1"],
      ["?spec", "/api?spec=1"],
      ["?ui=1", "/api"],
      ["?nocache=8f3a", "/api"],
    ] as const) {
      const res = await router.handle(new Request(`http://box/api${q}`), "127.0.0.1");
      expect(res.status, q).toBe(301);
      expect(res.headers.get("location"), q).toBe(to);
      expect(res.headers.get("cache-control"), q).toContain("s-maxage");
      expect(await res.text(), q).toBe("");
    }
    // HEAD: the headers alone
    const head = await router.handle(new Request("http://box/api?spec=1", { method: "HEAD" }), "127.0.0.1");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("application/json");
    expect(await head.text()).toBe("");
  });

  test("/api/proofs-due: nothing due on a chain with no v4 market; each market row carries its accrued burn", async () => {
    const r = await call("/api/proofs-due");
    expect(r.status).toBe(200);
    expect(r.cache).toBe(routes.getProofsDue.cache);
    expect(strict(ProofsDueResponse, r.body)).toEqual({ at: T_NOW, proofs_due: [], burn_grid: null });
    const board = strict(MarketsResponse, (await call("/api/markets")).body);
    expect(board.markets.find((x) => x.market.toLowerCase() === A.market)).toMatchObject({ status: "frozen", accrued_burn_hype: 0.0001 });
  });

  test("/api/portfolio: the wallet's holdings from the indexer at the board's NAV, its referrer; no chain, so no live ETH", async () => {
    const r = await call(`/api/portfolio?wallet=${A.alice}`);
    expect(r.status).toBe(200);
    expect(r.cache).toBe(routes.getPortfolio.cache);
    const p = strict(PortfolioResponse, r.body);
    expect(p.positions.map((x) => [x.ticker, x.side, Number(x.shares) / 1e18, x.current])).toEqual([["PONS", "UP", 2, true]]);
    expect(p.positions[0]!.worth_hype).toBeCloseTo(p.positions[0]!.value_hype * 0.96, 12);
    // the same figure the largest-wallets board ranks by
    expect(p.totals.positions_hype).toBeCloseTo(p.positions[0]!.worth_hype, 12);
    expect(p).toMatchObject({ hype: null, owed: null, block: expect.any(Number) });
    expect((await call("/api/portfolio?wallet=nope")).status).toBe(400);
  });

  test("/api/arena GET views (hidden, still served): board, who, list, keeper", async () => {
    for (const [path, view] of [
      ["/api/arena", "board"],
      [`/api/arena?who=${A.alice}`, "who"],
      ["/api/arena?list=1", "list"],
      ["/api/arena?keeper=1", "keeper"],
    ] as const) {
      const r = await call(path);
      expect(r.status, path).toBe(200);
      expect(r.cache, path).toBe(routes.getArena.cache[view]);
      strict(ARENA_VIEWS[view] as z.ZodType, r.body);
    }
    const who = ARENA_VIEWS.who.parse((await call(`/api/arena?who=${A.alice}`)).body);
    expect(who.positions.map((p) => [p.ticker, p.side, p.units])).toEqual([["PONS", "UP", 2]]);
    const keeper = ARENA_VIEWS.keeper.parse((await call("/api/arena?keeper=1")).body);
    expect(keeper.markets.find((x) => x.market.toLowerCase() === A.market)).toMatchObject({ status: "frozen", accrued_burn_hype: 0.0001, reclaim: [] });
  });

  test("search and runners on a chain no token service covers: 200, empty, with the reason; unknown kinds 400; prove refuses", async () => {
    for (const [p, schema] of [["/api/search?q=pons", SearchResponse], ["/api/runners", RunnersResponse]] as const) {
      const r = await call(p);
      expect(r.status, p).toBe(200);
      const body = strict(schema as z.ZodType, r.body) as { error?: string };
      expect(body.error, p).toBe("no token data for this chain");
    }
    const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    // the dropped kinds (Park's, and create-pool and seed-pool) are no kinds at all
    for (const kind of ["create-pool", "seed-pool"]) {
      const r = await post("/api/arena", { kind, payer: A.alice, mint: A.coin, pool: A.coin, hype: 0.1 });
      expect(r.status, kind).toBe(400);
      expect((r.body as { error: string }).error, kind).toContain("unknown kind");
    }
    expect((await post("/api/arena", { kind: "park", payer: A.alice, vault: "x", hype: 0.1 })).status).toBe(400);
    expect((await post("/api/arena", { kind: "nope" })).status).toBe(400);
    expect((await post("/api/arena", { kind: "buy", payer: A.alice, market: "PONS", side: "up", hype: 0.01 })).status).toBe(400);
    // the arena's prove kind is POST /api/prove's own: the same refusal
    expect((await post("/api/arena", { kind: "prove", payer: A.alice, market: "PONS" })).status).toBe(400);
    expect((await post("/api/prove", { nope: 1 })).status).toBe(400);
    const pool = await post("/api/prove", { payer: A.alice, market: "PONS" });
    expect(pool.status).toBe(400);
    expect(strict(ErrorBody, pool.body).error).toContain("not a v4 market");
  });
});

describe("Sagitta API live (the SDK's fake world)", () => {
  const w = world();
  const m = w.addMarket(marketModel(1));
  const payer = "0x00000000000000000000000000000000000a11ce" as const;
  give(m, m.epochs[0][0]!.token, payer, 10n ** 21n);
  m.owed.set(payer, 5n * 10n ** 15n);
  const client = { ...w.chain.client, getBalance: async () => 10n ** 19n } as never;
  const db = openDb();
  migrate(db, "sagitta", SAGITTA_MIGRATIONS);
  db.query(
    `INSERT INTO market (address, kind, source, coin, up_token, down_token, up_on_rise, feed_class, fee, symbol, up_symbol, up_name, down_symbol, down_name, version,
       factory, created_block, created_at, created_tx) VALUES (?, 0, ?, ?, ?, ?, 1, 0, 10000, 'PONS', 'PONSUP', 'Pons 100× UP', 'PONSDN', 'Pons 100× DOWN', 1, ?, 1, 1700000000, ?)`,
  ).run(m.address.toLowerCase(), m.source.toLowerCase(), m.coin.toLowerCase(), m.epochs[0][0]!.token.toLowerCase(), m.epochs[1][0]!.token.toLowerCase(), DEPLOYMENT.core.factory.toLowerCase(), `0x${"ab".repeat(32)}`);
  db.query("INSERT INTO balance (token, account, amount) VALUES (?, ?, ?)").run(m.epochs[0][0]!.token.toLowerCase(), payer, String(10n ** 21n));
  db.query("INSERT INTO side_token (token, market, side, epoch, created_block) VALUES (?, ?, 0, 0, 1), (?, ?, 1, 0, 1)").run(
    m.epochs[0][0]!.token.toLowerCase(),
    m.address.toLowerCase(),
    m.epochs[1][0]!.token.toLowerCase(),
    m.address.toLowerCase(),
  );
  const api = new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: DEPLOYMENT.chainId, client, memo: new Memo(), now: () => 1_700_000_100_000, log: quiet });
  const { call } = serve(api);
  const post = (body: unknown) => call("/api/arena", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

  test("/api/portfolio reads the wallet's ETH and each market's owed ETH live, in one batch", async () => {
    const p = strict(PortfolioResponse, (await call(`/api/portfolio?wallet=${payer}`)).body);
    expect(p.hype).toBe(10);
    expect(p.owed).toEqual([{ market: getAddress(m.address), ticker: "PONS", wei: String(5n * 10n ** 15n), hype: 0.005 }]);
    // this store folds no position (the fold half covers holdings): the equity is the live ETH and owed ETH
    expect(p.totals.equity_hype).toBeCloseTo(10 + 0.005 + p.totals.positions_hype, 9);
  });

  test("/api/markets reads the market live, with its gate", async () => {
    const body = strict(MarketsResponse, (await call("/api/markets")).body);
    expect(body.markets[0]).toMatchObject({ kind: "pool", ticker: "PONS", status: "active", mint_open: true, mint_closed: null });
    expect(body.markets[0]!.up.pot_hype).toBe(3);
  });

  test("who and keeper views read the chain", async () => {
    const who = strict(ARENA_VIEWS.who, (await call(`/api/arena?who=${payer}`)).body);
    expect(who).toMatchObject({ hype: 10, owed_hype: 0.005 });
    expect(who.positions[0]).toMatchObject({ side: "UP", units: 1000 });
    const k = strict(ARENA_VIEWS.keeper, (await call("/api/arena?keeper=1")).body);
    expect(k.markets[0]).toMatchObject({ lost: false, silent: false, retire: false, barrier: m.lastTime + 5 });
  });

  for (const [kind, body] of [
    ["buy", { kind: "buy", payer, market: "PONS", side: "up", hype: "0.01", referrer: "0x00000000000000000000000000000000000ca201" }],
    ["sell", { kind: "sell", payer, market: m.address, side: "UP", pct: 50 }],
    ["execute", { kind: "execute", payer, market: "pons", max: 8 }],
    ["poke", { kind: "poke", payer, market: "PONSUP" }],
    ["claim", { kind: "claim", payer }],
  ] as const) {
    test(`POST ${kind}: built, verified on chain and wired`, async () => {
      const r = await post(body);
      expect(r.status, r.text).toBe(200);
      expect(r.cache).toBe("no-store");
      const out = strict(ARENA_RESPONSES[kind as ArenaKind] as z.ZodType, r.body) as { tx: { to: string; chainId: number; value: string } };
      expect(out.tx.chainId).toBe(DEPLOYMENT.chainId);
      expect(out.tx.to.toLowerCase()).toBe(m.address.toLowerCase());
      if (kind === "buy") expect(out.tx.value).toBe(String(10n ** 16n));
    });
  }

  test("POST refusals: retire before a sunset, a payee the guard refuses, nothing owed, too little ETH", async () => {
    expect((await post({ kind: "retire", payer, market: "PONS" })).status).toBe(400);
    const guarded = await post({ kind: "buy", payer, market: "PONS", side: "UP", hype: 0.01, recipient: m.address });
    expect(guarded.status).toBe(400);
    expect((guarded.body as { error: string }).error).toMatch(/payee|refus|market/i);
    expect((await post({ kind: "claim", payer: "0x00000000000000000000000000000000000000bb" })).status).toBe(400);
    expect((await post({ kind: "buy", payer, market: "PONS", side: "UP", hype: 100 })).status).toBe(400);
  });
});
