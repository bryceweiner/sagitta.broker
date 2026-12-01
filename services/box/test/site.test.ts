// COMING_SOON off: the live box over real TCP, with a fixture app build as the release's site/. The API host answers as
// it always has; the site's hosts get the build as Cloudflare Pages would serve it (files, Pages' route matching, the
// single-page fallback, `_redirects`, `_headers` on every answer) and, on a market's or a wallet's page, the same link
// preview the Pages Function writes (app/edge/cards.ts, held side by side below). Without a build, the landing page.
// Staging and the keeper box serve no site. Nothing leaves 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cardsMiddleware, forgetHeld } from "../../../app/edge/cards";
import { json } from "../src/api/http";
import { type Box, createBox } from "../src/app";
import { loadConfig } from "../src/config";
import { silentLogger } from "../src/log";
import type { BoxModule } from "../src/module";
import { headersForAll as boxHeadersForAll, IMMUTABLE, loadAppBuild, parseRedirects, previewRoutes, redirectFor, resolveFile, REVALIDATE } from "../src/site/files";
import { LANDING_CSP, LANDING_DIR } from "../src/site/landing";
import { previewPage } from "../src/site/preview";
import { PAGE_CACHE } from "@sagitta/og/meta";
import { headersFile, headersForAll as appHeadersForAll } from "../../../app/scripts/build-mode";
import { fakeRpc, type FakeRpc, tempDir } from "./fakes";

const ROOT = join(import.meta.dir, "..", "..", "..");
const POLICY = "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-ancestors 'none'";

/** The real shell's head (app/index.html), with the build's policy meta, as a production build writes it. */
function shellHtml(): string {
  return readFileSync(join(ROOT, "app", "index.html"), "utf8")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(\s*)<title>/, `$1<meta name="sagitta:csp" content="${POLICY}" />$1<title>`)
    .replace('<script type="module" src="/src/main.tsx"></script>', '<script type="module" src="/assets/index-abc123.js"></script>');
}

