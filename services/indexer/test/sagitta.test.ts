import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Hex } from "viem";
import { openDb, type Database } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import type { Address } from "../src/rpc";
import { ContractEventsPlugin, EVENT_KINDS, TRADE_EVENT_KINDS, tradeEvents, type ContractDef } from "../src/sagitta/events";
import { FakeChain, FakeUpstream, type LogSpec } from "./fake-chain";

// A toy ABI standing in for the core contracts until their ABIs land.
const FACTORY_ABI = parseAbi(["event MarketCreated(address indexed market, address indexed coin, address up, address down)"]);
const MARKET_ABI = parseAbi([
  "event Committed(uint256 indexed id, address indexed owner, uint8 side, uint256 amount)",
  "event Executed(uint256 indexed id, address indexed recipient, uint256 shares, uint256 eth, bool mint)",
]);
const FACTORY = "0x00000000000000000000000000000000000fac70" as Address;
const M1 = "0x5a9177a000000000000000000000000000000001" as Address;
const M2 = "0x5a9177a000000000000000000000000000000002" as Address;
const COIN = "0x39dbed3a2bd333467115de45665cc57f813c4571" as Address;
const ALICE = "0x00000000000000000000000000000000000a11ce" as Address;

const created = (market: Address): LogSpec => ({
  address: FACTORY,
  topics: encodeEventTopics({ abi: FACTORY_ABI, eventName: "MarketCreated", args: { market, coin: COIN } }) as Hex[],
  data: encodeAbiParameters([{ type: "address" }, { type: "address" }], [market, market]),
});
const committed = (market: Address, id: bigint, amount: bigint): LogSpec => ({
  address: market,
  topics: encodeEventTopics({ abi: MARKET_ABI, eventName: "Committed", args: { id, owner: ALICE } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint8" }, { type: "uint256" }], [0, amount]),
});
const executed = (market: Address, id: bigint, mint: boolean): LogSpec => ({
  address: market,
  topics: encodeEventTopics({ abi: MARKET_ABI, eventName: "Executed", args: { id, recipient: ALICE } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "bool" }], [123n, 456n, mint]),
});

const market: ContractDef = {
  abi: MARKET_ABI,
  handlers: {
    Committed: ({ args, log }) => ({ kind: "commit", market: log.address, actor: args.owner as Address, side: Number(args.side) as 0 | 1, eth: args.amount as bigint, ticket: args.id as bigint }),
    Executed: ({ args, log }) => ({
      kind: args.mint ? "buy" : "sell",
      market: log.address,
      actor: args.recipient as Address,
      tokens: args.shares as bigint,
      eth: args.eth as bigint,
      ticket: args.id as bigint,
    }),
  },
};

function build(chain: FakeChain, db: Database = openDb()) {
  const plugin = new ContractEventsPlugin({ templates: { market } });
  plugin.register({
    id: "factory:v1",
    abi: FACTORY_ABI,
    addresses: [FACTORY],
    startBlock: chain.first + 1,
    handlers: {
      MarketCreated: ({ args, log }, ctx) => {
        ctx.spawn({ template: "market", address: args.market as Address, createdBlock: log.blockNumber });
        return { kind: "listed", market: args.market as Address, data: { coin: args.coin, up: args.up } };
      },
    },
  });
  const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { blockTimestamps: true })], log: silentLogger });
  indexer.use(plugin);
  return { db, plugin, indexer };
}

// M1 is created at 1005 and trades in the same chunk; M2 at 1150.
const story = (b: number): LogSpec[] =>
  ({
    1_005: [created(M1)],
    1_006: [committed(M1, 1n, 10n ** 17n)],
    1_010: [executed(M1, 1n, true)],
    1_150: [created(M2), committed(M2, 1n, 5n)],
    1_160: [executed(M2, 1n, true), committed(M1, 2n, 7n)],
    1_170: [executed(M1, 2n, false)],
  })[b] ?? [];

