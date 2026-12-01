// GET /api/portfolio?wallet=: one wallet's whole book in one call (api-types portfolio.ts). New here (owner,
// 2026-11-09: "a portfolio is a list of tokens in a wallet… we already have the prices, so building the portfolio is
// one call"). The indexer folds every side-token Transfer into its positions, so the holdings are its open positions,
// every market and side and older epochs included, each valued at the board's NAV with the wallets board's own
// positionValue; the pending tickets are its ticket table's (a v4 one with what it forfeits if its reading is lost);
// the referrer is the first one the wallet bound. Two reads go to the chain, on the box's own node: the wallet's ETH,
// and each market's owed(wallet) in one multicall, since the indexer folds owed ETH per market only in total. Both are
// charged to the caller's IP on the chain-read budget, and the whole answer is memoized a few seconds per wallet.

import { PortfolioQuery, routes, type PortfolioOwed, type PortfolioPosition, type PortfolioResponse, type PortfolioTicket } from "@sagitta/api-types";
import { eachPosition, foldedAt, sagittaTickets, type SagittaPosition } from "@sagitta/indexer";
import { marketAbi, quoteConvert, read, readAll } from "@sagitta/sdk";
import { getAddress, type Address } from "viem";
import { json } from "../api/http";
import type { Router } from "../api/router";
import type { SagittaApi } from "./context";
import { hypeUsdOrNull, parseQuery, positionValue, type Pools } from "./reads";
import { WEI } from "./rows";
import { forfeitIfLost } from "./v4";

const cs = (a: string): Address => getAddress(a);
const SIDE = ["UP", "DOWN"] as const;
/** A cash-out pays the NAV less the 4% fee. */
const AFTER_FEE = (wei: bigint) => (wei * 96n) / 100n;

/** What a portfolio may cost upstream, charged to the caller's IP: the wallet's balance and one owed() multicall. */
export const PORTFOLIO_COST = 3;

/** The wallet's live reads: its ETH and every market's owed(wallet), or nulls when the box cannot read the chain. */
async function live(api: SagittaApi, wallet: Address, markets: readonly Address[]): Promise<{ eth: bigint | null; owed: bigint[] | null }> {
  const client = api.o.client;
  if (!client) return { eth: null, owed: null };
  const owedReads = markets.length && api.o.deployment ? (readAll(client, markets.map((m) => read(m, marketAbi, "owed", [wallet])), {}, api.o.deployment) as Promise<bigint[]>).catch(() => null) : Promise.resolve([] as bigint[]);
  const [eth, owed] = await Promise.all([client.getBalance({ address: wallet }).catch(() => null), owedReads]);
  return { eth, owed };
}

