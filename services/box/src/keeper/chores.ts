// Ops chores that need no Sagitta contract: they watch the chain and the keeper's own account. The market chores are
// in work.ts; the pool touch and reclaim are still to come.

import { formatEther } from "viem";
import { eth } from "../alerts/format";
import { quantity } from "../util";
import { readFeeCap } from "./gas";
import type { Address, Chore } from "./loop";

/** Records the chain head and this round's fee cap in kv ("chain.head") for senders and /health. */
export function chainHeadChore(): Chore {
  return {
    name: "chain-head",
    timeoutMs: 15_000,
    async run(ctx) {
      const head = quantity(await ctx.rpc.call("eth_blockNumber", [], { signal: ctx.signal }));
      if (head === null) throw new Error("eth_blockNumber returned no block number");
      const { cap, minimum, baseFee } = await readFeeCap(ctx.rpc, ctx.signal);
      ctx.kv.setJson("chain.head", { block: head, at: ctx.now(), min_gas_price_wei: minimum, base_fee_wei: baseFee, fee_cap_wei: cap });
      return { note: `head ${head}, base fee ${baseFee} wei, fee cap ${cap} wei` };
    },
  };
}

const BALANCE_ALERT_EVERY_MS = 6 * 60 * 60_000;

/**
 * Alerts ops (at most every 6 h, across restarts) while the keeper holds less than `minWei`. `o.name` and `o.who` name a
 * second one (the other box's keeper: both keys need funding).
 */
export function keeperBalanceChore(address: Address, minWei: bigint, o: { name?: string; who?: string } = {}): Chore {
  const name = o.name ?? "keeper-balance";
  return {
    name,
    everyMs: 10 * 60_000,
    timeoutMs: 15_000,
    async run(ctx) {
      const raw = await ctx.rpc.call<string>("eth_getBalance", [address, "latest"], { signal: ctx.signal });
      const wei = BigInt(raw);
      ctx.kv.setJson(name === "keeper-balance" ? "keeper.balance" : `${name}.balance`, { wei, at: ctx.now() });
      const who = o.who ?? "this box's keeper";
      if (wei < minWei) {
        const last = Number(ctx.kv.get(`alert.${name}.at`) ?? 0);
        if (ctx.now() - last >= BALANCE_ALERT_EVERY_MS) {
          ctx.kv.set(`alert.${name}.at`, String(ctx.now()));
          ctx.kv.set(`alert.${name}.low`, "1");
          ctx.alerts.warn({
            headline: `${who} is low on HYPE: ${eth(wei)} left`,
            what: `Its balance is below the ${eth(minWei)} warning line. It pays the gas for every post, fill and refund it sends.`,
            users: "Nothing yet. If it runs dry, prices go unproven and tickets wait to fill.",
            todo: `Top it up (the funding table in docs/owner-checklist.md gives each keeper its float): ${address}`,
            links: [ctx.alerts.names.explorer.address(address) ? `address ${ctx.alerts.names.explorer.address(address)}` : null],
          });
        }
      } else if (ctx.kv.get(`alert.${name}.low`) === "1") {
        // told it was low: say once that it is topped up
        ctx.kv.set(`alert.${name}.low`, "0");
        ctx.alerts.resolved({ headline: `${who} is topped up: ${eth(wei)}`, users: "Its sends are covered again." });
      }
      return { note: `${formatEther(wei)} HYPE` };
    },
  };
}

/** The peer keeper counts as silent after this long with no transaction while this box saw v4 work. */
export const PEER_SILENT_MS = 10 * 60_000;

/**
 * Follows the other box's keeper (KEEPER_PEER_ADDRESS) by its nonce, once a minute: kv "peer.activity" holds the nonce
 * and when it last moved. The standby's alarms page only while the peer looks silent (peerSilent), so a miss both boxes
 * see is paged once, by the keeper box.
 */
export function peerWatchChore(peer: Address): Chore {
  return {
    name: "peer-watch",
    everyMs: 60_000,
    timeoutMs: 15_000,
    async run(ctx) {
      const n = quantity(await ctx.rpc.call("eth_getTransactionCount", [peer, "latest"], { signal: ctx.signal }));
      if (n === null) throw new Error("eth_getTransactionCount returned no count");
      const was = ctx.kv.getJson<{ nonce: number; changedAt: number }>("peer.activity");
      const changedAt = !was || was.nonce !== n ? ctx.now() : was.changedAt;
      ctx.kv.setJson("peer.activity", { nonce: n, changedAt });
      return { note: `peer nonce ${n}, last moved ${Math.round((ctx.now() - changedAt) / 1000)} s ago` };
    },
  };
}

/**
 * Whether the other box's keeper looks silent: no transaction for PEER_SILENT_MS while this box saw v4 targets due in
 * that time, or never read at all (no peer configured: this box pages for itself).
 */
export function peerSilent(ctx: { kv: { getJson<T>(k: string): T | undefined }; db: { query: (sql: string) => { get: (...a: never[]) => unknown } }; now(): number }): boolean {
  const a = ctx.kv.getJson<{ nonce: number; changedAt: number }>("peer.activity");
  if (!a) return true;
  const quiet = ctx.now() - a.changedAt >= PEER_SILENT_MS;
  if (!quiet) return false;
  try {
    const r = ctx.db.query("SELECT COUNT(*) AS n FROM proof_target WHERE seen_at >= ?").get((ctx.now() - PEER_SILENT_MS) as never) as { n: number } | null;
    return (r?.n ?? 0) > 0;
  } catch {
    return true;
  }
}
