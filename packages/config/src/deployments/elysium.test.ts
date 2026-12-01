// Elysium's deployment records (chains 99901 and 99801), in shared decision 2's shape: the bare pending stub until a
// deploy's core.json is written into them; then the core (the SignerSet, the Market's four facets, V4StateRoots and the
// HYPE/USD feed among it), the launch feeds as an array, the burn's launch values and the governance keys.
import { expect, test } from "bun:test";
import { getAddress } from "viem";
import { entryOfSource, FEED_CLASS, launchSpecOf, sourceOfAccount, stockEntry } from "../feed-identity";
import { SOL_CHAINLINK_FEEDS } from "../sol-chainlink";
import { SOL_STOCK_TOKENS } from "../sol-stocks";
import raw99901 from "./99901.json";
import raw99801 from "./99801.json";
import { ELYSIUM_CHAIN_ID, ELYSIUM_DEPLOYMENT, ELYSIUM_RECORD, ELYSIUM_START_BLOCK } from "./99901";
import { ELYSIUM_TESTNET_CHAIN_ID, ELYSIUM_TESTNET_DEPLOYMENT, ELYSIUM_TESTNET_RECORD } from "./99801";
import { elysiumFeedId, elysiumRelayedFeeds, parseElysiumDeployment, type ElysiumDeployment } from "./types";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const SOL = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;
const TSLAX = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!;
const TSLAON = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAon")!;

/** A deployed record as the writer emits it: the SOL feed, and two issuers' Tesla tokens under the one stem TSLA. */
function sampleRecord(): Record<string, unknown> {
  const row = (source: string, feed: string) => ({ ...launchSpecOf(entryOfSource(source)!), feed });
  return {
    chainId: 99901,
    status: "deployed",
    startBlock: 12_345,
    timelockDelay: 259_200,
    weth: A(2),
    core: {
      timelock: A(3),
      burnVault: A(4),
      registry: A(6),
      signerSet: A(5),
      marketImpl: A(7),
      marketFacets: [A(0xfa1), A(0xfa2), A(0xfa3), A(0xfa4)],
      factory: A(8),
      sideImpl: A(9),
      v4StateRoots: A(10),
      v4Factory: A(12),
      hypeUsd: A(11),
    },
    feeds: [row(sourceOfAccount(SOL.feed)!, A(15)), row(stockEntry(TSLAX).source, A(16)), row(stockEntry(TSLAON).source, A(17))],
    burn: null,
    governance: { safe: A(13), guardian: A(14), sentinel: A(18), signers: [A(19), A(20)], threshold: 1 },
  };
}

const bad = (edit: (o: any) => void) => () => {
  const o = sampleRecord();
  edit(o);
  parseElysiumDeployment(o, 99901);
};

test("both committed records load: the bare pending stub, or a full record on their own chain", () => {
  expect([ELYSIUM_CHAIN_ID, ELYSIUM_TESTNET_CHAIN_ID]).toEqual([99901, 99801]);
  for (const [raw, rec, deployed, id] of [
    [raw99901, ELYSIUM_RECORD, ELYSIUM_DEPLOYMENT, 99901],
    [raw99801, ELYSIUM_TESTNET_RECORD, ELYSIUM_TESTNET_DEPLOYMENT, 99801],
  ] as const) {
    expect((raw as { chainId: number }).chainId).toBe(id);
    if (rec === null) {
      expect(raw as unknown).toEqual({ chainId: id, status: "pending" });
      expect(deployed).toBeNull();
      continue;
    }
    // the deployment is the record once it is deployed, and only then
    expect(deployed).toBe(rec.status === "deployed" ? rec : null);
    const addresses = JSON.stringify(rec).match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? [];
    for (const a of addresses) expect(getAddress(a)).toBe(a as `0x${string}`);
    // every launch feed is a listed source, with the class and stem its entry fixes
    for (const f of rec.feeds) {
      const e = entryOfSource(f.source);
      expect(e, f.symbol).not.toBeNull();
      expect([f.symbol, f.decimals, f.description, f.feedClass]).toEqual([e!.stem, e!.decimals, e!.description, e!.feedClass]);
    }
  }
  if (ELYSIUM_DEPLOYMENT === null) expect(ELYSIUM_START_BLOCK).toBeNull();
});

