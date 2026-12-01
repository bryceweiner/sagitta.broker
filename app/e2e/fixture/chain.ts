// A fake Elysium testnet (chain 99801) in memory: the staging record's core addresses, two markets on relayed feeds (a
// stock token's and a crypto feed's) with side tokens of two epochs, and the JSON-RPC methods a browser wallet and the
// site use. The record is packages/config's 99801.json once it says deployed (the staging build reads it, so the fake
// answers at the addresses the page sends to), and until then a stand-in of the same shape (STAND_IN, parsed by
// parseElysiumDeployment). eth_call goes through viem's real encoding (Multicall3's aggregate3 included);
// eth_sendRawTransaction recovers the signer, applies the Market call to the model and mints a receipt, with the
// Market's Committed, Executed and Refunded events, which eth_getLogs serves back. The MarketFactory lists a market on
// any feed the Registry lists (createFeedMarket, as /new does), with the SDK's lister-bound salts. `tune.refund` makes
// the next executions refund instead of fill (a lost reading), and `keeperExecute()` is someone else's execute. The
// numbers are made up; @sagitta/sdk's vectors pin the arithmetic elsewhere. Nothing here touches a network: the e2e
// suite serves it from fixture/server.ts, and the app's unit tests and the CLI tests call `request` directly.
// `fixtureMarkets(t, { v4: true })` adds two v4 markets (one priced in HYPE, one in a quote token), each with its
// V4PoolOracle: the Market's V4 path, which no Elysium market reaches (no V4MarketFactory is deployed there), kept for
// the app's dormant v4 code and its tests, with a v4 factory of the fixture's own (V4_DEPLOYMENT). A commit there sends
// the proof fee (on top of a mint's gross, as a redeem's whole value, else BadProofFee), and a post to the oracle stores
// its second, which the fixture API then reports as proven.
import { elysiumFeedId, parseElysiumDeployment, type ElysiumDeployment, type ElysiumFeed } from "@sagitta/config/deployments";
import { ELYSIUM_TESTNET_CHAIN_ID, ELYSIUM_TESTNET_DEPLOYMENT } from "@sagitta/config/deployments/99801";
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET_CONTRACTS } from "@sagitta/config/elysium-testnet";
import { entryOfSource, relayedEntries, type RelayedEntry } from "@sagitta/config/feed-identity";
import {
  burnVaultAbi,
  coinKey,
  elysiumSagittaDeployment,
  epochTokenAddress,
  marketAbi,
  marketFactoryAbi,
  navE36,
  PROOF_FEE_DEFAULT,
  quoteConvert,
  registryAbi,
  relayedFeedAbi,
  sideTokenAbi,
  sideTokenAddress,
  tx as sdkTx,
  v4BurnPriceAbi,
  v4MarketFactoryAbi,
  v4PoolOracleAbi,
  v4StateRootsAbi,
  type SagittaDeployment,
} from "@sagitta/sdk";
import {
  type Abi,
  type Address,
  type Hex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  multicall3Abi,
  numberToHex,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  stringToHex,
  zeroAddress,
} from "viem";

const fx = (n: number) => getAddress(`0xf1c7${n.toString(16).padStart(36, "0")}`);
/** The Market router's facets() view (Market.sol), which the clones' interface leaves out. */
const ROUTER_ABI = parseAbi(["function facets() view returns (address exec, address commit, address settle, address misc)"]);
const lc = (a: string) => a.toLowerCase();

/** A listed source's entry (config's feed identity) by its own symbol: TSLAx, NVDAx, BTC. */
function entryNamed(symbol: string): RelayedEntry {
  const e = relayedEntries().find((x) => x.symbol === symbol);
  if (!e) throw new Error(`no listed source is named ${symbol}`);
  return e;
}
/** The record's row for a listed source, deployed at `feed`. */
const feedRow = (e: RelayedEntry, feed: Address): ElysiumFeed => ({ symbol: e.stem, source: e.source, feed, decimals: e.decimals, description: e.description, feedClass: e.feedClass });

/** The feeds the fixture's two markets read: xStocks' TSLAx (around the clock) and BTC's copied Chainlink rounds. */
export const STOCK_FEED = feedRow(entryNamed("TSLAx"), fx(0xfe01));
export const CRYPTO_FEED = feedRow(entryNamed("BTC"), fx(0xfe02));

/**
 * The stand-in for the staging record while 99801.json is the pending stub: the record's shape with the fixture's own
 * addresses, the chain's WHYPE, and three launch feeds (the two markets' and NVDAx's, which /new lists a first market on).
 */
export const STAND_IN: ElysiumDeployment = parseElysiumDeployment(
  {
    chainId: ELYSIUM_TESTNET_CHAIN_ID,
    status: "deployed",
    startBlock: 1,
    timelockDelay: 300,
    weth: ELYSIUM_TESTNET_CONTRACTS.whype,
    core: {
      timelock: fx(0xe001),
      burnVault: fx(0xe002),
      registry: fx(0xe003),
      signerSet: fx(0xe004),
      marketImpl: fx(0xe005),
      marketFacets: [fx(0xe006), fx(0xe007), fx(0xe008), fx(0xe009)],
      factory: fx(0xe00a),
      sideImpl: fx(0xe00b),
      v4StateRoots: null,
      v4Factory: null,
      hypeUsd: fx(0xe00c),
    },
    feeds: [STOCK_FEED, CRYPTO_FEED, feedRow(entryNamed("NVDAx"), fx(0xfe03))],
    burn: null,
    governance: { safe: fx(0xe010), guardian: fx(0xe011), sentinel: fx(0xe012), signers: [fx(0xe013), fx(0xe014)], threshold: 2 },
  },
  ELYSIUM_TESTNET_CHAIN_ID,
)!;

/** The staging record once it says deployed, else the stand-in: the core the fake chain answers for. */
export const RECORD: ElysiumDeployment = ELYSIUM_TESTNET_DEPLOYMENT ?? STAND_IN;
export const CHAIN_ID = ELYSIUM_TESTNET_CHAIN_ID;
/** The record as the SDK takes it (elysiumSagittaDeployment, as the site's chain/reads.ts does), with Multicall3. */
export const DEPLOYMENT: SagittaDeployment = elysiumSagittaDeployment(RECORD, ELYSIUM_INFRA.multicall3);
/** Every feed the fake Registry lists: the two markets' and the record's own, once each. */
export const FIXTURE_FEEDS: readonly ElysiumFeed[] = [STOCK_FEED, CRYPTO_FEED, ...RECORD.feeds].filter((f, i, all) => all.findIndex((g) => lc(g.feed) === lc(f.feed)) === i);
/** A feed's listed source, by the feed's address (null for an address the fixture doesn't list). */
export function feedEntry(feed: string): RelayedEntry | null {
  const f = FIXTURE_FEEDS.find((x) => lc(x.feed) === lc(feed));
  return f ? entryOfSource(f.source) : null;
}
/** The feed /new lists a first market on: the record's first stock feed that no fixture market reads (the stand-in's NVDAx). */
export const LISTABLE_FEED: ElysiumFeed =
  RECORD.feeds.find((f) => f.feedClass === "Equity24x5" && lc(f.feed) !== lc(STOCK_FEED.feed)) ?? RECORD.feeds.find((f) => lc(f.feed) !== lc(STOCK_FEED.feed) && lc(f.feed) !== lc(CRYPTO_FEED.feed)) ?? RECORD.feeds[0]!;

