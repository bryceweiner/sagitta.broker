// feed-identity.ts: a relayed feed is valid only as the signer set's own deployment for a listed source, and the entry
// fixes the setFeed's class and stem.
import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import {
  accountOfSource,
  chainlinkEntry,
  entryOfAccount,
  entryOfSource,
  FEED_CLASS,
  feedIdentity,
  launchSpecOf,
  listableSetFeedProblems,
  poolEntry,
  poolFeedIdentity,
  relayedEntries,
  sourceOfAccount,
  STEM,
  stockEntry,
  stockStem,
  type RelayedFeedReading,
} from "./feed-identity";
import { ORIGINS, poolSource, poolWordOf } from "./origins";
import { SOL_CHAINLINK_FEEDS } from "./sol-chainlink";
import { SOL_STOCK_TOKENS } from "./sol-stocks";

const SET = getAddress("0x00000000000000000000000000000000005e7005");
const FEED = getAddress("0x0000000000000000000000000000000000fee0d1");
/** M0's PumpSwap fixture's pool account (a pump.fun graduate's canonical pool). */
const PUMP_ACCOUNT = "HuiPwDtGaYhWGBmcGRw34EzuE4fLKEDBWav3aZBYnz3Y";
const TSLAX = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!;
const SOL = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;
const reading = (e: { source: string; decimals: number; description: string }, o: Partial<RelayedFeedReading> = {}): RelayedFeedReading => ({
  code: true,
  owner: SET,
  source: e.source,
  decimals: e.decimals,
  description: e.description,
  predicted: FEED,
  ...o,
});

describe("the listed sources", () => {
  test("the 13 Chainlink feeds, then every token of the stock list, each source once", () => {
    const all = relayedEntries();
    expect(all).toHaveLength(SOL_CHAINLINK_FEEDS.length + SOL_STOCK_TOKENS.length);
    expect(all.slice(0, 13).every((e) => e.kind === "chainlink")).toBe(true);
    expect(new Set(all.map((e) => e.source.toLowerCase())).size).toBe(all.length);
    for (const e of all) {
      expect(e.source, e.symbol).toMatch(/^0x[0-9a-f]{64}$/);
      expect(accountOfSource(e.source), e.symbol).toBe(e.account);
      expect(entryOfSource(e.source.toUpperCase().replace("0X", "0x"))).toBe(e);
      expect(entryOfAccount(e.account)).toBe(e);
      expect(e.stem, e.symbol).toMatch(STEM);
      expect(e.decimals).toBeLessThanOrEqual(18);
    }
  });

  test("a source is the account's 32 bytes, as the SDK's sourceOf writes it", () => {
    expect(sourceOfAccount("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")).toBe("0x06ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9");
    expect(sourceOfAccount("Xs5drDwMFxkcChq5cU49EX2oTQUVWQ64qsSL5bVQoS3")).toBe("0x07e80cc0d8475c83e85bc1cda16880cfe546616cef12d4d1cb3644403f42de3c");
    expect(sourceOfAccount("11111111111111111111111111111111")).toBe(`0x${"00".repeat(32)}`);
    expect(sourceOfAccount("0OIl")).toBeNull();
    expect(sourceOfAccount("abc")).toBeNull();
    expect(accountOfSource("0x1234")).toBeNull();
  });

  test("a stock token: 18 decimals, '<symbol> / USD', Equity24x5, its ticker's letters and digits as the stem", () => {
    expect(stockEntry(TSLAX)).toMatchObject({ kind: "stock", account: TSLAX.mint, decimals: 18, description: "TSLAx / USD", stem: "TSLA", feedClass: "Equity24x5", symbol: "TSLAx", ticker: "TSLA", issuer: "xstocks" });
    // every issuer's token on one ticker shares the stem, so their side tokens share TSLAUP and TSLADN
    const tsla = SOL_STOCK_TOKENS.filter((t) => t.ticker === "TSLA").map((t) => stockEntry(t));
    expect(tsla.length).toBeGreaterThanOrEqual(2);
    expect(new Set(tsla.map((e) => e.stem))).toEqual(new Set(["TSLA"]));
    expect(new Set(tsla.map((e) => e.description)).size).toBe(tsla.length);
    expect(stockStem("BRK.B")).toBe("BRKB");
    expect(stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "BRK.Bx")!).stem).toBe("BRKB");
  });

  test("a Chainlink feed: its own decimals, Chainlink's name, Crypto, its key as the stem", () => {
    expect(chainlinkEntry(SOL)).toMatchObject({ kind: "chainlink", account: SOL.feed, decimals: 8, description: "SOL / USD", stem: "SOL", feedClass: "Crypto", issuer: null });
    expect(launchSpecOf(chainlinkEntry(SOL))).toEqual({ symbol: "SOL", source: chainlinkEntry(SOL).source, feedClass: "Crypto", decimals: 8, description: "SOL / USD" });
  });
});

