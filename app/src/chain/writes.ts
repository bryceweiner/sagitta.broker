// The one adapter between the site's tickets and chores and the core contracts. A Write becomes transactions through
// @sagitta/sdk's builders (every payee named explicitly), each one checked on chain by the SDK's payee guard
// (`verifyTx`), and only the frozen VerifiedTxs it returns ever reach the wallet: `sendVerified` refuses anything else.
// Each is simulated first (eth_call), so a revert shows in plain words before the wallet asks for a signature.
// Dropped with Solana: the compute budget, PDAs, ATAs and the curve instructions. The touch chore is not here: it is
// the sender's own 1-unit liquidity burn in the pool (no toucher contract), so only the mock board offers it.
// v4 markets: a commit sends the market's proof fee (on top of a mint's gross; a cash-out's whole value), the chain's
// own figure when the market was read, else read on chain (config().proofFee, status()). A price proof's post comes
// from the API (POST /api/prove, which fetches and checks the proof); here it must decode as an oracle post
// of the very second the page asked for, crediting the sender with no HYPE, within a proof's size; that second must still
// be unproven on chain (readingAt is Pending: a stored second's post would pay nothing); and verifyTx then checks the
// oracle is the market's own before the wallet sees it. The burner never spends more gas on a post than a real one takes.
import {
  coinKey,
  isVerifiedTx,
  knownMarketOf,
  marketAbi,
  PayeeRefused,
  PROOF_FEE_MAX,
  proofFeeOf,
  readListingTerms,
  readV4ListingTerms,
  simulateTx,
  tx,
  txContext,
  verifyPayees,
  verifyTx,
  v4PoolOracleAbi,
  wireTx,
  type Hex,
  type MarketView as ChainView,
  type SagittaDeployment,
  type TxContext,
  type UnsignedTx,
  type VerifiedTx,
} from "@sagitta/sdk";
import { getAccount, getConnectorClient, getTransactionReceipt, sendTransaction, waitForTransactionReceipt, type Config } from "@wagmi/core";
import { decodeFunctionData, getAddress, type Address, type Hash, type PublicClient } from "viem";
import { sendTransaction as viemSend } from "viem/actions";
import { POLL_MIN_MS } from "../config";
import type { Write } from "../data/client";
import { BURNER_ID } from "../wallet/burner";
import type { ChainClient } from "./reads";

/** The call each write makes, as IMarket and IMarketFactory declare them. */
export const CALLS: Record<Write["kind"], string> = {
  commitMint: "Market.commitMint(side, recipient, referrer, refundTo) payable",
  commitRedeem: "Market.commitRedeem(side, shares, recipient, refundTo)",
  commitRedeemEpoch: "Market.commitRedeemEpoch(side, epoch, shares, recipient, refundTo)",
  convert: "Market.convert(side, epoch, amount)",
  execute: "Market.execute(maxTickets, beneficiary)",
  poke: "Market.poke()",
  touch: "NonfungiblePositionManager.decreaseLiquidity({tokenId, liquidity: 1}) ×2",
  donate: "Market.donate(side) payable",
  claim: "Market.claim(to)",
  createMarket: "MarketFactory.createPoolMarket(coin, fee, upSalt, downSalt) payable",
  createFeedMarket: "MarketFactory.createFeedMarket(feedId, upSalt, downSalt) payable",
  createV4Market: "V4MarketFactory.createV4Market(coin, upSalt, downSalt, rootProof, slot0Proof) payable",
  prove: "V4PoolOracle.postWithRoot(rootProof, slot0Proof, beneficiary)",
};

/** No core contracts on this build's chain yet: nothing to build against. */
export class NotTradable extends Error {
  override readonly name = "NotTradable";
  constructor(readonly call: string) {
    super(`Trading isn't open on this chain, so ${call} has nowhere to go.`);
  }
}

/** A write the live site does not build (the touch, or a claim with no market). */
export class NotBuildable extends Error {
  override readonly name = "NotBuildable";
}

/** The simulation reverted: the contract would say no. Carries the decoded error for @sagitta/copy's humanError. */
export class WouldRevert extends Error {
  override readonly name = "WouldRevert";
  constructor(
    readonly errorName: string | null,
    readonly args: readonly unknown[],
    message: string,
  ) {
    super(errorName ? `${errorName}(): ${message}` : message);
  }
}

