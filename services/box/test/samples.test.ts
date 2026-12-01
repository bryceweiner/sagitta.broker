// Display samples (sagitta/samples.ts): each market's price about every 15 s, from the sources the price signer reads,
// for the chart alone; a failed read writes nothing for its markets; the samples thin as they age; GET /api/markets
// serves them beside the applied readings, at the row's display scale.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chainlinkEntry, poolEntry, stockEntry } from "@sagitta/config/feed-identity";
import { ORIGINS } from "@sagitta/config/origins";
import { CHAINLINK, SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, WSOL } from "@sagitta/config/solana";
import { migrate as migrateIndexer, openDb, SAGITTA_MIGRATIONS } from "@sagitta/indexer";
import { base58Decode } from "@sagitta/sdk";
import { Memo } from "../src/api/memo";
import { migrate } from "../src/db/sqlite";
import { SagittaApi } from "../src/sagitta/context";
import { markets } from "../src/sagitta/reads";
import { poolScale } from "../src/sagitta/relayed";
import { DisplaySampler, SAMPLE_KEEP_S, SAMPLE_MIGRATIONS, samplesByMarket, thinRuns, thinSamples, type SampleSources } from "../src/sagitta/samples";
import { encodeFeed } from "../src/signer/chainlink";
import { PUMPSWAP } from "../src/signer/pumpswap";

const T = 1_793_000_000;
const STOCK = stockEntry(SOL_STOCK_TOKENS[0]!);
const BTC = chainlinkEntry(SOL_CHAINLINK_FEEDS.find((f) => f.key === "BTC")!);
const SOL_POOL = `0x${"5a".repeat(32)}`;
const RH_POOL = `0x${"0c".repeat(32)}`;
const COIN = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const F = { stock: addr(0xf001), btc: addr(0xf002), pump: addr(0xf003), pons: addr(0xf004), oracle: addr(0xf005), frozen: addr(0xf006) };
const M = { stock: addr(0xa001), btc: addr(0xa002), pump: addr(0xa003), pons: addr(0xa004), v4: addr(0xa005), frozen: addr(0xa006) };
const PONS_TICK = 69_082;
const V4_TICK = -23_027;

/** An indexer store with one market of each kind, each with its feed (and a fold state, so the API rows it). */
function store(): Database {
  const ix = openDb();
  migrateIndexer(ix, "sagitta", SAGITTA_MIGRATIONS);
  const market = ix.query(
    `INSERT INTO market (address, kind, source, coin, up_token, down_token, up_on_rise, feed_class, symbol, version, created_block, created_at, created_tx, coin_decimals, quote)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, 18, ?)`,
  );
  const state = ix.query(
    `INSERT INTO market_state (market, block_number, log_index, ts, status, up_pot, down_pot, up_supply, down_supply, up_escrow_shares, down_escrow_shares, escrow, total_owed,
       accrued_burn, head, tail, last_tick_wad, last_time, last_obs, retire_time, up_epoch, down_epoch, readings) VALUES (?, 1, 0, ?, ?, '0', '0', '0', '0', '0', '0', '0', '0', '0', 0, 0, ?, ?, ?, 0, 0, 0, 1)`,
  );
  const feed = ix.query("INSERT INTO relayed_feed (feed, source, decimals, description, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, ?, 1, 0, ?, ?)");
  const tx = `0x${"ab".repeat(32)}`;
  let token = 0xd000;
  const add = (m: string, kind: 1 | 2, source: string, feedClass: number, symbol: string, status = 0) => {
    market.run(m, kind, source, kind === 2 ? addr(0xc0) : null, addr(token++), addr(token++), kind === 2 ? 0 : 1, feedClass, symbol, T - 600, tx, kind === 2 ? addr(0) : null);
    state.run(m, T - 600, status, (BigInt(V4_TICK) * 10n ** 18n).toString(), T - 600, T - 600);
  };
  add(M.stock, 1, F.stock, 1, STOCK.symbol);
  add(M.btc, 1, F.btc, 0, "BTC");
  add(M.pump, 1, F.pump, 2, "BONK");
  add(M.pons, 1, F.pons, 2, "PEPE");
  add(M.v4, 2, F.oracle, 0, "KOI");
  add(M.frozen, 1, F.frozen, 0, "OLD", 2);
  feed.run(F.stock, STOCK.source, 18, STOCK.description, T - 600, tx);
  feed.run(F.btc, BTC.source, 8, BTC.description, T - 600, tx);
  feed.run(F.pump, `0x${"01".repeat(32)}`, 18, "BONK / SOL", T - 600, tx);
  feed.run(F.pons, `0x${"02".repeat(32)}`, 18, "PEPE / ETH", T - 600, tx);
  feed.run(F.frozen, BTC.source, 8, BTC.description, T - 600, tx);
  const pool = ix.query("INSERT INTO pool_feed (feed, feed_id, origin, pool, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, ?, 1, 0, ?, ?)");
  pool.run(F.pump, `0x${"00".repeat(32)}`, ORIGINS.solana.id, SOL_POOL, T - 600, tx);
  pool.run(F.pons, `0x${"00".repeat(32)}`, ORIGINS.robinhood.id, RH_POOL, T - 600, tx);
  // the Pons feed's newest round: its price until the pool's first swap is read
  ix.query("INSERT INTO relayed_round (feed, round, answer, observed_at, ref, flags, poster, block_number, log_index, ts, tx_hash) VALUES (?, 1, ?, ?, '1', 0, ?, 1, 0, ?, ?)").run(
    F.pons,
    (2n * 10n ** 15n).toString(),
    T - 300,
    addr(0xbeef),
    T - 290,
    tx,
  );
  // the Montra coin's newest proven reading
  ix.query("INSERT INTO v4_reading (oracle, tau, tick, sqrt_price_x96, poster, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, '1', ?, 1, 0, ?, ?)").run(F.oracle, T - 100, V4_TICK, addr(0xbeef), T - 90, tx);
  return ix;
}

