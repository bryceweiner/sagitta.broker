// V4 markets in TypeScript (docs/design/core.md §4.6, decisions V4-1…V4-20): the MarketKind number, the target second
// of a commit, the proof window's deadlines, what a commit sends (the proof fee, 0 when Frozen), the forfeit of a
// ticket whose own target was Lost, the loss-run freeze, the PoolManager keys a slot0 proof walks, and the calldata of
// a post. A V4 market reads proven slot0 values of past seconds, never a live venue.
//
// Bit-exact with the contracts where a number crosses: forfeitSlice is Market._forfeitOf (FixedPointMathLib.mulDivUp
// of FORFEIT_BPS), redeemForfeit is Market._slice and _redeemSlice for a current-epoch redeem, and the constants are
// the Market's, V4Reading's and V4PoolOracle's. contracts/test/vectors/v4.json (written by scripts/gen-v4-vectors.ts and
// checked against scripts/v4_reference.py) pins this file to them; contracts/test/unit/V4Vectors.t.sol replays it.
//
// The redeem forfeit follows the merged Market (V4-21): the slice is exactly ceil(2%) of the ticket's shares in every
// case. Under continuous participation a slice lowers its side's participation by its own units only, so V4-20's cap
// at MIN_LIVE_SUPPLY is gone, and a slice may take a side below the threshold (it then plays at reduced size).
//
// On Elysium a V4 market is a Montra coin's (docs/decisions.md, "Elysium memecoins"): V4MarketFactory version 2 finds the
// coin's canonical pool by Montra's rule (contracts/src/core/lib/Montra.sol), which montraLaunchRefusal and
// montraCanonical mirror on the hook's raw replies, so the box and the app can say why a coin does not list before
// anything is sent; contracts/test/vectors/v4.json ("montra") pins the mirror to Montra.sol through the factory. The
// proof fee is in wei of HYPE.
//
// Platform-free: viem and @sagitta/config only.

