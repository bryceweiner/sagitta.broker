// The price-proof endpoints for v4 markets (C3): GET /api/proofs-due and POST /api/prove (api-types prove.ts). They
// carry what the arena's keeper view (proofs_due, burn_grid) and its `prove` kind did; the rest of the arena
// is dropped with the agent CLIs (owner, 2026-11-09: mission creep).
// POST /api/prove fetches one target's proof through the box's RPC, checks it locally (the SDK's proof.ts) and returns
// the post transaction alone, checked on chain by verifyTx (the payee guard's chain half) and sent out only through
// wireTx. The server signs nothing. Each call is charged to the caller's IP on the box's per-IP chain-read budget
// (config.ts CHAIN_READS) before any of it runs.

import { ProveRequest, routes, type ProofsDueResponse, type ProveResponse } from "@sagitta/api-types";
import { sagittaTickets, v4Pool, v4ReadingsAt, type SagittaMarket } from "@sagitta/indexer";
import {
  fetchProof,
  cleanSymbol,
  knownMarketOf,
  parseSideSymbol,
  PROOF_WINDOW,
  proofDeadlines,
  resolveMarketKey,
  tx as build,
  txContext,
  v4PoolOracleAbi,
  v4StateRootsAbi,
  verifyTx,
  wireTx,
  type KnownMarket,
  type PoolKey,
  type UnsignedTx,
} from "@sagitta/sdk";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { getAddress, type Address } from "viem";
import { HttpError, json, readText } from "../api/http";
import { ipKey } from "../api/ratelimit";
import type { Router } from "../api/router";
import { publicError } from "../secret";
import type { SagittaApi, Snapshot } from "./context";
import { PIN } from "./reads";
import { identityOf, WEI } from "./rows";
import { burnGridView, burnPanel, houseMarket, proofsDueView } from "./v4";

const cs = (a: string): Address => getAddress(a);

/**
 * Stock-token names (config's stock list, as the CLIs read it): each token's own symbol (TSLAx) and its stock's ticker
 * (TSLA). A bare one names only a stock or feed market, never a coin listed under that symbol.
 */
const STOCK_NAMES: ReadonlySet<string> = new Set(SOL_STOCK_TOKENS.flatMap((t) => [t.symbol, t.ticker].map((x) => cleanSymbol(x).toLowerCase())));

/**
 * A request's `market`: an address, a slug, a ticker, a side symbol or the coin's address (one market, or a 400).
 * - An address, a tagged slug, a stock token's own symbol or a feed's ticker (`resolveMarketKey`'s "found") names its
 *   market.
 * - A reserved name, a stock or feed market's name on the board or a stock-token name (bare, or as a side symbol's
 *   base), names only stock and feed markets: a coin listed under it is reached by address or its tagged slug, never by
 *   the name.
 * - Any other name is read as a ticker first, then as a side symbol; one match is that market, several are a 400
 *   listing each by address, kind and name, without picking one.
 */
export function resolveMarket(s: Snapshot, ref: string): SagittaMarket {
  const entryOf = (m: SagittaMarket) => s.relayed?.get(m.source.toLowerCase())?.entry ?? null;
  const ids = s.markets.map((m) => identityOf(m, s.feeds.get(m.source), (s.now.get(m.address)?.status ?? 0) === 0, entryOf(m), s.v4Origin));
  const key = ref.trim();
  const r = resolveMarketKey(key, ids);
  if (r.type === "found") return r.market.m;
  const k = cleanSymbol(key).toLowerCase();
  const sym = (i: (typeof ids)[number]) => cleanSymbol(i.symbol).toLowerCase();
  // a stock token's underlying ticker (TSLA for TSLAx, TSLAon and Backpack's TSLA), which every issuer's token shares,
  // and a feed market's ticker as its row lists it (a copied Chainlink feed's key: LBTCXR for the LBTC-BTC exchange
  // rate, whose slug is lbtc-btc), so a market named as /api/markets gives it still resolves
  const listedTicker = (i: (typeof ids)[number]) => (i.kind === "stock" ? cleanSymbol(entryOf(i.m)?.ticker ?? "").toLowerCase() : i.kind === "feed" ? cleanSymbol(ticker(s, i.m)).toLowerCase() : "");
  const listed = ids.filter((i) => i.kind !== "coin");
  const reserved = new Set([...STOCK_NAMES, ...listed.map(sym), ...listed.map(listedTicker).filter((t) => t !== "")]);
  const side = parseSideSymbol(key.toUpperCase());
  const isReserved = reserved.has(k) || (side !== null && reserved.has(cleanSymbol(side.base).toLowerCase()));
  const pool = isReserved ? listed : ids;
  const byName = r.type === "choose" ? r.candidates.filter((c) => pool.includes(c)) : pool.filter((i) => sym(i) === k);
  const byTicker = byName.length > 0 ? byName : pool.filter((i) => listedTicker(i) === k);
  const bySide = pool.filter((i) => i.m.symbols.some((x) => x !== null && x.toLowerCase() === key.toLowerCase()));
  const candidates = byTicker.length > 0 ? byTicker : bySide;
  if (candidates.length === 1) return candidates[0]!.m;
  if (candidates.length > 1) {
    const word = (c: (typeof ids)[number]) => (c.kind === "stock" ? `stock token ${c.symbol}` : c.kind === "feed" ? `feed ${ticker(s, c.m) || c.symbol}` : `coin ${ticker(s, c.m) || c.symbol}`);
    const list = candidates.map((c) => `${cs(c.address)} (${word(c)})`).join(", ");
    throw new HttpError(400, `several markets match ${key}: give one by address: ${list}`);
  }
  if (isReserved) throw new HttpError(400, `no market answers to ${key}: it is a stock or feed ticker, which names only its stock or feed market; give any other market by address`);
  throw new HttpError(400, `unknown market ${key}`);
}

