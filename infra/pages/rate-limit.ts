// The sagitta.broker zone's one rate-limiting rule (Cloudflare's free plan allows one): a per-IP cap on the two routes
// the app's Pages Function runs for, a market's page (/m/*) and a wallet's (/p/*), so that no single client can spend the
// Functions free tier (100,000 requests a day, across the account), and on the box's share cards (/api/og on the API
// hosts), so that no single client can keep the box drawing cards. Every other page is a static file and costs nothing.
//
//   bun infra/pages/rate-limit.ts [--dry-run] [--zone <zone id>] [--replace]
//
// It creates the rule through the Rulesets API (the zone's http_ratelimit entrypoint), or updates it in place when it is
// already there (matched by its ref). It refuses to touch a zone that holds some other rate-limiting rule unless given
// --replace. --dry-run prints the rule and the call, needs no Cloudflare value and makes no request.
//
// CLOUDFLARE_API_TOKEN (a token with Zone WAF: Edit on the zone, plus Zone: Read when the zone is looked up by name) and,
// optionally, CLOUDFLARE_ZONE_ID come from the environment, else from the repo's .env for those names only
// (SAGITTA_ENV_FILE overrides the path), as infra/pages/deploy.sh reads its values. The token is sent only in the
// Authorization header and is never printed: every line this prints is scrubbed of it. Run it with the owner's go-ahead.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ZONE_NAME = "sagitta.broker";
const API = "https://api.cloudflare.com/client/v4";

/**
 * The rule. Real people load a market's or a wallet's page once and then move around inside the app, which makes no
 * further request to these paths, and a share sheet shows a card or two, so five in ten seconds is far above any
 * person's pace; a client at the cap can spend at
 * most 43,200 Function requests a day. Cloudflare's verified bots (X's, Telegram's, Discord's and Slack's link
 * crawlers among them) are left out, so a burst of shared links still unfurls. The free plan fixes the period and the
 * block at 10 s and counts per IP and Cloudflare data center.
 */
export const RULE = {
  ref: "sagitta_pages_function_cap",
  description: "Pages Function routes (/m/*, /p/*) and share cards (/api/og): at most 5 requests per 10 s per IP; verified bots exempt",
  expression: '(starts_with(http.request.uri.path, "/m/") or starts_with(http.request.uri.path, "/p/") or http.request.uri.path eq "/api/og") and not cf.client.bot',
  action: "block",
  ratelimit: { characteristics: ["cf.colo.id", "ip.src"], period: 10, requests_per_period: 5, mitigation_timeout: 10 },
} as const;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RunIo {
  env: Readonly<Record<string, string | undefined>>;
  /** The repository root, for .env. */
  root: string;
  fetch: Fetch;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** A value from the environment, else the env file's last `NAME=` line, quotes stripped (deploy.sh's env_value). */
