// Live state straight from the chain, only where freshness matters (owner, 2026-11-07): the open market's pots, NAV,
// queue and status, and the visitor's own holdings before a commit. Everything else comes from the API. @sagitta/sdk's
// views over a viem PublicClient on the site's transport (the network's public endpoints, called from the visitor's
// browser: wallet/chain.ts), each batch one Multicall3 call at one pinned block. Pots, supplies, NAVs, queues, tickets,
// balances, epochs and owed HYPE are the markets' own storage. No price is read here: the oracle series and spot come
// from the API (CLAUDE.md rule zero). A Sagitta market answers its own views.
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import {
  type AccountView,
  type MarketView as ChainView,
  type PendingTicket,
  type ReadClient,
  type SagittaDeployment,
  type Side,
  type Work,
  elysiumSagittaDeployment,
  forfeitSlice,
  marketAbi,
  pinned,
  read,
  readAll,
  readMarkets,
  readTickets,
  registryAbi,
  SIDES,
  type SidePosition,
  sideTokenAbi,
} from "@sagitta/sdk";
import { type Address, createPublicClient, parseAbi, type PublicClient } from "viem";
import { DEPLOYMENT } from "../config";
import { POLLING_INTERVAL, elysium, transport } from "../wallet/chain";

/**
 * The deployment the SDK reads and builds against, with Multicall3; null until the core is deployed on CHAIN. The SDK's
 * own adapter for Elysium's record (elysiumSagittaDeployment): the core with the Market router's four facets, and the
 * relay (the SignerSet and every relayed feed the record lists), so the payee guard refuses each of them, as it does on
 * the box. Elysium's record has no v4 factory (none is deployed), so none is passed on.
 */
export const SAGITTA: SagittaDeployment | null = DEPLOYMENT ? elysiumSagittaDeployment(DEPLOYMENT, ELYSIUM_INFRA.multicall3) : null;

/** The reads and calls the site makes: the SDK's ReadClient plus balances, eth_call (simulation) and a burner's pricing. */
export type ChainClient = ReadClient & Pick<PublicClient, "getBalance" | "call" | "estimateGas" | "estimateFeesPerGas" | "getTransactionCount">;

/** One market as the chain reports it. */
export type ChainMarket = {
  readonly view: ChainView;
  /** Registry.record(market).createdAt: the listing time, the slugs' listing order. */
  readonly createdAt: number;
  /** needsWork(): what a poke or an execute would do now. */
  readonly work: Work;
  /** Pool markets: the V3 pool's fee tier, in pips (immutable, read once). */
  readonly poolFee: number | null;
};

/** One wallet on one market: its account view and its pending tickets (as recipient or as refundTo). */
/** A pending ticket; an older epoch's cash-out on a v4 market also carries its forfeit slice in current shares. */
export type ChainTicket = PendingTicket & {
  /** previewConvert(side, epoch, forfeitSlice(amount)): the 2% slice carried into current shares, as Market._carry would. */
  readonly sliceUnits?: bigint;
};
export type ChainAccount = { readonly account: AccountView; readonly tickets: readonly ChainTicket[] };

const lc = (a: string) => a.toLowerCase() as Address;

/** Market.tickets returns at most this many entries a call. */
const PAGE = 256n;
/** A wallet's pending tickets are looked for in the first MAX_PAGES × 256 tickets of each queue. */
const MAX_PAGES = 64;

/** IUniswapV3Pool.fee(): the pool's tier, an immutable. Nothing else is read from a pool here. */
const poolFeeAbi = parseAbi(["function fee() view returns (uint24)"]);

/** A tiny stale-free memo: concurrent and back-to-back callers within `ms` share one read. `clear()` forgets them all. */
function memo<T>(ms: number) {
  const held = new Map<string, { at: number; p: Promise<T> }>();
  const get = (key: string, load: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    const h = held.get(key);
    if (h && now - h.at < ms) return h.p;
    const p = load();
    held.set(key, { at: now, p });
    p.catch(() => held.delete(key));
    if (held.size > 64) for (const k of [...held.keys()].slice(0, held.size - 64)) held.delete(k);
    return p;
  };
  return Object.assign(get, { clear: () => held.clear() });
}

