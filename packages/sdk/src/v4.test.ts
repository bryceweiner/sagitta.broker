// V4 markets in TypeScript: core.md §4.6's rules, plus a replay of the shared vectors that
// contracts/test/unit/V4Vectors.t.sol replays against the Market (contracts/test/vectors/v4.json).

import { describe, expect, test } from "bun:test";
import { decodeFunctionData, type Hex } from "viem";
import { v4PoolOracleAbi, v4StateRootsAbi } from "./abi";
import { MarketKind } from "./listing";
import { MathRevert } from "./math";
import { convertThrough } from "./market";
import * as V from "./v4";

type Row = Record<string, string>;
const vectors = (await Bun.file(`${import.meta.dir}/../../../contracts/test/vectors/v4.json`).json()) as {
  meta: { constants: Record<string, string> };
} & Record<string, Row[]>;

const int = (row: Row, key: string) => BigInt(row[key]!);
const num = (row: Row, key: string) => Number(row[key]!);
const E18 = 10n ** 18n;
const K = vectors.meta.constants;

function outcome(f: () => readonly bigint[]): { ok: true; value: readonly bigint[] } | { ok: false; reason: string } {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof MathRevert) return { ok: false, reason: e.reason };
    throw e;
  }
}

/** Replays one section: each row's outputs (in `keys` order) or its recorded revert. */
function replay(name: string, keys: readonly string[], run: (row: Row) => readonly (bigint | number | boolean)[]) {
  const rows = vectors[name];
  expect(rows, name).toBeDefined();
  expect(rows!.length, name).toBeGreaterThan(10);
  rows!.forEach((row, i) => {
    const got = outcome(() => run(row).map((x) => (typeof x === "boolean" ? (x ? 1n : 0n) : BigInt(x))));
    const at = `${name} vector #${i} ${JSON.stringify(row)}`;
    if (row.reverts) {
      expect(got.ok ? "no revert" : got.reason, at).toBe(row.reverts);
      return;
    }
    if (!got.ok) throw new Error(`${at} reverted ${got.reason}`);
    expect(got.value.map(String), at).toEqual(keys.map((k) => row[k]!));
  });
}

describe("v4 vectors", () => {
  test("forfeitSlice", () => replay("forfeitSlice", ["slice"], (r) => [V.forfeitSlice(int(r, "x"))]));
  test("forfeitOf", () => replay("forfeitOf", ["ethToBurn"], (r) => [V.forfeitOf(int(r, "principal"), int(r, "fee"))]));
  test("lostMint", () => replay("lostMint", ["ethToBurn", "refund"], (r) => [V.forfeitOf(int(r, "gross"), int(r, "fee")), V.lostMintRefund(int(r, "gross"))]));
  test("commitValue", () => replay("commitValue", ["value"], (r) => [V.commitValue(int(r, "gross"), int(r, "fee"), r.frozen === "1")]));
  test("redeemValue", () => replay("redeemValue", ["value"], (r) => [V.redeemValue(int(r, "fee"), r.frozen === "1")]));
  test("redeemForfeit", () =>
    replay("redeemForfeit", ["sharesForfeited", "eth", "swept", "ethToBurn", "sharesBack", "supplyAfter", "potAfter"], (r) => {
      const f = V.redeemForfeit({
        shares: int(r, "shares"),
        supply: int(r, "supply"),
        pot: int(r, "pot"),
        fee: int(r, "fee"),
        virtualShares: BigInt(K.V!),
        virtualAssets: BigInt(K.A!),
        dust: BigInt(K.DUST!),
      });
      return [f.sharesForfeited, f.eth, f.swept, f.ethToBurn, f.sharesBack, f.supplyAfter, f.potAfter];
    }));
  test("freezeDue", () => replay("freezeDue", ["due"], (r) => [V.freezeDueOf({ kind: 2, status: num(r, "status"), lastLossAt: num(r, "lastLossAt"), runStart: num(r, "runStart") })]));
  test("afterLoss", () =>
    replay("afterLoss", ["lastLossAtAfter", "runStartAfter"], (r) => {
      const a = V.afterLoss({ lastLossAt: num(r, "lastLossAt"), runStart: num(r, "runStart") }, num(r, "atTime"));
      return [a.lastLossAt, a.runStart];
    }));
  test("target", () =>
    replay("target", ["tau", "fetchBy", "postBy"], (r) => {
      const d = V.proofDeadlines(V.targetOf(num(r, "commitTime")));
      return [d.tau, d.fetchBy, d.postBy];
    }));

  test("constants match the vectors (and so the Solidity side)", () => {
    expect(BigInt(K.FORFEIT_BPS!)).toBe(V.FORFEIT_BPS);
    expect(Number(K.PROOF_WINDOW)).toBe(V.PROOF_WINDOW);
    expect(Number(K.GAP)).toBe(V.GAP);
    expect(Number(K.IDLE_AGE)).toBe(V.IDLE_AGE);
    expect(Number(K.SEED_AGE)).toBe(V.SEED_AGE);
    expect(BigInt(K.PROOF_FEE_DEFAULT!)).toBe(V.PROOF_FEE_DEFAULT);
    expect(Number(K.V4_KIND)).toBe(MarketKind.V4);
  });
});

