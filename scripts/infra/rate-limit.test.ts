// infra/pages/rate-limit.ts against a fake Cloudflare API: nothing reaches Cloudflare.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { envValue, RULE, run, type RunIo } from "../../infra/pages/rate-limit";

const TOKEN = "tok_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const ZONE = "0123456789abcdef0123456789abcdef";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "sagitta-rate-limit-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Call = { method: string; url: string; auth: string | null; body: unknown };

/** A Cloudflare API with an http_ratelimit entrypoint holding `rules` (or none, for null). */
function cloudflare(rules: { id: string; ref?: string; description?: string }[] | null, o: { refuse?: boolean } = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ method: init?.method ?? "GET", url, auth: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null });
    const u = new URL(url);
    const ok = (result: unknown) => Response.json({ success: true, result, errors: [] });
    if (u.pathname.endsWith("/zones") && u.searchParams.get("name") === "sagitta.broker") return ok([{ id: ZONE, name: "sagitta.broker" }]);
    if (u.pathname.endsWith("/phases/http_ratelimit/entrypoint") && (init?.method ?? "GET") === "GET") {
      return rules === null ? Response.json({ success: false, errors: [{ code: 10003, message: "not found" }] }, { status: 404 }) : ok({ id: "rs1", rules });
    }
    if (o.refuse) return Response.json({ success: false, errors: [{ code: 20120, message: `bad expression near ${TOKEN}` }] }, { status: 400 });
    return ok({ id: "rs1" });
  };
  return { fetch, calls };
}

function io(fetch: RunIo["fetch"], env: Record<string, string> = { CLOUDFLARE_API_TOKEN: TOKEN }) {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { env: { SAGITTA_ENV_FILE: join(tmp, "none.env"), ...env }, root: tmp, fetch, out: (l: string) => void out.push(l), err: (l: string) => void err.push(l) }, out, err };
}

describe("infra/pages/rate-limit.ts", () => {
  test("the rule: /m/*, /p/* and /api/og only, per IP, verified bots exempt, inside the free plan's fixed 10 s", () => {
    expect(RULE.expression).toContain('starts_with(http.request.uri.path, "/m/")');
    expect(RULE.expression).toContain('starts_with(http.request.uri.path, "/p/")');
    expect(RULE.expression).toContain('http.request.uri.path eq "/api/og"');
    expect(RULE.expression).toContain("not cf.client.bot");
    expect(RULE.ratelimit).toEqual({ characteristics: ["cf.colo.id", "ip.src"], period: 10, requests_per_period: 5, mitigation_timeout: 10 });
    // a client at the cap spends less than half of the 100,000 a day
    expect((RULE.ratelimit.requests_per_period / RULE.ratelimit.period) * 86_400).toBeLessThan(50_000);
  });

  test("a dry run prints the rule and asks nothing, with no token at all", async () => {
    const cf = cloudflare(null);
    const r = io(cf.fetch, {});
    expect(await run(["--dry-run"], r.io)).toBe(0);
    expect(cf.calls).toEqual([]);
    expect(r.out.join("\n")).toContain(RULE.ref);
  });

  test("no rule yet: looks the zone up by name and creates it, the token in the header only and never printed", async () => {
    const cf = cloudflare(null);
    const r = io(cf.fetch);
    expect(await run([], r.io)).toBe(0);
    expect(cf.calls.map((c) => [c.method, new URL(c.url).pathname])).toEqual([
      ["GET", "/client/v4/zones"],
      ["GET", `/client/v4/zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`],
      ["PUT", `/client/v4/zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`],
    ]);
    expect(cf.calls[2]!.body).toEqual({ rules: [RULE] });
    expect(cf.calls.every((c) => c.auth === `Bearer ${TOKEN}` && !c.url.includes(TOKEN))).toBe(true);
    expect([...r.out, ...r.err].join("\n")).not.toContain(TOKEN);
  });

  test("its own rule already there: updated in place; another rule: refused unless --replace", async () => {
    const mine = cloudflare([{ id: "r9", ref: RULE.ref }]);
    expect(await run(["--zone", ZONE], io(mine.fetch).io)).toBe(0);
    expect(mine.calls.at(-1)).toMatchObject({ method: "PATCH", url: `https://api.cloudflare.com/client/v4/zones/${ZONE}/rulesets/rs1/rules/r9`, body: RULE });
    const other = cloudflare([{ id: "r1", description: "something else" }]);
    const refused = io(other.fetch);
    expect(await run(["--zone", ZONE], refused.io)).toBe(1);
    expect(refused.err.join("\n")).toContain('already has a rate-limiting rule ("something else")');
    expect(other.calls.every((c) => c.method === "GET")).toBe(true);
    expect(await run(["--zone", ZONE, "--replace"], io(other.fetch).io)).toBe(0);
    expect(other.calls.at(-1)).toMatchObject({ method: "PUT", body: { rules: [RULE] } });
    const empty = cloudflare([]);
    expect(await run(["--zone", ZONE], io(empty.fetch).io)).toBe(0);
    expect(empty.calls.at(-1)).toMatchObject({ method: "POST", url: `https://api.cloudflare.com/client/v4/zones/${ZONE}/rulesets/rs1/rules` });
  });

  test("Cloudflare's refusal is reported with the token scrubbed; a missing token stops before any request", async () => {
    const cf = cloudflare(null, { refuse: true });
    const r = io(cf.fetch);
    expect(await run(["--zone", ZONE], r.io)).toBe(1);
    expect(r.err.join("\n")).toContain("20120 bad expression near [redacted]");
    const none = cloudflare(null);
    const n = io(none.fetch, {});
    expect(await run([], n.io)).toBe(1);
    expect(n.err.join("\n")).toContain("CLOUDFLARE_API_TOKEN is not set");
    expect(none.calls).toEqual([]);
    expect(await run(["--zone"], io(none.fetch).io)).toBe(64);
  });

  test("values come from the environment, else the env file's last line for that name, quotes stripped", () => {
    const file = join(tmp, "x.env");
    writeFileSync(file, `OTHER=1\nCLOUDFLARE_ZONE_ID="${"a".repeat(32)}"\nCLOUDFLARE_ZONE_ID='${ZONE}'\n`);
    expect(envValue("CLOUDFLARE_ZONE_ID", { env: { SAGITTA_ENV_FILE: file }, root: tmp })).toBe(ZONE);
    expect(envValue("CLOUDFLARE_ZONE_ID", { env: { SAGITTA_ENV_FILE: file, CLOUDFLARE_ZONE_ID: "fromenv" }, root: tmp })).toBe("fromenv");
    expect(envValue("NOPE", { env: { SAGITTA_ENV_FILE: file }, root: tmp })).toBe("");
  });
});