/**
 * A listing's two side-token salts (the SDK's readListingSalts): bound to the lister (LibClone.checkStartsWith), the
 * nonces derived from the listing key and the Registry's listing nonce for it, so the same listing always gets the same
 * salts and no two of a lister's listings collide. Every listing the site builds uses them; there are no vanity salts.
 */
export function listingSaltsFor(client: ChainClient, d: SagittaDeployment, lister: Address, listingKey: Hex): Promise<readonly [Hex, Hex]> {
  return tx.readListingSalts(client, d, lister, listingKey);
}

/** The builders' context: the deployment, and the payee guard over every market the site has read. */
export function contextFor(d: SagittaDeployment, known: readonly ChainView[]): TxContext {
  return txContext(d, { markets: known.map(knownMarketOf) });
}

/** The API's answer to a prove request: the post transaction, unsigned (api-types ProveResponse's `tx`). */
export type ProveSource = (market: Address, payer: Address, tau: number | null) => Promise<{ readonly tx: { readonly to: string; readonly data: string; readonly value: string; readonly chainId: number } }>;

/** The API's seed for a v4 listing: the proof of the coin's v4 pool price at the newest second (api-types ArenaSeed). */
export type SeedSource = (coin: Address) => Promise<{
  readonly mint: string;
  readonly root_proof: { readonly tau: number; readonly header_b: string; readonly header_next: string; readonly account_proof: readonly string[] };
  readonly slot0_proof: readonly string[];
  readonly send_by: number;
}>;

/** What a write may need beyond the chain: the market views read so far (their proof fees), the API's prove and seed. */
export type WriteDeps = { readonly known?: readonly ChainView[]; readonly prove?: ProveSource; readonly seed?: SeedSource };

const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;

/**
 * The API's seed as the builder takes it: for the coin asked about, every part hex, within a proof's size (the builder
 * checks the size again). The contract checks the proof itself against the chain's block hashes, so a bad one only
 * reverts, which the simulation shows before the wallet does.
 */
export function seedProof(coin: Address, s: Awaited<ReturnType<SeedSource>>, nowS: number): tx.SeedProof {
  if (s.mint.toLowerCase() !== coin.toLowerCase()) throw new NotBuildable("The site's seed is for another coin, so nothing was sent.");
  const r = s.root_proof;
  const parts = [r.header_b, r.header_next, ...r.account_proof, ...s.slot0_proof];
  if (!parts.every((h) => HEX.test(h)) || s.slot0_proof.length === 0) throw new NotBuildable("The site's answer isn't a price proof, so nothing was sent.");
  if (nowS >= s.send_by) throw new NotBuildable("The pool's price proof is too old to seed the market. List again and the site fetches a new one.");
  return { tau: r.tau, headerB: r.header_b as Hex, headerNext: r.header_next as Hex, accountProof: r.account_proof as Hex[], slot0Proof: s.slot0_proof as Hex[] };
}

/**
 * The proof fee a commit on `market` sends now: from the chain's view when the site read the market (0 while Frozen,
 * and on V3 and feed markets), else the figure the page showed, else none.
 */
export function commitFee(market: Address, shown: bigint | undefined, known: readonly ChainView[] = []): bigint {
  const cv = known.find((k) => k.address.toLowerCase() === market.toLowerCase());
  if (cv) return proofFeeOf(cv.kind, cv.status, cv.proofFee);
  return shown ?? 0n;
}

/**
 * commitFee, reading the market on chain (config()'s kind and proofFee, status()) when the site has no view of it, so
 * a commit never sends the API's rounded figure; the page's figure only when the read fails.
 */
export async function commitFeeOnChain(client: Pick<ChainClient, "readContract">, market: Address, shown: bigint | undefined, known: readonly ChainView[] = []): Promise<bigint> {
  if (known.some((k) => k.address.toLowerCase() === market.toLowerCase())) return commitFee(market, shown, known);
  try {
    const [cfg, status] = await Promise.all([
      client.readContract({ address: market, abi: marketAbi, functionName: "config" }) as Promise<{ kind: number; proofFee: bigint }>,
      client.readContract({ address: market, abi: marketAbi, functionName: "status" }) as Promise<number>,
    ]);
    return proofFeeOf(Number(cfg.kind), Number(status), BigInt(cfg.proofFee));
  } catch {
    return shown ?? 0n;
  }
}

/**
 * A commit's proof fee, checked: every v4 market copies a fee within the Registry's bounds into its terms at listing, so
 * a figure above PROOF_FEE_MAX is a bad read (a faulty RPC or API), never the market's own, and nothing is sent.
 */
