import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { PONS } from "@sagitta/config";
import { FILTER_CATEGORIES, MARKET_CATEGORIES, parseMarketKey, RENAMED_CATEGORY } from "@sagitta/sdk";
import { EXAMPLES, type Example } from "./examples";
import { routes, type Route, type RouteId } from "./routes";
import { Address, Cat, Category, Hex, TxHash, Wei, SignedWei, ChainId, MarketKey } from "./primitives";
import { TxRequest, multiTx } from "./tx";
import { Market, MarketsResponse, PoolMarket } from "./market";
import { ARENA_KINDS, ARENA_RESPONSES, ARENA_VIEWS, ArenaKeeper, ArenaRequest, BuyRequest, CreateMarketRequest, SellRequest, arenaView } from "./arena";
import { ProofsDueResponse, ProveRequest } from "./prove";
import { FEED_KINDS, FeedQuery } from "./feed";
import { LeadersQuery } from "./leaders";
import { OgQuery, PageQuery } from "./misc";
import { PoolVolQuery, RunnersQuery, SearchQuery } from "./tokens";
import { CatIn, CategoryIn, LEGACY_CATEGORY } from "./legacy";
import { buildOpenApi } from "./openapi";

const all = Object.entries(routes) as [RouteId, Route][];

function* examples(): Generator<[string, Example, z.ZodType | undefined]> {
  for (const [id, route] of all) {
    const ex = EXAMPLES[id];
    for (const [name, e] of Object.entries(ex?.request ?? {})) yield [`${id} request ${name}`, e, route.body];
    // a route with views answers each one with its own schema, and its examples are named after the views
    for (const [name, e] of Object.entries(ex?.response ?? {})) yield [`${id} response ${name}`, e, route.ok.views ? route.ok.views[name] : route.ok.schema];
  }
}

describe("fixtures round-trip", () => {
  for (const [label, ex, routeSchema] of examples()) {
    test(label, () => {
      // the value parses to itself: no field is unknown to the schema (zod strips unknown keys) and nothing is rewritten
      const out = ex.schema.parse(ex.value);
      expect(out).toEqual(ex.value);
      // and survives JSON, the way it travels
      const wire = JSON.parse(JSON.stringify(out));
      expect(ex.schema.parse(wire)).toEqual(out);
      // the schema a server or client would use for this route keeps every field: no union picks a narrower option
      expect(routeSchema, `${label}: no schema for it on the route`).toBeDefined();
      expect(routeSchema!.parse(wire)).toEqual(wire);
    });
  }

  test("every JSON route has a response example, every body route a request example", () => {
    for (const [id, route] of all) {
      if (route.ok.schema) expect(Object.keys(EXAMPLES[id]?.response ?? {}).length, `${id} response`).toBeGreaterThan(0);
      if (route.body) expect(Object.keys(EXAMPLES[id]?.request ?? {}).length, `${id} request`).toBeGreaterThan(0);
    }
  });

  test("the market examples cover every kind", () => {
    const board = EXAMPLES.getMarkets!.response!.board!.value as z.input<typeof MarketsResponse>;
    expect(new Set(board.markets.map((m) => m.kind))).toEqual(new Set(["pool", "feed", "stock"]));
  });
});

