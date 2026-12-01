// The site rehearsal (scripts/rehearse-site.sh): the production app build, served by the box from a release staged as
// `deploy.sh production` stages it, behind a local stand-in for Cloudflare's edge (edge.ts), with the box reading an
// anvil fork of chain 4663 where the core, the setup and the first markets were deployed. Chromium visits the real
// hostnames (playwright.site.config.ts maps them to the stand-in and every other name to nowhere); the plain HTTP
// checks connect to 127.0.0.1 themselves, never through DNS, so nothing here can reach a real host.
//
// @live runs with COMING_SOON off (the launch), @closed with it on (before the launch). The script runs @live, restarts
// the box with COMING_SOON on and runs @closed, then off again and runs @live once more.
//
// The page reads the chain from mainnet's public endpoints (its policy names them); here every such call is answered
// from the fork. Turnstile's script gets the same stand-in the e2e suite uses (the box has no Turnstile secret here,
// so no site token: the page runs on the budget for callers without a key, which the script raises).
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const EDGE_PORT = Number(process.env.SITE_EDGE_PORT ?? 8443);
const BOX = `http://127.0.0.1:${process.env.SITE_BOX_PORT ?? 18787}`;
const FORK = process.env.SITE_FORK_RPC ?? "http://127.0.0.1:8557";
const SITE_DIR = process.env.SITE_DIR ?? "";
const WALLET = (process.env.SITE_WALLET ?? "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC").toLowerCase();
const SITE = "https://sagitta.broker";
const API = "https://api.sagitta.broker";
/** Mainnet's public JSON-RPC endpoints, which the production build reads the chain from (build-mode.ts NETWORK_RPCS). */
const CHAIN_HOSTS = new Set(["rpc.mainnet.chain.robinhood.com", "robinhood-rpc.publicnode.com"]);
const OUR_HOSTS = new Set(["sagitta.broker", "www.sagitta.broker", "api.sagitta.broker"]);
const TURNSTILE = "https://challenges.cloudflare.com/**";
/** e2e/csp.e2e.ts's stand-in for Turnstile's script: the explicit-rendering API, answering with Cloudflare's dummy token. */
const FAKE_TURNSTILE = `(() => {
  const onload = new URL(document.currentScript.src).searchParams.get("onload");
  const widgets = {};
  let n = 0;
  window.turnstile = {
    render(el, o) { const id = "w" + ++n; widgets[id] = o; return id; },
    execute(id) { setTimeout(() => widgets[id].callback("XXXX.DUMMY.TOKEN.XXXX"), 20); },
    reset() {},
  };
  if (onload) window[onload]();
})();`;
const CRAWLER = "Mozilla/5.0 (compatible; Twitterbot/1.0)";

test.skip(!process.env.SITE_REHEARSAL, "run by scripts/rehearse-site.sh, which starts the fork, the box and the edge");

type Answer = { status: number; headers: Record<string, string>; body: Buffer; text: string };

/** One request to the edge stand-in on 127.0.0.1, for `host` (Host and SNI): never resolved through DNS. */
function edge(host: string, path: string, o: { method?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { host: "127.0.0.1", port: EDGE_PORT, servername: host, path, method: o.method ?? "GET", headers: { host, "user-agent": "sagitta-site-rehearsal", ...o.headers }, rejectUnauthorized: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
          const body = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers, body, text: body.toString("utf8") });
        });
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error(`${host}${path}: timed out`)));
    req.on("error", reject);
    req.end();
  });
}

/** The evidence line for an answer: status and the headers that matter here. */
function show(label: string, a: Answer): void {
  const pick = ["content-type", "location", "cache-control", "x-sagitta-card", "x-frame-options"].filter((k) => a.headers[k]).map((k) => `${k}: ${a.headers[k]}`);
  const csp = a.headers["content-security-policy"];
  console.log(`  ${label} -> ${a.status}${pick.length ? `; ${pick.join("; ")}` : ""}${csp ? `; csp: ${csp.length > 60 ? `${csp.slice(0, 60)}…` : csp}` : "; no csp"}`);
}

