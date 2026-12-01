// GET /health's parts beyond the database: the prover's heartbeat (last fetch, post and miss), the signer's sends in
// flight and next nonce, and a module's own part (the indexer's lag and audit), names and numbers only.

import { describe, expect, test } from "bun:test";
import { healthHandler } from "../src/api/health";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import type { KeeperStatus } from "../src/keeper/loop";
import type { ProverHeartbeat } from "../src/keeper/prover";
import type { RpcClient } from "../src/rpc/client";

const NOW = 1_800_000_000_000;

function handler(o: { hb?: ProverHeartbeat | null; prover?: boolean } = {}) {
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  if (o.hb) kv.setJson("prover.heartbeat", o.hb);
  const keeper: KeeperStatus = { running: true, dryRun: false, loopMs: 60_000, rounds: 3, lastRoundAt: NOW, lastOkAt: NOW, healthy: true, chores: ["prove"], lanes: [] };
  return healthHandler({
    config: { revision: "abc", network: "mainnet", chainId: 4663, prover: { enabled: o.prover ?? true } },
    db,
    rpc: { status: () => [{ name: "orbitflare", state: "up", head: 1, headAgeMs: 1_000, queued: 0, inFlight: 0, calls: 1, faults: 0 }] } as unknown as RpcClient,
    keeper: { status: () => keeper },
    backups: { configured: false, last: () => undefined, lastOk: () => undefined },
    startedAt: NOW - 60_000,
    kv,
    signer: { status: () => ({ inFlight: 2, nextNonce: 41, oldestMs: 3_400 }) },
    modules: [{ name: "indexer", health: () => ({ state: "ok", lag_blocks: 3 }) }, { name: "api" }],
    now: () => NOW,
  });
}

const body = async (h: ReturnType<typeof handler>) => (await (await h(new Request("http://box/health"), { url: new URL("http://box/health"), params: {}, ip: "127.0.0.1" })).json()) as Record<string, any>;

describe("/health", () => {
  test("through the edge, or from any other address: the summary only, no upstream, lane, signer or prover detail", async () => {
    const h = handler({ hb: { at: NOW - 1_000, chain_ts: NOW / 1000, markets: 1, open: 0, last_fetch_at: null, last_post_at: null, last_miss: null, misses: 0, base_fee_above_ceiling: true } as unknown as ProverHeartbeat });
    const ask = async (req: Request, ip: string) => (await (await h(req, { url: new URL(req.url), params: {}, ip })).json()) as Record<string, unknown>;
    for (const b of [await ask(new Request("http://box/health", { headers: { "cf-connecting-ip": "203.0.113.9" } }), "127.0.0.1"), await ask(new Request("http://box/health"), "203.0.113.9")]) {
      expect(Object.keys(b).sort()).toEqual(["chain_id", "checks", "network", "ok", "revision", "service", "version"]);
      expect(b.checks).toMatchObject({ db: "ok", keeper: "ok", prover: "ok", indexer: "ok" });
      expect(JSON.stringify(b)).not.toContain("nonce");
    }
    // the box asking itself still gets everything
    expect((await body(h)).keeper.signer.next_nonce).toBe(41);
  });

  test("the prover's last fetch, post and miss; the signer's in-flight count and nonce; the indexer's part", async () => {
    const hb: ProverHeartbeat = {
      at: NOW - 1_000,
      chain_ts: NOW / 1000,
      block: 9,
      markets: 2,
      open: 1,
      last_fetch_at: NOW - 2_000,
      last_post_at: NOW - 5_000,
      last_miss: { oracle: "0x00000000000000000000000000000000000000c1", tau: 123, outcome: "missed", at: NOW - 600_000 },
      misses: 1,
      base_fee_above_ceiling: false,
    };
    const b = await body(handler({ hb }));
    expect(b.checks).toEqual({ db: "ok", rpc: "ok", keeper: "ok", backup: "off", indexer: "ok", prover: "ok" });
    expect(b.prover).toMatchObject({ markets: 2, open_targets: 1, last_fetch_age_s: 2, last_post_age_s: 5, last_miss: { second: 123, outcome: "missed" }, misses_since_start: 1 });
    expect(b.keeper.signer).toEqual({ in_flight: 2, next_nonce: 41, oldest_s: 3 });
    expect(b.indexer).toEqual({ state: "ok", lag_blocks: 3 });
    expect(b.api).toBeUndefined();
  });

  test("a stale heartbeat is a stale prover; no heartbeat yet is starting; no prover is off", async () => {
    const old = { at: NOW - 60_000, chain_ts: 0, block: null, markets: 0, open: 0, last_fetch_at: null, last_post_at: null, last_miss: null, misses: 0, base_fee_above_ceiling: false };
    expect((await body(handler({ hb: old }))).checks.prover).toBe("stale");
    expect((await body(handler({}))).checks.prover).toBe("starting");
    const off = await body(handler({ prover: false }));
    expect(off.checks.prover).toBe("off");
    expect(off.prover).toBeNull();
  });
});