import { UNISWAP, type PoolKey } from "@sagitta/config";
import { ELYSIUM, ELYSIUM_TOKENS, MONTRA, MONTRA_GRADUATED, MONTRA_LAUNCH, MONTRA_STAGE } from "@sagitta/config/elysium";
import { encodeAbiParameters, encodeErrorResult, encodeFunctionData, getAddress, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import { v4MarketFactoryAbi, v4PoolOracleAbi, v4StateRootsAbi } from "./abi";
import { convertThrough, MAX_WAIT, type EpochPool } from "./market";
import { BPS, ethForRedeem, MathRevert, PANIC_ARITHMETIC } from "./math";

export type { PoolKey } from "@sagitta/config";

// ───────────────────────────── constants ─────────────────────────────

/** IMarket.MarketKind.V4 on the wire. */
export const V4_KIND = 2;
/** A second's reading can be posted until it is this old: posts revert TooLate from tau + PROOF_WINDOW on. */
export const PROOF_WINDOW = 120;
/**
 * How long after its second a target's proof can still be fetched from the free shallow RPCs (they serve eth_getProof
 * about 64-110 blocks back, ≈ 10 s); after it only a deep archive (Pinax) serves it. The keeper fetches before it.
 */
export const FETCH_REACH = 10;
/** Idle markets apply only a reading of now - 1 or now - 2 (V4Reading.IDLE_AGE). */
export const IDLE_AGE = 2;
/** The seed accepts a reading up to this old (V4Reading.SEED_AGE). */
export const SEED_AGE = 120;
/** A Lost more than GAP after the previous one starts a new loss run (Market.GAP). */
export const GAP = 21_600;
/** market.ts's MAX_WAIT in seconds as a number: a loss run that reaches it makes the Silent freeze due (Market). */
const MAX_WAIT_S = Number(MAX_WAIT);
/** A Lost ticket gives FORFEIT_BPS of its principal to burn, besides its proof fee (Market.FORFEIT_BPS). */
export const FORFEIT_BPS = 200n;
/**
 * Registry.proofFee's bounds and default (V4-9), in wei of HYPE (docs/params-elysium.md, "Memecoins"): the default
 * 2.4e14 is 1.05 × Elysium's 0.5 gwei floor × a solitary postWithRoot (445,452 gas), rounded up to a whole 1e13, and is
 * also the floor, since a lower fee would always subsidize the prover; the ceiling 1e16 covers a solitary post up to
 * about 21 gwei and fits the clone's uint64.
 */
export const PROOF_FEE_MIN = 240_000_000_000_000n;
export const PROOF_FEE_MAX = 10_000_000_000_000_000n;
export const PROOF_FEE_DEFAULT = 240_000_000_000_000n;
/** IMarket.Status.Frozen. */
const FROZEN = 2;

const UINT256_MAX = (1n << 256n) - 1n;
function uint256(name: string, v: bigint): bigint {
  if (v < 0n || v > UINT256_MAX) throw new RangeError(`${name} is not a uint256: ${v}`);
  return v;
}

// ───────────────────────────── targets and deadlines ─────────────────────────────

/** V4-1: a ticket committed at second `commitTime` fills at the reading of commitTime + 1, and nothing else. */
export function targetOf(commitTime: number): number {
  return commitTime + 1;
}

/** The commit second whose tickets a reading of `tau` is the target of. */
export function commitSecondOf(tau: number): number {
  return tau - 1;
}

/**
 * The retire barrier's target: the reading of retireTime + 1, or of the re-latch second + 1 once a lost freeze reading
 * moved it (Relatched: the lost barrier + PROOF_WINDOW, B2). `relatch` is Relatched.time, or 0 before any.
 */
export function retireTargetOf(retireTime: number, relatch = 0): number {
  return (relatch > 0 ? relatch : retireTime) + 1;
}

/**
 * The re-latch seconds a sole withholder can step the retire barrier through (R-13): R + 1 + 120·k for k = 0..n-1,
 * where R is retireTime. The keeper posts every one of them.
 */
export function relatchTargets(retireTime: number, n: number): number[] {
  return Array.from({ length: Math.max(0, n) }, (_, k) => retireTime + 1 + PROOF_WINDOW * k);
}

export type ProofDeadlines = {
  /** The target second. */
  readonly tau: number;
  /** Fetch the proof before this second: past it only a deep archive serves eth_getProof for the block. */
  readonly fetchBy: number;
  /** Posts revert TooLate from this second on (tau + PROOF_WINDOW): the last landing second is postBy - 1. */
  readonly postBy: number;
};

export function proofDeadlines(tau: number): ProofDeadlines {
  return { tau, fetchBy: tau + FETCH_REACH, postBy: tau + PROOF_WINDOW };
}

export type ReadingStatus = "pending" | "ready" | "lost";

/**
 * V4PoolOracle.readingAt's status: ready once stored; lost once its window closed while a later second is stored; else
 * pending. `newestTau` is the oracle's newest stored second (0 before any).
 */
export function readingStatus(o: { readonly stored: boolean; readonly tau: number; readonly now: number; readonly newestTau: number }): ReadingStatus {
  if (o.stored) return "ready";
  return o.now >= o.tau + PROOF_WINDOW && o.newestTau > o.tau ? "lost" : "pending";
}

// ───────────────────────────── what a commit sends ─────────────────────────────

/** Market._fee: the proof fee a commit pays now, proofFee on a V4 market that is not Frozen, else 0. */
export function proofFeeOf(kind: number, status: number, proofFee: bigint): bigint {
  return kind === V4_KIND && status !== FROZEN ? proofFee : 0n;
}

/**
 * commitMint's msg.value for a gross of `gross`: the gross plus the proof fee, which is 0 when Frozen (a mint never
 * commits into a Frozen market: it reverts WrongStatus; the rule is kept for symmetry with redeemValue).
 */
export function commitValue(gross: bigint, fee: bigint, frozen: boolean): bigint {
  uint256("gross", gross);
  uint256("fee", fee);
  return frozen ? gross : gross + fee;
}

/** commitRedeem's and commitRedeemEpoch's msg.value: exactly the proof fee, 0 when Frozen (BadProofFee otherwise). */
export function redeemValue(fee: bigint, frozen: boolean): bigint {
  uint256("fee", fee);
  return frozen ? 0n : fee;
}

// ───────────────────────────── the forfeit ─────────────────────────────

/**
 * Market._forfeitOf: FORFEIT_BPS of `x`, rounded up (C3a B3: never toward the dropper), at most x. A mint's slice is in
 * wei of its gross; a redeem's in its shares. Throws MathRevert("MulDivFailed()") where x · FORFEIT_BPS overflows, as Solady's mulDivUp reverts.
 */
export function forfeitSlice(x: bigint): bigint {
  uint256("x", x);
  const p = x * FORFEIT_BPS;
  if (p > UINT256_MAX) throw new MathRevert("MulDivFailed()");
  return (p + BPS - 1n) / BPS;
}

/**
 * What a Lost (or ForcedLost) ticket of principal `principal` gives to burn with its proof fee `fee`: ceil(2%) of the
 * principal plus the fee. For a mint this is Forfeited.ethToBurn and the refund is principal - forfeitSlice(principal).
 * For a redeem the 2% is in shares and its ETH is their value at the current NAV: use redeemForfeit.
 */
export function forfeitOf(principal: bigint, fee: bigint): bigint {
  uint256("fee", fee);
  const s = forfeitSlice(principal);
  if (s + fee > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
  return s + fee;
}

/** A Lost mint's refund: its gross less the forfeit slice (the fee was on top and goes to burn too). */
export function lostMintRefund(gross: bigint): bigint {
  return gross - forfeitSlice(gross);
}

export type RedeemForfeitInput = {
  /** The ticket's shares, in its own epoch's units. */
  readonly shares: bigint;
  /** The side's supply and pot before the settlement. */
  readonly supply: bigint;
  readonly pot: bigint;
  /** The ticket paid the proof fee (0 for a Frozen commit). */
  readonly fee: bigint;
  readonly virtualShares: bigint;
  readonly virtualAssets: bigint;
  readonly dust: bigint;
  /**
   * An older epoch's ticket: the conversion pools of its epoch and of each closed epoch after it, up to the side's
   * current one (IMarket.epochInfo's rest and claim). The slice carries through them into current units (Market._carry)
   * before it is redeemed. Omitted or empty: a current-epoch ticket.
   */
  readonly pools?: readonly EpochPool[];
  /** Or the slice already carried into current units (the market's previewConvert of forfeitSlice(shares)); wins over pools. */
  readonly units?: bigint;
};

export type RedeemForfeit = {
  /** Forfeited.sharesForfeited: ceil(2%) of the shares, at least one share and never more than the ticket's. */
  readonly sharesForfeited: bigint;
  /** Those shares in the side's current units (the same for a current-epoch ticket): what leaves the supply. */
  readonly units: bigint;
  /** The slice's ETH: floor(units · (pot + A) / (supply + V)), capped so the pot keeps DUST. */
  readonly eth: bigint;
  /** A dead side emptied by the slice: its pot above DUST swept to burn (DeadPotSwept). */
  readonly swept: bigint;
  /** Forfeited.ethToBurn: eth + fee. */
  readonly ethToBurn: bigint;
  /** Refunded.amount: the shares returned to refundTo. */
  readonly sharesBack: bigint;
  /** The side after the settlement. */
  readonly supplyAfter: bigint;
  readonly potAfter: bigint;
};

/**
 * Market._slice and _redeemSlice for a Lost or ForcedLost redeem (V4-21: the full slice, uncapped). A current-epoch
 * ticket's slice is redeemed as it is; an older epoch's (with `pools`) carries through its pools into current units
 * first (Market._carry, the SDK's convertThrough), and those units are redeemed at the current NAV.
 */
export function redeemForfeit(i: RedeemForfeitInput): RedeemForfeit {
  for (const [k, v] of Object.entries(i)) if (k !== "pools" && v !== undefined) uint256(k, v as bigint);
  const carried = i.units !== undefined || (i.pools?.length ?? 0) > 0;
  if (!carried && i.shares > i.supply) throw new MathRevert(PANIC_ARITHMETIC);
  const fs = forfeitSlice(i.shares);
  const units = i.units ?? (carried ? convertThrough(fs, i.pools!).shares : fs);
  if (units > i.supply) throw new MathRevert(PANIC_ARITHMETIC);
  if (i.pot < i.dust) throw new MathRevert(PANIC_ARITHMETIC);
  let eth = ethForRedeem(units, i.pot, i.supply, i.virtualShares, i.virtualAssets);
  if (eth > i.pot - i.dust) eth = i.pot - i.dust;
  const after = i.supply - units;
  const swept = after === 0n && i.pot - eth > i.dust ? i.pot - eth - i.dust : 0n;
  return { sharesForfeited: fs, units, eth, swept, ethToBurn: eth + i.fee, sharesBack: i.shares - fs, supplyAfter: after, potAfter: i.pot - eth - swept };
}

// ───────────────────────────── loss runs ─────────────────────────────

export type LossRunState = {
  readonly kind: number;
  readonly status: number;
  /** state().lastLossAt: block.timestamp of the latest Lost (0 before any). */
  readonly lastLossAt: number;
  /** state().cursor on V4: the current run's start (the block time of the Lost that opened it, C9). */
  readonly runStart: number;
};

/** Market._dueAt: the moment the run's Silent freeze fell due (lastLossAt once ≥ runStart + MAX_WAIT), else 0. */
export function freezeDueAt(s: Pick<LossRunState, "lastLossAt" | "runStart">): number {
  return s.lastLossAt !== 0 && s.lastLossAt >= s.runStart + MAX_WAIT_S ? s.lastLossAt : 0;
}

/** Market.freezeDue(): a loss-run freeze is due and the market is not Frozen yet. */
export function freezeDueOf(s: LossRunState): boolean {
  return s.status !== FROZEN && freezeDueAt(s) !== 0;
}

/** Market._runOpen: a loss run is open (no idle reading applies) while now ≤ lastLossAt + GAP, and for good once due. */
export function lossRunOpen(s: Pick<LossRunState, "lastLossAt" | "runStart">, now: number): boolean {
  return s.lastLossAt !== 0 && (now <= s.lastLossAt + GAP || freezeDueAt(s) !== 0);
}

/**
 * Market._lossRun's update on a Lost barrier at block time `now`, while no freeze is due: a Lost more than GAP after the
 * previous one starts a new run now (C9: at the loss's block time, not the barrier's). Returns the new run state.
 */
export function afterLoss(s: Pick<LossRunState, "lastLossAt" | "runStart">, now: number): { lastLossAt: number; runStart: number } {
  if (freezeDueAt(s) !== 0) return { lastLossAt: s.lastLossAt, runStart: s.runStart };
  const runStart = s.lastLossAt === 0 || now > s.lastLossAt + GAP ? now : s.runStart;
  return { lastLossAt: now, runStart };
}

/**
 * Market._advance (C9, V4-24): a barrier at `barrierTime` (a ticket's commit time, or the retire barrier's time) that
 * has waited MAX_WAIT by block time `now` freezes the market Silent, whether its target is Pending or Lost: no forfeit,
 * no loss recorded. A ticket that has waited that long never forfeits: a barrier before it has waited longer still.
 */
export function waitedOut(barrierTime: number, now: number): boolean {
  return now >= barrierTime + MAX_WAIT_S;
}

// ───────────────────────────── PoolManager keys ─────────────────────────────

const MASK_160 = (1n << 160n) - 1n;
const MASK_24 = (1n << 24n) - 1n;

/** PoolId = keccak256(abi.encode(PoolKey)), as PoolIdLibrary.toId hashes the 5-word struct. */
export function poolId(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

/** The pool's Pool.State base slot in the PoolManager: keccak256(abi.encode(poolId, POOLS_SLOT)). slot0 lives here. */
export function poolStateSlot(id: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, UNISWAP.v4.poolsSlot]));
}

