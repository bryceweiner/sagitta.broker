// v4 markets' figures on the site, from the SDK's constants: the proof fee a commit sends and its share of the trade
// (the order summary shows it), the forfeit if a ticket's price goes unproven, where the next proof stands and when the
// page offers "Post price proof", how early to commit before a burn, and a quote market's price units.
import { describe, expect, test } from "bun:test";
import { PLACEHOLDER_PARAMS, PROOF_FEE_DEFAULT, redeemForfeit } from "@sagitta/sdk";
import type { MarketView, ProofView } from "../data/types";
import { price, quoteLabel, quotePrice } from "./format";
import {
  canSelfProve,
  exitLead,
  feeShare,
  FORFEIT_PCT,
  lastCommitBefore,
  LOSS_GAP_H,
  MAX_WAIT_DAYS,
  mintForfeit,
  pctText,
  PROOF_WINDOW_MIN,
  proofFeeNow,
  proofPhase,
  redeemForfeitEth,
  SELF_PROVE_AFTER_S,
  v4Consts,
  windowStart,
} from "./v4";

const E = 10n ** 18n;
const terms = { oracle: "0x0000000000000000000000000000000000000c01", poolId: null, hooks: null, proofFee: PROOF_FEE_DEFAULT.toString(), freezeDue: false, lossRun: null } as const;
const proof = (p: Partial<ProofView>): ProofView => ({ nextTarget: 1_000, fetchBy: 1_010, postBy: 1_120, posted: false, newest: 990, ...p });
type V = Pick<MarketView, "v4" | "proof" | "status">;
const v4 = (p: Partial<ProofView> = {}, status: MarketView["status"] = "active"): V => ({ v4: { ...terms }, proof: proof(p), status });

describe("the house rules, from the contracts' constants", () => {
  test("a 2-minute proof window, a 2% forfeit, 6-hour loss-run gaps and a 7-day freeze", () => {
    expect(PROOF_WINDOW_MIN).toBe(2);
    expect(FORFEIT_PCT).toBe(2);
    expect(LOSS_GAP_H).toBe(6);
    expect(MAX_WAIT_DAYS).toBe(7);
  });
});

describe("the proof fee a commit sends", () => {
  test("the listing's fee on a v4 market, none while it is frozen, none on other markets", () => {
    expect(proofFeeNow({ v4: { ...terms }, status: "active" })).toBe(PROOF_FEE_DEFAULT);
    expect(proofFeeNow({ v4: { ...terms }, status: "paused" })).toBe(PROOF_FEE_DEFAULT);
    expect(proofFeeNow({ v4: { ...terms }, status: "frozen" })).toBe(0n);
    expect(proofFeeNow({ v4: null, status: "active" })).toBe(0n);
  });

  test("at the default fee (2.4e14 wei of HYPE) a 0.001 HYPE mint pays about 24% on top, and 0.01 HYPE about 2.4%", () => {
    expect(feeShare(PROOF_FEE_DEFAULT, E / 1_000n)).toBeCloseTo(0.24, 6);
    expect(feeShare(PROOF_FEE_DEFAULT, E / 100n)).toBeCloseTo(0.024, 6);
    expect(feeShare(PROOF_FEE_DEFAULT, 0n)).toBeNull();
  });

  test("a mint whose price goes unproven gives ceil(2%) of its gross plus its fee to the burn", () => {
    expect(mintForfeit(E / 100n, PROOF_FEE_DEFAULT)).toBe(2n * 10n ** 14n + PROOF_FEE_DEFAULT);
    // rounded up, never toward the ticket
    expect(mintForfeit(10n ** 15n + 1n, 0n)).toBe(2n * 10n ** 13n + 1n);
  });

  test("a cash-out whose price goes unproven gives the full ceil(2%) of its shares at the NAV, on the market's own constants", () => {
    const side = (pot: bigint, supply: bigint) => ({ symbol: "X", name: "X", token: "0x1000000000000000000000000000000000000000" as const, pot: pot.toString(), supply: supply.toString(), nav: 0, leverage: 100, live: true });
    const consts = { virtualShares: "1000000000", virtualAssets: "1000000000", dust: "1000000000", minLiveSupply: "1000000000000" };
    // a whole side of just over MIN_LIVE_SUPPLY: the slice takes it below the threshold, uncapped
    const v = { side: [side(E, 10n ** 12n + 5n), side(E, E)] as MarketView["side"], consts };
    const k = v4Consts(v);
    const want = redeemForfeit({ shares: 10n ** 12n + 5n, supply: 10n ** 12n + 5n, pot: E, fee: PROOF_FEE_DEFAULT, ...k });
    expect(want.sharesForfeited).toBe(20_000_000_001n);
    expect(redeemForfeitEth(v, 0, 10n ** 12n + 5n, PROOF_FEE_DEFAULT)).toBe(want.ethToBurn);
    // without a chain read, core.md §12's constants (the SDK's PLACEHOLDER_PARAMS)
    expect(v4Consts({})).toEqual({ virtualShares: PLACEHOLDER_PARAMS.virtualShares, virtualAssets: PLACEHOLDER_PARAMS.virtualAssets, dust: PLACEHOLDER_PARAMS.dust, minLiveSupply: PLACEHOLDER_PARAMS.minLiveSupply });
    expect(v4Consts({ consts: { ...consts, virtualShares: "7" } }).virtualShares).toBe(7n);
  });
});

