// The watchdog (docs/decisions.md, "Signers"; the Solana line's "Sentinel" and "Watchdog" rows: "a watchdog recomputes
// every posted reading and fires the sentinel on any mismatch"). Every round posted to a feed the markets read is checked
// once, in chain order, from the feeds' Posted events (a cursor in kv, past the safe head only), against its source:
//
// - a round posted by a poster neither box's signer signs for (each signs only for its own box's keeper) is a mismatch
//   whatever its value: a signing key signed for someone else;
// - a stock round: its flags follow the rule whoever signed it (CLOSURE only on an Ondo token; no unknown bit). One this
//   box's keeper posted must be in this box's signer's audit log with the same answer, time and flags (and a CLOSURE
//   matching the gap the log records; a STEP checked against the evidence it logged, by the signer's own rule, paged
//   where the answer is not certain). Any other is compared with this box's own Jupiter sample at the same blockId (two
//   signers reading Jupiter's answer for one blockId get the same answer), and its observedAt with that blockId's block
//   time on Solana's ledger: another answer or time, or a blockId with no block, is a mismatch (a blockId the node asked
//   has not confirmed yet is read again, never taken for one with no block: E4 fix round 5). A STEP round this box's
//   own signer key signed (the post's own signatures name it) that its signer's log does not hold is a mismatch: the
//   signer logs before it answers, synced to disk, so the key signed outside it (paged instead while the log holds none
//   of the feed's rounds before it). A STEP another key signed is accepted when the issuer's data shows an action from
//   the feed's round before it, else paged as unverified. A round this box never sampled cannot be checked: the keeper
//   box pages it and moves on. Both boxes' samplers take a token every 2 s from its threshold on (keeper/relay.ts names
//   the open thresholds to its signer on both boxes, the standby's from the threshold too: E4 fix round 5), so a
//   ticket's round the other box signed is usually among this box's samples; a listing round, which no threshold
//   announces, is only when this box happened to sample that blockId as well;
// - a copied Chainlink round: CLOSURE is a mismatch (every crypto feed is Crypto class); its answer and observedAt must
//   equal the round of that id this box's signer observed on the Solana feed account (unchecked, paged, when it never
//   saw that round); a STEP across a round this box saw move the price is a mismatch (the copy policy sets STEP only when
//   none was skipped), and one across rounds it missed is paged as unverified; a round repeating the last answer (a held
//   price the relay does not copy) is paged;
// - a HYPE/USD round (the display feed, docs/decisions.md "HYPE/USD"; no market reads it): flags 0 and a ref that is its
//   observation time in milliseconds, and its answer inside a Hyperliquid 1-minute candle its mid can come from (the
//   minutes its fetch spans, widened by the clock gate: two across a minute's end), [low, high] widened by 1%. A miss is
//   read again HYPE_RECHECK_S later (the candle may still have been forming) and fires only if
//   it still misses; a candle that does not read is read again until RETRY_PAGE_MS, then paged and passed. Such a round
//   is set aside (kv "watchdog.hype", at most HYPE_ASIDE_MAX) and read again on its own each run, while the scan goes on
//   to every feed's later rounds: no market reads HYPE/USD, so no market's check waits on it. A round older than
//   Hyperliquid's candle history (its 5,000 newest 1-minute candles, CANDLE_HISTORY_MS) is unchecked at once and paged:
//   its candle will never be served, so reading it again only holds the round.
//
// On a mismatch it fires the sentinel: the signers that signed the round are removed (recovered from the post's own
// signatures over its EIP-712 digest, in the posting transaction), and new mints pause everywhere (ELYSIUM_WATCHDOG_PAUSE
// global, the default) or on the feed's markets. A fire that did not happen (no sentinel key on this box, a send that
// failed) is paged as such, with what the guardian must do from the Ledger, and the round is checked again on the next
// run: a round counts as checked only once its brake holds. A round that keeps failing to read for RETRY_PAGE_MS is paged
// and passed, so the feed's later rounds are still checked. Only the keeper box holds the sentinel key: the API box's
// watchdog pages what it finds.
//
// Under DRY_RUN the sentinel only logs. The watchdog then pages what it would have fired, never that a brake holds, and
// keeps its place apart (WATCH_DRY_KV): a dry run counts a round it would have fired on as checked, so sharing the live
// cursor (cli.ts keeper-once runs on the unit's own kv; a box runs dry before it goes live) would let the live watchdog
// skip it. A dry run starts from the live cursor when that is further on, so it reads again nothing the live one checked.

import { ELYSIUM_HYPE_USD } from "@sagitta/config/elysium";
import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";
import { accountOfSource, answerTickWad, HYPE_USD, marketAbi, postDigest, READING_FLAGS, registryAbi, relayedFeedAbi, short, signerSetAbi, unpackSignatures } from "@sagitta/sdk";
import { type Address, decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, type Hex, recoverAddress, toEventSelector } from "viem";
import { errorMessage } from "../log";
import type { BoundRpc } from "../rpc/logs";
import { corporateAction, loggedMultiplier, loggedStep, MultiplierUnknown, recheckLogged, WalkStopped, type IssuerReader, type Recheck } from "../signer/actions";
import type { ElysiumReads } from "../signer/chain";
import { CLOCK_GATE_MS } from "../signer/clock";
import type { SignerApi } from "../signer/client";
import { CANDLE_HISTORY_MS, type Candle, HYPE_FETCH_MAX_MS, inCandle } from "../signer/hyperliquid";
import type { AuditEntry } from "../signer/protocol";
import { closureExpected, isOndo, stockAnchors } from "../signer/service";
import type { Chore, ChoreContext } from "./loop";
import { firedWords, held, pauseTarget, SCOPE, type Fired, type Sentinel } from "./sentinel";

