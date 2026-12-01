// The read endpoints on the indexer (services/indexer's Sagitta tables) and the SDK (live views, the boards, the races).
// The indexer has already folded the chain, so each handler reads SQLite, prices with the board snapshot, and keeps the
// paths, shapes and Cache-Control of api-types routes.ts.
// The boards, races, referral boards, a referrer's totals, the activity views and the wallets board fold every row
// of their window, streamed from the store (the indexer's each* reads); only `wins`
// is a list, the newest WINS_LIMIT of them, beside all-time counts.
// C3: a v4 refund in the feed carries the ticket's forfeit (Forfeited) when its own price went unproven.

import {
  FEED_KINDS,
  FeedQuery,
  LeadersQuery,
  ReadingsQuery,
  RefQuery,
  routes,
  type ActiveResponse,
  type DeploymentResponse,
  type FeedEvent,
  type FeedResponse,
  type Holder,
  type MarketBoard,
  type MarketStatsResponse,
  type MarketsResponse,
  type PriceResponse,
  type RaceLeader,
  type RefResponse,
  type TokenList,
  type WalletsResponse,
  type Win,
  type WinnersResponse,
} from "@sagitta/api-types";
import { buildOpenApi, swaggerHtml } from "@sagitta/api-types/openapi";
import {
  eachGainRow,
  eachPosition,
  eachReferralHit,
  eachTrade,
  foldedAt,
  forfeits,
  marketsPerVersion,
  recentWins,
  referralHits,
  referralTotals,
  referredWallets,
  tokenHolders,
  tradeEvents,
  winsSummary,
  type SagittaPosition,
} from "@sagitta/indexer";
import {
  activeWallets,
  board,
  marketStats,
  quoteConvert,
  race,
  RACE_RULE,
  refBoard,
  walletBoard,
  WINDOWS,
  type BoardRow,
  type BoardWindow,
  type PositionEvent,
  type RaceRound,
} from "@sagitta/sdk";
import { getAddress, type Address } from "viem";
import type { z } from "zod";
import { HttpError, json } from "../api/http";
import { stringify } from "../util";
import type { Router } from "../api/router";
import { isElysiumChain, type SagittaApi, type Snapshot } from "./context";
import { snapshotRow, WEI } from "./rows";
import { readings } from "./relayed";

const cs = (a: string): Address => getAddress(a);

/** Parse a query (api-types' schemas coerce strings); a bad one is a 400 with zod's words. */
export function parseQuery<S extends z.ZodType>(schema: S, url: URL): z.output<S> {
  const r = schema.safeParse(Object.fromEntries(url.searchParams));
  if (!r.success) {
    const i = r.error.issues[0];
    throw new HttpError(400, i ? `${i.path.join(".") || "query"}: ${i.message}` : "bad query");
  }
  return r.data;
}

const cache = (c: string | Readonly<Record<string, string>>, view?: string): string => (typeof c === "string" ? c : (c[view ?? ""] ?? "no-store"));

/** The memo option of the fixed keys every caller shares: a flood of per-wallet keys never evicts them. */
export const PIN = { pin: true } as const;

// ───────────── /api/price ─────────────

const ROUND_ABI = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;

/**
 * USD per HYPE (shared decision 1): the HYPE/USD display feed's latestRoundData, read live, its answer at the feed's
 * decimals; null while its newest round was observed longer ago than the feed's stale limit (2 h on Elysium; a round's
 * startedAt is its observation), and null before its first round (a RelayedFeed answers zeros past its latest round).
 * 15 s fresh, 2 min stale. The limit is applied to every answer as it is served, not only when its round was read: while
 * reads fail the memo keeps serving the last round it read (api/memo.ts), and that round ages like any other. A box
 * without the feed, or a read that fails with no round read before it, answers 502.
 */
