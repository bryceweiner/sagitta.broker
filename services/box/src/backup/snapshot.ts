// The nightly backup (owner checklist, "At launch 5" and "Plan deltas": indexer). After a free-space check, a Bun
// Worker snapshots the database, gzips it and uploads it to R2, where the bucket's lifecycle rule deletes objects
// after 14 days; then, where the box runs the indexer, its store (indexer.sqlite) the same way, so a restore need not
// re-index from the chain (a failure there warns, and the box's own snapshot still counts). It skips cleanly when R2 is
// not configured. The outcome is kept in kv for /health; a failure or a skip for low disk alerts ops; a HC_PING_BACKUP
// check, when set, is pinged. The keeper box backs up the same way, under its own prefix (keeper/).

import { existsSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Alerts } from "../alerts/alerts";
import { plainError } from "../alerts/format";
import type { Healthchecks } from "../alerts/healthchecks";
import { type BoxConfig, indexerDbPath } from "../config";
import type { Kv } from "../db/schema";
import { errorMessage, type Logger } from "../log";
import { runSnapshotJob, type SnapshotJob, type SnapshotResult } from "./job";

export type BackupOutcome =
  | { status: "skipped"; reason: "unconfigured" | "low-disk" | "running" }
  | ({ status: "ok"; indexer?: SnapshotResult | { error: string } } & SnapshotResult)
  | { status: "failed"; error: string };

export interface BackupRecord {
  at: number;
  status: "ok" | "failed" | "skipped";
  key?: string;
  gzBytes?: number;
  /** The indexer store's snapshot, where the box runs the indexer. */
  indexerKey?: string;
  detail?: string;
}

export interface BackupDeps {
  config: Pick<BoxConfig, "network" | "dbPath" | "dataDir" | "r2" | "backup">;
  kv: Kv;
  log: Logger;
  alerts: Alerts;
  healthchecks?: Healthchecks;
  /** Free bytes on the disk holding `dir`. Default: statfs. */
  freeBytes?: (dir: string) => number;
  /** Run the job in a Bun Worker (production) or in this thread (tests). Default true. */
  inWorker?: boolean;
  timeoutMs?: number;
  now?: () => Date;
}

const MB = 1024 * 1024;

