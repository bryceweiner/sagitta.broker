// The keeper's signer. The key is KEEPER_PRIVATE_KEY, read only from the box's environment into a
// Secret (config.ts; staging's is generated on the box and never printed). Sends are pipelined: `submit` signs and
// broadcasts at the next nonce and returns, so a chore sends a batch and awaits the receipts together; `send` is a
// submit that waits for its own receipt. Each submit:
// 1. waits for the previous submit to be broadcast (one at a time, whichever lane asks: nonces go out in order);
// 2. checks once that the RPC serves this config's chain;
// 3. settles an earlier transaction nobody waits for any more (its receipt timed out): mined, dropped (its nonce is
//    free again, when nothing was sent after it) or still pending (the submit is refused, so nonces never pile up
//    behind a stuck one);
// 4. takes the nonce from eth_getTransactionCount(pending) when nothing is in flight, else the one after the last it
//    used (never below it: only a send found dropped gives its nonce back);
// 5. prices it with the round's fee cap (gas.ts: max(0.04 gwei, 2 × ArbGasInfo's minimum, 2 × the latest base fee), read
//    once per round), at most the lane's ceiling (TxIntent.maxFee), the intent's tip (none unless it names one:
//    Elysium orders by priority fee, so a last-chance relayed round tips; never above the fee cap), and the chore's gas limit (or its own
//    estimate plus 25%); a last-chance send (TxIntent.lift, keeper/lift.ts) is priced at its maxFee, which the chore
//    set from the base fee and the loop held to the lane's lift ceiling;
// 6. sends it raw: "already known" counts as sent (another upstream took it first), "nonce too low" re-reads the
//    nonce and tries once more unless the transaction itself landed, and a send no upstream answered is kept as in
//    flight (it may have gone out) for the next submit to settle.
// The receipts of everything in flight are polled together, lowest nonce first (a nonce cannot mine before the one
// below it): one call per poll while nothing has mined. A transaction the node no longer knows is broadcast again at
// its nonce, so the ones after it can mine. One pending past stuckMs (25 s) is checked against
// eth_getTransactionCount(latest): a spent nonce (it mined unseen, or another transaction took it) clears it, with an
// alert; otherwise it is signed again at the same nonce with a fee cap of max(the current cap, 2× its own), at most
// 4× the current cap and never above its lane's ceiling, and again after another stuckMs while it stays stuck below that
// ceiling. So the balance a node asks for (gas × fee cap) never passes gas × the lane's ceiling. A send that reverted
// throws, so the loop counts a rejection.
// Simulation is the chores' (work.ts: an eth_call before every send).

import { formatGwei, type Hex, keccak256 } from "viem";
import { type PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";
import type { Alerts } from "../alerts/alerts";
import { errorMessage, type Logger } from "../log";
import { isAlreadyKnown, RpcError } from "../rpc/errors";
import type { BoundRpc } from "../rpc/logs";
import type { Secret } from "../secret";
import { quantity, sleep } from "../util";
import { readFeeCap } from "./gas";
import type { Address, Broadcast, Signer, TxIntent } from "./loop";

export interface KeySignerOptions {
  rpc: BoundRpc;
  chainId: number;
  /** KEEPER_PRIVATE_KEY. Revealed once, here, into the viem account; never logged. */
  key: Secret;
  log: Logger;
  /** The fee cap. Default: gas.ts readFeeCap (the floor, 2 × the minimum, 2 × the latest base fee). */
  feeCap?: (signal: AbortSignal) => Promise<bigint>;
  /** How long one fee cap reading serves; newRound() reads it again. Default 15 s. */
  feeCapTtlMs?: number;
  /** How long a send waits for its receipt. Default 60 s. */
  receiptTimeoutMs?: number;
  /** Receipt poll interval. Default 500 ms (blocks are ~0.25 s). */
  pollMs?: number;
  /** How long a send may stay pending before it is checked and replaced (KEEPER_STUCK_MS). Default 25 s. */
  stuckMs?: number;
  /** How long a fresh send may be unknown to the node before it counts as dropped and goes again. Default 3 s. */
  dropGraceMs?: number;
  /** Ops alerts (a stuck send cleared or replaced), with the explorer their links go to. */
  alerts?: Pick<Alerts, "warn" | "names">;
  /** The clock for a send's age (stuckMs, dropGraceMs, the fee cap's TTL). Default Date.now. */
  now?: () => number;
  /** The timers behind receiptTimeoutMs and pollMs. Default the global ones; tests pass a manual clock. */
  timers?: SignerTimers;
}

/** Timers the signer waits on, so a test can drive them from a manual clock instead of real time. */
export interface SignerTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const REAL_TIMERS: SignerTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
  sleep,
};

