// Replays the settleMint, settleRedeem and marketArgs vectors that contracts/test/unit/SettleVectors.t.sol replays
// against SettleMath and MarketArgs, plus the rules they encode (core.md v2 §5.7, §5.8; V2F-03, V2F-20).

import { describe, expect, test } from "bun:test";
import * as K from "./market";
import { feeOf, navE36, navWad } from "./math";

type Row = Record<string, string | boolean>;
const vectors = (await Bun.file(`${import.meta.dir}/../../../contracts/test/vectors/math.json`).json()) as Record<
  string,
  Row[]
>;

const int = (row: Row, key: string) => BigInt(row[key] as string);
const book = (r: Row): K.Book => ({
  ownPot: int(r, "ownPot"),
  otherPot: int(r, "otherPot"),
  ownSupply: int(r, "ownSupply"),
  otherSupply: int(r, "otherSupply"),
});
const consts = (r: Row): K.Consts => ({
  virtualShares: int(r, "virtualShares"),
  virtualAssets: int(r, "virtualAssets"),
  dust: int(r, "dust"),
  minLiveSupply: int(r, "minLiveSupply"),
});
const P12: K.Consts = { virtualShares: 10n ** 9n, virtualAssets: 10n ** 9n, dust: 10n ** 9n, minLiveSupply: 10n ** 12n };

