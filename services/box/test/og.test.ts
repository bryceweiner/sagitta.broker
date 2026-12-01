// The share cards on the box (src/og): GET /api/og draws each market's, a wallet's and the site's card from the API's
// snapshot of the indexer's fixture store, and GET /api/page answers each page's link-preview meta. Every card is a
// 1200 × 630 PNG; every image URL is absolute https on the API host; a market says what it is (a stock token by its own
// symbol and name, a coin by its cashtag, a feed by its pair); a failure or a late render answers the static site
// card, never cached. Renders run in this thread (the Worker has its own tests in services/og).

import { describe, expect, test } from "bun:test";
import { CARD_CACHE, CARD_CACHE_NONE, CARD_CACHE_TAGGED, NO_POSITIONS_CARD, OgRenderer, PAGES, type Card, type MarketCardData, type PageMeta } from "@sagitta/og";
import { PONS, type HouseToken as HouseRecord } from "@sagitta/config";
import { previewMarket } from "@sagitta/og/resolve";
import { Indexer, openDb, SagittaPlugin, silentLogger, type Database } from "@sagitta/indexer";
import { getAddress } from "viem";
import { Gate } from "../src/api/gate";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { DEFAULT_SITE_HOSTS, type LimitsConfig } from "../src/config";
import { createLogger } from "../src/log";
import { cardSignature, houseCoinOf, pinsOf, type BoardEntry } from "../src/og/cards";
import { ogModule } from "../src/og/module";
import { OgService, ogRoutes, PAGE_META_CACHE, publicOrigins, sitePath, tagOf } from "../src/og/service";
import { SagittaApi, type ApiDeployment } from "../src/sagitta/context";
import { sagittaModules } from "../src/sagitta/module";
import { houseOfRecord } from "../src/sagitta/v4";
import { FakeUpstream } from "../../indexer/test/fake-chain";
import { A, storyChain, storyContracts } from "../../indexer/test/sagitta-story";
import { RELAYED_DEPLOYMENT, relayedDb, TS, TSLAX } from "./relayed-story";

const quiet = createLogger({ level: "error", sink: () => {} });
const T_NOW = 1_793_000_200_000;
const ORIGINS = publicOrigins({ network: "mainnet", local: false, port: 8787 });

async function storyDb(): Promise<Database> {
  const db = openDb();
  const ix = new Indexer({ db, upstreams: [new FakeUpstream(storyChain(), { contracts: storyContracts() })], log: silentLogger, confirmations: 5 });
  ix.use(new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper] }));
  await ix.syncToHead();
  await ix.tick();
  return db;
}

const DEPLOYMENT: ApiDeployment = {
  chainId: 31_337,
  weth: "0x00000000000000000000000000000000000000e1",
  core: { timelock: "0x00000000000000000000000000000000000000c1", burnVault: A.burnVault, registry: A.registry, marketImpl: A.marketImpl, factory: A.factory, sideImpl: A.sideImpl },
};

function pngSize(png: Uint8Array): { w: number; h: number } {
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { w: v.getUint32(16), h: v.getUint32(20) };
}

