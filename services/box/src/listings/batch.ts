// The timelock operations an automatic listing needs, and the Safe Transaction Builder file that schedules them in one
// Safe transaction (one Ledger signature). Pure: ids are computed here exactly as OpenZeppelin's TimelockController
// hashes them (keccak256(abi.encode(target, value, data, predecessor, salt))), so the box knows each operation's id
// before anyone signs, and the tests check them against script/DeployCore.sol's salts.
//
// Each Registry call is its own operation (V2F-09): a setFeed whose feed stops passing the Registry's checks before
// execution fails alone, and the blockCoin of its stock token still lands. The one exception is the "24/7 only" pair: a
// stock's around-the-clock feed listed and its 24/5 feed switched off are one scheduleBatch operation under the 24/7
// feed's salt, so both run or neither (cancelling it cancels both; the switch-off can never run alone). One schedule
// call per operation, all in one Safe transaction (scripts/staging/safe.ts batch wraps them in a MultiSend).

import { registryAbi, timelockAbi } from "@sagitta/sdk";
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, toBytes, zeroHash, type Address, type Hex } from "viem";

/** What a setFeed names: the feed id, the stem and the listing's symbol (for its label). */
export interface FeedRef {
  readonly feedId: Hex;
  readonly stem: string;
  readonly symbol: string;
}

/** A listed feed switched off in the same operation as another's setFeed (the "24/7 only" pair). */
export interface Replaced {
  readonly feedId: Hex;
  readonly proxy: Address;
  readonly stem: string;
  readonly feedClass: number;
  /** The Registry entry's bytes12 symbol. */
  readonly symbol: Hex;
}
type Candidate = FeedRef;

/** script/DeployCore.sol's FEED_SALT: a setFeed operation's salt is keccak256(abi.encode(FEED_SALT, feedId)). */
export const FEED_SALT: Hex = keccak256(toBytes("sagitta.core.v1.setFeed"));
/** A listing's blockCoin operation salt: keccak256(abi.encode(BLOCK_SALT, token)). */
export const BLOCK_SALT: Hex = keccak256(toBytes("sagitta.listings.v1.blockCoin"));
/** IRegistry.FeedClass.Equity24x5. */
export const EQUITY_24X5 = 1;

export type OpKind = "blockCoin" | "setFeed" | "pair" | "pinQuotePool";

/** One timelock operation: a single Registry call, or for a pair two calls in one batch, with its salt and id. */
export interface Op {
  readonly kind: OpKind;
  readonly label: string;
  readonly target: Address;
  /** The Registry call (a pair: its first, the 24/7 feed's setFeed). */
  readonly data: Hex;
  /** A pair only: both calls in order, scheduled and executed as one batch (setFeed of the 24/7 feed, then the switch-off). */
  readonly payloads?: readonly Hex[];
  readonly salt: Hex;
  readonly id: Hex;
}

/** OpenZeppelin TimelockController.hashOperationBatch, every call to `target`, values 0 and no predecessor. */
export function operationBatchId(target: Address, payloads: readonly Hex[], salt: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address[]" }, { type: "uint256[]" }, { type: "bytes[]" }, { type: "bytes32" }, { type: "bytes32" }],
      [payloads.map(() => target), payloads.map(() => 0n), [...payloads], zeroHash, salt],
    ),
  );
}

/** OpenZeppelin TimelockController.hashOperation, value 0 and no predecessor. */
export function operationId(target: Address, data: Hex, salt: Hex): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }, { type: "bytes32" }, { type: "bytes32" }], [target, 0n, data, zeroHash, salt]),
  );
}

export const feedSalt = (feedId: Hex): Hex => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [FEED_SALT, feedId]));
export const blockSalt = (token: Address): Hex => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }], [BLOCK_SALT, token]));

/** IRegistry.FeedClass.Crypto (24/7). */
export const CRYPTO = 0;

/**
 * Registry.setFeed(feedId, {proxy, class, listable: true, stem}) as one operation: Equity24x5 for a 24/5 stock feed,
 * Crypto for an around-the-clock one with nothing to replace; scripts/listing-batch.ts builds one by hand, of either class.
 */
export function setFeedOp(registry: Address, c: Pick<Candidate, "feedId" | "stem" | "symbol"> & { readonly proxy: Address }, feedClass: number = EQUITY_24X5): Op {
  // a memecoin's pool feed (class 2) lists through Registry.listPoolFeed, signer-attested, never a timelock setFeed; its
  // delisting and its relisting in its own class are delistOp and relistOp
  if (feedClass !== EQUITY_24X5 && feedClass !== CRYPTO) throw new RangeError(`feedClass is 0 (Crypto) or 1 (Equity24x5), a pool feed (2) lists through Registry.listPoolFeed: ${feedClass}`);
  const symbol = stemBytes(c.stem);
  const data = encodeFunctionData({
    abi: registryAbi,
    functionName: "setFeed",
    args: [c.feedId, { proxy: getAddress(c.proxy), feedClass, listable: true, symbol }],
  });
  const salt = feedSalt(c.feedId);
  return { kind: "setFeed", label: `setFeed ${c.stem} (${c.symbol})`, target: getAddress(registry), data, salt, id: operationId(getAddress(registry), data, salt) };
}

