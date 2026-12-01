// Corporate actions in the issuers' data (owner, 2026-11-14: the program's flag rule stays; the signer flags a stock
// reading across a corporate action it can see in the issuer's data, and the watchdog accepts that flag). New code.
//
// A stock reading is priced per raw unit (Jupiter's `usdPricePrescaled`), which absorbs the issuers' ScaledUiAmount
// multiplier, so a corporate action seldom moves it. The STEP flag (READING_FLAGS.STEP) marks the reading that crosses
// one anyway, so the market applies a move of 2,000 ticks or more on it unpaid (the program's flag rule); every other
// reading pays its whole move. A market applies a stock reading as one move from its own last applied reading (its
// `lastObs`: the ring's newest when idle, a barrier's first reading past its threshold), so a reading crosses whatever
// lies between it and any of its **anchors**: the ring's reading before it and the `lastObs` of each market holding the
// ring that has not applied it yet (S11d review: a market lagging behind the ring crosses more than the ring's last gap).
// The evidence names the newest anchor that crosses the action: every market whose `lastObs` is at or before it crosses
// it too, so the keeper can bring idle ones up to the flagged reading (keeper/lanes/signer.ts, S11d review 2).
// What counts (proposed):
//
//   1. **A ScaledUiAmount change large enough to make a step** (every issuer: xStocks fold dividends and splits into the
//      multiplier, Ondo its total return, Backpack carries it unused so far): the multiplier in force at the reading
//      against the one in force at an anchor, |ln(now / was)| of the program's step (2,000 ticks, ×1.2214) or more. At
//      the reading it comes from the extension as read (its new multiplier once newMultiplierEffectiveTimestamp is at or
//      before the reading's block time, else its old one); at an anchor, from what the signer logged with that reading
//      (`mult=`: every stock reading logs the multiplier in force at it), else from the extension the same way. Values
//      are compared, not effective times (S11d review 3): a dividend's update (AAPLx's 1.00327 to 1.00380 moves the
//      raw-unit price by about 5 ticks, if at all) never flags, so it never waives a large genuine move on its reading,
//      while an update applied at once (Ondo's two fields equal, the old value gone), one sent with time 0 or a past
//      time, or a schedule overwritten since, still shows wherever the signer logged the anchor's multiplier.
//      The evidence records the extension as read; a later update overwrites it, so the watchdog checks a logged
//      multiplier flag only while the extension still reads the same, and pages otherwise.
//      An anchor no log here holds a multiplier for (a reading the other box signed: owner, 2026-11-15) is measured from
//      the mint's UpdateMultiplier transactions (Token-2022's ScaledUiAmount UpdateMultiplier, every one in each
//      transaction in execution order, and the extension's Initialize at the mint's creation, read from the mint's
//      finalized history like the supply changes) on every mint with the extension (S11e review 2: an update sent with
//      effective time 0 leaves the extension looking never updated, its two fields equal and its time 0): with none since
//      the anchor, the extension's schedule stood throughout and reads as above; with one since, the multiplier in force at
//      the anchor comes from the history: the latest update at or before it when it applied at once or its effective
//      time had come by the anchor's block time, else (a schedule pending there) the multiplier stored then, which only an
//      update applied at once sets (Token-2022's UpdateMultiplier copies a new multiplier into the stored one only when it
//      applies at once): the latest update applied at once before it, or, where none since the anchor applied at once,
//      the one the extension stores now. The history is read from MULTIPLIER_LOOKBACK before the oldest such anchor and,
//      where that read fixes nothing there, further back (each time four times as far, at last from the mint's creation,
//      whose Initialize sets its first multiplier), so neither an update applied at once nor a schedule that had come by
//      the anchor and was replaced since is ever missed (owner, 2026-11-16: Token-2022 keeps only the newest schedule, so
//      the extension no longer shows one replaced, and a replacement pending at the reading puts the stored multiplier
//      back in force), and two boxes whose anchors cross never refuse each other's (S11e review 2). A walk that stops at
//      its bounds refuses for now and goes on at the next ask; only where even the whole history fixes nothing (an update
//      applied at once since, none before the anchor) does the signer refuse (MultiplierUnknown) and the watchdog page.
//   2. **A split the per-raw-unit price does not absorb** (Backpack only: it applies corporate actions as proportional
//      balance adjustments, many MintTo or delegate Burn transactions, while xStocks and Ondo carry splits in the
//      multiplier). The issuer's own supply changes (every mint, since only the mint authority mints, less burns by the
//      mint's permanent delegate; a holder's own burn never counts) are grouped into **bursts** (changes at most BURST_GAP
//      slots apart). A burst that ends after an anchor and at or before this reading, measured from the supply just
//      before its first change (wherever that falls, so an adjustment that began before the anchor counts whole), is a
//      split when it moved the supply by a split ratio **and scaled holders pro rata**: the token accounts it took from a
//      balance b to b · n/m (within SPLIT_TOLERANCE; each account's balance before its first change and after its last,
//      from the transactions' own token balances) held SPLIT_COVERAGE of the supply before it, across SPLIT_HOLDERS
//      owners. S11d review 3: issuance a holder causes (Backpack mints as tokens are taken out), sized to a ratio, lands
//      in a few wallets and never scales most of the supply, so it is no split however the price moved; and no price gate
//      vetoes a split the balances show, whatever genuine move lies beside it. The supply at each slot comes from the
//      mint's finalized history (`SupplyLedger`), so it reads the same whenever it is read, and the signer and the
//      watchdog charge a split to the same readings.
//      The signer never signs a Backpack reading inside a burst that may still be under way while it scales holders pro
//      rata (accounts holding WAIT_COVERAGE of the supply before it scaled by one split ratio so far, or
//      WAIT_MIN_COVERAGE beside a reading WAIT_MOVE_TICKS from an anchor): it waits until the burst has been quiet for
//      BURST_GAP slots (`burstAround`, cause `adjust`, which the signer lane pages after 5 minutes; S11d review 2: a
//      reading in the middle of an adjustment saw only part of it). Issuance never holds a reading (S11d review 3), and a
//      burst begun over BURST_WAIT_MAX before the reading is issuance going on, never waited on.
//
// The mint's history is walked once (S11d review 2): each mint's walked signatures and supply changes are kept
// (`SupplyBook`: the signer's sqlite, the watchdog's box database), so a reading walks only the signatures since the
// last walk, and a long history is read across several asks, each bounded (MINT_HISTORY), never from the top again. An
// ask whose range lies wholly above what was walked starts a fresh stretch and walks only its own range.
// The signer's walker (`runWalker`: the primary's by default, the standby's only when a rate is set for it, signer/env.ts;
// staging fix, 2026-11-30) walks between asks: each mint asked for or wanted lately (`want`: the floor its next
// reading's walk starts from, the anchor less HISTORY_LOOKBACK, kept with the walk so a restart goes on) down to that
// floor and on to its newest finalized signatures, slice by slice at its own call rate (WALKER), below the asks in the
// RPC client's queue, so a reading after a quiet spell or a restart walks only the last seconds. The timer it replaces
// walked 200 transactions every 5 minutes, which a busy mint (SPCX: about 4 a second) outran, so a ticket after a quiet
// spell waited hours. An ask stops the walker's slice of its mint, under way or waiting for the mint's lock, aborts its
// call, and walks on from where it ended. Every page of a walk is asked at the stretch's own top as well as the walk's
// slot (walkDown), so a stretch is never carried on from a node behind what it claims (review, 2026-11-30). Either way
// the rules read the same history, and a walk short of its floor still refuses (WalkStopped).
//
// The issuer read (owner, 2026-12-01; docs/elysium-issuer-actions.md; ELYSIUM_SIGNER_ISSUER_READ, signer/env.ts) gives
// the rules the same ledger from the issuer's own actions instead of every trade: each kept mint's mint authority,
// permanent delegate and ScaledUiAmount authority (as the mint names them, tracked from its first supply read) are
// walked through the same walk, each successful transaction fetched once and its facts kept for every mint it touched
// (signer/action-book.ts), and the mint's supply is read at each walker step and each ask (`SupplyLedger.reads`: the
// supply at a slot lies between the newest read before it plus the changes the authorities' transactions show since and
// the oldest read after it less the changes shown between, `supplyBoundsAt`; the split rule decides only where that
// bracket cannot change its answer, else on the exact ledger, the mint walk's: SupplyUnclear). Between two reads the
// supply's change less every change seen is what holders burned elsewhere and is never positive: a positive one is
// issuance no tracked authority signed, refused (UnseenIssuance) and paged as the walker's step finds it. Each role's
// holder is walked to every read and every SetAuthority in its chain followed before the chain's end is compared with the
// holder the mint names; what the issuer read cannot vouch for (a range before its first read, a change no chain explains
// or it did not follow, an extension that could move tokens out of the supply's view) the mint walk serves
// (IssuerUncovered). Both ledgers tell a burn's issuer part by the permanent delegate in force at its slot, and the rules
// read either alike (review, 2026-12-01).
//
// Block times come from the ledger (a slot with no block takes the next block's time), each from a node that holds the
// slot (S11d review 3): a node whose ledger starts after a slot answers getBlocks with nothing and getBlocksWithLimit
// with its own first block, with no error. So an empty answer counts only from a node whose getFirstAvailableBlock is at
// or before the slot; an older slot's time is read with getBlockTime, which a node without it refuses as a fault, so the
// call moves on to one that holds it; and the next block is listed only by the node that showed the slot has none, at
// most NEXT_BLOCK_MAX slots on. A node lists blocks only up to its own confirmed slot, and answers a range above it with
// nothing, also with no error (E4 fix round 5): so the slot and the NEXT_BLOCK_MAX slots after it are asked for at once,
// and the slot counts as having no block only beside a later block the same answer lists (the node had confirmed past
// it); an answer with none after it throws SlotNotConfirmed, never NoBlock. Times are kept per slot (`TimeBook`: in
// sqlite, trimmed by last use). A read that fails throws IssuerNotRead: the signer refuses for now and is asked again;
// the watchdog retries.

import type { Database } from "bun:sqlite";
import { issuerOf, SLOTS, SOL_STOCK_TOKENS, SOLANA_PROGRAMS, type IssuerKey } from "@sagitta/config/solana";
import { base58Decode, base58Encode, MAX_STEP_TICK_WAD, WAD } from "@sagitta/sdk";
import type { CallOptions } from "../rpc/client";
import type { BoundRpc } from "../rpc/solana";
import { sleep } from "../util";
import type { ActionBook, Span, Tracked } from "./action-book";

const TOKEN_PROGRAM: string = SOLANA_PROGRAMS.token;
const TOKEN_2022_PROGRAM: string = SOLANA_PROGRAMS.token2022;
const b58 = { encode: (s: string): Uint8Array => base58Decode(s) };
const keyAt = (d: Uint8Array, at: number): string => base58Encode(d.subarray(at, at + 32));
const ZERO_KEY = "11111111111111111111111111111111";
const maxOf = (a: bigint, b: bigint) => (a > b ? a : b);
const minOf = (a: bigint, b: bigint) => (a < b ? a : b);
const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A mint's ScaledUiAmount schedule as its extension holds it. */
export interface ScaledUi {
  readonly multiplier: number;
  readonly newMultiplier: number;
  /** newMultiplierEffectiveTimestamp, unix seconds. */
  readonly effectiveAt: number;
}

/** A stock mint's issuer data as read: its raw supply, ScaledUiAmount schedule (null without it) and authorities. */
export interface IssuerState {
  readonly supply: bigint;
  readonly scaled: ScaledUi | null;
  readonly mintAuthority: string | null;
  readonly freezeAuthority: string | null;
  /** Token-2022's PermanentDelegate (null without it): the issuer's key for burning from any holder. */
  readonly permanentDelegate: string | null;
  /** The ScaledUiAmount extension's authority (null without it, or none set): the only key that sends UpdateMultiplier. */
  readonly scaledAuthority?: string | null;
  /** Its Token-2022 extension types, in the account's order (none on a legacy SPL Token mint). */
  readonly extensions?: readonly number[];
}

/** A token account of the mint that an issuer's MintTo (its destination) or delegate Burn (its source) touched. */
export interface ScaledAccount {
  readonly account: string;
  /** Its owner, as the transaction's token balances name it. */
  readonly owner: string | null;
  /** Its raw balance before and after the transaction (a burst's: before its first change and after its last). */
  readonly pre: bigint;
  readonly post: bigint;
}

/** One finalized transaction that moved a mint's raw supply. */
export interface SupplyChange {
  readonly slot: bigint;
  readonly signature: string;
  /** Mints less burns. */
  readonly net: bigint;
  /** The issuer's part: mints less the permanent delegate's burns (a holder burning its own tokens is not the issuer). */
  readonly issuer: bigint;
  /** The token accounts the issuer's own changes in it touched, with their balances either side (S11d review 3). */
  readonly accounts?: readonly ScaledAccount[];
  /**
   * The mint walk's book only: the transaction's MintTo and Burn moves, so the issuer's part is told when the ledger is
   * read, by the permanent delegate in force at its slot (review, 2026-12-01), as the issuer read tells it.
   */
  readonly moves?: readonly SupplyMove[];
}

/** A SetAuthority on a mint, for a tracked role, as the mint walk keeps it: its slot, transaction, place, and change. */
export interface AuthorityRecord extends AuthorityChange {
  readonly slot: bigint;
  readonly signature: string;
  readonly index: number;
}

/**
 * The permanent delegates in force at each slot of a walked range up to `at`: `current` (the mint as read at `at`),
 * back through each delegate change in the range (the holder before a change is the one it names as current); at a
 * change's own slot both holders (a burn there may come before or after it). The issuer read's spans give the same.
 */
export function delegatesOver(changes: readonly AuthorityRecord[], current: string | null): (slot: bigint) => ReadonlySet<string> {
  const ds = changes.filter((c) => c.role === "delegate").sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : a.index - b.index));
  return (slot) => {
    const out = new Set<string>();
    let held = current;
    for (let i = ds.length - 1; i >= 0; i--) {
      const c = ds[i]!;
      if (c.slot > slot) held = c.from;
      else if (c.slot === slot && c.from !== null) out.add(c.from);
    }
    if (held !== null) out.add(held);
    return out;
  };
}

/**
 * One finalized UpdateMultiplier on a mint (Token-2022's ScaledUiAmount extension): its value and effective time. The
 * extension's Initialize at the mint's creation counts as one applied at once (effective time 0), since it sets both
 * multipliers.
 */
export interface MultiplierUpdate {
  readonly slot: bigint;
  readonly signature: string;
  /** Its place among the transaction's updates, in execution order (S11e review 2: a transaction may send several). */
  readonly index?: number;
  readonly multiplier: number;
  /** effective_timestamp, unix seconds: at or before its own block time, the update applies at once. */
  readonly effectiveAt: number;
}

/** Updates in history order: by slot, then transaction, then their order inside it. */
export const byUpdateOrder = (a: MultiplierUpdate, b: MultiplierUpdate): number =>
  a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : (a.index ?? 0) - (b.index ?? 0);

/** A mint's raw supply as read at a finalized slot (the issuer read's: every walker step and every ask reads it). */
export interface SupplyRead {
  readonly slot: bigint;
  readonly supply: bigint;
}

/** A mint's finalized supply history after `since`: its supply at finalized slot `slot`, and every change in (since, slot]. */
export interface SupplyLedger {
  readonly slot: bigint;
  readonly supply: bigint;
  readonly since: bigint;
  /** In slot order. */
  readonly changes: readonly SupplyChange[];
  /** Its UpdateMultiplier transactions in (since, slot], every one of each, in history order (owner, 2026-11-15). */
  readonly multipliers?: readonly MultiplierUpdate[];
  /**
   * The issuer read's ledger only (docs/elysium-issuer-actions.md): the mint's supply reads from the newest at or before
   * `since` up to `slot`, in slot order. Its `changes` then begin at that first read and hold the supply changes of the
   * transactions in the tracked authorities' histories alone (every issuer change, and the holders' burns those
   * transactions carry; a holder's burn elsewhere is not walked), and the supply at a slot is the newest read at or before
   * it plus the changes since (`supplyAt`: above the true supply by what holders burned elsewhere in between).
   */
  readonly reads?: readonly SupplyRead[];
}

/** Reads a stock mint's issuer data, its finalized supply history and the ledger's block times. */
export interface IssuerReader {
  /** The mint as it reads now (confirmed). */
  state(mint: string, signal?: AbortSignal): Promise<IssuerState>;
  /**
   * A slot's block time (unix seconds), from a node that holds the slot: with `exact`, the slot's own block or NoBlock
   * when it has none; otherwise a slot with no block takes the next block's time.
   */
  blockTime(slot: bigint, o?: { exact?: boolean; signal?: AbortSignal }): Promise<number>;
  /**
   * The mint's finalized supply history after `since`. With `upTo`, the mint is read at a finalized slot at least that
   * high (`minContextSlot`), and an answer for an earlier slot throws IssuerNotFinal before any history is walked. With
   * `exact`, a ledger whose supply at every slot is exact (the mint walk's): the split rule asks for it where the issuer
   * read's bracketed supply cannot decide (SupplyUnclear); a reader whose ledgers are exact anyway ignores it.
   */
  ledger(mint: string, since: bigint, o?: { upTo?: bigint; signal?: AbortSignal; exact?: boolean }): Promise<SupplyLedger>;
  /**
   * The first slot after which this reader's ledgers of the mint are its own (the issuer read's first supply read of it),
   * or null when it reads the mint's whole history: the multiplier rule reads from it before it reads further back.
   */
  coverageStart?(mint: string): bigint | null;
  /**
   * Keeps the mint's history walked between asks (the signer's walker): down to `floor` (where its next reading's walk
   * starts: the anchor less HISTORY_LOOKBACK), or, with null, on from what was walked, and on to its newest signatures.
   * A reader with no walker keeps the wish and walks nothing.
   */
  want?(mint: string, floor: bigint | null): Promise<void>;
  /** Walks the mint no more between asks (its next reading walks nothing here); what was walked is kept. */
  unwant?(mint: string): Promise<void>;
}

/**
 * A reading a stock reading's move is measured from: its slot and tick, and the multiplier the signer logged with it
 * (`mult=`; absent when its log holds none, then the extension stands in).
 */
export interface Anchor {
  readonly slot: bigint;
  readonly tickWad: bigint;
  readonly multiplier?: number;
}

/**
 * A corporate action a reading crosses: which rule saw it, the newest anchor from which it shows (every anchor at or
 * before it crosses it too), and the evidence (logged with the reading).
 */
export interface CorporateAction {
  readonly kind: "multiplier" | "split";
  readonly anchor: bigint;
  readonly evidence: string;
}

/**
 * The multiplier in force at an anchor no log here holds one for cannot be told (owner, 2026-11-15): an UpdateMultiplier
 * applied at once since it, and the mint's whole history, read down to its creation (S11e review 2), shows no update at
 * or before it that fixes the value. The signer refuses; the watchdog pages.
 */
export class MultiplierUnknown extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MultiplierUnknown";
  }
}

/** The issuer's data or the ledger did not read now: asked again later, never a reading's own fault. */
export class IssuerNotRead extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IssuerNotRead";
  }
}

/**
 * The reading's slot is past the finalized history: the split rule reads it once it is finalized (asked again).
 * `readable`, when known, is the newest slot the same check reads at now (the finalized slot, less the standby's hold):
 * a listing round, which needs no particular sample, takes the newest sample at or below it instead.
 */
export class IssuerNotFinal extends IssuerNotRead {
  constructor(
    message: string,
    readonly readable?: bigint,
  ) {
    super(message);
    this.name = "IssuerNotFinal";
  }
}

/** A history walk that stopped for now at its bounds, having walked down to `reached`: asked again, it goes on from there. */
export class WalkStopped extends IssuerNotRead {
  constructor(
    message: string,
    readonly mint: string,
    readonly reached: bigint,
  ) {
    super(message);
    this.name = "WalkStopped";
  }
}

/**
 * Whether a slot has a block is not known yet: the node that answered lists no block from it to NEXT_BLOCK_MAX slots
 * after it, so it has not confirmed that far (or, rarely, no block lies there yet). Asked again, never taken for NoBlock.
 */
export class SlotNotConfirmed extends IssuerNotRead {
  constructor(
    readonly slot: bigint,
    via: string,
  ) {
    super(`${via} lists no block from slot ${slot} to slot ${slot + NEXT_BLOCK_MAX}: it has not confirmed that far yet, or no block lies within ${NEXT_BLOCK_MAX} slots of it, so whether the slot has a block is not known yet`);
    this.name = "SlotNotConfirmed";
  }
}

/** A slot with no block of its own (skipped, or a fork's): a sample at it is never signed. */
export class NoBlock extends Error {
  constructor(readonly slot: bigint) {
    super(`slot ${slot} has no block`);
    this.name = "NoBlock";
  }
}

/**
 * The issuer read cannot vouch for a range of a mint's history: it began reading the mint's supply after the range
 * begins, an authority change inside it could not be followed, or the mint has an extension it cannot cover. The mint
 * walk serves such a range (the issuer read's fallback), and the shadow logs it as not compared; asked again, it is a
 * read like any other, never the reading's fault.
 */
export class IssuerUncovered extends IssuerNotRead {
  constructor(
    message: string,
    readonly mint: string,
  ) {
    super(message);
    this.name = "IssuerUncovered";
  }
}

/**
 * The split rule cannot decide on the issuer read's supply: a burst's supply before it is known only between two bounds
 * (holders' burns outside the authorities' transactions since the read before are not walked), and a split's tolerance
 * or coverage, or the signer's wait's coverage, lies between them, or the nearest split ratio differs at the two. The
 * rule then reads the exact ledger (`ledger(..., { exact: true })`: the mint walk's), and the shadow logs it as not
 * compared.
 */
