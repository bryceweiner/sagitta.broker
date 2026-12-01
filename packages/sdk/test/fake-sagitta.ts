// A small Sagitta world on the fake chain: a deployment, a Registry and a factory, and markets with side tokens of
// any epoch, answering the views the SDK reads. The numbers are made up; the vectors pin the arithmetic elsewhere.

import { type Address, getAddress } from "viem";
import { marketAbi, marketFactoryAbi, registryAbi, sideTokenAbi } from "../src/abi";
import type { SagittaDeployment } from "../src/context";
import { navE36 } from "../src/math";
import { epochTokenAddress } from "../src/payee";
import { quoteConvert } from "../src/quote";
import { type FakeChain, MULTICALL3, type RevertStyle, fakeChain, revert } from "./fake-chain";

export const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

export const DEPLOYMENT: SagittaDeployment = {
  chainId: 31_337,
  weth: A(0xe1),
  core: { timelock: A(0xc1), burnVault: A(0xc2), registry: A(0xc3), marketImpl: A(0xc4), factory: A(0xc5), sideImpl: A(0xc6) },
  multicall3: MULTICALL3,
};

export const PARAMS = {
  registry: DEPLOYMENT.core.registry,
  burnVault: DEPLOYMENT.core.burnVault,
  weth: DEPLOYMENT.weth,
  dust: 1_000_000_000n,
  virtualShares: 1_000_000_000n,
  virtualAssets: 1_000_000_000n,
  minLiveSupply: 1_000_000_000_000n,
  minMintFloor: 1_000_000_000_000n,
};

export interface TicketModel {
  recipient: Address;
  commitTime: number;
  side: 0 | 1;
  kind: 0 | 1;
  referred: boolean;
  anchor: number;
  amount: bigint;
  refundTo: Address;
  epoch: number;
}

export interface MarketModel {
  address: Address;
  kind: 0 | 1;
  source: Address;
  coin: Address;
  status: 0 | 1 | 2;
  pot: [bigint, bigint];
  supply: [bigint, bigint];
  escrowShares: [bigint, bigint];
  escrow: bigint;
  totalOwed: bigint;
  accruedBurn: bigint;
  head: bigint;
  lastTime: number;
  /** Each side's epochs, 0 first: token, rest, claim. The last one is current. */
  epochs: [{ token: Address; rest: bigint; claim: bigint }[], { token: Address; rest: bigint; claim: bigint }[]];
  tickets: TicketModel[];
  /** Ids of matured tickets. */
  matured: Set<bigint>;
  owed: Map<string, bigint>;
  /** token → account → balance. */
  balances: Map<string, Map<string, bigint>>;
  gateOpen: boolean;
  /** The factory that listed it and the SideToken implementation its tokens clone (default: the deployment's). */
  factory?: Address;
  sideImpl?: Address;
}

export function marketModel(n: number, kind: 0 | 1 = 0): MarketModel {
  const address = A(0x1000 + n);
  return {
    address,
    kind,
    source: A(0x2000 + n),
    coin: kind === 0 ? A(0x3000 + n) : A(0),
    status: 0,
    pot: [3n * 10n ** 18n, 10n ** 18n],
    supply: [2n * 10n ** 21n, 5n * 10n ** 20n],
    escrowShares: [0n, 10n ** 18n],
    escrow: 5n * 10n ** 16n,
    totalOwed: 7n,
    accruedBurn: 11n,
    head: 4n,
    lastTime: 1_700_000_000,
    epochs: [[{ token: A(0x4000 + n), rest: 0n, claim: 0n }], [{ token: A(0x5000 + n), rest: 0n, claim: 0n }]],
    tickets: [],
    matured: new Set(),
    owed: new Map(),
    balances: new Map(),
    gateOpen: true,
  };
}

