// Ops on the box: list or revoke free API keys by address or by the part of a key that may be shown (sk_sag_ and 8
// characters). It prints prefixes, addresses and times, never a key or its digest (only digests are stored). Run with
// the service's environment, as src/cli.ts is (README "Run it"), or point it at a database file with --db:
//
//   bun scripts/api-keys.ts list   [--address 0x…] [--prefix sk_sag_xxxxxxxx]
//   bun scripts/api-keys.ts revoke  --address 0x… | --prefix sk_sag_xxxxxxxx
//   bun scripts/api-keys.ts unban   --address 0x…
//
// A revoked key is refused (401) on its next request, and its address is banned: it cannot get a new key (403) until
// `unban`. (An owner who revokes their own key with DELETE /api/keys is not banned.) Exit codes: 0 done, 1 nothing
// matched, 64 bad usage, 78 bad configuration or a database newer than this code.

import { ApiKeys, type KeyRow } from "../src/api/keys";
import { ConfigError, loadConfig } from "../src/config";
import { BOX_MIGRATIONS } from "../src/db/schema";
import { migrate, MigrationError, openDatabase } from "../src/db/sqlite";

const USAGE =
  "usage: bun scripts/api-keys.ts list [--address 0x…] [--prefix sk_sag_xxxxxxxx] | revoke --address 0x… | --prefix sk_sag_xxxxxxxx | unban --address 0x… [--db <box.sqlite>]";

const time = (ms: number | null) => (ms === null ? "-" : new Date(ms).toISOString().slice(0, 16).replace("T", " "));

/** One line per key: what ops needs to recognise it, and nothing that would let anyone use it. */
export function describeKey(k: KeyRow, banned = false): string {
  const state = k.revoked ? `revoked ${time(k.revoked_at)} (${k.revoked_why ?? "?"})` : "active";
  return `${k.prefix}  ${k.address}  ${k.tier}  made ${time(k.created_at)}  last used ${time(k.last_used_at)}  ${state}${banned ? "  address banned" : ""}`;
}

export interface RunIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** The script's work, with the environment and output handed in (the tests' way in). Returns the exit code. */
export function run(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, io: RunIo): number {
  const [cmd, ...rest] = argv;
  const flag = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const address = flag("address");
  const prefix = flag("prefix");
  if (cmd !== "list" && cmd !== "revoke" && cmd !== "unban") {
    io.err(USAGE);
    return 64;
  }
  if (address !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    io.err("--address must be a 0x address");
    return 64;
  }
  if (prefix !== undefined && !/^sk_sag_[A-Za-z0-9_-]{8}$/.test(prefix)) {
    io.err("--prefix must be a key's first 15 characters, sk_sag_ and 8 more (never the whole key)");
    return 64;
  }
  if (cmd === "revoke" && (address === undefined) === (prefix === undefined)) {
    io.err("revoke takes exactly one of --address or --prefix");
    return 64;
  }
  if (cmd === "unban" && (address === undefined || prefix !== undefined)) {
    io.err("unban takes --address");
    return 64;
  }
  let dbPath = flag("db");
  let chainId = 0;
  try {
    const config = loadConfig(env);
    dbPath ??= config.dbPath;
    chainId = config.chainId;
  } catch (err) {
    if (!(err instanceof ConfigError) || dbPath === undefined) {
      io.err(err instanceof Error ? err.message : String(err));
      return 78;
    }
  }
  const db = openDatabase(dbPath!);
  try {
    migrate(db, "box", BOX_MIGRATIONS);
  } catch (err) {
    db.close();
    io.err(`database: ${err instanceof MigrationError ? err.message : String(err)}`);
    return 78;
  }
  try {
    const keys = new ApiKeys({ db, chainId, domain: "", issuePerAddress: 0, issuePerIp: 0, keyLimit: 0, windowMs: 0 });
    const by = { ...(address ? { address } : {}), ...(prefix ? { prefix } : {}) };
    if (cmd === "list") {
      const rows = keys.list(by);
      if (!rows.length) io.err("no keys match");
      for (const r of rows) io.out(describeKey(r, keys.banned(r.address) !== null));
      if (address && !rows.length && keys.banned(address)) io.out(`${address.toLowerCase()}  banned`);
      return 0;
    }
    if (cmd === "unban") {
      if (!keys.unban(address!)) {
        io.err("that address is not banned");
        return 1;
      }
      io.out(`unbanned ${address!.toLowerCase()}: it may get a key again`);
      return 0;
    }
    const { revoked, banned } = keys.revokeBy(by, "ops");
    if (!banned.length) {
      io.err("no key matches: nothing revoked");
      return 1;
    }
    for (const p of revoked) io.out(`revoked ${p}`);
    for (const a of banned) io.out(`banned ${a}: no new key until unban`);
    return 0;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  process.exit(run(process.argv.slice(2), process.env, { out: (l) => console.log(l), err: (l) => console.error(l) }));
}
