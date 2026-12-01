// The signer's clock gate (docs/params-elysium.md, "Signer clock gate"): a relayed round's time is a Solana block time
// (a stock reading's Jupiter blockId) or a Chainlink round's timestamp, checked on Elysium against its own block time
// (observed after the last round, not in the future, landing within 60 s). So the signer signs only while three clocks
// agree within CLOCK_GATE_MS: the Solana tip's block time, Elysium's newest block time and the box's own clock. A gap
// means one of them is off (a lagging RPC, a stalled chain, a drifting box clock), and a round signed then could land
// outside its window or claim a time Elysium has not reached. A reading that fails refuses too (cause `rpc`).
//
// A Pons round's marks are Robinhood Chain block times (memecoins, M3): for it the gate holds Robinhood Chain's newest
// block time, Elysium's and the box's within the same CLOCK_GATE_MS (`checkRobinhood`), Solana's tip being no part of it.
// Robinhood Chain's head runs about 1.4 s behind the clock (docs/params-elysium.md, "Memecoins"), well inside the gate.

import type { BoundRpc as EvmRpc } from "../rpc/logs";
import type { BoundRpc as SolanaRpc } from "../rpc/solana";

/** The most the three clocks may disagree by (docs/params-elysium.md): 3 s. */
export const CLOCK_GATE_MS = 3_000;
/** A reading of the tips serves this long. */
export const CLOCK_TTL_MS = 1_000;

export interface Tips {
  /** The Solana tip's block time (unix seconds). */
  readonly solana: number;
  /** Elysium's newest block time (unix seconds). */
  readonly elysium: number;
  /** The box's clock when they were read (ms). */
  readonly box: number;
}

/** The clocks disagree, or could not be read: the signer refuses for now. */
export class ClockRefusal extends Error {
  constructor(
    message: string,
    readonly category: "clock" | "rpc",
  ) {
    super(message);
    this.name = "ClockRefusal";
  }
}

/**
 * How far apart the three clocks are (ms), or why they cannot be compared. A block time is a whole second that lags the
 * block, so each is taken as the middle of its second.
 */
export function clockGap(t: Tips): number {
  const sol = t.solana * 1000 + 500;
  const ely = t.elysium * 1000 + 500;
  return Math.max(Math.abs(sol - t.box), Math.abs(ely - t.box), Math.abs(sol - ely));
}

/** The tips a Pons round's gate reads: Robinhood Chain's newest block time, Elysium's and the box's clock. */
export interface RhTips {
  /** Robinhood Chain's newest block time (unix seconds). */
  readonly robinhood: number;
  readonly elysium: number;
  readonly box: number;
}

/** How far apart Robinhood Chain's newest block time, Elysium's and the box's clock are (ms), each block time mid-second. */
export function rhClockGap(t: RhTips): number {
  const rh = t.robinhood * 1000 + 500;
  const ely = t.elysium * 1000 + 500;
  return Math.max(Math.abs(rh - t.box), Math.abs(ely - t.box), Math.abs(rh - ely));
}

export interface ClockGateOptions {
  /** The Solana tip's block time: getBlockTime of the confirmed slot. */
  readonly solana: (signal?: AbortSignal) => Promise<number>;
  /** Elysium's newest block's timestamp. */
  readonly elysium: (signal?: AbortSignal) => Promise<number>;
  /** Robinhood Chain's newest block's timestamp (Pons rounds), or none: such a round is refused. */
  readonly robinhood?: ((signal?: AbortSignal) => Promise<number>) | null;
  readonly now?: () => number;
  readonly maxGapMs?: number;
}

export class ClockGate {
  readonly #o: ClockGateOptions;
  readonly #now: () => number;
  #last: { tips: Tips; at: number } | null = null;
  #lastRh: { tips: RhTips; at: number } | null = null;

