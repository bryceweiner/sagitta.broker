import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Alerts } from "../src/alerts/alerts";
import { Healthchecks } from "../src/alerts/healthchecks";
import { openFile } from "../src/backup/seal";
import { backupKey, Backups } from "../src/backup/snapshot";
import { loadConfig } from "../src/config";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { createLogger, silentLogger } from "../src/log";
import { Secret } from "../src/secret";
import { captureLog, FAKE, fakeHttpLog, fakeS3, tempDir } from "./fakes";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(o: { r2?: boolean; freeBytes?: number; inWorker?: boolean; env?: Record<string, string> } = {}) {
  const tmp = tempDir();
  const s3 = fakeS3();
  const hc = fakeHttpLog();
  // A check of this test's own. Every other test in this process pings FAKE.hcUuid, and the keeper's pings are fire and
  // forget with a 1 s retry, so they can outlive their test; one landing on a later fake that got a freed port number
  // read as a duplicate ping here (CI, PR run 42162603013 attempt 1). Only this backup's ping can match this path.
  const check = crypto.randomUUID();
  cleanups.push(tmp.cleanup, () => s3.stop(), () => hc.stop());
  const config = loadConfig({
    BOX_DATA_DIR: tmp.dir,
    ...(o.r2 === false ? {} : { R2_ENDPOINT: s3.url, R2_ACCESS_KEY_ID: FAKE.r2KeyId, R2_SECRET_ACCESS_KEY: FAKE.r2Secret }),
    ...(o.env ?? {}),
  });
  const db = openDatabase(config.dbPath);
  cleanups.unshift(() => db.close());
  migrate(db, "box", BOX_MIGRATIONS);
  db.exec("CREATE TABLE market (id INTEGER PRIMARY KEY, name TEXT)");
  const insert = db.query("INSERT INTO market (name) VALUES (?)");
  for (let i = 0; i < 500; i++) insert.run(`market-${i}`);
  const kv = new Kv(db);
  const cap = captureLog();
  const log = createLogger({ sink: cap.sink, journald: false });
  const alerts = new Alerts({ log, telegram: null, label: "mainnet" });
  const healthchecks = new Healthchecks(new Map([["backup", new Secret(`${hc.url}/${check}`)]]), { log: silentLogger, userAgent: "t", retryDelayMs: 1 });
  const backups = new Backups({
    config,
    kv,
    log,
    alerts,
    healthchecks,
    inWorker: o.inWorker ?? false,
    ...(o.freeBytes !== undefined ? { freeBytes: () => o.freeBytes! } : {}),
    now: () => new Date("2026-11-04T03:00:00.000Z"),
  });
  return { config, db, kv, backups, s3, hc, check, cap, dir: tmp.dir };
}

function restore(gz: Uint8Array, dir: string): Database {
  const path = join(dir, "restored.sqlite");
  writeFileSync(path, gunzipSync(gz));
  return new Database(path, { readonly: true });
}