/** accountSnapshot(wallet): the current epochs' holdings, what they pay now, what the market owes and the referrer. */
type Snapshot = { owed: bigint; referrer: Address; upShares: bigint; downShares: bigint; upPayout: bigint; downPayout: bigint };

/** accountSnapshot as an account view with no older epochs. */
function fromSnapshot(market: Address, wallet: Address, s: Snapshot): AccountView {
  const side = (shares: bigint, payout: bigint) => ({ shares, payout, old: [], totalShares: shares });
  return { market, account: wallet, owed: s.owed, referrer: s.referrer, sides: [side(s.upShares, s.upPayout), side(s.downShares, s.downPayout)] };
}

/** The account with each side's older epochs held and their conversion added, as the SDK's readAccount builds it. */
function withOld(a: AccountView, old: readonly [SidePosition["old"], SidePosition["old"]]): AccountView {
  const side = (x: SidePosition, o: SidePosition["old"]): SidePosition => ({ ...x, old: o, totalShares: o.reduce((t, e) => t + e.converted, x.shares) });
  return { ...a, sides: [side(a.sides[0], old[0]), side(a.sides[1], old[1])] };
}

export class ChainReader {
  private readonly marketsMemo = memo<Map<Address, ChainMarket>>(3_000);
  private readonly viewsMemo = memo<ChainView[]>(10_000);
  private readonly holdingsMemo = memo<Map<Address, ChainAccount>>(3_000);
  private readonly dueMemo = memo<number>(30_000);
  private readonly balanceMemo = memo<bigint>(3_000);
  private readonly fees = new Map<Address, number>();
  /** Each closed epoch's token, by `market:side:epoch`: fixed once the side rolls past it, so read once. */
  private readonly epochTokens = new Map<string, Address>();
  /** Registry.record(market).createdAt of every market read so far: immutable, so it is read once and outlives a failed read. */
  private readonly listed = new Map<Address, number>();
  /** Every market view this reader has seen: the payee guard refuses each one's market, tokens, source and coin. */
  readonly seen = new Map<Address, ChainView>();
  /** When each market's view was last read. */
  private readonly seenAt = new Map<Address, number>();

  constructor(
    readonly client: ChainClient,
    readonly deployment: SagittaDeployment,
  ) {}

  private note(v: ChainView) {
    this.seen.set(lc(v.address), v);
    this.seenAt.set(lc(v.address), Date.now());
  }

  /**
   * The views of `markets` with their work list (and, the first time, their listing time), at one block: the open
   * market's pots, NAV, queue and status. Keys are lowercased.
   */
  markets(markets: readonly Address[]): Promise<Map<Address, ChainMarket>> {
    const list = [...new Set(markets.map(lc))].sort();
    return this.marketsMemo(list.join(","), async () => {
      const out = new Map<Address, ChainMarket>();
      if (list.length === 0) return out;
      const at = await pinned(this.client);
      const d = this.deployment;
      const unlisted = list.filter((m) => !this.listed.has(m));
      const [views, extra] = await Promise.all([
        readMarkets(this.client, list, { ...at, registry: d.core.registry }, d),
        readAll(this.client, [...list.map((m) => read(m, marketAbi, "needsWork")), ...unlisted.map((m) => read(d.core.registry, registryAbi, "record", [m]))], at, d) as Promise<unknown[]>,
      ]);
      unlisted.forEach((m, i) => this.listed.set(m, Number((extra[list.length + i] as { createdAt: number }).createdAt)));
      const unread = views.filter((v) => v.kind === 0 && !this.fees.has(lc(v.source)));
      if (unread.length) {
        const fees = (await readAll(this.client, unread.map((v) => read(v.source, poolFeeAbi, "fee")), {}, d).catch(() => [])) as number[];
        unread.forEach((v, i) => fees[i] !== undefined && this.fees.set(lc(v.source), Number(fees[i])));
      }
      views.forEach((v, i) => {
        const work = extra[i] as Work;
        this.note(v);
        const createdAt = this.listed.get(lc(v.address)) ?? 0;
        out.set(lc(v.address), { view: v, createdAt, work: { ...work }, poolFee: v.kind === 0 ? (this.fees.get(lc(v.source)) ?? null) : null });
      });
      return out;
    });
  }

