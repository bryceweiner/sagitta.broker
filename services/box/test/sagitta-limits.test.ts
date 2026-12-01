// What keeps the Sagitta API whole and cheap: the boards, races, referral totals and activity see every row however
// many there are, a proof's chain reads are charged to the caller's IP, the fold closes mints on a blocked coin or a
// feed turned off, and the indexer module binds its store to the deployment (a staging redeploy is wiped and rebuilt,
// with an alert).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ErrorBody, RefResponse, WinnersResponse, ActiveResponse, ARENA_RESPONSES } from "@sagitta/api-types";
import { STAGING_DEPLOYMENT, STAGING_START } from "@sagitta/config/deployments/46630";
import { Indexer, migrate, openDb, registryState, SAGITTA_MIGRATIONS, SagittaPlugin, silentLogger, storeBinding, type Database } from "@sagitta/indexer";
import { HttpError } from "../src/api/http";
import { Memo } from "../src/api/memo";
import { WindowLimiter } from "../src/api/ratelimit";
import { Router } from "../src/api/router";
import type { BoxConfig } from "../src/config";
import { robinhoodBoxDeployment } from "../src/deployment";
import { createLogger } from "../src/log";
import { ARENA_COST, ethWei, plainDecimal } from "../src/sagitta/arena";
import { PORTFOLIO_COST } from "../src/sagitta/portfolio";
import { PROVE_COST } from "../src/sagitta/prove";
import { emptyRegistry, SagittaApi, type ApiDeployment } from "../src/sagitta/context";
import { sagittaModules, sagittaRoutes } from "../src/sagitta/module";
import { fromFold, marketRow } from "../src/sagitta/rows";
import { sagittaMarkets } from "@sagitta/indexer";
import { FakeUpstream } from "../../indexer/test/fake-chain";
import { A, storyChain, storyContracts } from "../../indexer/test/sagitta-story";
import { DEPLOYMENT, give, marketModel, world } from "../../../packages/sdk/test/fake-sagitta";
import { tempDir } from "./fakes";
import { type AlertText, formatAlert } from "../src/alerts/format";
import { AlertNames } from "../src/alerts/names";
import { short } from "@sagitta/sdk";

const quiet = createLogger({ level: "error", sink: () => {} });
const T_NOW = 1_793_000_200_000;
const NOW_S = T_NOW / 1000;

async function storyDb(db: Database = openDb(), o: { registry?: `0x${string}` } = {}): Promise<Database> {
  const ix = new Indexer({ db, upstreams: [new FakeUpstream(storyChain(), { contracts: storyContracts() })], log: silentLogger, confirmations: 5 });
  ix.use(new SagittaPlugin({ registry: o.registry ?? A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper] }));
  await ix.syncToHead();
  await ix.tick();
  return db;
}

const STORY_DEPLOYMENT: ApiDeployment = {
  chainId: 31_337,
  weth: "0x00000000000000000000000000000000000000e1",
  core: { timelock: "0x00000000000000000000000000000000000000c1", burnVault: A.burnVault, registry: A.registry, marketImpl: A.marketImpl, factory: A.factory, sideImpl: A.sideImpl },
};

function serve(api: SagittaApi) {
  const router = new Router(quiet);
  sagittaRoutes(router, api);
  return async (path: string, o: { ip?: string; body?: unknown } = {}) => {
    const init: RequestInit = o.body === undefined ? {} : { method: "POST", body: JSON.stringify(o.body), headers: { "content-type": "application/json" } };
    const res = await router.handle(new Request(`http://box${path}`, init), o.ip ?? "127.0.0.1");
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? (JSON.parse(text) as unknown) : null };
  };
}

const tx = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;