export function envValue(name: string, io: Pick<RunIo, "env" | "root">): string {
  const set = io.env[name];
  if (set) return set;
  const file = io.env.SAGITTA_ENV_FILE || join(io.root, ".env");
  if (!existsSync(file)) return "";
  const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith(`${name}=`));
  const last = lines.at(-1);
  return last === undefined ? "" : last.slice(name.length + 1).replace(/^["']/, "").replace(/["']$/, "");
}

interface Envelope<T> {
  success?: boolean;
  result?: T;
  errors?: { code?: number; message?: string }[];
}

export async function run(args: readonly string[], io: RunIo): Promise<number> {
  const dry = args.includes("--dry-run");
  const replace = args.includes("--replace");
  const zoneAt = args.indexOf("--zone");
  const unknown = args.filter((a, i) => !["--dry-run", "--replace", "--zone"].includes(a) && args[i - 1] !== "--zone");
  if (unknown.length || (zoneAt >= 0 && !args[zoneAt + 1])) {
    io.err("usage: bun infra/pages/rate-limit.ts [--dry-run] [--zone <zone id>] [--replace]");
    return 64;
  }
  if (dry) {
    io.out(`rate-limit: dry run; would create or update this rule in ${ZONE_NAME}'s http_ratelimit entrypoint:`);
    io.out(JSON.stringify(RULE, null, 2));
    return 0;
  }
  const token = envValue("CLOUDFLARE_API_TOKEN", io);
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) {
    io.err("rate-limit: CLOUDFLARE_API_TOKEN is not set to an API token (environment or .env)");
    return 1;
  }
  const say = (line: string) => io.out(line.split(token).join("[redacted]"));
  const fail = (line: string) => {
    io.err(line.split(token).join("[redacted]"));
    return 1;
  };
  const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; env: Envelope<T> }> => {
    const res = await io.fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let env: Envelope<T> = {};
    try {
      env = (await res.json()) as Envelope<T>;
    } catch {
      env = {};
    }
    return { status: res.status, env };
  };
  const why = (e: Envelope<unknown>) => (e.errors ?? []).map((x) => `${x.code ?? "?"} ${x.message ?? ""}`.trim()).join("; ") || "no detail";

  let zone = zoneAt >= 0 ? args[zoneAt + 1]! : envValue("CLOUDFLARE_ZONE_ID", io);
  if (!zone) {
    const z = await call<{ id: string; name: string }[]>("GET", `/zones?name=${ZONE_NAME}`);
    const found = z.env.result?.find((r) => r.name === ZONE_NAME);
    if (!z.env.success || !found) return fail(`rate-limit: could not find the zone ${ZONE_NAME} (${why(z.env)}); pass --zone <id> or set CLOUDFLARE_ZONE_ID`);
    zone = found.id;
  }
  if (!/^[0-9a-f]{32}$/i.test(zone)) return fail("rate-limit: the zone id is not 32 hex characters");

  type Ruleset = { id: string; rules?: { id: string; ref?: string; description?: string }[] };
  const entry = await call<Ruleset>("GET", `/zones/${zone}/rulesets/phases/http_ratelimit/entrypoint`);
  if (entry.status === 404) {
    const put = await call("PUT", `/zones/${zone}/rulesets/phases/http_ratelimit/entrypoint`, { rules: [RULE] });
    if (!put.env.success) return fail(`rate-limit: Cloudflare refused the rule (${why(put.env)})`);
    say(`rate-limit: created the rule in ${ZONE_NAME}`);
    return 0;
  }
  if (!entry.env.success || !entry.env.result) return fail(`rate-limit: could not read the zone's rate-limiting rules (${why(entry.env)})`);
  const rs = entry.env.result;
  const rules = rs.rules ?? [];
  const mine = rules.find((r) => r.ref === RULE.ref);
  if (mine) {
    const patch = await call("PATCH", `/zones/${zone}/rulesets/${rs.id}/rules/${mine.id}`, RULE);
    if (!patch.env.success) return fail(`rate-limit: Cloudflare refused the update (${why(patch.env)})`);
    say(`rate-limit: updated the rule in ${ZONE_NAME}`);
    return 0;
  }
  if (rules.length > 0 && !replace) {
    return fail(
      `rate-limit: ${ZONE_NAME} already has a rate-limiting rule ("${rules.map((r) => r.description ?? r.id).join('", "')}"), and the free plan allows one. Nothing was changed; pass --replace to put this one in its place`,
    );
  }
  const write = rules.length > 0 ? await call("PUT", `/zones/${zone}/rulesets/phases/http_ratelimit/entrypoint`, { rules: [RULE] }) : await call("POST", `/zones/${zone}/rulesets/${rs.id}/rules`, RULE);
  if (!write.env.success) return fail(`rate-limit: Cloudflare refused the rule (${why(write.env)})`);
  say(`rate-limit: ${rules.length > 0 ? "replaced the zone's rule with" : "created"} the rule in ${ZONE_NAME}`);
  return 0;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "../..");
  const code = await run(process.argv.slice(2), { env: process.env, root, fetch: (u, i) => fetch(u, i), out: (l) => console.log(l), err: (l) => console.error(l) });
  process.exit(code);
}