function serve(api: SagittaApi, o: { renderer?: OgRenderer; deadlineMs?: number; cardMiss?: number } = {}) {
  const svc = new OgService({ api, origins: ORIGINS, renderer: o.renderer ?? new OgRenderer({ worker: false }), log: quiet, ...(o.deadlineMs ? { deadlineMs: o.deadlineMs } : {}) });
  const limits: LimitsConfig = { windowMs: 60_000, site: 5, siteIp: 8, session: 3, sessionGlobal: 100, cardMiss: o.cardMiss ?? 1_000, key: 3, external: 2, siteHosts: DEFAULT_SITE_HOSTS.mainnet, issuePerIp: 3, issuePerAddress: 3, domain: "api.sagitta.broker" };
  const router = new Router(quiet, o.cardMiss ? { gate: new Gate({ limits, keys: null, sites: null }) } : {});
  ogRoutes(router, svc);
  const get = async (path: string, ip = "127.0.0.1") => {
    const res = await router.handle(new Request(`http://box${path}`), ip);
    return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  const page = async (path: string) => {
    const r = await get(`/api/page?path=${encodeURIComponent(path)}`);
    return { ...r, meta: JSON.parse(new TextDecoder().decode(r.bytes)) as PageMeta };
  };
  return { svc, get, page };
}

describe("share cards on the indexer's fold", async () => {
  const db = await storyDb();
  const api = new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), exclude: [A.keeper], now: () => T_NOW, log: quiet });
  const { svc, get, page } = serve(api);

  test("every market's card, the site card and a wallet's card are 1200 × 630 PNGs", async () => {
    for (const path of [`/api/og?m=${A.market}`, `/api/og?m=${A.feedMarket}`, "/api/og?m=pons", "/api/og?m=eth-usd", "/api/og", `/api/og?owner=${A.alice}`, "/api/og?meta=1"]) {
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("image/png");
      expect(pngSize(r.bytes)).toEqual({ w: 1200, h: 630 });
      expect(r.bytes.byteLength).toBeLessThan(5 * 1024 * 1024);
      expect(r.headers.get("x-og-source")).not.toBe("fallback");
      expect(r.headers.get("cache-control")).toBe(CARD_CACHE);
    }
  });

  test("a repeat request is a cache hit: a market's card while its state holds, a wallet's within the minute", async () => {
    for (const path of ["/api/og?m=eth-usd", `/api/og?owner=${A.alice}`, "/api/og"]) {
      await get(path);
      expect((await get(path)).headers.get("x-og-source"), path).toBe("cache");
    }
  });

  test("a wallet with nothing on its book gets one shared card without its address: fresh addresses are cache hits", async () => {
    const fresh = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333"];
    for (const owner of fresh) expect(await svc.card({ kind: "wallet", owner, tag: null })).toEqual(NO_POSITIONS_CARD);
    expect(JSON.stringify(NO_POSITIONS_CARD)).not.toMatch(/0x[0-9a-f]{40}/i);
    const first = await get(`/api/og?owner=${fresh[0]}`);
    expect(pngSize(first.bytes)).toEqual({ w: 1200, h: 630 });
    for (const owner of fresh.slice(1)) {
      const r = await get(`/api/og?owner=${owner}`);
      expect(r.headers.get("x-og-source")).toBe("cache");
      expect(Buffer.from(r.bytes).equals(Buffer.from(first.bytes))).toBe(true);
    }
    // a wallet with sides keeps its own card
    expect((await svc.card({ kind: "wallet", owner: A.alice, tag: null })).kind).toBe("wallet");
  });

  test("the cards say what each market is: a coin by its cashtag and pool, a crypto feed by its pair", async () => {
    // no coin is the house's (none before a market on $SAGITTA is recorded), so the coin's card is found by its address
    const coin = (await svc.card({ kind: "market", key: A.market, side: null, owner: null, tag: null })) as Extract<Card, { kind: "market" }>;
    expect(coin.data).toMatchObject({ kind: "coin", category: "memecoin", symbol: "PONS", quote: "ETH", status: "frozen" });
    expect(coin.data.key).toMatch(/^pons-[0-9a-f]{12}$/);
    const feed = (await svc.card({ kind: "market", key: "eth-usd", side: null, owner: null, tag: null })) as Extract<Card, { kind: "market" }>;
    expect(feed.data).toMatchObject({ kind: "feed", category: "crypto", symbol: "ETH", quote: "USD", key: "eth-usd" });
    expect((await page("/m/eth-usd")).meta.title).toBe("ETH/USD · ±100× UP and DOWN pots");
    expect((await page(`/m/${A.market}`)).meta.title).toBe("$PONS · ±100× UP and DOWN pots");
  });

  test("a market page's meta: absolute https URLs, the card's state tag, summary_large_image tags from the same fields", async () => {
    const r = await page(`/m/eth-usd?ref=${A.carol}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe(PAGE_META_CACHE);
    const card = await svc.card({ kind: "market", key: "eth-usd", side: null, owner: null, tag: null });
    expect(r.meta.url).toBe(`https://sagitta.broker/m/eth-usd?ref=${A.carol}`);
    expect(r.meta.image).toBe(`https://api.sagitta.broker/api/og?m=eth-usd&v=${tagOf(card)}`);
    expect(r.meta.imageAlt).toContain("ETH/USD");
    expect(r.meta.xHandle).toBe("@sagittabroker");
    // the tagged image is immutable while it names the picture it gets; an old tag is served the new picture, briefly
    const tagged = await get(new URL(r.meta.image).pathname + new URL(r.meta.image).search);
    expect(tagged.headers.get("cache-control")).toBe(CARD_CACHE_TAGGED);
    const stale = await get("/api/og?m=eth-usd&v=0ld");
    expect(stale.headers.get("cache-control")).toBe(CARD_CACHE);
  });

  test("every other page: its own title, the site card, its own canonical URL", async () => {
    for (const [path, want] of Object.entries(PAGES)) {
      const r = await page(path);
      expect(r.meta.title).toBe(want.title);
      expect(r.meta.image).toBe("https://api.sagitta.broker/api/og");
      expect(r.meta.url).toBe(`https://sagitta.broker${path}`);
    }
    const wallet = await page(`/p/${A.alice}`);
    expect(wallet.meta.image).toBe(`https://api.sagitta.broker/api/og?owner=${A.alice}`);
    const site = await page("/");
    expect(site.meta.image).toBe("https://api.sagitta.broker/api/og");
    // an unknown market previews as the site, at its own URL
    const unknown = await page("/m/nope");
    expect(unknown.meta.title).toBe(site.meta.title);
    expect(unknown.meta.url).toBe("https://sagitta.broker/m/nope");
  });

  test("/api/page holds a page once, whatever other parameters ride on its path", async () => {
    const before = svc.stats().pages;
    const a = await page(`/p/${A.erin}?utm_source=x&ref=${A.carol}&z=1`);
    const b = await page(`/p/${A.erin}?ref=${A.carol}&z=2`);
    expect(b.meta).toEqual(a.meta);
    expect(a.meta.url).toBe(`https://sagitta.broker/p/${A.erin}?ref=${A.carol}`);
    expect(svc.stats().pages - before).toBe(1);
  });

  test("/api/page takes a site path, or the legacy parameters; anything else is a 400", async () => {
    expect(sitePath(new URLSearchParams("path=/m/pons?ref=x"))).toBe("/m/pons?ref=x");
    expect(sitePath(new URLSearchParams(`key=pons&ref=${A.carol}`))).toBe(`/m/pons?ref=${A.carol}`);
    expect(sitePath(new URLSearchParams(`wallet=${A.alice}`))).toBe(`/p/${A.alice}`);
    expect(sitePath(new URLSearchParams(`vault=${A.alice}&id=7`))).toBe("/");
    expect(sitePath(new URLSearchParams(""))).toBe("/");
    for (const bad of ["//evil.example/x", "https://evil.example/", "m/pons", "/a b", `/${"x".repeat(600)}`]) {
      const r = await get(`/api/page?path=${encodeURIComponent(bad)}`);
      expect(r.status).toBe(400);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("the prerender pass draws each market once, and again only when its state changes", async () => {
    const r = new OgRenderer({ worker: false });
    const fresh = new OgService({ api, origins: ORIGINS, renderer: r, log: quiet });
    expect(await fresh.refresh()).toBe(2);
    expect(await fresh.refresh()).toBe(0);
    await Bun.sleep(50);
    expect(r.stats().pinned).toBe(2);
    // a request for a prerendered card is a cache hit
    const card = await fresh.card({ kind: "market", key: A.market, side: null, owner: null, tag: null });
    expect((await r.render(card)).source).toBe("cache");
    fresh.close();
  });
});

describe("the gate counts the share cards' cache misses per IP", async () => {
  const db = await storyDb();
  const api = new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), exclude: [A.keeper], now: () => T_NOW, log: quiet });

  test("hits are free; misses (a render, a page's meta rebuilt) spend the caller's budget, then answer 429; another IP has its own", async () => {
    const { get } = serve(api, { cardMiss: 2 });
    expect((await get(`/api/og?m=${A.market}`, "198.51.100.1")).status).toBe(200); // miss 1: rendered
    for (let i = 0; i < 5; i++) expect((await get(`/api/og?m=${A.market}`, "198.51.100.1")).headers.get("x-og-source")).toBe("cache");
    expect((await get(`/api/page?path=${encodeURIComponent("/m/pons")}`, "198.51.100.1")).status).toBe(200); // miss 2
    expect((await get(`/api/page?path=${encodeURIComponent("/m/pons")}`, "198.51.100.1")).status).toBe(200); // held: a hit
    const over = await get(`/api/og?m=${A.feedMarket}`, "198.51.100.1");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(over.bytes)).error).toContain("not already cached");
    expect((await get(`/api/page?path=${encodeURIComponent("/m/eth-usd")}`, "198.51.100.1")).status).toBe(429);
    // what is cached still answers that caller, and another caller has a budget of its own
    expect((await get(`/api/og?m=${A.market}`, "198.51.100.1")).status).toBe(200);
    expect((await get(`/api/og?m=${A.feedMarket}`, "198.51.100.2")).status).toBe(200);
  });
});

