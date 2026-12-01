// The transaction builders: unsigned EVM transactions for every user, keeper and listing call of the core contracts.
// The meme burn is the BurnVault's timelocked burner's (P4.4).
//
// Each builder returns { to, data, value, chainId } and a summary, and signs nothing. Every address that would be paid
// is named explicitly (a recipient, refundTo, claim `to` or beneficiary; the Market reads a zero refundTo as the
// sender, the builders never send one) and goes through the payee guard's offline half (payee.ts) before anything is
// encoded. The chain half is `verifyTx`, and it is required: it reads the payees back out of the calldata, checks
// them on chain and returns a VerifiedTx, and only a VerifiedTx leaves through `wireTx` (the API's TxRequest). The
// chain id comes from the deployment the caller passes in, never from this package. Platform-free: viem only.

import { type Address, type Hex, type PublicClient, decodeFunctionData, encodeAbiParameters, encodeFunctionData, hexToBigInt, keccak256 } from "viem";
import { marketAbi, marketFactoryAbi, registryAbi, sideTokenAbi, v4MarketFactoryAbi, v4PoolOracleAbi } from "./abi";
import { type ReadClient, type ReadOptions, type SagittaDeployment, ZERO_ADDRESS, isAddressLike, lower, read, readAll, readAllSettled } from "./context";
import { decodeSagittaError } from "./errors";
import { eth, short } from "./format";
import { isFeedId } from "./listing";
import { MAX_TICKETS } from "./market";
import { SIDE_WORDS, type Side } from "./names";
import { type KnownMarket, type Payee, type PayeeGuard, payeeGuard, sideTokenAddress, verifyPayees } from "./payee";
import { encodePost, encodePostWithRoot, rootProofOf, type PostProof } from "./v4";

export type TxAction =
  | "commitMint"
  | "commitRedeem"
  | "commitRedeemEpoch"
  | "convert"
  | "claim"
  | "claimFor"
  | "donate"
  | "reclaim"
  | "execute"
  | "poke"
  | "retire"
  | "collectFees"
  | "createPoolMarket"
  | "createFeedMarket"
  | "createV4Market"
  | "postProof";

export interface TxSummary {
  readonly action: TxAction;
  /** One line for a confirm dialog or a CLI. */
  readonly text: string;
  /** The market the call acts on (absent for a listing). */
  readonly market?: Address;
  readonly side?: Side;
  /** Wei (mint, donate) or shares (redeem, convert). */
  readonly amount?: bigint;
  /** The epoch of the shares a redeem or convert takes. */
  readonly epoch?: number;
  /** Every address the call names as a payee, as the guard checked it. */
  readonly payees: readonly Payee[];
}

/** An unsigned transaction: hand it to a wallet, or to viem's sendTransaction with an account. */
export interface UnsignedTx {
  readonly to: Address;
  readonly data: Hex;
  readonly value: bigint;
  readonly chainId: number;
  readonly summary: TxSummary;
}

export interface TxContext {
  readonly deployment: SagittaDeployment;
  readonly guard: PayeeGuard;
}

/** The builders' context: the deployment (its chain id and core addresses) and the payee guard over it. */
export function txContext(deployment: SagittaDeployment, o: { readonly markets?: readonly KnownMarket[]; readonly lookahead?: number } = {}): TxContext {
  return { deployment, guard: payeeGuard(deployment, o) };
}

function side(s: Side): Side {
  if (s !== 0 && s !== 1) throw new RangeError(`side is 0 (UP) or 1 (DOWN): ${String(s)}`);
  return s;
}

function positive(name: string, v: bigint): bigint {
  if (typeof v !== "bigint" || v <= 0n) throw new RangeError(`${name} must be a positive bigint: ${String(v)}`);
  return v;
}

function epochOf(e: number): number {
  if (!Number.isInteger(e) || e < 0 || e > 0xffff_ffff) throw new RangeError(`epoch is a uint32: ${e}`);
  return e;
}

/** A proof fee: absent is 0 (Pool and Feed markets, and any market while Frozen). */
function fee(name: string, v: bigint | undefined): bigint {
  if (v === undefined) return 0n;
  if (typeof v !== "bigint" || v < 0n) throw new RangeError(`${name} is a bigint of at least 0: ${String(v)}`);
  return v;
}

function addr(name: string, a: Address): Address {
  if (!isAddressLike(a)) throw new TypeError(`${name} is not a 20-byte address: ${String(a)}`);
  return a;
}

function guarded(ctx: TxContext, market: Address | undefined, payees: readonly Payee[]): readonly Payee[] {
  for (const p of payees) ctx.guard.check({ role: p.role, address: addr(p.role, p.address) }, market);
  return payees;
}

