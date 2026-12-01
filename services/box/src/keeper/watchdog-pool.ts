// The watchdog's memecoin pool rounds (M3; docs/params-elysium.md, "What a shorter lag leaves the watchdog"): a chore of
// its own, every POOL_WATCH_EVERY_MS (5 s) where the stock and crypto rounds keep the watchdog's 30 s, since a pool round
// fills tickets committed only 15 s before it and the brake must land inside the next round. Every round posted to a
// pool feed the Registry listed (PoolFeedListed, signer/chain.ts RegistryMarkets) is checked once, from the Posted events
// (a cursor of its own in kv, past the safe head only, which always moves on: a round that does not read yet waits in its
// own retry queue, read again alone each run, so it never holds another round's check), and the main watchdog leaves
// those feeds to it:
//
// - the poster: one of the deployment's keepers (each box's signer signs for its own box's keeper only);
// - flags 0 (the signers set none on a pool round; FeedReading leaves a Pool round's flags unread);
// - the grid: T, its observation time, a multiple of 5 s;
// - the earliest mark: a round that matures tickets is the earliest grid round they needed, never a later one chosen
//   while it could still post (the relay asks for T = poolTargetOf(commit), and the signer signs the earliest such T
//   that can post): with the feed's markets' barriers at the block before the post, each barrier's poolTargetOf that the
//   round before does not already reach is pending (as the signer's `pending` is: a barrier stays on a ticket an earlier
//   round matured until that round is executed), and T_exp = the first grid time at or past both the earliest pending
//   threshold and the round before's observation; a round past T_exp while T_exp had more than its post window's margin
//   and the clock gate left at the post (T_exp + 60 − 10 − 3 ≥ the post's time) is paged, never fired on (the launch's
//   safety policy, docs/decisions.md "Launch safety for pool rounds"); a market with no code at that block (listed
//   after the post) has no barrier;
// - all three marks recomputed exactly (signer/pool.ts): a Pump.fun round from Solana's finalized ledger on this box's
//   own reader; a Pons round from each mark's proof, this box's signer's (its follower proves every held pool's marks as
//   they close), else proven now (Robinhood Chain's endpoint, then the archive), each proof checked here with no node
//   (signer/pons.ts verifyMarkProof) and its pair checked against the chain (the hashes at those heights). The mean's
//   answer and the last mark's ref must equal the round's; the rule's own refusal of a mark is a mismatch too;
// - the listing round's pool rules: a round posted at or before the feed's listing (its attestation) must pass the
//   signer's listing rules (the feed's identity, the canonical pool, the coin's refusals, the stem, the pool's age).
// Rounds of a feed no market reads and the Registry does not list yet (a listing round before its listing) are held, the
// newest HELD_PER_FEED of each for HELD_MS, and checked once the feed lists; only a feed the SignerSet deployed is held (its
// owner the SignerSet, and its address SignerSet.predictFeed of its own source, decimals and description), so a contract
// that emits Posted-shaped logs holds nothing. A feed whose identity does not read when its round is seen is held as
// unsure, read again (HELD_RECLASSIFY_PER_RUN a run) and evicted first; past HELD_FEEDS_MAX feeds the oldest go, paged.
//
// A Pons round's marks are rechecked once Robinhood Chain's `finalized` tag passes them (14 to 20 minutes later): each
// mark's pair must still be the chain's (its hashes at those heights, each height read once a run, at most
// RECHECK_READS_PER_RUN a run, after the fresh checks), else a sequencer reorg moved a signed mark, which is paged (the
// launch's safety policy); a round this box could not check at the time is proven again then from the archive endpoint
// (ELYSIUM_RH_ARCHIVE_RPC_URL), or paged when the box has none. A Pons mark whose state no endpoint holds any more, on a
// box with no archive, makes its round unchecked (paged) at once.
//
// On a recomputed mismatch (the answer, the ref, the marks, the flags, the grid, the poster, a listing round's rules) it
// fires the sentinel as the main watchdog does (watchdog.ts fireOnRound): the signers the post names are removed, and new
// mints pause everywhere (ELYSIUM_WATCHDOG_PAUSE global, the default) or, in market mode, on every market of the pool
// feed at once (Scope.Feed: anyone may list another market on a pool feed, and that pause holds for it too).

import type { RelayedOriginKey } from "@sagitta/config/origins";
import { poolFeedIdentity } from "@sagitta/config/feed-identity";
import { ceilGrid, POOL_GRID_S, poolMarks, poolReading, poolTargetOf, ponsTickWad, POST_WINDOW, short, type PoolMark } from "@sagitta/sdk";
import type { Address, Hex } from "viem";
import { errorMessage } from "../log";
import type { ElysiumReads, ListedPoolFeed } from "../signer/chain";
import { CLOCK_GATE_MS } from "../signer/clock";
import { hashAt, type EvmCalls, MarkNotReady, type PonsMarkProof, proveMark, rhFinalized, verifyMarkProof } from "../signer/pons";
import { listingRefusal, type PoolSources, pumpMarks } from "../signer/pool";
import { MARGIN_S, ponsMarkOf } from "../signer/service";
import type { Chore, ChoreContext } from "./loop";
import { fireOnRound, type PostedRound, RETRY_PAGE_MS, type Verdict, WATCH_BUDGET_MS, WATCH_MAX_BLOCKS, WATCH_SAFE_LAG, WATCH_WINDOW_BLOCKS, type WatchChain, type WatchdogDeps } from "./watchdog";

