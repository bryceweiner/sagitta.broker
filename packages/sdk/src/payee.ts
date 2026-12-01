// The payee guard (open item P2.1, core.md §5.1 and impl-notes fix rounds 2 and 4): before a transaction is built, refuse
// a recipient, refundTo, referrer, claim `to` or beneficiary that can never act on what it is paid.
//
// Market._badAccount refuses a fixed list on chain: zero, the market itself, its epoch-0 tokens, every later epoch's
// token it deployed and the next one's address, its source and coin, the factory, the Registry, the BurnVault,
// Multicall3, WETH, and the Market's code: the implementation (a router) and its four facets, which the guard refuses
// too when the deployment record names them. It cannot cheaply refuse *another* market or that market's side tokens
// (that would need a Registry read on the claim path). A mint to one strands the shares; a redeem, claim or bounty to
// one becomes `owed` nobody can claim. So the SDK refuses, offline, everything the deployment record and the indexer's
// market list name, plus each known market's epoch tokens up to EPOCH_LOOKAHEAD epochs ahead (predicted: they have no
// code yet); and, where the chain is reachable, any address the Registry or the factory reports as a market, or whose
// `market()` getter names one. The chain half fails closed: only a revert or an empty or undecodable reply to `market()`
// counts as "not a side token"; a read that did not answer (a rate limit, a timeout, a failed batch) throws.
//
// On Elysium the record also names the relay: the SignerSet and every relayed feed it lists (the HYPE/USD display feed
// and the launch feeds). None has a receive(), so a payment to one would stay owed for good; the guard refuses each
// offline, and the chain half refuses any address whose owner() is the SignerSet (every relayed feed's owner, a feed
// listed after the record included), failing closed the same way. It names the burn's contracts too: V4StateRoots and
// the modules the BurnVault's launch setup set (the house pool's V4PoolOracle, V4BurnPrice and V4Burner), none of which
// has a receive(); the guard refuses each offline.
//
// Platform-free: viem only.

import { type Address, type Hex, concat, getCreate2Address, keccak256 } from "viem";
import { marketFactoryAbi, registryAbi, relayedFeedAbi, sideTokenAbi } from "./abi";
import { type ReadClient, type ReadOptions, type SagittaDeployment, ZERO_ADDRESS, lower, read, readAllSettled } from "./context";
import { epochSalt } from "./listing";
import { SIDE_WORDS, type Side } from "./names";
import type { MarketView } from "./views";

/** How far past a side's known epoch the guard predicts its tokens' addresses. Rolls are rare (2^127 shares each). */
export const EPOCH_LOOKAHEAD = 8;

/** Which argument of a call pays the address. */
export type PayeeRole = "recipient" | "refundTo" | "referrer" | "to" | "beneficiary";

export interface Payee {
  readonly role: PayeeRole;
  readonly address: Address;
}

/** A payee the guard refuses: what it is and which argument named it. */
export class PayeeRefused extends Error {
  override readonly name = "PayeeRefused";
  constructor(
    readonly payee: Payee,
    readonly why: string,
  ) {
    super(`refused ${payee.role} ${payee.address}: it is ${why}, so it could never claim what it is paid`);
  }
}

/** A transaction's target is not a market the Registry knows. */
export class UnknownMarket extends Error {
  override readonly name = "UnknownMarket";
  constructor(readonly market: Address) {
    super(`${market} is not a market the Registry knows`);
  }
}

/** A market the caller knows of (normally from the indexer). */
export interface KnownMarket {
  readonly market: Address;
  /** Its side tokens, every epoch the indexer has seen (epoch 0's included). */
  readonly tokens?: readonly Address[];
  /** Its V3 pool or Chainlink proxy. */
  readonly source?: Address;
  /** Pool: its coin. */
  readonly coin?: Address | null;
  /** Each side's current epoch, [UP, DOWN] (default 0, 0): tokens are predicted from there up to the lookahead. */
  readonly epochs?: readonly [number, number];
  /** The SideToken implementation its epoch tokens clone (default: the deployment's `core.sideImpl`). */
  readonly sideImpl?: Address;
}