export function slotPlus(slot: Hex, offset: bigint): Hex {
  return toHex((BigInt(slot) + offset) % (1n << 256n), { size: 32 });
}

/** The PoolManager storage slots of a pool's slot0 and liquidity. */
export function v4Slots(id: Hex): { slot0: Hex; liquidity: Hex } {
  const base = poolStateSlot(id);
  return { slot0: slotPlus(base, UNISWAP.v4.stateOffsets.slot0), liquidity: slotPlus(base, UNISWAP.v4.stateOffsets.liquidity) };
}

function int24(raw: bigint): number {
  const v = Number(raw & MASK_24);
  return v >= 0x800000 ? v - 0x1000000 : v;
}

export type V4Slot0 = { sqrtPriceX96: bigint; tick: number; protocolFee: number; lpFee: number };

/** v4 Slot0: sqrtPriceX96 bits 0-159, tick 160-183, protocolFee 184-207, lpFee 208-231. */
export function decodeV4Slot0(word: bigint): V4Slot0 {
  return {
    sqrtPriceX96: word & MASK_160,
    tick: int24(word >> 160n),
    protocolFee: Number((word >> 184n) & MASK_24),
    lpFee: Number((word >> 208n) & MASK_24),
  };
}

/** A pool's price of currency0 in currency1 at `tick`, scaled by the decimals (decimals0 - decimals1). */
export function priceAtTick(tick: number, decimals0: number, decimals1: number): number {
  return 1.0001 ** tick * 10 ** (decimals0 - decimals1);
}

