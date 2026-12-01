// MarketView and loadMarketView, SideView's `leverage` (L·other/own), and the account, ticket and owed reads the
// market page and the bag page make. A Sagitta market answers its own views, so this is typed reads over a viem
// PublicClient, batched through Multicall3. The oracle series and
// the venue come from the indexer (P2.2), and the category from names.ts.
//
// Platform-free: viem only. Every address comes from the caller.

import type { Address, Hex } from "viem";
import { marketAbi, marketFactoryAbi, registryAbi, sideTokenAbi, v4MarketFactoryAbi, v4StateRootsAbi } from "./abi";
import { type Read, type ReadClient, type ReadOptions, type Results, type SagittaDeployment, lower, pinned, readAll, read } from "./context";
import { feedId as feedIdOf } from "./listing";
import type { Consts, EpochPool } from "./market";
import { SIDES, type Side } from "./names";
import { freezeDueOf, poolId } from "./v4";
import type { PoolKey } from "@sagitta/config";
import { leverageNow, type KernelParams } from "./whatif";

/** IMarket.Status. */
export const MarketStatus = { Active: 0, Sunset: 1, Frozen: 2 } as const;
export type MarketStatus = (typeof MarketStatus)[keyof typeof MarketStatus];

/** IMarket.Kind: a ticket's kind. */
export const TicketKind = { Mint: 0, Redeem: 1 } as const;
export type TicketKind = (typeof TicketKind)[keyof typeof TicketKind];

type Pair<T> = readonly [T, T];

/** IMarket.Params: the implementation's immutables. */
export interface MarketParams {
  readonly registry: Address;
  readonly burnVault: Address;
  readonly weth: Address;
  readonly dust: bigint;
  readonly virtualShares: bigint;
  readonly virtualAssets: bigint;
  readonly minLiveSupply: bigint;
  readonly minMintFloor: bigint;
}

/** One market, as the board and the market page read it. Pairs are [UP, DOWN]. */
export interface MarketView {
  readonly address: Address;
  /**
   * 0 Pool (a coin's V3 pool), 1 Feed (a Chainlink proxy), 2 V4 (a graduated v4 pool's V4PoolOracle). A V4 market
   * settles with continuous participation (V4-21); kernelParams and the quotes read it from here.
   */
  readonly kind: 0 | 1 | 2;
  /** The V3 pool, the Chainlink proxy or the V4PoolOracle. */
  readonly source: Address;
  /** Pool and V4: the coin. Feed: null. */
  readonly coin: Address | null;
  /** Feed: the Registry's feed id ("SAGITTA.FEED" ‖ proxy). Pool: null. */
  readonly feedId: Hex | null;
  readonly factory: Address;
  readonly version: number;
  /** L, a clone arg (100 on every listing). */
  readonly leverage: bigint;
  readonly upOnRise: boolean;
  /** 0 Crypto (24/7), 1 Equity24x5. */
  readonly feedClass: 0 | 1;
  readonly minRedeem: bigint;
  readonly execBountyCap: bigint;
  readonly pushStipend: number;
  readonly status: MarketStatus;
  /** ETH in each pot, wei. */
  readonly pot: Pair<bigint>;
  /** Each side's supply in its current epoch's units, custody for pending redeems included. */
  readonly supply: Pair<bigint>;
  /** Current-epoch shares in custody for pending redeems. */
  readonly escrowShares: Pair<bigint>;
  /** Wei per share base unit times 1e36 (`nav(side)`), never 0. */
  readonly navE36: Pair<bigint>;
  /**
   * supply ≥ MIN_LIVE_SUPPLY (isLive). Pool and Feed: the side pays and receives moves. V4 (V4-21): the side plays at
   * full participation; below it a non-empty side still plays, at reduced size (whatif.ts participationWad).
   */
  readonly live: Pair<boolean>;
  /** Each side's current epoch (0 until its first roll). */
  readonly epoch: Pair<number>;
  /** Each side's current-epoch token. */
  readonly token: Pair<Address>;
  /** Each side's epoch-0 token (the listing's). */
  readonly token0: Pair<Address>;
  /**
   * The SideToken implementation its tokens clone: its factory's `sideImpl()` (each factory version deploys its own).
   * The payee guard predicts the market's later epoch tokens from it.
   */
  readonly sideImpl: Address;
  /** "Leverage now": L × other pot / own pot (Infinity on an empty own pot, NaN on two). */
  readonly leverageNow: Pair<number>;
  readonly params: MarketParams;
  /** Mint escrow, owed and accrued burn, wei. */
  readonly escrow: bigint;
  readonly totalOwed: bigint;
  readonly accruedBurn: bigint;
  /** The ticket queue: head ≤ id < tail are pending. */
  readonly head: bigint;
  readonly tail: bigint;
  readonly lastTickWad: bigint;
  /** The last applied reading's maturity time: a ticket is due once commitTime < lastTime. */
  readonly lastTime: number;
  readonly lastObs: number;
  readonly cursor: bigint;
  readonly retireTime: number;
  readonly retireAnchor: number;
  /** V4: the proof fee each commit pays outside Frozen (config().proofFee); 0 on Pool and Feed markets. */
  readonly proofFee: bigint;
  /** config().quote: WETH (Pool), native ETH = 0 (V4) or an allowlisted quote token; 0 for a Feed. */
  readonly quote: Address;
  /** V4: state().lastLossAt, the latest Lost's block time (0 before any); `cursor` holds the loss run's start. */
  readonly lastLossAt: number;
  /** V4: freezeDue(), from state(): a loss-run freeze is due and the market is not Frozen yet. */
  readonly freezeDue: boolean;
  /** Registry.mintGate, when the read was given the registry. */
  readonly gate?: { readonly open: boolean; readonly minMint: bigint };
}