/** Solady LibClone's init code for a clone with empty immutable args (SideTokenClones.initCode): 55 bytes. */
export function sideTokenInitCode(implementation: Address): Hex {
  return concat(["0x61002d3d81600a3d39f3363d3d373d3d3d363d73", lower(implementation, "implementation"), "0x5af43d82803e903d91602b57fd5bf3"]);
}

const initHashes = new Map<Address, Hex>();

/** SideTokenClones.initCodeHash (MarketFactory.sideTokenInitCodeHash). */
export function sideTokenInitCodeHash(implementation: Address): Hex {
  const k = lower(implementation, "implementation");
  let h = initHashes.get(k);
  if (!h) initHashes.set(k, (h = keccak256(sideTokenInitCode(k))));
  return h;
}

/** SideTokenClones.predict: the clone of `implementation` that `deployer` deploys with `salt` (checksummed). */
export function sideTokenAddress(implementation: Address, salt: Hex, deployer: Address): Address {
  return getCreate2Address({ from: deployer, salt, bytecodeHash: sideTokenInitCodeHash(implementation) });
}

/** The address of `market`'s epoch-n token of `side` (n ≥ 1; epoch 0's are the listing's own, in the clone args). */
export function epochTokenAddress(market: Address, sideImpl: Address, side: Side, n: number): Address {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`epoch ${n}: only epochs from 1 on are deployed by the market`);
  return sideTokenAddress(sideImpl, epochSalt(side, BigInt(n)) as Hex, market);
}

export interface PayeeGuardOptions {
  readonly markets?: readonly KnownMarket[];
  /** More addresses to refuse, each with what it is. */
  readonly refuse?: readonly { readonly address: Address; readonly why: string }[];
  readonly lookahead?: number;
}

/** viem's errors that mean the call itself answered: it reverted, or returned nothing or bytes that do not decode. */
const ANSWERED = new Set([
  "ExecutionRevertedError", // the node's revert (code 3, or geth's -32000 "execution reverted" for an empty revert)
  "RawContractError", // a failed call inside a Multicall3 batch that itself succeeded
  "ContractFunctionZeroDataError", // no code at the address, or an empty return
  "AbiDecodingZeroDataError",
  "AbiDecodingDataSizeTooSmallError",
]);

/**
 * Whether a failed read of `functionName` is the address's own answer (a revert, no data, undecodable data) rather
 * than a read that never reached it (HTTP 429, a timeout, an RPC error, a Multicall3 batch that failed as a whole).
 * Matched by viem's error names along the `cause` chain, so a client built on another copy of viem works too.
 */
export function isCallAnswer(e: unknown, functionName: string): boolean {
  for (let x: unknown = e, depth = 0; x && typeof x === "object" && depth < 16; x = (x as { cause?: unknown }).cause, depth++) {
    const err = x as { name?: unknown; functionName?: unknown };
    // A ContractFunctionExecutionError of another function (aggregate3) is a whole batch that failed.
    if (err.name === "ContractFunctionExecutionError" && err.functionName !== functionName) return false;
    if (typeof err.name === "string" && ANSWERED.has(err.name)) return true;
  }
  return false;
}

/** An offline payee check: the deployment record, the known markets and their predicted epoch tokens. */
export interface PayeeGuard {
  readonly deployment: SagittaDeployment;
  /** What the address is, when it may not be paid; null when it may. `market` adds that market's own addresses. */
  why(address: Address, market?: Address): string | null;
  /** Throws PayeeRefused when the guard refuses the payee. */
  check(payee: Payee, market?: Address): void;
  /** This guard, also knowing these markets. */
  with(markets: readonly KnownMarket[]): PayeeGuard;
}

function marketEntries(k: KnownMarket, sideImpl: Address, lookahead: number): [Address, string][] {
  const m = lower(k.market, "market");
  const out: [Address, string][] = [[m, "a Sagitta market"]];
  for (const t of k.tokens ?? []) out.push([lower(t, "token"), `a side token of market ${m}`]);
  if (k.source) out.push([lower(k.source, "source"), `the price source of market ${m}`]);
  if (k.coin) out.push([lower(k.coin, "coin"), `the coin of market ${m}`]);
  const impl = k.sideImpl ?? sideImpl;
  for (const s of [0, 1] as const) {
    const top = (k.epochs?.[s] ?? 0) + lookahead;
    for (let n = 1; n <= top; n++) out.push([lower(epochTokenAddress(m, impl, s, n)), `market ${m}'s epoch-${n} ${SIDE_WORDS[s]} token`]);
  }
  return out;
}

