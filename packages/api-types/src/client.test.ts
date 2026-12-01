import { afterEach, describe, expect, test } from "bun:test";
import { PONS } from "@sagitta/config";
import { ApiError, createClient, DEFAULT_BASE_URL, type Fetch, type FetchInit, type SagittaClient } from "./client";
import { EXAMPLES } from "./examples";
import { routes, type Route, type RouteId } from "./routes";
import { arenaView } from "./arena";

type Call = { url: URL; init: FetchInit & { signal?: unknown } };

/** A fetch double: records each call and answers with `reply` (a JSON value, or a full response). */
function fake(reply: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const text = typeof reply === "string" ? reply : JSON.stringify(reply);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  return { fetch, calls };
}

const ALICE = "0xa11ce00000000000000000000000000000000001";
const MARKET = "0xaa00000000000000000000000000000000000001";
const ex = (id: RouteId, part: "request" | "response", name: string) => {
  const e = EXAMPLES[id]?.[part]?.[name];
  if (!e) throw new Error(`no example ${id}.${part}.${name}`);
  return e.value;
};

describe("client basics", () => {
  test("defaults to https://api.sagitta.broker and trims a trailing slash", async () => {
    expect(DEFAULT_BASE_URL).toBe("https://api.sagitta.broker");
    const a = fake(ex("getPrice", "response", "price"));
    await createClient({ fetch: a.fetch }).price();
    expect(a.calls[0]!.url.href).toBe("https://api.sagitta.broker/api/price");
    const b = fake(ex("getPrice", "response", "price"));
    const api = createClient({ fetch: b.fetch, baseUrl: "http://127.0.0.1:8787/" });
    expect(api.baseUrl).toBe("http://127.0.0.1:8787");
    await api.price();
    expect(b.calls[0]!.url.href).toBe("http://127.0.0.1:8787/api/price");
  });

  test("GETs send no headers of their own (simple CORS requests, no preflight)", async () => {
    const f = fake(ex("getFeed", "response", "global"));
    await createClient({ fetch: f.fetch }).feed({ w: ALICE, n: 100 });
    expect(f.calls[0]!.init).toEqual({ method: "GET", headers: {} });
    expect(f.calls[0]!.url.search).toBe(`?w=${ALICE}&n=100`);
  });

  test("an API key goes out as a bearer token, but never to the key endpoints", async () => {
    const f = fake(ex("getPrice", "response", "price"));
    const api = createClient({ fetch: f.fetch, apiKey: "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw" });
    await api.price();
    expect(f.calls[0]!.init.headers).toEqual({ authorization: "Bearer sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw" });
    const g = fake(ex("getKeyChallenge", "response", "issue"));
    await createClient({ fetch: g.fetch, apiKey: "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw" }).keys.challenge(ALICE, "revoke");
    expect(g.calls[0]!.init.headers).toEqual({});
    expect(g.calls[0]!.url.search).toBe(`?address=${ALICE}&purpose=revoke`);
  });

  test("the session endpoint gets no API key either", async () => {
    const f = fake(ex("postSession", "response", "session"));
    const r = await createClient({ fetch: f.fetch, apiKey: "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw" }).session("0.token");
    expect(r.ttl_s).toBe(1_800);
    expect(f.calls[0]!.init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(f.calls[0]!.init.body!)).toEqual({ turnstile: "0.token" });
  });

  test("a 503 carries Retry-After too (an endpoint that is off or waiting on a service); other errors do not", async () => {
    const answer = (status: number): Fetch => async () => ({ ok: false, status, text: async () => JSON.stringify({ error: "later" }), headers: new Headers({ "retry-after": "600" }) });
    const off = await createClient({ fetch: answer(503) }).session("t").catch((e: unknown) => e);
    expect(off).toBeInstanceOf(ApiError);
    expect((off as ApiError).retryAfterS).toBe(600);
    const bad = await createClient({ fetch: answer(403) }).session("t").catch((e: unknown) => e);
    expect((bad as ApiError).retryAfterS).toBeUndefined();
  });

  test("a 429 carries Retry-After as retryAfterS", async () => {
    const fetch: Fetch = async () => ({ ok: false, status: 429, text: async () => JSON.stringify({ error: "rate limited", tier: "external" }), headers: new Headers({ "retry-after": "41" }) });
    const err = (await createClient({ fetch })
      .price()
      .catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(429);
    expect(err.retryAfterS).toBe(41);
    expect(err.message).toBe("rate limited");
  });

  test("caller headers go out on every request (a CLI's User-Agent)", async () => {
    const f = fake(ex("getPrice", "response", "price"));
    await createClient({ fetch: f.fetch, headers: { "user-agent": "sagitta.mjs/1" } }).price();
    expect(f.calls[0]!.init.headers).toEqual({ "user-agent": "sagitta.mjs/1" });
  });

  test("POSTs send JSON, the caller's own object", async () => {
    const f = fake(ex("postArena", "response", "buy"));
    const body = { kind: "buy", payer: ALICE, market: "PONS", side: "DOWN", hype: 0.05 } as const;
    const out = await createClient({ fetch: f.fetch }).arena.build(body);
    expect(out.summary.kind).toBe("buy");
    expect(out.tx.chainId).toBe(99_901); // Elysium
    expect(f.calls[0]!.init.method).toBe("POST");
    expect(f.calls[0]!.init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(f.calls[0]!.init.body!)).toEqual(body);
  });

  test("query values are encoded and lists joined with commas", async () => {
    const f = fake(ex("getPoolVol", "response", "poolvol"));
    const a = PONS.tokenPool;
    const b = "0xf100000000000000000000000000000000000f06";
    await createClient({ fetch: f.fetch }).poolvol([a, b]);
    expect(f.calls[0]!.url.searchParams.get("ids")).toBe(`${a},${b}`);
    const g = fake(ex("getSearch", "response", "search"));
    await createClient({ fetch: g.fetch }).search("a&b c", "memecoin");
    expect(g.calls[0]!.url.search).toBe("?q=a%26b%20c&cat=memecoin");
  });

  test("a signal rides along to fetch", async () => {
    const f = fake(ex("getPrice", "response", "price"));
    const signal = { aborted: false };
    await createClient({ fetch: f.fetch }).price({ signal });
    expect(f.calls[0]!.init.signal).toBe(signal);
  });

  test("binary and HTML endpoints come back as URLs", () => {
    const api = createClient({ fetch: fake().fetch });
    expect(api.urls.img(ALICE, "down")).toBe(`https://api.sagitta.broker/api/img?mint=${ALICE}&s=down`);
    expect(api.urls.og({ m: MARKET, side: 1, owner: ALICE })).toBe(`https://api.sagitta.broker/api/og?m=${MARKET}&side=1&owner=${ALICE}`);
    expect(api.urls.og({ meta: true })).toBe("https://api.sagitta.broker/api/og?meta=1");
  });
});

describe("client errors", () => {
  test("a non-2xx answer raises the server's own words", async () => {
    const f = fake({ error: `no market "NOPE": use the symbol, the market address, or the coin's address` }, 400);
    const err = await createClient({ fetch: f.fetch })
      .arena.build({ kind: "poke", payer: ALICE, market: "NOPE" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).kind).toBe("http");
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).toContain('no market "NOPE"');
  });

  test("a body that is not JSON", async () => {
    const ok = await createClient({ fetch: fake("<html>", 200).fetch }).price().catch((e: ApiError) => e);
    expect((ok as ApiError).kind).toBe("parse");
    const bad = await createClient({ fetch: fake("Bad gateway", 502).fetch }).price().catch((e: ApiError) => e);
    expect((bad as ApiError).kind).toBe("http");
    expect((bad as ApiError).status).toBe(502);
  });

  test("a response that breaks its schema", async () => {
    const f = fake({ solUsd: 180, at: 1 });
    const err = await createClient({ fetch: f.fetch }).price().catch((e: ApiError) => e);
    expect((err as ApiError).kind).toBe("schema");
    expect((err as ApiError).issues?.length).toBeGreaterThan(0);
    // validate: false hands back the JSON as it came
    expect(await createClient({ fetch: f.fetch, validate: false }).price()).toEqual({ solUsd: 180, at: 1 } as never);
  });

  test("a bad request body never leaves the client", async () => {
    const f = fake();
    const err = await createClient({ fetch: f.fetch })
      .arena.build({ kind: "buy", payer: "not-an-address", market: "PONS", side: "UP", hype: 0.01 })
      .catch((e: ApiError) => e);
    expect((err as ApiError).kind).toBe("request");
    expect(f.calls.length).toBe(0);
  });

  test("a network failure keeps its cause", async () => {
    const boom = new Error("ECONNRESET");
    const err = await createClient({ fetch: async () => Promise.reject(boom) })
      .price()
      .catch((e: ApiError) => e);
    expect((err as ApiError).kind).toBe("network");
    expect((err as ApiError).cause).toBe(boom);
  });

  test("a body that breaks off while it arrives is an ApiError too", async () => {
    for (const boom of [new TypeError("terminated"), Object.assign(new Error("The operation was aborted."), { name: "AbortError" })]) {
      const fetch: Fetch = async () => ({ ok: true, status: 200, text: () => Promise.reject(boom) });
      const err = await createClient({ fetch })
        .price()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).kind).toBe("network");
      expect((err as ApiError).status).toBe(200);
      expect((err as ApiError).cause).toBe(boom);
    }
  });
});

