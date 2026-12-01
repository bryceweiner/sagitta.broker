// House make-whole (the forfeit: core.md §4.6): every Forfeited on a v4 market is checked and paged, and the eligible ones are paid
// back from the treasury Safe in a weekly batch. New code.
//
// forfeit-watch, every minute in a lane of its own, reads the v4 markets' Forfeited logs from its cursor (kv
// "makewhole.cursor", up to the head − 20) and for each one decides, from this box's own fetch-and-post log
// (proof_target and proof_ticket, written by the prover) and the chain:
// 1. the house had the price due: this box saw the commit (proof_ticket) and its target's 120 s window closed without a
//    reading from it;
// 2. every later reading that made the target Lost was sent by a house keeper key (this box's or the other box's): the
//    pool oracle's ReadingPosted logs from the commit block (found from the ticket's commit time) to the forfeit, for
//    seconds after the target, each by its posting transaction's sender. ReadingPosted.poster is the beneficiary argument,
//    which anyone may set, so it decides nothing. A later reading sent by anyone else, the ticket's own wallet included
//    (a cherry-pick, or an honest browser self-proof), sends the forfeit to the owner's review, never to an automatic no;
// 3. the chain was producing blocks through the window (no gap of HALT_GAP_S or more between blocks in
//    [target, target + 120], found by bisecting block timestamps): otherwise the loss is a halt's, listed apart.
// Verdicts: eligible (paid in the weekly batch), review (the owner decides), ineligible (with the reason), halt (a
// per-incident call), unseen (this box never saw the commit: the other box's export decides). The standby pages a
// forfeit only while the keeper box looks silent (escalate); otherwise it warns. Each is recorded in make_whole and paged with the market, ticket, committer, refund
// address, forfeit, this box's log for the target and who posted the later reading.
//
// lost-report (bun src/cli.ts lost-report --since <date> [--peer <file>]) lists the open verdicts since a date, merged
// with the other box's export (make-whole export), and writes a forfeits file: one entry per eligible forfeit (its
// market, ticket and Forfeited transaction, with the refund address and the whole ETH it gave to burn). This box never
// writes what the Safe signs: the owner copies the file to the Mac, where `safe.ts make-whole` reads each refund again
// from the chain (the forfeit transaction's own Forfeited and Refunded) and signs only that, from the governance Safe
// (scripts/staging/lib/makewhole.ts). Each row it puts in a file is marked proposed; `make-whole paid --file <file>
// --tx <hash>` marks them paid, and the API shows "made whole" for a paid ticket; `make-whole void --file <file>` reopens
// the rows of a file that was never signed.

import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marketAbi, PROOF_WINDOW, short, v4PoolOracleAbi } from "@sagitta/sdk";
import { decodeEventLog, formatEther, getAddress, toEventSelector, type Address, type Hex } from "viem";
import { type AlertText, clock, eth, plainError } from "../alerts/format";
import type { RpcLog } from "../rpc/logs";
import { quantity } from "../util";
import type { Chore, ChoreContext } from "./loop";

/** A gap between blocks this long inside the window counts as the chain not producing blocks (a halt). */
export const HALT_GAP_S = 60;
const SAFE_HEAD_LAG = 20;
const KV_CURSOR = "makewhole.cursor";
const KV_SCAN = "makewhole.scan";
/** One run's reading scans pause after this long, well inside the chore's 90 s timeout. */
export const SCAN_BUDGET_MS = 60_000;

export const FORFEITED_TOPIC = toEventSelector(marketAbi.find((x) => x.type === "event" && x.name === "Forfeited") as never);
export const COMMITTED_TOPIC = toEventSelector(marketAbi.find((x) => x.type === "event" && x.name === "Committed") as never);
export const READING_POSTED_TOPIC = toEventSelector(v4PoolOracleAbi.find((x) => x.type === "event" && x.name === "ReadingPosted") as never);

export interface ForfeitLog {
  market: Address;
  ticket: number;
  ethToBurn: bigint;
  sharesForfeited: bigint;
  proofFee: bigint;
  block: number;
  logIndex: number;
  tx: Hex;
}

