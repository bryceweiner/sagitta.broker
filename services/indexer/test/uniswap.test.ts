import { describe, expect, test } from "bun:test";
import { decodeEventLog, decodeFunctionData, encodeEventTopics, encodeFunctionResult, parseAbiItem, type Hex } from "viem";
import { UNISWAP } from "@sagitta/config";
import { bucketOf, candlesOf, MAX_BUCKETS, ord, RESOLUTIONS, type TradePoint } from "../src/candles";
import { openDb, type Database } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import type { Address } from "../src/rpc";
import { BURN_TOPIC, ERC20_ABI, FACTORY_ABI, MINT_TOPIC, POOL_ABI, SWAP_EVENT } from "../src/uniswap/abi";
import { pushCost } from "../src/uniswap/depth";
import { describeV3Pool, poolCandles, poolDepth, poolSummary24h, poolTrades, UniswapV3Plugin, V3_POOL_TEMPLATE, v3PoolSpawn } from "../src/uniswap/plugin";
import { ContractEventsPlugin } from "../src/sagitta/events";
import { ethPerCoin } from "../src/uniswap/price";
import { burnLog, FakeChain, FakeUpstream, mintLog, RecordedChain, swapLog, type LogSpec } from "./fake-chain";
import { loadV3Fixture } from "./fixtures";

const fx = loadV3Fixture();
const fromBlock = Number(fx.range.fromBlock);
const toBlock = Number(fx.range.toBlock);
const wethIsToken0 = fx.pool.token0.toLowerCase() !== fx.pool.coin.toLowerCase();
const poolAddr = fx.pool.address.toLowerCase() as Address;

/** Swaps decoded independently of the plugin, for the reference numbers. */
const reference = fx.logs.map((l) => {
  const { args } = decodeEventLog({ abi: [SWAP_EVENT], data: l.data, topics: l.topics as [Hex, ...Hex[]] });
  const header = fx.headers.find((h) => h.hash.toLowerCase() === l.blockHash.toLowerCase())!;
  const weth = wethIsToken0 ? args.amount0 : args.amount1;
  const coin = wethIsToken0 ? args.amount1 : args.amount0;
  return {
    block: Number(BigInt(l.blockNumber)),
    logIndex: Number(BigInt(l.logIndex)),
    ts: header.timestamp,
    side: weth > 0n ? ("buy" as const) : ("sell" as const),
    eth: weth < 0n ? -weth : weth,
    coin: coin < 0n ? -coin : coin,
    price: ethPerCoin(args.sqrtPriceX96, wethIsToken0, fx.pool.coinDecimals),
    sqrtPriceX96: args.sqrtPriceX96,
    liquidity: args.liquidity,
  };
});

function indexFixture(db: Database = openDb()) {
  // Official-RPC-like: logs carry blockTimestamp 0x0, so timestamps come from the recorded headers.
  const chain = new RecordedChain(fx.headers, fx.logs, toBlock + 25);
  const u = new FakeUpstream(chain, { name: "official" });
  const plugin = new UniswapV3Plugin();
  const indexer = new Indexer({ db, upstreams: [u], log: silentLogger });
  indexer.use(plugin);
  plugin.addPool({ address: fx.pool.address, coin: fx.pool.coin, token0: fx.pool.token0, token1: fx.pool.token1, fee: fx.pool.fee, coinDecimals: fx.pool.coinDecimals, startBlock: fromBlock, symbol: fx.pool.symbol, tickSpacing: fx.pool.tickSpacing });
  return { db, u, plugin, indexer };
}

