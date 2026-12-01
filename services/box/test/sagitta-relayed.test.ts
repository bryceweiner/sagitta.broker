// Elysium's relayed feeds in the API: a Feed market whose source is a RelayedFeed the SignerSet deployed makes a
// `stock` row when it relays a stock token of config's list (its own symbol, its ticker, its issuer, the relayed badge,
// Jupiter as the venue, the share price at the multiplier in force now, its reading status), and GET /api/readings
// serves the feed's rounds from the indexer's ledger, each priced the same way. The story chain's feed market stands
// in: here its source is a relayed feed for xStocks' TSLAx.

import { describe, expect, test } from "bun:test";
import { MarketsResponse, ReadingsResponse, routes } from "@sagitta/api-types";
import { migrate, openDb, SAGITTA_MIGRATIONS, type Database, type SagittaMarket } from "@sagitta/indexer";
import { READING_FLAGS } from "@sagitta/sdk";
import { getAddress, type Address, type Hex } from "viem";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { createLogger } from "../src/log";
import { SagittaApi } from "../src/sagitta/context";
import { sagittaRoutes } from "../src/sagitta/module";
import { readingStatusOf, scaleAt } from "../src/sagitta/relayed";
import type { MarketNow } from "../src/sagitta/rows";
import type { ScaledUi } from "../src/signer/actions";
import { A } from "../../indexer/test/sagitta-story";
import { KEEPER, RELAYED_DEPLOYMENT as DEPLOYMENT, relayedDb, ROUNDS, TS, TSLAX } from "./relayed-story";

const quiet = createLogger({ level: "error", sink: () => {} });
const SCALED: ScaledUi = { multiplier: 1.05, newMultiplier: 1.1, effectiveAt: 9_000_000_000 };

function serve(api: SagittaApi) {
  const router = new Router(quiet);
  sagittaRoutes(router, api);
  return async (path: string) => {
    const res = await router.handle(new Request(`http://box${path}`), "127.0.0.1");
    return { status: res.status, cache: res.headers.get("cache-control"), body: JSON.parse(await res.text()) as unknown };
  };
}

