// The signer's socket: HTTP over a unix socket (Bun.serve's `unix`), mode 0660 in /run/sagitta-ely-signer (0750, its
// group): only its own user and the users in its group (the keepers': their units' SupplementaryGroups) reach it. Routes:
//   GET  /v1/health                       the signer's address, role, chain, the clock gate's last tips, and its
//                                         samplers' hot set with what it needs and what it calls (calls a second)
//   POST /v1/stock                        StockRequest → SignResponse
//   POST /v1/feed                         FeedRequest → SignResponse (a copied Chainlink round)
//   POST /v1/hype                         HypeRequest → SignResponse (a HYPE/USD round from Hyperliquid's mid)
//   POST /v1/pool                         PoolRequest → SignResponse (a memecoin pool feed's round)
//   POST /v1/hot   { mints, feeds, pools } stock tokens and Chainlink feed accounts with open thresholds: sampled often
//                                         for a while; memecoin pools a ticket's round waits on ({origin, pool, due}):
//                                         followed for a while (a request that names none leaves them as they were)
//   GET  /v1/log?feed=&ref=               what the signer signed for a feed (one ref, or the newest 64)
//   GET  /v1/pool-log?feed=&observedAt=   what the signer signed for a pool feed, with each round's marks (one round,
//                                         or the newest 64)
//   GET  /v1/mark?pool=&m=                the signer's proof of a Pons pool's slot0 at a mark, or null
//   GET  /v1/sample?mint=&blockId=        the signer's own sample of a token at a blockId, and its samples either side
//   GET  /v1/round?account=&round=        the signer's own observation of a Chainlink round
// Every answer is JSON; a request that does not parse is a 400 naming the field, a refusal is a 200 with `refused`
// (a read that failed included, its cause `rpc`).

import { chmodSync } from "node:fs";
import { errorMessage, type Logger } from "../log";
import type { FeedSampler } from "./chainlink";
import type { StockSampler } from "./jupiter";
import { dueRound } from "./pool";
import { FeedRequest, HypeRequest, PoolRequest, StockRequest, type HealthResponse } from "./protocol";
import { Refusal, type AuditLog, type SignerService } from "./service";

