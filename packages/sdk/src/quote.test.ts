// The local quotes against the shared vectors (contracts/test/vectors/math.json): each settleMint and settleRedeem row,
// put into a market on either side, must quote what Market.previewMint and previewRedeem build from SettleMath's
// result (contracts/test/unit/SettleVectors.t.sol replays the same rows against the Solidity library).

import { describe, expect, test } from "bun:test";
import { carry, settleRedeem } from "./market";
import { MathRevert } from "./math";
import { potQuote, quoteConvert, quoteExit, quoteMint, quoteRedeem, type QuoteState } from "./quote";
import { MarketStatus } from "./views";

type Row = Record<string, string | boolean>;
const vectors = (await Bun.file(`${import.meta.dir}/../../../contracts/test/vectors/math.json`).json()) as Record<string, Row[]>;
const int = (r: Row, k: string) => BigInt(r[k] as string);

/** A market holding the row's book on `side` (the other side gets the row's other pot and supply). */
function stateOf(r: Row, side: 0 | 1, o: { status?: QuoteState["status"]; epoch?: number; minRedeem?: bigint; kind?: 0 | 1 | 2 } = {}): QuoteState {
  const own = [int(r, "ownPot"), int(r, "ownSupply")] as const;
  const other = [int(r, "otherPot"), int(r, "otherSupply")] as const;
  const pair = <T>(a: T, b: T) => (side === 0 ? ([a, b] as const) : ([b, a] as const));
  return {
    ...(o.kind === undefined ? {} : { kind: o.kind }),
    status: o.status ?? MarketStatus.Active,
    pot: pair(own[0], other[0]),
    supply: pair(own[1], other[1]),
    epoch: pair(o.epoch ?? 0, 0),
    minRedeem: o.minRedeem ?? 0n,
    params: {
      registry: "0x0000000000000000000000000000000000000001",
      burnVault: "0x0000000000000000000000000000000000000002",
      weth: "0x0000000000000000000000000000000000000003",
      dust: int(r, "dust"),
      virtualShares: int(r, "virtualShares"),
      virtualAssets: int(r, "virtualAssets"),
      minLiveSupply: int(r, "minLiveSupply"),
      minMintFloor: 0n,
    },
  };
}

const REFERRER = "0x00000000000000000000000000000000000000aa" as const;

