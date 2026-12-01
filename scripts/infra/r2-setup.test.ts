// infra/box/r2-setup.ts against a fake Cloudflare API (Bun.serve on 127.0.0.1): nothing reaches Cloudflare.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BUCKET, envFileValue, type LifecycleRule, plan, RETENTION_DAYS, RULE, run, type RunIo } from "../../infra/box/r2-setup";

const REPO = join(import.meta.dir, "..", "..");
const TOKEN = "tok_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "sagitta-r2-setup-"));

/** What R2 gives a new bucket: abort unfinished multipart uploads after 7 days. */
const DEFAULT_RULE: LifecycleRule = { id: "Default Multipart Abort Rule", enabled: true, conditions: { prefix: "" }, abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604_800 } } };

type Call = { method: string; path: string; auth: string | null; body: unknown };

/** A Cloudflare API holding `buckets` (name → lifecycle rules) for ACCOUNT; `refuse` makes every write fail. */
function cloudflare(buckets: Record<string, LifecycleRule[]> = {}, o: { refuse?: boolean } = {}) {
  const state = new Map(Object.entries(buckets));
  const calls: Call[] = [];
  const fail = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
  const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      calls.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization"), body: text ? JSON.parse(text) : null });
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) return fail(403, 10000, "Authentication error");
      const m = /^\/client\/v4\/accounts\/([^/]+)\/r2\/buckets(?:\/([^/]+))?(\/lifecycle)?$/.exec(url.pathname);
      if (!m || m[1] !== ACCOUNT) return fail(404, 7003, "Could not route to the requested path");
      const [, , name, lifecycle] = m;
      if (!name && req.method === "POST") {
        if (o.refuse) return fail(400, 10004, `bucket refused for account ${ACCOUNT} using ${TOKEN}`);
        const body = JSON.parse(text) as { name: string };
        state.set(body.name, [DEFAULT_RULE]);
        return ok({ name: body.name, creation_date: "2026-11-07T00:00:00Z", location: "WEUR", storage_class: "Standard" });
      }
      if (!name || !state.has(name)) return fail(404, 10006, "The specified bucket does not exist.");
      if (!lifecycle && req.method === "GET") return ok({ name, creation_date: "2026-11-01T00:00:00Z", location: "WEUR", storage_class: "Standard" });
      if (lifecycle && req.method === "GET") return ok({ rules: state.get(name) });
      if (lifecycle && req.method === "PUT") {
        if (o.refuse) return fail(400, 10040, `invalid lifecycle for account ${ACCOUNT.toUpperCase()} (${TOKEN})`);
        state.set(name, (JSON.parse(text) as { rules: LifecycleRule[] }).rules);
        return ok({});
      }
      return fail(405, 10000, "method not allowed");
    },
  });
  return { base: `http://127.0.0.1:${server.port}/client/v4`, calls, state, stop: () => server.stop(true) };
}
const fakes: { stop(): void }[] = [];
afterAll(() => {
  for (const f of fakes) f.stop();
  rmSync(tmp, { recursive: true, force: true });
});
function fake(...a: Parameters<typeof cloudflare>) {
  const f = cloudflare(...a);
  fakes.push(f);
  return f;
}

let files = 0;
function envFile(body: string): string {
  const f = join(tmp, `env-${files++}`);
  writeFileSync(f, body);
  return f;
}
const GOOD_ENV = `CLOUDFLARE_API_TOKEN="${TOKEN}"\nELYSIUM_CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\n`;

function io(base: string, file = envFile(GOOD_ENV), env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const r: RunIo = {
    env: { SAGITTA_ENV_FILE: file, CLOUDFLARE_API_BASE: base, ...env },
    root: tmp,
    fetch: (u, i) => fetch(u, i),
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  };
  return { io: r, out, err, all: () => [...out, ...err].join("\n") };
}
const routes = (calls: Call[]) => calls.map((c) => `${c.method} ${c.path.replace(`/client/v4/accounts/${ACCOUNT}`, "")}`);
const secretFree = (s: string) => !s.includes(TOKEN) && !s.toLowerCase().includes(ACCOUNT);