/** RelayedFeed's Posted(roundId indexed, answer, observedAt, ref, flags, poster indexed). */
export const POSTED = toEventSelector(relayedFeedAbi.find((x) => x.type === "event" && x.name === "Posted")!);
/** A round that keeps failing to read this long is paged and passed. */
export const RETRY_PAGE_MS = 5 * 60_000;
/** Blocks below the head the scan stops at. */
export const WATCH_SAFE_LAG = 20;
/** Blocks one run reads at most. */
export const WATCH_MAX_BLOCKS = 200_000;
/** Blocks per window: a window's rounds are checked, and the cursor saved past it, before the next window is read. */
export const WATCH_WINDOW_BLOCKS = 20_000;
/** No window starts once a run has gone on this long (its chore's timeout is 120 s): the next run goes on from the cursor. */
export const WATCH_BUDGET_MS = 60_000;
/** A HYPE/USD round outside its candle is read again this long after the first miss, and fires only if it still misses. */
export const HYPE_RECHECK_S = ELYSIUM_HYPE_USD.recheckS;
/**
 * HYPE/USD rounds set aside at most (each read again every run, one candle read each). With the list full, the next
 * HYPE/USD round to read again holds the scan until one settles, as every other round's read does.
 */
export const HYPE_ASIDE_MAX = 32;
/**
 * A HYPE/USD round observed this close to the end of Hyperliquid's candle history is unchecked at once: its candle could
 * leave the history before the round is read again.
 */
export const HYPE_CANDLE_EDGE_MS = 10 * 60_000;

/** One Posted event, decoded. */
export interface PostedRound {
  readonly feed: Address;
  readonly n: bigint;
  readonly answer: bigint;
  readonly observedAt: number;
  readonly ref: bigint;
  readonly flags: number;
  readonly poster: Address;
  readonly block: number;
  readonly logIndex: number;
  readonly tx: Hex;
}

export interface WatchChain extends Pick<ElysiumReads, "feed" | "round"> {
  /** The chain head (block number). */
  head(): Promise<number>;
  /** The Posted events of `feeds` (null: of every feed) in [from, to], in chain order. */
  posted(feeds: readonly Address[] | null, from: number, to: number): Promise<PostedRound[]>;
  /** A transaction's sender and input, or null when it does not read. */
  tx(hash: Hex): Promise<{ from: Address; input: Hex } | null>;
  /**
   * needsWork() of each market at block `block` (the pool watchdog's earliest-mark check); a market with no code there
   * (listed after it) reads as no barrier. Optional.
   */
  workAt?(markets: readonly Address[], block: number): Promise<Map<Address, { barrier: number }>>;
}

export interface WatchdogDeps {
  readonly role: "primary" | "standby";
  readonly sentinel: Sentinel;
  /** This box's signer (its log, samples and Chainlink observations), or null. */
  readonly signer: SignerApi | null;
  readonly pause: "global" | "market";
  readonly chain: (ctx: ChoreContext) => WatchChain;
  /** The feeds the markets read, each with its markets (the relay's sources). */
  readonly feeds: (ctx: ChoreContext) => Promise<ReadonlyMap<Address, readonly Address[]>>;
  /** The posters the deployment's signers sign for (this box's keeper and the other box's): any other poster fires. */
  readonly posters: readonly Address[];
  readonly chainId: number;
  /** The first block a round can be in (the deployment's). */
  readonly fromBlock: number;
  /** A stock mint's issuer data and Solana's block times (STEP rechecks, a round's time), or null: those checks page. */
  readonly issuer: IssuerReader | null;
  /** Hyperliquid's 1-minute candles (signer/hyperliquid.ts fetchCandleAt), or null: a HYPE/USD round pages as unchecked. */
  readonly hype?: { candle(atMs: number, signal?: AbortSignal): Promise<Candle | null> } | null;
}

/** What the watchdog found of one round ("unverified": a flag it could neither confirm nor refute). */
export type Verdict =
  | { kind: "ok" }
  | { kind: "retry"; why: string; progress?: string }
  | { kind: "recheck"; why: string }
  | { kind: "unchecked"; why: string }
  | { kind: "unverified"; why: string }
  | { kind: "mismatch"; why: string };

/** A stock round's flags against the rule, whoever signed it: why not, or null. STEP passes here; the issuer's data decides it. */
export function stockFlagsWrong(mint: string, flags: number): string | null {
  if (flags & ~(READING_FLAGS.CLOSURE | READING_FLAGS.STEP)) return `it carries unknown flags (${flags})`;
  if (flags & READING_FLAGS.CLOSURE && !isOndo(mint)) return "it carries CLOSURE on a token whose issuer trades around the clock";
  return null;
}

/** A copied round's flags against the copy policy: why not, or null (STEP is checked against the rounds between). */
export function copiedFlagsWrong(flags: number): string | null {
  if (flags & ~READING_FLAGS.STEP) return flags & READING_FLAGS.CLOSURE ? "a crypto feed's round carries CLOSURE" : `it carries unknown flags (${flags})`;
  return null;
}

/** The unpause commands one fire's alert prints in full (each about 210 characters); the rest by address. */
const UNDO_UNPAUSE_MAX = 8;

/**
 * The timelock commands that undo a fire once its cause is understood, as its alert prints them (safe.ts op, each a
 * Ledger signature): a removed signer put back (SignerSet.addSigner; a replacement key the same way, once its box runs
 * it), and the pause lifted (Registry.unpause, everywhere or on each of the feed's markets).
 */
export function undoCommands(chainId: number, removed: readonly Address[], pause: "global" | "market", markets: readonly Address[], feedId?: Hex): string[] {
  const op = (to: string, call: Hex) => `cd contracts && bun ../scripts/staging/safe.ts op schedule --chain ${chainId}${to} --call ${call.toLowerCase()}`;
  const unpause = (scope: "global" | "market" | "feed", m?: Address | Hex) => op("", encodeFunctionData({ abi: registryAbi, functionName: "unpause", args: [SCOPE[scope], pauseTarget(scope, m)] }));
  const out = removed.map((s) => `if its key is sound, put ${s} back: ${op(" --to signerSet", encodeFunctionData({ abi: signerSetAbi, functionName: "addSigner", args: [s] }))}`);
  if (pause === "global") out.push(`lift the pause: ${unpause("global")}`);
  else if (feedId) out.push(`lift the pool feed's pause (every market on it): ${unpause("feed", feedId)}`);
  else {
    out.push(...markets.slice(0, UNDO_UNPAUSE_MAX).map((m) => `lift market ${m}'s pause: ${unpause("market", m)}`));
    if (markets.length > UNDO_UNPAUSE_MAX) out.push(`the same for ${markets.length - UNDO_UNPAUSE_MAX} more market(s), each with its own address: ${markets.slice(UNDO_UNPAUSE_MAX).join(", ")}`);
  }
  return out;
}