describe("relayed feeds in the API", async () => {
  const db = await relayedDb();
  const nowMs = TS(1_100) * 1000;
  let reads = 0;
  const api = new SagittaApi({
    db: () => db,
    deployment: DEPLOYMENT,
    chainId: 99_801,
    client: null,
    memo: new Memo(),
    now: () => nowMs,
    log: quiet,
    scaled: async (mints) => {
      reads++;
      return new Map(mints.map((m) => [m, m === TSLAX.mint ? SCALED : null]));
    },
  });
  const call = serve(api);
  const k = scaleAt(SCALED, nowMs / 1000);

  test("a feed market on a relayed stock token's feed is a stock row: share prices, the relayed badge, its reading status", async () => {
    const r = await call("/api/markets");
    expect(r.status).toBe(200);
    const body = MarketsResponse.parse(r.body);
    const row = body.markets.find((m) => m.market === getAddress(A.feedMarket))!;
    expect(row.kind).toBe("stock");
    if (row.kind !== "stock") return;
    expect([row.symbol, row.ticker, row.issuer, row.session, row.category, row.badge, row.venue, row.oracle.venue]).toEqual(["TSLAx", "TSLA", "xstocks", null, "stock", "relayed", "jupiter", "jupiter"]);
    expect(row.feed).toMatchObject({ id: "TSLAx/USD", proxy: getAddress(A.proxy), account: TSLAX.mint, closed: false });
    // the share price, the price per token a wallet shows: the newest round's signed per-raw-unit price ÷ the
    // multiplier in force now (a wallet's token is raw × the multiplier)
    expect(k).toBe(1 / 1.05);
    expect(row.oracle.spot).toBeCloseTo(412.5 / 1.05, 9);
    // the last applied reading (the story's tick of 80) is shown at the same multiplier
    expect(row.oracle.twap).toBeCloseTo(1.0001 ** 80 / 1.05, 9);
    expect(row.reading).toEqual({ next_target: null, posted: false, newest: ROUNDS[1]!.observedAt, round: 2 });
    // the pool market stays a pool row on its pool's own history, with no reading status
    const pool = body.markets.find((m) => m.market === getAddress(A.market))!;
    expect([pool.kind, pool.badge, pool.reading]).toEqual(["pool", "history", null]);
    // the series is in share prices too
    const snap = r.body as { markets: { market: string; series: [number, number][] }[] };
    const series = snap.markets.find((m) => m.market === getAddress(A.feedMarket))!.series;
    expect(series.at(-1)![1]).toBeCloseTo(1.0001 ** 80 / 1.05, 9);
    expect(reads).toBe(1);
  });

  test("GET /api/readings: the feed's rounds, newest first, each as signed and priced as the board prices it", async () => {
    const r = await call(`/api/readings?market=${A.feedMarket}`);
    expect(r.status).toBe(200);
    expect(r.cache).toBe(routes.getReadings.cache as string);
    const body = ReadingsResponse.parse(r.body);
    expect(JSON.parse(JSON.stringify(body))).toEqual(r.body as never);
    expect([body.market, body.feed, body.path, body.source, body.decimals]).toEqual([getAddress(A.feedMarket), getAddress(A.proxy), "stock", TSLAX.mint, 18]);
    expect(body.readings.map((x) => [x.round, x.answer, x.observed_at, x.ref, x.flags, x.poster, x.signers, x.block])).toEqual([
      [2, ROUNDS[1]!.answer.toString(), ROUNDS[1]!.observedAt, "470000090", 2, getAddress(KEEPER), null, 1_043],
      [1, ROUNDS[0]!.answer.toString(), ROUNDS[0]!.observedAt, "470000001", 0, getAddress(KEEPER), null, 1_039],
    ]);
    expect(body.readings[0]!.price).toBeCloseTo(412.5 / 1.05, 9);
    expect(body.readings[0]!.tx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(body.readings[0]!.posted_at).toBe(TS(1_043));
    // paging
    const page = ReadingsResponse.parse((await call(`/api/readings?market=${A.feedMarket}&n=1&before=2`)).body);
    expect(page.readings.map((x) => x.round)).toEqual([1]);
  });

  test("a market whose feed is not relayed, or none at all, is refused", async () => {
    const pool = await call(`/api/readings?market=${A.market}`);
    expect(pool.status).toBe(400);
    expect(String((pool.body as { error: string }).error)).toMatch(/not relayed/);
    expect((await call("/api/readings")).status).toBe(400);
    expect((await call("/api/readings?market=0x0000000000000000000000000000000000000bad")).status).toBe(400);
  });
});

test("the reading status: the queue's head waits for its commit time + 61 s, a Sunset market's late tickets for the retire barrier's", () => {
  const db = openDb();
  migrate(db, "sagitta", SAGITTA_MIGRATIONS);
  const FEED = "0x00000000000000000000000000000000000fee01" as Address;
  const MKT = "0x000000000000000000000000000000000000a001" as Address;
  const T = 1_800_000_000;
  const ticket = (id: number, commitTime: number, status = "pending") =>
    db
      .query(
        `INSERT INTO ticket (market, id, kind, side, owner, recipient, refund_to, amount, value, epoch, commit_time, anchor, commit_block, commit_log, commit_tx, commit_ts, status)
         VALUES (?, ?, 0, 0, ?, ?, ?, '1', '1', 0, ?, 0, 1, ?, ?, ?, ?)`,
      )
      .run(MKT, id, KEEPER, KEEPER, KEEPER, commitTime, id, `0x${"00".repeat(32)}`, commitTime, status);
  const round = (n: number, observedAt: number, flags = 0) =>
    db
      .query("INSERT INTO relayed_round (feed, round, answer, observed_at, ref, flags, poster, block_number, log_index, ts, tx_hash) VALUES (?, ?, '1', ?, '0', ?, ?, ?, 0, ?, ?)")
      .run(FEED, n, observedAt, flags, KEEPER, n, observedAt + 5, `0x${"00".repeat(32)}`);
  const m = { address: MKT, kind: 1, source: FEED } as unknown as SagittaMarket;
  const now = (o: Partial<MarketNow>) => ({ status: 0, lastTime: 0, retireTime: 0, ...o }) as MarketNow;
  round(1, T - 300);
  // ticket 1 matured already (committed before the last applied reading's time); ticket 2 is the queue's head
  ticket(1, T - 200);
  ticket(2, T + 10);
  ticket(3, T + 20);
  const active = now({ lastTime: T - 100 });
  expect(readingStatusOf(db, m, active)).toEqual({ next_target: T + 71, posted: false, newest: T - 300, round: 1 });
  // a round at the target that carries CLOSURE fills nothing; the next one does
  round(2, T + 71, READING_FLAGS.CLOSURE);
  expect(readingStatusOf(db, m, active)).toMatchObject({ next_target: T + 71, posted: false, newest: T + 71, round: 2 });
  round(3, T + 75);
  expect(readingStatusOf(db, m, active)).toMatchObject({ next_target: T + 71, posted: true, round: 3 });
  // Sunset: a head committed before the retire waits on its own round; one committed at or after it, on the barrier's
  expect(readingStatusOf(db, m, now({ status: 1, lastTime: T - 100, retireTime: T + 15 })).next_target).toBe(T + 71);
  expect(readingStatusOf(db, m, now({ status: 1, lastTime: T - 100, retireTime: T + 5 })).next_target).toBe(T + 66);
  expect(readingStatusOf(db, m, now({ status: 1, lastTime: T + 30, retireTime: T + 5 })).next_target).toBe(T + 66);
  // nothing waits on an Active market past its queue, nor on a Frozen one
  expect(readingStatusOf(db, m, now({ lastTime: T + 30 }))).toMatchObject({ next_target: null, posted: false });
  expect(readingStatusOf(db, m, now({ status: 2, lastTime: T - 100 }))).toMatchObject({ next_target: null, posted: false, round: 3 });
  db.close();
});

test("the share-price scale: 1 ÷ the multiplier in force (the new one from its effective time), 1 without a schedule", () => {
  expect(scaleAt(SCALED, 8_999_999_999)).toBe(1 / 1.05);
  expect(scaleAt(SCALED, 9_000_000_000)).toBe(1 / 1.1);
  expect(scaleAt(null, 1)).toBe(1);
  expect(scaleAt({ multiplier: 0, newMultiplier: 0, effectiveAt: 0 }, 1)).toBe(1);
});

test("a share price is Jupiter's per-token usdPrice: usdPricePrescaled ÷ the multiplier (KOx and TQQQx, read 2026-11-28)", () => {
  // Jupiter's own entries: usdPricePrescaled = usdPrice × the multiplier in force, and usdPrice tracks the stock
  const entries = [
    { prescaled: 100.19781891087226, usd: 97.98721512598091, s: { multiplier: 1.0183317967386898, newMultiplier: 1.0225601246249238, effectiveAt: 1_789_432_200 } },
    { prescaled: 95.20596594070858, usd: 47.326346326979994, s: { multiplier: 2.008976295242212, newMultiplier: 2.0116905979372675, effectiveAt: 1_790_136_000 } },
  ];
  for (const e of entries) expect(e.prescaled * scaleAt(e.s, 1_795_000_000)).toBeCloseTo(e.usd, 9);
});