  /** The views alone, at one block (shared for 10 s): what a wallet's whole book is read against. */
  views(markets: readonly Address[]): Promise<ChainView[]> {
    const list = [...new Set(markets.map(lc))].sort();
    return this.viewsMemo(list.join(","), async () => {
      if (list.length === 0) return [];
      const d = this.deployment;
      const views = await readMarkets(this.client, list, { ...(await pinned(this.client)), registry: d.core.registry }, d);
      views.forEach((v) => this.note(v));
      return views;
    });
  }

  /** The market's view as last read, when that was at most `maxAgeMs` ago. */
  recent(market: Address, maxAgeMs: number): ChainView | undefined {
    const at = this.seenAt.get(lc(market));
    return at !== undefined && Date.now() - at <= maxAgeMs ? this.seen.get(lc(market)) : undefined;
  }

  /** The market's listing time as last read from the Registry (it never changes), or undefined before any read. */
  listedAt(market: Address): number | undefined {
    return this.listed.get(lc(market));
  }

  /**
   * `wallet` on each of `views`: owed, referrer and both sides' holdings across epochs, plus the pending tickets that
   * name it as recipient or refundTo. Markets where it holds, waits and is owed nothing are left out. One view: the
   * open market's ticket, whose queue is read whatever the view says (it may be a few seconds old). Every batch reads at
   * one pinned block, and each batch covers every market at once:
   * 1. each market's snapshot of the wallet and its epochs, the first page of every queue with tickets, and for each
   *    epoch the view says has closed, its token (read once: a closed epoch's token never changes) or, once known, the
   *    wallet's balance of it;
   * 2. whether each of the wallet's tickets has matured, and its balance of each closed epoch's token learned in 1 (a
   *    roll since the view adds a round for that epoch's token, which is rare);
   * 3. what each closed epoch's tokens it holds convert to, only when it holds any.
   * A queue past Market.tickets' 256 a call is paged between 1 and 2, one batch per round.
   */
  accounts(views: readonly ChainView[], wallet: Address): Promise<Map<Address, ChainAccount>> {
    const single = views.length === 1;
    const key = `${lc(wallet)}:${views.map((v) => `${lc(v.address)}@${v.epoch.join(".")}@${v.head}-${v.tail}`).join(",")}`;
    return this.holdingsMemo(key, async () => {
      const out = new Map<Address, ChainAccount>();
      if (views.length === 0) return out;
      const d = this.deployment;
      const at = await pinned(this.client);
      type Closed = { v: ChainView; i: number; side: Side; epoch: number; token?: Address; balance?: bigint };
      // the closed epochs the views know of, each with its token when an earlier read learned it
      const told: Closed[] = views.flatMap((v, i) => SIDES.flatMap((side) => Array.from({ length: v.epoch[side] }, (_, epoch) => ({ v, i, side, epoch, token: this.closedToken(v.address, side, epoch) }))));
      // 1
      const queued = views.filter((v) => single || v.tail > v.head);
      const lead = [
        ...views.flatMap((v) => [read(v.address, marketAbi, "accountSnapshot", [wallet]), read(v.address, marketAbi, "epoch", [0]), read(v.address, marketAbi, "epoch", [1])]),
        ...queued.map((v) => read(v.address, marketAbi, "tickets", [0n, PAGE])),
      ];
      const first = (await readAll(this.client, [...lead, ...told.map((c) => this.closedRead(c, wallet))], at, d)) as unknown[];
      told.forEach((c, i) => this.learn(c, first[lead.length + i]));
      const snaps = views.map((_, i) => first[3 * i] as Snapshot);
      const cur = views.map((_, i) => [Number((first[3 * i + 1] as readonly [bigint])[0]), Number((first[3 * i + 2] as readonly [bigint])[0])] as const);
      // the pinned block's epochs are the truth: an epoch the view called closed but the block calls current (a view
      // newer than the block an endpoint answered at) is not an older epoch; and a side that rolled after its view was
      // read has epochs the view didn't know of, closed now too
      const closed: Closed[] = told.filter((c) => c.epoch < cur[c.i]![c.side]);
      views.forEach((v, i) => SIDES.forEach((side) => {
        for (let epoch = v.epoch[side]; epoch < cur[i]![side]; epoch++) closed.push({ v, i, side, epoch, token: this.closedToken(v.address, side, epoch) });
      }));
      // which pending tickets are the wallet's. Market.tickets returns at most 256 a call, so a queue past that is paged
      // at the same block (one batch per round) until a page comes back short.
      const mine: { market: Address; t: Omit<PendingTicket, "maturity">; frozen: boolean; old: boolean }[] = [];
      const scan = (v: ChainView, page: unknown): bigint | null => {
        const [firstId, entries] = page as [bigint, PendingTicket[]];
        const at = views.indexOf(v);
        entries.forEach((t, j) => {
          if (lc(t.recipient) === lc(wallet) || lc(t.refundTo) === lc(wallet)) {
            // an older epoch's cash-out on a v4 market: its forfeit slice converts before it is sold (step 2)
            const old = v.kind === 2 && Number(t.kind) === 1 && at >= 0 && Number(t.epoch) < cur[at]![t.side as Side];
            mine.push({ market: v.address, t: { ...t, id: firstId + BigInt(j), side: t.side as Side }, frozen: v.status === 2, old });
          }
        });
        return BigInt(entries.length) === PAGE ? firstId + PAGE : null;
      };
      let more = queued.flatMap((v, i) => {
        const next = scan(v, first[3 * views.length + i]);
        return next === null ? [] : [{ v, next }];
      });
      for (let round = 1; more.length > 0 && round < MAX_PAGES; round++) {
        const pages = (await readAll(this.client, more.map(({ v, next }) => read(v.address, marketAbi, "tickets", [next, PAGE])), at, d)) as unknown[];
        more = more.flatMap(({ v }, i) => {
          const next = scan(v, pages[i]);
          return next === null ? [] : [{ v, next }];
        });
      }
      // 2: maturities, the older epochs' forfeit slices in current shares, and the balances (or, after a roll since the
      // view, the tokens) still unread; then any balances those tokens need
      let open = closed.filter((c) => c.balance === undefined);
      const olds = mine.filter((x) => x.old);
      const second = (await readAll(
        this.client,
        [
          ...mine.map(({ market, t }) => read(market, marketAbi, "matured", [t.id])),
          ...olds.map(({ market, t }) => read(market, marketAbi, "previewConvert", [t.side, BigInt(t.epoch), forfeitSlice(t.amount)])),
          ...open.map((c) => this.closedRead(c, wallet)),
        ],
        at,
        d,
      )) as unknown[];
      const matured = second.slice(0, mine.length) as boolean[];
      const slices = new Map(olds.map((x, i) => [x, second[mine.length + i] as bigint]));
      open.forEach((c, i) => this.learn(c, second[mine.length + olds.length + i]));
      open = closed.filter((c) => c.balance === undefined);
      if (open.length) {
        const late = (await readAll(this.client, open.map((c) => this.closedRead(c, wallet)), at, d)) as unknown[];
        open.forEach((c, i) => this.learn(c, late[i]));
      }
      const tickets = new Map<Address, ChainTicket[]>();
      mine.forEach((x, i) => {
        const { market, t, frozen } = x;
        const list = tickets.get(lc(market)) ?? [];
        const sliceUnits = slices.get(x);
        list.push({ ...t, maturity: matured[i] ? "due" : frozen ? "forced" : "waiting", ...(sliceUnits !== undefined ? { sliceUnits } : {}) });
        tickets.set(lc(market), list);
      });
      // 3: what the closed epochs' tokens it holds convert to now
      const held = closed.filter((c) => (c.balance ?? 0n) > 0n);
      const converted = (await readAll(this.client, held.map((c) => read(c.v.address, marketAbi, "previewConvert", [c.side, BigInt(c.epoch), c.balance!])), at, d)) as bigint[];
      const old = new Map<Address, [SidePosition["old"][number][], SidePosition["old"][number][]]>();
      held.sort((a, b) => a.epoch - b.epoch);
      held.forEach((c, i) => {
        const o = old.get(lc(c.v.address)) ?? [[], []];
        o[c.side].push({ epoch: c.epoch, token: c.token!, balance: c.balance!, converted: converted[i]! });
        old.set(lc(c.v.address), o);
      });
      views.forEach((v, i) => {
        const s = snaps[i]!;
        const o = old.get(lc(v.address)) ?? [[], []];
        const a = withOld(fromSnapshot(v.address, wallet, s), o);
        const has = a.owed > 0n || a.sides.some((x) => x.shares > 0n || x.old.length > 0) || tickets.has(lc(v.address));
        if (has) out.set(lc(v.address), { account: a, tickets: tickets.get(lc(v.address)) ?? [] });
      });
      return out;
    });
  }