describe("feed identity", () => {
  const tsla = stockEntry(TSLAX);

  test("the signer set's feed for a listed source passes, with its entry", () => {
    const { identity, problems } = feedIdentity(FEED, reading(tsla), { signerSet: SET });
    expect(problems).toEqual([]);
    expect(identity).toMatchObject({ feed: FEED, symbol: "TSLAx", stem: "TSLA" });
    const sol = chainlinkEntry(SOL);
    expect(listableSetFeedProblems(FEED, FEED_CLASS.Crypto, "SOL", reading(sol), { signerSet: SET }).problems).toEqual([]);
    expect(listableSetFeedProblems(FEED, FEED_CLASS.Equity24x5, "TSLA", reading(tsla), { signerSet: SET }).problems).toEqual([]);
  });

  test("an address other than predictFeed's for the entry's values is not the signer set's feed", () => {
    // a feed of the same source deployed with another description (or by another set) sits at another address
    const other = getAddress("0x0000000000000000000000000000000000000bad");
    const { identity, problems } = feedIdentity(FEED, reading(tsla, { predicted: other }), { signerSet: SET });
    expect(identity).not.toBeNull();
    expect(problems.join()).toMatch(/is not the signer set's feed for TSLAx/);
    expect(feedIdentity(FEED, reading(tsla, { predicted: null }), { signerSet: SET }).problems.join()).toMatch(/predictFeed .* did not read/);
  });

  test("no contract, an unread source, or a source no entry has: no identity", () => {
    expect(feedIdentity(FEED, reading(tsla, { code: false }), { signerSet: SET })).toMatchObject({ identity: null, problems: [expect.stringMatching(/no contract at/)] });
    expect(feedIdentity(FEED, reading(tsla, { source: null }), { signerSet: SET })).toMatchObject({ identity: null, problems: [expect.stringMatching(/source\(\) did not read/)] });
    const stranger = sourceOfAccount("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")!;
    const r = feedIdentity(FEED, reading({ ...tsla, source: stranger }), { signerSet: SET });
    expect(r.identity).toBeNull();
    expect(r.problems.join()).toMatch(/relays TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA, which is neither a token of the stock list nor one of the 13 Chainlink feeds/);
  });

  test("the sanity checks: owner, decimals and description", () => {
    const p = feedIdentity(FEED, reading(tsla, { owner: getAddress("0x00000000000000000000000000000000000000aa"), decimals: 8, description: "TSLA / USD\n" }), { signerSet: SET }).problems.join(" | ");
    expect(p).toMatch(/owner\(\) is 0x00000000000000000000000000000000000000AA, not the deployment's signer set/);
    expect(p).toMatch(/decimals\(\) is 8, TSLAx .* relays at 18/);
    expect(p).toMatch(/description\(\) is "TSLA \/ USD\?", not "TSLAx \/ USD"/);
    expect(feedIdentity(FEED, reading(tsla, { owner: null }), { signerSet: SET }).problems.join()).toMatch(/owner\(\) is unreadable/);
  });

  test("a pool feed's source is on no list: feedIdentity and a listable setFeed refuse it (it lists through listPoolFeed)", () => {
    const pool = poolEntry("solana", PUMP_ACCOUNT, "BONK")!;
    expect(entryOfSource(pool.source)).toBeNull();
    expect(feedIdentity(FEED, reading(pool), { signerSet: SET }).identity).toBeNull();
    expect(listableSetFeedProblems(FEED, FEED_CLASS.Pool, "BONK", reading(pool), { signerSet: SET }).problems.join()).toMatch(/neither a token of the stock list nor one of the 13 Chainlink feeds/);
  });

  test("the setFeed's class and stem must be the entry's", () => {
    const p = listableSetFeedProblems(FEED, FEED_CLASS.Crypto, "TSLAX", reading(tsla), { signerSet: SET }).problems.join(" | ");
    expect(p).toMatch(/TSLAx lists in the Equity24x5 \(1\) class, not Crypto \(0\)/);
    expect(p).toMatch(/TSLAx lists with the stem TSLA, not TSLAX/);
    expect(listableSetFeedProblems(FEED, 7, "SOL", reading(chainlinkEntry(SOL)), { signerSet: SET }).problems.join()).toMatch(/class, not 7/);
    expect(listableSetFeedProblems(FEED, FEED_CLASS.Pool, "SOL", reading(chainlinkEntry(SOL)), { signerSet: SET }).problems.join()).toMatch(/Crypto \(0\) class, not Pool \(2\)/);
  });
});

describe("pool feeds (memecoins)", () => {
  const PONS_POOL = "0xf36d5d7523c198775cf34e08ba854d3e742eed2de9924369ce3c4683e8b03ad2";

  test("the Pool class is IMarket.FeedClass 2", () => {
    expect(FEED_CLASS).toEqual({ Crypto: 0, Equity24x5: 1, Pool: 2 });
  });

  test("a pool entry: the pool on its origin, its source word, 18 decimals, 'STEM / QUOTE', the Pool class, the stem", () => {
    const bonk = poolEntry("solana", PUMP_ACCOUNT, "BONK")!;
    expect(bonk.kind).toBe("pool");
    expect(bonk.account).toBe(PUMP_ACCOUNT);
    expect(bonk.pool).toBe(poolWordOf("solana", PUMP_ACCOUNT)!);
    expect(bonk.source).toBe(poolSource("solana", bonk.pool!));
    expect([bonk.decimals, bonk.description, bonk.stem, bonk.feedClass, bonk.symbol, bonk.ticker, bonk.issuer, bonk.origin]).toEqual([18, "BONK / SOL", "BONK", "Pool", "BONK", "BONK", null, "solana"]);
    const pons = poolEntry("robinhood", PONS_POOL.toUpperCase().replace("0X", "0x"), "Hey")!;
    expect([pons.account, pons.pool, pons.description, pons.origin]).toEqual([PONS_POOL, PONS_POOL, "Hey / ETH", "robinhood"]);
    expect(pons.source).toBe(poolSource("robinhood", PONS_POOL));
    // the same pool word on the other origin is another source
    expect(poolSource("solana", PONS_POOL)).not.toBe(pons.source);
    // a Solana pool given as its 32-byte word (PoolFeedListed's form) is the same entry, its account in base58
    expect(poolEntry("solana", bonk.pool, "BONK")).toEqual(bonk);
    for (const [origin, pool, stem] of [
      ["solana", "0x1234", "BONK"],
      ["robinhood", PUMP_ACCOUNT, "BONK"],
      ["solana", PUMP_ACCOUNT, ""],
      ["solana", PUMP_ACCOUNT, "TOOLONGSTEM13"],
      ["solana", PUMP_ACCOUNT, "BO NK"],
      ["elysium", PONS_POOL, "BONK"],
    ] as const) {
      expect(poolEntry(origin as never, pool, stem), `${origin} ${pool} ${stem}`).toBeNull();
    }
  });

  test("the signer set's feed for a relayed origin and pool with the canonical description is valid, by key or by id", () => {
    const bonk = poolEntry("solana", PUMP_ACCOUNT, "BONK")!;
    const ok = poolFeedIdentity(FEED, { origin: "solana", pool: PUMP_ACCOUNT }, reading(bonk), { signerSet: SET });
    expect(ok.problems).toEqual([]);
    expect(ok.identity?.feed).toBe(FEED);
    expect(ok.identity?.stem).toBe("BONK");
    expect(ok.identity?.feedClass).toBe("Pool");
    expect(ok.identity?.source).toBe(bonk.source);
    const byId = poolFeedIdentity(FEED, { origin: ORIGINS.solana.id, pool: PUMP_ACCOUNT }, reading(bonk), { signerSet: SET });
    expect(byId.problems).toEqual([]);
    expect(byId.identity?.origin).toBe("solana");
    const pons = poolEntry("robinhood", PONS_POOL, "HEY")!;
    expect(poolFeedIdentity(FEED, { origin: "robinhood", pool: PONS_POOL }, reading(pons), { signerSet: SET }).problems).toEqual([]);
  });

  test("the claim exactly as PoolFeedListed reports it: the origin's id word and the pool's 32-byte word, on both origins", () => {
    const bonk = poolEntry("solana", PUMP_ACCOUNT, "BONK")!;
    const sol = poolFeedIdentity(FEED, { origin: ORIGINS.solana.id, pool: bonk.pool }, reading(bonk), { signerSet: SET });
    expect(sol.problems).toEqual([]);
    expect(sol.identity?.origin).toBe("solana");
    expect(sol.identity?.account).toBe(PUMP_ACCOUNT);
    expect(sol.identity?.source).toBe(bonk.source);
    // the event's words come back as viem decodes them: lowercase hex; any case passes
    const upper = poolFeedIdentity(FEED, { origin: ORIGINS.solana.id.toUpperCase().replace("0X", "0x"), pool: bonk.pool.toUpperCase().replace("0X", "0x") }, reading(bonk), { signerSet: SET });
    expect(upper.problems).toEqual([]);
    const hey = poolEntry("robinhood", PONS_POOL, "HEY")!;
    const rh = poolFeedIdentity(FEED, { origin: ORIGINS.robinhood.id, pool: PONS_POOL }, reading(hey), { signerSet: SET });
    expect(rh.problems).toEqual([]);
    expect(rh.identity?.origin).toBe("robinhood");
    expect(rh.identity?.account).toBe(PONS_POOL);
    // the same word on the wrong origin names another source: the feed is not that pool's
    expect(poolFeedIdentity(FEED, { origin: ORIGINS.solana.id, pool: PONS_POOL }, reading(hey, { description: "HEY / SOL" }), { signerSet: SET }).problems.join()).toMatch(/source\(\) is 0x[0-9a-f]{64}, not the Solana pool .*'s source word/);
  });

  test("an origin that relays no pool, a pool not of its origin, no contract or another description: no identity", () => {
    const bonk = poolEntry("solana", PUMP_ACCOUNT, "BONK")!;
    const none = (claim: { origin: string; pool: string }, o: Partial<RelayedFeedReading> = {}) => {
      const r = poolFeedIdentity(FEED, claim, reading(bonk, o), { signerSet: SET });
      expect(r.identity).toBeNull();
      expect(r.problems).toHaveLength(1);
      return r.problems[0]!;
    };
    expect(none({ origin: "elysium", pool: PUMP_ACCOUNT })).toMatch(/elysium is not a relayed origin/);
    expect(none({ origin: ORIGINS.elysium.id, pool: PUMP_ACCOUNT })).toMatch(/is not a relayed origin/);
    expect(none({ origin: "solana", pool: "1111" })).toMatch(/is not a Solana pool account \(32 bytes of base58, or its 32-byte word in hex\)/);
    expect(none({ origin: "solana", pool: `0x${"ab".repeat(31)}` })).toMatch(/is not a Solana pool account/);
    expect(none({ origin: "robinhood", pool: PUMP_ACCOUNT })).toMatch(/is not a Uniswap v4 PoolId/);
    expect(none({ origin: "solana", pool: PUMP_ACCOUNT }, { code: false })).toMatch(/no contract at/);
    expect(none({ origin: "solana", pool: PUMP_ACCOUNT }, { description: "BONK / ETH" })).toMatch(/description\(\) is "BONK \/ ETH", not "STEM \/ SOL"/);
    expect(none({ origin: "robinhood", pool: PONS_POOL })).toMatch(/description\(\) is "BONK \/ SOL", not "STEM \/ ETH"/);
    expect(none({ origin: "solana", pool: PUMP_ACCOUNT }, { description: null })).toMatch(/description\(\) is unreadable/);
  });

  test("the feed must relay the claimed pool, at 18 decimals, at the signer set's predicted address, owned by it", () => {
    const bonk = poolEntry("solana", PUMP_ACCOUNT, "BONK")!;
    const other = poolEntry("robinhood", PONS_POOL, "BONK")!;
    const p = (o: Partial<RelayedFeedReading>) => poolFeedIdentity(FEED, { origin: "solana", pool: PUMP_ACCOUNT }, reading(bonk, o), { signerSet: SET }).problems.join(" | ");
    expect(p({ source: other.source })).toMatch(/source\(\) is 0x[0-9a-f]{64}, not the Solana pool HuiPwDtGaYhWGBmcGRw34EzuE4fLKEDBWav3aZBYnz3Y's source word/);
    expect(p({ source: null })).toMatch(/source\(\) did not read/);
    expect(p({ decimals: 8 })).toMatch(/decimals\(\) is 8, a pool feed relays at 18/);
    expect(p({ predicted: getAddress("0x0000000000000000000000000000000000000bad") })).toMatch(/is not the signer set's feed for the Solana pool .*SignerSet.predictFeed\(its source, 18, "BONK \/ SOL"\)/);
    expect(p({ predicted: null })).toMatch(/predictFeed for the Solana pool .* did not read/);
    expect(p({ owner: getAddress("0x00000000000000000000000000000000000000aa") })).toMatch(/owner\(\) is 0x00000000000000000000000000000000000000AA, not the deployment's signer set/);
    // a valid identity still comes back beside its problems, so a caller can name what it claims to be
    expect(poolFeedIdentity(FEED, { origin: "solana", pool: PUMP_ACCOUNT }, reading(bonk, { decimals: 8 }), { signerSet: SET }).identity?.stem).toBe("BONK");
  });
});