export class SupplyUnclear extends IssuerUncovered {
  constructor(b: Pick<Burst, "first" | "last" | "before" | "beforeLow">, mint = "") {
    super(`the supply before the issuer's changes at slots ${b.first} to ${b.last} lies between ${b.beforeLow} and ${b.before} by the issuer read, and the split rule decides differently across that range: the exact supply is read instead`, mint);
    this.name = "SupplyUnclear";
  }
}

/**
 * The mint's supply rose between two of the issuer read's supply reads by more than its tracked authorities minted (less
 * the permanent delegate's burns): issuance no tracked authority signed. A holder only burns, so while every issuer
 * action is in view the difference is never positive. The signer refuses every reading across it (cause `unseen`, which
 * the relay pages once it has lasted STALL_MS, naming the remedy): fail closed.
 */
export class UnseenIssuance extends Error {
  constructor(
    readonly mint: string,
    readonly lo: bigint,
    readonly hi: bigint,
    readonly excess: bigint,
  ) {
    super(`the mint ${mint}'s supply rose by ${excess} more between slots ${lo} and ${hi} than its tracked authorities minted (less the permanent delegate's burns): issuance no tracked authority signed, so no reading across it is signed`);
    this.name = "UnseenIssuance";
  }
}

/** A Backpack reading inside a burst that scales holders pro rata and may still be under way: signed once it has ended. */
export class AdjustmentUnderWay extends Error {
  constructor(readonly burst: Burst, message: string) {
    super(message);
    this.name = "AdjustmentUnderWay";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------------------------------

/** A split ratio: `n:m` multiplies the raw supply by n/m (a 4:1 split by 4, a 1:10 reverse split by a tenth). */
export interface Split {
  readonly n: number;
  readonly m: number;
  readonly label: string;
}

/** How far from a split ratio a burst (and each holder's balance in it) may land (proposed): 3%, for issuance during the adjustment. */
export const SPLIT_TOLERANCE = 0.03;
/** The largest whole split (and reverse split) recognised (proposed): 100:1 and 1:100. */
export const SPLIT_MAX = 100;
/**
 * The share of the supply before a burst that the accounts it scaled by its ratio must have held for it to be a split
 * (proposed: three quarters; S11d review 3). A real adjustment scales every holder, so it shows nearly all of it.
 */
export const SPLIT_COVERAGE = 0.75;
/** The owners those accounts must span (proposed: 3): one holder's issuance is never a split. */
export const SPLIT_HOLDERS = 3;
/** The issuer's changes at most this many slots apart are one burst (proposed: 2,800 slots, about 10 minutes). */
export const BURST_GAP = 2_800n;
/** How far before an anchor a burst that ends after it is read from (proposed: 16,800 slots, about an hour). */
export const BURST_LOOKBACK = 16_800n;
/**
 * How far before the oldest anchor no log here holds a multiplier for the mint's UpdateMultiplier history is read first,
 * for the update in force at it (proposed: 16,800 slots, about an hour; owner, 2026-11-15). Where that read fixes
 * nothing and an update applied at once since, the history is read further back, each time MULTIPLIER_WIDEN times as
 * far, at last from the mint's creation (S11e review 2).
 */
export const MULTIPLIER_LOOKBACK = 16_800n;
/** How much further back each wider read of the UpdateMultiplier history reaches (proposed: four times). */
export const MULTIPLIER_WIDEN = 4n;
/** A burst under way whose accounts scaled by one split ratio so far held this share of the supply before it holds the reading (proposed: 10%). */
export const WAIT_COVERAGE = 0.1;
/** ... or this share, beside a reading WAIT_MOVE_TICKS from an anchor: a pool's vault adjusted first moved the price (proposed: 1%). */
export const WAIT_MIN_COVERAGE = 0.01;
/** A reading's move from an anchor at which a smaller pro-rata start (WAIT_MIN_COVERAGE) holds it (proposed: 1,000 ticks, about 10%). */
export const WAIT_MOVE_TICKS = 1_000;
/**
 * A burst that began more than this many slots before a reading is ongoing issuance, not an adjustment under way: the
 * signer never waits on it (proposed: 402,800 slots, about a day), so issuance every few minutes can never hold a ring.
 */
export const BURST_WAIT_MAX = 402_800n;
/** The program's step in ticks (MAX_STEP_TICK_WAD: 2,000, ×1.2214): a multiplier change at least this large flags. */
export const MULTIPLIER_STEP_TICKS = Number(MAX_STEP_TICK_WAD / WAD);
/**
 * The furthest past a slot with no block its next block may lie (proposed: 64 slots): a further answer is a node's
 * ledger edge, never taken. A slot's block is listed together with the slots this far after it (ownBlock).
 */
export const NEXT_BLOCK_MAX = 64n;
/** A mint an ask read, or the signer wanted walked, within this long is walked on by the signer's walker (proposed: 30 days). */
export const KEEP_CURRENT_MS = 30 * 86_400_000;
/**
 * How far before a reading's oldest anchor its rules read the mint's history: the longer of BURST_LOOKBACK and
 * MULTIPLIER_LOOKBACK (the first read; the multiplier rule reads further back only where that read fixes nothing). The
 * walker keeps a mint walked down to its next reading's anchor less this.
 */
export const HISTORY_LOOKBACK: bigint = BURST_LOOKBACK > MULTIPLIER_LOOKBACK ? BURST_LOOKBACK : MULTIPLIER_LOOKBACK;

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * The split ratios recognised (proposed): coprime n:m with n and m at most 10 and at least 3:2 either way (between 2:3
 * and 3:2 is ordinary issuance), and whole splits n:1 and 1:n up to SPLIT_MAX.
 */
export const SPLITS: readonly Split[] = (() => {
  const out = new Map<string, Split>();
  const add = (n: number, m: number) => out.set(`${n}:${m}`, { n, m, label: `${n}:${m}` });
  for (let n = 1; n <= 10; n++) for (let m = 1; m <= 10; m++) if (n !== m && gcd(n, m) === 1 && !(2 * n < 3 * m && 2 * m < 3 * n)) add(n, m);
  for (let n = 2; n <= SPLIT_MAX; n++) {
    add(n, 1);
    add(1, n);
  }
  return [...out.values()];
})();

/** How far `after / before` lands from split s, as a share of the split's own value. */
const offFrom = (before: bigint, after: bigint, s: Split): number => {
  const want = before * BigInt(s.n);
  const got = after * BigInt(s.m);
  return Number(got > want ? got - want : want - got) / Number(want);
};

/** The split ratio `after / before` is (the closest within SPLIT_TOLERANCE), or null. */
export function splitRatio(before: bigint, after: bigint): Split | null {
  if (before <= 0n || after <= 0n) return null;
  let best: { s: Split; off: number } | null = null;
  for (const s of SPLITS) {
    const off = offFrom(before, after, s);
    if (off <= SPLIT_TOLERANCE && (!best || off < best.off)) best = { s, off };
  }
  return best?.s ?? null;
}

/** The tick move a split makes in the raw-unit price (a forward split lowers it: 2:1 is about −6,931 ticks). */
export function splitMove(s: Split): number {
  return -Math.log(s.n / s.m) / Math.log(1.0001);
}

const TICK = 1e18;

/** A tick move in whole ticks (for evidence and the wait only; never signed). */
const ticksOf = (wad: bigint): number => Number(wad) / TICK;

/**
 * The supply at `slot` by the ledger: the supply read at its finalized slot less every change after `slot`; on the issuer
 * read's ledger (`reads`), the newest read at or before `slot` plus the changes it saw after that read up to `slot` (the
 * spec's "nearest read before it", docs/elysium-issuer-actions.md).
 */
export function supplyAt(l: SupplyLedger, slot: bigint): bigint {
  return supplyBoundsAt(l, slot).high;
}

/**
 * The supply at `slot` as a range: exact on the mint walk's ledger (low = high); on the issuer read's, at most the newest
 * read at or before `slot` plus the changes it saw since (`high`, supplyAt's), and at least the oldest read at or after
 * `slot` less the changes it saw between (`low`): holders' burns outside the authorities' transactions, which it does
 * not walk, only take supply away, so the true supply lies between (while no issuance hides behind them: UnseenIssuance).
 */
export function supplyBoundsAt(l: SupplyLedger, slot: bigint): { low: bigint; high: bigint } {
  if (slot < l.since) throw new RangeError(`slot ${slot} is before the history read (from ${l.since})`);
  if (l.reads) {
    let before: SupplyRead | null = null;
    let after: SupplyRead | null = null;
    for (const x of l.reads) {
      if (x.slot <= slot && (before === null || x.slot > before.slot)) before = x;
      if (x.slot >= slot && (after === null || x.slot < after.slot)) after = x;
    }
    if (before === null) throw new RangeError(`no supply read at or before slot ${slot}`);
    let high = before.supply;
    for (const c of l.changes) if (c.slot > before.slot && c.slot <= slot) high += c.net;
    if (after === null) return { low: high, high };
    let low = after.supply;
    for (const c of l.changes) if (c.slot > slot && c.slot <= after.slot) low -= c.net;
    return { low: low < high ? low : high, high };
  }
  let s = l.supply;
  for (const c of l.changes) if (c.slot > slot) s -= c.net;
  return { low: s, high: s };
}

/** A burst of the issuer's own supply changes (consecutive changes at most BURST_GAP slots apart). */
export interface Burst {
  /** The slots of its first and last change. */
  readonly first: bigint;
  readonly last: bigint;
  /** The supply just before its first change, and after it with the issuer's changes in it. */
  readonly before: bigint;
  readonly after: bigint;
  /**
   * On the issuer read's ledger, the least the supply just before its first change may have been (`before` is the most:
   * supplyBoundsAt); absent where it is exact. The rules decide only where the bracket cannot change their answer
   * (`unclearBurst`).
   */
  readonly beforeLow?: bigint;
  /** Each token account its changes touched: its balance before its first change in the burst and after its last. */
  readonly accounts: readonly ScaledAccount[];
}

/** The bursts of the issuer's changes at slots in (from, to] (from at or after the ledger's `since`), in slot order. */
export function burstsOf(l: SupplyLedger, from: bigint, to: bigint): Burst[] {
  const out: Burst[] = [];
  let cur: { first: bigint; last: bigint; issuer: bigint; accounts: Map<string, { owner: string | null; pre: bigint; post: bigint }> } | null = null;
  const close = () => {
    if (!cur) return;
    const { low, high: before } = supplyBoundsAt(l, cur.first - 1n);
    out.push({ first: cur.first, last: cur.last, before, after: before + cur.issuer, accounts: [...cur.accounts].map(([account, a]) => ({ account, ...a })), ...(low < before ? { beforeLow: low } : {}) });
  };
  for (const c of l.changes) {
    if (c.issuer === 0n || c.slot <= from || c.slot > to) continue;
    if (cur && c.slot - cur.last <= BURST_GAP) {
      cur.last = c.slot;
      cur.issuer += c.issuer;
    } else {
      close();
      cur = { first: c.slot, last: c.slot, issuer: c.issuer, accounts: new Map() };
    }
    for (const a of c.accounts ?? []) {
      const held = cur.accounts.get(a.account);
      if (held) {
        held.post = a.post;
        held.owner ??= a.owner;
      } else cur.accounts.set(a.account, { owner: a.owner, pre: a.pre, post: a.post });
    }
  }
  close();
  return out;
}

/**
 * How a burst scaled holders by split s: the share of the supply before it held by the accounts whose balance it took
 * from b to b · n/m (within SPLIT_TOLERANCE), and how many owners those accounts have.
 */
export function proRata(b: Burst, s: Split): { cover: number; owners: number } {
  if (b.before <= 0n) return { cover: 0, owners: 0 };
  let held = 0n;
  const owners = new Set<string>();
  for (const a of b.accounts) {
    if (a.pre <= 0n || offFrom(a.pre, a.post, s) > SPLIT_TOLERANCE) continue;
    held += a.pre;
    owners.add(a.owner ?? a.account);
  }
  return { cover: Number(held) / Number(b.before), owners: owners.size };
}

/**
 * The split a burst is, or null: it moved the supply by a split ratio, and the accounts it scaled by that same ratio
 * held SPLIT_COVERAGE of the supply before it, across SPLIT_HOLDERS owners.
 */
export function splitOf(b: Burst): { s: Split; cover: number; owners: number } | null {
  const s = splitRatio(b.before, b.after);
  if (!s) return null;
  const p = proRata(b, s);
  return p.cover >= SPLIT_COVERAGE && p.owners >= SPLIT_HOLDERS ? { s, ...p } : null;
}

/** The supply the accounts a burst took from b to b · n/m (within SPLIT_TOLERANCE) held before it. */
function heldBy(b: Pick<Burst, "accounts">, s: Split): bigint {
  let held = 0n;
  for (const a of b.accounts) if (a.pre > 0n && offFrom(a.pre, a.post, s) <= SPLIT_TOLERANCE) held += a.pre;
  return held;
}

/**
 * Whether the rules' answers on a burst could change across the supply before it that the issuer read's bracket allows
 * ([beforeLow, before]): a split ratio's tolerance edge or its coverage edge (SPLIT_COVERAGE), or the signer's wait's
 * coverage edges (WAIT_COVERAGE, WAIT_MIN_COVERAGE), inside it or on it, or a different nearest split ratio at its two
 * ends (the nearest ratio moves one way as the supply does, so the same at both ends means the same throughout). Every
 * condition is a range of that supply, so with none of their edges in the bracket each answer holds across it. Never on
 * an exact ledger.
 */
export function unclearBurst(b: Burst): boolean {
  if (b.beforeLow === undefined || b.beforeLow >= b.before) return false;
  const lo = Number(b.beforeLow);
  const hi = Number(b.before);
  const issued = Number(b.after - b.before);
  const within = (x: number) => Number.isFinite(x) && x >= lo && x <= hi;
  let most = 0n;
  for (const s of SPLITS) {
    // after / before = 1 + issued / before reaches the edge ρ·(1 ± tolerance) at before = issued / (ρ·(1 ± tolerance) − 1)
    for (const edge of [1 - SPLIT_TOLERANCE, 1 + SPLIT_TOLERANCE]) {
      const d = (s.n / s.m) * edge - 1;
      if (d !== 0 && within(issued / d)) return true;
    }
    const held = heldBy(b, s);
    if (held > 0n && within(Number(held) / SPLIT_COVERAGE)) return true;
    if (held > most) most = held;
  }
  for (const share of [WAIT_COVERAGE, WAIT_MIN_COVERAGE]) if (most > 0n && within(Number(most) / share)) return true;
  return splitRatio(b.beforeLow, b.beforeLow + (b.after - b.before))?.label !== splitRatio(b.before, b.after)?.label;
}

/** The largest share of the supply before a burst that it has scaled by any one split ratio so far (an adjustment under way). */
export function scaledShare(b: Burst): number {
  let best = 0;
  for (const s of SPLITS) best = Math.max(best, proRata(b, s).cover);
  return best;
}

/**
 * The split a reading crosses from an anchor by the ledger, as evidence, or null: the bursts of the issuer's changes
 * that end in (anchor, reading] (read from BURST_LOOKBACK before the anchor, so one that began before it counts whole,
 * from the supply before its first change) and are splits (`splitOf`: the supply's ratio, holders scaled pro rata). The
 * price is not consulted (S11d review 3: a genuine move beside a split must never veto it); the evidence records the
 * anchor's tick and the reading's move for the record. It reads nothing past the reading, so it answers the same
 * whenever it is asked once the reading's slot is finalized.
 */
export function splitAcross(l: SupplyLedger, anchor: Anchor, reading: Anchor): string | null {
  if (reading.slot <= anchor.slot || reading.slot > l.slot) return null;
  const from = maxOf(anchor.slot - BURST_LOOKBACK, l.since);
  const ended = burstsOf(l, from, reading.slot).filter((b) => b.last > anchor.slot);
  // on the issuer read's ledger, a burst its supply bracket could answer either way is decided on the exact supply
  const unclear = ended.find(unclearBurst);
  if (unclear) throw new SupplyUnclear(unclear);
  const splits = ended
    .map((b) => ({ b, x: splitOf(b) }))
    .filter((y): y is { b: Burst; x: NonNullable<ReturnType<typeof splitOf>> } => y.x !== null);
  if (!splits.length) return null;
  const each = (f: (y: (typeof splits)[number]) => string) => splits.map(f).join(",");
  const move = ticksOf(reading.tickWad - anchor.tickWad);
  return `a=${anchor.slot};tick=${anchor.tickWad};run=${each((y) => `${y.b.first}-${y.b.last}`)};supply=${each((y) => `${y.b.before}>${y.b.after}`)};ratio=${each((y) => y.x.s.label)};cover=${each((y) => y.x.cover.toFixed(3))};holders=${each((y) => String(y.x.owners))};move=${Math.round(move)}`;
}

/**
 * A burst around a reading that scales holders pro rata and may still be under way (the signer's wait, never a flag):
 * one with a change at or before the reading that a later change continues, or whose newest change is less than
 * BURST_GAP slots before the reading while the finalized history does not yet reach BURST_GAP past it; it holds the
 * reading when the accounts it scaled by one split ratio so far held WAIT_COVERAGE of the supply before it, or
 * WAIT_MIN_COVERAGE beside a reading WAIT_MOVE_TICKS from an anchor. Issuance (no holder scaled) never holds one, and a
 * burst that began more than BURST_WAIT_MAX before the reading is ongoing issuance, never waited on. Null otherwise.
 */
export function burstAround(l: SupplyLedger, reading: Anchor, anchors: readonly Anchor[]): Burst | null {
  const moved = anchors.some((a) => a.slot < reading.slot && Math.abs(ticksOf(reading.tickWad - a.tickWad)) >= WAIT_MOVE_TICKS);
  for (const b of burstsOf(l, l.since, l.slot)) {
    // after the reading, or over BURST_GAP before it (a change continuing it would have come by then)
    if (b.first > reading.slot || reading.slot >= b.last + BURST_GAP) continue;
    // ended at or before the reading, and the history shows nothing came within BURST_GAP after it
    if (b.last <= reading.slot && l.slot >= b.last + BURST_GAP) continue;
    // going on for over a day: issuance, not an adjustment
    if (reading.slot - b.first > BURST_WAIT_MAX) continue;
    // on the issuer read's ledger, a burst its supply bracket could answer either way is decided on the exact supply
    if (unclearBurst(b)) throw new SupplyUnclear(b);
    const cover = scaledShare(b);
    if (cover >= WAIT_COVERAGE || (moved && cover >= WAIT_MIN_COVERAGE)) return b;
  }
  return null;
}

/** The issuer of a stock mint: config's snapshot, else its authorities (config's issuerOf), else null. */
export function issuerKeyOf(mint: string, state: Pick<IssuerState, "mintAuthority" | "freezeAuthority">): IssuerKey | null {
  return SOL_STOCK_TOKENS.find((t) => t.mint === mint)?.issuer ?? issuerOf(state.mintAuthority, state.freezeAuthority);
}

/** A multiplier schedule as evidence (the extension as read; each float in its shortest exact form). */
const scheduleWords = (s: ScaledUi) => `m=${s.multiplier};n=${s.newMultiplier};e=${s.effectiveAt}`;

/** The multiplier in force at a block time by the extension as read: its new one once its effective time is at or before it. */
export const multiplierAt = (s: ScaledUi, time: number): number => (s.effectiveAt <= time ? s.newMultiplier : s.multiplier);

/**
 * Whether an UpdateMultiplier applied at once (its effective time at or before its own block time: Token-2022 sets the
 * multiplier then). One sent with time 0 or less always did (Token-2022 floors it to 0), so no block time is read for it.
 */
async function atOnce(reader: Pick<IssuerReader, "blockTime">, u: MultiplierUpdate, opt: { signal?: AbortSignal }): Promise<boolean> {
  if (u.effectiveAt <= 0) return true;
  return u.effectiveAt <= (await reader.blockTime(u.slot, opt));
}

/** Whether the extension holds a change some block times see and others do not (its two fields differ and it was ever scheduled). */
const pendingIn = (s: ScaledUi) => s.multiplier !== s.newMultiplier && s.effectiveAt > 0;

/** Whether a multiplier change from `was` to `now` is large enough to make a step: |ln(now / was)| of MULTIPLIER_STEP_TICKS or more. */
export function multiplierStep(was: number, now: number): boolean {
  if (!(was > 0) || !(now > 0) || !Number.isFinite(was) || !Number.isFinite(now)) return false;
  return Math.abs(Math.log(now / was)) / Math.log(1.0001) >= MULTIPLIER_STEP_TICKS;
}

/**
 * The corporate action a stock reading crosses from any of its anchors (the ring's reading before it and each holding
 * market's `lastObs` before it), by the issuer's data: the multiplier rule, then (Backpack) the split rule, each naming
 * the newest anchor from which the action shows. Null when there is no anchor or no action. Throws IssuerNotRead when
 * the mint, a block time or the mint's history does not read, and IssuerNotFinal when the split rule needs the reading's
 * slot finalized (`hold` slots past it, for the standby: S11d review 3): checked before the history is walked, against
 * `finalized` (the caller's finalized slot) when given, then by the mint's own finalized read. `signing` (the signer)
 * also refuses a reading inside an adjustment that may still be under way (AdjustmentUnderWay). `seen`, when given, takes
 * the multiplier in force at the reading (logged with it as `mult=`), read even with no anchor.
 */
export async function corporateAction(
  reader: IssuerReader,
  mint: string,
  reading: Anchor,
  anchors: readonly Anchor[],
  o: { signal?: AbortSignal; finalized?: bigint; signing?: boolean; hold?: bigint; seen?: { multiplier?: number } } = {},
): Promise<CorporateAction | null> {
  const before = anchorsBefore(anchors, reading.slot);
  if (!before.length && !o.seen) return null;
  const opt = o.signal ? { signal: o.signal } : {};
  const state = await reader.state(mint, o.signal);
  const s = state.scaled;
  const backpack = issuerKeyOf(mint, state) === "backpack";
  const hold = o.hold ?? 0n;
  /** A Backpack reading's mint history is walked only once its blockId is finalized (for the standby, `hold` slots more). */
  const finalFirst = () => {
    if (o.finalized !== undefined && reading.slot + hold > o.finalized) {
      throw new IssuerNotFinal(
        hold > 0n
          ? `the standby signs a Backpack reading once its blockId ${reading.slot} has been finalized for ${hold} slots (finalized ${o.finalized}), so the primary signs it first`
          : `its blockId ${reading.slot} is not finalized yet (${o.finalized}): the issuer's supply at it reads once it is`,
        o.finalized - hold,
      );
    }
  };
  if (s) {
    // the multiplier in force at this reading: its block time only when the extension holds a change some times do not see
    const tb = pendingIn(s) ? await reader.blockTime(reading.slot, opt) : null;
    const now = tb === null ? s.newMultiplier : multiplierAt(s, tb);
    if (o.seen) o.seen.multiplier = now;
    // anchors no log here holds a multiplier for are measured through the mint's UpdateMultiplier history (owner,
    // 2026-11-15), on every mint with the extension (S11e review 2: an update sent with time 0 leaves the extension
    // looking never updated; S11e review: a change applied at once and then a schedule leaves only the schedule). Read
    // once from MULTIPLIER_LOOKBACK before the oldest of them to the reading, and further back only where it must be
    const unlogged = before.filter((a) => a.multiplier === undefined);
    // on a Backpack mint this is the split rule's own walk: held for finality (the standby's hold too) before it, as there
    if (unlogged.length && backpack) finalFirst();
    const history = unlogged.length ? { current: await updatesFrom(reader, mint, maxOf(0n, unlogged[0]!.slot - MULTIPLIER_LOOKBACK), reading.slot, o) } : null;
    // the newest anchor whose multiplier differs by a step (block times rise with slots: older anchors by the extension
    // cross the same change)
    for (const a of [...before].reverse()) {
      let ta: number | null = null;
      let was = now;
      let from: "log" | "ext" | "hist" = "ext";
      let since: MultiplierUpdate | undefined;
      if (a.multiplier !== undefined) {
        was = a.multiplier;
        from = "log";
      } else if (history && (since = history.current.updates.find((u) => u.slot > a.slot && u.slot <= reading.slot))) {
        // an update landed since the anchor: the history fixes what was in force there, whatever the extension shows now,
        // read back as far as it takes to the update in force at the anchor (owner, 2026-11-16: also where only schedules
        // landed since, since a schedule that had come by the anchor and was replaced since is gone from the extension)
        const at = await inForceAt(reader, mint, history, a.slot, reading.slot, { ...o, stored: await storedSince(reader, history.current.updates, a.slot, s, opt) });
        if (at === null) {
          throw new MultiplierUnknown(`an UpdateMultiplier applied at once after the anchor at slot ${a.slot} (the first update since is at slot ${since.slot}), and the mint's whole history, read down to its creation, shows no update that fixes the multiplier in force at that anchor (a reading the other box signed)`);
        }
        was = at.multiplier;
        ta = at.ta;
        from = "hist";
      }
      if (from === "ext") {
        // the extension shows no change between them: no older block time needed
        if (tb === null || s.effectiveAt > tb) was = now;
        else was = multiplierAt(s, (ta = await reader.blockTime(a.slot, opt)));
      }
      if (multiplierStep(was, now)) {
        return { kind: "multiplier", anchor: a.slot, evidence: `a=${a.slot};was=${was};now=${now};from=${from};ta=${ta ?? ""};tb=${tb ?? ""};${scheduleWords(s)}${from === "hist" ? `;u=${since!.slot}` : ""}` };
      }
    }
  }
  if (!before.length || !backpack) return null;
  finalFirst();
  const since = maxOf(0n, before[0]!.slot - BURST_LOOKBACK);
  const splitRule = (l: SupplyLedger): CorporateAction | null => {
    if (reading.slot > l.slot) throw new IssuerNotFinal(`its blockId ${reading.slot} is past the finalized history (${l.slot}): the issuer's supply at it reads once it is finalized`, l.slot);
    if (o.signing) {
      const b = burstAround(l, reading, before);
      if (b) {
        throw new AdjustmentUnderWay(
          b,
          `the issuer is adjusting holders' balances around its blockId (issuer changes from slot ${b.first}, the newest at ${b.last}, moving the supply ${b.before} to ${b.after}, holders of ${Math.round(scaledShare(b) * 100)}% of it scaled by one split ratio so far): the signer waits until none has come for ${BURST_GAP} slots`,
        );
      }
    }
    for (const a of [...before].reverse()) {
      const ev = splitAcross(l, a, reading);
      if (ev) return { kind: "split", anchor: a.slot, evidence: ev };
    }
    return null;
  };
  const l = await reader.ledger(mint, since, { upTo: reading.slot, ...opt });
  try {
    return splitRule(l);
  } catch (err) {
    // the issuer read's bracketed supply cannot decide (review, 2026-12-01: holders' burns outside the authorities'
    // transactions moved a reverse split out of tolerance, or issuance beside an adjustment into it): the exact ledger
    // decides, the mint walk's (a reader with only the issuer read refuses it as not covered)
    if (!(err instanceof SupplyUnclear) || !l.reads) throw err;
    return splitRule(await reader.ledger(mint, since, { upTo: reading.slot, exact: true, ...opt }));
  }
}

/** A read of the mint's UpdateMultiplier history: every update in (since, the reading], in history order (since 0: the whole history). */
export interface UpdateHistory {
  readonly since: bigint;
  readonly updates: readonly MultiplierUpdate[];
}

/**
 * The mint's UpdateMultiplier transactions (and its extension's Initialize) after `since` up to the reading, from its
 * finalized history (the reading's slot must be finalized: IssuerNotFinal until it is, checked against `finalized` when
 * given). Since 0, the walk reaches the mint's creation.
 */
async function updatesFrom(reader: IssuerReader, mint: string, since: bigint, slot: bigint, o: { signal?: AbortSignal; finalized?: bigint }): Promise<UpdateHistory> {
  if (o.finalized !== undefined && slot > o.finalized) throw new IssuerNotFinal(`its blockId ${slot} is not finalized yet (${o.finalized}): the mint's UpdateMultiplier history at it reads once it is`, o.finalized);
  const l = await reader.ledger(mint, since, { upTo: slot, ...(o.signal ? { signal: o.signal } : {}) });
  if (slot > l.slot) throw new IssuerNotFinal(`its blockId ${slot} is past the finalized history (${l.slot}): the mint's UpdateMultiplier history at it reads once it is`, l.slot);
  return { since, updates: [...(l.multipliers ?? [])].sort(byUpdateOrder) };
}

/**
 * The multiplier the extension stores now when no update after `slot` in the history read applied at once (owner,
 * 2026-11-16): Token-2022 copies a new multiplier into the stored one only when an update applies at once, so with only
 * schedules since, the multiplier stored at `slot` is the one stored now, and it is what a schedule pending at `slot`
 * left in force there. Undefined when one applied at once since (the multiplier stored at `slot` is gone: the history
 * fixes it alone), or the mint has no extension.
 */
async function storedSince(reader: Pick<IssuerReader, "blockTime">, updates: readonly MultiplierUpdate[], slot: bigint, s: ScaledUi | null, opt: { signal?: AbortSignal }): Promise<number | undefined> {
  if (!s) return undefined;
  for (const u of updates) if (u.slot > slot && (await atOnce(reader, u, opt))) return undefined;
  return s.multiplier;
}

/**
 * The multiplier in force at `slot` by the mint's UpdateMultiplier history (S11e review 2): from the history read so far,
 * else read further back, each time MULTIPLIER_WIDEN times as far before the slot, at last from the mint's creation
 * (whose Initialize fixes the first multiplier), until an update fixes it. `h.current` keeps the widest read for the
 * next anchor. With `stored` (no update since `slot` applied at once: `storedSince`), the read goes back only to the
 * latest update at or before `slot` (owner, 2026-11-16), and with none in the mint's whole history, `stored` was in
 * force there (no update ever changed it). Null when even the whole history fixes nothing. A walk that stops at its
 * bounds throws WalkStopped: asked again, it goes on from where it stopped (the signer refuses for now meanwhile).
 */
async function inForceAt(reader: IssuerReader, mint: string, h: { current: UpdateHistory }, slot: bigint, reading: bigint, o: { signal?: AbortSignal; finalized?: bigint; stored?: number | undefined }): Promise<{ multiplier: number; ta: number | null } | null> {
  const opt = o.signal ? { signal: o.signal } : {};
  // where the reader's own ledgers begin (the issuer read's first supply read of the mint): read from there before any
  // wider read leaves them for the mint walk (review, 2026-12-01: a ×4 step jumped past a month of the issuer read's
  // coverage to a mint walk a busy token cannot finish)
  const own = reader.coverageStart?.(mint) ?? null;
  for (let span = MULTIPLIER_LOOKBACK * MULTIPLIER_WIDEN; ; span *= MULTIPLIER_WIDEN) {
    const at = await multiplierFromHistory(reader, h.current.updates, slot, opt, o.stored);
    if (at !== null) return at;
    if (h.current.since === 0n) return o.stored !== undefined ? { multiplier: o.stored, ta: null } : null;
    let since = slot > span ? slot - span : 0n;
    if (own !== null && since < own && h.current.since > own) since = own;
    if (since < h.current.since) h.current = await updatesFrom(reader, mint, since, reading, o);
  }
}

/**
 * The multiplier in force at `slot` by the mint's UpdateMultiplier history (owner, 2026-11-15): the latest update at or
 * before it fixes it when it applied at once (its effective time at or before its own block time) or its effective time
 * had come by the slot's block time; a schedule still pending there leaves in force the extension's multiplier, which
 * only an update applied at once sets (Token-2022's UpdateMultiplier: S11e review), so the latest such update before it
 * fixes it, or `stored` when given (the multiplier stored since `slot`, no update after it having applied at once:
 * owner, 2026-11-16). Null when the history read holds none of these. Also the slot's block time when it was read.
 */
export async function multiplierFromHistory(reader: Pick<IssuerReader, "blockTime">, updates: readonly MultiplierUpdate[], slot: bigint, opt: { signal?: AbortSignal } = {}, stored?: number): Promise<{ multiplier: number; ta: number | null } | null> {
  const upTo = updates.filter((u) => u.slot <= slot).sort(byUpdateOrder);
  const latest = upTo.at(-1);
  if (!latest) return null;
  if (await atOnce(reader, latest, opt)) return { multiplier: latest.multiplier, ta: null };
  const ta = await reader.blockTime(slot, opt);
  if (latest.effectiveAt <= ta) return { multiplier: latest.multiplier, ta };
  if (stored !== undefined) return { multiplier: stored, ta };
  for (let i = upTo.length - 2; i >= 0; i--) if (await atOnce(reader, upTo[i]!, opt)) return { multiplier: upTo[i]!.multiplier, ta };
  return null;
}

/** The anchors before `slot`, one per slot (the lowest tick kept on a tie never matters: one slot, one reading), oldest first. */
export function anchorsBefore(anchors: readonly Anchor[], slot: bigint): Anchor[] {
  const by = new Map<bigint, Anchor>();
  for (const a of anchors) if (a.slot < slot && !by.has(a.slot)) by.set(a.slot, a);
  return [...by.values()].sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
}

/** A STEP flag's evidence as the signer logged it in a reading's audit inputs (`:step=<kind>(<evidence>)`), or null. */
export function loggedStep(inputs: string): { kind: "multiplier" | "split"; fields: Record<string, string> } | null {
  const m = /:step=(multiplier|split)\(([^)]*)\)/.exec(inputs);
  if (!m) return null;
  const fields: Record<string, string> = {};
  for (const part of m[2]!.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) fields[part.slice(0, i)] = part.slice(i + 1);
  }
  return { kind: m[1] as "multiplier" | "split", fields };
}

