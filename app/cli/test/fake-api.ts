// The box's API for the CLI tests, over the e2e suite's fake chain (e2e/fixture/chain.ts): the reads the CLIs make
// (the market list and snapshot, a wallet's book, the keeper's work, the deployment, a wallet's feed), each parsed
// through its api-types schema; like the box, it serves no RPC (/api/rpc is a 404). Beside it, `rpc` serves the same
// chain as an independent RPC (what SAGITTA_RPC names). A `hostile` API lists a market of its own, the attacker's. A fill shows in the feed as soon as the chain
// settles it. Beside them, the free API keys as the box serves them (a Sign-In with Ethereum challenge, then a key
// for the address that signed it), a 401 for any key it did not issue, and `throttle(n)`: the next n calls answer 429
// with Retry-After: 1. Over a chain with v4 markets (fixtureMarkets(t, { v4: true })), a v4 ticket's book entry carries
// its forfeit if lost, the keeper's work lists each waiting second's proof, and POST /api/arena kind prove answers that
// second's post with a stand-in proof the fake oracle accepts (`proveData` overrides it, for a hostile API). Nothing
// reaches a network.
import { ArenaBook, ArenaKeeper, ArenaRequest, DeploymentResponse, FeedResponse, MarketsResponse, PriceResponse, ProveResponse } from "@sagitta/api-types";
import { encodePostWithRoot, forfeitOf } from "@sagitta/sdk";
import { randomBytes } from "node:crypto";
import { getAddress, verifyMessage, type Address, type Hex } from "viem";
import { createSiweMessage } from "viem/siwe";
import { CHAIN_ID, fakeChain, type FakeChain } from "../../e2e/fixture/chain";
import { markets } from "../../e2e/fixture/server";

const eth = (wei: bigint) => Number(wei) / 1e18;

export interface FakeApi {
  readonly url: string;
  /** The same chain as an RPC of its own, independent of the API. */
  readonly rpc: string;
  readonly chain: FakeChain;
  /** Every request path, with its query. */
  readonly hits: string[];
  /** Each request's Authorization header (null when none), in the order of `hits`. */
  readonly auth: (string | null)[];
  /** The keys issued, newest last, with whether each still works. */
  readonly keys: { key: string; address: string; live: boolean }[];
  /**
   * The next `n` calls answer 429 with Retry-After (default 1 s). `tier` (default external) as the gate's body names
   * it; null: a route's own budget, whose body has no tier.
   */
  throttle(n: number, o?: { tier?: "external" | "key" | "site" | null; retryAfter?: number }): void;
  /** Overrides the challenge's message (a hostile API). */
  challengeMessage: ((honest: string) => string) | null;
  /** The chain id /api/deployment reports (default: the chain's). */
  deploymentChain: number;
  /** What /api/price answers as `hypeUsd` (default 25.5 USD per HYPE; null: the feed's newest round is over 2 h old). */
  hypeUsd: number | null;
  /** Replaces the calldata of the next prove answers (a hostile API). */
  proveData: Hex | null;
  /** Every POST /api/arena body, parsed. */
  readonly posts: unknown[];
  /** needsWork()'s lost and silent the keeper's work reports, by market address (default: neither). */
  readonly work: Map<string, { lost?: boolean; silent?: boolean }>;
  stop(): void;
}

/** The address the hostile API passes off as a market (the attacker's). */
export const EVIL = getAddress("0x00000000000000000000000000000000000e1111");

