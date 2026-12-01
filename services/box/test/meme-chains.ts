// Origin chains for the memecoin tests, built from M0's recorded fixtures (services/box/test/fixtures/meme): a Solana
// that answers what the PumpSwap fixture recorded (its pool account, its vaults' finalized signatures and transactions,
// a finalized tip the test moves), and a Robinhood Chain that answers what the Pons fixture recorded (each mark's two
// real blocks, rebuilt from their header RLP so every hash checks, the PoolManager's proofs at them, the pool's Swap logs
// and the coin's Pons records), with interpolated blocks between them for the pair searches. Nothing leaves the process.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PONS, ROBINHOOD, UNISWAP } from "@sagitta/config";
import { METAPLEX, SOLANA_PROGRAMS } from "@sagitta/config/solana";
import { base58Decode, base58Encode, decodeHeader, EXTENSION_FIELDS, LONDON_FIELDS } from "@sagitta/sdk";
import { type Address, encodeAbiParameters, encodeFunctionData, getAddress, type Hex, hexToBytes, keccak256, parseAbi } from "viem";
import { V4_INITIALIZE, V4_SWAP } from "../src/signer/pons";
import { EVENT_TAG, metaplexMetadata, PUMPSWAP, type PoolFacts, type RawTx, type SolanaCalls, type StoredTx } from "../src/signer/pumpswap";

const DIR = join(import.meta.dir, "fixtures", "meme");

export type PumpFixture = {
  finalized: { slot: number; blockTime: number };
  pool: { address: string; owner: string; slot: number; data: string; facts: PoolFacts; coinDecimals: number };
  window: { first: number; end: number };
  quoteHistory: string[];
  baseHistory: string[];
  txs: Record<string, StoredTx>;
  marks: { m: number; num: string | null; den: string | null; tickWad: string | null }[];
  readings: { w15: { T: number; tickWad: string }[] };
};

export type PonsFixture = {
  coin: Address;
  stack: { index: number; factory: Address; hook: Address; tickSpacing: number };
  record: { raw: Hex };
  hookLaunch: { raw: Hex };
  key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
  poolId: Hex;
  poolManager: Address;
  marks: {
    tau: number;
    block: { number: number; hash: Hex; timestamp: number; headerRlp: Hex };
    next: { number: number; hash: Hex; timestamp: number; headerRlp: Hex };
    stateRoot: Hex;
    storageRoot: Hex;
    accountProof: Hex[];
    slot0Proof: Hex[];
    tick: number;
  }[];
  swaps: { block: number; logIndex: number; tx: Hex; amount0: string; amount1: string; sqrtPriceX96: string; liquidity: string; tick: number; fee: number }[];
  readings: { w15: { T: number; tickWad: string }[] };
};

export const loadPump = (): PumpFixture => JSON.parse(readFileSync(join(DIR, "pumpswap-475798410.json"), "utf8")) as PumpFixture;
export const loadPons = (): PonsFixture => JSON.parse(readFileSync(join(DIR, "pons-126596467.json"), "utf8")) as PonsFixture;

/** The shared vectors' pool readings (contracts/test/vectors/relayed.json, "pool"). */
export function poolVectors(): { name: string; origin: string; round: string; ref: string; meanTickWad: string; answer: string }[] {
  const v = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "contracts", "test", "vectors", "relayed.json"), "utf8")) as { pool: { readings: { name: string; origin: string; round: string; ref: string; meanTickWad: string; answer: string }[] } };
  return v.pool.readings;
}

// ---------------------------------------------------------------------------------------------------------------
// Solana, from the PumpSwap fixture
// ---------------------------------------------------------------------------------------------------------------

/** A legacy SPL mint's 82 bytes: no mint authority, `decimals`, initialized, a freeze authority only when given. */
export function legacyMint(decimals: number, freeze?: string): Uint8Array {
  const d = new Uint8Array(82);
  const v = new DataView(d.buffer);
  v.setBigUint64(36, 1_000_000_000_000_000n, true);
  d[44] = decimals;
  d[45] = 1;
  if (freeze) {
    v.setUint32(46, 1, true);
    d.set(base58Decode(freeze), 50);
  }
  return d;
}

/** A Metaplex metadata account's head: key, update authority, mint, then the name and symbol as u32-length strings. */
export function metaplexAccount(mint: string, name: string, symbol: string): Uint8Array {
  const enc = new TextEncoder();
  const n = enc.encode(name.padEnd(32, "\0"));
  const s = enc.encode(symbol.padEnd(10, "\0"));
  const d = new Uint8Array(1 + 32 + 32 + 4 + n.length + 4 + s.length + 4);
  const v = new DataView(d.buffer);
  d[0] = 4;
  d.set(base58Decode(mint), 33);
  v.setUint32(65, n.length, true);
  d.set(n, 69);
  v.setUint32(69 + n.length, s.length, true);
  d.set(s, 73 + n.length);
  return d;
}