/** The multiplier the signer logged with a stock reading (`:mult=<x>` in its audit inputs), or null. */
export function loggedMultiplier(inputs: string): number | null {
  const m = /:mult=([^:]+)/.exec(inputs);
  if (!m) return null;
  const x = Number(m[1]);
  return Number.isFinite(x) && x > 0 ? x : null;
}

/** The watchdog's answer on logged evidence: it holds, it cannot be checked (why, for the page), or why it does not hold. */
export type Recheck = "ok" | { readonly unverifiable: string } | { readonly why: string };

/** A slot's block time as the rule reads it, and whether it is the slot's own block's (false: the slot has none, so the next block's). */
async function ownTime(reader: IssuerReader, slot: bigint, opt: { signal?: AbortSignal }): Promise<{ time: number; own: boolean }> {
  try {
    return { time: await reader.blockTime(slot, { ...opt, exact: true }), own: true };
  } catch (err) {
    if (!(err instanceof NoBlock)) throw err;
  }
  return { time: await reader.blockTime(slot, opt), own: false };
}

/**
 * The watchdog's check of a STEP flag against the evidence this box's signer logged with it, by the same rule. A split
 * is checked on the mint's finalized history (a history that does not reach the reading's slot yet, on a node whose
 * finalized bank is behind, throws IssuerNotFinal: asked again, never taken for a split that is not there). A
 * multiplier flag is checked while the extension still reads as logged (else unverifiable: what the signer read is
 * gone), with `anchorMultiplier` the multiplier this box's signer logged with the anchor's reading; a flag whose
 * numbers fail the rule is a mismatch only when the block times behind that answer are certain (each the slot's own
 * block, and the times the signer logged), else unverifiable (S11d review 3: a node whose ledger starts after the anchor
 * once answered a time days late, and a false brake costs a 72-hour timelock).
 */
export async function recheckLogged(
  reader: IssuerReader,
  mint: string,
  reading: Anchor,
  logged: NonNullable<ReturnType<typeof loggedStep>>,
  o: { anchorMultiplier?: number | null; signal?: AbortSignal } = {},
): Promise<Recheck> {
  const f = logged.fields;
  const opt = o.signal ? { signal: o.signal } : {};
  if (!/^\d+$/.test(f.a ?? "")) return { why: `the signer's log names no anchor for its STEP evidence (${JSON.stringify(f)})` };
  const a = BigInt(f.a!);
  if (a >= reading.slot) return { why: `the signer's log measures the step from slot ${a}, not before the reading` };
  if (logged.kind === "multiplier") return recheckMultiplier(reader, mint, reading.slot, a, f, o.anchorMultiplier, opt);
  const state = await reader.state(mint, o.signal);
  if (issuerKeyOf(mint, state) !== "backpack") return { why: "it logs a split on a token whose issuer carries splits in its multiplier" };
  const since = maxOf(0n, a - BURST_LOOKBACK);
  let l = await reader.ledger(mint, since, { upTo: reading.slot, ...opt });
  if (reading.slot > l.slot) throw new IssuerNotFinal(`its blockId ${reading.slot} is past the finalized history read here (${l.slot}): checked again once it is finalized here`, l.slot);
  const tick = /^-?\d+$/.test(f.tick ?? "") ? BigInt(f.tick!) : 0n;
  let found: string | null;
  try {
    found = splitAcross(l, { slot: a, tickWad: tick }, reading);
  } catch (err) {
    // a bracketed supply the rule cannot decide on: checked on the exact ledger, as the signer decides
    if (!(err instanceof SupplyUnclear) || !l.reads) throw err;
    l = await reader.ledger(mint, since, { upTo: reading.slot, exact: true, ...opt });
    found = splitAcross(l, { slot: a, tickWad: tick }, reading);
  }
  return found
    ? "ok"
    : { why: `the mint's finalized history shows no burst of the issuer's supply changes ending between slots ${a} and ${reading.slot} that moved the supply by a split ratio and scaled holders of ${SPLIT_COVERAGE * 100}% of it, across ${SPLIT_HOLDERS} owners, by that ratio` };
}

async function recheckMultiplier(reader: IssuerReader, mint: string, slot: bigint, a: bigint, f: Record<string, string>, anchorMultiplier: number | null | undefined, opt: { signal?: AbortSignal }): Promise<Recheck> {
  const state = await reader.state(mint, opt.signal);
  const s = state.scaled;
  if (!s || scheduleWords(s) !== `m=${f.m};n=${f.n};e=${f.e}`) return { unverifiable: `the mint's extension has been updated since (the signer read m=${f.m};n=${f.n};e=${f.e}), so the change it read can no longer be read` };
  // the signer's own numbers, when it logged them, must make a step
  if (f.was !== undefined && f.now !== undefined && !multiplierStep(Number(f.was), Number(f.now))) {
    return { why: `the signer logged a multiplier change from ${f.was} to ${f.now}, smaller than a step (${MULTIPLIER_STEP_TICKS} ticks)` };
  }
  const tb = pendingIn(s) ? await ownTime(reader, slot, opt) : null;
  const now = tb === null ? s.newMultiplier : multiplierAt(s, tb.time);
  let ta: { time: number; own: boolean } | null = null;
  let was: number;
  if (f.from === "log") {
    // the multiplier this box's signer logged with the anchor's reading, as it measured from
    if (anchorMultiplier === undefined || anchorMultiplier === null) return { unverifiable: `the signer measured from the multiplier it logged with its reading at slot ${a} (${f.was}), and its log here holds none with that reading` };
    if (f.was !== undefined && Number(f.was) !== anchorMultiplier) return { why: `the signer measured from multiplier ${f.was} at slot ${a}, but its log holds ${anchorMultiplier} with that reading` };
    was = anchorMultiplier;
  } else if (f.from === "hist") {
    // measured through the mint's UpdateMultiplier history (owner, 2026-11-15): the same history, read here as far back
    // as it takes (S11e review 2), to the update in force at the anchor where only schedules landed since too (owner,
    // 2026-11-16: the extension read here is the signer's, checked above, so its stored multiplier is too)
    const h = { current: await updatesFrom(reader, mint, maxOf(0n, a - MULTIPLIER_LOOKBACK), slot, opt) };
    if (!h.current.updates.some((u) => u.slot > a && u.slot <= slot)) return { why: `the signer measured from the mint's UpdateMultiplier history, and the history read here shows no update between slots ${a} and ${slot}` };
    const at = await inForceAt(reader, mint, h, a, slot, { ...opt, stored: await storedSince(reader, h.current.updates, a, s, opt) });
    if (at === null) return { unverifiable: `the mint's whole UpdateMultiplier history read here does not fix the multiplier in force at slot ${a}` };
    was = at.multiplier;
  } else if (tb === null || s.effectiveAt > tb.time) was = now;
  else was = multiplierAt(s, (ta = await ownTime(reader, a, opt)).time);
  if (multiplierStep(was, now)) return "ok";
  const words = `the ScaledUiAmount schedule the signer logged (m=${f.m};n=${f.n};e=${f.e}) makes no step from slot ${a} to ${slot} here: multiplier ${was} to ${now}${tb ? `, at block times ${ta ? ta.time : "-"} to ${tb.time}` : ""}`;
  // a mismatch only on block times that are certain: each the slot's own block's, and what the signer logged
  if ([ta, tb].some((x) => x !== null && !x.own)) return { unverifiable: `${words}; a block time read here is the next block's, not the slot's own` };
  const differs = (logged: string | undefined, here: { time: number } | null) => here !== null && logged !== undefined && logged !== "" && logged !== String(here.time);
  if (differs(f.ta, ta) || differs(f.tb, tb)) return { unverifiable: `${words}; the signer logged block times ${f.ta || "-"} to ${f.tb || "-"}, so one side's upstream answered a block time wrong` };
  return { why: words };
}

// ---------------------------------------------------------------------------------------------------------------
// Block times, kept per slot
// ---------------------------------------------------------------------------------------------------------------

/** Block times by slot: `exact` when the slot has its own block, else the next block's time. */
export interface TimeBook {
  get(slot: bigint): { time: number; exact: boolean } | null;
  put(slot: bigint, time: number, exact: boolean): void;
}

/** A TimeBook in memory: the `keep` slots used last. */
export function memoryTimeBook(keep = 4_096): TimeBook {
  const m = new Map<bigint, { time: number; exact: boolean }>();
  return {
    get: (slot) => {
      const v = m.get(slot);
      if (!v) return null;
      m.delete(slot);
      m.set(slot, v);
      return v;
    },
    put: (slot, time, exact) => {
      m.delete(slot);
      m.set(slot, { time, exact });
      while (m.size > keep) m.delete(m.keys().next().value!);
    },
  };
}

const columnsOf = (db: Database, table: string): string[] => db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((r) => r.name);

/**
 * A TimeBook in sqlite (the signer's, the watchdog's): the `keep` slots used last, every `trimEvery` puts, so a quiet
 * ring's anchor looked up again stays while slots nobody asks for again go (S11d review 3: trimmed by slot, it dropped
 * exactly the old anchors it was kept for).
 */
