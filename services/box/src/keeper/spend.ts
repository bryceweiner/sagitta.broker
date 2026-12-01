// The prover's spend guard (owner, 2026-11-08: "0.5 gwei ceiling with an hourly cap so there's zero incentive to attack
// the system in this manner"). New code.
//
// Posts are priced at most PROVER_MAX_FEE_GWEI (0.5 gwei by default, gas.ts). A solitary post (postWithRoot, 444,883 gas
// as a transaction, contracts/snapshots/V4.json) then costs at most about 2.2e14 wei against the 1.6e14 wei proof fee a
// ticket pays its poster: it pays for itself up to about 0.36 gwei. On top, the prover's NET spend over a rolling 60
// minutes is capped: the gas its posts and no-ops paid (each receipt's gasUsed × effectiveGasPrice) less the proof fees
// credited to the keeper (Market.ProofFeesPaid with the keeper as poster, read by the prover-fees chore). While the net is
// at or above PROVER_NET_SPEND_CAP_ETH (0.02 by default), the prover pages once; its own posts still go out (owner,
// 2026-11-10, "tickets always post": a price that tickets, a due freeze or a retiring market wait on is never held, so
// nobody can count on one going unproven) and stay counted, while the burn lane's grid seconds go out only when their
// fees cover their cost; ops are told once the rolling net drops under the cap.
//
// Burn-grid posts (owner, 2026-11-08: "the burn vault pays for its own grid readings") earn the BurnVault's grid fee
// once a burn uses the reading: BurnVault.GridFeeCredited with the keeper as poster, read by the same chore and counted
// as income at credit time ("gridfee" rows), whenever the keeper claims it. So grid posts are under the net cap like any
// post (their gas in the net, their credits against it), and they keep a small budget of their own, net of their credits
// (BURN_GRID_SPEND_CAP_ETH, 0.002 by default): past it the burn lane warns once (no ticket depends on a grid reading)
// and stops posting grid seconds until the window drops under it (the burns wait). The burn lane's own sends, its
// buyAndBurn and its grid-fee claims, count as grid gas too.
//
// The send lane's unpaid executes for a big Chainlink ticket (keeper/work.ts, the Feed waiver) have a budget of their
// own over a rolling 24 hours ("waiver" rows, KEEPER_WAIVER_BUDGET_ETH): the gas their receipts paid, plus the sends
// still waiting for a receipt. They are kept out of the prover's net and the grid's budget. Rows live in the box's
// prover_spend table; rows older than 2 h are pruned, waiver rows after 25 h.

import type { Database } from "bun:sqlite";
import { burnVaultAbi, marketAbi } from "@sagitta/sdk";
import { formatEther, toEventSelector, type Address, type Hex } from "viem";
import { eth } from "../alerts/format";
import type { RpcLog } from "../rpc/logs";
import { quantity } from "../util";
import type { Chore, ChoreContext } from "./loop";

export const SPEND_WINDOW_MS = 60 * 60_000;
/** The Feed waiver's budget window (KEEPER_WAIVER_BUDGET_ETH is a rolling day's). */
export const WAIVER_WINDOW_MS = 24 * 60 * 60_000;
/**
 * Gas: post, noop, grid (grid posts, buyAndBurn and the vault claim), waiver (the send lane's unpaid Feed executes, outside
 * the net). Income: fee (Market.ProofFeesPaid), gridfee (BurnVault.GridFeeCredited).
 */
export type SpendKind = "post" | "noop" | "grid" | "waiver" | "fee" | "gridfee";

const topic = (abi: readonly unknown[], name: string) => toEventSelector((abi as { type: string; name: string }[]).find((x) => x.type === "event" && x.name === name) as never);
export const PROOF_FEES_PAID_TOPIC = topic(marketAbi, "ProofFeesPaid");
/** BurnVault.GridFeeCredited(uint256 indexed tau, address indexed poster, uint256 amount): the poster at topic 2, as in ProofFeesPaid. */
export const GRID_FEE_CREDITED_TOPIC = topic(burnVaultAbi, "GridFeeCredited");
/** BurnVault.Claimed(address indexed account, address indexed to, uint256 amount): Market.Claimed's signature too, so read from the vault only. */
export const VAULT_CLAIMED_TOPIC = topic(burnVaultAbi, "Claimed");

/** Records spend once per ref (a transaction hash, or a fee log's `${tx}:${logIndex}`): a second record of it is ignored. */
export function recordSpend(db: Database, kind: SpendKind, wei: bigint, at: number, ref: string | null = null, provisional = false): void {
  if (wei <= 0n) return;
  db.query("INSERT OR IGNORE INTO prover_spend (at, kind, wei, ref, provisional) VALUES (?, ?, ?, ?, ?)").run(at, kind, wei.toString(), ref, provisional ? 1 : 0);
}

