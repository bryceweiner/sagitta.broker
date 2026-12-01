// Writes packages/sdk/src/abi/*.ts from the forge build artifacts in contracts/out, or checks them (--check).
//
// Each file holds one contract's ABI `as const`: the interface's ABI (IMarket, IMarketFactory, IRegistry, IBurnVault,
// ISideToken), plus the errors only the implementation declares (Solady's Reentrancy, SaltTaken, the ERC-20 errors), so
// a client decodes every revert the deployed code can raise. SagittaTimelock has no interface: its whole ABI is used,
// constructor left out. abi/index.ts re-exports them and adds every event and every error of all of them, deduplicated by
// signature, for log and revert decoding across contracts.
//
//   (cd contracts && forge build)                # or bash .github/scripts/sizes.sh, which builds src/ only
//   bun run --cwd packages/sdk abis              # write
//   bun packages/sdk/scripts/gen-abis.ts --check # exit 1 when a committed file differs (CI's contracts job)
//
// No dependencies beyond Bun's node:fs, so CI's contracts job runs it without `bun install`. Pass --artifacts <dir>
// to read another forge out/ directory.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "../../..");
export const OUT_DIR = join(ROOT, "packages/sdk/src/abi");
export const DEFAULT_ARTIFACTS = join(ROOT, "contracts/out");

type Param = { readonly name?: string; readonly type: string; readonly internalType?: string; readonly indexed?: boolean; readonly components?: readonly Param[] };
export type AbiItem = {
  readonly type: string;
  readonly name?: string;
  readonly inputs?: readonly Param[];
  readonly outputs?: readonly Param[];
  readonly stateMutability?: string;
  readonly anonymous?: boolean;
};

export type Source = {
  /** The generated file's base name and the exported constant. */
  readonly file: string;
  readonly constant: string;
  /** The artifact whose ABI is used whole (less its constructor). */
  readonly artifact: string;
  /** The implementation (or, for the Market, its router and facets) whose extra errors are added (none for the timelock). */
  readonly impl?: string | readonly string[];
  readonly source: string;
};

export const SOURCES: readonly Source[] = [
  {
    file: "market",
    constant: "marketAbi",
    artifact: "IMarketApi.sol/IMarketApi",
    impl: ["Market.sol/Market", "MarketExec.sol/MarketExec", "MarketCommit.sol/MarketCommit", "MarketSettle.sol/MarketSettle", "MarketMisc.sol/MarketMisc"],
    source: "src/interfaces/IMarketApi.sol",
  },
  {
    file: "marketFactory",
    constant: "marketFactoryAbi",
    artifact: "IMarketFactory.sol/IMarketFactory",
    impl: "MarketFactory.sol/MarketFactory",
    source: "src/interfaces/IMarketFactory.sol",
  },
  { file: "registry", constant: "registryAbi", artifact: "IRegistry.sol/IRegistry", impl: "Registry.sol/Registry", source: "src/interfaces/IRegistry.sol" },
  {
    file: "burnVault",
    constant: "burnVaultAbi",
    artifact: "IBurnVault.sol/IBurnVault",
    impl: "BurnVault.sol/BurnVault",
    source: "src/interfaces/IBurnVault.sol",
  },
  {
    file: "sideToken",
    constant: "sideTokenAbi",
    artifact: "ISideToken.sol/ISideToken",
    impl: "SideToken.sol/SideToken",
    source: "src/interfaces/ISideToken.sol",
  },
  { file: "timelock", constant: "timelockAbi", artifact: "SagittaTimelock.sol/SagittaTimelock", source: "src/gov/SagittaTimelock.sol" },
  // C3: the v4 contracts (SDK logic for them comes with C3b)
  {
    file: "v4MarketFactory",
    constant: "v4MarketFactoryAbi",
    artifact: "IV4MarketFactory.sol/IV4MarketFactory",
    impl: "V4MarketFactory.sol/V4MarketFactory",
    source: "src/interfaces/IV4MarketFactory.sol",
  },
  { file: "v4StateRoots", constant: "v4StateRootsAbi", artifact: "IV4.sol/IV4StateRoots", impl: "V4StateRoots.sol/V4StateRoots", source: "src/interfaces/IV4.sol" },
  { file: "v4PoolOracle", constant: "v4PoolOracleAbi", artifact: "IV4.sol/IV4PoolOracle", impl: "V4PoolOracle.sol/V4PoolOracle", source: "src/interfaces/IV4.sol" },
  { file: "v4BurnPrice", constant: "v4BurnPriceAbi", artifact: "IBurnVault.sol/IV4BurnPrice", impl: "V4BurnPrice.sol/V4BurnPrice", source: "src/interfaces/IBurnVault.sol" },
  { file: "v4Burner", constant: "v4BurnerAbi", artifact: "IBurnVault.sol/IV4Burner", impl: "V4Burner.sol/V4Burner", source: "src/interfaces/IBurnVault.sol" },
  { file: "signerSet", constant: "signerSetAbi", artifact: "IRelay.sol/ISignerSet", impl: "SignerSet.sol/SignerSet", source: "src/interfaces/IRelay.sol" },
  { file: "relayedFeed", constant: "relayedFeedAbi", artifact: "IRelay.sol/IRelayedFeed", impl: "RelayedFeed.sol/RelayedFeed", source: "src/interfaces/IRelay.sol" },
];

