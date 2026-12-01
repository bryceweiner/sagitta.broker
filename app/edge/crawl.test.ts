// The crawl the owner asked for (2026-11-07: "make sure that the URL image card is correct for every single page that's
// linked"), over every page the site routes to (App.tsx ROUTES, plus the not-found path), each page's HTML exactly as a
// crawler gets it from Cloudflare Pages:
// - the fixed pages (/, /trade, /new, /me, /winners, /arena, /404) from the built files, the shell with each page's
//   preview baked in (scripts/static-pages.ts), served by Pages' route matching with no Function at all;
// - a market (/m/*) and a wallet (/p/*) through the Pages Function (functions/_middleware.ts), run in this process
//   against a fake box that answers /api/page and /api/og from services/og's sample board.
// Every head must be a correct preview (scripts/cards/check.ts) and every card it names a 1200 × 630 PNG under 5 MB,
// fetched from where it says. Then the Function's fallbacks and limits: a box that is down, slow, failing or wrong gets
// the static site card, a failure holds the breaker open, parameters that change nothing never reach the box or a cache
// key, and the box's text is cleaned again. Offline: nothing here leaves the process.
// The docs pages have their crawl in docs/site/scripts/check-cards.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardKey, PAGE_CACHE, pageMeta, parseCardQuery, placeholderCard, previewMarket, renderCard, routeOf, type Card, type MarketCardData } from "@sagitta/og";
import { checkHead, pngProblems } from "../../scripts/cards/check";
import { BOARD, EMPTY_WALLET, PINS, WALLET } from "../../services/og/src/fixtures";
import { ROUTES } from "../src/App";
import { FUNCTION_ROUTES } from "../scripts/check-build";
import { contentSecurityPolicy, CSP_META as BUILD_CSP_META, cspMeta, NETWORK_RPCS, PRODUCTION_API, PRODUCTION_SITE, SECURITY_HEADERS as BUILD_SECURITY_HEADERS, STAGING_API, STAGING_SITE, stagingIndexHtml } from "../scripts/build-mode";
import { STATIC_PAGES, writeStaticPages } from "../scripts/static-pages";
import { BREAKER_MS, cacheKey, cardsMiddleware, forgetHeld, TIMEOUT_MS, validMeta, type CardDeps, type EdgeCache } from "./cards";
import { CSP_META, FALLBACK_CSP, SECURITY_HEADERS, SITE_CARD_PATH } from "./shell";

const APP = join(import.meta.dir, "..");
const SHELL = readFileSync(join(APP, "index.html"), "utf8");
const ROUTES_JSON = JSON.parse(readFileSync(join(APP, "public/_routes.json"), "utf8")) as { version: number; include: string[]; exclude: string[] };
const SITE_CARD = new Uint8Array(readFileSync(join(APP, `public${SITE_CARD_PATH}`)));
const TWITTERBOT = "Twitterbot/1.0";
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const REF = "0x7e57aB0c1D2e3F405162738495a6B7c8D9e0F1a2";

/** Sample paths for every route the router has: a route with none fails the coverage test below. */
const SAMPLES: Readonly<Record<string, readonly string[]>> = {
  "/": ["/", `/?ref=${REF}`],
  "/m/:key": ["/m/tslax", "/m/tslaon", "/m/sol-usd", "/m/sol-usd-e71100000002", "/m/koi", "/m/koi-2b3c4d5e6f70", `/m/${BOARD[6]!.address}`, `/m/sol-usd?side=up&ref=${REF}`, "/m/tslax/", "/m/nope"],
  "/trade": ["/trade", "/trade/"],
  "/new": ["/new", "/new?feed=0x00000000000000000000000000000000000fe0d1"],
  "/me": ["/me"],
  "/p/:wallet": [`/p/${WALLET.address}`, `/p/${EMPTY_WALLET.address}`, `/p/${WALLET.address}/`],
  "/winners": ["/winners", "/winners?period=7d&board=volume"],
  "/arena": ["/arena"],
};
const NOT_FOUND = ["/404", "/404/"];
const DYNAMIC = [...SAMPLES["/m/:key"]!, ...SAMPLES["/p/:wallet"]!];
const FIXED = [...Object.entries(SAMPLES).filter(([r]) => !r.includes(":")).flatMap(([, s]) => s), ...NOT_FOUND];

