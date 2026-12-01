import { describe, expect, test } from "bun:test";
import { decodeFunctionData, multicall3Abi } from "viem";
import { HEAD, MULTICALL3 } from "../test/fake-chain";
import { DEPLOYMENT, PARAMS, give, marketModel, roll, world, A } from "../test/fake-sagitta";
import { marketFactoryAbi } from "./abi";
import { BATCH_LIMIT } from "./context";
import { feedId } from "./listing";
import { navE36 } from "./math";
import { quoteConvert } from "./quote";
import {
  MarketStatus,
  kernelParams,
  readAccount,
  readAllEpochs,
  readConvertPreview,
  readEpochs,
  readListingTerms,
  readMarket,
  readMarkets,
  readMintPreview,
  readOwed,
  readRedeemPreview,
  readTicket,
  readTickets,
  readWork,
} from "./views";
import { PLACEHOLDER_PARAMS, whatIf } from "./whatif";

describe("readMarket", () => {
  test("decodes a Pool market in one Multicall3 call", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const v = await readMarket(w.chain.client, m.address, {}, DEPLOYMENT);
    expect(w.chain.ethCalls()).toBe(1);
    expect(v.address).toBe(m.address);
    expect(v.kind).toBe(0);
    expect(v.coin).toBe(m.coin);
    expect(v.feedId).toBeNull();
    expect(v.source).toBe(m.source);
    expect(v.factory).toBe(DEPLOYMENT.core.factory);
    expect(v.version).toBe(1);
    expect(v.leverage).toBe(100n);
    expect(v.status).toBe(MarketStatus.Active);
    expect(v.pot).toEqual(m.pot);
    expect(v.supply).toEqual(m.supply);
    expect(v.escrowShares).toEqual(m.escrowShares);
    expect(v.navE36).toEqual([
      navE36(m.pot[0], m.supply[0], PARAMS.virtualShares, PARAMS.virtualAssets),
      navE36(m.pot[1], m.supply[1], PARAMS.virtualShares, PARAMS.virtualAssets),
    ]);
    expect(v.live).toEqual([true, true]);
    expect(v.epoch).toEqual([0, 0]);
    expect(v.token).toEqual([m.epochs[0][0]!.token, m.epochs[1][0]!.token]);
    expect(v.token0).toEqual(v.token);
    expect(v.sideImpl).toBe(DEPLOYMENT.core.sideImpl);
    expect(v.params).toEqual(PARAMS);
    expect(v.minRedeem).toBe(10n ** 14n);
    expect(v.pushStipend).toBe(100_000);
    expect(v.escrow).toBe(m.escrow);
    expect(v.totalOwed).toBe(7n);
    expect(v.accruedBurn).toBe(11n);
    expect(v.head).toBe(4n);
    expect(v.tail).toBe(4n);
    expect(v.lastTickWad).toBe(-42n * 10n ** 18n);
    expect(v.lastTime).toBe(m.lastTime);
    expect(v.cursor).toBe(9n);
    expect(v.gate).toBeUndefined();
  });

  test("leverage now is L × other pot / own pot", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const v = await readMarket(w.chain.client, m.address);
    expect(v.leverageNow[0]).toBeCloseTo((100 * 1) / 3, 12);
    expect(v.leverageNow[1]).toBeCloseTo(300, 12);
  });

  test("a Feed market carries its feed id and no coin", async () => {
    const w = world();
    const m = w.addMarket(marketModel(2, 1));
    const v = await readMarket(w.chain.client, m.address);
    expect(v.kind).toBe(1);
    expect(v.coin).toBeNull();
    expect(v.feedId).toBe(feedId(m.source) as `0x${string}`);
  });

  test("the gate rides in the same call when the registry is given", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    m.gateOpen = false;
    const v = await readMarket(w.chain.client, m.address, { registry: DEPLOYMENT.core.registry }, DEPLOYMENT);
    expect(w.chain.ethCalls()).toBe(1);
    expect(v.gate).toEqual({ open: false, minMint: 10n ** 15n });
  });

  test("without Multicall3 it reads one call each, every one at the same pinned block", async () => {
    const w = world({ multicall3: false });
    const m = w.addMarket(marketModel(1));
    const { multicall3: _, ...bare } = DEPLOYMENT;
    const v = await readMarket(w.chain.client, m.address, {}, bare);
    expect(w.chain.ethCalls()).toBe(8);
    expect(new Set(w.chain.calls.map((c) => c.block))).toEqual(new Set([`0x${HEAD.toString(16)}`]));
    expect(v.pot).toEqual(m.pot);
  });

  test("the sideImpl: the deployment's for its own factory, else read from the market's factory", async () => {
    const w = world();
    const other = { factory: A(0xf5), sideImpl: A(0xf6) };
    w.chain.set(other.factory, { abi: marketFactoryAbi, fns: { sideImpl: () => other.sideImpl } });
    const [a, b] = [w.addMarket(marketModel(1)), w.addMarket({ ...marketModel(2), ...other })];
    const vs = await readMarkets(w.chain.client, [a.address, b.address], {}, DEPLOYMENT);
    expect(vs.map((v) => v.sideImpl)).toEqual([DEPLOYMENT.core.sideImpl, other.sideImpl]);
    expect(w.chain.ethCalls()).toBe(2);
    // without the deployment, every factory is read, once
    const before = w.chain.ethCalls();
    const again = await readMarkets(w.chain.client, [a.address, b.address, a.address]);
    expect(again.map((v) => v.sideImpl)).toEqual([DEPLOYMENT.core.sideImpl, other.sideImpl, DEPLOYMENT.core.sideImpl]);
    expect(w.chain.ethCalls() - before).toBe(2);
  });

  test("the board: many markets in one call, in order", async () => {
    const w = world();
    const ms = [1, 2, 3].map((n) => w.addMarket(marketModel(n, (n % 2) as 0 | 1)));
    ms[1]!.pot = [5n, 6n];
    const vs = await readMarkets(w.chain.client, ms.map((m) => m.address), { registry: DEPLOYMENT.core.registry }, DEPLOYMENT);
    expect(w.chain.ethCalls()).toBe(1);
    expect(w.chain.calls[0]!.block).toBe("latest");
    expect(vs.map((v) => v.address)).toEqual(ms.map((m) => m.address));
    expect(vs[1]!.pot).toEqual([5n, 6n]);
    expect(vs.map((v) => v.gate?.open)).toEqual([true, true, true]);
    expect(await readMarkets(w.chain.client, [])).toEqual([]);
  });

  test("a board past BATCH_LIMIT reads splits into Multicall3 calls of that size, all at one pinned block", async () => {
    const w = world();
    // 20 markets × 9 reads = 180: 128 then 52, and market 15's nine reads straddle the two calls
    const ms = Array.from({ length: 20 }, (_, i) => w.addMarket(marketModel(i + 1)));
    ms[14]!.pot = [77n, 88n];
    const vs = await readMarkets(w.chain.client, ms.map((m) => m.address), { registry: DEPLOYMENT.core.registry }, DEPLOYMENT);
    const aggs = w.chain.calls.filter((c) => c.to.toLowerCase() === MULTICALL3);
    const sizes = aggs.map((c) => (decodeFunctionData({ abi: multicall3Abi, data: c.data }).args[0] as readonly unknown[]).length);
    expect(sizes).toEqual([BATCH_LIMIT, 20 * 9 - BATCH_LIMIT]);
    expect(new Set(aggs.map((c) => c.block))).toEqual(new Set([`0x${HEAD.toString(16)}`]));
    expect(vs.map((v) => v.address)).toEqual(ms.map((m) => m.address));
    expect(vs[14]!.pot).toEqual([77n, 88n]);
  });

  test("a caller's block is kept", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    await readMarket(w.chain.client, m.address, { blockNumber: 7n }, DEPLOYMENT);
    expect(w.chain.calls.map((c) => c.block)).toEqual(["0x7"]);
  });

  test("kernelParams feeds whatif.ts the market's own immutables", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const v = await readMarket(w.chain.client, m.address);
    expect(kernelParams(v)).toEqual(PLACEHOLDER_PARAMS);
    // a MarketView is a whatif Pots
    expect(whatIf(v, kernelParams(v), 10n ** 17n).rows.length).toBe(3);
  });
});

