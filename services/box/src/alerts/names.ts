// Names for the ops alerts: every address an alert mentions is said by what it is (the Registry, the timelock, the
// BurnVault, a market by its ticker or pair) with a short address, every contract call decoded into its function and
// arguments, and transactions and blocks as explorer links. The names come from the deployment record (or the WATCH_*
// contracts before it exists), the two keeper keys and, where this box runs the indexer, the markets it has stored.
//
// An address none of these name is said plainly to be outside this box's deployment record: right after a redeploy that
// is expected (the box still holds the old record), and otherwise it is worth a look.

import type { Database } from "bun:sqlite";
import { FEED_CLASS, INFRA, printable, QUOTE_TOKENS, STOCKS, TOKENS } from "@sagitta/config";
import { MONTRA } from "@sagitta/config/elysium";
import type { BoxDeployment } from "../deployment";
import {
  burnVaultAbi,
  marketAbi,
  marketFactoryAbi,
  registryAbi,
  relayedFeedAbi,
  signerSetAbi,
  short,
  sideTokenAbi,
  timelockAbi,
  v4BurnerAbi,
  v4BurnPriceAbi,
  v4MarketFactoryAbi,
  v4PoolOracleAbi,
  v4StateRootsAbi,
} from "@sagitta/sdk";
import { decodeFunctionData, getAddress, type Abi, type AbiParameter, type Address, type Hex } from "viem";
import { Explorer } from "./format";

/** The contracts the governance watch follows before the record exists (WATCH_*). */
export interface WatchedContracts {
  readonly timelock: Address;
  readonly safe: Address;
  readonly registry: Address;
  readonly burnVault: Address;
}

export interface AlertNamesOptions {
  readonly network: "mainnet" | "testnet";
  /** The box's chain (config.ts `chain`): its explorer. Default Elysium, every production box's. */
  readonly chain?: "elysium" | "robinhood";
  readonly deployment?: BoxDeployment | null;
  readonly watch?: WatchedContracts | null;
  /** This box's keeper and the other box's. */
  readonly keeper?: Address | null;
  readonly peer?: Address | null;
  /** The indexer's store, where this box runs it: market tickers and pairs. */
  readonly indexer?: (() => Database | null) | null;
  /** Elysium: the deployment's SignerSet, named and decoded with its own ABI (its pause shares the Registry's selector). */
  readonly signerSet?: Address | null;
}

/** A decoded contract call: which contract's ABI matched, the function, and the call in words. */
export interface DecodedCall {
  /** The ABI's contract kind ("Registry"), or null when no known ABI matched. */
  readonly abi: string | null;
  readonly fn: string | null;
  readonly args: readonly unknown[];
  /** "setFeed for WSTETHXR (feed 0x…, crypto class, listable)", or the selector when nothing matched. */
  readonly text: string;
}

/** Every ABI an alert may decode a call with, in the order they are tried for an unknown address. */
const ABIS: readonly (readonly [string, Abi])[] = [
  ["Registry", registryAbi as Abi],
  ["BurnVault", burnVaultAbi as Abi],
  ["timelock", timelockAbi as Abi],
  ["V4MarketFactory", v4MarketFactoryAbi as Abi],
  ["MarketFactory", marketFactoryAbi as Abi],
  ["Market", marketAbi as Abi],
  ["V4StateRoots", v4StateRootsAbi as Abi],
  ["pool oracle", v4PoolOracleAbi as Abi],
  ["V4BurnPrice", v4BurnPriceAbi as Abi],
  ["V4Burner", v4BurnerAbi as Abi],
  ["side token", sideTokenAbi as Abi],
  ["SignerSet", signerSetAbi as Abi],
  ["relayed feed", relayedFeedAbi as Abi],
];

const lower = (a: string) => a.toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";
/** IMarket.FeedClass.Pool: a memecoin's relayed pool feed (Registry.listPoolFeed lists it; the timelock may relist it). */
const POOL_CLASS = 2;