/** Cloudflare's _routes.json match: `*` stands for anything, slashes included. */
const routed = (path: string) =>
  ROUTES_JSON.include.some((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(path.split("?")[0]!)) &&
  !ROUTES_JSON.exclude.some((p) => new RegExp(`^${p.replace(/\*/g, ".*")}$`).test(path.split("?")[0]!));

// the two builds' output, as `bun run build` and `build:staging` leave it: the shell, then each fixed page baked from it
const BUILT = { production: mkdtempSync(join(tmpdir(), "sagitta-crawl-prod-")), staging: mkdtempSync(join(tmpdir(), "sagitta-crawl-staging-")) };
beforeAll(async () => {
  writeFileSync(join(BUILT.production, "index.html"), SHELL);
  writeFileSync(join(BUILT.staging, "index.html"), stagingIndexHtml(SHELL));
  await writeStaticPages(BUILT.production);
  await writeStaticPages(BUILT.staging);
});
afterAll(() => {
  rmSync(BUILT.production, { recursive: true, force: true });
  rmSync(BUILT.staging, { recursive: true, force: true });
});

const sampleCard = (key: string): MarketCardData | null => previewMarket(key, BOARD, PINS)?.card ?? null;

/** A box that answers /api/page and /api/og from the sample board, on `origins.api` only, as the real one does. */
function fakeBox(origins: { site: string; api: string }) {
  const asked: string[] = [];
  const fetch: CardDeps["fetch"] = async (input) => {
    asked.push(input);
    const u = new URL(input);
    if (u.origin !== origins.api) throw new TypeError(`no route to ${u.host}`);
    if (u.pathname === "/api/page") {
      const path = u.searchParams.get("path") ?? "/";
      const route = routeOf(path);
      const market = route.kind === "market" ? sampleCard(route.key) : null;
      const tag = market ? cardKey({ kind: "market", data: market }).split("#")[1]! : null;
      return Response.json(pageMeta({ url: path, market, tag, origins, xHandle: "@sagittabroker" }));
    }
    if (u.pathname === "/api/og") {
      const q = parseCardQuery(u.searchParams);
      const market = q.kind === "market" ? sampleCard(q.key) : null;
      const card: Card = market
        ? { kind: "market", data: market }
        : q.kind === "wallet"
          ? { kind: "wallet", data: q.owner.toLowerCase() === EMPTY_WALLET.address.toLowerCase() ? EMPTY_WALLET : { ...WALLET, address: q.owner } }
          : (placeholderCard(q) ?? { kind: "site" });
      return new Response(Buffer.from(await renderCard(card)), { headers: { "content-type": "image/png" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch, asked };
}

const OFFLINE: CardDeps["fetch"] = async (input) => {
  throw new Error(`this test reached for the network: ${input}`);
};

/**
 * Pages' static route matching over a built directory: `/x` serves x.html, `/x/` redirects to `/x`; `/x/` serves
 * x/index.html, `/x` redirects to `/x/`; anything else gets index.html (the single-page fallback, since there is no
 * top-level 404.html). A redirect keeps the query.
 */
function pagesAsset(dir: string, path: string): { status: number; location?: string; file?: string } {
  const [pathname, query] = [path.split("?")[0]!, path.includes("?") ? `?${path.split("?").slice(1).join("?")}` : ""];
  if (pathname === "/") return { status: 200, file: "index.html" };
  // names match exactly, whatever this disk's case rules
  const names = new Set(readdirSync(dir, { recursive: true }).map(String));
  const file = (f: string) => names.has(f);
  if (pathname.endsWith("/")) {
    if (file(`${pathname.slice(1)}index.html`)) return { status: 200, file: `${pathname.slice(1)}index.html` };
    if (file(`${pathname.slice(1, -1)}.html`)) return { status: 308, location: `${pathname.slice(0, -1)}${query}` };
  } else {
    if (file(`${pathname.slice(1)}.html`)) return { status: 200, file: `${pathname.slice(1)}.html` };
    if (file(`${pathname.slice(1)}/index.html`)) return { status: 308, location: `${pathname}/${query}` };
  }
  return { status: 200, file: "index.html" };
}

/**
 * What Pages answers for `path`, following redirects as a crawler does: the Function when _routes.json sends the path
 * there (its next() is the static answer), else the static answer itself. `functions` counts the Function's runs.
 */
async function serve(path: string, o: { build?: keyof typeof BUILT; deps?: Partial<CardDeps>; ua?: string; method?: string } = {}) {
  const dir = BUILT[o.build ?? "production"];
  let at = path;
  for (let hop = 0; hop < 3; hop++) {
    const asset = pagesAsset(dir, at);
    if (asset.status === 308) {
      at = asset.location!;
      continue;
    }
    const next = async () =>
      new Response(readFileSync(join(dir, asset.file!), "utf8"), { headers: { "content-type": "text/html; charset=utf-8", etag: '"shell"', "cache-control": "public, max-age=0, must-revalidate" } });
    if (!routed(at)) return { res: await next(), at, functions: 0 };
    const request = new Request(`https://sagitta.broker${at}`, { method: o.method ?? "GET", headers: { "user-agent": o.ua ?? TWITTERBOT } });
    const waits: Promise<unknown>[] = [];
    // never the network: a test that forgets its box gets a fetch that fails
    const deps: Partial<CardDeps> = { fetch: OFFLINE, cache: null, ...o.deps };
    const res = await cardsMiddleware(deps)({ request, next, waitUntil: (p) => void waits.push(p) });
    await Promise.all(waits);
    return { res, at, functions: 1 };
  }
  throw new Error(`${path}: too many redirects`);
}

/** An image as a crawler fetches it: from the fake box on the API host, or from the build's own public/ on the site. */
async function fetchImage(url: string, box: ReturnType<typeof fakeBox>, site: string): Promise<Uint8Array> {
  if (url.startsWith(`${site}/`)) {
    expect(new URL(url).pathname).toBe(SITE_CARD_PATH);
    return SITE_CARD;
  }
  const res = await box.fetch(url);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  return new Uint8Array(await res.arrayBuffer());
}

/** One page, crawled: its head checked, its card fetched and checked. */
async function crawl(path: string, box: ReturnType<typeof fakeBox>, o: Parameters<typeof serve>[1] = {}) {
  const site = o.build === "staging" ? STAGING_SITE : PRODUCTION_SITE;
  const { res, at, functions } = await serve(path, { ...o, deps: { fetch: box.fetch, ...o.deps } });
  expect(res.status).toBe(200);
  const html = await res.text();
  const head = await checkHead(html);
  expect(head.problems, path).toEqual([]);
  expect(pngProblems(await fetchImage(head.image!, box, site)), `${path}: ${head.image}`).toEqual([]);
  // the SPA itself is untouched: its root and its scripts are all still there
  expect(html).toContain('<div id="root"></div>');
  for (const s of SHELL.match(/<script\b[^>]*>/g) ?? []) expect(html).toContain(s);
  const tag = (k: string) => head.head.tags.get(k)?.[0] ?? "";
  // the staging build's tab title says so; the preview never does
  expect(head.head.title?.replace(/^Staging · /, ""), path).toBe(tag("og:title"));
  return { html, head, tag, at, functions, source: res.headers.get("x-sagitta-card") };
}

beforeEach(() => forgetHeld());

describe("every page the site routes to", () => {
  test("every route has samples; a market and a wallet go to the Function, every other page is a file with its preview", () => {
    expect(ROUTES.map((r) => r.path).sort()).toEqual(Object.keys(SAMPLES).sort());
    expect(ROUTES_JSON).toEqual({ version: 1, include: [...FUNCTION_ROUTES], exclude: [] });
    for (const r of ROUTES) {
      if (r.path.includes(":")) expect(ROUTES_JSON.include).toContain(r.path.replace(/:[^/]+/g, "*"));
      else if (r.path !== "/") expect(STATIC_PAGES.map((p) => p.path)).toContain(r.path);
      const pattern = new RegExp(`^${r.path.replace(/:[^/]+/g, "[^/?]+")}/?(?:\\?.*)?$`);
      for (const s of SAMPLES[r.path]!) {
        expect(s).toMatch(pattern);
        expect(routed(s), s).toBe(r.path.includes(":"));
      }
    }
    expect(STATIC_PAGES.map((p) => p.path)).toContain("/404");
    // never an asset, and never a fixed page
    for (const path of ["/", "/trade", "/winners", "/404", "/assets/index-abc.js", "/favicon.svg", "/og/site.png", "/texture-sky.svg", "/_routes.json"]) expect(routed(path), path).toBe(false);
    // no top-level 404.html: Pages' single-page fallback stays on
    expect(existsSync(join(BUILT.production, "404.html"))).toBe(false);
  });

  test(`${FIXED.length} fixed pages: served as files, no Function run, each with its own preview and the site card`, async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    for (const path of FIXED) {
      const page = await crawl(path, box);
      expect(page.functions, path).toBe(0);
      const route = page.at.split("?")[0]!.replace(/\/$/, "") || "/";
      expect(page.tag("og:url"), path).toBe(route === "/" ? `${PRODUCTION_SITE}/` : `${PRODUCTION_SITE}${route}`);
      expect(page.tag("og:image")).toBe(`${PRODUCTION_SITE}${SITE_CARD_PATH}`);
    }
    expect((await crawl("/winners?period=7d", box)).tag("og:title")).toBe("Leaderboard · Sagitta");
    expect((await crawl("/trade/", box)).at).toBe("/trade");
    expect((await crawl("/404", box)).at).toBe("/404/");
    expect(box.asked).toEqual([]);
  });

  test(`${DYNAMIC.length} market and wallet pages: a correct preview from the API, its card a 1200 × 630 PNG`, async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    for (const path of DYNAMIC) {
      const page = await crawl(path, box);
      expect(page.functions, path).toBe(1);
      expect(page.source, path).toBe("api");
      expect(page.tag("og:url").startsWith(`${PRODUCTION_SITE}/`), path).toBe(true);
      expect(page.tag("og:image").startsWith(`${PRODUCTION_API}/api/og`), path).toBe(true);
      expect(page.html).toContain(`<link rel="canonical" href="${page.tag("og:url").replace(/&/g, "&amp;")}" />`);
    }
    // only the production API was asked, once per distinct page
    expect(box.asked.every((u) => u.startsWith(`${PRODUCTION_API}/`))).toBe(true);
  }, 60_000);

  test("each market page says what the market is, and points at its own card", async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    const stock = await crawl("/m/tslax", box);
    expect(stock.tag("og:title")).toBe("TSLAx · Tesla xStock · ±100× UP and DOWN pots");
    expect(stock.tag("og:description")).toStartWith("Tesla xStock (TSLAx), a tokenized stock");
    expect(stock.tag("og:image")).toStartWith(`${PRODUCTION_API}/api/og?m=tslax&v=`);
    expect((await crawl("/m/tslaon", box)).tag("og:title")).toBe("TSLAon · Tesla (Ondo Tokenized) · ±100× UP and DOWN pots");
    expect((await crawl("/m/koi", box)).tag("og:title")).toBe("$KOI · ±100× UP and DOWN pots");
    const feed = await crawl("/m/sol-usd", box);
    expect(feed.tag("og:title")).toBe("SOL/USD · ±100× UP and DOWN pots");
    expect((await crawl("/m/sol-usd-e71100000002", box)).tag("og:image")).not.toBe(feed.tag("og:image"));
    // a trailing slash is the same page, at its canonical URL
    expect((await crawl("/m/tslax/", box)).tag("og:url")).toBe(`${PRODUCTION_SITE}/m/tslax`);
    // a key that names no market previews as the site, at its own URL
    const unknown = await crawl("/m/nope", box);
    expect(unknown.tag("og:title")).toBe(pageMeta({ url: "/" }).title);
    expect(unknown.tag("og:url")).toBe(`${PRODUCTION_SITE}/m/nope`);
    expect((await crawl(`/p/${WALLET.address}`, box)).tag("og:image")).toBe(`${PRODUCTION_API}/api/og?owner=${WALLET.address}`);
  });

  test("the same page for every visitor: a crawler and a browser get the same HTML", async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    for (const path of ["/m/tslax", "/winners", `/p/${WALLET.address}`]) {
      const bot = await (await serve(path, { deps: { fetch: box.fetch } })).res.text();
      forgetHeld();
      const person = await (await serve(path, { deps: { fetch: box.fetch }, ua: BROWSER })).res.text();
      expect(person).toBe(bot);
    }
  });

  test("only GET is rewritten: HEAD and anything else pass through untouched", async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    for (const method of ["HEAD", "POST"]) {
      const { res } = await serve("/m/tslax", { deps: { fetch: box.fetch }, method });
      expect(res.headers.get("x-sagitta-card")).toBeNull();
      expect(res.headers.get("etag")).toBe('"shell"');
    }
    expect(box.asked).toEqual([]);
  });

  test("a path no file or route matches gets index.html's own preview: the site card from the build", async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    for (const path of ["/no-such-page", "/m", "/Trade", "/M/tslax", "/trade/extra"]) {
      const page = await crawl(path, box);
      expect(page.functions, path).toBe(0);
      expect(page.tag("og:url")).toBe(`${PRODUCTION_SITE}/`);
      expect(page.tag("og:image")).toBe(`${PRODUCTION_SITE}${SITE_CARD_PATH}`);
    }
    // the build's site card is services/og's static card, byte for byte
    expect(Buffer.from(SITE_CARD).equals(readFileSync(join(APP, "../services/og/static/fallback.png")))).toBe(true);
  });
});