/** The built `_headers`' rule for every path, from the staged release's site/ (what the box serves). */
function builtHeaders(): Record<string, string> {
  expect(SITE_DIR, "SITE_DIR names the staged release's site/").not.toBe("");
  const lines = readFileSync(join(SITE_DIR, "_headers"), "utf8").split("\n");
  const at = lines.findIndex((l) => l.trim() === "/*");
  expect(at).toBeGreaterThanOrEqual(0);
  const out: Record<string, string> = {};
  for (const l of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(l)) break;
    const i = l.indexOf(":");
    out[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  return out;
}

type Market = { market: string; ticker: string; kind: string };

/** The API's markets, asked of api.sagitta.broker through the edge. */
async function apiMarkets(): Promise<Market[]> {
  const a = await edge("api.sagitta.broker", "/api/markets");
  expect(a.status, a.text.slice(0, 200)).toBe(200);
  const body = JSON.parse(a.text) as { chain_id: number; markets: Market[] };
  expect(body.chain_id).toBe(4663);
  return body.markets;
}

/** What the browser reported: policy violations (events and console), other console errors, page errors, blocked hosts. */
type Seen = { events: string[]; csp: string[]; errors: string[]; pageErrors: string[]; blocked: Set<string>; chainCalls: number; api: string[] };

/**
 * The page reaches our three hosts (through the edge), the chain endpoints (answered from the fork) and Turnstile's
 * stand-in, and nothing else: any other request is aborted and its host recorded.
 */
async function watch(page: Page): Promise<Seen> {
  const seen: Seen = { events: [], csp: [], errors: [], pageErrors: [], blocked: new Set(), chainCalls: 0, api: [] };
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    if (OUR_HOSTS.has(host)) return route.continue();
    seen.blocked.add(host);
    return route.abort();
  });
  // registered later, so these win for their hosts
  await page.route(TURNSTILE, (route) => route.fulfill({ contentType: "text/javascript", body: FAKE_TURNSTILE }));
  await page.route(
    (url) => CHAIN_HOSTS.has(url.hostname),
    async (route) => {
      const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, GET, OPTIONS" };
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      seen.chainCalls++;
      const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: route.request().postData() ?? "" });
      return route.fulfill({ status: r.status, headers: { ...cors, "content-type": "application/json" }, body: await r.text() });
    },
  );
  await page.addInitScript(() => {
    localStorage.setItem("onboarded", "1");
    localStorage.setItem("view", "pro");
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => w.__csp.push(`${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} at ${e.sourceFile}:${e.lineNumber}`));
  });
  page.on("console", (m) => {
    if (/content security policy|refused to (load|connect|execute|apply|frame|create)/i.test(m.text())) seen.csp.push(m.text());
    else if (m.type() === "error") seen.errors.push(m.text());
  });
  page.on("pageerror", (e) => seen.pageErrors.push(e.message));
  page.on("response", (r) => {
    if (r.url().startsWith(`${API}/`)) seen.api.push(`${r.status()} ${new URL(r.url()).pathname}`);
  });
  return seen;
}

async function collect(page: Page, seen: Seen): Promise<void> {
  seen.events.push(...(await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])));
}

function report(label: string, seen: Seen): void {
  const apiCalls = [...new Set(seen.api)].sort();
  console.log(`  ${label}: API answers ${apiCalls.join(", ") || "none"}; chain calls answered from the fork ${seen.chainCalls}`);
  console.log(`  ${label}: CSP violations ${seen.events.length + seen.csp.length}; page errors ${seen.pageErrors.length}; other console errors ${seen.errors.length}; hosts blocked ${[...seen.blocked].sort().join(", ") || "none"}`);
  for (const e of [...seen.events, ...seen.csp, ...seen.pageErrors, ...seen.errors]) console.log(`    ${e.slice(0, 300)}`);
}