test("a deployed record: shared decision 2's shape, a stem shared by two issuers, the relayed feeds", () => {
  const d: ElysiumDeployment = parseElysiumDeployment(sampleRecord(), 99901)!;
  expect(Object.keys(d)).toEqual(["chainId", "status", "startBlock", "timelockDelay", "weth", "core", "feeds", "burn", "governance"]);
  expect(Object.keys(d.core)).toEqual(["timelock", "burnVault", "registry", "signerSet", "marketImpl", "marketFacets", "factory", "sideImpl", "v4StateRoots", "v4Factory", "hypeUsd"]);
  expect(d.core.v4Factory).toBe(A(12));
  expect(d.core.marketFacets).toEqual([A(0xfa1), A(0xfa2), A(0xfa3), A(0xfa4)]);
  expect(d.feeds.map((f) => [f.symbol, f.feed])).toEqual([
    ["SOL", A(15)],
    ["TSLA", A(16)],
    ["TSLA", A(17)],
  ]);
  expect(FEED_CLASS[d.feeds[0]!.feedClass]).toBe(0);
  expect(d.governance).toEqual({ safe: A(13), guardian: A(14), sentinel: A(18), signers: [A(19), A(20)], threshold: 1 });
  expect(elysiumRelayedFeeds(d)).toEqual([A(11), A(15), A(16), A(17)]);
  expect(elysiumFeedId(A(15))).toBe(`0x534147495454412e46454544${A(15).slice(2).toLowerCase()}`);
  // a deploy without a PoolManager has no V4StateRoots and no V4MarketFactory; a burn block once the vault is set
  const o = sampleRecord();
  (o.core as Record<string, unknown>).v4StateRoots = null;
  (o.core as Record<string, unknown>).v4Factory = null;
  o.burn = { token: A(30), poolId: `0x${"12".repeat(32)}`, oracle: A(31), priceSource: A(32), burner: A(33), skimBps: 100, maxSpend: "50000000000000000" };
  const withBurn = parseElysiumDeployment(o, 99901)!;
  expect(withBurn.core.v4StateRoots).toBeNull();
  expect(withBurn.core.v4Factory).toBeNull();
  expect(withBurn.burn).toEqual({ token: A(30), poolId: `0x${"12".repeat(32)}`, oracle: A(31), priceSource: A(32), burner: A(33), skimBps: 100, maxSpend: "50000000000000000" });
  // a pending record the writer wrote keeps every field; only the bare stub is no record
  const pending = parseElysiumDeployment({ ...sampleRecord(), status: "pending" }, 99901)!;
  expect(pending.status).toBe("pending");
  expect(parseElysiumDeployment({ chainId: 99801, status: "pending" }, 99801)).toBeNull();
});

test("a malformed record fails at load", () => {
  expect(bad((o) => (o.chainId = 4663))).toThrow(/chainId is not 99901/);
  expect(bad((o) => (o.status = "live"))).toThrow(/status/);
  expect(bad((o) => delete o.startBlock)).toThrow(/startBlock/);
  expect(bad((o) => delete o.timelockDelay)).toThrow(/timelockDelay/);
  expect(bad((o) => delete o.core.signerSet)).toThrow(/core\.signerSet/);
  expect(bad((o) => (o.core.signerSet = "0x0000000000000000000000000000000000000000"))).toThrow(/core\.signerSet/);
  expect(bad((o) => (o.core.marketFacets = o.core.marketFacets.slice(0, 3)))).toThrow(/four facets/);
  expect(bad((o) => (o.core.marketFacets[3] = o.core.marketFacets[0]))).toThrow(/one facet twice/);
  expect(bad((o) => delete o.core.v4StateRoots)).toThrow(/v4StateRoots/);
  expect(bad((o) => delete o.core.v4Factory)).toThrow(/v4Factory/);
  // version 2 stands on V4StateRoots: both or neither
  expect(bad((o) => (o.core.v4Factory = null))).toThrow(/both set or both null/);
  expect(bad((o) => (o.core.v4StateRoots = null))).toThrow(/both set or both null/);
  expect(bad((o) => delete o.core.hypeUsd)).toThrow(/hypeUsd/);
  expect(bad((o) => delete o.core.sideImpl)).toThrow(/sideImpl/);
  expect(bad((o) => (o.feeds = []))).toThrow(/feeds/);
  expect(bad((o) => (o.feeds[2].source = o.feeds[1].source))).toThrow(/repeats an earlier feed's source/);
  expect(bad((o) => (o.feeds[0].symbol = "BRK.B"))).toThrow(/symbol is not 1 to 12 letters and digits/);
  expect(bad((o) => (o.feeds[0].decimals = 19))).toThrow(/decimals is more than 18/);
  expect(bad((o) => (o.feeds[0].feedClass = "Equity"))).toThrow(/feedClass/);
  expect(bad((o) => (o.feeds[0].source = "0x12"))).toThrow(/source/);
  expect(bad((o) => delete o.feeds[0].feed)).toThrow(/feed/);
  expect(bad((o) => (o.burn = { token: A(1) }))).toThrow(/burn\./);
  expect(bad((o) => (o.burn = { token: A(30), poolId: `0x${"12".repeat(32)}`, oracle: A(31), priceSource: A(32), burner: A(33), skimBps: 100, maxSpend: "0" }))).toThrow(/burn\.maxSpend/);
  expect(bad((o) => (o.governance.threshold = 3))).toThrow(/threshold/);
  expect(bad((o) => (o.governance.signers = [A(19), A(19)]))).toThrow(/one signer twice/);
  expect(bad((o) => delete o.governance.sentinel)).toThrow(/sentinel/);
});
