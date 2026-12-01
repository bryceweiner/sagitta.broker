// lib/build.ts: whether contracts/out is the build of the deployed code, on fakes (no contracts/out, no chain).
import { describe, expect, test } from "bun:test";
import { getAddress, type Address, type Hex } from "viem";
import { BUILD_MISMATCH, buildMismatch, buildProbes, parseSourceHashes, runtimeDiff, sourceDiff, type BuildIo, type RuntimeArtifact, type SourceHashes } from "./lib/build";

const BV = getAddress("0x00000000000000000000000000000000000000b1");
const ROOTS = getAddress("0x00000000000000000000000000000000000000b2");
const word = (b: string) => b.repeat(32);
// a runtime with two immutables (32 bytes at 4 and at 40), zero in the build as solc leaves them, and a metadata tail
const BUILT = `0x60806040${word("00")}5b6000${word("00")}a2646970667358221220${"ab".repeat(34)}0033` as Hex;
const ARTIFACT: RuntimeArtifact = { deployedBytecode: { object: BUILT, immutableReferences: { "11": [{ start: 4, length: 32 }], "12": [{ start: 39, length: 32 }] } } };
/** The deployed code: the build with its immutables written. */
const DEPLOYED = `0x60806040${word("11")}5b6000${word("22")}a2646970667358221220${"ab".repeat(34)}0033` as Hex;
/** One byte of `code` changed at `i`. */
const flip = (code: Hex, i: number): Hex => {
  const at = 2 + 2 * i;
  const b = Number.parseInt(code.slice(at, at + 2), 16) ^ 0x01;
  return `${code.slice(0, at)}${b.toString(16).padStart(2, "0")}${code.slice(at + 2)}` as Hex;
};

describe("runtimeDiff: the deployed runtime against the artifact, immutables masked", () => {
  test("the same code passes, whatever its immutables hold", () => {
    expect(runtimeDiff(BUILT, ARTIFACT)).toBeNull();
    expect(runtimeDiff(DEPLOYED, ARTIFACT)).toBeNull();
    expect(runtimeDiff(flip(DEPLOYED, 4), ARTIFACT)).toBeNull();
    expect(runtimeDiff(flip(DEPLOYED, 70), ARTIFACT)).toBeNull();
  });

  test("a one-byte difference outside the immutables refuses, in the code or in its metadata hash", () => {
    expect(runtimeDiff(flip(DEPLOYED, 0), ARTIFACT)).toBe("byte 0 differs");
    expect(runtimeDiff(flip(DEPLOYED, 36), ARTIFACT)).toBe("byte 36 differs");
    expect(runtimeDiff(flip(DEPLOYED, 71), ARTIFACT)).toBe("byte 71 differs");
    const last = (DEPLOYED.length - 2) / 2 - 3;
    expect(runtimeDiff(flip(DEPLOYED, last), ARTIFACT)).toBe(`byte ${last} differs`);
    // with no immutables declared, a written immutable is a difference too
    expect(runtimeDiff(DEPLOYED, { deployedBytecode: { object: BUILT } })).toBe("byte 4 differs");
  });

  test("another length, or an immutable outside the code, refuses", () => {
    expect(runtimeDiff(`${DEPLOYED}00` as Hex, ARTIFACT)).toMatch(/^\d+ bytes deployed, \d+ built$/);
    expect(runtimeDiff(DEPLOYED, { deployedBytecode: { object: BUILT, immutableReferences: { "1": [{ start: 200, length: 32 }] } } })).toMatch(/outside the built code/);
  });
});

/** The switch-on modules' solc metadata sources (VF2-2): each module's own file and a shared import. */
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const SOURCES: SourceHashes = {
  V4BurnPrice: { "src/v4/V4BurnPrice.sol": H(1), "src/interfaces/IV4.sol": H(3) },
  V4Burner: { "src/v4/V4Burner.sol": H(2), "src/interfaces/IV4.sol": H(3), "src/core/lib/PonsV2.sol": H(4) },
};
const withSources = (files: Readonly<Record<string, Hex>>): RuntimeArtifact => ({
  ...ARTIFACT,
  metadata: { sources: Object.fromEntries(Object.entries(files).map(([p, h]) => [p, { keccak256: h, urls: [] } as { keccak256: string }])) },
});