describe("when the box cannot answer, a market or wallet page still unfurls with the site card", () => {
  const down: Record<string, CardDeps["fetch"]> = {
    unreachable: async () => {
      throw new TypeError("network connection lost");
    },
    "a 502": async () => new Response("bad gateway", { status: 502 }),
    "not JSON": async () => new Response("<html>", { status: 200 }),
    "meta whose card is on another host": async (input) =>
      Response.json({ ...pageMeta({ url: new URL(input).searchParams.get("path")! }), image: "https://evil.example/x.png" }),
    "meta whose card is plain http": async (input) => Response.json({ ...pageMeta({ url: new URL(input).searchParams.get("path")! }), image: "http://api.sagitta.broker/api/og" }),
  };
  for (const [why, fetch] of Object.entries(down)) {
    test(why, async () => {
      const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
      for (const path of ["/m/tslax", `/p/${WALLET.address}`]) {
        forgetHeld();
        const page = await crawl(path, box, { deps: { fetch } });
        expect(page.source, path).toBe("static");
        expect(page.tag("og:image")).toBe(`${PRODUCTION_SITE}${SITE_CARD_PATH}`);
        expect(page.tag("og:url").startsWith(`${PRODUCTION_SITE}/`)).toBe(true);
      }
    });
  }

  test("a shell with no API named never asks one, and still gets the static card", async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    const dir = mkdtempSync(join(tmpdir(), "sagitta-crawl-noapi-"));
    writeFileSync(join(dir, "index.html"), SHELL.replace(/<meta name="sagitta:api"[^>]*>/, ""));
    const next = async () => new Response(readFileSync(join(dir, "index.html"), "utf8"), { headers: { "content-type": "text/html" } });
    const res = await cardsMiddleware({ fetch: box.fetch, cache: null })({ request: new Request("https://sagitta.broker/m/tslax"), next });
    expect(res.headers.get("x-sagitta-card")).toBe("static");
    expect((await checkHead(await res.text())).problems).toEqual([]);
    expect(box.asked).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the Function's limits", () => {
  test(`a slow box: past ${TIMEOUT_MS} ms the static card, then the breaker holds for ${BREAKER_MS / 1000} s`, async () => {
    expect(TIMEOUT_MS).toBeLessThanOrEqual(600);
    let clock = 1_000_000;
    let calls = 0;
    const hang: CardDeps["fetch"] = (_input, init) => {
      calls++;
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const deps = { fetch: hang, timeoutMs: 50, now: () => clock };
    const t = performance.now();
    expect((await serve("/m/tslax", { deps })).res.headers.get("x-sagitta-card")).toBe("static");
    expect(performance.now() - t).toBeLessThan(1_000);
    // open: the next pages are answered at once, without asking the box
    for (const path of ["/m/tslax", `/p/${WALLET.address}`]) {
      const t2 = performance.now();
      expect((await serve(path, { deps })).res.headers.get("x-sagitta-card")).toBe("static");
      expect(performance.now() - t2).toBeLessThan(40);
    }
    expect(calls).toBe(1);
    // closed again once BREAKER_MS has passed, and a good answer keeps it closed
    clock += BREAKER_MS + 1;
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    expect((await serve("/m/tslax", { deps: { ...deps, fetch: box.fetch } })).res.headers.get("x-sagitta-card")).toBe("api");
    expect((await serve("/m/sol-usd", { deps: { ...deps, fetch: box.fetch } })).res.headers.get("x-sagitta-card")).toBe("api");
  });

  test("an answer it can't use trips the breaker too", async () => {
    let calls = 0;
    const bad: CardDeps["fetch"] = async () => (calls++, new Response("{}", { status: 200 }));
    await serve("/m/tslax", { deps: { fetch: bad } });
    await serve("/m/sol-usd", { deps: { fetch: bad } });
    expect(calls).toBe(1);
  });

  test("parameters that change nothing never reach the box, a cache key, og:url or the canonical link", async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    const keys: string[] = [];
    const store = new Map<string, string>();
    const cache: EdgeCache = {
      match: async (k) => (keys.push(k.url), store.has(k.url) ? new Response(store.get(k.url)) : undefined),
      put: async (k, r) => void store.set(k.url, await r.text()),
    };
    const a = await crawl(`/m/sol-usd?x=1&utm_source=x&ref=${REF}`, box, { deps: { cache } });
    forgetHeld();
    const b = await crawl(`/m/sol-usd?ref=${REF}&x=2`, box, { deps: { cache } });
    expect(b.html).toBe(a.html);
    expect(box.asked.filter((u) => u.includes("/api/page"))).toEqual([`${PRODUCTION_API}/api/page?path=${encodeURIComponent(`/m/sol-usd?ref=${REF}`)}`]);
    expect(a.tag("og:url")).toBe(`${PRODUCTION_SITE}/m/sol-usd?ref=${REF}`);
    expect(a.html).not.toContain("utm_source");
    expect(a.html).not.toMatch(/[?&]x=/);
    expect(new Set(keys)).toEqual(new Set([cacheKey(PRODUCTION_SITE, `/m/sol-usd?ref=${REF}`)]));
  });

  test("the edge cache: keyed on the site's own host, never the API's URL; the next isolate asks the box nothing", async () => {
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    const store = new Map<string, string>();
    const cache: EdgeCache = {
      match: async (k) => (store.has(k.url) ? new Response(store.get(k.url)) : undefined),
      put: async (k, r) => void store.set(k.url, await r.text()),
    };
    const first = await (await serve("/m/sol-usd", { deps: { fetch: box.fetch, cache } })).res.text();
    expect([...store.keys()]).toEqual([`${PRODUCTION_SITE}/__card-meta?path=%2Fm%2Fsol-usd`]);
    expect([...store.keys()].some((k) => k.startsWith(PRODUCTION_API))).toBe(false);
    forgetHeld();
    const second = await (await serve("/m/sol-usd", { deps: { fetch: box.fetch, cache } })).res.text();
    expect(second).toBe(first);
    expect(box.asked.length).toBe(1);
  });

  test("the box's text is cleaned again, and its Cache-Control is always PAGE_CACHE", () => {
    const good = pageMeta({ url: "/m/tslax" });
    const m = validMeta({ ...good, title: "A‮title\u0007 here", description: "line​ one\nline two", imageAlt: "alt⁦ text", cacheControl: "public, max-age=31536000" })!;
    expect(m.title).toBe("Atitle here");
    expect(m.description).toBe("line one line two");
    expect(m.imageAlt).toBe("alt text");
    expect(m.cacheControl).toBe(PAGE_CACHE);
    expect(validMeta({ ...good, xHandle: '"><x' })!.xHandle).toBeNull();
    expect(validMeta({ ...good, title: "‮​" })).toBeNull();
    expect(validMeta({ ...good, cacheControl: good.cacheControl })!.cacheControl).toBe(good.cacheControl);
  });
});

describe("the staging build", () => {
  test("its fixed pages are staging's files; its Function asks the staging API, and its pages and cards are staging's", async () => {
    const box = fakeBox({ site: STAGING_SITE, api: STAGING_API });
    for (const path of ["/", "/winners", "/404"]) {
      const page = await crawl(path, box, { build: "staging" });
      expect(page.functions).toBe(0);
      expect(page.tag("og:url").startsWith(`${STAGING_SITE}/`)).toBe(true);
      expect(page.tag("og:image")).toBe(`${STAGING_SITE}${SITE_CARD_PATH}`);
    }
    for (const path of ["/m/tslax", `/p/${WALLET.address}`]) {
      const page = await crawl(path, box, { build: "staging" });
      expect(page.source).toBe("api");
      expect(page.tag("og:url").startsWith(`${STAGING_SITE}/`)).toBe(true);
      expect(page.tag("og:image").startsWith(`${STAGING_API}/api/og`)).toBe(true);
    }
    expect(box.asked.every((u) => u.startsWith(`${STAGING_API}/`))).toBe(true);
    // still noindex on the Function's answers, which Pages' _headers never reach; production's pages are not
    expect((await serve("/m/tslax", { build: "staging", deps: { fetch: box.fetch } })).res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await serve("/m/tslax", { deps: { fetch: fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API }).fetch } })).res.headers.get("x-robots-tag")).toBeNull();
    // and its static fallback is staging's own card
    forgetHeld();
    const fallback = await crawl("/m/tslax", box, { build: "staging", deps: { fetch: async () => new Response("", { status: 503 }) } });
    expect(fallback.tag("og:image")).toBe(`${STAGING_SITE}${SITE_CARD_PATH}`);
  });
});

