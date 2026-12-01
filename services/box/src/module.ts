// The seam where the rest of the box plugs in: the indexer (services/indexer), the API port and the OG cards
// (services/og) each arrive as a BoxModule and are listed in modules.ts. A module may bring its own migration
// scope, API routes, keeper chores and a start/stop lifecycle (e.g. the indexer's poll loop).

import type { Database } from "bun:sqlite";
import type { Alerts } from "./alerts/alerts";
import type { Healthchecks } from "./alerts/healthchecks";
import type { Memo } from "./api/memo";
import type { WindowLimiter } from "./api/ratelimit";
import type { Router } from "./api/router";
import type { BoxConfig } from "./config";
import type { Kv } from "./db/schema";
import type { Migration } from "./db/sqlite";
import type { Chore } from "./keeper/loop";
import type { Logger } from "./log";
import type { RpcClient } from "./rpc/client";

export interface BoxDeps {
  config: BoxConfig;
  db: Database;
  kv: Kv;
  /** Shared routing; components bind their priority with bindRpc(rpc, "indexer" | "api"). */
  rpc: RpcClient;
  log: Logger;
  alerts: Alerts;
  healthchecks: Healthchecks;
  /** The API's shared stale-while-revalidate memo. */
  memo: Memo;
  /**
   * The per-IP budget of upstream calls the API routes that read the chain for a caller may spend (POST /api/prove,
   * search). Charged before any of it runs, 429 past it. The RPC itself is never served over HTTP.
   */
  limiter: WindowLimiter;
}

export interface BoxModule {
  /** Also the module's migration scope. */
  name: string;
  migrations?: readonly Migration[];
  routes?(router: Router, deps: BoxDeps): void;
  chores?(deps: BoxDeps): Chore[];
  start?(deps: BoxDeps): void | Promise<void>;
  stop?(): void | Promise<void>;
  /** Its part of /health, under its name (names and numbers only, never a URL or key); null while it is not running. */
  health?(): Record<string, unknown> | null;
}
