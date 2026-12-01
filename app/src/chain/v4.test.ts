// v4 markets on the live write path, over the e2e suite's fake chain with its two v4 markets: a commit sends the
// market's proof fee (on top of a mint's gross, as a cash-out's whole value; the chain's figure wins over the page's),
// and a price proof's post from the API reaches the wallet only as an oracle post that credits the sender, sends no
// HYPE and goes to the market's own oracle (verifyTx), with a late one refused in plain words. The Market's V4 path,
// which no Elysium market reaches (no V4MarketFactory is deployed there): the site keeps its v4 code, dormant.
import { describe, expect, test } from "bun:test";
import { tooLate, V4_ERRORS } from "@sagitta/copy";
import { encodePostWithRoot, isVerifiedTx, PROOF_FEE_MAX } from "@sagitta/sdk";
import { createPublicClient, custom, defineChain, getAddress, type Address, type Hex } from "viem";
import { MarketsResponse } from "@sagitta/api-types";
import { CHAIN_ID, DEPLOYMENT, fakeChain, fixtureMarkets, V4_PROOF_FEE, type FakeMarket } from "../../e2e/fixture/chain";
import { markets } from "../../e2e/fixture/server";
import { toView } from "../data/api";
import { humanError } from "../hooks";
import { ChainReader, type ChainClient } from "./reads";
import { boundedFee, commitFee, commitFeeOnChain, MAX_PROOF_CALLDATA_BYTES, NotBuildable, prepare, proveTx, simulate, type ProveSource } from "./writes";

const ME = getAddress("0xa11ce00000000000000000000000000000000001");
const BOB = getAddress("0xb0b0000000000000000000000000000000000002");
const E = 10n ** 18n;

function setup() {
  const chain = fakeChain(fixtureMarkets(undefined, { v4: true }));
  const client = createPublicClient({
    chain: defineChain({ id: CHAIN_ID, name: "fixture", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [] } }, contracts: { multicall3: { address: DEPLOYMENT.multicall3! } } }),
    transport: custom({ request: chain.request }, { retryCount: 0 }),
  }) as unknown as ChainClient;
  const reader = new ChainReader(client, DEPLOYMENT);
  const [stock, , v4, usdg] = chain.markets as [FakeMarket, FakeMarket, FakeMarket, FakeMarket];
  return { chain, client, reader, stock, v4, usdg };
}

/** The API's answer for a post of second `tau` to `oracle`, crediting `to`. */
const answer = (oracle: Address, tau: number, to: Address, value = "0"): Awaited<ReturnType<ProveSource>> => ({
  tx: { to: oracle, data: encodePostWithRoot({ tau, headerB: "0x01", headerNext: "0x02", accountProof: ["0x03"], slot0Proof: ["0x04"] }, to), value, chainId: CHAIN_ID },
});
const now = () => Math.floor(Date.now() / 1000);

