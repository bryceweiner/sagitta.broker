// V4 markets in the API (C3; design §8), served from an indexer store built from the indexer's V4 fixture chain
// (fold only, no chain): the market row (venue, v4 terms, proof status, the loss run), a pending ticket's forfeit in
// GET /api/portfolio, GET /api/proofs-due, the
// route-closure reasons and risk texts (a blocked coin, a delisted quote, a pin that replaced the market's pool), the
// due freeze's risk, quote markets priced in their quote (their share card too), POST /api/prove's refusals, and a lost
// ticket's forfeit on its refund in the feed.

import { FeedResponse, MarketsResponse, PortfolioResponse, ProofsDueResponse } from "@sagitta/api-types";
import { OgRenderer, type Card } from "@sagitta/og";
import { burnVaultState, Indexer, openDb, SagittaPlugin, sagittaMarkets, silentLogger, type Database } from "@sagitta/indexer";
import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { createLogger } from "../src/log";
import { OgService, publicOrigins } from "../src/og/service";
import { emptyRegistry, SagittaApi, type ApiDeployment, type SagittaApiOptions } from "../src/sagitta/context";
import { sagittaRoutes } from "../src/sagitta/module";
import { fromFold, marketRow, priceAt, quoteOf, routeClosedOf } from "../src/sagitta/rows";
import { burnPanel, forfeitIfLost, houseOfRecord, nextTarget } from "../src/sagitta/v4";
import { convertThrough, forfeitOf, forfeitSlice, redeemForfeit } from "@sagitta/sdk";
import { FakeChain, FakeUpstream } from "../../indexer/test/fake-chain";
import { A } from "../../indexer/test/sagitta-story";
import { ETH3, F, FS3, G0, G2, GRID_FEE, SLICE2, V, v4Story, v4StoryContracts } from "../../indexer/test/sagitta-v4-story";

const quiet = createLogger({ level: "error", sink: () => {} });

/** The V4 story up to `last` (inclusive), then quiet blocks, indexed. */
async function v4Db(last: number): Promise<{ db: Database; chain: FakeChain }> {
  const chain = new FakeChain(1_000);
  const story = v4Story(chain);
  chain.mine(last - 1_000 + 40, (b) => (b <= last ? story(b) : []));
  const db = openDb();
  const ix = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts: v4StoryContracts() })], log: silentLogger, confirmations: 5 });
  ix.use(new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, v4StateRoots: V.roots, startBlock: 1_001, exclude: [A.keeper] }));
  await ix.syncToHead();
  await ix.tick();
  return { db, chain };
}

const DEPLOYMENT: ApiDeployment = {
  chainId: 31_337,
  weth: "0x00000000000000000000000000000000000000e1",
  core: { timelock: "0x00000000000000000000000000000000000000c1", burnVault: A.burnVault, registry: A.registry, marketImpl: V.marketImpl, factory: V.factory, sideImpl: V.sideImpl },
  governance: { guardian: "0x00000000000000000000000000000000000000ad" },
};

function api(db: Database, nowS: number, house?: { token: `0x${string}` }, madeWholeOf?: SagittaApiOptions["madeWholeOf"]) {
  const a = new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), now: () => nowS * 1000, ...(house ? { house } : {}), ...(madeWholeOf ? { madeWholeOf } : {}) });
  const router = new Router(quiet);
  sagittaRoutes(router, a);
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await router.handle(new Request(`http://box${path}`, init), "127.0.0.1");
    return { status: res.status, body: JSON.parse(await res.text()) as unknown };
  };
  return { api: a, call };
}