export function portfolio(api: SagittaApi, wallet: Address): Promise<PortfolioResponse> {
  return api.o.memo.memo<PortfolioResponse>(`sagitta:portfolio:${wallet.toLowerCase()}`, 5_000, 30_000, async () => {
    const s = await api.snapshot();
    const db = api.dbOrNull();
    const by = new Map(s.markets.map((m) => [m.address, m]));
    const ticker = (m: Address) => s.rows.get(m)?.ticker ?? by.get(m)?.symbol ?? "";
    const pools: Pools = new Map();
    /** A side's closed-epoch pools, oldest first, read once (positionValue reads the same map). */
    const epochPools = (market: string, side: 0 | 1) => {
      const key = `${market}:${side}`;
      let list = pools.get(key);
      if (!list) {
        list = db
          ? db
              .query<{ rest: string; claim: string }, [string, number]>("SELECT rest, claim FROM epoch WHERE market = ? AND side = ? ORDER BY epoch")
              .all(market, side)
              .map((x) => ({ rest: BigInt(x.rest), claim: BigInt(x.claim) }))
          : [];
        pools.set(key, list);
      }
      return list;
    };
    const tokenOf = (market: string, side: 0 | 1, epoch: number): Address | null => {
      const r = db?.query<{ token: string }, [string, number, number]>("SELECT token FROM side_token WHERE market = ? AND side = ? AND epoch = ?").get(market, side, epoch);
      return r ? cs(r.token) : null;
    };
    const positions: PortfolioPosition[] = [];
    let positionsWei = 0n;
    for (const p of db ? eachPosition(db, { account: wallet, open: true }) : []) {
      const pos = p as SagittaPosition;
      const m = by.get(pos.base as Address);
      const n = m ? s.now.get(m.address) : undefined;
      if (!m || !n || pos.shares <= 0n) continue;
      const current = pos.epoch >= n.epoch[pos.side];
      let converted = pos.shares;
      if (!current) {
        try {
          converted = quoteConvert(epochPools(pos.base, pos.side), pos.epoch, pos.shares);
        } catch {
          converted = 0n;
        }
      }
      // the wallets board's own valuation, on the same epoch pools
      const value = positionValue(api, s, pos, pools);
      const worth = AFTER_FEE(value);
      positionsWei += worth;
      const row = s.rows.get(m.address);
      positions.push({
        market: cs(m.address),
        ticker: ticker(m.address),
        category: row?.category ?? "other",
        side: SIDE[pos.side],
        symbol: (pos.side === 0 ? row?.up.symbol : row?.down.symbol) ?? m.symbols[pos.side] ?? "",
        epoch: pos.epoch,
        current,
        token: tokenOf(m.address, pos.side, pos.epoch) ?? cs(n.token[pos.side]),
        shares: pos.shares.toString(),
        converted: converted.toString(),
        value_hype: Number(value) / WEI,
        worth_hype: Number(worth) / WEI,
        cost_hype: Number(pos.cost) / WEI,
      });
    }
    const pending: PortfolioTicket[] = [];
    let pendingWei = 0n;
    for (const t of db ? sagittaTickets(db, { wallet, status: "pending", limit: 200 }) : []) {
      const m = by.get(t.market);
      const n = m ? s.now.get(m.address) : undefined;
      if (!m || !n) continue;
      if (t.kind === 0) pendingWei += t.amount;
      else if (n.navE36) pendingWei += (t.amount * n.navE36[t.side]) / 10n ** 36n;
      const f = forfeitIfLost(m, n, t, db, api.nowS());
      pending.push({
        id: t.id.toString(),
        market: cs(m.address),
        ticker: ticker(m.address),
        kind: t.kind === 0 ? "mint" : "redeem",
        side: SIDE[t.side],
        epoch: t.epoch,
        amount: t.amount.toString(),
        recipient: cs(t.recipient),
        refund_to: cs(t.refundTo),
        committed_at: t.commitTime,
        matured: n.status === 2 || t.commitTime < n.lastTime,
        sig: t.commitTx,
        forfeit_hype_if_lost: f === null ? null : Number(f) / WEI,
      });
    }
    const markets = s.markets.map((m) => m.address);
    const got = await live(api, wallet, markets);
    const owed: PortfolioOwed[] | null = got.owed
      ? markets.flatMap((m, i) => {
          const wei = got.owed![i] ?? 0n;
          return wei > 0n ? [{ market: cs(m), ticker: ticker(m), wei: wei.toString(), hype: Number(wei) / WEI }] : [];
        })
      : null;
    const owedWei = (got.owed ?? []).reduce((t, v) => t + v, 0n);
    const referrer = db?.query<{ referrer: string }, [string]>("SELECT referrer FROM referral WHERE recipient = ? ORDER BY block_number, log_index LIMIT 1").get(wallet.toLowerCase())?.referrer ?? null;
    const folded = db ? foldedAt(db) : { block: null, ts: null };
    const hype = got.eth === null ? null : Number(got.eth) / WEI;
    const equity = (hype ?? 0) + Number(positionsWei + pendingWei + owedWei) / WEI;
    const rate = await hypeUsdOrNull(api);
    return {
      wallet: cs(wallet),
      at: folded.ts ?? api.nowS(),
      block: folded.block,
      hype,
      owed,
      referrer: referrer ? cs(referrer) : null,
      positions,
      pending,
      totals: {
        positions_hype: Number(positionsWei) / WEI,
        pending_hype: Number(pendingWei) / WEI,
        owed_hype: Number(owedWei) / WEI,
        equity_hype: equity,
        equity_usd: rate === null ? null : equity * rate,
      },
    };
  });
}

export function portfolioRoutes(router: Router, api: SagittaApi): void {
  router.get(
    "/api/portfolio",
    async (_req, ctx) => {
      const q = parseQuery(PortfolioQuery, ctx.url);
      api.charge(ctx.ip, PORTFOLIO_COST);
      return json(await portfolio(api, q.wallet as Address), { cache: routes.getPortfolio.cache });
    },
    { description: "One wallet's whole book: holdings at the board's NAV, pending tickets, its HYPE and owed HYPE" },
  );
}