describe("primitives", () => {
  test("addresses", () => {
    expect(Address.safeParse(PONS.token).success).toBe(true);
    expect(Address.safeParse(PONS.token.toLowerCase()).success).toBe(true);
    for (const bad of [PONS.token.slice(2), PONS.token.slice(0, 10), `0xZZ${PONS.token.slice(4)}`, `${PONS.token}00`, "So11111111111111111111111111111111111111112"]) {
      expect(Address.safeParse(bad).success, bad).toBe(false);
    }
  });
  test("hex, hashes and wei", () => {
    expect(Hex.safeParse("0x").success).toBe(true);
    expect(Hex.safeParse("0xabc").success).toBe(false);
    expect(TxHash.safeParse(`0x${"ab".repeat(32)}`).success).toBe(true);
    expect(TxHash.safeParse(`0x${"ab".repeat(31)}`).success).toBe(false);
    expect(Wei.safeParse("0").success).toBe(true);
    expect(Wei.safeParse((2n ** 256n - 1n).toString()).success).toBe(true);
    for (const bad of ["-1", "01", "1.5", "1e18", "", " 1"]) expect(Wei.safeParse(bad).success, bad).toBe(false);
    expect(SignedWei.safeParse("-120").success).toBe(true);
    expect(SignedWei.safeParse("-0").success).toBe(false);
  });
  test("market keys: an address or a /m/:key slug, exactly as the site's parser reads one", () => {
    const ok = [PONS.token, PONS.token.toLowerCase(), "eth-usd", "ETH-USD", "eth-usd-1a2b3c4d5e6f", "pons-1a2b3c4d5e6f", "PONS-1A2B3C4D5E6F", "eth", "0x123", "deadbeef-cafebabe0000"];
    for (const k of ok) expect([k, MarketKey.safeParse(k).success, parseMarketKey(k) !== null]).toEqual([k, true, true]);
    const bad = ["", "-", "a-b-c", "a-b-c-d", "a--b", "pons_1", "../etc", "toolongsymbolxx", "eth-usd-1a2b3c4d5e6", `${PONS.token}00`, "eth usd", "eth-usd/"];
    for (const k of bad) expect([k, MarketKey.safeParse(k).success]).toEqual([k, false]);
    // the same verdict as parseMarketKey on random plain keys (it also forgives surrounding space and one trailing slash)
    let seed = 7;
    const rand = (n: number) => ((seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0) % n);
    const pick = (chars: string, n: number) => Array.from({ length: n }, () => chars[rand(chars.length)]).join("");
    const hex = "0123456789abcdefABCDEF";
    const alnum = `${hex}ghxzGHXZ_.`;
    // addresses near 40 hex digits, and one to four dash-joined parts, often a 12-hex tag, sometimes empty or too long
    const part = () => (rand(3) === 0 ? pick(hex, 11 + rand(3)) : pick(alnum, rand(15)));
    let accepted = 0;
    for (let i = 0; i < 20_000; i++) {
      const k = i % 5 === 0 ? `0${"xX"[rand(2)]}${pick(hex, 39 + rand(3))}` : Array.from({ length: 1 + rand(4) }, part).join("-");
      const ok = parseMarketKey(k) !== null;
      if (ok) accepted++;
      expect([k, MarketKey.safeParse(k).success]).toEqual([k, ok]);
    }
    expect(accepted).toBeGreaterThan(2_000); // the run covers plenty of keys the parser accepts, not only rejects
    expect(OgQuery.safeParse({ m: "eth-usd-1a2b3c4d5e6f" }).success).toBe(true);
    expect(PageQuery.safeParse({ key: "pons-1a2b3c4d5e6f" }).success).toBe(true);
    expect(PageQuery.safeParse({ key: "a-b-c" }).success).toBe(false);
  });
  test("chain ids", () => {
    expect(ChainId.safeParse(4663).success).toBe(true);
    expect(ChainId.safeParse(0).success).toBe(false);
    expect(ChainId.safeParse(-1).success).toBe(false);
    expect(ChainId.safeParse(4663.5).success).toBe(false);
    expect(ChainId.safeParse("4663").success).toBe(false);
  });
  test("transactions", () => {
    const tx = { to: PONS.token, data: "0x", value: "1", chainId: 4663 };
    expect(TxRequest.safeParse(tx).success).toBe(true);
    expect(TxRequest.safeParse({ ...tx, value: 1 }).success).toBe(false);
    const Multi = multiTx(z.object({ kind: z.literal("x") }));
    expect(Multi.safeParse({ txs: [tx], steps: ["one"], summary: { kind: "x" } }).success).toBe(true);
    expect(Multi.safeParse({ txs: [tx, tx], steps: ["one"], summary: { kind: "x" } }).success).toBe(false);
  });
});