describe("a card's data is held for every query that names it", async () => {
  const db = await storyDb();
  const api = new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), exclude: [A.keeper], now: () => T_NOW, log: quiet });

  test("extra parameters reach the held card for free; a card not held is charged before its data is built", async () => {
    const { get } = serve(api, { cardMiss: 2 });
    expect((await get(`/api/og?m=${A.market}`, "198.51.100.7")).status).toBe(200); // miss 1: data and render
    for (let i = 0; i < 5; i++) expect((await get(`/api/og?m=${A.market}&x=${i}`, "198.51.100.7")).status).toBe(200);
    expect((await get(`/api/og?owner=${A.keeper}`, "198.51.100.7")).status).toBe(200); // miss 2: a wallet's data
    const over = await get(`/api/og?owner=0x${"12".repeat(20)}`, "198.51.100.7");
    expect(over.status).toBe(429);
    expect((await get(`/api/og?m=${A.market}&junk=1`, "198.51.100.7")).status).toBe(200);
  });
});

describe("the house market's link follows sagitta.json, as the app's does", async () => {
  const db = await storyDb(); // its coin market is PONS's (A.coin is PONS.token)
  const CA = getAddress("0x5a61770000000000000000000000000000000001");
  const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
  const SWITCHED_ON: HouseRecord = { token: CA, symbol: "SAGITTA", stack: "A", poolId: `0x${"ab".repeat(32)}`, oracle: at(2), burnPrice: at(3), burner: at(4), market: at(5), maxSpend: "6000000000000000" };
  const withHouse = (house: ReturnType<typeof houseOfRecord>) =>
    serve(new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: 31_337, client: null, memo: new Memo(), exclude: [A.keeper], now: () => T_NOW, log: quiet, house }));

  test("the house coin: none with no token, on launch day (the token alone) and on the testnet, as on Elysium; $SAGITTA once switched on", () => {
    expect(houseCoinOf(null)).toBeNull();
    expect(houseCoinOf(houseOfRecord("mainnet", { token: null }))).toBeNull();
    expect(houseCoinOf(houseOfRecord("mainnet", { token: CA }))).toBeNull();
    expect(houseCoinOf(houseOfRecord("testnet", SWITCHED_ON))).toBeNull();
    expect(houseCoinOf(houseOfRecord("mainnet", SWITCHED_ON))).toBe(CA);
    // an earlier lister's market (none in the record): still switched on, its market found by the coin
    const { market: _m, ...unlisted } = SWITCHED_ON;
    expect(houseCoinOf(houseOfRecord("mainnet", unlisted))).toBe(CA);
  });

  test("the pin: the recorded market once the record names one, never a sibling listed first or a look-alike; else the coin's lead", () => {
    const coin = (address: string, asset: string, symbol: string, listedAt: number): BoardEntry => ({ address, kind: "coin", symbol, quote: "ETH", asset, live: true, listedAt, m: {} as BoardEntry["m"] });
    const OFFICIAL = at(5); // SWITCHED_ON.market
    // a look-alike on another coin, someone else's market on the real coin listed before the switch-on, the switch-on's own
    const board = [coin(at(0xa1), PONS.token, "PONS", 1), coin(at(0xb0), at(0xc0), "SAGITTA", 2), coin(at(0xb1), CA, "SAGITTA", 3), coin(OFFICIAL, CA, "SAGITTA", 4)];
    // as the service pins (#board): the API's house, its coin and its recorded market
    const pinsFor = (house: ReturnType<typeof houseOfRecord>, b: BoardEntry[] = board) => pinsOf(b, houseCoinOf(house), house?.market ?? null);
    const opens = (key: string, b: BoardEntry[], pins: Record<string, string>) => previewMarket(key, b, pins)?.address ?? null;
    const on = houseOfRecord("mainnet", SWITCHED_ON);
    // launch day's record (the token alone): no market on it is recorded, so no symbol is pinned, as the site pins none
    expect(pinsFor(houseOfRecord("mainnet", { token: CA }))).toEqual({});
    expect(pinsOf(board)).toEqual({});
    expect(pinsFor(on)).toEqual({ sagitta: OFFICIAL });
    expect(opens("sagitta", board, pinsFor(on))).toBe(OFFICIAL);
    expect(opens(CA, board, pinsFor(on))).toBe(OFFICIAL);
    expect(opens(at(0xb1), board, pinsFor(on))).toBe(at(0xb1)); // the early market keeps its own link
    // only a record that names no market lets the coin's lead (the first listed) stand in
    const { market: _m, ...unlisted } = SWITCHED_ON;
    expect(pinsFor(houseOfRecord("mainnet", unlisted))).toEqual({ sagitta: at(0xb1) });
    // the recorded market not on the board yet: no pin, never the early market in its place
    const before = board.filter((e) => e.address !== OFFICIAL);
    expect(pinsFor(on, before)).toEqual({});
    expect(opens("sagitta", before, pinsFor(on, before))).toBeNull();
  });

  test("/m/pons: no coin is the house's before a market on $SAGITTA is recorded, so a bare coin symbol is a chooser, as on the site", async () => {
    // launch day (the token alone): no pin, so /m/pons is a plain symbol, which the app answers with a chooser and the
    // cards with the site's own
    const day = withHouse(houseOfRecord("mainnet", { token: CA }));
    expect((await day.page("/m/pons")).meta.title).toBe((await day.page("/")).meta.title);
    expect((await day.svc.card({ kind: "market", key: "pons", side: null, owner: null, tag: null })).kind).toBe("site");
    // switched on (its market not on this board): still a plain symbol
    const on = withHouse(houseOfRecord("mainnet", SWITCHED_ON));
    expect((await on.page("/m/pons")).meta.title).toBe((await on.page("/")).meta.title);
    expect((await on.svc.card({ kind: "market", key: "pons", side: null, owner: null, tag: null })).kind).toBe("site");
    // a market's own address still finds it, whatever the house
    expect((await on.svc.card({ kind: "market", key: A.market, side: null, owner: null, tag: null })).kind).toBe("market");
  });
});

