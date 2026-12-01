// house.ts on Elysium: a Montra launch's pool key, the buy fee as V4Burner's skim, the HYPE depth of the locked seed
// (every live value only lowering it) and the spend rule capped by the vault's own ceiling, on a fake chain. The seed
// numbers are a live Montra pool's, read on 2026-11-28 (scripts/elysium/probe.ts reads the same views).
import { describe, expect, test } from "bun:test";
import { MONTRA, MONTRA_LAUNCH } from "@sagitta/config/elysium";
import { getAddress, keccak256, encodeAbiParameters, type Address, type Hex } from "viem";
import { buyFeeBps, DEPTH_SPEND_CAP, maxSpendRule, montraDepth, montraPoolKey, montraSpendRule, montraSpendSuggestion, type HouseRead, type MontraPoolConfig } from "./house";
import { poolId, v4Slots } from "./v4";

const Q96 = 1n << 96n;
const TOKEN = getAddress("0x597e37295e8ee74d55969def5007dd5afb3a6b2a");
const PM = getAddress(MONTRA.poolManager);
const SEED = 205_600_513_195_795_932_137_885n;
const SP = 61_132_685_920_504_555_938_195_177_624_045n;

const word = (x: bigint): Hex => `0x${x.toString(16).padStart(64, "0")}`;
/** v4's slot0 word: sqrtPriceX96 in bits 0-159, the tick (int24) in 160-183. */
const slot0 = (sqrtP: bigint, tick: number): Hex => word(sqrtP | (BigInt.asUintN(24, BigInt(tick)) << 160n));

function chain(o: { cfg?: Partial<MontraPoolConfig>; tick?: number; active?: bigint } = {}): HouseRead {
  const key = montraPoolKey(TOKEN);
  const slots = v4Slots(poolId(key));
  const cfg: MontraPoolConfig = { exists: true, quoteIsCurrency0: true, totalFeePips: 30_000, earlyBuyFeeUntil: 0, seedTickLower: -887_200, seedTickUpper: 169_800, seedLiquidity: SEED, ...o.cfg };
  return (async (address: Address, functionName: string, args: readonly unknown[] = []) => {
    if (functionName === "poolConfig") {
      expect(getAddress(address)).toBe(getAddress(MONTRA.hook));
      expect(args[0]).toBe(poolId(key));
      return cfg;
    }
    if (functionName === "extsload") {
      expect(getAddress(address)).toBe(PM);
      if (args[0] === slots.slot0) return slot0(SP, o.tick ?? 132_976);
      if (args[0] === slots.liquidity) return word(o.active ?? 206_866_306_315_545_132_270_352n);
      return word(0n);
    }
    throw new Error(`unexpected read ${functionName}`);
  }) as HouseRead;
}

describe("a Montra launch", () => {
  test("its pool key: native HYPE, the token, the dynamic-fee flag, tick spacing 200, Montra's hook", () => {
    const k = montraPoolKey(TOKEN);
    expect(k).toEqual({ currency0: "0x0000000000000000000000000000000000000000", currency1: TOKEN, fee: MONTRA_LAUNCH.dynamicFee, tickSpacing: MONTRA_LAUNCH.tickSpacing, hooks: MONTRA.hook });
    // the live pool's id (scripts/elysium/probe.ts, contracts/test/fork/ElysiumMontra.t.sol's DEFAULT_POOL)
    expect(poolId(k)).toBe("0x24063109d94aeb152bf89c14a6f5a2e98a4a8b7e3270f6fc012692f77065169f");
    expect(poolId(k)).toBe(
      keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks])),
    );
  });

  test("the buy fee in pips becomes V4Burner's skim in bps, rounded up", () => {
    expect([0n, 1n, 99n, 100n, 12_345n, 30_000n, 100_000n].map(buyFeeBps)).toEqual([0n, 1n, 1n, 1n, 124n, 300n, 1_000n]);
  });
});

