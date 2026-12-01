// infra/box/dns.ts against an in-process fake of Cloudflare's API: no network. The three names (sagitta.broker, www and
// api) become proxied CNAMEs to the tunnel; the plan is shown first and only --apply writes; nothing but A, AAAA and
// CNAME records at those three names is ever changed; an address is masked and the token never printed; a token without
// the permission is told which one to add.

import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DnsRecord, DNS_EDIT, NAMES, planName, run, shown, tunnelTarget, ZONE_READ } from "../../../infra/box/dns";
import { tempDir } from "./fakes";

const TOKEN = "cf-token-for-dns-tests-0123456789abcdef";
const TUNNEL = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const TARGET = tunnelTarget(TUNNEL);
const BOX_IP = "203.0.113.7";
const ZONE_ID = "023e105f4ecef8ad9ca31a8372d0c353";

const dirs: ReturnType<typeof tempDir>[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});

/** A stand-in .env with the token and the tunnel id. */
function envFile(lines = [`CLOUDFLARE_API_TOKEN=${TOKEN}`, `CLOUDFLARE_TUNNEL_ID=${TUNNEL}`]): string {
  const d = tempDir();
  dirs.push(d);
  const f = join(d.dir, "stand-in.env");
  writeFileSync(f, `${lines.join("\n")}\n`);
  return f;
}

interface Fake {
  records: DnsRecord[];
  calls: { method: string; path: string; body: unknown; auth: string | null }[];
  /** Methods the token may not use: 403 with Cloudflare's authentication error. */
  deny: Set<string>;
  zones: { id: string; name: string }[];
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

function fakeCloudflare(records: Omit<DnsRecord, "id">[]): Fake {
  let next = 1;
  const f: Fake = {
    records: records.map((r): DnsRecord => ({ ...r, id: `rec${next++}` }) as DnsRecord),
    calls: [],
    deny: new Set(),
    zones: [{ id: ZONE_ID, name: "sagitta.broker" }],
    async fetch(url, init = {}) {
      const u = new URL(url);
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      const path = u.pathname.replace(/^\/client\/v4/, "");
      f.calls.push({ method, path: `${path}${u.search}`, body, auth: new Headers(init.headers).get("authorization") });
      const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
      const refuse = () => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }, { status: 403 });
      if (f.deny.has(method) || (f.deny.has("ZONES") && path === "/zones")) return refuse();
      if (path === "/zones") return ok(f.zones.filter((z) => z.name === u.searchParams.get("name")));
      const base = `/zones/${ZONE_ID}/dns_records`;
      if (path === base && method === "GET") return ok(f.records.filter((r) => r.name === u.searchParams.get("name")));
      if (path === base && method === "POST") {
        const rec = { ...(body as DnsRecord), id: `rec${next++}` };
        if (f.records.some((r) => r.name === rec.name && ["A", "AAAA", "CNAME"].includes(r.type))) return Response.json({ success: false, errors: [{ code: 81053, message: "An A, AAAA, or CNAME record with that host already exists." }] }, { status: 400 });
        f.records.push(rec);
        return ok(rec);
      }
      const id = path.startsWith(`${base}/`) ? path.slice(base.length + 1) : null;
      const rec = f.records.find((r) => r.id === id);
      if (rec && method === "PATCH") {
        Object.assign(rec, body);
        return ok(rec);
      }
      if (rec && method === "DELETE") {
        f.records = f.records.filter((r) => r !== rec);
        return ok({ id });
      }
      return Response.json({ success: false, errors: [{ code: 7003, message: "No route" }] }, { status: 404 });
    },
  };
  return f;
}

async function dns(args: string[], fake: Fake, file = envFile()) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { env: { SAGITTA_ENV_FILE: file, CLOUDFLARE_API_BASE: "http://127.0.0.1:9/client/v4" }, root: "/nonexistent", fetch: fake.fetch, out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n"), all: [...out, ...err].join("\n") };
}

const writes = (f: Fake) => f.calls.filter((c) => c.method !== "GET");