/** Corrects a provisional row (a post counted at its gas limit × fee cap) to its receipt's cost. */
export function settleSpend(db: Database, ref: string, wei: bigint): void {
  db.query("UPDATE prover_spend SET wei = ?, provisional = 0 WHERE ref = ? AND provisional = 1").run(wei.toString(), ref);
}

/** The provisional rows still waiting for a receipt (at most `limit`, newest first). */
export function provisionalRefs(db: Database, since: number, limit = 50): string[] {
  return db.query<{ ref: string }, [number, number]>("SELECT ref FROM prover_spend WHERE provisional = 1 AND ref IS NOT NULL AND at > ? ORDER BY at DESC LIMIT ?").all(since, limit).map((r) => r.ref);
}

/**
 * The rolling window's spend. gas: every prove and burn send's (posts, no-ops, grid posts, burns and vault claims);
 * fees: every credit (proof fees and grid fees); net = gas − fees, what the net cap holds. grid: the burn lane's gas;
 * gridFees: the grid fees credited; gridNet = grid − gridFees, what the grid's own budget holds. waiver: the send lane's
 * unpaid Feed executes, in neither.
 */
export function spendWindow(db: Database, now: number, windowMs = SPEND_WINDOW_MS): { gas: bigint; fees: bigint; net: bigint; grid: bigint; gridFees: bigint; gridNet: bigint; waiver: bigint } {
  const rows = db.query<{ kind: SpendKind; wei: string }, [number]>("SELECT kind, wei FROM prover_spend WHERE at > ?").all(now - windowMs);
  let gas = 0n;
  let fees = 0n;
  let grid = 0n;
  let gridFees = 0n;
  let waiver = 0n;
  for (const r of rows) {
    const w = BigInt(r.wei);
    if (r.kind === "fee") fees += w;
    else if (r.kind === "gridfee") {
      fees += w;
      gridFees += w;
    } else if (r.kind === "waiver") waiver += w;
    else {
      gas += w;
      if (r.kind === "grid") grid += w;
    }
  }
  return { gas, fees, net: gas - fees, grid, gridFees, gridNet: grid - gridFees, waiver };
}

/** Prunes the rows no window reads any more: 2 h old, and waiver rows once 25 h old. */
export function pruneSpend(db: Database, now: number): void {
  db.query("DELETE FROM prover_spend WHERE at < ? AND kind <> 'waiver'").run(now - 2 * SPEND_WINDOW_MS);
  db.query("DELETE FROM prover_spend WHERE at < ? AND kind = 'waiver'").run(now - WAIVER_WINDOW_MS - SPEND_WINDOW_MS);
}

/**
 * A budget over a rolling window that alerts once when it is reached (the net cap pages) and once when it is back under:
 * the prover's net (an hour), the grid's (an hour), or the Feed waiver's (a day, its sends still waiting for a receipt
 * included).
 */
export class SpendCap {
  #capped = false;
  /**
   * The cost of sends still waiting for their receipt's count, held against the cap: lifted sends' worst cost
   * (keeper/lift.ts) for the net, waived executes' estimate for the waiver.
   */
  #reserved = 0n;
  constructor(
    readonly what: "net" | "grid" | "waiver",
    readonly capWei: bigint,
    readonly windowMs = what === "waiver" ? WAIVER_WINDOW_MS : SPEND_WINDOW_MS,
  ) {}