/** The signers of a post: each signature in its calldata recovered over the round's digest for its sender. */
export async function signersOfPost(p: PostedRound, tx: { from: Address; input: Hex }, chainId: number): Promise<Address[]> {
  const { functionName, args } = decodeFunctionData({ abi: relayedFeedAbi, data: tx.input });
  if (functionName !== "post") throw new Error("the transaction is not a direct post to the feed");
  const [answer, observedAt, ref, flags, sigs] = args as readonly [bigint, number, bigint, number, Hex];
  const digest = postDigest({ feed: p.feed, chainId, answer, observedAt, ref, flags, poster: tx.from });
  return Promise.all(unpackSignatures(sigs).map((signature) => recoverAddress({ hash: digest, signature })));
}

/**
 * A STEP round this box's signer's log does not hold, signed by this box's own key (recovered from the post's own
 * signatures): a mismatch when the log holds this feed's rounds from before it (the key signed outside the signer
 * process, which logs before it answers), unverified when it holds none (a log begun since cannot tell); null when
 * another key signed it. Throws when the posting transaction or the log does not read.
 */
async function ownKeyUnlogged(ctx: Pick<ChoreContext, "signal">, chain: WatchChain, signer: SignerApi, local: string, p: PostedRound, chainId: number): Promise<Verdict | null> {
  const tx = await chain.tx(p.tx);
  if (!tx) throw new Error(`the posting transaction ${p.tx} did not read`);
  const who = (await signersOfPost(p, tx, chainId)).map((s) => s.toLowerCase());
  if (!who.includes(local)) return null;
  const kept = await signer.log(p.feed, undefined, ctx.signal);
  if (kept.some((x) => BigInt(x.ref) < p.ref)) {
    return { kind: "mismatch", why: `it carries STEP and this box's signer key ${local} signed it, but the signer's log, which holds this feed's rounds before it, has no entry for it: the key signed outside the signer process` };
  }
  return { kind: "unverified", why: `it carries STEP and this box's signer key ${local} signed it, but the signer's log holds none of this feed's rounds before it (a log begun since?), so it cannot tell whether the key signed outside the signer process` };
}

type Cursor = { block: number; logIndex: number };
type Retry = { at: string; since: number; why: string; progress?: string };
/** A PostedRound as kv keeps it (its bigints as decimal strings). */
type StoredRound = Omit<PostedRound, "n" | "answer" | "ref"> & { n: string; answer: string; ref: string };
/**
 * A HYPE/USD round set aside: outside its candle (read again HYPE_RECHECK_S after `missedSince`), or its candle not
 * read (passed once RETRY_PAGE_MS has gone by since `retrySince`).
 */
type Aside = { key: string; round: StoredRound; missedSince: number | null; retrySince: number | null; why: string };

const storeRound = (p: PostedRound): StoredRound => ({ ...p, n: p.n.toString(), answer: p.answer.toString(), ref: p.ref.toString() });
const loadRound = (s: StoredRound): PostedRound => ({ ...s, n: BigInt(s.n), answer: BigInt(s.answer), ref: BigInt(s.ref) });

/** The watchdog's place in kv: its cursor, the round it reads again, the HYPE/USD rounds set aside. */
export const WATCH_KV = { cursor: "watchdog.cursor", retry: "watchdog.retry", hype: "watchdog.hype" } as const;
/** A dry run's own place (DRY_RUN): never the live one's, which a round it only logged a fire on must not move. */
export const WATCH_DRY_KV = { cursor: "watchdog.dry-run.cursor", retry: "watchdog.dry-run.retry", hype: "watchdog.dry-run.hype" } as const;

/** The cursor further on: by block, then log index (MAX_SAFE_INTEGER: past the whole block). */
const furthest = (a: Cursor | undefined, b: Cursor | undefined): Cursor | undefined =>
  !a ? b : !b ? a : a.block !== b.block ? (a.block > b.block ? a : b) : a.logIndex >= b.logIndex ? a : b;

