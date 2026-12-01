// A fake chain for the market chores: markets as plain records, needsWork() as each record's `work`, and the calls'
// simulations answered from the records (a bounty, `more`, a revert). A live send through `FakeChain.apply` changes the
// records the way the Market would, so a test can follow a market over several rounds. Upstreams are names with a lag
// each (for logs, for blocks), so a test can model a node or a backend behind the head it was cut at. Nothing here
// talks to a network.

import type { Simulated, UnsignedTx, Work } from "@sagitta/sdk";
import { decodeFunctionData, encodeFunctionResult } from "viem";
import { marketAbi } from "@sagitta/sdk";
import type { KeeperChain, MarketFacts, TicketFacts } from "../src/keeper/chain";
import type { Address, TxIntent } from "../src/keeper/loop";

export type Call = "execute" | "poke" | "retire" | "claim" | "collectFees";

export interface FakeMarket {
  address: Address;
  kind: 0 | 1 | 2;
  status: 0 | 1 | 2;
  work: Work;
  navE36: [bigint, bigint];
  tickets: TicketFacts[];
  /** The keeper's owed on this market. */
  owed: bigint;
  /** What an execute or poke would credit the keeper as its bounty. */
  bounty: bigint;
  /** What an execute would also credit the keeper as proof fees (a v4 price the keeper posted, applied by the call). */
  proofCredit: bigint;
  /** Calls it takes to finish (0 or 1: one). A call leaves `more` while more than one is left. */
  moreCalls: number;
  /** Calls whose simulation reverts, with the error name. */
  reverts: Partial<Record<Call, string>>;
  gas: bigint;
  /** The block its MarketCreated is in. */
  createdAt: number;
}

export const idle = (): Work => ({ executable: false, readingReady: false, lost: false, silent: false, retirable: false, barrier: 0, accruedBurn: 0n });

let n = 0;
export function market(o: Partial<Omit<FakeMarket, "work">> & { work?: Partial<Work> } = {}): FakeMarket {
  n++;
  const { work, ...rest } = o;
  return {
    address: `0x${n.toString(16).padStart(40, "0")}` as Address,
    kind: 0,
    status: 0,
    navE36: [10n ** 36n, 10n ** 36n],
    tickets: [],
    owed: 0n,
    bounty: 0n,
    proofCredit: 0n,
    moreCalls: 0,
    reverts: {},
    gas: 100_000n,
    createdAt: 100,
    ...rest,
    work: { ...idle(), ...work },
  };
}

export class FakeChain implements KeeperChain {
  readonly markets = new Map<Address, FakeMarket>();
  headBlock = 10_000;
  /** The upstream head() says answered it (null: the chain cannot say). */
  headUpstream: string | null = "a";
  /** Where a call that names no upstream lands. */
  anyUpstream = "a";
  /** Blocks each upstream's eth_getLogs answers lag headBlock by: past that it returns what it has, no error (Nitro). */
  readonly logLag = new Map<string, number>();
  /** Blocks each upstream's eth_getBlockByNumber lags headBlock by. */
  readonly blockLag = new Map<string, number>();
  /** The upstream each eth_getLogs went to, in order. */
  readonly logUpstreams: string[] = [];
  gasPriceWei = 10_000_000n; // 0.01 gwei
  /** Every read and simulation, by name, for the tests that count RPC work. */
  readonly calls: string[] = [];
  /** isMarket answers false for these. */
  readonly impostors = new Set<Address>();
  /** The gas limit of the last send applied: a receipt's gasUsed (txCost), at gasPriceWei. */
  lastGas: bigint | null = null;

  constructor(ms: FakeMarket[] = []) {
    for (const m of ms) this.add(m);
  }

  add(m: FakeMarket): FakeMarket {
    this.markets.set(m.address, m);
    return m;
  }

  get(a: Address): FakeMarket {
    const m = this.markets.get(a);
    if (!m) throw new Error(`no fake market ${a}`);
    return m;
  }

  async head() {
    this.calls.push("head");
    return { block: this.headBlock, upstream: this.headUpstream };
  }

  async marketsCreated(from: number, to: number, upstream?: string | null) {
    const u = upstream ?? this.anyUpstream;
    this.calls.push(`logs ${from}-${to}`);
    this.logUpstreams.push(u);
    const top = Math.min(to, this.headBlock - (this.logLag.get(u) ?? 0));
    return [...this.markets.values()].filter((m) => m.createdAt >= from && m.createdAt <= top && !this.impostors.has(m.address)).map((m) => m.address);
  }

