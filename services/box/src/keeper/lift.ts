// The last-chance lift (owner, 2026-11-09). New code.
//
// A prove or burn send is priced at most PROVER_MAX_FEE_GWEI (0.5 gwei, gas.ts), and Nitro refuses a transaction whose
// fee cap is under the base fee: through a base-fee spike above the ceiling no post lands, and a ticket whose reading
// goes unproven refunds less its forfeit. So a send whose target is at its last chance may pay more:
// - when: tau + LIFT_AFTER_S has passed (the reading is about to go unproven; the alarm warns at the same moment), or a
//   freeze is due (a sole poster otherwise picks which price sets the frozen NAV). On the standby (the API box) the last
//   chance comes its own standby delay later (each target's actAt: tau plus STANDBY_PROVE_DELAY_MS, or the window's
//   opening plus STANDBY_BURN_DELAY_MS for a grid second), so it lifts only a post the keeper box has not landed by
//   then, and the two boxes never send the same lifted post;
// - what: up to PROVER_LIFT_MULTIPLE (2) times the current base fee, at most PROVER_LIFT_MAX_GWEI (3 gwei), never less
//   than the normal ceiling; the loop holds it to the lane's lift ceiling, and the signer prices it at that fee;
// - within the rolling hour's net spend: a lifted grid post goes out only while the net spend plus its own worst cost
//   (its gas limit × the lifted fee) stays at or under PROVER_NET_SPEND_CAP_ETH, so its lift never passes the cap;
// - a price that tickets, a due freeze or a retiring market wait on always goes out (owner, 2026-11-10: "tickets always
//   post"): at its last chance it is lifted to the multiple of the base fee (2× when the lift is off) with no gwei
//   ceiling and no cap (mustFee, TxIntent.mustLand); its gas still counts in the hour's net.
// Until then, a post that the base fee would refuse is held rather than sent and refused. The base fee is eth_gasPrice,
// read once in a round that has something to post (prover.ts): Nitro adds no tip, so it tracks the header's
// baseFeePerGas (checked on mainnet 2026-11-09), and BASEFEE inside eth_call reads 0. While it is above the normal
// ceiling, ops are told once (a "Watch:" while the lift can still land posts, a page when it is off), and once more when
// it is back under. The burn itself is never lifted: while the base fee is above the ceiling the burn lane posts no grid
// second and tries no burn (keeper/burn.ts).

import { formatGwei } from "viem";
import type { Alerts } from "../alerts/alerts";

/** A target's last chance: this many seconds after its second (prover.ts POST_PAGE_S warns at the same moment). */
export const LIFT_AFTER_S = 60;
/** A must-land post's multiple of the base fee at its last chance when PROVER_LIFT_MULTIPLE is 0: twice it. */
export const MUST_MULTIPLE_BPS = 20_000;

export interface LiftOptions {
  /** The normal ceiling of the prove and burn lanes (PROVER_MAX_FEE_GWEI). */
  readonly ceilingWei: bigint;
  /** The lift's multiple of the base fee, in basis points (PROVER_LIFT_MULTIPLE × 10,000); 0 turns the lift off. */
  readonly multipleBps: number;
  /** The most a lifted send pays a gas unit (PROVER_LIFT_MAX_GWEI). */
  readonly maxWei: bigint;
}

/** The lift's policy and the base-fee alarm, shared by the prove and burn lanes (one page for both). */
export class FeeLift {
  #above = false;
  constructor(readonly o: LiftOptions) {}

  /** Whether the lift can raise anything: a multiple above 0 and a lift ceiling above the normal one. */
  get on(): boolean {
    return this.o.multipleBps > 0 && this.o.maxWei > this.o.ceilingWei;
  }

  /** The lifted fee cap for a base fee: multiple × base fee, at most the lift's ceiling and never below the normal one. */
  fee(baseFee: bigint): bigint {
    const want = (baseFee * BigInt(this.o.multipleBps)) / 10_000n;
    const capped = want > this.o.maxWei ? this.o.maxWei : want;
    return capped > this.o.ceilingWei ? capped : this.o.ceilingWei;
  }

  /**
   * The fee cap of a must-land post at its last chance: the lift's multiple of the base fee (MUST_MULTIPLE_BPS when the
   * lift is off), with no ceiling, and never below the normal one.
   */
  mustFee(baseFee: bigint): bigint {
    const bps = this.o.multipleBps > 0 ? this.o.multipleBps : MUST_MULTIPLE_BPS;
    const want = (baseFee * BigInt(bps)) / 10_000n;
    return want > this.o.ceilingWei ? want : this.o.ceilingWei;
  }

  /**
   * Whether a target at second `tau` is at its last chance at chain time `nowS` (or a freeze is due). `delayS`: the
   * standby's delay, which puts its last chance that much later than the keeper box's (0 on the keeper box).
   */
  static lastChance(tau: number, nowS: number, freezeDue: boolean, delayS = 0): boolean {
    return freezeDue || nowS >= tau + LIFT_AFTER_S + delayS;
  }

  /**
   * Tells once when the base fee rises above the normal ceiling, and once when it is back under; true while above. With
   * the lift on, posts still land at their last chance, so it is a "Watch:"; with the lift off nothing can land, a page.
   */
  watch(alerts: Pick<Alerts, "error" | "warn" | "resolved">, baseFee: bigint | null): boolean {
    if (baseFee === null) return this.#above;
    const above = baseFee > this.o.ceilingWei;
    if (above && !this.#above) {
      const what = `The network's base fee is ${formatGwei(baseFee)} gwei, above the ${formatGwei(this.o.ceilingWei)} gwei the prover and the burn normally pay (PROVER_MAX_FEE_GWEI).`;
      if (this.on) {
        alerts.warn({
          headline: "gas is above the prover's usual ceiling: posts wait for their last chance",
          what: `${what} Each post now waits until ${LIFT_AFTER_S} s after its second (or a due freeze), then goes out at up to ${this.o.multipleBps / 10_000}× the base fee, at most ${formatGwei(this.o.maxWei)} gwei. Burns, which are never lifted, pause with their grid readings until it falls.`,
          users: "Tickets still fill, a little later: their prices are lifted with no ceiling. Grid posts stay within the hour's net-spend cap.",
          todo: "No action needed for a short spike. Watch the keeper's balance through a lasting one.",
        });
      } else {
        alerts.error({
          headline: "gas is above the prover's ceiling: only prices tickets wait on can land",
          what: `${what} The last-chance lift is off (PROVER_LIFT_MULTIPLE=0): prices that tickets, a due freeze or a retiring market wait on still go out at their last chance at twice the base fee; grid posts and burns wait until it falls.`,
          users: "Tickets still fill, a little later. Burns pause.",
          todo: "Turn the lift on (PROVER_LIFT_MULTIPLE) or raise PROVER_MAX_FEE_GWEI, and restart, if it lasts.",
        });
      }
    } else if (!above && this.#above) {
      alerts.resolved({ headline: `gas is back under the prover's ceiling (${formatGwei(baseFee)} gwei)`, users: "Posts go out at once again." });
    }
    this.#above = above;
    return above;
  }

  get above(): boolean {
    return this.#above;
  }
}