/** The pool account PumpSwap holds for SOL_POOL: its base (the coin) at 43 and its quote at 75. */
function poolAccount(): Uint8Array {
  const data = new Uint8Array(211);
  data.set(base58Decode(COIN), 43);
  data.set(base58Decode(WSOL.mint), 75);
  return data;
}

/** Fake sources: what each one was asked, and answers a test can change. */
function fakes() {
  const asked = { jupiter: [] as string[][], accounts: [] as string[][], pons: [] as string[][] };
  const answer = { jupiter: new Map<string, number>([[STOCK.account, 412.5], [COIN, 0.002], [WSOL.mint, 200]]), pons: new Map<string, number>(), jupiterFails: false };
  const btc = encodeFeed({ description: "BTC / USD", decimals: 8, roundId: 7, slot: 1n, timestamp: T - 20, answer: 9_100_012_000_000n });
  const sources: SampleSources = {
    async jupiter(mints) {
      asked.jupiter.push([...mints]);
      if (answer.jupiterFails) throw new Error("HTTP 429");
      return new Map([...answer.jupiter].filter(([m]) => mints.includes(m)));
    },
    async accounts(addresses) {
      asked.accounts.push([...addresses]);
      return addresses.map((a) => (a === BTC.account ? { owner: CHAINLINK.store, data: btc } : { owner: PUMPSWAP.program, data: poolAccount() }));
    },
    async ponsTicks(ids) {
      asked.pons.push([...ids]);
      return answer.pons;
    },
  };
  return { asked, answer, sources };
}

function setup() {
  const ix = store();
  const box = new Database(":memory:");
  migrate(box, "api", SAMPLE_MIGRATIONS);
  const f = fakes();
  const t = { now: T * 1000 };
  const sampler = new DisplaySampler({ db: box, indexer: () => ix, sources: f.sources, now: () => t.now });
  const rows = (m: string) => box.query<{ ts: number; price: number }, [string]>("SELECT ts, price FROM display_sample WHERE market = ? ORDER BY ts").all(m);
  return { ix, box, f, t, sampler, rows };
}