export interface SignerServerOptions {
  readonly service: SignerService;
  readonly sampler: StockSampler;
  readonly feeds: FeedSampler;
  readonly audit: AuditLog;
  readonly log: Logger;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const U64 = /^\d{1,20}$/;
const POOL = /^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;
const POOL_ID = /^0x[0-9a-fA-F]{64}$/;

/**
 * The pools `/v1/hot` names: each {origin, pool, due} that reads as one, at most 500, each due round a grid time (a
 * multiple of 5 s, signer/pool.ts dueRound) within a day of the box's clock; anything else is dropped.
 */
function poolsOf(v: unknown, nowS: number): { origin: "solana" | "robinhood"; pool: string; due: number[] }[] {
  if (!Array.isArray(v)) return [];
  const out: { origin: "solana" | "robinhood"; pool: string; due: number[] }[] = [];
  for (const x of v.slice(0, 500)) {
    const o = x as { origin?: unknown; pool?: unknown; due?: unknown } | null;
    if (!o || (o.origin !== "solana" && o.origin !== "robinhood") || typeof o.pool !== "string" || !POOL.test(o.pool)) continue;
    const due = Array.isArray(o.due) ? o.due.filter((t): t is number => typeof t === "number" && dueRound(t) && Math.abs(t - nowS) <= 86_400).slice(0, 64) : [];
    out.push({ origin: o.origin, pool: o.pool, due });
  }
  return out;
}

/** The request handler, apart from the socket (the tests call it in process). */
export function signerHandler(o: SignerServerOptions): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/v1/health") {
        const s = o.sampler.stats();
        const tips = o.service.tips;
        const body: HealthResponse = {
          ok: true,
          signer: o.service.address,
          role: o.service.role,
          chainId: o.service.chainId,
          tips: tips ? { solana: tips.solana, elysium: tips.elysium } : null,
          sampled: s.sampled,
          hot: s.hot,
          needRps: s.needRps,
          callRps: s.callRps,
          feeds: o.feeds.size,
          hype: o.service.hypeMid,
          rhTips: o.service.rhTips,
          ...(o.service.poolsFollowed ? { pools: o.service.poolsFollowed } : {}),
        };
        return json(body);
      }
      if (req.method === "GET" && url.pathname === "/v1/log") {
        const feed = url.searchParams.get("feed") ?? "";
        const ref = url.searchParams.get("ref");
        if (!ADDRESS.test(feed)) return json({ error: "feed: a 20-byte hex address" }, 400);
        if (ref !== null && !U64.test(ref)) return json({ error: "ref: a u64 in decimal" }, 400);
        return json({ entries: ref ? [o.audit.get(feed, ref)].filter(Boolean) : o.audit.recent(feed) });
      }
      if (req.method === "GET" && url.pathname === "/v1/pool-log") {
        const feed = url.searchParams.get("feed") ?? "";
        const at = url.searchParams.get("observedAt");
        if (!ADDRESS.test(feed)) return json({ error: "feed: a 20-byte hex address" }, 400);
        if (at !== null && !U64.test(at)) return json({ error: "observedAt: unix seconds in decimal" }, 400);
        return json({ entries: o.service.poolLog(feed, at === null ? undefined : Number(at)) });
      }
      if (req.method === "GET" && url.pathname === "/v1/mark") {
        const pool = url.searchParams.get("pool") ?? "";
        const m = url.searchParams.get("m") ?? "";
        if (!POOL_ID.test(pool)) return json({ error: "pool: a v4 PoolId (32 bytes of hex)" }, 400);
        if (!U64.test(m)) return json({ error: "m: unix seconds in decimal" }, 400);
        return json({ mark: await o.service.ponsMark(pool as `0x${string}`, Number(m), req.signal) });
      }
      if (req.method === "GET" && url.pathname === "/v1/sample") {
        const mint = url.searchParams.get("mint") ?? "";
        const blockId = url.searchParams.get("blockId") ?? "";
        if (!KEY.test(mint)) return json({ error: "mint: a base58 key" }, 400);
        if (!U64.test(blockId)) return json({ error: "blockId: a u64 in decimal" }, 400);
        return json(o.service.sample(mint, BigInt(blockId)));
      }
      if (req.method === "GET" && url.pathname === "/v1/round") {
        const account = url.searchParams.get("account") ?? "";
        const round = url.searchParams.get("round") ?? "";
        if (!KEY.test(account)) return json({ error: "account: a base58 key" }, 400);
        if (!U64.test(round)) return json({ error: "round: a u64 in decimal" }, 400);
        return json(o.service.observed(account, BigInt(round)));
      }
      if (req.method === "POST" && url.pathname === "/v1/hot") {
        const body = (await req.json().catch(() => null)) as { mints?: unknown; feeds?: unknown; pools?: unknown } | null;
        const keys = (v: unknown) => (Array.isArray(v) ? v.filter((m): m is string => typeof m === "string" && KEY.test(m)).slice(0, 500) : []);
        const mints = keys(body?.mints);
        const feeds = keys(body?.feeds);
        const pools = poolsOf(body?.pools, Math.floor(Date.now() / 1000));
        o.sampler.hot(mints);
        o.feeds.hot(feeds);
        if (pools.length) o.service.follow(pools);
        return json({ hot: mints.length + feeds.length + pools.length });
      }
      if (req.method === "POST" && (url.pathname === "/v1/stock" || url.pathname === "/v1/feed" || url.pathname === "/v1/hype" || url.pathname === "/v1/pool")) {
        const raw = await req.json().catch(() => null);
        const parsed =
          url.pathname === "/v1/stock" ? StockRequest.safeParse(raw) : url.pathname === "/v1/feed" ? FeedRequest.safeParse(raw) : url.pathname === "/v1/pool" ? PoolRequest.safeParse(raw) : HypeRequest.safeParse(raw);
        if (!parsed.success) return json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
        const d = parsed.data;
        const r = d.kind === "stock" ? await o.service.stock(d) : d.kind === "feed" ? await o.service.feed(d) : d.kind === "pool" ? await o.service.pool(d, req.signal) : await o.service.hype(d);
        o.log.info(`${d.kind} ${r.round ? (d.dryRun ? "computed" : "signed") : "refused"}`, { feed: d.feed, ...(r.round ? { observedAt: r.round.observedAt, ref: r.round.ref, flags: r.round.flags } : { refused: r.refused.map((x) => x.why).join(" | ").slice(0, 300) }) });
        return json(r);
      }
      return json({ error: "not found" }, 404);
    } catch (err) {
      if (err instanceof Refusal) return json({ signer: o.service.address, feed: "", chainId: o.service.chainId, poster: "", round: null, digest: null, signature: null, refused: [{ why: err.why, cause: err.category }] });
      o.log.warn("signer request failed", { path: url.pathname, err: errorMessage(err) });
      return json({ error: "the signer could not answer" }, 500);
    }
  };
}

/** Serves the handler on a unix socket at `path`, readable and writable by the signer's user and group only. */
export function serveSigner(path: string, handler: (req: Request) => Promise<Response>): { stop(): void } {
  const server = Bun.serve({ unix: path, fetch: handler });
  try {
    chmodSync(path, 0o660);
  } catch {
    // a socket the process cannot chmod keeps its umask's mode (0600: its own user only)
  }
  return { stop: () => server.stop(true) };
}
