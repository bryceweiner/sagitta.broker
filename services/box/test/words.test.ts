// Nothing the box's API serves on Elysium names another line's coin, chain, venue or explorer (docs/decisions.md, "Guard
// words"): every string in every answer of a box on chain 99801 (the relayed story: xStocks' TSLAx on its relayed feed),
// the read routes, the trading API's views and kinds, the refusals of coin listing and coin search, the API's prose
// (the arena's rules, its fill texts, the race's rule), and the OpenAPI document it serves at /api. Held to
// @sagitta/copy's list for text that names markets: SOL / USD is a market here, an amount in SOL never passes.
import { describe, expect, test } from "bun:test";
import { MARKET_TEXT_WORDS, otherWords } from "@sagitta/copy";
import { RACE_RULE } from "@sagitta/sdk";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { createLogger } from "../src/log";
import { ARENA, COIN_LISTING_REFUSED, MATURES } from "../src/sagitta/arena";
import { SagittaApi } from "../src/sagitta/context";
import { sagittaRoutes } from "../src/sagitta/module";
import { REFERENCE } from "../src/sagitta/reads";
import { COIN_SEARCH_REFUSED } from "../src/sagitta/tokens";
import { A } from "../../indexer/test/sagitta-story";
import { KEEPER, RELAYED_DEPLOYMENT as DEPLOYMENT, relayedDb, TS } from "./relayed-story";

const quiet = createLogger({ level: "error", sink: () => {} });
const ALICE = "0xa11ce00000000000000000000000000000000001";

/** Every string in a JSON value, its keys left out. */
const stringsOf = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(stringsOf) : v && typeof v === "object" ? Object.values(v).flatMap(stringsOf) : [];