function tx(ctx: TxContext, to: Address, data: Hex, value: bigint, summary: TxSummary): UnsignedTx {
  return { to, data, value, chainId: ctx.deployment.chainId, summary };
}

const where = (m: Address) => `market ${short(m)}`;

// ── users ──

/**
 * commitMint: `value` wei into `side`. The shares go to `recipient`, a whole refund to `refundTo`. `referrer` binds
 * only on the recipient's first mint and only when the sender is the recipient (zero: none).
 */
export function commitMint(
  ctx: TxContext,
  a: { readonly market: Address; readonly side: Side; readonly value: bigint; readonly recipient: Address; readonly refundTo: Address; readonly referrer?: Address },
): UnsignedTx {
  const market = addr("market", a.market);
  const s = side(a.side);
  const value = positive("value", a.value);
  const referrer = a.referrer ?? ZERO_ADDRESS;
  const payees: Payee[] = [
    { role: "recipient", address: a.recipient },
    { role: "refundTo", address: a.refundTo },
  ];
  if (lower(addr("referrer", referrer)) !== ZERO_ADDRESS) payees.push({ role: "referrer", address: referrer });
  guarded(ctx, market, payees);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "commitMint", args: [s, a.recipient, referrer, a.refundTo] });
  return tx(ctx, market, data, value, {
    action: "commitMint",
    text: `Mint ${eth(value)} HYPE of ${SIDE_WORDS[s]} on ${where(market)}: shares to ${short(a.recipient)}, a refund to ${short(a.refundTo)}`,
    market,
    side: s,
    amount: value,
    payees,
  });
}

/** commitRedeem: `shares` of the side's current epoch. The HYPE goes to `recipient`, returned shares to `refundTo`. */
export function commitRedeem(
  ctx: TxContext,
  a: { readonly market: Address; readonly side: Side; readonly shares: bigint; readonly recipient: Address; readonly refundTo: Address; readonly proofFee?: bigint },
): UnsignedTx {
  const market = addr("market", a.market);
  const s = side(a.side);
  const shares = positive("shares", a.shares);
  const payees = guarded(ctx, market, [
    { role: "recipient", address: a.recipient },
    { role: "refundTo", address: a.refundTo },
  ]);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "commitRedeem", args: [s, shares, a.recipient, a.refundTo] });
  // V4 (C3): a redeem sends exactly the proof fee (v4.ts redeemValue: 0 when Frozen), else BadProofFee
  return tx(ctx, market, data, fee("proofFee", a.proofFee), {
    action: "commitRedeem",
    text: `Redeem ${eth(shares)} ${SIDE_WORDS[s]} shares on ${where(market)}: HYPE to ${short(a.recipient)}, returned shares to ${short(a.refundTo)}`,
    market,
    side: s,
    amount: shares,
    payees,
  });
}

/**
 * commitRedeemEpoch: `shares` tokens of epoch `epoch` (any epoch up to the current one); the execution converts them.
 * It pays what convert-then-redeem pays.
 */
export function commitRedeemEpoch(
  ctx: TxContext,
  a: { readonly market: Address; readonly side: Side; readonly epoch: number; readonly shares: bigint; readonly recipient: Address; readonly refundTo: Address; readonly proofFee?: bigint },
): UnsignedTx {
  const market = addr("market", a.market);
  const s = side(a.side);
  const e = epochOf(a.epoch);
  const shares = positive("shares", a.shares);
  const payees = guarded(ctx, market, [
    { role: "recipient", address: a.recipient },
    { role: "refundTo", address: a.refundTo },
  ]);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "commitRedeemEpoch", args: [s, BigInt(e), shares, a.recipient, a.refundTo] });
  return tx(ctx, market, data, fee("proofFee", a.proofFee), {
    action: "commitRedeemEpoch",
    text: `Redeem ${eth(shares)} epoch-${e} ${SIDE_WORDS[s]} shares on ${where(market)}: HYPE to ${short(a.recipient)}, returned shares to ${short(a.refundTo)}`,
    market,
    side: s,
    amount: shares,
    epoch: e,
    payees,
  });
}

/**
 * convert: `amount` of the sender's closed-epoch `epoch` tokens into the current epoch's. The new tokens go to the
 * sender (convert takes no receiver), so it names no payee.
 */
export function convert(ctx: TxContext, a: { readonly market: Address; readonly side: Side; readonly epoch: number; readonly amount: bigint }): UnsignedTx {
  const market = addr("market", a.market);
  const s = side(a.side);
  const e = epochOf(a.epoch);
  const amount = positive("amount", a.amount);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "convert", args: [s, BigInt(e), amount] });
  return tx(ctx, market, data, 0n, {
    action: "convert",
    text: `Convert ${eth(amount)} epoch-${e} ${SIDE_WORDS[s]} tokens on ${where(market)} into the current epoch's, for the sender`,
    market,
    side: s,
    amount,
    epoch: e,
    payees: [],
  });
}