describe("infra/box/r2-setup.ts", () => {
  test("the rule is Cloudflare's documented shape and matches the Privacy page's 14 days", () => {
    expect(RULE).toEqual({ id: RULE.id, enabled: true, conditions: { prefix: "" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: 1_209_600 } } });
    expect(RETENTION_DAYS).toBe(14);
    const privacy = readFileSync(join(REPO, "docs/site/src/content/docs/privacy.mdx"), "utf8").replace(/\s+/g, " ");
    expect(privacy).toContain(`each copy is deleted after ${RETENTION_DAYS} days`);
  });

  test("a dry run checks the variables, prints every call with the account redacted, and makes no request", async () => {
    const cf = fake();
    const r = io(cf.base);
    expect(await run(["--dry-run"], r.io)).toBe(0);
    expect(cf.calls).toEqual([]);
    const text = r.all();
    for (const s of plan(DEFAULT_BUCKET)) expect(text).toContain(`${s.method.padEnd(4)} ${s.path}`);
    expect(text).toContain("/accounts/{account_id}/r2/buckets/sagitta-backups/lifecycle");
    expect(text).toContain('"maxAge": 1209600');
    expect(text).toContain('"name": "sagitta-backups"');
    expect(secretFree(text)).toBe(true);
  });

  test("a fresh account: creates the bucket, adds the rule beside the default one, reads it back", async () => {
    const cf = fake();
    const r = io(cf.base);
    expect(await run([], r.io)).toBe(0);
    expect(routes(cf.calls)).toEqual([
      "GET /r2/buckets/sagitta-backups",
      "POST /r2/buckets",
      "GET /r2/buckets/sagitta-backups/lifecycle",
      "PUT /r2/buckets/sagitta-backups/lifecycle",
      "GET /r2/buckets/sagitta-backups/lifecycle",
    ]);
    expect(cf.calls[1]!.body).toEqual({ name: "sagitta-backups" });
    expect(cf.calls[3]!.body).toEqual({ rules: [DEFAULT_RULE, RULE] });
    expect(cf.state.get("sagitta-backups")).toEqual([DEFAULT_RULE, RULE]);
    // the token only in the header, never in a URL or the output
    expect(cf.calls.every((c) => c.auth === `Bearer ${TOKEN}` && !c.path.includes(TOKEN))).toBe(true);
    expect(r.out.join("\n")).toContain("created the bucket sagitta-backups");
    expect(r.out.join("\n")).toContain("checked: sagitta-backups deletes every object 14 days after it is written");
    expect(secretFree(r.all())).toBe(true);

    // a second run reads and changes nothing
    cf.calls.length = 0;
    const again = io(cf.base);
    expect(await run([], again.io)).toBe(0);
    expect(routes(cf.calls)).toEqual(["GET /r2/buckets/sagitta-backups", "GET /r2/buckets/sagitta-backups/lifecycle"]);
    expect(again.out.join("\n")).toContain("nothing to change");
  });

  test("existing rules: other rules are kept, its own id is replaced, an equivalent rule made in the dashboard is enough", async () => {
    const old: LifecycleRule = { id: "old logs", enabled: true, conditions: { prefix: "logs/" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: 30 * 86_400 } } };
    const stale: LifecycleRule = { id: RULE.id, enabled: false, conditions: { prefix: "" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: 86_400 } } };
    const cf = fake({ "sagitta-backups": [DEFAULT_RULE, stale, old] });
    const r = io(cf.base);
    expect(await run([], r.io)).toBe(0);
    expect(routes(cf.calls)).toEqual(["GET /r2/buckets/sagitta-backups", "GET /r2/buckets/sagitta-backups/lifecycle", "PUT /r2/buckets/sagitta-backups/lifecycle", "GET /r2/buckets/sagitta-backups/lifecycle"]);
    expect(cf.calls[2]!.body).toEqual({ rules: [DEFAULT_RULE, old, RULE] });
    expect(r.out.join("\n")).toContain('warning: the rule "old logs" also deletes objects (after 30 days, prefix "logs/"); it is kept as it is');
    expect(r.out.join("\n")).toContain("2 other rule(s) kept");

    const dashboard: LifecycleRule = { id: "Delete after 14 days", enabled: true, conditions: { prefix: "" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: 1_209_600 } } };
    const made = fake({ "sagitta-backups": [DEFAULT_RULE, dashboard] });
    const m = io(made.base);
    expect(await run([], m.io)).toBe(0);
    expect(made.calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(m.out.join("\n")).toContain('the rule "Delete after 14 days" already deletes every object after 14 days');

    // a 14-day rule on a prefix only, or switched off, does not count
    const partial = fake({ "sagitta-backups": [{ ...dashboard, conditions: { prefix: "box/" } }, { ...dashboard, id: "off", enabled: false }] });
    expect(await run([], io(partial.base).io)).toBe(0);
    expect(partial.calls.map((c) => c.method)).toContain("PUT");
  });

  test("--bucket alone, else every bucket this line's boxes back up to, by this line's names; a bad name is refused before any request", async () => {
    const cf = fake({ "box-two": [] });
    expect(await run(["--bucket", "box-two"], io(cf.base).io)).toBe(0);
    expect(cf.calls[0]!.path).toEndWith("/r2/buckets/box-two");
    // both boxes in one bucket: set up once; the plain R2_BUCKET (another line's) is never read
    const fromFile = fake({ "from-file": [] });
    expect(await run([], io(fromFile.base, envFile(`${GOOD_ENV}R2_BUCKET=another-lines-bucket\nELYSIUM_R2_BUCKET=from-file\nELYSIUM_KEEPER_BOX_R2_BUCKET=from-file\n`)).io)).toBe(0);
    expect(new Set(routes(fromFile.calls).map((r) => r.split("/")[3]))).toEqual(new Set(["from-file"]));
    // the keeper box's own, and staging's when named: each set up in turn; an unset one is the boxes' default
    const three = fake({ "ely-api": [], "ely-keeper": [], "ely-staging": [] });
    const r = io(three.base, envFile(`${GOOD_ENV}ELYSIUM_R2_BUCKET=ely-api\nELYSIUM_KEEPER_BOX_R2_BUCKET=ely-keeper\nELYSIUM_STAGING_R2_BUCKET=ely-staging\n`));
    expect(await run([], r.io)).toBe(0);
    expect(three.calls.filter((c) => c.method === "GET" && !c.path.endsWith("/lifecycle")).map((c) => c.path.split("/").at(-1))).toEqual(["ely-api", "ely-keeper", "ely-staging"]);
    expect([...three.state.values()].every((rules) => rules.some((x) => x.id === RULE.id))).toBe(true);
    const keeperDefault = fake({ "ely-api": [] });
    expect(await run([], io(keeperDefault.base, envFile(`${GOOD_ENV}ELYSIUM_R2_BUCKET=ely-api\n`)).io)).toBe(0);
    expect([...keeperDefault.state.keys()]).toEqual(["ely-api", DEFAULT_BUCKET]);
    const dry = io(keeperDefault.base, envFile(`${GOOD_ENV}ELYSIUM_R2_BUCKET=ely-api\n`));
    expect(await run(["--dry-run"], dry.io)).toBe(0);
    expect(dry.all()).toContain("bucket ely-api (the API box)");
    expect(dry.all()).toContain(`bucket ${DEFAULT_BUCKET} (the keeper box)`);

    const none = fake();
    for (const args of [["--bucket", "Bad_Name"], ["--bucket"], ["--bucket", "--dry-run"], ["--force"]]) {
      const r = io(none.base);
      expect(await run(args, r.io)).toBe(64);
      expect(r.err.join("\n")).toContain("usage: bun infra/box/r2-setup.ts");
    }
    const badFile = io(none.base, envFile(`${GOOD_ENV}ELYSIUM_KEEPER_BOX_R2_BUCKET=x\n`));
    expect(await run([], badFile.io)).toBe(78);
    expect(badFile.err.join("\n")).toContain("ELYSIUM_KEEPER_BOX_R2_BUCKET must be a bucket name");
    expect(none.calls).toEqual([]);
  });

  test("Cloudflare's refusal: exit 1 with its codes, the token and account id scrubbed from every line", async () => {
    const cf = fake({}, { refuse: true });
    const r = io(cf.base);
    expect(await run([], r.io)).toBe(1);
    expect(r.err.join("\n")).toContain("refused to create the bucket sagitta-backups (10004 bucket refused for account {account_id} using [redacted])");
    expect(secretFree(r.all())).toBe(true);

    const lifecycle = fake({ "sagitta-backups": [] }, { refuse: true });
    const l = io(lifecycle.base);
    expect(await run([], l.io)).toBe(1);
    expect(l.err.join("\n")).toContain("refused the lifecycle rules (10040 invalid lifecycle for account {account_id} ([redacted]))");
    expect(secretFree(l.all())).toBe(true);

    // a wrong token: the API's 403 is reported, not mistaken for a missing bucket
    const wrong = fake();
    const w = io(wrong.base, envFile(`CLOUDFLARE_API_TOKEN=tok_wrongwrongwrongwrongwrong\nELYSIUM_CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\n`));
    expect(await run([], w.io)).toBe(1);
    expect(w.err.join("\n")).toContain("could not read the bucket sagitta-backups (10000 Authentication error)");
    expect(wrong.calls.map((c) => c.method)).toEqual(["GET"]);

    // nothing listening: the fetch error carries the URL, which carries the account id
    const gone = cloudflare();
    gone.stop();
    const g = io(gone.base);
    expect(await run([], g.io)).toBe(1);
    expect(g.err.join("\n")).toContain("could not reach the API");
    expect(secretFree(g.all())).toBe(true);
  });

  test("missing or malformed variables: exit 78 naming each one, no request, dry run or not", async () => {
    const cf = fake();
    for (const args of [[], ["--dry-run"]]) {
      const empty = io(cf.base, envFile("OTHER=1\n"));
      expect(await run(args, empty.io)).toBe(78);
      expect(empty.err.join("\n")).toContain("CLOUDFLARE_API_TOKEN is not set");
      expect(empty.err.join("\n")).toContain("ELYSIUM_CLOUDFLARE_ACCOUNT_ID is not set");
    }
    // the plain CLOUDFLARE_ACCOUNT_ID is another line's account: never taken for this line's
    const plain = io(cf.base, envFile(`CLOUDFLARE_API_TOKEN=${TOKEN}\nCLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\n`));
    expect(await run([], plain.io)).toBe(78);
    expect(plain.err.join("\n")).toContain("ELYSIUM_CLOUDFLARE_ACCOUNT_ID is not set");
    const noFile = io(cf.base, join(tmp, "absent.env"));
    expect(await run([], noFile.io)).toBe(78);
    expect(noFile.err.join("\n")).toContain("no env file at");
    const bad = io(cf.base, envFile(`CLOUDFLARE_API_TOKEN=short\nELYSIUM_CLOUDFLARE_ACCOUNT_ID=${TOKEN}\n`));
    expect(await run([], bad.io)).toBe(78);
    expect(bad.err).toEqual(["r2-setup: CLOUDFLARE_API_TOKEN does not look like an API token", "r2-setup: ELYSIUM_CLOUDFLARE_ACCOUNT_ID must be 32 hex characters"]);
    const base = io("http://api.example.com/client/v4");
    expect(await run([], base.io)).toBe(78);
    expect(base.err.join("\n")).toContain("CLOUDFLARE_API_BASE must be an https URL");
    expect(cf.calls).toEqual([]);
  });

  test("values come from the env file only (last line, quotes stripped), never from the process environment", async () => {
    const file = envFile(`CLOUDFLARE_ACCOUNT_ID="${"a".repeat(32)}"\nCLOUDFLARE_ACCOUNT_ID='${ACCOUNT}'\n`);
    expect(envFileValue("CLOUDFLARE_ACCOUNT_ID", file)).toBe(ACCOUNT);
    expect(envFileValue("NOPE", file)).toBe("");
    expect(envFileValue("NOPE", join(tmp, "absent.env"))).toBe("");
    const cf = fake();
    const r = io(cf.base, envFile("OTHER=1\n"), { CLOUDFLARE_API_TOKEN: TOKEN, ELYSIUM_CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
    expect(await run(["--dry-run"], r.io)).toBe(78);
  });

  test("the CLI: --dry-run exits 0 and prints no value; a missing variable exits 78", () => {
    const cf = fake();
    const cli = (file: string) => {
      const p = Bun.spawnSync(["bun", "--no-env-file", join(REPO, "infra/box/r2-setup.ts"), "--dry-run"], {
        cwd: tmp,
        env: { PATH: process.env.PATH ?? "", HOME: tmp, SAGITTA_ENV_FILE: file, CLOUDFLARE_API_BASE: cf.base },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: p.exitCode, text: p.stdout.toString() + p.stderr.toString() };
    };
    const ok = cli(envFile(GOOD_ENV));
    expect(ok.code).toBe(0);
    expect(ok.text).toContain("dry run: no request is made");
    expect(secretFree(ok.text)).toBe(true);
    const missing = cli(envFile(`CLOUDFLARE_API_TOKEN=${TOKEN}\n`));
    expect(missing.code).toBe(78);
    expect(missing.text).toContain("ELYSIUM_CLOUDFLARE_ACCOUNT_ID is not set");
    expect(secretFree(missing.text)).toBe(true);
    expect(cf.calls).toEqual([]);
  });
});