describe("vectors", () => {
  test("settleMint", () => {
    const rows = vectors.settleMint!;
    expect(rows.length).toBeGreaterThan(200);
    for (const [i, r] of rows.entries()) {
      const o = K.settleMint(int(r, "gross"), book(r), r.referred as boolean, consts(r));
      const at = `settleMint #${i}`;
      expect(String(o.outcome), at).toBe(r.outcome as string);
      expect(o.split.fee, at).toBe(int(r, "fee"));
      expect(o.split.net, at).toBe(int(r, "net"));
      expect(o.split.toOwn, at).toBe(int(r, "toOwn"));
      expect(o.split.toOther, at).toBe(int(r, "toOther"));
      expect(o.split.burn, at).toBe(int(r, "burn"));
      expect(o.split.bounty, at).toBe(int(r, "bounty"));
      expect(o.split.referrer, at).toBe(int(r, "referrer"));
      expect(o.shares, at).toBe(int(r, "shares"));
      expect(o.navE36, at).toBe(int(r, "navE36"));
      expect(o.revives, at).toBe(r.revives as boolean);
      expect(o.rolls, at).toBe(r.rolls as boolean);
      expect(o.rolledSupply, at).toBe(int(r, "rolledSupply"));
    }
    // every outcome occurs (SupplyCap only off the Market's domain, core.md §5.12), and so do rolls
    const seen = new Set(rows.map((r) => r.outcome));
    for (const k of ["0", "1", "2", "3"]) expect(seen.has(k), `outcome ${k}`).toBe(true);
    expect(rows.some((r) => r.rolls === true && r.outcome === "0"), "a rolled fill").toBe(true);
  });

  test("rollSupply", () => {
    const rows = vectors.rollSupply!;
    expect(rows.length).toBeGreaterThan(100);
    for (const [i, r] of rows.entries()) {
      const run = () => K.rollSupply(int(r, "pot"), int(r, "supply"), int(r, "virtualShares"), int(r, "virtualAssets"));
      if ((r.reverts as string) !== "") expect(run, `rollSupply #${i}`).toThrow();
      else expect(run(), `rollSupply #${i}`).toBe(int(r, "rolled"));
    }
  });

  test("carry", () => {
    const rows = vectors.carry!;
    expect(rows.length).toBeGreaterThan(100);
    for (const [i, r] of rows.entries()) {
      const run = () => K.carry(int(r, "amount"), int(r, "rest"), int(r, "claim"));
      if ((r.reverts as string) !== "") expect(run, `carry #${i}`).toThrow();
      else expect(run(), `carry #${i}`).toBe(int(r, "out"));
    }
  });

  test("settleRedeem", () => {
    const rows = vectors.settleRedeem!;
    expect(rows.length).toBeGreaterThan(200);
    for (const [i, r] of rows.entries()) {
      const o = K.settleRedeem(int(r, "shares"), book(r), r.frozen as boolean, consts(r));
      const at = `settleRedeem #${i}`;
      expect(o.gross, at).toBe(int(r, "gross"));
      expect(o.split.fee, at).toBe(int(r, "fee"));
      expect(o.split.net, at).toBe(int(r, "net"));
      expect(o.split.toOwn, at).toBe(int(r, "toOwn"));
      expect(o.split.toOther, at).toBe(int(r, "toOther"));
      expect(o.split.burn, at).toBe(int(r, "burn"));
      expect(o.split.bounty, at).toBe(int(r, "bounty"));
      expect(o.mechToBurn, at).toBe(int(r, "mechToBurn"));
      expect(o.swept, at).toBe(int(r, "swept"));
      expect(o.navE36, at).toBe(int(r, "navE36"));
      expect(o.liveBefore, at).toBe(r.liveBefore as boolean);
      expect(o.liveAfter, at).toBe(r.liveAfter as boolean);
    }
  });

  // V4-21: a V4 market's continuous participation, the same rows SettleVectorsV4.t.sol replays against SettleMath
  test("participate", () => {
    const rows = vectors.participate!;
    expect(rows.length).toBeGreaterThan(100);
    for (const [i, r] of rows.entries()) {
      expect(K.participate(int(r, "x"), int(r, "supply"), int(r, "virtualShares"), int(r, "minLiveSupply")), `participate #${i}`).toBe(int(r, "out"));
    }
  });

  test("settleMintV4", () => {
    const rows = vectors.settleMintV4!;
    expect(rows.length).toBeGreaterThan(200);
    for (const [i, r] of rows.entries()) {
      const o = K.settleMint(int(r, "gross"), book(r), r.referred as boolean, consts(r), true);
      const at = `settleMintV4 #${i}`;
      expect(String(o.outcome), at).toBe(r.outcome as string);
      expect(o.split.fee, at).toBe(int(r, "fee"));
      expect(o.split.net, at).toBe(int(r, "net"));
      expect(o.split.toOwn, at).toBe(int(r, "toOwn"));
      expect(o.split.toOther, at).toBe(int(r, "toOther"));
      expect(o.split.burn, at).toBe(int(r, "burn"));
      expect(o.split.bounty, at).toBe(int(r, "bounty"));
      expect(o.split.referrer, at).toBe(int(r, "referrer"));
      expect(o.shares, at).toBe(int(r, "shares"));
      expect(o.navE36, at).toBe(int(r, "navE36"));
      expect(o.revives, at).toBe(r.revives as boolean);
      expect(o.rolls, at).toBe(r.rolls as boolean);
      expect(o.rolledSupply, at).toBe(int(r, "rolledSupply"));
      expect(o.mechToBurn, at).toBe(int(r, "mechToBurn"));
      expect(o.outcome, at).not.toBe(K.MintOutcome.BelowLive);
    }
    expect(rows.some((r) => r.mechToBurn !== "0" && r.outcome === "0"), "a fill that burns part of its cut").toBe(true);
  });

  test("settleRedeemV4", () => {
    const rows = vectors.settleRedeemV4!;
    expect(rows.length).toBeGreaterThan(200);
    for (const [i, r] of rows.entries()) {
      const o = K.settleRedeem(int(r, "shares"), book(r), r.frozen as boolean, consts(r), true);
      const at = `settleRedeemV4 #${i}`;
      expect(o.gross, at).toBe(int(r, "gross"));
      expect(o.split.fee, at).toBe(int(r, "fee"));
      expect(o.split.net, at).toBe(int(r, "net"));
      expect(o.split.toOwn, at).toBe(int(r, "toOwn"));
      expect(o.split.toOther, at).toBe(int(r, "toOther"));
      expect(o.split.burn, at).toBe(int(r, "burn"));
      expect(o.split.bounty, at).toBe(int(r, "bounty"));
      expect(o.mechToBurn, at).toBe(int(r, "mechToBurn"));
      expect(o.swept, at).toBe(int(r, "swept"));
      expect(o.navE36, at).toBe(int(r, "navE36"));
      expect(o.liveBefore, at).toBe(r.liveBefore as boolean);
      expect(o.liveAfter, at).toBe(r.liveAfter as boolean);
    }
  });

  test("marketArgs", () => {
    const rows = vectors.marketArgs!;
    expect(rows.length).toBeGreaterThan(20);
    for (const [i, r] of rows.entries()) {
      const c: K.MarketConfig = {
        factory: r.factory as K.Hex,
        kind: Number(r.kind) as 0 | 1 | 2,
        source: r.source as K.Hex,
        coin: r.coin as K.Hex,
        upToken: r.upToken as K.Hex,
        downToken: r.downToken as K.Hex,
        upOnRise: r.upOnRise as boolean,
        feedClass: Number(r.feedClass) as 0 | 1,
        minRedeem: int(r, "minRedeem"),
        execBountyCap: int(r, "execBountyCap"),
        pushStipend: int(r, "pushStipend"),
        version: int(r, "version"),
        proofFee: int(r, "proofFee"),
        quote: r.quote as K.Hex,
      };
      expect(K.encodeMarketArgs(c, int(r, "leverage")), `marketArgs #${i}`).toBe(r.args as K.Hex);
    }
  });
});