export function boundedFee(fee: bigint): bigint {
  if (fee < 0n || fee > PROOF_FEE_MAX) throw new NotBuildable(`The market's proof fee read as ${fee} wei, above the most any market charges (${PROOF_FEE_MAX} wei), so nothing was sent.`);
  return fee;
}

/**
 * The kind of market `market` is on chain: "feed" (config().kind Feed) or "pool" (Pool or V4), from the site's chain view
 * when it has one, else read. A mint that names the kind its page showed is refused when the chain's differs, so a page
 * fed a wrong label never sends.
 */
export async function chainKindOf(client: Pick<ChainClient, "readContract">, market: Address, known: readonly ChainView[] = []): Promise<"pool" | "feed"> {
  const cv = known.find((k) => k.address.toLowerCase() === market.toLowerCase());
  const kind = cv ? cv.kind : Number(((await client.readContract({ address: market, abi: marketAbi, functionName: "config" })) as { kind: number }).kind);
  return kind === 1 ? "feed" : "pool";
}

const KIND_WORD = { pool: "a coin priced from its pool", feed: "a market on a feed" } as const;

/** A real post's calldata (two headers, an account proof and a slot0 proof) is about 10 KB; nothing larger is a proof. */
export const MAX_PROOF_CALLDATA_BYTES = 24_576;
/** A post with its root takes 444,883 gas as a transaction (the box allows 1M at most); the burner never sends one estimated above this. */
export const MAX_PROOF_GAS = 1_000_000n;

/**
 * The API's post of a price proof as a transaction the payee guard can check. It must be an oracle post (post or
 * postWithRoot) of second `tau`, the one the page asked for, that credits the sender, sends no HYPE and is no larger
 * than a proof; verifyTx then checks that it goes to the market's own oracle.
 */
export function proveTx(market: Address, from: Address, t: { readonly to: string; readonly data: string; readonly value: string; readonly chainId: number }, want: number): UnsignedTx {
  if ((t.data.length - 2) / 2 > MAX_PROOF_CALLDATA_BYTES) throw new NotBuildable("The site's answer is far larger than a price proof, so nothing was sent.");
  let call: { functionName: string; args?: readonly unknown[] };
  try {
    call = decodeFunctionData({ abi: v4PoolOracleAbi, data: t.data as Hex }) as typeof call;
  } catch {
    throw new NotBuildable("The site's answer isn't a price proof, so nothing was sent.");
  }
  if (call.functionName !== "post" && call.functionName !== "postWithRoot") throw new NotBuildable("The site's answer isn't a price proof, so nothing was sent.");
  const [first, , beneficiary] = (call.args ?? []) as [unknown, unknown, Address];
  if (typeof beneficiary !== "string" || beneficiary.toLowerCase() !== from.toLowerCase()) throw new NotBuildable("The site's proof would credit its fees to another address, so nothing was sent.");
  if (BigInt(t.value) !== 0n) throw new NotBuildable("A price proof sends no HYPE, and this one would, so nothing was sent.");
  const tau = call.functionName === "post" ? Number(first) : Number((first as { tau: number | bigint }).tau);
  if (tau !== want) throw new NotBuildable(`The site's proof is for second ${tau}, not second ${want}, so nothing was sent.`);
  return {
    to: getAddress(t.to),
    data: t.data as Hex,
    value: 0n,
    chainId: t.chainId,
    summary: { action: "postProof", text: `Post the price proof of second ${tau} for market ${market}; its proof fees to ${from}`, market, payees: [{ role: "beneficiary", address: from }] },
  };
}

/**
 * The unsigned transactions `w` becomes when `from` sends it. Only a listing reads the chain here (the factory's seed),
 * and only a price proof asks the API. A split tip is two donates, half each (the odd wei to DOWN).
 */