/** Rolls `side` once: the current epoch closes with pool (rest, claim) and a fresh token becomes current. */
export function roll(m: MarketModel, side: 0 | 1, rest: bigint, claim: bigint): Address {
  const eps = m.epochs[side];
  eps[eps.length - 1] = { ...eps[eps.length - 1]!, rest, claim };
  const token = epochTokenAddress(m.address, m.sideImpl ?? DEPLOYMENT.core.sideImpl, side, eps.length);
  eps.push({ token, rest: 0n, claim: 0n });
  return token;
}

const lc = (a: string) => a.toLowerCase();

function balance(m: MarketModel, token: string, account: string): bigint {
  return m.balances.get(lc(token))?.get(lc(account)) ?? 0n;
}

export function give(m: MarketModel, token: Address, account: Address, amount: bigint) {
  const t = m.balances.get(lc(token)) ?? new Map<string, bigint>();
  t.set(lc(account), amount);
  m.balances.set(lc(token), t);
}

// C3: the Ticket view ends with feePaid (the V4 proof fee); these fakes list Pool and Feed markets, which take none
const ticketOut = (t: TicketModel) => ({ ...t, feePaid: false });

function marketFns(m: MarketModel) {
  const cur = (s: 0 | 1) => m.epochs[s].length - 1;
  const nav = (s: 0 | 1) => navE36(m.pot[s], m.supply[s], PARAMS.virtualShares, PARAMS.virtualAssets);
  return {
    config: () => ({
      factory: m.factory ?? DEPLOYMENT.core.factory,
      kind: m.kind,
      source: m.source,
      coin: m.coin,
      upToken: m.epochs[0][0]!.token,
      downToken: m.epochs[1][0]!.token,
      upOnRise: true,
      feedClass: 0,
      minRedeem: 10n ** 14n,
      execBountyCap: 10n ** 15n,
      pushStipend: 100_000,
      version: 1,
      // C3: the V4 proof fee and the quote listing term (0 on these Pool and Feed fakes)
      proofFee: 0n,
      quote: "0x0000000000000000000000000000000000000000",
    }),
    params: () => PARAMS,
    state: () => ({
      status: m.status,
      upPot: m.pot[0],
      downPot: m.pot[1],
      upSupply: m.supply[0],
      downSupply: m.supply[1],
      upEscrowShares: m.escrowShares[0],
      downEscrowShares: m.escrowShares[1],
      escrow: m.escrow,
      totalOwed: m.totalOwed,
      accruedBurn: m.accruedBurn,
      head: m.head,
      tail: m.head + BigInt(m.tickets.length),
      lastTickWad: -42n * 10n ** 18n,
      lastTime: m.lastTime,
      lastObs: m.lastTime + 1,
      cursor: 9,
      retireTime: 0,
      retireAnchor: 0,
      upEpoch: cur(0),
      downEpoch: cur(1),
      lastLossAt: 0,
    }),
    nav: (s: 0 | 1) => nav(s),
    leverage: () => 100,
    epoch: (s: 0 | 1) => [BigInt(cur(s)), m.epochs[s][cur(s)]!.token],
    epochInfo: (s: 0 | 1, e: bigint) => (Number(e) > cur(s) ? revert("BadEpoch", e) : m.epochs[s][Number(e)]),
    status: () => m.status,
    tickets: (from: bigint, max: bigint) => {
      const first = from > m.head ? from : m.head;
      const start = Number(first - m.head);
      return [first, m.tickets.slice(start, start + Number(max)).map(ticketOut)];
    },
    ticket: (id: bigint) => {
      const i = Number(id - m.head);
      const t = m.tickets[i] ?? { recipient: A(0), commitTime: 0, side: 0, kind: 0, referred: false, anchor: 0, amount: 0n, refundTo: A(0), epoch: 0 };
      return [ticketOut(t as TicketModel), i >= 0 && i < m.tickets.length];
    },
    matured: (id: bigint) => m.matured.has(id),
    owed: (a: Address) => m.owed.get(lc(a)) ?? 0n,
    accountSnapshot: (a: Address) => {
      const up = balance(m, m.epochs[0][cur(0)]!.token, a);
      const down = balance(m, m.epochs[1][cur(1)]!.token, a);
      return { owed: m.owed.get(lc(a)) ?? 0n, referrer: A(0xbeef), upShares: up, downShares: down, upPayout: up / 2n, downPayout: down / 3n };
    },
    previewMint: (s: 0 | 1, gross: bigint) => ({
      open: m.gateOpen && m.status === 0,
      fee: gross / 25n,
      net: gross - gross / 25n,
      shares: gross * 1000n,
      navE36: nav(s),
      referrer: A(0),
      revives: false,
      belowLive: false,
      zeroShares: false,
      supplyCap: false,
      rolls: false,
      epoch: cur(s),
    }),
    previewRedeem: (s: 0 | 1, shares: bigint) => ({ gross: shares / 1000n, fee: shares / 25_000n, payout: shares / 1000n - shares / 25_000n, navE36: nav(s), meetsMinimum: true }),
    previewConvert: (s: 0 | 1, e: bigint, amount: bigint) => (Number(e) > cur(s) ? revert("BadEpoch", e) : quoteConvert(m.epochs[s], Number(e), amount)),
    needsWork: () => ({ executable: m.matured.size > 0, readingReady: true, lost: false, silent: false, retirable: false, barrier: m.lastTime + 5, accruedBurn: m.accruedBurn }),
    queue: () => [m.head, m.head + BigInt(m.tickets.length)],
  };
}