// ───────────────────────────── posts ─────────────────────────────

/** V4StateRoots.RootProof as viem encodes it. */
export type RootProof = { readonly tau: number; readonly headerB: Hex; readonly headerNext: Hex; readonly accountProof: readonly Hex[] };

/** What a post needs: the root proof and the pool's slot0 proof (proof.ts's V4Proof has both). */
export type PostProof = RootProof & { readonly slot0Proof: readonly Hex[] };

export function rootProofOf(p: RootProof): RootProof {
  return { tau: p.tau, headerB: p.headerB, headerNext: p.headerNext, accountProof: p.accountProof };
}

/** V4PoolOracle.postWithRoot calldata: the root and the reading in one call, one poster for both (0: msg.sender). */
export function encodePostWithRoot(p: PostProof, beneficiary: Address): Hex {
  return encodeFunctionData({ abi: v4PoolOracleAbi, functionName: "postWithRoot", args: [{ ...rootProofOf(p), accountProof: [...p.accountProof] }, [...p.slot0Proof], beneficiary] });
}

/** V4PoolOracle.post calldata, for a second whose root another post already stored. */
export function encodePost(tau: number, slot0Proof: readonly Hex[], beneficiary: Address): Hex {
  return encodeFunctionData({ abi: v4PoolOracleAbi, functionName: "post", args: [tau, [...slot0Proof], beneficiary] });
}