describe("nightly snapshot", () => {
  test("uploads a gzipped, consistent copy to R2 and records it", async () => {
    const { backups, s3, kv, hc, check, dir } = setup();
    const out = await backups.run();
    expect(out.status).toBe("ok");
    const key = "/sagitta-backups/box/mainnet/2026/11/box-20261104T030000Z.sqlite.gz";
    expect([...s3.objects.keys()]).toEqual([key]);
    expect(s3.requests.every((r) => r.signed)).toBe(true);
    const copy = restore(s3.objects.get(key)!, dir);
    expect(copy.query("SELECT COUNT(*) AS n FROM market").get()).toEqual({ n: 500 });
    copy.close();
    expect(kv.getJson<{ key: string }>("backup.last_ok")?.key).toBe("box/mainnet/2026/11/box-20261104T030000Z.sqlite.gz");
    // exactly one success ping, and it is this backup's: its key and size
    expect(hc.hits.map((h) => `${h.path} ${h.body}`)).toEqual([`/${check} ${key.slice("/sagitta-backups/".length)} ${s3.objects.get(key)!.byteLength} bytes`]);
    expect(readdirSync(join(dir, "snapshots"))).toEqual([]); // temporary files removed
  });

  test("with BACKUP_PUBLIC_KEY each copy is sealed: only the private key opens it, and a changed or cut-off copy does not open", async () => {
    const pair = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["wrapKey", "unwrapKey"]);
    const pub = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
    const priv = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const { backups, s3, dir, config } = setup({ env: { BACKUP_PUBLIC_KEY: pub } });
    expect(config.backup.publicKey).toBe(pub);
    expect((await backups.run()).status).toBe("ok");
    const key = "/sagitta-backups/box/mainnet/2026/11/box-20261104T030000Z.sqlite.gz.sgbk";
    expect([...s3.objects.keys()]).toEqual([key]);
    const sealed = s3.objects.get(key)!;
    expect(new TextDecoder().decode(sealed.subarray(0, 6))).toBe("SGBK1\n");
    const at = (name: string, bytes: Uint8Array) => {
      const p = join(dir, name);
      writeFileSync(p, bytes);
      return p;
    };
    await openFile(at("in.sgbk", sealed), join(dir, "out.gz"), priv);
    const copy = restore(new Uint8Array(readFileSync(join(dir, "out.gz"))), dir);
    expect(copy.query("SELECT COUNT(*) AS n FROM market").get()).toEqual({ n: 500 });
    copy.close();
    const changed = new Uint8Array(sealed);
    changed[changed.length - 20]! ^= 1;
    await expect(openFile(at("changed.sgbk", changed), join(dir, "x.gz"), priv)).rejects.toThrow(/does not open/);
    await expect(openFile(at("cut.sgbk", sealed.subarray(0, sealed.length - 7)), join(dir, "y.gz"), priv)).rejects.toThrow(/cut off/);
    expect(() => loadConfig({ BACKUP_PUBLIC_KEY: "not-a-key" })).toThrow(/BACKUP_PUBLIC_KEY/);
  });

  test("where the box runs the indexer, its store is uploaded beside the box's own, under the same stamp", async () => {
    const { backups, s3, kv, dir } = setup();
    const ix = new Database(join(dir, "indexer.sqlite"), { create: true });
    ix.exec("CREATE TABLE cursor (source TEXT PRIMARY KEY, block INTEGER)");
    ix.query("INSERT INTO cursor VALUES ('sagitta:registry', 123)").run();
    ix.close();
    const out = await backups.run();
    expect(out.status).toBe("ok");
    const key = "/sagitta-backups/box/mainnet/2026/11/indexer-20261104T030000Z.sqlite.gz";
    expect([...s3.objects.keys()].sort()).toEqual(["/sagitta-backups/box/mainnet/2026/11/box-20261104T030000Z.sqlite.gz", key]);
    const copy = restore(s3.objects.get(key)!, dir);
    expect(copy.query("SELECT block FROM cursor").get()).toEqual({ block: 123 });
    copy.close();
    expect(kv.getJson<{ indexerKey: string }>("backup.last_ok")?.indexerKey).toBe(key.slice("/sagitta-backups/".length));
    expect(readdirSync(join(dir, "snapshots"))).toEqual([]);
  });

  test("runs the same way inside a Bun Worker", async () => {
    const { backups, s3, dir } = setup({ inWorker: true });
    const out = await backups.run();
    expect(out.status).toBe("ok");
    const [gz] = [...s3.objects.values()];
    const copy = restore(gz!, dir);
    expect(copy.query("SELECT name FROM market WHERE id = 500").get()).toEqual({ name: "market-499" });
    copy.close();
  });

  test("skips cleanly when R2 is not configured", async () => {
    const { backups, s3, cap } = setup({ r2: false });
    expect(await backups.run()).toEqual({ status: "skipped", reason: "unconfigured" });
    expect(await backups.run()).toEqual({ status: "skipped", reason: "unconfigured" });
    expect(s3.requests).toHaveLength(0);
    expect(cap.lines.filter((l) => l.includes("R2 is not configured"))).toHaveLength(1);
    expect(backups.overdue(1)).toBe(false);
  });

  test("skips with an alert when the disk is too full", async () => {
    const { backups, s3, cap, kv } = setup({ freeBytes: 10 * 1024 * 1024 });
    expect(await backups.run()).toEqual({ status: "skipped", reason: "low-disk" });
    expect(s3.requests).toHaveLength(0);
    expect(cap.lines.some((l) => l.includes("alert: Watch: tonight's backup was skipped: the disk is nearly full"))).toBe(true);
    expect(kv.getJson<{ status: string }>("backup.last")?.status).toBe("skipped");
  });

  test("a failed upload alerts, pings /fail and leaves no secrets in the record", async () => {
    const { backups, s3, cap, kv, hc, check } = setup();
    s3.failPuts = true;
    const out = await backups.run();
    expect(out.status).toBe("failed");
    expect(cap.lines.some((l) => l.includes("alert: Action needed: tonight's backup failed"))).toBe(true);
    expect(hc.hits.map((h) => h.path)).toEqual([`/${check}/fail`]);
    const record = JSON.stringify(kv.getJson("backup.last"));
    for (const v of [FAKE.r2KeyId, FAKE.r2Secret, s3.url, check]) expect(record).not.toContain(v);
    expect(backups.overdue(1)).toBe(true);
  });
});

test("backup keys sort by time under box/<network>/<year>/<month>/", () => {
  expect(backupKey("box/", "testnet", new Date("2026-01-02T03:04:05.678Z"))).toBe("box/testnet/2026/01/box-20260102T030405Z.sqlite.gz");
});
