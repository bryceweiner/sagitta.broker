// GET /health: liveness for the Cloudflare Worker probe and for deploys. 200 while the process and its database
// work, 503 when the database does not answer. The checks report the RPC upstreams, the keeper (ok while every lane's
// last round was good), the backups and, where they run, the indexer (its lag, its last tick, its log audit) and the
// prover (its last fetch, post and miss, from the prove lane's heartbeat), with the signer's sends in flight and its
// next nonce. deploy.sh waits for checks.keeper to be "ok". With COMING_SOON on (the whole box behind the closed front,
// site/front.ts) it also says "mode":"coming_soon"; only the box itself can ask it then.
// Anyone else (any request through the edge) gets the summary only: ok, the build, the network and each check's state.
// The detail (upstreams and heads, the keeper's lanes, the signer, the prover's heartbeat, the modules' parts, the
// backup's time) goes only to the box asking itself (site/front.ts fromBox: a loopback peer with no edge header), as
// deploy.sh and an operator's curl on the box do. Names and states only: no URL, key or chat id.

import type { Database } from "bun:sqlite";
import type { Backups } from "../backup/snapshot";
import { type BoxConfig, VERSION } from "../config";
import type { Kv } from "../db/schema";
import type { KeeperStatus, Signer } from "../keeper/loop";
import type { ProverHeartbeat } from "../keeper/prover";
import type { BoxModule } from "../module";
import type { RpcClient } from "../rpc/client";
import { fromBox } from "../site/front";
import { json, NO_STORE } from "./http";
import type { Handler } from "./router";

export interface HealthDeps {
  config: Pick<BoxConfig, "revision" | "network" | "chainId"> & { prover?: Pick<BoxConfig["prover"], "enabled"> };
  db: Database;
  rpc: RpcClient;
  keeper: { status(): KeeperStatus } | null;
  backups: Pick<Backups, "configured" | "last" | "lastOk">;
  startedAt: number;
  /** The box's kv (the prove lane's heartbeat); none: no prover section. */
  kv?: Pick<Kv, "getJson"> | null;
  /** The keeper's signer (sends in flight, next nonce); none: no signer section. */
  signer?: Pick<Signer, "status"> | null;
  /** Modules with a health() of their own (the indexer), each under its name. */
  modules?: readonly Pick<BoxModule, "name" | "health">[];
  /** "coming_soon" while COMING_SOON closes the front (createBox); none in the live box. */
  mode?: "coming_soon" | null;
  now?: () => number;
}

const DAY_PLUS = 26 * 60 * 60_000;
/** The prove lane finishes a round every second or so: a heartbeat older than this is a stalled prover. */
const PROVER_STALE_MS = 30_000;
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const age = (now: number, ms: number | null | undefined) => (ms ? Math.round((now - ms) / 1000) : null);

export function healthHandler(d: HealthDeps): Handler {
  return (req, ctx) => {
    const detail = fromBox(req, ctx.ip);
    const now = d.now?.() ?? Date.now();
    let db: "ok" | "error" = "ok";
    try {
      d.db.query("SELECT 1").get();
    } catch {
      db = "error";
    }

    const upstreams = d.rpc.status();
    const rpc = upstreams.every((u) => u.state === "up") ? "ok" : upstreams.some((u) => u.state !== "down") ? "degraded" : "down";

    const ks = d.keeper?.status() ?? null;
    let keeper: "off" | "starting" | "ok" | "stale" = "off";
    if (ks) {
      // by time, per lane (keeper/loop.ts): failing once a lane's last good round is older than its staleMs
      if (ks.rounds === 0 && ks.healthy) keeper = "starting";
      else keeper = ks.healthy ? "ok" : "stale";
    }

    let backup: "off" | "pending" | "ok" | "stale" | "failed" = "off";
    const lastOk = d.backups.lastOk();
    if (d.backups.configured) {
      if (d.backups.last()?.status === "failed") backup = "failed";
      else if (!lastOk) backup = "pending";
      else backup = now - lastOk.at <= DAY_PLUS ? "ok" : "stale";
    }

    // the modules' own parts (the indexer: lag, last tick, audit), each under its name
    const parts: Record<string, Record<string, unknown> | null> = {};
    for (const m of d.modules ?? []) {
      if (!m.health) continue;
      try {
        parts[m.name] = m.health();
      } catch {
        parts[m.name] = { state: "error" };
      }
    }
    const indexer = parts.indexer ? String(parts.indexer.state ?? "unknown") : "off";

    // the prove lane's heartbeat (kv "prover.heartbeat", written each round)
    const hb = d.config.prover?.enabled ? (d.kv?.getJson<ProverHeartbeat>("prover.heartbeat") ?? null) : null;
    const prover: "off" | "starting" | "ok" | "stale" = !d.config.prover?.enabled ? "off" : !hb ? "starting" : now - hb.at <= PROVER_STALE_MS ? "ok" : "stale";
    const signer = d.signer?.status?.() ?? null;

    const ok = db === "ok";
    const summary = {
      ok,
      service: "sagitta-box",
      ...(d.mode ? { mode: d.mode } : {}),
      version: VERSION,
      revision: d.config.revision,
      network: d.config.network,
      chain_id: d.config.chainId,
      checks: { db, rpc, keeper, backup, indexer, prover },
    };
    if (!detail) return json(summary, { status: ok ? 200 : 503, cache: NO_STORE });
    return json(
      {
        ...summary,
        uptime_s: Math.floor((now - d.startedAt) / 1000),
        upstreams: upstreams.map((u) => ({
          name: u.name,
          state: u.state,
          head: u.head,
          head_age_s: u.headAgeMs === null ? null : Math.round(u.headAgeMs / 1000),
        })),
        keeper: ks
          ? {
              dry_run: ks.dryRun,
              rounds: ks.rounds,
              last_ok_at: iso(ks.lastOkAt),
              chores: ks.chores,
              // each lane's cadence and health: the send lane, and a lane per watch or scan chore
              lanes: ks.lanes.map((l) => ({ name: l.name, every_s: l.loopMs / 1000, last_ok_at: iso(l.lastOkAt), failed_rounds: l.failedRounds, failing: l.failing })),
              signer: signer ? { in_flight: signer.inFlight, next_nonce: signer.nextNonce, oldest_s: signer.oldestMs === null ? null : Math.round(signer.oldestMs / 1000) } : null,
            }
          : null,
        prover: hb
          ? {
              last_round_at: iso(hb.at),
              markets: hb.markets,
              open_targets: hb.open,
              last_fetch_at: iso(hb.last_fetch_at),
              last_fetch_age_s: age(now, hb.last_fetch_at),
              last_post_at: iso(hb.last_post_at),
              last_post_age_s: age(now, hb.last_post_at),
              last_miss: hb.last_miss ? { second: hb.last_miss.tau, oracle: hb.last_miss.oracle, outcome: hb.last_miss.outcome, at: iso(hb.last_miss.at) } : null,
              misses_since_start: hb.misses ?? 0,
              base_fee_above_ceiling: hb.base_fee_above_ceiling ?? false,
            }
          : null,
        ...parts,
        backup: d.backups.configured ? { last_ok_at: iso(lastOk?.at) } : null,
      },
      { status: ok ? 200 : 503, cache: NO_STORE },
    );
  };
}