export async function price(api: SagittaApi): Promise<PriceResponse> {
  const read = await api.o.memo.memo<PriceResponse>("sagitta:price", 15_000, 120_000, async () => {
    const feed = api.o.hypeUsd;
    if (!feed || !api.o.client) throw new HttpError(502, "price unavailable");
    let r: readonly [bigint, bigint, bigint, bigint, bigint];
    try {
      r = await api.o.client.readContract({ address: feed.feed, abi: ROUND_ABI, functionName: "latestRoundData" });
    } catch {
      throw new HttpError(502, "price unavailable");
    }
    const [, answer, startedAt, updatedAt] = r;
    if (answer <= 0n) return { hypeUsd: null, at: null };
    // the round's observation (a relayed round's startedAt; a Chainlink round's, or its update when it reports none)
    const observed = Number(startedAt > 0n ? startedAt : updatedAt);
    return { hypeUsd: Number(answer) / 10 ** feed.decimals, at: observed * 1000 };
  }, PIN);
  const staleS = api.o.hypeUsd?.staleS ?? null;
  const stale = read.at !== null && staleS !== null && api.nowS() - read.at / 1000 > staleS;
  return stale ? { hypeUsd: null, at: read.at } : read;
}

/** USD per HYPE for valuing bags, or null without a fresh one: every USD figure it prices is nullable, so none fails for want of it. */
export async function hypeUsdOrNull(api: SagittaApi): Promise<number | null> {
  try {
    return (await price(api)).hypeUsd;
  } catch {
    return null;
  }
}

// ───────────── /api/markets ─────────────

export async function markets(api: SagittaApi): Promise<MarketsResponse> {
  return api.o.memo.memo<MarketsResponse>("sagitta:markets", 5_000, 60_000, async () => {
    const s = await api.snapshot();
    // the display samples, for the charts only: each at its row's display scale, as the applied readings
    const samples = api.displaySamples();
    const out = s.markets.flatMap((m) => {
      const row = s.rows.get(m.address);
      const scale = s.relayed.get(m.source.toLowerCase())?.scale ?? 1;
      const display = (samples.get(m.address) ?? []).map(([t, p]) => [t, p * scale] as const);
      return row ? [snapshotRow(row, api.series(m, 500, scale), display)] : [];
    });
    return { at: s.at, chain_id: api.o.chainId, markets: out, burn: s.burnTotals };
  }, PIN);
}

// ───────────── /api/feed ─────────────

/** The trade-feed kinds api-types lists, out of the indexer's (seed, skip, roll, … stay in the table). */
const FEED = new Set<string>(FEED_KINDS);

export async function feed(api: SagittaApi, q: z.output<typeof FeedQuery>): Promise<FeedResponse> {
  const key = `sagitta:feed:${q.m ?? ""}:${q.w ?? ""}:${q.n ?? ""}`;
  return api.o.memo.memo<FeedResponse>(key, 5_000, 60_000, async () => {
    const db = api.dbOrNull();
    if (!db) return { events: [], at: api.now() };
    const tickers = await api.tickers();
    const limit = q.w ? (q.n ?? 40) : 60;
    const rows = tradeEvents(db, { ...(q.m ? { market: q.m as Address } : {}), ...(q.w ? { actor: q.w as Address } : {}), kinds: [...FEED_KINDS] as never, limit });
    const lost = forfeitsOf(db, rows, q);
    const events = rows
      .filter((e) => FEED.has(e.kind))
      .map((e): FeedEvent => {
        const data = e.data ?? {};
        const ev: FeedEvent = {
          sig: e.txHash,
          log_index: e.logIndex,
          block: e.blockNumber,
          ts: e.ts,
          kind: e.kind as FeedEvent["kind"],
          market: cs(e.market),
          ticker: e.kind === "burn" ? "SAGITTA" : (tickers.get(e.market) ?? e.market.slice(0, 8)),
          actor: cs(e.actor ?? e.market),
        };
        if (e.side !== null) ev.side = e.side;
        if (e.tokens !== null) ev.tokens = Number(e.tokens) / WEI;
        if (e.eth !== null && e.kind !== "rebalance" && e.kind !== "reanchor") ev.quote = e.eth.toString();
        if (e.kind === "rebalance" && e.eth !== null && e.eth > 0n) ev.paid = { from: Number(data.from) === 1 ? 1 : 0, to: Number(data.to) === 1 ? 1 : 0, amount: e.eth.toString() };
        if (e.ticket !== null) ev.ticket = e.ticket.toString();
        if (e.kind === "refund" && typeof data.reason === "string") ev.reason = data.reason;
        const f = e.kind === "refund" && e.ticket !== null ? lost.get(`${e.market.toLowerCase()}:${e.ticket}`) : undefined;
        if (f) {
          ev.forfeit = { hype: f.ethToBurn.toString(), proof_fee: f.proofFee.toString(), shares: f.kind === 1 ? Number(f.sharesForfeited) / WEI : null };
          // the house's make-whole of this ticket, once paid (the box's make_whole table); absent until then
          const made = api.o.madeWholeOf?.(f.market, f.ticket) ?? undefined;
          if (made) ev.forfeit.made_whole = { hype: made.eth, at: made.at, sig: made.sig };
        }
        return ev;
      });
    return { events, at: api.now() };
  });
}

