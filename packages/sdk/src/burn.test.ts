// The BurnVault's spend and floor in TypeScript: core.md §7.2's examples, plus a replay of the shared vectors that
// contracts/test/unit/BurnMathVectors.t.sol replays against contracts/src/core/lib/BurnMath.sol.

import { describe, expect, test } from "bun:test";
import * as B from "./burn";
import { MathRevert } from "./math";

type Row = Record<string, string>;
const vectors = (await Bun.file(`${import.meta.dir}/../../../contracts/test/vectors/burn.json`).json()) as {
  meta: { constants: Record<string, string> };
} & Record<string, Row[]>;

const int = (row: Row, key: string) => BigInt(row[key]!);
const E18 = 10n ** 18n;

function outcome(f: () => bigint): { ok: true; value: bigint } | { ok: false; reason: string } {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof MathRevert) return { ok: false, reason: e.reason };
    throw e;
  }
}

function replay(name: string, run: (row: Row) => bigint, resultKey: string) {
  const rows = vectors[name] as Row[] | undefined;
  expect(rows, name).toBeDefined();
  expect(rows!.length, name).toBeGreaterThan(50);
  rows!.forEach((row, i) => {
    const got = outcome(() => run(row));
    const reverts = row.reverts ?? "";
    const at = `${name} vector #${i} ${JSON.stringify(row)}`;
    if (reverts !== "") {
      expect(got.ok ? "no revert" : got.reason, at).toBe(reverts);
    } else {
      if (!got.ok) throw new Error(`${at} reverted ${got.reason}`);
      expect(got.value, at).toBe(int(row, resultKey));
    }
  });
}

describe("burn vectors", () => {
  test("spendOf", () => replay("spendOf", (r) => B.spendOf(int(r, "balance"), int(r, "maxSpend")), "spend"));
  test("floorOutOf", () =>
    replay("floorOutOf", (r) => B.floorOutOf(int(r, "tokensAtPrice"), int(r, "discountBps")), "floorOut"));
  test("minOutOf", () => replay("minOutOf", (r) => B.minOutOf(int(r, "floorOut"), int(r, "burnerMinOut")), "minOut"));

  test("tokensAt", () => replay("tokensAt", (r) => B.tokensAt(int(r, "ethIn"), int(r, "sqrtP")), "tokens"));
  test("burnLimit", () => replay("burnLimit", (r) => B.burnLimit(int(r, "proven"), int(r, "live")), "limit"));
  test("nextBurnWindow", () => replay("nextBurnWindow", (r) => B.nextBurnWindow(int(r, "atTime"), int(r, "lastBurnAt")), "opensAt"));
  test("burnTokensFor: the floor, both terms and the limit's proven sqrtP", () => {
    for (const key of ["tokens", "fresh", "anchor", "freshSqrtP"] as const) {
      replay("burnTokensFor", (r) => B.burnTokensFor(int(r, "ethIn"), int(r, "sp0"), int(r, "sp1"), int(r, "sp2"), int(r, "sp3"))[key], key);
    }
  });

  test("constants match the vectors (and so the Solidity side)", () => {
    const c = vectors.meta.constants;
    expect(BigInt(c.MAX_SPEND_BPS!)).toBe(B.MAX_SPEND_BPS);
    expect(BigInt(c.MIN_FLOOR_DISCOUNT_BPS!)).toBe(B.MIN_FLOOR_DISCOUNT_BPS);
    expect(BigInt(c.MAX_FLOOR_DISCOUNT_BPS!)).toBe(B.MAX_FLOOR_DISCOUNT_BPS);
    expect(BigInt(c.COOLDOWN!)).toBe(B.BURN_COOLDOWN_SECS);
    expect(c.DEAD).toBe(B.DEAD_ADDRESS);
    expect(BigInt(c.BURN_PERIOD!)).toBe(B.BURN_PERIOD_S);
    expect(BigInt(c.BURN_OPEN!)).toBe(B.BURN_OPEN_S);
    expect(BigInt(c.ANCHOR_SLACK_BPS!)).toBe(B.ANCHOR_SLACK_BPS);
    expect(BigInt(c.MOVE_BPS!)).toBe(B.MOVE_BPS);
    expect(BigInt(c.ALLOW_BPS!)).toBe(B.ALLOW_BPS);
    expect(BigInt(c.MIN_SQRT_PRICE!)).toBe(B.MIN_SQRT_PRICE);
  });
});