describe("recorded PONS/WETH swaps (mainnet, 2026-11-04)", async () => {
  const { db, u, indexer } = indexFixture();
  await indexer.syncToHead();

  test("every swap lands once in the trades table, with header timestamps and WETH-side direction", () => {
    const trades = poolTrades(db, poolAddr, { limit: 500 }).reverse();
    expect(trades.length).toBe(fx.logs.length);
    trades.forEach((t, i) => {
      const r = reference[i]!;
      expect([t.blockNumber, t.logIndex, t.ts, t.side, t.ethWei, t.coinRaw]).toEqual([r.block, r.logIndex, r.ts, r.side, r.eth, r.coin]);
      expect(t.priceEth).toBe(r.price);
    });
    expect(new Set(trades.map((t) => t.side))).toEqual(new Set(["buy", "sell"]));
  });

  test("1m/5m/1h candles equal an independent fold of the swaps", () => {
    const points: TradePoint[] = reference.map((r) => ({ ts: r.ts, ord: ord(r.block, r.logIndex), price: r.price, ethWei: r.eth, coinRaw: r.coin, side: r.side }));
    for (const res of RESOLUTIONS) {
      const want = candlesOf(points, res);
      const got = poolCandles(db, poolAddr, res, reference[0]!.ts, reference.at(-1)!.ts + 1, { fill: false });
      expect(got).toEqual(want);
    }
    // Filled 1m candles cover every minute between the first and last swap.
    const filled = poolCandles(db, poolAddr, 60, reference[0]!.ts, reference.at(-1)!.ts + 1);
    expect(filled.length).toBe((bucketOf(reference.at(-1)!.ts, 60) - bucketOf(reference[0]!.ts, 60)) / 60 + 1);
  });

  test("24 h volume is the WETH leg summed over the window", () => {
    const now = reference.at(-1)!.ts + 60;
    const since = bucketOf(now - 86_400, 60);
    const s = poolSummary24h(db, poolAddr, now);
    const inWindow = reference.filter((r) => r.ts >= since);
    expect(s.volumeEth).toBe(inWindow.reduce((a, r) => a + r.eth, 0n));
    expect(s.buys + s.sells).toBe(inWindow.length);
    expect(s.close).toBe(reference.at(-1)!.price);
  });

  test("the manipulation cost comes from the in-range liquidity at the latest swap", () => {
    const last = reference.at(-1)!;
    const d = poolDepth(db, poolAddr)!;
    const want = pushCost({ wethIsToken0, feePips: fx.pool.fee }, last.sqrtPriceX96, last.liquidity, 100);
    expect([d.blockNumber, d.upWei, d.downCoin, d.downWei, d.costWei]).toEqual([last.block, want.upWei, want.downCoin, want.downWei, want.costWei]);
    // About 4.24 ETH moved PONS 1% on 2026-11-04.
    expect(Number(d.costWei) / 1e18).toBeCloseTo(4.24, 2);
  });

  test("re-running every chunk over the stored data changes nothing", async () => {
    const dump = (t: string) => db.query(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all();
    const before = ["pool_swap", "candle", "pool_depth"].map(dump);
    db.query("UPDATE cursor SET block = ?").run(fromBlock - 1);
    const again = new Indexer({ db, upstreams: [u], log: silentLogger });
    const plugin = new UniswapV3Plugin();
    again.use(plugin);
    await again.syncToHead();
    expect(["pool_swap", "candle", "pool_depth"].map(dump)).toEqual(before);
    expect(plugin.pool(fx.pool.address)?.symbol).toBe("PONS"); // revived from the table, not re-registered
  });
});

describe("pool registration", () => {
  test("rejects a pool that is not coin/WETH", () => {
    const db = openDb();
    const plugin = new UniswapV3Plugin();
    new Indexer({ db, upstreams: [new FakeUpstream(new FakeChain())], log: silentLogger }).use(plugin);
    expect(() =>
      plugin.addPool({ address: poolAddr, coin: fx.pool.coin, token0: fx.pool.coin, token1: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", fee: 10_000, coinDecimals: 18, startBlock: 1 }),
    ).toThrow("coin and WETH");
  });

  // A pool, its coin and the Uniswap V3 factory, answering eth_call.
  const contracts = (factoryAnswer: Address) => {
    const state = { token0: fx.pool.token0, token1: fx.pool.token1, fee: fx.pool.fee, tickSpacing: fx.pool.tickSpacing } as const;
    const pool = (data: Hex): Hex => {
      const { functionName } = decodeFunctionData({ abi: POOL_ABI, data });
      if (!(functionName in state)) throw new Error("revert");
      return encodeFunctionResult({ abi: POOL_ABI, functionName, result: state[functionName as keyof typeof state] } as never);
    };
    const coin = (data: Hex): Hex => {
      const { functionName } = decodeFunctionData({ abi: ERC20_ABI, data });
      return encodeFunctionResult({ abi: ERC20_ABI, functionName, result: functionName === "decimals" ? 18 : "PONS" } as never);
    };
    const factory = (data: Hex): Hex => {
      const { args } = decodeFunctionData({ abi: FACTORY_ABI, data });
      const ours = args[0].toLowerCase() === fx.pool.token0.toLowerCase() && args[1].toLowerCase() === fx.pool.token1.toLowerCase() && args[2] === fx.pool.fee;
      return encodeFunctionResult({ abi: FACTORY_ABI, functionName: "getPool", result: ours ? factoryAnswer : "0x0000000000000000000000000000000000000000" });
    };
    return new Map([
      [poolAddr, pool],
      [fx.pool.coin.toLowerCase(), coin],
      [UNISWAP.v3.factory.toLowerCase(), factory],
    ]);
  };

  test("describeV3Pool reads tokens, fee, decimals and the factory's own pool in two Multicall3 calls", async () => {
    const u = new FakeUpstream(new FakeChain(), { contracts: contracts(fx.pool.address) });
    const d = await describeV3Pool(u, fx.pool.address);
    expect(d).toMatchObject({ coin: fx.pool.coin.toLowerCase(), fee: 10_000, tickSpacing: 200, coinDecimals: 18, symbol: "PONS" });
    expect(u.count("eth_call")).toBe(2);
  });

  test("discover: a pool another table names is checked, registered from its block and indexed; an impostor is refused once", async () => {
    // the recorded swaps, plus the pool's own reads answering eth_call
    const chain = new RecordedChain(fx.headers, fx.logs, toBlock + 25);
    const db = openDb();
    db.exec("CREATE TABLE listed (pool TEXT, block INTEGER)");
    db.query("INSERT INTO listed VALUES (?, ?)").run(poolAddr, fromBlock);
    const impostor = "0x00000000000000000000000000000000000b0b00" as Address;
    db.query("INSERT INTO listed VALUES (?, ?)").run(impostor, fromBlock);
    const u = new FakeUpstream(chain, { name: "official", contracts: contracts(fx.pool.address) });
    const plugin = new UniswapV3Plugin({ discover: (d) => d.query<{ pool: Address; block: number }, []>("SELECT pool, block FROM listed").all().map((r) => ({ address: r.pool, startBlock: r.block })) });
    const indexer = new Indexer({ db, upstreams: [u], log: silentLogger });
    indexer.use(plugin);
    await indexer.syncToHead();
    expect(plugin.pool(poolAddr)).toMatchObject({ coin: fx.pool.coin.toLowerCase(), fee: 10_000, startBlock: fromBlock });
    expect(poolTrades(db, poolAddr, { limit: 500 }).length).toBe(fx.logs.length);
    expect(plugin.refused.get(impostor)).toContain("not a Uniswap V3 pool");
    // neither is described again: no further reads of the pool, the impostor or the factory
    const described = () => u.calls.filter((c) => c.method === "eth_call" && JSON.stringify(c.params).toLowerCase().includes(poolAddr.slice(2))).length;
    const before = described();
    await indexer.tick();
    await indexer.tick();
    expect(described()).toBe(before);
  });

  test("describeV3Pool rejects a contract that answers like a pool but is not the factory's", async () => {
    const u = new FakeUpstream(new FakeChain(), { contracts: contracts("0x00000000000000000000000000000000deadbeef") });
    await expect(describeV3Pool(u, fx.pool.address)).rejects.toThrow("is not the Uniswap V3 factory's pool");
  });

  test("addPool refuses to run inside a chunk's transaction", () => {
    const db = openDb();
    const plugin = new UniswapV3Plugin();
    new Indexer({ db, upstreams: [new FakeUpstream(new FakeChain())], log: silentLogger }).use(plugin);
    const cfg = { address: poolAddr, coin: fx.pool.coin, token0: fx.pool.token0, token1: fx.pool.token1, fee: 10_000, coinDecimals: 18, startBlock: 1 };
    expect(() => db.transaction(() => plugin.addPool(cfg))()).toThrow("spawn the v3-pool template");
    expect(plugin.pool(poolAddr)).toBeUndefined();
  });

  test("candle reads refuse a range wider than MAX_BUCKETS before reading anything", () => {
    const { db } = indexFixture();
    expect(() => poolCandles(db, poolAddr, 60, 0, 60 * (MAX_BUCKETS + 1), { fill: false })).toThrow(`more than ${MAX_BUCKETS} buckets`);
    expect(() => poolCandles(db, poolAddr, 0, 0, 60)).toThrow("bad resolution");
  });
});

describe("reorgs rebuild candles and depth", () => {
  const POOL = "0x10cc6bd38112cac182db90b6a71d8bb5939526ba" as Address;
  const COIN = "0x39dbed3a2bd333467115de45665cc57f813c4571" as Address;
  const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73" as Address;
  const sqrtAt = (b: number, salt: number) => 8_235_296_952_893_146_442_075_882_263_361n + BigInt(((b * 7919 + salt * 104_729) % 2_000) - 1_000) * 1_000_000_000_000_000_000_000_000n;
  const swaps = (salt: number) => (b: number) =>
    b % 3 === 0
      ? [
          swapLog(POOL, {
            amount0: (b + salt) % 2 === 0 ? 10n ** 17n : -(10n ** 17n),
            amount1: (b + salt) % 2 === 0 ? -(10n ** 21n) : 10n ** 21n,
            sqrtPriceX96: sqrtAt(b, salt),
            liquidity: 87_552_399_068_172_886_399_479n + BigInt(salt),
            tick: 92_881,
          }),
        ]
      : [];
  const dump = (db: Database) => ["pool_swap", "candle", "pool_depth"].map((t) => db.query(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all());
  const make = (chain: FakeChain, db = openDb()) => {
    const plugin = new UniswapV3Plugin();
    const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { blockTimestamps: true })], log: silentLogger });
    indexer.use(plugin);
    plugin.addPool({ address: POOL, coin: COIN, token0: WETH, token1: COIN, fee: 10_000, coinDecimals: 18, startBlock: chain.first + 1 });
    return { db, indexer };
  };

  test("after a reorg the tables equal a fresh index of the final chain", async () => {
    // 20 s blocks so the reorged stretch spans several 1m and 5m buckets, and part of an hour.
    const chain = new FakeChain(1_000, 1_793_750_400, 20);
    chain.mine(400, swaps(0));
    const live = make(chain);
    await live.indexer.syncToHead();
    chain.reorg(chain.head - 60, 90, swaps(1));
    await live.indexer.syncToHead();
    const fresh = make(chain);
    await fresh.indexer.syncToHead();
    expect(dump(live.db)).toEqual(dump(fresh.db));
    expect(live.db.query("SELECT COUNT(*) AS n FROM reorg_log").get()).toEqual({ n: 1 });
  });

  test("a pool registered from a contract event (the v3-pool template) is undone by a reorg below its listing", async () => {
    // A stand-in factory whose PoolListed event registers the pool, as a MarketCreated handler will.
    const LISTED = parseAbiItem("event PoolListed(address indexed pool)");
    const FACTORY = "0x00000000000000000000000000000000000fac70" as Address;
    const listed: LogSpec = { address: FACTORY, topics: encodeEventTopics({ abi: [LISTED], eventName: "PoolListed", args: { pool: POOL } }) as Hex[], data: "0x" };
    const cfg = { address: POOL, coin: COIN, token0: WETH, token1: COIN, fee: 10_000, coinDecimals: 18, startBlock: 1_005 };
    const build = (chain: FakeChain, db = openDb()) => {
      const events = new ContractEventsPlugin();
      events.register({
        id: "factory",
        abi: [LISTED],
        addresses: [FACTORY],
        startBlock: chain.first + 1,
        handlers: {
          PoolListed: ({ args, log }, ctx) => {
            ctx.spawn(v3PoolSpawn({ ...cfg, address: args.pool as Address }, log.blockNumber));
            return { kind: "listed", market: args.pool as Address };
          },
        },
      });
      const v3 = new UniswapV3Plugin();
      const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { blockTimestamps: true })], log: silentLogger }).use(events).use(v3);
      return { db, indexer, v3 };
    };
    const chain = new FakeChain(1_000, 1_793_750_400, 20);
    chain.mine(200, (b) => [...(b === 1_005 ? [listed] : []), ...swaps(0)(b)]);
    const live = build(chain);
    await live.indexer.syncToHead();
    expect(live.indexer.cursor(`${V3_POOL_TEMPLATE}:${POOL}`)).toBe(chain.head - 20);
    expect(poolTrades(live.db, POOL, { limit: 500 }).length).toBe(Math.floor((chain.head - 20) / 3) - Math.floor(1_004 / 3));
    expect(live.v3.pool(POOL)?.coin).toBe(COIN);
    // A restart revives the pool from child_source, and a reorg below the listing removes it with everything it indexed.
    const again = build(chain, live.db);
    chain.reorg(1_003, 220, swaps(1));
    await again.indexer.syncToHead();
    expect(again.indexer.cursor(`${V3_POOL_TEMPLATE}:${POOL}`)).toBeUndefined();
    expect(live.db.query("SELECT COUNT(*) AS n FROM child_source").get()).toEqual({ n: 0 });
    expect(poolTrades(live.db, POOL)).toEqual([]);
    expect(poolDepth(live.db, POOL)).toBeNull();
  });

  test("a reorg that removes a pool's only swap removes its candles and depth (fork below every stored block)", async () => {
    const chain = new FakeChain(1_000, 1_793_750_400, 20);
    chain.mine(76, (b) => (b === 1_033 ? swaps(0)(1_032) : [])); // one swap, at block 1033
    const live = make(chain);
    await live.indexer.syncToHead();
    expect(poolDepth(live.db, POOL)).not.toBeNull();
    // Everything stored (1033 and the chunk end) is replaced: the rollback lands below the pool's start block.
    chain.reorg(1_030, 60);
    await live.indexer.syncToHead();
    expect(poolDepth(live.db, POOL)).toBeNull();
    expect(poolTrades(live.db, POOL)).toEqual([]);
    expect(live.db.query("SELECT COUNT(*) AS n FROM candle").get()).toEqual({ n: 0 });
  });
});

