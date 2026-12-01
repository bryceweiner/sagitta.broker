// Known values of the TypeScript kernel, plus a replay of the shared vectors that
// contracts/test/unit/MathVectors.t.sol replays against the Solidity libraries.
// math.rs's sqrt_paths and isqrt_exact tests cover bonding-curve settle math, which Sagitta drops.

import { describe, expect, test } from "bun:test";
import * as M from "./math";

type Row = Record<string, string | boolean>;
const vectors = (await Bun.file(`${import.meta.dir}/../../../contracts/test/vectors/math.json`).json()) as Record<
  string,
  Row[]
>;

const int = (row: Row, key: string) => BigInt(row[key] as string);
const flag = (row: Row, key: string) => row[key] as boolean;

function outcome<T>(f: () => T): { ok: true; value: T } | { ok: false; reason: string } {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof M.MathRevert) return { ok: false, reason: e.reason };
    throw e;
  }
}

/** Replays one function's vectors: each row's result must equal `expected(row)`, or revert as the row records. */
function replay<T>(name: string, run: (row: Row) => T, expected: (row: Row) => T) {
  const rows = vectors[name];
  expect(rows, name).toBeDefined();
  expect(rows!.length, name).toBeGreaterThan(50);
  rows!.forEach((row, i) => {
    const got = outcome(() => run(row));
    const reverts = (row.reverts as string | undefined) ?? "";
    const at = `${name} vector #${i} ${JSON.stringify(row)}`;
    if (reverts !== "") {
      expect(got.ok ? "no revert" : got.reason, at).toBe(reverts);
    } else {
      if (!got.ok) throw new Error(`${at} reverted ${got.reason}`);
      expect(got.value, at).toEqual(expected(row));
    }
  });
}

const split = (r: Row): M.Split => ({
  fee: int(r, "fee"),
  net: int(r, "net"),
  toOwn: int(r, "toOwn"),
  toOther: int(r, "toOther"),
  burn: int(r, "burn"),
  bounty: int(r, "bounty"),
  referrer: int(r, "referrer"),
});

