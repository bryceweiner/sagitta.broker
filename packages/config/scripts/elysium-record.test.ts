// The Elysium record writer: core.json (script/Deploy.s.sol's, as its two passes and recordBootstrap() write it) into
// shared decision 2's record, offline checks first, and the reads --check makes.
import { describe, expect, test } from "bun:test";
import { getAddress, stringToHex } from "viem";
import { parseElysiumDeployment } from "../src/deployments/types";
import { ELYSIUM_HYPE_USD, ELYSIUM_TOKENS, MONTRA, MONTRA_LAUNCH } from "../src/elysium";
import { ELYSIUM_TESTNET_CONTRACTS } from "../src/elysium-testnet";
import { entryOfSource, launchSpecOf, sourceOfAccount, stockEntry } from "../src/feed-identity";
import { SOL_CHAINLINK_FEEDS } from "../src/sol-chainlink";
import { SOL_STOCK_TOKENS } from "../src/sol-stocks";
import { buildElysiumRecord, formatElysiumRecord, HYPE_USD_SOURCE, MAINNET_MIN_DELAY, montraPoolId, recordReads } from "./elysium-record";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
/** $SAGITTA's stand-in on Montra, and the burn block Deploy.s.sol's _burnJson writes for it after the launch setup. */
const HOUSE = A(30);
const burnBlock = (): Record<string, unknown> => ({ token: HOUSE, poolId: montraPoolId(HOUSE), oracle: A(31), priceSource: A(32), burner: A(33), skimBps: 300, maxSpend: "50000000000000000" });
const SOL = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;
const TSLAX = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!;
const TSLAON = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAon")!;
const row = (source: string, feed: string) => ({ ...launchSpecOf(entryOfSource(source)!), feed });

/** core.json as Deploy.s.sol writes it on Elysium mainnet after recordBootstrap(): flat, with every key it writes. */
function coreJson(): Record<string, any> {
  return {
    chainId: 99901,
    status: "deployed",
    startBlock: 12_116_126,
    launchTime: 1_795_000_000,
    timelockDelay: 259_200,
    weth: ELYSIUM_TOKENS.whype,
    deployer: A(1),
    safe: A(13),
    guardian: A(14),
    bootstrapTx: `0x${"ab".repeat(32)}`,
    bootstrapBlock: 12_116_140,
    timelock: A(3),
    burnVault: A(4),
    signerSet: A(5),
    registry: A(6),
    marketImpl: A(7),
    marketFacets: [A(0xfa1), A(0xfa2), A(0xfa3), A(0xfa4)],
    factory: A(8),
    sideImpl: A(9),
    hypeUsd: A(11),
    stateRoots: A(10),
    oracleImpl: A(12),
    v4Factory: A(26),
    poolManager: MONTRA.poolManager,
    proofFee: 240_000_000_000_000,
    switchOnSources: { V4BurnPrice: {}, V4Burner: {} },
    governance: { safe: A(13), guardian: A(14), sentinel: A(18), signers: [A(19)], threshold: 1 },
    burn: null,
    // xStocks' TSLAx and Ondo's TSLAon share the stem TSLA (shared decision 3)
    feeds: [row(sourceOfAccount(SOL.feed)!, A(15)), row(stockEntry(TSLAX).source, A(16)), row(stockEntry(TSLAON).source, A(17))],
    sizes: { Registry: 24_000 },
  };
}

const refuses = (edit: (c: Record<string, any>) => void) => () => {
  const c = coreJson();
  edit(c);
  buildElysiumRecord(c);
};