describe("a card is drawn again only when what it prints changes", () => {
  test("cardSignature: what the card prints, its relative times too, its slug and its sibling count; not its raw numbers", () => {
    const data: MarketCardData = {
      key: "pons",
      kind: "coin",
      category: "memecoin",
      symbol: "PONS",
      quote: "ETH",
      price: 0.0000021,
      change24h: 0.0123,
      series: [],
      pots: { up: 12.3456, down: 3.2104 },
      nav: { up: 0.0012, down: 0.0004567 },
      leverage: 100,
      siblings: 0,
      asOf: 1_700_000_000,
    };
    const sig = cardSignature(data);
    // a pot that moved by less than the card prints, a later read: the same card, kept with its asOf
    expect(cardSignature({ ...data, pots: { up: 12.34561, down: 3.21039 }, asOf: data.asOf + 300 })).toBe(sig);
    // a pot that prints differently, a new sibling (the preview says so), a new slug: drawn again
    expect(cardSignature({ ...data, pots: { up: 12.4, down: 3.2104 } })).not.toBe(sig);
    expect(cardSignature({ ...data, siblings: 1 })).not.toBe(sig);
    expect(cardSignature({ ...data, key: "pons-1a2b3c4d5e6f" })).not.toBe(sig);
    // a quiet feed: the same round, read later, prints a later "last reading … ago", so its card is drawn again
    const feed: MarketCardData = { ...data, kind: "feed", category: "crypto", quote: "USD", price: 3_000, feed: { state: "live", updatedAt: data.asOf - 120 } };
    expect(cardSignature({ ...feed, asOf: feed.asOf + 600 })).not.toBe(cardSignature(feed));
    expect(cardSignature({ ...feed, asOf: feed.asOf + 10 })).toBe(cardSignature(feed));
  });
});