describe("epochs", () => {
  test("every epoch of a side, and both sides at once", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const t1 = roll(m, 1, 10n ** 21n, 4n * 10n ** 20n);
    roll(m, 1, 4n * 10n ** 20n, 10n ** 20n);
    w.deployTokens(m);
    const eps = await readEpochs(w.chain.client, m.address, 1);
    expect(eps.map((e) => e.epoch)).toEqual([0, 1, 2]);
    expect(eps[1]!.token).toBe(t1);
    expect(eps[0]).toMatchObject({ rest: 10n ** 21n, claim: 4n * 10n ** 20n });
    expect(eps[2]).toMatchObject({ rest: 0n, claim: 0n });
    const v = await readMarket(w.chain.client, m.address);
    expect(v.epoch).toEqual([0, 2]);
    expect(v.token[1]).toBe(eps[2]!.token);
    expect(v.token0[1]).toBe(eps[0]!.token);
    const [up, down] = await readAllEpochs(w.chain.client, v);
    expect(up.length).toBe(1);
    expect(down).toEqual(eps);
  });

  test("an unrolled market reads both epoch-0 pools in one call", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const before = w.chain.ethCalls();
    const [up, down] = await readAllEpochs(w.chain.client, { address: m.address, epoch: [0, 0] });
    expect(w.chain.ethCalls() - before).toBe(1);
    expect([up[0]!.token, down[0]!.token]).toEqual([m.epochs[0][0]!.token, m.epochs[1][0]!.token]);
  });
});

