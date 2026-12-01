// V4 markets in the API (C3; design §8): each v4 market's proof status (the target its queue waits on, its deadlines
// and whether its reading is stored), the proofs due (grouped by pool and second) and the burn's grid readings for
// GET /api/proofs-due, the house token's burn panel, a pending ticket's forfeit if its reading is lost (GET
// /api/portfolio), and the quote tokens' USD prices for quote markets' reference ETH figure. Everything reads the
// indexer's tables (as indexed: a few seconds behind the chain) except the burn panel's vault balance and the Pons
// hook's pending fees, which are read live when the box can read the chain. Rule zero: no price here is a market's; the reference ETH figure is display only.

import type { BurnGrid, BurnPanel, ProofDue, ProofStatus } from "@sagitta/api-types";
import { burnVaultState, firstPendingTicket, newestProofDue, proofsDue, v4Pool, v4Readings, v4ReadingsAt, type SagittaMarket, type V4Pool } from "@sagitta/indexer";
import { CHAINLINK_FEEDS, houseStage, type HouseToken as HouseRecord } from "@sagitta/config";
import {
  burnGridSeconds,
  burnMoveCap,
  forfeitOf,
  nextBurnWindow,
  PROOF_WINDOW,
  previewSpend,
  proofDeadlines,
  redeemForfeit,
  retireTargetOf,
  targetOf,
  waitedOut,
} from "@sagitta/sdk";
import type { Database } from "bun:sqlite";
import { getAddress, type Address, type Hex } from "viem";
import type { MarketNow, QuoteOf } from "./rows";

const WEI = 1e18;
const cs = (a: string): Address => getAddress(a);

/** The house token as the deployment knows it ($SAGITTA): its coin, and its market once listed. */
export interface HouseToken {
  readonly token: Address;
  readonly market?: Address;
}

/**
 * The house token the API and the burn lane act on, from packages/config's sagitta.json: $SAGITTA on mainnet once the
 * switch-on wrote its record (its market listed, its price source and burner deployed; docs/runbooks/mainnet.md §12.2).
 * Null before that: on launch day (§12.0) the record holds the token alone, the coin may still be on its launch curve,
 * and nothing about its burn is live, so no market carries a burn panel and /api/proofs-due has no burn grid. Null on
 * the testnet, where $SAGITTA does not exist.
 */
export function houseOfRecord(network: "mainnet" | "testnet", record: HouseRecord): HouseToken | null {
  if (network !== "mainnet" || record.token === null || houseStage(record) !== "switched-on") return null;
  return { token: getAddress(record.token), ...(record.market ? { market: getAddress(record.market) } : {}) };
}

/** The house token's market: the one the record names, else the first v4 market on its coin. */
export function houseMarket(markets: readonly SagittaMarket[], house: HouseToken | null | undefined): SagittaMarket | null {
  if (!house) return null;
  if (house.market) return markets.find((m) => m.address === house.market!.toLowerCase()) ?? null;
  return markets.find((m) => m.kind === 2 && m.coin === house.token.toLowerCase()) ?? null;
}

/**
 * The target a v4 market waits on (IMarket.needsWork().barrier + 1): the first pending ticket that has not matured, or
 * the retire barrier (latched, or re-latched by a lost freeze reading) when it comes first in Sunset; null when nothing
 * waits or the market is Frozen.
 */
export function nextTarget(db: Database, m: SagittaMarket, now: MarketNow): number | null {
  if (now.status === 2) return null;
  // the queue's head read directly (never a page of it: a later second than the true barrier would make it Lost)
  const pending = firstPendingTicket(db, m.address, now.lastTime);
  if (now.status === 1 && (!pending || pending.commitTime >= now.retireTime)) {
    // the newest re-latch since the retire, however many targets the market has had
    const relatch = now.retireTime > 0 ? newestProofDue(db, m.address, "relatch", now.retireTime) : null;
    return retireTargetOf(now.retireTime, relatch ? relatch.tau - 1 : 0);
  }
  return pending ? targetOf(pending.commitTime) : null;
}

