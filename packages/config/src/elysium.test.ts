import { expect, test } from "bun:test";
import { getAddress } from "viem";
import * as ely from "./elysium";
import * as elyTestnet from "./elysium-testnet";

/** Every string in `value` that starts like a hex literal, with its path. */
function hexStrings(value: unknown, path: string, out: [string, string][] = []): [string, string][] {
  if (typeof value === "string") {
    if (/^\s*0x/i.test(value)) out.push([path, value]);
  } else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) hexStrings(v, `${path}.${k}`, out);
  return out;
}

const all = [...hexStrings(ely, "elysium"), ...hexStrings(elyTestnet, "elysium-testnet")];

test("every 0x string is an EIP-55 checksummed 20-byte address", () => {
  expect(all.length).toBeGreaterThan(15);
  for (const [path, v] of all) {
    expect(/^0x[0-9a-fA-F]{40}$/.test(v), path).toBe(true);
    expect(getAddress(v), path).toBe(v as `0x${string}`);
  }
});

test("mainnet and testnet are told apart", () => {
  expect(ely.ELYSIUM.id).toBe(99_901);
  expect(elyTestnet.ELYSIUM_TESTNET.id).toBe(99_801);
  expect(String(elyTestnet.ELYSIUM_TESTNET.publicRpc) === String(ely.ELYSIUM.publicRpc)).toBe(false);
  expect(String(elyTestnet.ELYSIUM_TESTNET_CONTRACTS.whype) === String(ely.ELYSIUM_TOKENS.whype)).toBe(false);
});

test("the size limits are the standard ones, and the fee floor is 0.5 gwei", () => {
  expect(ely.ELYSIUM.maxRuntimeBytes).toBe(24_576);
  expect(ely.ELYSIUM.maxInitcodeBytes === 2 * ely.ELYSIUM.maxRuntimeBytes).toBe(true);
  expect(ely.ELYSIUM.minBaseFeeWei).toBe(500_000_000n);
});

test("the testnet markers: its chain id, its endpoints, its WHYPE and the staging record's contracts, never mainnet's", () => {
  const m = elyTestnet.elysiumTestnetMarkers(null);
  expect(m).toEqual(expect.arrayContaining(["99801", "0x185d9", "testnet-rpc.elysium.kinetiq.xyz", "elysium.kinetiq.xyz/testnet-explorer", elyTestnet.ELYSIUM_TESTNET_CONTRACTS.whype.toLowerCase()]));
  // nothing mainnet shares: its chain id, its endpoint, its WHYPE, Multicall3 and CreateX
  for (const shared of [String(ely.ELYSIUM.id), new URL(ely.ELYSIUM.publicRpc).host, ely.ELYSIUM_TOKENS.whype.toLowerCase(), ely.ELYSIUM_INFRA.multicall3.toLowerCase(), ely.ELYSIUM_INFRA.createX.toLowerCase()]) expect(m).not.toContain(shared);
  // a deployed staging record adds its own contracts
  const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
  // the record in shared decision 2's shape (ElysiumDeployment)
  const core = {
    timelock: a(1),
    burnVault: a(2),
    signerSet: a(3),
    registry: a(4),
    marketImpl: a(5),
    marketFacets: [a(20), a(21), a(22), a(23)] as const,
    factory: a(6),
    sideImpl: a(7),
    v4StateRoots: a(24),
    v4Factory: a(30),
    hypeUsd: a(25),
  };
  const feed = { symbol: "TSLA", source: `0x${"11".repeat(32)}` as const, feed: a(8), decimals: 18, description: "TSLAx / USD", feedClass: "Equity24x5" as const };
  const burn = { token: a(26), poolId: `0x${"22".repeat(32)}` as const, oracle: a(27), priceSource: a(28), burner: a(29), skimBps: 100, maxSpend: "50000000000000000" };
  const governance = { safe: a(11), guardian: a(12), sentinel: a(13), signers: [a(14)], threshold: 1 };
  const d = { chainId: 99_801, status: "deployed" as const, startBlock: 1, timelockDelay: 259_200, weth: a(10), core, feeds: [feed], burn, governance };
  const withRecord = elyTestnet.elysiumTestnetMarkers(d);
  // the core (its facets, V4StateRoots, the V4MarketFactory and HYPE/USD among it), WHYPE, the Safe, the feed and the
  // burn's contracts
  expect(withRecord).toEqual(expect.arrayContaining([a(1), a(3), a(4), a(5), a(8), a(10), a(11), a(20), a(23), a(24), a(25), a(26), a(27), a(28), a(29), a(30)]));
  // the accounts stay out: a mainnet page may show them
  for (const account of [a(12), a(13), a(14)]) expect(withRecord).not.toContain(account);
  // a deploy without Montra's PoolManager records no V4StateRoots and no V4MarketFactory
  const bare = elyTestnet.elysiumTestnetMarkers({ ...d, core: { ...core, v4StateRoots: null, v4Factory: null }, burn: null });
  expect(bare).not.toContain(a(30));
});

test("the browser endpoints: Kinetiq's first, then the owner's second once set; a second must be its own https host", () => {
  expect(ely.ELYSIUM_BROWSER_RPCS[0]).toBe(ely.ELYSIUM.publicRpc);
  // the owner's second endpoint for browsers (the checklist's Elysium item 11, never the boxes' own key): none until it is
  // supplied
  const backup = ely.ELYSIUM_BROWSER_RPC_BACKUP as string | null;
  expect(ely.ELYSIUM_BROWSER_RPCS).toEqual(backup ? [ely.ELYSIUM.publicRpc, backup] : [ely.ELYSIUM.publicRpc]);
  if (backup) expect(ely.browserRpcProblem(backup)).toBeNull();
  expect(ely.browserRpcProblem("https://elysium.example-provider.io/v1/browser-key")).toBeNull();
  for (const [bad, why] of [
    ["http://elysium.example-provider.io/v1/k", "is not https"],
    ["https://user:secret@elysium.example-provider.io/", "carries credentials in its authority"],
    [ely.ELYSIUM.publicRpc, "is Kinetiq's own endpoint"],
    ["not a url", "is not a URL"],
  ] as const) expect(ely.browserRpcProblem(bad)).toBe(why);
  // the testnet's endpoint is never a mainnet browser endpoint
  expect(ely.ELYSIUM_BROWSER_RPCS).not.toContain(elyTestnet.ELYSIUM_TESTNET.publicRpc);
});