export function sqliteTimeBook(db: Database, keep = 100_000, trimEvery = 1_000): TimeBook {
  db.exec("CREATE TABLE IF NOT EXISTS block_times (slot INTEGER PRIMARY KEY, time INTEGER NOT NULL, exact INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0) STRICT");
  if (!columnsOf(db, "block_times").includes("used")) db.exec("ALTER TABLE block_times ADD COLUMN used INTEGER NOT NULL DEFAULT 0");
  db.exec("CREATE INDEX IF NOT EXISTS block_times_used ON block_times (used)");
  let use = db.query<{ u: number | null }, []>("SELECT MAX(used) AS u FROM block_times").get()?.u ?? 0;
  const get = db.query<{ time: number; exact: number }, [number]>("SELECT time, exact FROM block_times WHERE slot = ?");
  const touch = db.query("UPDATE block_times SET used = ? WHERE slot = ?");
  const set = db.query("INSERT INTO block_times (slot, time, exact, used) VALUES (?, ?, ?, ?) ON CONFLICT (slot) DO UPDATE SET time = excluded.time, exact = excluded.exact, used = excluded.used");
  const count = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM block_times");
  const trim = db.query("DELETE FROM block_times WHERE slot NOT IN (SELECT slot FROM block_times ORDER BY used DESC LIMIT ?)");
  let puts = 0;
  return {
    get: (slot) => {
      const r = get.get(Number(slot));
      if (!r) return null;
      touch.run(++use, Number(slot));
      return { time: r.time, exact: r.exact === 1 };
    },
    put: (slot, time, exact) => {
      set.run(Number(slot), time, exact ? 1 : 0, ++use);
      if (++puts % trimEvery === 0 && count.get()!.n > keep) trim.run(keep);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Each mint's walked history, kept
// ---------------------------------------------------------------------------------------------------------------

/**
 * A walked stretch of a mint's finalized signatures: every signature at a slot in (lo, hi] was read (each successful
 * transaction fetched once), and `resume` is a signature at a slot above `lo` to page further down from (null: from
 * the newest).
 */
export interface Walked {
  readonly lo: bigint;
  readonly hi: bigint;
  readonly resume: string | null;
}

/**
 * A mint's walks: the stretch walked, a newer one being walked down to it, the slot of the mint's creation once walked,
 * when an ask last read its history or the signer last wanted it walked (box ms; the walker walks on the mints asked for
 * or wanted lately), and the floor wanted (where its next reading's walk starts), kept with the walk for a restart.
 */
export interface Walks {
  readonly main: Walked | null;
  readonly top: Walked | null;
  readonly born: bigint | null;
  readonly asked?: number | null;
  readonly floor?: bigint | null;
}

/**
 * Where a history walk keeps its stretches, keyed by the address whose signatures it lists: a mint's (SupplyBook) or an
 * issuer authority's (ActionBook, the issuer read's).
 */
export interface WalkStore {
  walks(key: string): Walks;
  setWalks(key: string, w: Walks): void;
  /** The signatures read at `slot` (a stretch's lowest slot, which may be read in part). */
  walked(key: string, slot: bigint): Set<string>;
  putWalked(key: string, slot: bigint, signature: string): void;
  /** Forgets the signatures read at every slot but those in `keep` (each stretch's lowest). */
  pruneWalked(key: string, keep: readonly bigint[]): void;
}

/** Each mint's walked history, as the issuer reader keeps it: in sqlite (the signer's, the watchdog's) or in memory. */
export interface SupplyBook extends WalkStore {
  /** Every mint with walks kept. */
  mints(): string[];
  /** Its supply changes at slots in (after, upTo], in slot order. */
  changes(mint: string, after: bigint, upTo: bigint): SupplyChange[];
  putChange(mint: string, c: SupplyChange): void;
  /** Its UpdateMultiplier transactions at slots in (after, upTo], every one of each, in history order (owner, 2026-11-15). */
  updates(mint: string, after: bigint, upTo: bigint): MultiplierUpdate[];
  putUpdate(mint: string, u: MultiplierUpdate): void;
  /** Its SetAuthority changes for the tracked roles at slots in (after, upTo], in history order (review, 2026-12-01). */
  authorityChanges(mint: string, after: bigint, upTo: bigint): AuthorityRecord[];
  putAuthority(mint: string, a: AuthorityRecord): void;
}

const NO_WALKS: Walks = { main: null, top: null, born: null, asked: null, floor: null };
const bySlot = (a: SupplyChange, b: SupplyChange) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0);

/** A SupplyBook in memory (tests, and a reader given none). */
export function memorySupplyBook(): SupplyBook {
  const walks = new Map<string, Walks>();
  const changes = new Map<string, Map<string, SupplyChange>>();
  const updates = new Map<string, Map<string, MultiplierUpdate>>();
  const authorities = new Map<string, Map<string, AuthorityRecord>>();
  const walked = new Map<string, Map<bigint, Set<string>>>();
  return {
    authorityChanges: (mint, after, upTo) =>
      [...(authorities.get(mint)?.values() ?? [])].filter((a) => a.slot > after && a.slot <= upTo).sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : a.index - b.index)),
    putAuthority: (mint, a) => {
      const m = authorities.get(mint) ?? new Map<string, AuthorityRecord>();
      m.set(`${a.signature}:${a.index}`, a);
      authorities.set(mint, m);
    },
    updates: (mint, after, upTo) => [...(updates.get(mint)?.values() ?? [])].filter((u) => u.slot > after && u.slot <= upTo).sort(byUpdateOrder),
    putUpdate: (mint, u) => {
      const m = updates.get(mint) ?? new Map<string, MultiplierUpdate>();
      m.set(`${u.signature}:${u.index ?? 0}`, u);
      updates.set(mint, m);
    },
    walks: (mint) => walks.get(mint) ?? NO_WALKS,
    setWalks: (mint, w) => void walks.set(mint, w),
    mints: () => [...walks.keys()],
    changes: (mint, after, upTo) => [...(changes.get(mint)?.values() ?? [])].filter((c) => c.slot > after && c.slot <= upTo).sort(bySlot),
    putChange: (mint, c) => {
      const m = changes.get(mint) ?? new Map<string, SupplyChange>();
      m.set(c.signature, c);
      changes.set(mint, m);
    },
    walked: (mint, slot) => new Set(walked.get(mint)?.get(slot) ?? []),
    putWalked: (mint, slot, signature) => {
      const m = walked.get(mint) ?? new Map<bigint, Set<string>>();
      m.set(slot, (m.get(slot) ?? new Set()).add(signature));
      walked.set(mint, m);
    },
    pruneWalked: (mint, keep) => {
      const m = walked.get(mint);
      if (m) for (const slot of [...m.keys()]) if (!keep.includes(slot)) m.delete(slot);
    },
  };
}

/** A SupplyBook in sqlite: the signer's (signer.sqlite) and the watchdog's (the box database), kept across restarts. */
export function sqliteSupplyBook(db: Database): SupplyBook {
  db.exec(`CREATE TABLE IF NOT EXISTS mint_walks (mint TEXT PRIMARY KEY, walks TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS mint_changes (mint TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, net TEXT NOT NULL, issuer TEXT NOT NULL, accounts TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (mint, signature)) STRICT;
    CREATE INDEX IF NOT EXISTS mint_changes_slot ON mint_changes (mint, slot);
    CREATE TABLE IF NOT EXISTS mint_walked (mint TEXT NOT NULL, slot INTEGER NOT NULL, signature TEXT NOT NULL, PRIMARY KEY (mint, slot, signature)) STRICT;`);
  // a book walked before the issuer's accounts were kept (S11d review 3) is walked again, so every change carries them
  if (!columnsOf(db, "mint_changes").includes("accounts")) db.exec("ALTER TABLE mint_changes ADD COLUMN accounts TEXT NOT NULL DEFAULT '[]'; DELETE FROM mint_changes; DELETE FROM mint_walks; DELETE FROM mint_walked;");
  // a book walked before UpdateMultiplier transactions were kept (owner, 2026-11-15), or before every one of a
  // transaction and the extension's Initialize were (S11e review 2: the table kept a transaction's last update only), is
  // walked again, so every stretch has them all
  if (!columnsOf(db, "mint_multipliers").includes("ix")) {
    db.exec(`DROP TABLE IF EXISTS mint_multipliers;
      CREATE TABLE mint_multipliers (mint TEXT NOT NULL, signature TEXT NOT NULL, ix INTEGER NOT NULL, slot INTEGER NOT NULL, multiplier REAL NOT NULL, effective INTEGER NOT NULL, PRIMARY KEY (mint, signature, ix)) STRICT;
      CREATE INDEX mint_multipliers_slot ON mint_multipliers (mint, slot);
      DELETE FROM mint_changes; DELETE FROM mint_walks; DELETE FROM mint_walked;`);
  }
  // each change's moves and the mint's authority changes (review, 2026-12-01: the issuer's part by the delegate in force
  // at its slot); rows walked before keep their part as told then, with no moves, and need no walk again
  if (!columnsOf(db, "mint_changes").includes("moves")) db.exec("ALTER TABLE mint_changes ADD COLUMN moves TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS mint_authorities (mint TEXT NOT NULL, signature TEXT NOT NULL, ix INTEGER NOT NULL, slot INTEGER NOT NULL, role TEXT NOT NULL, from_key TEXT, to_key TEXT, PRIMARY KEY (mint, signature, ix)) STRICT;
    CREATE INDEX IF NOT EXISTS mint_authorities_slot ON mint_authorities (mint, slot);`);
  const getAuthorities = db.query<{ signature: string; ix: number; slot: number; role: string; from_key: string | null; to_key: string | null }, [string, number, number]>("SELECT signature, ix, slot, role, from_key, to_key FROM mint_authorities WHERE mint = ? AND slot > ? AND slot <= ? ORDER BY slot, signature, ix");
  const putAuthority = db.query("INSERT OR IGNORE INTO mint_authorities (mint, signature, ix, slot, role, from_key, to_key) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const getUpdates = db.query<{ signature: string; ix: number; slot: number; multiplier: number; effective: number }, [string, number, number]>("SELECT signature, ix, slot, multiplier, effective FROM mint_multipliers WHERE mint = ? AND slot > ? AND slot <= ? ORDER BY slot, signature, ix");
  const putUpdate = db.query("INSERT OR IGNORE INTO mint_multipliers (mint, signature, ix, slot, multiplier, effective) VALUES (?, ?, ?, ?, ?, ?)");
  const getWalks = db.query<{ walks: string }, [string]>("SELECT walks FROM mint_walks WHERE mint = ?");
  const setWalks = db.query("INSERT INTO mint_walks (mint, walks) VALUES (?, ?) ON CONFLICT (mint) DO UPDATE SET walks = excluded.walks");
  const allMints = db.query<{ mint: string }, []>("SELECT mint FROM mint_walks ORDER BY mint");
  const getChanges = db.query<{ signature: string; slot: number; net: string; issuer: string; accounts: string; moves: string | null }, [string, number, number]>("SELECT signature, slot, net, issuer, accounts, moves FROM mint_changes WHERE mint = ? AND slot > ? AND slot <= ? ORDER BY slot, signature");
  const putChange = db.query("INSERT OR IGNORE INTO mint_changes (mint, signature, slot, net, issuer, accounts, moves) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const getWalked = db.query<{ signature: string }, [string, number]>("SELECT signature FROM mint_walked WHERE mint = ? AND slot = ?");
  const putWalked = db.query("INSERT OR IGNORE INTO mint_walked (mint, slot, signature) VALUES (?, ?, ?)");
  const stretch = (w: { lo: string; hi: string; resume: string | null } | null): Walked | null => (w ? { lo: BigInt(w.lo), hi: BigInt(w.hi), resume: w.resume } : null);
  const plain = (w: Walked | null) => (w ? { lo: w.lo.toString(), hi: w.hi.toString(), resume: w.resume } : null);
  const accountsOf = (json: string): ScaledAccount[] => (JSON.parse(json) as [string, string | null, string, string][]).map(([account, owner, pre, post]) => ({ account, owner, pre: BigInt(pre), post: BigInt(post) }));
  type PlainMove = [SupplyMove["kind"], string, string | null, number | null, string | null, string | null, string, string];
  const movesJson = (moves: readonly SupplyMove[]) => JSON.stringify(moves.map((x): PlainMove => [x.kind, x.amount.toString(), x.authority, x.index, x.account, x.owner, x.pre.toString(), x.post.toString()]));
  const movesOfJson = (json: string): SupplyMove[] => (JSON.parse(json) as PlainMove[]).map(([kind, amount, authority, index, account, owner, pre, post]) => ({ kind, amount: BigInt(amount), authority, index, account, owner, pre: BigInt(pre), post: BigInt(post) }));
  return {
    authorityChanges: (mint, after, upTo) =>
      getAuthorities.all(mint, Number(after), Number(upTo)).map((r) => ({ slot: BigInt(r.slot), signature: r.signature, index: r.ix, role: r.role as AuthorityRole, from: r.from_key, to: r.to_key })),
    putAuthority: (mint, a) => void putAuthority.run(mint, a.signature, a.index, Number(a.slot), a.role, a.from, a.to),
    walks: (mint) => {
      const r = getWalks.get(mint);
      if (!r) return NO_WALKS;
      const j = JSON.parse(r.walks) as { main: { lo: string; hi: string; resume: string | null } | null; top: { lo: string; hi: string; resume: string | null } | null; born: string | null; asked?: number | null; floor?: string | null };
      // a book written before the walker kept floors reads with none (the mints asked for are walked on from their walk)
      return { main: stretch(j.main), top: stretch(j.top), born: j.born === null ? null : BigInt(j.born), asked: j.asked ?? null, floor: j.floor === undefined || j.floor === null ? null : BigInt(j.floor) };
    },
    setWalks: (mint, w) =>
      void setWalks.run(mint, JSON.stringify({ main: plain(w.main), top: plain(w.top), born: w.born === null ? null : w.born.toString(), asked: w.asked ?? null, floor: w.floor === undefined || w.floor === null ? null : w.floor.toString() })),
    mints: () => allMints.all().map((r) => r.mint),
    changes: (mint, after, upTo) =>
      getChanges.all(mint, Number(after), Number(upTo)).map((r) => ({ slot: BigInt(r.slot), signature: r.signature, net: BigInt(r.net), issuer: BigInt(r.issuer), accounts: accountsOf(r.accounts), ...(r.moves !== null ? { moves: movesOfJson(r.moves) } : {}) })),
    putChange: (mint, c) =>
      void putChange.run(mint, c.signature, Number(c.slot), c.net.toString(), c.issuer.toString(), JSON.stringify((c.accounts ?? []).map((a) => [a.account, a.owner, a.pre.toString(), a.post.toString()])), c.moves ? movesJson(c.moves) : null),
    updates: (mint, after, upTo) => getUpdates.all(mint, Number(after), Number(upTo)).map((r) => ({ slot: BigInt(r.slot), signature: r.signature, index: r.ix, multiplier: r.multiplier, effectiveAt: r.effective })),
    putUpdate: (mint, u) => void putUpdate.run(mint, u.signature, u.index ?? 0, Number(u.slot), u.multiplier, u.effectiveAt),
    walked: (mint, slot) => new Set(getWalked.all(mint, Number(slot)).map((r) => r.signature)),
    putWalked: (mint, slot, signature) => void putWalked.run(mint, Number(slot), signature),
    pruneWalked: (mint, keep) => {
      const slots = keep.map(Number);
      db.query(`DELETE FROM mint_walked WHERE mint = ?${slots.length ? ` AND slot NOT IN (${slots.map(() => "?").join(", ")})` : ""}`).run(mint, ...slots);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The issuer's mint and its history, read on chain
// ---------------------------------------------------------------------------------------------------------------

/** spl-token-2022's ExtensionType::PermanentDelegate and ::ScaledUiAmount. */
export const PERMANENT_DELEGATE = 12;
export const SCALED_UI_AMOUNT = 25;
/** A base mint's length, and where Token-2022's account type and TLV extensions start. */
const MINT_LEN = 82;
const ACCOUNT_TYPE_AT = 165;

/**
 * A mint account's issuer data (spl-token's Mint layout: mint authority COption at 0, supply u64 at 36, freeze authority
 * COption at 46; Token-2022's extensions as TLV after the account type at byte 165: PermanentDelegate = delegate 32,
 * ScaledUiAmountConfig = authority 32, multiplier f64, newMultiplierEffectiveTimestamp i64, newMultiplier f64). Throws
 * on a malformed account.
 */
export function issuerStateOf(owner: string, data: Uint8Array): IssuerState {
  if (owner !== TOKEN_PROGRAM && owner !== TOKEN_2022_PROGRAM) throw new Error(`not a mint: owned by ${owner}`);
  if (data.length < MINT_LEN) throw new Error(`not a mint: ${data.length} bytes`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const supply = view.getBigUint64(36, true);
  const mintAuthority = view.getUint32(0, true) === 1 ? keyAt(data, 4) : null;
  const freezeAuthority = view.getUint32(46, true) === 1 ? keyAt(data, 50) : null;
  const base = { supply, mintAuthority, freezeAuthority };
  if (owner === TOKEN_PROGRAM || data.length <= ACCOUNT_TYPE_AT + 1) return { ...base, scaled: null, permanentDelegate: null, scaledAuthority: null, extensions: [] };
  if (data[ACCOUNT_TYPE_AT] !== 1) throw new Error("not a mint: its account type is not Mint");
  let scaled: ScaledUi | null = null;
  let permanentDelegate: string | null = null;
  let scaledAuthority: string | null = null;
  const extensions: number[] = [];
  for (let at = ACCOUNT_TYPE_AT + 1; at + 4 <= data.length; ) {
    const type = view.getUint16(at, true);
    const len = view.getUint16(at + 2, true);
    if (type === 0) break;
    if (at + 4 + len > data.length) throw new Error(`extension ${type} runs past the account`);
    extensions.push(type);
    if (type === SCALED_UI_AMOUNT) {
      if (len < 56) throw new Error(`ScaledUiAmount is ${len} bytes`);
      const k = keyAt(data, at + 4);
      scaledAuthority = k === ZERO_KEY ? null : k;
      const v = at + 4 + 32;
      scaled = { multiplier: view.getFloat64(v, true), effectiveAt: Number(view.getBigInt64(v + 8, true)), newMultiplier: view.getFloat64(v + 16, true) };
    } else if (type === PERMANENT_DELEGATE) {
      if (len < 32) throw new Error(`PermanentDelegate is ${len} bytes`);
      const k = keyAt(data, at + 4);
      permanentDelegate = k === ZERO_KEY ? null : k;
    }
    at += 4 + len;
  }
  return { ...base, scaled, permanentDelegate, scaledAuthority, extensions };
}

/**
 * Token-2022 mint extensions that leave the supply field moving only through MintTo and Burn, each signed by an authority
 * the issuer read tracks (spl-token-2022 8.0.1: the supply is written in process_mint_to and process_burn alone):
 * TransferFeeConfig, MintCloseAuthority (a mint closes only at zero supply), ConfidentialTransferMint (a deposit or
 * withdrawal moves a holder's balance, never the supply), DefaultAccountState, NonTransferable, InterestBearingConfig,
 * PermanentDelegate (tracked), TransferHook, ConfidentialTransferFeeConfig, MetadataPointer, TokenMetadata, GroupPointer,
 * TokenGroup, GroupMemberPointer, TokenGroupMember, ScaledUiAmount (tracked) and Pausable. ConfidentialMintBurn (24) mints
 * into confidential balances out of the supply's view, and a type unknown here may do anything: a mint with either keeps
 * the mint-history walk.
 */
export const COVERABLE_EXTENSIONS: ReadonlySet<number> = new Set([1, 3, 4, 6, 9, 10, 12, 14, 16, 18, 19, 20, 21, 22, 23, 25, 26]);

/** Why the issuer read cannot cover a mint (an extension that could move tokens out of the supply's view), or null. */
export function uncoverableWhy(state: Pick<IssuerState, "extensions">): string | null {
  const odd = (state.extensions ?? []).filter((t) => !COVERABLE_EXTENSIONS.has(t));
  return odd.length ? `its Token-2022 extension${odd.length === 1 ? "" : "s"} ${odd.join(", ")} could move tokens out of the supply's view, so its mint history is walked instead` : null;
}

/** A token balance as getTransaction's meta lists it (pre or post). */
export interface TokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner?: string | null;
  readonly uiTokenAmount: { readonly amount: string };
}

/** A transaction as getTransaction answers it (encoding "json"), as far as the supply rule reads it. */
export interface MintTx {
  readonly slot: number;
  readonly meta: {
    readonly err: unknown;
    readonly innerInstructions?: readonly { readonly index: number; readonly instructions: readonly RawIx[] }[] | null;
    readonly loadedAddresses?: { readonly writable: readonly string[]; readonly readonly: readonly string[] } | null;
    readonly preTokenBalances?: readonly TokenBalance[] | null;
    readonly postTokenBalances?: readonly TokenBalance[] | null;
  } | null;
  readonly transaction: { readonly message: { readonly accountKeys: readonly (string | { readonly pubkey: string })[]; readonly instructions: readonly RawIx[] } };
}
type RawIx = { readonly programIdIndex: number; readonly accounts: readonly number[]; readonly data: string };

/** spl-token's MintTo, Burn, MintToChecked and BurnChecked (Token-2022 keeps the same tags); InitializeMint and InitializeMint2. */
const MINT_TO = new Set([7, 14]);
const BURN = new Set([8, 15]);
const INITIALIZE_MINT = new Set([0, 20]);

/**
 * A successful transaction's token-program instructions, top-level and inner, with their account keys resolved (and
 * their indices), in execution order: each top-level instruction, then the inner instructions it made (S11e review 2:
 * the order of a transaction's UpdateMultipliers decides what it left in force).
 */