/** claim: everything the sender is owed on the market, sent to `to`. */
export function claim(ctx: TxContext, a: { readonly market: Address; readonly to: Address }): UnsignedTx {
  const market = addr("market", a.market);
  const payees = guarded(ctx, market, [{ role: "to", address: a.to }]);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "claim", args: [a.to] });
  return tx(ctx, market, data, 0n, { action: "claim", text: `Claim what ${where(market)} owes you, to ${short(a.to)}`, market, payees });
}

/**
 * claimFor: anyone pushes `account`'s owed HYPE to `account` itself (it never redirects). The account is the payee, so
 * it is guarded like any other.
 */
export function claimFor(ctx: TxContext, a: { readonly market: Address; readonly account: Address }): UnsignedTx {
  const market = addr("market", a.market);
  const payees = guarded(ctx, market, [{ role: "recipient", address: a.account }]);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "claimFor", args: [a.account] });
  return tx(ctx, market, data, 0n, { action: "claimFor", text: `Send ${short(a.account)} what ${where(market)} owes it`, market, payees });
}

/** donate: a tip of `value` wei into a live side's pot (Active, gate open). It pays no one. */
export function donate(ctx: TxContext, a: { readonly market: Address; readonly side: Side; readonly value: bigint }): UnsignedTx {
  const market = addr("market", a.market);
  const s = side(a.side);
  const value = positive("value", a.value);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "donate", args: [s] });
  return tx(ctx, market, data, value, { action: "donate", text: `Donate ${eth(value)} HYPE to the ${SIDE_WORDS[s]} pot of ${where(market)}`, market, side: s, amount: value, payees: [] });
}

/** reclaim: a quarantined redeem's shares go back to the refundTo its ticket named (stuckReturn). Anyone may send it. */
export function reclaim(ctx: TxContext, a: { readonly market: Address; readonly id: bigint }): UnsignedTx {
  const market = addr("market", a.market);
  if (typeof a.id !== "bigint" || a.id < 0n) throw new RangeError(`id is a ticket id: ${String(a.id)}`);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "reclaim", args: [a.id] });
  return tx(ctx, market, data, 0n, { action: "reclaim", text: `Return ticket ${a.id}'s quarantined shares on ${where(market)} to its refundTo`, market, payees: [] });
}

// ── keepers ──

/** execute: settle up to `maxTickets` due tickets (the Market caps it at 64) and apply readings; the bounty to `beneficiary`. */
export function execute(ctx: TxContext, a: { readonly market: Address; readonly beneficiary: Address; readonly maxTickets?: bigint }): UnsignedTx {
  const market = addr("market", a.market);
  const max = positive("maxTickets", a.maxTickets ?? MAX_TICKETS);
  const payees = guarded(ctx, market, [{ role: "beneficiary", address: a.beneficiary }]);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "execute", args: [max, a.beneficiary] });
  return tx(ctx, market, data, 0n, { action: "execute", text: `Execute up to ${max} tickets on ${where(market)}, the bounty to ${short(a.beneficiary)}`, market, payees });
}

/** poke: execute(16, sender). The bounty goes to the sender, or is forfeited when the sender is a refused account. */
export function poke(ctx: TxContext, a: { readonly market: Address }): UnsignedTx {
  const market = addr("market", a.market);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "poke" });
  return tx(ctx, market, data, 0n, { action: "poke", text: `Poke ${where(market)}: apply what is ready, the bounty to the sender`, market, payees: [] });
}

/** retire: once the Registry reports the market retired, latch it Sunset (permissionless). */
export function retire(ctx: TxContext, a: { readonly market: Address }): UnsignedTx {
  const market = addr("market", a.market);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "retire" });
  return tx(ctx, market, data, 0n, { action: "retire", text: `Retire ${where(market)}`, market, payees: [] });
}

/** collectFees: send the market's accrued burn to its immutable BurnVault (permissionless). */
export function collectFees(ctx: TxContext, a: { readonly market: Address }): UnsignedTx {
  const market = addr("market", a.market);
  const data = encodeFunctionData({ abi: marketAbi, functionName: "collectFees" });
  return tx(ctx, market, data, 0n, { action: "collectFees", text: `Send ${where(market)}'s accrued burn to the BurnVault`, market, payees: [] });
}

// ── listings ──