export function watchdogChores(d: WatchdogDeps): Chore[] {
  return [
    {
      name: "watchdog",
      lane: "watchdog",
      everyMs: 30_000,
      timeoutMs: 120_000,
      async run(ctx: ChoreContext) {
        const chain = d.chain(ctx);
        const byFeed = await d.feeds(ctx);
        const feeds = [...byFeed.keys()];
        // a dry run's place is its own, from the live cursor when that is further on (WATCH_DRY_KV)
        const keys = ctx.dryRun ? WATCH_DRY_KV : WATCH_KV;
        const cursor = furthest(ctx.kv.getJson<Cursor>(keys.cursor), ctx.dryRun ? ctx.kv.getJson<Cursor>(WATCH_KV.cursor) : undefined) ?? {
          block: d.fromBlock - 1,
          logIndex: Number.MAX_SAFE_INTEGER,
        };
        const head = await chain.head();
        const to = Math.min(head - WATCH_SAFE_LAG, cursor.block + WATCH_MAX_BLOCKS);
        const aside = ctx.kv.getJson<Aside[]>(keys.hype) ?? [];
        const scanning = feeds.length > 0 && to > cursor.block;
        if (!scanning && !feeds.length && to > cursor.block) ctx.kv.setJson(keys.cursor, { block: to, logIndex: Number.MAX_SAFE_INTEGER });
        const idle = feeds.length ? "no new block" : "no relayed feed is read by a market";
        if (!scanning && !aside.length) return { note: idle };
        const retry = ctx.kv.getJson<Retry | null>(keys.retry);
        const local = d.signer ? await d.signer.health(ctx.signal).then((h) => h.signer.toLowerCase(), () => null) : null;
        const auditor = d.role === "primary";
        const facts = new Map<Address, Awaited<ReturnType<WatchChain["feed"]>>>();
        let ok = 0;
        let at: Cursor = cursor;
        const unchecked: string[] = [];
        const unverified: string[] = [];
        const fired: string[] = [];
        const wouldFire: string[] = [];
        const notFired: string[] = [];
        const passed: string[] = [];
        let stopped = false;
        let behind = false;
        let full = false;

        /** A round's verdict; a read that throws asks for a retry. */
        const judge = async (p: PostedRound, missedSince: number | null): Promise<Verdict> => {
          try {
            if (!facts.has(p.feed)) facts.set(p.feed, await chain.feed(p.feed, ctx.signal));
            return await verdict(ctx, d, chain, facts.get(p.feed)!, p, local, missedSince);
          } catch (err) {
            return { kind: "retry", why: `a read failed: ${errorMessage(err)}` };
          }
        };
        /** A round that would not read for RETRY_PAGE_MS: paged (the keeper box) and passed. */
        const pass = (p: PostedRound, why: string) => {
          if (auditor) {
            ctx.alerts.error({
              headline: `the watchdog could not recompute a posted round for ${Math.round(RETRY_PAGE_MS / 60_000)} minutes`,
              what: `Round ${p.n} on feed ${p.feed} (observed at ${p.observedAt}, ref ${p.ref}): ${why}. The watchdog moves on to the later rounds; this one stays unchecked.`,
              users: "None yet: the round may be right. It is the one round the sentinel has not looked at.",
              todo: "Check it by hand: the signer's log (/v1/log) and the source at that ref. If it is wrong, use the guardian's instant pause and signer removal from the Ledger.",
            });
          }
          passed.push(`${short(p.feed)}#${p.n}`);
        };
        /**
         * Fires the sentinel on a round that does not recompute (fireOnRound): true once the brake holds, or once a dry
         * run logged what it would send (the round then counts as checked, a dry run's in its own place), false when it
         * did not (it is checked, and fired on, again next run).
         */
        const fire = async (p: PostedRound, why: string): Promise<boolean> => {
          const out = await fireOnRound(ctx, d, chain, p, why, byFeed.get(p.feed) ?? []);
          if (out === "dry") wouldFire.push(short(p.feed));
          else if (out === "not") notFired.push(short(p.feed));
          else fired.push(short(p.feed));
          return out !== "not";
        };
        /** A verdict that fires nothing and asks for nothing more, counted. */
        const tally = (p: PostedRound, v: Verdict) => {
          if (v.kind === "ok") ok++;
          else if (v.kind === "unchecked") unchecked.push(`feed ${p.feed} round ${p.n} (ref ${p.ref}): ${v.why}`);
          else if (v.kind === "unverified") unverified.push(`feed ${p.feed} round ${p.n} (ref ${p.ref}): ${v.why}`);
        };
        /**
         * A HYPE/USD round's verdict: the entry it stays aside as, or null once it is settled (checked, fired on with the
         * brake holding, or passed after RETRY_PAGE_MS unread).
         */
        const settleHype = async (key: string, p: PostedRound, v: Verdict, prev: Aside | null): Promise<Aside | null> => {
          const now = ctx.now();
          const keep = (patch: Partial<Aside>): Aside => ({ key, round: storeRound(p), missedSince: prev?.missedSince ?? null, retrySince: prev?.retrySince ?? null, why: "why" in v ? v.why : "", ...patch });
          if (v.kind === "recheck") return keep({ missedSince: prev?.missedSince ?? now, retrySince: null });
          if (v.kind === "retry") {
            // a read that failed keeps the first miss's time: the round fires once it reads and still misses
            const since = prev?.retrySince ?? now;
            if (now - since < RETRY_PAGE_MS) return keep({ retrySince: since });
            pass(p, v.why);
            return null;
          }
          if (v.kind === "mismatch") return (await fire(p, v.why)) ? null : keep({});
          tally(p, v);
          return null;
        };

        // the HYPE/USD rounds set aside, each read again on its own before the scan: none of them holds it
        const kept: Aside[] = [];
        for (const a of aside) {
          const p = loadRound(a.round);
          const next = await settleHype(a.key, p, await judge(p, a.missedSince), a);
          if (next) kept.push(next);
        }
        const saveAside = () => ctx.kv.setJson(keys.hype, kept);
        saveAside();
        // window by window, the cursor saved past each: a run cut short (its deadline, on a slow endpoint far behind the
        // deployment's first block) keeps every window it checked, and once the run has gone on for WATCH_BUDGET_MS no
        // window starts (the first always does, so every run moves on)
        const first = cursor.logIndex === Number.MAX_SAFE_INTEGER ? cursor.block + 1 : cursor.block;
        const started = ctx.now();
        scan: for (let from = first; scanning && from <= to; ) {
          if (from > first && ctx.now() - started >= WATCH_BUDGET_MS) {
            behind = true;
            break;
          }
          const end = Math.min(to, from + WATCH_WINDOW_BLOCKS - 1);
          const rounds = (await chain.posted(feeds, from, end)).filter((p) => p.block > cursor.block || p.logIndex > cursor.logIndex);
          for (const p of rounds) {
            const key = `${p.tx}:${p.logIndex}`;
            // a HYPE/USD round already set aside (the scan restarted behind it) is read again on its own
            if (kept.some((a) => a.key === key)) continue;
            const v = await judge(p, null);
            if (facts.get(p.feed)?.source.toLowerCase() === HYPE_USD.source.toLowerCase()) {
              // HYPE/USD is display only: a round to read again is set aside, so the market feeds' later rounds are
              // checked now, not a minute (or, with no candle, five) later
              const a = await settleHype(key, p, v, null);
              if (retry?.at === key) ctx.kv.setJson(keys.retry, null);
              if (!a) continue;
              if (kept.length >= HYPE_ASIDE_MAX) {
                full = true;
                at = { block: p.block, logIndex: p.logIndex - 1 };
                stopped = true;
                break scan; // no room: read from this round again once a round set aside settles
              }
              kept.push(a);
              continue;
            }
            if (v.kind === "retry") {
              const same = retry?.at === key;
              const moving = same && v.progress !== undefined && retry!.progress !== v.progress;
              const since = same && !moving ? retry!.since : ctx.now();
              if (ctx.now() - since < RETRY_PAGE_MS) {
                ctx.kv.setJson(keys.retry, { at: key, since, why: v.why, ...(v.progress !== undefined ? { progress: v.progress } : {}) } satisfies Retry);
                at = { block: p.block, logIndex: p.logIndex - 1 };
                stopped = true;
                break scan; // read again next run, from this round
              }
              pass(p, v.why);
              ctx.kv.setJson(keys.retry, null);
              continue;
            }
            if (retry?.at === key) ctx.kv.setJson(keys.retry, null);
            if (v.kind === "mismatch") {
              if (!(await fire(p, v.why))) {
                at = { block: p.block, logIndex: p.logIndex - 1 };
                stopped = true;
                break scan; // the brake did not hold: checked, and fired on, again next run
              }
              continue;
            }
            tally(p, v);
          }
          at = { block: end, logIndex: Number.MAX_SAFE_INTEGER };
          saveAside();
          ctx.kv.setJson(keys.cursor, at);
          from = end + 1;
        }
        if (stopped) {
          saveAside();
          ctx.kv.setJson(keys.cursor, at);
        }
        if (unchecked.length && auditor) {
          ctx.alerts.error({
            headline: `${unchecked.length === 1 ? "a posted round" : `${unchecked.length} posted rounds`} could not be checked`,
            what: `${unchecked.slice(0, 6).join("; ")}${unchecked.length > 6 ? `; and ${unchecked.length - 6} more` : ""}. The watchdog compares a round with this box's signer's log or its own observation of the source, and had neither.`,
            users: "None if they are right: their flags passed the rule.",
            todo: "Compare each with the source (Jupiter's price history around its blockId, the Chainlink round, Hyperliquid's HYPE price) or the other box's signer's log (/v1/log). If one is wrong, use the guardian's instant pause and signer removal from the Ledger.",
          });
        }
        if (unverified.length && auditor) {
          ctx.alerts.error({
            headline: `${unverified.length === 1 ? "a posted round's flags" : `${unverified.length} posted rounds' flags`} could not be verified`,
            what: `${unverified.slice(0, 6).join("; ")}${unverified.length > 6 ? `; and ${unverified.length - 6} more` : ""}. The sentinel did not fire.`,
            users: "None if the flag is right. On a STEP round a move of 2,000 ticks or more applies unpaid.",
            todo: "Check each against the issuer's corporate-action notices or the Chainlink rounds between, and the signer's log (/v1/log) on the box that signed it. If a flag is wrong, use the guardian's instant pause and signer removal from the Ledger.",
          });
        }
        const setAside = kept.length ? `; ${kept.length} HYPE/USD round${kept.length === 1 ? "" : "s"} set aside to read again` : "";
        return {
          note: `${ok} rounds recompute${unchecked.length ? `, ${unchecked.length} unchecked` : ""}${unverified.length ? `, ${unverified.length} unverified` : ""}${stopped && !notFired.length && !full ? ", a round to retry" : ""}${setAside}${full ? `; the scan waits at a HYPE/USD round for room among the ${HYPE_ASIDE_MAX} set aside` : ""}${passed.length ? `; passed after ${RETRY_PAGE_MS / 60_000} min unreadable: ${passed.join(", ")}` : ""}${fired.length ? `; FIRED on ${fired.join(", ")}` : ""}${wouldFire.length ? `; would fire on ${wouldFire.join(", ")} (DRY_RUN: nothing sent)` : ""}${notFired.length ? `; the sentinel did NOT fire on ${notFired.join(", ")}` : ""}${behind ? `; read to block ${at.block} of ${to} in ${Math.round(WATCH_BUDGET_MS / 1000)} s, the next run goes on` : ""}${scanning ? "" : `; ${idle}`}`,
        };
      },
    },
  ];
}

