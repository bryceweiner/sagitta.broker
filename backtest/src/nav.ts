// P0.5 NAV-side parameters on packages/sdk's NavMath and FeeMath (core.md §3.1, §4.6, §4.7):
// - the Market constructor bounds for DUST, V, A, MIN_LIVE_SUPPLY and the minimum mint;
// - the exit factor φ: what a holder alone on the winning side keeps per wei of its pot, by exit strategy;
// - crush-and-refill share growth under OD-11's baseline (d) (uint160 supply, then every mint refunds SupplyCap), for
//   refills that arrive as one mint, as ten, or in minimum-sized steps.
//
//   bun src/nav.ts    → backtest/out/nav.json

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethForRedeem, executorBounty, feeOf, mintSplit, redeemSplit, sharesForMint } from "@sagitta/sdk";
import { OUT } from "./replay";
import { round } from "./series";

export const NAV = { DUST: 10n ** 9n, V: 10n ** 9n, A: 10n ** 9n, MIN_LIVE: 10n ** 12n, MIN_MINT: 10n ** 14n } as const;
const MAX_SUPPLY = (1n << 160n) - 1n;

/** core.md §3.1's constructor bounds on the sdk's feeOf and sharesForMint. */
export function constructorBounds(minMint: bigint = NAV.MIN_MINT) {
  const { DUST, V, A, MIN_LIVE } = NAV;
  const revival = (minMint - feeOf(minMint)) * V; // ≥ 2·MIN_LIVE·(DUST + A)
  const revivalNeed = 2n * MIN_LIVE * (DUST + A);
  // A first mint into an empty side (pot = DUST, supply = 0), priced before its own mech credit (D-37).
  const s = mintSplit(minMint, DUST, DUST, false, false);
  const sh = sharesForMint(s.net, DUST, 0n, V, A);
  return {
    minMint: minMint.toString(),
    basic: DUST >= 4n && V >= 1n && A >= 2n && MIN_LIVE >= V,
    revivalMargin: round(Number(revival) / Number(revivalNeed), 2),
    i38Margin: round(Number(feeOf(minMint)) / Number(100n * (DUST + A)), 2),
    firstMintShares: sh.toString(),
    firstMintOverMinLive: round(Number(sh) / Number(MIN_LIVE), 1),
  };
}

type Side = { pot: bigint; other: bigint; supply: bigint };

/**
 * One redeem of `sh` shares (core.md §4.7): gross at NAV capped at pot − DUST; the fee splits into burn (30%), the
 * ticket's bounty share (10%) and mech (60%), which stays in the own pot while the side stays live, moves 90% to
 * the other pot when that pot is smaller after the redeem, and reroutes to burn when the redeem leaves the side dead.
 * Returns what the holder receives, plus the bounty if it executes its own ticket.
 */
function redeem(st: Side, sh: bigint, selfExecute: boolean, bountyCap: bigint): bigint {
  const liveAfter = st.supply - sh >= NAV.MIN_LIVE;
  const owed = ethForRedeem(sh, st.pot, st.supply, NAV.V, NAV.A);
  const gross = owed < st.pot - NAV.DUST ? owed : st.pot - NAV.DUST;
  const f = redeemSplit(gross, st.pot, st.other, liveAfter);
  const toOwn = liveAfter ? f.toOwn : 0n;
  const toOther = liveAfter ? f.toOther : 0n;
  st.pot = st.pot - gross + toOwn;
  st.other += toOther;
  st.supply -= sh;
  if (st.supply === 0n && st.pot > NAV.DUST) st.pot = NAV.DUST; // the empty-side sweep
  return f.net + (selfExecute ? executorBounty(bountyCap, f.bounty) : 0n);
}

