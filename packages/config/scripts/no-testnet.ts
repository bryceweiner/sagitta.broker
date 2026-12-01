#!/usr/bin/env bun
// Fails when a production build carries anything testnet: Elysium's testnet (chain 99801, its endpoints, its WHYPE and
// every contract of the 99801 record: elysiumTestnetMarkers() in src/elysium-testnet.ts) or Robinhood Chain's testnet
// (chain 46630, its hosts, its WETH and its staging record: testnetMarkers() in src/testnet.ts). The app's builds (the
// preview build too) and the docs build run it on their output, and src/deployments/deployments.test.ts runs it on
// whatever build output exists.
//
// usage: bun packages/config/scripts/no-testnet.ts <dir> [<dir> ...]

import { elysiumTestnetMarkers } from "../src/elysium-testnet";
import { findTestnetMarkers, testnetMarkers } from "../src/testnet";

/** Every testnet marker a production build may not carry: Elysium's testnet's, then Robinhood Chain's. */
export const allTestnetMarkers = (): string[] => [...new Set([...elysiumTestnetMarkers(), ...testnetMarkers()])];

/** The text files a build ships; fonts and images are skipped. */
const TEXT = /\.(?:html?|m?js|cjs|css|json|txt|xml|svg|map|md|webmanifest|csv|ts|tsx|astro|mdx)$|(?:^|\/)_headers$|(?:^|\/)_redirects$/;

export type Hit = { readonly file: string; readonly markers: readonly string[] };

/** Every text file under `dir` that holds a marker. */
export async function scanDir(dir: string, markers: readonly string[] = allTestnetMarkers()): Promise<Hit[]> {
  const hits: Hit[] = [];
  for await (const rel of new Bun.Glob("**/*").scan({ cwd: dir, dot: true, onlyFiles: true })) {
    if (!TEXT.test(rel)) continue;
    const found = findTestnetMarkers(await Bun.file(`${dir}/${rel}`).text(), markers);
    if (found.length) hits.push({ file: `${dir}/${rel}`, markers: found });
  }
  return hits.sort((a, b) => a.file.localeCompare(b.file));
}

if (import.meta.main) {
  const dirs = Bun.argv.slice(2);
  if (dirs.length === 0) {
    console.error("usage: bun packages/config/scripts/no-testnet.ts <dir> [<dir> ...]");
    process.exit(2);
  }
  let bad = 0;
  for (const dir of dirs) {
    const glob = new Bun.Glob("*");
    let any = false;
    for await (const _ of glob.scan({ cwd: dir, onlyFiles: false })) {
      any = true;
      break;
    }
    if (!any) {
      console.error(`no-testnet: ${dir} is empty or missing`);
      process.exit(2);
    }
    for (const h of await scanDir(dir)) {
      bad++;
      console.error(`no-testnet: ${h.file} carries ${h.markers.join(", ")}`);
    }
  }
  if (bad) {
    console.error(`no-testnet: ${bad} file(s) carry testnet markers; a production build may not (import @sagitta/config/elysium-testnet, the 99801 record or @sagitta/config/testnet only in a staging build)`);
    process.exit(1);
  }
  console.log(`no-testnet: ${dirs.join(", ")} clean`);
}
