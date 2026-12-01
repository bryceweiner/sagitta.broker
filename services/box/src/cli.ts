// Operator commands for the box, run on the box as the target's user with its unit's environment, as
// infra/box/deploy.sh runs check-config (infra/box/README.md, "Deploy, roll back, operate"). The API box's:
//   sudo systemd-run --pipe --wait --quiet --collect --uid=sagitta-ely --gid=sagitta-ely \
//     -p EnvironmentFile=/etc/sagitta-ely/box.env -p EnvironmentFile=-/etc/sagitta-ely/keeper.env \
//     --setenv=STATE_DIRECTORY=/var/lib/sagitta-ely --setenv=BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
//     -p WorkingDirectory=/opt/sagitta-ely/current/services/box /usr/local/bin/bun src/cli.ts check-config
// The keeper box's: sagitta-ely-keeper for sagitta-ely throughout; staging's: sagitta-ely-staging (the API box) or
// sagitta-ely-staging-keeper (the keeper box). sagitta and sagitta-keeper are another line's units on the same boxes.
//
//   check-config [--signer]
//                  validate the environment; print a summary with no secret values (exit 78 when invalid). --signer: a
//                  price signer's environment (deploy.sh's signer targets: signer.env), checked as the signer checks it
//                  at start and described as a signer, with none of a box's lines
//   migrate        apply pending migrations and stop
//   backup         take one snapshot to R2 now
//   keeper-once    one keeper round, always as a dry run (DRY_RUN and LISTINGS_DRY_RUN both on)
//   lost-report --since <YYYY-MM-DD> [--until <YYYY-MM-DD>] [--peer <file>] [--out <dir>]
//                  the make-whole report (keeper/makewhole.ts): the open Forfeited verdicts since a date, merged with the
//                  other box's export, and the treasury Safe's batch of ETH transfers for the eligible ones (written to
//                  <out>, default <data>/make-whole; its rows become "proposed"). Sends nothing
//   make-whole export --since <YYYY-MM-DD>     this box's verdicts as JSON on stdout, for the other box's --peer
//   make-whole paid --file <batch> --tx <hash> marks a batch's rows paid once the Safe ran it (the API shows "made whole")
// The last three also exit 78 when the database is newer than this code or an applied migration changed.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildCore, type Core, type CoreOptions } from "./app";
import { type BoxConfig, ConfigError, describeConfig, loadConfig } from "./config";
import { MigrationError } from "./db/sqlite";
import { openOperations } from "./keeper/governance";
import { exportVerdicts, lostReport, type MakeWholeRow, markPaid, voidBatch } from "./keeper/makewhole";
import { createLogger } from "./log";
import { MODULES } from "./modules";
import { describeSigner, signerProblems } from "./signer/env";
import { stringify } from "./util";

const EX_CONFIG = 78;
const command = process.argv[2] ?? "";

function config(overrides: Record<string, string> = {}): BoxConfig {
  try {
    return loadConfig({ ...process.env, ...overrides });
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(EX_CONFIG);
    }
    throw err;
  }
}

function core(c: BoxConfig, o: CoreOptions): Core {
  try {
    return buildCore(c, o);
  } catch (err) {
    if (err instanceof MigrationError) {
      console.error(`database: ${err.message}`);
      process.exit(EX_CONFIG);
    }
    throw err;
  }
}