function tokenInstructions(tx: MintTx): { tag: number; data: Uint8Array; accounts: (string | undefined)[]; indices: readonly number[] }[] {
  if (!tx.meta || tx.meta.err) return [];
  const keys = [
    ...tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)),
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  const top = tx.transaction.message.instructions;
  const inner = new Map<number, RawIx[]>();
  for (const g of tx.meta.innerInstructions ?? []) inner.set(g.index, [...(inner.get(g.index) ?? []), ...g.instructions]);
  // inner groups naming no top-level instruction (a malformed answer) are read last, never dropped
  const ordered = [...top.flatMap((ix, i) => [ix, ...(inner.get(i) ?? [])]), ...[...inner].filter(([i]) => i < 0 || i >= top.length).flatMap(([, list]) => list)];
  const out: { tag: number; data: Uint8Array; accounts: (string | undefined)[]; indices: readonly number[] }[] = [];
  for (const ix of ordered) {
    const program = keys[ix.programIdIndex];
    if (program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM) continue;
    let data: Uint8Array;
    try {
      data = Uint8Array.from(b58.encode(ix.data));
    } catch {
      continue;
    }
    if (!data.length) continue;
    out.push({ tag: data[0]!, data, accounts: ix.accounts.map((a) => keys[a]), indices: ix.accounts });
  }
  return out;
}

/**
 * One MintTo or Burn on a mint (top-level or inner, either token program): its amount, the authority account it names
 * (MintTo's mint authority, Burn's owner or delegate: its third account), and the token account it minted into or burned
 * from (its index among the transaction's keys and its address, null where the instruction's index names no key) with
 * that account's owner and raw balance either side of the transaction, from the transaction's own token balances (an
 * account it created was empty before, one it closed is empty after).
 */
export interface SupplyMove {
  readonly kind: "mint" | "burn";
  readonly amount: bigint;
  readonly authority: string | null;
  readonly index: number | null;
  readonly account: string | null;
  readonly owner: string | null;
  readonly pre: bigint;
  readonly post: bigint;
}

/** Every MintTo and Burn of a successful transaction on the mint, in execution order (none for a failed one). */
export function movesOf(tx: MintTx, mint: string): SupplyMove[] {
  const balance = (list: readonly TokenBalance[] | null | undefined, index: number): { amount: bigint; owner: string | null } | null => {
    const b = list?.find((x) => x.accountIndex === index && x.mint === mint);
    if (!b) return null;
    try {
      return { amount: BigInt(b.uiTokenAmount.amount), owner: b.owner ?? null };
    } catch {
      return null;
    }
  };
  const out: SupplyMove[] = [];
  for (const ix of tokenInstructions(tx)) {
    if (ix.data.length < 9) continue;
    const kind = MINT_TO.has(ix.tag) && ix.accounts[0] === mint ? "mint" : BURN.has(ix.tag) && ix.accounts[1] === mint ? "burn" : null;
    if (!kind) continue;
    const amount = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getBigUint64(1, true);
    // the token account: MintTo's destination, Burn's source
    const at = kind === "mint" ? 1 : 0;
    const index = ix.indices[at] !== undefined && ix.accounts[at] !== undefined ? ix.indices[at]! : null;
    const pre = index === null ? null : balance(tx.meta?.preTokenBalances, index);
    const post = index === null ? null : balance(tx.meta?.postTokenBalances, index);
    out.push({ kind, amount, authority: ix.accounts[2] ?? null, index, account: index === null ? null : ix.accounts[at]!, owner: post?.owner ?? pre?.owner ?? null, pre: pre?.amount ?? 0n, post: post?.amount ?? 0n });
  }
  return out;
}

/**
 * What a transaction's moves on a mint did to its raw supply: every MintTo and Burn (the supply field moves only through
 * them), the issuer's part (mints, less burns whose authority is the mint's permanent delegate, or one of `delegate`'s
 * where the delegate changed in the transaction's slot), and the token accounts the issuer's part touched with their
 * balances before and after the transaction, each once, in the order first touched.
 */
export function changeOfMoves(moves: readonly SupplyMove[], delegate: string | null | ReadonlySet<string>): { net: bigint; issuer: bigint; accounts: ScaledAccount[] } {
  const byDelegate = (a: string | null) => a !== null && delegate !== null && (typeof delegate === "string" ? a === delegate : delegate.has(a));
  let net = 0n;
  let issuer = 0n;
  const touched = new Map<number, SupplyMove>();
  const touch = (m: SupplyMove) => {
    if (m.index !== null && m.account !== null && !touched.has(m.index)) touched.set(m.index, m);
  };
  for (const m of moves) {
    if (m.kind === "mint") {
      net += m.amount;
      issuer += m.amount;
      touch(m);
    } else {
      net -= m.amount;
      if (byDelegate(m.authority)) {
        issuer -= m.amount;
        touch(m);
      }
    }
  }
  return { net, issuer, accounts: [...touched.values()].map((m) => ({ account: m.account!, owner: m.owner, pre: m.pre, post: m.post })) };
}

/**
 * How a transaction moved a mint's raw supply: every MintTo and Burn on it, top-level or inner, from either token
 * program (the supply field moves only through them), the issuer's part (mints, less burns whose authority is the
 * mint's permanent delegate), and the token accounts the issuer's part touched with their balances before and after the
 * transaction (its own token balances; an account it created was empty before, one it closed is empty after). Zero for
 * a failed transaction. The mint walk and the issuer read both read a transaction through it (`movesOf`, `changeOfMoves`).
 */
export function supplyChangeOf(tx: MintTx, mint: string, permanentDelegate: string | null): { net: bigint; issuer: bigint; accounts: ScaledAccount[] } {
  return changeOfMoves(movesOf(tx, mint), permanentDelegate);
}

/**
 * Token-2022's ScaledUiAmountExtension instruction tag, its Initialize ([43, 0, authority 32, multiplier f64]) and its
 * UpdateMultiplier ([43, 1, multiplier f64, effective_timestamp i64]).
 */
export const SCALED_UI_AMOUNT_IX = 43;
export const INITIALIZE_SCALED = 0;
export const UPDATE_MULTIPLIER = 1;

/**
 * A successful transaction's UpdateMultiplier instructions on the mint (Token-2022's ScaledUiAmount extension, top-level
 * or inner, its mint first among its accounts), every one in execution order: the value and effective time each sets.
 * The extension's Initialize (at the mint's creation) counts as one applied at once, effective time 0: it sets both
 * multipliers to its value (S11e review 2: the history read back to the creation fixes the first multiplier). Mainnet's
 * Backpack mints send one with multiplier 1 and time 0 beside every supply change (read 2026-11-15).
 */
export function multiplierUpdatesOf(tx: MintTx, mint: string): { multiplier: number; effectiveAt: number }[] {
  const out: { multiplier: number; effectiveAt: number }[] = [];
  for (const ix of tokenInstructions(tx)) {
    if (ix.tag !== SCALED_UI_AMOUNT_IX || ix.accounts[0] !== mint) continue;
    const v = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
    let u: { multiplier: number; effectiveAt: number } | null = null;
    if (ix.data[1] === UPDATE_MULTIPLIER && ix.data.length >= 18) u = { multiplier: v.getFloat64(2, true), effectiveAt: Number(v.getBigInt64(10, true)) };
    else if (ix.data[1] === INITIALIZE_SCALED && ix.data.length >= 42) u = { multiplier: v.getFloat64(34, true), effectiveAt: 0 };
    if (!u || !Number.isFinite(u.multiplier) || !(u.multiplier > 0)) continue;
    out.push(u);
  }
  return out;
}

/** Whether a transaction created the mint (InitializeMint or InitializeMint2 on it): its history begins there. */
export function createsMint(tx: MintTx, mint: string): boolean {
  return tokenInstructions(tx).some((ix) => INITIALIZE_MINT.has(ix.tag) && ix.accounts[0] === mint);
}

/** spl-token's SetAuthority (Token-2022 keeps the tag): [6, authority type, 0 | 1, new authority 32]; accounts [the mint or token account, its current authority, ...signers]. */
export const SET_AUTHORITY = 6;

/**
 * The authorities the issuer read tracks on a stock mint, each with Token-2022's AuthorityType for SetAuthority: the mint
 * authority (MintTokens, 0: only it mints), the permanent delegate (PermanentDelegate, 8: its burns are the issuer's) and
 * the ScaledUiAmount authority (ScaledUiAmount, 15: only it sends UpdateMultiplier). Each is changed only by a
 * SetAuthority its current holder signs, so the change lies in the old holder's history.
 */
export const AUTHORITY_TYPES = { mint: 0, delegate: 8, scaled: 15 } as const;
export type AuthorityRole = keyof typeof AUTHORITY_TYPES;
export const AUTHORITY_ROLES: readonly AuthorityRole[] = ["mint", "delegate", "scaled"];

/** A SetAuthority on a mint for a tracked role: the authority it names as the current one, and the one it sets (null: none from then on). */
export interface AuthorityChange {
  readonly role: AuthorityRole;
  readonly from: string | null;
  readonly to: string | null;
}

/** A successful transaction's SetAuthority instructions on the mint for the tracked roles, in execution order. */
export function authorityChangesOf(tx: MintTx, mint: string): AuthorityChange[] {
  const out: AuthorityChange[] = [];
  for (const ix of tokenInstructions(tx)) {
    if (ix.tag !== SET_AUTHORITY || ix.accounts[0] !== mint || ix.data.length < 3) continue;
    const role = AUTHORITY_ROLES.find((r) => AUTHORITY_TYPES[r] === ix.data[1]);
    if (!role) continue;
    if (ix.data[2] === 1 && ix.data.length >= 35) out.push({ role, from: ix.accounts[1] ?? null, to: keyAt(ix.data, 3) });
    else if (ix.data[2] === 0) out.push({ role, from: ix.accounts[1] ?? null, to: null });
  }
  return out;
}

/**
 * What one transaction did to one mint, as the issuer read keeps it from its authorities' histories: every MintTo and
 * Burn on it (`movesOf`; the issuer's part is told apart when it is read, by the permanent delegate in force then), its
 * UpdateMultipliers and the extension's Initialize (`multiplierUpdatesOf`), whether it created the mint, and its
 * SetAuthority changes for the tracked roles.
 */
export interface MintFacts {
  readonly slot: bigint;
  readonly signature: string;
  readonly moves: readonly SupplyMove[];
  readonly multipliers: readonly { readonly multiplier: number; readonly effectiveAt: number }[];
  readonly creates: boolean;
  readonly authorities: readonly AuthorityChange[];
}

/** A transaction's facts on one mint, or null when it did none of these to it. */
export function mintFactsOf(tx: MintTx, mint: string, slot: bigint, signature: string): MintFacts | null {
  const moves = movesOf(tx, mint);
  const multipliers = multiplierUpdatesOf(tx, mint);
  const creates = createsMint(tx, mint);
  const authorities = authorityChangesOf(tx, mint);
  if (!moves.length && !multipliers.length && !creates && !authorities.length) return null;
  return { slot, signature, moves, multipliers, creates, authorities };
}

/**
 * The mints a successful transaction's token instructions may have done any of those things to: each MintTo's and
 * ScaledUiAmount instruction's first account, each Burn's second, each SetAuthority's and InitializeMint's first.
 */
export function mintsTouched(tx: MintTx): string[] {
  const out = new Set<string>();
  for (const ix of tokenInstructions(tx)) {
    const at = BURN.has(ix.tag) ? 1 : MINT_TO.has(ix.tag) || ix.tag === SCALED_UI_AMOUNT_IX || ix.tag === SET_AUTHORITY || INITIALIZE_MINT.has(ix.tag) ? 0 : null;
    const key = at === null ? undefined : ix.accounts[at];
    if (key !== undefined) out.add(key);
  }
  return [...out];
}

/**
 * The history walk's bounds per ask (proposed): transactions fetched, signature pages listed, and how long it may run
 * (each a stop for now: what was read is kept and the next ask goes on from there), and the page size. Fetches are one
 * at a time, each a round trip that waits on the last (at most Helius's 20 a second; staging read about 190 in an ask,
 * 2026-11-30), so a long spell is walked by the signer's walker between asks (WALKER), not inside a reading's ask.
 */
export const MINT_HISTORY = { fetchBudget: 200, pages: 20, page: 1_000, timeMs: 10_000 } as const;

/**
 * The walker's bounds (proposed; staging fix, 2026-11-30): its calls a second, every call it makes counted once (each
 * mint's finalized read, its signature pages and its transactions; the RPC client may make more than one attempt of a
 * call, retrying the first upstream and trying the fallbacks; Helius's share of one process is 20, LIMITS.helius) and
 * their burst; one slice of each mint a pass (its fetches, pages and time from when it holds the mint's lock; an ask
 * stops it at once, even while it waits for the lock, and aborts the call it is in); how long it
 * rests once every mint it keeps is current; and how many slots behind the finalized slot a mint may fall before its
 * next slice, per mint from LAG_MIN, doubled after a slice that walked fewer than `listedLow` new signatures and halved
 * after one that walked more than `listedHigh`, up to LAG_MAX: a busy mint is walked about every 10 s (so an ask walks
 * about that much), a quiet one every 2 minutes. The finalized slot between reads is the newest one a read answered,
 * moved on a slot each SLOTS.targetMs (ahead of the cluster's pace, so a mint is walked early rather than late), so a
 * pass over mints all current makes no call. A mint costs about one call per successful transaction whenever its
 * history is read (failed ones are listed, never fetched): the walker spends it as the history comes rather than when
 * a ticket waits.
 */
export const WALKER = { ratePerSec: 10, burst: 5, slice: { fetchBudget: 50, pages: 5, timeMs: 5_000 }, idleMs: 5_000, lagMin: 32n, lagMax: 560n, listedLow: 8, listedHigh: 32 } as const;

/**
 * A token bucket over the walker's own calls: each call takes a token, waiting for one when none is left. It counts
 * calls, not attempts: the RPC client may retry a call on the first upstream and then try each fallback (rpc/client.ts),
 * so one call can be several attempts at the upstreams.
 */
export interface RateMeter {
  readonly ratePerSec: number;
  /**
   * Waits for a token (in arrival order) and counts the call under its method. A signal that aborts ends the wait at
   * once, whatever `sleep` does, and the call takes no token (review, 2026-11-30: an ask stopping the walker's slice
   * waited out the slice's token, 1/rate s).
   */
  take(method: string, signal?: AbortSignal): Promise<void>;
  /** The calls so far, by method. */
  readonly counts: Readonly<Record<string, number>>;
  /** The calls over the last `ms` (default a minute; at most 10 minutes back). */
  recent(ms?: number): number;
}

/** The longest window `RateMeter.recent` answers for. */
const METER_KEEP_MS = 600_000;

/** `p`, or the signal's reason as soon as it aborts (a stand-in clock's sleep may not listen to the signal). */
function orAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** A RateMeter at `ratePerSec` with `burst` tokens (default 1), on `now` and `sleep` (tests stand in a clock). */
export function rateMeter(o: { ratePerSec: number; burst?: number; now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }): RateMeter {
  if (!(o.ratePerSec > 0) || !Number.isFinite(o.ratePerSec)) throw new RangeError(`a rate meter needs a positive rate, not ${o.ratePerSec}`);
  const now = o.now ?? Date.now;
  const pause = o.sleep ?? sleep;
  const burst = Math.max(1, Math.floor(o.burst ?? 1));
  const counts: Record<string, number> = {};
  const times: number[] = [];
  let tokens = burst;
  let at = now();
  let line: Promise<void> = Promise.resolve();
  const refill = () => {
    const t = now();
    if (t > at) {
      tokens = Math.min(burst, tokens + ((t - at) * o.ratePerSec) / 1000);
      at = t;
    }
  };
  const one = async (method: string, signal?: AbortSignal) => {
    if (signal?.aborted) throw signal.reason;
    for (refill(); tokens < 1; refill()) await orAbort(pause(Math.max(1, Math.ceil(((1 - tokens) * 1000) / o.ratePerSec)), signal), signal);
    tokens -= 1;
    counts[method] = (counts[method] ?? 0) + 1;
    const t = now();
    times.push(t);
    let old = 0;
    while (old < times.length && t - times[old]! > METER_KEEP_MS) old++;
    if (old) times.splice(0, old);
  };
  return {
    ratePerSec: o.ratePerSec,
    counts,
    take(method, signal) {
      const next = line.then(() => one(method, signal));
      line = next.catch(() => {});
      // aborted while it waits behind another taker: rejected at once, and `one` takes no token for it when its turn comes
      return orAbort(next, signal);
    },
    recent(ms = 60_000) {
      const t = now();
      let n = 0;
      for (let i = times.length - 1; i >= 0 && t - times[i]! <= ms; i--) n++;
      return n;
    },
  };
}

/**
 * `rpc` with every call through `meter` first: the walker's reads, at its own rate on top of the client's limits. A call's
 * signal ends its token wait and the call itself (an ask stopping the walker's slice aborts both).
 */
export function meteredRpc(rpc: BoundRpc, meter: RateMeter): BoundRpc {
  return {
    priority: rpc.priority,
    async call<T = unknown>(method: string, params: readonly unknown[] = [], co: Omit<CallOptions, "priority"> = {}): Promise<T> {
      await meter.take(method, co.signal);
      return rpc.call<T>(method, params, co);
    },
    async callWithMeta<T = unknown>(method: string, params: readonly unknown[] = [], co: Omit<CallOptions, "priority"> = {}): Promise<{ result: T; via: string }> {
      await meter.take(method, co.signal);
      return rpc.callWithMeta<T>(method, params, co);
    },
    has: (name) => rpc.has(name),
  };
}