describe("markets", () => {
  const board = EXAMPLES.getMarkets!.response!.board!.value as z.input<typeof MarketsResponse>;
  const rows = board.markets.map(({ series: _series, ...m }) => m) as unknown as Record<string, unknown>[];
  const pool = rows.find((m) => m.kind === "pool")!;
  const feed = rows.find((m) => m.kind === "feed")!;
  test("a pool market carries manipulation_cost_hype, a feed market carries feed", () => {
    expect(Market.safeParse(pool).success).toBe(true);
    expect(Market.safeParse(feed).success).toBe(true);
    const { manipulation_cost_hype: _c, ...noCost } = pool;
    expect(Market.safeParse(noCost).success).toBe(false);
    const { feed: _f, ...noFeed } = feed;
    expect(Market.safeParse(noFeed).success).toBe(false);
    expect(Market.safeParse({ ...pool, kind: "feed" }).success).toBe(false);
    expect(Market.safeParse({ ...pool, kind: "memecoin" }).success).toBe(false);
  });
  test("statuses are the v2 core's status(): no warm-up", () => {
    for (const status of ["active", "sunset", "frozen"]) expect(Market.safeParse({ ...pool, status }).success).toBe(true);
    for (const status of ["warming", "paused"]) expect(Market.safeParse({ ...pool, status }).success, status).toBe(false);
  });
  test("the mint gate and side liveness are part of every market", () => {
    for (const k of ["mint_open", "mint_closed"]) {
      const { [k]: _gone, ...rest } = pool;
      expect(Market.safeParse(rest).success, k).toBe(false);
    }
    expect(Market.safeParse({ ...pool, mint_open: false, mint_closed: "paused" }).success).toBe(true);
    expect(Market.safeParse({ ...pool, mint_open: false, mint_closed: "warming" }).success).toBe(false);
    const { live: _l, ...deadless } = pool.up as Record<string, unknown>;
    expect(Market.safeParse({ ...pool, up: deadless }).success).toBe(false);
  });
  test("a feed's class is the core's feedClass", () => {
    const f = feed.feed as Record<string, unknown>;
    expect(Market.safeParse({ ...feed, feed: { ...f, feed_class: "crypto" } }).success).toBe(true);
    expect(Market.safeParse({ ...feed, feed: { ...f, feed_class: "24/5" } }).success).toBe(false);
  });
  test("a stock market: its issuer, session, own symbol and ticker, the feed it reads, and the relayed badge", () => {
    const stock = board.markets.map(({ series: _series, ...m }) => m).find((m) => m.kind === "stock") as Record<string, unknown>;
    const parsed = Market.parse(stock);
    expect(parsed.kind).toBe("stock");
    if (parsed.kind !== "stock") return;
    expect([parsed.symbol, parsed.ticker, parsed.issuer, parsed.badge, parsed.venue, parsed.up.symbol]).toEqual(["TSLAx", "TSLA", "xstocks", "relayed", "jupiter", "TSLAUP"]);
    expect(parsed.feed.account).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    for (const session of ["open", "closed", "weekend", null]) expect(Market.safeParse({ ...stock, session }).success, String(session)).toBe(true);
    expect(Market.safeParse({ ...stock, session: "after-hours" }).success).toBe(false);
    expect(Market.safeParse({ ...stock, issuer: "robinhood" }).success).toBe(false);
    const { issuer: _i, ...noIssuer } = stock;
    expect(Market.safeParse(noIssuer).success).toBe(false);
    const { feed: _f, ...noFeed } = stock;
    expect(Market.safeParse(noFeed).success).toBe(false);
  });
  test("every market names its badge; a relayed market its reading status", () => {
    for (const badge of ["relayed", "history", "chainlink"]) expect(Market.safeParse({ ...feed, badge }).success, badge).toBe(true);
    expect(Market.safeParse({ ...feed, badge: "signed" }).success).toBe(false);
    const { badge: _b, ...noBadge } = feed;
    expect(Market.safeParse(noBadge).success).toBe(false);
    const reading = { next_target: 1_800_000_061, posted: false, newest: 1_800_000_000, round: 12 };
    expect(Market.safeParse({ ...feed, reading }).success).toBe(true);
    expect(Market.safeParse({ ...feed, reading: { ...reading, next_target: null, newest: null, round: null } }).success).toBe(true);
    expect(Market.safeParse({ ...feed, reading: { ...reading, round: 0 } }).success).toBe(false);
    expect(Market.safeParse({ ...feed, reading: { ...reading, posted: "yes" } }).success).toBe(false);
    // a row from a box that predates the relayed feed's account still parses
    const { account: _a, ...older } = feed.feed as Record<string, unknown>;
    expect((Market.parse({ ...feed, feed: older }) as { feed: { account: string | null } }).feed.account).toBeNull();
  });
  test("no depth tiers or caps survive the market model", () => {
    const text = JSON.stringify(z.toJSONSchema(Market));
    for (const gone of ["tier", "cap_eth", "depth", "pool_tvl_usd", "thin", "price_rfstacc", "pot_sol", "curve"]) expect(text, gone).not.toContain(`"${gone}`);
  });
  test("no public key names ETH: the 41 (the 39 *_eth fields, eth and ethUsd) are *_hype, hype and hypeUsd", () => {
    // every property name anywhere in the published OpenAPI document (examples' values aside)
    const keys = new Set<string>();
    const walk = (v: unknown, inProps: boolean) => {
      if (Array.isArray(v)) return v.forEach((x) => walk(x, false));
      if (!v || typeof v !== "object") return;
      for (const [k, x] of Object.entries(v)) {
        if (inProps) keys.add(k);
        walk(x, k === "properties");
      }
    };
    walk(buildOpenApi(), false);
    expect([...keys].filter((k) => /^eth$|^ethUsd$|_eth$/.test(k))).toEqual([]);
    for (const k of ["hype", "hypeUsd", "equity_hype", "owed_hype", "worth_hype", "fee_hype"]) expect(keys, k).toContain(k);
  });
});