const replays: Record<string, () => void> = {
  expWad: () => replay("expWad", (r) => M.expWad(int(r, "x")), (r) => int(r, "r")),
  keepWad: () => replay("keepWad", (r) => M.keepWad(int(r, "leverage"), int(r, "dTickWad")), (r) => int(r, "keep")),
  lossPayment: () =>
    replay(
      "lossPayment",
      (r) => M.lossPayment(int(r, "loserPot"), int(r, "keep"), int(r, "dust")),
      (r) => int(r, "payment"),
    ),
  sharesForMint: () =>
    replay(
      "sharesForMint",
      (r) => M.sharesForMint(int(r, "net"), int(r, "pot"), int(r, "supply"), int(r, "virtualShares"), int(r, "virtualAssets")),
      (r) => int(r, "shares"),
    ),
  ethForRedeem: () =>
    replay(
      "ethForRedeem",
      (r) => M.ethForRedeem(int(r, "shares"), int(r, "pot"), int(r, "supply"), int(r, "virtualShares"), int(r, "virtualAssets")),
      (r) => int(r, "eth"),
    ),
  navWad: () =>
    replay(
      "navWad",
      (r) => M.navWad(int(r, "pot"), int(r, "supply"), int(r, "virtualShares"), int(r, "virtualAssets")),
      (r) => int(r, "nav"),
    ),
  feeOf: () => replay("feeOf", (r) => M.feeOf(int(r, "amount")), (r) => int(r, "fee")),
  fundingRamp: () =>
    replay(
      "fundingRamp",
      (r) => M.fundingRamp(int(r, "mech"), int(r, "ownAfter"), int(r, "otherPot")),
      (r) => int(r, "toOther"),
    ),
  mintSplit: () =>
    replay(
      "mintSplit",
      (r) => M.mintSplit(int(r, "fill"), int(r, "ownPot"), int(r, "otherPot"), flag(r, "hasReferrer"), flag(r, "otherLive")),
      split,
    ),
  redeemSplit: () =>
    replay(
      "redeemSplit",
      (r) => M.redeemSplit(int(r, "payout"), int(r, "ownPot"), int(r, "otherPot"), flag(r, "otherLive")),
      split,
    ),
  capFill: () =>
    replay(
      "capFill",
      (r) => M.capFill(int(r, "gross"), int(r, "headroom")),
      (r) => ({ fill: int(r, "fill"), refund: int(r, "refund") }),
    ),
  executorBounty: () =>
    replay(
      "executorBounty",
      (r) => M.executorBounty(int(r, "fixedBounty"), int(r, "bountyShare")),
      (r) => int(r, "bounty"),
    ),
  twapWad: () =>
    replay(
      "twapWad",
      (r) => M.twapWad(int(r, "startTickCumulative"), int(r, "endTickCumulative"), int(r, "startTs"), int(r, "endTs")),
      (r) => int(r, "twap"),
    ),
  harmonicLiquidity: () =>
    replay(
      "harmonicLiquidity",
      (r) => M.harmonicLiquidity(int(r, "dt"), int(r, "dSecondsPerLiquidityX128")),
      (r) => int(r, "liquidity"),
    ),
  virtualQuoteReserve: () =>
    replay(
      "virtualQuoteReserve",
      (r) => M.virtualQuoteReserve(int(r, "liquidity"), int(r, "twapTickWad"), flag(r, "quoteIsToken1")),
      (r) => int(r, "reserve"),
    ),
  lnWad: () => replay("lnWad", (r) => M.lnWad(int(r, "x")), (r) => int(r, "r")),
  feedTickWad: () =>
    replay(
      "feedTickWad",
      (r) => M.feedTickWad(int(r, "answer"), int(r, "decimals")),
      (r) => ({ ok: flag(r, "ok"), tick: int(r, "tick") }),
    ),
  navE36: () =>
    replay(
      "navE36",
      (r) => M.navE36(int(r, "pot"), int(r, "supply"), int(r, "virtualShares"), int(r, "virtualAssets")),
      (r) => int(r, "nav"),
    ),
  isStep: () => replay("isStep", (r) => M.isStep(int(r, "du")), (r) => flag(r, "step")),
  maturityTime: () =>
    replay(
      "maturityTime",
      (r) => M.maturityTime(Number(r.feedClass) as M.FeedClass, int(r, "obs"), int(r, "lastObs")),
      (r) => int(r, "time"),
    ),
};

describe("shared vectors (contracts/test/vectors/math.json)", () => {
  test("cover every function, and only those", () => {
    // SettleMath and MarketArgs (P1.2; rollSupply and carry from fix round 4; V4-21's participate, settleMintV4 and
    // settleRedeemV4) are replayed by market.test.ts
    const elsewhere = ["settleMint", "settleRedeem", "marketArgs", "rollSupply", "carry", "participate", "settleMintV4", "settleRedeemV4"];
    expect(Object.keys(vectors).filter((k) => k !== "meta" && !elsewhere.includes(k)).sort()).toEqual(
      Object.keys(replays).sort(),
    );
    for (const k of elsewhere) expect(vectors[k], k).toBeDefined();
  });
  for (const [name, run] of Object.entries(replays)) test(name, run);
});