describe("a v4 commit sends the proof fee", () => {
  test("the chain reads the market's kind, fee and quote", async () => {
    const { reader, v4, usdg } = setup();
    const got = await reader.markets([v4.address, usdg.address]);
    const a = got.get(v4.address.toLowerCase() as Address)!.view;
    expect(a.kind).toBe(2);
    expect(a.proofFee).toBe(V4_PROOF_FEE);
    expect(a.source).toBe(v4.source);
    expect(got.get(usdg.address.toLowerCase() as Address)!.view.quote.toLowerCase()).toBe(usdg.quote!.toLowerCase());
  });

  test("the site's view takes the chain's fee and loss run over the API's", async () => {
    const { chain, reader, v4, usdg } = setup();
    const rows = MarketsResponse.parse(markets(chain)).markets;
    const got = await reader.markets([v4.address, usdg.address]);
    const u = toView(rows.find((r) => r.ticker === "TSTU")!, got.get(usdg.address.toLowerCase() as Address), now());
    expect(u.source).toBe("chain");
    expect(u.v4).toMatchObject({ proofFee: V4_PROOF_FEE.toString(), lossRun: { start: usdg.runStart, lastLossAt: usdg.lastLossAt, open: true } });
    // the chain says no loss: none shows, whatever the API's snapshot said
    const api = { ...rows.find((r) => r.ticker === "TSTV")!, v4: { ...(rows.find((r) => r.ticker === "TSTV") as { v4: object }).v4, loss_run: { start: 1, last_loss_at: 2, open: true } } };
    expect(toView(api as never, got.get(v4.address.toLowerCase() as Address), now()).v4!.lossRun).toBeNull();
  });

  test("a mint sends its gross plus the fee, a feed market's mint its gross alone", async () => {
    const { client, reader, stock, v4 } = setup();
    const views = [...(await reader.markets([stock.address, v4.address])).values()].map((c) => c.view);
    const [m] = await prepare({ kind: "commitMint", market: v4.address, side: 0, gross: E / 100n, recipient: ME, referrer: null, refundTo: ME, proofFee: V4_PROOF_FEE }, ME, DEPLOYMENT, views, client);
    expect(m!.value).toBe(E / 100n + V4_PROOF_FEE);
    await simulate(client, ME, m!);
    const [p] = await prepare({ kind: "commitMint", market: stock.address, side: 0, gross: E / 100n, recipient: ME, referrer: null, refundTo: ME }, ME, DEPLOYMENT, views, client);
    expect(p!.value).toBe(E / 100n);
  });

  test("the chain's fee wins over the page's; with no chain view, the page's figure is sent", () => {
    const view = { address: getAddress("0xf1c7000000000000000000000000000000001004"), kind: 2, status: 0, proofFee: V4_PROOF_FEE } as never;
    expect(commitFee(getAddress("0xf1c7000000000000000000000000000000001004"), 1n, [view])).toBe(V4_PROOF_FEE);
    expect(commitFee(getAddress("0xf1c7000000000000000000000000000000001004"), 7n, [])).toBe(7n);
    expect(commitFee(getAddress("0xf1c7000000000000000000000000000000001004"), undefined, [])).toBe(0n);
    // none while frozen
    expect(commitFee(getAddress("0xf1c7000000000000000000000000000000001004"), 1n, [{ ...(view as object), status: 2 } as never])).toBe(0n);
  });

  test("a cash-out sends exactly the fee; without it the market refuses, in plain words", async () => {
    const { client, reader, v4 } = setup();
    const views = [...(await reader.markets([v4.address])).values()].map((c) => c.view);
    const [r] = await prepare({ kind: "commitRedeem", market: v4.address, side: 0, shares: E, recipient: ME, refundTo: ME, proofFee: V4_PROOF_FEE }, ME, DEPLOYMENT, views, client);
    expect(r!.value).toBe(V4_PROOF_FEE);
    await simulate(client, ME, r!);
    // a market the site never read, and a page that showed no fee: the fee is read on chain and sent
    const [read] = await prepare({ kind: "commitRedeem", market: v4.address, side: 0, shares: E, recipient: ME, refundTo: ME }, ME, DEPLOYMENT, [], client);
    expect(read!.value).toBe(V4_PROOF_FEE);
    await simulate(client, ME, read!);
    // and when that read fails too, the redeem goes without one and the contract says no, in plain words
    const blind = { ...client, readContract: () => Promise.reject(new Error("no read")) } as unknown as typeof client;
    const [bare] = await prepare({ kind: "commitRedeem", market: v4.address, side: 0, shares: E, recipient: ME, refundTo: ME }, ME, DEPLOYMENT, [], blind);
    expect(bare!.value).toBe(0n);
    const e = await simulate(client, ME, bare!).catch((x) => x);
    expect(humanError(e)).toBe(V4_ERRORS.BadProofFee!);
  });
});

