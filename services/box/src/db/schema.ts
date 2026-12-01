// The box's own tables (migration scope "box"). The indexer and the API bring their own scopes.

import type { Database } from "bun:sqlite";
import { stringify } from "../util";
import type { Migration } from "./sqlite";

export const BOX_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "kv and keeper rounds",
    up: `
      CREATE TABLE kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE keeper_rounds (
        id INTEGER PRIMARY KEY,
        started_at INTEGER NOT NULL,
        ms INTEGER NOT NULL,
        dry_run INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        chores TEXT NOT NULL
      ) STRICT;

      CREATE INDEX keeper_rounds_started_at ON keeper_rounds (started_at);
    `,
  },
  {
    // the free API keys (api/keys.ts): only each key's SHA-256 digest, never the key. A challenge is stateless (an HMAC
    // of address, purpose and expiry) until it is used; then its nonce is kept until it expires, so it works once.
    // `ip` is the issuing caller's rate-limit key (IPv4, or an IPv6 /64): issues per IP per day are counted here.
    // A ban (an ops revoke) stops an address getting a key until ops lifts it.
    version: 2,
    name: "api keys",
    up: `
      CREATE TABLE api_keys (
        id INTEGER PRIMARY KEY,
        prefix TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        address TEXT NOT NULL,
        ip TEXT NOT NULL,
        tier TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER,
        revoked_why TEXT
      ) STRICT;
      CREATE INDEX api_keys_prefix ON api_keys (prefix);
      CREATE INDEX api_keys_address ON api_keys (address, created_at);
      CREATE INDEX api_keys_ip ON api_keys (ip, created_at);
      CREATE UNIQUE INDEX api_keys_one_active ON api_keys (address) WHERE revoked = 0;

      CREATE TABLE api_key_spent (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX api_key_spent_expires ON api_key_spent (expires_at);

      CREATE TABLE api_key_bans (
        address TEXT PRIMARY KEY,
        banned_at INTEGER NOT NULL,
        why TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    // the keeper runs its chores in lanes (keeper/loop.ts): each recorded round names its lane ("all" for keeper-once)
    version: 3,
    name: "keeper round lanes",
    up: `
      ALTER TABLE keeper_rounds ADD COLUMN lane TEXT NOT NULL DEFAULT 'keeper';
    `,
  },
  {
    // the v4 prover (keeper/prover.ts): each target second this box saw due, per pool oracle, with when it was seen,
    // fetched and posted and how it ended (its fetch-and-post log, which the make-whole check reads); each ticket it
    // saw committed, with the target it waits on; and the make-whole record (keeper/makewhole.ts): every Forfeited the
    // box checked, its eligibility, and the batch that paid it back. Times are unix ms, seconds are unix seconds.
    version: 4,
    name: "v4 prover log and make-whole",
    up: `
      CREATE TABLE proof_target (
        oracle TEXT NOT NULL,
        tau INTEGER NOT NULL,
        kind TEXT NOT NULL,
        markets TEXT NOT NULL,
        tickets INTEGER NOT NULL DEFAULT 0,
        exposure_wei TEXT NOT NULL DEFAULT '0',
        freeze_due INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        fetched_at INTEGER,
        posted_at INTEGER,
        post_tx TEXT,
        ready_at INTEGER,
        poster TEXT,
        outcome TEXT,
        alerts TEXT NOT NULL DEFAULT '',
        error TEXT,
        PRIMARY KEY (oracle, tau)
      ) STRICT;
      CREATE INDEX proof_target_open ON proof_target (outcome, tau);

      CREATE TABLE proof_ticket (
        market TEXT NOT NULL,
        ticket INTEGER NOT NULL,
        oracle TEXT NOT NULL,
        tau INTEGER NOT NULL,
        commit_time INTEGER NOT NULL,
        kind INTEGER NOT NULL,
        side INTEGER NOT NULL,
        amount TEXT NOT NULL,
        recipient TEXT NOT NULL,
        refund_to TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        seen_block INTEGER NOT NULL,
        PRIMARY KEY (market, ticket)
      ) STRICT;
      CREATE INDEX proof_ticket_tau ON proof_ticket (oracle, tau);

      CREATE TABLE make_whole (
        market TEXT NOT NULL,
        ticket INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
        tx_hash TEXT NOT NULL,
        ts INTEGER NOT NULL,
        tau INTEGER,
        owner TEXT,
        recipient TEXT,
        refund_to TEXT NOT NULL,
        eth_to_burn TEXT NOT NULL,
        shares_forfeited TEXT NOT NULL,
        proof_fee TEXT NOT NULL,
        verdict TEXT NOT NULL,
        reason TEXT NOT NULL,
        detail TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        batch TEXT,
        paid_tx TEXT,
        paid_at INTEGER,
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (market, ticket)
      ) STRICT;
      CREATE INDEX make_whole_status ON make_whole (status, ts);
    `,
  },
  {
    // the prover's spend guard (keeper/spend.ts): each post's, no-op's and grid post's gas (receipt gasUsed × price, a
    // reverted one's too; a post with no receipt yet at its gas limit × fee cap, provisional until the receipt corrects it)
    // and each proof fee credited to the keeper, in wei, once per transaction or log (ref), for the rolling hour's net
    // spend; rows older than 2 h are pruned
    version: 5,
    name: "prover spend",
    up: `
      CREATE TABLE prover_spend (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        wei TEXT NOT NULL,
        ref TEXT UNIQUE,
        provisional INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX prover_spend_at ON prover_spend (at);
    `,
  },
];

/** Small runtime state that must survive a restart: the last backup, the chain head, alert throttles. */
export class Kv {
  readonly #get;
  readonly #set;

  constructor(db: Database) {
    this.#get = db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?");
    this.#set = db.query<unknown, [string, string, number]>(
      "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    );
  }

  get(key: string): string | undefined {
    return this.#get.get(key)?.value;
  }

  set(key: string, value: string): void {
    this.#set.run(key, value, Date.now());
  }

  getJson<T>(key: string): T | undefined {
    const v = this.get(key);
    if (v === undefined) return undefined;
    try {
      return JSON.parse(v) as T;
    } catch {
      return undefined;
    }
  }

  setJson(key: string, value: unknown): void {
    this.set(key, stringify(value));
  }
}

/** Forgets spent key challenges once they have expired (an expired one is refused anyway). Returns the number removed. */
export function pruneSpentChallenges(db: Database, now = Date.now()): number {
  return db.query<unknown, [number]>("DELETE FROM api_key_spent WHERE expires_at <= ?").run(now).changes;
}

/** Deletes keeper rounds older than `keepMs`. Returns the number removed. */
export function pruneKeeperRounds(db: Database, keepMs: number, now = Date.now()): number {
  return db.query<unknown, [number]>("DELETE FROM keeper_rounds WHERE started_at < ?").run(now - keepMs).changes;
}