/**
 * The forfeits of the lost tickets among a feed page's refunds, by market and ticket: a wallet's (as owner or refundTo),
 * a market's, or every market's since the page's oldest refund.
 */
function forfeitsOf(db: Parameters<typeof forfeits>[0], rows: readonly { kind: string; ticket: bigint | null; ts: number }[], q: z.output<typeof FeedQuery>) {
  const refunds = rows.filter((e) => e.kind === "refund" && e.ticket !== null);
  const out = new Map<string, ReturnType<typeof forfeits>[number]>();
  if (refunds.length === 0) return out;
  const since = Math.min(...refunds.map((e) => e.ts)) - 1;
  for (const f of forfeits(db, { ...(q.m ? { market: q.m as Address } : {}), ...(q.w ? { account: q.w as Address } : {}), since, limit: 2_000 })) out.set(`${f.market.toLowerCase()}:${f.ticket}`, f);
  return out;
}

// ───────────── /api/leaders ─────────────

export type Pools = Map<string, { rest: bigint; claim: bigint }[]>;

/** What one position redeems for now, before the fee: shares (an old epoch's converted) × NAV. `pools` caches each side's epochs. */
export function positionValue(api: SagittaApi, s: Snapshot, p: SagittaPosition, pools: Pools = new Map()): bigint {
  const now = s.now.get(p.base);
  if (!now?.navE36) return 0n;
  let shares = p.shares;
  if (p.epoch < now.epoch[p.side]) {
    const key = `${p.base}:${p.side}`;
    let list = pools.get(key);
    if (!list) {
      const db = api.dbOrNull();
      list = db
        ? db
            .query<{ rest: string; claim: string }, [string, number]>("SELECT rest, claim FROM epoch WHERE market = ? AND side = ? ORDER BY epoch")
            .all(p.base, p.side)
            .map((x) => ({ rest: BigInt(x.rest), claim: BigInt(x.claim) }))
        : [];
      pools.set(key, list);
    }
    try {
      shares = quoteConvert(list, p.epoch, shares);
    } catch {
      shares = 0n;
    }
  }
  return (shares * now.navE36[p.side]) / 10n ** 36n;
}

const usd = (wei: bigint, rate: number | null) => (rate === null ? null : (Number(wei) / WEI) * rate);

/** Every filled mint and redeem since `since`, streamed (marketStats and activeWallets fold the whole window). */
function posEvents(api: SagittaApi, since: number): Iterable<PositionEvent> {
  const db = api.dbOrNull();
  return db ? eachTrade(db, since) : [];
}