describe("math.rs tests", () => {
  test("keep_factor_l100: a 1% rise (99.5 ticks) at L=100 keeps (1/1.01)^100 within 1e-9", () => {
    const ticks = Math.log(1.01) / Math.log(1.0001);
    const dTickWad = BigInt(Math.trunc(ticks * 1e18));
    const k = Number(M.keepWad(100n, dTickWad)) / 1e18;
    expect(Math.abs(k - (1 / 1.01) ** 100)).toBeLessThan(1e-9);
    // with the exact move, the spec's 0.36971
    expect(M.keepWad(100n, 99_508_283_614_192_134_455n) / 10n ** 13n).toBe(36_971n);
  });

  test("exp_matches_f64: expWad(-y) is within want * 1e-12 + 1e-18 of exp(-y)", () => {
    for (const y of [0.0, 1e-9, 1e-4, 0.01, 0.3, 0.69, 0.7, 1.0, 2.5, 5.0, 10.0, 20.0, 40.0]) {
      const got = Number(M.expWad(-BigInt(Math.trunc(y * 1e18)))) / 1e18;
      const want = Math.exp(-y);
      expect(Math.abs(got - want), `y=${y}`).toBeLessThanOrEqual(want * 1e-12 + 1e-18);
    }
    expect(M.expWad(-44n * M.WAD)).toBe(0n);
  });

  test("loss_and_keep", () => {
    expect(M.lossPayment(1_000_000n, M.WAD, 0n)).toBe(0n);
    expect(M.lossPayment(1_000_000n, 0n, 0n)).toBe(1_000_000n);
    expect(M.lossPayment(1_000_000n, M.WAD / 4n, 0n)).toBe(750_000n);
    // math.rs's mul_q63_q64 line has no counterpart: Sagitta keeps no keep accumulators.
  });
});

describe("kernel behaviour", () => {
  test("moves compound: two 1% rises keep what one 2.01% rise keeps", () => {
    const k = M.keepWad(100n, 99_508_283_614_192_134_455n);
    const both = M.keepWad(100n, 199_016_567_228_384_268_911n);
    const diff = (k * k) / M.WAD - both;
    expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(8n);
  });

  test("a mint's parts sum to the fee and the dust goes to the pots", () => {
    // 26 wei: fee ceil(1.04) = 2; 30% and 10% of 2 round down to 0, so the pots take both wei.
    const dead = M.mintSplit(26n, 0n, 0n, false, false);
    expect(dead).toEqual({ fee: 2n, net: 24n, toOwn: 2n, toOther: 0n, burn: 0n, bounty: 0n, referrer: 0n });
    // A live, smaller other pot takes 90% of the pots' cut, rounded down: 1 of the 2 wei.
    const live = M.mintSplit(26n, 0n, 0n, false, true);
    expect(live).toEqual({ fee: 2n, net: 24n, toOwn: 1n, toOther: 1n, burn: 0n, bounty: 0n, referrer: 0n });
    const r = M.mintSplit(10n ** 18n, 10n * 10n ** 18n, 10n ** 18n, true, true);
    expect(r.toOwn + r.toOther + r.burn + r.bounty + r.referrer).toBe(r.fee);
  });

  test("reverts carry the Solidity error's name", () => {
    expect(() => M.expWad(M.EXP_OVERFLOW_WAD)).toThrow(new M.MathRevert("ExpOverflow"));
    expect(() => M.twapWad(0n, 1n, 5n, 5n)).toThrow(new M.MathRevert("EmptyWindow"));
    expect(() => M.virtualQuoteReserve(1n, M.MAX_TICK_WAD + 1n, true)).toThrow(new M.MathRevert("TickOutOfRange"));
    expect(() => M.sharesForMint(1n, 0n, 0n, 1n, 0n)).toThrow(new M.MathRevert("FullMulDivFailed"));
    expect(() => M.redeemSplit(10n ** 18n, 0n, 0n, true)).toThrow(new M.MathRevert(M.PANIC_ARITHMETIC));
  });

  test("arguments outside their Solidity types are rejected", () => {
    expect(() => M.keepWad(-1n, 0n)).toThrow(RangeError);
    expect(() => M.expWad(1n << 255n)).toThrow(RangeError);
    expect(() => M.twapWad(1n << 55n, 0n, 0n, 1n)).toThrow(RangeError);
    expect(() => M.harmonicLiquidity(1n << 32n, 1n)).toThrow(RangeError);
    expect(() => M.virtualQuoteReserve(1n << 128n, 0n, true)).toThrow(RangeError);
    expect(() => M.lnWad(1n << 255n)).toThrow(RangeError);
    expect(() => M.feedTickWad(1n, -1n)).toThrow(RangeError);
    expect(() => M.isStep(-(1n << 255n) - 1n)).toThrow(RangeError);
    expect(() => M.maturityTime(M.FeedClass.Crypto, -1n, 0n)).toThrow(RangeError);
  });
});