/** What a fire came to: the brake holds, a dry run logged what it would send, or it did NOT fire. */
export type FireOutcome = "fired" | "dry" | "not";

/**
 * Fires the sentinel on a round that does not recompute, and pages what happened: the signers the post's own signatures
 * name are removed, and new mints pause everywhere (ELYSIUM_WATCHDOG_PAUSE global) or, in market mode, on the feed's
 * markets one by one, or (a pool feed, `feedId`) on every market of the feed at once (Scope.Feed: anyone may list another
 * market on a pool feed, and that pause holds for it too). "fired" once the brake holds, "dry" when a dry run only
 * logged it, "not" when it did not fire (paged as such, with what the guardian must do).
 */
export async function fireOnRound(
  ctx: ChoreContext,
  d: Pick<WatchdogDeps, "sentinel" | "pause" | "chainId">,
  chain: Pick<WatchChain, "tx">,
  p: PostedRound,
  why: string,
  markets: readonly Address[],
  feedId?: Hex,
): Promise<FireOutcome> {
  const reason = `round ${p.n} on feed ${p.feed} (observed at ${p.observedAt}, ref ${p.ref}) does not recompute: ${why}`;
  let who: Address[] | null = null;
  try {
    const tx = await chain.tx(p.tx);
    if (tx) who = await signersOfPost(p, tx, d.chainId);
  } catch {
    who = null;
  }
  const actions: { what: string; fired: Fired }[] = [];
  for (const s of who ?? []) actions.push({ what: `remove signer ${s}`, fired: await d.sentinel.removeSigner(s, reason) });
  if (d.pause === "global") actions.push({ what: "pause new mints everywhere", fired: await d.sentinel.pause("global", reason) });
  else if (feedId) actions.push({ what: `pause every market on feed ${p.feed}`, fired: await d.sentinel.pause("feed", reason, feedId) });
  else for (const m of markets) actions.push({ what: `pause market ${m}`, fired: await d.sentinel.pause("market", reason, m) });
  const holds = actions.length > 0 && actions.every((a) => held(a.fired));
  // a dry run's sentinel only logs: the round counts as checked in the dry run's own place, and the page says nothing
  // was sent
  const dry = actions.length > 0 && actions.every((a) => a.fired.status === "dry-run");
  const outcome = actions.map((a) => `${a.what}: ${firedWords(a.fired)}`).join("; ");
  const signedBy = who === null ? "a key the watchdog could not recover from the posting transaction, so no signer was removed" : who.join(", ");
  if (dry) {
    ctx.alerts.error({
      headline: "a dry run of the watchdog would fire the sentinel: a posted round does not recompute",
      what: `${reason}. Signed by ${signedBy}. The sentinel: ${outcome}.`,
      users: "Nothing was sent: this box runs with DRY_RUN on, so no signer was removed and new mints are NOT paused.",
      todo: "Check the round now (the signer's log, the source). If it is wrong, use the guardian's instant pause and signer removal from the Ledger: a dry run's sentinel sends nothing.",
    });
    return "dry";
  }
  ctx.alerts.error(
    holds
      ? {
          headline: who?.length ? "the watchdog fired the sentinel: a posted round does not recompute" : "the watchdog paused new mints: a posted round does not recompute, and its signer was not named",
          what: `${reason}. Signed by ${signedBy}. The sentinel: ${outcome}.`,
          users: "Exits keep working at every market; new mints wait until the timelock unpauses.",
          todo: who?.length
            ? `Find why the round differs (the signer's log, the source). Then, only through the timelock (each a Ledger signature): ${undoCommands(d.chainId, who, d.pause, markets, feedId).join("; ")}.`
            : `Now: find the key that signed it (the posting transaction's signatures) and remove it with the guardian's instant signer removal from the Ledger. Then find why the round differs, and unpause only through the timelock: ${undoCommands(d.chainId, [], d.pause, markets, feedId).join("; ")}.`,
        }
      : {
          headline: "the sentinel did NOT fire: a posted round does not recompute",
          what: `${reason}. Signed by ${signedBy}. The sentinel: ${outcome || "nothing it could do was sent"}. The watchdog checks this round again on its next run and fires again.`,
          users: "New mints are NOT paused yet: tickets may still settle on the bad round.",
          todo: "Now, from the Ledger: the guardian's instant pause and signer removal. Then fund or fix the sentinel (its key on the keeper box, its float).",
        },
  );
  return holds ? "fired" : "not";
}

