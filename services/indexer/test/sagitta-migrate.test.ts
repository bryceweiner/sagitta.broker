// A store from before the v4 step migrates and indexes on as a fresh index does. The fixture (sagitta-v3-store.sql) is
// a store the indexer at main 1ac7973 wrote (sagitta schema version 3: the metadata back-off step, before the v4 data
// layer), the sagitta story indexed to block 1019. Loaded here, it is migrated to the current steps and indexed to the
// head; every Sagitta table must then equal a fresh index of the same chain (the refresh's wall-clock meta_at aside).

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { openDb } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import { SagittaPlugin } from "../src/sagitta/plugin";
import { SAGITTA_MIGRATIONS } from "../src/sagitta/schema";
import { WatchPlugin } from "../src/watch/plugin";
import { FakeUpstream } from "./fake-chain";
import { A, storyChain, storyContracts } from "./sagitta-story";

const TABLES = ["market", "market_state", "market_state_log", "ticket", "pos_event", "position", "realized", "referral", "referral_hit", "fee", "burn", "reading", "side_token", "epoch", "epoch_log", "token_transfer", "balance"];
/** The schema step the fixture stopped at: main 1ac7973's last sagitta migration. */
const V3 = 3;

function dump(db: Database): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const t of TABLES) {
    out[t] = db
      .query<Record<string, unknown>, []>(`SELECT * FROM ${t}`)
      .all()
      .map(({ meta_at: _, ...r }) => r)
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }
  return out;
}

async function indexToHead(db: Database, chain: ReturnType<typeof storyChain>): Promise<void> {
  const ix = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts: storyContracts() })], log: silentLogger, confirmations: 5 });
  ix.use(new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper] }));
  ix.use(new WatchPlugin([]));
  await ix.syncToHead();
  await ix.tick();
}

describe("a sagitta store from before the v4 step (schema version 3)", () => {
  test("migrates to the current steps and indexes on to what a fresh index of the same chain holds", async () => {
    const old = new Database(":memory:", { create: true, strict: true });
    old.exec(readFileSync(new URL("./fixtures/sagitta-v3-store.sql", import.meta.url), "utf8"));
    const version = () => old.query<{ version: number }, [string]>("SELECT version FROM schema_version WHERE component = ?").get("sagitta")?.version;
    expect(version()).toBe(V3);
    const before = old.query<{ block: number }, [string]>("SELECT MIN(block) AS block FROM cursor WHERE source LIKE ?").get("sagitta%")!.block;
    expect(before).toBe(1_019);
    // the v4 columns and tables do not exist yet
    expect(old.query<{ name: string }, []>("PRAGMA table_info(market)").all().map((c) => c.name)).not.toContain("quote");

    const chain = storyChain();
    await indexToHead(old, chain);
    expect(version()).toBe(SAGITTA_MIGRATIONS.length);
    for (const t of ["v4_pool", "v4_reading", "v4_root", "proof_due", "prover_earnings", "forfeit", "vault_log", "grid_fee"]) expect(old.query(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    expect(old.query<{ block: number }, [string]>("SELECT MIN(block) AS block FROM cursor WHERE source LIKE ?").get("sagitta%")!.block).toBeGreaterThan(before);

    const fresh = openDb();
    await indexToHead(fresh, chain);
    const a = dump(old);
    const b = dump(fresh);
    for (const t of TABLES) expect({ t, rows: a[t] }).toEqual({ t, rows: b[t] });
    // the step's backfill: the rows main's code wrote read as the v4 handlers write them (a quote of 0x0, a fee of 0)
    expect(a.market!.length).toBeGreaterThan(0);
    expect(a.ticket!.every((r) => (r as { proof_fee: string }).proof_fee === "0")).toBe(true);
  });
});