describe("V4 markets in the API", () => {
  test("the row: a pool market on uniswap-v4, its oracle, proof fee, loss run and the target it waits on", async () => {
    // after the Lost mint (id 2): nothing pending, a loss run open
    const { db, chain } = await v4Db(1_011);
    const { call } = api(db, chain.startTs + 20);
    const r = await call("/api/markets");
    const m = MarketsResponse.parse(r.body).markets.find((x) => x.market === getAddress(V.market))!;
    expect(m.kind).toBe("pool");
    expect(m.venue).toBe("uniswap-v4");
    expect(m.oracle).toMatchObject({ venue: "uniswap-v4", pool: getAddress(V.oracle), quote: "ETH", quote_token: null, ref_hype: null });
    if (m.kind !== "pool") throw new Error("pool");
    expect(m.v4).toMatchObject({ oracle: getAddress(V.oracle), proof_fee_hype: Number(F) / 1e18, freeze_due: false });
    // C9: the run starts at its first loss's block time (startTs + 11), not at that ticket's commit (startTs + 9)
    expect(m.v4!.loss_run).toEqual({ start: chain.startTs + 11, last_loss_at: chain.startTs + 11, open: true });
    expect(m.v4!.pool_id).toMatch(/^0x11/);
    expect(m.proof).toEqual({ next_target: null, fetch_by: null, post_by: null, posted: false, newest: chain.startTs + 10 });
    expect(m.burn).toBeNull();
    expect(m.category).toBe("memecoin");
    expect(m.mint).toBe(getAddress(A.coin));
  });

  test("a pending ticket shows its forfeit if lost in the portfolio, the market its target, /api/proofs-due its second", async () => {
    // id 2 committed at 1_009, its target not posted yet
    const { db, chain } = await v4Db(1_009);
    const now = chain.startTs + 12;
    const { call } = api(db, now);
    const m = MarketsResponse.parse((await call("/api/markets")).body).markets.find((x) => x.market === getAddress(V.market))!;
    if (m.kind !== "pool") throw new Error("pool");
    const tau = chain.startTs + 10;
    expect(m.proof).toEqual({ next_target: tau, fetch_by: tau + 10, post_by: tau + 120, posted: false, newest: chain.startTs + 6 });
    const book = PortfolioResponse.parse((await call(`/api/portfolio?wallet=${A.carol}`)).body);
    expect(book.pending).toHaveLength(1);
    // ceil(2% of 0.02 ETH) + the proof fee
    expect(book.pending[0]!.forfeit_hype_if_lost).toBeCloseTo(Number(G2 / 50n + F) / 1e18, 12);
    // a week after its commit (startTs + 9) a lost reading freezes the market Silent instead: no forfeit to show
    const week = async (at: number) => PortfolioResponse.parse((await api(db, at).call(`/api/portfolio?wallet=${A.carol}`)).body).pending[0]!.forfeit_hype_if_lost;
    expect(await week(chain.startTs + 9 + 604_799)).toBeCloseTo(Number(G2 / 50n + F) / 1e18, 12);
    expect(await week(chain.startTs + 9 + 604_800)).toBeNull();
    const due = ProofsDueResponse.parse((await call("/api/proofs-due")).body);
    expect(due.proofs_due).toEqual([
      {
        oracle: getAddress(V.oracle),
        pool_id: expect.stringMatching(/^0x11/),
        tau,
        fetch_by: tau + 10,
        post_by: tau + 120,
        markets: [{ market: getAddress(V.market), ticker: "PONS", kind: "ticket", tickets: 1, exposure_hype: Number(G2) / 1e18, earns_hype: Number(F) / 1e18, freeze_due: false }],
        posted: false,
      },
    ]);
    expect(due.burn_grid).toBeNull();
  });

  test("route closures: a blocked coin, a delisted quote and a pin that replaced the pool each close mints with their own risk", async () => {
    const { db, chain } = await v4Db(1_011);
    const m = sagittaMarkets(db).find((x) => x.address === V.market)!;
    const now = { ...fromFold(m, () => null)!, status: 0 as const };
    const ctx = { feeds: new Map(), now: chain.startTs + 20 };
    const open = marketRow(m, now, { ...ctx, registry: emptyRegistry() });
    expect(open).toMatchObject({ mint_open: true, mint_closed: null, manipulation_cost_hype: null });
    // the manipulation cost the snapshot measured (depth.ts) rides on the row
    expect(marketRow(m, now, { ...ctx, registry: emptyRegistry(), depth: new Map([[m.address, 0.42]]) })).toMatchObject({ manipulation_cost_hype: 0.42 });
    const blocked = marketRow(m, now, { ...ctx, registry: { ...emptyRegistry(), blockedCoins: new Set([A.coin]) } });
    expect(blocked).toMatchObject({ mint_open: false, mint_closed: "sunset" });
    expect(blocked.risk).toContain("blocked its coin");
    const pinned = marketRow(m, now, { ...ctx, registry: { ...emptyRegistry(), pins: new Map([[A.coin, "0x00000000000000000000000000000000000000f9"]]) } });
    expect(pinned).toMatchObject({ mint_open: false, mint_closed: "sunset" });
    expect(pinned.risk).toContain("pinned another pool");
    // a pin of the market's own pool closes nothing
    expect(routeClosedOf(m, { ...emptyRegistry(), pins: new Map([[A.coin, V.oracle]]) })).toBeNull();
    // a USDG market: priced in USDG (6 decimals), and closed once USDG is delisted
    const q = { ...m, quote: V.usdg };
    expect(quoteOf(q)).toEqual({ token: getAddress(V.usdg), symbol: "USDG", decimals: 6 });
    expect(priceAt(q, 0n)).toBeCloseTo(1e12, 0);
    const delisted = marketRow(q, now, { ...ctx, registry: { ...emptyRegistry(), quotes: new Map([[V.usdg, false]]) } });
    expect(delisted).toMatchObject({ mint_open: false, mint_closed: "sunset" });
    expect(delisted.risk).toContain("delisted its quote USDG");
    expect(delisted.oracle).toMatchObject({ quote: "USDG", quote_token: getAddress(V.usdg) });
    // a USDG route's pin is its own
    expect(routeClosedOf(q, { ...emptyRegistry(), quotePins: new Map([[`${A.coin}:${V.usdg}`, "0x00000000000000000000000000000000000000f9"]]) })).toBe("pin");
    expect(routeClosedOf(q, { ...emptyRegistry(), pins: new Map([[A.coin, "0x00000000000000000000000000000000000000f9"]]) })).toBeNull();
    // a quote market's reference ETH price: the quote's USD price over ETH's
    const ref = marketRow(q, now, { ...ctx, registry: emptyRegistry(), ethUsd: 4_000, quoteUsd: new Map([[V.usdg, 1]]) });
    expect(ref.oracle.ref_hype).toBeCloseTo((ref.oracle.spot ?? 0) / 4_000, 12);
  });

  test("nextTarget reads the true barrier however long the queue (600 pending tickets) and the newest re-latch past 5,000 targets", async () => {
    const { db } = await v4Db(1_011);
    const m = sagittaMarkets(db).find((x) => x.address === V.market)!;
    const T = 1_900_000_000;
    db.query("DELETE FROM ticket WHERE market = ? AND status = 'pending'").run(m.address);
    const put = db.query(
      "INSERT INTO ticket (market, id, kind, side, owner, recipient, refund_to, amount, value, epoch, commit_time, anchor, commit_block, commit_log, commit_tx, commit_ts, status) VALUES (?, ?, 0, 0, ?, ?, ?, '1', '1', 0, ?, 0, ?, 0, '0x00', ?, 'pending')",
    );
    // ten matured tickets (committed before the last applied reading's time), then 600 waiting, one a second
    for (let i = 0; i < 610; i++) put.run(m.address, 10_000 + i, A.alice, A.alice, A.alice, T + i, 5_000 + i, T + i);
    const base = fromFold(m, () => null)!;
    const now = { ...base, status: 0 as const, lastTime: T + 10 };
    // the head is ticket 10,010 (commit T + 10): its second + 1, never a later one from a newest-first page of 500
    expect(nextTarget(db, m, now)).toBe(T + 11);
    // Sunset with a retire before the queue's head, and 5,100 targets before the newest re-latches
    db.query("DELETE FROM ticket WHERE market = ? AND status = 'pending'").run(m.address);
    const R = T + 1_000;
    const due = db.query("INSERT INTO proof_due (block_number, log_index, market, oracle, tau, kind, ticket, value) VALUES (?, ?, ?, ?, ?, ?, NULL, '0')");
    for (let i = 0; i < 5_100; i++) due.run(50_000 + i, 0, m.address, m.source, R + 1 + i, "ticket");
    for (let k = 1; k <= 3; k++) due.run(60_000 + k, 0, m.address, m.source, R + 1 + 120 * k + 10_000, "relatch");
    expect(nextTarget(db, m, { ...base, status: 1 as const, lastTime: R - 5, retireTime: R })).toBe(R + 1 + 120 * 3 + 10_000);
    // no re-latch yet: the retire barrier itself
    db.query("DELETE FROM proof_due WHERE kind = 'relatch'").run();
    expect(nextTarget(db, m, { ...base, status: 1 as const, lastTime: R - 5, retireTime: R })).toBe(R + 1);
  });

  test("forfeit_hype_if_lost: none for a ticket that settles Forced or has waited 7 days; an older epoch's slice carried through its pools; none when unknowable", async () => {
    const { db } = await v4Db(1_011);
    const m = sagittaMarkets(db).find((x) => x.address === V.market)!;
    const base = { ...fromFold(m, () => null)!, status: 0 as const, freezeDue: false, lastLossAt: 0, retireTime: 0, epoch: [0, 0] as const };
    const E18 = 10n ** 18n;
    const mint = { kind: 0 as const, side: 0 as const, amount: E18 / 10n, epoch: 0, proofFee: F, commitTime: 2_000 };
    const NOW = 2_000 + 3_600;
    expect(forfeitIfLost(m, base, mint, db, NOW)).toBe(forfeitOf(E18 / 10n, F));
    // Frozen; committed after a due freeze's moment; committed at or after a retiring market's barrier: settles whole
    expect(forfeitIfLost(m, { ...base, status: 2 }, mint, db, NOW)).toBeNull();
    expect(forfeitIfLost(m, { ...base, freezeDue: true, lastLossAt: 1_999 }, mint, db, NOW)).toBeNull();
    expect(forfeitIfLost(m, { ...base, freezeDue: true, lastLossAt: 2_000 }, mint, db, NOW)).toBe(forfeitOf(E18 / 10n, F));
    expect(forfeitIfLost(m, { ...base, status: 1, retireTime: 2_000 }, mint, db, NOW)).toBeNull();
    expect(forfeitIfLost(m, { ...base, status: 1, retireTime: 2_001 }, mint, db, NOW)).toBe(forfeitOf(E18 / 10n, F));
    // waited MAX_WAIT (7 days from its commit): a lost reading freezes the market Silent with no forfeit, a due freeze too
    expect(forfeitIfLost(m, base, mint, db, 2_000 + 604_799)).toBe(forfeitOf(E18 / 10n, F));
    expect(forfeitIfLost(m, base, mint, db, 2_000 + 604_800)).toBeNull();
    expect(forfeitIfLost(m, { ...base, freezeDue: true, lastLossAt: 2_000 }, mint, db, 2_000 + 604_800)).toBeNull();
    // an older epoch's redeem: its slice carries through the closed epoch's pool into current units
    db.query("INSERT OR REPLACE INTO epoch (market, side, epoch, token, rest, claim) VALUES (?, 0, 0, ?, ?, ?)").run(m.address, V.up, (5n * E18).toString(), (2n * E18).toString());
    const redeem = { kind: 1 as const, side: 0 as const, amount: E18, epoch: 0, proofFee: F, commitTime: 2_000 };
    const now1 = { ...base, epoch: [1, 0] as const };
    const p = m.params!;
    const want = redeemForfeit({ shares: E18, supply: now1.supply[0], pot: now1.pot[0], fee: F, virtualShares: p.virtualShares, virtualAssets: p.virtualAssets, dust: p.dust, pools: [{ rest: 5n * E18, claim: 2n * E18 }] });
    expect(want.units).toBe(convertThrough(forfeitSlice(E18), [{ rest: 5n * E18, claim: 2n * E18 }]).shares);
    expect(forfeitIfLost(m, now1, redeem, db, NOW)).toBe(want.ethToBurn);
    expect(forfeitIfLost(m, now1, redeem, db, NOW)).not.toBe(F);
    // a pool unread (two epochs back, one known), no store, or no params: unknowable, so null, never the fee alone
    expect(forfeitIfLost(m, { ...base, epoch: [2, 0] as const }, redeem, db, NOW)).toBeNull();
    expect(forfeitIfLost(m, now1, redeem, null, NOW)).toBeNull();
    expect(forfeitIfLost({ ...m, params: null }, base, { ...redeem, epoch: 0 }, db, NOW)).toBeNull();
  });

  test("a v4 side below the full-size supply plays at reduced size, never 'dead'; only an empty side is out", async () => {
    const { db, chain } = await v4Db(1_011);
    const m = sagittaMarkets(db).find((x) => x.address === V.market)!;
    const base = { ...fromFold(m, () => null)!, status: 0 as const, freezeDue: false };
    const ctx = { feeds: new Map(), now: chain.startTs + 20, registry: emptyRegistry() };
    const small = marketRow(m, { ...base, supply: [4n * 10n ** 11n, 10n ** 21n] as const, live: [false, true] as const }, ctx);
    expect(small.risk).toContain("UP holds less than the full-size supply: moves pay at 40.1% of their size");
    expect(small.risk).not.toContain("dead");
    const empty = marketRow(m, { ...base, supply: [10n ** 21n, 0n] as const, live: [true, false] as const }, ctx);
    expect(empty.risk).toContain("DOWN is empty: readings pay nothing until a mint revives it");
    const full = marketRow(m, { ...base, supply: [10n ** 21n, 10n ** 21n] as const, live: [true, true] as const }, ctx);
    expect(full.risk ?? "").not.toMatch(/dead|empty|full-size/);
  });

  test("a due loss-run freeze is a risk of its own; mints stay open", async () => {
    const { db, chain } = await v4Db(1_011);
    const m = sagittaMarkets(db).find((x) => x.address === V.market)!;
    const now = { ...fromFold(m, () => null)!, status: 0 as const, freezeDue: true };
    const row = marketRow(m, now, { feeds: new Map(), now: chain.startTs + 20, registry: emptyRegistry() });
    expect(row.mint_open).toBe(true);
    expect(row.risk).toContain("a loss run reached 7 days");
    if (row.kind !== "pool") throw new Error("pool");
    expect(row.v4!.freeze_due).toBe(true);
  });

  test("the house token's market carries the burn panel; the keeper view its burn grid", async () => {
    const { db, chain } = await v4Db(1_023);
    const now = chain.startTs + 30;
    const { call } = api(db, now, { token: A.coin });
    const m = MarketsResponse.parse((await call("/api/markets")).body).markets.find((x) => x.market === getAddress(V.market))!;
    if (m.kind !== "pool") throw new Error("pool");
    expect(m.burn).toMatchObject({ vault_hype: 0.195, next_spend_hype: 0.006, pending_fees_coin: null, pending_tax_coin: null });
    // the coin burned so far: every BoughtAndBurned the indexer folded, in whole coins (the story's burn is one)
    const burned = burnVaultState(db).burned;
    expect(burned).toBeGreaterThan(0n);
    expect(m.burn!.burned_coin).toBe(Number(burned) / 1e18);
    // the next spend is the vault's previewSpend: 5% of the FREE balance (balance − totalOwed), capped at maxSpend
    const house = sagittaMarkets(db).find((x) => x.address === V.market)!;
    expect(burnPanel(db, house, now, { vaultBalance: 10n ** 17n, totalOwed: 4n * GRID_FEE }).next_spend_hype).toBe(Number((10n ** 17n - 4n * GRID_FEE) / 20n) / 1e18);
    expect(burnPanel(db, house, now, { vaultBalance: 10n ** 15n, totalOwed: 10n ** 15n }).next_spend_hype).toBe(0);
    // by the indexed events alone: the four grid fees the burn credited are owed, and come off the free balance
    expect(burnPanel(db, house, now, {}).next_spend_hype).toBe(0.006);
    const thin = burnPanel(db, house, now, { vaultBalance: 10n ** 16n });
    expect(thin.next_spend_hype).toBe(Number((10n ** 16n - 4n * GRID_FEE) / 20n) / 1e18);
    expect(m.burn!.move_cap_pct).toBeCloseTo(0.2998, 3);
    expect(m.burn!.expected_pay_pct).toBeCloseTo(25.9, 0);
    const due = ProofsDueResponse.parse((await call("/api/proofs-due")).body);
    expect(due.burn_grid).toMatchObject({ oracle: getAddress(V.oracle), next_window: m.burn!.next_window, ready: false });
    expect(due.burn_grid!.grid).toHaveLength(4);
    expect(G0).toBeGreaterThan(0n);
  });

  test("launch day: sagitta.json's token alone gives the API no house, so no market carries a burn panel and there is no burn grid", async () => {
    const { db, chain } = await v4Db(1_023);
    const now = chain.startTs + 30;
    const switchedOn = { token: A.coin, symbol: "TST", stack: "A" as const, poolId: `0x${"ab".repeat(32)}` as const, oracle: V.oracle, burnPrice: A.burnVault, burner: A.registry, maxSpend: "6000000000000000" };
    // the record's stages, as the box reads them: only the switch-on's (on mainnet) names a house
    expect(houseOfRecord("mainnet", { token: null })).toBeNull();
    expect(houseOfRecord("mainnet", { token: A.coin })).toBeNull();
    expect(houseOfRecord("testnet", switchedOn)).toBeNull();
    expect(houseOfRecord("mainnet", switchedOn)).toEqual({ token: getAddress(A.coin) });
    expect(houseOfRecord("mainnet", { ...switchedOn, market: V.market })).toEqual({ token: getAddress(A.coin), market: getAddress(V.market) });
    // the token alone, even with a v4 market on the coin (someone else's listing): no burn panel, no burn grid, no error
    const { call } = api(db, now, houseOfRecord("mainnet", { token: A.coin }) ?? undefined);
    const res = await call("/api/markets");
    expect(res.status).toBe(200);
    const markets = MarketsResponse.parse(res.body).markets;
    expect(markets.find((x) => x.market === getAddress(V.market))).toBeDefined();
    expect(markets.every((m) => m.kind !== "pool" || m.burn === null)).toBe(true);
    const due = await call("/api/proofs-due");
    expect(due.status).toBe(200);
    expect(ProofsDueResponse.parse(due.body).burn_grid).toBeNull();
    // the switch-on's record: its market carries the panel
    const on = api(db, now, houseOfRecord("mainnet", switchedOn) ?? undefined);
    const m = MarketsResponse.parse((await on.call("/api/markets")).body).markets.find((x) => x.market === getAddress(V.market))!;
    expect(m.kind === "pool" && m.burn !== null).toBe(true);
  });

  test("POST /api/prove refuses a second whose window closed, and a market that waits on no reading", async () => {
    const { db, chain } = await v4Db(1_011);
    const { call } = api(db, chain.startTs + 500);
    const body = (o: Record<string, unknown>) => ({ method: "POST", body: JSON.stringify({ payer: A.alice, ...o }) });
    const late = await call("/api/prove", body({ market: V.market, tau: chain.startTs + 10 }));
    expect(late.status).toBe(400);
    expect(String((late.body as { error: string }).error)).toContain("window closed");
    const none = await call("/api/prove", body({ market: V.market }));
    expect(none.status).toBe(400);
    // a second the indexer holds as proven: refused, never a paid no-op post
    const stored = db.query<{ tau: number }, [string]>("SELECT tau FROM v4_reading WHERE oracle = ? ORDER BY tau DESC LIMIT 1").get(V.oracle.toLowerCase())!;
    const again = await api(db, stored.tau + 10).call("/api/prove", body({ market: V.market, tau: stored.tau }));
    expect(again.status).toBe(400);
    expect(String((again.body as { error: string }).error)).toContain("proven already");
  });

  test("the share card: a v4 market names its pool's pair; a quote market prices in its quote token, not ETH", async () => {
    const { db, chain } = await v4Db(1_011);
    const card = async () => {
      const svc = new OgService({ api: api(db, chain.startTs + 20).api, origins: publicOrigins({ network: "mainnet", local: false, port: 8787 }), renderer: new OgRenderer({ worker: false }), log: quiet });
      return ((await svc.card({ kind: "market", key: V.market, side: null, owner: null, tag: null })) as Extract<Card, { kind: "market" }>).data;
    };
    expect(await card()).toMatchObject({ kind: "coin", quote: "ETH", source: "PONS/ETH · Uniswap v4" });
    db.query("UPDATE market SET quote = ? WHERE address = ?").run(V.usdg, V.market);
    expect(await card()).toMatchObject({ kind: "coin", quote: "USDG", source: "PONS/USDG · Uniswap v4" });
  });

  test("the feed: a lost ticket's refund carries its forfeit (a mint's ETH, a redeem's shares); other refunds carry none", async () => {
    const { db, chain } = await v4Db(1_019);
    const { call } = api(db, chain.startTs + 30);
    const events = FeedResponse.parse((await call(`/api/feed?m=${V.market}`)).body).events.filter((e) => e.kind === "refund");
    const by = (id: string) => events.find((e) => e.ticket === id);
    // id 2: a mint whose own target was Lost gave ceil(2%) of its gross and its proof fee
    expect(by("2")!.forfeit).toEqual({ hype: (SLICE2 + F).toString(), proof_fee: F.toString(), shares: null });
    // id 3: a redeem gave ceil(2%) of its shares, sold at the NAV
    expect(by("3")!.forfeit).toEqual({ hype: (ETH3 + F).toString(), proof_fee: F.toString(), shares: Number(FS3) / 1e18 });
    // id 4: refunded whole when the market froze silent: no forfeit
    expect(by("4")!.forfeit).toBeUndefined();
    // a wallet's history carries it too
    const carol = FeedResponse.parse((await call(`/api/feed?w=${A.carol}&n=50`)).body).events.find((e) => e.kind === "refund" && e.ticket === "2");
    expect(carol!.forfeit!.hype).toBe((SLICE2 + F).toString());
  });

  test("the feed: a forfeit the house paid back carries its make-whole; an unpaid one none", async () => {
    const { db, chain } = await v4Db(1_019);
    const sig = `0x${"ab".repeat(32)}` as const;
    const asked: string[] = [];
    const paid: SagittaApiOptions["madeWholeOf"] = (market, ticket) => {
      asked.push(`${market.toLowerCase()}:${ticket}`);
      return String(ticket) === "2" ? { eth: (SLICE2 + F).toString(), at: chain.startTs + 25, sig } : null;
    };
    const { call } = api(db, chain.startTs + 30, undefined, paid);
    const events = FeedResponse.parse((await call(`/api/feed?m=${V.market}`)).body).events.filter((e) => e.kind === "refund");
    const by = (id: string) => events.find((e) => e.ticket === id);
    expect(by("2")!.forfeit!.made_whole).toEqual({ hype: (SLICE2 + F).toString(), at: chain.startTs + 25, sig });
    expect(by("3")!.forfeit).toBeDefined();
    expect(by("3")!.forfeit!.made_whole).toBeUndefined();
    // asked only for the lost tickets, by market and ticket
    expect(asked.sort()).toEqual([`${V.market.toLowerCase()}:2`, `${V.market.toLowerCase()}:3`]);
  });
});