describe("display samples", () => {
  test("one batched read per source; each market priced from its own source, before its row's scale; frozen markets skipped", async () => {
    const { f, t, sampler, rows } = setup();
    expect(await sampler.tick()).toBe(4);
    // the first tick learns the Pump.fun pool's coin (one account read, beside the feed's), so only the stock asks Jupiter
    expect(f.asked.jupiter).toEqual([[STOCK.account]]);
    expect(f.asked.accounts).toEqual([[BTC.account, poolEntry("solana", SOL_POOL, "BONK")!.account]]);
    expect(f.asked.pons).toEqual([[RH_POOL]]);
    expect(rows(M.stock)).toEqual([{ ts: T, price: 412.5 }]);
    expect(rows(M.btc)).toEqual([{ ts: T, price: 91_000.12 }]);
    expect(rows(M.pump)).toEqual([]);
    // no swap read yet: the Pons feed's newest round
    expect(rows(M.pons)).toEqual([{ ts: T, price: 0.002 }]);
    expect(rows(M.v4)[0]!.price).toBeCloseTo(1.0001 ** -V4_TICK, 9);
    expect(rows(M.frozen)).toEqual([]);

    t.now += 15_000;
    f.answer.pons.set(RH_POOL, PONS_TICK);
    expect(await sampler.tick()).toBe(5);
    // the coin is known now: one Jupiter call carries the stock, the coin and wrapped SOL; no account is read again but the feed's
    expect(f.asked.jupiter[1]!.sort()).toEqual([STOCK.account, COIN, WSOL.mint].sort());
    expect(f.asked.accounts[1]).toEqual([BTC.account]);
    // SOL per whole coin (0.002 / 200), as the feed's raw-unit price
    expect(rows(M.pump).map((r) => r.ts)).toEqual([T + 15]);
    expect(rows(M.pump)[0]!.price).toBeCloseTo(0.00001 / poolScale("solana"), 12);
    expect(rows(M.pons).at(-1)!.price).toBeCloseTo(1.0001 ** -PONS_TICK, 12);

    // a source that fails writes nothing for its markets; the rest go on
    t.now += 15_000;
    f.answer.jupiterFails = true;
    expect(await sampler.tick()).toBe(3);
    expect(rows(M.stock).map((r) => r.ts)).toEqual([T, T + 15]);
    expect(rows(M.btc).map((r) => r.ts)).toEqual([T, T + 15, T + 30]);
  });

  test("thinning: every sample for 15 minutes, the last of each 4 minutes to 4 h, the last of each hour to 7 days", () => {
    const { box } = setup();
    const insert = box.query("INSERT INTO display_sample (market, ts, price) VALUES (?, ?, ?)");
    const now = T;
    for (let ts = now - 8 * 86_400; ts <= now; ts += 15) insert.run(M.btc, ts, ts);
    thinSamples(box, now);
    const kept = box.query<{ ts: number }, [string]>("SELECT ts FROM display_sample WHERE market = ? ORDER BY ts").all(M.btc).map((r) => r.ts);
    expect(kept[0]).toBeGreaterThanOrEqual(now - SAMPLE_KEEP_S);
    expect(kept.filter((ts) => ts >= now - 900)).toHaveLength(61);
    const mid = kept.filter((ts) => ts >= now - 14_400 && ts < now - 900);
    expect(new Set(mid.map((ts) => Math.floor(ts / 240))).size).toBe(mid.length);
    expect(mid.length).toBeLessThanOrEqual(57);
    const old = kept.filter((ts) => ts < now - 14_400);
    expect(new Set(old.map((ts) => Math.floor(ts / 3600))).size).toBe(old.length);
    expect(kept.length).toBeLessThan(300);
    // the last sample of each hour stays (the newest hour is cut at 4 h)
    expect(old.slice(0, -1).every((ts) => ts % 3600 >= 3600 - 15)).toBe(true);
  });

  test("a run of one price keeps its first and last points", () => {
    expect(thinRuns([[1, 5], [2, 5], [3, 5], [4, 6], [5, 6], [6, 6], [7, 6]])).toEqual([[1, 5], [3, 5], [4, 6], [7, 6]]);
    expect(thinRuns([[1, 5]])).toEqual([[1, 5]]);
  });

  test("GET /api/markets serves them beside the applied readings, at the row's display scale; none for a box without them", async () => {
    const { ix, box, f, t, sampler } = setup();
    await sampler.tick();
    t.now += 15_000;
    await sampler.tick();
    const api = (displaySamples: SagittaApi["o"]["displaySamples"]) =>
      new SagittaApi({ db: () => ix, deployment: null, chainId: 99_901, client: null, memo: new Memo({ now: () => t.now }), now: () => t.now, displaySamples });
    const r = await markets(api((nowS) => samplesByMarket(box, nowS - SAMPLE_KEEP_S)));
    const of = (m: string) => r.markets.find((x) => x.market.toLowerCase() === m)!;
    expect(of(M.btc).samples).toEqual([[T, 91_000.12], [T + 15, 91_000.12]]);
    // a Pump.fun coin in SOL per whole coin: the feed's pool scale, as its applied readings
    expect(of(M.pump).samples[0]![1]).toBeCloseTo(0.00001, 12);
    expect(of(M.stock).samples.map(([, p]) => p)).toEqual([412.5, 412.5]);
    expect(of(M.stock).series).toEqual([]);
    expect(f.asked.jupiter).toHaveLength(2);
    const none = await markets(api(null));
    expect(none.markets.every((m) => m.samples.length === 0)).toBe(true);
  });
});
