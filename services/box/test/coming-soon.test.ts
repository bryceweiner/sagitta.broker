// COMING_SOON on (owner, 2026-11-09): the closed front over real TCP on 127.0.0.1. The site's hosts get the landing page
// for any path, every other request gets 401 "Unauthorized" (preflights and /health included), and only a /health the
// box asks itself, with no Cloudflare header, reports the mode. Before there is a deployment record or a WATCH_* setup
// (closedOnly) the process is that front alone: it starts with no record, no key and no RPC, opens no database and reads
// no chain. With either, the whole box runs behind the same front (coming-soon-box.test.ts). Nothing leaves 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ELYSIUM_DEPLOYMENT } from "@sagitta/config/deployments/99901";
import { closedOnly, describeConfig, loadConfig } from "../src/config";
import { type ClosedBox, createClosedBox } from "../src/site/closed";
import { closedFront, fromBox, hostOf } from "../src/site/front";
import { ASSET_PREFIX, BRAND_DIR, LANDING_CSP, LANDING_DIR, loadLanding, SECURITY_TXT_URL } from "../src/site/landing";
import { type FakeRpc, fakeRpc, tempDir } from "./fakes";

const ROOT = join(import.meta.dir, "..", "..", "..");
const PAGE = readFileSync(join(LANDING_DIR, "index.html"), "utf8");

let box: ClosedBox;
let official: FakeRpc;
let publicnode: FakeRpc;
let tmp: ReturnType<typeof tempDir>;

beforeAll(() => {
  official = fakeRpc();
  publicnode = fakeRpc();
  tmp = tempDir();
  // the upstreams point at fakes only so the test can see that nothing calls them
  const config = loadConfig({ COMING_SOON: "1", BOX_PORT: "0", BOX_DATA_DIR: tmp.dir, BOX_REVISION: "abc123", ELYSIUM_RPC_URL: official.url, ELYSIUM_PUBLIC_RPC_URL: publicnode.url });
  box = createClosedBox(config);
});

afterAll(async () => {
  await box?.stop();
  official?.stop();
  publicnode?.stop();
  tmp?.cleanup();
});

const at = (path: string, init: RequestInit & { host?: string } = {}) => {
  const { host, ...rest } = init;
  return fetch(`${box.url}${path}`, { ...rest, headers: { ...(host ? { host } : {}), ...(rest.headers as Record<string, string> | undefined) }, redirect: "manual" });
};
const EDGE = { "cf-connecting-ip": "198.51.100.7", "cf-ray": "8f00000000000000-AMS" };

