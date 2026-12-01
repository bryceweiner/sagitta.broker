// A fake chain for the v4 lanes (keeper/prover.ts, keeper/burn.ts): v4 markets as records (config, state, tickets),
// pool oracles' readings, V4StateRoots' roots and the BurnVault, with a clock in chain seconds. A post or a burn sent
// through `apply` changes the records as the contracts would (a post stores the reading with its beneficiary as
// poster; aggregate3 runs its calls in order; buyAndBurn credits each unpaid grid reading's poster the grid fee, then
// spends, or reverts NothingToSpend when the spend would be less than its credits; claim pays the caller's owed). The
// vault's GridFeeCredited and Claimed are kept as logs that `rpc()` serves (eth_getLogs, eth_blockNumber), so the real
// prover-fees chore reads them. Nothing here talks to a network.

import { INFRA, type PoolKey } from "@sagitta/config";
import { burnVaultAbi, v4PoolOracleAbi, v4StateRootsAbi, type V4Proof } from "@sagitta/sdk";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, parseAbi, type Address, type Hex } from "viem";
import type { Broadcast, Signer, TxIntent } from "../src/keeper/loop";
import type { ChainClock, ProverChain, ReadingAt, Snapshot, V4Config, V4State, V4Ticket, VaultState } from "../src/keeper/v4chain";
import type { BoundRpc, LogFilter, RpcLog } from "../src/rpc/logs";

const AGGREGATE3 = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
export const KEEPER = "0x000000000000000000000000000000000000beef" as Address;
export const ROOTS = "0x00000000000000000000000000000000000000b2" as Address;
export const VAULT = "0x00000000000000000000000000000000000000b1" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

export interface FakeV4Market {
  cfg: V4Config;
  state: V4State;
  tickets: V4Ticket[];
}

let n = 0;
export const addr = (prefix: string): Address => `0x${prefix}${(++n).toString(16).padStart(40 - prefix.length, "0")}` as Address;

export class FakeV4Chain implements ProverChain {
  ts = 1_800_000_000;
  block = 100_000;
  readonly markets = new Map<Address, FakeV4Market>();
  readonly readings = new Map<string, ReadingAt>();
  readonly roots = new Set<number>();
  /** Every proof fetch: oracle, second, the chain time it was asked at, and whether from the deep archive. */
  readonly fetches: { oracle: Address; tau: number; at: number; deep?: boolean }[] = [];
  /** Oracles whose post fails inside an aggregate3 (allowFailure: skipped) or alone (the transaction reverts). */
  readonly failPosts = new Set<string>();
  /** Oracles whose post is mined but stores nothing (a no-op post): the reading never appears. */
  readonly dropPosts = new Set<string>();
  /** Every applied post: the second, the oracles and how (postWithRoot, post, aggregate3), at chain time. */
  readonly posts: { tau: number; oracles: Address[]; via: string; at: number }[] = [];
  readonly burns: { at: number }[] = [];
  noops = 0;
  /** Why a proof fetch fails (null: it works). */
  proofError: string | null = null;
  /** Why an estimate reverts for a call to `to` (null: it does not). */
  reverts: (to: Address, data: Hex) => string | null = () => null;
  /** An error object an estimate throws instead (Nitro's shape: "execution reverted" with the selector in data). */
  estimateThrows: ((to: Address) => unknown) | null = null;
  /** The latest block is the proven second's own child (a proof's block is the head's parent). */
  childLatest = false;
  /** MarketCreated reads that fail, by call number (a slow scan's timeout). */
  failScans = new Set<number>();
  vaultState: VaultState = { token: ZERO, priceSource: ZERO, burner: ZERO, maxSpend: 0n, ceiling: 10n ** 17n, previewSpend: 0n, lastBurnAt: 0, nextBurnWindow: 0, balance: 0n, gridFee: 160_000_000_000_000n, totalOwed: 0n, owed: 0n };
  vaultOracle: Address | null = null;
  /** The vault's owed(account), by lowercase account; and the grid seconds it has paid (gridPaid). */
  readonly owedBy = new Map<string, bigint>();
  readonly gridPaid = new Set<number>();
  /** Each burn's credits: the grid seconds paid and to whom. */
  readonly credits: { tau: number; poster: Address; amount: bigint; at: number }[] = [];
  /** Each claim: account, to, amount. */
  readonly claims: { account: Address; to: Address; amount: bigint; at: number }[] = [];
  /** The vault's logs (GridFeeCredited, Claimed), as eth_getLogs returns them. */
  readonly logs: RpcLog[] = [];
  #quiet = false;
  #quietTs = 0;
  /** A quiet chain: no block since this was set, so the head's timestamp stays where it was (blocks come with transactions). */
  get quiet(): boolean {
    return this.#quiet;
  }
  set quiet(v: boolean) {
    this.#quiet = v;
    this.#quietTs = this.ts;
  }