/** A side-token salt the lister owns: the lister's address, then a 96-bit nonce (LibClone.checkStartsWith). */
export function listerSalt(lister: Address, nonce: bigint): Hex {
  if (nonce < 0n || nonce >= 1n << 96n) throw new RangeError(`nonce is a uint96: ${nonce}`);
  return `0x${lower(lister, "lister").slice(2)}${nonce.toString(16).padStart(24, "0")}`;
}

const NONCE_MASK = (1n << 96n) - 1n;

/**
 * A listing's side-token salts, bound to the lister: its address, then a 96-bit nonce for each side, the low 96 bits of
 * keccak256(abi.encode(listingKey, listingNonce, side)). `listingNonce` is the key's listing nonce before this listing
 * (Registry.listingNonce), so the same listing always gets the same salts and each later listing of the key gets new
 * ones: no two of a lister's listings collide. The factory deploys the side tokens wherever these land (no vanity
 * prefix: the grinder that mined 0x5a9177a salts is dropped, owner 2026-11-09).
 */
export function listingSalts(lister: Address, listingKey: Hex, listingNonce: bigint): readonly [Hex, Hex] {
  if (!/^0x[0-9a-fA-F]{64}$/.test(listingKey)) throw new TypeError(`listingKey is not 32 bytes of hex: ${listingKey}`);
  if (listingNonce < 0n || listingNonce >= 1n << 32n) throw new RangeError(`listingNonce is a uint32: ${listingNonce}`);
  const nonce = (side: 0 | 1) =>
    hexToBigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }, { type: "uint8" }], [listingKey, Number(listingNonce), side]))) & NONCE_MASK;
  return [listerSalt(lister, nonce(0)), listerSalt(lister, nonce(1))];
}

/** How many listing nonces readListingSalts checks in one batch, and the most it steps past the Registry's nonce. */
const SALT_LOOKAHEAD = 4;
const SALT_MAX_STEPS = 64;

/**
 * listingSalts for the next listing of `listingKey` by `lister`: from the Registry's listing nonce, stepped past any
 * nonce whose side tokens already exist, so a stale nonce read (a listing in flight, a second tab) never builds a
 * listing that reverts SaltTaken. Two batches: the nonce, then the factory's predictSideToken for the first candidate
 * (it must match the local CREATE2 prediction) beside `market()` at each candidate's two predicted addresses (a reply
 * means a token is there).
 */
export async function readListingSalts(client: ReadClient, d: Pick<SagittaDeployment, "core" | "multicall3">, lister: Address, listingKey: Hex, o: ReadOptions = {}): Promise<readonly [Hex, Hex]> {
  const [n0] = await readAll(client, [read(d.core.registry, registryAbi, "listingNonce", [listingKey])] as const, o, d);
  const first = BigInt(n0);
  for (let base = first; base < first + BigInt(SALT_MAX_STEPS); base += BigInt(SALT_LOOKAHEAD)) {
    const candidates = Array.from({ length: SALT_LOOKAHEAD }, (_, k) => base + BigInt(k)).filter((n) => n < 1n << 32n).map((n) => listingSalts(lister, listingKey, n));
    const tokens = candidates.flatMap(([up, down]) => [sideTokenAddress(d.core.sideImpl, up, d.core.factory), sideTokenAddress(d.core.sideImpl, down, d.core.factory)]);
    const [predicted, ...there] = await readAllSettled(client, [read(d.core.factory, marketFactoryAbi, "predictSideToken", [candidates[0]![0]]), ...tokens.map((t) => read(t, sideTokenAbi, "market"))], o, d);
    if (predicted!.ok && lower(predicted!.value as Address) !== lower(tokens[0]!)) {
      throw new Error(`the factory predicts ${predicted!.value as Address} for salt ${candidates[0]![0]}, not ${tokens[0]}: the deployment's sideImpl or factory is not this factory's`);
    }
    const taken = (i: number) => there[i]!.ok && !/^0x0{40}$/i.test(String(there[i]!.value));
    const free = candidates.findIndex((_, k) => !taken(2 * k) && !taken(2 * k + 1));
    if (free >= 0) return candidates[free]!;
  }
  throw new Error(`no free side-token salts within ${SALT_MAX_STEPS} listings of nonce ${first} for ${listingKey}`);
}

/**
 * Throws unless `salt` may list from `lister`: 32 bytes whose first 20 are zero (only a market, deploying its later
 * epochs' tokens, uses those) or the lister's address (SideTokenClones.deploy; Solady's SaltDoesNotStartWith otherwise).
 */
export function checkSalt(salt: Hex, lister: Address): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(salt)) throw new TypeError(`salt is not 32 bytes of hex: ${salt}`);
  const head = salt.slice(2, 42).toLowerCase();
  if (head !== "0".repeat(40) && head !== lower(lister, "lister").slice(2)) {
    throw new RangeError(`salt ${salt} starts with neither 20 zero bytes nor the lister ${lister} (SaltDoesNotStartWith)`);
  }
  return salt;
}