export interface World {
  readonly chain: FakeChain;
  readonly markets: MarketModel[];
  /** Registered markets, by Registry and by factory (both on by default). */
  readonly registered: Set<string>;
  readonly factoryMarkets: Set<string>;
  addMarket(m: MarketModel): MarketModel;
  /** Deploys the market's side tokens (every epoch) on the fake chain. */
  deployTokens(m: MarketModel): void;
  /** A contract at `at` whose market() getter answers `market`. */
  fakeToken(at: Address, market: Address): void;
}

export function world(o: { multicall3?: boolean; registryAnswers?: boolean; reverts?: RevertStyle } = {}): World {
  const chain = fakeChain({ chainId: DEPLOYMENT.chainId, multicall3: o.multicall3 ?? true, ...(o.reverts ? { reverts: o.reverts } : {}) });
  const registered = new Set<string>();
  const factoryMarkets = new Set<string>();
  const markets: MarketModel[] = [];
  chain.set(DEPLOYMENT.core.registry, {
    abi: registryAbi,
    fns: {
      isMarket: (a: Address) => (o.registryAnswers === false ? revert("ZeroAddress") : registered.has(lc(a))),
      mintGate: (a: Address) => [markets.find((m) => lc(m.address) === lc(a))?.gateOpen ?? false, 10n ** 15n],
      isLiveFactory: (f: Address) => lc(f) === lc(DEPLOYMENT.core.factory),
      listingNonce: () => 2,
    },
  });
  chain.set(DEPLOYMENT.core.factory, {
    abi: marketFactoryAbi,
    fns: {
      isMarket: (a: Address) => factoryMarkets.has(lc(a)),
      seedWei: () => 2_000_000_000n,
      version: () => 1,
      minCardinality: () => 1024,
      sideImpl: () => DEPLOYMENT.core.sideImpl,
    },
  });
  const w: World = {
    chain,
    markets,
    registered,
    factoryMarkets,
    addMarket(m) {
      markets.push(m);
      registered.add(lc(m.address));
      factoryMarkets.add(lc(m.address));
      chain.set(m.address, { abi: marketAbi, fns: marketFns(m) });
      w.deployTokens(m);
      return m;
    },
    deployTokens(m) {
      for (const s of [0, 1] as const) {
        for (const e of m.epochs[s]) {
          chain.set(e.token, { abi: sideTokenAbi, fns: { balanceOf: (a: Address) => balance(m, e.token, a), market: () => m.address } });
        }
      }
    },
    fakeToken(at, market) {
      chain.set(at, { abi: sideTokenAbi, fns: { market: () => market } });
    },
  };
  return w;
}