describe("arena", () => {
  const alice = "0xa11ce00000000000000000000000000000000001";
  test("every kind has a response schema whose summary echoes it", () => {
    expect(([...ARENA_KINDS] as string[]).sort()).toEqual(Object.keys(ARENA_RESPONSES).sort());
    for (const kind of ARENA_KINDS) {
      const shape = (ARENA_RESPONSES[kind] as unknown as z.ZodObject).shape as { summary: z.ZodObject };
      expect((shape.summary.shape.kind as z.ZodLiteral).value).toBe(kind);
    }
  });
  test("settle is gone with the curves, touch and activate with the v2 core; keeper kinds are in", () => {
    for (const gone of ["settle", "touch", "activate"]) expect(ARENA_KINDS, gone).not.toContain(gone as never);
    for (const k of ["execute", "poke", "claim", "retire"]) expect(ARENA_KINDS).toContain(k as never);
  });
  test("buy and sell validate their fields", () => {
    const buy = { kind: "buy", payer: alice, market: "PONS", side: "UP", hype: 0.01 } as const;
    expect(BuyRequest.parse(buy)).toEqual(buy);
    expect(BuyRequest.safeParse({ ...buy, hype: 0 }).success).toBe(false);
    // the amount is in HYPE: a body naming it eth (the Robinhood Chain line's key) or sol is refused
    expect(BuyRequest.safeParse({ ...buy, hype: undefined, eth: 0.01 }).success).toBe(false);
    expect(BuyRequest.safeParse({ ...buy, hype: undefined, sol: 0.01 }).success).toBe(false);
    expect(BuyRequest.safeParse({ ...buy, side: "sideways" }).success).toBe(false);
    expect(SellRequest.safeParse({ kind: "sell", payer: alice, market: "PONS", side: "DOWN", pct: 101 }).success).toBe(false);
    expect(ArenaRequest.safeParse({ kind: "settle", payer: alice, market: "PONS", side: "UP" }).success).toBe(false);
  });
  test("bodies read any-case sides and amounts as numbers or decimal strings", () => {
    const buy = { kind: "buy", payer: alice, market: "PONS" } as const;
    expect(BuyRequest.parse({ ...buy, side: "down", hype: "0.05" })).toMatchObject({ side: "DOWN", hype: 0.05 });
    expect(ArenaRequest.parse({ ...buy, side: " Up ", hype: 0.05 })).toMatchObject({ side: "UP" });
    expect(SellRequest.parse({ kind: "sell", payer: alice, market: "PONS", side: "up", pct: "50" })).toMatchObject({ side: "UP", pct: 50 });
    // what Number() would have bent, the schema refuses
    for (const hype of [true, "0x10", "", "abc", "1e18"]) expect(BuyRequest.safeParse({ ...buy, side: "UP", hype }).success, String(hype)).toBe(false);
  });
  test("create-market needs a mint or a pool", () => {
    expect(CreateMarketRequest.safeParse({ kind: "create-market", payer: alice }).success).toBe(false);
    expect(CreateMarketRequest.safeParse({ kind: "create-market", payer: alice, mint: alice }).success).toBe(true);
    expect(ArenaRequest.safeParse({ kind: "create-market", payer: alice }).success).toBe(false);
    expect(ArenaRequest.safeParse({ kind: "create-market", payer: alice, pool: alice }).success).toBe(true);
  });
});