/** One round's verdict. Throws when a read fails (the caller retries it). */
async function verdict(ctx: ChoreContext, d: WatchdogDeps, chain: WatchChain, facts: Awaited<ReturnType<WatchChain["feed"]>>, p: PostedRound, local: string | null, missedSince: number | null): Promise<Verdict> {
  if (!d.posters.some((x) => x.toLowerCase() === p.poster.toLowerCase())) return { kind: "mismatch", why: `it was posted by ${p.poster}, a poster neither box's signer signs for` };
  if (facts.source.toLowerCase() === HYPE_USD.source.toLowerCase()) return hypeVerdict(ctx, d, facts, p, missedSince);
  const account = accountOfSource(facts.source);
  const prev = p.n > 1n ? await chain.round(p.feed, p.n - 1n, ctx.signal) : null;
  if (SOL_CHAINLINK_FEEDS.some((f) => f.feed === account)) return copiedVerdict(ctx, d, account, p, prev);
  const mint = account;
  const rule = stockFlagsWrong(mint, p.flags);
  if (rule) return { kind: "mismatch", why: rule };
  // this box's signer's own word for the ref, for a round this box's keeper posted only (each signer signs for its own
  // box's keeper alone): one the other box's keeper posted is checked as another key's
  let entry: AuditEntry | null = null;
  if (d.signer && local) {
    const logged = await d.signer.log(p.feed, p.ref.toString(), ctx.signal);
    const mine = logged[0] ?? null;
    entry = mine && mine.poster.toLowerCase() === p.poster.toLowerCase() ? mine : null;
    if (entry) {
      if (BigInt(entry.answer) !== p.answer) return { kind: "mismatch", why: `this box's signer signed ${entry.answer} for it, the feed holds ${p.answer}` };
      if (entry.observedAt !== p.observedAt) return { kind: "mismatch", why: `this box's signer signed time ${entry.observedAt} for it, the feed holds ${p.observedAt}` };
      if (entry.flags !== p.flags) return { kind: "mismatch", why: `this box's signer logged flags ${entry.flags}, the feed holds ${p.flags}` };
      const expected = closureExpected(mint, p.ref, entry.inputs);
      if (expected !== null && expected !== ((p.flags & READING_FLAGS.CLOSURE) !== 0)) return { kind: "mismatch", why: `CLOSURE is ${expected ? "missing" : "set"} against the gap the signer's log records (${entry.inputs})` };
    }
  }
  // STEP, by the signer's own rule on the issuer's data (an unflagged round across an action is no mismatch: its move pays)
  let unverifiedWhy: string | null = null;
  if (p.flags & READING_FLAGS.STEP) {
    if (!entry && d.signer && local) {
      // this box's own key on a STEP its signer's log does not hold (the Solana line's S11d review 2 rule): the signer
      // logs before it answers, so the key signed outside the signer process. Fired on once the log holds this feed's
      // rounds from before it (a log begun since, after a rebuild, cannot tell: paged)
      let own: Verdict | null;
      try {
        own = await ownKeyUnlogged(ctx, chain, d.signer, local, p, d.chainId);
      } catch (err) {
        return { kind: "retry", why: `the round's signers or this box's signer's log did not read: ${errorMessage(err)}` };
      }
      if (own) return own;
    }
    if (!d.issuer) unverifiedWhy = "it carries STEP, and this box reads no issuer data to check it";
    else {
      const reading = { slot: p.ref, tickWad: answerTickWad(p.answer, facts.decimals) ?? 0n };
      let r: Recheck;
      try {
        const logged = entry ? loggedStep(entry.inputs) : null;
        if (entry && logged) {
          const anchorAt = logged.fields.a;
          let anchorMultiplier: number | null | undefined;
          if (logged.kind === "multiplier" && logged.fields.from === "log" && anchorAt && /^\d+$/.test(anchorAt) && d.signer) {
            anchorMultiplier = loggedMultiplier((await d.signer.log(p.feed, anchorAt, ctx.signal))[0]?.inputs ?? "");
          }
          r = await recheckLogged(d.issuer, mint, reading, logged, { anchorMultiplier, signal: ctx.signal });
        } else if (entry) {
          r = { unverifiable: `this box's signer logged no evidence for it (${entry.inputs})` };
        } else {
          try {
            r = (await corporateAction(d.issuer, mint, reading, stockAnchors(prev, facts.decimals), { signal: ctx.signal }))
              ? "ok"
              : { unverifiable: "no corporate action shows from the feed's round before it; this box's signer did not sign it, so the box whose signer did checks it against its own log" };
          } catch (err) {
            if (!(err instanceof MultiplierUnknown)) throw err;
            r = { unverifiable: err.message };
          }
        }
      } catch (err) {
        return { kind: "retry", why: `the issuer's data did not read: ${errorMessage(err)}`, ...(err instanceof WalkStopped ? { progress: `${err.mint}@${err.reached}` } : {}) };
      }
      if (typeof r === "object" && "why" in r) return { kind: "mismatch", why: `it carries STEP, but ${r.why}` };
      if (typeof r === "object") unverifiedWhy = `it carries STEP, and ${r.unverifiable}`;
    }
  }
  if (entry) return unverifiedWhy ? { kind: "unverified", why: unverifiedWhy } : { kind: "ok" };
  // another key's round: this box's own sample at that blockId, and the blockId's block time
  if (d.issuer) {
    const t = await d.issuer.blockTime(p.ref, { exact: true, signal: ctx.signal }).catch((err: unknown) => err as Error);
    if (t instanceof Error) {
      if (t.name === "NoBlock") return { kind: "mismatch", why: `its ref ${p.ref} is a slot with no block` };
      return { kind: "retry", why: `the block time of ${p.ref} did not read: ${t.message}` };
    }
    if (t !== p.observedAt) return { kind: "mismatch", why: `its observedAt is ${p.observedAt}, the block time of its blockId ${p.ref} is ${t}` };
  }
  if (!d.signer || !local) return unverifiedWhy ? { kind: "unverified", why: unverifiedWhy } : { kind: "unchecked", why: "no price signer on this box to compare it with" };
  const sampled = await d.signer.sample(mint, p.ref, ctx.signal);
  if (sampled.sample && sampled.sample.answer !== p.answer.toString()) return { kind: "mismatch", why: `this box's signer sampled ${sampled.sample.price} (answer ${sampled.sample.answer}) at blockId ${p.ref}, the feed holds ${p.answer}` };
  if (unverifiedWhy) return { kind: "unverified", why: unverifiedWhy };
  if (sampled.sample) return { kind: "ok" };
  return { kind: "unchecked", why: `this box's signer has no sample at blockId ${p.ref} (its nearest: ${sampled.before?.blockId ?? "none"} before, ${sampled.after?.blockId ?? "none"} after)` };
}