/** The reads the make-whole check makes, behind an interface (a fake chain in the tests). */
export interface MakeWholeChain {
  head(): Promise<number>;
  logs(filter: { address: readonly Address[] | Address; topics: (Hex | null)[]; fromBlock: number; toBlock: number }): Promise<RpcLog[]>;
  blockTs(n: number): Promise<number>;
  /** The sender of a transaction (null when the node does not know it). */
  txFrom(hash: Hex): Promise<Address | null>;
  /**
   * Whether the upstream that answered head() serves block `n`. A Nitro node answers eth_getLogs past its own head with
   * the logs it has and no error, so the cursor moves only to a block it serves. Absent: not checked (a test chain).
   */
  served?(n: number): Promise<boolean>;
}

/**
 * The MakeWholeChain over the box's RPC: logs at a background priority, block timestamps at the keeper's. One run's
 * logs come from the upstream that answered its head(), never one that lags it.
 */
export function liveMakeWholeChain(ctx: ChoreContext): MakeWholeChain {
  const o = { signal: ctx.signal };
  let via: string | null = null;
  const pinned = () => (via ? { ...o, only: via } : o);
  return {
    async head() {
      const r = await ctx.rpc.callWithMeta("eth_blockNumber", [], o);
      const n = quantity(r.result);
      if (n === null) throw new Error("eth_blockNumber returned no block number");
      via = r.via;
      return n;
    },
    logs: (f) => ctx.bulkRpc.getLogs({ fromBlock: f.fromBlock, toBlock: f.toBlock, address: f.address, topics: f.topics }, pinned()),
    async served(n) {
      return (await ctx.rpc.call<unknown>("eth_getBlockByNumber", [`0x${n.toString(16)}`, false], pinned())) !== null;
    },
    async blockTs(n) {
      const b = await ctx.rpc.call<{ timestamp: string } | null>("eth_getBlockByNumber", [`0x${n.toString(16)}`, false], o);
      if (!b) throw new Error(`block ${n} is not served`);
      return Number(BigInt(b.timestamp));
    },
    async txFrom(hash) {
      const t = await ctx.rpc.call<{ from?: string } | null>("eth_getTransactionByHash", [hash], o);
      return t?.from ? (t.from.toLowerCase() as Address) : null;
    },
  };
}

export function decodeForfeit(l: RpcLog): ForfeitLog | null {
  try {
    const ev = decodeEventLog({ abi: marketAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as unknown as { eventName: string; args: { id: bigint; ethToBurn: bigint; sharesForfeited: bigint; proofFee: bigint } };
    if (ev.eventName !== "Forfeited") return null;
    return {
      market: l.address.toLowerCase() as Address,
      ticket: Number(ev.args.id),
      ethToBurn: ev.args.ethToBurn,
      sharesForfeited: ev.args.sharesForfeited,
      proofFee: ev.args.proofFee,
      block: quantity(l.blockNumber) ?? 0,
      logIndex: quantity(l.logIndex) ?? 0,
      tx: l.transactionHash,
    };
  } catch {
    return null;
  }
}

export type Verdict = "eligible" | "review" | "ineligible" | "halt" | "unseen";

export interface Check {
  verdict: Verdict;
  reason: string;
  tau: number | null;
  owner: Address | null;
  recipient: Address | null;
  refundTo: Address | null;
  detail: Record<string, unknown>;
}

type TicketRow = { oracle: string; tau: number; commit_time: number; recipient: string; refund_to: string; seen_block: number; seen_at: number };
type TargetRow = { fetched_at: number | null; posted_at: number | null; post_tx: string | null; outcome: string | null; error: string | null; seen_at: number; role: string };

/**
 * The largest gap between consecutive blocks in [lo, hi] that is at least `limit` seconds, bisected: a segment spanning
 * less than `limit` holds no such gap and is not split. 0 when there is none.
 */
export async function maxGap(chain: Pick<MakeWholeChain, "blockTs">, lo: number, hi: number, limit: number): Promise<number> {
  const ts = new Map<number, number>();
  const at = async (n: number) => ts.get(n) ?? ts.set(n, await chain.blockTs(n)).get(n)!;
  let worst = 0;
  const walk = async (a: number, b: number): Promise<void> => {
    const span = (await at(b)) - (await at(a));
    if (span < limit) return;
    if (b - a <= 1) {
      worst = Math.max(worst, span);
      return;
    }
    const mid = Math.floor((a + b) / 2);
    await walk(a, mid);
    await walk(mid, b);
  };
  if (hi > lo) await walk(lo, hi);
  return worst;
}

/** The last block in [lo, hi] whose timestamp is at most `t` (lo when none is). */
async function lastAtOrBefore(chain: Pick<MakeWholeChain, "blockTs">, lo: number, hi: number, t: number): Promise<number> {
  if ((await chain.blockTs(lo)) > t) return lo;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await chain.blockTs(mid)) <= t) lo = mid;
    else hi = mid;
  }
  return (await chain.blockTs(hi)) <= t ? hi : lo;
}

