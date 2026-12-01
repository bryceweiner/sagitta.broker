// The boxes' backup buckets on Cloudflare R2, and the lifecycle rule that deletes every object in each 14 days after it
// is written, as the Privacy page says ("each copy is deleted after 14 days"). Run it once from the Mac, before backups
// are switched on, with the owner's go-ahead:
//
//   bun infra/box/r2-setup.ts [--dry-run] [--bucket <name>]
//
// Through Cloudflare's REST API (v4), for each bucket it:
//   1. reads the bucket, and creates it when it is not there;
//   2. reads the bucket's lifecycle rules. When no enabled rule already deletes every object after 14 days, it writes
//      the rules back with this script's rule added. A rule with the same id is replaced, and every other rule is kept
//      as it is (new buckets come with one that aborts unfinished multipart uploads after 7 days). Another rule that
//      deletes objects is kept too, with a warning: it can only make a backup's life shorter, never longer;
//   3. after a write, reads the rules back to check that the 14-day rule is there.
// A second run changes nothing. R2 removes an expired object within about a day of its expiry.
//
// CLOUDFLARE_API_TOKEN (an API token with the account permission "Workers R2 Storage: Edit"; the Mac's, as
// infra/pages/deploy.sh reads it) and this line's ELYSIUM_CLOUDFLARE_ACCOUNT_ID (the account deploy.sh gives this line's
// boxes for their R2 endpoint) come from the repo's .env, the last line for each name with its quotes stripped, as
// infra/box/deploy.sh reads it; SAGITTA_ENV_FILE overrides the path. The process environment is not used for them: Bun
// loads ./.env into it by itself when run from the repo root, which would quietly override SAGITTA_ENV_FILE. The
// buckets are --bucket alone, else each bucket this line's boxes back up to, by the .env names deploy.sh maps onto each
// box's R2_BUCKET (BUCKETS): the API box's ELYSIUM_R2_BUCKET and the keeper box's ELYSIUM_KEEPER_BOX_R2_BUCKET (each
// unset one the box's own default, sagitta-backups), and staging's ELYSIUM_STAGING_R2_BUCKET when the file sets it; the
// plain R2_BUCKET and CLOUDFLARE_ACCOUNT_ID are another line's, never read. Neither value is ever printed: the token
// travels only in the Authorization header, and every line this prints is scrubbed of both. CLOUDFLARE_API_BASE, from
// the environment, points it at another API base (the tests' fake).
//
// --dry-run checks the two variables (by name), prints each call with the account id shown as {account_id}, and makes
// no request. Exit codes: 0 done, 1 Cloudflare refused or could not be reached, 64 bad usage, 78 a missing or
// malformed variable.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_API = "https://api.cloudflare.com/client/v4";
export const DEFAULT_BUCKET = "sagitta-backups";
/** The box's rule for R2_BUCKET (services/box/src/config.ts). */
export const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
/** What docs/site/src/content/docs/privacy.mdx promises for backups. */
export const RETENTION_DAYS = 14;
/** The account this line's boxes back up into (deploy.sh maps it onto each box's CLOUDFLARE_ACCOUNT_ID). */
export const ACCOUNT_VARIABLE = "ELYSIUM_CLOUDFLARE_ACCOUNT_ID";
/**
 * The .env names deploy.sh maps onto each box's R2_BUCKET, in order: the API box's and the keeper box's (each unset one
 * the box's default, DEFAULT_BUCKET), and staging's only when the file names one.
 */
export const BUCKETS = [
  { name: "ELYSIUM_R2_BUCKET", box: "the API box", always: true },
  { name: "ELYSIUM_KEEPER_BOX_R2_BUCKET", box: "the keeper box", always: true },
  { name: "ELYSIUM_STAGING_R2_BUCKET", box: "staging", always: false },
] as const;

/** The rule, in the API's shape; maxAge is in seconds. */
export const RULE = {
  id: "sagitta-delete-after-14-days",
  enabled: true,
  conditions: { prefix: "" },
  deleteObjectsTransition: { condition: { type: "Age", maxAge: RETENTION_DAYS * 86_400 } },
} as const;

