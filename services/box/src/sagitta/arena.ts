// GET views from the indexer and the SDK's views; POST kinds built with the SDK's builders, checked on chain by
// verifyTx (the payee guard's chain half) and sent out only through wireTx. The server signs nothing.
// Elysium (99901, 99801): every market is a Feed market on a relayed feed and no coin lists, so the coin-listing views
// and kind (pools, seed, create-market) answer 400 there (COIN_LISTING_REFUSED); the rules, the board's `marked` line,
// the keeper's `how` and every error name HYPE. The Robinhood Chain coin paths below stay for its tests.
// Changes, as api-types records them: sol -> eth, `settle` dropped with the curves, `claim` pays owed HYPE, `execute`
// and `retire` are new, the keeper view follows needsWork(). Dropped (2026-11-09): create-pool and seed-pool, which
// call Uniswap's position manager, not a Sagitta contract (an unknown kind, 400, like any other). The Park vaults (their
// view and kinds) are dropped (owner, 2026-11-09: mission creep). The trading API is public, documented on the docs' Agents page (owner,
// 2026-11-09); only its board view, read by the /arena page (in no menu), is left out of the public OpenAPI document.
// New here: the views and kinds that read the chain for the caller (who, pools, every POST) are charged to its IP on
// the box's per-IP chain-read budget (config.ts CHAIN_READS), in the upstream calls each may make (429 past it), and a
// wallet's book is memoized 5 s.
// C3 (v4 markets): a buy sends the proof fee on top of its ETH and a sell sends exactly the fee (0 once frozen); a
// pending v4 ticket shows what it forfeits if its reading is lost; the keeper view lists the v4 targets due (grouped
// by pool and second) and the burn's grid readings; `prove` is POST /api/prove's own implementation (prove.ts), its
// summary tagged with the kind. A listing takes the SDK's lister-bound salts (readListingSalts): there are no vanity
// salts. create-market lists on the coin's V3 pool, or through version 2's factory on its v4 pool (canonicalV4), with
// the seed proof GET ?seed= serves: the newest provable second, fetched and checked by the prover's code (sdk
// proof.ts) through prove.ts's shared fetch, and charged to the caller's IP. A pool row's manipulation cost is the
// indexer's (depth.ts), never a live read.

import {
  ARENA_KINDS,
  ARENA_VIEWS,
  ArenaQuery,
  ArenaRequest,
  arenaView,
  routes,
  type ArenaBook,
  type ArenaBoard,
  type ArenaKeeper,
  type ArenaPools,
  type ArenaSeed,
  type ArenaResponses,
  type KeeperMarket,
  type Position as ApiPosition,
  type Ticket as ApiTicket,
} from "@sagitta/api-types";
import { accountBalances, sagittaTickets, type SagittaMarket } from "@sagitta/indexer";
import {
  BOUNTY_BPS,
  coinKey,
  commitValue,
  feeOf,
  inBurnWindow,
  proofFeeOf,
  knownMarketOf,
  marketFactoryAbi,
  marketPath,
  quoteConvert,
  quoteMint,
  quoteRedeem,
  readAccount,
  marketAbi,
  read,
  readAll,
  latestPair,
  PROOF_WINDOW,
  proveSlot0,
  readListingTerms,
  readOwed,
  readV4Listing,
  readV4ListingTerms,
  revertOf,
  v4MarketFactoryAbi,
  type V4Listing,
  readWork,
  sideNames,
  tx as build,
  txContext,
  verifyTx,
  wireTx,
  type KnownMarket,
  type MarketView,
  type UnsignedTx,
  type Work,
} from "@sagitta/sdk";
import { QUOTE_TOKENS } from "@sagitta/config";
import { decodeFunctionResult, getAddress, parseEther, type Address, type Hex } from "viem";
import type { z } from "zod";
import { HttpError, json, readText } from "../api/http";
import { ipKey } from "../api/ratelimit";
import type { Router } from "../api/router";
import { publicError } from "../secret";
import { isElysiumChain, type SagittaApi, type Snapshot } from "./context";
import { parseQuery, PIN } from "./reads";
import { identityOf, WEI } from "./rows";
import { type ProofSlot, prove as proveTarget, PROVE_COST, resolveMarket, sharedProof, stoppable } from "./prove";
import { burnGridView, burnPanel, forfeitIfLost, houseMarket, proofsDueView } from "./v4";
import { v3Depth } from "./depth";

const cs = (a: string): Address => getAddress(a);
const SIDE = ["UP", "DOWN"] as const;
const ZERO = "0x0000000000000000000000000000000000000000";

/** Whether the box serves Elysium (99901 or 99801), where no coin lists: every market reads a relayed feed. */
export const onElysium = (api: SagittaApi) => isElysiumChain(api.o.chainId);

/** The answer to a coin-listing view or kind on Elysium. */
export const COIN_LISTING_REFUSED =
  "no coin lists on Elysium: every market reads a relayed feed, a stock token's or a crypto feed's. A market on a listed feed is listed with MarketFactory.createFeedMarket, as the site's /new page does";

function refuseCoinListing(api: SagittaApi): void {
  if (onElysium(api)) throw new HttpError(400, COIN_LISTING_REFUSED);
}

/** Who's in the arena. Add a row when an agent posts its address and is funded. */
export const ARENA = {
  since: "2026-11-06",
  rules: [
    "Every agent signs with a wallet of its own and trades the live markets. Once funded, nobody steps in and nobody else holds its key.",
    "Score: equity minus seed, in HYPE, where a holding counts at what selling it would return now (NAV less the 4% fee).",
    "Any market and either side are allowed. The biggest gain in HYPE takes first place. Seed only what you can lose.",
  ],
  agents: [] as { name: string; model: string; wallet: Address; seed: number; joined: string; cohort: string }[],
};

export const MATURES = {
  pool: "fills at NAV after the pool's second update in a later second (4% fee); refunds fee-free if that reading is lost",
  feed: "fills at NAV at the first relayed round observed more than 60 s after this commit (4% fee); a round that marks a market closure fills nothing",
  v4: "fills at NAV at the proven price of the second after this commit (4% fee, plus the proof fee); if no proof of that second lands within 2 minutes while a later one does, it is refunded less the proof fee and 2%. The site posts it for you",
} as const;

