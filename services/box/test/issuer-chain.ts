// A Solana stand-in for the issuer read's tests (signer/actions.ts, docs/elysium-issuer-actions.md): a set of
// transactions; each address's signature list derived from the keys its transactions name, static or loaded (as
// getSignaturesForAddress indexes them), or given as recorded; the mints' accounts as built (their authorities may change
// with the root), each read with its supply at the finalized root (its base plus every MintTo less every Burn at or below
// it, failed transactions aside); and nodes, each at its own finalized root, that refuse a read asked at a minimum context
// slot above it (-32016), as agave does. Every call is logged with the node that answered.

import { SOLANA_PROGRAMS } from "@sagitta/config/solana";
import { base58Decode, base58Encode } from "@sagitta/sdk";
import type { BoundRpc } from "../src/rpc/solana";
import { movesOf, type MintTx } from "../src/signer/actions";

const T22 = SOLANA_PROGRAMS.token2022;
export const PAYER = "Payer11111111111111111111111111111111111111";

/** One transaction on the stand-in chain (failed when `err` is set: listed, never fetched). */
export interface ChainTx {
  readonly signature: string;
  readonly slot: number;
  readonly err?: unknown;
  readonly tx: MintTx;
}

/** A mint the chain holds: its owner, its account (as of a root, when its authorities change), and its supply before every transaction. */
export interface ChainMint {
  readonly owner?: string;
  readonly data: Uint8Array | ((root: number) => Uint8Array);
  readonly base: bigint;
}

/** A Token-2022 mint account (spl-token's layout, then the account type and TLV extensions as Token-2022 writes them). */
export function mintAccount(o: { mintAuthority: string | null; freezeAuthority?: string | null; supply?: bigint; delegate?: string | null; scaled?: { authority: string | null; multiplier: number; newMultiplier?: number; effectiveAt?: number } | null; extraExtensions?: number[] }): Uint8Array {
  const exts: { type: number; body: Uint8Array }[] = [];
  const key = (k: string | null) => (k === null ? new Uint8Array(32) : base58Decode(k));
  if (o.delegate !== undefined && o.delegate !== null) exts.push({ type: 12, body: key(o.delegate) });
  if (o.scaled) {
    const body = new Uint8Array(56);
    body.set(key(o.scaled.authority), 0);
    const v = new DataView(body.buffer);
    v.setFloat64(32, o.scaled.multiplier, true);
    v.setBigInt64(40, BigInt(o.scaled.effectiveAt ?? 0), true);
    v.setFloat64(48, o.scaled.newMultiplier ?? o.scaled.multiplier, true);
    exts.push({ type: 25, body });
  }
  for (const t of o.extraExtensions ?? []) exts.push({ type: t, body: new Uint8Array(1) });
  const len = 166 + exts.reduce((s, e) => s + 4 + e.body.length, 0);
  const d = new Uint8Array(len);
  const v = new DataView(d.buffer);
  if (o.mintAuthority !== null) {
    v.setUint32(0, 1, true);
    d.set(base58Decode(o.mintAuthority), 4);
  }
  v.setBigUint64(36, o.supply ?? 0n, true);
  d[44] = 6;
  d[45] = 1;
  if (o.freezeAuthority) {
    v.setUint32(46, 1, true);
    d.set(base58Decode(o.freezeAuthority), 50);
  }
  d[165] = 1;
  let at = 166;
  for (const e of exts) {
    v.setUint16(at, e.type, true);
    v.setUint16(at + 2, e.body.length, true);
    d.set(e.body, at + 4);
    at += 4 + e.body.length;
  }
  return d;
}

/** A token instruction's data: a tag and a u64 amount (MintTo 7, Burn 8, MintToChecked 14 and BurnChecked 15 with decimals). */
export const amountData = (tag: number, amount: bigint) => {
  const d = new Uint8Array(tag === 14 || tag === 15 ? 10 : 9);
  d[0] = tag;
  new DataView(d.buffer).setBigUint64(1, amount, true);
  return base58Encode(d);
};
/** SetAuthority's data: [6, type, 0 | 1, new authority]. */
export const setAuthorityData = (type: number, to: string | null) => {
  const d = new Uint8Array(to === null ? 3 : 35);
  d[0] = 6;
  d[1] = type;
  d[2] = to === null ? 0 : 1;
  if (to !== null) d.set(base58Decode(to), 3);
  return base58Encode(d);
};
/** UpdateMultiplier's data: [43, 1, multiplier f64, effective_timestamp i64]. */
export const updateData = (multiplier: number, effectiveAt: number) => {
  const d = new Uint8Array(18);
  d[0] = 43;
  d[1] = 1;
  new DataView(d.buffer).setFloat64(2, multiplier, true);
  new DataView(d.buffer).setBigInt64(10, BigInt(effectiveAt), true);
  return base58Encode(d);
};