describe("Mint and Burn move the depth's in-range liquidity", () => {
  const POOL = "0x10cc6bd38112cac182db90b6a71d8bb5939526ba" as Address;
  const COIN = "0x39dbed3a2bd333467115de45665cc57f813c4571" as Address;
  const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73" as Address;
  const S = 8_235_296_952_893_146_442_075_882_263_361n;
  const T = 92_881;
  const L0 = 87_552_399_068_172_886_399_479n;
  const L1 = 50_000_000_000_000_000_000_000n;
  const cost = (L: bigint) => pushCost({ wethIsToken0: true, feePips: 10_000 }, S, L, 100).costWei;
  const swap = (L: bigint) => swapLog(POOL, { amount0: 10n ** 17n, amount1: -(10n ** 21n), sqrtPriceX96: S, liquidity: L, tick: T });
  const story = (lateMint: boolean) => (b: number): LogSpec[] =>
    ({
      1_010: [swap(L0)],
      1_020: [burnLog(POOL, { tickLower: -887_200, tickUpper: 887_200, amount: L0 / 4n })], // full range: in range
      1_030: [
        mintLog(POOL, { tickLower: 93_000, tickUpper: 93_200, amount: 10n ** 30n }), // above the tick: out of range
        mintLog(POOL, { tickLower: 92_600, tickUpper: T, amount: 10n ** 30n }), // ends at the tick: out, as the pool decides
      ],
      1_040: lateMint ? [mintLog(POOL, { tickLower: T, tickUpper: 93_000, amount: L0 / 10n })] : [], // starts at the tick: in
      1_050: [burnLog(POOL, { tickLower: T, tickUpper: 93_000, amount: 0n })], // a fee poke changes nothing
      1_100: [swap(L1)], // the next swap reports the pool's own liquidity again
    })[b] ?? [];
  const make = (chain: FakeChain, db = openDb()) => {
    const plugin = new UniswapV3Plugin();
    const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { blockTimestamps: true })], log: silentLogger });
    indexer.use(plugin);
    plugin.addPool({ address: POOL, coin: COIN, token0: WETH, token1: COIN, fee: 10_000, coinDecimals: 18, startBlock: chain.first + 1 });
    return { db, indexer };
  };
  const dump = (db: Database) => ["pool_swap", "pool_liquidity", "candle", "pool_depth"].map((t) => db.query(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all());

  test("a burn after the latest swap lowers the cost when it lands; out-of-range mints and fee pokes change nothing", async () => {
    const chain = new FakeChain(1_000, 1_793_750_400, 20);
    chain.mine(45, story(true)); // safe head 1025: the swap and the burn
    const { db, indexer } = make(chain);
    await indexer.syncToHead();
    const burnt = L0 - L0 / 4n;
    expect(poolDepth(db, POOL)).toMatchObject({ blockNumber: 1_020, event: "burn", liquidity: burnt, costWei: cost(burnt) });
    expect(cost(burnt)).toBeLessThan(cost(L0));
    chain.mine(40, story(true)); // to 1065: both out-of-range mints, the in-range mint and the poke
    await indexer.syncToHead();
    const minted = burnt + L0 / 10n;
    expect(poolDepth(db, POOL)).toMatchObject({ blockNumber: 1_040, event: "mint", liquidity: minted, costWei: cost(minted) });
    expect(db.query("SELECT kind, COUNT(*) AS n FROM pool_liquidity GROUP BY kind ORDER BY kind").all()).toEqual([
      { kind: "burn", n: 2 },
      { kind: "mint", n: 3 },
    ]);
    chain.mine(60, story(true)); // to 1125: the next swap
    await indexer.syncToHead();
    expect(poolDepth(db, POOL)).toMatchObject({ blockNumber: 1_100, event: "swap", liquidity: L1, costWei: cost(L1) });
  });

  test("a reorg rebuilds the depth from the swaps, mints and burns that remain, as a fresh index would", async () => {
    const chain = new FakeChain(1_000, 1_793_750_400, 20);
    chain.mine(90, story(true));
    const live = make(chain);
    await live.indexer.syncToHead();
    expect(poolDepth(live.db, POOL)!.event).toBe("mint");
    chain.reorg(1_035, 55, story(false)); // the new branch never mints at 1040
    await live.indexer.syncToHead();
    expect(poolDepth(live.db, POOL)).toMatchObject({ blockNumber: 1_020, event: "burn", liquidity: L0 - L0 / 4n });
    const fresh = make(chain);
    await fresh.indexer.syncToHead();
    expect(dump(live.db)).toEqual(dump(fresh.db));
  });

  test("the event selectors are Uniswap V3's", () => {
    expect([MINT_TOPIC, BURN_TOPIC]).toEqual([
      "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde",
      "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c",
    ]);
  });
});