/** Every market the indexer knows, for the payee guard's offline half (its tokens of every epoch, source and coin). */
function known(api: SagittaApi, s: Snapshot): KnownMarket[] {
  const db = api.dbOrNull();
  return s.markets.map((m) => {
    const v = s.views.get(m.address);
    if (v) return knownMarketOf(v);
    const tokens = db ? db.query<{ token: string }, [string]>("SELECT token FROM side_token WHERE market = ?").all(m.address).map((t) => t.token as Address) : [...m.tokens];
    const epochs = m.state ? ([m.state.epoch[0], m.state.epoch[1]] as const) : ([0, 0] as const);
    return { market: m.address, tokens, source: m.source, coin: m.coin, epochs };
  });
}

function ctxFor(api: SagittaApi, s: Snapshot) {
  try {
    return txContext(api.deployment(), { markets: known(api, s) });
  } catch (err) {
    throw new HttpError(400, publicError(err));
  }
}

/** Verify on chain (Registry.isMarket, the payees) and put on the wire: the only way a transaction leaves the box. */
async function send(api: SagittaApi, t: UnsignedTx, s: Snapshot) {
  try {
    return wireTx(await verifyTx(api.client(), ctxFor(api, s), t));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, publicError(err));
  }
}

/** A builder's offline refusal (a bad payee) is the caller's mistake: a 400 in its own words. */
function built(f: () => UnsignedTx): UnsignedTx {
  try {
    return f();
  } catch (err) {
    throw new HttpError(400, publicError(err));
  }
}

const ticker = (s: Snapshot, m: SagittaMarket) => s.rows.get(m.address)?.ticker ?? m.symbol ?? "";

// ───────────── GET /api/proofs-due ─────────────

/** The v4 targets due (grouped by pool and second) and the house token's burn grid. Memoized 5 s, like its cache. */
export function proofsDue(api: SagittaApi): Promise<ProofsDueResponse> {
  return api.o.memo.memo<ProofsDueResponse>(
    "sagitta:proofs-due",
    5_000,
    60_000,
    async () => {
      const s = await api.snapshot();
      const db = api.dbOrNull();
      const now = api.nowS();
      const proofs = db ? proofsDueView(db, { now, markets: s.markets, nows: s.now, ticker: (m) => ticker(s, m) }) : [];
      const house = houseMarket(s.markets, api.o.house);
      const panel = db && house ? burnPanel(db, house, now) : null;
      const grid = db && house && panel ? burnGridView(db, house, panel.next_window) : null;
      return { at: now * 1000, proofs_due: proofs, burn_grid: grid };
    },
    PIN,
  );
}

// ───────────── POST /api/prove ─────────────

/** A fetched proof serves every prove request for its (oracle, second) this long: one upstream fetch per second's rush. */
const PROOF_MEMO_MS = 5_000;
/** At most this many proof fetches at once, box-wide; the rest are told to come back. */
const MAX_PROVES_IN_FLIGHT = 4;

type Proof = Awaited<ReturnType<typeof fetchProof>>;
/** One fetch, shared: its result, how many requests wait on it, and the switch that stops it once none does. */
type Shared = { at: number; proof: Promise<Proof>; waiters: number; stop: AbortController; settled: boolean };
const proofMemo = new Map<string, Shared>();
/** The callers (rate-limit keys) whose request started a fetch still running: one at a time each. */
const fetching = new Set<string>();
let provesInFlight = 0;