type ListingArgs = {
  readonly upSalt: Hex;
  readonly downSalt: Hex;
  /** The sender: each salt must be a stockpile salt or start with it. */
  readonly lister: Address;
  /** MarketFactory.seedWei() (readListingTerms): the listing's seed, exactly. */
  readonly seedWei: bigint;
  /** Default: the deployment's factory. */
  readonly factory?: Address;
};

function listing(ctx: TxContext, a: ListingArgs): { factory: Address; seed: bigint } {
  addr("lister", a.lister);
  checkSalt(a.upSalt, a.lister);
  checkSalt(a.downSalt, a.lister);
  if (a.upSalt.toLowerCase() === a.downSalt.toLowerCase()) throw new RangeError("upSalt and downSalt are the same salt (SaltTaken)");
  return { factory: addr("factory", a.factory ?? ctx.deployment.core.factory), seed: positive("seedWei", a.seedWei) };
}

/** createPoolMarket: list `coin` on its canonical coin/WHYPE V3 pool of tier `fee`, seeded with seedWei. */
export function createPoolMarket(ctx: TxContext, a: ListingArgs & { readonly coin: Address; readonly fee: number }): UnsignedTx {
  const { factory, seed } = listing(ctx, a);
  const coin = addr("coin", a.coin);
  if (lower(coin) === ZERO_ADDRESS || lower(coin) === lower(ctx.deployment.weth)) throw new RangeError(`coin ${coin} cannot list (BadCoin)`);
  if (!Number.isInteger(a.fee) || a.fee < 0 || a.fee >= 1 << 24) throw new RangeError(`fee is a uint24 tier: ${a.fee}`);
  const data = encodeFunctionData({ abi: marketFactoryAbi, functionName: "createPoolMarket", args: [coin, a.fee, a.upSalt, a.downSalt] });
  return tx(ctx, factory, data, seed, {
    action: "createPoolMarket",
    text: `List ${short(coin)} on its ${a.fee / 10_000}% coin/WHYPE pool, seeded with ${eth(seed)} HYPE`,
    payees: [],
  });
}

/** createFeedMarket: list an allowlisted, listable Chainlink feed (its Registry feed id), seeded with seedWei. */
export function createFeedMarket(ctx: TxContext, a: ListingArgs & { readonly feedId: Hex }): UnsignedTx {
  const { factory, seed } = listing(ctx, a);
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.feedId) || !isFeedId(a.feedId)) throw new TypeError(`feedId is not a Registry feed id ("SAGITTA.FEED" ‖ proxy): ${a.feedId}`);
  const data = encodeFunctionData({ abi: marketFactoryAbi, functionName: "createFeedMarket", args: [a.feedId, a.upSalt, a.downSalt] });
  return tx(ctx, factory, data, seed, { action: "createFeedMarket", text: `List the feed ${short(a.feedId)}, seeded with ${eth(seed)} HYPE`, payees: [] });
}

/**
 * The deployment as a v4 listing sees it: its core with version 2's factory and side-token implementation in place of
 * version 1's (readListingSalts predicts side tokens from these). Throws when the deployment has no version 2.
 */
export function v4ListingDeployment<D extends SagittaDeployment>(d: D): D {
  if (!d.v4) throw new Error("this deployment has no v4 factory");
  return { ...d, core: { ...d.core, factory: d.v4.factory, sideImpl: d.v4.sideImpl } };
}

/** A v4 listing's seed proof: V4StateRoots' root proof and the pool's slot0 proof of one second (proof.ts fetchProof). */
export type SeedProof = PostProof;

/** A seed proof's calldata is about 10 KB (two headers, an account proof and a slot0 proof); nothing larger is one. */
export const MAX_SEED_PROOF_BYTES = 24_576;

/**
 * createV4Market: list `coin` on its canonical Uniswap v4 pool (V4MarketFactory.canonicalV4) through version 2's
 * factory, seeded with seedWei. With a proof, the listing posts that second's reading first, credited to the lister (the
 * seed needs a reading at most SEED_AGE old); with none (null), the pool must already hold a fresh reading.
 */