describe("globalThis.fetch fallback", () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });
  test("is looked up at call time, and called without a this", async () => {
    let self: unknown = "unset";
    globalThis.fetch = async function (this: unknown) {
      self = this;
      return new Response(JSON.stringify(ex("getPrice", "response", "price")));
    } as unknown as typeof fetch;
    expect((await createClient().price()).hypeUsd).toBeGreaterThan(0);
    expect(self).toBeUndefined();
  });
});

describe("every client call is a documented operation", () => {
  // [what the client calls, the route it must hit, the example it answers with]
  const cases: [string, (api: SagittaClient) => Promise<unknown>, RouteId, string][] = [
    ["spec", (a) => a.spec(), "getSpec", ""],
    ["markets", (a) => a.markets(), "getMarkets", "board"],
    ["arena.board", (a) => a.arena.board(), "getArena", "board"],
    ["arena.who", (a) => a.arena.who(ALICE), "getArena", "who"],
    ["arena.list", (a) => a.arena.list(), "getArena", "list"],
    ["arena.pools", (a) => a.arena.pools(ALICE), "getArena", "pools"],
    ["arena.keeper", (a) => a.arena.keeper(), "getArena", "keeper"],
    ["arena.build sell", (a) => a.arena.build({ kind: "sell", payer: ALICE, market: "NVDA", side: "DOWN" }), "postArena", "sell"],
    ["arena.build execute", (a) => a.arena.build({ kind: "execute", payer: ALICE, market: "PONS" }), "postArena", "execute"],
    ["arena.build poke", (a) => a.arena.build({ kind: "poke", payer: ALICE, market: "PONS" }), "postArena", "poke"],
    ["arena.build retire", (a) => a.arena.build({ kind: "retire", payer: ALICE, market: "FROGE" }), "postArena", "retire"],
    ["arena.build create-market", (a) => a.arena.build({ kind: "create-market", payer: ALICE, pool: MARKET }), "postArena", "create-market"],
    ["feed", (a) => a.feed({ m: MARKET }), "getFeed", "global"],
    ["winners", (a) => a.winners(), "getWinners", "winners"],
    ["leaders.wallets", (a) => a.leaders.wallets(), "getLeaders", "wallets"],
    ["leaders.market", (a) => a.leaders.market(MARKET), "getLeaders", "market"],
    ["leaders.active", (a) => a.leaders.active(24), "getLeaders", "active"],
    ["leaders.markets", (a) => a.leaders.markets(24), "getLeaders", "markets"],
    ["portfolio", (a) => a.portfolio(ALICE), "getPortfolio", "portfolio"],
    ["proofsDue", (a) => a.proofsDue(), "getProofsDue", "due"],
    ["prove", (a) => a.prove({ payer: ALICE, market: MARKET, beneficiary: ALICE }), "postProve", "prove"],
    ["ref", (a) => a.ref(ALICE), "getRef", "ref"],
    ["price", (a) => a.price(), "getPrice", "price"],
    ["readings", (a) => a.readings("tslax", { n: 2, before: 8_343 }), "getReadings", "stock"],
    ["search", (a) => a.search("pons"), "getSearch", "search"],
    ["runners", (a) => a.runners("memecoin"), "getRunners", "runners"],
    ["poolvol", (a) => a.poolvol([MARKET]), "getPoolVol", "poolvol"],
    ["asset", (a) => a.asset(ALICE), "getAsset", "asset"],
    ["meta", (a) => a.meta(ALICE, "up"), "getMeta", "up"],
    ["tokenList", (a) => a.tokenList(), "getTokenList", "list"],
    ["deployment", (a) => a.deployment(), "getDeployment", "live"],
    ["poolApr", (a) => a.poolApr(MARKET), "getPoolApr", "apr"],
    ["keys.challenge", (a) => a.keys.challenge(ALICE), "getKeyChallenge", "issue"],
    ["keys.issue", (a) => a.keys.issue(ex("postKeys", "request", "issue") as never), "postKeys", "issued"],
    ["keys.revoke", (a) => a.keys.revoke(ex("deleteKeys", "request", "revoke") as never), "deleteKeys", "revoked"],
    ["session", (a) => a.session("0.example-turnstile-token"), "postSession", "session"],
  ];

  for (const [name, invoke, id, exampleName] of cases) {
    test(name, async () => {
      const route: Route = routes[id];
      const reply = exampleName ? ex(id, "response", exampleName) : { openapi: "3.1.0" };
      const f = fake(reply);
      await invoke(createClient({ fetch: f.fetch }));
      expect(f.calls.length).toBe(1);
      const { url, init } = f.calls[0]!;
      expect(init.method).toBe(route.method.toUpperCase() as FetchInit["method"]);
      expect(url.pathname).toBe(route.path);
      const allowed = new Set(Object.keys(route.query?.shape ?? {}));
      for (const key of url.searchParams.keys()) expect(allowed.has(key), `${name}: ?${key} is not a documented parameter of ${id}`).toBe(true);
      if (route.query) expect(route.query.safeParse(Object.fromEntries(url.searchParams)).success, `${name}: query`).toBe(true);
      // the query picks the view whose schema the method parses with
      if (id === "getArena") expect(arenaView(Object.fromEntries(url.searchParams)) as string, `${name}: view`).toBe(exampleName);
      if (route.body) expect(route.body.safeParse(JSON.parse(init.body!)).success, `${name}: body`).toBe(true);
    });
  }

  test("covers every route", () => {
    const hit = new Set(cases.map(([, , id]) => id));
    const untested = (Object.keys(routes) as RouteId[]).filter((id) => !hit.has(id));
    // images and HTML are reached as URLs (client.urls)
    expect((untested as string[]).sort()).toEqual(["getIcon", "getImg", "getOg", "getPage"].sort());
  });
});