/** The Market's V4 path, which no Elysium market reaches: the fixture's own v4 factory, for the app's dormant v4 code. */
export const V4_FACTORY = { factory: fx(0xe020), sideImpl: fx(0xe021) } as const;
export const V4_DEPLOYMENT: SagittaDeployment = { ...DEPLOYMENT, v4: V4_FACTORY };
/** The fixture's V4StateRoots (the v4 factory's roots()): it answers poolOracle for the pinned v4 test coin. */
export const V4_ROOTS = fx(0xe022);
/** The pinned hookless v4 test coin the fixture's v4 factory lists (canonicalV4 answers it), with its V4PoolOracle. */
export const V4_COINS = [{ symbol: "TSTV", name: "Test Coin V", address: fx(0xe030), oracle: fx(0xe031), fee: 10_000, tickSpacing: 200 }] as const;
/** The quote token the second v4 market is priced in. */
const V4_QUOTE = fx(0xe040);
const PARAMS = {
  registry: DEPLOYMENT.core.registry,
  burnVault: DEPLOYMENT.core.burnVault,
  weth: DEPLOYMENT.weth,
  dust: 1_000_000_000n,
  virtualShares: 1_000_000_000n,
  virtualAssets: 1_000_000_000n,
  minLiveSupply: 1_000_000_000_000n,
  minMintFloor: 1_000_000_000_000n,
};
const MIN_MINT = 10n ** 15n;

class Revert extends Error {
  constructor(
    readonly errorName: string,
    readonly args: readonly unknown[] = [],
  ) {
    super(`revert ${errorName}`);
  }
}
const revert = (name: string, ...args: unknown[]): never => {
  throw new Revert(name, args);
};

export type FakeTicket = { recipient: Address; commitTime: number; side: 0 | 1; kind: 0 | 1; referred: boolean; anchor: number; amount: bigint; refundTo: Address; epoch: number };

export type FakeMarket = {
  address: Address;
  /** 1 Feed (a relayed feed: every Elysium market), 2 V4 (a v4 pool through its V4PoolOracle; never on Elysium). */
  kind: 1 | 2;
  /** The relayed feed (feed kind) or the V4PoolOracle (v4 kind). */
  source: Address;
  /** config().feedClass: 1 Equity24x5 (a stock token's feed), else 0 Crypto. */
  feedClass?: 0 | 1;
  coin: Address;
  pot: [bigint, bigint];
  supply: [bigint, bigint];
  escrow: bigint;
  head: bigint;
  tickets: FakeTicket[];
  epochs: [{ token: Address; rest: bigint; claim: bigint }[], { token: Address; rest: bigint; claim: bigint }[]];
  owed: Map<string, bigint>;
  /** token → account → balance; `anyone` is what every account not listed holds (the e2e burner is a fresh key). */
  balances: Map<string, Map<string, bigint>>;
  anyone: Map<string, bigint>;
  anyoneOwed: bigint;
  createdAt: number;
  lastTime: number;
  /** Ticket ids a reading has matured (FakeChain.mature); none by default. */
  matured?: Set<bigint>;
  /** V4: config().proofFee, config().quote (zero: native HYPE), and the seconds posted to its oracle. */
  proofFee?: bigint;
  quote?: Address;
  posted?: Set<number>;
  /** V4: the loss run, state().lastLossAt and its start (state().cursor); none by default. */
  lastLossAt?: number;
  runStart?: number;
};

export type Receipt = { hash: Hex; from: Address; to: Address; block: bigint; status: "success" | "reverted"; fn: string; value?: string; logs?: readonly { address: Address; topics: Hex[]; data: Hex }[] };

/** A ticket an execute or poke settled: what the indexer's buy or sell (or refund) event would carry. */
export type Fill = { market: Address; id: bigint; kind: 0 | 1; side: 0 | 1; recipient: Address; refundTo: Address; amount: bigint; out: bigint; hash?: Hex; ts: number; refunded?: boolean };

/** IMarket.RefundReason.ReadingLost: what `tune.refund` refunds with. */
export const REFUND_READING_LOST = 4;

export interface FakeChain {
  readonly deployment: SagittaDeployment;
  readonly markets: FakeMarket[];
  readonly sent: Receipt[];
  /** Every ticket an execute or poke settled, oldest first. */
  readonly fills: Fill[];
  /** A reading arrives: every pending ticket of every market becomes due. */
  mature(): void;
  /**
   * What eth_getBlockByNumber reports as the base fee and eth_estimateGas answers (tests set absurd ones); `refund`:
   * executions refund every ticket instead of filling it; `noLogs`: eth_getLogs is refused, as by an RPC that serves none.
   */
  readonly tune: { baseFee: bigint; gas: bigint; refund: boolean; noLogs: boolean };
  /** Someone else (a keeper) executes every market's due tickets. */
  keeperExecute(): void;
  /** EIP-1193 request: the subset of JSON-RPC the site and a burner use. */
  request(r: { method: string; params?: unknown }): Promise<unknown>;
}

const now = () => Math.floor(Date.now() / 1000);

/** The proof fee the fixture's v4 markets were listed at: the Registry's default (2.4e14 wei of HYPE on Elysium). */
export const V4_PROOF_FEE = PROOF_FEE_DEFAULT;
/** What every fixture market has set aside for the BurnVault (state().accruedBurn, needsWork().accruedBurn). */
export const ACCRUED_BURN = 4n * 10n ** 15n;
/**
 * A coin for the Market's pool listing, which Elysium never takes (no coin lists there: /new lists feeds alone), kept for
 * the app's dormant listing code: one canonical coin/WHYPE pool that the factory answers at every fee tier. A listing
 * must take the pool's own fee (else NotCanonical) and carry the SDK's lister-bound salts for the key's listing nonce.
 */
export const LIST_COIN = { address: getAddress("0xc0de000000000000000000000000000000000001"), pool: getAddress("0xc0de000000000000000000000000000000000002"), fee: 10_000, symbol: "TSTL", name: "Test Listing" } as const;
const LISTABLE = [LIST_COIN] as const;
/** Every listing key's nonce starts here (a coin's key, or a feed's id), and grows with each listing; salts whose side tokens already exist revert SaltTaken. */
const FIRST_LISTING_NONCE = 1;
/** MarketFactory.seedWei(): what a listing sends. */
const SEED_WEI = 2_000_000_000n;