/** A bytes12 or bytes32 symbol as text, or null when it is not printable. */
export function symbolText(hex: string): string | null {
  if (!/^0x[0-9a-fA-F]*$/.test(hex)) return null;
  const bytes = hex.slice(2).match(/../g) ?? [];
  const s = bytes.map((b) => String.fromCharCode(Number.parseInt(b, 16))).join("").replace(/\0+$/, "");
  return s && /^[\x20-\x7e]+$/.test(s) ? printable(s, 24) : null;
}

export class AlertNames {
  readonly explorer: Explorer;
  readonly #known = new Map<string, string>();
  readonly #oracles = new Map<string, string>();
  readonly #abiOf = new Map<string, string>();
  readonly #indexer: (() => Database | null) | null;

  constructor(o: AlertNamesOptions) {
    this.explorer = new Explorer(o.network, o.chain ?? "elysium");
    this.#indexer = o.indexer ?? null;
    const name = (a: string | null | undefined, n: string, abi?: string) => {
      if (!a || lower(a) === ZERO) return;
      if (!this.#known.has(lower(a))) this.#known.set(lower(a), n);
      if (abi && !this.#abiOf.has(lower(a))) this.#abiOf.set(lower(a), abi);
    };
    const d = o.deployment;
    if (d) {
      name(d.core.registry, "Registry", "Registry");
      name(d.core.timelock, "timelock", "timelock");
      name(d.core.burnVault, "BurnVault", "BurnVault");
      name(d.core.factory, "MarketFactory", "MarketFactory");
      name(d.core.marketImpl, "Market implementation", "Market");
      // the router's four facets, in its order (the Market split)
      (d.core.marketFacets ?? []).forEach((f, i) => name(f, `Market facet (${["execute", "commits", "settlement", "the rest"][i] ?? i})`, "Market"));
      name(d.core.sideImpl, "side-token implementation", "side token");
      name(d.governance.safe, "governance Safe");
      name(d.governance.guardian, "guardian");
      if (d.v4) {
        name(d.v4.factory, "V4MarketFactory", "V4MarketFactory");
        name(d.v4.stateRoots, "V4StateRoots", "V4StateRoots");
        name(d.v4.oracleImpl, "pool-oracle implementation", "pool oracle");
        name(d.v4.sideImpl, "v4 side-token implementation", "side token");
        name(d.v4.poolManager, d.record.chain === "elysium" && lower(d.v4.poolManager) === lower(MONTRA.poolManager) ? "Montra's Uniswap v4 PoolManager" : "Uniswap v4 PoolManager");
      }
      if (d.record.chain === "elysium") {
        // Elysium: the SignerSet (with its own ABI), the HYPE/USD display feed, each launch feed, the sentinel, the burn
        const e = d.record.deployment;
        name(e.core.signerSet, "SignerSet", "SignerSet");
        name(e.core.hypeUsd, "HYPE/USD display feed", "relayed feed");
        for (const f of e.feeds) name(f.feed, `${f.symbol} relayed feed (${f.description})`, "relayed feed");
        name(e.governance.sentinel, "sentinel key");
        if (e.burn) {
          name(e.burn.token, "$SAGITTA token");
          name(e.burn.oracle, "$SAGITTA pool oracle", "pool oracle");
          name(e.burn.priceSource, "V4BurnPrice", "V4BurnPrice");
          name(e.burn.burner, "V4Burner", "V4Burner");
        }
        name(d.weth, "WHYPE");
      } else {
        const r = d.record.deployment;
        name(r.feedOwner, "Chainlink feed owner");
        name(r.requesterGate, "requester gate");
        name(r.stocks?.factory, "Robinhood StockFactory");
        for (const f of r.feeds ?? []) name(f.proxy, `${f.symbol} Chainlink feed`);
        for (const c of r.coins ?? []) {
          name(c.address, `${c.symbol} token`);
          name(c.pool, `${c.symbol}/WETH pool`);
        }
        for (const c of r.v4Coins ?? []) {
          name(c.address, `${c.symbol} token`);
          name(c.oracle, `${c.symbol}/ETH price oracle`, "pool oracle");
          this.#oracles.set(lower(c.oracle), `${c.symbol}/ETH`);
        }
        for (const q of r.quotes ?? []) name(q.address, `${q.symbol} token`);
        name(d.weth, "WETH");
      }
    }
    if (o.watch) {
      name(o.watch.registry, "Registry", "Registry");
      name(o.watch.timelock, "timelock", "timelock");
      name(o.watch.burnVault, "BurnVault", "BurnVault");
      name(o.watch.safe, "governance Safe");
    }
    name(o.signerSet, "SignerSet", "SignerSet");
    name(o.keeper, "this box's keeper");
    name(o.peer, "the other box's keeper");
    name(INFRA.multicall3, "Multicall3");
    // Robinhood Chain's own contracts mean nothing on Elysium
    if ((o.chain ?? "elysium") === "robinhood") {
      name(STOCKS.factory, "Robinhood StockFactory");
      for (const [sym, a] of Object.entries(QUOTE_TOKENS)) name(a, `${sym} token`);
      name(TOKENS.weth, "WETH");
    }
  }

  /** What a known contract is ("Registry"), or null. */
  known(address: string | null | undefined): string | null {
    if (!address) return null;
    return this.#known.get(lower(address)) ?? this.#market(address)?.name ?? null;
  }

  /** Whether the address is one this box's deployment record (or watch list) names. */
  inRecord(address: string): boolean {
    return this.#known.has(lower(address)) || this.#market(address) !== null;
  }

  /** A contract by name and short address ("Registry 0x08c6…AE2F"), or the short address alone. */
  contract(address: string | null | undefined): string {
    if (!address) return "an unknown address";
    const n = this.known(address);
    return n ? `${n} ${short(checksum(address))}` : short(checksum(address));
  }

  /** A market by its ticker or pair ("the PONS/ETH market 0x0681…dd19"), or "market 0x0681…dd19". */
  market(address: string): string {
    const m = this.#market(address);
    return m ? `the ${m.pair} market ${short(checksum(address))}` : `market ${short(checksum(address))}`;
  }

  /** The ticker or pair a market trades ("PONS/ETH"), or null. */
  pairOf(market: string): string | null {
    return this.#market(market)?.pair ?? null;
  }

  /** A v4 pool oracle by its pair ("the PONS/ETH price oracle 0x1b0a…f2cb"), or "price oracle 0x1b0a…f2cb". */
  oracle(address: string): string {
    const pair = this.pairOfOracle(address);
    return pair ? `the ${pair} price oracle ${short(checksum(address))}` : `price oracle ${short(checksum(address))}`;
  }

  /** The pair a v4 pool oracle prices ("PONS/ETH"), or null. */
  pairOfOracle(oracle: string): string | null {
    const known = this.#oracles.get(lower(oracle));
    if (known) return known;
    const row = this.#query<{ symbol: string | null; quote: string | null }>("SELECT symbol, quote FROM market WHERE lower(source) = ? AND kind = 2 LIMIT 1", lower(oracle));
    return row?.symbol ? `${row.symbol}/${quoteSymbol(row.quote)}` : null;
  }

  /** A call in words, decoded with the target's own ABI where it is known, else with every ABI the box knows. */
  decodeCall(target: string, data: Hex): DecodedCall {
    const own = this.#abiOf.get(lower(target));
    const tries = own ? [...ABIS.filter(([n]) => n === own), ...ABIS.filter(([n]) => n !== own)] : ABIS;
    for (const [abiName, abi] of tries) {
      try {
        const d = decodeFunctionData({ abi, data });
        const fn = d.functionName as string;
        const args = (d.args ?? []) as readonly unknown[];
        const item = abi.find((x) => x.type === "function" && x.name === fn && (x.inputs?.length ?? 0) === args.length) as { inputs?: readonly AbiParameter[] } | undefined;
        return { abi: abiName, fn, args, text: this.#callText(fn, args, item?.inputs ?? []) };
      } catch {
        // not this ABI
      }
    }
    return { abi: null, fn: null, args: [], text: `an unknown function (selector ${data.slice(0, 10)})` };
  }

  #callText(fn: string, args: readonly unknown[], inputs: readonly AbiParameter[]): string {
    if (fn === "setFeed" && args.length === 2) {
      const f = args[1] as { proxy?: string; feedClass?: number; listable?: boolean; symbol?: string };
      const sym = f.symbol ? symbolText(f.symbol) : null;
      // IMarket.FeedClass: 0 Crypto, 1 Equity24x5, 2 Pool (a memecoin's pool feed, which listPoolFeed lists)
      const c = Number(f.feedClass);
      const cls = c === FEED_CLASS.Equity24x5 ? "24/5 stock class" : c === POOL_CLASS ? "memecoin pool class" : c === FEED_CLASS.Crypto ? "crypto class" : `class ${c}`;
      return `setFeed for ${sym ?? short(String(args[0]))} (feed ${short(String(f.proxy))}, ${cls}, ${f.listable ? "listable" : "not listable: switched off"})`;
    }
    const parts = args.map((v, i) => this.#arg(v, inputs[i]));
    const body = parts.join(", ");
    return `${fn}(${body.length > 240 ? `${body.slice(0, 240)}…` : body})`;
  }

  #arg(v: unknown, p: AbiParameter | undefined): string {
    const label = p?.name ? `${p.name} ` : "";
    if (p?.type === "tuple" && v && typeof v === "object") {
      const comps = (p as { components?: readonly AbiParameter[] }).components ?? [];
      const inner = comps.map((c, i) => this.#arg((v as Record<string, unknown>)[c.name ?? String(i)] ?? (v as unknown[])[i], c));
      return `${label}{${inner.join(", ")}}`;
    }
    if (Array.isArray(v)) return `${label}[${v.length > 4 ? `${v.length} items` : v.map((x) => this.#arg(x, undefined)).join(", ")}]`;
    if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) return `${label}${this.contract(v)}`;
    if (typeof v === "string" && p?.type === "bytes12") return `${label}${symbolText(v) ?? v}`;
    if (typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v)) return `${label}${short(v)}`;
    if (typeof v === "string" && v.length > 26 && v.startsWith("0x")) return `${label}${v.slice(0, 10)}… (${(v.length - 2) / 2} bytes)`;
    return `${label}${String(v)}`;
  }

  #market(address: string): { name: string; pair: string } | null {
    const row = this.#query<{ symbol: string | null; kind: number; quote: string | null }>("SELECT symbol, kind, quote FROM market WHERE lower(address) = ? LIMIT 1", lower(address));
    if (!row?.symbol) return null;
    const pair = Number(row.kind) === 2 ? `${row.symbol}/${quoteSymbol(row.quote)}` : row.symbol;
    return { name: `${pair} market`, pair };
  }

  #query<T>(sql: string, arg: string): T | null {
    const db = this.#indexer?.();
    if (!db) return null;
    try {
      return (db.query<T, [string]>(sql).get(arg) as T | null) ?? null;
    } catch {
      return null;
    }
  }
}

/** A v4 market's quote as a symbol: native ETH (0x0), a pinned quote token, else a short address. */
function quoteSymbol(q: string | null): string {
  if (!q || lower(q) === ZERO) return "ETH";
  const hit = Object.entries(QUOTE_TOKENS).find(([, a]) => lower(a) === lower(q));
  if (hit) return hit[0];
  if (lower(q) === lower(TOKENS.weth)) return "WETH";
  return short(q);
}

function checksum(a: string): string {
  try {
    return getAddress(a);
  } catch {
    return a;
  }
}
