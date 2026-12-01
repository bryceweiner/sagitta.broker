// contracts/script/staging/StagingConfig.sol (staging's constants on Elysium's testnet) must copy packages/config, the
// only source of addresses: every `// elysium-testnet: <key path>` address equals its elysium-testnet.ts value, the
// chain id is the testnet's, and the testnet's WHYPE is never mainnet's.
import { expect, test } from "bun:test";
import * as ely from "./elysium";
import * as testnet from "./elysium-testnet";

const root = `${import.meta.dir}/../../..`;
const sol = await Bun.file(`${root}/contracts/script/staging/StagingConfig.sol`).text();

function lookup(path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], testnet);
}

test("each elysium-testnet-tagged address constant equals its elysium-testnet.ts value", () => {
  const rows = [...sol.matchAll(/address internal constant (\w+) = (0x[0-9a-fA-F]{40}); \/\/ elysium-testnet: (.+)$/gm)];
  expect(rows.length).toBe([...sol.matchAll(/address internal constant (\w+)/g)].length);
  expect(rows.length).toBe(1);
  for (const m of rows) expect(lookup(m[3]!.trim()), `${m[1]} (${m[3]})`).toBe(m[2]);
  expect(sol).not.toMatch(/\/\/ (rh|elysium): /);
});

test("the chain is Elysium's testnet, and its WHYPE is not mainnet's", () => {
  const id = sol.match(/uint256 internal constant TESTNET_CHAIN_ID = ([0-9_]+);/)![1]!;
  expect(Number(id.replace(/_/g, ""))).toBe(testnet.ELYSIUM_TESTNET.id);
  const weth = sol.match(/address internal constant WETH = (0x[0-9a-fA-F]{40});/)![1]!;
  expect(weth).toBe(testnet.ELYSIUM_TESTNET_CONTRACTS.whype);
  expect(weth.toLowerCase()).not.toBe(ely.ELYSIUM_TOKENS.whype.toLowerCase());
});

test("Deploy.s.sol refuses the testnet by the same chain id", async () => {
  const deploy = await Bun.file(`${root}/contracts/script/Deploy.s.sol`).text();
  const id = deploy.match(/uint256 internal constant TESTNET_CHAIN_ID = ([0-9_]+);/)![1]!;
  expect(Number(id.replace(/_/g, ""))).toBe(testnet.ELYSIUM_TESTNET.id);
});