function fixtureBuild(dir: string): void {
  const files: Record<string, string> = {
    "index.html": shellHtml(),
    "trade.html": "<!doctype html><title>trade</title>",
    "404/index.html": "<!doctype html><title>not found</title>",
    "assets/index-abc123.js": "console.log('app');\n",
    "og/site.png": "png-bytes",
    "cli/sagitta.mjs": "export {};\n",
    _headers: headersFile(POLICY, { noindex: false }),
    _redirects: readFileSync(join(ROOT, "app", "public", "_redirects"), "utf8"),
    "_routes.json": readFileSync(join(ROOT, "app", "public", "_routes.json"), "utf8"),
    ".env": "SECRET=never-served\n",
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
}

/** What /api/page answers here: a market page's meta, or (for /m/broken) something no preview may use. */
const PAGE_META = (path: string) =>
  path.startsWith("/m/broken")
    ? { title: "x", description: "y", url: "https://evil.example/m/broken", image: "https://evil.example/c.png", imageAlt: "z" }
    : {
        title: `PONS · UP 1.2 ETH / DOWN 0.8 ETH (${path})`,
        description: "Each reading moves the losing pot to the winning one.",
        url: `https://sagitta.broker${path}`,
        image: "https://api.sagitta.broker/api/og?market=pons&v=abc",
        imageAlt: "PONS card",
        siteName: "sagitta.broker",
        xHandle: "@sagittabroker",
        cacheControl: "public, max-age=15",
      };
const asked: string[] = [];
const pageModule: BoxModule = {
  name: "pagefake",
  routes: (router) =>
    router.get("/api/page", (_req, ctx) => {
      const path = ctx.url.searchParams.get("path") ?? "/";
      asked.push(path);
      return json(PAGE_META(path), { cache: "public, max-age=15" });
    }),
};

let box: Box;
let official: FakeRpc;
let publicnode: FakeRpc;
let tmp: ReturnType<typeof tempDir>;
let site: string;

beforeAll(async () => {
  official = fakeRpc();
  publicnode = fakeRpc();
  tmp = tempDir();
  site = join(tmp.dir, "site");
  fixtureBuild(site);
  const config = loadConfig({ BOX_PORT: "0", BOX_DATA_DIR: join(tmp.dir, "data"), BOX_SITE_DIR: site, BOX_REVISION: "abc123", ELYSIUM_RPC_URL: official.url, ELYSIUM_PUBLIC_RPC_URL: publicnode.url, KEEPER_LOOP_MS: "60000" });
  box = await createBox(config, { log: silentLogger, modules: [pageModule], keeper: false, schedules: false, rpcOptions: { probeIntervalMs: 0 } });
});

afterAll(async () => {
  await box?.stop();
  official?.stop();
  publicnode?.stop();
  tmp?.cleanup();
});

const EDGE = { "cf-connecting-ip": "198.51.100.7", "cf-ray": "8f00000000000000-AMS" };
const at = (path: string, host: string, init: RequestInit = {}) => fetch(`${box.url}${path}`, { ...init, headers: { host, ...EDGE, ...(init.headers as Record<string, string> | undefined) }, redirect: "manual" });

describe("the API host, as before", () => {
  test("/health, the route listing and a 404 answer as the API always has", async () => {
    const health = await at("/health", "api.sagitta.broker");
    expect(health.status).toBe(200);
    expect(health.headers.get("access-control-allow-origin")).toBe("*");
    const body = (await health.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, service: "sagitta-box", revision: "abc123", network: "mainnet" });
    expect(body).not.toHaveProperty("mode");
    const missing = await at("/api/nothing-here", "api.sagitta.broker");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not found" });
    const pre = await at("/api/page", "api.sagitta.broker", { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    const page = await at("/api/page?path=/m/pons", "api.sagitta.broker");
    expect(page.status).toBe(200);
    expect(((await page.json()) as { url: string }).url).toBe("https://sagitta.broker/m/pons");
    // no Host the site has (an unknown one, the box's own address): the API
    expect((await at("/api/nothing-here", "127.0.0.1")).status).toBe(404);
  });
});

describe("the site's hosts: the app build", () => {
  const headersOf = (res: Response) => ({
    csp: res.headers.get("content-security-policy"),
    xfo: res.headers.get("x-frame-options"),
    nosniff: res.headers.get("x-content-type-options"),
    referrer: res.headers.get("referrer-policy"),
  });
  const SECURE = { csp: POLICY, xfo: "DENY", nosniff: "nosniff", referrer: "strict-origin-when-cross-origin" };

  test("the shell at /, with the build's _headers", async () => {
    for (const host of ["sagitta.broker", "www.sagitta.broker"]) {
      const res = await at("/", host);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/html; ?charset=utf-8$/);
      expect(res.headers.get("cache-control")).toBe(REVALIDATE);
      expect(headersOf(res)).toEqual(SECURE);
      expect(await res.text()).toBe(shellHtml());
    }
  });

  test("files by Pages' route matching; the single-page fallback for any other path", async () => {
    const page = async (path: string) => {
      const res = await at(path, "sagitta.broker");
      expect(res.status, path).toBe(200);
      expect(headersOf(res), path).toEqual(SECURE);
      return { text: await res.text(), cache: res.headers.get("cache-control"), type: res.headers.get("content-type") };
    };
    expect((await page("/trade")).text).toContain("<title>trade</title>");
    expect((await page("/404")).text).toContain("not found");
    expect((await page("/404/")).text).toContain("not found");
    const js = await page("/assets/index-abc123.js");
    expect(js.text).toBe("console.log('app');\n");
    expect(js.cache).toBe(IMMUTABLE);
    expect(js.type).toContain("javascript");
    expect((await page("/cli/sagitta.mjs")).cache).toBe(REVALIDATE);
    for (const path of ["/winners-of-yesterday", "/me", "/deep/er/path?x=1", "/Trade", "/_headers", "/_redirects", "/_routes.json", "/.env", "/%2e%2e/%2e%2e/etc/passwd", "/assets/../.env"]) {
      const p = await page(path);
      expect(p.text, path).toBe(shellHtml());
      expect(p.text, path).not.toContain("never-served");
    }
  });

  test("HEAD: headers, no body", async () => {
    const res = await at("/trade", "sagitta.broker", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(headersOf(res)).toEqual(SECURE);
    expect(await res.text()).toBe("");
  });

  test("the build's _redirects: /api and /api/* to the API host, 308, query kept", async () => {
    const res = await at("/api/markets?cat=stocks", "sagitta.broker");
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://api.sagitta.broker/api/markets?cat=stocks");
    const bare = await at("/api", "www.sagitta.broker");
    expect(bare.status).toBe(308);
    expect(bare.headers.get("location")).toBe("https://api.sagitta.broker/api");
  });

  test("a market's page gets its own link preview from /api/page, in-process", async () => {
    asked.length = 0;
    const res = await at("/m/pons?utm_source=x", "sagitta.broker");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-sagitta-card")).toBe("api");
    // the one value a page is sent with, whatever the API says (og's PAGE_CACHE, as at the edge)
    expect(res.headers.get("cache-control")).toBe(PAGE_CACHE);
    expect(headersOf(res)).toEqual(SECURE);
    const html = await res.text();
    expect(html).toContain("<title>PONS · UP 1.2 ETH / DOWN 0.8 ETH (/m/pons)</title>");
    expect(html).toContain('<meta property="og:image" content="https://api.sagitta.broker/api/og?market=pons&amp;v=abc"');
    expect(html).toContain('<link rel="canonical" href="https://sagitta.broker/m/pons"');
    // only the parameters that change a page reach the API
    expect(asked).toEqual(["/m/pons"]);
    expect((await at("/p/0x00000000000000000000000000000000000000aa", "sagitta.broker")).headers.get("x-sagitta-card")).toBe("api");
  });

  test("meta it cannot use (another host's URLs): the site card's static meta instead", async () => {
    const res = await at("/m/broken", "sagitta.broker");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-sagitta-card")).toBe("static");
    const html = await res.text();
    expect(html).not.toContain("evil.example");
    expect(html).toContain('content="https://sagitta.broker/og/site.png"');
  });

  test("any method but GET and HEAD: 405, with the build's _headers like every other answer", async () => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      for (const path of ["/", "/m/pons", "/assets/index-abc123.js"]) {
        const res = await at(path, "sagitta.broker", { method, ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}) });
        expect(res.status, `${method} ${path}`).toBe(405);
        expect(res.headers.get("allow")).toBe("GET, HEAD");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(headersOf(res), `${method} ${path}`).toEqual(SECURE);
        expect(await res.text()).toBe("Method Not Allowed");
      }
    }
  });
});