/** Registry.setFeed(feedId, {its entry, listable: false}): a stock's listed 24/5 feed switched off (only inside a pair). */
export function switchOffCall(r: Pick<Replaced, "feedId" | "proxy" | "feedClass" | "symbol">): Hex {
  return encodeFunctionData({ abi: registryAbi, functionName: "setFeed", args: [r.feedId, { proxy: getAddress(r.proxy), feedClass: r.feedClass, listable: false, symbol: r.symbol }] });
}

/**
 * The "24/7 only" pair as one operation: setFeed of the stock's around-the-clock feed (Crypto, stem <SYM>247), then its
 * listed 24/5 feed switched off, in one scheduleBatch under the 24/7 feed's salt. Both run or neither; the 24/5 markets
 * then stop minting and become retirable, and holders keep their exits.
 */
export function pairOp(registry: Address, c: Pick<Candidate, "feedId" | "stem" | "symbol"> & { readonly proxy: Address }, r: Pick<Replaced, "feedId" | "proxy" | "feedClass" | "symbol" | "stem">): Op {
  const on = setFeedOp(registry, c, CRYPTO).data;
  const off = switchOffCall(r);
  const salt = feedSalt(c.feedId);
  const target = getAddress(registry);
  return { kind: "pair", label: `setFeed ${c.stem} (${c.symbol}) with ${r.stem} switched off`, target, data: on, payloads: [on, off], salt, id: operationBatchId(target, [on, off], salt) };
}

/** A delisting's salt tag: opSalt(DELIST_TAG, [payload], bump). */
export const DELIST_TAG = "sagitta.listings.v1.delist";

/**
 * Registry.setFeed(feedId, {proxy, class, listable: false, stem}) as one operation: the stock watch's delisting of a
 * token that failed its floor (its markets stop minting and become retirable; holders keep their exits). Its salt comes
 * from its content, so it never shares an id with the listing's setFeed.
 */
export function delistOp(registry: Address, c: FeedRef & { readonly proxy: Address }, feedClass: number, bump = 0): Op {
  const data = encodeFunctionData({ abi: registryAbi, functionName: "setFeed", args: [c.feedId, { proxy: getAddress(c.proxy), feedClass, listable: false, symbol: stemBytes(c.stem) }] });
  const salt = opSalt(DELIST_TAG, [data], bump);
  return { kind: "setFeed", label: `setFeed ${c.stem} (${c.symbol}) not listable`, target: getAddress(registry), data, salt, id: operationId(getAddress(registry), data, salt) };
}

/** A relisting's salt tag: opSalt(RELIST_TAG, [payload], bump). */
export const RELIST_TAG = "sagitta.listings.v1.relist";

/**
 * Registry.setFeed(feedId, {proxy, class, listable: true, stem}) for a feed the Registry has but switched off: a delisted
 * token that qualifies again, as the Solana line proposes one. Its FEED_SALT setFeed is done on the timelock (or never
 * ran: a launch feed was listed by the bootstrap), and a done operation is never scheduled again, so its salt comes
 * from its content, at the first bump the timelock has not done (firstOpenBump).
 */
export function relistOp(registry: Address, c: FeedRef & { readonly proxy: Address }, feedClass: number, bump = 0): Op {
  const data = encodeFunctionData({ abi: registryAbi, functionName: "setFeed", args: [c.feedId, { proxy: getAddress(c.proxy), feedClass, listable: true, symbol: stemBytes(c.stem) }] });
  const salt = opSalt(RELIST_TAG, [data], bump);
  return { kind: "setFeed", label: `setFeed ${c.stem} (${c.symbol}) listable again`, target: getAddress(registry), data, salt, id: operationId(getAddress(registry), data, salt) };
}

/** The most a content salt is bumped (scripts/staging/lib/batch.ts OP_SALT_MAX_BUMP). */
export const OP_SALT_MAX_BUMP = 16;

/**
 * The operation at the first bump, from 0, the timelock has not done: the salt safe.ts batch accepts and no other (its
 * opSaltFor). A delisting or relisting of the same feed again (delisted, relisted, delisted) takes the next bump.
 */
export async function firstOpenBump(make: (bump: number) => Op, timestamps: (ids: readonly Hex[]) => Promise<Map<Hex, bigint>>): Promise<Op> {
  for (let bump = 0; bump <= OP_SALT_MAX_BUMP; bump++) {
    const op = make(bump);
    if (((await timestamps([op.id])).get(op.id) ?? 0n) !== 1n) return op;
  }
  throw new Error(`the timelock has done this operation under every salt bump from 0 to ${OP_SALT_MAX_BUMP}`);
}