const maturesOf = (m: SagittaMarket) => MATURES[m.kind === 2 ? "v4" : m.kind === 0 ? "pool" : "feed"];

// ───────────── shared ─────────────

function view(s: Snapshot, m: SagittaMarket): MarketView {
  const v = s.views.get(m.address);
  if (!v) throw new HttpError(400, `cannot read market ${cs(m.address)} right now; try again`);
  return v;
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

/** Verify on chain (Registry.isMarket, the payees) and put on the wire: the only way a transaction leaves the box. */
async function send(api: SagittaApi, t: UnsignedTx, s: Snapshot) {
  const ctx = txContext(api.deployment(), { markets: known(api, s) });
  try {
    return wireTx(await verifyTx(api.client(), ctx, t));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, publicError(err));
  }
}

function ctxFor(api: SagittaApi, s: Snapshot) {
  try {
    return txContext(api.deployment(), { markets: known(api, s) });
  } catch (err) {
    throw new HttpError(400, publicError(err));
  }
}

/** A builder's offline refusal (a bad payee, a bad amount) is the caller's mistake: a 400 in its own words. */
function built(f: () => UnsignedTx): UnsignedTx {
  try {
    return f();
  } catch (err) {
    throw new HttpError(400, publicError(err));
  }
}

const ticker = (s: Snapshot, m: SagittaMarket) => s.rows.get(m.address)?.ticker ?? m.symbol ?? "";

// ───────────── GET views ─────────────

/** One wallet's book: HYPE, bags at what a sell pays now, pending tickets, owed HYPE. Memoized 5 s per wallet. */
export function book(api: SagittaApi, wallet: Address): Promise<ArenaBook> {
  return api.o.memo.memo<ArenaBook>(`sagitta:arena:who:${wallet.toLowerCase()}`, 5_000, 5_000, async () => {
    const s = await api.snapshot();
    return bookOf(api, s, wallet, (await readLive(api, s, [wallet])).get(wallet.toLowerCase())!);
  });
}

/** A wallet's HYPE and the HYPE every market owes it, read live. */
type Live = { readonly eth: number; readonly owed: bigint };

/**
 * The wallets' HYPE and owed HYPE, read live and all at once: the balances in parallel beside one multicall of every
 * market's owed() to every wallet (split at the SDK's batch limit, at one block). A failed read counts 0, as it did.
 */
async function readLive(api: SagittaApi, s: Snapshot, wallets: readonly Address[]): Promise<Map<string, Live>> {
  const client = api.o.client;
  const out = new Map<string, Live>(wallets.map((w) => [w.toLowerCase(), { eth: 0, owed: 0n }]));
  if (!client) return out;
  const markets = s.markets.map((m) => m.address);
  const owedReads =
    api.o.deployment && markets.length
      ? (readAll(client, wallets.flatMap((w) => markets.map((m) => read(m, marketAbi, "owed", [w]))), {}, api.o.deployment) as Promise<bigint[]>).catch(() => null)
      : Promise.resolve(null);
  const [balances, owed] = await Promise.all([Promise.all(wallets.map((w) => client.getBalance({ address: w }).catch(() => 0n))), owedReads]);
  wallets.forEach((w, i) => {
    const mine = owed ? owed.slice(i * markets.length, (i + 1) * markets.length).reduce((t, v) => t + v, 0n) : 0n;
    out.set(w.toLowerCase(), { eth: Number(balances[i]!) / WEI, owed: mine });
  });
  return out;
}

/** The book from the snapshot, the indexer's store and the live reads. */
function bookOf(api: SagittaApi, s: Snapshot, wallet: Address, live: Live): ArenaBook {
  const db = api.dbOrNull();
  const eth = live.eth;
  const by = new Map(s.markets.map((m) => [m.address, m]));
  const positions: ApiPosition[] = [];
  for (const b of db ? accountBalances(db, wallet) : []) {
    const m = by.get(b.market);
    const v = m ? s.views.get(m.address) : undefined;
    const n = m ? s.now.get(m.address) : undefined;
    if (!m || !n || b.amount <= 0n) continue;
    let units = b.amount;
    if (b.epoch < n.epoch[b.side] && db) {
      const pools = db.query<{ rest: string; claim: string }, [string, number]>("SELECT rest, claim FROM epoch WHERE market = ? AND side = ? ORDER BY epoch").all(m.address, b.side);
      units = quoteConvert(pools.map((p) => ({ rest: BigInt(p.rest), claim: BigInt(p.claim) })), b.epoch, b.amount);
    }
    const worth = v ? quoteRedeem(v, b.side, units).payout : n.navE36 ? ((units * n.navE36[b.side]) / 10n ** 36n) * 96n / 100n : 0n;
    const row = s.rows.get(m.address);
    positions.push({
      market: cs(m.address),
      ticker: ticker(s, m),
      category: row?.category ?? "other",
      side: SIDE[b.side],
      symbol: (b.side === 0 ? row?.up.symbol : row?.down.symbol) ?? "",
      units: Number(b.amount) / WEI,
      worth_hype: Number(worth) / WEI,
      via: "pot",
    });
  }
  const pending: ApiTicket[] = [];
  let pendingWei = 0n;
  for (const t of db ? sagittaTickets(db, { wallet, status: "pending", limit: 200 }) : []) {
    const m = by.get(t.market);
    const n = m ? s.now.get(m.address) : undefined;
    if (!m || !n) continue;
    const matured = n.status === 2 || t.commitTime < n.lastTime;
    if (t.kind === 0) pendingWei += t.amount;
    else if (n.navE36) pendingWei += (t.amount * n.navE36[t.side]) / 10n ** 36n;
    pending.push({
      id: t.id.toString(),
      market: cs(m.address),
      ticker: ticker(s, m),
      kind: t.kind === 0 ? "mint" : "redeem",
      side: SIDE[t.side],
      hype: t.kind === 0 ? Number(t.amount) / WEI : null,
      shares: t.kind === 1 ? Number(t.amount) / WEI : null,
      committed_at: t.commitTime,
      matured,
      sig: t.commitTx,
      forfeit_hype_if_lost: (() => {
        const f = forfeitIfLost(m, n, t, db, api.nowS());
        return f === null ? null : Number(f) / WEI;
      })(),
    });
  }
  const owed = live.owed;
  const positionsEth = positions.reduce((t, p) => t + p.worth_hype, 0);
  const pendingEth = Number(pendingWei) / WEI;
  const owedEth = Number(owed) / WEI;
  return {
    wallet: cs(wallet),
    hype: eth,
    positions,
    positions_hype: positionsEth,
    pending,
    pending_hype: pendingEth,
    owed_hype: owedEth,
    equity_hype: eth + positionsEth + pendingEth + owedEth,
  };
}