describe("what the box's API serves on Elysium names no other line's word", async () => {
  const db = await relayedDb();
  const api = new SagittaApi({ db: () => db, deployment: DEPLOYMENT, chainId: 99_801, client: null, memo: new Memo(), now: () => TS(1_100) * 1000, log: quiet, exclude: [KEEPER] });
  /**
   * The story's markets' own names, as the chain records them (its coin's symbol, its side tokens' names and symbols):
   * data a market carries under any name a lister gave it, not the API's words. The story is the indexer's shared fixture,
   * whose pool market and side tokens predate this line; everything else served is held to the list.
   */
  const snap = await api.snapshot();
  const chainNames = new Set(
    snap.markets.flatMap((m) => [m.symbol, ...m.symbols, ...m.names].filter((x): x is string => typeof x === "string").flatMap((x) => [x, x.replace(/×/g, "x")])),
  );
  const named = (s: string) => chainNames.has(s) || chainNames.has(s.replace(/ #\d+$/, "")) || chainNames.has(s.replace(/\d+$/, ""));
  /** Each of the other lines' words in `strings` the API wrote itself, with where it was served. */
  const hitsIn = (where: string, strings: readonly string[]) =>
    strings.filter((s) => !named(s)).flatMap((s) => otherWords(s, MARKET_TEXT_WORDS).map((w) => `${where}: "${w}" in ${JSON.stringify(s.slice(0, 160))}`));
  const router = new Router(quiet);
  sagittaRoutes(router, api);
  const call = async (path: string, init?: RequestInit) => {
    const res = await router.handle(new Request(`http://box${path}`, init), "127.0.0.1");
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* a page or an image: its text as it is */
    }
    return { status: res.status, body };
  };

  test("every read route and the trading API's views", async () => {
    const paths = [
      "/api/markets",
      "/api/feed",
      `/api/feed?m=${A.feedMarket}`,
      `/api/feed?w=${ALICE}`,
      "/api/leaders",
      `/api/leaders?m=${A.feedMarket}`,
      "/api/leaders?active=24",
      "/api/leaders?markets=24",
      "/api/winners",
      `/api/ref?w=${ALICE}`,
      "/api/price",
      `/api/readings?market=${A.feedMarket}`,
      "/api/deployment",
      "/tokenlist.json",
      "/api/proofs-due",
      `/api/portfolio?wallet=${ALICE}`,
      "/api/arena",
      "/api/arena?list=1",
      "/api/arena?keeper=1",
      `/api/arena?who=${ALICE}`,
      `/api/arena?pools=${A.coin}`,
      `/api/arena?seed=${A.coin}`,
      "/api/search?q=tesla",
      "/api/runners",
    ];
    const hits: string[] = [];
    let strings = 0;
    for (const p of paths) {
      const r = await call(p);
      const s = stringsOf(r.body);
      strings += s.length;
      hits.push(...hitsIn(`GET ${p} (${r.status})`, s));
    }
    expect(strings).toBeGreaterThan(200);
    expect(hits).toEqual([]);
  });

  test("coin listing and coin search are refused on Elysium, in this line's words", async () => {
    for (const p of [`/api/arena?pools=${A.coin}`, `/api/arena?seed=${A.coin}`]) expect(await call(p)).toEqual({ status: 400, body: { error: COIN_LISTING_REFUSED } });
    for (const p of ["/api/search?q=tesla", "/api/runners"]) expect(await call(p)).toEqual({ status: 400, body: { error: COIN_SEARCH_REFUSED } });
    const create = await call("/api/arena", { method: "POST", body: JSON.stringify({ kind: "create-market", mint: A.coin, payer: ALICE }) });
    expect(create).toEqual({ status: 400, body: { error: COIN_LISTING_REFUSED } });
  });

  test("every POST kind's answer, a refusal or a build", async () => {
    const bodies = [
      { kind: "buy", market: "TSLAx", side: "UP", hype: 0.1, payer: ALICE },
      { kind: "sell", market: "TSLAx", side: "DOWN", pct: 100, payer: ALICE },
      { kind: "execute", market: "TSLAx", payer: ALICE },
      { kind: "poke", market: "TSLAx", payer: ALICE },
      { kind: "claim", payer: ALICE },
      { kind: "retire", market: "TSLAx", payer: ALICE },
      { kind: "prove", market: "TSLAx", payer: ALICE },
      { kind: "create-market", mint: A.coin, payer: ALICE },
      { kind: "settle", market: "TSLAx", payer: ALICE },
    ];
    const hits: string[] = [];
    for (const b of bodies) {
      const r = await call("/api/arena", { method: "POST", body: JSON.stringify(b) });
      expect(r.status, b.kind).toBeLessThan(500);
      hits.push(...hitsIn(`POST /api/arena ${b.kind} (${r.status})`, stringsOf(r.body)));
    }
    expect(hits).toEqual([]);
  });

  test("the API's own prose: the arena's rules, each kind of market's fill, the race's rule", () => {
    const prose = [...ARENA.rules, ...Object.values(MATURES), RACE_RULE, COIN_LISTING_REFUSED, COIN_SEARCH_REFUSED];
    expect(hitsIn("prose", prose)).toEqual([]);
    // they speak HYPE where they name a unit
    for (const s of [...ARENA.rules.filter((r) => /gain|score/i.test(r)), RACE_RULE]) expect(s).toContain("HYPE");
  });

  test("the OpenAPI document (/api?spec=1) and its page", async () => {
    const doc = await call("/api?spec=1");
    expect(doc.status).toBe(200);
    const strings = stringsOf(doc.body);
    expect(strings.length).toBeGreaterThan(1_000);
    expect(hitsIn("the OpenAPI document", strings)).toEqual([]);
    // the Robinhood Chain line's PONS examples (its coin and side tokens) are gone, and the chain is Elysium's; Pons
    // itself is named only as a memecoin launchpad
    expect(REFERENCE.json).not.toMatch(/"PONS(?:UP|DN)?"|\$PONS\b/);
    expect(REFERENCE.json).toContain('"chainId":99901');
    expect(hitsIn("the reference page", [REFERENCE.html])).toEqual([]);
  });
});