describe("Post price proof", () => {
  test("the API's post becomes a verified oracle post crediting the sender, and simulates", async () => {
    const { client, reader, v4 } = setup();
    const views = [...(await reader.markets([v4.address])).values()].map((c) => c.view);
    const tau = now() - 8;
    const asked: unknown[] = [];
    const prove: ProveSource = async (m, payer, t) => (asked.push([m, payer, t]), answer(v4.source, tau, payer));
    const [t] = await prepare({ kind: "prove", market: v4.address, tau }, ME, DEPLOYMENT, views, client, { prove });
    expect(asked).toEqual([[v4.address, ME, tau]]);
    expect(isVerifiedTx(t)).toBe(true);
    expect(t!.to).toBe(v4.source);
    expect(t!.value).toBe(0n);
    expect(t!.summary).toMatchObject({ action: "postProof", market: v4.address, payees: [{ role: "beneficiary", address: ME }] });
    await simulate(client, ME, t!);
  });

  test("a post that credits someone else, sends HYPE, isn't a post, or goes to another market's oracle never reaches the wallet", async () => {
    const { client, reader, v4, usdg } = setup();
    const views = [...(await reader.markets([v4.address, usdg.address])).values()].map((c) => c.view);
    const tau = now() - 8;
    expect(() => proveTx(v4.address, ME, answer(v4.source, tau, BOB).tx, tau)).toThrow(NotBuildable);
    expect(() => proveTx(v4.address, ME, answer(v4.source, tau, ME, "1").tx, tau)).toThrow(NotBuildable);
    expect(() => proveTx(v4.address, ME, { to: v4.source, data: "0xdeadbeef" as Hex, value: "0", chainId: CHAIN_ID }, tau)).toThrow(NotBuildable);
    const elsewhere: ProveSource = async () => answer(usdg.source, tau, ME);
    await expect(prepare({ kind: "prove", market: v4.address, tau }, ME, DEPLOYMENT, views, client, { prove: elsewhere })).rejects.toThrow("is not the oracle");
    // no API to ask
    await expect(prepare({ kind: "prove", market: v4.address, tau }, ME, DEPLOYMENT, views, client)).rejects.toBeInstanceOf(NotBuildable);
  });

  test("a second whose window closed is refused before the wallet asks, in plain words", async () => {
    const { client, reader, v4 } = setup();
    const views = [...(await reader.markets([v4.address])).values()].map((c) => c.view);
    const tau = now() - 200;
    const late: ProveSource = async (_m, payer) => answer(v4.source, tau, payer);
    const [t] = await prepare({ kind: "prove", market: v4.address, tau }, ME, DEPLOYMENT, views, client, { prove: late });
    const e = await simulate(client, ME, t!).catch((x) => x);
    expect(humanError(e)).toBe(tooLate(2));
  });

  test("never a no-op post: another second than asked, a second already proven, an oversized answer, or no second at all", async () => {
    const { chain, client, reader, v4 } = setup();
    const views = [...(await reader.markets([v4.address])).values()].map((c) => c.view);
    const tau = now() - 8;
    // the API answers a later second than the page asked for
    const other: ProveSource = async (_m, payer) => answer(v4.source, tau + 1, payer);
    await expect(prepare({ kind: "prove", market: v4.address, tau }, ME, DEPLOYMENT, views, client, { prove: other })).rejects.toThrow(`not second ${tau}`);
    // the second is stored already: the oracle would return early, so nothing is built
    v4.posted!.add(tau);
    const same: ProveSource = async (_m, payer) => answer(v4.source, tau, payer);
    await expect(prepare({ kind: "prove", market: v4.address, tau }, ME, DEPLOYMENT, views, client, { prove: same })).rejects.toThrow("proven already");
    // a lost second
    const lost = now() - 300;
    v4.posted!.add(lost + 10);
    const old: ProveSource = async (_m, payer) => answer(v4.source, lost, payer);
    await expect(prepare({ kind: "prove", market: v4.address, tau: lost }, ME, DEPLOYMENT, views, client, { prove: old })).rejects.toThrow("can no longer be proven");
    // junk the size of no proof
    const big = answer(v4.source, tau + 2, ME).tx;
    expect(() => proveTx(v4.address, ME, { ...big, data: `${big.data}${"00".repeat(MAX_PROOF_CALLDATA_BYTES)}` }, tau + 2)).toThrow("far larger");
    // nothing waiting: nothing to ask for
    await expect(prepare({ kind: "prove", market: v4.address, tau: null }, ME, DEPLOYMENT, views, client, { prove: same })).rejects.toThrow("nothing to post");
    void chain;
  });

  test("a mint names the kind of market its page showed, and nothing is sent when the chain's differs", async () => {
    const { client, stock, v4 } = setup();
    const mint = (market: Address, shown: "pool" | "feed") => prepare({ kind: "commitMint", market, side: 0, gross: E / 100n, recipient: ME, referrer: null, refundTo: ME, proofFee: V4_PROOF_FEE, shown }, ME, DEPLOYMENT, [], client);
    await expect(mint(stock.address, "pool")).rejects.toThrow("on chain the market is a market on a feed");
    expect((await mint(stock.address, "feed")).length).toBe(1);
    await expect(mint(v4.address, "feed")).rejects.toThrow(NotBuildable);
    expect((await mint(v4.address, "pool")).length).toBe(1);
  });

  test("a proof fee above the most any market charges is refused, never sent", async () => {
    const { client, v4 } = setup();
    expect(boundedFee(PROOF_FEE_MAX)).toBe(PROOF_FEE_MAX);
    expect(() => boundedFee(PROOF_FEE_MAX + 1n)).toThrow(NotBuildable);
    // a read that fails falls back to the page's figure, which is held to the same bound
    const broken = { ...client, readContract: async () => Promise.reject(new Error("down")) } as never;
    await expect(prepare({ kind: "commitMint", market: v4.address, side: 0, gross: E / 100n, recipient: ME, referrer: null, refundTo: ME, proofFee: E }, ME, DEPLOYMENT, [], broken)).rejects.toThrow("above the most any market charges");
  });

  test("a commit on a market the site never read sends the chain's fee, never the page's rounded figure", async () => {
    const { client, v4 } = setup();
    expect(await commitFeeOnChain(client, v4.address, 7n, [])).toBe(V4_PROOF_FEE);
    const [m] = await prepare({ kind: "commitMint", market: v4.address, side: 0, gross: E / 100n, recipient: ME, referrer: null, refundTo: ME, proofFee: 7n }, ME, DEPLOYMENT, [], client);
    expect(m!.value).toBe(E / 100n + V4_PROOF_FEE);
  });
});