describe("boards, races, referral totals and activity see every row", async () => {
  const db = await storyDb();
  const before = WinnersResponse.parse(await serve(new SagittaApi({ db: () => db, deployment: STORY_DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), now: () => T_NOW, log: quiet }))("/api/winners").then((r) => r.body));
  const realized = db.query(
    `INSERT INTO realized (market, block_number, log_index, seq, ts, tx_hash, side, epoch, account, kind, shares, cost, out, gain, sign, ret, hold_s)
     VALUES (?, ?, 0, 0, ?, ?, 0, 0, ?, 'redeem', '1', '1', ?, ?, ?, 1, 10)`,
  );
  const hit = db.query("INSERT INTO referral_hit (block_number, log_index, ts, tx_hash, market, ticket, referrer, funder, deposit, fee) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 20_000; i++) realized.run(A.market, 2_000_000 + i, NOW_S - 40 * 86_400, tx(i), A.alice, "2", "1", 1);
    for (let i = 0; i < 25; i++) hit.run(2_000_000 + i, NOW_S - 3_600 + i, tx(i), A.market, 1_000 + i, A.carol, A.dave, "100", "1");
    realized.run(A.market, 3_000_000, NOW_S - 60, `0x${"f".repeat(64)}`, A.bob, String(10n ** 18n), String(10n ** 18n), 1); // a minute ago
    db.query("INSERT INTO pos_event (market, block_number, log_index, seq, ts, tx_hash, kind, side, epoch, account, shares, eth) VALUES (?, 3000000, 0, 0, ?, ?, 'mint', 0, 0, ?, '1', '7')").run(
      A.market,
      NOW_S - 100,
      `0x${"f".repeat(64)}`,
      A.bob,
    );
  })();
  const call = serve(new SagittaApi({ db: () => db, deployment: STORY_DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), exclude: [A.keeper], now: () => T_NOW, log: quiet }));

  test("/api/winners: the newest win leads `wins` and the 24 h board; the counts cover every win", async () => {
    const body = WinnersResponse.parse((await call("/api/winners")).body);
    expect(body.wins[0]!.wallet.toLowerCase()).toBe(A.bob);
    expect(body.wins.length).toBe(1_000);
    expect(body.count).toBe(before.count + 20_001);
    expect(body.wallets).toBe(new Set([A.alice, A.bob]).size);
    expect(body.boards["24h"][0]).toMatchObject({ net_hype: 1, trades: 1 });
    expect(body.boards["24h"][0]!.wallet.toLowerCase()).toBe(A.bob);
    expect(body.race.rolling?.[0]?.wallet.toLowerCase()).toBe(A.bob);
    // alice's 20,000 old wins all count, all time
    const alice = body.boards.all.find((b) => b.wallet.toLowerCase() === A.alice)!;
    expect(alice.trades).toBe(20_001);
    // the story's own referred mint, plus the 25 hits an hour ago
    expect(body.refs["24h"].find((r) => r.wallet.toLowerCase() === A.carol)).toMatchObject({ deposits: 26, referred_wallets: 2 });
  });

  test("/api/ref: totals over every hit, exact; the newest 20, newest first", async () => {
    const body = RefResponse.parse((await call(`/api/ref?w=${A.carol}`)).body);
    expect(body.deposits).toBe(String(10n ** 17n + 2_500n));
    expect(body.earned).toBe(String(4n * 10n ** 14n + 25n));
    expect(body.recent.length).toBe(20);
    expect(body.recent[0]!.ts).toBe(NOW_S - 3_600 + 24);
    expect(body.recent.map((r) => r.ts)).toEqual([...body.recent.map((r) => r.ts)].sort((a, b) => b - a));
  });

  test("/api/leaders?active=: the window's newest trade counts", async () => {
    const body = ActiveResponse.parse((await call("/api/leaders?active=1")).body);
    // bob's two story mints and the one 100 s ago
    expect(body.active.find((r) => r.owner.toLowerCase() === A.bob)).toMatchObject({ trades: 3, last: NOW_S - 100 });
  });
});

describe("a proof's and a portfolio's chain reads are charged to the caller's IP", async () => {
  const db = await storyDb();
  const t = { now: T_NOW };
  const limiter = new WindowLimiter({ windowMs: 10_000, max: 2 * PROVE_COST, now: () => t.now });
  const call = serve(new SagittaApi({ db: () => db, deployment: STORY_DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), now: () => t.now, log: quiet, limiter }));

  test("POST /api/prove: charged before it runs; past the window's budget a 429 with Retry-After, per IP", async () => {
    const body = { payer: A.alice, market: "PONS" };
    for (let i = 0; i < 2; i++) expect((await call("/api/prove", { ip: "10.0.0.1", body })).status).toBe(400); // not a v4 market
    const r = await call("/api/prove", { ip: "10.0.0.1", body });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    ErrorBody.parse(r.body);
    expect((await call("/api/prove", { ip: "10.0.0.2", body })).status).toBe(400);
    // reads of the snapshot alone are free
    for (let i = 0; i < 20; i++) expect((await call("/api/proofs-due", { ip: "10.0.0.1" })).status).toBe(200);
    t.now += 10_000;
    expect((await call("/api/prove", { ip: "10.0.0.1", body })).status).toBe(400);
  });

  test("GET /api/portfolio: its balance and owed reads are charged too, per IP", async () => {
    const n = (2 * PROVE_COST) / PORTFOLIO_COST;
    for (let i = 0; i < n; i++) expect((await call(`/api/portfolio?wallet=${A.alice}`, { ip: "10.0.4.1" })).status).toBe(200);
    expect((await call(`/api/portfolio?wallet=${A.alice}`, { ip: "10.0.4.1" })).status).toBe(429);
    expect((await call(`/api/portfolio?wallet=${A.alice}`, { ip: "10.0.4.2" })).status).toBe(200);
  });
});

