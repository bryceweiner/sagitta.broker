import { afterAll, describe, expect, test } from "bun:test";
import { Inflight, LruCache, stableJson } from "../src/cache";
import { KOI, TSLAX, WALLET } from "../src/fixtures";
import { OgRenderer, cardId, cardKey, marketPrint } from "../src/renderer";
import type { Card } from "../src/types";

const bytes = (n: number, fill = 1) => new Uint8Array(n).fill(fill);
const lru = (maxEntries: number, maxBytes: number) => new LruCache<Uint8Array>({ maxEntries, maxBytes, sizeOf: (b) => b.byteLength });

describe("LruCache", () => {
  test("evicts the least recently used past the entry cap; reads refresh recency", () => {
    const c = lru(3, 1e9);
    c.set("a", bytes(1));
    c.set("b", bytes(1));
    c.set("c", bytes(1));
    c.get("a"); // a is now the newest: b, c, a
    c.set("d", bytes(1)); // b goes
    expect(c.keys()).toEqual(["c", "a", "d"]);
    expect(c.has("b")).toBe(false);
    expect(c.size).toBe(3);
  });

  test("evicts past the byte cap and keeps the byte count exact", () => {
    const c = lru(100, 10);
    c.set("a", bytes(4));
    c.set("b", bytes(4));
    expect(c.bytes).toBe(8);
    c.set("c", bytes(4));
    expect(c.has("a")).toBe(false);
    expect(c.bytes).toBe(8);
    c.set("b", bytes(2)); // replacing adjusts the total
    expect(c.bytes).toBe(6);
    c.delete("c");
    expect(c.bytes).toBe(2);
  });

  test("a value bigger than the byte cap is not stored and evicts nothing", () => {
    const c = lru(10, 5);
    c.set("a", bytes(3));
    expect(c.set("huge", bytes(6))).toBe(false);
    expect(c.keys()).toEqual(["a"]);
  });

  test("peek does not refresh recency", () => {
    const c = lru(2, 1e9);
    c.set("a", bytes(1));
    c.set("b", bytes(1));
    c.peek("a");
    c.set("c", bytes(1));
    expect(c.has("a")).toBe(false);
  });

  test("rejects caps below one", () => {
    expect(() => lru(0, 10)).toThrow();
  });
});