  /** A closed epoch's token, when an earlier read learned it. */
  private closedToken(market: Address, side: Side, epoch: number): Address | undefined {
    return this.epochTokens.get(`${lc(market)}:${side}:${epoch}`);
  }

  /** What to read next for a closed epoch: the wallet's balance of its token when known, else the token. */
  private closedRead(c: { v: ChainView; side: Side; epoch: number; token?: Address }, wallet: Address) {
    return c.token ? read(c.token, sideTokenAbi, "balanceOf", [wallet]) : read(c.v.address, marketAbi, "epochInfo", [c.side, BigInt(c.epoch)]);
  }

  /** Takes in what `closedRead` returned: the balance, or the token (kept for every later read). */
  private learn(c: { v: ChainView; side: Side; epoch: number; token?: Address; balance?: bigint }, got: unknown): void {
    if (c.token) {
      c.balance = got as bigint;
      return;
    }
    c.token = (got as { token: Address }).token;
    this.epochTokens.set(`${lc(c.v.address)}:${c.side}:${c.epoch}`, c.token);
  }

  /**
   * How many of the market's pending tickets have matured (anyone can execute them now). Read again when the queue or
   * the applied reading moves, else at most every 30 s.
   */
  dueTickets(v: ChainView): Promise<number> {
    return this.dueMemo(`${lc(v.address)}:${v.head}-${v.tail}:${v.lastTime}`, async () => {
      const t = await readTickets(this.client, v.address, { max: 64n }, {}, this.deployment);
      return t.filter((x) => x.maturity !== "waiting").length;
    });
  }

  /** The wallet's HYPE. */
  balance(wallet: Address): Promise<bigint> {
    return this.balanceMemo(lc(wallet), () => this.client.getBalance({ address: wallet }));
  }

  /** Forget every read shared so far: a transaction just landed, so the next read is the chain's new state. */
  forget(): void {
    for (const m of [this.marketsMemo, this.viewsMemo, this.holdingsMemo, this.dueMemo, this.balanceMemo]) m.clear();
  }
}

let shared: ChainReader | null = null;

/** The site's reader, or null before the core is deployed on this build's chain. */
export function chainReader(): ChainReader | null {
  if (!SAGITTA) return null;
  shared ??= new ChainReader(createPublicClient({ chain: elysium, transport: transport(), pollingInterval: POLLING_INTERVAL, batch: { multicall: false } }) as unknown as ChainClient, SAGITTA);
  return shared;
}