/** The settlement constants of a view (SettleMath.Consts). */
export function settleConsts(v: Pick<MarketView, "params">): Consts {
  const p = v.params;
  return { virtualShares: p.virtualShares, virtualAssets: p.virtualAssets, dust: p.dust, minLiveSupply: p.minLiveSupply };
}

/** Whether a market settles with continuous participation: V4 markets (V4-21). Pool and Feed keep D-36's rule. */
export function isContinuous(v: { readonly kind?: MarketView["kind"] }): boolean {
  return v.kind === 2;
}

/** whatif.ts's KernelParams from the market itself (in place of PLACEHOLDER_PARAMS), V4's participation rule included. */
export function kernelParams(v: Pick<MarketView, "params" | "leverage"> & { readonly kind?: MarketView["kind"] }): KernelParams {
  return { leverage: v.leverage, ...settleConsts(v), ...(isContinuous(v) ? { continuous: true } : {}) };
}

export interface MarketReadOptions extends ReadOptions {
  /** Also read Registry.mintGate(market) in the same batch (the deployment's registry). */
  readonly registry?: Address;
}

function marketReads(market: Address) {
  return [
    read(market, marketAbi, "config"),
    read(market, marketAbi, "params"),
    read(market, marketAbi, "state"),
    read(market, marketAbi, "nav", [0]),
    read(market, marketAbi, "nav", [1]),
    read(market, marketAbi, "leverage"),
    read(market, marketAbi, "epoch", [0]),
    read(market, marketAbi, "epoch", [1]),
  ] as const;
}

const PER_MARKET = 8;

type MarketReadResults = Results<ReturnType<typeof marketReads>>;