/** The first block in [lo, hi] whose timestamp is at least `t` (hi when none is). */
async function firstAtOrAfter(chain: Pick<MakeWholeChain, "blockTs">, lo: number, hi: number, t: number): Promise<number> {
  if ((await chain.blockTs(hi)) < t) return hi;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await chain.blockTs(mid)) >= t) hi = mid;
    else lo = mid;
  }
  return (await chain.blockTs(lo)) >= t ? lo : hi;
}

/** Blocks a second spans at most (about 9.4 a second on this chain), for a search's lower bound. */
const BLOCKS_PER_S = 15;

/** A later reading found by checkForfeit's scan (JSON-safe, kept across runs while a long scan is paused). */
export type LaterReading = { tau: number; sender: Address | null; beneficiary: Address; block: number; tx: Hex };

/** Blocks of ReadingPosted one step of checkForfeit's scan reads (the log reader splits them by each upstream's span). */
export const SCAN_STEP = 2_000;

/**
 * checkForfeit ran out of time inside its ReadingPosted scan: where it stopped, and what it found so far. The watch
 * keeps it (kv) and goes on from there next run, so a forfeit executed hours after its commit is checked in parts.
 */
export class ScanPaused extends Error {
  constructor(
    readonly next: number,
    readonly later: LaterReading[],
  ) {
    super(`the reading scan paused at block ${next}`);
  }
}

/**
 * The make-whole conditions for one Forfeited, from this box's log and the chain. `resume` continues a scan a previous
 * run paused; past `deadline` (by `now`) the scan pauses (ScanPaused) between steps.
 */