export async function unsignedFor(w: Write, from: Address, ctx: TxContext, client: ChainClient, deps: WriteDeps = {}): Promise<UnsignedTx[]> {
  switch (w.kind) {
    case "commitMint": {
      if (w.shown) {
        const kind = await chainKindOf(client, w.market, deps.known);
        if (kind !== w.shown) throw new NotBuildable(`This page showed ${KIND_WORD[w.shown]}, but on chain the market is ${KIND_WORD[kind]}, so nothing was sent.`);
      }
      const fee = boundedFee(await commitFeeOnChain(client, w.market, w.proofFee, deps.known));
      return [tx.commitMint(ctx, { market: w.market, side: w.side, value: w.gross + fee, recipient: w.recipient, refundTo: w.refundTo, ...(w.referrer ? { referrer: w.referrer } : {}) })];
    }
    case "commitRedeem": {
      const fee = boundedFee(await commitFeeOnChain(client, w.market, w.proofFee, deps.known));
      return [tx.commitRedeem(ctx, { market: w.market, side: w.side, shares: w.shares, recipient: w.recipient, refundTo: w.refundTo, ...(fee > 0n ? { proofFee: fee } : {}) })];
    }
    case "commitRedeemEpoch": {
      const fee = boundedFee(await commitFeeOnChain(client, w.market, w.proofFee, deps.known));
      return [tx.commitRedeemEpoch(ctx, { market: w.market, side: w.side, epoch: w.epoch, shares: w.shares, recipient: w.recipient, refundTo: w.refundTo, ...(fee > 0n ? { proofFee: fee } : {}) })];
    }
    case "prove": {
      if (!deps.prove) throw new NotBuildable("Price proofs come from the site's API, and this page can't reach it right now.");
      if (w.tau === null) throw new NotBuildable("No second is waiting for its price right now, so there is nothing to post.");
      const r = await deps.prove(w.market, from, w.tau);
      const t = proveTx(w.market, from, r.tx, w.tau);
      // a stored (or lost) second takes no post: the oracle would return early, and the post would pay nothing
      const reading = (await client.readContract({ address: t.to, abi: v4PoolOracleAbi, functionName: "readingAt", args: [w.tau] })) as readonly [number, number, bigint, Address];
      if (Number(reading[0]) === 1) throw new NotBuildable(`Second ${w.tau}'s price is proven already, so a post would pay nothing and nothing was sent.`);
      if (Number(reading[0]) === 2) throw new NotBuildable(`Second ${w.tau}'s price can no longer be proven, so nothing was sent.`);
      return [t];
    }
    case "convert":
      return [tx.convert(ctx, { market: w.market, side: w.side, epoch: w.epoch, amount: w.amount })];
    case "execute":
      return [tx.execute(ctx, { market: w.market, beneficiary: w.beneficiary ?? from, maxTickets: BigInt(w.max) })];
    case "poke":
      return [tx.poke(ctx, { market: w.market })];
    case "claim":
      if (!w.market) throw new NotBuildable("A claim names its market: each market pays what it owes.");
      return [tx.claim(ctx, { market: w.market, to: w.to })];
    case "donate": {
      if (w.side !== "both") return [tx.donate(ctx, { market: w.market, side: w.side, value: w.value })];
      const up = w.value / 2n;
      return [tx.donate(ctx, { market: w.market, side: 0, value: up }), tx.donate(ctx, { market: w.market, side: 1, value: w.value - up })];
    }
    case "createMarket": {
      const terms = await readListingTerms(client, ctx.deployment);
      if (!terms.live) throw new NotBuildable("This factory version takes no new listings.");
      const [upSalt, downSalt] = await listingSaltsFor(client, ctx.deployment, from, coinKey(w.coin));
      return [tx.createPoolMarket(ctx, { coin: w.coin, fee: w.fee, upSalt, downSalt, lister: from, seedWei: terms.seedWei })];
    }
    case "createV4Market": {
      if (!ctx.deployment.v4) throw new NotBuildable("This chain takes no Uniswap v4 listings.");
      if (!deps.seed) throw new NotBuildable("A v4 listing's price proof comes from the site's API, and this page can't reach it right now.");
      const terms = await readV4ListingTerms(client, ctx.deployment);
      if (!terms.live) throw new NotBuildable("This factory version takes no new listings.");
      const [s, salts] = await Promise.all([deps.seed(w.coin), listingSaltsFor(client, tx.v4ListingDeployment(ctx.deployment), from, coinKey(w.coin))]);
      const proof = seedProof(w.coin, s, Math.floor(Date.now() / 1000));
      return [tx.createV4Market(ctx, { coin: w.coin, upSalt: salts[0], downSalt: salts[1], lister: from, seedWei: terms.seedWei, proof })];
    }
    case "createFeedMarket": {
      const terms = await readListingTerms(client, ctx.deployment);
      if (!terms.live) throw new NotBuildable("This factory version takes no new listings.");
      const [upSalt, downSalt] = await listingSaltsFor(client, ctx.deployment, from, w.feedId);
      return [tx.createFeedMarket(ctx, { feedId: w.feedId, upSalt, downSalt, lister: from, seedWei: terms.seedWei })];
    }
    case "touch":
      throw new NotBuildable("A touch burns 1 unit of your own in-range position in the pool, from your wallet. Keepers do it for quiet pools.");
  }
}