/** A v4 market's pool (indexed key) and proof status. */
export function proofStatus(db: Database, m: SagittaMarket, now: MarketNow): { pool: V4Pool | null; proof: ProofStatus } {
  const pool = v4Pool(db, m.source);
  const tau = nextTarget(db, m, now);
  const newest = v4Readings(db, m.source, { limit: 1 })[0]?.tau ?? null;
  if (tau === null) return { pool, proof: { next_target: null, fetch_by: null, post_by: null, posted: false, newest } };
  const d = proofDeadlines(tau);
  return { pool, proof: { next_target: tau, fetch_by: d.fetchBy, post_by: d.postBy, posted: v4ReadingsAt(db, m.source, [tau]).has(tau), newest } };
}

/**
 * What a pending v4 ticket gives to burn if its reading is lost: a mint's ceil(2%) of its gross plus its proof fee; a
 * redeem's slice of shares (the full ceil(2%), uncapped), carried into current units through the epoch pools for an
 * older epoch's ticket, at the current NAV on the market's own params, plus its fee. Null on other markets, when the
 * ticket settles Forced whatever happens to its reading (a Frozen market; one committed after a due loss-run freeze's
 * moment; one committed at or after a retiring market's barrier; one that has waited MAX_WAIT by `nowS`, whose lost
 * reading freezes the market Silent instead, as Market._advance does), and when a figure can't be worked out (params or
 * an epoch's pool unread). Wei.
 */
export function forfeitIfLost(
  m: SagittaMarket,
  now: MarketNow,
  t: { kind: 0 | 1; side: 0 | 1; amount: bigint; epoch: number; proofFee: bigint; commitTime: number },
  db: Database | null | undefined,
  nowS: number,
): bigint | null {
  if (m.kind !== 2) return null;
  // settles Forced, whole, whatever its reading: no forfeit
  if (now.status === 2) return null;
  if (now.freezeDue && t.commitTime > now.lastLossAt) return null;
  if (now.status === 1 && now.retireTime > 0 && t.commitTime >= now.retireTime) return null;
  if (waitedOut(t.commitTime, nowS)) return null;
  if (t.kind === 0) return forfeitOf(t.amount, t.proofFee);
  const p = m.params;
  if (!p) return null;
  const cur = now.epoch[t.side];
  let pools: { rest: bigint; claim: bigint }[] = [];
  if (t.epoch !== cur) {
    if (!db) return null;
    pools = db
      .query<{ rest: string; claim: string }, [string, number, number, number]>("SELECT rest, claim FROM epoch WHERE market = ? AND side = ? AND epoch >= ? AND epoch < ? ORDER BY epoch")
      .all(m.address, t.side, t.epoch, cur)
      .map((r) => ({ rest: BigInt(r.rest), claim: BigInt(r.claim) }));
    if (pools.length !== cur - t.epoch) return null;
  }
  try {
    return redeemForfeit({
      shares: t.amount,
      supply: now.supply[t.side],
      pot: now.pot[t.side],
      fee: t.proofFee,
      virtualShares: p.virtualShares,
      virtualAssets: p.virtualAssets,
      dust: p.dust,
      pools,
    }).ethToBurn;
  } catch {
    return null;
  }
}

/**
 * GET /api/proofs-due's proofs due: every v4 target from `since` on (default: the last ten minutes, so a recent miss shows
 * too), grouped by pool and second, oldest first.
 */