/** Who asks for a proof (the caller's rate-limit key, ratelimit.ts ipKey) and the request's signal (its client leaving). */
export interface ProofSlot {
  readonly who: string;
  readonly signal?: AbortSignal;
}

/** A proof RPC that makes no further call once `signal` aborts: a fetch nobody waits on stops at its next step. */
export function stoppable<R extends { call: <T>(method: string, params: readonly unknown[]) => Promise<T> }>(rpc: R, signal: AbortSignal): R {
  return { ...rpc, call: <T>(method: string, params: readonly unknown[]) => (signal.aborted ? Promise.reject(new Error("nobody waits on this proof any more")) : rpc.call<T>(method, params)) };
}

/**
 * One proof of `oracle`'s pool at second `tau`, shared by every request for it within PROOF_MEMO_MS, with at most
 * MAX_PROVES_IN_FLIGHT fetches box-wide and one per caller (a 429 past either). `fetch` gets a signal that aborts once no
 * request waits on the fetch any more (each one's client gone), so its slot comes free. A failed fetch is a 400 in public
 * words. POST /api/prove and a v4 listing's seed (arena.ts) both fetch through it.
 */
export async function sharedProof(oracle: Address, tau: number, fetch: (signal: AbortSignal) => Promise<Proof>, slot?: ProofSlot): Promise<Proof> {
  const now = Date.now();
  for (const [k, v] of proofMemo) if (v.settled && now - v.at >= PROOF_MEMO_MS) proofMemo.delete(k);
  const k = `${oracle.toLowerCase()}:${tau}`;
  if (slot?.signal?.aborted) throw new HttpError(400, "the request was dropped");
  let e = proofMemo.get(k);
  if (!e) {
    if (provesInFlight >= MAX_PROVES_IN_FLIGHT) throw new HttpError(429, "the API is fetching other proofs: ask again in a second", { "retry-after": "1" });
    if (slot && fetching.has(slot.who)) throw new HttpError(429, "a proof you asked for is still being fetched: ask again once it is done", { "retry-after": "1" });
    const holder = slot?.who ?? null;
    provesInFlight++;
    if (holder !== null) fetching.add(holder);
    const stop = new AbortController();
    let proof: Promise<Proof>;
    try {
      proof = fetch(stop.signal);
    } catch (err) {
      proof = Promise.reject(err);
    }
    const shared: Shared = { at: now, proof, waiters: 0, stop, settled: false };
    e = shared;
    proofMemo.set(k, shared);
    proof
      .catch(() => {
        // a failure is not kept
        if (proofMemo.get(k) === shared) proofMemo.delete(k);
      })
      .finally(() => {
        shared.settled = true;
        provesInFlight--;
        if (holder !== null) fetching.delete(holder);
      });
  }
  const shared = e;
  shared.waiters++;
  // this request's client leaving: it stops waiting, and the fetch stops once nobody else waits on it either
  let dropped = false;
  let onAbort: (() => void) | null = null;
  const left = new Promise<never>((_, reject) => {
    if (!slot?.signal) return;
    onAbort = () => {
      dropped = true;
      if (--shared.waiters === 0 && !shared.settled) shared.stop.abort();
      reject(new HttpError(400, "the request was dropped"));
    };
    slot.signal.addEventListener("abort", onAbort, { once: true });
  });
  left.catch(() => undefined);
  try {
    return await Promise.race([shared.proof, left]);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, `no proof of second ${tau}: ${publicError(err)}`);
  } finally {
    if (onAbort) slot?.signal?.removeEventListener("abort", onAbort);
    if (!dropped) shared.waiters--;
  }
}

/**
 * The post of one v4 target second's price proof. The target is the request's `tau` or the market's next one; its
 * window must be open (the second over, and less than 120 s ago), and it must still be unproven: a stored second's
 * post would return early and pay nothing (the indexed readings, then readingAt on chain, must both say so). The box
 * fetches the block pair and eth_getProof through its RPC (one fetch per (oracle, second) every few seconds, and a few
 * at a time), checks both trie walks and the slot0 word locally, and returns postWithRoot (post alone when the
 * second's root is stored already), verified on chain like every other transaction.
 */