/** Registry.blockCoin(token) as one operation: the stock token never lists as a pool coin (core.md §6.4). */
export function blockCoinOp(registry: Address, token: Address, symbol: string): Op {
  const data = encodeFunctionData({ abi: registryAbi, functionName: "blockCoin", args: [getAddress(token)] });
  const salt = blockSalt(getAddress(token));
  return { kind: "blockCoin", label: `blockCoin ${symbol} ${getAddress(token)}`, target: getAddress(registry), data, salt, id: operationId(getAddress(registry), data, salt) };
}

/**
 * scripts/staging/lib/batch.ts opSalt, the salt of the governance shapes whose salt comes from their content:
 * keccak256(abi.encode(keccak256(tag), keccak256(abi.encode(payloads)))) at bump 0, with uint256(bump) appended above 0
 * (the same content again once the timelock has done it under the smaller bumps). safe.ts batch accepts exactly the
 * first bump whose operation is not done.
 */
export function opSalt(tag: string, payloads: readonly Hex[], bump = 0): Hex {
  if (!Number.isSafeInteger(bump) || bump < 0) throw new RangeError(`opSalt: bump must be 0 or more (got ${bump})`);
  const content = keccak256(encodeAbiParameters([{ type: "bytes[]" }], [[...payloads]]));
  const tagHash = keccak256(toBytes(tag));
  if (bump === 0) return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [tagHash, content]));
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }], [tagHash, content, BigInt(bump)]));
}

/** safe.ts batch's tag for pinQuotePool (lib/batch.ts OP_TAGS.pinQuotePool). */
export const PIN_QUOTE_TAG = "sagitta.quotes.pinQuotePool";

/** Registry.pinQuotePool(coin, quote, pool) as one operation, under opSalt(PIN_QUOTE_TAG, [payload], bump). */
export function pinQuoteOp(registry: Address, coin: Address, quote: Address, pool: Address, label: string, bump = 0): Op {
  const data = encodeFunctionData({ abi: registryAbi, functionName: "pinQuotePool", args: [getAddress(coin), getAddress(quote), getAddress(pool)] });
  const salt = opSalt(PIN_QUOTE_TAG, [data], bump);
  return { kind: "pinQuotePool", label, target: getAddress(registry), data, salt, id: operationId(getAddress(registry), data, salt) };
}

/** The stem as the Registry's bytes12: ASCII, left-aligned, zero-padded. */
export function stemBytes(stem: string): Hex {
  if (!/^[A-Za-z0-9]{1,12}$/.test(stem)) throw new RangeError(`a Registry symbol is 1 to 12 ASCII letters and digits: ${JSON.stringify(stem)}`);
  return `0x${Buffer.from(stem, "ascii").toString("hex").padEnd(24, "0")}` as Hex;
}

/** timelock.schedule(op, delay) (a pair: scheduleBatch), the call the Safe makes. */
export function scheduleCall(op: Op, delay: bigint): Hex {
  if (op.payloads) {
    const p = [...op.payloads];
    return encodeFunctionData({ abi: timelockAbi, functionName: "scheduleBatch", args: [p.map(() => op.target), p.map(() => 0n), p, zeroHash, op.salt, delay] });
  }
  return encodeFunctionData({ abi: timelockAbi, functionName: "schedule", args: [op.target, 0n, op.data, zeroHash, op.salt, delay] });
}

/** timelock.execute(op) (a pair: executeBatch): anyone may send it once the operation is ready (the executor is open). */
export function executeCall(op: Op): Hex {
  if (op.payloads) {
    const p = [...op.payloads];
    return encodeFunctionData({ abi: timelockAbi, functionName: "executeBatch", args: [p.map(() => op.target), p.map(() => 0n), p, zeroHash, op.salt] });
  }
  return encodeFunctionData({ abi: timelockAbi, functionName: "execute", args: [op.target, 0n, op.data, zeroHash, op.salt] });
}

export interface BatchMeta {
  readonly chainId: number;
  readonly timelock: Address;
  readonly delay: bigint;
  readonly name: string;
  readonly description: string;
  /** Unix ms. */
  readonly createdAt: number;
}

/**
 * The Safe Transaction Builder file (the same shape script/Deploy.s.sol writes for the setup): one schedule (or, for a
 * pair, scheduleBatch) call per operation, each to the timelock with value 0, signed as one Safe transaction through
 * scripts/staging/safe.ts batch. createdAt dates it: safe.ts refuses to sign one more than 7 days old.
 */
export function safeBatchJson(ops: readonly Op[], m: BatchMeta): string {
  const doc = {
    version: "1.0",
    chainId: String(m.chainId),
    createdAt: m.createdAt,
    meta: { name: m.name, description: m.description },
    transactions: ops.map((op) => ({ to: getAddress(m.timelock), value: "0", data: scheduleCall(op, m.delay), contractMethod: null, contractInputsValues: null })),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}