function toView(market: Address, r: MarketReadResults, sideImpl: Address, gate?: readonly [boolean, bigint]): MarketView {
  const [cfg, params, s, navUp, navDown, lev, epUp, epDown] = r;
  const pot = [s.upPot, s.downPot] as const;
  const kind = cfg.kind as 0 | 1 | 2;
  const leverage = BigInt(lev);
  return {
    address: market,
    kind,
    source: cfg.source,
    coin: kind === 1 ? null : cfg.coin,
    feedId: kind === 1 ? (feedIdOf(cfg.source) as Hex) : null,
    factory: cfg.factory,
    version: cfg.version,
    leverage,
    upOnRise: cfg.upOnRise,
    feedClass: cfg.feedClass as 0 | 1,
    minRedeem: cfg.minRedeem,
    execBountyCap: cfg.execBountyCap,
    pushStipend: cfg.pushStipend,
    status: s.status as MarketStatus,
    pot,
    supply: [s.upSupply, s.downSupply],
    escrowShares: [s.upEscrowShares, s.downEscrowShares],
    navE36: [navUp, navDown],
    live: [s.upSupply >= params.minLiveSupply, s.downSupply >= params.minLiveSupply],
    epoch: [Number(epUp[0]), Number(epDown[0])],
    token: [epUp[1], epDown[1]],
    token0: [cfg.upToken, cfg.downToken],
    sideImpl,
    leverageNow: [leverageNow(pot[0], pot[1], leverage), leverageNow(pot[1], pot[0], leverage)],
    params: { ...params },
    escrow: s.escrow,
    totalOwed: s.totalOwed,
    accruedBurn: s.accruedBurn,
    head: s.head,
    tail: s.tail,
    lastTickWad: s.lastTickWad,
    lastTime: s.lastTime,
    lastObs: s.lastObs,
    cursor: BigInt(s.cursor),
    retireTime: s.retireTime,
    retireAnchor: s.retireAnchor,
    proofFee: BigInt(cfg.proofFee),
    quote: cfg.quote,
    lastLossAt: Number(s.lastLossAt),
    freezeDue: freezeDueOf({ kind, status: s.status, lastLossAt: Number(s.lastLossAt), runStart: kind === 2 ? Number(s.cursor) : 0 }),
    ...(gate ? { gate: { open: gate[0], minMint: gate[1] } } : {}),
  };
}

/**
 * Several markets' views (the board), all at one block: eight reads each, nine with the gate, in one Multicall3 call
 * up to BATCH_LIMIT reads (a bigger board splits, at one pinned block). Each market's `sideImpl` is the deployment's
 * when its factory is the deployment's factory; any other factory's is read in one more call.
 */
export async function readMarkets(client: ReadClient, markets: readonly Address[], o: MarketReadOptions = {}, d?: SagittaDeployment): Promise<MarketView[]> {
  if (markets.length === 0) return [];
  const registry = o.registry;
  const per = registry ? PER_MARKET + 1 : PER_MARKET;
  const calls: Read[] = markets.flatMap((m) => (registry ? [...marketReads(m), read(registry, registryAbi, "mintGate", [m])] : [...marketReads(m)]));
  const out = (await readAll(client, calls, o, d)) as unknown[];
  const rows = markets.map((_, i) => out.slice(i * per, (i + 1) * per));
  // The implementation is a factory immutable, so the extra read needs no pinned block.
  const impls = new Map<Address, Address>(d ? [[lower(d.core.factory), d.core.sideImpl]] : []);
  const unknown = [...new Set(rows.map((r) => lower((r[0] as MarketReadResults[0]).factory)))].filter((f) => !impls.has(f));
  if (unknown.length > 0) {
    const { blockNumber: _, ...latest } = o;
    const got = (await readAll(client, unknown.map((f) => read(f, marketFactoryAbi, "sideImpl")), latest, d)) as Address[];
    unknown.forEach((f, i) => impls.set(f, got[i]!));
  }
  return markets.map((m, i) => {
    const r = rows[i]!;
    const cfg = r[0] as MarketReadResults[0];
    return toView(m, r.slice(0, PER_MARKET) as unknown as MarketReadResults, impls.get(lower(cfg.factory))!, registry ? (r[PER_MARKET] as readonly [boolean, bigint]) : undefined);
  });
}

/** One market's view, in one Multicall3 call (two when its factory is not the deployment's). */
export async function readMarket(client: ReadClient, market: Address, o: MarketReadOptions = {}, d?: SagittaDeployment): Promise<MarketView> {
  return (await readMarkets(client, [market], o, d))[0]!;
}

/** One epoch of one side (IMarket.EpochInfo). A closed epoch keeps its conversion pool; the current one has 0, 0. */
export interface EpochInfo extends EpochPool {
  readonly epoch: number;
  readonly token: Address;
}

