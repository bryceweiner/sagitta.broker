// The site's and the API's names on the tunnel (owner, 2026-11-09: the whole site on the box): a proxied CNAME from each
// of sagitta.broker, www.sagitta.broker and api.sagitta.broker to <CLOUDFLARE_TUNNEL_ID>.cfargotunnel.com. Run it from
// the Mac, with the owner's go-ahead for --apply:
//
//   bun infra/box/dns.ts [--apply] [--tunnel <uuid>]
//
// Through Cloudflare's REST API (v4) it looks up the zone sagitta.broker, lists what each of the three names holds now and
// prints it (type and content; an A or AAAA record's address is masked), then the plan for each name. Without --apply
// that is all it does: GETs only. With --apply, for each name:
//   - the CNAME to the tunnel, proxied: nothing;
//   - a CNAME elsewhere, or not proxied: rewritten in place;
//   - A or AAAA records: deleted, then the CNAME created;
//   - nothing: the CNAME created;
//   - any other record (MX, TXT, CAA, ...) is never touched. At the apex it stays beside the CNAME (Cloudflare flattens an
//     apex CNAME); under it (www, api) a CNAME cannot sit beside it, so that name is left as it is, and said so.
// It then reads the three names back and checks each. A second run changes nothing, and no other name is ever touched.
//
// CLOUDFLARE_API_TOKEN (an API token with Zone → DNS → Edit, and Zone → Zone → Read to find the zone, both on
// sagitta.broker) and CLOUDFLARE_TUNNEL_ID come from the repo's .env, the last line for each name with its quotes stripped,
// as deploy.sh and r2-setup.ts read it (SAGITTA_ENV_FILE overrides the path; the process environment is not used for
// them). The token is never printed: it travels only in the Authorization header, and every line is scrubbed of it.
// When Cloudflare refuses for want of a permission, the line says which permission to add. CLOUDFLARE_API_BASE, from the
// environment, points it at another API base (the tests' fake).
//
// Exit codes: 0 the plan shown, or applied and checked; 1 Cloudflare refused, or a name could not be set; 64 bad usage;
// 78 a missing or malformed variable.
import { join } from "node:path";
import { DEFAULT_API, envFileValue } from "./r2-setup";

export const ZONE = "sagitta.broker";
/** The three names, apex first. Nothing else is ever read for a change, let alone changed. */
export const NAMES = ["sagitta.broker", "www.sagitta.broker", "api.sagitta.broker"] as const;
/** What a tunnel's CNAME points at. */
export const tunnelTarget = (id: string) => `${id}.cfargotunnel.com`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The record this script writes carries this comment, so the dashboard says where it came from. */
export const COMMENT = "sagitta-box tunnel (infra/box/dns.ts)";

/** The dashboard's names for what the token needs. */
export const DNS_EDIT = "Zone → DNS → Edit";
export const ZONE_READ = "Zone → Zone → Read";
const HOW = `in the Cloudflare dashboard, My Profile → API Tokens → the token → Edit, with Zone Resources: Include → Specific zone → ${ZONE}`;

const USAGE = "usage: bun infra/box/dns.ts [--apply] [--tunnel <uuid>]";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RunIo {
  env: Readonly<Record<string, string | undefined>>;
  /** The repository root, for .env. */
  root: string;
  fetch: Fetch;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** A DNS record as the API returns it; fields this script does not read pass through. */
export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  [field: string]: unknown;
}

export type Action =
  | { kind: "patch"; id: string; from: DnsRecord }
  | { kind: "delete"; id: string; from: DnsRecord }
  | { kind: "create" };