const USAGE = "usage: bun infra/box/r2-setup.ts [--dry-run] [--bucket <name>]";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RunIo {
  env: Readonly<Record<string, string | undefined>>;
  /** The repository root, for .env. */
  root: string;
  fetch: Fetch;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** A lifecycle rule as the API returns it; fields this script does not read pass through unchanged. */
export interface LifecycleRule {
  id?: string;
  enabled?: boolean;
  conditions?: { prefix?: string };
  deleteObjectsTransition?: { condition?: { type?: string; maxAge?: number; date?: string } };
  [field: string]: unknown;
}

export interface Step {
  method: "GET" | "POST" | "PUT";
  /** The path under the API base, with the account id as {account_id}. */
  path: string;
  body?: unknown;
  when: string;
}

/** Every call a run may make, in order. A dry run prints these; a real run makes the ones its answers call for. */
export function plan(bucket: string): Step[] {
  const buckets = "/accounts/{account_id}/r2/buckets";
  return [
    { method: "GET", path: `${buckets}/${bucket}`, when: "always: is the bucket there?" },
    { method: "POST", path: buckets, body: { name: bucket }, when: "only when the bucket is not there" },
    { method: "GET", path: `${buckets}/${bucket}/lifecycle`, when: "always: the bucket's lifecycle rules" },
    {
      method: "PUT",
      path: `${buckets}/${bucket}/lifecycle`,
      body: { rules: [RULE] },
      when: `only when no enabled rule already deletes every object after ${RETENTION_DAYS} days; the bucket's other rules go in the same list, unchanged`,
    },
    { method: "GET", path: `${buckets}/${bucket}/lifecycle`, when: "only after the write: read back to check the rule" },
  ];
}

/** True for an enabled rule that deletes every object (empty prefix) at exactly RETENTION_DAYS of age. */
export function isRetentionRule(r: LifecycleRule): boolean {
  const c = r.deleteObjectsTransition?.condition;
  return r.enabled === true && (r.conditions?.prefix ?? "") === "" && c?.type === "Age" && c.maxAge === RULE.deleteObjectsTransition.condition.maxAge;
}

/** The rules to write: this script's rule in place of any rule with its id, every other rule kept as it is. */
export function withRule(rules: readonly LifecycleRule[]): LifecycleRule[] {
  return [...rules.filter((r) => r.id !== RULE.id), RULE];
}

/** The env file's last `NAME=` line, quotes stripped, as deploy.sh's env_value reads it ("" when unset). */
export function envFileValue(name: string, file: string): string {
  if (!existsSync(file)) return "";
  const last = readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.startsWith(`${name}=`))
    .at(-1);
  return last === undefined ? "" : last.slice(name.length + 1).replace(/^["']/, "").replace(/["']$/, "");
}

interface Envelope<T> {
  success?: boolean;
  result?: T;
  errors?: { code?: number; message?: string }[];
}

function apiBase(raw: string | undefined): string | null {
  if (!raw) return DEFAULT_API;
  try {
    const u = new URL(raw);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    if (u.username || u.password || !(u.protocol === "https:" || (u.protocol === "http:" && loopback))) return null;
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export async function run(args: readonly string[], io: RunIo): Promise<number> {
  const dry = args.includes("--dry-run");
  const at = args.indexOf("--bucket");
  const unknown = args.filter((a, i) => !["--dry-run", "--bucket"].includes(a) && args[i - 1] !== "--bucket");
  if (unknown.length || (at >= 0 && (!args[at + 1] || args[at + 1]!.startsWith("--")))) {
    io.err(USAGE);
    return 64;
  }
  const flagBucket = at >= 0 ? args[at + 1]! : null;
  if (flagBucket !== null && !BUCKET_NAME.test(flagBucket)) {
    io.err("r2-setup: --bucket must be a bucket name (3-63 of a-z, 0-9 and -)");
    io.err(USAGE);
    return 64;
  }

  // the configuration, every problem named (never a value) before anything else happens
  const file = io.env.SAGITTA_ENV_FILE || join(io.root, ".env");
  const token = envFileValue("CLOUDFLARE_API_TOKEN", file);
  const account = envFileValue(ACCOUNT_VARIABLE, file);
  const named = BUCKETS.map((b) => ({ ...b, value: envFileValue(b.name, file) }));
  const base = apiBase(io.env.CLOUDFLARE_API_BASE);
  const problems: string[] = [];
  if (!existsSync(file)) problems.push(`no env file at ${file} (set SAGITTA_ENV_FILE to use another)`);
  if (!token) problems.push(`CLOUDFLARE_API_TOKEN is not set in ${file}`);
  else if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) problems.push("CLOUDFLARE_API_TOKEN does not look like an API token");
  if (!account) problems.push(`${ACCOUNT_VARIABLE} is not set in ${file}`);
  else if (!/^[0-9a-f]{32}$/i.test(account)) problems.push(`${ACCOUNT_VARIABLE} must be 32 hex characters`);
  if (flagBucket === null) for (const b of named) if (b.value && !BUCKET_NAME.test(b.value)) problems.push(`${b.name} must be a bucket name (3-63 of a-z, 0-9 and -)`);
  if (base === null) problems.push("CLOUDFLARE_API_BASE must be an https URL (plain http only for localhost)");
  // Problems name variables, never values. Cloudflare's errors and fetch's (which carry the URL) are scrubbed of both;
  // a value too short to be a token is left alone, or it would mangle ordinary words.
  const scrub = (line: string) => {
    let s = token.length >= 8 ? line.split(token).join("[redacted]") : line;
    if (/^[0-9a-f]{32}$/i.test(account)) s = s.replace(new RegExp(account, "gi"), "{account_id}");
    return s;
  };
  if (problems.length) {
    for (const p of problems) io.err(scrub(`r2-setup: ${p}`));
    return 78;
  }
  // each bucket once, in BUCKETS' order, with the boxes that back up to it
  const buckets = new Map<string, string[]>();
  if (flagBucket !== null) buckets.set(flagBucket, ["--bucket"]);
  else for (const b of named) if (b.always || b.value) buckets.set(b.value || DEFAULT_BUCKET, [...(buckets.get(b.value || DEFAULT_BUCKET) ?? []), b.box]);
  const say = (line: string) => io.out(scrub(line));
  const fail = (line: string) => {
    io.err(scrub(line));
    return 1;
  };

  if (dry) {
    say(`r2-setup: dry run: no request is made. CLOUDFLARE_API_TOKEN and ${ACCOUNT_VARIABLE} are set in ${file} (values not shown).`);
    for (const [bucket, boxes] of buckets) {
      say(`r2-setup: API ${base}, bucket ${bucket} (${boxes.join(", ")}). A real run makes these calls, each only as needed:`);
      plan(bucket).forEach((s, i) => {
        say(`  ${i + 1}. ${s.method.padEnd(4)} ${s.path}`);
        say(`     ${s.when}`);
        if (s.body !== undefined) for (const l of JSON.stringify(s.body, null, 2).split("\n")) say(`     ${l}`);
      });
    }
    return 0;
  }

  const call = async <T>(step: Step, body?: unknown): Promise<{ status: number; env: Envelope<T> }> => {
    const send = body ?? step.body;
    let res: Response;
    try {
      res = await io.fetch(`${base}${step.path.replace("{account_id}", account)}`, {
        method: step.method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(send === undefined ? {} : { body: JSON.stringify(send) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      return { status: 0, env: { errors: [{ message: `could not reach the API: ${err instanceof Error ? err.message : String(err)}` }] } };
    }
    let env: Envelope<T> = {};
    try {
      env = (await res.json()) as Envelope<T>;
    } catch {
      env = {};
    }
    return { status: res.status, env };
  };
  const why = (r: { status: number; env: Envelope<unknown> }) =>
    (r.env.errors ?? []).map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim()).join("; ") || `HTTP ${r.status}, no detail`;
  /** One bucket: made when missing, its 14-day rule added when missing, read back. 0 done, 1 refused or unreachable. */
  const setUp = async (bucket: string): Promise<number> => {
    const [getBucket, createBucket, getRules, putRules, readBack] = plan(bucket) as [Step, Step, Step, Step, Step];

    // 1. the bucket
    const found = await call(getBucket);
    if (found.status === 404) {
      const made = await call(createBucket);
      if (!made.env.success) return fail(`r2-setup: Cloudflare refused to create the bucket ${bucket} (${why(made)})`);
      say(`r2-setup: created the bucket ${bucket}`);
    } else if (found.env.success) {
      say(`r2-setup: the bucket ${bucket} is already there`);
    } else {
      return fail(`r2-setup: could not read the bucket ${bucket} (${why(found)})`);
    }

    // 2. the lifecycle rules (a 404 here is read as "no rules": the bucket was just found or made)
    const current = await call<{ rules?: LifecycleRule[] }>(getRules);
    if (current.status !== 404 && !current.env.success) return fail(`r2-setup: could not read the bucket's lifecycle rules (${why(current)})`);
    const rules = current.status === 404 ? [] : (current.env.result?.rules ?? []);
    const others = rules.filter((r) => r.id !== RULE.id);
    for (const r of others) {
      const c = r.deleteObjectsTransition?.condition;
      if (r.enabled !== true || !c || isRetentionRule(r)) continue;
      const what = c.type === "Age" && typeof c.maxAge === "number" ? `after ${+(c.maxAge / 86_400).toFixed(2)} days` : `on ${c.date ?? "a date"}`;
      say(`r2-setup: warning: the rule "${r.id ?? "?"}" also deletes objects (${what}, prefix "${r.conditions?.prefix ?? ""}"); it is kept as it is`);
    }
    const existing = rules.find(isRetentionRule);
    if (existing) {
      say(`r2-setup: the rule "${existing.id ?? "?"}" already deletes every object after ${RETENTION_DAYS} days; nothing to change`);
      return 0;
    }
    const put = await call(putRules, { rules: withRule(rules) });
    if (!put.env.success) return fail(`r2-setup: Cloudflare refused the lifecycle rules (${why(put)})`);
    say(`r2-setup: added the rule "${RULE.id}" (every object is deleted ${RETENTION_DAYS} days after it is written); ${others.length} other rule(s) kept`);

    // 3. read back
    const back = await call<{ rules?: LifecycleRule[] }>(readBack);
    if (!back.env.success) return fail(`r2-setup: could not read the lifecycle rules back (${why(back)})`);
    if (!(back.env.result?.rules ?? []).some(isRetentionRule)) return fail(`r2-setup: the rules read back do not delete objects after ${RETENTION_DAYS} days`);
    say(`r2-setup: checked: ${bucket} deletes every object ${RETENTION_DAYS} days after it is written`);
    return 0;
  };
  for (const bucket of buckets.keys()) {
    const code = await setUp(bucket);
    if (code !== 0) return code;
  }
  return 0;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "../..");
  const code = await run(process.argv.slice(2), { env: process.env, root, fetch: (u, i) => fetch(u, i), out: (l) => console.log(l), err: (l) => console.error(l) });
  process.exit(code);
}