/** The pool watchdog's cadence. */
export const POOL_WATCH_EVERY_MS = 5_000;
/** Rounds of a feed not yet listed are held this long, the newest HELD_PER_FEED of each, for at most HELD_FEEDS_MAX feeds. */
export const HELD_MS = 60 * 60_000;
export const HELD_PER_FEED = 8;
export const HELD_FEEDS_MAX = 256;
/** Held feeds whose identity did not read when their round was first seen, read again at most a run. */
export const HELD_RECLASSIFY_PER_RUN = 8;
/** A Pons round whose recheck still does not read this long after it was set aside is paged and dropped. */
export const RECHECK_GIVE_UP_MS = 2 * 60 * 60_000;
/** Pons rounds waiting for Robinhood Chain's `finalized` at most (the oldest dropped first, paged). */
export const RECHECK_MAX = 2_048;
/** Block hashes the `finalized` recheck reads at most a run (after the fresh checks; the rest wait for the next run). */
export const RECHECK_READS_PER_RUN = 48;
/** Rounds not checked at the time, proven again from the archive at most a run. */
export const RECHECK_PROOFS_PER_RUN = 2;
/** Rounds waiting to be read again on their own at most (the oldest passed, paged, to make room). */
export const ASIDE_MAX = 256;

/** The pool watchdog's place in kv, and a dry run's own. */
export const POOL_WATCH_KV = { cursor: "watchdog.pool.cursor", aside: "watchdog.pool.aside", held: "watchdog.pool.held", recheck: "watchdog.pool.recheck" } as const;
export const POOL_WATCH_DRY_KV = { cursor: "watchdog.dry-run.pool.cursor", aside: "watchdog.dry-run.pool.aside", held: "watchdog.dry-run.pool.held", recheck: "watchdog.dry-run.pool.recheck" } as const;

export interface PoolWatchDeps extends Pick<WatchdogDeps, "role" | "sentinel" | "signer" | "pause" | "posters" | "chainId" | "fromBlock"> {
  readonly chain: (ctx: ChoreContext) => WatchChain;
  /** Every feed a market reads, each with its markets (stock and crypto feeds included: they are the main watchdog's). */
  readonly feeds: (ctx: ChoreContext) => Promise<ReadonlyMap<Address, readonly Address[]>>;
  /** The pool feeds the Registry listed, by feed. */
  readonly poolFeeds: (ctx: ChoreContext) => Promise<ReadonlyMap<Address, ListedPoolFeed>>;
  /** Elysium's reads for a listing round's feed identity (description, code, the SignerSet's predicted feed). */
  readonly elysium: (ctx: ChoreContext) => ElysiumReads;
  /** The deployment's SignerSet. */
  readonly signerSet: Address;
  /** The origins as this box reads them: Solana's ledger (its own reader), Robinhood Chain (its endpoints); no prover store. */
  readonly sources: PoolSources;
  /** Robinhood Chain's archive endpoint (ELYSIUM_RH_ARCHIVE_RPC_URL), or null. */
  readonly archive: EvmCalls | null;
}

type Cursor = { block: number; logIndex: number };
type StoredRound = Omit<PostedRound, "n" | "answer" | "ref"> & { n: string; answer: string; ref: string };
/** A round held for its feed's listing; `unsure` while the feed's identity has not read (read again, evicted first). */
type HeldRound = StoredRound & { unsure?: true };
/** A round read again on its own: since when, and why (a read that failed, or a fire whose brake did not hold). */
type Aside = { key: string; round: StoredRound; since: number; why: string };
/** A Pons round waiting for `finalized`: its marks' pairs (null: not checked at the time, proven again then). */
type Recheck = { key: string; round: StoredRound; feedId: Hex; pool: string; blocks: { n: string; hash: string }[] | null; since: number };

const storeRound = (p: PostedRound): StoredRound => ({ ...p, n: p.n.toString(), answer: p.answer.toString(), ref: p.ref.toString() });
const loadRound = (s: StoredRound): PostedRound => ({ ...s, n: BigInt(s.n), answer: BigInt(s.answer), ref: BigInt(s.ref) });
const furthest = (a: Cursor | undefined, b: Cursor | undefined): Cursor | undefined =>
  !a ? b : !b ? a : a.block !== b.block ? (a.block > b.block ? a : b) : a.logIndex >= b.logIndex ? a : b;

/** A pool round's verdict, with the Pons marks' pairs the recheck at `finalized` reads again. */
type PoolVerdict = Verdict & { readonly blocks?: { n: string; hash: string }[] | null };