  async hasBlock(n: number, upstream?: string | null) {
    this.calls.push(`block ${n}`);
    return n <= this.headBlock - (this.blockLag.get(upstream ?? this.anyUpstream) ?? 0);
  }

  async isMarket(ms: readonly Address[]) {
    this.calls.push("isMarket");
    return ms.map((m) => this.markets.has(m) && !this.impostors.has(m));
  }

  async work(ms: readonly Address[]) {
    this.calls.push("work");
    return new Map(ms.map((m) => [m, { ...this.get(m).work }]));
  }

  async facts(ms: readonly Address[]) {
    this.calls.push("facts");
    return new Map<Address, MarketFacts>(
      ms.map((a) => {
        const m = this.get(a);
        return [a, { address: a, kind: m.kind, status: m.status, head: 0n, tail: BigInt(m.tickets.length), navE36: m.navE36, accruedBurn: m.work.accruedBurn }];
      }),
    );
  }

  async tickets(a: Address, max: number) {
    this.calls.push("tickets");
    return this.get(a).tickets.slice(0, max);
  }

  async owed(ms: readonly Address[], _account: Address) {
    this.calls.push("owed");
    return new Map(ms.map((m) => [m, this.get(m).owed]));
  }

  #call(t: Pick<UnsignedTx, "data">): Call {
    return decodeFunctionData({ abi: marketAbi, data: t.data }).functionName as Call;
  }

  async simulate(_from: Address, t: UnsignedTx): Promise<Simulated> {
    const m = this.get(t.to);
    const fn = this.#call(t);
    this.calls.push(`simulate ${fn}`);
    const err = m.reverts[fn];
    if (err) return { ok: false, error: { name: err, args: [] }, message: "execution reverted" };
    const more = m.moreCalls > 1;
    switch (fn) {
      case "execute":
      case "poke":
        return { ok: true, data: encodeFunctionResult({ abi: marketAbi, functionName: fn, result: { readings: 1n, tickets: 1n, bounty: m.bounty, more } }) };
      case "claim":
        return { ok: true, data: encodeFunctionResult({ abi: marketAbi, functionName: "claim", result: m.owed }) };
      case "collectFees":
        return { ok: true, data: encodeFunctionResult({ abi: marketAbi, functionName: "collectFees", result: m.work.accruedBurn }) };
      case "retire":
        return { ok: true, data: "0x" };
    }
  }

  async credits(_from: Address, market: Address, _account: Address, t: UnsignedTx) {
    const m = this.get(market);
    const fn = this.#call(t);
    this.calls.push(`credits ${fn}`);
    if (m.reverts[fn]) return null;
    return fn === "execute" ? m.bounty + m.proofCredit : fn === "poke" ? m.bounty : null;
  }

  async txCost(_hash: `0x${string}`) {
    this.calls.push("txCost");
    return this.lastGas === null ? null : this.lastGas * this.gasPriceWei;
  }

  async estimateGas(_from: Address, t: UnsignedTx) {
    const m = this.get(t.to);
    this.calls.push("estimate");
    if (m.reverts[this.#call(t)]) throw new Error("execution reverted");
    return m.gas;
  }

  async gasPrice() {
    this.calls.push("gasPrice");
    return this.gasPriceWei;
  }

  /** A live send, as the Market would apply it. */
  apply(t: TxIntent): void {
    const m = this.get(t.to);
    this.lastGas = t.gas ?? null;
    switch (this.#call(t)) {
      case "execute":
        m.owed += m.bounty + m.proofCredit;
        if (m.moreCalls > 0) m.moreCalls--;
        if (m.moreCalls <= 0) m.work = { ...m.work, executable: false, readingReady: false, lost: false, silent: false, barrier: 0 };
        break;
      case "poke":
        m.owed += m.bounty;
        if (m.moreCalls > 0) m.moreCalls--;
        if (m.moreCalls <= 0) m.work = { ...m.work, executable: false, readingReady: false, lost: false, silent: false, barrier: 0 };
        break;
      case "retire":
        m.status = 1;
        m.work = { ...m.work, retirable: false };
        break;
      case "collectFees":
        m.work = { ...m.work, accruedBurn: 0n };
        break;
      case "claim":
        m.owed = 0n;
        break;
    }
  }
}