describe("tickets", () => {
  const t = (side: 0 | 1, kind: 0 | 1, amount: bigint) => ({
    recipient: A(0xa1),
    commitTime: 1_700_000_000,
    side,
    kind,
    referred: false,
    anchor: 3,
    amount,
    refundTo: A(0xa2),
    epoch: 0,
  });

  test("pending tickets with their maturity, in two calls", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    m.tickets = [t(0, 0, 10n ** 16n), t(1, 1, 5n * 10n ** 18n), t(0, 0, 1n)];
    m.matured = new Set([4n, 5n]);
    const ts = await readTickets(w.chain.client, m.address);
    expect(w.chain.ethCalls()).toBe(2);
    // both batches at one block: a ticket executed between them can't read as waiting
    expect(w.chain.calls.map((c) => c.block)).toEqual([`0x${HEAD.toString(16)}`, `0x${HEAD.toString(16)}`]);
    expect(ts.map((x) => [x.id, x.kind, x.side, x.maturity])).toEqual([
      [4n, 0, 0, "due"],
      [5n, 1, 1, "due"],
      [6n, 0, 0, "waiting"],
    ]);
    expect(ts[1]).toMatchObject({ recipient: A(0xa1), refundTo: A(0xa2), amount: 5n * 10n ** 18n, anchor: 3, epoch: 0 });
    expect((await readTickets(w.chain.client, m.address, { fromId: 6n, max: 5n })).map((x) => x.id)).toEqual([6n]);
  });

  test("a frozen market's unmatured ticket settles forced", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    m.tickets = [t(0, 0, 10n ** 16n)];
    m.status = 2;
    const [x] = await readTickets(w.chain.client, m.address);
    expect(x!.maturity).toBe("forced");
    const one = await readTicket(w.chain.client, m.address, 4n);
    expect(one.pending).toBe(true);
    expect(one.ticket.maturity).toBe("forced");
  });

  test("no tickets, one call", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    expect(await readTickets(w.chain.client, m.address)).toEqual([]);
    expect(w.chain.ethCalls()).toBe(1);
  });
});