/** Why a pool round's structure is wrong (the poster, the flags, the grid), or null. */
export function poolRoundProblem(p: Pick<PostedRound, "poster" | "flags" | "observedAt">, posters: readonly Address[]): string | null {
  if (!posters.some((x) => x.toLowerCase() === p.poster.toLowerCase())) return `it was posted by ${p.poster}, a poster neither box's signer signs for`;
  if (p.flags !== 0) return `a pool round carries flags ${p.flags} (it carries none)`;
  if (p.observedAt % POOL_GRID_S !== 0) return `its time ${p.observedAt} is not on the ${POOL_GRID_S} s grid`;
  return null;
}

/**
 * The earliest-mark check (the header above): the round the waiting tickets needed, given the markets' barriers before
 * the post, the round before's observation and the post's time. A barrier whose threshold (poolTargetOf) the round before
 * already reaches is no longer pending (its ticket waits only for that round's execute), as the signer's `pending` drops
 * it. Null when no threshold is pending, when the round is the one the earliest pending threshold needed, or when it is a
 * later one that stands in only because that one could no longer post; why not otherwise.
 */
export function earliestRoundProblem(T: number, barriers: readonly number[], prevObservedAt: number | null, postedAt: number): string | null {
  const pending = barriers
    .filter((b) => b !== 0)
    .map(poolTargetOf)
    .filter((t) => prevObservedAt === null || t > prevObservedAt);
  if (!pending.length) return null; // no ticket waits for a round the feed lacks: a listing round has no earliest to keep
  const expected = ceilGrid(Math.max(Math.min(...pending), prevObservedAt === null ? 0 : prevObservedAt + 1));
  if (T <= expected) return null;
  const margin = Number(POST_WINDOW) - Number(MARGIN_S) - Math.ceil(CLOCK_GATE_MS / 1000);
  if (expected + margin < postedAt) return null;
  return `it is the round at ${T}, but its tickets needed the one at ${expected} (the first grid time past their commits and the round before), which could still post when it landed at ${postedAt}`;
}