/** What a sole winning holder keeps per wei of its pot (φ), by exit strategy. */
export function exitFactors(potEth: number, bountyCap: bigint) {
  const pot = BigInt(Math.round(potEth * 1e18));
  // After a push the loser has shrunk; the other pot is larger than the winner's residue, so no funding share flows.
  const fresh = (): Side => ({ pot, other: 4n * pot, supply: pot });
  const keep = (x: bigint) => round(Number(x) / Number(pot - NAV.DUST), 4);
  const a = fresh();
  const one = redeem(a, a.supply, false, bountyCap);
  const b = fresh();
  const oneSelf = redeem(b, b.supply, true, bountyCap);
  const c = fresh();
  let split = redeem(c, c.supply - NAV.MIN_LIVE, true, bountyCap);
  split += redeem(c, c.supply, true, bountyCap);
  const d = fresh();
  let many = 0n;
  for (let k = 0; k < 6; k++) if (d.supply > NAV.MIN_LIVE) many += redeem(d, d.supply - NAV.MIN_LIVE, true, bountyCap);
  many += redeem(d, d.supply, true, bountyCap);
  return { potEth, oneRedeem: keep(one), oneRedeemSelfExecuted: keep(oneSelf), splitSelfExecuted: keep(split), repeatedSplits: keep(many) };
}

/**
 * Crush-and-refill: a side holding `cap` is crushed to `crushTo(pot)` (at least DUST), then refilled back to `cap` by
 * `pieces(gross)`; cycles until a mint would take supply past uint160. While the other pot is the big winner, no
 * funding share flows, so the whole mech stays with the refilled side.
 */
export function refillCycles(cap: bigint, pieces: (gross: bigint) => bigint[], crushTo: (pot: bigint) => bigint) {
  let pot = NAV.DUST;
  let supply = 0n;
  const s0 = mintSplit(cap, pot, pot, false, false);
  supply += sharesForMint(s0.net, pot, supply, NAV.V, NAV.A);
  pot += s0.net + s0.toOwn;
  let n = 0;
  let worst = 0;
  outer: for (; n < 2000; n++) {
    pot = crushTo(pot);
    if (pot < NAV.DUST) pot = NAV.DUST;
    const before = supply;
    const gross = cap > pot ? cap - pot : 0n;
    for (const g of pieces(gross)) {
      if (g <= 0n) continue;
      const s = mintSplit(g, pot, 2n * cap, false, true);
      const sh = sharesForMint(s.net, pot + s.toOwn, supply, NAV.V, NAV.A);
      if (sh > MAX_SUPPLY - supply) break outer;
      supply += sh;
      pot = pot + s.toOwn + s.net;
    }
    worst = Math.max(worst, Math.log10(Number(supply) / Number(before)));
  }
  return { cycles: n, worstDecadesPerCycle: round(worst, 2) };
}

function main() {
  const one = (g: bigint) => [g];
  const equal = (k: bigint) => (g: bigint) => Array.from({ length: Number(k) }, () => g / k);
  const steps = (step: bigint) => (g: bigint) => {
    const out: bigint[] = [];
    for (let r = g; r > 0n; r -= r < step ? r : step) out.push(r < step ? r : step);
    return out;
  };
  const refills: Record<string, unknown>[] = [];
  for (const capEth of [0.0015, 0.005, 0.015, 0.03]) {
    const cap = BigInt(Math.round(capEth * 1e18));
    for (const [crush, f] of [["toDust", (_: bigint) => 0n], ["to1pct", (x: bigint) => x / 100n]] as const) {
      refills.push({
        capEth,
        crush,
        oneMint: refillCycles(cap, one, f),
        tenMints: refillCycles(cap, equal(10n), f),
        minMintSteps: refillCycles(cap, steps(NAV.MIN_MINT), f),
      });
    }
  }
  const out = {
    generatedAt: new Date().toISOString(),
    params: Object.fromEntries(Object.entries(NAV).map(([k, v]) => [k, v.toString()])),
    constructorBounds: [constructorBounds(10n ** 14n), constructorBounds(5n * 10n ** 14n), constructorBounds(10n ** 13n)],
    exitFactor: [0.001, 0.005, 0.02].map((p) => exitFactors(p, 3n * 10n ** 14n)),
    refills,
  };
  writeFileSync(join(OUT, "nav.json"), `${JSON.stringify(out, null, 1)}\n`);
  console.log(JSON.stringify(out.exitFactor));
  for (const r of refills) console.log(JSON.stringify(r));
}

if (import.meta.main) main();