describe("the security headers on the Function's answers", () => {
  const policy = contentSecurityPolicy({ api: PRODUCTION_API, rpcs: NETWORK_RPCS.production });
  const withPolicy = SHELL.replace(/(\s*)<title>/, `$1${cspMeta(policy)}$1<title>`);
  const run = async (html: string, deps: Partial<CardDeps> = { fetch: OFFLINE, cache: null }) =>
    cardsMiddleware(deps)({
      request: new Request("https://sagitta.broker/m/tslax", { headers: { "user-agent": BROWSER } }),
      next: async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    });

  test("the Function sends the shell's own policy and the companions, which Pages' _headers never add to its answers", async () => {
    // the API answers: the page's own preview
    const box = fakeBox({ site: PRODUCTION_SITE, api: PRODUCTION_API });
    const fromApi = await run(withPolicy, { fetch: box.fetch, cache: null });
    expect(fromApi.headers.get("x-sagitta-card")).toBe("api");
    expect(fromApi.headers.get("content-security-policy")).toBe(policy);
    expect(fromApi.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    for (const [k, v] of SECURITY_HEADERS) expect(fromApi.headers.get(k)).toBe(v);
    // the API fails: the static card, the same headers
    forgetHeld();
    const fallback = await run(withPolicy, { fetch: async () => new Response("", { status: 503 }), cache: null });
    expect(fallback.headers.get("x-sagitta-card")).toBe("static");
    expect(fallback.headers.get("content-security-policy")).toBe(policy);
    // a shell naming no site is served untouched, still with the headers
    const bare = await run(withPolicy.replace(/<meta property="og:url"[^>]*>/, ""));
    expect(bare.headers.get("x-sagitta-card")).toBeNull();
    expect(bare.headers.get("content-security-policy")).toBe(policy);
    expect(bare.headers.get("x-frame-options")).toBe("DENY");
  });

  test("a shell with no policy still may not be framed", async () => {
    const res = await run(SHELL);
    expect(res.headers.get("content-security-policy")).toBe(FALLBACK_CSP);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  test("the Function's copies of the build's names agree with scripts/build-mode.ts", () => {
    expect(CSP_META).toBe(BUILD_CSP_META);
    expect(SECURITY_HEADERS).toEqual(BUILD_SECURITY_HEADERS);
    expect(cspMeta(policy)).toContain(`name="${CSP_META}"`);
  });
});
