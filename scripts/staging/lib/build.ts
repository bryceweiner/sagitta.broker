// Whether contracts/out is the build of the deployed code. `safe.ts batch` (and `batch-execute`) rebuild V4BurnPrice and
// V4Burner from contracts/out by a creation eth_call and compare them byte for byte, and sagitta-switch-on.ts deploys
// them from it: a build from another commit would deploy other code, or refuse a correct switch-on as "not byte for
// byte". So before either uses contracts/out, the deployed runtime code of core.json's BurnVault and V4StateRoots is
// compared with out/<Contract>.sol/<Contract>.json's deployedBytecode, every immutable masked (its value is written at
// construction: deployedBytecode.immutableReferences). The metadata hash at the code's end is compared too, so a build
// from other sources of those contracts (their imports included) fails even where the code itself is the same.
// The switch-on modules themselves are deployed only later, so that comparison cannot cover them (C3a verify-f2 VF2-2):
// the core deploy records in core.json (switchOnSources) the solc metadata source hashes of V4BurnPrice and V4Burner,
// keccak256 of every source file each was compiled from, imports included, read from their artifacts; contracts/out's
// artifacts must carry exactly those paths and hashes.
// Reads go through `BuildIo`, so the tests run it on fakes.

import { hexToBytes, isHex, type Address, type Hex } from "viem";

export const BUILD_MISMATCH = "contracts/out does not match the deployed code: check out the deployed commit and run forge build";

/** The part of a forge artifact the comparison reads: the runtime code and the solc metadata's source hashes. */
export type RuntimeArtifact = {
  readonly deployedBytecode: {
    readonly object: Hex;
    readonly immutableReferences?: Readonly<Record<string, readonly { readonly start: number; readonly length: number }[]>>;
  };
  readonly metadata?: { readonly sources?: Readonly<Record<string, { readonly keccak256?: string }>> };
};

/** The modules the switch-on deploys from contracts/out after the core (sagitta-switch-on.ts, `safe.ts batch`). */
export const SWITCH_ON_MODULES = ["V4BurnPrice", "V4Burner"] as const;

/** core.json's switchOnSources: per module, each source path (as solc names it) and its keccak256. */
export type SourceHashes = Readonly<Record<string, Readonly<Record<string, Hex>>>>;

/** core.json's switchOnSources, checked: every module, each a non-empty map of paths to 32-byte hashes. */
export function parseSourceHashes(raw: unknown): SourceHashes {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("core.json: switchOnSources is not an object");
  const out: Record<string, Record<string, Hex>> = {};
  for (const m of SWITCH_ON_MODULES) {
    const files = (raw as Record<string, unknown>)[m];
    if (!files || typeof files !== "object" || Array.isArray(files) || Object.keys(files).length === 0) throw new Error(`core.json: switchOnSources.${m} names no sources`);
    const map: Record<string, Hex> = {};
    for (const [path, h] of Object.entries(files)) {
      if (typeof h !== "string" || !isHex(h) || h.length !== 66) throw new Error(`core.json: switchOnSources.${m}["${path}"] is not a 32-byte hash`);
      map[path] = h.toLowerCase() as Hex;
    }
    out[m] = map;
  }
  return out;
}

/** Null when the artifact was compiled from exactly the recorded sources (paths and hashes), else the first difference. */
export function sourceDiff(recorded: Readonly<Record<string, Hex>>, artifact: RuntimeArtifact): string | null {
  const built = artifact.metadata?.sources;
  if (!built) return "the artifact has no metadata sources";
  for (const [path, h] of Object.entries(recorded)) {
    const b = built[path]?.keccak256;
    if (!b) return `${path} is not among its sources`;
    if (b.toLowerCase() !== h.toLowerCase()) return `${path} has keccak256 ${b.toLowerCase()}, the deploy recorded ${h.toLowerCase()}`;
  }
  for (const path of Object.keys(built)) {
    if (!(path in recorded)) return `${path} is a source the deploy did not record`;
  }
  return null;
}

/** One deployed module and the contract whose artifact built it. */
export type BuildProbe = { readonly name: string; readonly address: Address; readonly contract: string };

export interface BuildIo {
  /** The deployed runtime code (undefined or "0x" when there is none). */
  code(address: Address): Promise<Hex | undefined>;
  /** contracts/out/<contract>.sol/<contract>.json, or null when it is missing or unreadable. */
  artifact(contract: string): Promise<RuntimeArtifact | null>;
}

/** core.json's modules the check compares: the BurnVault and, with version 2, V4StateRoots. */
export function buildProbes(g: { readonly burnVault?: Address; readonly stateRoots?: Address }): BuildProbe[] {
  return [
    ...(g.burnVault ? [{ name: "BurnVault", address: g.burnVault, contract: "BurnVault" }] : []),
    ...(g.stateRoots ? [{ name: "V4StateRoots", address: g.stateRoots, contract: "V4StateRoots" }] : []),
  ];
}

/** Null when `code` is the artifact's runtime code but for its immutables, else where the two differ. */
export function runtimeDiff(code: Hex, artifact: RuntimeArtifact): string | null {
  const built = hexToBytes(artifact.deployedBytecode.object);
  const deployed = hexToBytes(code);
  if (deployed.length !== built.length) return `${deployed.length} bytes deployed, ${built.length} built`;
  const masked = new Uint8Array(built.length);
  for (const refs of Object.values(artifact.deployedBytecode.immutableReferences ?? {})) {
    for (const { start, length } of refs) {
      if (start < 0 || length < 0 || start + length > built.length) return `an immutable at ${start} (${length} bytes) lies outside the built code`;
      masked.fill(1, start, start + length);
    }
  }
  for (let i = 0; i < built.length; i++) {
    if (!masked[i] && deployed[i] !== built[i]) return `byte ${i} differs`;
  }
  return null;
}

/**
 * Each probe against contracts/out, then the switch-on modules' sources against core.json's record (`sources`): null
 * when everything matches, else the refusal, naming the first that does not. Without a record it refuses: a core.json
 * written before the record existed cannot vouch for the modules' build.
 */
export async function buildMismatch(probes: readonly BuildProbe[], io: BuildIo, sources: SourceHashes | undefined): Promise<string | null> {
  if (probes.length === 0) return `${BUILD_MISMATCH} (core.json names no BurnVault or V4StateRoots to compare it with)`;
  for (const p of probes) {
    const art = await io.artifact(p.contract);
    if (!art) return `${BUILD_MISMATCH} (contracts/out/${p.contract}.sol/${p.contract}.json is missing)`;
    const code = await io.code(p.address);
    if (!code || code === "0x") return `the ${p.name} ${p.address} core.json names has no code on this chain`;
    const diff = runtimeDiff(code, art);
    if (diff) return `${BUILD_MISMATCH} (the ${p.name} at ${p.address}: ${diff})`;
  }
  if (!sources) return `${BUILD_MISMATCH} (core.json records no switchOnSources: the switch-on modules' sources cannot be checked)`;
  for (const m of SWITCH_ON_MODULES) {
    const recorded = sources[m];
    if (!recorded) return `${BUILD_MISMATCH} (core.json records no sources for ${m})`;
    const art = await io.artifact(m);
    if (!art) return `${BUILD_MISMATCH} (contracts/out/${m}.sol/${m}.json is missing)`;
    const diff = sourceDiff(recorded, art);
    if (diff) return `${BUILD_MISMATCH} (${m}: ${diff})`;
  }
  return null;
}