describe("arena views", () => {
  const alice = "0xa11ce00000000000000000000000000000000001";
  const keeper = EXAMPLES.getArena!.response!.keeper!.value as z.input<typeof ArenaKeeper>;
  test("one schema per view, keyed like the route's cache", () => {
    expect(Object.keys(ARENA_VIEWS).sort()).toEqual(Object.keys(routes.getArena.cache).sort());
    expect(routes.getArena.ok.views).toBe(ARENA_VIEWS);
  });
  test("a union of the views would lose the keeper's answer, so there is none", () => {
    // a keeper answer with no markets also parses as the market list: a union returns { markets: [] } and drops the
    // proofs due, burn and how
    const idle = { ...keeper, markets: [] };
    expect(z.union(Object.values(ARENA_VIEWS) as unknown as [z.ZodType, z.ZodType]).parse(idle)).not.toEqual(idle);
    expect(ArenaKeeper.parse(idle)).toEqual(idle);
  });
  test("the query picks the view in a fixed order", () => {
    expect(arenaView({})).toBe("board");
    expect(arenaView({ who: alice })).toBe("who");
    expect(arenaView({ list: "" })).toBe("list");
    expect(arenaView({ keeper: "1", who: alice })).toBe("keeper");
    expect(arenaView({ list: "1", pools: alice })).toBe("list");
    expect(arenaView({ pools: alice, keeper: "1" })).toBe("pools");
  });
});

describe("queries read URL strings", () => {
  test("feed n: 1–200, default 40, clamped", () => {
    const n = (v: string) => FeedQuery.parse({ w: "0xa11ce00000000000000000000000000000000001", n: v }).n;
    expect(n("40")).toBe(40);
    expect([n("201"), n("1e9"), n("-3"), n(""), n("0"), n("abc"), n("7.9")]).toEqual([200, 200, 1, 40, 40, 40, 7]);
    expect(FeedQuery.parse({}).n).toBeUndefined();
  });
  test("leaders hours: 1–168, default 24, clamped", () => {
    expect(LeadersQuery.parse({ active: "24" }).active).toBe(24);
    expect(LeadersQuery.parse({ active: 12 }).active).toBe(12);
    const h = (v: string) => LeadersQuery.parse({ markets: v }).markets;
    expect([h("169"), h(""), h("0"), h("junk"), h("-5"), h("2.5")]).toEqual([168, 24, 24, 24, 1, 2]);
  });
  test("search q is trimmed and cut to 48 characters", () => {
    expect(SearchQuery.parse({ q: "  pons " }).q).toBe("pons");
    expect(SearchQuery.parse({ q: "x".repeat(60) }).q.length).toBe(48);
  });
  test("poolvol ids: 1–20 addresses, blanks skipped", () => {
    const a = PONS.tokenPool;
    expect(PoolVolQuery.parse({ ids: ` ${a} ,, ${a.toLowerCase()} ` }).ids).toEqual([a, a.toLowerCase()]);
    expect(PoolVolQuery.safeParse({ ids: "" }).success).toBe(false);
    expect(PoolVolQuery.safeParse({ ids: `${a},nope` }).success).toBe(false);
    expect(PoolVolQuery.safeParse({ ids: Array(21).fill(a).join(",") }).success).toBe(false);
    expect(PoolVolQuery.safeParse({ ids: Array(20).fill(a).join(",") }).success).toBe(true);
  });
});