/** V4StateRoots.postRoot calldata: the root alone (several pools' posts of one second then share it). */
export function encodePostRoot(p: RootProof): Hex {
  return encodeFunctionData({ abi: v4StateRootsAbi, functionName: "postRoot", args: [{ ...rootProofOf(p), accountProof: [...p.accountProof] }] });
}

/**
 * The unsigned post of a target's reading to `oracle`: postWithRoot, or post alone when the root is stored already.
 * Value 0 (a post pays nothing; it earns the proof fees of the tickets it matures). Anyone may send it.
 */
export function postTx(oracle: Address, p: PostProof, beneficiary: Address, o: { rootStored?: boolean } = {}): { to: Address; data: Hex; value: bigint } {
  return { to: oracle, data: o.rootStored ? encodePost(p.tau, p.slot0Proof, beneficiary) : encodePostWithRoot(p, beneficiary), value: 0n };
}

// ───────────────────────────── Montra's canonical rule (Montra.sol, V4MarketFactory._canonical) ─────────────────────────────

/** The hook's poolKey and poolConfig reply sizes: five words, and the 23-word struct (Montra.KEY_BYTES, CONFIG_BYTES). */
export const MONTRA_KEY_BYTES = 160;
export const MONTRA_CONFIG_BYTES = 736;
/** quoteOf's reply: one word. */
const QUOTE_BYTES = 32;