/**
 * The offline guard. It refuses the zero address, every core contract and WETH of the deployment (Multicall3 too when
 * the deployment names it), and for each known market: the market, its tokens, its source and coin, and each side's
 * epoch tokens up to `lookahead` epochs past the known one. A transaction's own market is added on the fly.
 */
export function payeeGuard(deployment: SagittaDeployment, o: PayeeGuardOptions = {}): PayeeGuard {
  const lookahead = o.lookahead ?? EPOCH_LOOKAHEAD;
  const base = new Map<Address, string>();
  const add = (a: Address, why: string) => {
    const k = lower(a);
    if (!base.has(k)) base.set(k, why);
  };
  add(ZERO_ADDRESS, "the zero address");
  const c = deployment.core;
  add(c.registry, "Sagitta's Registry");
  add(c.factory, "Sagitta's MarketFactory");
  add(c.marketImpl, "the Market implementation");
  for (const f of c.marketFacets ?? []) add(f, "a facet of the Market implementation");
  add(c.sideImpl, "the SideToken implementation");
  add(c.burnVault, "Sagitta's BurnVault");
  add(c.timelock, "Sagitta's timelock");
  add(deployment.weth, "WHYPE (a push into it would be lost)");
  if (deployment.multicall3) add(deployment.multicall3, "Multicall3");
  if (deployment.relay) {
    add(deployment.relay.signerSet, "Sagitta's SignerSet");
    for (const f of deployment.relay.feeds) add(f, "a relayed price feed of Sagitta's SignerSet");
  }
  if (deployment.burn) {
    const b = deployment.burn;
    if (b.stateRoots) add(b.stateRoots, "Sagitta's V4StateRoots");
    if (b.oracle) add(b.oracle, "the burn's pool oracle (V4PoolOracle)");
    if (b.priceSource) add(b.priceSource, "the burn's price source (V4BurnPrice)");
    if (b.burner) add(b.burner, "the burn's burner (V4Burner)");
  }
  for (const r of o.refuse ?? []) add(r.address, r.why);
  const known = new Map<Address, KnownMarket>();
  for (const k of o.markets ?? []) {
    known.set(lower(k.market, "market"), k);
    for (const [a, why] of marketEntries(k, c.sideImpl, lookahead)) add(a, why);
  }

  const own = new Map<Address, Map<Address, string>>();
  const ownOf = (market: Address) => {
    const m = lower(market, "market");
    let e = own.get(m);
    if (!e) {
      // A known market's own entry carries its implementation (another factory version's) and its epochs.
      const k = known.get(m);
      e = new Map(marketEntries({ market: m, ...(k?.sideImpl ? { sideImpl: k.sideImpl } : {}), ...(k?.epochs ? { epochs: k.epochs } : {}) }, c.sideImpl, lookahead));
      e.set(m, "this market");
      own.set(m, e);
    }
    return e;
  };

  const guard: PayeeGuard = {
    deployment,
    why(address, market) {
      const a = lower(address, "payee");
      return base.get(a) ?? (market ? (ownOf(market).get(a) ?? null) : null);
    },
    check(payee, market) {
      const why = guard.why(payee.address, market);
      if (why !== null) throw new PayeeRefused(payee, why);
    },
    with(markets) {
      return payeeGuard(deployment, { ...o, markets: [...(o.markets ?? []), ...markets] });
    },
  };
  return guard;
}

/**
 * The guard, then the chain: every payee is checked offline, and then, in two batched calls, refused when the
 * Registry or the factory reports it as a market (Registry.isMarket, MarketFactory.isMarket) or when its `market()`
 * getter names one (a side token of any epoch of any market). With `market`, the transaction's target must be a
 * market the Registry knows (UnknownMarket otherwise). Fails closed: a Registry or factory read that does not answer
 * throws, and so does a `market()` probe that failed for any reason but the address's own answer (isCallAnswer).
 */