/**
 * Builds `w` and verifies every transaction on chain: the payee guard's chain half. Only VerifiedTxs come back. A mint's
 * referrer is optional and binds only once, so a referrer the guard refuses (offline in the builder, or on chain) is
 * dropped and the mint is built and verified again without one: a bad ?ref= link never blocks a mint.
 * `droppedReferrer` tells whether that happened.
 */
export async function prepare(
  w: Write,
  from: Address,
  d: SagittaDeployment | null,
  known: readonly ChainView[],
  client: ChainClient | null,
  deps: Omit<WriteDeps, "known"> = {},
): Promise<VerifiedTx[]> {
  if (!d || !client) throw new NotTradable(CALLS[w.kind]);
  const ctx = contextFor(d, known);
  const build = async (x: Write) => {
    const txs = await unsignedFor(x, from, ctx, client, { ...deps, known });
    return Promise.all(txs.map((t) => verifyTx(client, ctx, t)));
  };
  try {
    return await build(w);
  } catch (e) {
    if (w.kind === "commitMint" && w.referrer && e instanceof PayeeRefused && e.payee.role === "referrer") return build({ ...w, referrer: null });
    throw e;
  }
}

/** Whether prepare() dropped `w`'s referrer (the payee guard refused it): the site then forgets the stored ?ref=. */
export function droppedReferrer(w: Write, txs: readonly VerifiedTx[]): boolean {
  return w.kind === "commitMint" && !!w.referrer && txs.length > 0 && !txs.some((t) => t.summary.payees.some((p) => p.role === "referrer"));
}

/** eth_call of a verified transaction from `from`; throws WouldRevert with the contract's error when it would revert. */
export async function simulate(client: ChainClient, from: Address, t: VerifiedTx): Promise<void> {
  const r = await simulateTx(client, from, t);
  if (!r.ok) throw new WouldRevert(r.error?.name ?? null, r.error?.args ?? [], r.message);
}

/** What pricing a burner's transaction reads: the site's read client (the public endpoints), with a plain address account. */
export type Pricer = Pick<PublicClient, "estimateGas" | "estimateFeesPerGas" | "getTransactionCount">;

/**
 * Hands one VerifiedTx to the connected wallet (`from` must be its account). Anything verifyTx did not return is
 * refused before the wallet sees it. The connector's own client sends it: an injected wallet signs in its popup, the
 * burner signs locally and sends the raw transaction through the site's transport (the public endpoints). The burner's
 * gas, fees and nonce are read first through `pricer`, so viem never falls back to eth_fillTransaction, which public
 * endpoints need not serve. Nothing here goes through the API.
 */
export async function sendVerified(config: Config, from: Address, t: VerifiedTx, pricer?: Pricer): Promise<Hash> {
  if (!isVerifiedTx(t)) throw new Error("Only a verified transaction goes to the wallet.");
  const connected = getAccount(config);
  if (!connected.address || connected.address.toLowerCase() !== from.toLowerCase()) throw new Error("The wallet changed since this was built. Tap again.");
  const w = wireTx(t);
  const tx = { to: w.to, data: w.data, value: BigInt(w.value), chainId: w.chainId };
  if (connected.connector?.id !== BURNER_ID || !pricer) return sendTransaction(config, tx);
  const [fees, gas, nonce] = await Promise.all([
    pricer.estimateFeesPerGas(),
    pricer.estimateGas({ account: from, to: w.to, data: w.data, value: tx.value }),
    pricer.getTransactionCount({ address: from, blockTag: "pending" }),
  ]);
  // the connector's own client, given the chain id too: wagmi's action would pass only a chain object, and viem asks
  // for eth_fillTransaction whenever the request carries no chain id
  // a price proof's post never spends more than a real one takes, whatever an estimate says
  if (t.summary.action === "postProof" && gas > MAX_PROOF_GAS) throw new NotBuildable("This price proof would cost far more gas than a real one, so nothing was sent.");
  const wallet = await getConnectorClient(config, { chainId: w.chainId });
  return viemSend(wallet, { account: wallet.account, chain: wallet.chain, ...tx, nonce, gas: (gas * 6n) / 5n, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas } as never);
}