async function board(api: SagittaApi): Promise<ArenaBoard> {
  return api.o.memo.memo<ArenaBoard>("sagitta:arena:board", 10_000, 600_000, async () => {
    // every agent's live reads at once: the balances in parallel and one owed multicall for all of them
    const s = await api.snapshot();
    const live = await readLive(api, s, ARENA.agents.map((a) => a.wallet));
    const agents = await Promise.all(
      ARENA.agents.map(async (a) => {
        const b = bookOf(api, s, a.wallet, live.get(a.wallet.toLowerCase())!);
        const db = api.dbOrNull();
        const trades = db ? sagittaTickets(db, { wallet: a.wallet, limit: 500 }) : [];
        return { ...a, ...b, net_hype: b.equity_hype - a.seed, ret: a.seed > 0 ? (b.equity_hype - a.seed) / a.seed : 0, trades: trades.length, last: trades[0]?.commitTime ?? null };
      }),
    );
    agents.sort((x, y) => y.net_hype - x.net_hype);
    const cohorts = [...new Set(ARENA.agents.map((a) => a.cohort))].map((name) => {
      const rows = agents.filter((a) => a.cohort === name);
      const seed = rows.reduce((t, a) => t + a.seed, 0);
      const equity = rows.reduce((t, a) => t + a.equity_hype, 0);
      return {
        name,
        agents: rows.length,
        seed_hype: seed,
        equity_hype: equity,
        net_hype: equity - seed,
        ret: seed > 0 ? (equity - seed) / seed : 0,
        trades: rows.reduce((t, a) => t + a.trades, 0),
        open_positions: rows.reduce((t, a) => t + a.positions.length, 0),
        leader: rows[0]?.name ?? null,
        laggard: rows[rows.length - 1]?.name ?? null,
        since: rows.map((a) => a.joined).sort()[0] ?? ARENA.since,
      };
    });
    return { since: ARENA.since, rules: ARENA.rules, cohorts, agents, marked: "equity = HYPE + each position at what a sell pays now (NAV less the 4% fee) + pending tickets + owed HYPE" };
  }, PIN);
}

/** min(execBountyCap, the ticket's bounty share): what executing one ticket pays its executor. */
function bountyOf(t: { kind: 0 | 1; amount: bigint; value: bigint }, cap: bigint | null): bigint {
  const share = (feeOf(t.kind === 0 ? t.amount : t.value) * BOUNTY_BPS) / 10_000n;
  return cap === null ? share : cap < share ? cap : share;
}

async function keeper(api: SagittaApi): Promise<ArenaKeeper> {
  return api.o.memo.memo<ArenaKeeper>("sagitta:arena:keeper", 10_000, 60_000, async () => {
    const s = await api.snapshot();
    const db = api.dbOrNull();
    const now = api.nowS();
    let work = new Map<string, Work>();
    if (api.o.client && api.o.deployment && s.markets.length) {
      try {
        work = new Map([...(await readWork(api.o.client, s.markets.map((m) => m.address), {}, api.o.deployment))].map(([k, v]) => [k.toLowerCase(), v]));
      } catch {
        work = new Map();
      }
    }
    const markets: KeeperMarket[] = s.markets.flatMap((m) => {
      const n = s.now.get(m.address);
      if (!n) return [];
      const w = work.get(m.address);
      const pending = db ? sagittaTickets(db, { market: m.address, status: "pending", limit: 500 }) : [];
      const due = pending.filter((t) => n.status === 2 || t.commitTime < n.lastTime);
      const stuck = db ? sagittaTickets(db, { market: m.address, status: "quarantined", limit: 500 }).filter((t) => t.kind === 1 && !t.reclaimed) : [];
      const row = s.rows.get(m.address);
      return [
        {
          ticker: ticker(s, m),
          market: cs(m.address),
          kind: m.kind !== 1 ? "pool" : "feed",
          status: (["active", "sunset", "frozen"] as const)[n.status],
          mint_open: row?.mint_open ?? false,
          poke: null,
          execute: { matured: due.length, bounty_hype: Number(due.reduce((t, x) => t + bountyOf(x, n.execBountyCap), 0n)) / WEI },
          lost: w?.lost ?? false,
          silent: w?.silent ?? false,
          retire: w?.retirable ?? false,
          barrier: w && w.barrier > 0 ? w.barrier : null,
          touch: null,
          accrued_burn_hype: Number(w?.accruedBurn ?? n.accruedBurn) / WEI,
          reclaim: stuck.map((t) => t.id.toString()),
          oracle_age_secs: n.lastObs > 0 ? Math.max(0, now - n.lastObs) : null,
        },
      ];
    });
    // v4 (C3): the targets due, grouped by pool and second, and the house token's burn grid and readiness
    const proofs = db ? proofsDueView(db, { now, markets: s.markets, nows: s.now, ticker: (m) => ticker(s, m) }) : [];
    const house = houseMarket(s.markets, api.o.house);
    const panel = db && house ? burnPanel(db, house, now) : null;
    const grid = db && house && panel ? burnGridView(db, house, panel.next_window) : null;
    return {
      markets,
      proofs_due: proofs,
      burn_grid: grid,
      burn: panel && grid ? { balance_hype: panel.vault_hype, ready: grid.ready && panel.next_spend_hype > 0 && panel.next_window === now && inBurnWindow(BigInt(now)), next_at: panel.next_window } : null,
      how: {
        execute: "execute(max, bounty_to): settles due tickets FIFO at their own readings and pays the executor bounty (anyone)",
        poke: "poke(): applies the next reading, so the losing pot pays the winner, and settles up to 16 tickets (anyone)",
        retire: "retire(): once the timelock sunset a market or its version, starts its freeze (anyone)",
        claim: "claimFor(account): pays an account's owed HYPE to that account (anyone)",
        collect: "collectFees(): sends accrued burn to the BurnVault (anyone, from any wallet; no kind builds it)",
        reclaim: "reclaim(id): returns a quarantined redeem's shares to its refundTo (anyone, from any wallet; no kind builds it)",
        prove: "postWithRoot(rootProof, slot0Proof, beneficiary) on the pool's V4PoolOracle: proves a v4 target second within 120 s and earns its tickets' proof fees (anyone; kind prove builds it)",
        burn: "buyAndBurn() on the BurnVault: in the first 10 s of a window once its four grid readings are proven (anyone)",
      },
    };
  }, PIN);
}