export async function prove(api: SagittaApi, body: unknown, slot?: ProofSlot): Promise<ProveResponse> {
  const p = ProveRequest.safeParse(body);
  if (!p.success) {
    const i = p.error.issues[0];
    throw new HttpError(400, i ? `${i.path.join(".") || "body"}: ${i.message}` : "bad request");
  }
  const r = p.data;
  const s = await api.snapshot();
  const m = resolveMarket(s, r.market);
  if (m.kind !== 2) throw new HttpError(400, `${ticker(s, m)} is not a v4 market: its readings need no proof`);
  const row = s.rows.get(m.address);
  const n = s.now.get(m.address);
  const tau = r.tau ?? (row?.kind === "pool" ? (row.proof?.next_target ?? null) : null);
  if (!tau) throw new HttpError(400, `${ticker(s, m)} waits on no reading right now: give tau`);
  const now = api.nowS();
  if (tau >= now) throw new HttpError(400, `second ${tau} is not over`);
  if (now >= tau + PROOF_WINDOW) throw new HttpError(400, `second ${tau} can no longer be proven: its window closed at ${tau + PROOF_WINDOW}`);
  const db = api.dbOrNull();
  // never a paid no-op: a second already stored (or lost) takes no post
  if (db && v4ReadingsAt(db, m.source, [tau]).has(tau)) throw new HttpError(400, `second ${tau} on ${ticker(s, m)} is proven already: a post would pay nothing`);
  const client = api.client();
  if (!client.request) throw new HttpError(400, "the API cannot fetch proofs right now; try again");
  const reading = (await client.readContract({ address: m.source, abi: v4PoolOracleAbi, functionName: "readingAt", args: [tau] }).catch(() => null)) as readonly [number, number, bigint, Address] | null;
  if (reading && Number(reading[0]) === 1) throw new HttpError(400, `second ${tau} on ${ticker(s, m)} is proven already: a post would pay nothing`);
  if (reading && Number(reading[0]) === 2) throw new HttpError(400, `second ${tau} on ${ticker(s, m)} can no longer be proven: a later second is proven and its window closed`);
  let key: PoolKey | null = null;
  const pool = db ? v4Pool(db, m.source) : null;
  if (pool) key = { currency0: cs(pool.currency0), currency1: cs(pool.currency1), fee: pool.fee, tickSpacing: pool.tickSpacing, hooks: cs(pool.hooks) };
  else key = (await client.readContract({ address: m.source, abi: v4PoolOracleAbi, functionName: "key" })) as PoolKey;
  const rpc = { call: <T>(method: string, params: readonly unknown[]) => client.request!({ method, params } as never) as Promise<T> };
  const proof = await sharedProof(m.source, tau, (signal) => fetchProof(stoppable(rpc, signal), key!, tau, { maxBack: 2_048n }), slot);
  const roots = api.deployment().v4?.stateRoots;
  const rootStored = roots ? ((await client.readContract({ address: roots, abi: v4StateRootsAbi, functionName: "rootAt", args: [tau] }).catch(() => "0x")) as string).replace(/^0x0*$/, "") !== "" : false;
  const beneficiary = (r.beneficiary ?? r.payer) as Address;
  const t = built(() => build.postProof(ctxFor(api, s), { market: m.address, oracle: m.source, proof, beneficiary, rootStored }));
  const pending = db && n ? sagittaTickets(db, { market: m.address, status: "pending", limit: 500 }).filter((x) => x.commitTime < tau && x.commitTime >= n.lastTime && x.proofFee > 0n) : [];
  const fee = n?.proofFee ?? m.proofFee ?? 0n;
  return {
    tx: await send(api, t, s),
    summary: {
      ticker: ticker(s, m),
      market: cs(m.address),
      oracle: cs(m.source),
      tau,
      post_by: proofDeadlines(tau).postBy,
      tickets: pending.length,
      earns_hype: (Number(fee) * pending.length) / WEI,
      beneficiary: cs(beneficiary),
      root_stored: rootStored,
    },
  };
}

// ───────────── routes ─────────────

/**
 * What a prove request may cost upstream, charged to the caller's IP before any of it runs: the block pair's binary
 * search, both headers, eth_getProof, the oracle's readingAt and key, the root, and the payee guard's multicalls.
 */
export const PROVE_COST = 24;

export function proveRoutes(router: Router, api: SagittaApi): void {
  router.get("/api/proofs-due", async () => json(await proofsDue(api), { cache: routes.getProofsDue.cache }), {
    description: "The v4 price proofs due, grouped by pool and second, and the house token's burn grid",
  });
  router.post(
    "/api/prove",
    async (req, ctx) => {
      api.charge(ctx.ip, PROVE_COST);
      const text = await readText(req, 64 * 1024);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new HttpError(400, "the body is not JSON");
      }
      return json(await prove(api, body, { who: ipKey(ctx.ip), signal: req.signal }), { cache: routes.postProve.cache });
    },
    { description: "The unsigned post of one v4 market's price proof" },
  );
}