/** Montra.launchKey: a coin's launch pool, (native HYPE, the coin, the dynamic-fee flag, tick spacing 200, Montra's hook). */
export function montraLaunchKey(coin: Address): PoolKey {
  return { currency0: ELYSIUM_TOKENS.hype, currency1: getAddress(coin), fee: MONTRA_LAUNCH.dynamicFee, tickSpacing: MONTRA_LAUNCH.tickSpacing, hooks: MONTRA.hook };
}

/** The words Montra.sol reads of poolConfig(poolId): the pool exists with the quote as currency0, its stage, its window's end. */
export interface MontraConfig {
  /** Word 3 (exists) and word 4 (quoteIsCurrency0) both set. */
  readonly exists: boolean;
  /** Word 11: LaunchHook.Stage (config's MONTRA_STAGE); graduated from MONTRA_GRADUATED (2) on. */
  readonly stage: number;
  /** Word 8: the early-buy surcharge's end, unix seconds (0 for none). */
  readonly earlyBuyFeeUntil: number;
}

const word = (b: Uint8Array, i: number): bigint => BigInt(toHex(b.subarray(32 * i, 32 * (i + 1))));

/**
 * Montra._config on a raw poolConfig reply: exactly 736 bytes, words 3 and 4 each 0 or 1, word 8 within 40 bits and word
 * 11 within 8, else null (the factory's MontraProbeFailed).
 */
export function montraConfigOf(reply: Hex): MontraConfig | null {
  const b = hexToBytes(reply);
  if (b.length !== MONTRA_CONFIG_BYTES) return null;
  const [e, q0, until, stage] = [word(b, 3), word(b, 4), word(b, 8), word(b, 11)];
  if (e > 1n || q0 > 1n || until >> 40n !== 0n || stage >> 8n !== 0n) return null;
  return { exists: e === 1n && q0 === 1n, stage: Number(stage), earlyBuyFeeUntil: Number(until) };
}

/** Why the factory refuses a coin's route, as its revert names it: the error and its arguments. */
export type MontraRefusal =
  | { readonly error: "NoPool" }
  | { readonly error: "HookNotRegistered"; readonly poolId: Hex }
  | { readonly error: "QuoteNotListable"; readonly quote: Address }
  | { readonly error: "NotGraduated"; readonly coin: Address; readonly stage: number }
  | { readonly error: "EarlyBuyWindow"; readonly until: number }
  | { readonly error: "MontraProbeFailed"; readonly target: Address }
  | { readonly error: "BadPin"; readonly pin: Address }
  | { readonly error: "NotCanonical"; readonly pool: Address };

/** The hook's raw replies to the factory's three reads, each as eth_call returned it, or null when the call reverted. */
export interface MontraReplies {
  readonly poolKey: Hex | null;
  readonly quoteOf: Hex | null;
  readonly poolConfig: Hex | null;
}

/** Where the reads were made: whether Montra's hook has code there, and the chain (Montra.sol's off-99901 rule). */
export interface MontraChain {
  readonly hookHasCode: boolean;
  readonly chainId: number;
}

const ON_ELYSIUM: MontraChain = { hookHasCode: true, chainId: ELYSIUM.id };
const probeFailed: MontraRefusal = { error: "MontraProbeFailed", target: MONTRA.hook };
/** A read that fails: reverted, or a reply of another size (LibCall.tryStaticCall's exact-size check). */
const sized = (reply: Hex | null, size: number): Uint8Array | null => {
  if (reply === null) return null;
  const b = hexToBytes(reply);
  return b.length === size ? b : null;
};

