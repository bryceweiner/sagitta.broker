// A deployed Elysium record for the box's tests (packages/config's ElysiumDeployment, shared decision 2's shape): every
// address a short made-up one, the launch feeds the SOL Chainlink feed and two issuers' Tesla tokens under the one stem
// TSLA, through the record's own parser so a test never holds a record the box could not load.
import { parseElysiumDeployment, type ElysiumDeployment } from "@sagitta/config/deployments";
import { entryOfSource, launchSpecOf, sourceOfAccount, stockEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { getAddress } from "viem";

export const R = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

/** The record's addresses, by name, for assertions. */
export const ELY = {
  timelock: R(0xe03),
  burnVault: R(0xe04),
  signerSet: R(0xe05),
  registry: R(0xe06),
  marketImpl: R(0xe07),
  facets: [R(0xfa1), R(0xfa2), R(0xfa3), R(0xfa4)] as const,
  factory: R(0xe08),
  sideImpl: R(0xe09),
  v4StateRoots: R(0xe0a),
  v4Factory: R(0xe0c),
  hypeUsd: R(0xe0b),
  safe: R(0xe0d),
  guardian: R(0xe0e),
  sentinel: R(0xe12),
  signer: R(0xe13),
  feeds: { SOL: R(0xf01), TSLAX: R(0xf02), TSLAON: R(0xf03) },
} as const;

/** A deployed record on `chainId` (99901 or 99801); `edit` changes the raw record before it is parsed. */
export function elysiumRecord(chainId: 99_901 | 99_801 = 99_801, edit: (raw: Record<string, any>) => void = () => {}): ElysiumDeployment {
  const sol = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;
  const tslax = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!;
  const tslaon = SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAon")!;
  const row = (source: string, feed: string) => ({ ...launchSpecOf(entryOfSource(source)!), feed });
  const raw: Record<string, any> = {
    chainId,
    status: "deployed",
    startBlock: 7_000,
    timelockDelay: chainId === 99_901 ? 259_200 : 300,
    weth: R(0xe02),
    core: {
      timelock: ELY.timelock,
      burnVault: ELY.burnVault,
      registry: ELY.registry,
      signerSet: ELY.signerSet,
      marketImpl: ELY.marketImpl,
      marketFacets: [...ELY.facets],
      factory: ELY.factory,
      sideImpl: ELY.sideImpl,
      v4StateRoots: ELY.v4StateRoots,
      v4Factory: ELY.v4Factory,
      hypeUsd: ELY.hypeUsd,
    },
    feeds: [row(sourceOfAccount(sol.feed)!, ELY.feeds.SOL), row(stockEntry(tslax).source, ELY.feeds.TSLAX), row(stockEntry(tslaon).source, ELY.feeds.TSLAON)],
    burn: null,
    governance: { safe: ELY.safe, guardian: ELY.guardian, sentinel: ELY.sentinel, signers: [ELY.signer], threshold: 1 },
  };
  edit(raw);
  return parseElysiumDeployment(raw, chainId)!;
}