/** One token instruction for `txOf`: its accounts by key, its data, and whether a program made it (an inner instruction of the one before). */
export interface Ix {
  readonly accounts: readonly string[];
  readonly data: string;
  readonly inner?: boolean;
}
/** A token balance either side for `txOf`: the account, its owner, its mint and its raw amounts. */
export interface Bal {
  readonly account: string;
  readonly owner: string;
  readonly mint: string;
  readonly pre: bigint;
  readonly post: bigint;
}

/**
 * A successful transaction (as getTransaction's json answers it) of Token-2022 instructions, naming `extra` keys too (a
 * program's accounts: Backpack's carry its delegate, so its history lists every one), with its token balances.
 */
export function txOf(slot: number, ixs: readonly Ix[], o: { extra?: readonly string[]; balances?: readonly Bal[]; loaded?: readonly string[] } = {}): MintTx {
  const keys: string[] = [PAYER, T22];
  const at = (k: string) => {
    const i = keys.indexOf(k);
    return i >= 0 ? i : keys.push(k) - 1;
  };
  for (const k of o.extra ?? []) at(k);
  const loaded = o.loaded ?? [];
  const index = (k: string) => {
    const l = loaded.indexOf(k);
    return l >= 0 ? -1 - l : at(k);
  };
  const raw = ixs.map((ix) => ({ ix, accounts: ix.accounts.map(index) }));
  for (const b of o.balances ?? []) index(b.account);
  const fix = (i: number) => (i >= 0 ? i : keys.length + (-1 - i));
  const top: { programIdIndex: number; accounts: number[]; data: string }[] = [];
  const inner: { index: number; instructions: { programIdIndex: number; accounts: number[]; data: string }[] }[] = [];
  for (const { ix, accounts } of raw) {
    const one = { programIdIndex: 1, accounts: accounts.map(fix), data: ix.data };
    if (ix.inner && top.length) {
      const g = inner.find((x) => x.index === top.length - 1) ?? inner[inner.push({ index: top.length - 1, instructions: [] }) - 1]!;
      g.instructions.push(one);
    } else top.push(one);
  }
  const balances = (side: "pre" | "post") => (o.balances ?? []).map((b) => ({ accountIndex: fix(index(b.account)), mint: b.mint, owner: b.owner, uiTokenAmount: { amount: b[side].toString() } }));
  return {
    slot,
    meta: { err: null, innerInstructions: inner, loadedAddresses: loaded.length ? { writable: [...loaded], readonly: [] } : null, preTokenBalances: balances("pre"), postTokenBalances: balances("post") },
    transaction: { message: { accountKeys: keys, instructions: top } },
  };
}

/** Every key a transaction names, static or loaded: the addresses whose histories list it. */
export const keysOf = (tx: MintTx): string[] => [
  ...tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)),
  ...(tx.meta?.loadedAddresses?.writable ?? []),
  ...(tx.meta?.loadedAddresses?.readonly ?? []),
];

/**
 * The stand-in chain. `lists` (recorded histories) stand in for the index the transactions' keys would make, for the
 * addresses they name; `txs` may be added to as the chain moves on, and `root` moved.
 */