export function createV4Market(ctx: TxContext, a: ListingArgs & { readonly coin: Address; readonly proof: SeedProof | null }): UnsignedTx {
  const v4 = ctx.deployment.v4;
  if (!v4 && !a.factory) throw new Error("this deployment has no v4 factory");
  const { factory, seed } = listing(ctx, { ...a, factory: a.factory ?? v4!.factory });
  const coin = addr("coin", a.coin);
  if (lower(coin) === ZERO_ADDRESS || lower(coin) === lower(ctx.deployment.weth)) throw new RangeError(`coin ${coin} cannot list (BadCoin)`);
  const p = a.proof;
  if (p) {
    if (!Number.isInteger(p.tau) || p.tau <= 0 || p.tau > 0xffff_ffff) throw new RangeError(`tau is a uint32 second: ${p.tau}`);
    const bytes = [p.headerB, p.headerNext, ...p.accountProof, ...p.slot0Proof].reduce((n, h) => n + (h.length - 2) / 2, 0);
    if (bytes > MAX_SEED_PROOF_BYTES || p.slot0Proof.length === 0) throw new RangeError(`not a seed proof: ${bytes} bytes, ${p.slot0Proof.length} slot0 nodes`);
  }
  const root = p ? { ...rootProofOf(p), accountProof: [...p.accountProof] } : { tau: 0, headerB: "0x" as Hex, headerNext: "0x" as Hex, accountProof: [] as Hex[] };
  const data = encodeFunctionData({ abi: v4MarketFactoryAbi, functionName: "createV4Market", args: [coin, a.upSalt, a.downSalt, root, p ? [...p.slot0Proof] : []] });
  return tx(ctx, factory, data, seed, {
    action: "createV4Market",
    text: `List ${short(coin)} on its Uniswap v4 pool${p ? `, seeded with the price of second ${p.tau}` : ""} and ${eth(seed)} HYPE`,
    payees: [],
  });
}

// ── the chain half of the guard ──

// ── V4 provers (C3) ──

/**
 * A V4 market's reading: V4PoolOracle.postWithRoot (or post, once the second's root is stored) to the market's own
 * oracle, with the proof fees of the tickets it matures credited to `beneficiary`. Value 0. Anyone may send it; a later
 * post of the same second is a no-op.
 */
export function postProof(
  ctx: TxContext,
  a: { readonly market: Address; readonly oracle: Address; readonly proof: PostProof; readonly beneficiary: Address; readonly rootStored?: boolean },
): UnsignedTx {
  const market = addr("market", a.market);
  const oracle = addr("oracle", a.oracle);
  const payees = guarded(ctx, market, [{ role: "beneficiary", address: a.beneficiary }]);
  const data = a.rootStored ? encodePost(a.proof.tau, a.proof.slot0Proof, a.beneficiary) : encodePostWithRoot(a.proof, a.beneficiary);
  return tx(ctx, oracle, data, 0n, {
    action: "postProof",
    text: `Post the price proof of second ${a.proof.tau} to ${where(market)}'s oracle ${short(oracle)}; its proof fees to ${short(a.beneficiary)}`,
    market,
    payees,
  });
}

declare const VERIFIED: unique symbol;

/** A transaction verifyTx checked on chain. Only verifyTx makes one; wireTx takes nothing else. */
export type VerifiedTx = UnsignedTx & { readonly [VERIFIED]: true };

// The objects verifyTx returned, frozen: a copy or an edited one is not in here.
const verifiedTxs = new WeakSet<object>();

/** Whether `t` is a transaction verifyTx returned (not a copy of one). */
export function isVerifiedTx(t: unknown): t is VerifiedTx {
  return typeof t === "object" && t !== null && verifiedTxs.has(t);
}

const MARKET_CALLS = new Set(["commitMint", "commitRedeem", "commitRedeemEpoch", "convert", "claim", "claimFor", "donate", "reclaim", "execute", "poke", "retire", "collectFees"]);