describe("settlement rules", () => {
  const live: K.Book = { ownPot: 2n * 10n ** 18n, otherPot: 5n * 10n ** 17n, ownSupply: 10n ** 21n, otherSupply: 10n ** 20n };

  test("fee parts sum to the fee (V2F-20 inline: mechToBurn takes the side's own cut)", () => {
    for (const frozen of [false, true]) {
      for (const sh of [10n ** 15n, 10n ** 21n - 10n ** 11n, 10n ** 21n]) {
        const o = K.settleRedeem(sh, live, frozen, P12);
        const f = o.split;
        expect(f.toOwn + f.toOther + f.burn + o.mechToBurn + f.bounty).toBe(f.fee);
        expect(f.net + f.fee).toBe(o.gross);
      }
    }
  });

  test("V2F-03: a Frozen redeem keeps no pots' cut and funds no other side", () => {
    const o = K.settleRedeem(10n ** 18n, live, true, P12);
    expect(o.split.toOwn).toBe(0n);
    expect(o.split.toOther).toBe(0n);
    expect(o.mechToBurn).toBeGreaterThan(0n);
    const active = K.settleRedeem(10n ** 18n, live, false, P12);
    expect(active.split.toOther + active.split.toOwn).toBe(o.mechToBurn);
  });

  test("a revival prices before its own-pot credit, and a full minimum fill revives (I31)", () => {
    const empty: K.Book = { ownPot: P12.dust, otherPot: P12.dust, ownSupply: 0n, otherSupply: 0n };
    const o = K.settleMint(10n ** 14n, empty, false, P12);
    expect(o.outcome).toBe(K.MintOutcome.Fill);
    expect(o.revives).toBe(true);
    expect(o.shares).toBe(((10n ** 14n - feeOf(10n ** 14n)) * P12.virtualShares) / (P12.dust + P12.virtualAssets));
    expect(o.shares).toBeGreaterThanOrEqual(P12.minLiveSupply);
  });

  test("epochs (core.md §5.12): a mint past MAX_SUPPLY rolls, the fill stays below 2^126, and NAV never reads 0", () => {
    const crushed: K.Book = { ownPot: 2n * 10n ** 13n, otherPot: 10n ** 19n, ownSupply: K.MAX_SUPPLY - 10n ** 30n, otherSupply: 10n ** 19n };
    const o = K.settleMint(10n ** 19n, crushed, false, P12);
    expect(o.outcome).toBe(K.MintOutcome.Fill);
    expect(o.rolls).toBe(true);
    // sized on the price base, the pot after the own-pot credit (P1 follow-up: it was the pot alone)
    const base = crushed.ownPot + o.split.toOwn;
    expect(o.rolledSupply).toBe(K.rollSupply(base, crushed.ownSupply, P12.virtualShares, P12.virtualAssets));
    expect(o.rolledSupply + o.shares < 1n << 126n).toBe(true);
    // the holders keep their claim on the base, credit included, within A + 1 wei (on the pot alone they gave the
    // virtual pair V / (R + V) of the credit: about 1.2e13 wei here)
    const claim = (units: bigint) => (units * (base + P12.virtualAssets)) / (units + P12.virtualShares);
    const lost = claim(crushed.ownSupply) - claim(o.rolledSupply);
    expect(lost >= 0n && lost <= P12.virtualAssets + 1n).toBe(true);
    // the minter's share of the side is the same with or without the roll: net / (base + A + net)
    const frac = (o.shares * 10n ** 18n) / (o.rolledSupply + o.shares + P12.virtualShares);
    const want = (o.split.net * 10n ** 18n) / (base + P12.virtualAssets + o.split.net);
    const tol = 10n ** 18n / o.shares + 2n; // the shares' own floor
    expect(frac - want <= tol && want - frac <= tol).toBe(true);
    expect(o.navE36 > 0n).toBe(true);
    // a crushed pot over a supply at the bound reads 0 as a wad, never at 36 decimals
    expect(navWad(10n ** 9n, K.MAX_SUPPLY, P12.virtualShares, P12.virtualAssets)).toBe(0n);
    expect(navE36(10n ** 9n, K.MAX_SUPPLY, P12.virtualShares, P12.virtualAssets) > 0n).toBe(true);
    // a mint that fits does not roll
    const fits = K.settleMint(10n ** 15n, live, false, P12);
    expect(fits.rolls).toBe(false);
    expect(fits.rolledSupply).toBe(0n);
  });

  test("convertThrough: hop by hop, rounding down, the pools end exact, and it stops at 0", () => {
    const pools: K.EpochPool[] = [
      { rest: 7n * 10n ** 30n, claim: 3n * 10n ** 18n },
      { rest: 9n * 10n ** 31n, claim: 5n * 10n ** 18n },
    ];
    const holders = [10n ** 30n, 2n * 10n ** 30n, 4n * 10n ** 30n];
    let state = pools;
    let sum = 0n;
    for (const h of holders) {
      const r = K.convertThrough(h, state);
      const hop1 = K.carry(h, state[0]!.rest, state[0]!.claim);
      expect(r.shares).toBe(hop1 === 0n ? 0n : K.carry(hop1, state[1]!.rest, state[1]!.claim));
      expect(r.pools[0]!.rest).toBe(state[0]!.rest - h);
      sum += hop1;
      state = r.pools;
    }
    expect(state[0]!.rest).toBe(0n);
    expect(state[0]!.claim).toBe(0n);
    expect(sum).toBe(pools[0]!.claim);
    // dust converts to nothing and leaves the later pools untouched
    const dust = K.convertThrough(1n, pools);
    expect(dust.shares).toBe(0n);
    expect(dust.pools[1]).toEqual(pools[1]!);
    expect(() => K.convertThrough(pools[0]!.rest + 1n, pools)).toThrow();
  });

  test("an emptying redeem sweeps the residue and leaves DUST", () => {
    const o = K.settleRedeem(live.ownSupply, live, false, P12);
    expect(o.liveAfter).toBe(false);
    expect(live.ownPot - o.gross + o.split.toOwn - o.swept).toBe(P12.dust);
  });

  test("encodeMarketArgs is 163 bytes in §3.1's order, then leverage, proofFee and quote", () => {
    const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as K.Hex;
    const hex = K.encodeMarketArgs(
      {
        factory: a(1),
        kind: 0,
        source: a(2),
        coin: a(5),
        upToken: a(3),
        downToken: a(4),
        upOnRise: true,
        feedClass: 0,
        minRedeem: 5n * 10n ** 12n,
        execBountyCap: 3n * 10n ** 14n,
        pushStipend: 50_000n,
        version: 1n,
      },
      100n,
    );
    expect(hex.length).toBe(2 + 2 * K.MARKET_ARGS_LENGTH);
    // leverage at 133, then (C3) the proof fee (8 bytes, 0 when omitted) and the quote (20 bytes, 0x0 when omitted)
    expect(hex.slice(2 + 2 * 133, 2 + 2 * 135)).toBe("0064");
    expect(hex.slice(2 + 2 * 135)).toBe("0".repeat(56));
    expect(hex.slice(2 + 2 * 100, 2 + 2 * 103)).toBe("000100");
    expect(() => K.encodeMarketArgs({ ...({} as K.MarketConfig), factory: "0x1" as K.Hex }, 100n)).toThrow(RangeError);
  });
});