describe("accounts", () => {
  test("owed on many markets in one call", async () => {
    const w = world();
    const [a, b] = [w.addMarket(marketModel(1)), w.addMarket(marketModel(2))];
    a.owed.set(A(0xa1).toLowerCase(), 123n);
    const owed = await readOwed(w.chain.client, [a.address, b.address], A(0xa1));
    expect([...owed.values()]).toEqual([123n, 0n]);
  });

  test("the snapshot, plus older epochs' tokens converted", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const me = A(0xa1);
    give(m, m.epochs[0][0]!.token, me, 6n * 10n ** 18n);
    const old = m.epochs[1][0]!.token;
    roll(m, 1, 10n ** 21n, 4n * 10n ** 20n);
    w.deployTokens(m);
    give(m, old, me, 10n ** 19n);
    give(m, m.epochs[1][1]!.token, me, 3n * 10n ** 18n);
    m.owed.set(me.toLowerCase(), 9n);
    const acct = await readAccount(w.chain.client, m.address, me);
    expect(new Set(w.chain.calls.map((c) => c.block))).toEqual(new Set([`0x${HEAD.toString(16)}`]));
    expect(acct.owed).toBe(9n);
    expect(acct.referrer).toBe(A(0xbeef));
    expect(acct.sides[0]).toEqual({ shares: 6n * 10n ** 18n, payout: 3n * 10n ** 18n, old: [], totalShares: 6n * 10n ** 18n });
    const converted = quoteConvert(m.epochs[1], 0, 10n ** 19n);
    expect(converted).toBe(4n * 10n ** 18n);
    expect(acct.sides[1]).toEqual({
      shares: 3n * 10n ** 18n,
      payout: 10n ** 18n,
      old: [{ epoch: 0, token: old, balance: 10n ** 19n, converted }],
      totalShares: 3n * 10n ** 18n + converted,
    });
  });

  test("an unrolled market takes one call", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    await readAccount(w.chain.client, m.address, A(0xa1));
    expect(w.chain.ethCalls()).toBe(1);
  });
});

describe("previews, work and listing terms", () => {
  test("previews decode the Market's structs", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const p = await readMintPreview(w.chain.client, m.address, 0, 10n ** 17n, A(0xa1));
    expect(p).toMatchObject({ open: true, fee: 4n * 10n ** 15n, shares: 10n ** 20n, epoch: 0, rolls: false });
    const r = await readRedeemPreview(w.chain.client, m.address, 1, 10n ** 18n);
    expect(r).toMatchObject({ gross: 10n ** 15n, meetsMinimum: true });
    roll(m, 0, 100n, 50n);
    expect(await readConvertPreview(w.chain.client, m.address, 0, 0, 10n)).toBe(5n);
    await expect(readConvertPreview(w.chain.client, m.address, 0, 5, 10n)).rejects.toThrow(/BadEpoch/);
  });

  test("needsWork on many markets in one call", async () => {
    const w = world();
    const [a, b] = [w.addMarket(marketModel(1)), w.addMarket(marketModel(2))];
    a.matured.add(4n);
    const work = await readWork(w.chain.client, [a.address, b.address]);
    expect(w.chain.ethCalls()).toBe(1);
    expect(work.get(a.address)).toMatchObject({ executable: true, readingReady: true, barrier: a.lastTime + 5, accruedBurn: 11n });
    expect(work.get(b.address)!.executable).toBe(false);
  });

  test("listing terms, with a key's nonce", async () => {
    const w = world();
    const t = await readListingTerms(w.chain.client, DEPLOYMENT, { listingKey: `0x${"00".repeat(12)}${"ab".repeat(20)}` });
    expect(t).toEqual({ factory: DEPLOYMENT.core.factory, seedWei: 2_000_000_000n, version: 1, live: true, minCardinality: 1024, sideImpl: DEPLOYMENT.core.sideImpl, nonce: 2 });
    expect((await readListingTerms(w.chain.client, DEPLOYMENT)).nonce).toBeUndefined();
  });
});
