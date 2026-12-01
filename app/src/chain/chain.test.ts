// The live write path and the chain reads, over the fake chain the e2e suite serves (e2e/fixture/chain.ts): every Write
// becomes the SDK's builder output, verifyTx checks its payees on chain and returns a VerifiedTx, the simulation
// decodes a revert for @sagitta/copy, and only a VerifiedTx reaches the wallet. The reader's board, accounts (across
// epochs) and tickets are read at one block through Multicall3. The fake chain is Elysium's testnet: a stock token's
// market and a crypto feed's, each on its relayed feed.
import { describe, expect, test } from "bun:test";
import { CORE_ERRORS, GUARD_ERRORS } from "@sagitta/copy";
import { elysiumFeedId } from "@sagitta/config/deployments";
import { coinKey, isVerifiedTx, PayeeRefused, tx as sdkTx } from "@sagitta/sdk";
import { createPublicClient, custom, defineChain, getAddress, type Address } from "viem";
import { CHAIN_ID, DEPLOYMENT, fakeChain, fixtureMarkets, LIST_COIN, LISTABLE_FEED, V4_COINS, V4_DEPLOYMENT } from "../../e2e/fixture/chain";
import type { Write } from "../data/client";
import { humanError, sendInOrder } from "../hooks";
import { ChainReader, type ChainClient } from "./reads";
import { CONFIRM_FAST_MS, contextFor, droppedReferrer, fastReceipt, listingSaltsFor, NotBuildable, NotTradable, planSweep, prepare, sendVerified, simulate, sweepRefusal, unsignedFor, WouldRevert } from "./writes";

const ME = getAddress("0xa11ce00000000000000000000000000000000001");
const BOB = getAddress("0xb0b0000000000000000000000000000000000002");

function setup() {
  const chain = fakeChain(fixtureMarkets());
  const client = createPublicClient({
    chain: defineChain({ id: CHAIN_ID, name: "fixture", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [] } }, contracts: { multicall3: { address: DEPLOYMENT.multicall3! } } }),
    transport: custom({ request: chain.request }, { retryCount: 0 }),
  }) as unknown as ChainClient;
  const reader = new ChainReader(client, DEPLOYMENT);
  const [stock, feed] = chain.markets as [(typeof chain.markets)[0], (typeof chain.markets)[0]];
  return { chain, client, reader, stock, feed };
}