  tick(s = 1): void {
    this.ts += s;
    if (!this.quiet) this.block += s * 10;
  }

  market(o: { oracle?: Address; proofFee?: bigint; status?: number; retireTime?: number; freezeDue?: boolean; lastLossAt?: number; kind?: number } = {}): Address {
    const m = addr("ca");
    this.markets.set(m, {
      cfg: { oracle: o.oracle ?? addr("0c"), proofFee: o.proofFee ?? 120_000_000_000_000n, kind: o.kind ?? 2, coin: addr("c0"), quote: ZERO },
      state: { status: o.status ?? 0, head: 0n, tail: 0n, lastTime: 0, runStart: 0, lastLossAt: o.lastLossAt ?? 0, retireTime: o.retireTime ?? 0, freezeDue: o.freezeDue ?? false, pots: [10n ** 18n, 10n ** 18n], supply: [10n ** 21n, 10n ** 21n] },
      tickets: [],
    });
    return m;
  }

  /** A ticket committed now (or at `commitTime`). */
  commit(market: Address, o: { amount?: bigint; kind?: number; side?: number; commitTime?: number } = {}): V4Ticket {
    const m = this.markets.get(market)!;
    const t: V4Ticket = { id: m.state.tail, commitTime: o.commitTime ?? this.ts, kind: o.kind ?? 0, side: o.side ?? 0, amount: o.amount ?? 10n ** 16n, recipient: addr("ee"), refundTo: addr("ef"), feePaid: true };
    m.tickets.push(t);
    m.state = { ...m.state, tail: m.state.tail + 1n };
    this.commits.push({ market, block: this.block });
    return t;
  }

  /** Each ticket's Committed, by block (committed()); failCommitted makes the next reads throw. */
  readonly commits: { market: Address; block: number }[] = [];
  failCommitted = false;
  async committed(from: number | null) {
    if (this.failCommitted) throw new Error("eth_getLogs: no answer within 3000 ms");
    if (from === null) return { block: this.block, markets: [] };
    return { block: this.block, markets: [...new Set(this.commits.filter((c) => c.block >= from && c.block <= this.block).map((c) => c.market.toLowerCase() as Address))] };
  }

  setState(market: Address, s: Partial<V4State>): void {
    const m = this.markets.get(market)!;
    m.state = { ...m.state, ...s };
  }

  /** Someone else posts second tau on oracle. */
  postBy(oracle: Address, tau: number, poster: Address): void {
    this.readings.set(`${oracle.toLowerCase()}:${tau}`, { status: 1, sqrtPriceX96: 1n << 96n, poster: poster.toLowerCase() as Address });
  }

  /** The head's timestamp, set by hand (a quiet chain whose one new block is the second's child). */
  headTs: number | null = null;

