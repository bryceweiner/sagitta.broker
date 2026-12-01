// lib/token-launch.ts: the launch-day check of $SAGITTA's Montra pool key, on fakes. The pool
// is a live Montra launch's shape (contracts/test/fork/ElysiumMontra.t.sol's pool, read on 2026-11-28).
import { describe, expect, test } from "bun:test";
import { MONTRA } from "@sagitta/config/elysium";
import { MONTRA_HOOK_ABI, montraPoolKey, poolId, v4Slots, type MontraPoolConfig } from "@sagitta/sdk";
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, parseAbi, stringToHex, zeroAddress, type Address, type Hex } from "viem";
import { montraPoolCheck, PoolRefused, type Call } from "./token-launch";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const COIN = getAddress("0x597e37295e8ee74d55969def5007dd5afb3a6b2a");
const REGISTRY = parseAbi(["function get(bytes32 key) view returns (address)", "function hooks() view returns (address[])"]);
const SP = 61_132_685_920_504_555_938_195_177_624_045n;

type World = { hooks?: Address[]; poolManager?: Address; known?: boolean; quote?: Address; cfg?: Partial<MontraPoolConfig>; sqrtP?: bigint; feePips?: bigint; failing?: string };

/** Montra's registry, its hook and the PoolManager as the coin's pool reads on them. */
function chain(w: World = {}): Call & { calls: string[] } {
  const key = montraPoolKey(COIN);
  const calls: string[] = [];
  const f = (async (to: Address, data: Hex) => {
    if (getAddress(to) === getAddress(MONTRA.registry)) {
      const c = decodeFunctionData({ abi: REGISTRY, data });
      calls.push(c.functionName);
      if (w.failing === c.functionName) throw new Error("execution reverted");
      if (c.functionName === "hooks") return encodeFunctionResult({ abi: REGISTRY, functionName: "hooks", result: w.hooks ?? [MONTRA.hook] });
      expect(c.args[0]).toBe(pad(stringToHex("poolManager"), { dir: "right", size: 32 }));
      return encodeFunctionResult({ abi: REGISTRY, functionName: "get", result: w.poolManager ?? MONTRA.poolManager });
    }
    const c = decodeFunctionData({ abi: MONTRA_HOOK_ABI, data });
    calls.push(c.functionName);
    if (w.failing === c.functionName) throw new Error("execution reverted");
    if (c.functionName === "extsload") {
      expect(getAddress(to)).toBe(getAddress(MONTRA.poolManager));
      expect(c.args[0]).toBe(v4Slots(poolId(key)).slot0);
      return encodeFunctionResult({ abi: MONTRA_HOOK_ABI, functionName: "extsload", result: pad(`0x${(w.sqrtP ?? SP).toString(16)}` as Hex) });
    }
    expect(getAddress(to)).toBe(getAddress(MONTRA.hook));
    expect(c.args[0]).toBe(poolId(key));
    if (c.functionName === "poolKey") return encodeFunctionResult({ abi: MONTRA_HOOK_ABI, functionName: "poolKey", result: w.known === false ? { currency0: zeroAddress, currency1: zeroAddress, fee: 0, tickSpacing: 0, hooks: zeroAddress } : key });
    if (c.functionName === "quoteOf") return encodeFunctionResult({ abi: MONTRA_HOOK_ABI, functionName: "quoteOf", result: w.quote ?? zeroAddress });
    if (c.functionName === "currentBuyFeeRate") return encodeFunctionResult({ abi: MONTRA_HOOK_ABI, functionName: "currentBuyFeeRate", result: w.feePips ?? 30_000n });
    const cfg = {
      totalFeePips: 30_000,
      lpFeePips: 5_000,
      protocolFeePips: 4_000,
      exists: true,
      quoteIsCurrency0: true,
      liquiditySealed: false,
      seeded: true,
      feeLocked: true,
      earlyBuyFeeUntil: 0,
      graduationTick: 141_600,
      lpLineTick: 120_200,
      stage: 2,
      lpCrossedAt: 0,
      lpHeldSeconds: 0,
      totalFeeMinPips: 13_000,
      totalFeeMaxPips: 30_000,
      liquidityPolicy: zeroAddress,
      seedTickLower: -887_200,
      seedTickUpper: 169_800,
      earlyBuyFeeStartPips: 0,
      earlyBuyFeeWindow: 0,
      seedLiquidity: 205_600_513_195_795_932_137_885n,
      recipient: A(0x43),
      ...w.cfg,
    };
    return encodeFunctionResult({ abi: MONTRA_HOOK_ABI, functionName: "poolConfig", result: cfg } as never);
  }) as Call & { calls: string[] };
  f.calls = calls;
  return f;
}