export function poolWatchChores(d: PoolWatchDeps): Chore[] {
  /** Whether a feed is the SignerSet's own deployment (held rounds only come from one), by feed; read once each. */
  const ours = new Map<string, boolean>();
  /** Robinhood Chain's block hashes the recheck found the chain's at `finalized`, by height (read once). */
  const finalHashes = new Map<string, string>();
  return [
    {
      name: "watchdog-pool",
      lane: "watchdog-pool",
      everyMs: POOL_WATCH_EVERY_MS,
      timeoutMs: 60_000,
      async run(ctx: ChoreContext) {
        const chain = d.chain(ctx);
        const pools = await d.poolFeeds(ctx);
        const byFeed = await d.feeds(ctx);
        const keys = ctx.dryRun ? POOL_WATCH_DRY_KV : POOL_WATCH_KV;
        const cursor = furthest(ctx.kv.getJson<Cursor>(keys.cursor), ctx.dryRun ? ctx.kv.getJson<Cursor>(POOL_WATCH_KV.cursor) : undefined) ?? { block: d.fromBlock - 1, logIndex: Number.MAX_SAFE_INTEGER };
        const head = await chain.head();
        const to = Math.min(head - WATCH_SAFE_LAG, cursor.block + WATCH_MAX_BLOCKS);
        const auditor = d.role === "primary";
        const held = ctx.kv.getJson<Record<string, HeldRound[]>>(keys.held) ?? {};
        const heldBefore = JSON.stringify(held);
        const aside = ctx.kv.getJson<Aside[]>(keys.aside) ?? [];
        const asideBefore = JSON.stringify(aside);
        const recheck = ctx.kv.getJson<Recheck[]>(keys.recheck) ?? [];
        let recheckAdded = false;
        const out = { ok: 0, fired: [] as string[], wouldFire: [] as string[], notFired: [] as string[], unchecked: [] as string[], skipped: [] as string[], passed: [] as string[], evicted: [] as string[], reorgs: [] as string[], rechecked: 0 };

        /** Fires on a round (fireOnRound, a pool feed's Scope.Feed pause in market mode): true once the brake holds (or a dry run logged it). */
        const fire = async (p: PostedRound, why: string): Promise<boolean> => {
          const pf = pools.get(p.feed);
          const r = await fireOnRound(ctx, d, chain, p, why, byFeed.get(p.feed) ?? [], pf?.feedId);
          if (r === "dry") out.wouldFire.push(short(p.feed));
          else if (r === "not") out.notFired.push(short(p.feed));
          else out.fired.push(short(p.feed));
          return r !== "not";
        };
        /** Sets a Pons round aside for Robinhood Chain's `finalized`, the oldest dropped (paged) past RECHECK_MAX. */
        const awaitFinal = (e: Recheck) => {
          recheckAdded = true;
          recheck.push(e);
          if (recheck.length > RECHECK_MAX) for (const x of recheck.splice(0, recheck.length - RECHECK_MAX)) out.unchecked.push(`feed ${x.round.feed} round ${x.round.n} (at ${x.round.observedAt}): dropped from the ${RECHECK_MAX} Pons rounds waiting for Robinhood Chain's finalized, not rechecked there`);
        };
        /** A round's verdict acted on: true when it is settled (checked, paged, or fired on with the brake holding), false to read it again. */
        const settle = async (p: PostedRound, v: PoolVerdict): Promise<boolean> => {
          if (v.kind === "mismatch") return fire(p, v.why);
          if (v.kind === "retry") return false;
          if (v.kind === "ok") out.ok++;
          else if (v.kind === "unverified") out.skipped.push(`feed ${p.feed} round ${p.n} (at ${p.observedAt}): ${v.why}`);
          else out.unchecked.push(`feed ${p.feed} round ${p.n} (at ${p.observedAt}): ${v.why}`);
          const pf = pools.get(p.feed);
          if (pf?.origin === "robinhood" && v.blocks !== undefined) awaitFinal({ key: `${p.tx}:${p.logIndex}`, round: storeRound(p), feedId: pf.feedId, pool: pf.pool, blocks: v.blocks, since: ctx.now() });
          return true;
        };
        const judge = async (p: PostedRound, pf: ListedPoolFeed): Promise<PoolVerdict> => {
          try {
            return await poolVerdict(ctx, d, chain, pf, p, byFeed.get(p.feed) ?? []);
          } catch (err) {
            return { kind: "retry", why: `a read failed: ${errorMessage(err)}` };
          }
        };
        const pass = (p: PostedRound, why: string) => {
          out.passed.push(`${short(p.feed)}#${p.n}`);
          if (!auditor) return;
          ctx.alerts.error({
            headline: `the watchdog could not recompute a memecoin pool round for ${Math.round(RETRY_PAGE_MS / 60_000)} minutes`,
            what: `Round ${p.n} on pool feed ${p.feed} (observed at ${p.observedAt}, ref ${p.ref}): ${why}. The watchdog checks every other round as it comes; this one stays unchecked.`,
            users: "None yet: the round may be right. It is the one round the sentinel has not looked at.",
            todo: "Check it by hand: the signer's pool log (/v1/pool-log) and the pool's history at its marks. If it is wrong, use the guardian's instant pause and signer removal from the Ledger.",
          });
        };
        /** Rounds set aside by this run's fresh checks: read again from the next run on. */
        const asideNow = new Set<string>();
        /** A round to read again on its own (never holding the scan); past ASIDE_MAX the oldest is passed, paged. */
        const setAside = (p: PostedRound, why: string, since = ctx.now()) => {
          const key = `${p.tx}:${p.logIndex}`;
          asideNow.add(key);
          if (aside.some((a) => a.key === key)) return;
          aside.push({ key, round: storeRound(p), since, why });
          while (aside.length > ASIDE_MAX) {
            const a = aside.shift()!;
            pass(loadRound(a.round), `${a.why} (dropped from the ${ASIDE_MAX} rounds waiting to be read again)`);
          }
        };
        /** Whether a feed is the SignerSet's own deployment (its owner, and its address predictFeed's of its own values); null when it does not read now. */
        const isOurs = async (feed: Address): Promise<boolean | null> => {
          const k = feed.toLowerCase();
          const known = ours.get(k);
          if (known !== undefined) return known;
          let verdict: boolean;
          try {
            const facts = await chain.feed(feed, ctx.signal);
            const reads = d.elysium(ctx);
            if (facts.owner.toLowerCase() !== d.signerSet.toLowerCase()) verdict = false;
            else if (!reads.description || !reads.signerSet) return null;
            else {
              const description = await reads.description(feed, ctx.signal);
              verdict = (await reads.signerSet.predictFeed(d.signerSet, facts.source, facts.decimals, description, ctx.signal)).toLowerCase() === k;
            }
          } catch {
            return null; // not read now: held as unsure, read again
          }
          if (ours.size > 4_096) ours.clear();
          ours.set(k, verdict);
          return verdict;
        };

        // 1. the posts since the cursor, window by window, the cursor saved past each: the fresh checks come first
        let at: Cursor = cursor;
        let behind = false;
        const first = cursor.logIndex === Number.MAX_SAFE_INTEGER ? cursor.block + 1 : cursor.block;
        const started = ctx.now();
        for (let from = first; from <= to; ) {
          if (from > first && ctx.now() - started >= WATCH_BUDGET_MS) {
            behind = true;
            break;
          }
          const end = Math.min(to, from + WATCH_WINDOW_BLOCKS - 1);
          const rounds = (await chain.posted(null, from, end)).filter((p) => p.block > cursor.block || p.logIndex > cursor.logIndex);
          for (const p of rounds) {
            const pf = pools.get(p.feed);
            if (!pf) {
              // a feed no market reads and the Registry does not list yet: held until it lists (its listing round), when
              // the SignerSet deployed it (or as unsure, when that does not read now)
              if (!byFeed.has(p.feed)) {
                const mine = await isOurs(p.feed);
                if (mine !== false) {
                  const k = p.feed.toLowerCase();
                  held[k] = [...(held[k] ?? []), { ...storeRound(p), ...(mine === null ? { unsure: true as const } : {}) }].slice(-HELD_PER_FEED);
                }
              }
              continue;
            }
            const v = await judge(p, pf);
            if (v.kind === "retry") setAside(p, v.why);
            else if (!(await settle(p, v))) setAside(p, `the brake did not hold: ${"why" in v ? v.why : ""}`);
          }
          at = { block: end, logIndex: Number.MAX_SAFE_INTEGER };
          ctx.kv.setJson(keys.cursor, at);
          from = end + 1;
        }

        // 2. the rounds set aside, each read again on its own; past RETRY_PAGE_MS one that still does not read is passed
        for (const a of [...aside]) {
          if (asideNow.has(a.key)) continue;
          const p = loadRound(a.round);
          const pf = pools.get(p.feed);
          const drop = () => aside.splice(aside.indexOf(a), 1);
          if (!pf) {
            drop();
            continue;
          }
          const v = await judge(p, pf);
          if (v.kind === "retry") {
            if (ctx.now() - a.since >= RETRY_PAGE_MS) {
              drop();
              pass(p, v.why);
              // passed unchecked: a Pons round is proven again from the archive once final (the page says so when there is none)
              if (pf.origin === "robinhood" && d.archive) awaitFinal({ key: a.key, round: a.round, feedId: pf.feedId, pool: pf.pool, blocks: null, since: ctx.now() });
            } else a.why = v.why;
            continue;
          }
          if (await settle(p, v)) drop();
        }

        // 3. rounds held before their feed listed, checked once it has; held past HELD_MS, dropped; an unsure feed's
        // identity read again (a few a run), the feed dropped once it is not the SignerSet's
        let reclassified = 0;
        for (const [feed, rounds] of Object.entries(held)) {
          const pf = [...pools.values()].find((x) => x.feed.toLowerCase() === feed);
          if (!pf) {
            let fresh = rounds.filter((r) => ctx.now() - r.observedAt * 1000 < HELD_MS);
            if (fresh.some((r) => r.unsure) && reclassified < HELD_RECLASSIFY_PER_RUN) {
              reclassified++;
              const mine = await isOurs(feed as Address);
              if (mine === false) fresh = [];
              else if (mine) fresh = fresh.map(({ unsure: _, ...r }) => r);
            }
            if (fresh.length) held[feed] = fresh;
            else delete held[feed];
            continue;
          }
          const left: HeldRound[] = [];
          for (const r of rounds) {
            const { unsure: _, ...stored } = r;
            const p = loadRound(stored);
            const v = await judge(p, pf);
            if (await settle(p, v)) continue;
            // a held round that still does not read once its hour is over is paged and passed
            if (v.kind === "retry" && ctx.now() - p.observedAt * 1000 >= HELD_MS) pass(p, v.why);
            else left.push(r);
          }
          if (left.length) held[feed] = left;
          else delete held[feed];
        }
        // the held rounds stay bounded: unsure feeds first (dropped quietly: likely not the SignerSet's), then the feed
        // whose newest round is oldest, paged
        const heldFeeds = Object.keys(held);
        let unsureDropped = 0;
        if (heldFeeds.length > HELD_FEEDS_MAX) {
          const sure = (k: string) => (held[k]!.some((r) => r.unsure) ? 0 : 1);
          const byAge = heldFeeds.sort((a, b) => sure(a) - sure(b) || (held[a]!.at(-1)?.observedAt ?? 0) - (held[b]!.at(-1)?.observedAt ?? 0));
          for (const k of byAge.slice(0, heldFeeds.length - HELD_FEEDS_MAX)) {
            if (sure(k)) out.evicted.push(`feed ${k}: ${held[k]!.length} round${held[k]!.length === 1 ? "" : "s"} held for its listing`);
            else unsureDropped++;
            delete held[k];
          }
        }

        // 4. Pons rounds once Robinhood Chain's `finalized` passes their marks: after the fresh checks, capped
        const kept = await recheckFinal(ctx, d, recheck, finalHashes, out, auditor);

        // the state, written only when it changed
        if (JSON.stringify(held) !== heldBefore) ctx.kv.setJson(keys.held, held);
        if (JSON.stringify(aside) !== asideBefore) ctx.kv.setJson(keys.aside, aside);
        if (kept.changed || recheckAdded) ctx.kv.setJson(keys.recheck, kept.list);

        if (auditor) pageFindings(ctx, out);
        const held2 = Object.keys(held).length;
        return {
          note: `${out.ok} pool rounds recompute${out.rechecked ? `, ${out.rechecked} rechecked at Robinhood Chain's finalized` : ""}${out.skipped.length ? `, ${out.skipped.length} paged as not the earliest round` : ""}${out.unchecked.length ? `, ${out.unchecked.length} unchecked` : ""}${aside.length ? `; ${aside.length} round${aside.length === 1 ? "" : "s"} to read again` : ""}${held2 ? `; ${held2} unlisted feed${held2 === 1 ? "" : "s"} held` : ""}${unsureDropped ? ` (${unsureDropped} whose identity did not read dropped)` : ""}${kept.list.length ? `; ${kept.list.length} Pons round${kept.list.length === 1 ? "" : "s"} waiting for finalized` : ""}${out.reorgs.length ? `; ${out.reorgs.length} reorganised mark${out.reorgs.length === 1 ? "" : "s"} paged` : ""}${out.passed.length ? `; passed unchecked: ${out.passed.join(", ")}` : ""}${out.fired.length ? `; FIRED on ${out.fired.join(", ")}` : ""}${out.wouldFire.length ? `; would fire on ${out.wouldFire.join(", ")} (DRY_RUN: nothing sent)` : ""}${out.notFired.length ? `; the sentinel did NOT fire on ${out.notFired.join(", ")}` : ""}${behind ? `; read to block ${at.block} of ${to}, the next run goes on` : ""}`,
        };
      },
    },
  ];
}