describe("core.md §7.2 and §12", () => {
  test("5% of the vault, capped by maxSpend; the 0.1 ETH ceiling binds above a 2 ETH balance", () => {
    const ceiling = E18 / 10n;
    expect(B.spendOf(E18, ceiling)).toBe(E18 / 20n);
    expect(B.spendOf(2n * E18, ceiling)).toBe(ceiling);
    expect(B.spendOf(10n * E18, ceiling)).toBe(ceiling);
    expect(B.spendOf(19n, ceiling)).toBe(0n);
    expect(B.spendOf(20n, ceiling)).toBe(1n);
    expect(B.spendOf(E18, 0n)).toBe(0n); // burns start once the timelock sets maxSpend
  });

  test("previewSpend: 5% of the free balance (what the vault holds less the grid fees it owes), capped by maxSpend", () => {
    const ceiling = E18 / 10n;
    const fee = 160_000_000_000_000n;
    expect(B.previewSpend(E18, 0n, ceiling)).toBe(B.spendOf(E18, ceiling));
    expect(B.previewSpend(E18, 4n * fee, ceiling)).toBe((E18 - 4n * fee) / 20n);
    expect(B.previewSpend(3n * E18, 4n * fee, ceiling)).toBe(ceiling);
    // a vault that owes all it holds, or more than a stale balance shows, spends nothing
    expect(B.previewSpend(4n * fee, 4n * fee, ceiling)).toBe(0n);
    expect(B.previewSpend(fee, 4n * fee, ceiling)).toBe(0n);
    expect(() => B.previewSpend(E18, -1n, ceiling)).toThrow(RangeError);
  });

  test("the floor sits FLOOR_DISCOUNT_BPS below the quote, rounding down", () => {
    expect(B.floorOutOf(50n * E18, 1_500n)).toBe(425n * 10n ** 17n);
    expect(B.floorOutOf(1n, 1_500n)).toBe(0n); // a floor of 0 never spends (NothingToSpend)
    expect(B.floorOutOf(2n, 1_500n)).toBe(1n);
    expect(B.floorOutOf((1n << 256n) - 1n, 3_000n)).toBe((((1n << 256n) - 1n) * 7_000n) / 10_000n); // no overflow
    expect(() => B.floorOutOf(1n, 10_001n)).toThrow(MathRevert);
  });

  test("DEAD must gain the larger of the floor and the burner's minOut", () => {
    expect(B.minOutOf(10n, 0n)).toBe(10n);
    expect(B.minOutOf(10n, 11n)).toBe(11n);
  });

  test("arguments outside uint256 are range errors", () => {
    expect(() => B.spendOf(-1n, 0n)).toThrow(RangeError);
    expect(() => B.floorOutOf(1n << 256n, 0n)).toThrow(RangeError);
    expect(() => B.minOutOf(0n, -1n)).toThrow(RangeError);
  });
});

describe("the v4 burn (core.md §7.2a)", () => {
  const SP = 1000n << 96n;
  test("a window is the first 10 s of each 600 s; the grid seconds are the second before each of the last four", () => {
    expect(B.inBurnWindow(1_800_000_000n)).toBe(true);
    expect(B.inBurnWindow(1_800_000_009n)).toBe(true);
    expect(B.inBurnWindow(1_800_000_010n)).toBe(false);
    expect(B.burnGridSeconds(1_800_000_005n)).toEqual([1_799_999_999n, 1_799_999_399n, 1_799_998_799n, 1_799_998_199n]);
    // after a burn the 60 s cooldown pushes the next opening into the next window
    expect(B.nextBurnWindow(1_800_000_003n, 1_800_000_002n)).toBe(1_800_000_600n);
    expect(B.nextBurnWindow(1_800_000_003n, 0n)).toBe(1_800_000_003n);
  });

  test("one held sell push at grid k cannot raise the floor; the anchor binds 10% under the median after a fall", () => {
    const e = 10n ** 16n;
    const flat = B.burnTokensFor(e, SP, SP, SP, SP);
    expect(flat.tokens).toBe(B.tokensAt(e, SP));
    expect(B.burnTokensFor(e, (SP * 105n) / 100n, SP, SP, SP).tokens).toBe(flat.tokens);
    const fell = B.burnTokensFor(e, SP / 2n, SP / 2n, SP, SP);
    expect(fell.tokens).toBe(fell.anchor);
    expect(fell.anchor).toBe((B.tokensAt(e, SP) * 9_000n) / 10_000n);
  });

  test("the limit is 15 bps under the higher of proven and live; a pushed price skips the window", () => {
    expect(B.burnLimit(SP, 0n)).toBe((SP * 9_985n) / 10_000n);
    expect(B.burnLimit(SP, SP * 2n)).toBe((SP * 2n * 9_985n) / 10_000n);
    expect(B.burnSkips(B.burnLimit(SP, (SP * 9_980n) / 10_000n), (SP * 9_980n) / 10_000n)).toBe(true);
    expect(B.burnSkips(B.burnLimit(SP, SP), SP)).toBe(false);
    expect(B.burnerMinOut(1_000_000n, 200n)).toBe(950_000n);
  });

  test("the move cap: about 0.30% of price, and about 26% of the losing pot at 100x", () => {
    const c = B.burnMoveCap(100);
    expect(c.movePct).toBeCloseTo(0.29978, 4);
    expect(c.payPct).toBeCloseTo(25.94, 1);
  });
});
