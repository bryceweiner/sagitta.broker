// The Elysium fork tests' Solidity table (contracts/test/utils/ElysiumAddresses.sol) must copy packages/config, the only
// source of addresses. Each constant carries a tag: `elysium: <key path>` (checked against elysium.ts) or
// `probe: <description>` (a contract the fork tests identify on chain themselves).
import { expect, test } from "bun:test";
import { getAddress } from "viem";
import * as ely from "./elysium";

const root = `${import.meta.dir}/../../..`;
const sol = await Bun.file(`${root}/contracts/test/utils/ElysiumAddresses.sol`).text();

const rows = [...sol.matchAll(/^\s*(address|uint256|string) internal constant (\w+) = ([^;]+); \/\/ (elysium|probe): (.+)$/gm)].map((m) => ({
  type: m[1]!,
  name: m[2]!,
  value: m[3]!.trim(),
  tag: m[4]!,
  ref: m[5]!.trim(),
}));

function lookup(path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], ely);
}

/** A constant's value as elysium.ts writes it: the address text, the string, or the number. */
function valueOf(r: (typeof rows)[number]): unknown {
  if (r.type === "string") return JSON.parse(r.value);
  if (r.type === "uint256") return Number(r.value.replaceAll("_", ""));
  return r.value;
}

test("ElysiumAddresses.sol tags every constant", () => {
  const constants = [...sol.matchAll(/^\s*(?:address|uint256|string) internal constant (\w+)/gm)].length;
  expect(rows.length).toBeGreaterThanOrEqual(7);
  expect(rows.length).toBe(constants);
});

test("each elysium-tagged constant equals its elysium.ts value", () => {
  for (const r of rows.filter((r) => r.tag === "elysium")) {
    expect(lookup(r.ref), `${r.name} (${r.ref})`).toBe(valueOf(r));
  }
});

test("each probe-tagged constant is a checksummed address", () => {
  for (const r of rows.filter((r) => r.tag === "probe")) {
    expect(r.type, r.name).toBe("address");
    expect(getAddress(r.value), r.name).toBe(r.value as `0x${string}`);
  }
});