/** The fixture's two markets, by address: the stock token's (STOCK_FEED) and the crypto feed's (CRYPTO_FEED). */
export const STOCK_MARKET = fx(0x1001);
export const CRYPTO_MARKET = fx(0x1002);

/**
 * The two markets: TSLAx on its relayed feed (UP rolled once: epoch 0's tokens convert) and BTC / USD on its relayed
 * feed. With `v4`, two v4 markets too (the Market's V4 path, never on Elysium): TSTV priced in HYPE and TSTU priced in a
 * quote token, each on its own V4PoolOracle.
 */
export function fixtureMarkets(t = now(), o: { v4?: boolean } = {}): FakeMarket[] {
  const pool: FakeMarket = {
    address: STOCK_MARKET,
    kind: 1,
    source: STOCK_FEED.feed,
    feedClass: 1,
    coin: zeroAddress,
    pot: [8n * 10n ** 17n, 12n * 10n ** 17n],
    supply: [8n * 10n ** 20n, 12n * 10n ** 20n],
    escrow: 0n,
    head: 0n,
    tickets: [],
    epochs: [[], []],
    owed: new Map(),
    balances: new Map(),
    anyone: new Map(),
    anyoneOwed: 21n * 10n ** 14n,
    createdAt: t - 3 * 86_400,
    lastTime: t - 60,
  };
  const up0 = fx(0x5a01);
  pool.epochs[0].push({ token: up0, rest: 9n * 10n ** 17n, claim: 6n * 10n ** 17n });
  pool.epochs[0].push({ token: epochTokenAddress(pool.address, DEPLOYMENT.core.sideImpl, 0, 1), rest: 0n, claim: 0n });
  pool.epochs[1].push({ token: fx(0x5a02), rest: 0n, claim: 0n });
  // every account holds 2 epoch-0 UP tokens: they convert into this epoch's shares
  pool.anyone.set(lc(up0), 2n * 10n ** 18n);
  const feedMarket: FakeMarket = {
    address: CRYPTO_MARKET,
    kind: 1,
    source: CRYPTO_FEED.feed,
    feedClass: 0,
    coin: zeroAddress,
    pot: [5n * 10n ** 17n, 4n * 10n ** 17n],
    supply: [5n * 10n ** 20n, 4n * 10n ** 20n],
    escrow: 0n,
    head: 0n,
    tickets: [],
    epochs: [[{ token: fx(0x5b01), rest: 0n, claim: 0n }], [{ token: fx(0x5b02), rest: 0n, claim: 0n }]],
    owed: new Map(),
    balances: new Map(),
    anyone: new Map(),
    anyoneOwed: 0n,
    createdAt: t - 2 * 86_400,
    lastTime: t - 120,
  };
  if (!o.v4) return [pool, feedMarket];
  const v4 = (n: number, quote: Address): FakeMarket => ({
    address: fx(0x1000 + n),
    kind: 2,
    source: fx(0x0c00 + n),
    coin: fx(0xc000 + n),
    pot: [6n * 10n ** 17n, 9n * 10n ** 17n],
    supply: [6n * 10n ** 20n, 9n * 10n ** 20n],
    escrow: 0n,
    head: 0n,
    tickets: [],
    epochs: [[{ token: fx(0x5c00 + n) , rest: 0n, claim: 0n }], [{ token: fx(0x5d00 + n), rest: 0n, claim: 0n }]],
    owed: new Map(),
    balances: new Map(),
    // every account holds 3 UP shares here, so a cash-out (and its proof fee) can be tried
    anyone: new Map([[lc(fx(0x5c00 + n)), 3n * 10n ** 18n]]),
    anyoneOwed: 0n,
    createdAt: t - 86_400,
    lastTime: t - 30,
    proofFee: V4_PROOF_FEE,
    quote,
    posted: new Set(),
  });
  // TSTU has an open run of misses: its latest 20 minutes ago, the run an hour old
  return [pool, feedMarket, v4(4, zeroAddress), { ...v4(5, V4_QUOTE), lastLossAt: t - 1_200, runStart: t - 3_600 }];
}

