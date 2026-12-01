// The launch batch: one market on each launch feed, after the deploy's second pass has bootstrapped and sealed (the
// Solana line's launch batch, which its feed-list and stock-list chores listed). The box's own chore does it:
// listings-launch (src/listings/chores.ts), run here back to back from the record until every launch feed the Registry
// has listable holds a market, instead of at most LISTINGS_MAX_MARKETS_PER_ROUND every 10 minutes. A copied Chainlink
// feed lists as it is; a stock token only while it passes the listing floor (Jupiter's blockId at most 1,500 slots
// behind, $10,000 of liquidity), and a feed whose newest round is older than 600 s gets a listing round from the price
// signer first, unless its copied price holds (the Chainlink feed's live round carries the feed's last answer: the
// feed's round lists as it is). Each market costs the keeper the factory's seed (2e9 wei) and about 757,000 gas (a
// listing round first, when one is needed, about 92,000 more; docs/elysium-rehearsal.md).
//
//   bun services/box/scripts/launch-batch.ts [--record <file>] [--max <n>] [--runs <n>] [--every <s>] [--dry-run]
//
// It runs as the API box's keeper, beside its price signer: the box's own environment (BOX_NETWORK, KEEPER_PRIVATE_KEY,
// the Elysium upstreams, ELYSIUM_SIGNER_SOCKET, JUPITER_API_KEY, HELIUS_API_KEY), with its own scratch database (it never
// opens the running box's). The box itself must be stopped while it runs (sagitta-ely-box, or sagitta-ely-box-staging):
// both would send from one keeper key, each choosing nonces on its own, and the box's own listings-launch would list the
// same feeds at the same salts, so a sending run refuses while the box answers on its port (BOX_PORT). --record names a
// deployment record file in place of packages/config's (a rehearsal's); --max how many markets one run lists (1 to 10,
// LISTINGS_MAX_MARKETS_PER_ROUND's bounds; default 10); --runs how many runs at most (default 60); --every the seconds
// between runs (default 10: a copied feed whose price moved posts its listing round only within 60 s of a new Chainlink
// round, so the runs ask often); --dry-run plans and sends nothing.
// Exit codes: 0 every listable launch feed holds a market, 1 some still wait (a stock token below the floor, a send that
// did not land), 64 bad usage, 78 a bad environment or record, or the box still running.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseElysiumDeployment, type ElysiumDeployment } from "@sagitta/config/deployments";
import { buildCore, type CoreOptions } from "../src/app";
import { boxUnit, ConfigError, loadConfig, type BoxConfig } from "../src/config";
import { createLogger, errorMessage } from "../src/log";

const USAGE = "usage: bun services/box/scripts/launch-batch.ts [--record <file>] [--max <1-10>] [--runs <n>] [--every <s>] [--dry-run]";
const CHORE = "listings-launch";

/**
 * Why a sending batch must not run now, or null: the box itself answers on its own port, so its keeper (the same key)
 * is running beside this one. `fetch` is the box's /health on loopback.
 */
export async function boxRunning(config: Pick<BoxConfig, "port" | "network" | "role">, fetch: (url: string, init: RequestInit) => Promise<Response> = (u, i) => globalThis.fetch(u, i)): Promise<string | null> {
  try {
    await fetch(`http://127.0.0.1:${config.port}/health`, { signal: AbortSignal.timeout(2_000) });
  } catch {
    return null;
  }
  const unit = boxUnit(config);
  return `the box answers on port ${config.port}: stop it first (sudo systemctl stop ${unit}), since the batch sends from the same keeper key and lists the feeds the box's own listings-launch would; start it again once the batch is done (sudo systemctl start ${unit})`;
}

export interface LaunchBatchResult {
  readonly done: boolean;
  readonly runs: number;
  readonly notes: readonly string[];
}

/**
 * Runs listings-launch until a run reports every listable launch feed with its market, or `runs` runs have passed
 * (each run lists at most the config's LISTINGS_MAX_MARKETS_PER_ROUND); a failed run is tried again after at least 30 s.
 */