export async function leaders(api: SagittaApi, q: z.output<typeof LeadersQuery>): Promise<MarketBoard | MarketStatsResponse | ActiveResponse | WalletsResponse> {
  const key = `sagitta:leaders:${q.m ?? ""}:${q.markets ?? ""}:${q.active ?? ""}`;
  return api.o.memo.memo(key, 15_000, 120_000, async () => {
    const s = await api.snapshot();
    const tickers = await api.tickers();
    const exclude = (api.o.exclude ?? []).map((a) => a.toLowerCase());
    const now = api.nowS();
    if (q.m) {
      const m = s.markets.find((x) => x.address === q.m!.toLowerCase());
      if (!m) throw new HttpError(500, `unknown market ${q.m}`);
      const n = s.now.get(m.address);
      const rate = await hypeUsdOrNull(api);
      const db = api.db();
      const sides = ([0, 1] as const).map((side): Holder[] => {
        const token = n?.token[side] ?? m.tokens[side];
        const nav = n?.navE36?.[side] ?? 0n;
        const circulating = n ? n.supply[side] - n.escrowShares[side] : 0n;
        return tokenHolders(db, token, 50)
          .filter((h) => h.account !== m.address && !exclude.includes(h.account))
          .slice(0, 10)
          .map((h) => {
            const value = (h.amount * nav) / 10n ** 36n;
            const v = usd(value, rate);
            return {
              owner: cs(h.account),
              tokens: Number(h.amount) / WEI,
              valueUsd: v,
              redeemUsd: v === null ? null : v * 0.96,
              redeem_hype: (Number(value) / WEI) * 0.96,
              share: circulating > 0n ? Math.min(1, Number(h.amount) / Number(circulating)) : 0,
            };
          });
      }) as [Holder[], Holder[]];
      const row = s.rows.get(m.address);
      return { market: cs(m.address), ticker: tickers.get(m.address) ?? "", sides, leverage: [row?.up.leverage ?? null, row?.down.leverage ?? null] } satisfies MarketBoard;
    }
    if (q.markets !== undefined) {
      const hours = q.markets;
      const stats = marketStats(posEvents(api, now - hours * 3600), now - hours * 3600, { markets: s.markets.map((m) => m.address), exclude });
      const born = new Map(s.markets.map((m) => [m.address, m.createdAt]));
      return {
        markets: stats.map((x) => ({ market: cs(x.market), vol: x.vol.toString(), trades: x.trades, traders: x.traders, last: x.last, born: born.get(x.market as Address) ?? null })),
        hours,
      } satisfies MarketStatsResponse;
    }
    if (q.active !== undefined) {
      const hours = q.active;
      const rows = activeWallets(posEvents(api, now - hours * 3600), now - hours * 3600, { exclude, limit: 20 });
      return {
        active: rows.map((r) => ({
          owner: cs(r.wallet),
          in: r.in.toString(),
          out: r.out.toString(),
          net: r.net.toString(),
          trades: r.trades,
          markets: r.markets,
          last: r.last,
          top: r.top ? { market: cs(r.top.market), ticker: tickers.get(r.top.market) ?? "", side: r.top.side, quote: r.top.eth.toString() } : null,
        })),
        hours,
      } satisfies ActiveResponse;
    }
    // without a fresh HYPE/USD price the board still ranks wallets by what they hold; only its USD figures are null
    const rate = await hypeUsdOrNull(api);
    const db = api.dbOrNull();
    // every open position, streamed: the board ranks wallets by all they hold
    const pools: Pools = new Map();
    const top = db ? walletBoard(eachPosition(db, { open: true }), (p) => positionValue(api, s, p as SagittaPosition, pools), { exclude, limit: 20 }) : [];
    return {
      wallets: top.map((w) => ({
        owner: cs(w.wallet),
        value_hype: Number(w.value) / WEI,
        valueUsd: usd(w.value, rate),
        positions: w.positions,
        biggest: w.biggest ? { ticker: tickers.get(w.biggest.market.split("#")[0]!) ?? "", side: w.biggest.side, value_hype: Number(w.biggest.value) / WEI, valueUsd: usd(w.biggest.value, rate) } : null,
      })),
    } satisfies WalletsResponse;
  });
}

// ───────────── /api/winners ─────────────