/** A burner's sweep, priced: everything but the gas, with the nonce and fees set (so nothing falls back to eth_fillTransaction). */
export type Sweep = { readonly to: Address; readonly value: bigint; readonly gas: bigint; readonly nonce: number; readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint; readonly chainId: number };

/**
 * Why a sweep may not go to `to`, or null when it may: the payee guard's offline answer (the zero address, the core
 * contracts, the BurnVault, WHYPE, Multicall3, and every market the site has read with its tokens, source and coin).
 * A BurnVault or a market takes HYPE and never gives it back; WHYPE would credit the burner with WHYPE.
 */
export function sweepRefusal(to: Address, d: SagittaDeployment | null, known: readonly ChainView[]): string | null {
  if (/^0x0{40}$/i.test(to)) return "the zero address";
  return d ? contextFor(d, known).guard.why(to) : null;
}

/**
 * Checks `to` (offline, then on chain where a deployment and a client are given: Registry.isMarket, MarketFactory.isMarket
 * and a side token's market()) and prices the sweep of `balance` from `from`: gas, fees and the pending nonce through
 * `pricer`, keeping a 20% margin of the gas cost for the L1 data fee moving between estimate and inclusion.
 */
export async function planSweep(from: Address, to: Address, balance: bigint, chainId: number, pricer: Pricer, d: SagittaDeployment | null, known: readonly ChainView[], client: ChainClient | null): Promise<Sweep> {
  const why = sweepRefusal(to, d, known);
  if (why !== null) throw new PayeeRefused({ role: "to", address: to }, why);
  if (d && client) await verifyPayees(client, contextFor(d, known).guard, [{ role: "to", address: to }]);
  const [fees, gas, nonce] = await Promise.all([pricer.estimateFeesPerGas(), pricer.estimateGas({ account: from, to, value: 1n }), pricer.getTransactionCount({ address: from, blockTag: "pending" })]);
  const cost = (gas * fees.maxFeePerGas * 12n) / 10n;
  if (balance <= cost) throw new Error("Not enough HYPE in the burner to pay for the sweep.");
  return { to, value: balance - cost, gas, nonce, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, chainId };
}

/** Sends a planned sweep through the burner connector's own client, with the chain id, nonce, gas and fees all set. */
export async function sendSweep(config: Config, from: Address, s: Sweep): Promise<Hash> {
  const connected = getAccount(config);
  if (!connected.address || connected.address.toLowerCase() !== from.toLowerCase()) throw new Error("The wallet changed since this was priced. Tap again.");
  const wallet = await getConnectorClient(config, { chainId: s.chainId });
  return viemSend(wallet, { account: wallet.account, chain: wallet.chain, ...s } as never);
}

/**
 * The fast phase's waits before each receipt check, ms. Blocks land about every 0.1 s, so most receipts are in by the
 * first or second check. Seven checks of one call each in the first 10 s: fewer calls than the 4 s waiter makes in the
 * same time (a receipt, the block number, the transaction, then the block number and a receipt every 4 s).
 */
export const CONFIRM_FAST_MS: readonly number[] = [300, 500, 700, 1_000, 1_500, 2_000, 4_000];

/**
 * The receipt from checks after each of `waits`, or null when none has it. A check that fails (not mined yet, or an
 * endpoint resting after a rate limit) is a miss, and the next wait follows.
 */
export async function fastReceipt<R>(check: () => Promise<R>, waits: readonly number[] = CONFIRM_FAST_MS, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<R | null> {
  for (const ms of waits) {
    await sleep(ms);
    const r = await check().catch(() => null);
    if (r) return r;
  }
  return null;
}

/**
 * Waits for the receipt: a short fast phase first (CONFIRM_FAST_MS, about 10 s), then viem's waiter, polling no faster
 * than the site's floor and watching for a wallet's replacement of the transaction. A revert on chain throws.
 */
export async function confirm(config: Config, hash: Hash, chainId: number): Promise<void> {
  const receipt =
    (await fastReceipt(() => getTransactionReceipt(config, { hash, chainId }))) ??
    (await waitForTransactionReceipt(config, { hash, chainId, pollingInterval: POLL_MIN_MS }));
  if (receipt.status !== "success") throw new WouldRevert(null, [], "The transaction reverted on chain.");
}