describe("the preview is the Pages Function's", () => {
  const shell = () => new Response(shellHtml(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  const viaFunction = async (url: string, meta: unknown) => {
    forgetHeld();
    const mw = cardsMiddleware({ fetch: async () => (meta === null ? new Response("down", { status: 503 }) : Response.json(meta)), cache: null, timeoutMs: 600, now: () => Date.now() });
    return mw({ request: new Request(url), next: async () => shell() });
  };
  const viaBox = (url: string, meta: unknown) => previewPage(shellHtml(), new URL(url), new Headers({ "content-type": "text/html; charset=utf-8" }), async () => meta);

  for (const [name, url, meta] of [
    ["a market's meta", "https://sagitta.broker/m/pons?ref=0x00000000000000000000000000000000000000bb&utm=1", PAGE_META("/m/pons")],
    ["a wallet's meta", "https://sagitta.broker/p/0x00000000000000000000000000000000000000aa", PAGE_META("/p/0x00000000000000000000000000000000000000aa")],
    ["meta on another host", "https://sagitta.broker/m/broken", PAGE_META("/m/broken")],
    ["no answer", "https://sagitta.broker/m/pons", null],
  ] as const) {
    test(`${name}: the same HTML and the same headers`, async () => {
      const [a, b] = [await viaFunction(url, meta), await viaBox(url, meta)];
      expect(await b.text()).toBe(await a.text());
      for (const h of ["content-type", "cache-control", "x-sagitta-card", "content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy"]) expect(b.headers.get(h), h).toBe(a.headers.get(h));
    });
  }

  test("the box reads _headers as the build's own parser does", () => {
    const file = headersFile(POLICY, { noindex: true });
    expect([...boxHeadersForAll(file)!]).toEqual([...appHeadersForAll(file)!]);
    expect(boxHeadersForAll("no rule")).toBeNull();
  });
});

describe("the pieces", () => {
  test("redirect rules: exact, splat, status, query", () => {
    const rules = parseRedirects("# c\n/api https://api.sagitta.broker/api 308\n/api/* https://api.sagitta.broker/api/:splat 308\n/old /new\n/bad https://x 200\n");
    expect(rules).toHaveLength(3);
    const go = (p: string) => redirectFor(rules, new URL(`https://sagitta.broker${p}`));
    expect(go("/api/a/b?c=1")).toEqual({ location: "https://api.sagitta.broker/api/a/b?c=1", status: 308 });
    expect(go("/old")).toEqual({ location: "/new", status: 302 });
    expect(go("/apix")).toBeNull();
    expect(go("/bad")).toBeNull();
  });

  test("the preview routes come from _routes.json", () => {
    expect(previewRoutes(readFileSync(join(ROOT, "app", "public", "_routes.json"), "utf8"))).toEqual(["/m/", "/p/"]);
    expect(previewRoutes("{")).toEqual([]);
    expect(previewRoutes(null)).toEqual([]);
  });

  test("no path leaves the build directory", () => {
    for (const p of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/.env", "/x/.git/config", "/%00", "/a%5c..%5cb"]) expect(resolveFile(site, p), p).toBeNull();
    expect(resolveFile(site, "/")).toBe(join(site, "index.html"));
  });

  test("no build in the directory: none", () => {
    expect(loadAppBuild(join(tmp.dir, "nothing-here"))).toBeNull();
  });
});

describe("where no build ships, and where no site is served", () => {
  test("the live box without an app build shows the landing page on the site's hosts, and the API elsewhere", async () => {
    const t = tempDir();
    const rpc = fakeRpc();
    try {
      const config = loadConfig({ BOX_PORT: "0", BOX_DATA_DIR: t.dir, BOX_SITE_DIR: join(t.dir, "no-site"), ELYSIUM_RPC_URL: rpc.url, ELYSIUM_PUBLIC_RPC_URL: rpc.url });
      const b = await createBox(config, { log: silentLogger, modules: [], keeper: false, schedules: false, rpcOptions: { probeIntervalMs: 0 } });
      try {
        const res = await fetch(`${b.url}/m/pons`, { headers: { host: "sagitta.broker", ...EDGE } });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-security-policy")).toBe(LANDING_CSP);
        expect(await res.text()).toBe(readFileSync(join(LANDING_DIR, "index.html"), "utf8"));
        expect((await fetch(`${b.url}/health`, { headers: { host: "api.sagitta.broker", ...EDGE } })).status).toBe(200);
      } finally {
        await b.stop();
      }
    } finally {
      rpc.stop();
      t.cleanup();
    }
  });

  test("staging serves no site: a request naming sagitta.broker reaches its API, as before", async () => {
    const t = tempDir();
    const rpc = fakeRpc();
    try {
      const config = loadConfig({ BOX_NETWORK: "testnet", BOX_PORT: "0", BOX_DATA_DIR: t.dir, BOX_SITE_DIR: site, ELYSIUM_TESTNET_RPC_URL: rpc.url, ELYSIUM_TESTNET_PUBLIC_RPC_URL: rpc.url });
      const b = await createBox(config, { log: silentLogger, modules: [], keeper: false, schedules: false, rpcOptions: { probeIntervalMs: 0 } });
      try {
        const res = await fetch(`${b.url}/`, { headers: { host: "sagitta.broker", ...EDGE } });
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "not found" });
      } finally {
        await b.stop();
      }
    } finally {
      rpc.stop();
      t.cleanup();
    }
  });

  test("createBox refuses COMING_SOON with nothing behind the front (main.ts runs the closed front alone instead)", async () => {
    await expect(createBox({ ...loadConfig({ COMING_SOON: "1" }), deployment: null }, { log: silentLogger })).rejects.toThrow(/COMING_SOON is on with nothing behind it yet/);
  });
});