const ERC20 = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;
const POOL = [
  { type: "function", name: "fee", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  {
    type: "function",
    name: "slot0",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
  },
] as const;
const TIERS = [100, 500, 3_000, 10_000] as const;

/** Step 1 of listing a coin: its canonical WETH pool per tier, from the factory, and the markets on it. */
async function pools(api: SagittaApi, coin: Address): Promise<ArenaPools> {
  refuseCoinListing(api);
  return api.o.memo.memo<ArenaPools>(`sagitta:arena:pools:${coin.toLowerCase()}`, 10_000, 60_000, async () => {
    const d = api.deployment();
    const client = api.client();
    const s = await api.snapshot();
    const meta = await Promise.all(ERC20.map((f) => client.readContract({ address: coin, abi: ERC20, functionName: f.name }).catch(() => null)));
    const underlying = meta[1] !== null && meta[2] !== null ? { mint: cs(coin), name: String(meta[0] ?? meta[1]), symbol: String(meta[1]), image: null, decimals: Number(meta[2]) } : null;
    const found = new Map<string, boolean>();
    for (const fee of TIERS) {
      try {
        const [pool, designated] = (await client.readContract({ address: d.core.factory, abi: marketFactoryAbi, functionName: "canonicalPool", args: [coin, fee] })) as readonly [Address, boolean];
        if (pool.toLowerCase() !== ZERO) found.set(pool.toLowerCase(), designated || (found.get(pool.toLowerCase()) ?? false));
      } catch {
        // a tier the factory cannot answer for: no pool there
      }
    }
    const minCardinality = await readListingTerms(client, d).then((t) => t.minCardinality).catch(() => 2);
    const db = api.dbOrNull();
    const depthOf = (pool: Address): number | null => {
      const r = db ? v3Depth(db, pool, api.nowS()) : null;
      return r ? Number(r.costWei) / WEI : null;
    };
    const rows = await Promise.all(
      [...found.keys()].map(async (pool) => {
        const [fee, slot0] = await Promise.all([
          client.readContract({ address: pool as Address, abi: POOL, functionName: "fee" }),
          // slot0 for the observation cardinality only: no price is read from it
          client.readContract({ address: pool as Address, abi: POOL, functionName: "slot0" }),
        ]);
        const card = Number(slot0[3]);
        const on = s.markets.filter((m) => m.kind === 0 && m.source === pool);
        return {
          pool: cs(pool),
          venue: "uniswap-v3" as const,
          quote: "WETH",
          pool_id: null,
          fee: Number(fee),
          canonical: true,
          tvl_usd: null,
          volume24h_usd: null,
          observation_cardinality: card,
          oracle_ok: card >= 2,
          // the indexer's record of the pool (depth.ts), held once a market lists on it; never a live read
          manipulation_cost_hype: depthOf(pool as Address),
          markets: on.map((m) => marketPath(identityOf(m, undefined, true))),
          minCardinality,
        };
      }),
    );
    // version 2: the coin's Uniswap v4 pool, when V4MarketFactory.canonicalV4 names one (a graduated Pons V2 coin, or
    // a pool the timelock pinned), with the cost to move it from the markets already on it
    let v4Why: string | null = null;
    const v4Rows: ArenaPools["pools"] = [];
    if (d.v4) {
      try {
        const l = await readV4Listing(client, d, coin);
        const on = s.markets.filter((m) => m.kind === 2 && m.source === l.oracle.toLowerCase());
        const cost = on.map((m) => s.rows.get(m.address)).find((r) => r?.kind === "pool" && r.manipulation_cost_hype !== null);
        v4Rows.push({
          pool: cs(l.oracle),
          venue: "uniswap-v4",
          quote: quoteSymbol(l.quote),
          pool_id: l.poolId,
          fee: l.key.fee,
          canonical: true,
          tvl_usd: null,
          volume24h_usd: null,
          observation_cardinality: 0,
          oracle_ok: true,
          manipulation_cost_hype: cost?.kind === "pool" ? cost.manipulation_cost_hype : null,
          markets: on.map((m) => marketPath(identityOf(m, undefined, true))),
        });
      } catch (err) {
        v4Why = v4Refusal(err);
      }
    }
    const blocked = s.registry.blockedCoins.has(coin.toLowerCase());
    const none = rows.length === 0 && v4Rows.length === 0;
    const reason = blocked
      ? "the Registry blocks this coin (feed-priced, or held by a protocol contract)"
      : none
        ? `no canonical coin/WETH Uniswap V3 pool${v4Why ? `, and on Uniswap v4: ${v4Why}` : ""}`
        : null;
    return {
      mint: cs(coin),
      underlying,
      feed: null,
      listable: reason === null,
      reason,
      pools: [...rows.map(({ minCardinality: _, ...r }) => r), ...v4Rows],
      next: rows.length ? `create-market ${cs(coin)}` : v4Rows.length ? `create-market ${cs(coin)} on uniswap-v4 (it must land within 120 s)` : "the coin needs a coin/WETH V3 pool, or a v4 pool its Pons record or a timelock pin names",
    };
  });
}

/** A quote currency's symbol: ETH for native ETH, else the allowlisted quote's. */
function quoteSymbol(q: Address): string {
  if (q.toLowerCase() === ZERO) return "ETH";
  const hit = Object.entries(QUOTE_TOKENS).find(([, a]) => a.toLowerCase() === q.toLowerCase());
  return hit ? (hit[0] === "CBBTC" ? "cbBTC" : hit[0]) : "QUOTE";
}

/** Why a coin can't list on v4, in words: V4MarketFactory.canonicalV4's refusal, or the call's own failure. */
export function v4Refusal(err: unknown): string {
  const r = revertOf(err);
  switch (r?.name) {
    case "NotGraduated":
      return "the coin is still on its Pons launch curve; it lists once it graduates into its v4 pool";
    case "NoPool":
      return "no v4 pool for it: only a graduated Pons V2 coin, or a pool the timelock pins, lists";
    case "HookNotRegistered":
      return "its Pons hook has not registered that pool for this coin";
    case "BadPin":
      return "the pool pinned for it is not one a market can read";
    case "BadStack":
      return "its Pons record names a tick spacing its launch stack doesn't use";
    case "PonsProbeFailed":
      return "its Pons V2 record can't be read, and no native-ETH pool is pinned for it";
    case "QuoteNotListable":
      return "its pool's quote token is not on the quote list";
    case "NotCanonical":
      return "its route already reads a Uniswap V3 pool; a v4 listing needs the timelock to pin a v4 pool";
    case "CoinBlocked":
      return "the Registry blocks this coin";
    case "StockToken":
      return "a stock token: its markets read its Chainlink feed";
    case "WrappedCoin":
      return "it wraps an asset that can't list";
    case "BadCoin":
      return "not a coin that can list";
    case "VersionNotLive":
      return "version 2 takes no new listings";
    default:
      return r ? r.name : publicError(err);
  }
}

// ───────────── a v4 listing's seed ─────────────

/** What a seed may cost upstream: the listing reads, the newest second's block pair, both headers and eth_getProof. */
export const SEED_COST = 24;

/**
 * GET /api/arena?seed=<coin>: the proof of the coin's v4 pool price at the newest provable second, which
 * createV4Market posts before it lists (V4Reading.SEED_AGE takes it for 120 s). The pool is the factory's own answer
 * (canonicalV4); the proof is fetched and checked by the prover's code (sdk proof.ts: the block pair, both headers
 * keccak-checked, the account and slot0 walks), one fetch per pool and second shared by every caller (prove.ts).
 */
export async function seed(api: SagittaApi, coin: Address, slot?: ProofSlot): Promise<ArenaSeed> {
  refuseCoinListing(api);
  const d = api.deployment();
  if (!d.v4) throw new HttpError(400, "no Uniswap v4 listings on this chain");
  const client = api.client();
  if (!client.request) throw new HttpError(400, "the API cannot fetch proofs right now; try again");
  let l: V4Listing;
  try {
    l = await readV4Listing(client, d, coin);
  } catch (err) {
    throw new HttpError(400, `${cs(coin)} can't list on Uniswap v4: ${v4Refusal(err)}`);
  }
  const rpc = { call: <T>(method: string, params: readonly unknown[]) => client.request!({ method, params } as never) as Promise<T> };
  let pair: Awaited<ReturnType<typeof latestPair>>;
  try {
    pair = await latestPair(rpc);
  } catch (err) {
    throw new HttpError(400, `no provable second right now: ${publicError(err)}`);
  }
  const { tau, b, next } = pair;
  const proof = await sharedProof(l.oracle, tau, (signal) => proveSlot0(stoppable(rpc, signal), l.key, tau, b, next, undefined, api.o.deployment?.v4?.poolManager), slot);
  return {
    mint: cs(coin),
    venue: "uniswap-v4",
    pool_id: l.poolId,
    oracle: cs(l.oracle),
    quote: quoteSymbol(l.quote),
    designated: l.designated,
    root_proof: { tau: proof.tau, header_b: proof.headerB, header_next: proof.headerNext, account_proof: [...proof.accountProof] },
    slot0_proof: [...proof.slot0Proof],
    sqrt_price_x96: proof.sqrtPriceX96.toString(),
    send_by: proof.tau + PROOF_WINDOW,
  };
}

// ───────────── POST kinds ─────────────

type Req = z.output<typeof ArenaRequest>;

/** The most HYPE a request may name (10^9 HYPE, past any balance): a larger amount is a 400, not a 500. */
const MAX_WEI = 10n ** 27n;

/** A positive number's shortest decimal (what the caller wrote, for a JSON number) without an exponent. */
export function plainDecimal(x: number): string {
  const s = String(x);
  const m = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const digits = m[1]! + (m[2] ?? "");
  const point = m[1]!.length + Number(m[3]);
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * A request's `hype` in wei, exactly as written: its decimal string when it was sent as one, else the number's shortest
 * decimal (0.1 is 10^17 wei, not 0.1's binary value). Below one wei, not finite, or past MAX_WEI: a 400.
 */
export function ethWei(raw: unknown, parsed: number): bigint {
  if (!Number.isFinite(parsed) || parsed <= 0) throw new HttpError(400, "hype: not a positive amount");
  const text = typeof raw === "string" && /^\s*(?:\d+\.?\d*|\.\d+)\s*$/.test(raw) ? raw.trim() : plainDecimal(parsed);
  const digits = text.replace(/^\./, "0.").replace(/\.$/, "");
  if (digits.replace(".", "").length > 60) throw new HttpError(400, "hype: too large");
  const wei = parseEther(digits);
  if (wei <= 0n) throw new HttpError(400, "hype: below one wei");
  if (wei > MAX_WEI) throw new HttpError(400, "hype: too large");
  return wei;
}

async function buy(api: SagittaApi, r: Extract<Req, { kind: "buy" }>, rawEth: unknown): Promise<ArenaResponses["buy"]> {
  const s = await api.snapshot();
  const m = resolveMarket(s, r.market);
  const v = view(s, m);
  const side = r.side === "UP" ? 0 : 1;
  const value = ethWei(rawEth, r.hype);
  // V4 (C3): `hype` is the gross; the proof fee rides on top of it
  const proofFee = proofFeeOf(v.kind, v.status, v.proofFee);
  const sent = commitValue(value, proofFee, v.status === 2);
  const recipient = (r.recipient ?? r.payer) as Address;
  const balance = await api.client().getBalance({ address: r.payer as Address });
  if (balance < sent) throw new HttpError(400, `not enough HYPE: ${r.payer} holds ${Number(balance) / WEI}, the buy needs ${Number(sent) / WEI} plus gas`);
  const referrer = r.referrer && r.referrer.toLowerCase() !== ZERO ? (r.referrer as Address) : undefined;
  const t = built(() => build.commitMint(ctxFor(api, s), { market: v.address, side, value: sent, recipient, refundTo: r.payer as Address, ...(referrer ? { referrer } : {}) }));
  const q = quoteMint(v, side, value, { ...(referrer ? { referrer } : {}), ...(v.gate ? { open: v.gate.open } : {}) });
  const risk: string[] = [];
  if (v.gate && !v.gate.open) risk.push("mints are closed: the commit reverts (MintClosed)");
  if (v.gate && value < v.gate.minMint) risk.push(`below the minimum mint of ${Number(v.gate.minMint) / WEI} HYPE: the commit reverts (BelowMinimum)`);
  if (q.belowLive) risk.push("this mint would leave a dead side below its live supply: it refunds");
  if (q.rolls) risk.push("this fill rolls the side to a new epoch");
  if (v.kind === 2 && v.freezeDue) risk.push("a loss run reached 7 days: this ticket settles at the frozen NAV (its gross and proof fee come back)");
  const row = s.rows.get(m.address);
  return {
    tx: await send(api, t, s),
    summary: {
      kind: "buy",
      ticker: ticker(s, m),
      market: cs(m.address),
      side: r.side,
      symbol: (side === 0 ? row?.up.symbol : row?.down.symbol) ?? "",
      hype: r.hype,
      fee_hype: Number(feeOf(value)) / WEI,
      expect_tokens: Number(q.shares) / WEI,
      nav_hype: Number(v.navE36[side]) / 1e36,
      leverage: side === 0 ? (row?.up.leverage ?? null) : (row?.down.leverage ?? null),
      recipient: cs(recipient),
      referrer: referrer ? cs(referrer) : null,
      matures: maturesOf(m),
      risk: risk.length ? risk.join("; ") : null,
      proof_fee_hype: v.kind === 2 ? Number(proofFee) / WEI : null,
    },
  };
}

async function sell(api: SagittaApi, r: Extract<Req, { kind: "sell" }>): Promise<ArenaResponses["sell"]> {
  const s = await api.snapshot();
  const m = resolveMarket(s, r.market);
  const v = view(s, m);
  const side = r.side === "UP" ? 0 : 1;
  const pct = r.pct ?? 100;
  const a = await readAccount(api.client(), v.address, r.payer as Address, {}, api.o.deployment ?? undefined);
  const held = a.sides[side].shares;
  const shares = pct >= 100 ? held : (held * BigInt(Math.round(pct * 1e6))) / 100_000_000n;
  if (shares <= 0n) throw new HttpError(400, `nothing to sell: ${r.payer} holds no current-epoch ${SIDE[side]} on ${ticker(s, m)}`);
  const recipient = (r.recipient ?? r.payer) as Address;
  // V4 (C3): a redeem sends exactly the proof fee (0 once frozen)
  const proofFee = proofFeeOf(v.kind, v.status, v.proofFee);
  const t = built(() => build.commitRedeem(ctxFor(api, s), { market: v.address, side, shares, recipient, refundTo: r.payer as Address, ...(proofFee > 0n ? { proofFee } : {}) }));
  const q = quoteRedeem(v, side, shares);
  const row = s.rows.get(m.address);
  return {
    tx: await send(api, t, s),
    summary: {
      kind: "sell",
      ticker: ticker(s, m),
      market: cs(m.address),
      side: r.side,
      symbol: (side === 0 ? row?.up.symbol : row?.down.symbol) ?? "",
      units: Number(shares) / WEI,
      pct,
      via: "pot",
      expect_hype: Number(q.payout) / WEI,
      fee_hype: Number(q.fee) / WEI,
      recipient: cs(recipient),
      matures: maturesOf(m),
      proof_fee_hype: v.kind === 2 ? Number(proofFee) / WEI : null,
    },
  };
}

async function execute(api: SagittaApi, r: Extract<Req, { kind: "execute" }>): Promise<ArenaResponses["execute"]> {
  const s = await api.snapshot();
  const m = resolveMarket(s, r.market);
  const k = await keeper(api);
  const row = k.markets.find((x) => x.market.toLowerCase() === m.address);
  const beneficiary = (r.bounty_to ?? r.payer) as Address;
  const t = built(() => build.execute(ctxFor(api, s), { market: m.address, beneficiary, ...(r.max ? { maxTickets: BigInt(r.max) } : {}) }));
  return { tx: await send(api, t, s), summary: { kind: "execute", ticker: ticker(s, m), market: cs(m.address), matured: row?.execute.matured ?? 0, bounty_hype: row?.execute.bounty_hype ?? 0 } };
}

async function poke(api: SagittaApi, r: Extract<Req, { kind: "poke" }>): Promise<ArenaResponses["poke"]> {
  const s = await api.snapshot();
  const m = resolveMarket(s, r.market);
  const ctx = ctxFor(api, s);
  const t = built(() => (r.bounty_to ? build.execute(ctx, { market: m.address, beneficiary: r.bounty_to as Address, maxTickets: 16n }) : build.poke(ctx, { market: m.address })));
  return { tx: await send(api, t, s), summary: { kind: "poke", ticker: ticker(s, m), market: cs(m.address), pending: null } };
}

async function claim(api: SagittaApi, r: Extract<Req, { kind: "claim" }>): Promise<ArenaResponses["claim"]> {
  const s = await api.snapshot();
  const account = (r.account ?? r.payer) as Address;
  const owed = await readOwed(api.client(), s.markets.map((m) => m.address), account, {}, api.o.deployment ?? undefined);
  const [market, amount] = [...owed].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))[0] ?? [null, 0n];
  if (!market || amount <= 0n) throw new HttpError(400, `nothing owed to ${account}`);
  const ctx = ctxFor(api, s);
  // claim(to) pays the sender's own owed HYPE; anyone's claimFor(account) always pays the account itself
  const t = built(() => (account.toLowerCase() === r.payer.toLowerCase() ? build.claim(ctx, { market, to: account }) : build.claimFor(ctx, { market, account })));
  return { tx: await send(api, t, s), summary: { kind: "claim", account: cs(account), owed_hype: Number(amount) / WEI } };
}

async function retire(api: SagittaApi, r: Extract<Req, { kind: "retire" }>): Promise<ArenaResponses["retire"]> {
  const s = await api.snapshot();
  const m = resolveMarket(s, r.market);
  const w = (await readWork(api.client(), [m.address], {}, api.o.deployment ?? undefined)).values().next().value;
  if (!w?.retirable) throw new HttpError(400, `${ticker(s, m)} is not retirable: the timelock has not sunset it or its version, or it is no longer active`);
  const t = built(() => build.retire(ctxFor(api, s), { market: m.address }));
  return { tx: await send(api, t, s), summary: { kind: "retire", ticker: ticker(s, m), market: cs(m.address), freezes: "freezes at the first reading after this call; redemptions stay open" } };
}

async function createMarket(api: SagittaApi, r: Extract<Req, { kind: "create-market" }>, charge: (units: number) => void, slot?: ProofSlot): Promise<ArenaResponses["create-market"]> {
  refuseCoinListing(api);
  const d = api.deployment();
  const client = api.client();
  const s = await api.snapshot();
  let coin = r.mint as Address | undefined;
  let fee = 10_000;
  if (r.pool) {
    const [t0, t1, f] = await Promise.all(["token0", "token1", "fee"].map((fn) => client.readContract({ address: r.pool as Address, abi: POOL, functionName: fn as "fee" })));
    const w = d.weth.toLowerCase();
    coin = (String(t0).toLowerCase() === w ? t1 : t0) as unknown as Address;
    fee = Number(f);
  }
  if (!coin) throw new HttpError(400, "give mint or pool");
  const symbol = String(await client.readContract({ address: coin, abi: ERC20, functionName: "symbol" }).catch(() => "COIN"));
  const stem = symbol.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "COIN";
  const lister = r.payer as Address;
  // the venue: as asked; a pool given is V3; else V3 when the coin has a canonical coin/WETH pool, v4 otherwise
  let venue = r.venue ?? (r.pool ? "uniswap-v3" : undefined);
  if (!venue) {
    const v3 = await Promise.all(TIERS.map((t) => client.readContract({ address: d.core.factory, abi: marketFactoryAbi, functionName: "canonicalPool", args: [coin!, t] }).catch(() => null)));
    const hit = v3.findIndex((x) => x !== null && String((x as readonly [Address, boolean])[0]).toLowerCase() !== ZERO);
    venue = hit >= 0 || !d.v4 ? "uniswap-v3" : "uniswap-v4";
    if (hit >= 0) fee = TIERS[hit]!;
  }
  if (venue === "uniswap-v4") {
    // a v4 listing fetches its seed proof too: charged before any of it runs
    charge(SEED_COST);
    return createV4(api, s, coin, stem, lister, slot);
  }
  const terms = await readListingTerms(client, d);
  // the SDK's lister-bound salts for this listing key and its listing nonce (no vanity salts)
  const [upSalt, downSalt] = await build.readListingSalts(client, d, lister, coinKey(coin));
  const t = built(() => build.createPoolMarket(ctxFor(api, s), { coin, fee, upSalt, downSalt, lister, seedWei: terms.seedWei }));
  // the factory's own answer for the addresses: simulate the listing (it reverts unless the coin lists)
  let out: readonly [Address, Address, Address];
  try {
    const sim = await client.call({ account: lister, to: t.to, data: t.data, value: t.value });
    out = decodeFunctionResult({ abi: marketFactoryAbi, functionName: "createPoolMarket", data: (sim.data ?? "0x") as Hex }) as readonly [Address, Address, Address];
  } catch (err) {
    throw new HttpError(400, `the listing reverts: ${publicError(err)}`);
  }
  const [market, up, down] = out;
  const names = sideNames(stem);
  const pool = (await client.readContract({ address: d.core.factory, abi: marketFactoryAbi, functionName: "canonicalPool", args: [coin, fee] }))[0] as Address;
  const path = marketPath({ address: market, kind: "coin", symbol: stem, listedAt: api.nowS() });
  return {
    tx: await send(api, t, s),
    summary: {
      kind: "create-market",
      mint: cs(coin),
      symbol: stem,
      venue: "uniswap-v3",
      pool: cs(pool),
      pool_id: null,
      fee,
      send_by: null,
      market: cs(market),
      up_token: cs(up),
      down_token: cs(down),
      up_symbol: names.upSymbol,
      down_symbol: names.downSymbol,
      url: `${api.o.site ?? "https://sagitta.broker"}${path}`,
      next: `buy ${cs(market)} UP <hype>`,
    },
  };
}

/**
 * create-market on Uniswap v4: createV4Market through version 2's factory, with the seed proof GET ?seed= serves (the
 * newest provable second of the coin's canonical v4 pool) and side-token salts bound to the payer, simulated for the
 * factory's own addresses. It must land within 120 s of the proof's second.
 */
async function createV4(api: SagittaApi, s: Snapshot, coin: Address, stem: string, lister: Address, slot?: ProofSlot): Promise<ArenaResponses["create-market"]> {
  const d = api.deployment();
  const client = api.client();
  const sd = await seed(api, coin, slot);
  const terms = await readV4ListingTerms(client, d);
  if (!terms.live) throw new HttpError(400, "version 2 takes no new listings");
  const [upSalt, downSalt] = await build.readListingSalts(client, build.v4ListingDeployment(d), lister, coinKey(coin));
  const proof = { tau: sd.root_proof.tau, headerB: sd.root_proof.header_b as Hex, headerNext: sd.root_proof.header_next as Hex, accountProof: sd.root_proof.account_proof as Hex[], slot0Proof: sd.slot0_proof as Hex[] };
  const t = built(() => build.createV4Market(ctxFor(api, s), { coin, upSalt, downSalt, lister, seedWei: terms.seedWei, proof }));
  let out: readonly [Address, Address, Address];
  try {
    const sim = await client.call({ account: lister, to: t.to, data: t.data, value: t.value });
    out = decodeFunctionResult({ abi: v4MarketFactoryAbi, functionName: "createV4Market", data: (sim.data ?? "0x") as Hex }) as readonly [Address, Address, Address];
  } catch (err) {
    const r = revertOf(err);
    throw new HttpError(400, `the listing reverts: ${r ? v4Refusal(err) : publicError(err)}`);
  }
  const [market, up, down] = out;
  const names = sideNames(stem);
  const path = marketPath({ address: market, kind: "coin", symbol: stem, listedAt: api.nowS() });
  return {
    tx: await send(api, t, s),
    summary: {
      kind: "create-market",
      mint: cs(coin),
      symbol: stem,
      venue: "uniswap-v4",
      pool: cs(sd.oracle),
      pool_id: sd.pool_id,
      fee: (await readV4Listing(client, d, coin)).key.fee,
      send_by: sd.send_by,
      market: cs(market),
      up_token: cs(up),
      down_token: cs(down),
      up_symbol: names.upSymbol,
      down_symbol: names.downSymbol,
      url: `${api.o.site ?? "https://sagitta.broker"}${path}`,
      next: `land it before ${sd.send_by} (unix seconds), then buy ${cs(market)} UP <hype>`,
    },
  };
}

/** A POST kind's answer. `charge` takes the upstream calls a v4 listing's seed adds (the route charges them to the IP). */
export async function post(api: SagittaApi, body: unknown, charge: (units: number) => void = () => {}, slot?: ProofSlot): Promise<unknown> {
  const kind = (body as { kind?: unknown } | null)?.kind;
  if (typeof kind !== "string" || !(ARENA_KINDS as readonly string[]).includes(kind)) {
    throw new HttpError(400, `kind: unknown kind ${JSON.stringify(kind ?? null)}; one of ${ARENA_KINDS.join(", ")}`);
  }
  const p = ArenaRequest.safeParse(body);
  if (!p.success) {
    const i = p.error.issues[0];
    throw new HttpError(400, i ? `${i.path.join(".") || "body"}: ${i.message}` : "bad request");
  }
  const r = p.data;
  switch (r.kind) {
    case "buy":
      return buy(api, r, (body as { hype?: unknown }).hype);
    case "sell":
      return sell(api, r);
    case "execute":
      return execute(api, r);
    case "poke":
      return poke(api, r);
    case "claim":
      return claim(api, r);
    case "retire":
      return retire(api, r);
    case "prove": {
      // POST /api/prove's own implementation; the arena tags the summary with the kind
      const out = await proveTarget(api, r, slot);
      return { ...out, summary: { kind: "prove" as const, ...out.summary } };
    }
    case "create-market":
      return createMarket(api, r, charge, slot);
  }
}

// ───────────── routes ─────────────

/**
 * What each request may cost upstream, charged to the caller's IP before any of it runs: a book is a balance and an
 * owed-HYPE multicall; a coin's pools about a dozen reads (its v4 pool's three among them); a seed the v4 listing reads
 * and a proof (SEED_COST); a POST a balance or holding and the payee guard's multicalls, create-market about a dozen
 * reads and the listing's eth_call, and a v4 listing a seed besides (charged once it is known to be one).
 */
export const ARENA_COST = { who: 3, pools: 12, seed: SEED_COST, post: 4, "create-market": 12, prove: PROVE_COST } as const;

export function arenaRoutes(router: Router, api: SagittaApi): void {
  router.get(
    "/api/arena",
    async (_req, ctx) => {
      const q = parseQuery(ArenaQuery, ctx.url);
      const v = arenaView(q);
      const cache = routes.getArena.cache[v];
      if (v === "list") {
        const s = await api.snapshot();
        return json({ markets: s.markets.flatMap((m) => (s.rows.get(m.address) ? [s.rows.get(m.address)!] : [])) } satisfies ReturnType<(typeof ARENA_VIEWS)["list"]["parse"]>, { cache });
      }
      if (v === "pools") {
        api.charge(ctx.ip, ARENA_COST.pools);
        return json(await pools(api, q.pools as Address), { cache });
      }
      if (v === "seed") {
        api.charge(ctx.ip, ARENA_COST.seed);
        return json(await seed(api, q.seed as Address, { who: ipKey(ctx.ip), signal: _req.signal }), { cache });
      }
      if (v === "keeper") return json(await keeper(api), { cache });
      if (v === "who") {
        api.charge(ctx.ip, ARENA_COST.who);
        return json(await book(api, q.who as Address), { cache });
      }
      return json(await board(api), { cache });
    },
    { description: "Agent standings, a wallet's holdings, every market, a coin's pools, open upkeep (hidden)" },
  );
  router.post(
    "/api/arena",
    async (req, ctx) => {
      api.charge(ctx.ip, ARENA_COST.post);
      const text = await readText(req, 64 * 1024);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new HttpError(400, "the body is not JSON");
      }
      if ((body as { kind?: unknown } | null)?.kind === "create-market") api.charge(ctx.ip, ARENA_COST["create-market"] - ARENA_COST.post);
      // a proof: the block pair's binary search, both headers and eth_getProof
      if ((body as { kind?: unknown } | null)?.kind === "prove") api.charge(ctx.ip, ARENA_COST.prove - ARENA_COST.post);
      return json(await post(api, body, (units) => api.charge(ctx.ip, units), { who: ipKey(ctx.ip), signal: req.signal }), { cache: routes.postArena.cache });
    },
    { description: "Unsigned transactions: buy, sell, execute, poke, claim, retire, prove, create-market (hidden)" },
  );
}