describe("feed", () => {
  test("feed kinds: settle dropped, commit/refund/donate/reanchor added", () => {
    expect(FEED_KINDS).not.toContain("settle" as never);
    for (const k of ["buy", "sell", "claim", "rebalance", "listed", "burn", "commit", "refund", "donate", "reanchor", "roll", "convert"]) expect(FEED_KINDS).toContain(k as never);
  });
});

describe("categories", () => {
  test("the Category and Cat enums are the SDK's lists, in its order: stocks first, plain names", () => {
    expect(Category.options).toEqual([...MARKET_CATEGORIES]);
    expect(Cat.options).toEqual([...FILTER_CATEGORIES]);
    for (const old of ["meme", "major", "stonk"]) expect(Category.safeParse(old).success).toBe(false);
  });

  test("the rename's window: the old names are read as the new ones on input, and only new names come out", () => {
    for (const [old, now] of [
      ["meme", "memecoin"],
      ["major", "crypto"],
      ["stonk", "stock"],
    ] as const) {
      expect(CategoryIn.parse(old)).toBe(now);
      expect(CatIn.parse(old)).toBe(now);
      expect(LEGACY_CATEGORY[old]).toBe(now);
      expect(RENAMED_CATEGORY[old]).toBe(now); // the app reads old ?cat= links the same way
    }
    for (const c of MARKET_CATEGORIES) expect(CategoryIn.parse(c)).toBe(c);
    expect(CategoryIn.safeParse("nonsense").success).toBe(false);
    // an older box response: a market and a search hit still carrying the old names parse, renamed
    const board = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value);
    const OLD: Record<string, string> = { stock: "stonk", crypto: "major", memecoin: "meme" };
    const old = { ...board, markets: board.markets.map((m) => ({ ...m, category: OLD[m.category] ?? m.category })) };
    expect(MarketsResponse.parse(old).markets.map((m) => m.category)).toEqual(board.markets.map((m) => m.category));
    // the `cat` query: ?cat=meme reads as memecoin
    expect(SearchQuery.parse({ q: "pons", cat: "meme" }).cat).toBe("memecoin");
    expect(RunnersQuery.parse({ cat: "stonk" }).cat).toBe("stock");
    // what goes out: encoding gives the new names, and the documented responses name only them
    expect(z.encode(CategoryIn, "stock")).toBe("stock");
    const doc = JSON.stringify(buildOpenApi().components);
    expect(JSON.parse(doc).schemas.Category.enum).toEqual([...MARKET_CATEGORIES]);
    // the search and runners filter (Cat) is documented only with its routes, which Elysium's document hides
    expect(JSON.parse(doc).schemas.Cat).toBeUndefined();
  });
});