export async function launchBatch(config: BoxConfig, o: { runs: number; everyMs?: number; log: (line: string) => void; core?: CoreOptions }): Promise<LaunchBatchResult> {
  const box = buildCore(config, { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false, ...o.core });
  const notes: string[] = [];
  try {
    if (!box.keeper.status().lanes.some((l) => l.chores.includes(CHORE))) {
      throw new Error("listings-launch is not registered: the box needs a deployed Elysium record, a keeper key and LISTINGS_ENABLED, as the API box");
    }
    for (let run = 1; run <= o.runs; run++) {
      const r = await box.keeper.runChore(CHORE);
      const note = r.note ?? "";
      notes.push(note);
      o.log(`run ${run}: ${r.outcome}${note ? `: ${note}` : ""}`);
      if (r.outcome === "ok" && /every one with its market/.test(note)) return { done: true, runs: run, notes };
      if (r.outcome === "ok" && /the record names no launch feed/.test(note)) return { done: true, runs: run, notes };
      // a dry run plans the same markets every run: one run says it all
      if (config.listings.dryRun) return { done: false, runs: run, notes };
      // a run that failed (a node or Jupiter refusing for a while) is tried again after a longer pause, until --runs
      const every = o.everyMs ?? 10_000;
      if (run < o.runs) await Bun.sleep(r.outcome === "ok" ? every : Math.max(every * 3, 30_000));
    }
    return { done: false, runs: o.runs, notes };
  } finally {
    await box.close();
  }
}

if (import.meta.main) {
  let v: { record?: string; max?: string; runs?: string; every?: string; "dry-run"?: boolean };
  try {
    v = parseArgs({ args: Bun.argv.slice(2), options: { record: { type: "string" }, max: { type: "string" }, runs: { type: "string" }, every: { type: "string" }, "dry-run": { type: "boolean", default: false } }, strict: true }).values;
  } catch {
    console.error(USAGE);
    process.exit(64);
  }
  const max = Number(v.max ?? 10);
  const runs = Number(v.runs ?? 60);
  const every = Number(v.every ?? 10);
  if (!Number.isSafeInteger(max) || max < 1 || max > 10 || !Number.isSafeInteger(runs) || runs < 1 || !(every >= 0)) {
    console.error(USAGE);
    process.exit(64);
  }
  let record: ElysiumDeployment | null | undefined;
  if (v.record) {
    try {
      const network = process.env.BOX_NETWORK === "testnet" ? 99_801 : 99_901;
      record = parseElysiumDeployment(await Bun.file(v.record).json(), network);
      if (!record) throw new Error(`${v.record} is pending: the launch batch follows the deploy's second pass and recordBootstrap()`);
    } catch (err) {
      console.error(`launch-batch: ${errorMessage(err)}`);
      process.exit(78);
    }
  }
  const dataDir = mkdtempSync(join(tmpdir(), "sagitta-launch-batch-"));
  let config: BoxConfig;
  try {
    config = loadConfig(
      { ...process.env, BOX_ROLE: "api", BOX_DATA_DIR: dataDir, LISTINGS_ENABLED: "1", LISTINGS_MAX_MARKETS_PER_ROUND: String(max), LISTINGS_DRY_RUN: v["dry-run"] ? "1" : "0", DRY_RUN: v["dry-run"] ? "1" : "0" },
      record === undefined ? {} : { elysium: record },
    );
  } catch (err) {
    rmSync(dataDir, { recursive: true, force: true });
    console.error(err instanceof ConfigError ? err.message : `launch-batch: ${errorMessage(err)}`);
    process.exit(78);
  }
  // a dry run sends nothing, so it may run beside the box; a sending run may not
  const running = config.listings.dryRun ? null : await boxRunning(config);
  if (running) {
    rmSync(dataDir, { recursive: true, force: true });
    console.error(`launch-batch: ${running}`);
    process.exit(78);
  }
  const out = await launchBatch(config, { runs, everyMs: every * 1000, log: (l) => console.log(l) }).catch((err) => {
    console.error(`launch-batch: ${errorMessage(err)}`);
    return null;
  });
  rmSync(dataDir, { recursive: true, force: true });
  if (!out) process.exit(78);
  console.log(out.done ? `launch batch done after ${out.runs} run(s): every listable launch feed holds a market` : `launch batch not done after ${out.runs} run(s): see the last note`);
  process.exit(out.done ? 0 : 1);
}