describe("ChainReader", () => {
  test("the board: each market's view, listing time, work and feed class at one block", async () => {
    const { reader, stock, feed } = setup();
    const got = await reader.markets([stock.address, feed.address]);
    const p = got.get(stock.address.toLowerCase() as Address)!;
    // every Elysium market is a Feed market: a stock token's feed in the Equity24x5 class, a crypto feed in Crypto
    expect(p.view.kind).toBe(1);
    expect(p.view.feedClass).toBe(1);
    expect(p.view.epoch).toEqual([1, 0]);
    expect(p.view.gate).toEqual({ open: true, minMint: 10n ** 15n });
    expect(p.createdAt).toBe(stock.createdAt);
    expect(p.poolFee).toBeNull();
    const f = got.get(feed.address.toLowerCase() as Address)!;
    expect(f.view.kind).toBe(1);
    expect(f.view.feedClass).toBe(0);
    expect(f.poolFee).toBeNull();
    expect(reader.seen.size).toBe(2);
  });

  test("a wallet: shares across epochs with their conversion, its pending tickets by recipient or refundTo, and owed", async () => {
    const { chain, reader, client, stock, feed } = setup();
    const views = [...(await reader.markets([stock.address, feed.address])).values()].map((c) => c.view);
    // BOB commits a mint whose refund goes to ME: it is ME's ticket too
    const t = await prepare({ kind: "commitMint", market: stock.address, side: 0, gross: 10n ** 16n, recipient: BOB, referrer: null, refundTo: ME }, BOB, DEPLOYMENT, views, client);
    expect(t).toHaveLength(1);
    chain.markets[0]!.tickets.push({ recipient: BOB, commitTime: 1, side: 0, kind: 0, referred: false, anchor: 0, amount: 10n ** 16n, refundTo: ME, epoch: 0 });
    const fresh = [...(await new ChainReader(client, DEPLOYMENT).markets([stock.address, feed.address])).values()].map((c) => c.view);
    const acc = await reader.accounts(fresh, ME);
    const mine = acc.get(stock.address.toLowerCase() as Address)!;
    expect(mine.account.owed).toBe(21n * 10n ** 14n);
    expect(mine.account.sides[0].old).toHaveLength(1);
    expect(mine.account.sides[0].old[0]).toMatchObject({ epoch: 0, balance: 2n * 10n ** 18n });
    expect(mine.account.sides[0].old[0]!.converted).toBeGreaterThan(0n);
    expect(mine.tickets).toHaveLength(1);
    expect(mine.tickets[0]).toMatchObject({ refundTo: ME, maturity: "waiting", amount: 10n ** 16n });
    // the feed market holds nothing of ME's and is left out
    expect(acc.has(feed.address.toLowerCase() as Address)).toBe(false);
    expect(await reader.balance(ME)).toBe(10n ** 18n);
  });

  test("a wallet's book is a few batches for every market at once: a closed epoch's token is read once, then its balance rides the first batch", async () => {
    const chain = fakeChain(fixtureMarkets());
    const calls: string[] = [];
    const client = createPublicClient({
      chain: defineChain({ id: CHAIN_ID, name: "fixture", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [] } }, contracts: { multicall3: { address: DEPLOYMENT.multicall3! } } }),
      transport: custom({ request: (r: { method: string; params?: unknown }) => (calls.push(r.method), chain.request(r)) }, { retryCount: 0 }),
    }) as unknown as ChainClient;
    const reader = new ChainReader(client, DEPLOYMENT);
    const [stock, feed] = chain.markets as [(typeof chain.markets)[0], (typeof chain.markets)[0]];
    const views = [...(await reader.markets([stock.address, feed.address])).values()].map((c) => c.view);
    calls.length = 0;
    // ME holds an epoch-0 UP token on the stock market, which rolled: the block, one batch for both markets (snapshots,
    // epochs, queues, the closed epoch's token), one for its balance, one for what it converts to. Before, each rolled
    // market read on its own after the shared batch (its snapshot again, its epochs, its balances, its conversions):
    // six calls in a row for this book, every time, and one more chain per rolled market.
    const acc = await reader.accounts(views, ME);
    expect(acc.get(stock.address.toLowerCase() as Address)!.account.sides[0].old[0]).toMatchObject({ epoch: 0, balance: 2n * 10n ** 18n });
    expect(calls).toEqual(["eth_blockNumber", "eth_call", "eth_call", "eth_call"]);
    // the next read (the views moved): the token is known, so its balance rides the first batch
    calls.length = 0;
    const again = await reader.accounts(views.map((v) => ({ ...v, head: v.head })).reverse(), ME);
    expect(again.get(stock.address.toLowerCase() as Address)!.account.sides[0].old[0]!.converted).toBeGreaterThan(0n);
    expect(calls).toEqual(["eth_blockNumber", "eth_call", "eth_call"]);
  });

  test("the pinned block's epochs win over the view's: an epoch the view calls closed but the block calls current is no older epoch", async () => {
    const { chain, reader, stock, feed } = setup();
    // ME holds current-epoch (epoch 1) UP shares too
    const m = chain.markets[0]!;
    const current = m.epochs[0][m.epochs[0].length - 1]!.token.toLowerCase();
    m.balances.set(current, new Map([[ME.toLowerCase(), 5n * 10n ** 18n]]));
    const views = [...(await reader.markets([stock.address, feed.address])).values()].map((c) => c.view);
    expect(views.find((v) => v.address === stock.address)!.epoch).toEqual([1, 0]);
    // a view newer than the block an endpoint answered at: it says UP rolled twice, the block says once
    const ahead = views.map((v) => (v.address === stock.address ? { ...v, epoch: [2, 0] as const } : v));
    const mine = (await reader.accounts(ahead, ME)).get(stock.address.toLowerCase() as Address)!;
    // epoch 1 is the current epoch at the block: its shares are in the snapshot, not counted again as an older epoch
    expect(mine.account.sides[0].old.map((o) => o.epoch)).toEqual([0]);
    expect(mine.account.sides[0].shares).toBe(5n * 10n ** 18n);
  });

  test("a wallet's ticket deep in a busy queue is found: the queue is paged past Market.tickets' 256 a call", async () => {
    const { chain, client, stock, feed } = setup();
    const m = chain.markets[0]!;
    const other = { recipient: BOB, commitTime: 1, side: 0 as const, kind: 0 as const, referred: false, anchor: 0, amount: 10n ** 15n, refundTo: BOB, epoch: 0 };
    for (let i = 0; i < 600; i++) m.tickets.push({ ...other });
    m.tickets.push({ ...other, recipient: ME, refundTo: ME, amount: 7n * 10n ** 15n });
    const reader = new ChainReader(client, DEPLOYMENT);
    const views = [...(await reader.markets([stock.address, feed.address])).values()].map((c) => c.view);
    const mine = (await reader.accounts(views, ME)).get(stock.address.toLowerCase() as Address)!;
    expect(mine.tickets).toHaveLength(1);
    expect(mine.tickets[0]).toMatchObject({ id: m.head + 600n, amount: 7n * 10n ** 15n, recipient: ME });
  });

  test("each market's listing time is kept once read, for a board read that fails later", async () => {
    const { reader, stock, feed } = setup();
    expect(reader.listedAt(stock.address)).toBeUndefined();
    await reader.markets([stock.address, feed.address]);
    expect(reader.listedAt(stock.address)).toBe(stock.createdAt);
    expect(reader.listedAt(feed.address.toLowerCase() as Address)).toBe(feed.createdAt);
  });
});

