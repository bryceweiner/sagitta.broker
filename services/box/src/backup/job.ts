// One SQLite snapshot: a consistent copy (VACUUM INTO from a read-only connection, safe while the box keeps
// writing under WAL), a quick_check of the copy, a streamed gzip, sealed to BACKUP_PUBLIC_KEY when one is set
// (seal.ts: only the owner's Mac can open it), and an upload to R2 through Bun's S3 client, confirmed by size. Temporary files live next to the database (the free-space check covers that disk) and are
// always removed. Runs inside a Bun Worker in production (see worker.ts) and in-process in tests.

import { S3Client } from "bun";
import { Database } from "bun:sqlite";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { sealFile } from "./seal";

export interface SnapshotJob {
  dbPath: string;
  workDir: string;
  key: string;
  r2: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };
  /** BACKUP_PUBLIC_KEY: the copy is sealed to it and uploaded as `<key>.sgbk`. */
  publicKey?: string;
}

export interface SnapshotResult {
  key: string;
  rawBytes: number;
  gzBytes: number;
  ms: number;
}

export async function runSnapshotJob(job: SnapshotJob): Promise<SnapshotResult> {
  const started = Date.now();
  await mkdir(job.workDir, { recursive: true });
  const base = join(job.workDir, `snapshot-${process.pid}-${started}`);
  const copy = `${base}.sqlite`;
  const gz = `${copy}.gz`;
  const sealed = `${gz}.sgbk`;
  try {
    const src = new Database(job.dbPath, { readonly: true });
    try {
      src.query("VACUUM INTO ?").run(copy);
    } finally {
      src.close();
    }
    const check = new Database(copy, { readonly: true });
    try {
      const row = check.query<{ quick_check: string }, []>("PRAGMA quick_check").get();
      if (row?.quick_check !== "ok") throw new Error(`snapshot failed quick_check: ${String(row?.quick_check).slice(0, 80)}`);
    } finally {
      check.close();
    }
    const rawBytes = (await stat(copy)).size;
    await pipeline(createReadStream(copy), createGzip({ level: 6 }), createWriteStream(gz));
    let gzBytes = (await stat(gz)).size;
    let file = gz;
    let key = job.key;
    if (job.publicKey) {
      await sealFile(gz, sealed, job.publicKey);
      file = sealed;
      key = `${job.key}.sgbk`;
      gzBytes = (await stat(sealed)).size;
    }

    const s3 = new S3Client({ ...job.r2, region: "auto" });
    await s3.write(key, Bun.file(file), { type: job.publicKey ? "application/octet-stream" : "application/gzip", retry: 3 });
    const remote = await s3.stat(key);
    if (remote.size !== gzBytes) throw new Error(`uploaded size ${remote.size} differs from local ${gzBytes}`);
    return { key, rawBytes, gzBytes, ms: Date.now() - started };
  } finally {
    await rm(copy, { force: true });
    await rm(gz, { force: true });
    await rm(sealed, { force: true });
  }
}