export async function checkForfeit(
  db: Database,
  chain: MakeWholeChain,
  f: ForfeitLog,
  o: { haltGapS?: number; house?: readonly Address[]; resume?: { next: number; later: LaterReading[] }; deadline?: number; now?: () => number } = {},
): Promise<Check> {
  const t = db.query<TicketRow, [string, number]>("SELECT oracle, tau, commit_time, recipient, refund_to, seen_block, seen_at FROM proof_ticket WHERE market = ? AND ticket = ?").get(f.market, f.ticket);
  if (!t) return { verdict: "unseen", reason: "this box never saw the commit (the other box's log decides)", tau: null, owner: null, recipient: null, refundTo: null, detail: {} };
  const target = db.query<TargetRow, [string, number]>("SELECT fetched_at, posted_at, post_tx, outcome, error, seen_at, role FROM proof_target WHERE oracle = ? AND tau = ?").get(t.oracle, t.tau);
  const log = target ? { role: target.role, seen_at: target.seen_at, fetched_at: target.fetched_at, posted_at: target.posted_at, post_tx: target.post_tx, outcome: target.outcome, error: target.error } : null;
  // the commit block, from the ticket's commit time: the blocks of that second
  const fTs = await chain.blockTs(f.block);
  const floor = Math.max(0, f.block - (fTs - t.commit_time + 120) * BLOCKS_PER_S);
  const cLo = await firstAtOrAfter(chain, floor, f.block, t.commit_time);
  const cHi = await lastAtOrBefore(chain, cLo, f.block, t.commit_time);
  let owner: Address | null = null;
  try {
    const c = await chain.logs({ address: f.market, topics: [COMMITTED_TOPIC, `0x${f.ticket.toString(16).padStart(64, "0")}` as Hex], fromBlock: cLo, toBlock: Math.max(cLo, cHi) });
    if (c[0]?.topics[2]) owner = `0x${c[0].topics[2].slice(26)}`.toLowerCase() as Address;
  } catch {
    owner = null;
  }
  const recipient = t.recipient.toLowerCase() as Address;
  const refundTo = t.refund_to.toLowerCase() as Address;
  // the readings after the target, posted between the commit and the forfeit: who sent each (the transaction's sender),
  // read SCAN_STEP blocks at a time, pausing between steps past the deadline
  const later: LaterReading[] = o.resume ? [...o.resume.later] : [];
  let from = o.resume ? Math.max(cLo, o.resume.next) : cLo;
  const now = o.now ?? Date.now;
  while (from <= f.block) {
    if (o.deadline !== undefined && from > cLo && now() >= o.deadline) throw new ScanPaused(from, later);
    const to = Math.min(f.block, from + SCAN_STEP - 1);
    const posted = await chain.logs({ address: t.oracle as Address, topics: [READING_POSTED_TOPIC], fromBlock: from, toBlock: to });
    for (const l of posted) {
      const tau = Number(BigInt(l.topics[1] ?? "0x0"));
      if (tau <= t.tau) continue;
      later.push({ tau, sender: await chain.txFrom(l.transactionHash), beneficiary: `0x${(l.topics[2] ?? "0x").slice(26)}`.toLowerCase() as Address, block: quantity(l.blockNumber) ?? 0, tx: l.transactionHash });
    }
    from = to + 1;
  }
  const detail: Record<string, unknown> = { oracle: t.oracle, tau: t.tau, commit_block: cLo, log, later: later.slice(0, 5) };
  const base = { tau: t.tau, owner, recipient, refundTo };
  if (log && (log.outcome === "posted" || log.outcome === "posted-by-other")) return { ...base, verdict: "ineligible", reason: "this box's log shows the target posted", detail };
  // the chain through the window: blocks from the target to its window's end
  const limit = o.haltGapS ?? HALT_GAP_S;
  const a = await lastAtOrBefore(chain, cLo, f.block, t.tau);
  const b = await lastAtOrBefore(chain, a, f.block, t.tau + PROOF_WINDOW);
  const gap = await maxGap(chain, a, Math.min(f.block, b + 1), limit);
  detail.max_block_gap_s = gap;
  if (gap >= limit) return { ...base, verdict: "halt", reason: `the chain produced no block for ${gap} s inside the window (a halt: a per-incident call)`, detail };
  const house = new Set((o.house ?? []).map((x) => x.toLowerCase()));
  const own = new Set([owner, recipient, refundTo].filter((x): x is Address => x !== null));
  const outsider = later.find((x) => !x.sender || !house.has(x.sender));
  if (later.length === 0) return { ...base, verdict: "review", reason: "no later reading was found between the commit and the forfeit", detail };
  if (outsider) {
    const mine = outsider.sender && own.has(outsider.sender);
    return {
      ...base,
      verdict: "review",
      reason: mine
        ? `the later reading (second ${outsider.tau}) was sent by the ticket's own wallet ${outsider.sender}: a self-proof or a cherry-pick, to be judged by hand`
        : `the later reading (second ${outsider.tau}) was sent by ${outsider.sender ?? "an unknown sender"}, not a house keeper`,
      detail,
    };
  }
  if (!target) return { ...base, verdict: "eligible", reason: "this box saw the commit but logged no target for it (the prover did not take it); every later reading was the house's", detail };
  return { ...base, verdict: "eligible", reason: `the house had the price due and did not post it by ${t.tau + PROOF_WINDOW}${log?.error ? ` (last error: ${log.error})` : ""}; every later reading was the house's`, detail };
}