/** Every epoch of `side`, 0 through `current` (read when not given, at the same pinned block as the epochs). */
export async function readEpochs(client: ReadClient, market: Address, side: Side, current?: number, o: ReadOptions = {}, d?: SagittaDeployment): Promise<EpochInfo[]> {
  const at = current === undefined ? await pinned(client, o) : o;
  const cur = current ?? Number((await client.readContract({ address: market, abi: marketAbi, functionName: "epoch", args: [side], blockNumber: at.blockNumber }))[0]);
  const ids = Array.from({ length: cur + 1 }, (_, e) => e);
  const out = (await readAll(client, ids.map((e) => read(market, marketAbi, "epochInfo", [side, BigInt(e)])), at, d)) as { token: Address; rest: bigint; claim: bigint }[];
  return out.map((x, e) => ({ epoch: e, token: x.token, rest: x.rest, claim: x.claim }));
}

/** Both sides' epochs, [UP, DOWN], at one block (pass the view's own block to match it). */
export async function readAllEpochs(client: ReadClient, v: Pick<MarketView, "address" | "epoch">, o: ReadOptions = {}, d?: SagittaDeployment): Promise<[EpochInfo[], EpochInfo[]]> {
  if (v.epoch[0] === 0 && v.epoch[1] === 0) {
    const [up, down] = await readAll(client, [read(v.address, marketAbi, "epochInfo", [0, 0n]), read(v.address, marketAbi, "epochInfo", [1, 0n])] as const, o, d);
    return [[{ epoch: 0, token: up.token, rest: up.rest, claim: up.claim }], [{ epoch: 0, token: down.token, rest: down.rest, claim: down.claim }]];
  }
  const at = await pinned(client, o);
  const [up, down] = await Promise.all(SIDES.map((s) => readEpochs(client, v.address, s, v.epoch[s], at, d)));
  return [up!, down!];
}

/** IMarket.Ticket, with its id and where it stands. */
export interface PendingTicket {
  readonly id: bigint;
  readonly recipient: Address;
  readonly commitTime: number;
  readonly side: Side;
  readonly kind: TicketKind;
  readonly referred: boolean;
  readonly anchor: number;
  /** Mint: gross wei in escrow. Redeem: shares in custody, in `epoch`'s units. */
  readonly amount: bigint;
  readonly refundTo: Address;
  /** Redeem: the epoch of the shares in custody. Mint: 0. */
  readonly epoch: number;
  /** V4: the commit paid the proof fee (held in escrow until its reading applies; forfeited if its target is Lost). */
  readonly feePaid: boolean;
  /**
   * `waiting`: no reading after its commit has applied yet. `due`: matured, it executes at its own reading (Normal).
   * `forced`: the market froze before it matured, so it settles Forced (a mint refunds Unmatured, a redeem pays the
   * frozen NAV).
   */
  readonly maturity: "waiting" | "due" | "forced";
}

type RawTicket = { recipient: Address; commitTime: number; side: number; kind: number; referred: boolean; anchor: number; amount: bigint; refundTo: Address; epoch: number; feePaid?: boolean };

function toTicket(id: bigint, t: RawTicket, matured: boolean, frozen: boolean): PendingTicket {
  return {
    id,
    recipient: t.recipient,
    commitTime: t.commitTime,
    side: t.side as Side,
    kind: t.kind as TicketKind,
    referred: t.referred,
    anchor: t.anchor,
    amount: t.amount,
    refundTo: t.refundTo,
    epoch: t.epoch,
    feePaid: t.feePaid ?? false,
    maturity: matured ? "due" : frozen ? "forced" : "waiting",
  };
}

/**
 * The pending tickets from `fromId` (default: the head), at most `max` (the Market returns at most 256), with each
 * one's maturity: two batched calls at one pinned block, so a ticket executed in between never reads as waiting.
 */