switch (command) {
  case "check-config": {
    const c = config();
    if (process.argv.slice(3).includes("--signer")) {
      const problems = signerProblems(c, process.env);
      if (problems.length) {
        console.error(`invalid signer configuration:\n  ${problems.join("\n  ")}`);
        process.exit(EX_CONFIG);
      }
      for (const line of describeSigner(c, process.env)) console.log(line);
    } else for (const line of describeConfig(c)) console.log(line);
    break;
  }
  case "migrate": {
    const box = core(config(), { modules: MODULES, log: createLogger({ level: "warn" }) });
    const rows = box.deps.db.query<{ scope: string; version: number }, []>("SELECT scope, MAX(version) AS version FROM _migrations GROUP BY scope").all();
    for (const r of rows) console.log(`${r.scope.padEnd(12)} v${r.version}`);
    await box.close();
    break;
  }
  case "backup": {
    const box = core(config(), { modules: MODULES, backupInWorker: false });
    const outcome = await box.backups.run();
    console.log(stringify(outcome));
    await box.close();
    process.exit(outcome.status === "failed" ? 1 : 0);
    break;
  }
  case "keeper-once": {
    // both switches: the keeper sends nothing, and the listings work on their dry run's own state and batch directory,
    // never the live box's (it runs on the unit's own kv, beside the running box)
    const kc = config({ DRY_RUN: "1", LISTINGS_DRY_RUN: "1" });
    const box = core(kc, { modules: kc.role === "keeper" ? [] : MODULES });
    const report = await box.keeper.runOnce();
    console.log(stringify(report, 2));
    await box.close();
    process.exit(report.ok ? 0 : 1);
    break;
  }
  case "lost-report": {
    const { values } = parseArgs({ args: process.argv.slice(3), options: { since: { type: "string" }, until: { type: "string" }, peer: { type: "string" }, out: { type: "string" } } });
    const day = (v: string | undefined, name: string): number | undefined => {
      if (v === undefined) return undefined;
      const t = Date.parse(`${v}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(t)) {
        console.error(`--${name} takes a date, YYYY-MM-DD`);
        process.exit(64);
      }
      return t / 1000;
    };
    const since = day(values.since, "since");
    if (since === undefined) {
      console.error("usage: bun src/cli.ts lost-report --since <YYYY-MM-DD> [--until <YYYY-MM-DD>] [--peer <file>] [--out <dir>]");
      process.exit(64);
    }
    const c = config();
    // the API box writes the batch (its table is the one the site reads): the keeper box exports its verdicts instead
    if (c.role === "keeper") {
      console.error("lost-report runs on the API box: here, run make-whole export and pass the file to the API box's --peer");
      process.exit(64);
    }
    const treasury = c.treasury ?? c.deployment?.governance.safe ?? null;
    if (!treasury) {
      console.error("no treasury Safe: set TREASURY_SAFE, or wait for the deployment record");
      process.exit(64);
    }
    const box = core(c, { modules: [], log: createLogger({ level: "warn" }) });
    const peer = values.peer ? (JSON.parse(readFileSync(values.peer, "utf8")) as MakeWholeRow[]) : undefined;
    const until = day(values.until, "until");
    const r = lostReport(box.deps.db, { since, ...(until !== undefined ? { until: until + 86_399 } : {}), treasury: treasury as `0x${string}`, chainId: c.chainId, outDir: values.out ?? join(c.dataDir, "make-whole"), ...(peer ? { peer } : {}), now: Date.now() });
    console.log(readFileSync(r.reportFile, "utf8"));
    if (r.batchFile) console.log(`forfeits file: ${r.batchFile} (copy it to the Mac and sign it there with scripts/staging/safe.ts make-whole --chain ${c.chainId} --file <it>; then here: bun src/cli.ts make-whole paid --file ${r.batchFile} --tx <hash>)`);
    await box.close();
    break;
  }
  case "make-whole": {
    const sub = process.argv[3];
    const { values } = parseArgs({ args: process.argv.slice(4), options: { since: { type: "string" }, file: { type: "string" }, tx: { type: "string" } } });
    const box = core(config(), { modules: [], log: createLogger({ level: "warn" }) });
    if (sub === "export" && values.since) {
      console.log(JSON.stringify(exportVerdicts(box.deps.db, Date.parse(`${values.since}T00:00:00Z`) / 1000), null, 2));
    } else if (sub === "paid" && values.file && values.tx && /^0x[0-9a-fA-F]{64}$/.test(values.tx)) {
      console.log(`${markPaid(box.deps.db, values.file, values.tx as `0x${string}`)} row(s) marked paid`);
    } else if (sub === "void" && values.file) {
      console.log(`${voidBatch(box.deps.db, values.file)} row(s) reopened: they go into the next lost-report`);
    } else {
      console.error("usage: bun src/cli.ts make-whole export --since <YYYY-MM-DD> | make-whole paid --file <forfeits file> --tx <hash> | make-whole void --file <forfeits file>");
      await box.close();
      process.exit(64);
    }
    await box.close();
    break;
  }
  case "governance": {
    // the operations scheduled on the timelock and still open, as the governance chore last checked them (every minute)
    if (process.argv[3] !== "ops") {
      console.error("usage: bun src/cli.ts governance ops");
      process.exit(64);
    }
    const box = core(config(), { modules: [], log: createLogger({ level: "warn" }) });
    const ops = Object.entries(openOperations(box.deps.kv));
    const t = (ms: number | null) => (ms === null ? "unknown" : new Date(ms).toISOString().replace(/\.\d+Z$/, "Z"));
    const now = Date.now();
    if (ops.length === 0) console.log("no open timelock operation");
    for (const [id, o] of ops) {
      const state = o.expiresAt !== null && now > o.expiresAt ? "expired: cancel it" : o.readyAt !== null && now >= o.readyAt ? "ready: anyone can execute it" : "waiting";
      console.log(`${id}  ${state}  ready ${t(o.readyAt)}  expires ${t(o.expiresAt)}  ${o.label}`);
    }
    await box.close();
    break;
  }
  default:
    console.error("usage: bun src/cli.ts check-config | migrate | backup | keeper-once | lost-report | make-whole | governance ops");
    process.exit(64);
}