describe("the vectors", () => {
  test("quoteMint is Market.previewMint of every settleMint row, on both sides", () => {
    const rows = vectors.settleMint!;
    expect(rows.length).toBeGreaterThan(300);
    for (const [i, r] of rows.entries()) {
      for (const side of [0, 1] as const) {
        const at = `settleMint #${i} side ${side}`;
        const q = quoteMint(stateOf(r, side), side, int(r, "gross"), r.referred ? { referrer: REFERRER } : {});
        const outcome = Number(r.outcome);
        const fill = outcome === 0;
        expect(q.navE36, at).toBe(int(r, "navE36"));
        expect([q.zeroShares, q.supplyCap, q.belowLive], at).toEqual([outcome === 1, outcome === 2, outcome === 3]);
        expect(q.fee, at).toBe(fill ? int(r, "fee") : 0n);
        expect(q.net, at).toBe(fill ? int(r, "net") : 0n);
        expect(q.shares, at).toBe(fill ? int(r, "shares") : 0n);
        expect(q.revives, at).toBe(fill && (r.revives as boolean));
        expect(q.rolls, at).toBe(fill && (r.rolls as boolean));
        expect(q.epoch, at).toBe(fill && r.rolls ? 1 : 0);
        expect(q.open, at).toBe(true);
      }
    }
  });

  test("quoteRedeem is Market.previewRedeem of every settleRedeem row, on both sides", () => {
    const rows = vectors.settleRedeem!;
    expect(rows.length).toBeGreaterThan(250);
    for (const [i, r] of rows.entries()) {
      for (const side of [0, 1] as const) {
        const at = `settleRedeem #${i} side ${side}`;
        const shares = int(r, "shares");
        const status = r.frozen ? MarketStatus.Frozen : MarketStatus.Active;
        const q = quoteRedeem(stateOf(r, side, { status }), side, shares);
        if (shares === 0n || shares > int(r, "ownSupply")) {
          expect(q, at).toEqual({ gross: 0n, fee: 0n, payout: 0n, navE36: 0n, meetsMinimum: false });
          continue;
        }
        expect([q.gross, q.fee, q.payout, q.navE36], at).toEqual([int(r, "gross"), int(r, "fee"), int(r, "net"), int(r, "navE36")]);
      }
    }
  });

  // V4-21: a V4 market (kind 2) quotes with continuous participation and (V4-22) the funding ramp, as its previews do
  test("on a V4 market quoteMint is previewMint of every settleMintV4 row, on both sides", () => {
    const rows = vectors.settleMintV4!;
    expect(rows.length).toBeGreaterThan(200);
    for (const [i, r] of rows.entries()) {
      for (const side of [0, 1] as const) {
        const at = `settleMintV4 #${i} side ${side}`;
        const q = quoteMint(stateOf(r, side, { kind: 2 }), side, int(r, "gross"), r.referred ? { referrer: REFERRER } : {});
        const fill = Number(r.outcome) === 0;
        expect(q.navE36, at).toBe(int(r, "navE36"));
        expect(q.belowLive, at).toBe(false);
        expect(q.shares, at).toBe(fill ? int(r, "shares") : 0n);
        expect(q.fee, at).toBe(fill ? int(r, "fee") : 0n);
        expect(q.revives, at).toBe(fill && (r.revives as boolean));
      }
    }
  });

  test("V4-22: a near-even V4 quote is previewMint's vector, its funding share 45% of the pots' cut", () => {
    // gen-vectors' ramp books: a 1 ETH mint on a 2^94 pot whose side after it equals the other pot, both sides playing
    const own = (1n << 94n) + 984n * 10n ** 15n;
    const r = vectors.settleMintV4!.find((x) => x.ownPot === String(1n << 94n) && x.otherPot === String(own) && x.otherSupply === String(10n ** 21n))!;
    expect(r).toBeDefined();
    const mech = int(r, "toOwn") + int(r, "toOther") + int(r, "mechToBurn");
    expect(int(r, "toOther")).toBe((mech * 45n) / 100n);
    const q = quoteMint(stateOf(r, 0, { kind: 2 }), 0, int(r, "gross"));
    expect([q.shares, q.fee, q.navE36]).toEqual([int(r, "shares"), int(r, "fee"), int(r, "navE36")]);
  });

  test("on a V4 market quoteRedeem is previewRedeem of every settleRedeemV4 row, and Pool rows quote as before", () => {
    const rows = vectors.settleRedeemV4!;
    expect(rows.length).toBeGreaterThan(200);
    for (const [i, r] of rows.entries()) {
      const shares = int(r, "shares");
      if (shares === 0n || shares > int(r, "ownSupply")) continue;
      const status = r.frozen ? MarketStatus.Frozen : MarketStatus.Active;
      const q = quoteRedeem(stateOf(r, 0, { status, kind: 2 }), 0, shares);
      expect([q.gross, q.fee, q.payout, q.navE36], `settleRedeemV4 #${i}`).toEqual([int(r, "gross"), int(r, "fee"), int(r, "net"), int(r, "navE36")]);
    }
    // a below-threshold book: the binary rule refunds the mint, a V4 market fills it
    const r = vectors.settleMintV4!.find((x) => x.ownSupply === "500000000000" && x.ownPot === "100000000000000000000")!;
    expect(quoteMint(stateOf(r, 0), 0, int(r, "gross")).belowLive).toBe(true);
    expect(quoteMint(stateOf(r, 0, { kind: 2 }), 0, int(r, "gross")).shares).toBe(int(r, "shares"));
  });

  test("quoteConvert's one hop is every carry row", () => {
    const rows = vectors.carry!;
    expect(rows.length).toBeGreaterThan(10);
    for (const [i, r] of rows.entries()) {
      const pools = [{ rest: int(r, "rest"), claim: int(r, "claim") }, { rest: 0n, claim: 0n }];
      const amount = int(r, "amount");
      // _carryView stops at a zero amount before it divides, so 0 converts to 0 even over an empty pool
      if (r.reverts && amount !== 0n) expect(() => quoteConvert(pools, 0, amount), `carry #${i}`).toThrow(MathRevert);
      else expect(quoteConvert(pools, 0, amount), `carry #${i}`).toBe(amount === 0n ? 0n : int(r, "out"));
    }
  });
});