  #clock(): ChainClock {
    return { block: this.block, ts: this.headTs ?? (this.#quiet ? this.#quietTs : this.ts) };
  }

  #reading(oracle: Address, tau: number): ReadingAt {
    const r = this.readings.get(`${oracle.toLowerCase()}:${tau}`);
    if (r) return r;
    const newest = Math.max(0, ...[...this.readings.keys()].filter((k) => k.startsWith(`${oracle.toLowerCase()}:`)).map((k) => Number(k.split(":")[1])));
    const lost = this.ts >= tau + 120 && newest > tau;
    return { status: lost ? 2 : 0, sqrtPriceX96: 0n, poster: ZERO };
  }

  /** Markets whose next config read fails (once each). */
  readonly failConfig = new Set<Address>();
  async configs(markets: readonly Address[]) {
    const out = new Map(markets.filter((m) => this.markets.has(m) && !this.failConfig.has(m)).map((m) => [m, this.markets.get(m)!.cfg]));
    for (const m of markets) this.failConfig.delete(m);
    return out;
  }

  /** The markets each snapshot read. */
  readonly snapshots: Address[][] = [];
  async snapshot(markets: readonly Address[], readings: readonly { oracle: Address; tau: number }[], roots: readonly number[] = []): Promise<Snapshot> {
    this.snapshots.push([...markets]);
    const states = new Map<Address, V4State>();
    for (const m of markets) {
      const x = this.markets.get(m);
      if (x) states.set(m, x.state);
    }
    return {
      clock: this.#clock(),
      states,
      readings: new Map(readings.map((r) => [`${r.oracle.toLowerCase()}:${r.tau}`, this.#reading(r.oracle, r.tau)])),
      roots: new Map(roots.map((t) => [t, this.roots.has(t)])),
    };
  }

  async tickets(market: Address, fromId: bigint, max: number) {
    const m = this.markets.get(market)!;
    return m.tickets.filter((t) => t.id >= fromId && t.id >= m.state.head).slice(0, max);
  }

  async poolKey(oracle: Address): Promise<PoolKey> {
    return { currency0: ZERO, currency1: oracle, fee: 0, tickSpacing: 200, hooks: ZERO };
  }

  async rootStored(tau: number) {
    return this.roots.has(tau);
  }

  async proof(key: PoolKey, tau: number, o: { deep?: boolean } = {}): Promise<V4Proof> {
    this.fetches.push({ oracle: key.currency1.toLowerCase() as Address, tau, at: this.ts, ...(o.deep ? { deep: true } : {}) });
    if (this.proofError) throw new Error(this.proofError);
    if (this.#clock().ts <= tau) throw new Error(`second ${tau} is not over yet`);
    return { tau, headerB: "0x01", headerNext: "0x02", accountProof: ["0x03"], slot0Proof: ["0x04"], blockNumber: BigInt(this.block - (this.childLatest ? 1 : 5)), poolId: `0x${"11".repeat(32)}`, sqrtPriceX96: 1n << 96n, tick: 0, stateRoot: `0x${"22".repeat(32)}`, storageRoot: `0x${"33".repeat(32)}` };
  }

  async estimateGas(from: Address, tx: { to: Address; data: Hex; value: bigint }) {
    const thrown = this.estimateThrows?.(tx.to);
    if (thrown) throw thrown;
    const why = this.reverts(tx.to, tx.data);
    if (why) throw new Error(`execution reverted: ${why}`);
    if (tx.to.toLowerCase() === VAULT.toLowerCase()) {
      const f = decodeFunctionData({ abi: burnVaultAbi, data: tx.data });
      if (f.functionName === "claim") {
        if ((this.owedBy.get(from.toLowerCase()) ?? 0n) === 0n) throw new Error(`execution reverted: NothingOwed(${from})`);
        return 57_000n; // BurnVault.claim's 35,939 plus the 21,000 every transaction pays
      }
      if (f.functionName === "buyAndBurn") {
        const plan = this.#burnPlan();
        if ("reverts" in plan) throw new Error(`execution reverted: ${plan.reverts}`);
      }
    }
    return 200_000n;
  }

  async vault(_burnVault?: Address, account?: Address) {
    return { vault: { ...this.vaultState, owed: account ? (this.owedBy.get(account.toLowerCase()) ?? 0n) : 0n }, oracle: this.vaultOracle };
  }

  /** The grid fees buyAndBurn would credit now: each unpaid grid second of this window and the three before it, to its poster. */
  #gridCredits(): { tau: number; poster: Address }[] {
    const j = Math.floor(this.ts / 600);
    const out: { tau: number; poster: Address }[] = [];
    for (let i = 0; i < 4; i++) {
      const tau = (j - i) * 600 - 1;
      if (this.gridPaid.has(tau) || !this.vaultOracle) continue;
      const r = this.#reading(this.vaultOracle, tau);
      if (r.status === 1 && r.poster !== ZERO) out.push({ tau, poster: r.poster });
    }
    return out;
  }

  /** What buyAndBurn would do now: its credits and spend, or why it reverts (NothingToSpend). */
  #burnPlan(): { credits: { tau: number; poster: Address }[]; spend: bigint } | { reverts: string } {
    const credits = this.#gridCredits();
    const credited = BigInt(credits.length) * this.vaultState.gridFee;
    // previewSpend is the knob the tests set; the credits leave the free balance first, 5% of them off the spend
    const spend = this.vaultState.previewSpend - (credited * 500n) / 10_000n;
    if (spend <= 0n || spend < credited) return { reverts: "NothingToSpend()" };
    return { credits, spend };
  }

  #log(event: "GridFeeCredited" | "Claimed", args: readonly [bigint, Address] | readonly [Address, Address], amount: bigint, hash: Hex): void {
    const topics = encodeEventTopics({ abi: burnVaultAbi, eventName: event, args: event === "GridFeeCredited" ? { tau: args[0] as bigint, poster: args[1] as Address } : { account: args[0] as Address, to: args[1] as Address } } as never) as Hex[];
    this.logs.push({ address: VAULT, topics, data: encodeAbiParameters([{ type: "uint256" }], [amount]), blockNumber: `0x${this.block.toString(16)}`, blockHash: "0x00", logIndex: `0x${this.logs.length.toString(16)}`, transactionHash: hash, transactionIndex: "0x0" });
  }

  /** A BoundRpc over this chain: eth_blockNumber, receipts (none), and eth_getLogs of the vault's logs. */
  rpc(): BoundRpc {
    const match = (l: RpcLog, f: LogFilter) => {
      const addrs = f.address === undefined ? null : (Array.isArray(f.address) ? f.address : [f.address]).map((a) => String(a).toLowerCase());
      if (addrs && !addrs.includes(l.address.toLowerCase())) return false;
      const n = Number(l.blockNumber);
      if (n < Number(f.fromBlock) || n > Number(f.toBlock)) return false;
      return (f.topics ?? []).every((t, i) => t === null || t === undefined || (Array.isArray(t) ? t.map((x) => String(x).toLowerCase()) : [String(t).toLowerCase()]).includes((l.topics[i] ?? "").toLowerCase()));
    };
    return {
      priority: "keeper",
      call: async <T>(method: string, params?: readonly unknown[]) =>
        method === "eth_blockNumber"
          ? (`0x${this.block.toString(16)}` as T)
          : method === "eth_getBlockByNumber" && Number(params?.[0]) <= this.block
            ? ({ number: params?.[0] } as T)
            : (null as T),
      callWithMeta: async <T>(method: string) => ({ result: (method === "eth_blockNumber" ? `0x${this.block.toString(16)}` : null) as T, via: "fake" }),
      getLogs: async (f) => this.logs.filter((l) => match(l, f)),
    };
  }

  async readingsOf(oracle: Address, taus: readonly number[]) {
    return new Map(taus.map((t) => [t, this.#reading(oracle, t)]));
  }

  async clock() {
    return this.#clock();
  }

  async readContract<T>(): Promise<T> {
    throw new Error("readContract is not faked here");
  }

  /** Each mined send's cost (gasUsed × effectiveGasPrice), by hash; and the gas price eth_gasPrice answers. */
  readonly costs = new Map<string, bigint>();
  price = 100_000_000n; // 0.1 gwei
  /** gasUsed of each send (the fake's measure): a solitary post's, 444,883 as a transaction (contracts/snapshots/V4.json). */
  postGasUsed = 444_883n;
  /** Hashes whose receipt has not shown up yet (the signer gave up waiting). */
  readonly noReceipt = new Set<string>();
  async txCost(hash: Hex) {
    return this.noReceipt.has(hash) ? null : (this.costs.get(hash) ?? null);
  }
  async gasPrice() {
    return this.price;
  }

  /** The V4MarketFactory's nonce: one more per market `listMarket` adds; markets created since `from` by block. */
  factoryCount = 1;
  readonly created: { market: Address; block: number }[] = [];
  /** The nonce as of the head: one plus three per market created at or below it. */
  async factoryNonceAt() {
    return { value: 1 + 3 * this.created.filter((c) => c.block <= this.block).length, block: this.block };
  }
  /** Each MarketCreated read: its range. */
  readonly scans: { from: number; to: number }[] = [];
  async marketsCreated(_f: Address, from: number, to: number) {
    this.scans.push({ from, to });
    if (this.failScans.has(this.scans.length)) throw new Error("eth_getLogs: no answer within 3000 ms");
    return this.created.filter((c) => c.block >= from && c.block <= to).map((c) => c.market);
  }
  async blockNumber() {
    return this.block;
  }
  /** A market listed now (in the next block, or at `block`) on the factory, on no market list yet. */
  listMarket(o: Parameters<FakeV4Chain["market"]>[0] = {}, block = this.block + 1): Address {
    const m = this.market(o);
    this.factoryCount += 3;
    this.created.push({ market: m, block });
    return m;
  }

  /** A send, as the contracts would take it (`from`, the signer; `hash`, the transaction's, for its logs). */
  apply(tx: TxIntent, hash: Hex = "0x00", from: Address = KEEPER): void {
    if (tx.to.toLowerCase() === INFRA.multicall3.toLowerCase()) {
      const { args } = decodeFunctionData({ abi: AGGREGATE3, data: tx.data });
      const oracles: Address[] = [];
      let tau = 0;
      for (const c of args[0]) {
        if (c.target.toLowerCase() === ROOTS.toLowerCase()) {
          const r = decodeFunctionData({ abi: v4StateRootsAbi, data: c.callData });
          this.roots.add(Number((r.args![0] as { tau: number }).tau));
          continue;
        }
        const p = decodeFunctionData({ abi: v4PoolOracleAbi, data: c.callData });
        tau = Number(p.args![0]);
        if (this.failPosts.has(c.target.toLowerCase())) {
          if (!c.allowFailure) throw new Error("execution reverted: a sub-call failed");
          continue; // allowFailure: the aggregate succeeds without this post
        }
        this.postBy(c.target, tau, p.args![2] as Address);
        oracles.push(c.target.toLowerCase() as Address);
      }
      this.posts.push({ tau, oracles, via: "aggregate3", at: this.ts });
      return;
    }
    if (tx.to.toLowerCase() === VAULT.toLowerCase()) {
      const f = decodeFunctionData({ abi: burnVaultAbi, data: tx.data });
      if (f.functionName === "claim") {
        const amount = this.owedBy.get(from.toLowerCase()) ?? 0n;
        if (amount === 0n) throw new Error(`execution reverted: NothingOwed(${from})`);
        const to = f.args![0] as Address;
        this.owedBy.set(from.toLowerCase(), 0n);
        this.vaultState = { ...this.vaultState, totalOwed: this.vaultState.totalOwed - amount, balance: this.vaultState.balance - amount };
        this.claims.push({ account: from.toLowerCase() as Address, to: to.toLowerCase() as Address, amount, at: this.ts });
        this.#log("Claimed", [from, to], amount, hash);
        return;
      }
      const plan = this.#burnPlan();
      if ("reverts" in plan) throw new Error(`execution reverted: ${plan.reverts}`);
      const fee = this.vaultState.gridFee;
      for (const c of plan.credits) {
        this.gridPaid.add(c.tau);
        this.owedBy.set(c.poster.toLowerCase(), (this.owedBy.get(c.poster.toLowerCase()) ?? 0n) + fee);
        this.credits.push({ tau: c.tau, poster: c.poster, amount: fee, at: this.ts });
        this.#log("GridFeeCredited", [BigInt(c.tau), c.poster], fee, hash);
      }
      const credited = BigInt(plan.credits.length) * fee;
      this.vaultState = { ...this.vaultState, lastBurnAt: this.ts, nextBurnWindow: this.ts + 60, totalOwed: this.vaultState.totalOwed + credited, balance: this.vaultState.balance - plan.spend };
      this.burns.push({ at: this.ts });
      return;
    }
    if (tx.to.toLowerCase() === KEEPER.toLowerCase()) {
      this.noops++;
      if (!this.childLatest) this.quiet = false;
      return;
    }
    const p = decodeFunctionData({ abi: v4PoolOracleAbi, data: tx.data });
    if (this.failPosts.has(tx.to.toLowerCase())) throw new Error("execution reverted: the post failed");
    if (this.dropPosts.has(tx.to.toLowerCase())) {
      this.posts.push({ tau: Number(p.functionName === "postWithRoot" ? (p.args![0] as { tau: number }).tau : p.args![0]), oracles: [], via: "dropped", at: this.ts });
      return;
    }
    if (p.functionName === "postWithRoot") {
      const rp = p.args![0] as { tau: number };
      this.roots.add(Number(rp.tau));
      this.postBy(tx.to, Number(rp.tau), p.args![2] as Address);
      this.posts.push({ tau: Number(rp.tau), oracles: [tx.to.toLowerCase() as Address], via: "postWithRoot", at: this.ts });
    } else if (p.functionName === "post") {
      this.postBy(tx.to, Number(p.args![0]), p.args![2] as Address);
      this.posts.push({ tau: Number(p.args![0]), oracles: [tx.to.toLowerCase() as Address], via: "post", at: this.ts });
    }
  }
}

/** A pipelined signer (of `from`, the keeper by default) that applies each send to the fake chain at once. */
export function v4Signer(chain: FakeV4Chain, from: Address = KEEPER): Signer & { sent: TxIntent[] } {
  const sent: TxIntent[] = [];
  let i = 0;
  const go = (tx: TxIntent): { hash: Hex; reverted: Error | null } => {
    sent.push(tx);
    const hash = `0x${(++i).toString(16).padStart(64, "0")}` as Hex;
    try {
      chain.apply(tx, hash, from);
      chain.costs.set(hash, chain.postGasUsed * chain.price);
      return { hash, reverted: null };
    } catch (err) {
      // a reverted transaction is mined too, and pays its gas
      chain.costs.set(hash, chain.postGasUsed * chain.price);
      return { hash, reverted: err instanceof Error ? err : new Error(String(err)) };
    }
  };
  return {
    address: from,
    sent,
    async send(tx) {
      const r = go(tx);
      if (r.reverted) throw r.reverted;
      return r.hash;
    },
    async submit(tx): Promise<Broadcast> {
      const r = go(tx);
      const mined = r.reverted ? Promise.reject(r.reverted) : Promise.resolve(r.hash);
      mined.catch(() => undefined);
      return { hash: r.hash, mined };
    },
  };
}