describe("the arena's chain reads are charged to the caller's IP", async () => {
  const db = await storyDb();
  const t = { now: T_NOW };
  const limiter = new WindowLimiter({ windowMs: 10_000, max: 12, now: () => t.now });
  const call = serve(new SagittaApi({ db: () => db, deployment: STORY_DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), now: () => t.now, log: quiet, limiter }));

  test("who: three units a call; past the window's budget a 429 with Retry-After, per IP", async () => {
    for (let i = 0; i < 12 / ARENA_COST.who; i++) expect((await call(`/api/arena?who=${A.alice}`, { ip: "10.0.0.1" })).status).toBe(200);
    const r = await call(`/api/arena?who=${A.alice}`, { ip: "10.0.0.1" });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    ErrorBody.parse(r.body);
    expect((await call(`/api/arena?who=${A.alice}`, { ip: "10.0.0.2" })).status).toBe(200);
    // the views that read only the snapshot are free
    for (let i = 0; i < 20; i++) expect((await call("/api/arena?list=1", { ip: "10.0.0.1" })).status).toBe(200);
    t.now += 10_000;
    expect((await call(`/api/arena?who=${A.alice}`, { ip: "10.0.0.1" })).status).toBe(200);
  });

  test("pools and every POST are charged too, create-market the most", async () => {
    expect((await call(`/api/arena?pools=${A.coin}`, { ip: "10.0.1.1" })).status).not.toBe(429);
    expect((await call(`/api/arena?pools=${A.coin}`, { ip: "10.0.1.1" })).status).toBe(429);
    const buy = { kind: "buy", payer: A.alice, market: "PONS", side: "UP", hype: 0.01 };
    for (let i = 0; i < 12 / ARENA_COST.post; i++) expect((await call("/api/arena", { ip: "10.0.2.1", body: buy })).status).toBe(400); // no chain access here
    expect((await call("/api/arena", { ip: "10.0.2.1", body: buy })).status).toBe(429);
    const list = { kind: "create-market", payer: A.alice, mint: A.coin };
    expect((await call("/api/arena", { ip: "10.0.3.1", body: list })).status).toBe(400);
    expect((await call("/api/arena", { ip: "10.0.3.1", body: list })).status).toBe(429);
  });
});