describe("v4 markets (C3)", () => {
  const alice = "0xa11ce00000000000000000000000000000000001";
  const oracle = "0x0000000000000000000000000000000000000c1e";
  const { series: _series, ...base } = (EXAMPLES.getMarkets!.response!.board!.value as { markets: Record<string, unknown>[] }).markets.find((m) => m.kind === "pool")!;

  test("a v4 market is a pool market on venue uniswap-v4, with its terms, proof status and an optional burn panel", () => {
    const v4 = {
      ...base,
      venue: "uniswap-v4",
      oracle: { ...(base.oracle as object), venue: "uniswap-v4", pool: oracle },
      v4: { oracle, pool_id: `0x${"11".repeat(32)}`, hooks: "0x0000000000000000000000000000000000000000", proof_fee_hype: 0.00012, freeze_due: false, loss_run: null },
      proof: { next_target: 1_800_000_001, fetch_by: 1_800_000_011, post_by: 1_800_000_121, posted: false, newest: 1_800_000_000 },
      burn: { next_window: 1_800_000_600, vault_hype: 0.2, next_spend_hype: 0.006, burned_coin: 1_250_000, move_cap_pct: 0.2998, expected_pay_pct: 25.9, pending_fees_coin: null, pending_tax_coin: 12.5 },
    };
    expect(PoolMarket.parse(v4)).toMatchObject({ kind: "pool", venue: "uniswap-v4" });
    expect(PoolMarket.safeParse({ ...v4, venue: "uniswap-v5" }).success).toBe(false);
    expect(PoolMarket.safeParse({ ...v4, proof: { ...v4.proof, posted: "no" } }).success).toBe(false);
  });

  test("a quote market names its quote token and an ETH reference price", () => {
    const q = { ...base, oracle: { ...(base.oracle as object), quote: "USDG", quote_token: alice, ref_hype: 0.0000004 } };
    expect(PoolMarket.parse(q).oracle).toMatchObject({ quote: "USDG", quote_token: alice, ref_hype: 0.0000004 });
  });

  test("a market row from a box that predates accrued_burn_hype reads 0", () => {
    const { accrued_burn_hype: _a, ...older } = base;
    expect((PoolMarket.parse(older) as { accrued_burn_hype: number }).accrued_burn_hype).toBe(0);
  });

  test("prove is also an arena kind: POST /api/prove's body with a kind", () => {
    expect(ARENA_KINDS).toContain("prove" as never);
    expect(ArenaRequest.safeParse({ kind: "prove", payer: alice, market: "PONS" }).success).toBe(true);
    expect(ArenaRequest.safeParse({ kind: "prove", payer: alice, market: "PONS", tau: "1800000001", beneficiary: alice }).success).toBe(true);
    expect(ArenaRequest.safeParse({ kind: "prove", payer: alice }).success).toBe(false);
  });

  test("POST /api/prove: a market, an optional second (a number or a decimal string) and beneficiary", () => {
    expect(ProveRequest.safeParse({ payer: alice, market: "PONS" }).success).toBe(true);
    expect(ProveRequest.parse({ payer: alice, market: "PONS", tau: "1800000001", beneficiary: alice })).toMatchObject({ tau: 1_800_000_001 });
    expect(ProveRequest.safeParse({ payer: alice }).success).toBe(false);
    expect(ProveRequest.safeParse({ payer: alice, market: "PONS", tau: "0x10" }).success).toBe(false);
    expect(ProveRequest.safeParse({ payer: alice, market: "PONS", tau: 0 }).success).toBe(false);
  });

  test("GET /api/proofs-due lists proofs due and the burn grid, four seconds of it", () => {
    const k = ProofsDueResponse.parse({
      at: 1_800_000_130_000,
      proofs_due: [{ oracle, pool_id: null, tau: 10, fetch_by: 20, post_by: 130, markets: [{ market: alice, ticker: "PONS", kind: "ticket", tickets: 2, exposure_hype: 0.1, earns_hype: 0.00024, freeze_due: false }], posted: false }],
      burn_grid: { oracle, next_window: 1_200, grid: [{ tau: 1_199, posted: true }, { tau: 599, posted: true }, { tau: 0, posted: false }, { tau: 0, posted: false }], ready: false },
    });
    expect(k.proofs_due[0]!.markets[0]!.tickets).toBe(2);
    expect(ProofsDueResponse.safeParse({ ...k, burn_grid: { ...k.burn_grid!, grid: [] } }).success).toBe(false);
    expect(ProofsDueResponse.safeParse({ ...k, proofs_due: [{ ...k.proofs_due[0]!, markets: [] }] }).success).toBe(false);
  });
});