/** Prize rounds, listed by hand. None is scheduled yet: between rounds the race is rolling. */
export const ROUNDS: readonly RaceRound[] = [];

const leader = (b: BoardRow): RaceLeader => ({
  wallet: cs(b.wallet),
  net_hype: Number(b.net) / WEI,
  won_hype: Number(b.won) / WEI,
  lost_hype: Number(b.lost) / WEI,
  ref_hype: Number(b.ref) / WEI,
  trades: b.trades,
  best_hype: Number(b.best) / WEI,
  best_sig: (b.bestId.split(":")[0] ?? "") as RaceLeader["best_sig"],
  first: b.first,
  last: b.last,
});

/** The newest wins `wins` lists; count, wallets and total_hype cover every win. */
export const WINS_LIMIT = 1_000;

/** Each board window's start (unix seconds; 0 for all time), ending now. */
function perWindow<T>(now: number, f: (since: number) => T): Record<BoardWindow, T> {
  return Object.fromEntries(Object.entries(WINDOWS).map(([k, w]) => [k, f(Number.isFinite(w) ? now - w : 0)])) as Record<BoardWindow, T>;
}

/** Where the rows race() reads begin: the rolling 24 h, and the start of the round running and of the last one. */
function raceSince(now: number): number {
  const sorted = [...ROUNDS].sort((a, b) => a.end - b.end);
  const live = sorted.find((r) => now < r.end);
  const last = [...sorted].reverse().find((r) => now >= r.end);
  return Math.min(now - WINDOWS["24h"], ...[live, last].flatMap((r) => (r ? [r.start ?? r.end - WINDOWS["24h"]] : [])));
}

export async function winners(api: SagittaApi): Promise<WinnersResponse> {
  return api.o.memo.memo<WinnersResponse>(
    "sagitta:winners",
    30_000,
    600_000,
    async () => {
      const db = api.dbOrNull();
      const now = api.nowS();
      const exclude = (api.o.exclude ?? []).map((a) => a.toLowerCase());
      const s = await api.snapshot();
      const tickers = await api.tickers();
      const cats = new Map(s.markets.map((m) => [m.address, s.rows.get(m.address)?.category ?? "other"]));
      const wins: Win[] = (db ? recentWins(db, { exclude, limit: WINS_LIMIT }) : []).map((r) => ({
        sig: r.txHash,
        log_index: r.logIndex,
        ts: r.ts,
        wallet: cs(r.account),
        kind: "exit" as const,
        market: cs(r.market),
        ticker: tickers.get(r.market) ?? "",
        side: r.side,
        cost_hype: Number(r.cost) / WEI,
        out_hype: Number(r.out) / WEI,
        gain_hype: Number(r.gain) / WEI,
        ret: r.ret,
        hold_s: r.holdS,
        per_hour_hype: r.holdS > 0 ? Number(r.gain) / WEI / (r.holdS / 3600) : null,
        category: cats.get(r.market) ?? "other",
      }));
      const all = db ? winsSummary(db, { exclude }) : { count: 0, wallets: 0, gainWei: 0 };
      // every redeem's result and every referral fee since `since`, the excluded left out: each board folds its window
      const rows = (since: number) => (db ? eachGainRow(db, { since, exclude }) : []);
      const at = (db ? foldedAt(db).ts : null) ?? now;
      const r = race(rows(raceSince(now)), ROUNDS, now, at);
      const round = (v: NonNullable<typeof r.live>) => ({
        start: v.start,
        end: v.end,
        prizes_hype: v.prizes.map((p) => Number(p) / WEI),
        prize_hype: Number(v.prize) / WEI,
        final: v.final,
        leaders: v.leaders.map(leader),
      });
      const refRow = (x: ReturnType<typeof refBoard>[number]) => ({
        wallet: cs(x.wallet),
        earned_hype: Number(x.earned) / WEI,
        referred_hype: Number(x.referred) / WEI,
        deposits: x.deposits,
        referred_wallets: x.wallets,
        last: x.last,
      });
      return {
        at,
        count: all.count,
        wallets: all.wallets,
        total_hype: all.gainWei / WEI,
        exits: all.count,
        race: { rule: RACE_RULE, live: r.live ? round(r.live) : null, last: r.last ? round(r.last) : null, rolling: r.rolling ? r.rolling.map(leader) : null },
        boards: perWindow(now, (since) => board(rows(since), since, now + 1).slice(0, 50).map(leader)),
        refs: { at, ...perWindow(now, (since) => refBoard(db ? eachReferralHit(db, { since }) : [], since, { exclude }).map(refRow)) },
        wins,
      };
    },
    PIN,
  );
}