describe("sourceDiff and parseSourceHashes: the switch-on modules' sources against core.json's record (VF2-2)", () => {
  test("the same paths and hashes pass; a changed import, a missing or an extra source refuses, naming it", () => {
    expect(sourceDiff(SOURCES.V4Burner!, withSources(SOURCES.V4Burner!))).toBeNull();
    expect(sourceDiff(SOURCES.V4Burner!, withSources({ ...SOURCES.V4Burner!, "src/core/lib/PonsV2.sol": H(5) }))).toBe(
      `src/core/lib/PonsV2.sol has keccak256 ${H(5)}, the deploy recorded ${H(4)}`,
    );
    const { ["src/core/lib/PonsV2.sol"]: _, ...fewer } = SOURCES.V4Burner!;
    expect(sourceDiff(SOURCES.V4Burner!, withSources(fewer))).toBe("src/core/lib/PonsV2.sol is not among its sources");
    expect(sourceDiff(SOURCES.V4Burner!, withSources({ ...SOURCES.V4Burner!, "src/x.sol": H(6) }))).toBe("src/x.sol is a source the deploy did not record");
    expect(sourceDiff(SOURCES.V4Burner!, ARTIFACT)).toBe("the artifact has no metadata sources");
  });

  test("core.json's record parses only with both modules, each with 32-byte hashes", () => {
    expect(parseSourceHashes(SOURCES)).toEqual(SOURCES);
    expect(() => parseSourceHashes({ V4Burner: SOURCES.V4Burner })).toThrow(/switchOnSources.V4BurnPrice names no sources/);
    expect(() => parseSourceHashes({ ...SOURCES, V4Burner: {} })).toThrow(/switchOnSources.V4Burner names no sources/);
    expect(() => parseSourceHashes({ ...SOURCES, V4Burner: { "src/v4/V4Burner.sol": "0x12" } })).toThrow(/not a 32-byte hash/);
    expect(() => parseSourceHashes([])).toThrow(/not an object/);
  });
});

describe("buildMismatch: core.json's BurnVault and V4StateRoots against contracts/out", () => {
  const io = (o: { code?: Partial<Record<Address, Hex>>; missing?: string[]; built?: Partial<Record<string, Readonly<Record<string, Hex>>>> } = {}): BuildIo => ({
    code: async (a) => o.code?.[a] ?? DEPLOYED,
    artifact: async (c) => (o.missing?.includes(c) ? null : withSources(o.built?.[c] ?? SOURCES[c] ?? {})),
  });
  const probes = buildProbes({ burnVault: BV, stateRoots: ROOTS });

  test("the probes: the BurnVault and, with version 2, V4StateRoots", () => {
    expect(probes).toEqual([
      { name: "BurnVault", address: BV, contract: "BurnVault" },
      { name: "V4StateRoots", address: ROOTS, contract: "V4StateRoots" },
    ]);
    expect(buildProbes({ burnVault: BV })).toHaveLength(1);
  });

  test("a match passes, immutables aside", async () => {
    expect(await buildMismatch(probes, io(), SOURCES)).toBeNull();
    expect(await buildMismatch(probes, io({ code: { [ROOTS]: flip(DEPLOYED, 50) } }), SOURCES)).toBeNull();
  });

  test("VF2-2: out/ built from other sources of a switch-on module, or of anything it imports, refuses though the core matches", async () => {
    const stale = await buildMismatch(probes, io({ built: { V4Burner: { ...SOURCES.V4Burner!, "src/core/lib/PonsV2.sol": H(9) } } }), SOURCES);
    expect(stale).toBe(`${BUILD_MISMATCH} (V4Burner: src/core/lib/PonsV2.sol has keccak256 ${H(9)}, the deploy recorded ${H(4)})`);
    expect(await buildMismatch(probes, io({ built: { V4BurnPrice: { "src/v4/V4BurnPrice.sol": H(7), "src/interfaces/IV4.sol": H(3) } } }), SOURCES)).toMatch(/V4BurnPrice: src\/v4\/V4BurnPrice.sol has keccak256/);
    expect(await buildMismatch(probes, io({ missing: ["V4Burner"] }), SOURCES)).toBe(`${BUILD_MISMATCH} (contracts/out/V4Burner.sol/V4Burner.json is missing)`);
    // a core.json without the record cannot vouch for the modules
    expect(await buildMismatch(probes, io(), undefined)).toBe(`${BUILD_MISMATCH} (core.json records no switchOnSources: the switch-on modules' sources cannot be checked)`);
  });

  test("refused, naming the module: a byte outside the immutables, a missing artifact, no code, nothing to compare", async () => {
    const stale = await buildMismatch(probes, io({ code: { [ROOTS]: flip(DEPLOYED, 37) } }), SOURCES);
    expect(stale).toBe(`${BUILD_MISMATCH} (the V4StateRoots at ${ROOTS}: byte 37 differs)`);
    expect(stale).toStartWith("contracts/out does not match the deployed code: check out the deployed commit and run forge build");
    expect(await buildMismatch(probes, io({ missing: ["BurnVault"] }), SOURCES)).toBe(`${BUILD_MISMATCH} (contracts/out/BurnVault.sol/BurnVault.json is missing)`);
    expect(await buildMismatch(probes, io({ code: { [BV]: "0x" } }), SOURCES)).toMatch(/BurnVault 0x0+B1 core.json names has no code on this chain/);
    expect(await buildMismatch([], io(), SOURCES)).toMatch(/names no BurnVault or V4StateRoots/);
  });
});