test.describe("@live COMING_SOON off: the launch", () => {
  test("the board loads its markets from the API, with no CSP violation", async ({ page }) => {
    const markets = await apiMarkets();
    expect(markets.length, "the fork's markets are indexed").toBeGreaterThanOrEqual(7);
    console.log(`  api.sagitta.broker/api/markets: ${markets.length} markets (${markets.map((m) => m.ticker).join(", ")})`);
    const csp = builtHeaders()["content-security-policy"];
    const seen = await watch(page);
    const marketsAnswer = page.waitForResponse((r) => r.url().startsWith(`${API}/api/markets`) && r.status() === 200);
    const res = await page.goto("/");
    expect(res?.status()).toBe(200);
    expect(res?.headers()["content-security-policy"]).toBe(csp);
    await marketsAnswer;
    const table = page.getByRole("table", { name: "Markets" });
    for (const m of markets) await expect(table.getByRole("row", { name: new RegExp(`^${m.ticker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} market`) }).first()).toBeVisible();
    await page.waitForTimeout(3_000);
    await collect(page, seen);
    report("/", seen);
    expect(seen.events, "securitypolicyviolation events").toEqual([]);
    expect(seen.csp, "CSP console messages").toEqual([]);
    expect(seen.pageErrors, "page errors").toEqual([]);
    // the control: the same policy refuses what it should, so the silence above means something
    await page.evaluate(() => {
      new Image().src = "https://blocked.invalid/x.png";
      void fetch("https://blocked.invalid/x").catch(() => {});
    });
    await expect
      .poll(async () => (await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).map((v) => v.split(" ")[0]))
      .toEqual(expect.arrayContaining(["img-src", "connect-src"]));
  });

  test("deep links load through the SPA fallback: /m/<market>, /p/<wallet>, /new, /me", async ({ page }) => {
    const [market] = await apiMarkets();
    const csp = builtHeaders()["content-security-policy"];
    const seen = await watch(page);
    const visit = async (path: string, ready: () => Promise<void>) => {
      const res = await page.goto(path);
      expect(res?.status(), path).toBe(200);
      expect(res?.headers()["content-type"], path).toContain("text/html");
      expect(res?.headers()["content-security-policy"], path).toBe(csp);
      await ready();
      await expect(page.getByText("No such page.")).toHaveCount(0);
      await page.waitForTimeout(1_500);
      await collect(page, seen);
    };
    await visit(`/m/${market!.market}`, async () => {
      await expect(page.getByRole("region", { name: "Take position" })).toBeVisible();
      await expect(page.getByText(market!.ticker).first()).toBeVisible();
    });
    await visit(`/p/${WALLET}`, async () => {
      await expect(page.locator("#positions")).toBeVisible();
    });
    await visit("/new", async () => {
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    });
    await visit("/me", async () => {
      await expect(page.locator("main")).not.toBeEmpty();
    });
    report("deep links", seen);
    expect(seen.events, "securitypolicyviolation events").toEqual([]);
    expect(seen.csp, "CSP console messages").toEqual([]);
    expect(seen.pageErrors, "page errors").toEqual([]);
    // a market's page and a portfolio read the chain themselves (the board reads only the API)
    expect(seen.chainCalls, "chain reads, answered from the fork").toBeGreaterThan(0);
  });

  test("/m/* and /p/* send a crawler the page's own link preview, as the Pages Function did", async () => {
    const markets = await apiMarkets();
    const csp = builtHeaders()["content-security-policy"];
    const og = (html: string, p: string) => new RegExp(`<meta\\s+property="${p}"\\s+content="([^"]*)"`).exec(html)?.[1] ?? null;
    for (const m of markets.slice(0, 3)) {
      const a = await edge("sagitta.broker", `/m/${m.market}`, { headers: { "user-agent": CRAWLER } });
      show(`GET sagitta.broker/m/${m.market} (crawler)`, a);
      expect(a.status).toBe(200);
      expect(a.headers["content-security-policy"]).toBe(csp);
      expect(a.headers["x-sagitta-card"], "the meta came from the API").toBe("api");
      expect(og(a.text, "og:url")).toBe(`${SITE}/m/${m.market}`);
      // the market's own title (og meta.ts marketCopy), not the site card's
      expect(og(a.text, "og:title") ?? "").toContain("UP and DOWN pots");
      expect(og(a.text, "og:image") ?? "").toMatch(/^https:\/\/(api\.)?sagitta\.broker\//);
      expect(a.text).toContain(`<link rel="canonical" href="${SITE}/m/${m.market}" />`);
      expect(a.text, "the shell's own app is still there").toContain('<div id="root">');
      console.log(`    og:title ${JSON.stringify(og(a.text, "og:title"))}; og:image ${og(a.text, "og:image")}`);
    }
    const p = await edge("www.sagitta.broker", `/p/${WALLET}`, { headers: { "user-agent": CRAWLER } });
    show(`GET www.sagitta.broker/p/${WALLET} (crawler)`, p);
    expect(p.status).toBe(200);
    expect(p.headers["content-security-policy"]).toBe(csp);
    expect(["api", "static"]).toContain(p.headers["x-sagitta-card"]);
    expect(og(p.text, "og:url")).toBe(`${SITE}/p/${WALLET}`);
    // the card the preview names is served
    const m = await edge("sagitta.broker", `/m/${markets[0]!.market}`, { headers: { "user-agent": CRAWLER } });
    const image = new URL(og(m.text, "og:image")!);
    const card = await edge(image.hostname, `${image.pathname}${image.search}`, { headers: { "user-agent": CRAWLER } });
    show(`GET ${image.hostname}${image.pathname} (the card)`, card);
    expect(card.status).toBe(200);
    expect(card.headers["content-type"]).toContain("image/png");
  });

  test("_headers (the policy, frame-ancestors 'none' and the companions) is on every answer of the site's hosts", async () => {
    const h = builtHeaders();
    const csp = h["content-security-policy"]!;
    expect(csp).toMatch(/(?:^|; )frame-ancestors 'none'(?:;|$)/);
    const shell = (await edge("sagitta.broker", "/")).text;
    const asset = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(shell)?.[1];
    expect(asset, "the shell names its bundle").toBeTruthy();
    const [market] = await apiMarkets();
    const paths = ["/", "/index.html", asset!, `/m/${market!.market}`, `/p/${WALLET}`, "/new", "/me", "/trade", "/winners", "/no/such/page", "/favicon.svg", "/c/sagitta.png", "/og/site.png", "/api/markets", "/api", "/.well-known/security.txt"];
    for (const host of ["sagitta.broker", "www.sagitta.broker"]) {
      for (const path of paths) {
        for (const method of ["GET", "HEAD"]) {
          const a = await edge(host, path, { method });
          if (method === "GET") show(`${method} ${host}${path}`, a);
          expect(a.headers["content-security-policy"], `${method} ${host}${path}`).toBe(csp);
          for (const k of ["x-frame-options", "x-content-type-options", "referrer-policy"]) expect(a.headers[k], `${method} ${host}${path} ${k}`).toBe(h[k]);
        }
      }
    }
    // a site host answers GET and HEAD only: the refusal is an answer too
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const a = await edge("sagitta.broker", "/", { method });
      show(`${method} sagitta.broker/`, a);
      expect(a.status, method).toBe(405);
      expect(a.headers.allow).toBe("GET, HEAD");
      expect(a.headers["content-security-policy"], `${method} /`).toBe(csp);
      for (const k of ["x-frame-options", "x-content-type-options", "referrer-policy"]) expect(a.headers[k], `${method} / ${k}`).toBe(h[k]);
    }
    // the hashed bundle is cached for a year, everything else revalidated
    expect((await edge("sagitta.broker", asset!)).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect((await edge("sagitta.broker", "/")).headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
  });

  test("/c/sagitta.png is served, /.well-known/security.txt 301s to the docs, /api/* on the apex 308s to the API host", async () => {
    const png = await edge("sagitta.broker", "/c/sagitta.png");
    show("GET sagitta.broker/c/sagitta.png", png);
    expect(png.status).toBe(200);
    expect(png.headers["content-type"]).toContain("image/png");
    expect(png.body.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    for (const host of ["sagitta.broker", "www.sagitta.broker"]) {
      const sec = await edge(host, "/.well-known/security.txt");
      show(`GET ${host}/.well-known/security.txt`, sec);
      expect(sec.status).toBe(301);
      expect(sec.headers.location).toBe("https://docs.sagitta.broker/.well-known/security.txt");
      const api = await edge(host, "/api/markets?limit=5");
      show(`GET ${host}/api/markets?limit=5`, api);
      expect(api.status).toBe(308);
      expect(api.headers.location).toBe(`${API}/api/markets?limit=5`);
      const bare = await edge(host, "/api");
      show(`GET ${host}/api`, bare);
      expect(bare.status).toBe(308);
      expect(bare.headers.location).toBe(`${API}/api`);
    }
  });

  test("the API host answers the API, and unknown paths 404", async () => {
    const health = await edge("api.sagitta.broker", "/health");
    show("GET api.sagitta.broker/health", health);
    expect(health.status).toBe(200);
    const h = JSON.parse(health.text) as { ok: boolean; mode?: string; chain_id?: number };
    expect(h.mode).not.toBe("coming_soon");
    const markets = await edge("api.sagitta.broker", "/api/markets", { headers: { origin: SITE } });
    show("GET api.sagitta.broker/api/markets (Origin: https://sagitta.broker)", markets);
    expect(markets.status).toBe(200);
    expect(markets.headers["content-type"]).toContain("application/json");
    expect(markets.headers["access-control-allow-origin"]).toBeTruthy();
    expect((JSON.parse(markets.text) as { markets: unknown[] }).markets.length).toBeGreaterThanOrEqual(7);
    const [market] = await apiMarkets();
    const page = await edge("api.sagitta.broker", `/api/page?path=${encodeURIComponent(`/m/${market!.market}`)}`);
    show("GET api.sagitta.broker/api/page?path=/m/<market>", page);
    expect(page.status).toBe(200);
    for (const path of ["/api/no-such-route", "/no/such/path", "/api/rpc", "/index.html", "/c/sagitta.png"]) {
      const a = await edge("api.sagitta.broker", path);
      show(`GET api.sagitta.broker${path}`, a);
      expect(a.status, path).toBe(404);
    }
    // a name the tunnel does not route: its catch-all
    expect((await edge("staging.sagitta.broker", "/")).status).toBe(404);
  });
});

test.describe("@closed COMING_SOON on: before the launch", () => {
  test("the site's hosts get the landing page, and every API answer is 401", async ({ page }) => {
    for (const host of ["sagitta.broker", "www.sagitta.broker"]) {
      for (const path of ["/", "/m/anything", "/new", "/api/markets"]) {
        const a = await edge(host, path);
        show(`GET ${host}${path}`, a);
        expect(a.status, `${host}${path}`).toBe(200);
        expect(a.text).toContain('Perps, 24/7. <span class="copper">Zero liquidations.</span>');
        expect(a.headers["content-security-policy"]).toContain("default-src 'none'");
        expect(a.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
        expect(a.headers["x-frame-options"]).toBe("DENY");
      }
      const png = await edge(host, "/c/sagitta.png");
      expect(png.status).toBe(200);
      expect(png.headers["content-type"]).toContain("image/png");
      const sec = await edge(host, "/.well-known/security.txt");
      expect(sec.status).toBe(301);
      expect(sec.headers.location).toBe("https://docs.sagitta.broker/.well-known/security.txt");
      expect((await edge(host, "/", { method: "POST" })).status).toBe(405);
    }
    for (const [method, path] of [
      ["GET", "/health"],
      ["GET", "/api/markets"],
      ["OPTIONS", "/api/markets"],
      ["POST", "/api/session"],
      ["GET", "/no/such/path"],
    ] as const) {
      const a = await edge("api.sagitta.broker", path, { method, headers: method === "OPTIONS" ? { origin: SITE, "access-control-request-method": "GET" } : {} });
      show(`${method} api.sagitta.broker${path}`, a);
      expect(a.status, `${method} ${path}`).toBe(401);
      expect(a.text).toBe("Unauthorized");
    }
    // the box asking itself (loopback, no edge header) is the one request that is not refused: its mode, and its checks
    const own = await fetch(`${BOX}/health`);
    const body = (await own.json()) as { mode?: string; ok?: boolean };
    console.log(`  GET 127.0.0.1/health on the box itself -> ${own.status}; mode ${body.mode}`);
    expect(body.mode).toBe("coming_soon");
    // and the browser sees the landing page, under its own policy, with no violation
    const seen = await watch(page);
    const res = await page.goto("/m/anything");
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Zero liquidations.");
    await collect(page, seen);
    report("landing", seen);
    expect(seen.events).toEqual([]);
    expect(seen.csp).toEqual([]);
  });
});
