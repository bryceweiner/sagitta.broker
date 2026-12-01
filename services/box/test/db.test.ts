import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BOX_MIGRATIONS, Kv, pruneKeeperRounds } from "../src/db/schema";
import { type Migration, MigrationError, migrate, openDatabase } from "../src/db/sqlite";
import { tempDir } from "./fakes";

const dirs: ReturnType<typeof tempDir>[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});
function db() {
  const d = tempDir();
  dirs.push(d);
  return openDatabase(join(d.dir, "nested", "box.sqlite"));
}

const v1: Migration = { version: 1, name: "a", up: "CREATE TABLE a (x INTEGER) STRICT;" };
const v2: Migration = { version: 2, name: "b", up: "CREATE TABLE b (y TEXT) STRICT; INSERT INTO b VALUES ('seed');" };

describe("migrations", () => {
  test("apply once, in order; a second run applies nothing", () => {
    const d = db();
    expect(migrate(d, "indexer", [v1, v2])).toEqual([1, 2]);
    expect(migrate(d, "indexer", [v1, v2])).toEqual([]);
    expect(d.query("SELECT y FROM b").get()).toEqual({ y: "seed" });
  });

  test("later migrations apply on top of earlier ones", () => {
    const d = db();
    migrate(d, "indexer", [v1]);
    expect(migrate(d, "indexer", [v1, v2])).toEqual([2]);
  });

  test("scopes are independent", () => {
    const d = db();
    migrate(d, "indexer", [v1]);
    expect(migrate(d, "api", [{ version: 1, name: "c", up: "CREATE TABLE c (z INTEGER) STRICT;" }])).toEqual([1]);
  });

  test("an edited applied migration stops startup", () => {
    const d = db();
    migrate(d, "indexer", [v1]);
    expect(() => migrate(d, "indexer", [{ ...v1, up: "CREATE TABLE a (x INTEGER, extra TEXT) STRICT;" }])).toThrow(MigrationError);
  });

  test("a database ahead of the code stops startup", () => {
    const d = db();
    migrate(d, "indexer", [v1, v2]);
    expect(() => migrate(d, "indexer", [v1])).toThrow("newer than this code");
  });

  test("the box exits 78 on a database newer than its code, so systemd does not restart-loop", async () => {
    const d = tempDir();
    dirs.push(d);
    const future = openDatabase(join(d.dir, "box.sqlite"));
    migrate(future, "box", [...BOX_MIGRATIONS, { version: BOX_MIGRATIONS.length + 1, name: "later", up: "CREATE TABLE later (x INTEGER) STRICT;" }]);
    future.close();
    // from an empty working directory, so Bun loads no .env
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts")], {
      cwd: d.dir,
      env: { BOX_DATA_DIR: d.dir, BOX_PORT: "0", KEEPER_ENABLED: "0", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(78);
    expect(await new Response(proc.stderr).text()).toContain("newer than this code");
  });

  test("numbering must be 1, 2, 3, ...", () => {
    expect(() => migrate(db(), "indexer", [v2])).toThrow("numbered");
  });

  test("a failing migration rolls back entirely", () => {
    const d = db();
    const bad: Migration = { version: 1, name: "bad", up: "CREATE TABLE ok (x INTEGER); THIS IS NOT SQL;" };
    expect(() => migrate(d, "indexer", [bad])).toThrow();
    expect(d.query("SELECT name FROM sqlite_master WHERE name = 'ok'").get()).toBeNull();
    expect(d.query("SELECT COUNT(*) AS n FROM _migrations").get()).toEqual({ n: 0 });
  });

  test("the database runs in WAL mode", () => {
    expect(db().query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  });
});

describe("box schema", () => {
  test("kv round-trips strings and JSON (bigints as strings)", () => {
    const d = db();
    migrate(d, "box", BOX_MIGRATIONS);
    const kv = new Kv(d);
    expect(kv.get("missing")).toBeUndefined();
    kv.set("a", "1");
    kv.set("a", "2");
    expect(kv.get("a")).toBe("2");
    kv.setJson("j", { wei: 10n ** 18n });
    expect(kv.getJson("j")).toEqual({ wei: "1000000000000000000" });
  });

  test("old keeper rounds are pruned", () => {
    const d = db();
    migrate(d, "box", BOX_MIGRATIONS);
    const insert = d.query("INSERT INTO keeper_rounds (started_at, ms, dry_run, ok, chores) VALUES (?, 1, 1, 1, '[]')");
    insert.run(1_000);
    insert.run(9_000);
    expect(pruneKeeperRounds(d, 5_000, 10_000)).toBe(1);
    expect(d.query("SELECT started_at FROM keeper_rounds").all()).toEqual([{ started_at: 9_000 }]);
  });
});