describe("a stock market", async () => {
  // the story's feed market on a relayed feed for xStocks' TSLAx: a stock row
  const db = await relayedDb();
  const api = new SagittaApi({ db: () => db, deployment: RELAYED_DEPLOYMENT, chainId: 99_801, client: null, memo: new Memo(), exclude: [A.keeper], now: () => TS(1_100) * 1000, log: quiet });
  const { svc, get, page } = serve(api);

  test("reads as a stock token: its own symbol and name, its issuer, its side tokens and the Stock label, never a cashtag", async () => {
    const card = (await svc.card({ kind: "market", key: "tslax", side: null, owner: null, tag: null })) as Extract<Card, { kind: "market" }>;
    expect(card.kind).toBe("market");
    expect(card.data).toMatchObject({ kind: "stock", category: "stock", symbol: "TSLAx", name: TSLAX.name, quote: "USD", source: "xStocks", feed: { state: "live" } });
    expect(card.data.sides?.up).toMatch(/UP$/);
    const r = await page("/m/tslax");
    expect(r.meta.title).toBe(`TSLAx · ${TSLAX.name} · ±100× UP and DOWN pots`);
    expect(r.meta.description).toStartWith(`${TSLAX.name} (TSLAx), a tokenized stock priced by its own market.`);
    expect(r.meta.description).toContain("every reading settles in HYPE");
    expect(`${r.meta.title} ${r.meta.description} ${r.meta.imageAlt}`).not.toContain("$TSLA");
    const png = await get("/api/og?m=tslax");
    expect(pngSize(png.bytes)).toEqual({ w: 1200, h: 630 });
  });
});

