// contracts/src/core/lib/Montra.sol (V4MarketFactory's canonical rule for Montra coins) must copy packages/config, the
// only source of addresses: every `// elysium: <key path>` constant equals its elysium.ts value, and a launch's fee and
// tick spacing are elysium.ts's MONTRA_LAUNCH, as the deploy's house key (contracts/script/LaunchConfig.sol) has them.
import { expect, test } from "bun:test";
import * as ely from "./elysium";

const root = `${import.meta.dir}/../../..`;
const sol = await Bun.file(`${root}/contracts/src/core/lib/Montra.sol`).text();

const rows = [...sol.matchAll(/^\s*(address|uint256) internal constant (\w+) = ([^;]+); \/\/ elysium: (.+)$/gm)].map((m) => ({
  type: m[1]!,
  name: m[2]!,
  value: m[3]!.trim(),
  ref: m[4]!.trim(),
}));

function lookup(path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], ely);
}

test("Montra.sol tags its chain id and both addresses, and each equals its elysium.ts value", () => {
  expect(rows.map((r) => r.name).sort()).toEqual(["HOOK", "MAINNET_CHAIN_ID", "REGISTRY"]);
  // every address constant carries a tag
  expect(rows.filter((r) => r.type === "address").length).toBe([...sol.matchAll(/^\s*address internal constant (\w+)/gm)].length);
  for (const r of rows) {
    const value = r.type === "uint256" ? Number(r.value.replaceAll("_", "")) : r.value;
    expect(lookup(r.ref), `${r.name} (${r.ref})`).toBe(value);
  }
});

test("a launch's key is elysium.ts's MONTRA_LAUNCH: the dynamic-fee flag and tick spacing 200", () => {
  expect(Number(sol.match(/uint24 internal constant FEE = (0x[0-9a-fA-F]+);/)![1])).toBe(ely.MONTRA_LAUNCH.dynamicFee);
  expect(Number(sol.match(/int24 internal constant TICK_SPACING = (\d+);/)![1])).toBe(ely.MONTRA_LAUNCH.tickSpacing);
  // graduated from LaunchHook.Stage 2 on (docs/decisions.md, "Montra's stage and fees")
  expect(Number(sol.match(/uint256 internal constant GRADUATED = (\d+);/)![1])).toBe(ely.MONTRA_GRADUATED);
  expect(ely.MONTRA_GRADUATED).toBe(2);
  expect(Object.values(ely.MONTRA_STAGE)).toEqual([0, 1, 2, 3, 4]);
});