/** What the calldata itself pays, read back with the ABI: the market it acts on (none for a listing) and its payees. */
function calledPayees(ctx: TxContext, t: Pick<UnsignedTx, "to" | "data" | "summary">): { readonly market?: Address; readonly payees: readonly Payee[] } {
  if (t.summary.action === "postProof") {
    // a post goes to the market's oracle: its market is the summary's, which verifyTx then checks owns that oracle
    let post: { functionName: string; args?: readonly unknown[] | undefined };
    try {
      post = decodeFunctionData({ abi: v4PoolOracleAbi, data: t.data }) as typeof post;
    } catch (e) {
      throw new Error(`verifyTx checks the builders' calls only: ${t.to} is sent data no oracle post decodes from`, { cause: e });
    }
    if (post.functionName !== "post" && post.functionName !== "postWithRoot") throw new Error(`verifyTx checks the builders' calls only, not the oracle's ${post.functionName}`);
    if (t.summary.market === undefined) throw new Error("a post names the market it proves");
    return { market: t.summary.market, payees: [{ role: "beneficiary", address: (post.args ?? [])[2] as Address }] };
  }
  const v4Listing = isV4Factory(ctx, t.to);
  const listing = v4Listing || lower(t.to, "to") === lower(ctx.deployment.core.factory);
  let call: { functionName: string; args?: readonly unknown[] | undefined };
  try {
    call = decodeFunctionData({ abi: v4Listing ? v4MarketFactoryAbi : listing ? marketFactoryAbi : marketAbi, data: t.data }) as typeof call;
  } catch (e) {
    throw new Error(`verifyTx checks the builders' calls only: ${t.to} is sent data no ${listing ? "factory listing" : "market call"} decodes from`, { cause: e });
  }
  const args = call.args ?? [];
  const at = (i: number) => args[i] as Address;
  if (v4Listing) {
    // the lister is the seed reading's poster (msg.sender): the call names no payee
    if (call.functionName !== "createV4Market") throw new Error(`verifyTx checks the builders' calls only, not the v4 factory's ${call.functionName}`);
    return { payees: [] };
  }
  if (listing) {
    if (call.functionName !== "createPoolMarket" && call.functionName !== "createFeedMarket") throw new Error(`verifyTx checks the builders' calls only, not the factory's ${call.functionName}`);
    return { payees: [] };
  }
  if (!MARKET_CALLS.has(call.functionName)) throw new Error(`verifyTx checks the builders' calls only, not ${call.functionName}`);
  const payees: Payee[] = (() => {
    switch (call.functionName) {
      case "commitMint":
        return [{ role: "recipient", address: at(1) }, { role: "refundTo", address: at(3) }, ...(lower(at(2)) !== ZERO_ADDRESS ? [{ role: "referrer" as const, address: at(2) }] : [])];
      case "commitRedeem":
        return [{ role: "recipient", address: at(2) }, { role: "refundTo", address: at(3) }];
      case "commitRedeemEpoch":
        return [{ role: "recipient", address: at(3) }, { role: "refundTo", address: at(4) }];
      case "claim":
        return [{ role: "to", address: at(0) }];
      case "claimFor":
        return [{ role: "recipient", address: at(0) }];
      case "execute":
        return [{ role: "beneficiary", address: at(1) }];
      default:
        return [];
    }
  })();
  return { market: t.to, payees };
}

/** Whether `to` is the deployment's v4 factory (version 2's listings). */
const isV4Factory = (ctx: TxContext, to: Address): boolean => !!ctx.deployment.v4 && lower(to, "to") === lower(ctx.deployment.v4.factory);

const samePayees = (a: readonly Payee[], b: readonly Payee[]) =>
  a.length === b.length && a.every((p, i) => p.role === b[i]!.role && lower(p.address) === lower(b[i]!.address));

/**
 * The guard's chain half, and the step that makes a transaction sendable. It reads the market and the payees back out
 * of the calldata (so a summary can't describe a different call) and requires the summary to match them; then the
 * target must be a market the Registry knows (a listing goes to the deployment's factory), and no payee may be a market
 * or a side token on chain (payee.ts verifyPayees, which fails closed). Returns a frozen VerifiedTx, the only form
 * wireTx takes.
 */
export async function verifyTx(client: ReadClient, ctx: TxContext, t: UnsignedTx, o: ReadOptions = {}): Promise<VerifiedTx> {
  if (t.chainId !== ctx.deployment.chainId) throw new Error(`chain ${t.chainId} is not the deployment's ${ctx.deployment.chainId}`);
  if (t.summary.market === undefined && lower(t.to) !== lower(ctx.deployment.core.factory) && !isV4Factory(ctx, t.to)) throw new Error(`a listing goes to the factory, not ${t.to}`);
  const called = calledPayees(ctx, t);
  if ((called.market === undefined) !== (t.summary.market === undefined) || (called.market && lower(called.market) !== lower(t.summary.market!))) {
    throw new Error(`the summary names market ${t.summary.market ?? "none"}, but the call goes to ${t.to}`);
  }
  if (!samePayees(called.payees, t.summary.payees)) throw new Error("the summary's payees are not the ones the calldata pays");
  await verifyPayees(client, ctx.guard, called.payees, { ...o, ...(called.market ? { market: called.market } : {}) });
  if (t.summary.action === "postProof") {
    // the oracle must be the (Registry-known) market's own source, and a post sends no HYPE
    if (t.value !== 0n) throw new Error("a post sends no HYPE");
    const [cfg] = (await readAll(client, [read(t.summary.market!, marketAbi, "config")], o, ctx.deployment)) as [{ kind: number; source: Address }];
    if (Number(cfg.kind) !== 2 || lower(cfg.source) !== lower(t.to)) throw new Error(`${t.to} is not the oracle of V4 market ${t.summary.market}`);
  }
  const v = Object.freeze({
    to: t.to,
    data: t.data,
    value: t.value,
    chainId: t.chainId,
    summary: Object.freeze({ ...t.summary, payees: Object.freeze(called.payees.map((p) => Object.freeze({ ...p }))) }),
  }) as VerifiedTx;
  verifiedTxs.add(v);
  return v;
}