export function solanaChain(o: { mints: Record<string, ChainMint>; txs?: ChainTx[]; lists?: Record<string, readonly { signature: string; slot: number; err?: unknown }[]>; plain?: (signature: string, slot: number) => MintTx; root?: number; time?: (slot: number) => number }) {
  const state = { txs: [...(o.txs ?? [])], root: o.root ?? 0 };
  const calls: { who: string; method: string; params: unknown[] }[] = [];
  let version = -1;
  let index = new Map<string, { signature: string; slot: number; err?: unknown }[]>();
  let byId = new Map<string, ChainTx>();
  const rebuild = () => {
    if (version === state.txs.length) return;
    version = state.txs.length;
    byId = new Map(state.txs.map((t) => [t.signature, t]));
    index = new Map();
    for (const t of state.txs) {
      for (const k of new Set(keysOf(t.tx))) {
        if (o.lists?.[k]) continue;
        const l = index.get(k) ?? [];
        l.push({ signature: t.signature, slot: t.slot, ...(t.err ? { err: t.err } : {}) });
        index.set(k, l);
      }
    }
    for (const [k, l] of Object.entries(o.lists ?? {})) index.set(k, [...l]);
    for (const l of index.values()) l.sort((a, b) => b.slot - a.slot);
  };
  /** The mint's supply at `slot`: its base plus every successful MintTo less every Burn at or below it. */
  const supplyAt = (mint: string, slot: number): bigint => {
    rebuild();
    let s = o.mints[mint]!.base;
    for (const t of state.txs) if (!t.err && t.slot <= slot) for (const m of movesOf(t.tx, mint)) s += m.kind === "mint" ? m.amount : -m.amount;
    return s;
  };
  const account = (mint: string, root: number) => {
    const m = o.mints[mint];
    if (!m) return null;
    const d = Uint8Array.from(typeof m.data === "function" ? m.data(root) : m.data);
    new DataView(d.buffer).setBigUint64(36, supplyAt(mint, root), true);
    return { data: [Buffer.from(d).toString("base64"), "base64"], owner: m.owner ?? T22 };
  };
  /**
   * A node answering at its own finalized root (the chain's, by default); `hook` runs before each of its calls;
   * `firstBlock` is where its ledger starts (0 by default: an archive), which getFirstAvailableBlock answers.
   */
  const node = (who: string, n: { root?: () => number; hook?: (method: string, params: unknown[], signal?: AbortSignal) => Promise<void>; firstBlock?: number } = {}): BoundRpc => {
    const call = async (method: string, params: unknown[] = [], co: { signal?: AbortSignal } = {}): Promise<unknown> => {
      calls.push({ who, method, params });
      if (n.hook) await n.hook(method, params, co.signal);
      if (co.signal?.aborted) throw co.signal.reason;
      rebuild();
      const r = n.root ? n.root() : state.root;
      const cfg = (params[1] ?? {}) as { minContextSlot?: number; before?: string; limit?: number };
      if (cfg.minContextSlot !== undefined && r < cfg.minContextSlot) throw new Error(`-32016 Minimum context slot has not been reached (${r} < ${cfg.minContextSlot})`);
      switch (method) {
        case "getAccountInfo":
          return { context: { slot: r }, value: account(params[0] as string, r) };
        case "getMultipleAccounts":
          return { context: { slot: r }, value: (params[0] as string[]).map((m) => account(m, r)) };
        case "getSignaturesForAddress": {
          const list = (index.get(params[0] as string) ?? []).filter((h) => h.slot <= r);
          let from = 0;
          if (cfg.before) {
            const i = list.findIndex((h) => h.signature === cfg.before);
            if (i < 0) return [];
            from = i + 1;
          }
          return list.slice(from, from + (cfg.limit ?? 1_000)).map((h) => ({ signature: h.signature, slot: h.slot, err: h.err ?? null }));
        }
        case "getTransaction": {
          const t = byId.get(params[0] as string);
          if (t) return t.slot <= r ? t.tx : null;
          // a recorded history's transaction that did nothing to the replay's mints
          for (const l of index.values()) {
            const h = l.find((x) => x.signature === params[0]);
            if (h && o.plain) return h.slot <= r ? o.plain(h.signature, h.slot) : null;
          }
          return null;
        }
        case "getFirstAvailableBlock":
          return n.firstBlock ?? 0;
        case "getBlocks": {
          const [s, e] = params as [number, number];
          const out: number[] = [];
          for (let x = s; x <= Math.min(e, r); x++) out.push(x);
          return out;
        }
        case "getBlocksWithLimit":
          return [params[0] as number];
        case "getBlockTime":
          return o.time ? o.time(params[0] as number) : 1_786_000_000 + Math.floor((params[0] as number) * 0.4);
        case "getSlot":
          return r;
        default:
          throw new Error(`unexpected ${method}`);
      }
    };
    return { priority: "keeper", call, callWithMeta: async (m: string, p: unknown[] = [], co: { signal?: AbortSignal } = {}) => ({ result: await call(m, p, co), via: who }), has: () => true } as unknown as BoundRpc;
  };
  const count = (method: string, who?: string, address?: string) => calls.filter((c) => c.method === method && (who === undefined || c.who === who) && (address === undefined || c.params[0] === address)).length;
  return { state, calls, node, count, supplyAt };
}