/**
 * A HYPE/USD round against Hyperliquid's own record: flags 0, a ref that is its observation time in milliseconds, and an
 * answer inside a 1-minute candle its mid can come from, [low, high] widened by 1%. The ref is when the sampler sent its
 * request; the mid is Hyperliquid's at some moment before the answer came (within HYPE_FETCH_MAX_MS, or the sampler kept
 * nothing), on a box clock the clock gate holds within CLOCK_GATE_MS of the chains': so every candle the window
 * [ref − CLOCK_GATE_MS, ref + HYPE_FETCH_MAX_MS + CLOCK_GATE_MS] touches may hold it (two across a minute's end), and
 * the answer passes inside any of them. A miss asks to be read again (`recheck`) until HYPE_RECHECK_S after the first
 * miss (`missedSince`), and is a mismatch if it still misses then; a candle not served yet asks for a retry. A round
 * whose candle is past (or within HYPE_CANDLE_EDGE_MS of the end of) Hyperliquid's candle history is unchecked: its
 * candle will never be served.
 */
async function hypeVerdict(ctx: ChoreContext, d: WatchdogDeps, facts: Awaited<ReturnType<WatchChain["feed"]>>, p: PostedRound, missedSince: number | null): Promise<Verdict> {
  if (p.flags !== 0) return { kind: "mismatch", why: `a HYPE/USD round carries flags ${p.flags} (it carries none)` };
  if (facts.decimals !== HYPE_USD.decimals) return { kind: "mismatch", why: `the HYPE/USD feed carries ${facts.decimals} decimals, not ${HYPE_USD.decimals}` };
  const atMs = p.observedAt * 1000;
  if (p.ref < BigInt(atMs) || p.ref > BigInt(atMs + 999)) return { kind: "mismatch", why: `its ref ${p.ref} is not its observation time (${p.observedAt}) in milliseconds` };
  if (!d.hype) return { kind: "unchecked", why: "this box reads no Hyperliquid candles to compare it with" };
  // a candle past Hyperliquid's history is never served again: reading it again would only hold the round
  const age = ctx.now() - Number(p.ref);
  if (age >= CANDLE_HISTORY_MS - HYPE_CANDLE_EDGE_MS) {
    return {
      kind: "unchecked",
      why: `Hyperliquid serves only its ${(CANDLE_HISTORY_MS / 60_000).toLocaleString("en-US")} newest 1-minute candles (about ${(CANDLE_HISTORY_MS / 86_400_000).toFixed(1)} days), and this round was observed ${(age / 86_400_000).toFixed(1)} days ago: compare its answer with Hyperliquid's HYPE price at that time by hand`,
    };
  }
  // the minutes the mid can come from: its fetch's window, widened by the clock gate either side
  const from = Number(p.ref) - CLOCK_GATE_MS;
  const to = Number(p.ref) + HYPE_FETCH_MAX_MS + CLOCK_GATE_MS;
  const candles: Candle[] = [];
  for (const at of Math.floor(from / 60_000) === Math.floor(to / 60_000) ? [from] : [from, to]) {
    const candle = await d.hype.candle(at, ctx.signal);
    if (!candle) return { kind: "retry", why: `Hyperliquid has no 1-minute HYPE candle at ${at} yet` };
    candles.push(candle);
  }
  if (candles.some((c) => inCandle(p.answer, c))) return { kind: "ok" };
  const ranges = candles.map((c) => `[${c.low}, ${c.high}]`).join(" and ");
  const why = `its answer ${p.answer} (at ${HYPE_USD.decimals} decimals) is outside Hyperliquid's 1-minute candle${candles.length > 1 ? "s" : ""} around ${p.observedAt}, ${ranges} widened by ${ELYSIUM_HYPE_USD.candleSlackBps / 100}%`;
  if (missedSince === null || ctx.now() - missedSince < HYPE_RECHECK_S * 1000) return { kind: "recheck", why };
  return { kind: "mismatch", why: `${why}, read again ${HYPE_RECHECK_S} s after the first miss` };
}