interface Receipt {
  status: Hex;
  blockNumber: Hex;
  gasUsed: Hex;
}

/** A send in flight, as /health and the tests see it. */
export interface InFlight {
  hash: Hex;
  nonce: number;
  label: string;
  /** When it (or its latest replacement) was sent. */
  since: number;
  /** What was signed, so a stuck send can be signed again at its nonce. */
  tx: { to: Address; data: Hex; value: bigint; gas: bigint };
  /** Its lane's ceiling on the fee cap (replacements stay under it). */
  ceiling?: bigint;
  maxFeePerGas: bigint;
  /** Times it was replaced. */
  replaced: number;
}

/** A send in flight, with its every signed version and whoever waits for it. */
interface Pending extends InFlight {
  /** The priority fee per gas it tips (its replacements tip the same, within their fee cap). */
  tip: bigint;
  /** Every version sent at this nonce (the first, then each replacement), newest last. */
  hashes: Hex[];
  raw: Hex;
  /** Sends waiting for this one's receipt; none: the next submit settles it. */
  waiters: number;
  /** When the node was last asked whether it still knows it. */
  checkedAt: number;
  /** Replaced by the pass that ran last (the next submit waits briefly for that version). */
  justReplaced: boolean;
  result: Promise<Hex>;
  resolve(hash: Hex): void;
  reject(err: Error): void;
}

/** What /health shows of the signer: sends in flight, the next nonce (null before the first send), the oldest's age. */
export interface SignerStatus {
  readonly inFlight: number;
  readonly nextNonce: number | null;
  readonly oldestMs: number | null;
}

export class SendError extends Error {
  override readonly name = "SendError";
}

export class KeySigner implements Signer {
  readonly address: Address;
  readonly #o: KeySignerOptions;
  readonly #account: PrivateKeyAccount;
  readonly #now: () => number;
  readonly #timers: SignerTimers;
  #queue: Promise<unknown> = Promise.resolve();
  #chainChecked = false;
  /** Sends in flight, by nonce. */
  #pending: Pending[] = [];
  /** The next nonce after the last one this signer used. */
  #next = 0;
  /** After a nonce gap (#passOnce): the node's "pending" count ran ahead of the chain, so the next nonces come from its
   *  "latest" count until a send mines. */
  #distrustPending = false;
  #fee: { cap: bigint; at: number } | null = null;
  #watching: Promise<void> | null = null;
  /** Receipt passes run one at a time (the watcher's and a submit's). */
  #passes: Promise<unknown> = Promise.resolve();
  #alerted = new Set<number>();

  constructor(o: KeySignerOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#timers = o.timers ?? REAL_TIMERS;
    this.#account = privateKeyToAccount(o.key.reveal() as Hex);
    this.address = this.#account.address;
  }

  /** The lowest send still waiting for its receipt, if any (for /health and the tests). */
  get inFlight(): Readonly<InFlight> | null {
    const p = this.#pending[0];
    return p ? { hash: p.hash, nonce: p.nonce, label: p.label, since: p.since, tx: p.tx, maxFeePerGas: p.maxFeePerGas, replaced: p.replaced } : null;
  }