export async function readTickets(
  client: ReadClient,
  market: Address,
  q: { readonly fromId?: bigint; readonly max?: bigint } = {},
  o: ReadOptions = {},
  d?: SagittaDeployment,
): Promise<PendingTicket[]> {
  const at = await pinned(client, o);
  const [[firstId, entries], status] = await readAll(
    client,
    [read(market, marketAbi, "tickets", [q.fromId ?? 0n, q.max ?? 256n]), read(market, marketAbi, "status")] as const,
    at,
    d,
  );
  if (entries.length === 0) return [];
  const ids = entries.map((_, i) => firstId + BigInt(i));
  const matured = (await readAll(client, ids.map((id) => read(market, marketAbi, "matured", [id])), at, d)) as boolean[];
  const frozen = status === MarketStatus.Frozen;
  return entries.map((t, i) => toTicket(ids[i]!, t, matured[i]!, frozen));
}

/** One ticket: its entry, whether it is still pending, and its maturity. */
export async function readTicket(client: ReadClient, market: Address, id: bigint, o: ReadOptions = {}, d?: SagittaDeployment): Promise<{ ticket: PendingTicket; pending: boolean }> {
  const [[entry, pending], matured, status] = await readAll(
    client,
    [read(market, marketAbi, "ticket", [id]), read(market, marketAbi, "matured", [id]), read(market, marketAbi, "status")] as const,
    o,
    d,
  );
  return { ticket: toTicket(id, entry, matured, status === MarketStatus.Frozen), pending };
}

/** What `account` is owed (bounties, referral fees, failed pushes, quarantined principal) on each market. */
export async function readOwed(client: ReadClient, markets: readonly Address[], account: Address, o: ReadOptions = {}, d?: SagittaDeployment): Promise<Map<Address, bigint>> {
  const out = (await readAll(client, markets.map((m) => read(m, marketAbi, "owed", [account])), o, d)) as bigint[];
  return new Map(markets.map((m, i) => [m, out[i]!]));
}

/** IMarket.MintPreview: the execution of a mint on current storage (a refund it predicts is flagged, shares 0). */
export interface MintPreview {
  readonly open: boolean;
  readonly fee: bigint;
  readonly net: bigint;
  readonly shares: bigint;
  readonly navE36: bigint;
  readonly referrer: Address;
  readonly revives: boolean;
  readonly belowLive: boolean;
  readonly zeroShares: boolean;
  readonly supplyCap: boolean;
  readonly rolls: boolean;
  readonly epoch: number;
}

/** IMarket.RedeemPreview. */
export interface RedeemPreview {
  readonly gross: bigint;
  readonly fee: bigint;
  readonly payout: bigint;
  readonly navE36: bigint;
  readonly meetsMinimum: boolean;
}

export async function readMintPreview(client: ReadClient, market: Address, side: Side, gross: bigint, recipient: Address, o: ReadOptions = {}): Promise<MintPreview> {
  const p = await client.readContract({ address: market, abi: marketAbi, functionName: "previewMint", args: [side, gross, recipient], blockNumber: o.blockNumber });
  return { ...p };
}

export async function readRedeemPreview(client: ReadClient, market: Address, side: Side, shares: bigint, o: ReadOptions = {}): Promise<RedeemPreview> {
  const p = await client.readContract({ address: market, abi: marketAbi, functionName: "previewRedeem", args: [side, shares], blockNumber: o.blockNumber });
  return { ...p };
}

/** What convert(side, epoch, amount) would mint now, in the current epoch's units. */
export async function readConvertPreview(client: ReadClient, market: Address, side: Side, epoch: number, amount: bigint, o: ReadOptions = {}): Promise<bigint> {
  return client.readContract({ address: market, abi: marketAbi, functionName: "previewConvert", args: [side, BigInt(epoch), amount], blockNumber: o.blockNumber });
}

/** A holding of one side, across its epochs. */
export interface SidePosition {
  /** Current-epoch shares. */
  readonly shares: bigint;
  /** What the current-epoch shares redeem for now, net of the fee (accountSnapshot's payout). */
  readonly payout: bigint;
  /** Older epochs' tokens the account still holds, with what each converts to now (previewConvert). */
  readonly old: readonly { readonly epoch: number; readonly token: Address; readonly balance: bigint; readonly converted: bigint }[];
  /** shares + every old balance's conversion: the position in current units. */
  readonly totalShares: bigint;
}