describe("core.md §4.6", () => {
  test("a ticket at c fills at the reading of c + 1; its proof is fetched within 10 s and posted within 120 s", () => {
    expect(V.targetOf(1_800_000_000)).toBe(1_800_000_001);
    expect(V.proofDeadlines(1_800_000_001)).toEqual({ tau: 1_800_000_001, fetchBy: 1_800_000_011, postBy: 1_800_000_121 });
    expect(V.retireTargetOf(1_800_000_000)).toBe(1_800_000_001);
    expect(V.retireTargetOf(1_800_000_000, 1_800_000_120)).toBe(1_800_000_121);
    expect(V.relatchTargets(1_000, 3)).toEqual([1_001, 1_121, 1_241]);
  });

  test("a reading is lost only past its window with a later reading stored", () => {
    expect(V.readingStatus({ stored: true, tau: 10, now: 1_000, newestTau: 10 })).toBe("ready");
    expect(V.readingStatus({ stored: false, tau: 10, now: 129, newestTau: 50 })).toBe("pending");
    expect(V.readingStatus({ stored: false, tau: 10, now: 130, newestTau: 50 })).toBe("lost");
    expect(V.readingStatus({ stored: false, tau: 10, now: 1_000, newestTau: 9 })).toBe("pending");
  });

  test("the proof fee rides on a V4 commit outside Frozen only", () => {
    const fee = 120_000_000_000_000n;
    expect(V.proofFeeOf(2, 0, fee)).toBe(fee);
    expect(V.proofFeeOf(2, 1, fee)).toBe(fee);
    expect(V.proofFeeOf(2, 2, fee)).toBe(0n);
    expect(V.proofFeeOf(0, 0, fee)).toBe(0n);
    expect(V.commitValue(E18 / 100n, fee, false)).toBe(E18 / 100n + fee);
    expect(V.redeemValue(fee, true)).toBe(0n);
  });

  test("a Lost mint gives ceil(2%) of its gross and its fee to burn, rounded up", () => {
    const fee = 120_000_000_000_000n;
    expect(V.forfeitOf(10n ** 17n, fee)).toBe(2n * 10n ** 15n + fee);
    expect(V.forfeitSlice(1n)).toBe(1n);
    expect(V.forfeitSlice(51n)).toBe(2n);
    expect(V.lostMintRefund(10n ** 17n)).toBe(98n * 10n ** 15n);
  });

  test("a redeem's slice is the full ceil(2%) of its shares, even where it takes a live side below MIN_LIVE_SUPPLY (V4-21)", () => {
    const k = { virtualShares: 10n ** 9n, virtualAssets: 10n ** 9n, dust: 10n ** 9n, fee: 120_000_000_000_000n };
    const crossing = V.redeemForfeit({ ...k, shares: 10n ** 12n + 5n, supply: 10n ** 12n + 5n, pot: E18 });
    expect(crossing.sharesForfeited).toBe(20_000_000_001n);
    expect(crossing.supplyAfter < 10n ** 12n).toBe(true);
    expect(crossing.ethToBurn).toBe(crossing.eth + k.fee);
    expect(V.redeemForfeit({ ...k, shares: 10n ** 11n, supply: 10n ** 11n, pot: E18 }).sharesForfeited).toBe(2n * 10n ** 9n);
    expect(V.redeemForfeit({ ...k, shares: 1n, supply: 10n ** 18n, pot: E18 }).sharesForfeited).toBe(1n);
  });

  test("an older epoch's slice carries through its pools into current units (Market._carry) before it is redeemed", () => {
    const k = { virtualShares: 10n ** 9n, virtualAssets: 10n ** 9n, dust: 10n ** 9n, fee: 0n };
    const pools = [{ rest: 5n * E18, claim: 2n * E18 }, { rest: 3n * E18, claim: 6n * E18 }];
    const r = V.redeemForfeit({ ...k, shares: E18, supply: 4n * E18, pot: E18, pools });
    expect(r.sharesForfeited).toBe(V.forfeitSlice(E18));
    expect(r.units).toBe(convertThrough(V.forfeitSlice(E18), pools).shares);
    expect(r.units).not.toBe(r.sharesForfeited);
    expect(r.supplyAfter).toBe(4n * E18 - r.units);
    expect(r.sharesBack).toBe(E18 - r.sharesForfeited);
    // no pools: the current epoch, as before
    expect(V.redeemForfeit({ ...k, shares: E18, supply: 4n * E18, pot: E18, pools: [] }).units).toBe(V.forfeitSlice(E18));
  });

  test("losses at most GAP apart chain into one run; a run that reaches MAX_WAIT makes the freeze due", () => {
    const t = 1_800_000_000;
    let s = V.afterLoss({ lastLossAt: 0, runStart: 0 }, t + 125);
    expect(s).toEqual({ lastLossAt: t + 125, runStart: t + 125 });
    s = V.afterLoss(s, t + 125 + V.GAP);
    expect(s.runStart).toBe(t + 125);
    expect(V.afterLoss(s, s.lastLossAt + V.GAP + 1).runStart).toBe(s.lastLossAt + V.GAP + 1);
    expect(V.freezeDueOf({ kind: 2, status: 0, lastLossAt: t + 604_800, runStart: t })).toBe(true);
    expect(V.freezeDueOf({ kind: 2, status: 2, lastLossAt: t + 604_800, runStart: t })).toBe(false);
    expect(V.lossRunOpen({ lastLossAt: t, runStart: t }, t + V.GAP)).toBe(true);
    expect(V.lossRunOpen({ lastLossAt: t, runStart: t }, t + V.GAP + 1)).toBe(false);
  });

  test("a barrier that has waited MAX_WAIT freezes Silent, Pending or Lost: no forfeit from then on", () => {
    const t = 1_800_000_000;
    expect(V.waitedOut(t, t + 604_799)).toBe(false);
    expect(V.waitedOut(t, t + 604_800)).toBe(true);
    expect(V.waitedOut(t, t + 10 * 86_400)).toBe(true);
  });

  test("a post's calldata: postWithRoot with the root, post alone once the root is stored", () => {
    const p = { tau: 1_800_000_001, headerB: "0x01" as Hex, headerNext: "0x02" as Hex, accountProof: ["0x03" as Hex], slot0Proof: ["0x04" as Hex] };
    const who = "0x000000000000000000000000000000000000beef" as const;
    const oracle = "0x00000000000000000000000000000000000000aa" as const;
    const full = V.postTx(oracle, p, who);
    expect(full).toMatchObject({ to: oracle, value: 0n });
    const d = decodeFunctionData({ abi: v4PoolOracleAbi, data: full.data });
    expect(d.functionName).toBe("postWithRoot");
    expect(String(d.args?.[2]).toLowerCase()).toBe(who);
    const short = decodeFunctionData({ abi: v4PoolOracleAbi, data: V.postTx(oracle, p, who, { rootStored: true }).data });
    expect(short.functionName).toBe("post");
    expect(short.args?.[0]).toBe(p.tau);
    expect(decodeFunctionData({ abi: v4StateRootsAbi, data: V.encodePostRoot(p) }).functionName).toBe("postRoot");
  });
});