/**
 * Montra.launch, in its order, on the hook's replies at block time `now`: why the factory refuses `coin`'s Montra launch,
 * or null when it is the coin's canonical pool. Off chain 99901 a hook with no code is no launch (NoPool); on 99901 every
 * read must answer with its exact size and clean words (MontraProbeFailed). The hook must know the launch key exactly
 * (its poolKey(id) hashes to the id, else HookNotRegistered), quote it in native HYPE (quoteOf 0, else QuoteNotListable),
 * have the pool with the quote as currency0 (else HookNotRegistered), at stage 2 or above (else NotGraduated, with the
 * stage), its early-buy window over (else EarlyBuyWindow, with its end).
 */
export function montraLaunchRefusal(coin: Address, replies: MontraReplies, now: number, chain: MontraChain = ON_ELYSIUM): MontraRefusal | null {
  if (!chain.hookHasCode && chain.chainId !== ELYSIUM.id) return { error: "NoPool" };
  const id = poolId(montraLaunchKey(coin));
  const key = sized(replies.poolKey, MONTRA_KEY_BYTES);
  if (!key) return probeFailed;
  if (keccak256(key) !== id) return { error: "HookNotRegistered", poolId: id };
  const q = sized(replies.quoteOf, QUOTE_BYTES);
  if (!q) return probeFailed;
  const quote = word(q, 0);
  if (quote >> 160n !== 0n) return probeFailed;
  if (quote !== 0n) return { error: "QuoteNotListable", quote: getAddress(toHex(quote, { size: 20 })) };
  const config = replies.poolConfig === null ? null : montraConfigOf(replies.poolConfig);
  if (!config) return probeFailed;
  if (!config.exists) return { error: "HookNotRegistered", poolId: id };
  if (config.stage < MONTRA_GRADUATED) return { error: "NotGraduated", coin: getAddress(coin), stage: config.stage };
  if (config.earlyBuyFeeUntil > now) return { error: "EarlyBuyWindow", until: config.earlyBuyFeeUntil };
  return null;
}

/**
 * One of a coin's routes on the Registry (pinnedPool, coinPool) with what the factory's V4StateRoots says of it. The
 * Registry answers address(0) for none, which _canonical skips, and so does montraCanonical (as it does a null route).
 */
export interface V4Route {
  readonly oracle: Address;
  /** V4StateRoots.isPoolOracle(oracle): one of the factory's pool oracles. */
  readonly isOracle: boolean;
  /** The oracle's key() when it is one. */
  readonly key: PoolKey | null;
}

/**
 * V4MarketFactory._canonical on Elysium (version 2): the coin's pin, else its binding, else its Montra launch (a route
 * of address(0) is none, as the Registry reports none), with the key and whether a pin or a binding designated it, or
 * the refusal. A pin must be one of the factory's oracles on (native HYPE, the coin) with no hook or exactly the coin's
 * Montra launch key (else BadPin), and a Montra-hooked pin's early-buy window must be over (its poolConfig as the
 * launch reads it: MontraProbeFailed, EarlyBuyWindow); it skips the launch's other checks. A binding must be one of the
 * factory's oracles (else NotCanonical). `replies` are the hook's for the launch key (a Montra-hooked pin's key is that
 * key).
 */
