// The committed ABIs (src/abi, written by scripts/gen-abis.ts) against the forge build. CI's contracts job runs the
// same check after it builds (`gen-abis.ts --check`); here it runs whenever contracts/out holds artifacts built from
// the current sources. With no build (CI's typescript job) it is skipped; a stale local build is skipped too, and
// fails instead when CI is set.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { keccak_256 } from "@noble/hashes/sha3";
import { toFunctionSelector } from "viem";
import { DEFAULT_ARTIFACTS, ROOT, SOURCES, drift, generate, readArtifact, signature, type AbiItem } from "../scripts/gen-abis";
import * as abis from "./abi";
import { EXTRA_ERRORS, decodeSagittaError, errorSelectors } from "./errors";

const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;

/** Why the artifacts cannot be checked, or null: none built, or built from sources that changed since. */
function staleness(): string | null {
  if (!existsSync(join(DEFAULT_ARTIFACTS, `${SOURCES[0]!.artifact}.json`))) return "no forge build in contracts/out";
  for (const s of SOURCES) {
    for (const name of [s.artifact, ...(s.impl === undefined ? [] : typeof s.impl === "string" ? [s.impl] : s.impl)]) {
      const sources = readArtifact(DEFAULT_ARTIFACTS, name).metadata?.sources ?? {};
      for (const [path, { keccak256 }] of Object.entries(sources)) {
        const file = join(ROOT, "contracts", path);
        if (path.startsWith("src/") && existsSync(file) && hex(keccak_256(readFileSync(file))) !== keccak256) return `${name} was built from an older ${path}`;
      }
    }
  }
  return null;
}

const built = existsSync(join(DEFAULT_ARTIFACTS, `${SOURCES[0]!.artifact}.json`));
const stale = staleness();
// No build at all (CI's typescript job): skip; the contracts job runs the check. A stale build: skip locally, fail in CI.
const enforce = built && (stale === null || process.env.CI !== undefined);

describe("drift", () => {
  test.skipIf(!enforce)(`the committed ABIs are what the forge build generates${stale ? ` (${stale})` : ""}`, () => {
    if (stale) throw new Error(`cannot check the ABIs: ${stale}; run forge build in contracts/`);
    const bad = drift(generate());
    expect(bad, "run `bun run --cwd packages/sdk abis` and commit src/abi").toEqual([]);
  });

  test("a changed or extra file is drift", () => {
    const files = new Map([["market.ts", "export const marketAbi = [] as const;\n"]]);
    expect(drift(files)).toContain("market.ts");
    expect(drift(new Map())).toContain("market.ts (not generated)");
  });
});

describe("the generated ABIs", () => {
  const all: readonly (readonly AbiItem[])[] = SOURCES.map((s) => (abis as unknown as Record<string, readonly AbiItem[]>)[s.constant]!);

  test("each source exports its constant, with functions, events or errors", () => {
    for (const [i, a] of all.entries()) {
      expect(a, SOURCES[i]!.constant).toBeDefined();
      expect(a.length, SOURCES[i]!.constant).toBeGreaterThan(5);
      expect(a.some((x) => x.type === "constructor"), SOURCES[i]!.constant).toBe(false);
    }
  });

  test("the Market's ABI has every call the SDK builds and every view it reads", () => {
    const names = new Set<string>(abis.marketAbi.filter((x) => x.type === "function").map((x) => x.name));
    for (const f of ["commitMint", "commitRedeem", "commitRedeemEpoch", "convert", "claim", "claimFor", "donate", "reclaim", "execute", "poke", "retire", "collectFees"]) expect(names.has(f), f).toBe(true);
    for (const f of ["config", "params", "state", "nav", "leverage", "epoch", "epochInfo", "tickets", "ticket", "matured", "owed", "accountSnapshot", "previewMint", "previewRedeem", "previewConvert", "needsWork"]) expect(names.has(f), f).toBe(true);
  });

  test("implementation-only errors ride along (Solady's Reentrancy, the ERC-20 errors)", () => {
    const errs = (a: readonly AbiItem[]) => new Set(a.filter((x) => x.type === "error").map((x) => x.name));
    expect(errs(abis.marketAbi).has("Reentrancy")).toBe(true);
    expect(errs(abis.sideTokenAbi).has("InsufficientBalance")).toBe(true);
    expect(errs(abis.marketFactoryAbi).has("SaltTaken")).toBe(true);
  });

  test("the combined events and errors hold each signature once, from every source", () => {
    for (const [list, type] of [[abis.sagittaEventsAbi, "event"], [abis.sagittaErrorsAbi, "error"]] as const) {
      const sigs = (list as readonly AbiItem[]).map(signature);
      expect(new Set(sigs).size).toBe(sigs.length);
      const want = new Set(all.flatMap((a) => a.filter((x) => x.type === type).map(signature)));
      expect(new Set(sigs)).toEqual(want);
    }
    const events = new Set<string>(abis.sagittaEventsAbi.map((e) => e.name));
    for (const e of ["Committed", "Executed", "EpochRolled", "Converted", "MarketCreated", "MarketRegistered", "Transfer", "BoughtAndBurned", "CallScheduled"]) expect(events.has(e), e).toBe(true);
  });
});

describe("revert decoding", () => {
  test("selectors are the error signatures' keccak prefixes", () => {
    const s = errorSelectors();
    // packages/copy's own test names ZeroAmount's selector
    expect(s["0x1f2a2005"]).toBe("ZeroAmount");
    for (const e of abis.sagittaErrorsAbi) expect(s[toFunctionSelector(signature(e as AbiItem).replace(/^error /, "function "))], e.name).toBe(e.name);
    expect(Object.values(s)).toContain(EXTRA_ERRORS[0].name);
  });

  test("Solady's assembly-raised errors decode, at the selectors Solady hard-codes", () => {
    // SafeTransferLib's, SafeCastLib's and LibClone's `mstore(0x00, 0x…)` constants (solady 0.1.26)
    const solady = { "0xb12d13eb": "ETHTransferFailed", "0x35278d12": "Overflow", "0x30116425": "DeploymentFailed", "0x0c4549ef": "SaltDoesNotStartWith" };
    for (const [sel, name] of Object.entries(solady)) {
      expect(errorSelectors()[sel], name).toBe(name);
      expect(decodeSagittaError(sel as `0x${string}`)).toEqual({ name, args: [] });
    }
  });

  test("decodes a Market revert with its arguments, and gives null for unknown data", () => {
    const sel = Object.entries(errorSelectors()).find(([, n]) => n === "BadRecipient")![0];
    const data = `${sel}${"0".repeat(24)}${"ab".repeat(20)}` as `0x${string}`;
    expect(decodeSagittaError(data)).toEqual({ name: "BadRecipient", args: ["0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB"] });
    expect(decodeSagittaError("0xdeadbeef")).toBeNull();
  });
});