describe("writes", () => {
  const w = (stock: Address): Write[] => [
    { kind: "commitMint", market: stock, side: 0, gross: 10n ** 16n, recipient: ME, referrer: null, refundTo: ME },
    { kind: "commitRedeem", market: stock, side: 1, shares: 10n ** 18n, recipient: ME, refundTo: BOB },
    { kind: "commitRedeemEpoch", market: stock, side: 0, epoch: 0, shares: 10n ** 18n, recipient: ME, refundTo: ME },
    { kind: "convert", market: stock, side: 0, epoch: 0, amount: 10n ** 18n },
    { kind: "claim", market: stock, to: ME },
    { kind: "execute", market: stock, max: 32, beneficiary: null },
    { kind: "poke", market: stock },
    { kind: "donate", market: stock, side: 0, value: 10n ** 15n },
  ];

  test("every Write becomes the SDK builder's call and comes back verified", async () => {
    const { client, reader, stock, feed } = setup();
    const views = [...(await reader.markets([stock.address, feed.address])).values()].map((c) => c.view);
    for (const write of w(stock.address)) {
      const txs = await prepare(write, ME, DEPLOYMENT, views, client);
      expect(txs.length, write.kind).toBe(1);
      expect(isVerifiedTx(txs[0]), write.kind).toBe(true);
      expect(txs[0]!.chainId).toBe(CHAIN_ID);
      expect(txs[0]!.to).toBe(stock.address);
    }
    // the commit's payees are explicit: recipient and refundTo, as given
    const [mint] = await prepare(w(stock.address)[1]!, ME, DEPLOYMENT, views, client);
    expect(mint!.summary.payees).toEqual([
      { role: "recipient", address: ME },
      { role: "refundTo", address: BOB },
    ]);
    // execute's bounty defaults to the sender
    const [ex] = await prepare(w(stock.address)[5]!, ME, DEPLOYMENT, views, client);
    expect(ex!.summary.payees).toEqual([{ role: "beneficiary", address: ME }]);
  });

  test("a v4 listing (dormant: Elysium deploys no V4MarketFactory): version 2's factory, its seed, salts bound to the lister, and the API's seed proof inside", async () => {
    const { client, reader, stock } = setup();
    const views = [...(await reader.markets([stock.address])).values()].map((c) => c.view);
    const coin = V4_COINS[0].address;
    // Elysium's deployment has no v4 factory: nothing is built
    await expect(prepare({ kind: "createV4Market", coin }, ME, DEPLOYMENT, views, client, { seed: async () => Promise.reject(new Error("unused")) })).rejects.toThrow("takes no Uniswap v4 listings");
    const now = Math.floor(Date.now() / 1000);
    const seedOf = (o: Partial<{ mint: string; send_by: number; header_b: string }> = {}) => async () => ({
      mint: o.mint ?? coin,
      root_proof: { tau: now - 1, header_b: o.header_b ?? "0xf90201", header_next: "0xf90202", account_proof: ["0xf90203"] },
      slot0_proof: ["0xf90204", "0xf851"],
      send_by: o.send_by ?? now + 119,
    });
    const [list] = await prepare({ kind: "createV4Market", coin }, ME, V4_DEPLOYMENT, views, client, { seed: seedOf() });
    expect(list!.to).toBe(V4_DEPLOYMENT.v4!.factory);
    expect(list!.value).toBe(2_000_000_000n);
    expect(list!.summary.action).toBe("createV4Market");
    const [up] = await listingSaltsFor(client, sdkTx.v4ListingDeployment(V4_DEPLOYMENT), ME, coinKey(coin));
    expect(list!.data.toLowerCase()).toContain(up.slice(2).toLowerCase());
    expect(list!.data.toLowerCase()).toContain("f90204");
    await simulate(client, ME, list!);
    // the API's answer must be a proof, for this coin, still fresh; without the API there is no seed
    await expect(prepare({ kind: "createV4Market", coin }, ME, V4_DEPLOYMENT, views, client, { seed: seedOf({ mint: LIST_COIN.address }) })).rejects.toThrow(/another coin/);
    await expect(prepare({ kind: "createV4Market", coin }, ME, V4_DEPLOYMENT, views, client, { seed: seedOf({ header_b: "0xzz" }) })).rejects.toThrow(/isn't a price proof/);
    await expect(prepare({ kind: "createV4Market", coin }, ME, V4_DEPLOYMENT, views, client, { seed: seedOf({ send_by: now - 1 }) })).rejects.toThrow(/too old/);
    await expect(prepare({ kind: "createV4Market", coin }, ME, V4_DEPLOYMENT, views, client)).rejects.toBeInstanceOf(NotBuildable);
  });

  test("a split tip is two donates that add up; a listing reads the seed and binds its salts to the lister", async () => {
    const { client, reader, stock } = setup();
    const views = [...(await reader.markets([stock.address])).values()].map((c) => c.view);
    const tips = await prepare({ kind: "donate", market: stock.address, side: "both", value: 10n ** 15n + 1n }, ME, DEPLOYMENT, views, client);
    expect(tips.map((t) => t.summary.side)).toEqual([0, 1]);
    expect(tips.reduce((a, t) => a + t.value, 0n)).toBe(10n ** 15n + 1n);
    // a coin's pool listing (dormant: Elysium lists no coins) is still built as the SDK builds it
    const [list] = await prepare({ kind: "createMarket", coin: LIST_COIN.address, fee: LIST_COIN.fee }, ME, DEPLOYMENT, views, client);
    expect(list!.to).toBe(DEPLOYMENT.core.factory);
    expect(list!.value).toBe(2_000_000_000n);
    // a market on a listed feed (the record's): createFeedMarket(feedId), the same seed, salts bound to the lister,
    // and the fake factory takes it (FeedNotListable for a feed the Registry doesn't list, SaltTaken for other salts)
    const feedId = elysiumFeedId(LISTABLE_FEED.feed);
    const [onFeed] = await prepare({ kind: "createFeedMarket", feedId }, ME, DEPLOYMENT, views, client);
    expect(onFeed!.to).toBe(DEPLOYMENT.core.factory);
    expect(onFeed!.value).toBe(2_000_000_000n);
    expect(onFeed!.summary.action).toBe("createFeedMarket");
    expect(onFeed!.data.toLowerCase()).toContain(feedId.slice(2));
    await simulate(client, ME, onFeed!);
    const unlisted = `0x534147495454412e46454544${"1c99d9db5bc494dcfea6ab6de2604d31cea5c746"}` as const;
    const [stranger] = await prepare({ kind: "createFeedMarket", feedId: unlisted }, ME, DEPLOYMENT, views, client);
    expect(((await simulate(client, ME, stranger!).catch((x) => x)) as WouldRevert).errorName).toBe("FeedNotListable");
    // the salts: the SDK's, lister-bound, from the key and its listing nonce, and in the listing's calldata
    const [up, down] = await listingSaltsFor(client, DEPLOYMENT, ME, feedId);
    expect(up.slice(0, 42).toLowerCase()).toBe(ME.toLowerCase());
    expect(up).not.toBe(down);
    expect(() => sdkTx.checkSalt(up, ME)).not.toThrow();
    expect(await listingSaltsFor(client, DEPLOYMENT, ME, feedId)).toEqual([up, down]);
    expect(onFeed!.data.toLowerCase()).toContain(up.slice(2).toLowerCase());
    expect(onFeed!.data.toLowerCase()).toContain(down.slice(2).toLowerCase());
  });

  test("the payee guard refuses a market or a side token as recipient, and copy says why", async () => {
    const { client, reader, stock, feed } = setup();
    const views = [...(await reader.markets([stock.address, feed.address])).values()].map((c) => c.view);
    for (const bad of [feed.address, stock.epochs[0][0]!.token, stock.epochs[0][1]!.token]) {
      const e = await prepare({ kind: "commitMint", market: stock.address, side: 0, gross: 10n ** 16n, recipient: bad, referrer: null, refundTo: ME }, ME, DEPLOYMENT, views, client).catch((x) => x);
      expect(e).toBeInstanceOf(Error);
      expect(humanError(e)).toBe(GUARD_ERRORS.PayeeRefused!);
    }
    // a refundTo is a payee too
    const e = await prepare({ kind: "commitRedeem", market: stock.address, side: 0, shares: 1n, recipient: ME, refundTo: feed.address }, ME, DEPLOYMENT, views, client).catch((x) => x);
    expect(humanError(e)).toBe(GUARD_ERRORS.PayeeRefused!);
    // on Elysium, the SignerSet and every relayed feed the record lists (the HYPE/USD feed among them): none has a receive()
    for (const bad of [DEPLOYMENT.relay!.signerSet, ...DEPLOYMENT.relay!.feeds]) {
      const x = await prepare({ kind: "commitMint", market: stock.address, side: 0, gross: 10n ** 16n, recipient: bad, referrer: null, refundTo: ME }, ME, DEPLOYMENT, views, client).catch((y) => y);
      expect(humanError(x), bad).toBe(GUARD_ERRORS.PayeeRefused!);
      expect(sweepRefusal(bad, DEPLOYMENT, views), bad).not.toBeNull();
    }
  });

  test("a referrer the guard refuses is dropped, offline or on chain, and the mint still goes through", async () => {
    const { client, reader, stock, feed } = setup();
    // only the stock is known offline: the feed market is caught on chain (Registry.isMarket)
    const views = [...(await reader.markets([stock.address])).values()].map((c) => c.view);
    const mint = (referrer: Address): Write => ({ kind: "commitMint", market: stock.address, side: 0, gross: 10n ** 16n, recipient: ME, referrer, refundTo: ME });
    for (const bad of [DEPLOYMENT.core.registry, DEPLOYMENT.weth, stock.address, stock.epochs[0][0]!.token, feed.address]) {
      const w = mint(bad);
      const txs = await prepare(w, ME, DEPLOYMENT, views, client);
      expect(txs, bad).toHaveLength(1);
      expect(isVerifiedTx(txs[0]), bad).toBe(true);
      expect(txs[0]!.summary.payees.map((p) => p.role), bad).toEqual(["recipient", "refundTo"]);
      expect(droppedReferrer(w, txs), bad).toBe(true);
    }
    // a wallet is a fine referrer, and stays
    const ok = mint(BOB);
    const txs = await prepare(ok, ME, DEPLOYMENT, views, client);
    expect(txs[0]!.summary.payees).toContainEqual({ role: "referrer", address: BOB });
    expect(droppedReferrer(ok, txs)).toBe(false);
    // a refused recipient still refuses the mint
    await expect(prepare({ ...mint(BOB), kind: "commitMint", recipient: feed.address } as Write, ME, DEPLOYMENT, views, client)).rejects.toBeInstanceOf(PayeeRefused);
  });

  test("a burner sweep refuses a contract that never pays back, and is priced with its chain id, nonce and fees", async () => {
    const { client, reader, stock, feed } = setup();
    const views = [...(await reader.markets([stock.address])).values()].map((c) => c.view);
    expect(sweepRefusal(DEPLOYMENT.core.burnVault, DEPLOYMENT, views)).toBe("Sagitta's BurnVault");
    expect(sweepRefusal(DEPLOYMENT.weth, DEPLOYMENT, views)).toMatch(/WHYPE/);
    expect(sweepRefusal(stock.address, DEPLOYMENT, views)).toBe("a Sagitta market");
    expect(sweepRefusal(getAddress("0x0000000000000000000000000000000000000000"), null, [])).toBe("the zero address");
    expect(sweepRefusal(BOB, DEPLOYMENT, views)).toBeNull();
    for (const bad of [DEPLOYMENT.core.burnVault, stock.epochs[0][1]!.token, feed.address]) {
      await expect(planSweep(ME, bad, 10n ** 18n, CHAIN_ID, client, DEPLOYMENT, views, client), bad).rejects.toBeInstanceOf(PayeeRefused);
    }
    const plan = await planSweep(ME, BOB, 10n ** 18n, CHAIN_ID, client, DEPLOYMENT, views, client);
    expect(plan).toMatchObject({ to: BOB, chainId: CHAIN_ID, nonce: 0, gas: 0x30000n });
    expect(plan.maxFeePerGas).toBeGreaterThan(0n);
    expect(plan.value).toBe(10n ** 18n - (plan.gas * plan.maxFeePerGas * 12n) / 10n);
    await expect(planSweep(ME, BOB, 1n, CHAIN_ID, client, DEPLOYMENT, views, client)).rejects.toThrow("Not enough HYPE");
  });

  test("an unknown target, no deployment, a touch or a market-less claim never reach a wallet", async () => {
    const { client, reader, stock } = setup();
    const views = [...(await reader.markets([stock.address])).values()].map((c) => c.view);
    const stranger = getAddress("0x00000000000000000000000000000000000c0ffe");
    await expect(prepare({ kind: "poke", market: stranger }, ME, DEPLOYMENT, views, client)).rejects.toThrow();
    await expect(prepare({ kind: "poke", market: stock.address }, ME, null, views, null)).rejects.toBeInstanceOf(NotTradable);
    await expect(prepare({ kind: "touch", market: stock.address }, ME, DEPLOYMENT, views, client)).rejects.toBeInstanceOf(NotBuildable);
    await expect(prepare({ kind: "claim", market: null, to: ME }, ME, DEPLOYMENT, views, client)).rejects.toBeInstanceOf(NotBuildable);
  });

  test("the simulation decodes a revert into the contract's words", async () => {
    const { client, reader, stock } = setup();
    const views = [...(await reader.markets([stock.address])).values()].map((c) => c.view);
    const [small] = await prepare({ kind: "commitMint", market: stock.address, side: 0, gross: 10n, recipient: ME, referrer: null, refundTo: ME }, ME, DEPLOYMENT, views, client);
    const e = await simulate(client, ME, small!).catch((x) => x);
    expect(e).toBeInstanceOf(WouldRevert);
    expect((e as WouldRevert).errorName).toBe("BelowMinimum");
    expect(humanError(e)).toBe(CORE_ERRORS.BelowMinimum!);
    const [ok] = await prepare({ kind: "commitMint", market: stock.address, side: 0, gross: 10n ** 16n, recipient: ME, referrer: null, refundTo: ME }, ME, DEPLOYMENT, views, client);
    await simulate(client, ME, ok!);
  });

  test("only a VerifiedTx goes to the wallet: a builder's raw output, or a copy of a verified one, is refused", async () => {
    const { client, reader, stock } = setup();
    const views = [...(await reader.markets([stock.address])).values()].map((c) => c.view);
    const raw = (await unsignedFor({ kind: "poke", market: stock.address }, ME, contextFor(DEPLOYMENT, views), client))[0]!;
    const fakeConfig = {} as Parameters<typeof sendVerified>[0];
    await expect(sendVerified(fakeConfig, ME, raw as never)).rejects.toThrow("Only a verified transaction");
    const [v] = await prepare({ kind: "poke", market: stock.address }, ME, DEPLOYMENT, views, client);
    await expect(sendVerified(fakeConfig, ME, { ...v! } as never)).rejects.toThrow("Only a verified transaction");
  });
});

describe("confirming a send", () => {
  test("the receipt is looked for soon after the send, quickly at first: a 0.1 s chain's receipt is in by the second look", async () => {
    const slept: number[] = [];
    let checks = 0;
    const got = await fastReceipt(async () => (++checks >= 2 ? { status: "success" } : Promise.reject(new Error("receipt not found"))), CONFIRM_FAST_MS, async (ms) => void slept.push(ms));
    expect(got).toEqual({ status: "success" });
    expect(slept).toEqual([300, 500]);
    expect(checks).toBe(2);
  });

  test("a slow one gets one look per wait for about 10 s, then null (the 4 s waiter takes over): fewer calls than that waiter's first 10 s", async () => {
    let checks = 0;
    const got = await fastReceipt(async () => (checks++, null), CONFIRM_FAST_MS, async () => {});
    expect(got).toBeNull();
    expect(checks).toBe(CONFIRM_FAST_MS.length);
    expect(CONFIRM_FAST_MS.reduce((a, b) => a + b, 0)).toBe(10_000);
    // viem's waiter at 4 s: a receipt, the block number, the transaction and a receipt at once, then two calls every 4 s
    expect(CONFIRM_FAST_MS.length).toBeLessThan(4 + 2 * 2);
  });
});

describe("a send of several transactions", () => {
  test("the shared reads are forgotten once any transaction confirmed, even when a later one fails", async () => {
    let landed = 0;
    await expect(sendInOrder(["a", "b"], async (t) => (t === "b" ? Promise.reject(new Error("rejected in the wallet")) : `0x${t}`), () => void landed++)).rejects.toThrow("rejected in the wallet");
    expect(landed).toBe(1);
    // nothing confirmed: nothing to forget
    await expect(sendInOrder(["a"], async () => Promise.reject(new Error("no")), () => void landed++)).rejects.toThrow("no");
    expect(landed).toBe(1);
    // all confirmed: once, with the last hash
    expect(await sendInOrder(["a", "b"], async (t) => `0x${t}`, () => void landed++)).toBe("0xb");
    expect(landed).toBe(2);
  });
});