export function montraCanonical(
  coin: Address,
  route: { readonly pin: V4Route | null; readonly binding: V4Route | null },
  replies: MontraReplies,
  now: number,
  chain: MontraChain = ON_ELYSIUM,
): { readonly key: PoolKey; readonly designated: boolean } | { readonly refused: MontraRefusal } {
  const zero = ELYSIUM_TOKENS.hype;
  // the Registry's address(0) is no route: _canonical reads past it
  const set = (r: V4Route | null): V4Route | null => (r && BigInt(r.oracle) !== 0n ? r : null);
  const pin = set(route.pin);
  const binding = set(route.binding);
  if (pin) {
    const p = pin;
    if (!p.isOracle || !p.key) return { refused: { error: "BadPin", pin: getAddress(p.oracle) } };
    if (BigInt(p.key.currency0) !== BigInt(zero) || BigInt(p.key.currency1) !== BigInt(coin)) return { refused: { error: "BadPin", pin: getAddress(p.oracle) } };
    if (BigInt(p.key.hooks) !== 0n) {
      if (poolId(p.key) !== poolId(montraLaunchKey(coin))) return { refused: { error: "BadPin", pin: getAddress(p.oracle) } };
      if (chain.hookHasCode || chain.chainId === ELYSIUM.id) {
        const config = replies.poolConfig === null ? null : montraConfigOf(replies.poolConfig);
        if (!config) return { refused: probeFailed };
        if (config.earlyBuyFeeUntil > now) return { refused: { error: "EarlyBuyWindow", until: config.earlyBuyFeeUntil } };
      }
    }
    return { key: p.key, designated: true };
  }
  if (binding) {
    if (!binding.isOracle || !binding.key) return { refused: { error: "NotCanonical", pool: getAddress(binding.oracle) } };
    return { key: binding.key, designated: true };
  }
  const why = montraLaunchRefusal(coin, replies, now, chain);
  return why ? { refused: why } : { key: montraLaunchKey(coin), designated: false };
}

/** A refusal as the factory's revert data (its error's selector and arguments), to compare with an eth_call's revert. */
export function encodeMontraRefusal(r: MontraRefusal): Hex {
  switch (r.error) {
    case "NoPool":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "NoPool" });
    case "HookNotRegistered":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "HookNotRegistered", args: [r.poolId] });
    case "QuoteNotListable":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "QuoteNotListable", args: [r.quote] });
    case "NotGraduated":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "NotGraduated", args: [r.coin, BigInt(r.stage)] });
    case "EarlyBuyWindow":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "EarlyBuyWindow", args: [BigInt(r.until)] });
    case "MontraProbeFailed":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "MontraProbeFailed", args: [r.target] });
    case "BadPin":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "BadPin", args: [r.pin] });
    case "NotCanonical":
      return encodeErrorResult({ abi: v4MarketFactoryAbi, errorName: "NotCanonical", args: [r.pool] });
  }
}

/** A stage's name (LaunchHook.Stage), found at call time so nothing runs at load. */
const stageName = (stage: number): string => Object.entries(MONTRA_STAGE).find(([, v]) => v === stage)?.[0] ?? "unknown";

/** A refusal in plain words, for logs and the operator's tools (the site's own words are @sagitta/copy's error map). */
export function montraRefusalText(r: MontraRefusal): string {
  switch (r.error) {
    case "NoPool":
      return "Montra's hook has no code on this chain, so the coin has no launch pool";
    case "HookNotRegistered":
      return `Montra's hook does not know the coin's launch pool ${r.poolId} against native HYPE`;
    case "QuoteNotListable":
      return `the coin's Montra pool is quoted in ${r.quote}, not native HYPE`;
    case "NotGraduated":
      return `the coin's Montra pool is at stage ${r.stage} (${stageName(r.stage)}); a coin lists from stage ${MONTRA_GRADUATED} (${stageName(MONTRA_GRADUATED)}) on`;
    case "EarlyBuyWindow":
      return `the coin's early-buy window runs until ${r.until} (unix seconds); it lists after that`;
    case "MontraProbeFailed":
      return `a read of Montra's hook ${r.target} failed or answered out of shape`;
    case "BadPin":
      return `the coin's pin ${r.pin} is not one of the factory's oracles on (native HYPE, the coin) with no hook or the coin's Montra pool`;
    case "NotCanonical":
      return `the coin's bound pool ${r.pool} is not one of the factory's oracles`;
  }
}