/** The keeper box's pages for a run's findings that fire nothing: unchecked rounds, rounds past the earliest, reorganised marks, evicted listing rounds. */
function pageFindings(ctx: ChoreContext, out: { unchecked: string[]; skipped: string[]; reorgs: string[]; evicted: string[] }): void {
  const list = (xs: string[]) => `${xs.slice(0, 6).join("; ")}${xs.length > 6 ? `; and ${xs.length - 6} more` : ""}`;
  if (out.unchecked.length) {
    ctx.alerts.error({
      headline: `${out.unchecked.length === 1 ? "a memecoin pool round" : `${out.unchecked.length} memecoin pool rounds`} could not be checked`,
      what: `${list(out.unchecked)}.`,
      users: "None if they are right.",
      todo: "Compare each with the pool's history at its marks and the signer's pool log (/v1/pool-log) on the box that signed it. If one is wrong, use the guardian's instant pause and signer removal from the Ledger.",
    });
  }
  if (out.skipped.length) {
    ctx.alerts.error({
      headline: `${out.skipped.length === 1 ? "a memecoin pool round was" : `${out.skipped.length} memecoin pool rounds were`} not the earliest round the tickets needed`,
      what: `${list(out.skipped)}. Its marks recompute, so the sentinel did not fire (the launch's safety policy pages this rule).`,
      users: "The tickets it filled rode a later round than the rule says, with its own price.",
      todo: "Compare the round with the signer's pool log (/v1/pool-log) and the feed's markets' tickets: a signer that picks among rounds is removed with the guardian's instant signer removal from the Ledger.",
    });
  }
  if (out.reorgs.length) {
    ctx.alerts.error({
      headline: `Robinhood Chain reorganised ${out.reorgs.length === 1 ? "a block a Pons round's mark" : `${out.reorgs.length} blocks Pons rounds' marks`} read`,
      what: `${list(out.reorgs)}. The sentinel did not fire (the launch's safety policy pages a mark's reorganisation found at finalized).`,
      users: "The rounds those marks went into were signed from blocks the chain later replaced: their prices may differ from the chain's.",
      todo: "Recompute the round from the chain's finalized blocks (the watchdog's archive endpoint) and compare; if the price moved, decide with the guardian whether to pause the feed.",
    });
  }
  if (out.evicted.length) {
    ctx.alerts.error({
      headline: `the pool watchdog dropped ${out.evicted.length === 1 ? "a listing round" : `${out.evicted.length} feeds' listing rounds`} held for a listing`,
      what: `${list(out.evicted)}. More SignerSet feeds hold unlisted rounds than the watchdog keeps.`,
      users: "None unless such a feed lists: its listing round is then not checked against the listing rules.",
      todo: "Check which SignerSet feeds posted rounds with no listing (the signers' pool logs), and whether the keeper's listing asks or a lister are posting more than expected.",
    });
  }
}