/** A parameter's canonical type: tuples spelled out, as in a selector's signature. */
function canonical(p: Param): string {
  if (!p.type.startsWith("tuple")) return p.type;
  return `(${(p.components ?? []).map(canonical).join(",")})${p.type.slice("tuple".length)}`;
}

/** `error Foo(uint256,address)`, `event Bar((uint8,uint256))`, `function baz()`: the item's identity. */
export function signature(item: AbiItem): string {
  return `${item.type} ${item.name ?? ""}(${(item.inputs ?? []).map(canonical).join(",")})`;
}

export function readArtifact(dir: string, name: string): { abi: AbiItem[]; metadata?: { sources?: Record<string, { keccak256?: string }> } } {
  const path = join(dir, `${name}.json`);
  if (!existsSync(path)) throw new Error(`gen-abis: no artifact at ${path}; run \`forge build\` in contracts/ first`);
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The ABI a source generates: the artifact's items (no constructor), then the implementation's extra errors. */
export function abiOf(dir: string, s: Source): AbiItem[] {
  const base = readArtifact(dir, s.artifact).abi.filter((i) => i.type !== "constructor");
  if (!s.impl) return base;
  const have = new Set(base.map(signature));
  const extra = new Map<string, AbiItem>();
  for (const impl of typeof s.impl === "string" ? [s.impl] : s.impl) {
    for (const i of readArtifact(dir, impl).abi) if (i.type === "error" && !have.has(signature(i)) && !extra.has(signature(i))) extra.set(signature(i), i);
  }
  return [...base, ...[...extra.values()].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))];
}

const HEADER = "// Generated by packages/sdk/scripts/gen-abis.ts from the forge build artifacts. Do not edit: run `bun run --cwd packages/sdk abis`.";

function render(constant: string, note: string, items: readonly AbiItem[]): string {
  const lines = items.map((i) => `  ${JSON.stringify(i)},`);
  return `${HEADER}\n// ${note}\n\nexport const ${constant} = [\n${lines.join("\n")}\n] as const;\n`;
}

/** Every generated file, by name, as it should read. */
export function generate(dir: string = DEFAULT_ARTIFACTS): Map<string, string> {
  const files = new Map<string, string>();
  const events = new Map<string, AbiItem>();
  const errors = new Map<string, AbiItem>();
  for (const s of SOURCES) {
    const abi = abiOf(dir, s);
    const note = s.impl
      ? `contracts/${s.source}, plus the errors only ${typeof s.impl === "string" ? s.impl.split("/")[1] : "its implementation"} declares.`
      : `contracts/${s.source}, its constructor left out.`;
    files.set(`${s.file}.ts`, render(s.constant, note, abi));
    for (const i of abi) {
      if (i.type === "event" && !events.has(signature(i))) events.set(signature(i), i);
      if (i.type === "error" && !errors.has(signature(i))) errors.set(signature(i), i);
    }
  }
  const index = [
    HEADER,
    "// Every Sagitta ABI, plus each event and each error of all of them, deduplicated by signature (log and revert decoding).",
    "",
    ...SOURCES.map((s) => `import { ${s.constant} } from "./${s.file}";`),
    "",
    `export { ${SOURCES.map((s) => s.constant).join(", ")} };`,
    "",
    "/** Every event of every Sagitta contract, once per signature: decode any Sagitta log with it. */",
    `export const sagittaEventsAbi = [\n${[...events.values()].map((i) => `  ${JSON.stringify(i)},`).join("\n")}\n] as const;`,
    "",
    "/** Every error of every Sagitta contract, once per signature: decode any Sagitta revert with it. */",
    `export const sagittaErrorsAbi = [\n${[...errors.values()].map((i) => `  ${JSON.stringify(i)},`).join("\n")}\n] as const;`,
    "",
  ].join("\n");
  files.set("index.ts", index);
  return files;
}

/** The files that differ from what `generate` gives, plus generated-looking files nothing generates any more. */
export function drift(expected: Map<string, string>, outDir: string = OUT_DIR): string[] {
  const bad: string[] = [];
  for (const [name, text] of expected) {
    const path = join(outDir, name);
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) bad.push(name);
  }
  if (existsSync(outDir)) {
    for (const name of readdirSync(outDir)) {
      if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !expected.has(name)) bad.push(`${name} (not generated)`);
    }
  }
  return bad;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--artifacts");
  const dir = at >= 0 && args[at + 1] ? resolve(args[at + 1]!) : DEFAULT_ARTIFACTS;
  const files = generate(dir);
  if (args.includes("--check")) {
    const bad = drift(files);
    if (bad.length > 0) {
      for (const f of bad) console.error(`::error file=packages/sdk/src/abi/${f.split(" ")[0]}::packages/sdk/src/abi/${f} differs from the forge build. Run \`bun run --cwd packages/sdk abis\` and commit the result.`);
      process.exit(1);
    }
    console.log(`gen-abis: ${files.size} files match the forge build`);
  } else {
    for (const [name, text] of files) writeFileSync(join(OUT_DIR, name), text);
    console.log(`gen-abis: wrote ${files.size} files to packages/sdk/src/abi`);
  }
}