describe("a wallet's book is memoized; a request's eth is read exactly", () => {
  const w = world();
  const m = w.addMarket(marketModel(1));
  const payer = "0x00000000000000000000000000000000000a11ce" as const;
  give(m, m.epochs[0][0]!.token, payer, 10n ** 21n);
  let balances = 0;
  const client = {
    ...w.chain.client,
    // the wallet's own balance reads (the snapshot also reads the burn vault's)
    getBalance: async ({ address }: { address: string }) => {
      if (address.toLowerCase() === payer) balances++;
      return 10n ** 19n;
    },
  } as never;
  const db = openDb();
  migrate(db, "sagitta", SAGITTA_MIGRATIONS);
  db.query(
    `INSERT INTO market (address, kind, source, coin, up_token, down_token, up_on_rise, feed_class, fee, symbol, up_symbol, up_name, down_symbol, down_name, version,
       factory, created_block, created_at, created_tx) VALUES (?, 0, ?, ?, ?, ?, 1, 0, 10000, 'PONS', 'PONSUP', 'Pons 100× UP', 'PONSDN', 'Pons 100× DOWN', 1, ?, 1, 1700000000, ?)`,
  ).run(m.address.toLowerCase(), m.source.toLowerCase(), m.coin.toLowerCase(), m.epochs[0][0]!.token.toLowerCase(), m.epochs[1][0]!.token.toLowerCase(), DEPLOYMENT.core.factory.toLowerCase(), `0x${"ab".repeat(32)}`);
  const t = { now: 1_700_000_100_000 };
  const call = serve(new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: DEPLOYMENT.chainId, client, memo: new Memo({ now: () => t.now }), now: () => t.now, log: quiet }));

  test("who: one balance read per wallet per 5 s", async () => {
    balances = 0;
    for (let i = 0; i < 5; i++) expect((await call(`/api/arena?who=${payer}`)).status).toBe(200);
    expect(balances).toBe(1);
    t.now += 11_000;
    await call(`/api/arena?who=${payer}`);
    expect(balances).toBe(2);
  });

  test("ethWei: the decimal as written, not its binary value; past range a 400", () => {
    expect(ethWei(0.1, 0.1)).toBe(10n ** 17n);
    expect(ethWei("0.1", 0.1)).toBe(10n ** 17n);
    expect(ethWei(0.05, 0.05)).toBe(5n * 10n ** 16n);
    expect(ethWei(1.1, 1.1)).toBe(11n * 10n ** 17n);
    expect(ethWei(1e-7, 1e-7)).toBe(10n ** 11n);
    expect(ethWei(" .5 ", 0.5)).toBe(5n * 10n ** 17n);
    expect(ethWei("0.123456789012345678", 0.123456789012345678)).toBe(123_456_789_012_345_678n);
    expect(plainDecimal(1.5e-7)).toBe("0.00000015");
    expect(plainDecimal(1e21)).toBe(`1${"0".repeat(21)}`);
    for (const [raw, x] of [[1e21, 1e21], [1e300, 1e300], [1e-19, 1e-19], [Infinity, Infinity]] as const) {
      expect(() => ethWei(raw, x), String(x)).toThrow(HttpError);
    }
  });

  test("POST buy sends what summary.hype says, and a huge amount is a 400, not a 500", async () => {
    const r = await call("/api/arena", { body: { kind: "buy", payer, market: "PONS", side: "UP", hype: 0.1 } });
    expect(r.status).toBe(200);
    const out = ARENA_RESPONSES.buy.parse(r.body);
    expect(out.tx.value).toBe(String(10n ** 17n));
    expect(out.summary.hype).toBe(0.1);
    const huge = await call("/api/arena", { body: { kind: "buy", payer, market: "PONS", side: "UP", hype: 1e21 } });
    expect(huge.status).toBe(400);
    expect((huge.body as { error: string }).error).toMatch(/too large/);
  });
});

describe("on the fold, mints close on a blocked coin or a feed turned off", async () => {
  const db = await storyDb();
  const markets = sagittaMarkets(db);
  const ctx = { feeds: new Map(), now: NOW_S };
  const active = (m: (typeof markets)[number]) => ({ ...fromFold(m, () => null)!, status: 0 as const });

  test("Registry._routeClosed's cases read as sunset", () => {
    const pool = markets.find((m) => m.address === A.market)!;
    const feed = markets.find((m) => m.address === A.feedMarket)!;
    expect(marketRow(pool, active(pool), { ...ctx, registry: emptyRegistry() })).toMatchObject({ mint_open: true, mint_closed: null });
    const blocked = marketRow(pool, active(pool), { ...ctx, registry: { ...emptyRegistry(), blockedCoins: new Set([A.coin]) } });
    expect(blocked).toMatchObject({ mint_open: false, mint_closed: "sunset" });
    expect(blocked.risk).toMatch(/blocked its coin/);
    expect(marketRow(feed, active(feed), { ...ctx, registry: emptyRegistry() })).toMatchObject({ mint_open: true });
    const off = marketRow(feed, active(feed), { ...ctx, registry: { ...emptyRegistry(), closedFeeds: new Set([feed.feedId!]) } });
    expect(off).toMatchObject({ mint_open: false, mint_closed: "sunset" });
  });

  test("registryState folds FeedSet's listable, newest last", () => {
    const feed = markets.find((m) => m.address === A.feedMarket)!;
    const put = db.query("INSERT INTO registry_log (block_number, log_index, ts, tx_hash, event, args) VALUES (?, 0, 0, '0x', 'FeedSet', ?)");
    put.run(5_000_000, JSON.stringify({ feedId: feed.feedId, proxy: feed.source, feedClass: 0, listable: false, symbol: "0x" }));
    expect(registryState(db).closedFeeds.has(feed.feedId!.toLowerCase())).toBe(true);
    put.run(5_000_001, JSON.stringify({ feedId: feed.feedId, proxy: feed.source, feedClass: 0, listable: true, symbol: "0x" }));
    expect(registryState(db).closedFeeds.size).toBe(0);
  });

  test("a feed's pause (Scope.Feed) closes its markets as paused, never as a market's pause", () => {
    const feed = markets.find((m) => m.address === A.feedMarket)!;
    const pool = markets.find((m) => m.address === A.market)!;
    const id = feed.feedId!;
    const put = db.query("INSERT INTO registry_log (block_number, log_index, ts, tx_hash, event, args) VALUES (?, 0, 0, '0x', ?, ?)");
    const marketsPausedBefore = registryState(db).pausedMarkets.size;
    put.run(5_000_010, "Paused", JSON.stringify({ scope: 3, target: id, by: A.coin }));
    const reg = registryState(db);
    expect(reg.pausedFeeds.has(id.toLowerCase())).toBe(true);
    expect(reg.pausedMarkets.size).toBe(marketsPausedBefore);
    const registry = { ...emptyRegistry(), pausedFeeds: reg.pausedFeeds };
    expect(marketRow(feed, active(feed), { ...ctx, registry })).toMatchObject({ mint_open: false, mint_closed: "paused" });
    expect(marketRow(pool, active(pool), { ...ctx, registry })).toMatchObject({ mint_open: true });
    put.run(5_000_011, "Unpaused", JSON.stringify({ scope: 3, target: id }));
    expect(registryState(db).pausedFeeds.size).toBe(0);
  });
});