export interface FakeSolana extends SolanaCalls {
  /** The finalized tip's block time the fake reports (and the newest transactions it shows), moved by the test. */
  tip: number;
  calls: string[];
  /** Accounts the fake serves beside the pool (the coin's mint, its metadata), owner and bytes. */
  readonly accounts: Map<string, { owner: string; data: Uint8Array }>;
}

/**
 * Solana as the PumpSwap fixture recorded it, every block time shifted by `shift` seconds (a multiple of 5 keeps every
 * mark's reading). The finalized tip is `tip` (shifted time): only transactions at or before it are listed, and a listing
 * asked for a minContextSlot past its slot answers Solana's "minimum context slot" error. The coin's mint (a legacy SPL
 * mint, no freeze authority) and its Metaplex metadata (`symbol`) are served too.
 */
export function pumpSolana(f: PumpFixture, o: { shift?: number; tip: number; symbol?: string; mint?: Uint8Array }): FakeSolana {
  const shift = o.shift ?? 0;
  const tx = (sig: string) => f.txs[sig]!;
  const time = (s: StoredTx) => s.blockTime + shift;
  const accounts = new Map<string, { owner: string; data: Uint8Array }>([
    [f.pool.address, { owner: f.pool.owner, data: Uint8Array.from(Buffer.from(f.pool.data, "base64")) }],
    [f.pool.facts.mint0, { owner: SOLANA_PROGRAMS.token, data: o.mint ?? legacyMint(f.pool.coinDecimals) }],
    [metaplexMetadata(f.pool.facts.mint0), { owner: METAPLEX.program, data: metaplexAccount(f.pool.facts.mint0, "Test coin", o.symbol ?? "TEST") }],
  ]);
  // every address's signatures, newest first: the vaults' as recorded, the pool account's the union of both
  const union = [...new Set([...f.quoteHistory, ...f.baseHistory])].sort((a, b) => tx(b).slot - tx(a).slot || f.quoteHistory.indexOf(a) - f.quoteHistory.indexOf(b));
  const lists = new Map<string, string[]>([
    [f.pool.facts.vault1, f.quoteHistory],
    [f.pool.facts.vault0, f.baseHistory],
    [f.pool.address, union],
  ]);
  // a slot for a time, past the recorded ones: about 0.4 s a slot from the recorded tip
  const slotAt = (t: number) => f.finalized.slot + Math.round((t - (f.finalized.blockTime + shift)) / 0.4);
  const fake: FakeSolana = {
    tip: o.tip,
    calls: [],
    accounts,
    async call<T>(method: string, params: readonly unknown[]): Promise<T> {
      fake.calls.push(method);
      switch (method) {
        case "getSlot":
          return slotAt(fake.tip) as T;
        case "getBlockTime":
          return (Number(params[0]) === slotAt(fake.tip) ? fake.tip : null) as T;
        case "getAccountInfo": {
          const a = accounts.get(params[0] as string);
          return { context: { slot: slotAt(fake.tip) }, value: a ? { owner: a.owner, data: [Buffer.from(a.data).toString("base64"), "base64"] } : null } as T;
        }
        case "getSignaturesForAddress": {
          const [address, opts] = params as [string, { limit?: number; before?: string; until?: string; minContextSlot?: number }];
          // a node whose finalized view is behind the slot asked for answers Solana's error, never a shorter list
          if (opts.minContextSlot !== undefined && opts.minContextSlot > slotAt(fake.tip)) throw new Error("Minimum context slot has not been reached");
          let list = (lists.get(address) ?? []).filter((s) => time(tx(s)) <= fake.tip);
          if (opts.before) list = list.slice(list.indexOf(opts.before) + 1);
          if (opts.until) {
            const at = list.indexOf(opts.until);
            if (at >= 0) list = list.slice(0, at);
          }
          return list.slice(0, opts.limit ?? 1_000).map((s) => ({ signature: s, slot: tx(s).slot, err: null, blockTime: time(tx(s)) })) as T;
        }
        case "getTransaction": {
          const s = f.txs[params[0] as string];
          if (!s || time(s) > fake.tip) return null as T;
          return rawOf(f.pool.facts, s, shift) as T;
        }
        default:
          throw new Error(`the fake Solana answers no ${method}`);
      }
    },
  };
  return fake;
}