// ───────────── /api/ref ─────────────

export async function ref(api: SagittaApi, w: Address): Promise<RefResponse> {
  return api.o.memo.memo<RefResponse>(`sagitta:ref:${w.toLowerCase()}`, 30_000, 120_000, async () => {
    const db = api.dbOrNull();
    // totals over every hit, exact; `recent` the newest 20
    const t = db ? referralTotals(db, w) : { hits: 0, deposits: 0n, earned: 0n };
    const recent = db ? referralHits(db, { referrer: w, limit: 20 }).reverse() : [];
    return {
      wallet: cs(w),
      referrals: db ? referredWallets(db, w) : 0,
      deposits: t.deposits.toString(),
      earned: t.earned.toString(),
      recent: recent.map((h) => ({ sig: h.txHash, log_index: h.logIndex, ts: h.ts, funder: cs(h.funder), deposit: h.deposit.toString(), fee: h.fee.toString() })),
    };
  });
}

// ───────────── /api/deployment ─────────────

export async function deployment(api: SagittaApi): Promise<DeploymentResponse> {
  const d = api.o.deployment;
  if (!d) return { chain_id: api.o.chainId, available: false, reason: "no Sagitta deployment on this chain", registry: null, timelock: null, guardian: null, versions: [] };
  const s = await api.snapshot();
  const db = api.dbOrNull();
  const per = db ? marketsPerVersion(db) : new Map<number, number>();
  const newest = Math.max(0, ...s.registry.versions.filter((v) => !v.sunset).map((v) => v.version));
  const versions = s.registry.versions.map((v) => ({
    version: v.version,
    factory: cs(v.factory),
    live: !v.sunset && v.version === newest,
    sunset: v.sunset,
    paused: v.paused || s.registry.paused,
    markets: per.get(v.version) ?? 0,
  }));
  const reason = s.registry.paused
    ? "the guardian paused new mints everywhere; exits stay open"
    : versions.length === 0
      ? "the indexer has seen no version"
      : !versions.some((v) => v.live && !v.paused)
        ? "no version takes new mints; exits stay open"
        : null;
  const guardian = s.registry.guardian ?? d.governance?.guardian ?? null;
  return { chain_id: api.o.chainId, available: reason === null, reason, registry: cs(d.core.registry), timelock: cs(d.core.timelock), guardian: guardian ? cs(guardian) : null, versions };
}

// ───────────── /tokenlist.json ─────────────