describe("the proof fee in HYPE (docs/params-elysium.md, \"Memecoins\")", () => {
  test("default and floor 2.4e14, ceiling 1e16 (the Registry's; V4MarketFactory.t.sol pins the vectors' to it)", () => {
    expect([V.PROOF_FEE_MIN, V.PROOF_FEE_DEFAULT, V.PROOF_FEE_MAX]).toEqual([240_000_000_000_000n, 240_000_000_000_000n, 10_000_000_000_000_000n]);
    expect([K.PROOF_FEE_MIN, K.PROOF_FEE_DEFAULT, K.PROOF_FEE_MAX]).toEqual([V.PROOF_FEE_MIN, V.PROOF_FEE_DEFAULT, V.PROOF_FEE_MAX].map(String));
    expect(V.PROOF_FEE_MAX < 1n << 64n).toBe(true);
    // 1.05 × the 0.5 gwei floor × a solitary postWithRoot's 445,452 gas, rounded up to a whole 1e13
    const cost = (445_452n * 500_000_000n * 105n) / 100n;
    expect(((cost + 10n ** 13n - 1n) / 10n ** 13n) * 10n ** 13n).toBe(V.PROOF_FEE_DEFAULT);
  });
});

describe("Montra's canonical rule (Montra.sol), on the hook's raw replies", () => {
  type MontraRow = { name: string; coin: Hex; now: string; poolKey: Hex; quoteOf: Hex; poolConfig: Hex; reverts: string; refusal: string; data: Hex };
  const rows = (vectors as unknown as { montra: MontraRow[] }).montra;
  const repliesOf = (r: MontraRow): V.MontraReplies => ({
    poolKey: r.reverts.includes("k") ? null : r.poolKey,
    quoteOf: r.reverts.includes("q") ? null : r.quoteOf,
    poolConfig: r.reverts.includes("c") ? null : r.poolConfig,
  });

  test("the shared vectors: each case's refusal as the factory's revert data, or its launch pool", () => {
    expect(rows.length).toBeGreaterThan(20);
    expect(new Set(rows.map((r) => r.refusal))).toEqual(new Set(["", "NotGraduated", "EarlyBuyWindow", "HookNotRegistered", "QuoteNotListable", "MontraProbeFailed"]));
    for (const r of rows) {
      const why = V.montraLaunchRefusal(r.coin, repliesOf(r), Number(r.now));
      expect(why?.error ?? "", r.name).toBe(r.refusal);
      expect(why ? V.encodeMontraRefusal(why) : "0x", r.name).toBe(r.data);
      const c = V.montraCanonical(r.coin, { pin: null, binding: null }, repliesOf(r), Number(r.now));
      if (why) expect("refused" in c ? c.refused : null).toEqual(why);
      else expect(c).toEqual({ key: V.montraLaunchKey(r.coin), designated: false });
    }
  });

  const coin = "0x00000000000000000000000000000000000c0117" as Hex;
  const ok = rows.find((r) => r.refusal === "" && r.coin.toLowerCase() === coin)!;
  const launch = V.montraLaunchKey(coin);

  test("a launch key: native HYPE, the coin, the dynamic-fee flag, tick spacing 200, Montra's hook", () => {
    expect(launch).toEqual({ currency0: "0x0000000000000000000000000000000000000000", currency1: "0x00000000000000000000000000000000000C0117", fee: 0x800000, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" });
  });

  test("poolConfig's words: exists and the quote as currency0 (3, 4), the window (8), the stage (11), each clean", () => {
    expect(V.montraConfigOf(ok.poolConfig)).toEqual({ exists: true, stage: 2, earlyBuyFeeUntil: 0 });
    expect(V.montraConfigOf(`0x${ok.poolConfig.slice(2, 2 + 64 * 22)}`)).toBeNull();
    expect(V.montraConfigOf(`${ok.poolConfig}00`)).toBeNull();
  });

  test("off chain 99901 a hook with no code is no launch; on 99901 every read must answer", () => {
    const none = { poolKey: null, quoteOf: null, poolConfig: null };
    expect(V.montraLaunchRefusal(coin, none, 0, { hookHasCode: false, chainId: 31_337 })).toEqual({ error: "NoPool" });
    expect(V.montraLaunchRefusal(coin, none, 0, { hookHasCode: false, chainId: 99_901 })).toEqual({ error: "MontraProbeFailed", target: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" });
  });

  test("the route's order: a pin, then a binding, then the launch", () => {
    const now = Number(ok.now);
    const replies = repliesOf(ok);
    const oracle = "0x00000000000000000000000000000000000000a1" as Hex;
    const bare = { ...launch, fee: 3_000, tickSpacing: 60, hooks: "0x0000000000000000000000000000000000000000" as Hex };
    // a hookless pin on (native HYPE, the coin) lists past the launch's checks, even a coin that would be refused
    const young = { ...replies, poolConfig: rows.find((r) => r.name === "stage 0: not graduated")!.poolConfig };
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: bare }, binding: null }, young, now)).toEqual({ key: bare, designated: true });
    // the coin's own Montra pool pinned: past the stage gate, never inside the window
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: launch }, binding: null }, young, now)).toEqual({ key: launch, designated: true });
    const inWindow = { ...replies, poolConfig: rows.find((r) => r.refusal === "EarlyBuyWindow")!.poolConfig };
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: launch }, binding: null }, inWindow, now)).toEqual({ refused: { error: "EarlyBuyWindow", until: now + 1 } });
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: launch }, binding: null }, { ...replies, poolConfig: null }, now)).toEqual({ refused: { error: "MontraProbeFailed", target: launch.hooks } });
    // a pin that is no oracle of the factory's, on another pair, or on another hooked key
    const bad: { readonly refused: V.MontraRefusal } = { refused: { error: "BadPin", pin: "0x00000000000000000000000000000000000000A1" } };
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: false, key: null }, binding: null }, replies, now)).toEqual(bad);
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: { ...bare, currency0: "0x0000000000000000000000000000000000000001" } }, binding: null }, replies, now)).toEqual(bad);
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: { ...bare, currency1: "0x0000000000000000000000000000000000000002" } }, binding: null }, replies, now)).toEqual(bad);
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: { ...launch, tickSpacing: 60 } }, binding: null }, replies, now)).toEqual(bad);
    // a binding: any of the factory's oracles, else NotCanonical; a pin decides first
    expect(V.montraCanonical(coin, { pin: null, binding: { oracle, isOracle: true, key: bare } }, young, now)).toEqual({ key: bare, designated: true });
    expect(V.montraCanonical(coin, { pin: null, binding: { oracle, isOracle: false, key: null } }, replies, now)).toEqual({ refused: { error: "NotCanonical", pool: "0x00000000000000000000000000000000000000A1" } });
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: launch }, binding: { oracle, isOracle: false, key: null } }, replies, now)).toEqual({ key: launch, designated: true });
    // the Registry's address(0) is no route, pin or binding: the launch decides, as _canonical reads past it
    const none = { oracle: "0x0000000000000000000000000000000000000000" as Hex, isOracle: false, key: null };
    expect(V.montraCanonical(coin, { pin: none, binding: none }, replies, now)).toEqual({ key: launch, designated: false });
    expect(V.montraCanonical(coin, { pin: none, binding: none }, young, now)).toEqual({ refused: { error: "NotGraduated", coin: "0x00000000000000000000000000000000000C0117", stage: 0 } });
    expect(V.montraCanonical(coin, { pin: none, binding: { oracle, isOracle: true, key: bare } }, young, now)).toEqual({ key: bare, designated: true });
    expect(V.montraCanonical(coin, { pin: { oracle, isOracle: true, key: bare }, binding: none }, young, now)).toEqual({ key: bare, designated: true });
  });

  test("each refusal in plain words, and as revert data the error decoder reads back", () => {
    const stage1 = V.montraLaunchRefusal(coin, { ...repliesOf(ok), poolConfig: rows.find((r) => r.name === "stage 1: not graduated")!.poolConfig }, Number(ok.now))!;
    expect(V.montraRefusalText(stage1)).toBe("the coin's Montra pool is at stage 1 (Crossed); a coin lists from stage 2 (Graduated) on");
    expect(V.montraRefusalText({ error: "EarlyBuyWindow", until: 1_800_000_900 })).toBe("the coin's early-buy window runs until 1800000900 (unix seconds); it lists after that");
    for (const r of [stage1, { error: "BadPin", pin: coin }, { error: "NotCanonical", pool: coin }, { error: "NoPool" }] as V.MontraRefusal[]) {
      expect(V.montraRefusalText(r).length).toBeGreaterThan(20);
      expect(V.encodeMontraRefusal(r)).toMatch(/^0x[0-9a-f]{8}/);
    }
  });
});