/** The walker's options (`issuerReader`'s `walker`): its reads and its bounds (WALKER's by default). */
export interface WalkerOptions {
  /** Its reads (default the reader's own): the signer binds its Solana client at "indexer", below every ask's reads. */
  readonly rpc?: BoundRpc;
  readonly ratePerSec?: number;
  readonly burst?: number;
  readonly slice?: { readonly fetchBudget?: number; readonly pages?: number; readonly timeMs?: number };
  readonly idleMs?: number;
  readonly lagMin?: bigint;
  readonly lagMax?: bigint;
  /**
   * The mints with tickets waiting (the relay's hot set, `/v1/hot`): walked first, and while one of them ends its slice
   * behind, the other mints wait for a later pass, so a rate too low for every mint kept still serves those asked for.
   */
  readonly hot?: () => Iterable<string>;
  /** How it waits, for a token or its rest (tests stand in a clock). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * One pass of the walker: the mints it walked to their newest finalized signatures, those whose slice ended first
 * (`behind`: the next pass goes on), those already current, those resting after a read that failed, and those left for
 * a later pass while a mint with tickets waiting is behind (`deferred`). With the issuer read on, `issuer` is its step.
 */
export interface WalkerPass {
  readonly walked: readonly string[];
  readonly behind: readonly string[];
  readonly current: readonly string[];
  readonly failed: readonly string[];
  readonly deferred: readonly string[];
  /** Whether any slice walked anything or reached the newest: one that did not rests before the next pass. */
  readonly progressed: boolean;
  readonly issuer?: IssuerStep;
}

/**
 * The issuer read's step of a walker pass: whether it was due (a tracked mint's last read more than its lag behind the
 * finalized slot, a mint not tracked yet, an authority short of its range, or a change still being followed), the
 * finalized slot it read the mints at, the mints read, the authorities walked to that read and those whose slice ended
 * first (the next pass goes on), those resting after a read that failed, why the mints' read failed, and the mints whose
 * supply rose by more than their authorities' changes since the read before (issuance no tracked authority signed).
 */
export interface IssuerStep {
  readonly due: boolean;
  readonly at: bigint | null;
  readonly mints: readonly string[];
  readonly walked: readonly string[];
  readonly behind: readonly string[];
  readonly resting: readonly string[];
  readonly failed: string | null;
  readonly unseen: readonly string[];
}

/** What the walker keeps and spends (main.ts logs it). */
export interface WalkerStats {
  readonly ratePerSec: number;
  /** Mints asked for or wanted within KEEP_CURRENT_MS. */
  readonly kept: number;
  /** At the last pass: mints whose slice ended before the newest, and mints resting after a failed read. */
  readonly behind: number;
  readonly failed: number;
  /** Its calls so far, by method, and over the last minute (calls, not the RPC client's attempts: RateMeter). */
  readonly calls: Readonly<Record<string, number>>;
  readonly lastMinute: number;
  /**
   * The issuer read's step, or null when it is off: the mints it has tracked, those it tracks beyond the kept ones (the
   * markets' feeds), the authorities it walks, the slot of its last read, the authorities whose slice ended behind at its
   * last step, and each mint whose supply showed issuance no tracked authority signed (with why), which the signer
   * refuses across.
   */
  readonly issuer: { readonly mints: number; readonly tracking: number; readonly authorities: number; readonly read: bigint | null; readonly behind: number; readonly unseen: Readonly<Record<string, string>> } | null;
}

/** The issuer reader, with the signer's walker: each mint asked for or wanted lately walked on between asks. */
export interface KeptIssuerReader extends IssuerReader {
  want(mint: string, floor: bigint | null): Promise<void>;
  unwant(mint: string): Promise<void>;
  /**
   * Walks each mint an ask read within KEEP_CURRENT_MS on to the newest finalized signatures, bounded per mint as one
   * ask is (a walk that stops goes on at the next call). Returns the mints walked to the newest, and those still behind.
   * The walker's one pass at the asks' bounds, ignoring floors (the earlier timer's; the tests keep it).
   */
  keepCurrent(o?: { signal?: AbortSignal }): Promise<{ walked: string[]; behind: string[] }>;
  /**
   * One pass of the walker (the reader must have one): the issuer read's step when it is on, then one slice of each kept
   * mint whose history it walks that is not current (its walk short of its floor, or more than its lag behind the
   * finalized slot), those with tickets waiting first, then the furthest behind.
   */
  walkPass(o?: { signal?: AbortSignal }): Promise<WalkerPass>;
  /** The walker's passes until `signal` aborts: the next at once while a mint is behind and the last pass moved, else after its rest. */
  runWalker(signal: AbortSignal, o?: { onError?: (err: unknown) => void }): Promise<void>;
  /** The walker's mints and requests, or null without one. */
  walkerStats(): WalkerStats | null;
  /** Which way `ledger` reads: the mint walk, or the issuer read (and the mint walk where it cannot vouch). */
  readonly reads: "mint" | "issuer";
  /**
   * The mints the issuer read tracks beyond those kept (owner, 2026-12-01: every stock feed a market reads, before any
   * listing round, so a new listing's first reading finds its supply read and its authorities walked), replaced at each
   * call; read at each walker step with the kept ones. Nothing without the issuer read.
   */
  track(mints: Iterable<string>): void;
  /**
   * The issuer read alone, the shadow's reader: its ledger never falls back to the mint walk (IssuerUncovered where it
   * cannot vouch), sharing this reader's books, block times and walker. Null when the issuer read is off.
   */
  issuerView(): IssuerReader | null;
}

/**
 * How far below the oldest floor the issuer read keeps each tracked mint's reads and facts (from its newest read at or
 * before that point) and its fetched marks: longer than the multiplier rule's widest read before it reads the mint's
 * whole history, MULTIPLIER_LOOKBACK × MULTIPLIER_WIDEN^5 = 16,800 × 4^5 = 17,203,200 slots (about 42.7 days at the
 * measured 214.5 ms a slot), with a margin of about 17 days (review, 2026-12-01: a 40-day keep ended inside that read):
 * 60 days at the measured slot time, 60 × 86,400,000 ms / SLOTS.measuredMs = 24,167,833 slots, rounded up (more days if
 * slots slow down).
 */
export const ISSUER_KEEP_SLOTS = BigInt(Math.ceil((60 * 86_400_000) / SLOTS.measuredMs));
/**
 * How long the issuer read keeps the facts of a mint it does not track (a day at the measured slot time: 86,400,000 ms /
 * 214.5 ms = 402,798 slots, rounded up): a mint's coverage begins at its first supply read, so another mint's facts serve
 * only a first read that lands below what a shared authority's walk had already reached, minutes at most.
 */
export const ISSUER_UNTRACKED_SLOTS = BigInt(Math.ceil(86_400_000 / SLOTS.measuredMs));
/** How often the walker trims the issuer read's book. */
const ISSUER_TRIM_MS = 3_600_000;

/**
 * The issuer reader over the signer's (or the watchdog's) RPC: the mint at `confirmed` for its schedule; its history at
 * `finalized` (the mint read at the finalized slot it answers for, then its signatures since the last walk, each
 * successful transaction fetched once ever, the walk kept in `book`); block times kept in `times`. `walk` overrides the
 * bounds of one ask (the watchdog's are wider: it runs every 30 s). `walker` gives it the signer's walker
 * (`runWalker`), whose requests go through its own RateMeter and `walker.rpc`.
 *
 * With `actions` (the issuer read's book), the issuer read runs too (docs/elysium-issuer-actions.md): each kept mint's
 * authorities (mint authority, permanent delegate, ScaledUiAmount authority, as the mint names them) are tracked from the
 * mint's first supply read, their histories walked instead of the mint's (a shared one once for every mint it serves),
 * every fetched transaction's facts kept for each mint it touched, and the mint's supply read at each walker step and each
 * ask. `read: "issuer"` makes `ledger` the issuer read's, with the mint walk serving what it cannot vouch for; otherwise
 * `ledger` walks the mint as before and `issuerView()` gives the issuer read alone (the shadow's). `mintWalk` names mints
 * whose ledger is the mint walk's whatever `read` says (the signer's ELYSIUM_SIGNER_MINT_WALK_MINTS: the remedy for
 * issuance no tracked authority signed, once it is understood).
 */
export function issuerReader(
  rpc: BoundRpc,
  o: {
    times?: TimeBook;
    book?: SupplyBook;
    walk?: { fetchBudget?: number; pages?: number; timeMs?: number };
    now?: () => number;
    walker?: WalkerOptions;
    /** The issuer read's book: with it the issuer read runs beside the mint walk (its tracking, walks and reads). */
    actions?: ActionBook;
    /** Which way `ledger` reads (default the mint walk); "issuer" needs `actions`. */
    read?: "mint" | "issuer";
    /** Mints read by the mint walk whatever `read` says (the walker keeps their own histories walked too). */
    mintWalk?: Iterable<string>;
    /**
     * Called once for each interval between two supply reads in which the walker's step finds issuance no tracked
     * authority signed, as it finds it (the signer pages it); never for a mint in `mintWalk`.
     */
    onUnseen?: (gap: UnseenIssuance) => void;
  } = {},
): KeptIssuerReader {
  const times = o.times ?? memoryTimeBook();
  const book = o.book ?? memorySupplyBook();
  const acts = o.actions ?? null;
  const readsIssuer = o.read === "issuer";
  if (readsIssuer && !acts) throw new Error("the issuer read needs its book (`actions`) to read ledgers");
  const mintWalk: ReadonlySet<string> = new Set(o.mintWalk ?? []);
  /** The mints the issuer read tracks beyond the kept ones (`track`). */
  let tracking: ReadonlySet<string> = new Set();
  const limits: { fetchBudget: number; pages: number; page: number; timeMs: number } = { ...MINT_HISTORY, ...o.walk };
  const now = o.now ?? Date.now;
  const opt = (signal?: AbortSignal, only?: string) => ({ ...(signal ? { signal } : {}), ...(only !== undefined ? { only } : {}) });
  /** One walk per mint (or authority) at a time (the socket serves requests at once): a later ask waits, then goes on from where it ended. */
  const locks = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const next = (locks.get(key) ?? Promise.resolve()).then(run, run);
    const held = next.catch(() => {});
    locks.set(key, held);
    void held.then(() => {
      if (locks.get(key) === held) locks.delete(key);
    });
    return next;
  };
  const stateOf = (mint: string, v: { data: [string, string]; owner: string }): IssuerState => {
    try {
      return issuerStateOf(v.owner, Uint8Array.from(Buffer.from(v.data[0], "base64")));
    } catch (err) {
      throw new IssuerNotRead(`the mint ${mint} does not read as a mint: ${why(err)}`);
    }
  };
  /** The mint as it reads at `commitment` (through `via`: the walker's reads go through its own meter). */
  const readMint = async (mint: string, commitment: "confirmed" | "finalized", signal?: AbortSignal, minContextSlot?: bigint, via: BoundRpc = rpc): Promise<{ slot: bigint; state: IssuerState }> => {
    let r: { context?: { slot: number }; value: { data: [string, string]; owner: string } | null } | null;
    try {
      r = await via.call("getAccountInfo", [mint, { encoding: "base64", commitment, ...(minContextSlot !== undefined ? { minContextSlot: Number(minContextSlot) } : {}) }], opt(signal));
    } catch (err) {
      throw new IssuerNotRead(`the mint ${mint} did not read: ${why(err)}`);
    }
    if (!r?.value) throw new IssuerNotRead(`the mint ${mint} has no account here`);
    return { slot: BigInt(r.context?.slot ?? 0), state: stateOf(mint, r.value) };
  };
  const read = async <T>(what: string, method: string, params: unknown[], signal?: AbortSignal, only?: string, via: BoundRpc = rpc): Promise<T> => {
    try {
      return await via.call<T>(method, params, opt(signal, only));
    } catch (err) {
      throw new IssuerNotRead(`${what} did not read: ${why(err)}`);
    }
  };

  /** The first slot an upstream's ledger holds (getFirstAvailableBlock asked of it alone), or null when it does not say. */
  const firstHeld = async (via: string, signal?: AbortSignal, through: BoundRpc = rpc): Promise<bigint | null> => {
    try {
      const f = await through.call<number | null>("getFirstAvailableBlock", [], opt(signal, via));
      return typeof f === "number" && Number.isSafeInteger(f) && f >= 0 ? BigInt(f) : null;
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
  };
  /** A block's time from any upstream that holds it (one that does not answers BlockCleanedUp, a fault, and the call moves on). */
  const timeOfBlock = async (slot: bigint, signal?: AbortSignal): Promise<number> => {
    const t = await read<number | null>(`slot ${slot}'s block time`, "getBlockTime", [Number(slot)], signal);
    if (typeof t !== "number") throw new IssuerNotRead(`slot ${slot} has no block time here`);
    return t;
  };
  /**
   * The slot's own block time; or the upstream that shows it has none while holding the slot (its first available block
   * at or before it) and having confirmed past it. The slot and the NEXT_BLOCK_MAX slots after it are listed in one
   * answer: a node lists blocks only up to its own confirmed slot and answers a range above it with nothing, no error
   * (E4 fix round 5), so the slot counts as having none only beside a later block the same answer lists, and an answer
   * with none after it is SlotNotConfirmed (asked again), never NoBlock. An empty answer from a node whose ledger starts
   * after the slot says nothing: that slot is long rooted, so its time is read with getBlockTime from a node that holds
   * it. A node that does not say where its ledger starts leaves it unknown (asked again), never NoBlock.
   */
  const ownBlock = async (slot: bigint, signal?: AbortSignal): Promise<{ time: number } | { none: string }> => {
    let r: { result: number[] | null; via: string };
    try {
      r = await rpc.callWithMeta<number[] | null>("getBlocks", [Number(slot), Number(slot + NEXT_BLOCK_MAX), { commitment: "confirmed" }], opt(signal));
    } catch (err) {
      throw new IssuerNotRead(`slot ${slot}'s block did not read: ${why(err)}`);
    }
    if (r.result?.includes(Number(slot))) return { time: await timeOfBlock(slot, signal) };
    const first = await firstHeld(r.via, signal);
    if (first === null) throw new IssuerNotRead(`${r.via} lists no block at slot ${slot} and does not say where its ledger starts: whether the slot has a block is not known yet`);
    if (first <= slot) {
      if (!r.result?.some((b) => b > Number(slot))) throw new SlotNotConfirmed(slot, r.via);
      return { none: r.via };
    }
    let t: number | null;
    try {
      t = await rpc.call<number | null>("getBlockTime", [Number(slot)], opt(signal));
    } catch (err) {
      throw new IssuerNotRead(`slot ${slot} lies before ${r.via}'s ledger (from slot ${first}), and no node answered its block time: ${why(err)}`);
    }
    if (typeof t !== "number") throw new IssuerNotRead(`slot ${slot} has no block time here`);
    return { time: t };
  };

  /**
   * One walk's bounds and what it did: fetches and pages left, its deadline, transactions read, new signatures walked
   * (`listed`), and `stop`, which an ask sets on the walker's slice of its mint (the slice saves and ends at once).
   */
  type Budget = { fetches: number; pages: number; until: number; read: number; listed: number; stop: boolean };
  /** One walk: its budget, the reads it goes through (an ask's, or the walker's metered ones) and its signal. */
  type Walk = { readonly b: Budget; readonly via: BoundRpc; readonly signal?: AbortSignal };
  const askBudget = (): Budget => ({ fetches: limits.fetchBudget, pages: limits.pages, until: now() + limits.timeMs, read: 0, listed: 0, stop: false });
  /**
   * What a history walk walks: the address whose finalized signatures it lists (a mint, for the mint walk; an issuer
   * authority, for the issuer read), where its stretches are kept, how it is named, what it keeps of each successful
   * transaction (true when the transaction created it: its history begins there), and whether a listing that ends short
   * of the floor is its whole history on a node that holds every slot down to the floor (an authority's), rather than a
   * node whose ledger ends early.
   */
  type Subject = {
    readonly key: string;
    readonly store: WalkStore;
    readonly what: string;
    absorb(tx: MintTx, slot: bigint, signature: string): boolean;
    readonly whole?: boolean;
    /** Whether another walk fetched this transaction already and kept what this one would (an authority's: each transaction fetched once). */
    readonly fetched?: (signature: string) => boolean;
  };
  /** Why a walk stopped for now, with what it read: asked again, it goes on from where it stopped. */
  const stopped = (s: Subject, b: Budget, lo: bigint, floor: bigint) =>
    new WalkStopped(`${s.what}'s history is still being read (${b.read} transactions read this time, down to slot ${lo} of ${floor}); asked again it goes on from there`, s.key, lo);
  /** The mint walk's subject: the mint's history, each supply change and UpdateMultiplier kept in the SupplyBook. */
  const mintSubject = (mint: string, delegate: string | null): Subject => ({
    key: mint,
    store: book,
    what: `the mint ${mint}`,
    absorb: (tx, slot, signature) => {
      // every transaction with a MintTo or Burn on the mint, with its moves: the issuer's part is told when the ledger is
      // read, by the delegate in force at its slot (the part told here, by the delegate read now, is kept for older rows)
      const moves = movesOf(tx, mint);
      if (moves.length) book.putChange(mint, { slot, signature, ...changeOfMoves(moves, delegate), moves });
      authorityChangesOf(tx, mint).forEach((a, index) => book.putAuthority(mint, { slot, signature, index, ...a }));
      // every UpdateMultiplier of it, in execution order (S11e review 2: one applied at once and then a schedule in one
      // transaction leaves the first's value in force, which the schedule alone does not show)
      multiplierUpdatesOf(tx, mint).forEach((u, index) => book.putUpdate(mint, { slot, signature, index, ...u }));
      return createsMint(tx, mint);
    },
  });
  /**
   * The issuer read's subject: an authority's history, each fetched transaction's facts kept for every mint it touched
   * (not only the tracked ones, so a mint that joins later reads what a shared authority did before it joined).
   */
  const authoritySubject = (address: string): Subject => ({
    key: address,
    store: acts!,
    what: `the authority ${address}`,
    whole: true,
    absorb: (tx, slot, signature) => {
      for (const m of mintsTouched(tx)) {
        const f = mintFactsOf(tx, m, slot, signature);
        if (f) acts!.putFacts(m, f);
      }
      acts!.putFetched(signature, slot);
      return false;
    },
    fetched: (signature) => acts!.fetched(signature),
  });
  /** Where each upstream's ledger starts, as it last answered (an authority's listing that ends is its whole history only on a node that holds the walk's range). */
  const held = new Map<string, { first: bigint; at: number }>();
  const holdsFrom = async (via: string, k: Walk): Promise<bigint | null> => {
    const kept = held.get(via);
    if (kept && now() - kept.at < 600_000) return kept.first;
    const first = await firstHeld(via, k.signal, k.via);
    if (first !== null) held.set(via, { first, at: now() });
    return first;
  };

  /**
   * Walks one stretch down until its `lo` reaches `floor`: pages the subject's finalized signatures below it, passing
   * those read before (a slot above `lo`, or one listed at `lo` already), fetching each successful one once and keeping
   * what the rules need of it. Saves where it is after every signature, so a stop (its budget, an ask taking the
   * walker's slice, a transaction not served, a failed read) keeps what it read. Returns whether it reached the floor.
   *
   * Every page is asked at a minimum context slot of the stretch's own top (`hi`) as well as this walk's slot: a stretch
   * claims (lo, hi] read, and a page from the newest (no `resume` yet) begins at the answering node's finalized root, so
   * one from a node behind `hi` begins below what the stretch claims and would carry it on past signatures nobody listed
   * (review, 2026-11-30: an ask whose node stood 10 slots behind the walker's fresh top skipped a 2:1 adjustment in
   * those slots, and the book kept them as read). A node behind refuses the page (-32016, a fault: the call moves on to
   * the next upstream), and with none caught up the walk refuses for now. A page from `resume` needs that signature
   * rooted on the node that lists it, so it never begins above what the node holds. An authority's history is held to
   * the same rule.
   */
  const walkDown = async (s: Subject, which: "main" | "top", floor: bigint, at: bigint, k: Walk): Promise<boolean> => {
    const { b, via, signal } = k;
    let w = s.store.walks(s.key);
    const start = w[which]!;
    let { lo, resume } = start;
    const { hi } = start;
    const save = (born: bigint | null = w.born) => {
      w = { ...w, [which]: { lo, hi, resume }, born };
      s.store.setWalks(s.key, w);
    };
    if (lo <= floor) return true;
    let walked = s.store.walked(s.key, lo);
    let before = resume ?? undefined;
    /** The last signature listed at a slot at or above `lo`: where to page from once `lo` moves below it. */
    let last: string | null = null;
    for (;;) {
      if (b.pages <= 0 || b.stop) {
        save();
        return false;
      }
      b.pages--;
      let page: { result: { signature: string; slot: number; err: unknown }[] | null; via: string };
      try {
        page = await via.callWithMeta<{ signature: string; slot: number; err: unknown }[] | null>(
          "getSignaturesForAddress",
          [s.key, { commitment: "finalized", limit: limits.page, minContextSlot: Number(maxOf(at, hi)), ...(before ? { before } : {}) }],
          opt(signal),
        );
      } catch (err) {
        throw new IssuerNotRead(`${s.what}'s history did not read: ${why(err)}`);
      }
      const sigs = page.result;
      for (const x of sigs ?? []) {
        const slot = BigInt(x.slot);
        if (slot > lo) {
          // read already (or newer than this stretch): a place to page from
          resume = x.signature;
          last = x.signature;
          continue;
        }
        if (slot < lo) {
          // every signature at `lo` was listed before this one: the stretch is read down to here
          if (last !== null) resume = last;
          lo = slot;
          walked = new Set();
          save();
          s.store.pruneWalked(s.key, [w.main?.lo, w.top?.lo].filter((y): y is bigint => y !== undefined));
          if (slot <= floor) return true;
        }
        last = x.signature;
        if (walked.has(x.signature)) continue;
        if (!x.err && !s.fetched?.(x.signature)) {
          if (b.fetches <= 0 || now() >= b.until || b.stop) {
            save();
            return false;
          }
          b.fetches--;
          const tx = await read<MintTx | null>(`transaction ${x.signature}`, "getTransaction", [x.signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 1 }], signal, undefined, via);
          if (!tx?.meta) {
            save();
            throw new IssuerNotRead(`transaction ${x.signature} is not served yet`);
          }
          b.read++;
          if (s.absorb(tx, slot, x.signature)) save(slot);
        }
        b.listed++;
        walked.add(x.signature);
        s.store.putWalked(s.key, lo, x.signature);
        save();
      }
      if (!sigs?.length || sigs.length < limits.page) {
        // the listing ended: a mint's history starts here once its creation was read; an authority's (whose creation no
        // transaction marks) once the node that answered holds every slot down to the floor; else this node's ledger ends early
        if (w.born !== null && lo <= w.born) {
          lo = 0n;
          save();
          return true;
        }
        if (s.whole) {
          const first = await holdsFrom(page.via, k);
          if (first !== null && first <= floor + 1n) {
            lo = minOf(lo, floor);
            walked = new Set();
            save();
            s.store.pruneWalked(s.key, [w.main?.lo, w.top?.lo].filter((y): y is bigint => y !== undefined));
            return true;
          }
        }
        save();
        throw new IssuerNotRead(`${s.what}'s history read here ends at slot ${lo}, short of slot ${floor}: another node may hold more`);
      }
      before = sigs.at(-1)!.signature;
    }
  };

  /**
   * Extends the subject's walked history to cover (since, at]: the newer signatures down to what was read, then down to
   * `since`. When what was read ends below `since` (a stale walk: the watchdog's between its checks, a signer back from
   * an outage), a fresh stretch from `at` is walked down to `since` alone, never the gap between (S11d review 3).
   */
  const walkTo = async (s: Subject, since: bigint, at: bigint, k: Walk): Promise<void> => {
    const { b } = k;
    let w = s.store.walks(s.key);
    // a walk an ask has stopped (the walker's slice) makes no stretch: it leaves the book as the ask will find it
    if (b.stop) throw stopped(s, b, w.main?.lo ?? at, since);
    if (!w.main || w.main.hi < since) {
      w = { ...w, main: { lo: at, hi: at, resume: null }, top: null };
      s.store.setWalks(s.key, w);
      s.store.pruneWalked(s.key, [at]);
    }
    while (w.main!.hi < at) {
      if (!w.top) {
        w = { ...w, top: { lo: at, hi: at, resume: null } };
        s.store.setWalks(s.key, w);
      }
      const main = w.main!;
      if (!(await walkDown(s, "top", main.hi, at, k))) throw stopped(s, b, s.store.walks(s.key).top!.lo, main.hi);
      w = s.store.walks(s.key);
      const top = w.top!;
      // the newer stretch reached the older one: one stretch from the lower of their floors up to the newer's top
      const merged = top.lo <= main.lo ? { lo: top.lo, hi: top.hi, resume: top.resume } : { lo: main.lo, hi: top.hi, resume: main.resume };
      w = { ...w, main: merged, top: null };
      s.store.setWalks(s.key, w);
      s.store.pruneWalked(s.key, [merged.lo]);
    }
    if (w.main!.lo > since && !(await walkDown(s, "main", since, at, k))) throw stopped(s, b, s.store.walks(s.key).main!.lo, since);
  };

  // -------------------------------------------------------------------------------------------------------------
  // The walker: each mint asked for or wanted lately, walked between asks
  // -------------------------------------------------------------------------------------------------------------

