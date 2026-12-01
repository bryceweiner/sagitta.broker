// The indexer's SQLite store (bun:sqlite) and its per-component migrations.
//
// Conventions for every table:
// - Block numbers and timestamps are INTEGER (block numbers stay below 2^53 for centuries at 10 blocks/s).
// - uint256/int256 amounts are TEXT in decimal, so nothing wraps at 2^63. Floats (REAL) are only for chart prices.
// - Every row that comes from a log carries `block_number`, so a reorg rollback is one DELETE per table.

import { Database } from "bun:sqlite";

export type { Database };

/** Open (or create) the store. `:memory:` for tests. WAL lets the API read while the poller writes. */
export function openDb(path = ":memory:"): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  migrateCore(db);
  return db;
}

/** The engine's own tables (cursors, stored hashes, children, reorg log). Idempotent. */
export function migrateCore(db: Database): void {
  migrate(db, "core", CORE_MIGRATIONS);
}

/**
 * Apply `migrations[v..]` for `component`, each in its own transaction. Append new steps; never edit an applied one.
 * Idempotent: a component already at the latest version is untouched.
 */
export function migrate(db: Database, component: string, migrations: readonly string[]): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (component TEXT PRIMARY KEY, version INTEGER NOT NULL)");
  const row = db.query<{ version: number }, [string]>("SELECT version FROM schema_version WHERE component = ?").get(component);
  for (let v = row?.version ?? 0; v < migrations.length; v++) {
    db.transaction(() => {
      db.exec(migrations[v]!);
      db.query("INSERT INTO schema_version (component, version) VALUES (?, ?) ON CONFLICT (component) DO UPDATE SET version = excluded.version").run(
        component,
        v + 1,
      );
    })();
  }
}

const CORE_MIGRATIONS = [
  `
  -- One cursor per source: the last block fully indexed for it. A source resumes at block + 1.
  CREATE TABLE cursor (
    source TEXT PRIMARY KEY,
    block INTEGER NOT NULL,
    start_block INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- Hashes of blocks the indexer stored data from (log blocks) or ended a chunk on, for the reorg check.
  CREATE TABLE block (
    number INTEGER PRIMARY KEY,
    hash TEXT NOT NULL,
    timestamp INTEGER
  );
  -- Factory-pattern children (a market spawned by MarketCreated), re-instantiated from their template on restart.
  CREATE TABLE child_source (
    id TEXT PRIMARY KEY,
    template TEXT NOT NULL,
    address TEXT NOT NULL,
    start_block INTEGER NOT NULL,
    created_block INTEGER NOT NULL,
    args TEXT
  );
  CREATE TABLE reorg_log (
    at INTEGER NOT NULL,
    fork_point INTEGER NOT NULL,
    max_cursor INTEGER NOT NULL,
    upstream TEXT NOT NULL
  );
  `,
  `
  -- The log audit (engine.ts): the (block, log index) of every log a chunk handed to a source, kept until the audit has
  -- checked its block against a second upstream; which upstream served each chunk; how far the audit has checked, and
  -- what it found.
  CREATE TABLE log_key (
    number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    PRIMARY KEY (number, log_index)
  ) WITHOUT ROWID;
  CREATE TABLE chunk_log (
    from_block INTEGER NOT NULL,
    to_block INTEGER NOT NULL,
    upstream TEXT NOT NULL
  );
  CREATE INDEX chunk_log_to ON chunk_log (to_block);
  CREATE TABLE audit_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    block INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE audit_log (
    at INTEGER NOT NULL,
    from_block INTEGER NOT NULL,
    to_block INTEGER NOT NULL,
    upstream TEXT NOT NULL,
    served_by TEXT NOT NULL,
    stored INTEGER NOT NULL,
    found INTEGER NOT NULL,
    missing INTEGER NOT NULL,
    extra INTEGER NOT NULL,
    action TEXT NOT NULL
  );
  `,
] as const;

/**
 * Restarts the log audit above everything indexed so far, for a plugin that wipes its part of the store (its sources
 * re-index from their start, and the blocks they pass again were checked, or never needed checking, before).
 */
export function resetAudit(db: Database): void {
  const has = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'audit_state'").get()?.n ?? 0;
  if (!has) return;
  const top = db.query<{ b: number | null }, []>("SELECT MAX(block) AS b FROM cursor").get()?.b ?? null;
  db.query("DELETE FROM log_key").run();
  db.query("DELETE FROM chunk_log").run();
  if (top === null) db.query("DELETE FROM audit_state").run();
  else db.query("INSERT INTO audit_state (id, block, tries, updated_at) VALUES (1, ?, 0, ?) ON CONFLICT (id) DO UPDATE SET block = MAX(block, excluded.block), tries = 0, updated_at = excluded.updated_at").run(top, Date.now());
}

/** JSON with bigints as decimal strings: the form every TEXT amount column uses. */
export const jsonText = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
