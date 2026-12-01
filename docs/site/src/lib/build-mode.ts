// The docs site has two build modes.
//
// - production: `bun run build`, into dist/, which Cloudflare Pages publishes. Mainnet only. The build ends with
//   scripts/check-shipping.ts, which fails it if the output names a testnet, a staging build, mocks or drafts.
// - staging: `bun run build:staging` (`astro build --mode staging --outDir dist-staging`), or `bun run dev:staging`.
//   It adds the Elysium testnet next to mainnet and opens every page with a staging notice. It never writes
//   dist/, and if its output ever reached dist/ the production check would fail on the notice alone.
//
// Astro sets import.meta.env.MODE from `--mode` (default "production" for a build, "development" for dev). Only
// .astro components read it (src/components/StagingOnly.astro, ChainTable.astro, Banner.astro), through buildMode.

export type BuildMode = "production" | "staging";

/** The `--mode` value that selects the staging build. Nothing else does, an environment variable included. */
export const STAGING_MODE = "staging";

/** The build mode for Vite's mode string: staging only for exactly "staging", production for anything else. */
export function buildMode(viteMode: string | undefined): BuildMode {
  return viteMode === STAGING_MODE ? "staging" : "production";
}

/** Where each build mode writes. Cloudflare Pages publishes PRODUCTION_DIR only. */
export const PRODUCTION_DIR = "dist";
export const STAGING_DIR = "dist-staging";