  /** For /health: how many sends are in flight, the nonce the next one takes, and how long the oldest has waited. */
  status(now = this.#now()): SignerStatus {
    const first = this.#pending[0];
    return { inFlight: this.#pending.length, nextNonce: this.#pending.length > 0 || this.#next > 0 ? this.#next : null, oldestMs: first ? now - first.since : null };
  }

  /** Every send in flight, by nonce. */
  get pending(): readonly Readonly<InFlight>[] {
    return this.#pending.map((p) => ({ hash: p.hash, nonce: p.nonce, label: p.label, since: p.since, tx: p.tx, maxFeePerGas: p.maxFeePerGas, replaced: p.replaced }));
  }

  /** A round begins: the next send reads the fee cap again. */
  newRound(): void {
    this.#fee = null;
  }

  async send(tx: TxIntent, signal: AbortSignal): Promise<Hex> {
    return (await this.submit(tx, signal)).mined;
  }

  submit(tx: TxIntent, signal: AbortSignal): Promise<Broadcast> {
    const run = this.#queue.then(() => this.#submit(tx, signal));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #submit(tx: TxIntent, signal: AbortSignal): Promise<Broadcast> {
    const { rpc, log } = this.#o;
    const opts = { signal };
    if (!this.#chainChecked) {
      const id = quantity(await rpc.call("eth_chainId", [], opts));
      if (id !== this.#o.chainId) throw new SendError(`the RPC serves chain ${id}, not ${this.#o.chainId}: nothing sent`);
      this.#chainChecked = true;
    }
    await this.#settle(signal);

    const cap = await this.#feeCap(signal);
    // a last-chance send pays the lifted fee its chore set (at most the lane's lift ceiling): the round's cap would hold it
    // to 2 × the base fee whatever PROVER_LIFT_MULTIPLE says
    const maxFeePerGas = tx.lift && tx.maxFee !== undefined ? tx.maxFee : tx.maxFee !== undefined && tx.maxFee < cap ? tx.maxFee : cap;
    const value = tx.value ?? 0n;
    const tip = tx.tipWei !== undefined && tx.tipWei > 0n ? (tx.tipWei < maxFeePerGas ? tx.tipWei : maxFeePerGas) : 0n;
    const gas = tx.gas ?? ((await this.#estimate(tx, signal)) * 125n) / 100n;
    for (let attempt = 0; ; attempt++) {
      // in flight: the one after the last used, with no call; else the node's count, never below the last used (an
      // upstream that lags behind a mined send would hand it out again)
      const nonce = this.#pending.length > 0 ? this.#next : Math.max(this.#next, await this.#nonceAt(this.#distrustPending ? "latest" : "pending", signal));
      const raw = await this.#account.signTransaction({
        type: "eip1559",
        chainId: this.#o.chainId,
        nonce,
        to: tx.to,
        data: tx.data,
        value,
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas: tip,
      });
      const hash = keccak256(raw);
      const track = () => this.#track({ hash, raw, nonce, label: tx.label, tx: { to: tx.to, data: tx.data, value, gas }, maxFeePerGas, tip, ...(tx.maxFee !== undefined ? { ceiling: tx.maxFee } : {}) });
      try {
        await rpc.call("eth_sendRawTransaction", [raw], opts);
      } catch (err) {
        if (err instanceof RpcError && isAlreadyKnown(err)) {
          // another upstream took it first: it is ours
        } else if (err instanceof RpcError && /nonce too low/i.test(err.message) && attempt === 0) {
          // the transaction may have landed through an upstream that then failed to answer
          if (await this.#known(hash, signal)) log.info("send answered nonce too low, but the transaction is on chain", { hash });
          else {
            this.#next = nonce + 1;
            log.warn("nonce too low: reading the nonce again", { nonce });
            continue;
          }
        } else if (err instanceof RpcError) {
          throw new SendError(`${tx.label}: refused: ${errorMessage(err)}`);
        } else {
          // no upstream answered: it may have gone out anyway, so the next submit settles it first
          track();
          this.#next = nonce + 1;
          throw new SendError(`${tx.label}: no upstream answered the send (${hash}): ${errorMessage(err)}`);
        }
      }
      this.#next = nonce + 1;
      const p = track();
      return { hash, mined: this.#await(p, signal) };
    }
  }

  #track(t: Pick<Pending, "hash" | "raw" | "nonce" | "label" | "tx" | "maxFeePerGas" | "ceiling" | "tip">): Pending {
    let resolve!: (h: Hex) => void;
    let reject!: (e: Error) => void;
    const result = new Promise<Hex>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    result.catch(() => undefined); // nobody may be waiting any more when it settles
    const now = this.#now();
    const p: Pending = { ...t, hashes: [t.hash], since: now, checkedAt: now, replaced: 0, waiters: 0, justReplaced: false, result, resolve, reject };
    this.#pending.push(p);
    this.#pending.sort((a, b) => a.nonce - b.nonce);
    return p;
  }

  /** Waits for `p`'s receipt: its hash once mined, a throw when it reverted; its hash with a warning when none came in time. */
  async #await(p: Pending, signal: AbortSignal): Promise<Hex> {
    p.waiters++;
    this.#watch();
    let timer: unknown;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        p.result,
        new Promise<Hex>((resolve) => {
          timer = this.#timers.setTimeout(() => {
            this.#o.log.warn("no receipt yet; the next send settles it first", { hash: p.hash, nonce: p.nonce, label: p.label });
            resolve(p.hash);
          }, this.#o.receiptTimeoutMs ?? 60_000);
        }),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timer !== undefined) this.#timers.clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      p.waiters--;
    }
  }

  /** Polls the receipts while anyone waits for one. */
  #watch(): void {
    if (this.#watching) return;
    this.#watching = (async () => {
      while (this.#pending.some((p) => p.waiters > 0)) {
        await this.#timers.sleep(this.#o.pollMs ?? 500);
        try {
          await this.#pass(AbortSignal.timeout(15_000), false);
        } catch (err) {
          this.#o.log.debug("receipt poll failed", { err: errorMessage(err) });
        }
      }
    })().finally(() => {
      this.#watching = null;
    });
  }

  /**
   * One pass over the sends in flight, lowest nonce first, until one has no receipt: each mined one settles; the
   * lowest unmined one is broadcast again when the node no longer knows it, and checked and replaced once stuck.
   * `free` (inside a submit): a dropped send with nothing after it gives its nonce back, and the node is asked about a
   * send at once (nobody waits for it any more).
   */
  #pass(signal: AbortSignal, free: boolean): Promise<void> {
    const run = this.#passes.then(() => this.#passOnce(signal, free));
    this.#passes = run.catch(() => undefined);
    return run;
  }

  async #passOnce(signal: AbortSignal, free: boolean): Promise<void> {
    const { log } = this.#o;
    for (;;) {
      const p = this.#pending[0];
      if (!p) return;
      const r = await this.#receiptOf(p, signal);
      if (r) {
        this.#finish(p, r.hash, r.receipt);
        continue;
      }
      const now = this.#now();
      const grace = free ? 0 : (this.#o.dropGraceMs ?? 3_000);
      if (now - p.since >= grace && (free || now - p.checkedAt >= grace)) {
        p.checkedAt = now;
        if (!(await this.#known(p.hash, signal))) {
          if (free && p === this.#pending.at(-1) && p.waiters === 0) {
            log.warn("an earlier send was dropped; its nonce is free again", { hash: p.hash, nonce: p.nonce, label: p.label });
            this.#drop(p, new SendError(`${p.label}: dropped (${p.hash})`));
            this.#next = p.nonce;
            return;
          }
          // the sends after it wait on its nonce: send it again as it was signed
          const again = await this.#rebroadcast(p, signal);
          if (again === "sent") return;
          if (again === "spent") {
            // its nonce went to another transaction (or it mined unseen and its receipt is gone): it is over, and
            // the sends after it may go on
            log.warn("a dropped send's nonce is spent; cleared", { hash: p.hash, nonce: p.nonce, label: p.label });
            this.#tellSpent(p, "the node dropped it");
            this.#drop(p, new SendError(`${p.label}: its nonce ${p.nonce} was spent by another transaction (${p.hash})`));
            continue;
          }
        }
      }
      if (now - p.since >= (this.#o.stuckMs ?? 25_000)) {
        const minutes = Math.round((now - p.since) / 60_000);
        const latest = await this.#nonceAt("latest", signal);
        if (latest > p.nonce) {
          // a provider can keep a dropped hash, or the nonce went to another transaction after a false "dropped"
          log.warn("an earlier send stayed pending, but its nonce is spent; cleared", { hash: p.hash, nonce: p.nonce, label: p.label, minutes });
          this.#tellSpent(p, `it stayed pending ${minutes} min`);
          this.#drop(p, new SendError(`${p.label}: its nonce ${p.nonce} was spent by another transaction (${p.hash})`));
          continue;
        }
        if (latest < p.nonce) {
          // a gap below the lowest send in flight: its nonce was handed out above the chain's next one (an upstream's
          // "pending" count ahead of the chain), so neither it nor anything after it can ever mine. Every send in flight
          // gives its nonce back and the next one starts at the chain's count; their chores send them again.
          log.warn("the sends in flight sit above the chain's next nonce; dropped, the nonce starts again from the chain", { lowest: p.nonce, chain: latest, sends: this.#pending.length, minutes });
          for (const x of [...this.#pending]) this.#drop(x, new SendError(`${x.label}: its nonce ${x.nonce} was above the chain's next nonce ${latest} (${x.hash}); dropped`));
          this.#next = latest;
          this.#distrustPending = true;
          return;
        }
        await this.#replace(p, signal);
      }
      return;
    }
  }

  /** Settles what nobody waits for any more before a new nonce goes out; throws while such a send is still pending. */
  async #settle(signal: AbortSignal): Promise<void> {
    if (!this.#pending.some((p) => p.waiters === 0)) return;
    await this.#pass(signal, true);
    let stale = this.#pending.find((p) => p.waiters === 0);
    if (stale?.justReplaced) {
      // replaced just now: give that version its receipt time before refusing
      const receipt = await this.#receipt(stale.hash, signal);
      if (receipt) this.#finish(stale, stale.hash, receipt);
      stale = this.#pending.find((p) => p.waiters === 0);
    }
    if (stale) throw new SendError(`an earlier send (${stale.label}, ${stale.hash}, nonce ${stale.nonce}) is still pending: nothing sent`);
  }

  #finish(p: Pending, hash: Hex, receipt: Receipt): void {
    if (!this.#pending.includes(p)) return;
    this.#pending = this.#pending.filter((x) => x !== p);
    if (receipt.status !== "0x1") {
      if (p.waiters === 0) this.#o.log.warn("an earlier send reverted on chain", { hash, label: p.label });
      p.reject(new SendError(`${p.label}: reverted on chain in block ${quantity(receipt.blockNumber)} (${hash})`));
      return;
    }
    this.#o.log.debug("mined", { hash, block: quantity(receipt.blockNumber), gas_used: quantity(receipt.gasUsed) });
    this.#distrustPending = false;
    p.resolve(hash);
  }

  #drop(p: Pending, err: Error): void {
    this.#pending = this.#pending.filter((x) => x !== p);
    p.reject(err);
  }

  /** The receipt of whichever version of `p` mined, newest first. */
  async #receiptOf(p: Pending, signal: AbortSignal): Promise<{ hash: Hex; receipt: Receipt } | null> {
    for (const hash of [...p.hashes].reverse()) {
      const receipt = await this.#o.rpc.call<Receipt | null>("eth_getTransactionReceipt", [hash], { signal });
      if (receipt) return { hash, receipt };
    }
    return null;
  }

  /**
   * Sends `p` again as it was signed: "sent" (or already known), "spent" when the node says its nonce is used and the
   * account's mined count is past it, "refused" otherwise (it is then re-signed once stuck).
   */
  async #rebroadcast(p: Pending, signal: AbortSignal): Promise<"sent" | "spent" | "refused"> {
    try {
      await this.#o.rpc.call("eth_sendRawTransaction", [p.raw], { signal });
    } catch (err) {
      if (err instanceof RpcError && isAlreadyKnown(err)) return "sent";
      if (err instanceof RpcError && /nonce too low/i.test(err.message)) {
        // mined just now (the next pass reads its receipt), or taken by another transaction
        if ((await this.#receiptOf(p, signal)) !== null) return "sent";
        return (await this.#nonceAt("latest", signal)) > p.nonce ? "spent" : "refused";
      }
      this.#o.log.warn("a dropped send was refused when sent again", { hash: p.hash, nonce: p.nonce, label: p.label, err: errorMessage(err) });
      return "refused";
    }
    this.#o.log.warn("a send the node no longer knew was sent again at its nonce", { hash: p.hash, nonce: p.nonce, label: p.label });
    return "sent";
  }

  /**
   * Signs a stuck send again at its nonce with a fee cap of max(the current cap, 2× its own), at most 4× the current
   * cap. False when it cannot go higher or the node refused it.
   */
  async #replace(p: Pending, signal: AbortSignal): Promise<boolean> {
    const { rpc, log } = this.#o;
    p.justReplaced = false;
    const cap = await this.#feeCap(signal);
    const doubled = p.maxFeePerGas * 2n;
    const fee = doubled > cap ? doubled : cap;
    // a ceiling, so the balance the node asks for (gas × fee cap) stays near what a send needs, and the lane's own
    let maxFeePerGas = fee < cap * 4n ? fee : cap * 4n;
    if (p.ceiling !== undefined && maxFeePerGas > p.ceiling) maxFeePerGas = p.ceiling;
    if (maxFeePerGas <= p.maxFeePerGas) return false;
    const raw = await this.#account.signTransaction({ type: "eip1559", chainId: this.#o.chainId, nonce: p.nonce, ...p.tx, maxFeePerGas, maxPriorityFeePerGas: p.tip < maxFeePerGas ? p.tip : maxFeePerGas });
    const hash = keccak256(raw);
    try {
      await rpc.call("eth_sendRawTransaction", [raw], { signal });
    } catch (err) {
      if (err instanceof RpcError && /nonce too low/i.test(err.message)) return false; // mined meanwhile: the next pass sees it
      if (!(err instanceof RpcError && isAlreadyKnown(err))) {
        log.warn("a stuck send's replacement was not taken", { hash: p.hash, nonce: p.nonce, label: p.label, err: errorMessage(err) });
        return false;
      }
    }
    const old = p.hash;
    p.hash = hash;
    p.raw = raw;
    p.hashes.push(hash);
    p.since = this.#now();
    p.maxFeePerGas = maxFeePerGas;
    p.replaced++;
    p.justReplaced = true;
    log.warn("replaced a stuck send at its nonce with a higher fee cap", { old, hash, nonce: p.nonce, label: p.label, fee_cap: maxFeePerGas });
    if (!this.#alerted.has(p.nonce)) {
      this.#alerted.add(p.nonce);
      const link = this.#o.alerts?.names.explorer.tx(hash);
      this.#o.alerts?.warn({
        headline: "a keeper transaction was stuck and has been resent with a higher fee",
        what: `"${p.label}" stayed pending at nonce ${p.nonce}, so it went out again at a fee cap of ${formatGwei(maxFeePerGas)} gwei.`,
        users: "Nothing is lost: the work goes through once the new copy is mined.",
        todo: "No action needed unless it repeats; then check the network's gas price.",
        links: [link ? `tx ${link}` : null],
      });
    }
    return true;
  }

  /** Tells ops a pending send was cleared: its nonce went to another transaction (or it was mined unseen). */
  #tellSpent(p: { label: string; hash: Hex; nonce: number }, why: string): void {
    const link = this.#o.alerts?.names.explorer.tx(p.hash);
    this.#o.alerts?.warn({
      headline: "a keeper transaction was cleared: its nonce is used",
      what: `"${p.label}" was sent at nonce ${p.nonce}, but ${why} and that nonce is now used by another transaction (or this one was mined unseen).`,
      users: "If it was not mined, its work is picked up again by the next round; nothing is lost.",
      todo: "No action needed unless it repeats.",
      links: [link ? `tx ${link}` : null],
    });
  }

  async #feeCap(signal: AbortSignal): Promise<bigint> {
    const now = this.#now();
    if (this.#fee && now - this.#fee.at < (this.#o.feeCapTtlMs ?? 15_000)) return this.#fee.cap;
    const cap = await (this.#o.feeCap ?? ((s) => readFeeCap(this.#o.rpc, s).then((f) => f.cap)))(signal);
    this.#fee = { cap, at: now };
    return cap;
  }

  async #nonceAt(tag: "latest" | "pending", signal: AbortSignal): Promise<number> {
    const n = quantity(await this.#o.rpc.call("eth_getTransactionCount", [this.address, tag], { signal }));
    if (n === null) throw new SendError("eth_getTransactionCount returned no nonce");
    return n;
  }

  async #estimate(tx: TxIntent, signal: AbortSignal): Promise<bigint> {
    const value = `0x${(tx.value ?? 0n).toString(16)}`;
    return BigInt(await this.#o.rpc.call<string>("eth_estimateGas", [{ from: this.address, to: tx.to, data: tx.data, value }], { signal }));
  }

  async #known(hash: Hex, signal: AbortSignal): Promise<boolean> {
    return (await this.#o.rpc.call<unknown>("eth_getTransactionByHash", [hash], { signal })) !== null;
  }

  /** Polls one hash's receipt until receiptTimeoutMs. */
  async #receipt(hash: Hex, signal: AbortSignal): Promise<Receipt | null> {
    let expired = false;
    const timer = this.#timers.setTimeout(() => {
      expired = true;
    }, this.#o.receiptTimeoutMs ?? 60_000);
    try {
      for (;;) {
        const r = await this.#o.rpc.call<Receipt | null>("eth_getTransactionReceipt", [hash], { signal });
        if (r) return r;
        if (expired) return null;
        await this.#timers.sleep(this.#o.pollMs ?? 500, signal);
      }
    } finally {
      this.#timers.clearTimeout(timer);
    }
  }
}