  const wk = o.walker ? { ...WALKER, ...o.walker, slice: { ...WALKER.slice, ...o.walker.slice } } : null;
  const meter = wk ? rateMeter({ ratePerSec: wk.ratePerSec, burst: wk.burst, now, ...(wk.sleep ? { sleep: wk.sleep } : {}) }) : null;
  const walkerRpc = wk && meter ? meteredRpc(wk.rpc ?? rpc, meter) : null;
  /**
   * The walker's slice of a mint (or an authority), from when it begins to wait for its lock until it ends: `stop` (an
   * ask's) ends it at its next step, before it starts when it is still waiting, and aborts the call it is in (its token
   * wait included).
   */
  type Slice = { readonly b: Budget; readonly stop: () => void };
  /** The walker's slice of each mint (key: the mint) and authority (`authKey`), waiting or under way: an ask stops it and walks on from where it ends. */
  const walking = new Map<string, Slice>();
  /** How many slots behind the finalized slot each mint may fall before its next slice. */
  const lags = new Map<string, bigint>();
  /** Mints (and authorities) whose last slice did not read (a node short of the history, a transaction not served yet), and when they are tried again. */
  const resting = new Map<string, { until: number; fails: number }>();
  const restKey = (key: string) => {
    const fails = (resting.get(key)?.fails ?? 0) + 1;
    resting.set(key, { until: now() + Math.min(300_000, 5_000 * 2 ** Math.min(fails - 1, 6)), fails });
  };
  let lastPass: WalkerPass | null = null;
  /** The newest finalized slot a read answered the walker, and when: the finalized slot between reads moves on from it. */
  let seen: { slot: bigint; at: number } | null = null;
  const finalizedNow = (): bigint | null => (seen ? seen.slot + BigInt(Math.max(0, Math.floor((now() - seen.at) / SLOTS.targetMs))) : null);
  const askedLately = (w: Walks) => w.asked !== null && w.asked !== undefined && now() - w.asked <= KEEP_CURRENT_MS;
  /** The mints the walker keeps: asked for or wanted within KEEP_CURRENT_MS, with a walk, a floor wanted, or the issuer read's tracking. */
  const kept = (): string[] =>
    book.mints().filter((m) => {
      const w = book.walks(m);
      return askedLately(w) && (w.main !== null || (w.floor ?? null) !== null || (acts?.tracked(m) ?? null) !== null);
    });

  // -------------------------------------------------------------------------------------------------------------
  // The issuer read: each kept mint's authorities walked instead of its history (docs/elysium-issuer-actions.md)
  // -------------------------------------------------------------------------------------------------------------

  const authKey = (address: string) => `authority:${address}`;
  /** The holder of a role the mint names as read. */
  const named = (s: IssuerState, role: AuthorityRole): string | null => (role === "mint" ? s.mintAuthority : role === "delegate" ? s.permanentDelegate : (s.scaledAuthority ?? null));

  /**
   * Keeps a finalized read of the mint (its supply at `at`): the first starts its tracking (the issuer read covers no
   * range that begins before it, and each role's holder as read is taken to have held it until then); later ones are
   * compared with the tracked holders by `follow`.
   */
  const noteRead = (mint: string, at: bigint, state: IssuerState): Tracked => {
    acts!.putRead(mint, { slot: at, supply: state.supply });
    const t = acts!.tracked(mint);
    const uncoverable = uncoverableWhy(state);
    if (t) {
      if (uncoverable !== null && t.uncoverable === null) acts!.setTracked(mint, { ...t, uncoverable });
      return acts!.tracked(mint)!;
    }
    const span = (role: AuthorityRole): Span[] => [{ address: named(state, role), from: 0n, to: null }];
    const fresh: Tracked = { since: at, seen: at, spans: { mint: span("mint"), delegate: span("delegate"), scaled: span("scaled") }, broken: [], uncoverable };
    acts!.setTracked(mint, fresh);
    return fresh;
  };

  /**
   * Each holder of the mint's roles over (lo, hi], with the range its history must be walked over: a span held from
   * slot `from` to slot `to` (both inclusive) is walked over (from − 1, to], so a change's own slot is read in both the
   * old holder's history and the new one's. Each address once, over the union of its spans.
   */
  const needsOf = (t: Tracked, lo: bigint, hi: bigint): { address: string; lo: bigint; hi: bigint }[] => {
    const out = new Map<string, { address: string; lo: bigint; hi: bigint }>();
    for (const role of AUTHORITY_ROLES) {
      for (const s of t.spans[role]) {
        if (s.address === null) continue;
        const from = maxOf(lo, s.from - 1n);
        const to = s.to === null ? hi : minOf(hi, s.to);
        if (to <= from) continue;
        const had = out.get(s.address);
        out.set(s.address, had ? { address: s.address, lo: minOf(had.lo, from), hi: maxOf(had.hi, to) } : { address: s.address, lo: from, hi: to });
      }
    }
    return [...out.values()];
  };

  /** The permanent delegates in force at a slot (two where it changed in that slot): a burn they sign is the issuer's. */
  const delegatesAt = (t: Tracked, slot: bigint): ReadonlySet<string> =>
    new Set(t.spans.delegate.filter((s) => s.address !== null && s.from <= slot && (s.to === null || s.to >= slot)).map((s) => s.address!));

  /**
   * Why the issuer read cannot vouch for the mint's history over (since, at] (reads and facts from `lo`, the newest read
   * at or before `since`), or null: the mint cannot be covered at all, its first supply read came after `since`, or an
   * authority change inside the range could not be followed.
   */
  const uncoveredWhy = (t: Tracked, since: bigint, lo: bigint, at: bigint): string | null => {
    if (t.uncoverable) return t.uncoverable;
    if (since < t.since) return `the issuer read began reading its supply at slot ${t.since}, after slot ${since}`;
    const g = t.broken.find((x) => x.hi > lo && x.lo < at);
    return g ? `an authority change between slots ${g.lo} and ${g.hi} could not be followed (${g.why})` : null;
  };

  /**
   * Follows every change of the mint's authorities up to a read at `at` (once per read newer than the last compared):
   * for each role, its open holder's history is walked up to `at` (`walkOne`) and every SetAuthority it signed there is
   * followed, its span ending and the new holder's beginning at that slot (both cover it), and on through the new
   * holder's history, until no holder in the chain signed another; only then is the chain's holder compared with the one
   * the read names. So a role handed to another key and back between two reads is followed, and that key walked over its
   * span (review, 2026-12-01: compared first, a holder the read named again was taken to have held throughout, and
   * whatever the key in between did went unread). A chain that does not reach the read's holder breaks coverage across
   * (seen, at] (the read's holder is tracked from `seen` on; the mint walk serves ranges across the gap). A walk that
   * stops leaves the comparison for the next read, from where it got to.
   */
  const follow = (mint: string, at: bigint, state: IssuerState, walkOne: (address: string, lo: bigint, hi: bigint) => Promise<void>): Promise<void> =>
    serial(`follow:${mint}`, async () => {
      if (at <= acts!.tracked(mint)!.seen) return;
      for (const role of AUTHORITY_ROLES) {
        const want = named(state, role);
        const used = new Set<string>();
        for (;;) {
          const t = acts!.tracked(mint)!;
          const spans = t.spans[role];
          const open = spans.at(-1)!;
          let change: { slot: bigint; to: string | null } | null = null;
          if (open.address !== null && used.size < 64) {
            const from = maxOf(t.seen, open.from - 1n);
            await walkOne(open.address, from, at);
            const found = acts!
              .facts(mint, from, at)
              .flatMap((f) => f.authorities.map((c, i) => ({ c, f, id: `${f.signature}:${i}` })))
              .find((x) => x.c.role === role && x.c.from === open.address && !used.has(x.id));
            if (found) {
              used.add(found.id);
              change = { slot: found.f.slot, to: found.c.to };
            }
          }
          const head = spans.slice(0, -1);
          if (change) {
            acts!.setTracked(mint, { ...t, spans: { ...t.spans, [role]: [...head, { ...open, to: change.slot }, { address: change.to, from: change.slot, to: null }] } });
            continue;
          }
          // no holder in the chain signed another change: it must have reached the holder the read names
          if (open.address === want) break;
          const why = `the ${role} authority is ${want ?? "none"} at slot ${at}, and the history of ${open.address ?? "none"}, which held it from slot ${open.from}, shows no SetAuthority leading there`;
          acts!.setTracked(mint, { ...t, spans: { ...t.spans, [role]: [...head, { ...open, to: at }, { address: want, from: t.seen, to: null }] }, broken: [...t.broken, { lo: t.seen, hi: at, why }] });
          break;
        }
      }
      acts!.setTracked(mint, { ...acts!.tracked(mint)!, seen: at });
    });

  /**
   * A SetAuthority on a tracked role in the mint's facts after `lo` up to `at` that the spans do not show as a change
   * followed (a span ending at its slot with its old holder, the next beginning there with its new one), or null: a
   * change the issuer read cannot vouch it followed (review, 2026-12-01).
   */
  const unfollowed = (mint: string, t: Tracked, lo: bigint, at: bigint): string | null => {
    for (const f of acts!.facts(mint, lo, at)) {
      for (const c of f.authorities) {
        const spans = t.spans[c.role];
        if (!spans.some((x, i) => i > 0 && x.from === f.slot && x.address === c.to && spans[i - 1]!.address === c.from && spans[i - 1]!.to === f.slot)) {
          return `a SetAuthority of the ${c.role} authority at slot ${f.slot} (${c.from ?? "none"} to ${c.to ?? "none"}, transaction ${f.signature}) is not a change it followed`;
        }
      }
    }
    return null;
  };

  /**
   * Between each two supply reads in [lo, at], the supply's change less every change the issuer read saw is what holders
   * burned outside the authorities' transactions: never positive while every issuer action is in view. A positive one is
   * issuance no tracked authority signed (UnseenIssuance), returned as the first such gap, or null.
   */
  const unseenIn = (mint: string, reads: readonly SupplyRead[], changes: readonly SupplyChange[]): UnseenIssuance | null => {
    for (let i = 1; i < reads.length; i++) {
      const a = reads[i - 1]!;
      const b = reads[i]!;
      let saw = 0n;
      for (const c of changes) if (c.slot > a.slot && c.slot <= b.slot) saw += c.net;
      const excess = b.supply - a.supply - saw;
      if (excess > 0n) return new UnseenIssuance(mint, a.slot, b.slot, excess);
    }
    return null;
  };

  /** Each fact's supply change from `lo` to `at` (its issuer part by the delegates in force at its slot), and its UpdateMultipliers after `since`. */
  const changesOf = (mint: string, t: Tracked, lo: bigint, since: bigint, at: bigint): { changes: SupplyChange[]; multipliers: MultiplierUpdate[] } => {
    const changes: SupplyChange[] = [];
    const multipliers: MultiplierUpdate[] = [];
    for (const f of acts!.facts(mint, lo, at)) {
      const c = changeOfMoves(f.moves, delegatesAt(t, f.slot));
      if (c.net !== 0n || c.issuer !== 0n) changes.push({ slot: f.slot, signature: f.signature, ...c });
      if (f.slot > since) f.multipliers.forEach((u, index) => multipliers.push({ slot: f.slot, signature: f.signature, index, ...u }));
    }
    return { changes, multipliers: multipliers.sort(byUpdateOrder) };
  };

  /**
   * The issuer read's ledger for (since, at], once covered: every holder of the mint's roles walked over its span within
   * [lo, at] (lo: the newest read at or before `since`), every change followed up to `at`, no positive gap between reads.
   * Throws IssuerUncovered where it cannot vouch, WalkStopped while a walk is short, UnseenIssuance on a positive gap.
   */
  const assemble = (mint: string, since: bigint, at: bigint): SupplyLedger => {
    const t = acts!.tracked(mint);
    if (!t) throw new IssuerUncovered(`the issuer read has not read the mint ${mint} yet`, mint);
    const first = acts!.readAtOrBefore(mint, since);
    const lo = first?.slot ?? since;
    const why = uncoveredWhy(t, since, lo, at) ?? (first ? null : `no supply read of it at or before slot ${since}`);
    if (why) throw new IssuerUncovered(`the issuer read cannot vouch for the mint ${mint}'s history after slot ${since}: ${why}`, mint);
    if (t.seen < at) throw new WalkStopped(`the mint ${mint}'s authorities changed by slot ${at} and the change is still being followed (compared up to slot ${t.seen}); asked again it goes on from there`, mint, t.seen);
    for (const n of needsOf(t, lo, at)) {
      const w = acts!.walks(n.address).main;
      if (!w || w.lo > n.lo || w.hi < n.hi) throw new WalkStopped(`the authority ${n.address}'s history is still being read (read over slots ${w ? `${w.lo}-${w.hi}` : "none"}, needed ${n.lo}-${n.hi} for the mint ${mint}); asked again it goes on from there`, mint, w?.lo ?? n.hi);
    }
    const stray = unfollowed(mint, t, lo, at);
    if (stray) throw new IssuerUncovered(`the issuer read cannot vouch for the mint ${mint}'s history after slot ${since}: ${stray}`, mint);
    const reads = acts!.reads(mint, lo, at);
    const { changes, multipliers } = changesOf(mint, t, lo, since, at);
    const unseen = unseenIn(mint, reads, changes);
    if (unseen) throw unseen;
    return { slot: at, supply: reads.at(-1)!.supply, since, changes, multipliers, reads };
  };

  /** Asks waiting on a mint's follow, and the authority the walker's follow of it walks now (an ask stops that slice and the follow gives way). */
  const asksWaiting = new Map<string, number>();
  const followWalks = new Map<string, string>();

  /**
   * The issuer read's ledger, as an ask reads it: the finalized mint at the slot asked for at least (its supply read
   * kept, its authorities compared and any change followed), every holder of its roles walked on to that slot from where
   * the walker left it (the walker's slices of them, and of the walker's follow of the mint, end now, their calls in
   * flight aborted), then the ledger once covered. `keep` marks the mint as asked for, so the walker keeps it (the
   * signing reader's; the shadow's view leaves that to it); `via` is the client it reads through (the shadow's, the
   * walker's, below the asks). An exact ledger (`exact`) is never the issuer read's.
   */
  const issuerLedger = async (mint: string, since: bigint, lo: { upTo?: bigint; signal?: AbortSignal; exact?: boolean }, keep: boolean, via: BoundRpc = rpc): Promise<SupplyLedger> => {
    if (!acts) throw new Error("this issuer reader has no issuer read");
    if (lo.exact) throw new IssuerUncovered(`the issuer read's supply between its reads is bracketed, never exact (the mint ${mint}'s own history is)`, mint);
    const { slot: at, state } = await readMint(mint, "finalized", lo.signal, lo.upTo, via);
    if (at === 0n) throw new IssuerNotRead(`the mint ${mint} read without the slot it answers for`);
    if (lo.upTo !== undefined && at < lo.upTo) throw new IssuerNotFinal(`the mint ${mint} read at finalized slot ${at}, before slot ${lo.upTo}: read again once it is finalized here`, at);
    if (keep) {
      walking.get(mint)?.stop();
      await serial(mint, async () => book.setWalks(mint, { ...book.walks(mint), asked: now() }));
    }
    const t = noteRead(mint, at, state);
    if (!wk) trimSoon(at);
    const first = acts.readAtOrBefore(mint, since);
    const pre = uncoveredWhy(t, since, first?.slot ?? since, at);
    if (pre) throw new IssuerUncovered(`the issuer read cannot vouch for the mint ${mint}'s history after slot ${since}: ${pre}`, mint);
    const k: Walk = { b: askBudget(), via, ...(lo.signal ? { signal: lo.signal } : {}) };
    const walkOne = (address: string, from: bigint, to: bigint) => {
      walking.get(authKey(address))?.stop();
      return serial(authKey(address), () => walkTo(authoritySubject(address), from, to, k));
    };
    for (const n of needsOf(t, first?.slot ?? since, at)) walking.get(authKey(n.address))?.stop();
    // the walker's follow of this mint gives way: its slice under way ends, and it starts no other while this ask waits
    asksWaiting.set(mint, (asksWaiting.get(mint) ?? 0) + 1);
    try {
      const busy = followWalks.get(mint);
      if (busy !== undefined) walking.get(authKey(busy))?.stop();
      await follow(mint, at, state, walkOne);
    } finally {
      const n = (asksWaiting.get(mint) ?? 1) - 1;
      if (n > 0) asksWaiting.set(mint, n);
      else asksWaiting.delete(mint);
    }
    for (const n of needsOf(acts.tracked(mint)!, first?.slot ?? since, at)) await walkOne(n.address, n.lo, n.hi);
    return assemble(mint, since, at);
  };

  /** The mint walk's ledger (the mint's own history), as before the issuer read. */
  const mintLedger = async (mint: string, since: bigint, lo: { upTo?: bigint; signal?: AbortSignal }): Promise<SupplyLedger> => {
    // the finalized mint first, at the slot asked for at least: a node whose finalized bank is behind is passed over,
    // and an answer for an earlier slot is a wait, before any of the history is walked
    const { slot: at, state } = await readMint(mint, "finalized", lo.signal, lo.upTo);
    if (at === 0n) throw new IssuerNotRead(`the mint ${mint} read without the slot it answers for`);
    if (lo.upTo !== undefined && at < lo.upTo) throw new IssuerNotFinal(`the mint ${mint} read at finalized slot ${at}, before slot ${lo.upTo}: read again once it is finalized here`, at);
    // the walker's slice of this mint, under way or waiting for the lock, ends now (its call in flight aborted, a waiting
    // one never starts); this ask walks on from where it ended
    walking.get(mint)?.stop();
    return serial(mint, async () => {
      book.setWalks(mint, { ...book.walks(mint), asked: now() });
      await walkTo(mintSubject(mint, state.permanentDelegate), since, at, { b: askBudget(), via: rpc, ...(lo.signal ? { signal: lo.signal } : {}) });
      // the issuer's part of each change by the permanent delegate in force at its slot (the delegate read at `at`, back
      // through the delegate changes the walk read), as the issuer read tells it (review, 2026-12-01)
      const delegates = delegatesOver(book.authorityChanges(mint, since, at), state.permanentDelegate);
      const changes = book
        .changes(mint, since, at)
        .map((c): SupplyChange => (c.moves ? { slot: c.slot, signature: c.signature, ...changeOfMoves(c.moves, delegates(c.slot)) } : c))
        .filter((c) => c.net !== 0n || c.issuer !== 0n);
      return { slot: at, supply: state.supply, since, changes, multipliers: book.updates(mint, since, at) };
    });
  };

  /**
   * Whether the walker walks a kept mint's own history: always while the mint walk signs (or runs beside the shadow), and
   * for a mint listed in `mintWalk`; with the issuer read signing, otherwise only where it cannot vouch for the mint's
   * next reading (not read by it yet, an extension it cannot cover, its floor before the first supply read, or a broken
   * change after the floor).
   */
  const needsMintWalk = (mint: string): boolean => {
    if (!acts || !readsIssuer || mintWalk.has(mint)) return true;
    const t = acts.tracked(mint);
    if (!t || t.uncoverable) return true;
    const floor = book.walks(mint).floor ?? null;
    // no floor wanted (a mint an ask read): its asks fall back on their own where the issuer read cannot vouch
    if (floor === null) return false;
    return floor < t.since || t.broken.some((g) => g.hi > floor);
  };

  /** The issuer read's step: how far behind the finalized slot its reads may fall, and the slot its reads reached. */
  let issuerLag = wk?.lagMin ?? WALKER.lagMin;
  /** The newest slot the issuer read's reads reached: seeded from the book after a restart, so they never go back. */
  let issuerAt: bigint | null = null;
  let issuerBehind = 0;
  /** After the step's read of the mints fails: when it reads again, and how many failed in a row. */
  let issuerRest = { until: 0, fails: 0 };
  /** Each mint's last unseen issuance (for the stats), and the read up to which its gaps were checked. */
  const unseen = new Map<string, string>();
  const checkedTo = new Map<string, bigint>();
  /** The mints a step has asked for: one that did not read waits for the step's lag, as the others do. */
  const askedFor = new Set<string>();
  let trimmedAt = Number.NEGATIVE_INFINITY;
  const NEWEST = 2n ** 63n;
  /** The newest supply read kept of a mint (a step's or an ask's), or null. */
  const newestRead = (mint: string): bigint | null => acts?.readAtOrBefore(mint, NEWEST)?.slot ?? null;

  /**
   * A mint's range for its authorities: from its newest read at or before its floor (or the lookback before `upTo`, with
   * no floor yet: a feed a market reads, before its listing round), never below its first read, up to `upTo`.
   */
  const rangeOf = (mint: string, t: Tracked, upTo: bigint) => {
    const floor = book.walks(mint).floor ?? (upTo > HISTORY_LOOKBACK ? upTo - HISTORY_LOOKBACK : 0n);
    const lo = floor < t.since ? t.since : floor;
    return { lo: acts!.readAtOrBefore(mint, lo)?.slot ?? t.since, hi: upTo };
  };

  /**
   * At most hourly, forgets what no reading can need: a tracked mint's reads and facts, and the fetched marks, below every
   * kept or tracked mint's range by ISSUER_KEEP_SLOTS; an untracked mint's facts below `at` by ISSUER_UNTRACKED_SLOTS. The
   * walker's step calls it, and so does each ask where there is no walker.
   */
  const trimSoon = (at: bigint): void => {
    if (!acts || now() - trimmedAt < ISSUER_TRIM_MS) return;
    trimmedAt = now();
    let low: bigint | null = null;
    for (const mint of new Set([...kept(), ...tracking])) {
      const t = acts.tracked(mint);
      if (!t) continue;
      const lo = rangeOf(mint, t, at).lo;
      if (low === null || lo < low) low = lo;
    }
    if (low !== null && low > ISSUER_KEEP_SLOTS) acts.trim(low - ISSUER_KEEP_SLOTS, at > ISSUER_UNTRACKED_SLOTS ? at - ISSUER_UNTRACKED_SLOTS : 0n);
  };