const live: QuoteState = {
  status: MarketStatus.Active,
  pot: [3n * 10n ** 18n, 10n ** 18n],
  supply: [2n * 10n ** 21n, 5n * 10n ** 20n],
  epoch: [0, 0],
  minRedeem: 10n ** 14n,
  params: {
    registry: "0x0000000000000000000000000000000000000001",
    burnVault: "0x0000000000000000000000000000000000000002",
    weth: "0x0000000000000000000000000000000000000003",
    dust: 10n ** 9n,
    virtualShares: 10n ** 9n,
    virtualAssets: 10n ** 9n,
    minLiveSupply: 10n ** 12n,
    minMintFloor: 10n ** 12n,
  },
};

describe("the Market's own rules", () => {
  test("a market that is not Active, or a closed gate, never takes a mint", () => {
    expect(quoteMint(live, 0, 10n ** 17n).open).toBe(true);
    expect(quoteMint({ ...live, status: MarketStatus.Sunset }, 0, 10n ** 17n).open).toBe(false);
    expect(quoteMint({ ...live, gate: { open: false, minMint: 0n } }, 0, 10n ** 17n).open).toBe(false);
    expect(quoteMint({ ...live, gate: { open: false, minMint: 0n } }, 0, 10n ** 17n, { open: true }).open).toBe(true);
  });

  test("a rolling mint at a spent epoch counter refunds SupplyCap", () => {
    const r = vectors.settleMint!.find((x) => x.rolls === true && x.outcome === "0")!;
    expect(r).toBeDefined();
    const q = quoteMint(stateOf(r, 0, { epoch: 0xffff_ffff }), 0, int(r, "gross"));
    expect(q).toMatchObject({ supplyCap: true, shares: 0n, fee: 0n, rolls: false, epoch: 0xffff_ffff });
    const ok = quoteMint(stateOf(r, 0, { epoch: 7 }), 0, int(r, "gross"));
    expect(ok).toMatchObject({ supplyCap: false, rolls: true, epoch: 8 });
  });

  test("meetsMinimum compares the pre-fee value to minRedeem, and a frozen market waives it", () => {
    const small = quoteRedeem(live, 0, 10n ** 16n);
    expect(small.gross).toBeLessThan(10n ** 14n);
    expect(small.meetsMinimum).toBe(false);
    expect(quoteRedeem({ ...live, status: MarketStatus.Frozen }, 0, 10n ** 16n).meetsMinimum).toBe(true);
    expect(quoteRedeem(live, 0, 10n ** 20n).meetsMinimum).toBe(true);
  });

  test("a frozen market keeps no pots' cut (settleRedeem's mechToBurn)", () => {
    const frozen = quoteRedeem({ ...live, status: MarketStatus.Frozen }, 0, 10n ** 20n);
    const active = quoteRedeem(live, 0, 10n ** 20n);
    expect(frozen.gross).toBe(active.gross);
    expect(frozen.payout).toBe(active.payout);
    const s = settleRedeem(10n ** 20n, { ownPot: live.pot[0], otherPot: live.pot[1], ownSupply: live.supply[0], otherSupply: live.supply[1] }, true, { ...live.params });
    expect(s.mechToBurn).toBeGreaterThan(0n);
  });

  test("potQuote: what the pot pays now, or null", () => {
    const q = potQuote(live, 1, 10n ** 19n)!;
    expect(q.payout).toBe(q.gross - q.fee);
    expect(q.fee * 25n).toBeGreaterThanOrEqual(q.gross);
    expect(potQuote(live, 1, 0n)).toBeNull();
    expect(potQuote(live, 1, live.supply[1] + 1n)).toBeNull();
  });

  test("an old-epoch exit pays what convert-then-redeem pays", () => {
    const rolled: QuoteState = { ...live, epoch: [2, 0] };
    const pools = [
      { rest: 10n ** 21n, claim: 4n * 10n ** 20n },
      { rest: 5n * 10n ** 20n, claim: 2n * 10n ** 20n },
      { rest: 0n, claim: 0n },
    ];
    const units = quoteConvert(pools, 0, 10n ** 19n);
    expect(units).toBe(carry(carry(10n ** 19n, 10n ** 21n, 4n * 10n ** 20n), 5n * 10n ** 20n, 2n * 10n ** 20n));
    const exit = quoteExit(rolled, pools, 0, 0, 10n ** 19n);
    expect(exit.units).toBe(units);
    expect(exit.payout).toBe(quoteRedeem(rolled, 0, units).payout);
    expect(quoteExit(rolled, pools, 0, 2, 10n ** 19n).units).toBe(10n ** 19n);
    expect(quoteConvert(pools, 2, 5n)).toBe(5n);
    expect(() => quoteConvert(pools, 3, 5n)).toThrow(/BadEpoch/);
  });
});