describe("the API host, and any host that is not the site", () => {
  const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
  const PATHS = ["/", "/api", "/api/markets", "/api/session", "/api/og?market=x", "/api/page?path=/", "/api/keys", "/api/prove", "/health", "/not-a-route", "/m/pons", "/_landing/card.png"];
  const HOSTS = ["api.sagitta.broker", "api-staging.sagitta.broker", "unknown.example", "127.0.0.1", "staging.sagitta.broker"];

  test("401 with the plain-text body Unauthorized, whatever the method, path or host, from the edge", async () => {
    for (const host of HOSTS)
      for (const method of METHODS)
        for (const path of PATHS) {
          const body = method === "POST" || method === "PUT" || method === "PATCH" ? "{}" : null;
          const res = await at(path, { method, host, headers: { ...EDGE, "content-type": "application/json" }, body });
          const what = `${method} ${host}${path}`;
          expect(res.status, what).toBe(401);
          expect(await res.text(), what).toBe("Unauthorized");
          expect(res.headers.get("content-type"), what).toBe("text/plain; charset=utf-8");
          expect(res.headers.get("cache-control"), what).toBe("no-store");
          // no CORS grant: a browser on another site learns nothing
          expect(res.headers.get("access-control-allow-origin"), what).toBeNull();
        }
  });

  test("a CORS preflight is refused like everything else", async () => {
    const res = await at("/api/markets", {
      method: "OPTIONS",
      host: "api.sagitta.broker",
      headers: { ...EDGE, origin: "https://sagitta.broker", "access-control-request-method": "GET", "access-control-request-headers": "x-sagitta-site" },
    });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Unauthorized");
    expect(res.headers.get("access-control-allow-methods")).toBeNull();
  });

  test("HEAD: 401 with no body", async () => {
    const res = await at("/api/markets", { method: "HEAD", host: "api.sagitta.broker", headers: EDGE });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("");
  });

  test("/health: from the edge 401 (each Cloudflare header alone is enough); from the box itself the mode", async () => {
    const alone: Record<string, string>[] = [EDGE, { "cf-ray": "8f00000000000000-AMS" }, { "cf-connecting-ip": "198.51.100.7" }, { "cdn-loop": "cloudflare" }, { "x-forwarded-for": "198.51.100.7" }];
    for (const h of alone) {
      const res = await at("/health", { host: "api.sagitta.broker", headers: h });
      expect(res.status, JSON.stringify(h)).toBe(401);
      expect(await res.text()).toBe("Unauthorized");
    }
    // deploy.sh's curl on the box: loopback, no Cloudflare header, any Host
    for (const host of [undefined, "127.0.0.1:8787", "localhost", "api.sagitta.broker"]) {
      const res = await at("/health", host ? { host } : {});
      expect(res.status, String(host)).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const raw = await res.text();
      // the exact text deploy.sh's health check looks for
      expect(raw).toContain('"mode":"coming_soon"');
      expect(JSON.parse(raw)).toMatchObject({ ok: true, service: "sagitta-box", mode: "coming_soon", revision: "abc123", network: "mainnet", chain_id: 99_901, site_hosts: ["sagitta.broker", "www.sagitta.broker"] });
    }
    const head = await at("/health", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    // only GET and HEAD: the box's own POST is refused too
    expect((await at("/health", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await at("/health/", {})).status).toBe(401);
  });

  test("a peer that is not loopback never counts as the box itself", async () => {
    const req = new Request("http://127.0.0.1/health");
    expect(fromBox(req, "127.0.0.1")).toBe(true);
    expect(fromBox(req, "::1")).toBe(true);
    expect(fromBox(req, "::ffff:127.0.0.1")).toBe(true);
    expect(fromBox(req, "10.0.0.5")).toBe(false);
    expect(fromBox(req, "203.0.113.9")).toBe(false);
    expect(fromBox(req, null)).toBe(false);
    expect(fromBox(new Request("http://127.0.0.1/health", { headers: { "cf-ray": "x" } }), "127.0.0.1")).toBe(false);
    const front = closedFront({ hosts: ["sagitta.broker"], landing: loadLanding(), health: () => new Response("ok") });
    expect((await front(new Request("http://127.0.0.1/health"), "203.0.113.9")).status).toBe(401);
  });
});

describe("the site's hosts: the landing page", () => {
  const PAGE_PATHS = ["/", "/m/pons", "/p/0x00000000000000000000000000000000000000aa", "/trade", "/deep/er/path?x=1&y=2", "/api/markets", "/health", "/index.html", "/_landing", "/favicon.ico"];

  test("GET on any path: the page, with its policy, its companions and a short cache", async () => {
    for (const host of ["sagitta.broker", "www.sagitta.broker", "SAGITTA.BROKER", "sagitta.broker:443", "www.sagitta.broker."])
      for (const path of PAGE_PATHS) {
        // from the edge, as every visitor arrives
        const res = await at(path, { host, headers: EDGE });
        const what = `${host}${path}`;
        expect(res.status, what).toBe(200);
        expect(res.headers.get("content-type"), what).toBe("text/html; charset=utf-8");
        expect(res.headers.get("content-security-policy"), what).toBe(LANDING_CSP);
        expect(res.headers.get("x-frame-options"), what).toBe("DENY");
        expect(res.headers.get("x-content-type-options"), what).toBe("nosniff");
        expect(res.headers.get("referrer-policy"), what).toBe("strict-origin-when-cross-origin");
        expect(res.headers.get("cache-control"), what).toBe("public, max-age=60");
        expect(await res.text(), what).toBe(PAGE);
      }
  });

  test("the policy names no origin but the page's own, runs no script, and nobody may frame it", () => {
    expect(LANDING_CSP).not.toMatch(/https?:|\*|'unsafe-|data:|blob:/);
    expect(LANDING_CSP).toContain("default-src 'none'");
    expect(LANDING_CSP).toContain("frame-ancestors 'none'");
    expect(LANDING_CSP).not.toContain("script-src");
  });

  test("HEAD: the page's headers, no body", async () => {
    const res = await at("/m/pons", { method: "HEAD", host: "sagitta.broker" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(LANDING_CSP);
    expect(await res.text()).toBe("");
  });

  test("its own files under the prefix, each with its type; an unknown one is a 404", async () => {
    const want: Record<string, string> = {
      "landing.css": "text/css; charset=utf-8",
      "card.png": "image/png",
      "mark.svg": "image/svg+xml",
      "wordmark.svg": "image/svg+xml",
      "favicon.svg": "image/svg+xml",
      "space-grotesk-700.woff2": "font/woff2",
      "space-mono-400.woff2": "font/woff2",
    };
    for (const [name, type] of Object.entries(want)) {
      const res = await at(`${ASSET_PREFIX}${name}`, { host: "www.sagitta.broker", headers: EDGE });
      expect(res.status, name).toBe(200);
      expect(res.headers.get("content-type"), name).toBe(type);
      expect(res.headers.get("cache-control"), name).toBe("public, max-age=300");
      expect(res.headers.get("x-content-type-options"), name).toBe("nosniff");
      expect(res.headers.get("content-security-policy"), name).toBe(LANDING_CSP);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(readFileSync(join(LANDING_DIR, name))));
    }
    for (const missing of ["nope.css", "index.html", "..%2Fsrc%2Fmain.ts", "ofl-space-grotesk", ""]) {
      const res = await at(`${ASSET_PREFIX}${missing}`, { host: "sagitta.broker" });
      expect(res.status, missing).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("the site's permanent files at /c/ (the $SAGITTA logo Pons stores) and security.txt's redirect, whatever the front shows", async () => {
    const logo = await at("/c/sagitta.png", { host: "sagitta.broker", headers: EDGE });
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/png");
    expect(logo.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await logo.arrayBuffer())).toEqual(new Uint8Array(readFileSync(join(BRAND_DIR, "sagitta.png"))));
    const head = await at("/c/sagitta.png", { method: "HEAD", host: "www.sagitta.broker" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const missing of ["/c/nope.png", "/c/", "/c/..%2Findex.html"]) {
      const res = await at(missing, { host: "sagitta.broker" });
      expect(res.status, missing).toBe(404);
    }
    const txt = await at("/.well-known/security.txt", { host: "sagitta.broker", headers: EDGE });
    expect(txt.status).toBe(301);
    expect(txt.headers.get("location")).toBe(SECURITY_TXT_URL);
    // the API host and any other host still answer 401
    for (const path of ["/c/sagitta.png", "/.well-known/security.txt"]) {
      expect((await at(path, { host: "api.sagitta.broker", headers: EDGE })).status, path).toBe(401);
    }
  });

  test("a release without app/public/c serves no permanent file, and the page still starts", () => {
    const landing = loadLanding(LANDING_DIR, join(LANDING_DIR, "no-such-dir"));
    expect(landing.brand.size).toBe(0);
    expect(landing.serve(new Request("http://sagitta.broker/c/sagitta.png"), new URL("http://sagitta.broker/c/sagitta.png")).status).toBe(404);
  });

  test("any method but GET and HEAD: 405, with Allow", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const res = await at("/", { method, host: "sagitta.broker", headers: EDGE, ...(method === "OPTIONS" || method === "DELETE" ? {} : { body: "x" }) });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("hosts are read from the Host header, without port, case or trailing dot", () => {
    const h = (host: string) => hostOf(new Request("http://x/", { headers: { host } }));
    expect(h("Sagitta.Broker:443")).toBe("sagitta.broker");
    expect(h("www.sagitta.broker.")).toBe("www.sagitta.broker");
    expect(h("[::1]:8787")).toBe("[::1]");
    expect(h("")).toBe("");
  });
});

describe("the closed process", () => {
  test("reads no chain: the upstreams it was given saw no call", async () => {
    await at("/health");
    await at("/", { host: "sagitta.broker" });
    await Bun.sleep(300);
    expect(official.calls).toHaveLength(0);
    expect(publicnode.calls).toHaveLength(0);
  });

  test("writes nothing to its data directory (no database)", () => {
    expect(readdirSync(tmp.dir)).toEqual([]);
  });

  // while the mainnet record is pending (until launch); afterwards main.ts runs the whole box behind the front
  test.skipIf(ELYSIUM_DEPLOYMENT !== null)("starts from main.ts with no deployment record, no key and no RPC configured, and stops on SIGTERM", async () => {
    const dir = tempDir();
    const data = tempDir();
    try {
      const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "..", "src", "main.ts")], {
        cwd: dir.dir,
        // nothing but the switch, a free port and a data directory: no RPC, no key, no Telegram, no R2
        env: { PATH: process.env.PATH ?? "", HOME: dir.dir, COMING_SOON: "1", BOX_PORT: "0", BOX_DATA_DIR: data.dir, BOX_REVISION: "fedcba987654" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = p.stdout.getReader();
      let out = "";
      const deadline = Date.now() + 15_000;
      while (!/box up .*listen=(\S+)/.test(out) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      const listen = /box up .*listen=(\S+)/.exec(out)?.[1];
      expect(listen, out).toBeDefined();
      expect(out).toContain("mode=COMING_SOON");
      const health = await fetch(`http://${listen}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ mode: "coming_soon", revision: "fedcba987654", network: "mainnet" });
      const api = await fetch(`http://${listen}/api/markets`, { headers: { host: "api.sagitta.broker", ...EDGE } });
      expect(api.status).toBe(401);
      const site = await fetch(`http://${listen}/`, { headers: { host: "sagitta.broker", ...EDGE } });
      expect(await site.text()).toBe(PAGE);
      p.kill("SIGTERM");
      expect(await p.exited).toBe(0);
      expect(readdirSync(data.dir)).toEqual([]);
    } finally {
      dir.cleanup();
      data.cleanup();
    }
  });

  test("check-config describes the closed front alone, not the parts it never runs", () => {
    // as before launch: no record (the pending one, held to null here), no WATCH_* setup
    const c = { ...loadConfig({ COMING_SOON: "1" }), deployment: null };
    expect(closedOnly(c)).toBe(true);
    const text = describeConfig(c).join("\n");
    expect(text).toContain("mode         COMING_SOON: the landing page on sagitta.broker www.sagitta.broker, 401 Unauthorized for every other request");
    // deploy.sh greps this line to check the env names the target's chain
    expect(describeConfig(c)).toContain("network      mainnet (chain 99901)");
    expect(text).not.toContain("keeper ");
    // nothing runs, so nothing needs a backup or a check
    if (ELYSIUM_DEPLOYMENT === null) expect(c.gaps).toEqual([]);
    expect(describeConfig(loadConfig({})).find((l) => l.startsWith("mode"))).toContain("live (COMING_SOON off)");
  });

  test("with a WATCH_* setup or a record, COMING_SOON closes only the front: check-config describes the whole box behind it", () => {
    const watch = { WATCH_TIMELOCK: "0x00000000000000000000000000000000000000a1", WATCH_SAFE: "0x00000000000000000000000000000000000000a2", WATCH_REGISTRY: "0x00000000000000000000000000000000000000a3", WATCH_BURNVAULT: "0x00000000000000000000000000000000000000a4", WATCH_FROM_BLOCK: "108325015" };
    const c = loadConfig({ COMING_SOON: "1", ...watch });
    expect(closedOnly(c)).toBe(false);
    const lines = describeConfig(c);
    expect(lines.find((l) => l.startsWith("mode"))).toBe(
      "mode         COMING_SOON: the landing page on sagitta.broker www.sagitta.broker, 401 Unauthorized for every other request (but the box's own /health); behind it, everything below runs as usual",
    );
    expect(lines).toContain("network      mainnet (chain 99901)");
    expect(lines.some((l) => l.startsWith("keeper       on"))).toBe(true);
    // the box behind the front keeps data and runs jobs, so the mainnet safeguards apply again
    expect(c.gaps.length).toBeGreaterThan(0);
  });

  test("COMING_SOON is off unless set, and the keeper box refuses it", () => {
    expect(loadConfig({}).comingSoon).toBe(false);
    expect(loadConfig({ COMING_SOON: "0" }).comingSoon).toBe(false);
    expect(loadConfig({ COMING_SOON: "1" }).comingSoon).toBe(true);
    expect(() => loadConfig({ COMING_SOON: "maybe" })).toThrow(/COMING_SOON: must be 1 or 0/);
    expect(() => loadConfig({ COMING_SOON: "1", BOX_ROLE: "keeper" })).toThrow(/COMING_SOON: the keeper box/);
  });
});

describe("the landing page", () => {
  const files = readdirSync(LANDING_DIR);
  const attr = (re: RegExp) => re.exec(PAGE)?.[1];

  test("says exactly what the owner asked: the mark, the wordmark, the headline, the label and the links", () => {
    // owner, 2026-11-09: "Make sure the landing page says 'Perps, 24/7. Zero liquidations.'"
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(PAGE)?.[1]?.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    expect(h1).toBe("Perps, 24/7. Zero liquidations.");
    expect(PAGE).toMatch(/<p class="label">Coming soon<\/p>/);
    expect(PAGE).toContain('src="/_landing/mark.svg"');
    expect(PAGE).toContain('src="/_landing/wordmark.svg" alt="sagitta.broker"');
    expect(PAGE).toContain('href="https://docs.sagitta.broker"');
    // the X and Telegram links are the site's own (app/src/config.ts)
    const appConfig = readFileSync(join(ROOT, "app", "src", "config.ts"), "utf8");
    const handle = /export const X_HANDLE = "([^"]+)"/.exec(appConfig)?.[1];
    const telegram = /export const TELEGRAM_URL = "([^"]+)"/.exec(appConfig)?.[1];
    expect(handle).toBe("sagittabroker");
    expect(PAGE).toContain(`href="https://x.com/${handle}"`);
    expect(PAGE).toContain(`@${handle}`);
    expect(PAGE).toContain(`href="${telegram}"`);
    // nothing else: no word of the old site, no script, no third-party request
    expect(PAGE).not.toMatch(new RegExp(["10", "0x"].join(""), "i")); // the banned name
    expect(PAGE).not.toMatch(/<script|<iframe|<form|\son\w+=|style=/i);
    const external = [...PAGE.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!).filter((u) => !u.startsWith("/"));
    expect(external.sort()).toEqual(["https://docs.sagitta.broker", "https://sagitta.broker/", `https://x.com/${handle}`, telegram!].sort());
  });

  test("its title, description and share tags, with the card's absolute URL", () => {
    expect(attr(/<title>([^<]+)<\/title>/)).toBe("sagitta.broker — Perps, 24/7. Zero liquidations.");
    expect(attr(/<meta name="description" content="([^"]+)"/)).toBe("Perps, 24/7. Zero liquidations.");
    expect(attr(/<meta property="og:url" content="([^"]+)"/)).toBe("https://sagitta.broker/");
    expect(attr(/<meta property="og:image" content="([^"]+)"/)).toBe("https://sagitta.broker/_landing/card.png");
    expect(attr(/<meta name="twitter:image" content="([^"]+)"/)).toBe("https://sagitta.broker/_landing/card.png");
    expect(attr(/<meta name="twitter:card" content="([^"]+)"/)).toBe("summary_large_image");
    expect(attr(/<meta name="twitter:site" content="([^"]+)"/)).toBe("@sagittabroker");
    expect(attr(/<meta property="og:image:alt" content="([^"]+)"/)).toBeTruthy();
    expect(attr(/<link rel="canonical" href="([^"]+)"/)).toBe("https://sagitta.broker/");
  });

  test("the card is a 1200 × 630 PNG", () => {
    const png = readFileSync(join(LANDING_DIR, "card.png"));
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
  });

  test("every file the page and its stylesheet name is there, and is served", () => {
    const css = readFileSync(join(LANDING_DIR, "landing.css"), "utf8");
    const named = [
      ...[...PAGE.matchAll(/(?:src|href)="\/_landing\/([^"]+)"/g)].map((m) => m[1]!),
      ...[...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]!),
    ];
    expect(named.length).toBeGreaterThan(5);
    const served = loadLanding().files;
    for (const n of named) expect(served.has(n), n).toBe(true);
    // the stylesheet itself reaches no other origin
    expect(css).not.toMatch(/https?:|@import/);
  });

  test("the brand files are the brand kit's, unchanged, and the faces carry their licences", () => {
    for (const f of ["mark.svg", "wordmark.svg", "favicon.svg"]) expect(readFileSync(join(LANDING_DIR, f), "utf8"), f).toBe(readFileSync(join(ROOT, "docs", "brand", f), "utf8"));
    expect(readFileSync(join(LANDING_DIR, "ofl-space-grotesk.txt"), "utf8")).toContain("SIL Open Font License");
    expect(readFileSync(join(LANDING_DIR, "ofl-space-mono.txt"), "utf8")).toContain("SIL Open Font License");
  });

  test("stays small: under 300 KB in all", () => {
    const total = files.reduce((n, f) => n + statSync(join(LANDING_DIR, f)).size, 0);
    expect(total).toBeLessThan(300 * 1024);
  });
});