/** A fixture transaction as getTransaction answers it (json encoding): its vaults' post balances and its pool's events. */
export function rawOf(facts: PoolFacts, s: StoredTx, shift = 0): RawTx {
  const keys = [facts.vault0, facts.vault1, PUMPSWAP.program];
  const tag = hexToBytes(`0x${EVENT_TAG}`);
  return {
    slot: s.slot,
    blockTime: s.blockTime + shift,
    meta: {
      err: null,
      postTokenBalances: Object.entries(s.balances).map(([k, amount]) => ({ accountIndex: keys.indexOf(k), uiTokenAmount: { amount } })),
      innerInstructions: [{ index: 0, instructions: s.events.map((e) => ({ programIdIndex: 2, data: base58Encode(new Uint8Array([...tag, ...hexToBytes(e)])) })) }],
      loadedAddresses: { writable: [], readonly: [] },
    },
    transaction: { message: { accountKeys: keys } },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Robinhood Chain, from the Pons fixture
// ---------------------------------------------------------------------------------------------------------------

const QUANTITY = new Set(["difficulty", "number", "gasLimit", "gasUsed", "timestamp", "baseFeePerGas", "blobGasUsed", "excessBlobGas"]);

/** A header RLP back to eth_getBlockByNumber's fields (keccak of the RLP is its hash). */
export function blockOfRlp(rlp: Hex): Record<string, unknown> & { hash: Hex; number: Hex; timestamp: Hex } {
  const { items } = decodeHeader(rlp);
  const out: Record<string, unknown> = { hash: keccak256(rlp) };
  [...LONDON_FIELDS, ...EXTENSION_FIELDS].slice(0, items.length).forEach((name, i) => {
    const v = items[i]!;
    out[name] = QUANTITY.has(name) ? (v === "0x" ? "0x0" : `0x${BigInt(v).toString(16)}`) : v;
  });
  return out as Record<string, unknown> & { hash: Hex; number: Hex; timestamp: Hex };
}

export interface FakeRobinhood {
  call<T>(method: string, params: readonly unknown[]): Promise<T>;
  /** The head's block time (unix seconds), moved by the test. */
  headTime: number;
  /** RH's `finalized` block number. */
  finalized: bigint;
  calls: string[];
  /** Replace a real block's hash as the chain now reports it (a sequencer reorg, for the recheck). */
  reorg: Map<bigint, Hex>;
}

const ABI = parseAbi(["function getLaunchedToken(address)", "function launches(bytes32)", "function factory()", "function symbol()", "function uid()", "function asset()", "function underlying()", "function UNDERLYING_ASSET_ADDRESS()"]);
const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}` as Hex;

/**
 * Robinhood Chain as the Pons fixture recorded it: each mark's block and child as recorded (rebuilt from their RLP),
 * interpolated blocks between and before them (about 10 a second), a head at `headTime`, the PoolManager's proofs at the
 * recorded blocks, the pool's Swap logs, no Initialize in the recorded span, the coin's Pons records (stack A's factory
 * and hook answering as recorded), its symbol, and no stock-token or wrapper answer.
 */
export function ponsRobinhood(f: PonsFixture, o: { headTime: number; symbol?: string }): FakeRobinhood {
  const real = new Map<bigint, Record<string, unknown> & { hash: Hex; number: Hex; timestamp: Hex }>();
  const proofs = new Map<bigint, PonsFixture["marks"][number]>();
  for (const m of f.marks) {
    real.set(BigInt(m.block.number), blockOfRlp(m.block.headerRlp));
    real.set(BigInt(m.next.number), blockOfRlp(m.next.headerRlp));
    proofs.set(BigInt(m.block.number), m);
  }
  const anchors = [...real.entries()].map(([n, b]) => ({ n, t: Number(BigInt(b.timestamp)) })).sort((a, b) => (a.n < b.n ? -1 : 1));
  const first = anchors[0]!;
  const last = anchors.at(-1)!;
  /** An interpolated block's time: between real blocks, linear and never past the next real one's; else 10 a second. */
  const timeOf = (n: bigint, headTime: number): number => {
    if (n < first.n) return Math.floor(first.t - Number(first.n - n) / 10);
    if (n > last.n) return Math.min(headTime, last.t + Math.floor(Number(n - last.n) / 10));
    let lo = first;
    for (const a of anchors) {
      if (a.n <= n) lo = a;
      else {
        const span = Number(a.n - lo.n);
        return Math.min(a.t, lo.t + Math.floor((Number(n - lo.n) * (a.t - lo.t)) / span));
      }
    }
    return lo.t;
  };
  const synth = (n: bigint, headTime: number) => ({ number: hex(n), hash: keccak256(`0x${n.toString(16).padStart(64, "0")}`), parentHash: keccak256(`0x${(n - 1n).toString(16).padStart(64, "0")}`), timestamp: hex(timeOf(n, headTime)) });
  /** The head at `headTime`: past the recorded span, 10 blocks a second on; inside it, the newest block at or before it. */
  const headNumber = (headTime: number): bigint => {
    if (headTime >= last.t) return last.n + BigInt(Math.max(1, (headTime - last.t) * 10));
    let lo = first.n - 20_000n;
    let hi = last.n;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      if (timeOf(mid, headTime) <= headTime) lo = mid;
      else hi = mid - 1n;
    }
    return lo;
  };
  const stack = PONS.v2.stacks[f.stack.index]!;
  const other = PONS.v2.stacks[1 - f.stack.index]!;
  const fake: FakeRobinhood = {
    headTime: o.headTime,
    finalized: 0n,
    calls: [],
    reorg: new Map(),
    async call<T>(method: string, params: readonly unknown[]): Promise<T> {
      fake.calls.push(method);
      switch (method) {
        case "eth_getBlockByNumber": {
          const tag = params[0] as string;
          if (tag === "latest") {
            const n = headNumber(fake.headTime);
            return (real.get(n) ?? synth(n, fake.headTime)) as T;
          }
          if (tag === "finalized") return { number: hex(fake.finalized) } as T;
          const n = BigInt(tag);
          if (n > headNumber(fake.headTime)) return null as T;
          const r = real.get(n);
          if (r) return (fake.reorg.has(n) ? { ...r, hash: fake.reorg.get(n) } : r) as T;
          return synth(n, fake.headTime) as T;
        }
        case "eth_getProof": {
          const [address, slots, block] = params as [string, Hex[], Hex];
          const m = proofs.get(BigInt(block));
          if (!m || address.toLowerCase() !== UNISWAP.v4.poolManager.toLowerCase()) throw new Error("missing trie node (the fake keeps only the recorded blocks' state)");
          return { accountProof: m.accountProof, storageHash: m.storageRoot, storageProof: [{ key: slots[0], value: "0x0", proof: m.slot0Proof }] } as T;
        }
        case "eth_getLogs": {
          const q = params[0] as { topics: Hex[]; fromBlock: Hex; toBlock: Hex };
          const from = BigInt(q.fromBlock);
          const to = BigInt(q.toBlock);
          if (q.topics[0] === V4_INITIALIZE) return [] as T;
          if (q.topics[0] !== V4_SWAP || q.topics[1]?.toLowerCase() !== f.poolId.toLowerCase()) return [] as T;
          return f.swaps
            .filter((s) => BigInt(s.block) >= from && BigInt(s.block) <= to)
            .map((s) => ({
              address: UNISWAP.v4.poolManager,
              topics: [V4_SWAP, f.poolId],
              data: encodeAbiParameters([{ type: "int128" }, { type: "int128" }, { type: "uint160" }, { type: "uint128" }, { type: "int24" }, { type: "uint24" }], [BigInt(s.amount0), BigInt(s.amount1), BigInt(s.sqrtPriceX96), BigInt(s.liquidity), s.tick, s.fee]),
              blockNumber: hex(s.block),
              logIndex: hex(s.logIndex),
              transactionHash: s.tx,
            })) as T;
        }
        case "eth_getCode":
          return ((params[0] as string).toLowerCase() === f.coin.toLowerCase() ? "0x6080" : "0x") as T;
        case "eth_call": {
          const { to, data } = params[0] as { to: Address; data: Hex };
          const sel = data.slice(0, 10);
          const is = (fn: (typeof ABI)[number]["name"]) => sel === encodeFunctionData({ abi: ABI, functionName: fn, ...(fn === "getLaunchedToken" ? { args: [f.coin] } : fn === "launches" ? { args: [f.poolId] } : {}) } as never).slice(0, 10);
          const t = getAddress(to);
          if (is("factory")) {
            if (t === getAddress(stack.hook)) return encodeAbiParameters([{ type: "address" }], [stack.factory as Address]) as T;
            if (t === getAddress(other.hook)) return encodeAbiParameters([{ type: "address" }], [other.factory as Address]) as T;
          }
          if (is("launches")) {
            const asked = `0x${data.slice(10)}`.toLowerCase();
            if (t === getAddress(stack.hook) && asked === f.poolId.toLowerCase()) return f.hookLaunch.raw as T;
            if (t === getAddress(stack.hook) || t === getAddress(other.hook)) return `0x${"00".repeat(416)}` as T;
          }
          if (is("getLaunchedToken")) {
            const coin = getAddress(`0x${data.slice(34)}`);
            if (t === getAddress(stack.factory) && coin === getAddress(f.coin)) return f.record.raw as T;
            if (t === getAddress(stack.factory) || t === getAddress(other.factory)) return `0x${"00".repeat(480)}` as T;
          }
          if (is("symbol") && t === getAddress(f.coin)) return encodeAbiParameters([{ type: "string" }], [o.symbol ?? "HEY"]) as T;
          if (t === getAddress(ROBINHOOD.stockFactory)) throw new Error("execution reverted");
          throw new Error("execution reverted");
        }
        default:
          throw new Error(`the fake Robinhood Chain answers no ${method}`);
      }
    },
  };
  return fake;
}