  constructor(o: ClockGateOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  /** The last tips read, for /v1/health. */
  get last(): Tips | null {
    return this.#last?.tips ?? null;
  }

  /** The last Robinhood Chain tips read (a Pons round's gate), for /v1/health. */
  get lastRobinhood(): RhTips | null {
    return this.#lastRh?.tips ?? null;
  }

  /**
   * A Pons round's gate: Robinhood Chain's newest block time, Elysium's and the box's clock now (read again after
   * CLOCK_TTL_MS). Throws ClockRefusal when they do not read or disagree by more than the gate allows.
   */
  async checkRobinhood(signal?: AbortSignal): Promise<RhTips> {
    const read = this.#o.robinhood;
    if (!read) throw new ClockRefusal("this signer reads no Robinhood Chain clock (ELYSIUM_RH_RPC_URL)", "rpc");
    const now = this.#now();
    let tips = this.#lastRh && now - this.#lastRh.at < CLOCK_TTL_MS ? this.#lastRh.tips : null;
    if (!tips) {
      let robinhood: number;
      let elysium: number;
      try {
        [robinhood, elysium] = await Promise.all([read(signal), this.#o.elysium(signal)]);
      } catch (err) {
        throw new ClockRefusal(`the chains' clocks did not read: ${err instanceof Error ? err.message : String(err)}`, "rpc");
      }
      tips = { robinhood, elysium, box: this.#now() };
      this.#lastRh = { tips, at: now };
    }
    const gap = rhClockGap(tips);
    const max = this.#o.maxGapMs ?? CLOCK_GATE_MS;
    if (gap > max) {
      throw new ClockRefusal(
        `the clocks disagree by ${(gap / 1000).toFixed(1)} s, more than ${max / 1000} s: Robinhood Chain's tip reads ${tips.robinhood}, Elysium's ${tips.elysium} and this box ${Math.floor(tips.box / 1000)}`,
        "clock",
      );
    }
    return tips;
  }

  /** The tips now (read again after CLOCK_TTL_MS). Throws ClockRefusal when they do not read or disagree. */
  async check(signal?: AbortSignal): Promise<Tips> {
    const now = this.#now();
    let tips = this.#last && now - this.#last.at < CLOCK_TTL_MS ? this.#last.tips : null;
    if (!tips) {
      let solana: number;
      let elysium: number;
      try {
        [solana, elysium] = await Promise.all([this.#o.solana(signal), this.#o.elysium(signal)]);
      } catch (err) {
        throw new ClockRefusal(`the chains' clocks did not read: ${err instanceof Error ? err.message : String(err)}`, "rpc");
      }
      tips = { solana, elysium, box: this.#now() };
      this.#last = { tips, at: now };
    }
    const gap = clockGap(tips);
    const max = this.#o.maxGapMs ?? CLOCK_GATE_MS;
    if (gap > max) {
      throw new ClockRefusal(
        `the clocks disagree by ${(gap / 1000).toFixed(1)} s, more than ${max / 1000} s: the Solana tip reads ${tips.solana}, Elysium's ${tips.elysium} and this box ${Math.floor(tips.box / 1000)}`,
        "clock",
      );
    }
    return tips;
  }
}

/** The Solana tip's block time over the box's routing: the confirmed slot's getBlockTime. */
export function solanaTipTime(rpc: SolanaRpc): (signal?: AbortSignal) => Promise<number> {
  return async (signal) => {
    const so = signal ? { signal } : {};
    const slot = await rpc.call<number>("getSlot", [{ commitment: "confirmed" }], so);
    const t = await rpc.call<number | null>("getBlockTime", [slot], so);
    if (typeof t !== "number") throw new Error(`slot ${slot} has no block time yet`);
    return t;
  };
}

/** Robinhood Chain's newest block's timestamp over the box's routing (its own upstreams). */
export function robinhoodTipTime(rpc: Pick<EvmRpc, "call">): (signal?: AbortSignal) => Promise<number> {
  return async (signal) => {
    const b = await rpc.call<{ timestamp?: string } | null>("eth_getBlockByNumber", ["latest", false], signal ? { signal } : {});
    if (!b?.timestamp) throw new Error("Robinhood Chain's newest block did not read");
    return Number(BigInt(b.timestamp));
  };
}

/** Elysium's newest block's timestamp over the box's routing. */
export function elysiumTipTime(rpc: Pick<EvmRpc, "call">): (signal?: AbortSignal) => Promise<number> {
  return async (signal) => {
    const b = await rpc.call<{ timestamp?: string } | null>("eth_getBlockByNumber", ["latest", false], signal ? { signal } : {});
    if (!b?.timestamp) throw new Error("Elysium's newest block did not read");
    return Number(BigInt(b.timestamp));
  };
}