/** What a fresh zone looks like before the tunnel: the apex on the box's address, mail at the apex, nothing on www, api elsewhere. */
const BEFORE: Omit<DnsRecord, "id">[] = [
  { type: "A", name: "sagitta.broker", content: BOX_IP, proxied: true },
  { type: "AAAA", name: "sagitta.broker", content: "2001:db8::7", proxied: true },
  { type: "MX", name: "sagitta.broker", content: "route1.mx.cloudflare.net", priority: 10 },
  { type: "TXT", name: "sagitta.broker", content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' },
  { type: "CNAME", name: "api.sagitta.broker", content: "old-target.example.net", proxied: false },
  { type: "CNAME", name: "api-staging.sagitta.broker", content: TARGET, proxied: true },
  { type: "TXT", name: "_dmarc.sagitta.broker", content: '"v=DMARC1; p=none"' },
];

describe("infra/box/dns.ts", () => {
  test("without --apply: the zone, each name's records (addresses masked), the plan, and no write", async () => {
    const fake = fakeCloudflare(BEFORE);
    const r = await dns([], fake);
    expect(r.code, r.all).toBe(0);
    expect(writes(fake)).toEqual([]);
    // only the zone and the three names are read
    expect(fake.calls.map((c) => c.path)).toEqual([
      "/zones?name=sagitta.broker",
      ...NAMES.map((n) => `/zones/${ZONE_ID}/dns_records?name=${n}&per_page=100`),
    ]);
    expect(r.out).toContain(`each name is to be a proxied CNAME to ${TARGET}`);
    expect(r.out).toContain("A     (an IPv4 address, masked)  proxied");
    expect(r.out).toContain("AAAA  (an IPv6 address, masked)  proxied");
    expect(r.out).toContain("MX    route1.mx.cloudflare.net  (kept)");
    expect(r.out).toContain("plan: delete the A record (an IPv4 address, masked)");
    expect(r.out).toContain(`plan: create a CNAME to ${TARGET}, proxied`);
    expect(r.out).toContain("www.sagitta.broker\n  now:  no record");
    expect(r.out).toContain(`plan: rewrite the CNAME (now old-target.example.net, not proxied) to ${TARGET}, proxied`);
    expect(r.out).toContain("plan only, nothing changed: run with --apply to make 5 change(s)");
    // the box's address and the token never appear, though the token went in every request's header
    expect(r.all).not.toContain(BOX_IP);
    expect(r.all).not.toContain("2001:db8");
    expect(r.all).not.toContain(TOKEN);
    expect(fake.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    // nothing about the other names
    expect(r.all).not.toContain("api-staging");
    expect(r.all).not.toContain("_dmarc");
  });

  test("--apply: addresses replaced, the stray CNAME rewritten, mail and other names untouched, checked; a second run changes nothing", async () => {
    const fake = fakeCloudflare(BEFORE);
    const r = await dns(["--apply"], fake);
    expect(r.code, r.all).toBe(0);
    const w = writes(fake).map((c) => `${c.method} ${c.path}`);
    expect(w).toEqual([
      `DELETE /zones/${ZONE_ID}/dns_records/rec1`,
      `DELETE /zones/${ZONE_ID}/dns_records/rec2`,
      `POST /zones/${ZONE_ID}/dns_records`,
      `POST /zones/${ZONE_ID}/dns_records`,
      `PATCH /zones/${ZONE_ID}/dns_records/rec5`,
    ]);
    for (const c of writes(fake).filter((c) => c.method !== "DELETE")) expect(c.body).toMatchObject({ type: "CNAME", content: TARGET, proxied: true, ttl: 1 });
    const at = (name: string) => fake.records.filter((x) => x.name === name).map((x) => `${x.type} ${x.content}${x.proxied ? " proxied" : ""}`).sort();
    expect(at("sagitta.broker")).toEqual([`CNAME ${TARGET} proxied`, "MX route1.mx.cloudflare.net", 'TXT "v=spf1 include:_spf.mx.cloudflare.net ~all"']);
    expect(at("www.sagitta.broker")).toEqual([`CNAME ${TARGET} proxied`]);
    expect(at("api.sagitta.broker")).toEqual([`CNAME ${TARGET} proxied`]);
    expect(at("_dmarc.sagitta.broker")).toEqual(['TXT "v=DMARC1; p=none"']);
    expect(at("api-staging.sagitta.broker")).toEqual([`CNAME ${TARGET} proxied`]);
    for (const n of NAMES) expect(r.out).toContain(`checked: ${n} → ${TARGET}, proxied`);
    expect(r.all).not.toContain(BOX_IP);
    expect(r.all).not.toContain(TOKEN);

    fake.calls.length = 0;
    const again = await dns(["--apply"], fake);
    expect(again.code, again.all).toBe(0);
    expect(writes(fake)).toEqual([]);
    expect(again.out).toContain("nothing to do: the CNAME to the tunnel is there, proxied");
  });

  test("a CNAME cannot sit beside another record under the apex: that name is left alone and named, the rest still done", async () => {
    const fake = fakeCloudflare([{ type: "TXT", name: "www.sagitta.broker", content: '"verify=abc"' }, { type: "A", name: "api.sagitta.broker", content: BOX_IP, proxied: true }]);
    const plan = await dns([], fake);
    expect(plan.code).toBe(1);
    expect(plan.out).toContain("left as it is: www.sagitta.broker holds TXT record(s), which a CNAME cannot sit beside");
    expect(writes(fake)).toEqual([]);
    const r = await dns(["--apply"], fake);
    expect(r.code).toBe(1);
    expect(fake.records.filter((x) => x.name === "www.sagitta.broker").map((x) => x.type)).toEqual(["TXT"]);
    expect(fake.records.filter((x) => x.name === "api.sagitta.broker").map((x) => x.type)).toEqual(["CNAME"]);
  });

  test("a token without DNS edit: the write is refused and the line names the permission to add", async () => {
    const fake = fakeCloudflare(BEFORE);
    fake.deny.add("DELETE").add("POST").add("PATCH");
    const r = await dns(["--apply"], fake);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`the token lacks ${DNS_EDIT}. Add ${DNS_EDIT} in the Cloudflare dashboard`);
    expect(r.err).toContain("Specific zone → sagitta.broker");
    expect(r.all).not.toContain(TOKEN);
  });

  test("a token that cannot see the zone, or read its records: the permissions to add", async () => {
    const none = fakeCloudflare([]);
    none.zones = [];
    const r1 = await dns([], none);
    expect(r1.code).toBe(1);
    expect(r1.err).toContain(`the token sees no zone sagitta.broker: it lacks ${ZONE_READ} on it`);
    const denied = fakeCloudflare([]);
    denied.deny.add("ZONES");
    const r2 = await dns([], denied);
    expect(r2.err).toContain(`the token lacks ${ZONE_READ} (and ${DNS_EDIT})`);
    const noRead = fakeCloudflare([]);
    noRead.deny.add("GET");
    noRead.deny.delete("ZONES");
    const r3 = await dns([], { ...noRead, fetch: async (u, i) => (new URL(u).pathname.endsWith("/zones") ? Response.json({ success: true, result: [{ id: ZONE_ID, name: "sagitta.broker" }] }) : noRead.fetch(u, i)) });
    expect(r3.err).toContain(`the token lacks ${DNS_EDIT}`);
  });

  test("the configuration first: a missing token or tunnel is named (exit 78), a bad argument is usage (exit 64)", async () => {
    const fake = fakeCloudflare([]);
    const noToken = await dns([], fake, envFile([`CLOUDFLARE_TUNNEL_ID=${TUNNEL}`]));
    expect(noToken.code).toBe(78);
    expect(noToken.err).toContain("CLOUDFLARE_API_TOKEN is not set");
    const noTunnel = await dns([], fake, envFile([`CLOUDFLARE_API_TOKEN=${TOKEN}`]));
    expect(noTunnel.code).toBe(78);
    expect(noTunnel.err).toContain("CLOUDFLARE_TUNNEL_ID is not set");
    expect(fake.calls).toEqual([]);
    // --tunnel stands in for the .env line
    const flag = await dns(["--tunnel", TUNNEL], fake, envFile([`CLOUDFLARE_API_TOKEN=${TOKEN}`]));
    expect(flag.code, flag.all).toBe(0);
    for (const args of [["--aply"], ["--tunnel"], ["--tunnel", "--apply"], ["extra"]]) expect((await dns(args, fakeCloudflare([]))).code, args.join(" ")).toBe(64);
    expect((await dns(["--tunnel", "not-a-uuid"], fakeCloudflare([]))).code).toBe(78);
  });

  test("the plan's pieces: masking, and a right CNAME left alone", () => {
    expect(shown({ type: "A", content: BOX_IP })).toBe("(an IPv4 address, masked)");
    expect(shown({ type: "TXT", content: BOX_IP })).toBe("(an IPv4 address, masked)");
    expect(shown({ type: "AAAA", content: "::1" })).toBe("(an IPv6 address, masked)");
    expect(shown({ type: "CNAME", content: TARGET })).toBe(TARGET);
    const right = planName("api.sagitta.broker", [{ id: "1", type: "CNAME", name: "api.sagitta.broker", content: `${TARGET}.`, proxied: true }], TARGET);
    expect(right.actions).toEqual([]);
    const dnsOnly = planName("api.sagitta.broker", [{ id: "1", type: "CNAME", name: "api.sagitta.broker", content: TARGET, proxied: false }], TARGET);
    expect(dnsOnly.actions.map((a) => a.kind)).toEqual(["patch"]);
  });
});