export function proofsDueView(
  db: Database,
  o: { readonly now: number; readonly markets: readonly SagittaMarket[]; readonly nows: ReadonlyMap<string, MarketNow>; readonly ticker: (m: SagittaMarket) => string; readonly since?: number },
): ProofDue[] {
  const by = new Map(o.markets.map((m) => [m.address, m]));
  const groups = new Map<string, ProofDue & { markets: ProofDue["markets"] }>();
  for (const d of proofsDue(db, { sinceTau: o.since ?? o.now - 5 * PROOF_WINDOW, limit: 5_000 })) {
    const m = by.get(d.market);
    if (!m) continue;
    const n = o.nows.get(m.address);
    // a ticket target already settled is not due any more
    if (d.kind === "ticket" && d.ticket !== null && n && d.ticket < n.head) continue;
    const key = `${d.oracle}:${d.tau}`;
    let g = groups.get(key);
    if (!g) {
      const dl = proofDeadlines(d.tau);
      g = { oracle: cs(d.oracle), pool_id: (v4Pool(db, d.oracle)?.poolId ?? null) as Hex | null, tau: d.tau, fetch_by: dl.fetchBy, post_by: dl.postBy, markets: [], posted: d.posted };
      groups.set(key, g);
    }
    const fee = n?.proofFee ?? m.proofFee ?? 0n;
    let row = g.markets.find((x) => x.market.toLowerCase() === m.address && x.kind === d.kind);
    if (!row) {
      row = { market: cs(m.address), ticker: o.ticker(m), kind: d.kind, tickets: 0, exposure_hype: 0, earns_hype: d.kind === "ticket" ? 0 : Number(fee) / WEI, freeze_due: n?.freezeDue ?? false };
      g.markets.push(row);
    }
    if (d.kind === "ticket") {
      row.tickets += 1;
      row.exposure_hype += Number(d.value) / WEI;
      row.earns_hype += Number(fee) / WEI;
    }
  }
  return [...groups.values()].filter((g) => g.markets.length > 0).sort((a, b) => a.tau - b.tau || a.oracle.localeCompare(b.oracle));
}

/** The four grid readings the next burn window needs on the house token's pool, each with whether it is proven. */
export function burnGridView(db: Database, house: SagittaMarket, nextWindow: number): BurnGrid {
  const taus = burnGridSeconds(BigInt(nextWindow)).map(Number);
  const stored = v4ReadingsAt(db, house.source, taus);
  const grid = taus.map((tau) => ({ tau, posted: stored.has(tau) }));
  return { oracle: cs(house.source), next_window: nextWindow, grid, ready: grid.every((g) => g.posted) };
}

/**
 * The live reads the burn panel takes when the box can read the chain: the vault's balance and what it owes posters
 * (totalOwed), and the hook's pending fees.
 */
export interface BurnLive {
  readonly vaultBalance?: bigint | null;
  readonly totalOwed?: bigint | null;
  /** BurnVault.totals(): deposited, spent and burned so far. */
  readonly totals?: { readonly deposited: bigint; readonly spent: bigint; readonly burned: bigint } | null;
  readonly pendingFees?: bigint | null;
  readonly pendingTax?: bigint | null;
}

/**
 * The house token's burn panel (design §6.4): from the indexed vault (its live balance, totalOwed and totals() when
 * read) and the move cap. The next spend is the vault's previewSpend: 5% of the free balance (balance − totalOwed), capped at maxSpend.
 */
export function burnPanel(db: Database, house: SagittaMarket, nowS: number, live: BurnLive = {}): BurnPanel {
  const v = burnVaultState(db);
  const balance = live.vaultBalance ?? v.balance;
  const owed = live.totalOwed ?? v.totalOwed;
  const cap = burnMoveCap(100);
  const unit = 10 ** (house.coinDecimals ?? 18);
  return {
    next_window: Number(nextBurnWindow(BigInt(nowS), BigInt(v.lastBurnAt))),
    vault_hype: Number(balance) / WEI,
    next_spend_hype: Number(previewSpend(balance, owed, v.maxSpend ?? 0n)) / WEI,
    burned_coin: Number(live.totals?.burned ?? v.burned) / unit,
    move_cap_pct: cap.movePct,
    expected_pay_pct: cap.payPct,
    pending_fees_coin: live.pendingFees === undefined || live.pendingFees === null ? null : Number(live.pendingFees) / unit,
    pending_tax_coin: live.pendingTax === undefined || live.pendingTax === null ? null : Number(live.pendingTax) / unit,
  };
}

/** The Pons hook's pending balances of a pool, per currency (V4Fork.t.sol reads them on the live hook). */
export const HOOK_FEES_ABI = [
  { type: "function", name: "pendingFees", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "pendingCreatorTax", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

/** The Chainlink feed that prices a quote token in USD on chain 4663 (its key is the quote's symbol), or null. */
export function quoteFeed(q: QuoteOf): { proxy: Address; decimals: number } | null {
  if (!q.token) return null;
  const f = CHAINLINK_FEEDS.find((x) => x.key === q.symbol);
  return f ? { proxy: f.proxy as Address, decimals: f.decimals } : null;
}