describe("buildElysiumRecord", () => {
  test("core.json becomes shared decision 2's record, in its order, and loads as the type every consumer reads", () => {
    const record = buildElysiumRecord(coreJson());
    expect(Object.keys(record)).toEqual(["chainId", "status", "startBlock", "timelockDelay", "weth", "core", "feeds", "burn", "governance"]);
    expect(record.core).toEqual({
      timelock: A(3),
      burnVault: A(4),
      registry: A(6),
      signerSet: A(5),
      marketImpl: A(7),
      marketFacets: [A(0xfa1), A(0xfa2), A(0xfa3), A(0xfa4)],
      factory: A(8),
      sideImpl: A(9),
      // core.json's stateRoots, renamed
      v4StateRoots: A(10),
      v4Factory: A(26),
      hypeUsd: A(11),
    });
    expect(record.governance).toEqual({ safe: A(13), guardian: A(14), sentinel: A(18), signers: [A(19)], threshold: 1 });
    // the feeds stay rows in the launch list's order, two of them on one stem
    expect((record.feeds as { symbol: string; feed: string }[]).map((f) => [f.symbol, f.feed])).toEqual([
      ["SOL", A(15)],
      ["TSLA", A(16)],
      ["TSLA", A(17)],
    ]);
    // nothing of core.json's deploy bookkeeping (deployer, launch time, bootstrap, oracle implementation, proof fee,
    // sources, sizes) is in the record
    expect(JSON.stringify(record)).not.toMatch(/deployer|launchTime|bootstrap|oracleImpl|proofFee|switchOnSources|sizes|poolManager/);
    const d = parseElysiumDeployment(JSON.parse(formatElysiumRecord(record)), 99901)!;
    expect(d).toMatchObject({ chainId: 99901, status: "deployed", startBlock: 12_116_126, timelockDelay: 259_200, weth: ELYSIUM_TOKENS.whype, burn: null });
  });

  test("the formatted file is one key a line, a feed row a line, and reads back to the same record", () => {
    const record = buildElysiumRecord(coreJson());
    const text = formatElysiumRecord(record);
    expect(text.split("\n")[1]).toBe('  "chainId": 99901,');
    expect(text).toContain('\n    {"symbol":"TSLA","source":');
    expect(JSON.parse(text)).toEqual(record);
  });

  test("a pending core.json, the testnet's WHYPE, and no V4StateRoots (testnet staging: the vault sealed with no setup)", () => {
    const c = coreJson();
    c.chainId = 99801;
    c.weth = ELYSIUM_TESTNET_CONTRACTS.whype;
    c.status = "pending";
    c.bootstrapTx = "pending";
    c.bootstrapBlock = "pending";
    c.timelockDelay = 300;
    delete c.stateRoots;
    delete c.oracleImpl;
    delete c.v4Factory;
    delete c.poolManager;
    const d = parseElysiumDeployment(buildElysiumRecord(c), 99801)!;
    expect(d.status).toBe("pending");
    expect(d.core.v4StateRoots).toBeNull();
    expect(d.core.v4Factory).toBeNull();
    expect(d.burn).toBeNull();
  });

  test("the burn block the launch setup writes (the house token on Montra) is carried as it is", () => {
    const c = coreJson();
    c.burn = burnBlock();
    const d = parseElysiumDeployment(JSON.parse(formatElysiumRecord(buildElysiumRecord(c))), 99901)!;
    expect(d.burn).toEqual({ token: HOUSE, poolId: montraPoolId(HOUSE), oracle: A(31), priceSource: A(32), burner: A(33), skimBps: 300, maxSpend: "50000000000000000" });
    // the live Montra pool the burn's fork tests use: its id, as contracts/test/fork/ElysiumMontra.t.sol records it
    expect(montraPoolId(getAddress("0x597e37295e8ee74d55969def5007dd5afb3a6b2a"))).toBe("0x24063109d94aeb152bf89c14a6f5a2e98a4a8b7e3270f6fc012692f77065169f");
  });

  test("refuses a core.json the record must not carry", () => {
    expect(refuses((c) => (c.chainId = 4663))).toThrow(/not Elysium's/);
    expect(refuses((c) => (c.status = "live"))).toThrow(/status/);
    expect(refuses((c) => (c.bootstrapTx = "pending"))).toThrow(/no bootstrap transaction/);
    expect(refuses((c) => (c.bootstrapBlock = 12_000_000))).toThrow(/before the start block/);
    expect(refuses((c) => (c.timelockDelay = MAINNET_MIN_DELAY - 1))).toThrow(/below the mainnet floor/);
    expect(refuses((c) => (c.weth = ELYSIUM_TESTNET_CONTRACTS.whype))).toThrow(/WHYPE/);
    expect(refuses((c) => (c.marketFacets = c.marketFacets.slice(0, 3)))).toThrow(/four facets/);
    expect(refuses((c) => (c.poolManager = A(99)))).toThrow(/Montra's/);
    // the V4MarketFactory stands on V4StateRoots: a deploy with a PoolManager writes both
    expect(refuses((c) => delete c.v4Factory)).toThrow(/V4StateRoots with no v4Factory/);
    expect(
      refuses((c) => {
        delete c.stateRoots;
        delete c.poolManager;
      }),
    ).toThrow(/v4Factory on a deploy without V4StateRoots/);
    expect(refuses((c) => (c.governance.safe = A(98)))).toThrow(/Safe or guardian/);
    expect(refuses((c) => delete c.hypeUsd)).toThrow(/hypeUsd/);
    expect(refuses((c) => (c.feeds = []))).toThrow(/no launch feeds/);
    expect(refuses((c) => (c.feeds[0].source = HYPE_USD_SOURCE))).toThrow(/HYPE\/USD display feed's source/);
    expect(refuses((c) => (c.feeds[0].source = `0x${"77".repeat(32)}`))).toThrow(/neither a stock token of the list nor one of the 13 Chainlink feeds/);
    // feed identity: each row must say what its entry fixes
    expect(refuses((c) => (c.feeds[1].symbol = "TSLAX"))).toThrow(/symbol is "TSLAX", but TSLAx's entry fixes "TSLA"/);
    expect(refuses((c) => (c.feeds[1].description = "TSLA / USD"))).toThrow(/description/);
    expect(refuses((c) => (c.feeds[0].decimals = 18))).toThrow(/decimals/);
    expect(refuses((c) => (c.feeds[0].feedClass = "Equity24x5"))).toThrow(/feedClass/);
    // a source may not repeat, whatever its stem (shared decision 3)
    expect(refuses((c) => (c.feeds[2] = { ...c.feeds[1], feed: A(17) }))).toThrow(/repeats an earlier feed's source/);
    expect(refuses((c) => (c.burn = { ...burnBlock(), skimBps: 20_000 }))).toThrow(/skimBps/);
    // a burn block on another pool than the house token's Montra launch, or with no V4StateRoots under it
    expect(refuses((c) => (c.burn = { ...burnBlock(), poolId: `0x${"12".repeat(32)}` }))).toThrow(/not the house token's Montra pool/);
    expect(
      refuses((c) => {
        c.burn = burnBlock();
        delete c.stateRoots;
      }),
    ).toThrow(/without V4StateRoots/);
    expect(refuses((c) => (c.burn = { ...burnBlock(), maxSpend: "0.05" }))).toThrow(/maxSpend/);
    expect(refuses((c) => (c.governance.threshold = 2))).toThrow(/threshold/);
  });
});

describe("recordReads (--check)", () => {
  test("every address the record names is read back against what it says", () => {
    const d = parseElysiumDeployment(buildElysiumRecord(coreJson()), 99901)!;
    const reads = recordReads(d);
    const what = reads.map((r) => r.what);
    for (const w of ["the timelock's minimum delay", "Registry.guardian() (the SignerSet, from the launch setup)", "the router's facets()", "SignerSet.registry() (bound)", "SignerSet.sentinel()", "Registry.isSealed()", "V4StateRoots.poolManager()"]) expect(what).toContain(w);
    expect(reads.find((r) => r.what === "the router's facets()")!.want).toEqual(d.core.marketFacets.map((a) => a.toLowerCase()));
    // the HYPE/USD feed at the SignerSet's predicted address, and in no Registry entry
    const hype = reads.find((r) => r.what === "the SignerSet's predicted HYPE/USD feed")!;
    expect(hype.args).toEqual([HYPE_USD_SOURCE, ELYSIUM_HYPE_USD.decimals, ELYSIUM_HYPE_USD.description]);
    expect(hype.want).toBe(d.core.hypeUsd.toLowerCase());
    // each launch feed: predicted for its own source, decimals and description, and listed under its stem and class
    const tslaon = reads.filter((r) => r.what.includes("TSLAon / USD"));
    expect(tslaon.map((r) => r.want)).toEqual([A(17).toLowerCase(), [A(17).toLowerCase(), 1, true, stringToHex("TSLA", { size: 12 })]]);
    expect(reads.filter((r) => r.what.startsWith("SignerSet.isSigner"))).toHaveLength(1);
    // version 2: the V4MarketFactory on V4StateRoots and the Registry, added by the bootstrap
    const byWhat = new Map(reads.map((r) => [r.what, r]));
    expect(byWhat.get("V4MarketFactory.version()")!.want).toBe(2);
    expect(byWhat.get("V4MarketFactory.roots()")!.want).toBe(A(10).toLowerCase());
    expect(byWhat.get("V4MarketFactory.registry()")!.want).toBe(A(6).toLowerCase());
    expect([byWhat.get("Registry.versionOfFactory(the V4MarketFactory)")!.args, byWhat.get("Registry.versionOfFactory(the V4MarketFactory)")!.want]).toEqual([[A(26)], 2]);
    // a pending record is not asked to be sealed nor to hold version 2; no V4StateRoots, no PoolManager read
    const pending = parseElysiumDeployment({ ...buildElysiumRecord(coreJson()), status: "pending", core: { ...d.core, v4StateRoots: null, v4Factory: null } }, 99901)!;
    expect(recordReads(pending).map((r) => r.what)).not.toContain("Registry.isSealed()");
    expect(recordReads(pending).map((r) => r.what)).not.toContain("V4StateRoots.poolManager()");
    expect(recordReads(pending).map((r) => r.what)).not.toContain("V4MarketFactory.version()");
    // no burn block, no burn reads
    expect(reads.filter((r) => r.what.startsWith("BurnVault.") || r.what.startsWith("V4Burn")).map((r) => r.what)).toEqual(["BurnVault.timelock()"]);
  });

  test("a burn block is read back: the vault sealed with its four values, and the modules on the house pool", () => {
    const c = coreJson();
    c.burn = burnBlock();
    const d = parseElysiumDeployment(buildElysiumRecord(c), 99901)!;
    const byWhat = new Map(recordReads(d).map((r) => [r.what, r]));
    const want = (what: string) => byWhat.get(what)?.want;
    expect(want("BurnVault.isSealed() (sealed by its launch setup)")).toBe(true);
    expect(want("BurnVault.token() (the house token)")).toBe(HOUSE.toLowerCase());
    expect(want("BurnVault.priceSource()")).toBe(A(32).toLowerCase());
    expect(want("BurnVault.burner()")).toBe(A(33).toLowerCase());
    expect(want("BurnVault.maxSpend() (the launch setup's)")).toBe(5n * 10n ** 16n);
    const oracle = byWhat.get("V4StateRoots.oracleOf(the house pool)")!;
    expect([oracle.to, oracle.args, oracle.want]).toEqual([A(10), [montraPoolId(HOUSE)], A(31).toLowerCase()]);
    expect(want("V4BurnPrice.oracle()")).toBe(A(31).toLowerCase());
    expect(want("V4BurnPrice.token()")).toBe(HOUSE.toLowerCase());
    expect(want("V4Burner.token()")).toBe(HOUSE.toLowerCase());
    expect(want("V4Burner.key() (the house token's Montra pool)")).toEqual([ELYSIUM_TOKENS.hype, HOUSE.toLowerCase(), MONTRA_LAUNCH.dynamicFee, MONTRA_LAUNCH.tickSpacing, MONTRA.hook.toLowerCase()]);
    expect(want("V4Burner.skimBps() (Montra's buy fee as it was built)")).toBe(300n);
    // the bootstrap's pin of the house token on the burn's oracle, so its own market lists on launch day
    const pin = byWhat.get("Registry.pinnedPool(the house token) (the bootstrap's pin)")!;
    expect([pin.to, pin.args, pin.want]).toEqual([A(6), [HOUSE], A(31).toLowerCase()]);
  });
});