describe("Inflight and keys", () => {
  test("concurrent runs for one key share one call", async () => {
    const f = new Inflight<number>();
    let calls = 0;
    const slow = () => new Promise<number>((r) => setTimeout(() => r(++calls), 10));
    const [a, b] = await Promise.all([f.run("k", slow), f.run("k", slow)]);
    expect([a, b, calls]).toEqual([1, 1, 1]);
    expect(f.size).toBe(0);
    expect(await f.run("k", slow)).toBe(2);
  });

  test("stableJson ignores key order and undefined fields", () => {
    expect(stableJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(stableJson({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }));
  });

  test("a card's key changes with its data; its id does not", () => {
    const a: Card = { kind: "market", data: KOI };
    const b: Card = { kind: "market", data: { ...KOI, pots: { up: 1, down: 2 } } };
    expect(cardId(a)).toBe("market:koi-1a2b3c4d5e6f");
    expect(cardId(b)).toBe("market:koi-1a2b3c4d5e6f");
    expect(cardKey(a)).not.toBe(cardKey(b));
    expect(cardKey(a)).toBe(cardKey({ kind: "market", data: { ...KOI } }));
    expect(cardId({ kind: "wallet", data: WALLET })).toBe(`wallet:${WALLET.address.toLowerCase()}`);
    expect(cardId({ kind: "site" })).toBe("site");
  });
});

describe("a market card's key is what it prints", () => {
  const key = (data: typeof KOI) => cardKey({ kind: "market", data });

  test("moves below the card's precision are the same picture: one key, so one render and one state tag", () => {
    // pots and NAV print to four significant digits; the price at four; the 24 h move to two decimals
    const nudged = { ...KOI, pots: { up: KOI.pots.up + 1e-7, down: KOI.pots.down - 1e-7 }, nav: { up: KOI.nav.up, down: KOI.nav.down! + 1e-12 }, asOf: KOI.asOf + 600, hypeUsd: 9_999 };
    expect(key(nudged)).toBe(key(KOI));
    // not drawn on the card: its sibling count (the preview's) and the HYPE price
    expect(key({ ...KOI, siblings: 4 })).toBe(key(KOI));
  });

  test("anything it prints is a new key: a pot, a payout, the price, the badge, the chart, a name", () => {
    expect(key({ ...KOI, pots: { up: 12.4, down: KOI.pots.down } })).not.toBe(key(KOI));
    expect(key({ ...KOI, price: KOI.price! * 1.01 })).not.toBe(key(KOI));
    expect(key({ ...KOI, mintsPaused: true })).not.toBe(key(KOI));
    expect(key({ ...KOI, series: KOI.series!.slice(1) })).not.toBe(key(KOI));
    expect(key({ ...KOI, name: "Koy" })).not.toBe(key(KOI));
    expect(key({ ...KOI, manipulationCostHype: 2.5 })).not.toBe(key(KOI));
  });

  test("a stock or feed card's relative time is printed, so it is in the key, apart from the rest of the face", () => {
    const live = { ...TSLAX, feed: { state: "live" as const, updatedAt: TSLAX.asOf - 60 } };
    const later = { ...live, asOf: live.asOf + 600 };
    expect(cardKey({ kind: "market", data: later })).not.toBe(cardKey({ kind: "market", data: live }));
    expect(marketPrint(later).face).toEqual(marketPrint(live).face);
    expect(marketPrint(later).clock).toEqual([" · last reading 11 min ago"]);
  });
});

describe("OgRenderer", () => {
  const png = (tag: number) => bytes(100, tag);
  const wallet = (i: number): Card => ({ kind: "wallet", data: { ...WALLET, address: `0x${(i + 1).toString(16).padStart(40, "0")}` } });
  const market = (key: string): Card => ({ kind: "market", data: { ...KOI, key } });
  const after = (ms: number, v: Uint8Array) => new Promise<Uint8Array>((res) => setTimeout(() => res(v), ms));

  test("renders once, then serves the cache; latest() finds the newest card for an id", async () => {
    let calls = 0;
    const r = new OgRenderer({ worker: false, renderFn: async () => png(++calls) });
    const a = await r.render({ kind: "market", data: KOI });
    const b = await r.render({ kind: "market", data: KOI });
    expect([a.source, b.source, calls]).toEqual(["render", "cache", 1]);
    await r.prerender({ kind: "market", data: { ...KOI, price: 1 } });
    expect(r.latest(`market:${KOI.key}`)?.[0]).toBe(2);
    expect(r.latest("market:nope")).toBeNull();
    expect(r.stats()).toMatchObject({ hits: 1, renders: 2, fallbacks: 0, entries: 2, bytes: 200 });
  });

  test("concurrent requests for the same card render once", async () => {
    let calls = 0;
    const r = new OgRenderer({ worker: false, renderFn: () => new Promise((res) => setTimeout(() => res(png(++calls)), 20)) });
    const out = await Promise.all([1, 2, 3].map(() => r.render({ kind: "market", data: TSLAX })));
    expect(calls).toBe(1);
    expect(out.map((o) => o.source)).toEqual(["render", "render", "render"]);
  });

  test("a failed render answers with the fallback card and is not cached", async () => {
    let calls = 0;
    const r = new OgRenderer({
      worker: false,
      renderFn: async () => {
        calls++;
        throw new Error("boom");
      },
    });
    const a = await r.render({ kind: "site" });
    expect(a.source).toBe("fallback");
    expect(a.error).toBe("boom");
    expect(a.png).toEqual(await r.fallback());
    await r.render({ kind: "site" });
    expect(calls).toBe(2);
    expect(r.stats().entries).toBe(0);
  });

  test("a slow render answers with the fallback after the timeout", async () => {
    const r = new OgRenderer({ worker: false, timeoutMs: 30, renderFn: () => new Promise((res) => setTimeout(() => res(png(1)), 300)) });
    const t = performance.now();
    const out = await r.render({ kind: "site" });
    expect(out.source).toBe("fallback");
    expect(performance.now() - t).toBeLessThan(250);
    expect(r.stats().timeouts).toBe(1);
  });

  test("a full queue answers with the fallback at once", async () => {
    const r = new OgRenderer({ worker: false, maxQueue: 1, renderFn: () => new Promise((res) => setTimeout(() => res(png(1)), 30)) });
    const [a, b] = await Promise.all([r.render({ kind: "market", data: KOI }), r.render({ kind: "market", data: TSLAX })]);
    expect([a.source, b.source]).toEqual(["render", "fallback"]);
    expect(b.error).toContain("queue full");
  });

  test("prerendered cards are pinned: a flood of request-only cards never evicts them", async () => {
    const r = new OgRenderer({ worker: false, maxEntries: 4, renderFn: async () => png(1) });
    await r.prerender({ kind: "market", data: KOI });
    await r.prerender({ kind: "market", data: TSLAX });
    for (let i = 0; i < 40; i++) await r.render(wallet(i));
    expect(r.latest(`market:${KOI.key}`)).not.toBeNull();
    expect(r.latest(`market:${TSLAX.key}`)).not.toBeNull();
    expect((await r.render({ kind: "market", data: KOI })).source).toBe("cache");
    expect(r.stats()).toMatchObject({ pinned: 2, entries: 6, renders: 42 });
    // A newer prerender replaces its id's pinned card; the old one is gone.
    await r.prerender({ kind: "market", data: { ...KOI, price: 2 } });
    expect(r.stats().pinned).toBe(2);
    expect((await r.render({ kind: "market", data: { ...KOI, price: 2 } })).source).toBe("cache");
  });

  test("a request flood cannot shut prerenders out: each has its own queue, and the two take turns", async () => {
    const order: string[] = [];
    const r = new OgRenderer({
      worker: false,
      maxQueue: 3,
      renderFn: (card) => {
        order.push(card.kind);
        return after(5, png(1));
      },
    });
    const flood = Array.from({ length: 10 }, (_, i) => r.render(wallet(i)));
    const pre = r.prerender({ kind: "market", data: KOI });
    const out = await Promise.all(flood);
    expect((await pre).source).toBe("render");
    expect(out.filter((o) => o.source === "render").length).toBe(3);
    expect(out.find((o) => o.source === "fallback")?.error).toContain("queue full (3 requests)");
    // The prerender ran right after the request already running, not behind the queued ones.
    expect(order).toEqual(["wallet", "market", "wallet", "wallet"]);
  });

  test("a burst of prerenders longer than timeoutMs completes: each render's clock starts when it runs", async () => {
    const r = new OgRenderer({ worker: false, timeoutMs: 100, renderFn: () => after(15, png(1)) });
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => r.prerender(market(`m${i}`))));
    expect(out.map((o) => o.source)).toEqual(Array(12).fill("render"));
    expect(r.stats()).toMatchObject({ timeouts: 0, pinned: 12, queued: 0 });
  });

  // The burst above failed on CI's 1-vCPU runner with the first render falling back: its clock started when it was
  // dequeued, in the middle of the burst's synchronous enqueues, while the render itself ran in a later task, so a
  // stall of the process in between counted against it. This stalls the thread there on purpose.
  test("a stall between a render's dequeue and its start does not count against it", async () => {
    const r = new OgRenderer({ worker: false, timeoutMs: 100, renderFn: () => after(15, png(1)) });
    const first = r.prerender(market("s0"));
    const t = performance.now();
    while (performance.now() - t < 150) {
      // the thread stalls past timeoutMs before the first render's own task runs
    }
    const rest = Array.from({ length: 3 }, (_, i) => r.prerender(market(`s${i + 1}`)));
    const out = await Promise.all([first, ...rest]);
    expect(out.map((o) => o.source)).toEqual(Array(4).fill("render"));
    expect(r.stats()).toMatchObject({ timeouts: 0, pinned: 4, queued: 0 });
  });

  // Timed at three times the scale it once was: CI's runner stalled ~85 ms here, past a 40 ms margin. The request
  // answers at its own timeout (~300 ms); without the timeout it would answer at its render's end (420 ms or later).
  test("a queued request answers within timeoutMs; the render it waited behind is not cut short", async () => {
    const r = new OgRenderer({ worker: false, timeoutMs: 300, renderFn: () => after(210, png(1)) });
    const t = performance.now();
    const first = r.prerender(market("a"));
    const second = r.prerender(market("b"));
    const req = r.render(wallet(1)); // runs second (turns), from ~210 ms; its 300 ms are up before it ends
    const late = await req;
    expect(late.source).toBe("fallback");
    expect(late.error).toContain("timed out");
    expect(performance.now() - t).toBeLessThan(400);
    expect((await first).source).toBe("render");
    expect((await second).source).toBe("render");
    expect(r.stats()).toMatchObject({ timeouts: 1, workerRestarts: 0, queued: 0 });
  });

  describe("in a Bun Worker", () => {
    // These check that real cards render in the Worker, not the timeout (the tests above inject short ones). A fresh
    // Worker's first render also starts the Worker, loads the fonts and initialises the WASM, which took 4.1-4.6 s on
    // CI's 1-vCPU runner against the 4 s default, so these renders get room to finish.
    const r = new OgRenderer({ timeoutMs: 30_000 });
    afterAll(() => r.close());

    test("renders real cards off the main thread", async () => {
      const out = await r.render({ kind: "market", data: KOI });
      expect(out.source).toBe("render");
      const v = new DataView(out.png.buffer, out.png.byteOffset, out.png.byteLength);
      expect([v.getUint32(16), v.getUint32(20)]).toEqual([1200, 630]);
      expect(r.stats().workerAlive).toBe(true);
      expect((await r.render({ kind: "market", data: KOI })).source).toBe("cache");
    });

    test("renders sent together run one after another, and all complete", async () => {
      const out = await Promise.all([r.render({ kind: "market", data: TSLAX }), r.prerender({ kind: "wallet", data: WALLET }), r.render({ kind: "site" })]);
      expect(out.map((o) => o.source)).toEqual(["render", "render", "render"]);
      expect(r.stats()).toMatchObject({ queued: 0, workerRestarts: 0, workerAlive: true });
    });

    test("a stuck worker is replaced and its requests fall back", async () => {
      const slow = new OgRenderer({ timeoutMs: 1 });
      const out = await slow.render({ kind: "wallet", data: WALLET });
      expect(out.source).toBe("fallback");
      expect(slow.stats()).toMatchObject({ timeouts: 1, workerRestarts: 1, workerAlive: false });
      slow.close();
    });
  });
});