/** A copied Chainlink round against this box's signer's observations of the source. */
async function copiedVerdict(ctx: ChoreContext, d: WatchdogDeps, account: string, p: PostedRound, prev: { ref: bigint; answer: bigint } | null): Promise<Verdict> {
  const rule = copiedFlagsWrong(p.flags);
  if (rule) return { kind: "mismatch", why: rule };
  if (!d.signer) return { kind: "unchecked", why: "no price signer on this box to compare it with" };
  const seen = await d.signer.observed(account, p.ref, ctx.signal);
  if (!seen.round) return { kind: "unchecked", why: `this box's signer never observed round ${p.ref} of ${account}` };
  if (BigInt(seen.round.answer) !== p.answer) return { kind: "mismatch", why: `round ${p.ref} of ${account} answered ${seen.round.answer}, the feed holds ${p.answer}` };
  if (seen.round.timestamp !== p.observedAt) return { kind: "mismatch", why: `round ${p.ref} of ${account} was observed at ${seen.round.timestamp}, the feed holds ${p.observedAt}` };
  if (prev && prev.ref >= p.ref) return { kind: "mismatch", why: `it copies round ${p.ref} after round ${prev.ref}` };
  if (prev && prev.answer === p.answer) return { kind: "unverified", why: `it repeats the last answer (a held price the relay does not copy)` };
  if (p.flags & READING_FLAGS.STEP) {
    if (!prev) return { kind: "mismatch", why: "it carries STEP with no round before it" };
    let missed = false;
    for (let id = prev.ref + 1n; id < p.ref && id - prev.ref < 4_096n; id++) {
      const o = await d.signer.observed(account, id, ctx.signal);
      if (!o.round) missed = true;
      else if (BigInt(o.round.answer) !== prev.answer) return { kind: "mismatch", why: `it carries STEP across round ${id}, which moved the price to ${o.round.answer} and was skipped` };
    }
    if (missed || p.ref - prev.ref >= 4_096n) return { kind: "unverified", why: `it carries STEP across rounds this box's signer did not observe (between ${prev.ref} and ${p.ref})` };
  }
  return { kind: "ok" };
}

/** The watchdog's chain reads over the box's routing: the head, the feeds' Posted events, a transaction's input. */
export function liveWatchChain(o: { rpc: BoundRpc; reads: Pick<ElysiumReads, "feed" | "round">; signal?: AbortSignal }): WatchChain {
  const so = o.signal ? { signal: o.signal } : {};
  return {
    feed: o.reads.feed,
    round: o.reads.round,
    async head() {
      return Number(BigInt(await o.rpc.call<Hex>("eth_blockNumber", [], so)));
    },
    async posted(feeds, from, to) {
      // by the Posted topic alone, the feeds kept here: a log filter naming hundreds of feed addresses (one per stock
      // token) is past what some endpoints take (PublicNode refuses more than 10), and only RelayedFeeds emit Posted
      const watched = feeds ? new Set(feeds.map((f) => f.toLowerCase())) : null;
      const logs = await o.rpc.getLogs({ fromBlock: from, toBlock: to, topics: [POSTED] }, so);
      return logs
        .filter((l) => !l.removed && (!watched || watched.has(l.address.toLowerCase())))
        .map((l) => {
          const w = (i: number) => BigInt(`0x${l.data.slice(2 + 64 * i, 2 + 64 * (i + 1))}`);
          return {
            feed: getAddress(l.address),
            n: BigInt(l.topics[1]!) & ((1n << 64n) - 1n),
            answer: BigInt.asIntN(256, w(0)),
            observedAt: Number(w(1)),
            ref: w(2),
            flags: Number(w(3)),
            poster: getAddress(`0x${l.topics[2]!.slice(26)}`),
            block: Number(BigInt(l.blockNumber)),
            logIndex: Number(BigInt(l.logIndex)),
            tx: l.transactionHash,
          };
        });
    },
    async tx(hash) {
      const t = await o.rpc.call<{ from?: Address; input?: Hex } | null>("eth_getTransactionByHash", [hash], so);
      return t?.from && t.input ? { from: getAddress(t.from), input: t.input } : null;
    },
    async workAt(markets, block) {
      const out = new Map<Address, { barrier: number }>();
      const tag = `0x${block.toString(16)}`;
      for (const m of markets) {
        const r = await o.rpc.call<Hex>("eth_call", [{ to: m, data: encodeFunctionData({ abi: marketAbi, functionName: "needsWork" }) }, tag], so);
        // a market with no code at that block (one listed after it) answers nothing: it had no barrier then
        if (!r || r === "0x") {
          out.set(m, { barrier: 0 });
          continue;
        }
        const w = decodeFunctionResult({ abi: marketAbi, functionName: "needsWork", data: r }) as { barrier: number };
        out.set(m, { barrier: Number(w.barrier) });
      }
      return out;
    },
  };
}
