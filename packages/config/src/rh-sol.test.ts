// The fork tests' Solidity address table (contracts/test/utils/RhAddresses.sol) must copy packages/config, the only
// source of addresses. Each constant carries a tag: `rh: <key path>` (checked against rh.ts), `core.md: <name>`
// (checked against docs/design/core.md, for launch feeds rh.ts does not list yet) or `probe: <description>` (a
// contract the fork test identifies on chain itself).
import { expect, test } from "bun:test";
import * as rh from "./rh";

const root = `${import.meta.dir}/../../..`;
const sol = await Bun.file(`${root}/contracts/test/utils/RhAddresses.sol`).text();
// docs/design is export-ignored (.gitattributes): the public repository's tree (git archive's) has no core.md, so its
// check is skipped there. This repository's checkout, which CLAUDE.md marks (the public tree leaves it out too), must
// have it: there a missing core.md still fails.
const here = await Bun.file(`${root}/CLAUDE.md`).exists();
const coreFile = Bun.file(`${root}/docs/design/core.md`);
const core = here || (await coreFile.exists()) ? await coreFile.text() : null;

const rows = [...sol.matchAll(/address internal constant (\w+) = (0x[0-9a-fA-F]{40}); \/\/ (rh|core\.md|probe): (.+)$/gm)].map(
  (m) => ({ name: m[1]!, address: m[2]!, tag: m[3]!, ref: m[4]!.trim() }),
);

function lookup(path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], rh);
}

test("RhAddresses.sol tags every constant", () => {
  const constants = [...sol.matchAll(/address internal constant (\w+)/g)].length;
  expect(rows.length).toBeGreaterThanOrEqual(5);
  expect(rows.length).toBe(constants);
});

test("each rh-tagged constant equals its rh.ts value", () => {
  for (const r of rows.filter((r) => r.tag === "rh")) {
    expect(lookup(r.ref), `${r.name} (${r.ref})`).toBe(r.address);
  }
});

test.skipIf(core === null)("each core.md-tagged constant appears in core.md under its name", () => {
  for (const r of rows.filter((r) => r.tag === "core.md")) {
    expect(core!.includes(`${r.ref} ${r.address}`), `${r.name}: "${r.ref} ${r.address}" in core.md`).toBe(true);
  }
});
