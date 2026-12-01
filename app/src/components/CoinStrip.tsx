// The house coin: where the fees go ("30% of fees → burn"), the burn vault's HYPE, and how much $SAGITTA it has burned.
// It closes the Pro board and the Simple front page alike (owner, 2026-11-07); #coin links land on it in either view.
// Both pages render it once $SAGITTA has an address (HOUSE.address, from the record's burn block: launch day on), and each names its id ("coin"), so a
// page's own #coin link is checked against the page that sets it (links.test.tsx). On Elysium the coin's Montra pool
// exists from its launch (no curve, no graduation) and the vault burns from the launch setup on, while no market lists on
// the coin: the strip names it, links its contract, shows the vault filling, and says "no burn yet" until the first burn
// has run (the vault's totals), then "in every burn so far". Where a house market is listed (HOUSE.listed), the burned
// figure falls back to that market's burn panel when the vault's totals are unread.
import type { ReactNode } from "react";
import { explorerAddress, FEE_SPLIT, HOUSE } from "../config";
import type { BurnStats, MarketView } from "../data";
import { usePrices } from "../hooks/price";
import { compact, hype, hypeNum, short, usdShort } from "../lib/format";
import { Tweet } from "./Share";

/**
 * The house coin, shown once it has an address: where the fees go, its contract, the burn vault's HYPE, and what it has
 * burned. `house` is $SAGITTA's own market once listed (null before); `listed` defaults to the build's HOUSE.listed.
 */
export function CoinStrip({ id, burn, house, address = HOUSE.address, listed = HOUSE.listed }: { id: string; burn: BurnStats | null; house: MarketView | null; address?: string | null; listed?: boolean }) {
  const px = usePrices();
  const item = (label: string, value: ReactNode, sub: string) => (
    <div className="stat">
      <span className="micro">{label}</span>
      <b className="value num">{value}</b>
      <span className="sub">{sub}</span>
    </div>
  );
  return (
    <section className="coin panel" id={id} aria-label={`The house coin, $${HOUSE.symbol}`}>
      <div className="coin-left">
        <span className="micro">
          The coin · ${HOUSE.symbol}
          <Tweet text={`${FEE_SPLIT.burn}% of every Sagitta fee is set aside to burn $${HOUSE.symbol}`} path="/" />
        </span>
        <h2 className="section-h">
          {FEE_SPLIT.burn}% of fees → <span className="accent">burn</span>.
        </h2>
        <p className="muted">
          ${HOUSE.symbol} trades on its Montra pool against native HYPE. The burn share collects in the BurnVault as HYPE. At most one burn runs in each
          10-minute window, in its first 10 seconds, and it spends at most 5% of the vault's free HYPE, up to a cap the timelock sets.
        </p>
        {address && (
          <p className="muted">
            Contract{" "}
            <a className="addr" href={explorerAddress(address)} target="_blank" rel="noreferrer" title={address}>
              {short(address)}
            </a>
          </p>
        )}
        <div className="split" role="img" aria-label="Fee split 60 30 10">
          <span style={{ flex: FEE_SPLIT.pots }} className="s-pots">
            {FEE_SPLIT.pots}% pots
          </span>
          <span style={{ flex: FEE_SPLIT.burn }} className="s-burn">
            {FEE_SPLIT.burn}% burn
          </span>
          <span style={{ flex: FEE_SPLIT.bounty }} className="s-bounty" title="Executor and keeper bounties">
            {FEE_SPLIT.bounty}%
          </span>
        </div>
      </div>
      <div className="stat-grid coin-stats">
        {item("Burn vault", burn ? hype(hypeNum(burn.vaultEth), 3) : "—", burn ? usdShort(px.weiUsd(burn.vaultEth)) : "")}
        {/* BurnVault.totals().burned, as the API read it (else the house market's panel) */}
        {item(
          `$${HOUSE.symbol} burned`,
          burn ? compact(Number(burn.burned)) : house?.burn ? compact(house.burn.burnedCoin) : "—",
          burn?.buyAndBurn || house?.burn ? "in every burn so far" : !burn ? "" : listed ? "in every burn so far" : "no burn yet",
        )}
      </div>
    </section>
  );
}