/** IMarket.AccountSnapshot, extended across epochs. */
export interface AccountView {
  readonly market: Address;
  readonly account: Address;
  readonly owed: bigint;
  readonly referrer: Address;
  readonly sides: Pair<SidePosition>;
}

/**
 * `account` on one market: owed, referrer and both sides' holdings. accountSnapshot covers the current epochs; older
 * epochs' tokens (after a roll) are read and converted too, so a holder sees everything they own. Every batch reads
 * at one pinned block.
 */
export async function readAccount(client: ReadClient, market: Address, account: Address, o: ReadOptions = {}, d?: SagittaDeployment): Promise<AccountView> {
  const at = await pinned(client, o);
  const [snap, [epUp], [epDown]] = await readAll(
    client,
    [read(market, marketAbi, "accountSnapshot", [account]), read(market, marketAbi, "epoch", [0]), read(market, marketAbi, "epoch", [1])] as const,
    at,
    d,
  );
  const cur = [Number(epUp), Number(epDown)] as const;
  const old: [SidePosition["old"], SidePosition["old"]] = [[], []];
  if (cur[0] > 0 || cur[1] > 0) {
    const all = await Promise.all(SIDES.map((s) => (cur[s] > 0 ? readEpochs(client, market, s, cur[s], at, d) : Promise.resolve([] as EpochInfo[]))));
    const closed = SIDES.flatMap((s) => all[s]!.filter((e) => e.epoch < cur[s]).map((e) => ({ side: s, e })));
    const balances = (await readAll(client, closed.map(({ e }) => read(e.token, sideTokenAbi, "balanceOf", [account])), at, d)) as bigint[];
    const held = closed.map((c, i) => ({ ...c, balance: balances[i]! })).filter((c) => c.balance > 0n);
    const converted = (await readAll(client, held.map(({ side, e, balance }) => read(market, marketAbi, "previewConvert", [side, BigInt(e.epoch), balance])), at, d)) as bigint[];
    held.forEach((h, i) => (old[h.side] as SidePosition["old"][number][]).push({ epoch: h.e.epoch, token: h.e.token, balance: h.balance, converted: converted[i]! }));
  }
  const side = (s: Side, shares: bigint, payout: bigint): SidePosition => ({
    shares,
    payout,
    old: old[s],
    totalShares: old[s].reduce((t, x) => t + x.converted, shares),
  });
  return {
    market,
    account,
    owed: snap.owed,
    referrer: snap.referrer,
    sides: [side(0, snap.upShares, snap.upPayout), side(1, snap.downShares, snap.downPayout)],
  };
}

/** IMarket.Work: the keeper's work list for one market. */
export interface Work {
  readonly executable: boolean;
  readonly readingReady: boolean;
  readonly lost: boolean;
  readonly silent: boolean;
  readonly retirable: boolean;
  readonly barrier: number;
  readonly accruedBurn: bigint;
}

/** needsWork() on each market, in one batch. */
export async function readWork(client: ReadClient, markets: readonly Address[], o: ReadOptions = {}, d?: SagittaDeployment): Promise<Map<Address, Work>> {
  const out = (await readAll(client, markets.map((m) => read(m, marketAbi, "needsWork")), o, d)) as Work[];
  return new Map(markets.map((m, i) => [m, { ...out[i]! }]));
}

/** What a listing needs to know before it is built: MarketFactory's seed, version and limits, and whether it lists. */
export interface ListingTerms {
  readonly factory: Address;
  /** The exact value createPoolMarket and createFeedMarket take (2·DUST). */
  readonly seedWei: bigint;
  readonly version: number;
  /** Registry.isLiveFactory: the version takes listings. */
  readonly live: boolean;
  readonly minCardinality: number;
  readonly sideImpl: Address;
  /** Registry.listingNonce of `listingKey`, when one was asked for: how many markets list on that coin or feed. */
  readonly nonce?: number;
}