describe("the locked seed's HYPE depth", () => {
  test("L·2^96/sqrtP of the seed's liquidity while the live tick is inside its ticks: about 266 HYPE here", async () => {
    const d = await montraDepth(chain(), PM, montraPoolKey(TOKEN), SP);
    expect(d.inRange).toBe(true);
    expect(d.liquidity).toBe(SEED);
    expect(d.depthWei).toBe((SEED * Q96) / SP);
    expect(Number(d.depthWei) / 1e18).toBeCloseTo(266.46, 1);
  });

  test("every live value only lowers it: a higher price, a thinner active liquidity, a tick outside the seed", async () => {
    const k = montraPoolKey(TOKEN);
    const base = (await montraDepth(chain(), PM, k, SP)).depthWei;
    expect((await montraDepth(chain(), PM, k, SP * 2n)).depthWei).toBe(base / 2n);
    // other positions above the seed never raise it, and an active liquidity under the seed caps it
    expect((await montraDepth(chain({ active: SEED * 10n }), PM, k, SP)).depthWei).toBe(base);
    expect((await montraDepth(chain({ active: SEED / 2n }), PM, k, SP)).liquidity).toBe(SEED / 2n);
    const above = await montraDepth(chain({ tick: 169_801 }), PM, k, SP);
    expect(above.inRange || above.atTop).toBe(false);
    expect(above.depthWei).toBe(0n);
    expect((await montraDepth(chain({ tick: -887_201 }), PM, k, SP)).depthWei).toBe(0n);
  });

  test("before the first buy (the seed's upper tick, nothing active) the seed counts: the first buy crosses into it at once", async () => {
    const k = montraPoolKey(TOKEN);
    // a new pool's opening price (its Initialize event, read on 2026-11-28): 42.27 HYPE of seed depth, as measured live
    const OPEN = 385_350_023_123_796_245_667_272_766_987_274n;
    const top = await montraDepth(chain({ tick: 169_800, active: 0n }), PM, k, OPEN);
    expect(top.inRange).toBe(false);
    expect(top.atTop).toBe(true);
    expect(top.liquidity).toBe(SEED);
    expect(top.depthWei).toBe((SEED * Q96) / OPEN);
    expect(Number(top.depthWei) / 1e18).toBeCloseTo(42.27, 2);
    // never more than the seed, whatever else sits at the top
    expect((await montraDepth(chain({ tick: 169_800, active: SEED * 3n }), PM, k, OPEN)).liquidity).toBe(SEED);
    // the launch maxSpend (0.05 HYPE) fits the rule there; 0.1 HYPE does not
    expect(montraSpendRule(top.depthWei, 10n ** 19n)).toBeGreaterThanOrEqual(5n * 10n ** 16n);
    expect(montraSpendRule(top.depthWei, 10n ** 19n)).toBeLessThan(10n ** 17n);
  });

  test("a pool the hook does not know, or no price, throws", async () => {
    await expect(montraDepth(chain({ cfg: { exists: false } }), PM, montraPoolKey(TOKEN), SP)).rejects.toThrow(/knows no pool/);
    await expect(montraDepth(chain(), PM, montraPoolKey(TOKEN), 0n)).rejects.toThrow(/positive/);
  });
});

describe("the spend rule on Elysium", () => {
  test("0.15% of the depth (0.12% suggested), capped by the vault's own ceiling alone", () => {
    const ceiling = 10n * 10n ** 18n;
    const depth = (SEED * Q96) / SP;
    expect(montraSpendRule(depth, ceiling)).toBe(((depth * 15n) / 10_000n) - (((depth * 15n) / 10_000n) % 10n ** 12n));
    // DEPTH_SPEND_CAP mirrors the vault's 10 HYPE ceiling (E3), so on Elysium's vault both rules agree
    expect(DEPTH_SPEND_CAP).toBe(ceiling);
    expect(montraSpendRule(depth, ceiling)).toBe(maxSpendRule(depth, ceiling));
    // a ceiling above DEPTH_SPEND_CAP is the vault's to set: the Montra rule follows it, the Pons rule keeps its cap
    expect(montraSpendRule(10n ** 25n, 2n * ceiling)).toBe(2n * ceiling);
    expect(maxSpendRule(10n ** 25n, 2n * ceiling)).toBe(DEPTH_SPEND_CAP);
    expect(montraSpendSuggestion(depth, ceiling) * 10n).toBeLessThanOrEqual(montraSpendRule(depth, ceiling) * 8n + 10n ** 13n);
    expect(montraSpendRule(10n ** 25n, ceiling)).toBe(ceiling);
    expect(montraSpendRule(0n, ceiling)).toBe(0n);
  });
});