export async function tokenList(api: SagittaApi): Promise<TokenList> {
  return api.o.memo.memo<TokenList>("sagitta:tokenlist", 60_000, 3_600_000, async () => {
    const db = api.dbOrNull();
    const s = await api.snapshot();
    const tokens = db
      ? db.query<{ token: string; market: string; side: number; epoch: number }, []>("SELECT token, market, side, epoch FROM side_token ORDER BY market, side, epoch").all()
      : [];
    const by = new Map(s.markets.map((m) => [m.address, m]));
    const out = tokens.flatMap((t) => {
      const m = by.get(t.market as Address);
      if (!m) return [];
      const side = t.side === 1 ? 1 : 0;
      const sym = (m.symbols[side] ?? `${m.symbol ?? "COIN"}${side === 0 ? "UP" : "DN"}`) + (t.epoch > 0 ? String(t.epoch) : "");
      // the Uniswap schema refuses "×" in names (api-types README)
      const name = (m.names[side] ?? sym).replace(/×/g, "x") + (t.epoch > 0 ? ` #${t.epoch}` : "");
      return [
        {
          chainId: api.o.chainId,
          address: cs(t.token),
          name: name.slice(0, 60),
          symbol: sym.slice(0, 20),
          decimals: 18,
          tags: ["sagitta", side === 0 ? "up" : "down"],
          extensions: { market: cs(m.address), side: side === 0 ? ("UP" as const) : ("DOWN" as const), underlying: m.coin ? cs(m.coin) : null },
        },
      ];
    });
    const t = new Date(s.at).toISOString();
    // the list's keywords name the chain it lists: Elysium on its networks (the Robinhood Chain tests keep theirs)
    return { name: "Sagitta side tokens", timestamp: t, version: { major: 1, minor: out.length, patch: 0 }, keywords: ["sagitta", isElysiumChain(api.o.chainId) ? "elysium" : "robinhood-chain"], tokens: out };
  }, PIN);
}

// ───────────── routes ─────────────

/**
 * The reference, built once at load: GET /api is never counted (the page fetches its spec without an Origin), so it
 * must never cost a rebuild. Exported for the tests.
 */
export const REFERENCE = { json: stringify(buildOpenApi()), html: swaggerHtml() } as const;

/** /api's two canonical forms; any other query is sent there with a 301, so a cache-busting query buys no work. */
export function referenceRedirect(url: URL): string | null {
  if (url.search === "" || url.search === "?spec=1") return null;
  return url.searchParams.has("spec") ? "/api?spec=1" : "/api";
}

/** The read endpoints, with api-types' Cache-Control for each. */
export function readRoutes(router: Router, api: SagittaApi): void {
  router.get("/api", (req, ctx) => {
    const policy = cache(routes.getSpec.cache);
    const to = referenceRedirect(ctx.url);
    if (to) return new Response(null, { status: 301, headers: { location: to, "cache-control": policy } });
    const wantsJson = ctx.url.search === "?spec=1" || (req.headers.get("accept") ?? "").includes("application/json");
    return wantsJson
      ? new Response(REFERENCE.json, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": policy, vary: "accept" } })
      : new Response(REFERENCE.html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": policy, vary: "accept" } });
  }, { description: "The API document: Swagger UI, or the OpenAPI JSON with ?spec=1" });
  router.get("/api/markets", async () => json(await markets(api), { cache: cache(routes.getMarkets.cache) }), { description: "Every market's live state" });
  router.get("/api/feed", async (_r, ctx) => json(await feed(api, parseQuery(FeedQuery, ctx.url)), { cache: cache(routes.getFeed.cache) }), { description: "Latest trades" });
  router.get("/api/leaders", async (_r, ctx) => json(await leaders(api, parseQuery(LeadersQuery, ctx.url)), { cache: cache(routes.getLeaders.cache) }), { description: "Wallets, holders, activity, market stats" });
  router.get("/api/winners", async () => json(await winners(api), { cache: cache(routes.getWinners.cache) }), { description: "Realized wins, races and boards" });
  router.get("/api/ref", async (_r, ctx) => json(await ref(api, parseQuery(RefQuery, ctx.url).w as Address), { cache: cache(routes.getRef.cache) }), { description: "Referral earnings" });
  router.get("/api/price", async () => json(await price(api), { cache: cache(routes.getPrice.cache) }), { description: "HYPE/USD" });
  router.get("/api/readings", async (_r, ctx) => json(await readings(api, parseQuery(ReadingsQuery, ctx.url)), { cache: cache(routes.getReadings.cache) }), { description: "Every round posted to a market's relayed feed" });
  router.get("/api/deployment", async () => json(await deployment(api), { cache: cache(routes.getDeployment.cache) }), { description: "Versions and pause state" });
  router.get("/tokenlist.json", async () => json(await tokenList(api), { cache: cache(routes.getTokenList.cache) }), { description: "Every side token" });
}
