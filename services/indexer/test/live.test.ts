// Opt-in: index the testnet staging deployment from its Registry's deploy block with the Sagitta handlers, then check
// the folded tables against the chain through the SDK's views, for the two smoke markets. Skipped unless
// STAGING_CHECK_RPC names an RPC endpoint for chain 46630 (the public one works). Reads only: eth_blockNumber,
// eth_getLogs, headers and eth_call at the latest block (the public testnet endpoint keeps no historical state). About
// 1,000 chunks of 100 blocks: about 15 minutes on the public endpoint (2026-11-06: 876 s, 51 checks, all equal).
//
//   STAGING_CHECK_RPC=https://rpc.testnet.chain.robinhood.com bun test services/indexer/test/live.test.ts

import { describe, expect, test } from "bun:test";
import { STAGING_CHAIN_ID, STAGING_DEPLOYMENT, stagingStartBlock } from "@sagitta/config/deployments/46630";
import { TESTNET_CONTRACTS } from "@sagitta/config/testnet";
import { readMarket, readTickets, readAccount, type SagittaDeployment } from "@sagitta/sdk";
import { createPublicClient, defineChain, http, type Address } from "viem";
import { openDb } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import { httpUpstream } from "../src/rpc";
import { SagittaPlugin } from "../src/sagitta/plugin";
import { sagittaMarket, sagittaPositions, sagittaTickets, tokenHolders } from "../src/sagitta/reads";

const RPC = process.env.STAGING_CHECK_RPC;
const LIVE_MS = 45 * 60_000;
const smoke = (RPC ? await Bun.file(`${import.meta.dir}/../../../contracts/deployments/46630/smoke.json`).json() : {}) as { poolMarket: Address; feedMarket: Address };

describe.skipIf(!RPC || !STAGING_DEPLOYMENT)("live: the Sagitta fold against the testnet staging deployment", () => {
  test(
    "market_state, tickets and holdings match the chain for both smoke markets",
    async () => {
      const d: SagittaDeployment = { ...STAGING_DEPLOYMENT!, multicall3: TESTNET_CONTRACTS.multicall3 };
      const u = httpUpstream({ name: "staging", url: RPC!, minIntervalMs: 120, maxLogRange: 1_000 });
      const db = openDb();
      const indexer = new Indexer({ db, upstreams: [u], log: silentLogger, confirmations: 0, tickBudgetMs: 120_000, maxChunksPerTick: 5_000 });
      const startBlock = stagingStartBlock(d.core.registry);
      if (startBlock === null) throw new Error(`STAGING_START is not for the record's Registry ${d.core.registry}`);
      indexer.use(new SagittaPlugin({ registry: d.core.registry, burnVault: d.core.burnVault, startBlock, chainId: STAGING_CHAIN_ID }));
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
      const markets = [smoke.poolMarket, smoke.feedMarket].map((m) => m.toLowerCase() as Address);

      // Index, read the views, and accept the pair only when no market log landed between the fold and the read.
      let views: Awaited<ReturnType<typeof readMarket>>[] = [];
      for (let attempt = 0; ; attempt++) {
        await indexer.syncToHead();
        await indexer.tick(); // the refresh reads the markets' params, for NAV
        const folded = Math.min(...markets.map((m) => indexer.cursor(`sagitta-market:${m}`)!));
        views = await Promise.all(markets.map((m) => readMarket(client, m, { registry: d.core.registry }, d)));
        const head = Number(await client.getBlockNumber());
        const from = Math.max(folded + 1, head - 999);
        const moved = head > folded ? ((await u.request("eth_getLogs", [{ address: markets, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${head.toString(16)}` }])) as unknown[]) : [];
        if (moved.length === 0) break;
        if (attempt >= 3) throw new Error("the smoke markets kept moving between the fold and the read");
      }

      for (const [i, m] of markets.entries()) {
        const v = views[i]!;
        const f = sagittaMarket(db, m);
        expect(f, m).not.toBeNull();
        const s = f!.state!;
        expect(f!.kind as number, m).toBe(v.kind); // the views type V4 markets as 2 (V4-21); the smoke markets are Pool and Feed
        expect(f!.tokens, m).toEqual([v.token0[0].toLowerCase(), v.token0[1].toLowerCase()] as never);
        expect(s.status, m).toBe(v.status);
        expect(s.pot, m).toEqual([...v.pot]);
        expect(s.supply, m).toEqual([...v.supply]);
        expect(s.escrowShares, m).toEqual([...v.escrowShares]);
        expect(s.escrow, m).toBe(v.escrow);
        expect(s.totalOwed, m).toBe(v.totalOwed);
        expect(s.accruedBurn, m).toBe(v.accruedBurn);
        expect(BigInt(s.head), m).toBe(v.head);
        expect(BigInt(s.tail), m).toBe(v.tail);
        expect(s.lastTickWad, m).toBe(v.lastTickWad);
        expect(s.lastTime, m).toBe(v.lastTime);
        expect(s.lastObs, m).toBe(v.lastObs);
        expect(s.retireTime, m).toBe(v.retireTime);
        expect(s.epoch, m).toEqual([...v.epoch]);
        // a Feed market's cursor is unknown to the fold only before its first round (Seeded does not carry it)
        if (f!.kind === 1 && s.readings > 0) expect(s.cursor, m).not.toBeNull();
        if (f!.kind === 1 && s.cursor !== null) expect(s.cursor, m).toBe(v.cursor);
        // V4: the loss run (lastLossAt, and its start in cursor) as Market._lossRun leaves it
        if (f!.kind === 2) {
          expect(s.lastLossAt, m).toBe(v.lastLossAt);
          expect(s.cursor, m).toBe(v.cursor);
        }
        expect(s.navE36, m).toEqual([...v.navE36]);
        expect(s.live, m).toEqual([...v.live]);

        // the pending tickets, id for id
        const pending = await readTickets(client, m, {}, {}, d);
        const ours = sagittaTickets(db, { market: m, status: "pending", limit: 500 }).reverse();
        expect(ours.map((t) => [t.id, t.kind, t.side, t.amount]), m).toEqual(pending.map((t) => [t.id, t.kind, t.side, t.amount]));

        // each holder's balance against balanceOf, and its positions: balance plus its pending redeems
        for (const side of [0, 1] as const) {
          for (const h of tokenHolders(db, f!.tokens[side], 6).filter((x) => x.account !== m)) {
            const a = await readAccount(client, m, h.account, {}, d);
            expect(h.amount, `${m} ${side} ${h.account}`).toBe(a.sides[side].shares);
            const held = sagittaPositions(db, { account: h.account, market: m }).find((p) => p.side === side && p.epoch === 0)?.shares ?? 0n;
            const inCustody = ours.filter((t) => t.kind === 1 && t.side === side && t.owner === h.account).reduce((x, t) => x + t.amount, 0n);
            expect(held, `${m} ${side} ${h.account} position`).toBe(h.amount + inCustody);
          }
        }
      }
      const status = indexer.status();
      expect(status.quarantined).toEqual([]);
      expect(status.lastFoldError).toBeNull();
    },
    LIVE_MS,
  );
});