  /**
   * Checks each interval between the mint's reads, from where it was last checked, for issuance no tracked authority
   * signed, as far as the intervals whose changes were all followed and whose holders were all walked over them: each
   * gap reported once, at once (`onUnseen`), never for a mint read by the mint walk. Returns whether it found one.
   */
  const checkUnseen = (mint: string, t: Tracked): boolean => {
    if (!acts || mintWalk.has(mint)) return false;
    const top = newestRead(mint);
    if (top === null) return false;
    const from = maxOf(checkedTo.get(mint) ?? acts.readAtOrBefore(mint, top - 1n)?.slot ?? top, t.since);
    const reads = acts.reads(mint, from, top);
    let found = false;
    for (let i = 1; i < reads.length; i++) {
      const a = reads[i - 1]!;
      const b = reads[i]!;
      // the guard (review, 2026-12-01): a change still being followed, or a holder not walked over the interval, waits
      if (t.seen < b.slot) break;
      const covered = needsOf(t, a.slot, b.slot).every((n) => {
        const w = acts.walks(n.address).main;
        return w !== null && w.lo <= n.lo && w.hi >= n.hi;
      });
      if (!covered) break;
      if (!t.broken.some((g) => g.hi > a.slot && g.lo < b.slot)) {
        const gap = unseenIn(mint, [a, b], changesOf(mint, t, a.slot, a.slot, b.slot).changes);
        if (gap) {
          found = true;
          unseen.set(mint, gap.message);
          try {
            o.onUnseen?.(gap);
          } catch {
            // a report that fails changes nothing
          }
        } else unseen.delete(mint);
      }
      checkedTo.set(mint, b.slot);
    }
    return found;
  };

  /** Every kept mint read at once (getMultipleAccounts, 100 a call) at a finalized slot no lower than `minContextSlot`. */
  const readMints = async (mints: readonly string[], minContextSlot: bigint | undefined, via: BoundRpc, signal?: AbortSignal): Promise<Map<string, { slot: bigint; state: IssuerState }>> => {
    const out = new Map<string, { slot: bigint; state: IssuerState }>();
    for (let i = 0; i < mints.length; i += 100) {
      const chunk = mints.slice(i, i + 100);
      let r: { context?: { slot: number }; value: ({ data: [string, string]; owner: string } | null)[] | null } | null;
      try {
        r = await via.call("getMultipleAccounts", [chunk, { encoding: "base64", commitment: "finalized", ...(minContextSlot !== undefined ? { minContextSlot: Number(minContextSlot) } : {}) }], opt(signal));
      } catch (err) {
        throw new IssuerNotRead(`the stock mints did not read: ${why(err)}`);
      }
      const slot = BigInt(r?.context?.slot ?? 0);
      if (slot === 0n) throw new IssuerNotRead("the stock mints read without the slot they answer for");
      if (minContextSlot !== undefined && slot < minContextSlot) throw new IssuerNotRead(`the stock mints read at finalized slot ${slot}, below slot ${minContextSlot}, which the issuer read already reaches`);
      chunk.forEach((mint, j) => {
        const v = r?.value?.[j];
        if (!v) return;
        try {
          out.set(mint, { slot, state: stateOf(mint, v) });
        } catch {
          // not a mint (any more): left out, as one with no account is
        }
      });
    }
    return out;
  };

  /**
   * The issuer read's step of a walker pass, when due: every kept or tracked mint read at once (its supply read kept, its
   * changes followed: each role's open holder walked to the read and every SetAuthority in the chain followed), then
   * every holder of their roles walked, one slice each (the hot mints' first), over its range (`rangeOf`). A mint it
   * cannot cover is read, never walked for; a mint that did not read waits for the step's lag, as the others do. Each
   * mint's intervals between reads are then checked for issuance no tracked authority signed (`checkUnseen`).
   */
  const issuerStep = async (mints: readonly string[], hot: ReadonlySet<string>, signal?: AbortSignal): Promise<IssuerStep> => {
    const out = { due: false, at: null as bigint | null, mints: [] as string[], walked: [] as string[], behind: [] as string[], resting: [] as string[], failed: null as string | null, unseen: [] as string[] };
    if (!acts || !wk || !walkerRpc || !mints.length) return out;
    // after a restart its reads go on from the newest the book holds, never below it
    if (issuerAt === null) {
      for (const m of mints) {
        const r = newestRead(m);
        if (r !== null && (issuerAt === null || r > issuerAt)) issuerAt = r;
      }
    }
    const rests = (address: string) => (resting.get(authKey(address))?.until ?? 0) > now();
    /**
     * Whether a mint waits on the step: never asked for yet, a change not followed to its newest read, or a holder short
     * of its range (a holder resting after a failed read waits for its rest, not for another read of the mints). A mint
     * that did not read when asked for (no account, or not a mint), or has stopped reading, waits for the step's lag
     * (review, 2026-12-01: it kept the step due on every pass).
     */
    const short = (mint: string) => {
      const t = acts.tracked(mint);
      if (!t) return !askedFor.has(mint);
      if (t.uncoverable) return false;
      const last = newestRead(mint) ?? t.seen;
      if (t.seen < last && !needsOf(t, t.seen, last).every((n) => rests(n.address))) return true;
      const r = rangeOf(mint, t, last);
      return needsOf(t, r.lo, r.hi).some((n) => {
        const w = acts.walks(n.address).main;
        return !rests(n.address) && (!w || w.lo > n.lo || w.hi < n.hi);
      });
    };
    if (issuerRest.until > now()) return out;
    const tip = finalizedNow();
    if (tip !== null && issuerAt !== null && issuerAt + issuerLag >= tip && !mints.some(short)) return out;
    out.due = true;
    let reads: Map<string, { slot: bigint; state: IssuerState }>;
    try {
      // never at a slot below what its reads already reach: its supply reads, like the walker's, never go back
      reads = await readMints(mints, issuerAt ?? undefined, walkerRpc, signal);
      issuerRest = { until: 0, fails: 0 };
    } catch (err) {
      if (signal?.aborted) throw err;
      // rests before the next read, twice as long after each failure in a row, up to 5 minutes, as a mint's slice does
      const fails = issuerRest.fails + 1;
      issuerRest = { until: now() + Math.min(300_000, 5_000 * 2 ** Math.min(fails - 1, 6)), fails };
      out.failed = why(err);
      return out;
    }
    for (const m of mints) askedFor.add(m);
    let at = 0n;
    for (const [mint, r] of reads) {
      noteRead(mint, r.slot, r.state);
      if (r.slot > at) at = r.slot;
      out.mints.push(mint);
    }
    if (at === 0n) return out;
    if (!seen || at >= seen.slot) seen = { slot: at, at: now() };
    out.at = at;
    let listed = 0;
    /** One slice of an authority's walk over (lo, hi], registered for an ask to stop, under the authority's lock. */
    const slice = async (address: string, lo: bigint, hi: bigint): Promise<void> => {
      const key = authKey(address);
      const b: Budget = { fetches: wk.slice.fetchBudget, pages: wk.slice.pages, until: Number.POSITIVE_INFINITY, read: 0, listed: 0, stop: false };
      const ctl = new AbortController();
      const sliceSignal = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;
      const mine: Slice = {
        b,
        stop: () => {
          b.stop = true;
          ctl.abort(new Error(`an ask took the authority ${address}'s walk from the walker`));
        },
      };
      walking.set(key, mine);
      try {
        await serial(key, async () => {
          b.until = now() + wk.slice.timeMs;
          await walkTo(authoritySubject(address), lo, hi, { b, via: walkerRpc, signal: sliceSignal });
        });
      } catch (err) {
        // an ask took it (its call in flight aborted): behind, as a slice whose budget ended is, never a failed read
        if (b.stop && !(err instanceof WalkStopped)) throw new WalkStopped(`an ask took the authority ${address}'s walk from the walker`, address, acts.walks(address).main?.lo ?? hi);
        throw err;
      } finally {
        listed += b.listed;
        if (walking.get(key) === mine) walking.delete(key);
      }
    };
    const done = new Set<string>();
    const failedOn = new Set<string>();
    const walkOne = async (address: string, lo: bigint, hi: bigint): Promise<void> => {
      const key = authKey(address);
      const r = resting.get(key);
      if (r && r.until > now()) {
        failedOn.add(address);
        throw new IssuerNotRead(`the authority ${address} rests after a read that failed`);
      }
      try {
        await slice(address, lo, hi);
        resting.delete(key);
        done.add(address);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (!(err instanceof WalkStopped)) {
          restKey(key);
          failedOn.add(address);
        }
        throw err;
      }
    };
    /** The step's walk for a mint's follow: it gives way to an ask waiting on that follow, and an ask can stop its slice. */
    const followOne = (mint: string) => async (address: string, lo: bigint, hi: bigint): Promise<void> => {
      if ((asksWaiting.get(mint) ?? 0) > 0) throw new WalkStopped(`an ask took the mint ${mint}'s follow from the walker`, mint, lo);
      followWalks.set(mint, address);
      try {
        await walkOne(address, lo, hi);
      } finally {
        if (followWalks.get(mint) === address) followWalks.delete(mint);
      }
    };
    // a mint it cannot cover (an extension that could move tokens out of the supply's view) is read, never walked for
    const order = [...reads.keys()].filter((m) => !acts.tracked(m)!.uncoverable).sort((a, b) => (hot.has(a) === hot.has(b) ? 0 : hot.has(a) ? -1 : 1));
    for (const mint of order) {
      try {
        await follow(mint, reads.get(mint)!.slot, reads.get(mint)!.state, followOne(mint));
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    const needs = new Map<string, { lo: bigint; hi: bigint }>();
    for (const mint of order) {
      const t = acts.tracked(mint)!;
      const r = rangeOf(mint, t, reads.get(mint)!.slot);
      for (const n of needsOf(t, r.lo, r.hi)) {
        const had = needs.get(n.address);
        needs.set(n.address, had ? { lo: minOf(had.lo, n.lo), hi: maxOf(had.hi, n.hi) } : { lo: n.lo, hi: n.hi });
      }
    }
    for (const [address, n] of needs) {
      try {
        await walkOne(address, n.lo, n.hi);
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    for (const address of needs.keys()) {
      if (failedOn.has(address)) out.resting.push(address);
      else if (done.has(address)) out.walked.push(address);
      else out.behind.push(address);
    }
    if (issuerAt === null || at > issuerAt) issuerAt = at;
    issuerBehind = out.behind.length;
    // each mint's intervals between reads, as far as its changes were followed and its holders walked
    for (const mint of order) if (checkUnseen(mint, acts.tracked(mint)!)) out.unseen.push(mint);
    issuerLag = listed < wk.listedLow ? minOf(issuerLag * 2n, wk.lagMax) : listed > wk.listedHigh ? maxOf(issuerLag / 2n, wk.lagMin) : issuerLag;
    trimSoon(at);
    return out;
  };

  const walkPass = async (po: { signal?: AbortSignal } = {}): Promise<WalkerPass> => {
    if (!wk || !walkerRpc) throw new Error("this issuer reader has no walker");
    const signal = po.signal;
    const out = { walked: [] as string[], behind: [] as string[], current: [] as string[], failed: [] as string[], deferred: [] as string[], progressed: false, issuer: undefined as IssuerStep | undefined };
    const mints = kept();
    // the issuer read also tracks every stock feed a market reads, before any listing round (`track`)
    const watched = acts ? [...new Set([...mints, ...tracking])] : mints;
    if (!watched.length) return (lastPass = out);
    const hot = new Set(wk.hot?.() ?? []);
    // the issuer read's step first: one read of every kept or tracked mint and one listing of each authority, for every
    // mint at once
    if (acts) {
      const step = await issuerStep(watched, hot, signal);
      out.issuer = step;
      if (step.at !== null) out.progressed = true;
    }
    // the mints with tickets waiting first, then the furthest behind; each mint one slice a pass, so a long walk never
    // holds the others back, except that while a mint with tickets waiting ends its slice behind the others wait
    const order = mints
      .filter(needsMintWalk)
      .map((m) => ({ m, hot: hot.has(m), hi: book.walks(m).main?.hi ?? -1n }))
      .sort((a, b) => (a.hot !== b.hot ? (a.hot ? -1 : 1) : a.hi < b.hi ? -1 : a.hi > b.hi ? 1 : 0));
    let hotBehind = false;
    for (const { m: mint, hot: isHot } of order) {
      if (hotBehind && !isHot) {
        out.deferred.push(mint);
        continue;
      }
      const resting_ = resting.get(mint);
      if (resting_ && resting_.until > now()) {
        out.failed.push(mint);
        continue;
      }
      const w = book.walks(mint);
      const floor = w.floor ?? null;
      const lag = lags.get(mint) ?? wk.lagMin;
      const tip = finalizedNow();
      if (tip !== null && w.main && w.main.hi + lag >= tip && (floor === null || w.main.lo <= floor)) {
        out.current.push(mint);
        continue;
      }
      // its deadline is set once it holds the mint's lock (review, 2026-11-30: set here, a slice that waited behind an ask
      // began already expired)
      const b: Budget = { fetches: wk.slice.fetchBudget, pages: wk.slice.pages, until: Number.POSITIVE_INFINITY, read: 0, listed: 0, stop: false };
      const ctl = new AbortController();
      const sliceSignal = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;
      const slice: Slice = {
        b,
        stop: () => {
          b.stop = true;
          ctl.abort(new Error(`an ask took the mint ${mint}'s walk from the walker`));
        },
      };
      // known before it waits for the mint's lock (review, 2026-11-30): an ask that comes while it waits behind another
      // ask stops it before it starts, rather than waiting out its whole budget
      walking.set(mint, slice);
      let started = false;
      try {
        await serial(mint, async () => {
          if (b.stop) return;
          started = true;
          b.until = now() + wk.slice.timeMs;
          // never at a finalized slot below what the mint's walk already reaches (review, 2026-11-30): a node behind it
          // refuses the read (the call moves on), and a slot read lower anyway is not taken, so the walker's `at` never
          // goes back, and walkDown pages at each stretch's own top as well
          const reached = maxOf(book.walks(mint).main?.hi ?? 0n, book.walks(mint).top?.hi ?? 0n);
          const { slot: at, state } = await readMint(mint, "finalized", sliceSignal, reached > 0n ? reached : undefined, walkerRpc);
          if (at === 0n) throw new IssuerNotRead(`the mint ${mint} read without the slot it answers for`);
          if (at < reached) throw new IssuerNotRead(`the mint ${mint} read at finalized slot ${at}, below slot ${reached}, which its walk already reaches`);
          // the estimate starts again from each newer answer (one from a node behind, lower, is passed over)
          if (!seen || at >= seen.slot) seen = { slot: at, at: now() };
          // down to the floor wanted, else on from the top of what was walked, as an ask walks
          const cur = book.walks(mint);
          const since = cur.floor !== undefined && cur.floor !== null ? minOf(cur.floor, at) : minOf(cur.main?.hi ?? at, at);
          await walkTo(mintSubject(mint, state.permanentDelegate), since, at, { b, via: walkerRpc, signal: sliceSignal });
        });
        if (!started) {
          // an ask took the mint while this slice waited for its lock
          out.behind.push(mint);
        } else {
          resting.delete(mint);
          out.walked.push(mint);
          out.progressed = true;
          lags.set(mint, b.listed < wk.listedLow ? minOf(lag * 2n, wk.lagMax) : b.listed > wk.listedHigh ? maxOf(lag / 2n, wk.lagMin) : lag);
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        if (b.stop || err instanceof WalkStopped) {
          // its slice ended (its budget, or an ask took it and aborted its call): the next pass goes on from there
          out.behind.push(mint);
          if (b.read > 0 || b.listed > 0) out.progressed = true;
          if (isHot) hotBehind = true;
          lags.set(mint, wk.lagMin);
        } else {
          restKey(mint);
          out.failed.push(mint);
        }
      } finally {
        if (walking.get(mint) === slice) walking.delete(mint);
      }
    }
    return (lastPass = out);
  };

  const self: KeptIssuerReader = {
    reads: readsIssuer ? "issuer" : "mint",
    track(mints) {
      if (acts) tracking = new Set(mints);
    },
    async want(mint, floor) {
      // through the mint's lock, as every write of its walk is (a slice saves the walk it read)
      await serial(mint, async () => {
        const w = book.walks(mint);
        book.setWalks(mint, { ...w, asked: now(), floor: floor === null ? (w.floor ?? null) : maxOf(0n, floor) });
      }).catch(() => {});
    },
    async unwant(mint) {
      await serial(mint, async () => {
        const w = book.walks(mint);
        if (w.asked !== null && w.asked !== undefined) book.setWalks(mint, { ...w, asked: null });
      }).catch(() => {});
    },
    walkPass,
    async runWalker(signal, ro = {}) {
      if (!wk) throw new Error("this issuer reader has no walker");
      const pause = wk.sleep ?? sleep;
      let rest = wk.idleMs;
      while (!signal.aborted) {
        let busy = false;
        try {
          const p = await walkPass({ signal });
          busy = (p.behind.length > 0 || (p.issuer?.behind.length ?? 0) > 0) && p.progressed;
          rest = wk.idleMs;
        } catch (err) {
          if (signal.aborted) return;
          // a pass that failed outright (the book did not read; a mint's own failure only rests that mint): each such
          // failure rests twice as long, up to a minute
          ro.onError?.(err);
          rest = Math.min(rest * 2, 60_000);
        }
        if (!busy) await pause(rest, signal).catch(() => {});
      }
    },
    walkerStats() {
      if (!wk || !meter) return null;
      const issuer = acts ? { mints: acts.trackedMints().length, tracking: tracking.size, authorities: acts.authorities().length, read: issuerAt, behind: issuerBehind, unseen: Object.fromEntries(unseen) } : null;
      return { ratePerSec: wk.ratePerSec, kept: kept().length, behind: lastPass?.behind.length ?? 0, failed: lastPass?.failed.length ?? 0, calls: { ...meter.counts }, lastMinute: meter.recent(60_000), issuer };
    },
    issuerView() {
      if (!acts) return null;
      // the shadow's reads go through the walker's client when there is one (below every ask, at its rate)
      const via = walkerRpc ?? rpc;
      return {
        state: async (mint, signal) => (await readMint(mint, "confirmed", signal, undefined, via)).state,
        blockTime: (slot, bo) => self.blockTime(slot, bo),
        ledger: (mint, since, lo = {}) => issuerLedger(mint, since, lo, false, via),
        coverageStart: (mint) => acts.tracked(mint)?.since ?? null,
      };
    },
    coverageStart(mint) {
      return acts && readsIssuer && !mintWalk.has(mint) ? (acts.tracked(mint)?.since ?? null) : null;
    },
    async state(mint, signal) {
      return (await readMint(mint, "confirmed", signal)).state;
    },
    async blockTime(slot, bo = {}) {
      const kept = times.get(slot);
      if (kept && (kept.exact || !bo.exact)) return kept.time;
      if (kept && bo.exact) throw new NoBlock(slot);
      const own = await ownBlock(slot, bo.signal);
      if ("time" in own) {
        times.put(slot, own.time, true);
        return own.time;
      }
      if (bo.exact) throw new NoBlock(slot);
      // no block of its own: the next block's time, listed by the node that showed the slot has none (it holds the slot,
      // so it lists from the slot itself), never one further on than a run of skipped slots
      const blocks = await read<number[] | null>(`the first block after slot ${slot}`, "getBlocksWithLimit", [Number(slot), 1, { commitment: "confirmed" }], bo.signal, own.none);
      const at = blocks?.length ? BigInt(blocks[0]!) : null;
      if (at === null) throw new IssuerNotRead(`no block after slot ${slot} is confirmed yet`);
      if (at <= slot || at - slot > NEXT_BLOCK_MAX) throw new IssuerNotRead(`${own.none} names slot ${at} as the first block after slot ${slot}, not within ${NEXT_BLOCK_MAX} slots after it: not taken as its next block`);
      const t = await timeOfBlock(at, bo.signal);
      times.put(slot, t, false);
      return t;
    },
    async ledger(mint, since, lo = {}) {
      // an exact ledger (the split rule's, where the issuer read's bracket cannot decide) is the mint walk's
      if (readsIssuer && !mintWalk.has(mint) && !lo.exact) {
        try {
          return await issuerLedger(mint, since, lo, true);
        } catch (err) {
          // where the issuer read cannot vouch (its reads began after the range, a change it could not follow, an
          // extension it cannot cover), the mint walk serves the reading, as it did before
          if (!(err instanceof IssuerUncovered)) throw err;
        }
      }
      return mintLedger(mint, since, lo);
    },
    async keepCurrent(ko = {}) {
      const walked: string[] = [];
      const behind: string[] = [];
      for (const mint of book.mints()) {
        const w = book.walks(mint);
        if (!w.main || !askedLately(w)) continue;
        try {
          const { slot: at, state } = await readMint(mint, "finalized", ko.signal);
          if (at === 0n) continue;
          // from the top of what was walked: only the signatures since (a stretch above it is walked down to it)
          await serial(mint, () => walkTo(mintSubject(mint, state.permanentDelegate), minOf(book.walks(mint).main?.hi ?? at, at), at, { b: askBudget(), via: rpc, ...(ko.signal ? { signal: ko.signal } : {}) }));
          walked.push(mint);
        } catch (err) {
          if (ko.signal?.aborted) throw err;
          behind.push(mint);
        }
      }
      return { walked, behind };
    },
  };
  return self;
}
