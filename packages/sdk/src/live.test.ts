// Opt-in: the views, quotes and payee guard against the live testnet staging deployment, each read checked against
// `cast call` at the same block. Skipped unless STAGING_CHECK_RPC names an RPC endpoint for chain 46630 (the public one
// works: https://rpc.testnet.chain.robinhood.com). Reads only; it signs and sends nothing. Needs Foundry's `cast`.
//
//   STAGING_CHECK_RPC=https://rpc.testnet.chain.robinhood.com bun test packages/sdk/src/live.test.ts

import { describe, expect, test } from "bun:test";
import type { Deployment } from "@sagitta/config/deployments";
import { STAGING_CHAIN_ID, STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { TESTNET_CONTRACTS } from "@sagitta/config/testnet";
import { type Abi, type Address, createPublicClient, defineChain, encodeFunctionData, http, keccak256, stringToHex } from "viem";
import { signature, type AbiItem } from "../scripts/gen-abis";
import { marketAbi, marketFactoryAbi } from "./abi";
import type { SagittaDeployment } from "./context";
import { PayeeRefused, payeeGuard, sideTokenAddress, sideTokenInitCodeHash, verifyPayees } from "./payee";
import { quoteMint, quoteRedeem } from "./quote";
import * as tx from "./tx";
import { simulatePush, simulateTx, txContext } from "./tx";
import { type MarketView, readAccount, readListingTerms, readMarket, readMintPreview, readOwed, readRedeemPreview, readTickets, readWork } from "./views";

const RPC = process.env.STAGING_CHECK_RPC;
/** A public endpoint is slow and rate-limited: each test gets two minutes. */
const LIVE_MS = 120_000;
const smoke = (RPC ? await Bun.file(`${import.meta.dir}/../../../contracts/deployments/46630/smoke.json`).json() : {}) as { poolMarket: Address; feedMarket: Address };

async function setup() {
  const d: Deployment & SagittaDeployment = { ...STAGING_DEPLOYMENT!, multicall3: TESTNET_CONTRACTS.multicall3 };
  const client = createPublicClient({
    chain: defineChain({
      id: STAGING_CHAIN_ID,
      name: "staging",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [RPC!] } },
      contracts: { multicall3: { address: TESTNET_CONTRACTS.multicall3 } },
    }),
    transport: http(RPC, { retryCount: 5, retryDelay: 500 }),
  });
  const block = await client.getBlockNumber();
  const views = new Map<Address, MarketView>();
  for (const m of [smoke.poolMarket, smoke.feedMarket]) views.set(m, await readMarket(client, m, { blockNumber: block, registry: d.core.registry }, d));
  return { d, client, block, views };
}

const live = RPC && STAGING_DEPLOYMENT ? await setup() : null;