/** One pool round's verdict (the header's checks, in order). Throws when a read fails (the caller retries it). */
async function poolVerdict(ctx: ChoreContext, d: PoolWatchDeps, chain: WatchChain, pf: ListedPoolFeed, p: PostedRound, markets: readonly Address[]): Promise<PoolVerdict> {
  const structural = poolRoundProblem(p, d.posters);
  if (structural) return { kind: "mismatch", why: structural };
  const T = p.observedAt;
  if (T < 2 * POOL_GRID_S) return { kind: "mismatch", why: `a round at ${T} has no window` };
  const prev = p.n > 1n ? await chain.round(p.feed, p.n - 1n, ctx.signal) : null;
  // the earliest mark: a listed feed's round past the one its tickets needed, paged (never fired on) once its marks
  // recompute (the launch's safety policy)
  let notEarliest: string | null = null;
  if (markets.length && p.block > pf.block && chain.workAt) {
    const work = await chain.workAt(markets, p.block - 1);
    const self = await chain.round(p.feed, p.n, ctx.signal);
    if (self) notEarliest = earliestRoundProblem(T, [...work.values()].map((w) => w.barrier), prev?.observedAt ?? null, self.postedAt);
  }
  // all three marks, recomputed
  let marks: PoolMark[];
  let blocks: { n: string; hash: string }[] | null | undefined;
  if (pf.origin === "solana") {
    const reader = d.sources.solana;
    if (!reader) return { kind: "unchecked", why: "this box reads no Solana ledger" };
    const r = await pumpMarks(reader, pf.pool, T, ctx.signal);
    if ("refused" in r) return r.cause === "rule" ? { kind: "mismatch", why: `the rule refuses it: ${r.refused} (the signer never signs a round its rule refuses)` } : { kind: "retry", why: r.refused };
    marks = r.marks;
  } else {
    const r = await ponsChecked(ctx, d, pf.pool as Hex, T);
    if ("kind" in r) return r;
    marks = r.marks;
    blocks = r.blocks;
  }
  const round = poolReading(T, marks);
  if ("refused" in round) return { kind: "mismatch", why: `its marks give no round: ${round.refused}` };
  if (round.answer !== p.answer) return { kind: "mismatch", why: `its answer is ${p.answer}; its marks (${marks.map((x) => x.tickWad).join(", ")}) give ${round.answer}` };
  if (round.ref !== p.ref) return { kind: "mismatch", why: `its ref is ${p.ref}; its last mark was read at ${round.ref}` };
  // the listing round's pool rules: a round posted at or before the feed's listing
  if (p.block <= pf.block) {
    const reads = d.elysium(ctx);
    if (!reads.description || !reads.code || !reads.signerSet) return { kind: "unchecked", why: "this box reads no feed identity" };
    const facts = await reads.feed(p.feed, ctx.signal);
    const description = await reads.description(p.feed, ctx.signal);
    const code = await reads.code(p.feed, ctx.signal);
    const predicted = await reads.signerSet.predictFeed(d.signerSet, facts.source, facts.decimals, description, ctx.signal);
    const { identity, problems } = poolFeedIdentity(p.feed, { origin: pf.origin, pool: pf.pool }, { code, owner: facts.owner, source: facts.source, decimals: facts.decimals, description, predicted }, { signerSet: d.signerSet });
    if (!identity || problems.length) return { kind: "mismatch", why: `its listing round's feed is not the signer set's for the pool: ${problems.join("; ")}` };
    const v = await listingRefusal(d.sources, pf.origin as RelayedOriginKey, pf.pool, description, T, ctx.signal);
    if ("refused" in v) return v.cause === "rule" ? { kind: "mismatch", why: `its listing round's pool fails the listing rules: ${v.refused}` } : { kind: "retry", why: v.refused };
  }
  if (notEarliest) return { kind: "unverified", why: notEarliest, ...(blocks !== undefined ? { blocks } : {}) };
  return { kind: "ok", ...(blocks !== undefined ? { blocks } : {}) };
}