const refusedWith = async (w: World, why: RegExp) => {
  const p = montraPoolCheck(chain(w), COIN);
  await expect(p).rejects.toBeInstanceOf(PoolRefused);
  await expect(montraPoolCheck(chain(w), COIN)).rejects.toThrow(why);
};

describe("the pool key check", () => {
  test("a Montra launch against native HYPE: its key and id, the buy fee and the skim V4Burner reads, the early-buy window", async () => {
    const f = chain();
    const p = await montraPoolCheck(f, COIN);
    expect(p.key).toEqual(montraPoolKey(COIN));
    expect(p.id).toBe("0x24063109d94aeb152bf89c14a6f5a2e98a4a8b7e3270f6fc012692f77065169f");
    expect(p).toMatchObject({ buyFeePips: 30_000n, liveBuyFeePips: 30_000n, skimBps: 300n, earlyBuyFeeUntil: 0, sqrtPriceX96: SP });
    expect(f.calls).toEqual(["hooks", "get", "poolKey", "quoteOf", "poolConfig", "extsload", "currentBuyFeeRate"]);
    expect((await montraPoolCheck(chain({ cfg: { earlyBuyFeeUntil: 1_800_001_800 } }), COIN)).earlyBuyFeeUntil).toBe(1_800_001_800);
  });

  test("Montra's registry must still name the configured hook and PoolManager", async () => {
    await refusedWith({ hooks: [A(0x77)] }, /no longer names the hook/);
    await refusedWith({ hooks: [] }, /it names none/);
    await refusedWith({ poolManager: A(0x88) }, /names the PoolManager 0x0000000000000000000000000000000000000088/);
  });

  test("a coin that is not a Montra launch against native HYPE is refused before anything is deployed for it", async () => {
    await refusedWith({ known: false }, /knows no pool .* not a Montra launch against native HYPE/);
    await refusedWith({ quote: A(0x99) }, /quoted in 0x0000000000000000000000000000000000000099, not native HYPE/);
    await refusedWith({ cfg: { exists: false } }, /does not have the pool/);
    await refusedWith({ cfg: { quoteIsCurrency0: false } }, /native HYPE as currency0/);
    await refusedWith({ sqrtP: 0n }, /not initialized/);
  });

  test("a buy fee whose skim and the 3% allowance reach the vault's 15% floor discount is refused", async () => {
    expect((await montraPoolCheck(chain({ feePips: 119_900n }), COIN)).skimBps).toBe(1_199n);
    await refusedWith({ feePips: 120_000n }, /reach the vault's 15% floor discount/);
  });

  test("while the early-buy window runs, the base fee the surcharge decays to is weighed, not the surcharged rate", async () => {
    // a live launch read on 2026-11-28: a 60 s window from 99%, currentBuyFeeRate 878,000 pips 7 s in, and the pool's
    // 3% base fee (totalFeePips 30,000) from earlyBuyFeeUntil on, which is when V4Burner can first be built
    const until = 1_795_836_705;
    const during = chain({ cfg: { earlyBuyFeeUntil: until, totalFeePips: 30_000 }, feePips: 878_000n });
    expect(await montraPoolCheck(during, COIN, until - 53)).toMatchObject({ buyFeePips: 30_000n, liveBuyFeePips: 878_000n, skimBps: 300n, earlyBuyFeeUntil: until });
    // from earlyBuyFeeUntil on the live rate is the burner's fee, so a rate still that high would be refused
    await expect(montraPoolCheck(during, COIN, until)).rejects.toThrow(/the buy fee \(87\.8%\) plus the burner's 3% allowance/);
    expect(await montraPoolCheck(chain({ cfg: { earlyBuyFeeUntil: until, totalFeePips: 30_000 }, feePips: 30_000n }), COIN, until)).toMatchObject({ buyFeePips: 30_000n, liveBuyFeePips: 30_000n, skimBps: 300n });
    // a base fee that leaves no floor is refused inside the window too, named as the fee after the surcharge
    await expect(montraPoolCheck(chain({ cfg: { earlyBuyFeeUntil: until, totalFeePips: 120_000 }, feePips: 990_000n }), COIN, until - 1)).rejects.toThrow(/\(12%, once the early-buy surcharge is over\) plus/);
  });

  test("a read that fails names the call", async () => {
    await refusedWith({ failing: "poolConfig" }, /poolConfig on .* failed: execution reverted/);
    await refusedWith({ failing: "hooks" }, /hooks on .* failed/);
  });
});