export async function verifyPayees(
  client: ReadClient,
  guard: PayeeGuard,
  payees: readonly Payee[],
  o: ReadOptions & { readonly market?: Address } = {},
): Promise<void> {
  for (const p of payees) guard.check(p, o.market);
  const d = guard.deployment;
  const { registry, factory } = d.core;
  const signerSet = d.relay ? lower(d.relay.signerSet, "signer set") : null;
  const unique = [...new Map(payees.map((p) => [lower(p.address), p])).values()];
  const target = o.market ? [read(registry, registryAbi, "isMarket", [o.market])] : [];
  // per payee: the two market lists, its market() getter, and on Elysium its owner() (a relayed feed's is the SignerSet)
  const per = signerSet ? 4 : 3;
  const probes = unique.flatMap((p) => [
    read(registry, registryAbi, "isMarket", [p.address]),
    read(factory, marketFactoryAbi, "isMarket", [p.address]),
    read(p.address, sideTokenAbi, "market"),
    ...(signerSet ? [read(p.address, relayedFeedAbi, "owner")] : []),
  ]);
  const out = await readAllSettled(client, [...target, ...probes], o, d);
  const answer = (i: number, what: string): boolean => {
    const r = out[i]!;
    if (!r.ok) throw new Error(`payee check: ${what} did not answer`, { cause: r.error });
    return r.value as boolean;
  };
  if (o.market && !answer(0, "Registry.isMarket")) throw new UnknownMarket(o.market);
  const named: { payee: Payee; market: Address }[] = [];
  unique.forEach((p, i) => {
    const at = target.length + per * i;
    if (answer(at, "Registry.isMarket")) throw new PayeeRefused(p, "a Sagitta market (Registry.isMarket)");
    if (answer(at + 1, "MarketFactory.isMarket")) throw new PayeeRefused(p, "a Sagitta market (MarketFactory.isMarket)");
    if (signerSet) {
      const owner = out[at + 3]!;
      // A revert or an empty reply: no owner() at all. Anything else is a read that did not answer.
      if (!owner.ok && !isCallAnswer(owner.error, "owner")) throw new Error(`payee check: ${p.address}.owner() did not answer`, { cause: owner.error });
      if (owner.ok && typeof owner.value === "string" && lower(owner.value) === signerSet) throw new PayeeRefused(p, "a relayed price feed of Sagitta's SignerSet (its owner())");
    }
    const m = out[at + 2]!;
    if (!m.ok) {
      // A revert or an empty reply: not a side token. Anything else is a read that did not answer.
      if (!isCallAnswer(m.error, "market")) throw new Error(`payee check: ${p.address}.market() did not answer`, { cause: m.error });
      return;
    }
    if (typeof m.value === "string" && lower(m.value) !== ZERO_ADDRESS) named.push({ payee: p, market: m.value as Address });
  });
  if (named.length === 0) return;
  const second = await readAllSettled(
    client,
    named.flatMap((n) => [read(registry, registryAbi, "isMarket", [n.market]), read(factory, marketFactoryAbi, "isMarket", [n.market])]),
    o,
    d,
  );
  named.forEach((n, i) => {
    const [r, f] = [second[2 * i]!, second[2 * i + 1]!];
    if (!r.ok || !f.ok) throw new Error(`payee check: the market ${n.market} that ${n.payee.address} names did not answer`);
    if (r.value || f.value) throw new PayeeRefused(n.payee, `a side token of market ${lower(n.market)}`);
  });
}

/** Whether the address is a Sagitta market on chain (Registry.isMarket). */
export async function isSagittaMarket(client: ReadClient, d: SagittaDeployment, address: Address, o: ReadOptions = {}): Promise<boolean> {
  return client.readContract({ address: d.core.registry, abi: registryAbi, functionName: "isMarket", args: [address], blockNumber: o.blockNumber });
}

/**
 * A MarketView as a KnownMarket: the market, its epoch-0 and current tokens, its source and coin, its epochs and the
 * SideToken implementation its factory clones.
 */
export function knownMarketOf(v: Pick<MarketView, "address" | "token" | "token0" | "source" | "coin" | "epoch" | "sideImpl">): KnownMarket {
  return { market: v.address, tokens: [...v.token0, ...v.token], source: v.source, coin: v.coin, epochs: [v.epoch[0], v.epoch[1]], sideImpl: v.sideImpl };
}