/** Records a check in make_whole (a re-check of the same forfeit replaces an open row). */
export function recordCheck(db: Database, f: ForfeitLog & { ts: number }, c: Check, now: number): void {
  db.query(
    `INSERT INTO make_whole (market, ticket, block_number, tx_hash, ts, tau, owner, recipient, refund_to, eth_to_burn, shares_forfeited, proof_fee, verdict, reason, detail, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (market, ticket) DO UPDATE SET verdict = excluded.verdict, reason = excluded.reason, detail = excluded.detail, checked_at = excluded.checked_at
       WHERE make_whole.status = 'open'`,
  ).run(
    f.market,
    f.ticket,
    f.block,
    f.tx,
    f.ts,
    c.tau,
    c.owner,
    c.recipient,
    c.refundTo ?? "",
    f.ethToBurn.toString(),
    f.sharesForfeited.toString(),
    f.proofFee.toString(),
    c.verdict,
    c.reason,
    JSON.stringify(c.detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    now,
  );
}

/** The forfeit watch: Forfeited on the v4 markets, checked, recorded and paged. */
export function forfeitWatchChore(o: {
  markets: (ctx: ChoreContext) => readonly Address[];
  chain?: (ctx: ChoreContext) => MakeWholeChain;
  fromBlock: number | null;
  maxBlocks?: number;
  /** The house keeper keys (this box's and the other box's). */
  house?: readonly Address[];
  /** Whether a forfeit pages (the primary, or the standby while the keeper box looks silent) or only warns. */
  escalate?: (ctx: ChoreContext) => boolean;
  /** How long one run's reading scans may take before one pauses (SCAN_BUDGET_MS). */
  budgetMs?: number;
}): Chore {
  return {
    name: "forfeit-watch",
    everyMs: 60_000,
    timeoutMs: 90_000,
    async run(ctx) {
      const chain = o.chain?.(ctx) ?? liveMakeWholeChain(ctx);
      const markets = o.markets(ctx);
      const head = await chain.head();
      const safe = head - SAFE_HEAD_LAG;
      const saved = ctx.kv.getJson<{ cursor: number }>(KV_CURSOR);
      const start = saved?.cursor ?? (o.fromBlock !== null ? o.fromBlock - 1 : safe);
      if (markets.length === 0 || start >= safe) {
        if (!saved) ctx.kv.setJson(KV_CURSOR, { cursor: Math.max(start, safe) });
        return { note: markets.length === 0 ? "no v4 markets" : `up to date at ${start}` };
      }
      const to = Math.min(safe, start + (o.maxBlocks ?? 50_000));
      // the cursor moves only to a block the logs' upstream serves (a lagging node answers past its head with no error)
      if (chain.served && !(await chain.served(to))) return { note: `the upstream does not serve block ${to} yet: the cursor waits at ${start}` };
      const logs = await chain.logs({ address: markets, topics: [FORFEITED_TOPIC], fromBlock: start + 1, toBlock: to });
      const deadline = ctx.now() + (o.budgetMs ?? SCAN_BUDGET_MS);
      const recorded = ctx.db.query<{ n: number }, [string, number]>("SELECT 1 AS n FROM make_whole WHERE market = ? AND ticket = ?");
      let n = 0;
      for (const l of logs) {
        if (l.removed) continue;
        const f = decodeForfeit(l);
        if (!f) continue;
        // checked by an earlier run that stopped before its cursor moved: never checked or paged twice
        if (recorded.get(f.market, f.ticket)) continue;
        const ts = await chain.blockTs(f.block);
        const paused = ctx.kv.getJson<{ market: string; ticket: number; next: number; later: LaterReading[] }>(KV_SCAN);
        const resume = paused && paused.market === f.market && paused.ticket === f.ticket ? { next: paused.next, later: paused.later } : undefined;
        let c: Check;
        try {
          c = await checkForfeit(ctx.db, chain, f, { house: o.house ?? [], deadline, now: ctx.now, ...(resume ? { resume } : {}) });
        } catch (err) {
          if (!(err instanceof ScanPaused)) throw err;
          // a long scan goes on next run from where it stopped; the forfeits before it are recorded
          ctx.kv.setJson(KV_SCAN, { market: f.market, ticket: f.ticket, next: err.next, later: err.later });
          ctx.kv.setJson(KV_CURSOR, { cursor: f.block - 1 });
          return { note: `${n} forfeit(s) checked; ${f.market} ticket ${f.ticket}'s reading scan paused at block ${err.next}`, nextInMs: 5_000 };
        }
        if (resume) ctx.kv.setJson(KV_SCAN, null);
        recordCheck(ctx.db, { ...f, ts }, c, ctx.now());
        n++;
        const log = (c.detail.log ?? null) as Record<string, unknown> | null;
        const later = (c.detail.later as { tau: number; sender: string | null }[] | undefined) ?? [];
        const escalated = !o.escalate || o.escalate(ctx);
        // a forfeit the house may owe (eligible, review, halt) pages; one it does not (ineligible, unseen) is a "Watch:"
        const owes = c.verdict === "eligible" || c.verdict === "review" || c.verdict === "halt";
        const names = ctx.alerts.names;
        const mine = log ? `this box saw it${log.fetched_at ? ", fetched it" : ", never fetched it"}${log.post_tx ? ", posted it" : ", never posted it"}${log.error ? ` (last problem: ${plainError(String(log.error))})` : ""}` : "this box has no log of it";
        const sender = later[0]?.sender ? names.contract(later[0].sender) : null;
        const todo: Record<Verdict, string> = {
          eligible: "The house pays it back: it goes into the weekly make-whole batch (boxcli lost-report). Also check why the prover missed it.",
          review: "Decide it by hand: a later price came from outside the house's keepers (a cherry-pick, or the ticket's own wallet proving in the browser). It stays out of the batch until you do.",
          halt: "Decide it by hand: the chain made no block for a long stretch inside the window (a halt), so it is a per-incident call.",
          ineligible: "No action needed: the house does not owe it.",
          unseen: "No action needed here: the other box's log decides it (make-whole export).",
        };
        const alert: AlertText = {
          headline: `a ticket was refunded less its forfeit: ${names.market(f.market)}, ticket ${f.ticket}`,
          what: `Its price${c.tau ? ` for ${clock(c.tau)}` : ""} was not proven in its 120 s window, so ${eth(f.ethToBurn)} went to the burn (proof fee ${eth(f.proofFee)} included${f.sharesForfeited > 0n ? `, ${f.sharesForfeited} shares` : ""}). On the house's side: ${mine}; the later price was sent by ${sender ?? "an unknown sender"}.`,
          users: `The committer ${c.owner ? short(c.owner) : "(unknown)"} was refunded${c.refundTo ? ` to ${short(c.refundTo)}` : ""} less the forfeit. Verdict: ${c.verdict}, ${c.reason}.`,
          todo: escalated ? todo[c.verdict] : `${todo[c.verdict]} This is the standby: the keeper box looks alive and pages it.`,
          links: [names.explorer.tx(f.tx) ? `tx ${names.explorer.tx(f.tx)}` : null],
        };
        ctx.alerts[escalated && owes ? "error" : "warn"](alert);
      }
      ctx.kv.setJson(KV_CURSOR, { cursor: to });
      return { note: `scanned to ${to}, ${n} forfeit(s)`, ...(to < safe ? { nextInMs: 5_000 } : {}) };
    },
  };
}

// ───────────────────────────── the weekly report and batch ─────────────────────────────

export type MakeWholeRow = {
  market: string;
  ticket: number;
  block_number: number;
  tx_hash: string;
  ts: number;
  tau: number | null;
  owner: string | null;
  recipient: string | null;
  refund_to: string;
  eth_to_burn: string;
  shares_forfeited: string;
  proof_fee: string;
  verdict: Verdict;
  reason: string;
  status: string;
  batch: string | null;
};

/**
 * The two boxes' verdicts on one forfeit, merged: a seen post wins, then a halt, then review, then eligible. A forfeit no
 * house box saw (both down, or the other box's export missing) is the house's miss to judge, never an automatic no
 * (decisions.md, "Dropping a leg"): it goes to review.
 */
export function mergeVerdicts(a: Pick<MakeWholeRow, "verdict" | "reason">, b: Pick<MakeWholeRow, "verdict" | "reason"> | undefined): Pick<MakeWholeRow, "verdict" | "reason"> {
  const unseen = { verdict: "review", reason: "no house box saw the commit (both boxes down, or the other box's export is missing): decide it by hand" } as const;
  if (!b) return a.verdict === "unseen" ? unseen : a;
  for (const v of ["ineligible", "halt", "review", "eligible"] as const) {
    const hit = [a, b].find((x) => x.verdict === v);
    if (hit) return hit;
  }
  return unseen;
}

export interface LostReport {
  eligible: MakeWholeRow[];
  /** For the owner to decide (a later reading from a wallet that is not the house's). */
  review: MakeWholeRow[];
  halts: MakeWholeRow[];
  ineligible: MakeWholeRow[];
  /** Forfeits the other box has already put in a batch (proposed) or paid: never paid twice. */
  byPeer: MakeWholeRow[];
  /** The forfeits file for the Mac's safe.ts make-whole (when any is eligible) and the report, both written. */
  batchFile: string | null;
  reportFile: string;
  totalWei: bigint;
  /** Earlier forfeits files whose rows are still proposed, not paid. */
  unpaid: string[];
}

/**
 * The lost report since `since` (unix s): open verdicts merged with the peer's export, the treasury batch of the eligible
 * ones (marked proposed), and a text report listing every forfeit with its reason, halts in their own section.
 */
export function lostReport(db: Database, o: { since: number; until?: number; treasury: Address; chainId: number; outDir: string; peer?: readonly MakeWholeRow[]; now: number }): LostReport {
  const rows = db
    .query<MakeWholeRow, [number, number]>("SELECT * FROM make_whole WHERE status = 'open' AND ts >= ? AND ts <= ? ORDER BY ts")
    .all(o.since, o.until ?? Number.MAX_SAFE_INTEGER);
  const peer = new Map((o.peer ?? []).map((r) => [`${r.market.toLowerCase()}:${r.ticket}`, r]));
  const peerOf = (r: MakeWholeRow) => peer.get(`${r.market.toLowerCase()}:${r.ticket}`);
  // one the other box proposed or paid is never batched here again
  const byPeer = rows.filter((r) => ["proposed", "paid"].includes(peerOf(r)?.status ?? ""));
  const merged = rows.filter((r) => !byPeer.includes(r)).map((r) => ({ ...r, ...mergeVerdicts(r, peerOf(r)) }));
  const eligible = merged.filter((r) => r.verdict === "eligible" && /^0x[0-9a-fA-F]{40}$/.test(r.refund_to));
  const review = merged.filter((r) => r.verdict === "review");
  const halts = merged.filter((r) => r.verdict === "halt");
  const ineligible = merged.filter((r) => !eligible.includes(r) && r.verdict !== "halt" && r.verdict !== "review");
  mkdirSync(o.outDir, { recursive: true });
  const stamp = new Date(o.now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const totalWei = eligible.reduce((t, r) => t + BigInt(r.eth_to_burn), 0n);
  let batchFile: string | null = null;
  if (eligible.length) {
    // the forfeits the house owes, for the Mac's `safe.ts make-whole` (scripts/staging/lib/makewhole.ts): it reads each
    // one's amount and refund address again from the chain and signs only what the chain shows, never this file's word
    batchFile = join(o.outDir, `${stamp}-make-whole.forfeits.json`);
    const doc = {
      kind: "sagitta-make-whole",
      version: 1,
      chainId: o.chainId,
      treasury: getAddress(o.treasury),
      createdAt: o.now,
      since: o.since,
      until: o.until ?? Math.floor(o.now / 1000),
      totalWei: totalWei.toString(),
      forfeits: eligible.map((r) => ({ market: getAddress(r.market), ticket: r.ticket, tx: r.tx_hash, refundTo: getAddress(r.refund_to), ethToBurn: r.eth_to_burn, reason: r.reason })),
    };
    writeFileSync(batchFile, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o640 });
    const mark = db.query("UPDATE make_whole SET status = 'proposed', batch = ? WHERE market = ? AND ticket = ? AND status = 'open'");
    db.transaction(() => {
      for (const r of eligible) mark.run(batchFile, r.market, r.ticket);
    })();
  }
  // batches written earlier and never marked paid: signed but not recorded, or never signed (make-whole void reopens them)
  const unpaid = db
    .query<{ batch: string; n: number; since: number }, [string]>("SELECT batch, COUNT(*) AS n, MIN(ts) AS since FROM make_whole WHERE status = 'proposed' AND batch IS NOT NULL AND batch != ? GROUP BY batch ORDER BY since")
    .all(batchFile ?? "");
  const line = (r: MakeWholeRow) =>
    `- ${new Date(r.ts * 1000).toISOString()} ${r.market} ticket ${r.ticket}: ${formatEther(BigInt(r.eth_to_burn))} HYPE to ${r.refund_to || "?"} (committer ${r.owner ?? "?"}, target ${r.tau ?? "?"}, tx ${r.tx_hash}): ${r.reason}`;
  const text = [
    `Make-whole report, ${new Date(o.since * 1000).toISOString()} to ${new Date((o.until ?? Math.floor(o.now / 1000)) * 1000).toISOString()}`,
    "",
    `Eligible: ${eligible.length}, ${formatEther(totalWei)} HYPE${batchFile ? ` (forfeits file ${batchFile}: sign it on the Mac with safe.ts make-whole)` : ""}`,
    ...eligible.map(line),
    ...(unpaid.length ? ["", `Earlier forfeits files not marked paid (record the payment, or reopen with make-whole void): ${unpaid.length}`, ...unpaid.map((u) => `- ${u.batch}: ${u.n} forfeit(s)`)] : []),
    "",
    `For your review (a later reading not sent by a house keeper; not in the batch): ${review.length}`,
    ...review.map(line),
    "",
    `Chain halts (a per-incident call): ${halts.length}`,
    ...halts.map(line),
    "",
    `Already in the other box's batch, or paid by it: ${byPeer.length}`,
    ...byPeer.map(line),
    "",
    `Not eligible: ${ineligible.length}`,
    ...ineligible.map(line),
    "",
  ].join("\n");
  const reportFile = join(o.outDir, `${stamp}-make-whole.txt`);
  writeFileSync(reportFile, text, { mode: 0o640 });
  return { eligible, review, halts, ineligible, byPeer, batchFile, reportFile, totalWei, unpaid: unpaid.map((u) => u.batch) };
}

/** Reopens a forfeits file's rows that were never paid (a batch not signed): they go into the next report. */
export function voidBatch(db: Database, batch: string): number {
  return db.query("UPDATE make_whole SET status = 'open', batch = NULL WHERE batch = ? AND status = 'proposed'").run(batch).changes;
}

/** Marks a batch's rows paid (the Safe transaction that ran it), at `atS` (unix s). */
export function markPaid(db: Database, batch: string, tx: Hex, atS: number = Math.floor(Date.now() / 1000)): number {
  return db.query("UPDATE make_whole SET status = 'paid', paid_tx = ?, paid_at = ? WHERE batch = ? AND status = 'proposed'").run(tx, atS, batch).changes;
}

/** This box's verdicts since `since`, for the other box's lost-report (make-whole export). */
export function exportVerdicts(db: Database, since: number): MakeWholeRow[] {
  return db.query<MakeWholeRow, [number]>("SELECT * FROM make_whole WHERE ts >= ? ORDER BY ts").all(since);
}

/** A forfeit the house paid back: the wei paid, when (unix s) and the Safe transaction (the API's forfeit.made_whole). */
export interface MadeWhole {
  readonly eth: string;
  readonly at: number;
  readonly sig: Hex;
}

/** The paid make-whole of one ticket, or null: a read over the box's own database (make_whole, status paid). */
export function madeWholeOf(db: Database): (market: string, ticket: number | bigint) => MadeWhole | null {
  return (market, ticket) => {
    try {
      const r = db
        .query<{ eth: string; at: number | null; sig: string | null }, [string, number]>("SELECT eth_to_burn AS eth, paid_at AS at, paid_tx AS sig FROM make_whole WHERE market = ? AND ticket = ? AND status = 'paid'")
        .get(market.toLowerCase(), Number(ticket));
      return r && r.sig ? { eth: r.eth, at: r.at ?? 0, sig: r.sig as Hex } : null;
    } catch {
      return null;
    }
  };
}