const poolAbi = parseAbi([
  "function fee() view returns (uint24)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);

type Ctx = { from: Address; value: bigint; send: boolean };
type Fn = (ctx: Ctx, ...args: never[]) => unknown;
type Contract = { abi: Abi; fns: Record<string, Fn> };

function balanceOf(m: FakeMarket, token: string, account: string): bigint {
  return m.balances.get(lc(token))?.get(lc(account)) ?? m.anyone.get(lc(token)) ?? 0n;
}
function setBalance(m: FakeMarket, token: string, account: string, v: bigint) {
  const t = m.balances.get(lc(token)) ?? new Map<string, bigint>();
  t.set(lc(account), v);
  m.balances.set(lc(token), t);
}
const owedOf = (m: FakeMarket, a: string) => m.owed.get(lc(a)) ?? m.anyoneOwed;

/**
 * What `account` holds on `m`, as an indexer would fold it: each side's tokens of every epoch (an older epoch's with
 * what it converts to), each side's NAV, its owed HYPE and its pending tickets. The fixture's GET /api/portfolio is
 * built from it.
 */
export function holdingsOf(m: FakeMarket, account: string) {
  const held: { side: 0 | 1; epoch: number; token: Address; balance: bigint; converted: bigint; current: boolean }[] = [];
  for (const s of [0, 1] as const) {
    const cur = m.epochs[s].length - 1;
    m.epochs[s].forEach((e, i) => {
      const balance = balanceOf(m, e.token, account);
      if (balance > 0n) held.push({ side: s, epoch: i, token: e.token, balance, converted: i === cur ? balance : quoteConvert(m.epochs[s], i, balance), current: i === cur });
    });
  }
  const navs = [0, 1].map((s) => navE36(m.pot[s as 0 | 1], m.supply[s as 0 | 1], PARAMS.virtualShares, PARAMS.virtualAssets)) as [bigint, bigint];
  const pending = m.tickets.map((t, i) => ({ t, id: m.head + BigInt(i) })).filter(({ t }) => lc(t.recipient) === lc(account) || lc(t.refundTo) === lc(account));
  return { held, navs, owed: owedOf(m, account), pending };
}

function marketFns(m: FakeMarket, fills: Fill[], tune: { refund: boolean }): Record<string, Fn> {
  const cur = (s: 0 | 1) => m.epochs[s].length - 1;
  const token = (s: 0 | 1) => m.epochs[s][cur(s)]!.token;
  const nav = (s: 0 | 1) => navE36(m.pot[s], m.supply[s], PARAMS.virtualShares, PARAMS.virtualAssets);
  const live = () => m.supply[0] >= PARAMS.minLiveSupply && m.supply[1] >= PARAMS.minLiveSupply;
  /** Market._fee: a v4 commit's proof fee (none here while Frozen, which these fakes never are). */
  const fee = m.kind === 2 ? (m.proofFee ?? 0n) : 0n;
  const commit = (ctx: Ctx, t: Omit<FakeTicket, "commitTime" | "referred" | "anchor">) => {
    if (ctx.send) {
      m.tickets.push({ ...t, commitTime: now(), referred: false, anchor: 0 });
      if (t.kind === 0) m.escrow += t.amount;
    }
    return m.head + BigInt(m.tickets.length - (ctx.send ? 1 : 0));
  };
  /** IMarket.Progress: every queued ticket fills at once, at 0.0002 HYPE of bounty each. */
  const progress = (n: bigint) => ({ readings: n > 0n ? 1n : 0n, tickets: n, bounty: n * 200_000_000_000_000n, more: false });
  const execute = (ctx: Ctx) => {
    if (!ctx.send) return progress(BigInt(m.tickets.length));
    m.tickets.forEach((t, i) => {
      const s = t.side;
      const id = m.head + BigInt(i);
      if (tune.refund) {
        // the reading was lost: a mint's HYPE goes back to refundTo, a redeem's shares to its recipient
        if (t.kind === 0) m.escrow -= t.amount;
        else setBalance(m, token(s), t.recipient, balanceOf(m, token(s), t.recipient) + t.amount);
        fills.push({ market: m.address, id, kind: t.kind, side: s, recipient: t.recipient, refundTo: t.refundTo, amount: t.amount, out: t.amount, ts: now(), refunded: true });
        return;
      }
      if (t.kind === 0) {
        const net = t.amount - t.amount / 25n;
        const shares = (net * 10n ** 36n) / nav(s);
        m.pot[s] += net;
        m.supply[s] += shares;
        m.escrow -= t.amount;
        setBalance(m, token(s), t.recipient, balanceOf(m, token(s), t.recipient) + shares);
        fills.push({ market: m.address, id, kind: 0, side: s, recipient: t.recipient, refundTo: t.refundTo, amount: t.amount, out: shares, ts: now() });
      } else {
        const gross = (t.amount * nav(s)) / 10n ** 36n;
        m.supply[s] -= t.amount;
        fills.push({ market: m.address, id, kind: 1, side: s, recipient: t.recipient, refundTo: t.refundTo, amount: t.amount, out: gross - gross / 25n, ts: now() });
      }
    });
    m.matured?.clear();
    const n = BigInt(m.tickets.length);
    m.head += n;
    m.tickets = [];
    m.lastTime = now();
    return progress(n);
  };
  return {
    config: () => ({
      factory: DEPLOYMENT.core.factory,
      kind: m.kind,
      source: m.source,
      coin: m.coin,
      upToken: m.epochs[0][0]!.token,
      downToken: m.epochs[1][0]!.token,
      upOnRise: true,
      feedClass: m.feedClass ?? 0,
      minRedeem: 5_000_000_000_000n,
      execBountyCap: 3n * 10n ** 14n,
      pushStipend: 100_000,
      version: 1,
      // C3: the V4 proof fee and the quote listing term (none on the feed fakes)
      proofFee: fee,
      quote: m.quote ?? zeroAddress,
    }),
    params: () => PARAMS,
    state: () => ({
      status: 0,
      upPot: m.pot[0],
      downPot: m.pot[1],
      upSupply: m.supply[0],
      downSupply: m.supply[1],
      upEscrowShares: 0n,
      downEscrowShares: 0n,
      escrow: m.escrow,
      totalOwed: 0n,
      accruedBurn: ACCRUED_BURN,
      head: m.head,
      tail: m.head + BigInt(m.tickets.length),
      lastTickWad: 0n,
      lastTime: m.lastTime,
      lastObs: m.lastTime - 1,
      cursor: m.runStart ?? 0,
      retireTime: 0,
      retireAnchor: 0,
      upEpoch: cur(0),
      downEpoch: cur(1),
      lastLossAt: m.lastLossAt ?? 0,
    }),
    nav: (_c: Ctx, s: 0 | 1) => nav(s),
    leverage: () => 100,
    epoch: (_c: Ctx, s: 0 | 1) => [BigInt(cur(s)), token(s)],
    epochInfo: (_c: Ctx, s: 0 | 1, e: bigint) => (Number(e) > cur(s) ? revert("BadEpoch", e) : m.epochs[s][Number(e)]),
    status: () => 0,
    isLive: (_c: Ctx, s: 0 | 1) => m.supply[s] >= PARAMS.minLiveSupply,
    tickets: (_c: Ctx, from: bigint, max: bigint) => {
      const first = from > m.head ? from : m.head;
      const start = Number(first - m.head);
      return [first, m.tickets.slice(start, start + Number(max)).map((t) => ({ ...t, feePaid: fee > 0n }))];
    },
    ticket: (_c: Ctx, id: bigint) => {
      const t = m.tickets[Number(id - m.head)];
      return [{ ...(t ?? { recipient: zeroAddress, commitTime: 0, side: 0, kind: 0, referred: false, anchor: 0, amount: 0n, refundTo: zeroAddress, epoch: 0 }), feePaid: !!t && fee > 0n }, !!t];
    },
    matured: (_c: Ctx, id: bigint) => m.matured?.has(id) ?? false,
    owed: (_c: Ctx, a: Address) => owedOf(m, a),
    accountSnapshot: (_c: Ctx, a: Address) => {
      const up = balanceOf(m, token(0), a);
      const down = balanceOf(m, token(1), a);
      const pay = (s: 0 | 1, sh: bigint) => {
        const gross = (sh * nav(s)) / 10n ** 36n;
        return gross - gross / 25n;
      };
      return { owed: owedOf(m, a), referrer: zeroAddress, upShares: up, downShares: down, upPayout: pay(0, up), downPayout: pay(1, down) };
    },
    previewMint: (_c: Ctx, s: 0 | 1, gross: bigint) => {
      const fee = gross / 25n;
      return { open: true, fee, net: gross - fee, shares: ((gross - fee) * 10n ** 36n) / nav(s), navE36: nav(s), referrer: zeroAddress, revives: false, belowLive: false, zeroShares: false, supplyCap: false, rolls: false, epoch: cur(s) };
    },
    previewRedeem: (_c: Ctx, s: 0 | 1, shares: bigint) => {
      const gross = (shares * nav(s)) / 10n ** 36n;
      return { gross, fee: gross / 25n, payout: gross - gross / 25n, navE36: nav(s), meetsMinimum: true };
    },
    previewConvert: (_c: Ctx, s: 0 | 1, e: bigint, amount: bigint) => (Number(e) >= cur(s) ? revert("BadEpoch", e) : quoteConvert(m.epochs[s], Number(e), amount)),
    needsWork: () => ({ executable: (m.matured?.size ?? 0) > 0, readingReady: m.tickets.length > 0, lost: false, silent: false, retirable: false, barrier: m.tickets[0]?.commitTime ?? 0, accruedBurn: ACCRUED_BURN }),
    queue: () => [m.head, m.head + BigInt(m.tickets.length)],
    // the calls the site sends: they simulate (eth_call) and apply (eth_sendRawTransaction)
    commitMint: (ctx: Ctx, s: 0 | 1, recipient: Address, _referrer: Address, refundTo: Address) => {
      // a v4 mint's gross is what it sends less the proof fee
      const gross = ctx.value > fee ? ctx.value - fee : 0n;
      if (gross < MIN_MINT) revert("BelowMinimum", gross, MIN_MINT);
      return commit(ctx, { recipient, refundTo, side: s, kind: 0, amount: gross, epoch: 0 });
    },
    commitRedeem: (ctx: Ctx, s: 0 | 1, shares: bigint, recipient: Address, refundTo: Address) => {
      if (ctx.value !== fee) revert("BadProofFee", ctx.value, fee);
      if (balanceOf(m, token(s), ctx.from) < shares) revert("ZeroAmount");
      if (ctx.send) setBalance(m, token(s), ctx.from, balanceOf(m, token(s), ctx.from) - shares);
      return commit(ctx, { recipient, refundTo, side: s, kind: 1, amount: shares, epoch: cur(s) });
    },
    commitRedeemEpoch: (ctx: Ctx, s: 0 | 1, e: bigint, shares: bigint, recipient: Address, refundTo: Address) => {
      if (ctx.value !== fee) revert("BadProofFee", ctx.value, fee);
      const old = m.epochs[s][Number(e)]?.token ?? revert("BadEpoch", e);
      if (balanceOf(m, old, ctx.from) < shares) revert("ZeroAmount");
      if (ctx.send) setBalance(m, old, ctx.from, balanceOf(m, old, ctx.from) - shares);
      return commit(ctx, { recipient, refundTo, side: s, kind: 1, amount: shares, epoch: Number(e) });
    },
    convert: (ctx: Ctx, s: 0 | 1, e: bigint, amount: bigint) => {
      if (Number(e) >= cur(s)) revert("BadEpoch", e);
      const old = m.epochs[s][Number(e)]!.token;
      if (balanceOf(m, old, ctx.from) < amount) revert("ZeroAmount");
      const out = quoteConvert(m.epochs[s], Number(e), amount);
      if (ctx.send) {
        setBalance(m, old, ctx.from, balanceOf(m, old, ctx.from) - amount);
        setBalance(m, token(s), ctx.from, balanceOf(m, token(s), ctx.from) + out);
      }
      return out;
    },
    claim: (ctx: Ctx, _to: Address) => {
      const o = owedOf(m, ctx.from);
      if (o === 0n) revert("NothingOwed", ctx.from);
      if (ctx.send) m.owed.set(lc(ctx.from), 0n);
      return o;
    },
    execute: (ctx: Ctx) => execute(ctx),
    poke: (ctx: Ctx) => execute(ctx),
    donate: (ctx: Ctx, s: 0 | 1) => {
      if (!live()) revert("DeadSide", s);
      if (ctx.send) m.pot[s] += ctx.value;
      return undefined;
    },
  };
}

export function fakeChain(markets: FakeMarket[] = fixtureMarkets()): FakeChain {
  const d = DEPLOYMENT;
  const sent: Receipt[] = [];
  const fills: Fill[] = [];
  const nonces = new Map<string, number>();
  /** Registry.listingNonce per listing key, raised by each listing. */
  const listingNonces = new Map<string, number>();
  const contracts = new Map<string, Contract>();
  const byAddress = (a: string) => markets.find((m) => lc(m.address) === lc(a));
  /** The listed feed a Registry feed id names ("SAGITTA.FEED" ‖ its address), if the fixture lists it. */
  const feedById = (id: Hex) => FIXTURE_FEEDS.find((f) => lc(elysiumFeedId(f.feed)) === lc(id));
  /** Markets listed on a feed through the factory, for their addresses. */
  let feedListings = 0;
  const tune = { baseFee: 10_000_000n, gas: 0x30000n, refund: false, noLogs: false };
  contracts.set(lc(d.core.registry), {
    abi: registryAbi,
    fns: {
      weth: () => d.weth,
      timelock: () => d.core.timelock,
      burnVault: () => d.core.burnVault,
      // the SignerSet, which deploys and owns every relayed feed (the CLI's deploymentOf reads it for the payee guard)
      feedOwner: () => RECORD.core.signerSet,
      versionCount: () => 1,
      version: (_c, id: number) =>
        id === 1 ? { factory: d.core.factory, marketImpl: d.core.marketImpl, sideImpl: d.core.sideImpl, addedAt: 0, paused: false, sunset: false } : revert("UnknownVersion", id),
      isMarket: (_c, a: Address) => !!byAddress(a),
      mintGate: (_c, a: Address) => [!!byAddress(a), MIN_MINT],
      isLiveFactory: (_c, f: Address) => lc(f) === lc(d.core.factory) || lc(f) === lc(V4_FACTORY.factory),
      listingNonce: (_c, key: Hex) => listingNonces.get(lc(key)) ?? FIRST_LISTING_NONCE,
      // IRegistry.Feed: every feed the fixture lists is listable, in its class, under its stem
      feed: (_c, id: Hex) => {
        const f = feedById(id);
        return f
          ? { proxy: f.feed, feedClass: f.feedClass === "Equity24x5" ? 1 : 0, listable: true, symbol: stringToHex(f.symbol, { size: 12 }) }
          : { proxy: zeroAddress, feedClass: 0, listable: false, symbol: stringToHex("", { size: 12 }) };
      },
      coinBlocked: () => false,
      record: (_c, a: Address) => {
        const m = byAddress(a) ?? revert("UnknownMarket", a);
        return {
          listing: { market: m.address, kind: m.kind, listingKey: `0x${"0".repeat(64)}`, source: m.source, coin: m.coin, feedId: `0x${"0".repeat(64)}`, upToken: m.epochs[0][0]!.token, downToken: m.epochs[1][0]!.token, lister: zeroAddress, underlying: m.coin, quote: m.quote ?? zeroAddress },
          version: 1,
          createdAt: m.createdAt,
          paused: false,
          sunset: false,
        };
      },
    },
  });
  // the version's Market router: its four facets (Market.sol facets(), read by the CLI's deploymentOf)
  contracts.set(lc(d.core.marketImpl), { abi: ROUTER_ABI, fns: { facets: () => [...RECORD.core.marketFacets] } });
  // the HYPE/USD display feed, deployed and owned by the SignerSet: a payee check's owner() probe refuses it
  contracts.set(lc(RECORD.core.hypeUsd), { abi: relayedFeedAbi, fns: { owner: () => RECORD.core.signerSet } });
  // the BurnVault's burn modules, the record's (none before its launch setup, as on the testnet), and behind its price
  // source the pool oracle and its V4StateRoots (the CLI's deploymentOf reads them for the payee guard)
  const burn = RECORD.burn;
  contracts.set(lc(d.core.burnVault), { abi: burnVaultAbi, fns: { priceSource: () => burn?.priceSource ?? zeroAddress, burner: () => burn?.burner ?? zeroAddress } });
  if (burn) {
    contracts.set(lc(burn.priceSource), { abi: v4BurnPriceAbi, fns: { oracle: () => burn.oracle } });
    contracts.set(lc(burn.oracle), { abi: v4PoolOracleAbi, fns: { roots: () => RECORD.core.v4StateRoots ?? zeroAddress } });
  }
  contracts.set(lc(d.core.factory), {
    abi: marketFactoryAbi,
    fns: {
      isMarket: (_c, a: Address) => !!byAddress(a),
      seedWei: () => SEED_WEI,
      version: () => 1,
      minCardinality: () => 64,
      sideImpl: () => d.core.sideImpl,
      // a market on a listed feed: the seed, a feed the Registry lists, and the SDK's salts for this lister, the feed's
      // id and its listing nonce, at addresses with no token yet (MarketFactory.createFeedMarket)
      createFeedMarket: (ctx: Ctx, feedId: Hex, upSalt: Hex, downSalt: Hex) => {
        if (ctx.value !== SEED_WEI) revert("BadSeed");
        if (!feedById(feedId)) revert("FeedNotListable", feedId);
        const nonce = listingNonces.get(lc(feedId)) ?? FIRST_LISTING_NONCE;
        const [up, down] = sdkTx.listingSalts(ctx.from, feedId, BigInt(nonce));
        for (const [got, want] of [[upSalt, up], [downSalt, down]] as const) {
          const at = sideTokenAddress(d.core.sideImpl, got, d.core.factory);
          if (lc(got) !== lc(want) || contracts.has(lc(at))) revert("SaltTaken", got, at);
        }
        const market = fx(0x3000 + feedListings + 1);
        const tokens = [upSalt, downSalt].map((x) => sideTokenAddress(d.core.sideImpl, x, d.core.factory));
        if (ctx.send) {
          for (const t of tokens) contracts.set(lc(t), { abi: sideTokenAbi, fns: { market: () => market, balanceOf: () => 0n, decimals: () => 18 } });
          listingNonces.set(lc(feedId), nonce + 1);
          feedListings++;
        }
        return [market, tokens[0]!, tokens[1]!];
      },
      // a designated pool: the same answer at every tier, whatever `fee` asks
      canonicalPool: (_c, coin: Address) => {
        const c = LISTABLE.find((x) => lc(x.address) === lc(coin));
        return c ? [c.pool, true] : [zeroAddress, false];
      },
      predictSideToken: (_c, salt: Hex) => sideTokenAddress(d.core.sideImpl, salt, d.core.factory),
      createPoolMarket: (ctx: Ctx, coin: Address, fee: number, upSalt: Hex, downSalt: Hex) => {
        const c = LISTABLE.find((x) => lc(x.address) === lc(coin)) ?? revert("NoPool");
        // the factory lists only at the designated pool's own tier
        if (fee !== c.fee) revert("NotCanonical", c.pool);
        const key = coinKey(coin);
        const nonce = listingNonces.get(lc(key)) ?? FIRST_LISTING_NONCE;
        // the salts must be the SDK's for this lister, key and listing nonce, at addresses with no token yet
        const [up, down] = sdkTx.listingSalts(ctx.from, key, BigInt(nonce));
        for (const [got, want] of [[upSalt, up], [downSalt, down]] as const) {
          const at = sideTokenAddress(d.core.sideImpl, got, d.core.factory);
          if (lc(got) !== lc(want) || contracts.has(lc(at))) revert("SaltTaken", got, at);
        }
        const market = fx(0x2000 + nonce);
        const tokens = [upSalt, downSalt].map((x) => sideTokenAddress(d.core.sideImpl, x, d.core.factory));
        if (ctx.send) {
          for (const t of tokens) contracts.set(lc(t), { abi: sideTokenAbi, fns: { market: () => market, balanceOf: () => 0n, decimals: () => 18 } });
          listingNonces.set(lc(key), nonce + 1);
        }
        return [market, tokens[0]!, tokens[1]!];
      },
    },
  });
  // version 2 (the Market's V4 path, which no Elysium market reaches): the fixture's pinned hookless v4 test coin lists
  // through its own V4MarketFactory; a listing takes the seed proof as given (the real oracle checks it against block
  // hashes) and the SDK's salts for the v4 side tokens
  {
    const v4 = V4_FACTORY;
    const coins = V4_COINS;
    contracts.set(lc(v4.factory), {
      abi: v4MarketFactoryAbi,
      fns: {
        isMarket: (_c, a: Address) => !!byAddress(a),
        seedWei: () => SEED_WEI,
        version: () => 2,
        sideImpl: () => v4.sideImpl,
        roots: () => V4_ROOTS,
        canonicalV4: (_c, coin: Address) => {
          const c = coins.find((x) => lc(x.address) === lc(coin)) ?? revert("NoPool");
          return [{ currency0: zeroAddress, currency1: c.address, fee: c.fee, tickSpacing: c.tickSpacing, hooks: zeroAddress }, true];
        },
        predictSideToken: (_c, salt: Hex) => sideTokenAddress(v4.sideImpl, salt, v4.factory),
        createV4Market: (ctx: Ctx, coin: Address, upSalt: Hex, downSalt: Hex) => {
          coins.find((x) => lc(x.address) === lc(coin)) ?? revert("NoPool");
          if (ctx.value !== SEED_WEI) revert("BadSeed");
          const key = coinKey(coin);
          const nonce = listingNonces.get(lc(key)) ?? FIRST_LISTING_NONCE;
          const [up, down] = sdkTx.listingSalts(ctx.from, key, BigInt(nonce));
          for (const [got, want] of [[upSalt, up], [downSalt, down]] as const) {
            const at = sideTokenAddress(v4.sideImpl, got, v4.factory);
            if (lc(got) !== lc(want) || contracts.has(lc(at))) revert("SaltTaken", got, at);
          }
          const market = fx(0x4000 + nonce);
          const tokens = [upSalt, downSalt].map((x) => sideTokenAddress(v4.sideImpl, x, v4.factory));
          if (ctx.send) {
            for (const t of tokens) contracts.set(lc(t), { abi: sideTokenAbi, fns: { market: () => market, balanceOf: () => 0n, decimals: () => 18 } });
            listingNonces.set(lc(key), nonce + 1);
          }
          return [market, tokens[0]!, tokens[1]!];
        },
      },
    });
    contracts.set(lc(V4_ROOTS), {
      abi: v4StateRootsAbi,
      fns: { poolOracle: (_c, key: { currency1: Address }) => coins.find((x) => lc(x.address) === lc(key.currency1))?.oracle ?? zeroAddress },
    });
    for (const c of coins) contracts.set(lc(c.address), { abi: erc20Abi, fns: { name: () => c.name, symbol: () => c.symbol, decimals: () => 18 } });
  }
  for (const c of LISTABLE) {
    contracts.set(lc(c.address), { abi: erc20Abi, fns: { name: () => c.name, symbol: () => c.symbol, decimals: () => 18 } });
    contracts.set(lc(c.pool), { abi: poolAbi, fns: { fee: () => c.fee, slot0: () => [2n ** 96n, 0, 0, 64, 64, 0, true] } });
  }
  for (const m of markets) {
    contracts.set(lc(m.address), { abi: marketAbi, fns: marketFns(m, fills, tune) });
    if (m.kind === 2) {
      // the market's V4PoolOracle: a post stores its second (a later post of the same second is a no-op); TooLate once
      // the proof window has closed; readingAt says Ready for a stored second, Lost for an unstored one past its window
      // with a later one stored, else Pending
      const store = (ctx: Ctx, tau: number) => {
        if (now() >= tau + 120) revert("TooLate", tau);
        if (ctx.send) m.posted!.add(tau);
      };
      contracts.set(lc(m.source), {
        abi: v4PoolOracleAbi,
        fns: {
          post: (ctx, tau: number) => store(ctx, Number(tau)),
          postWithRoot: (ctx, p: { tau: number }) => store(ctx, Number(p.tau)),
          readingAt: (_ctx, tau: number) => {
            const t = Number(tau);
            if (m.posted!.has(t)) return [1, 0, 1n << 96n, m.source];
            const lost = now() >= t + 120 && [...m.posted!].some((x) => x > t);
            return [lost ? 2 : 0, 0, 0n, "0x0000000000000000000000000000000000000000"];
          },
        },
      });
    }
    for (const s of [0, 1] as const)
      for (const e of m.epochs[s]) contracts.set(lc(e.token), { abi: sideTokenAbi, fns: { balanceOf: (_c, a: Address) => balanceOf(m, e.token, a), market: () => m.address, decimals: () => 18 } });
  }

  type Outcome = { ok: true; data: Hex } | { ok: false; data: Hex };
  const call = (ctx: Ctx, to: string, data: Hex): Outcome => {
    const c = contracts.get(lc(to));
    if (!c) return { ok: true, data: "0x" };
    let decoded: { functionName: string; args?: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: c.abi, data }) as typeof decoded;
    } catch {
      return { ok: false, data: "0x" };
    }
    const fn = c.fns[decoded.functionName];
    if (!fn) return { ok: false, data: "0x" };
    try {
      const result = (fn as (...a: unknown[]) => unknown)(ctx, ...(decoded.args ?? []));
      const out = (c.abi.find((x) => x.type === "function" && x.name === decoded.functionName) as { outputs?: readonly unknown[] } | undefined)?.outputs ?? [];
      return { ok: true, data: out.length === 0 ? "0x" : encodeFunctionResult({ abi: c.abi, functionName: decoded.functionName, result } as never) };
    } catch (e) {
      if (e instanceof Revert) return { ok: false, data: encodeErrorResult({ abi: c.abi, errorName: e.errorName, args: e.args } as never) };
      throw e;
    }
  };
  const reverted = (data: Hex) => Object.assign(new Error("execution reverted"), { code: 3, data });
  let block = 1_000n;
  const head = () => (block += 1n);

  const ethCall = (tx: { to: Address; data?: Hex; from?: Address; value?: Hex }): Hex => {
    const ctx: Ctx = { from: tx.from ?? zeroAddress, value: tx.value ? BigInt(tx.value) : 0n, send: false };
    const data = tx.data ?? "0x";
    if (lc(tx.to) === lc(d.multicall3!)) {
      const { args } = decodeFunctionData({ abi: multicall3Abi, data });
      const inner = (args as unknown as [readonly { target: Address; allowFailure: boolean; callData: Hex }[]])[0];
      const results = inner.map((x) => {
        const r = call(ctx, x.target, x.callData);
        if (!r.ok && !x.allowFailure) throw reverted(r.data);
        return { success: r.ok, returnData: r.data };
      });
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
    }
    const r = call(ctx, tx.to, data);
    if (!r.ok) throw reverted(r.data);
    return r.data;
  };

  const blockAt = (n: bigint) => ({
    number: numberToHex(n),
    hash: keccak256(numberToHex(n, { size: 32 })),
    parentHash: keccak256(numberToHex(n - 1n, { size: 32 })),
    timestamp: numberToHex(now()),
    baseFeePerGas: numberToHex(tune.baseFee),
    gasLimit: numberToHex(32_000_000n),
    gasUsed: "0x0",
    miner: zeroAddress,
    nonce: "0x0000000000000000",
    difficulty: "0x0",
    extraData: "0x",
    logsBloom: `0x${"0".repeat(512)}`,
    transactionsRoot: keccak256("0x01"),
    stateRoot: keccak256("0x02"),
    receiptsRoot: keccak256("0x03"),
    sha3Uncles: keccak256("0x04"),
    size: "0x1",
    transactions: [],
    uncles: [],
  });

  const receipt = (r: Receipt) => ({
    transactionHash: r.hash,
    transactionIndex: "0x0",
    blockHash: keccak256(numberToHex(r.block, { size: 32 })),
    blockNumber: numberToHex(r.block),
    from: r.from,
    to: r.to,
    cumulativeGasUsed: "0x30000",
    gasUsed: "0x30000",
    effectiveGasPrice: numberToHex(10_000_000n),
    contractAddress: null,
    logs: (r.logs ?? []).map((l, i) => ({
      ...l,
      blockNumber: numberToHex(r.block),
      blockHash: keccak256(numberToHex(r.block, { size: 32 })),
      transactionHash: r.hash,
      transactionIndex: "0x0",
      logIndex: numberToHex(i),
      removed: false,
    })),
    logsBloom: `0x${"0".repeat(512)}`,
    status: r.status === "success" ? "0x1" : "0x0",
    type: "0x2",
  });

  type Log = { address: Address; topics: Hex[]; data: Hex };
  const executedInputs = (marketAbi.find((x) => x.type === "event" && x.name === "Executed") as { inputs: readonly { indexed?: boolean }[] }).inputs.filter((x) => !x.indexed);
  const refundedInputs = (marketAbi.find((x) => x.type === "event" && x.name === "Refunded") as { inputs: readonly { indexed?: boolean }[] }).inputs.filter((x) => !x.indexed);
  /** The Executed and Refunded events an execute emits for the tickets it settled. */
  const settlementLogs = (m: FakeMarket, settled: readonly Fill[], beneficiary: Address): Log[] =>
    settled.map((f) => {
      if (f.refunded) {
        return {
          address: m.address,
          topics: encodeEventTopics({ abi: marketAbi, eventName: "Refunded", args: { id: f.id, to: f.kind === 0 ? f.refundTo : f.recipient } }) as Hex[],
          data: encodeAbiParameters(refundedInputs as never, [f.amount, REFUND_READING_LOST] as never),
        };
      }
      const mint = f.kind === 0;
      const gross = mint ? f.amount : (f.out * 25n) / 24n;
      const net = mint ? f.amount - f.amount / 25n : f.out;
      const execution = {
        kind: f.kind,
        side: f.side,
        forced: false,
        shares: mint ? f.out : f.amount,
        gross,
        fee: gross - net,
        net,
        navE36: 0n,
        readingTime: f.ts,
        upPot: m.pot[0],
        downPot: m.pot[1],
        epoch: m.epochs[f.side].length - 1,
      };
      return {
        address: m.address,
        topics: encodeEventTopics({ abi: marketAbi, eventName: "Executed", args: { id: f.id, recipient: f.recipient, beneficiary } }) as Hex[],
        data: encodeAbiParameters(executedInputs as never, [execution] as never),
      };
    });

  /** Someone else's execute on every market with tickets: a keeper's transaction, with its events. */
  const KEEPER = fx(0xbeef);
  const keeperExecute = () => {
    for (const m of markets) {
      if (m.tickets.length === 0) continue;
      const filled = fills.length;
      contracts.get(lc(m.address))!.fns.execute!({ from: KEEPER, value: 0n, send: true });
      const n = head();
      const hash = keccak256(numberToHex(n * 7919n + 1n, { size: 32 }));
      for (const f of fills.slice(filled)) f.hash = hash;
      sent.push({ hash, from: KEEPER, to: m.address, block: n, status: "success", fn: "execute", logs: settlementLogs(m, fills.slice(filled), KEEPER) });
    }
  };

  async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    const p = (params ?? []) as unknown[];
    switch (method) {
      case "eth_chainId":
        return numberToHex(CHAIN_ID);
      case "net_version":
        return String(CHAIN_ID);
      case "eth_blockNumber":
        return numberToHex(head());
      case "eth_getBalance":
        return numberToHex(10n ** 18n);
      case "eth_getTransactionCount":
        return numberToHex(nonces.get(lc(p[0] as string)) ?? 0);
      case "eth_gasPrice":
        return numberToHex(20_000_000n);
      case "eth_maxPriorityFeePerGas":
        return "0x0";
      case "eth_estimateGas":
        return numberToHex(tune.gas);
      case "eth_getCode":
        return contracts.has(lc(p[0] as string)) ? "0x60016000" : "0x";
      case "eth_getBlockByNumber":
        return blockAt(block);
      case "eth_call":
        return ethCall(p[0] as { to: Address; data?: Hex; from?: Address; value?: Hex });
      case "eth_sendRawTransaction": {
        const raw = p[0] as Hex;
        const t = parseTransaction(raw);
        const from = await recoverTransactionAddress({ serializedTransaction: raw as never });
        if (t.chainId !== CHAIN_ID) throw Object.assign(new Error("invalid chain id"), { code: -32000 });
        nonces.set(lc(from), (nonces.get(lc(from)) ?? 0) + 1);
        const to = getAddress(t.to!);
        const filled = fills.length;
        const r = call({ from, value: t.value ?? 0n, send: true }, to, t.data ?? "0x");
        const fn = (() => {
          try {
            return decodeFunctionData({ abi: contracts.get(lc(to))?.abi ?? marketAbi, data: t.data ?? "0x" }).functionName;
          } catch {
            return "transfer";
          }
        })();
        const hash = keccak256(raw);
        for (const f of fills.slice(filled)) f.hash = hash;
        const m = byAddress(to);
        const logs: { address: Address; topics: Hex[]; data: Hex }[] = [];
        if (r.ok && m && (fn === "commitMint" || fn === "commitRedeem" || fn === "commitRedeemEpoch")) {
          // the Committed event the Market emits: the ticket's id, its owner and recipient, and its CommitInfo
          const id = BigInt(r.data);
          const ticket = m.tickets[Number(id - m.head)]!;
          const ev = marketAbi.find((x) => x.type === "event" && x.name === "Committed") as { inputs: readonly { indexed?: boolean }[] };
          const fee = m.kind === 2 ? (m.proofFee ?? 0n) : 0n;
          const info = { kind: ticket.kind, side: ticket.side, amount: ticket.amount, value: t.value ?? 0n, commitTime: ticket.commitTime, anchor: ticket.anchor, referrer: zeroAddress, refundTo: ticket.refundTo, epoch: ticket.epoch, fee };
          logs.push({
            address: m.address,
            topics: encodeEventTopics({ abi: marketAbi, eventName: "Committed", args: { id, owner: from, recipient: ticket.recipient } }) as Hex[],
            data: encodeAbiParameters(ev.inputs.filter((x) => !x.indexed) as never, [info] as never),
          });
        }
        if (r.ok && m && (fn === "execute" || fn === "poke")) logs.push(...settlementLogs(m, fills.slice(filled), from));
        sent.push({ hash, from, to, block: head(), status: r.ok ? "success" : "reverted", fn, value: (t.value ?? 0n).toString(), logs });
        return hash;
      }
      case "eth_getLogs": {
        if (tune.noLogs) throw Object.assign(new Error("the method eth_getLogs does not exist/is not available"), { code: -32601 });
        const f = (p[0] ?? {}) as { address?: string | string[]; topics?: (string | string[] | null)[]; fromBlock?: string; toBlock?: string };
        const from = f.fromBlock?.startsWith("0x") ? BigInt(f.fromBlock) : 0n;
        const to = f.toBlock?.startsWith("0x") ? BigInt(f.toBlock) : block;
        const addrs = f.address === undefined ? null : (Array.isArray(f.address) ? f.address : [f.address]).map(lc);
        const topicsMatch = (t: readonly Hex[]) => (f.topics ?? []).every((w, i) => w === null || (Array.isArray(w) ? w.map(lc) : [lc(w)]).includes(lc(t[i] ?? "")));
        return sent
          .filter((r) => r.block >= from && r.block <= to)
          .flatMap((r) => receipt(r).logs)
          .filter((l) => (addrs === null || addrs.includes(lc(l.address))) && topicsMatch(l.topics));
      }
      case "eth_getTransactionReceipt": {
        const r = sent.find((x) => x.hash === p[0]);
        return r ? receipt(r) : null;
      }
      case "eth_getTransactionByHash": {
        const r = sent.find((x) => x.hash === p[0]);
        return r ? { hash: r.hash, from: r.from, to: r.to, blockNumber: numberToHex(r.block), blockHash: keccak256(numberToHex(r.block, { size: 32 })), transactionIndex: "0x0", nonce: "0x0", input: "0x", value: "0x0", gas: "0x30000", gasPrice: numberToHex(10_000_000n), type: "0x2", chainId: numberToHex(CHAIN_ID), v: "0x0", r: "0x0", s: "0x0" } : null;
      }
      default:
        throw Object.assign(new Error(`the fixture chain does not serve ${method}`), { code: -32601 });
    }
  }

  const mature = () => {
    for (const m of markets) {
      m.matured ??= new Set();
      m.tickets.forEach((_, i) => m.matured!.add(m.head + BigInt(i)));
    }
  };

  return { deployment: d, markets, sent, fills, mature, tune, request, keeperExecute };
}