  /**
   * Whether the budget is reached now; pages (or warns) on the way in, tells on the way out. The waiver's holds what its
   * receipts paid plus its sends still waiting for one, and prunes its rows a window old (the prover-fees chore may not
   * run on this box).
   */
  check(ctx: Pick<ChoreContext, "db" | "now" | "alerts">): boolean {
    if (this.what === "waiver") ctx.db.query("DELETE FROM prover_spend WHERE at < ? AND kind = 'waiver'").run(ctx.now() - this.windowMs - SPEND_WINDOW_MS);
    const w = spendWindow(ctx.db, ctx.now(), this.windowMs);
    const used = this.what === "net" ? w.net : this.what === "grid" ? w.gridNet : w.waiver + this.#reserved;
    const over = used >= this.capWei;
    if (over && !this.#capped && this.what === "waiver") {
      ctx.alerts.warn({
        headline: `the keeper's unpaid Chainlink executes hit their daily budget (${eth(this.capWei)})`,
        what: `In the last 24 hours it spent ${eth(used)} of gas on executes whose bounties did not cover it, sent so that a big Chainlink ticket (KEEPER_FEED_MIN_TICKET_ETH or more) would not wait (KEEPER_WAIVER_BUDGET_ETH).`,
        users: "Until the day's spend drops, such a ticket fills once its bounty covers the gas, a bigger ticket shares the call, or its owner executes it. Its fill price is fixed by its own reading either way.",
        todo: "No action needed unless it repeats. If the spend is genuine (busy Chainlink markets at a high gas price), raise KEEPER_WAIVER_BUDGET_ETH.",
      });
    } else if (over && !this.#capped) {
      if (this.what === "net") {
        ctx.alerts.error({
          headline: `the prover's gas spend hit its hourly cap (${eth(this.capWei)})`,
          what: `In the last hour its posts, no-ops and grid posts cost ${eth(w.gas)} in gas, less ${eth(w.fees)} of proof and grid fees earned: ${eth(w.net)} net (PROVER_NET_SPEND_CAP_ETH).`,
          users: "Every price tickets wait on is still posted. Until the hour's net drops, burn grid readings go out only when their fees cover their gas.",
          todo: "Check whether someone is spamming tiny tickets, and watch the keeper's balance. Raise the cap only if the spend is genuine.",
        });
      } else {
        ctx.alerts.warn({
          headline: `the burn's grid posts hit their hourly budget (${eth(this.capWei)})`,
          what: `In the last hour the grid posts cost ${eth(w.grid)} in gas, less ${eth(w.gridFees)} of grid fees earned: ${eth(w.gridNet)} net (BURN_GRID_SPEND_CAP_ETH).`,
          users: "No ticket is affected: burns pause until the hour's net drops, then resume by themselves.",
          todo: "No action needed unless it repeats.",
        });
      }
    } else if (!over && this.#capped) {
      if (this.what === "net") ctx.alerts.resolved({ headline: `the prover's gas spend is back under its cap (${eth(w.net)} net in the last hour)`, users: "Burn grid readings are posted as usual again." });
      else if (this.what === "grid") ctx.alerts.resolved({ headline: "the burn's grid posts are back under their budget", users: "Burns resume." });
      else ctx.alerts.resolved({ headline: `the keeper's unpaid Chainlink executes are back under their daily budget (${eth(used)} in the last 24 hours)`, users: "Big Chainlink tickets are filled promptly again." });
    }
    this.#capped = over;
    return over;
  }

  get capped(): boolean {
    return this.#capped;
  }

  /** Holds a send's cost (a lifted send's gas limit × lifted fee; a waived execute's estimate) against the cap until its receipt is counted. */
  reserve(wei: bigint): void {
    this.#reserved += wei;
  }

  release(wei: bigint): void {
    this.#reserved = this.#reserved > wei ? this.#reserved - wei : 0n;
  }

  get reservedWei(): bigint {
    return this.#reserved;
  }
}

/** The keeper's grid fees as prover-fees has read them (kv "burn.gridfees"): credited and claimed, wei, all time. */
export interface GridFeeTotals {
  readonly credited: string;
  readonly claimed: string;
  readonly credits: number;
  readonly claims: number;
}

/**
 * prover-fees, every minute: the income credited to the keeper since its cursor (kv "prover.fees.cursor"; from the
 * head on the first run), recorded as spend rows at credit time: the proof fees of the v4 markets (ProofFeesPaid with
 * the keeper as poster, "fee") and, with `burnVault`, the grid fees the BurnVault credited it (GridFeeCredited with the
 * keeper as poster, "gridfee"). The vault's Claimed by the keeper is read too: not income (that was the credit), but
 * kept with the credits in kv "burn.gridfees". And the window's old rows pruned.
 */