describe.skipIf(!live)("live: testnet staging, checked against cast", () => {
  const { d, client, block, views } = live ?? ({} as NonNullable<typeof live>);

  /** cast call at the pinned block, decoded as JSON, every number as a bigint. */
  function cast(to: Address, sig: string, ...args: string[]): unknown[] {
    for (let attempt = 0; ; attempt++) {
      const r = Bun.spawnSync(["cast", "call", "--json", "--block", block.toString(), "--rpc-url", RPC!, to, sig, ...args], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
      if (r.exitCode === 0) {
        const text = r.stdout.toString().replace(/(?<=[[,\s])(-?\d+)(?=[\],\s])/g, '"$1"');
        return JSON.parse(text, (_, v) => (typeof v === "string" && /^-?\d+$/.test(v) ? BigInt(v) : v)) as unknown[];
      }
      if (attempt >= 4) throw new Error(`cast call ${sig} failed: ${r.stderr.toString()}`);
      Bun.sleepSync(750 * (attempt + 1));
    }
  }

  /** `name(inputs)(outputs)` from the ABI, as cast takes it. */
  function sigOf(abi: Abi, name: string): string {
    const f = (abi as readonly AbiItem[]).find((x) => x.type === "function" && x.name === name)!;
    const outs = signature({ type: "function", name: "", inputs: f.outputs ?? [] }).replace(/^function /, "");
    return `${signature(f).replace(/^function /, "")}${outs}`;
  }

  for (const [label, m] of [["the pool market", smoke.poolMarket], ["the feed market", smoke.feedMarket]] as const) {
    describe(label, () => {
      const v = () => views.get(m)!;

      test("pots, NAVs, status, leverage and epochs", () => {
        expect(cast(m, "pots()(uint256,uint256)")).toEqual([...v().pot]);
        expect(cast(m, "nav(uint8)(uint256)", "0")).toEqual([v().navE36[0]]);
        expect(cast(m, "nav(uint8)(uint256)", "1")).toEqual([v().navE36[1]]);
        expect(cast(m, "status()(uint8)")).toEqual([BigInt(v().status)]);
        expect(cast(m, "leverage()(uint16)")).toEqual([v().leverage]);
        for (const s of [0, 1] as const) {
          const [e, token] = cast(m, "epoch(uint8)(uint256,address)", String(s)) as [bigint, string];
          expect([Number(e), token.toLowerCase()]).toEqual([v().epoch[s], v().token[s].toLowerCase()]);
        }
      }, LIVE_MS);

      test("config, params and state", () => {
        const [cfg] = cast(m, sigOf(marketAbi, "config")) as [unknown[]];
        expect((cfg[0] as string).toLowerCase()).toBe(v().factory.toLowerCase());
        expect(Number(cfg[1])).toBe(v().kind);
        expect((cfg[2] as string).toLowerCase()).toBe(v().source.toLowerCase());
        expect((cfg[4] as string).toLowerCase()).toBe(v().token0[0].toLowerCase());
        expect((cfg[5] as string).toLowerCase()).toBe(v().token0[1].toLowerCase());
        expect([cfg[8], cfg[11]]).toEqual([v().minRedeem, BigInt(v().version)]);
        const [p] = cast(m, sigOf(marketAbi, "params")) as [unknown[]];
        expect(p.slice(3)).toEqual([v().params.dust, v().params.virtualShares, v().params.virtualAssets, v().params.minLiveSupply, v().params.minMintFloor]);
        const [s] = cast(m, sigOf(marketAbi, "state")) as [bigint[]];
        expect(s.slice(1, 13)).toEqual([...v().pot, ...v().supply, ...v().escrowShares, v().escrow, v().totalOwed, v().accruedBurn, v().head, v().tail, v().lastTickWad]);
        expect([s[13], s[14]]).toEqual([BigInt(v().lastTime), BigInt(v().lastObs)]);
      }, LIVE_MS);

      test("the gate", () => {
        const [open, minMint] = cast(d.core.registry, "mintGate(address)(bool,uint256)", m) as [boolean, bigint];
        expect(v().gate).toEqual({ open, minMint });
      }, LIVE_MS);

      test("the local quotes are the on-chain previews, bit for bit", async () => {
        const nobody = "0x00000000000000000000000000000000000c0ffe" as Address;
        for (const s of [0, 1] as const) {
          for (const gross of [10n ** 12n, 10n ** 15n, 10n ** 17n, 10n ** 19n]) {
            expect(quoteMint(v(), s, gross), `mint ${s} ${gross}`).toEqual(await readMintPreview(client, m, s, gross, nobody, { blockNumber: block }));
          }
          const supply = v().supply[s];
          for (const shares of [1n, supply / 1000n, supply / 7n, supply, supply + 1n]) {
            expect(quoteRedeem(v(), s, shares), `redeem ${s} ${shares}`).toEqual(await readRedeemPreview(client, m, s, shares, { blockNumber: block }));
          }
        }
      }, LIVE_MS);

      test("the deployer's account, tickets and work", async () => {
        const acct = await readAccount(client, m, d.deployer, { blockNumber: block }, d);
        for (const s of [0, 1] as const) {
          expect(cast(v().token[s], "balanceOf(address)(uint256)", d.deployer)).toEqual([acct.sides[s].shares]);
        }
        expect(cast(m, "owed(address)(uint256)", d.deployer)).toEqual([acct.owed]);
        expect((await readOwed(client, [m], d.deployer, { blockNumber: block }, d)).get(m)).toBe(acct.owed);
        const [head, tail] = cast(m, "queue()(uint64,uint64)") as [bigint, bigint];
        const ts = await readTickets(client, m, {}, { blockNumber: block }, d);
        expect(BigInt(ts.length)).toBe(tail - head);
        const [w] = cast(m, sigOf(marketAbi, "needsWork")) as [unknown[]];
        const work = (await readWork(client, [m], { blockNumber: block }, d)).get(m)!;
        expect([work.executable, work.readingReady, work.lost, work.silent, work.retirable, BigInt(work.barrier), work.accruedBurn] as unknown[]).toEqual(w);
      }, LIVE_MS);
    });
  }

  test("the payee guard refuses the other market and its tokens, and passes the deployer", async () => {
    const g = payeeGuard(d);
    const pool = smoke.poolMarket;
    const feed = views.get(smoke.feedMarket)!;
    for (const bad of [smoke.feedMarket, feed.token[0], feed.token[1]]) {
      await expect(verifyPayees(client, g, [{ role: "recipient", address: bad }], { market: pool, blockNumber: block })).rejects.toBeInstanceOf(PayeeRefused);
    }
    await verifyPayees(client, g, [{ role: "recipient", address: d.deployer }], { market: pool, blockNumber: block });
  }, LIVE_MS);

  test("a simulated commit lands or names its revert, and the market's push reaches the deployer", async () => {
    const ctx = txContext(d);
    const feed = views.get(smoke.feedMarket)!;
    const floor = feed.params.minMintFloor > feed.gate!.minMint ? feed.params.minMintFloor : feed.gate!.minMint;
    const mint = await tx.verifyTx(client, ctx, tx.commitMint(ctx, { market: feed.address, side: 0, value: floor, recipient: d.deployer, refundTo: d.deployer }), { blockNumber: block });
    expect(tx.wireTx(mint).value).toBe(floor.toString());
    const ok = await simulateTx(client, d.deployer, mint, { blockNumber: block });
    expect(ok.ok).toBe(feed.gate!.open && feed.status === 0);
    // past the builders' guard on purpose: the Market itself refuses WETH, and the revert decodes
    const raw = { to: feed.address, data: encodeFunctionData({ abi: marketAbi, functionName: "commitMint", args: [0, d.weth, d.deployer, d.deployer] }), value: floor, chainId: d.chainId, summary: { action: "commitMint", text: "", payees: [] } } as const;
    const bad = await simulateTx(client, d.deployer, raw, { blockNumber: block });
    expect(bad.ok ? null : bad.error?.name).toBe("BadRecipient");
    expect(await simulatePush(client, feed.address, d.deployer, feed.pushStipend, { blockNumber: block })).toBe(true);
    // the Registry's lowest stipend, under an eth_call's own 21,000 intrinsic gas: the probe still pushes
    expect(await simulatePush(client, feed.address, d.deployer, 10_000, { blockNumber: block })).toBe(true);
    // on Nitro too the recipient gets the stipend plus 2,300: two cold SSTOREs (44,212 gas) need 41,912
    const wallet = "0x00000000000000000000000000000000005a6e7a" as Address;
    const withCode = { call: (p: Parameters<typeof client.call>[0]) => client.call({ ...p, stateOverride: [...(p.stateOverride ?? []), { address: wallet, code: "0x600160005560016001550000" }] }) };
    expect(await simulatePush(withCode, feed.address, wallet, 41_912, { blockNumber: block })).toBe(true);
    expect(await simulatePush(withCode, feed.address, wallet, 41_911, { blockNumber: block })).toBe(false);
  }, LIVE_MS);

  test("side-token prediction and listing terms match the factory", async () => {
    const f = d.core.factory;
    expect(cast(f, "sideTokenInitCodeHash()(bytes32)")).toEqual([sideTokenInitCodeHash(d.core.sideImpl)]);
    const salt = keccak256(stringToHex("sagitta sdk live check"));
    const [want] = cast(f, "predictSideToken(bytes32)(address)", salt) as [string];
    expect(sideTokenAddress(d.core.sideImpl, salt, f)).toBe(want as Address);
    const terms = await readListingTerms(client, d, {}, { blockNumber: block });
    expect(cast(f, "seedWei()(uint256)")).toEqual([terms.seedWei]);
    expect(terms.live).toBe(true);
    expect(sigOf(marketFactoryAbi, "seedWei")).toBe("seedWei()(uint256)");
  }, LIVE_MS);
});
