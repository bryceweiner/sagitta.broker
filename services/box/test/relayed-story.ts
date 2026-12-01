// The indexer's story chain on Elysium's terms, shared by the box's relayed-feed tests: its feed market's source is a
// RelayedFeed the SignerSet deployed for xStocks' TSLAx, with two rounds posted on it, so the API makes that market a
// `stock` row (sagitta-relayed.test.ts) and the share cards draw it as a stock token (og.test.ts).

import { sourceOfAccount } from "@sagitta/config/feed-identity";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { Indexer, openDb, SagittaPlugin, silentLogger, type Database } from "@sagitta/indexer";
import { relayedFeedAbi, signerSetAbi } from "@sagitta/sdk";
import type { Abi, Address } from "viem";
import type { ApiDeployment } from "../src/sagitta/context";
import { FakeChain, FakeUpstream } from "../../indexer/test/fake-chain";
import { A, logOf, story, storyContracts } from "../../indexer/test/sagitta-story";

export const SET = "0x00000000000000000000000000000000005e7005" as Address;
export const KEEPER = "0x000000000000000000000000000000000000beef" as Address;
export const TSLAX = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!;
/** The story chain starts at 1,793,000,000 with one block a second: block b's time is that plus b − 1,000. */
export const TS = (b: number) => 1_793_000_000 + (b - 1_000);
export const ROUNDS = [
  { n: 1, block: 1_039, answer: 400_000_000_000_000_000_000n, observedAt: TS(1_039) - 3, ref: 470_000_001n, flags: 0 },
  { n: 2, block: 1_043, answer: 412_500_000_000_000_000_000n, observedAt: TS(1_043) - 2, ref: 470_000_090n, flags: 2 },
];

/** The indexer's story chain, with the feed market's source deployed by the SignerSet as TSLAx's feed and two rounds on it. */
export async function relayedDb(): Promise<Database> {
  const chain = new FakeChain(1_000);
  const base = story(chain);
  chain.mine(1_044 - 1_000 + 60, (b) => {
    const out = base(b);
    if (b === 1_038) out.push(logOf(signerSetAbi as Abi, SET, "FeedDeployed", { feed: A.proxy, source: sourceOfAccount(TSLAX.mint), decimals: 18, description: "TSLAx / USD" }));
    for (const r of ROUNDS) {
      if (b === r.block) out.push(logOf(relayedFeedAbi as Abi, A.proxy, "Posted", { roundId: BigInt(r.n), answer: r.answer, observedAt: BigInt(r.observedAt), ref: r.ref, flags: r.flags, poster: KEEPER }));
    }
    return out;
  });
  const db = openDb();
  const ix = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts: storyContracts() })], log: silentLogger, confirmations: 5 });
  ix.use(new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper], signerSet: SET }));
  await ix.syncToHead();
  await ix.tick();
  return db;
}

/** The story's contracts as the testnet's deployment. */
export const RELAYED_DEPLOYMENT: ApiDeployment = {
  chainId: 99_801,
  weth: "0x00000000000000000000000000000000000000e1",
  core: { timelock: "0x00000000000000000000000000000000000000c1", burnVault: A.burnVault, registry: A.registry, marketImpl: A.marketImpl, factory: A.factory, sideImpl: A.sideImpl },
};