export function proverFeesChore(o: { keeper: Address; markets: (ctx: ChoreContext) => readonly Address[]; burnVault?: Address | null }): Chore {
  return {
    name: "prover-fees",
    everyMs: 60_000,
    timeoutMs: 60_000,
    async run(ctx) {
      pruneSpend(ctx.db, ctx.now());
      // posts counted at their gas limit while their receipt was late: corrected once it shows
      let settled = 0;
      for (const ref of provisionalRefs(ctx.db, ctx.now() - SPEND_WINDOW_MS)) {
        const r = await ctx.rpc.call<{ gasUsed?: string; effectiveGasPrice?: string } | null>("eth_getTransactionReceipt", [ref], { signal: ctx.signal }).catch(() => null);
        if (r?.gasUsed && r.effectiveGasPrice) {
          settleSpend(ctx.db, ref, BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice));
          settled++;
        }
      }
      // the head and the logs from one upstream, and the cursor moved only to a block it serves: a lagging node answers
      // eth_getLogs past its own head with the logs it has and no error
      const h = await ctx.rpc.callWithMeta("eth_blockNumber", [], { signal: ctx.signal });
      const head = quantity(h.result);
      if (head === null) throw new Error("eth_blockNumber returned no block number");
      const pinned = { signal: ctx.signal, only: h.via };
      const safe = head - 20;
      const saved = ctx.kv.getJson<{ cursor: number }>("prover.fees.cursor");
      const markets = o.markets(ctx);
      const vault = o.burnVault ?? null;
      const sources = vault ? [...markets, vault] : [...markets];
      if (!saved || sources.length === 0) {
        void settled;
        ctx.kv.setJson("prover.fees.cursor", { cursor: safe });
        return { note: sources.length ? `from block ${safe}` : "no v4 markets and no burn vault" };
      }
      const to = Math.min(safe, saved.cursor + 20_000);
      if (to <= saved.cursor) return { note: `up to date at ${saved.cursor}` };
      if ((await ctx.rpc.call<unknown>("eth_getBlockByNumber", [`0x${to.toString(16)}`, false], pinned)) === null) return { note: `${h.via} does not serve block ${to} yet: the cursor waits at ${saved.cursor}` };
      const keeperTopic = `0x${o.keeper.slice(2).toLowerCase().padStart(64, "0")}` as Hex;
      const range = { fromBlock: saved.cursor + 1, toBlock: to };
      // ProofFeesPaid and GridFeeCredited both carry the poster at topic 2: one read; a market never emits the one,
      // the vault never the other
      const topics0 = vault ? [PROOF_FEES_PAID_TOPIC, GRID_FEE_CREDITED_TOPIC] : PROOF_FEES_PAID_TOPIC;
      const logs = await ctx.bulkRpc.getLogs({ ...range, address: sources, topics: [topics0, null, keeperTopic] }, pinned);
      const claims: RpcLog[] = vault ? await ctx.bulkRpc.getLogs({ ...range, address: vault, topics: [VAULT_CLAIMED_TOPIC, keeperTopic] }, pinned) : [];
      let fees = 0n;
      let gridFees = 0n;
      let credits = 0;
      let proofs = 0;
      for (const l of logs) {
        if (l.removed) continue;
        const ref = `${l.transactionHash}:${quantity(l.logIndex) ?? 0}`;
        if (vault && l.topics[0] === GRID_FEE_CREDITED_TOPIC && l.address.toLowerCase() === vault.toLowerCase()) {
          if (l.data.length < 66) continue;
          const amount = BigInt(l.data.slice(0, 66));
          gridFees += amount;
          credits++;
          recordSpend(ctx.db, "gridfee", amount, ctx.now(), ref);
          continue;
        }
        if (l.topics[0] !== PROOF_FEES_PAID_TOPIC || l.data.length < 130) continue;
        const amount = BigInt(`0x${l.data.slice(66, 130)}`);
        fees += amount;
        proofs++;
        recordSpend(ctx.db, "fee", amount, ctx.now(), ref);
      }
      let claimed = 0n;
      for (const l of claims) if (!l.removed && l.data.length >= 66) claimed += BigInt(l.data.slice(0, 66));
      if (vault && (credits || claims.length)) {
        const t = ctx.kv.getJson<GridFeeTotals>("burn.gridfees") ?? { credited: "0", claimed: "0", credits: 0, claims: 0 };
        ctx.kv.setJson("burn.gridfees", { credited: (BigInt(t.credited) + gridFees).toString(), claimed: (BigInt(t.claimed) + claimed).toString(), credits: t.credits + credits, claims: t.claims + claims.length } satisfies GridFeeTotals);
      }
      ctx.kv.setJson("prover.fees.cursor", { cursor: to });
      const w = spendWindow(ctx.db, ctx.now());
      const grid = vault ? `, ${credits} grid fee credit(s) ${formatEther(gridFees)} HYPE${claims.length ? `, ${claims.length} claim(s) ${formatEther(claimed)} HYPE` : ""}` : "";
      return {
        note: `${proofs} fee credit(s), ${formatEther(fees)} HYPE${grid}${settled ? `, ${settled} late receipt(s) settled` : ""}; last hour: gas ${formatEther(w.gas)}, fees ${formatEther(w.fees)}, net ${formatEther(w.net)}, grid ${formatEther(w.grid)} less ${formatEther(w.gridFees)}`,
        ...(to < safe ? { nextInMs: 5_000 } : {}),
      };
    },
  };
}
