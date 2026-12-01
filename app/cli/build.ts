// Bundles the CLIs into self-contained files under public/cli (sagitta.mjs, nash.mjs): Node 18+ runs them with no
// install, since viem and the SDK's builders, payee guard and quotes ride along. Not minified, so anyone can read what
// they run with their key. The Registry is pinned per chain from @sagitta/config's deployment record, through the same
// validated parse the box and the app use (only the production chain's, so no testnet address ever ships): once the
// record is deployed its Registry, checksummed, is built in, and a bundle that does not carry it fails the build. Each
// file must pass the production build's checks. Beside them, SHA256SUMS lists each file's SHA-256 in `shasum -a 256 -c`'s
// format, so a download can be checked before it runs with a key.
//
// usage: bun cli/build.ts [outDir]   (default: public/cli)

import { ELYSIUM_CHAIN_ID, ELYSIUM_DEPLOYMENT } from "@sagitta/config/deployments/99901";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { getAddress } from "viem";
import type { ElysiumDeployment } from "@sagitta/config/deployments";

const ROOT = new URL("..", import.meta.url).pathname;
/**
 * The Registry each chain's build pins: production's (Elysium, 99901), from its validated deployment record
 * (parseElysiumDeployment refuses a malformed or zero address at import), checksummed; none while the record is pending
 * (the CLI then asks for SAGITTA_REGISTRY, loudly).
 */
export function pinned(record: ElysiumDeployment | null = ELYSIUM_DEPLOYMENT): Record<string, string> {
  if (!record) return {};
  if (record.chainId !== ELYSIUM_CHAIN_ID) throw new Error(`cli: the pinned record is for chain ${record.chainId}, not ${ELYSIUM_CHAIN_ID}`);
  return { [String(ELYSIUM_CHAIN_ID)]: getAddress(record.core.registry) };
}

const BANNER: Record<string, string> = {
  sagitta: "sagitta.mjs: trade sagitta.broker from a terminal. Run: node sagitta.mjs help",
  nash: "nash.mjs: a player for sagitta.broker. Run: node nash.mjs help",
};

/** The SHA256SUMS file's name, beside the bundles. */
export const SUMS = "SHA256SUMS";

/** `shasum -a 256 -c`'s input for these files: one "<hex>  <name>" line each. */
export function sumsOf(files: readonly { name: string; text: string }[]): string {
  return files.map((f) => `${createHash("sha256").update(f.text).digest("hex")}  ${f.name}\n`).join("");
}

export async function buildCli(outDir = join(ROOT, "public/cli")): Promise<string[]> {
  const pins = pinned();
  const written: string[] = [];
  const bundles: { name: string; text: string }[] = [];
  for (const name of ["sagitta", "nash"]) {
    const r = await Bun.build({
      entrypoints: [join(ROOT, "cli/bin", `${name}.ts`)],
      target: "node",
      format: "esm",
      minify: { syntax: true, whitespace: false, identifiers: false },
      define: { __SAGITTA_PINNED__: JSON.stringify(pins) },
      banner: `#!/usr/bin/env node\n// ${BANNER[name]}\n// Built from the Sagitta repo (app/cli): viem and the Sagitta SDK are bundled in, nothing to install.`,
    });
    if (!r.success) throw new AggregateError(r.logs, `bundling ${name}.mjs failed`);
    const text = await r.outputs[0]!.text();
    // the pin made it into the bundle, as its whole define (a dead-code pass must not have dropped it)
    for (const reg of Object.values(pins)) if (!text.includes(reg)) throw new Error(`cli: ${name}.mjs does not carry the pinned Registry ${reg}`);
    const path = join(outDir, `${name}.mjs`);
    await Bun.write(path, text);
    written.push(path);
    bundles.push({ name: basename(path), text });
  }
  const sums = join(outDir, SUMS);
  await Bun.write(sums, sumsOf(bundles));
  written.push(sums);
  return written;
}

if (import.meta.main) {
  const out = await buildCli(Bun.argv[2]);
  for (const p of out) console.log(`cli: ${p} (${Math.round(Bun.file(p).size / 1024)} KiB)`);
}