/**
 * A Pons round's marks, each from a proof checked here: this box's signer's (its follower's), else proven now from
 * Robinhood Chain's endpoint, then the archive; each pair must be the chain's (its hashes at those heights now).
 */
async function ponsChecked(ctx: ChoreContext, d: PoolWatchDeps, id: Hex, T: number): Promise<{ marks: PoolMark[]; blocks: { n: string; hash: string }[] } | PoolVerdict> {
  const rpc = d.sources.robinhood;
  if (!rpc) return { kind: "unchecked", why: "this box reads no Robinhood Chain (ELYSIUM_RH_RPC_URL)" };
  const marks: PoolMark[] = [];
  const blocks: { n: string; hash: string }[] = [];
  for (const m of poolMarks(T)) {
    let proof: PonsMarkProof | null = null;
    const j = d.signer ? await d.signer.ponsMark(id, m, ctx.signal).catch(() => null) : null;
    if (j) {
      const p = ponsMarkOf(j);
      if (!("refused" in verifyMarkProof(p, m, id))) proof = p;
    }
    if (!proof) {
      try {
        proof = await proveMark(rpc, id, m, { maxBack: 8_192n, signal: ctx.signal });
      } catch (err) {
        if (err instanceof MarkNotReady) return { kind: "retry", why: `the mark at ${m}: ${err.message}` };
        // its state gone from the endpoint, and no archive to read it from: unchecked (paged), never held for a retry
        if (!d.archive) return { kind: "unchecked", why: `the mark at ${m} did not prove (${errorMessage(err)}), and this box has no archive endpoint (ELYSIUM_RH_ARCHIVE_RPC_URL) for older state` };
        try {
          proof = await proveMark(d.archive, id, m, { maxBack: 1n << 20n, signal: ctx.signal });
        } catch (err2) {
          return { kind: "retry", why: `the mark at ${m} did not prove, on the archive either: ${errorMessage(err2)}` };
        }
      }
    }
    const v = verifyMarkProof(proof, m, id);
    if ("refused" in v) return { kind: "retry", why: `the mark at ${m}'s proof does not verify: ${v.refused}` };
    for (const b of [proof.block, proof.next]) {
      const h = await hashAt(rpc, b.number, ctx.signal);
      if (h === null) return { kind: "retry", why: `Robinhood Chain's block ${b.number} does not read yet` };
      if (h !== b.hash.toLowerCase()) return { kind: "mismatch", why: `the mark at ${m} reads block ${b.number} as ${b.hash}, but the chain's block there is ${h}` };
      blocks.push({ n: b.number.toString(), hash: b.hash.toLowerCase() });
    }
    marks.push({ m, tickWad: ponsTickWad(v.tick), ref: proof.block.number });
  }
  return { marks, blocks };
}