export interface NamePlan {
  name: string;
  actions: Action[];
  /** Records of other types, never touched. */
  kept: DnsRecord[];
  /** Why the name is left as it is, when a CNAME cannot go there. */
  blocked: string | null;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6 = /^[0-9a-f:]+:[0-9a-f:.]*$/i;

/** A record's content as printed: an address masked, anything else as it is, cut short. */
export function shown(r: Pick<DnsRecord, "type" | "content">): string {
  if (r.type === "A" || IPV4.test(r.content)) return "(an IPv4 address, masked)";
  if (r.type === "AAAA" || IPV6.test(r.content)) return "(an IPv6 address, masked)";
  const c = r.content.replace(/\s+/g, " ");
  return c.length > 80 ? `${c.slice(0, 77)}…` : c;
}

/** What has to change for `name` to be a proxied CNAME to `target`, from what it holds now. */
export function planName(name: string, records: readonly DnsRecord[], target: string): NamePlan {
  const mine = records.filter((r) => r.name.toLowerCase() === name);
  const cname = mine.filter((r) => r.type === "CNAME");
  const addresses = mine.filter((r) => r.type === "A" || r.type === "AAAA");
  const kept = mine.filter((r) => r.type !== "CNAME" && r.type !== "A" && r.type !== "AAAA");
  const apex = name === ZONE;
  if (!apex && kept.length > 0) {
    return { name, actions: [], kept, blocked: `${name} holds ${[...new Set(kept.map((r) => r.type))].join(", ")} record(s), which a CNAME cannot sit beside, and this script never touches: move or remove them in the dashboard first` };
  }
  const right = cname.find((r) => r.content.toLowerCase().replace(/\.$/, "") === target && r.proxied === true);
  if (right) return { name, actions: [], kept, blocked: null };
  if (cname[0]) return { name, actions: [{ kind: "patch", id: cname[0].id, from: cname[0] }], kept, blocked: null };
  return { name, actions: [...addresses.map((r): Action => ({ kind: "delete", id: r.id, from: r })), { kind: "create" }], kept, blocked: null };
}

/** One line per action, for the plan. */
export function describe(plan: NamePlan, target: string): string[] {
  if (plan.blocked) return [`left as it is: ${plan.blocked}`];
  if (!plan.actions.length) return ["nothing to do: the CNAME to the tunnel is there, proxied"];
  return plan.actions.map((a) =>
    a.kind === "patch"
      ? `rewrite the CNAME (now ${shown(a.from)}${a.from.proxied ? "" : ", not proxied"}) to ${target}, proxied`
      : a.kind === "delete"
        ? `delete the ${a.from.type} record ${shown(a.from)}`
        : `create a CNAME to ${target}, proxied`,
  );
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

/** Cloudflare's answer for a token without the permission: 401 or 403, or its authentication error codes. */
const refusedForPermission = (r: { status: number; env: Envelope<unknown> }) =>
  r.status === 401 || r.status === 403 || (r.env.errors ?? []).some((e) => e.code === 10000 || e.code === 9109);

export async function run(args: readonly string[], io: RunIo): Promise<number> {
  const apply = args.includes("--apply");
  const at = args.indexOf("--tunnel");
  const unknown = args.filter((a, i) => !["--apply", "--tunnel"].includes(a) && args[i - 1] !== "--tunnel");
  if (unknown.length || (at >= 0 && (!args[at + 1] || args[at + 1]!.startsWith("--")))) {
    io.err(USAGE);
    return 64;
  }

  const file = io.env.SAGITTA_ENV_FILE || join(io.root, ".env");
  const token = envFileValue("CLOUDFLARE_API_TOKEN", file);
  const tunnel = (at >= 0 ? args[at + 1]! : envFileValue("CLOUDFLARE_TUNNEL_ID", file)).toLowerCase();
  const base = apiBase(io.env.CLOUDFLARE_API_BASE);
  const problems: string[] = [];
  if (!token) problems.push(`CLOUDFLARE_API_TOKEN is not set in ${file}`);
  else if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) problems.push("CLOUDFLARE_API_TOKEN does not look like an API token");
  if (!tunnel) problems.push(`CLOUDFLARE_TUNNEL_ID is not set in ${file} (or pass --tunnel <uuid>)`);
  else if (!UUID.test(tunnel)) problems.push("the tunnel id must be the tunnel's UUID");
  if (base === null) problems.push("CLOUDFLARE_API_BASE must be an https URL (plain http only for localhost)");
  const scrub = (line: string) => (token.length >= 8 ? line.split(token).join("[redacted]") : line);
  if (problems.length) {
    for (const p of problems) io.err(scrub(`dns: ${p}`));
    return 78;
  }
  const say = (line: string) => io.out(scrub(line));
  const fail = (line: string) => {
    io.err(scrub(line));
    return 1;
  };
  const target = tunnelTarget(tunnel);

  const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; env: Envelope<T> }> => {
    let res: Response;
    try {
      res = await io.fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  const permission = (what: string, need: string) => `dns: Cloudflare refused to ${what}: the token lacks ${need}. Add ${need} ${HOW}, then run this again`;

  // 1. the zone
  const zones = await call<{ id: string; name: string }[]>("GET", `/zones?name=${encodeURIComponent(ZONE)}`);
  if (refusedForPermission(zones)) return fail(permission(`list the zone ${ZONE}`, `${ZONE_READ} (and ${DNS_EDIT})`));
  if (!zones.env.success) return fail(`dns: could not look up the zone ${ZONE} (${why(zones)})`);
  const zone = (zones.env.result ?? []).find((z) => z.name === ZONE);
  if (!zone) return fail(`dns: the token sees no zone ${ZONE}: it lacks ${ZONE_READ} on it (add it, and ${DNS_EDIT}, ${HOW}), or the zone is in another account`);
  say(`dns: zone ${ZONE}; each name is to be a proxied CNAME to ${target}`);

  // 2. what each name holds, and the plan
  const list = async (name: string) => call<DnsRecord[]>("GET", `/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
  const plans: NamePlan[] = [];
  for (const name of NAMES) {
    const got = await list(name);
    if (refusedForPermission(got)) return fail(permission(`list ${name}'s records`, DNS_EDIT));
    if (!got.env.success) return fail(`dns: could not list ${name}'s records (${why(got)})`);
    const records = got.env.result ?? [];
    const plan = planName(name, records, target);
    plans.push(plan);
    say(name);
    const mine = records.filter((r) => r.name.toLowerCase() === name);
    if (!mine.length) say("  now:  no record");
    mine.forEach((r, i) => say(`  ${i ? "      " : "now:  "}${r.type.padEnd(6)}${shown(r)}${r.type === "CNAME" || r.type === "A" || r.type === "AAAA" ? (r.proxied ? "  proxied" : "  DNS only") : "  (kept)"}`));
    for (const line of describe(plan, target)) say(`  plan: ${line}`);
  }
  const work = plans.filter((p) => p.actions.length > 0);
  const blocked = plans.filter((p) => p.blocked);
  if (!apply) {
    say(work.length ? `dns: plan only, nothing changed: run with --apply to make ${work.reduce((n, p) => n + p.actions.length, 0)} change(s)` : "dns: nothing to change");
    return blocked.length ? 1 : 0;
  }

  // 3. the changes, name by name: a CNAME rewritten in place, or the addresses deleted and the CNAME created
  const record = (name: string) => ({ type: "CNAME", name, content: target, proxied: true, ttl: 1, comment: COMMENT });
  for (const p of work) {
    for (const a of p.actions) {
      const r =
        a.kind === "patch"
          ? await call("PATCH", `/zones/${zone.id}/dns_records/${a.id}`, record(p.name))
          : a.kind === "delete"
            ? await call("DELETE", `/zones/${zone.id}/dns_records/${a.id}`)
            : await call("POST", `/zones/${zone.id}/dns_records`, record(p.name));
      if (refusedForPermission(r)) return fail(permission(`change ${p.name}`, DNS_EDIT));
      if (!r.env.success) return fail(`dns: Cloudflare refused to change ${p.name} (${why(r)}); ${a.kind === "create" ? "its old address records are already deleted: run this again to create the CNAME" : "nothing more was changed"}`);
      say(`dns: ${p.name}: ${describe({ ...p, actions: [a] }, target)[0]}: done`);
    }
  }

  // 4. read back
  let ok = blocked.length === 0;
  for (const name of NAMES) {
    const back = await list(name);
    if (!back.env.success) return fail(`dns: could not read ${name}'s records back (${why(back)})`);
    const check = planName(name, back.env.result ?? [], target);
    if (check.blocked) continue;
    if (check.actions.length) {
      ok = false;
      say(`dns: ${name} is still not the proxied CNAME to the tunnel`);
    } else say(`dns: checked: ${name} → ${target}, proxied`);
  }
  return ok ? 0 : 1;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "../..");
  const code = await run(process.argv.slice(2), { env: process.env, root, fetch: (u, i) => fetch(u, i), out: (l) => console.log(l), err: (l) => console.error(l) });
  process.exit(code);
}