// Robinhood Chain's staging record and its STAGING_START (its tests); Elysium's start block is its record's own
describe.skipIf(STAGING_DEPLOYMENT === null)("the indexer module binds its store to the deployment", () => {
  const alerts = () => {
    const warned: string[] = [];
    const names = new AlertNames({ network: "testnet", chain: "robinhood" });
    const say = (kind: "watch" | "action" | "fyi" | "resolved") => (a: AlertText) => void warned.push(formatAlert(kind, a));
    return { warned, alerts: { names, warn: say("watch"), error: say("action"), info: say("fyi"), resolved: say("resolved") } };
  };
  const rpc = { call: async () => Promise.reject(new Error("offline")) };
  const config = (dir: string, registry: string) =>
    ({
      network: "testnet",
      chain: "robinhood",
      chainId: 46_630,
      dbPath: join(dir, "box.sqlite"),
      upstreams: [{ name: "official", maxLogSpan: 100 }],
      keeper: { address: null },
      deployment: robinhoodBoxDeployment({ ...STAGING_DEPLOYMENT!, core: { ...STAGING_DEPLOYMENT!.core, registry: registry as `0x${string}` } }),
    }) as unknown as BoxConfig;

  test("a record whose Registry is not STAGING_START's indexes nothing, with an alert", async () => {
    const tmp = tempDir();
    const a = alerts();
    const [indexer] = sagittaModules();
    await indexer!.start!({ config: config(tmp.dir, "0x00000000000000000000000000000000000ff00d"), log: quiet, alerts: a.alerts, rpc, healthchecks: { ping: async () => {} } } as never);
    expect(a.warned.join("\n")).toMatch(/^Watch: the indexer is off on this box\nIt cannot start: the staging record's Registry .* is not STAGING_START's/);
    expect(await Bun.file(join(tmp.dir, "indexer.sqlite")).exists()).toBe(false);
    await indexer!.stop!();
    tmp.cleanup();
  });

  test("a store indexed for another Registry is wiped and rebound, with an alert", async () => {
    const tmp = tempDir();
    const path = join(tmp.dir, "indexer.sqlite");
    const old = openDb(path);
    await storyDb(old);
    old.close();
    const a = alerts();
    const [indexer] = sagittaModules();
    await indexer!.start!({ config: config(tmp.dir, STAGING_START.registry), log: quiet, alerts: a.alerts, rpc, healthchecks: { ping: async () => {} } } as never);
    const told = a.warned.join("\n");
    expect(told).toStartWith("FYI: the indexer is rebuilding its history for a new deployment\n");
    expect(told).toContain(`Its store held the deployment with Registry ${short(A.registry)}; this box's record has Registry ${short(STAGING_START.registry)}. It wiped the store and reads the chain again from block ${STAGING_START.block}.`);
    expect(told).toContain("No action needed: this is expected after a deploy with a new record.");
    expect(told).toContain(`from block https://explorer.testnet.chain.robinhood.com/block/${STAGING_START.block}`);
    expect(told).toContain(`Detail: was chain unknown, Registry ${A.registry}`);
    await indexer!.stop!();
    const db = openDb(path);
    expect(storeBinding(db)).toEqual({ chainId: 46_630, registry: STAGING_START.registry.toLowerCase(), burnVault: STAGING_DEPLOYMENT!.core.burnVault.toLowerCase(), startBlock: STAGING_START.block });
    expect(sagittaMarkets(db)).toEqual([]);
    db.close();
    tmp.cleanup();
  });
});