describe("FeedMath", () => {
  test("ETH at 2,285.6167 USD (8 decimals) is 77,347.7787 ticks, 3.36e-15 relative above ln(P)/ln(1.0001)", () => {
    const { ok, tick } = M.feedTickWad(228_561_670_000n, 8n);
    expect(ok).toBe(true);
    // 60-digit Python: ln(2285.6167) / ln(1.0001) = 77347.778706180724405..., and with the contracts' truncated
    // ln(1.0001) (LN_1_0001_WAD): 77347.778706180983790744...
    expect(tick).toBe(77_347_778_706_180_983_789_191n);
    const exact = 77_347_778_706_180_724_405_019n;
    expect(tick > exact).toBe(true);
    expect(tick - exact).toBeLessThanOrEqual((exact * 34n) / 10n ** 16n);
  });

  test("decimals do not change the tick of one price", () => {
    const at8 = M.feedTickWad(228_561_670_000n, 8n).tick;
    expect(M.feedTickWad(2_285_616_700_000_000_000_000n, 18n).tick).toBe(at8);
    expect(M.feedTickWad(2_285_616_700n, 6n).tick).toBe(at8);
  });

  test("the five exchange-rate feeds (18 decimals) match the Solidity values bit for bit", () => {
    // wstETH/stETH, syrupUSDC/USDC, syrupUSDT/USDT, syrupUSDG/USDG and weETH/eETH on 2026-11-04 (FeedMath.t.sol)
    const rows: [bigint, bigint][] = [
      [1_248_342_765_338_037_509n, 2_218_279_746_098_899_018_823n],
      [1_191_292_387_698_243_689n, 1_750_475_096_831_432_145_860n],
      [1_151_096_043_016_928_026n, 1_407_216_049_774_455_151_575n],
      [1_017_540_986_177_037_720n, 173_897_882_098_678_961_082n],
      [1_107_242_862_044_553_851n, 1_018_781_108_046_602_404_512n],
    ];
    for (const [answer, tick] of rows) expect(M.feedTickWad(answer, 18n)).toEqual({ ok: true, tick });
  });

  test("decimals only scale: an answer at d <= 18 and the same price at 18 decimals have one tick", () => {
    let x = 0x5a9177an;
    for (let i = 0; i < 400; i++) {
      x = (x * 6_364_136_223_846_793_005n + 1_442_695_040_888_963_407n) & ((1n << 64n) - 1n);
      const d = x % 19n;
      const scale = 10n ** (18n - d);
      const answer = 1n + ((x * 0x9e3779b97f4a7c15n) % ((M.ANSWER_BOUND - 1n) / scale));
      expect(M.feedTickWad(answer * scale, 18n)).toEqual(M.feedTickWad(answer, d));
    }
  });

  test("a 1% round is 99.508 ticks and keeps 0.369711 of the losing pot at 100x", () => {
    const a = M.feedTickWad(100_000_000n, 8n);
    const b = M.feedTickWad(101_000_000n, 8n);
    const du = b.tick - a.tick;
    expect(du / 10n ** 15n).toBe(99_508n);
    expect(M.keepWad(100n, du) / 10n ** 12n).toBe(369_711n);
  });

  test("invalid inputs: non-positive answers, answers from 2^191, decimals above 18, ticks past 887272", () => {
    for (const a of [0n, -1n]) expect(M.feedTickWad(a, 8n)).toEqual({ ok: false, tick: 0n });
    expect(M.feedTickWad(M.ANSWER_BOUND, 18n)).toEqual({ ok: false, tick: 0n });
    expect(M.feedTickWad(1n, 19n)).toEqual({ ok: false, tick: 0n });
    // 1.0001^887272 is about 3.4e38: P = 1e38 is valid, P = 1e39 is a tick past the bound
    expect(M.feedTickWad(10n ** 38n, 0n).ok).toBe(true);
    const high = M.feedTickWad(10n ** 39n, 0n);
    expect(high.ok).toBe(false);
    expect(high.tick > M.MAX_TICK_WAD).toBe(true);
    // the smallest price, 1e-18, is 414,486 ticks below 1: never past the lower bound
    expect(M.feedTickWad(1n, 18n).ok).toBe(true);
  });

  test("the step bound: 2,000 ticks is a step and one wei less is not; 5:4 steps, 6:5 pays", () => {
    expect(M.isStep(2_000n * M.WAD)).toBe(true);
    expect(M.isStep(-2_000n * M.WAD)).toBe(true);
    expect(M.isStep(2_000n * M.WAD - 1n)).toBe(false);
    expect(M.isStep(-2_000n * M.WAD + 1n)).toBe(false);
    const ratio = (num: bigint, den: bigint) =>
      M.feedTickWad(num * 10n ** 8n, 8n).tick - M.feedTickWad(den * 10n ** 8n, 8n).tick;
    expect(M.isStep(ratio(5n, 4n))).toBe(true);
    expect(M.isStep(ratio(4n, 5n))).toBe(true);
    expect(M.isStep(ratio(6n, 5n))).toBe(false);
    // 3:2 shown against a 20% share move nets 1.25x: still a step, with 231 ticks to spare
    expect(M.isStep(ratio(3n, 2n) - ratio(6n, 5n))).toBe(true);
  });

  test("maturity: obs - 60; an Equity24x5 round after more than 23 h matures at lastObs - 60", () => {
    const last = 1_782_504_143n; // TSLA r122, Friday's last print
    expect(M.maturityTime(M.FeedClass.Crypto, last + 600n, last)).toBe(last + 540n);
    expect(M.maturityTime(M.FeedClass.Equity24x5, last + 600n, last)).toBe(last + 540n);
    // TSLA r123, Monday 00:01 UTC, 52 h later: pays its move, matures nothing new
    expect(M.maturityTime(M.FeedClass.Equity24x5, 1_782_691_272n, last)).toBe(last - 60n);
    expect(M.maturityTime(M.FeedClass.Crypto, 1_782_691_272n, last)).toBe(1_782_691_212n);
    expect(M.maturityTime(M.FeedClass.Equity24x5, last + M.MAX_SILENCE, last)).toBe(last + M.MAX_SILENCE - 60n);
    expect(M.maturityTime(M.FeedClass.Equity24x5, last + M.MAX_SILENCE + 1n, last)).toBe(last - 60n);
    expect(M.maturityTime(M.FeedClass.Crypto, 59n, 0n)).toBe(0n);
    expect(() => M.maturityTime(3 as M.FeedClass, 1n, 0n)).toThrow(RangeError);
  });

  test("maturity on a Pool-class feed (a memecoin's pool reading): obs - 15, whatever the silence before it", () => {
    const last = 1_782_504_143n;
    expect(M.FeedClass.Pool).toBe(2);
    expect(M.POOL_LAG).toBe(15n);
    expect(M.maturityTime(M.FeedClass.Pool, last + 5n, last)).toBe(last - 10n);
    expect(M.maturityTime(M.FeedClass.Pool, last + M.MAX_SILENCE + 1n, last)).toBe(last + M.MAX_SILENCE - 14n);
    expect(M.maturityTime(M.FeedClass.Pool, 16n, 0n)).toBe(1n);
    expect(M.maturityTime(M.FeedClass.Pool, 15n, 0n)).toBe(0n);
    expect(M.maturityTime(M.FeedClass.Pool, 0n, 0n)).toBe(0n);
  });

  test("lnWad reverts where Solady does", () => {
    expect(() => M.lnWad(0n)).toThrow(new M.MathRevert("LnWadUndefined"));
    expect(() => M.lnWad(-1n)).toThrow(new M.MathRevert("LnWadUndefined"));
    expect(M.lnWad(M.WAD)).toBe(0n);
    expect(M.lnWad(2n * M.WAD)).toBe(693_147_180_559_945_309n);
  });
});