/**
 * Robinhood Chain's `finalized` recheck of the Pons rounds set aside, after the fresh checks: a round whose marks' blocks
 * are all at or below it is read again (each pair's hashes at those heights, each height read once and kept, at most
 * RECHECK_READS_PER_RUN reads a run; or, for a round not checked at the time, its marks proven again from the archive, at
 * most RECHECK_PROOFS_PER_RUN a run, and the round recomputed). A block the chain replaced is paged (the launch's safety
 * policy: a mark's reorganisation found at finalized fires nothing); a recomputed mismatch of a round proven again is
 * paged likewise. Returns the rounds still waiting, and whether the list changed.
 */
async function recheckFinal(
  ctx: ChoreContext,
  d: PoolWatchDeps,
  list: Recheck[],
  finalHashes: Map<string, string>,
  out: { rechecked: number; unchecked: string[]; reorgs: string[] },
  auditor: boolean,
): Promise<{ list: Recheck[]; changed: boolean }> {
  const rpc = d.sources.robinhood;
  if (!rpc || !list.length) return { list, changed: false };
  let finalized: bigint | null;
  try {
    finalized = await rhFinalized(rpc, ctx.signal);
  } catch {
    return { list, changed: false };
  }
  if (finalized === null) return { list, changed: false };
  const kept: Recheck[] = [];
  let changed = false;
  let reads = 0;
  let proofs = 0;
  /** The chain's hash at height `n` at finalized, read once (kept), or null when it does not read; undefined past the run's budget. */
  const hashOf = async (n: string): Promise<string | null | undefined> => {
    const known = finalHashes.get(n);
    if (known) return known;
    if (reads >= RECHECK_READS_PER_RUN) return undefined;
    reads++;
    const h = (await hashAt(rpc, BigInt(n), ctx.signal).catch(() => null)) ?? (d.archive ? await hashAt(d.archive, BigInt(n), ctx.signal).catch(() => null) : null);
    if (h) {
      if (finalHashes.size > 8_192) finalHashes.clear();
      finalHashes.set(n, h);
    }
    return h;
  };
  for (const e of list) {
    const p = loadRound(e.round);
    const giveUp = () => {
      if (ctx.now() - e.since < RECHECK_GIVE_UP_MS) return false;
      changed = true;
      if (auditor) out.unchecked.push(`feed ${p.feed} round ${p.n} (at ${p.observedAt}): not rechecked at Robinhood Chain's finalized within ${RECHECK_GIVE_UP_MS / 3_600_000} h`);
      return true;
    };
    try {
      if (e.blocks) {
        const top = e.blocks.reduce((a, b) => (BigInt(b.n) > a ? BigInt(b.n) : a), 0n);
        if (top > finalized) {
          kept.push(e);
          continue;
        }
        const bad: string[] = [];
        let unread = false;
        let later = false;
        for (const b of e.blocks) {
          const h = await hashOf(b.n);
          if (h === undefined) later = true;
          else if (h === null) unread = true;
          else if (h !== b.hash.toLowerCase()) bad.push(`block ${b.n} was ${b.hash} when the round was checked and is ${h} at finalized`);
        }
        if (bad.length) {
          out.reorgs.push(`feed ${p.feed} round ${p.n} (at ${p.observedAt}): ${bad.join("; ")}`);
          changed = true;
          continue;
        }
        if (later || unread) {
          if (!giveUp()) kept.push(e);
          continue;
        }
        out.rechecked++;
        changed = true;
        continue;
      }
      // not checked at the time: proven again from the archive once its marks are final
      if (!d.archive) {
        changed = true;
        if (auditor) out.unchecked.push(`feed ${p.feed} round ${p.n} (at ${p.observedAt}): not checked at the time, and this box has no archive endpoint (ELYSIUM_RH_ARCHIVE_RPC_URL) to prove its marks again`);
        continue;
      }
      if (proofs >= RECHECK_PROOFS_PER_RUN) {
        kept.push(e);
        continue;
      }
      proofs++;
      const marks: PoolMark[] = [];
      let late = false;
      for (const m of poolMarks(p.observedAt)) {
        const proof = await proveMark(d.archive, e.pool as Hex, m, { maxBack: 1n << 20n, signal: ctx.signal });
        if (proof.next.number > finalized) late = true;
        marks.push({ m, tickWad: ponsTickWad(proof.tick), ref: proof.block.number });
      }
      if (late) {
        kept.push(e);
        continue;
      }
      changed = true;
      const round = poolReading(p.observedAt, marks);
      const why = "refused" in round ? `its marks give no round: ${round.refused}` : round.answer !== p.answer ? `its answer is ${p.answer}; its marks proven at Robinhood Chain's finalized give ${round.answer}` : round.ref !== p.ref ? `its ref is ${p.ref}; its last mark was read at ${round.ref}` : null;
      if (why) out.reorgs.push(`feed ${p.feed} round ${p.n} (at ${p.observedAt}), proven again at finalized: ${why}`);
      else out.rechecked++;
    } catch {
      if (!giveUp()) kept.push(e);
    }
  }
  return { list: kept, changed };
}