export function fakeApi(chain: FakeChain = fakeChain(), o: { hostile?: boolean } = {}): FakeApi {
  const hits: string[] = [];
  const auth: (string | null)[] = [];
  const keys: { key: string; address: string; live: boolean }[] = [];
  const challenges = new Map<string, { address: string; purpose: string; message: string }>();
  const state = {
    deploymentChain: CHAIN_ID,
    throttled: 0,
    throttleAs: { tier: "external" as "external" | "key" | "site" | null, retryAfter: 1 },
    challengeMessage: null as ((honest: string) => string) | null,
    proveData: null as Hex | null,
    hypeUsd: 25.5 as number | null,
  };
  const posts: unknown[] = [];
  const work = new Map<string, { lost?: boolean; silent?: boolean }>();
  const honest = () => MarketsResponse.parse(markets(chain));
  // the hostile list: a copy of the stock market under the attacker's address, ticker EVIL
  const board = () => {
    const b = honest();
    if (!o.hostile) return b;
    const m = b.markets[0]!;
    return { ...b, markets: [...b.markets, { ...m, market: EVIL, symbol: "EVIL", ticker: "EVIL", up: { ...m.up, symbol: "EVILUP" }, down: { ...m.down, symbol: "EVILDN" } }] };
  };
  const answer = async (body: unknown) => {
    const one = async (r: { id?: unknown; method: string; params?: unknown }) => {
      try {
        return { jsonrpc: "2.0", id: r.id ?? null, result: await chain.request(r) };
      } catch (e) {
        const err = e as { code?: number; message?: string; data?: unknown };
        return { jsonrpc: "2.0", id: r.id ?? null, error: { code: err.code ?? -32000, message: err.message ?? String(e), ...(err.data !== undefined ? { data: err.data } : {}) } };
      }
    };
    const b = body as { id?: unknown; method: string; params?: unknown } | { id?: unknown; method: string; params?: unknown }[];
    return Array.isArray(b) ? Promise.all(b.map(one)) : one(b);
  };
  const rpcServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      return new Response(JSON.stringify(await answer(await req.json())), { headers: { "content-type": "application/json" } });
    },
  });

  const rowAt = (a: string) => honest().markets.find((m) => m.market.toLowerCase() === a.toLowerCase());
  const tickerOf = (a: string) => rowAt(a)?.ticker ?? "";

  function book(who: Address) {
    const b = honest();
    const positions = b.markets.flatMap((m) => {
      const fm = chain.markets.find((x) => x.address.toLowerCase() === m.market.toLowerCase())!;
      return ([0, 1] as const).flatMap((s) => {
        const token = fm.epochs[s][fm.epochs[s].length - 1]!.token;
        const units = fm.balances.get(token.toLowerCase())?.get(who.toLowerCase()) ?? 0n;
        if (units === 0n) return [];
        const sideRow = s ? m.down : m.up;
        return [{ market: m.market, ticker: m.ticker, category: m.category, side: s ? ("DOWN" as const) : ("UP" as const), symbol: sideRow.symbol, units: eth(units), worth_hype: eth(units) * sideRow.nav_hype * 0.96, via: "pot" as const }];
      });
    });
    const pending = chain.markets.flatMap((fm) =>
      fm.tickets
        .map((t, i) => ({ t, id: fm.head + BigInt(i) }))
        .filter(({ t }) => t.recipient.toLowerCase() === who.toLowerCase())
        .map(({ t, id }) => ({
          id: id.toString(),
          market: fm.address,
          ticker: tickerOf(fm.address),
          kind: t.kind === 0 ? ("mint" as const) : ("redeem" as const),
          side: t.side ? ("DOWN" as const) : ("UP" as const),
          hype: t.kind === 0 ? eth(t.amount) : null,
          shares: t.kind === 1 ? eth(t.amount) : null,
          committed_at: t.commitTime,
          matured: fm.matured?.has(id) ?? false,
          sig: `0x${id.toString(16).padStart(64, "0")}`,
          forfeit_hype_if_lost: fm.kind === 2 && t.kind === 0 ? eth(forfeitOf(t.amount, fm.proofFee ?? 0n)) : null,
        })),
    );
    const positionsEth = positions.reduce((x, p) => x + p.worth_hype, 0);
    const pendingEth = pending.reduce((x, p) => x + (p.hype ?? 0), 0);
    return ArenaBook.parse({ wallet: getAddress(who), hype: 1, positions, positions_hype: positionsEth, pending, pending_hype: pendingEth, owed_hype: 0.0021, equity_hype: 1 + positionsEth + pendingEth + 0.0021 });
  }

  function keeper() {
    return ArenaKeeper.parse({
      markets: chain.markets.map((fm) => ({
        ticker: tickerOf(fm.address),
        market: fm.address,
        kind: rowAt(fm.address)?.kind ?? "feed",
        status: "active",
        mint_open: true,
        poke: null,
        execute: { matured: fm.matured?.size ?? 0, bounty_hype: (fm.matured?.size ?? 0) * 0.0002 },
        lost: work.get(fm.address)?.lost ?? false,
        silent: work.get(fm.address)?.silent ?? false,
        retire: false,
        barrier: null,
        touch: null,
        accrued_burn_hype: 0.004,
        reclaim: [],
        oracle_age_secs: 60,
      })),
      // each v4 market's waiting second: its oldest ticket's commit time + 1
      proofs_due: chain.markets
        .filter((fm) => fm.kind === 2 && fm.tickets.length > 0)
        .map((fm) => {
          const tau = fm.tickets[0]!.commitTime + 1;
          const n = fm.tickets.filter((t) => t.commitTime + 1 === tau).length;
          return {
            oracle: fm.source,
            pool_id: null,
            tau,
            fetch_by: tau + 10,
            post_by: tau + 120,
            markets: [{ market: fm.address, ticker: tickerOf(fm.address), kind: "ticket" as const, tickets: n, exposure_hype: 0.01 * n, earns_hype: (Number(fm.proofFee ?? 0n) * n) / 1e18, freeze_due: false }],
            posted: fm.posted?.has(tau) ?? false,
          };
        }),
      burn_grid: null,
      burn: null,
      how: {},
    });
  }

  function feed(w: Address) {
    const events = chain.fills
      .filter((f) => f.recipient.toLowerCase() === w.toLowerCase() && f.hash)
      .reverse()
      .map((f, i) => ({
        sig: f.hash!,
        log_index: i,
        block: 2_000,
        ts: f.ts,
        kind: f.refunded ? ("refund" as const) : f.kind === 0 ? ("buy" as const) : ("sell" as const),
        market: f.market,
        ticker: tickerOf(f.market),
        actor: f.recipient,
        side: f.side,
        ...(f.refunded
          ? { quote: f.amount.toString(), reason: "reading lost" }
          : { tokens: eth(f.kind === 0 ? f.out : f.amount), quote: (f.kind === 0 ? f.amount : f.out).toString() }),
        ticket: f.id.toString(),
      }));
    return FeedResponse.parse({ events, at: Date.now() });
  }

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** POST /api/arena kind prove: the post of the market's waiting second (or `tau`), its fees to the payer. */
  function prove(body: unknown): Response {
    posts.push(body);
    const r = ArenaRequest.parse(body);
    if (r.kind !== "prove") return json({ error: "the fake builds prove only" }, 404);
    const fm = chain.markets.find((x) => x.kind === 2 && x.address.toLowerCase() === String(r.market).toLowerCase());
    if (!fm) return json({ error: `${String(r.market)} is not a v4 market: its readings need no proof` }, 400);
    const tau = r.tau ?? (fm.tickets[0] ? fm.tickets[0].commitTime + 1 : Math.floor(Date.now() / 1000) - 5);
    const payer = getAddress(r.payer);
    const data = state.proveData ?? encodePostWithRoot({ tau, headerB: "0x01", headerNext: "0x02", accountProof: ["0x03"], slot0Proof: ["0x04"] }, payer);
    return json(
      ProveResponse.parse({
        tx: { to: fm.source, data, value: "0", chainId: CHAIN_ID },
        summary: { kind: "prove", ticker: tickerOf(fm.address), market: fm.address, oracle: fm.source, tau, post_by: tau + 120, tickets: fm.tickets.length, earns_hype: (Number(fm.proofFee ?? 0n) * fm.tickets.length) / 1e18, beneficiary: payer, root_stored: false },
      }),
    );
  }

  async function keyRoute(req: Request, url: URL): Promise<Response> {
    if (url.pathname === "/api/keys/challenge") {
      const address = getAddress(url.searchParams.get("address")!);
      const purpose = url.searchParams.get("purpose") ?? "issue";
      const nonce = randomBytes(16).toString("hex");
      const honest = createSiweMessage({
        domain: url.host,
        address,
        statement: purpose === "issue" ? "Issue a free Sagitta API key for this address. Signing costs nothing and sends no transaction." : "Revoke the Sagitta API key of this address. Signing costs nothing and sends no transaction.",
        uri: `${url.origin}/api/keys`,
        version: "1",
        chainId: CHAIN_ID,
        nonce,
        issuedAt: new Date(),
        expirationTime: new Date(Date.now() + 300_000),
      });
      const message = state.challengeMessage ? state.challengeMessage(honest) : honest;
      challenges.set(nonce, { address: address.toLowerCase(), purpose, message });
      return json({ address, purpose, message, domain: url.host, chain_id: CHAIN_ID, nonce, expires_at: Math.floor(Date.now() / 1000) + 300 });
    }
    const body = (await req.json()) as { address: Address; message: string; signature: Hex };
    const nonce = /^Nonce: (\w+)$/m.exec(body.message)?.[1] ?? "";
    const c = challenges.get(nonce);
    challenges.delete(nonce);
    const purpose = req.method === "DELETE" ? "revoke" : "issue";
    if (!c || c.message !== body.message || c.address !== body.address.toLowerCase() || c.purpose !== purpose) return json({ error: "this challenge was used already: ask for a new one" }, 401);
    if (!(await verifyMessage({ address: body.address, message: body.message, signature: body.signature }))) return json({ error: "the signature is not this address's" }, 401);
    const mine = keys.filter((k) => k.address === c.address && k.live);
    for (const k of mine) k.live = false;
    if (purpose === "revoke") {
      if (!mine.length) return json({ error: "this address has no key to revoke" }, 404);
      return json({ address: getAddress(c.address), revoked: true, prefix: mine[0]!.key.slice(0, 15) });
    }
    const key = `sk_sag_${randomBytes(32).toString("base64url")}`;
    keys.push({ key, address: c.address, live: true });
    return json({ key, prefix: key.slice(0, 15), address: getAddress(c.address), tier: "key", limit: 30, window_s: 60, created_at: Math.floor(Date.now() / 1000), rotated: mine.length > 0 });
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      hits.push(`${req.method} ${url.pathname}${url.search}`);
      auth.push(req.headers.get("authorization"));
      const q = url.searchParams;
      if (state.throttled > 0) {
        state.throttled--;
        const { tier, retryAfter } = state.throttleAs;
        const body = tier ? { error: "rate limited: 2 calls per 60 seconds for each IP address without an API key", tier, limit: 2, window_s: 60, retry_after_s: retryAfter } : { error: "slow down" };
        return new Response(JSON.stringify(body), { status: 429, headers: { "content-type": "application/json", "retry-after": String(retryAfter) } });
      }
      if (url.pathname.startsWith("/api/keys")) return keyRoute(req, url);
      const bearer = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
      if (bearer && !keys.some((k) => k.key === bearer && k.live)) return json({ error: "this API key was revoked or replaced by a newer one. Send a valid key, or none" }, 401);
      switch (url.pathname) {
        case "/api/markets":
          return json(board());
        case "/api/arena":
          if (req.method === "POST") return prove(await req.json());
          if (q.get("list")) return json({ markets: board().markets.map(({ series: _, ...m }) => m) });
          if (q.get("who")) return json(book(getAddress(q.get("who")!)));
          if (q.get("keeper")) return json(keeper());
          return json({ since: "2026-11-06", rules: [], cohorts: [], agents: [], marked: "" });
        case "/api/deployment":
          return json(
            DeploymentResponse.parse({
              chain_id: state.deploymentChain,
              available: true,
              reason: null,
              registry: chain.deployment.core.registry,
              timelock: chain.deployment.core.timelock,
              guardian: null,
              versions: [{ version: 1, factory: chain.deployment.core.factory, live: true, sunset: false, paused: false, markets: 2 }],
            }),
          );
        case "/api/feed":
          return json(feed(getAddress(q.get("w")!)));
        case "/api/price":
          return json(PriceResponse.parse({ hypeUsd: state.hypeUsd, at: Date.now() }));
        default:
          return json({ error: `no fake for ${url.pathname}` }, 404);
      }
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    rpc: `http://127.0.0.1:${rpcServer.port}`,
    chain,
    hits,
    auth,
    keys,
    throttle: (n: number, t: { tier?: "external" | "key" | "site" | null; retryAfter?: number } = {}) => {
      state.throttled = n;
      state.throttleAs = { tier: t.tier === undefined ? "external" : t.tier, retryAfter: t.retryAfter ?? 1 };
    },
    get challengeMessage() {
      return state.challengeMessage;
    },
    set challengeMessage(f: ((honest: string) => string) | null) {
      state.challengeMessage = f;
    },
    get deploymentChain() {
      return state.deploymentChain;
    },
    get proveData() {
      return state.proveData;
    },
    set proveData(v: Hex | null) {
      state.proveData = v;
    },
    posts,
    work,
    set deploymentChain(v: number) {
      state.deploymentChain = v;
    },
    get hypeUsd() {
      return state.hypeUsd;
    },
    set hypeUsd(v: number | null) {
      state.hypeUsd = v;
    },
    stop: () => {
      server.stop(true);
      rpcServer.stop(true);
    },
  };
}