/** The API's TxRequest (packages/api-types): the same four fields, with the value as a decimal string. */
export function wireTx(t: VerifiedTx): { readonly to: Address; readonly data: Hex; readonly value: string; readonly chainId: number } {
  if (!isVerifiedTx(t)) throw new Error("wireTx takes only a transaction verifyTx returned");
  return { to: t.to, data: t.data, value: t.value.toString(), chainId: t.chainId };
}

// ── simulation (core.md §5.9, §11.2: the SDK simulates commits and listings, and a push, before they are sent) ──

/** Why a simulated call reverted: the Sagitta error and its arguments when the revert data names one. */
export type Simulated =
  | { readonly ok: true; readonly data: Hex }
  | { readonly ok: false; readonly error: { readonly name: string; readonly args: readonly unknown[] } | null; readonly message: string };

function revertData(e: unknown): Hex | null {
  for (let x: unknown = e, depth = 0; x && depth < 12; x = (x as { cause?: unknown }).cause, depth++) {
    const d = (x as { data?: unknown }).data;
    if (typeof d === "string" && /^0x[0-9a-fA-F]*$/.test(d)) return d as Hex;
    if (d && typeof d === "object" && typeof (d as { data?: unknown }).data === "string") return (d as { data: Hex }).data;
  }
  return null;
}

/** eth_call of the transaction from `from`, at the latest block or `blockNumber`: the return data, or the decoded revert. */
export async function simulateTx(client: Pick<PublicClient, "call">, from: Address, t: UnsignedTx, o: ReadOptions = {}): Promise<Simulated> {
  try {
    const r = await client.call({ account: from, to: t.to, data: t.data, value: t.value, blockNumber: o.blockNumber });
    return { ok: true, data: r.data ?? "0x" };
  } catch (e) {
    const data = revertData(e);
    return { ok: false, error: data ? decodeSagittaError(data) : null, message: e instanceof Error ? e.message.split("\n")[0]! : String(e) };
  }
}

/**
 * The code simulatePush runs in the market's place (a state override). Called with abi.encode(to, stipend), it does
 * Solady's trySafeTransferETH: `call(stipend, to, 1 wei, no data)`, so the recipient gets the stipend plus the 2,300 a
 * call with value adds, as in the real push, and returns whether it landed. A call back into it reverts, as the
 * Market's functions and views do while it executes (its transient lock):
 *
 *   PUSH0 TLOAD PUSH1 0x1b JUMPI              re-entered: revert
 *   PUSH1 1 PUSH0 TSTORE                      take the lock
 *   PUSH0 PUSH0 PUSH0 PUSH0 PUSH1 1           out, in, value 1 wei
 *   PUSH0 CALLDATALOAD PUSH1 0x20 CALLDATALOAD CALL
 *   PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN      return the call's success
 *   JUMPDEST PUSH0 PUSH0 REVERT
 */
export const PUSH_PROBE_CODE: Hex = "0x5f5c601b5760015f5d5f5f5f5f60015f35602035f15f5260205ff35b5f5ffd";

/**
 * Whether the market's HYPE push to `recipient` would land, with the market's push stipend (Config.pushStipend): an
 * eth_call to the market with PUSH_PROBE_CODE in its place, so the recipient sees the market as the sender and gets
 * exactly the gas the real push gives it. A push that fails is not lost, it is credited to `owed` (FailedPush), so a
 * contract recipient must then call claim(to) itself; show that before the commit (core.md §5.9). Throws when the
 * call itself fails (the RPC, or a node without state overrides): that is not an answer.
 */
export async function simulatePush(client: Pick<PublicClient, "call">, market: Address, recipient: Address, pushStipend: number, o: ReadOptions = {}): Promise<boolean> {
  if (!Number.isInteger(pushStipend) || pushStipend < 0) throw new RangeError(`pushStipend is a gas amount: ${pushStipend}`);
  const r = await client.call({
    to: addr("market", market),
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [addr("recipient", recipient), BigInt(pushStipend)]),
    // the probe holds enough for the 1-wei push whatever the market's balance
    stateOverride: [{ address: market, code: PUSH_PROBE_CODE, balance: 10n ** 18n }],
    blockNumber: o.blockNumber,
  });
  if (!r.data || r.data.length !== 66) throw new Error(`simulatePush: the probe answered ${r.data ?? "nothing"}`);
  return hexToBigInt(r.data) === 1n;
}
