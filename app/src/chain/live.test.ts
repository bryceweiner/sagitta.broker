// Opt-in: the app's chain reader and write path against the live Elysium testnet staging deployment, reads only.
// Skipped unless the testnet record (packages/config/src/deployments/99801.json) says deployed,
// ELYSIUM_STAGING_CHECK_RPC names an RPC endpoint for chain 99801 (Kinetiq's public one works), and
// ELYSIUM_STAGING_CHECK_MARKETS names two of its markets, comma-separated: a stock token's, then a crypto feed's (the
// staging deploy lists none itself; /new lists them). It builds and verifies transactions (eth_call only) and never
// signs or sends one. Its names carry this line's prefix (CLAUDE.md's env-name rule): the plain STAGING_CHECK_RPC is the
// Robinhood Chain live tests' endpoint for chain 46630 (packages/sdk, services/box and services/indexer), so exporting
// one name for both would point those at the wrong chain.
//
//   ELYSIUM_STAGING_CHECK_RPC=https://testnet-rpc.elysium.kinetiq.xyz ELYSIUM_STAGING_CHECK_MARKETS=0x…,0x… \
//     bun test app/src/chain/live.test.ts
import { describe, expect, test } from "bun:test";
import { ELYSIUM_TESTNET_CHAIN_ID, ELYSIUM_TESTNET_DEPLOYMENT } from "@sagitta/config/deployments/99801";
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { elysiumSagittaDeployment, isVerifiedTx, type SagittaDeployment } from "@sagitta/sdk";
import { createPublicClient, defineChain, getAddress, http, isAddress, type Address } from "viem";
import { ChainReader, type ChainClient } from "./reads";
import { prepare, simulate } from "./writes";

const RPC = process.env.ELYSIUM_STAGING_CHECK_RPC;
const LIVE_MS = 120_000;
const named = (process.env.ELYSIUM_STAGING_CHECK_MARKETS ?? "").split(",").map((s) => s.trim()).filter((s) => isAddress(s)).map((s) => getAddress(s));
const [stock, crypto] = named as [Address | undefined, Address | undefined];
const d: SagittaDeployment | null = ELYSIUM_TESTNET_DEPLOYMENT ? elysiumSagittaDeployment(ELYSIUM_TESTNET_DEPLOYMENT, ELYSIUM_INFRA.multicall3) : null;
const client = RPC
  ? (createPublicClient({
      chain: defineChain({ id: ELYSIUM_TESTNET_CHAIN_ID, name: "staging", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } }, contracts: { multicall3: { address: ELYSIUM_INFRA.multicall3 } } }),
      transport: http(RPC, { retryCount: 5, retryDelay: 500 }),
    }) as unknown as ChainClient)
  : null;
/** An address nothing on chain names: reads see an empty wallet. */
const NOBODY = getAddress("0x000000000000000000000000000000000000dEaD");

describe.skipIf(!client || !d || !stock || !crypto)("live: the app's reader and writes on the Elysium testnet's staging deployment (reads only)", () => {
  test(
    "a stock token's market and a crypto feed's: Feed markets of their classes, with listing time and work, and no pool tier",
    async () => {
      const r = new ChainReader(client!, d!);
      const got = await r.markets([stock!, crypto!]);
      const s = got.get(stock!.toLowerCase() as Address)!;
      const c = got.get(crypto!.toLowerCase() as Address)!;
      expect(s.view.kind).toBe(1);
      expect(c.view.kind).toBe(1);
      expect(s.view.feedClass).toBe(1);
      expect(c.view.feedClass).toBe(0);
      expect(s.createdAt).toBeGreaterThan(1_700_000_000);
      expect(s.poolFee).toBeNull();
      expect(c.poolFee).toBeNull();
      expect(s.view.gate?.minMint).toBeGreaterThan(0n);
      // an empty wallet holds nothing anywhere, so every market is left out of its book
      expect((await r.accounts([s.view, c.view], NOBODY)).size).toBe(0);
    },
    LIVE_MS,
  );

  test(
    "a mint builds, verifies its payees on chain and simulates as the contract would; a market as payee never gets that far",
    async () => {
      const r = new ChainReader(client!, d!);
      const views = [...(await r.markets([stock!, crypto!])).values()].map((c) => c.view);
      const gross = views[0]!.gate?.minMint ?? 10n ** 17n;
      const [mint] = await prepare({ kind: "commitMint", market: stock!, side: 0, gross, recipient: NOBODY, referrer: null, refundTo: NOBODY }, NOBODY, d, views, client!);
      expect(isVerifiedTx(mint)).toBe(true);
      // NOBODY holds no HYPE: the simulation reverts in words, it never signs anything
      await simulate(client!, NOBODY, mint!).then(
        () => undefined,
        (e: Error) => expect(e.message.length).toBeGreaterThan(0),
      );
      // a market, or the SignerSet, as recipient never gets that far
      for (const bad of [crypto!, d!.relay!.signerSet]) {
        await expect(prepare({ kind: "commitMint", market: stock!, side: 0, gross, recipient: bad, referrer: null, refundTo: NOBODY }, NOBODY, d, views, client!)).rejects.toThrow();
      }
    },
    LIVE_MS,
  );
});