/** box/mainnet/2026/11/box-20261104T030000Z.sqlite.gz (the indexer's store: …/indexer-20261104T030000Z.sqlite.gz) */
export function backupKey(prefix: string, network: string, at: Date, name: "box" | "indexer" = "box"): string {
  const iso = at.toISOString();
  const stamp = iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${prefix}${network}/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${name}-${stamp}.sqlite.gz`;
}

function defaultFreeBytes(dir: string): number {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

function fileBytes(path: string): number {
  return existsSync(path) ? statSync(path).size : 0;
}

function runInWorker(job: SnapshotJob, timeoutMs: number): Promise<SnapshotResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
    const done = (fn: () => void) => {
      clearTimeout(timer);
      worker.terminate();
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new Error(`snapshot timed out after ${Math.round(timeoutMs / 1000)} s`))), timeoutMs);
    worker.onmessage = (event: MessageEvent<{ ok: boolean; result?: SnapshotResult; error?: string }>) => {
      const m = event.data;
      done(() => (m.ok && m.result ? resolve(m.result) : reject(new Error(m.error ?? "snapshot worker failed"))));
    };
    worker.onerror = (event: ErrorEvent) => done(() => reject(new Error(`snapshot worker crashed: ${event.message}`)));
    worker.postMessage(job);
  });
}

export class Backups {
  readonly #d: BackupDeps;
  #running = false;
  #toldUnconfigured = false;

  constructor(deps: BackupDeps) {
    this.#d = deps;
  }

  get configured(): boolean {
    return this.#d.config.r2 !== null;
  }

  last(): BackupRecord | undefined {
    return this.#d.kv.getJson<BackupRecord>("backup.last");
  }

  lastOk(): BackupRecord | undefined {
    return this.#d.kv.getJson<BackupRecord>("backup.last_ok");
  }

  /** True when backups are configured and none has succeeded in `maxAgeMs` (e.g. the box was down at 03:00). */
  overdue(maxAgeMs: number, now = Date.now()): boolean {
    if (!this.configured) return false;
    const ok = this.lastOk();
    return !ok || now - ok.at > maxAgeMs;
  }

  async run(): Promise<BackupOutcome> {
    const { config, kv, log, alerts, healthchecks } = this.#d;
    const r2 = config.r2;
    if (!r2) {
      if (!this.#toldUnconfigured) log.info("backup skipped: R2 is not configured");
      this.#toldUnconfigured = true;
      return { status: "skipped", reason: "unconfigured" };
    }
    if (this.#running) return { status: "skipped", reason: "running" };
    this.#running = true;
    const at = (this.#d.now ?? (() => new Date()))();
    const record = (r: Omit<BackupRecord, "at">) => {
      const full = { at: at.getTime(), ...r };
      kv.setJson("backup.last", full);
      if (r.status === "ok") kv.setJson("backup.last_ok", full);
    };
    try {
      const ixPath = indexerDbPath(config);
      const hasIndexer = existsSync(ixPath);
      const dbBytes = fileBytes(config.dbPath) + fileBytes(`${config.dbPath}-wal`) + (hasIndexer ? fileBytes(ixPath) + fileBytes(`${ixPath}-wal`) : 0);
      const need = 2 * dbBytes + config.backup.minFreeBytes;
      const free = (this.#d.freeBytes ?? defaultFreeBytes)(config.dataDir);
      if (free < need) {
        const detail = `${Math.floor(free / MB)} MB free, need ${Math.ceil(need / MB)} MB`;
        record({ status: "skipped", detail });
        alerts.warn({
          headline: "tonight's backup was skipped: the disk is nearly full",
          what: `The box needs room for a copy of its databases before it uploads one: ${detail}.`,
          users: "Nothing changes for users; the last good backup stands.",
          todo: "Free disk space on the box (old logs, snapshots); the next backup runs tomorrow night.",
        });
        return { status: "skipped", reason: "low-disk" };
      }
      const creds = { endpoint: r2.endpoint.reveal(), bucket: r2.bucket, accessKeyId: r2.accessKeyId.reveal(), secretAccessKey: r2.secretAccessKey.reveal() };
      const workDir = join(config.dataDir, "snapshots");
      const timeoutMs = this.#d.timeoutMs ?? 30 * 60_000;
      const snap = (job: SnapshotJob) => ((this.#d.inWorker ?? true) ? runInWorker(job, timeoutMs) : runSnapshotJob(job));
      const seal = config.backup.publicKey ? { publicKey: config.backup.publicKey } : {};
      const result = await snap({ dbPath: config.dbPath, workDir, key: backupKey(r2.prefix, config.network, at), r2: creds, ...seal });
      log.info("backup uploaded", { key: result.key, raw_mb: (result.rawBytes / MB).toFixed(1), gz_mb: (result.gzBytes / MB).toFixed(1), ms: result.ms });
      // the indexer's store, where it runs: rebuildable from the chain, so a failure warns and the box's snapshot stands
      let indexer: SnapshotResult | { error: string } | undefined;
      if (hasIndexer) {
        try {
          indexer = await snap({ dbPath: ixPath, workDir, key: backupKey(r2.prefix, config.network, at, "indexer"), r2: creds, ...seal });
          log.info("indexer backup uploaded", { key: indexer.key, raw_mb: (indexer.rawBytes / MB).toFixed(1), gz_mb: (indexer.gzBytes / MB).toFixed(1), ms: indexer.ms });
        } catch (err) {
          indexer = { error: errorMessage(err) };
          alerts.warn({
            headline: "tonight's backup of the indexer's store failed",
            what: `The box's own database was uploaded; the indexer's store was not (${plainError(indexer.error)}).`,
            users: "Nothing changes for users: the indexer's store can be rebuilt from the chain.",
            todo: "No action needed unless it repeats.",
            detail: indexer.error,
          });
        }
      }
      const ixKey = indexer && "key" in indexer ? indexer.key : undefined;
      if (kv.getJson<BackupRecord>("backup.last")?.status === "failed") alerts.resolved({ headline: "the nightly backup works again", what: `It uploaded ${result.key}.`, users: "The box's state has a fresh copy." });
      record({ status: "ok", key: result.key, gzBytes: result.gzBytes, ...(ixKey ? { indexerKey: ixKey } : {}), ...(indexer && "error" in indexer ? { detail: `indexer: ${indexer.error}` } : {}) });
      await healthchecks?.ping("backup", "success", `${result.key} ${result.gzBytes} bytes${ixKey ? `; ${ixKey}` : ""}`);
      return { status: "ok", ...result, ...(indexer ? { indexer } : {}) };
    } catch (err) {
      const error = errorMessage(err);
      record({ status: "failed", detail: error });
      alerts.error({
        headline: "tonight's backup failed",
        what: `The upload to R2 did not finish: ${plainError(error)}.`,
        users: "Nothing changes for users now, but the box's state (keeper rounds, the proof log, make-whole verdicts) has no fresh copy.",
        todo: "Check the R2 keys and the box's log; once fixed, run a backup by hand: src/cli.ts backup with the unit's environment (infra/box/README.md, \"Deploy, roll back, operate\").",
        detail: error,
      });
      await healthchecks?.ping("backup", "fail", error);
      return { status: "failed", error };
    } finally {
      this.#running = false;
    }
  }
}