describe("where the next proof stands", () => {
  test("idle with nothing waiting, running until the second is over, then waiting, posted or closed", () => {
    expect(proofPhase(null, 1_000)).toBe("idle");
    expect(proofPhase(proof({ nextTarget: null, fetchBy: null, postBy: null }), 1_000)).toBe("idle");
    expect(proofPhase(proof({}), 1_000)).toBe("running");
    expect(proofPhase(proof({}), 1_001)).toBe("waiting");
    expect(proofPhase(proof({}), 1_119)).toBe("waiting");
    expect(proofPhase(proof({}), 1_120)).toBe("closed");
    expect(proofPhase(proof({ posted: true }), 1_005)).toBe("posted");
  });

  test("the page offers to post it a few seconds after the second, until shortly before the window closes", () => {
    expect(canSelfProve(v4(), 1_000 + SELF_PROVE_AFTER_S - 1)).toBe(false);
    expect(canSelfProve(v4(), 1_000 + SELF_PROVE_AFTER_S)).toBe(true);
    expect(canSelfProve(v4(), 1_100)).toBe(true);
    expect(canSelfProve(v4(), 1_116)).toBe(false);
    // not once it is posted, on a frozen market, with nothing waiting, or on another kind of market
    expect(canSelfProve(v4({ posted: true }), 1_010)).toBe(false);
    expect(canSelfProve(v4({}, "frozen"), 1_010)).toBe(false);
    expect(canSelfProve(v4({ nextTarget: null, fetchBy: null, postBy: null }), 1_010)).toBe(false);
    expect(canSelfProve({ v4: null, proof: proof({}), status: "active" }, 1_010)).toBe(false);
  });
});

describe("the burn panel", () => {
  test("to fill before a window's burn, commit at least 2 s before it opens: the ticket fills at the next second's price", () => {
    const w = 1_793_793_600;
    expect(windowStart(w)).toBe(w);
    expect(windowStart(w + 7)).toBe(w);
    expect(lastCommitBefore(w)).toBe(w - 2);
    expect(exitLead(w)).toBe(2);
  });

  test("percents read as the panel prints them", () => {
    expect(pctText(0.2998)).toBe("0.30%");
    expect(pctText(25.9)).toBe("26%");
  });
});

describe("a quote market's price units", () => {
  test("USDG prices in dollars, cbBTC in bitcoin, ETH and feeds as before", () => {
    expect(quotePrice(0.0063, "USDG")).toBe(`$${price(0.0063)}`);
    expect(quotePrice(201.35, "USD")).toBe(`$${price(201.35)}`);
    expect(quotePrice(0.0000021, "ETH")).toBe(`${price(0.0000021)} ETH`);
    expect(quotePrice(0.00000002104, "CBBTC")).toBe(`${price(0.00000002104)} BTC`);
    expect(quotePrice(0.5, "QUOTE")).toBe(`${price(0.5)} QUOTE`);
    expect(quoteLabel("CBBTC")).toBe("cbBTC");
    expect(quoteLabel("USDG")).toBe("USDG");
  });
});
