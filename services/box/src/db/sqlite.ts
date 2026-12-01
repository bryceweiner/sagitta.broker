// bun:sqlite with migrations. One database file for the box; each component (the box itself, the indexer, the API)
// owns a migration scope, so their schemas evolve independently without colliding version numbers.
//
// Rules: versions in a scope run 1, 2, 3, ... with no gaps; each applies once, inside a transaction, and is recorded
// with a checksum of its SQL. An applied migration whose SQL has changed, or a database whose scope is ahead of the
// code (a rollback to older code), stops startup instead of guessing.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface Migration {
  version: number;
  name: string;
  up: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

/** Opens (creating if needed) a database tuned for one writer process: WAL, NORMAL sync, a busy timeout. */
export function openDatabase(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

function checksum(sql: string): string {
  return new Bun.CryptoHasher("sha256").update(sql.trim()).digest("hex");
}

/** Applies the pending migrations of one scope. Returns the versions applied now. */
export function migrate(db: Database, scope: string, migrations: readonly Migration[]): number[] {
  if (!/^[a-z][\w-]{0,31}$/.test(scope)) throw new MigrationError(`bad migration scope "${scope}"`);
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new MigrationError(`${scope}: migrations must be numbered 1, 2, 3, ... (found ${m.version} at position ${i + 1})`);
  });
  db.exec(`CREATE TABLE IF NOT EXISTS _migrations (
    scope TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at INTEGER NOT NULL,
    PRIMARY KEY (scope, version)
  ) STRICT`);
  const applied = db
    .query<{ version: number; checksum: string }, [string]>("SELECT version, checksum FROM _migrations WHERE scope = ? ORDER BY version")
    .all(scope);
  const known = migrations.length;
  const newest = applied.at(-1)?.version ?? 0;
  if (newest > known) throw new MigrationError(`${scope}: the database is at version ${newest}, newer than this code (${known})`);
  for (const row of applied) {
    const m = migrations[row.version - 1];
    if (!m || checksum(m.up) !== row.checksum) throw new MigrationError(`${scope}: migration ${row.version} changed after it was applied`);
  }
  const insert = db.query("INSERT INTO _migrations (scope, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)");
  const done: number[] = [];
  for (const m of migrations.slice(newest)) {
    db.transaction(() => {
      db.exec(m.up);
      insert.run(scope, m.version, m.name, checksum(m.up), Date.now());
    })();
    done.push(m.version);
  }
  return done;
}
