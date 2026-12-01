// contracts/script/LaunchConfig.sol (the deploy script's Elysium configuration) must copy packages/config, the only
// source of addresses: every `// elysium: <key path>` constant equals its elysium.ts value, the only zero constants are
// the two factories Elysium lacks (so no pool market lists), the HYPE/USD display feed is elysium.ts's, the launch list's
// cap and the per-transaction gas cap are elysium.ts's ELYSIUM_LAUNCH, the mainnet chain id is Elysium's, and the
// BurnVault's grid fee follows the proof-fee rule at Elysium's base-fee floor. The launch feeds are not kept there: the
// deploy reads them from a JSON list written from the config lists.
import { expect, test } from "bun:test";
import * as ely from "./elysium";

const root = `${import.meta.dir}/../../..`;
const sol = await Bun.file(`${root}/contracts/script/LaunchConfig.sol`).text();

function lookup(path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], ely);
}

test("each elysium-tagged constant equals its elysium.ts value, and only the absent factories are zero", () => {
  const rows = [...sol.matchAll(/address internal constant (\w+) = (0x[0-9a-fA-F]{40}); \/\/ elysium: (.+)$/gm)];
  const zero = [...sol.matchAll(/address internal constant (\w+) = address\(0\);/g)].map((m) => m[1]!);
  expect(rows.length + zero.length).toBe([...sol.matchAll(/address internal constant (\w+)/g)].length);
  expect(rows.length).toBe(5);
  for (const m of rows) expect(lookup(m[3]!.trim()), `${m[1]} (${m[3]})`).toBe(m[2]);
  expect(zero.sort()).toEqual(["STOCK_FACTORY", "V3_FACTORY"]);
  expect(sol).not.toMatch(/\/\/ rh: /);
});

test("the HYPE/USD display feed's source, decimals and description are elysium.ts's", () => {
  const label = sol.match(/bytes32 internal constant HYPE_USD_SOURCE = keccak256\("([^"]+)"\);/)?.[1];
  expect(label).toBe(ely.ELYSIUM_HYPE_USD.sourceLabel);
  expect(sol).toMatch(new RegExp(`uint8 internal constant HYPE_USD_DECIMALS = ${ely.ELYSIUM_HYPE_USD.decimals};`));
  const description = sol.match(/string internal constant HYPE_USD_DESCRIPTION = "([^"]+)";/)?.[1];
  expect(description).toBe(ely.ELYSIUM_HYPE_USD.description);
});

test("the launch list's cap and Elysium's gas cap on one transaction are elysium.ts's", () => {
  const constant = (name: string) => Number(sol.match(new RegExp(`uint256 internal constant ${name} = ([0-9_]+);`))![1]!.replace(/_/g, ""));
  expect(constant("MAX_LAUNCH_FEEDS")).toBe(ely.ELYSIUM_LAUNCH.maxFeeds);
  expect(constant("MAX_TX_GAS")).toBe(ely.ELYSIUM_LAUNCH.maxTxGas);
});

test("the house pool's key is a Montra launch's: the dynamic-fee flag and tick spacing 200 on Montra's hook", () => {
  expect(Number(sol.match(/uint24 internal constant MONTRA_FEE = (0x[0-9a-fA-F]+);/)![1])).toBe(ely.MONTRA_LAUNCH.dynamicFee);
  expect(Number(sol.match(/int24 internal constant MONTRA_TICK_SPACING = (\d+);/)![1])).toBe(ely.MONTRA_LAUNCH.tickSpacing);
  expect(sol).toMatch(new RegExp(`address internal constant MONTRA_HOOK = ${ely.MONTRA.hook}; // elysium: MONTRA.hook`));
});

test("the launch setup's maxSpend is 0.05 HYPE (docs/params-elysium.md), under the vault's 10 HYPE ceiling", () => {
  expect(sol).toMatch(/uint256 internal constant MAX_SPEND = 0\.05 ether;/);
  expect(sol).toMatch(/uint256 internal constant MAX_SPEND_CEILING = 10 ether;/);
});

test("the launch maxSpend is at most 0.12% of the seed depth a Montra launch opens with, so a whole burn fits the cap", () => {
  // read on chain 2026-11-28: every launch sampled opens at tick 169,800, the seed's upper end, with seedLiquidity
  // 205,600,513,195,795,932,137,885 at sqrtPriceX96 385,350,023,123,796,245,667,272,766,987,274 (its Initialize event):
  // L·2^96/sqrtP ≈ 42.27 HYPE. Burning 0.1 HYPE on such a pool is refused whole at the 15 bp cap, 0.05 HYPE moves sqrtP
  // 11.5 bp (about 23 bp of price, the price being sqrtP squared).
  const depth = (205_600_513_195_795_932_137_885n << 96n) / 385_350_023_123_796_245_667_272_766_987_274n;
  expect(depth / 10n ** 16n).toBe(4_227n);
  const maxSpend = BigInt(Math.round(Number(sol.match(/uint256 internal constant MAX_SPEND = ([0-9.]+) ether;/)![1]) * 1e6)) * 10n ** 12n;
  expect(maxSpend * 10_000n).toBeLessThanOrEqual(depth * 12n);
});

test("the mainnet chain id is Elysium's", () => {
  const id = sol.match(/uint256 internal constant MAINNET_CHAIN_ID = ([0-9_]+);/)![1]!;
  expect(Number(id.replace(/_/g, ""))).toBe(ely.ELYSIUM.id);
});

test("the grid fee is the proof-fee rule at Elysium's floor, and no feed table is kept in LaunchConfig", async () => {
  // 1.05 x the 0.5 gwei floor x the measured solitary grid post (postWithRoot as its own transaction), rounded up to a
  // whole 1e13
  const v4 = JSON.parse(await Bun.file(`${root}/contracts/snapshots/V4.json`).text()) as Record<string, string>;
  const gas = Number(v4.postWithRoot_solitary_tx);
  expect(gas).toBeGreaterThan(300_000);
  const rule = Math.ceil((1.05 * Number(ely.ELYSIUM.minBaseFeeWei) * gas) / 1e13) * 1e13;
  expect(rule).toBe(2.4e14);
  expect(sol).toMatch(/uint256 internal constant GRID_FEE = 2\.4e14;/);
  expect(/function feeds\(|FEED_COUNT|blockedCoins|function quotes\(/.test(sol)).toBe(false);
});

test("the proof fee is the same rule (docs/params-elysium.md, \"Memecoins\"), and the Registry's default and floor", async () => {
  // a V4 commit's proof fee pays one solitary post, as a grid reading does: 2.4e14 wei of HYPE
  expect(sol).toMatch(/uint256 internal constant PROOF_FEE = 2\.4e14;/);
  const registry = await Bun.file(`${root}/contracts/src/core/Registry.sol`).text();
  expect(registry).toMatch(/uint64 internal constant DEFAULT_PROOF_FEE = 2\.4e14;/);
  expect(registry).toMatch(/uint256 internal constant PROOF_FEE_LO = 2\.4e14;/);
  expect(registry).toMatch(/uint256 internal constant PROOF_FEE_HI = 1e16;/);
});