/** The deployment factory's listing terms, in one batch (with the listing key's nonce when given). */
export async function readListingTerms(client: ReadClient, d: SagittaDeployment, q: { readonly listingKey?: Hex } = {}, o: ReadOptions = {}): Promise<ListingTerms> {
  const f = d.core.factory;
  const base = [
    read(f, marketFactoryAbi, "seedWei"),
    read(f, marketFactoryAbi, "version"),
    read(d.core.registry, registryAbi, "isLiveFactory", [f]),
    read(f, marketFactoryAbi, "minCardinality"),
    read(f, marketFactoryAbi, "sideImpl"),
  ] as const;
  const out = (await readAll(client, q.listingKey ? [...base, read(d.core.registry, registryAbi, "listingNonce", [q.listingKey])] : base, o, d)) as unknown[];
  const [seedWei, version, live, minCardinality, sideImpl] = out as [bigint, number, boolean, number, Address];
  return { factory: f, seedWei, version, live, minCardinality, sideImpl, ...(q.listingKey ? { nonce: out[5] as number } : {}) };
}

/** Version 2's listing terms: the V4MarketFactory's seed and version, and whether the Registry takes its listings. */
export async function readV4ListingTerms(client: ReadClient, d: SagittaDeployment, o: ReadOptions = {}): Promise<Omit<ListingTerms, "minCardinality">> {
  if (!d.v4) throw new Error("this deployment has no v4 factory");
  const f = d.v4.factory;
  const [seedWei, version, live] = (await readAll(
    client,
    [read(f, v4MarketFactoryAbi, "seedWei"), read(f, v4MarketFactoryAbi, "version"), read(d.core.registry, registryAbi, "isLiveFactory", [f])] as const,
    o,
    d,
  )) as [bigint, number, boolean];
  return { factory: f, seedWei, version: Number(version), live, sideImpl: d.v4.sideImpl };
}

/** Where a v4 listing of a coin goes: its pool key, the pool's id and oracle (deployed or not), and the quote. */
export interface V4Listing {
  readonly key: PoolKey;
  readonly poolId: Hex;
  /** V4StateRoots.poolOracle(key): the pool's V4PoolOracle, deployed by the first listing on the pool. */
  readonly oracle: Address;
  /** A Registry pin or an earlier listing's binding named the pool (else the coin's Pons V2 record did). */
  readonly designated: boolean;
  /** The other currency: address(0) for native ETH, else the allowlisted quote token. */
  readonly quote: Address;
}

/**
 * V4MarketFactory.canonicalV4(coin): the pool a v4 listing of `coin` reads (a pinned or bound pool, else the coin's
 * graduated Pons V2 pool), with its oracle from V4StateRoots. Throws the factory's refusal (NotGraduated, NoPool,
 * HookNotRegistered, BadPin, ...) when the coin can't list on v4.
 */
export async function readV4Listing(client: ReadClient, d: SagittaDeployment, coin: Address, o: ReadOptions = {}): Promise<V4Listing> {
  if (!d.v4) throw new Error("this deployment has no v4 factory");
  const f = d.v4.factory;
  const at = o.blockNumber === undefined ? {} : { blockNumber: o.blockNumber };
  // one call each, so a refusal comes back as the factory's own error (revertOf names it)
  const [k, designated] = (await client.readContract({ address: f, abi: v4MarketFactoryAbi, functionName: "canonicalV4", args: [coin], ...at })) as readonly [PoolKey, boolean];
  const key: PoolKey = { currency0: k.currency0, currency1: k.currency1, fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: k.hooks };
  const roots = (await client.readContract({ address: f, abi: v4MarketFactoryAbi, functionName: "roots", ...at })) as Address;
  const oracle = (await client.readContract({ address: roots, abi: v4StateRootsAbi, functionName: "poolOracle", args: [key], ...at })) as Address;
  const quote = lower(key.currency0) === lower(coin) ? key.currency1 : key.currency0;
  return { key, poolId: poolId(key), oracle, designated, quote };
}