describe("failures answer the static site card, never cached", () => {
  const broken = { snapshot: () => Promise.reject(new Error("store gone")), nowS: () => 0, series: () => [], dbOrNull: () => null } as unknown as SagittaApi;

  test("a snapshot that fails", async () => {
    const { get, page } = serve(broken);
    const r = await get("/api/og?m=pons");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-og-source")).toBe("fallback");
    expect(r.headers.get("cache-control")).toBe(CARD_CACHE_NONE);
    expect(pngSize(r.bytes)).toEqual({ w: 1200, h: 630 });
    // the page still gets the site's meta and its card
    const p = await page("/m/pons");
    expect(p.status).toBe(200);
    expect(p.meta.image).toBe("https://api.sagitta.broker/api/og");
  });

  test("a render that runs past the deadline", async () => {
    const slow = new OgRenderer({ worker: false, renderFn: () => new Promise(() => {}) });
    const { get } = serve(broken, { renderer: slow, deadlineMs: 50 });
    const r = await get("/api/og");
    expect(r.headers.get("x-og-source")).toBe("fallback");
    expect(r.headers.get("cache-control")).toBe(CARD_CACHE_NONE);
    expect(pngSize(r.bytes)).toEqual({ w: 1200, h: 630 });
    slow.close();
  });
});

describe("the module", () => {
  test("mounts after the API and serves its origins per network", () => {
    expect(sagittaModules().map((m) => m.name)).toEqual(["indexer", "api", "og"]);
    expect(() => ogModule(() => null).routes!(new Router(quiet), {} as never)).toThrow("after the API module");
    expect(publicOrigins({ network: "testnet", local: false, port: 8788 })).toMatchObject({ site: "https://staging.sagitta.broker", api: "https://api-staging.sagitta.broker" });
    expect(publicOrigins({ network: "mainnet", local: true, port: 8787 }).api).toBe("http://127.0.0.1:8787");
  });
});