describe("contract event registry", () => {
  test("decodes registered events into trade events, spawning markets from the factory", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(250, story);
    const { db, indexer } = build(chain);
    await indexer.syncToHead();
    const all = tradeEvents(db, { limit: 500 }).reverse();
    expect(all.map((e) => [e.blockNumber, e.kind, e.market])).toEqual([
      [1_005, "listed", M1],
      [1_006, "commit", M1],
      [1_010, "buy", M1],
      [1_150, "listed", M2],
      [1_150, "commit", M2],
      [1_160, "buy", M2],
      [1_160, "commit", M1],
      [1_170, "sell", M1],
    ]);
    expect(all[1]).toMatchObject({ actor: ALICE, side: 0, eth: 10n ** 17n, ticket: 1n, event: "Committed" });
    // `data` is the handler's own: viem decodes addresses checksummed.
    expect(all[0]!.data).toEqual({ coin: "0x39dBED3a2bd333467115dE45665cC57F813C4571", up: "0x5A9177A000000000000000000000000000000001" });
    expect(tradeEvents(db, { market: M1, kinds: ["buy", "sell"] }).map((e) => e.kind)).toEqual(["sell", "buy"]);
    expect(tradeEvents(db, { actor: ALICE }).length).toBe(6);
    expect(indexer.cursor(`market:${M2}`)).toBe(chain.head - 20);
  });

  test("a restarted indexer revives spawned markets from the database", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(250, story);
    const first = build(chain);
    await first.indexer.syncToHead();
    chain.mine(30, (b) => (b === 1_260 ? [committed(M2, 9n, 1n)] : []));
    const again = build(chain, first.db);
    await again.indexer.syncToHead();
    expect(tradeEvents(again.db, { market: M2, kinds: ["commit"] }).map((e) => e.ticket)).toEqual([9n, 1n]);
    expect(again.db.query("SELECT COUNT(*) AS n FROM child_source").get()).toEqual({ n: 2 });
  });

  test("a reorg below a market's creation removes the market and its events", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(200, story);
    const { db, indexer } = build(chain);
    await indexer.syncToHead();
    expect(db.query("SELECT COUNT(*) AS n FROM child_source").get()).toEqual({ n: 2 });
    // The new branch never creates M2.
    chain.reorg(1_149, 60);
    await indexer.syncToHead();
    expect(db.query("SELECT id FROM child_source").all()).toEqual([{ id: `market:${M1}` }]);
    expect(tradeEvents(db, { market: M2 })).toEqual([]);
    expect(indexer.cursor(`market:${M2}`)).toBeUndefined();
  });

  test("rejects handlers for events the ABI lacks, and unknown kinds", async () => {
    expect(() => new ContractEventsPlugin().register({ id: "x", abi: MARKET_ABI, addresses: [M1], startBlock: 1, handlers: { Nope: () => null } })).toThrow("no event Nope");
    const chain = new FakeChain(1_000);
    chain.mine(40, (b) => (b === 1_002 ? [committed(M1, 1n, 1n)] : []));
    const plugin = new ContractEventsPlugin();
    plugin.register({ id: "m", abi: MARKET_ABI, addresses: [M1], startBlock: 1_001, handlers: { Committed: ({ log }) => ({ kind: "settle" as never, market: log.address }) } });
    const indexer = new Indexer({ db: openDb(), upstreams: [new FakeUpstream(chain)], log: silentLogger });
    indexer.use(plugin);
    // A handler bug is a local error: its source is quarantined, its chunk is not written, and no upstream is blamed.
    const r = await indexer.tick();
    expect(r.caughtUp).toBe(true);
    const [q] = indexer.status().quarantined;
    expect(q).toMatchObject({ source: "sagitta:m", failures: 1 });
    expect(q!.error).toStartWith("source sagitta:m: ");
    expect(q!.error).toContain("unknown trade event kind settle");
    expect(indexer.status().cooling).toEqual([]);
    expect(indexer.cursor("sagitta:m")).toBe(1_000);
    expect(tradeEvents(indexer.db)).toEqual([]);
  });

  test("the kinds: the feed kinds without settle and redeem (a fill is buy or sell), plus the core's own events; every kind has a source", () => {
    for (const k of ["buy", "sell", "claim", "rebalance", "listed", "burn", "commit", "refund", "donate", "reanchor"]) expect(TRADE_EVENT_KINDS).toContain(k as never);
    expect(TRADE_EVENT_KINDS).not.toContain("settle" as never);
    expect(TRADE_EVENT_KINDS).not.toContain("redeem" as never);
    expect(new Set(Object.values(EVENT_KINDS).flat())).toEqual(new Set(TRADE_EVENT_KINDS));
  });
});
