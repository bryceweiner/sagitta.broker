// What marks a memecoin market on every list (docs/decisions.md, "The badge"): its origin chain, on the Stock badge's
// pattern (components/Stock.tsx). Only memecoin markets carry one: Solana for a Pump.fun coin, Robinhood Chain for a Pons
// coin, Elysium for a Montra coin, each priced in its own quote.
import { isOriginKey, ORIGINS, type OriginKey } from "@sagitta/config/origins";
import type { MarketView } from "../data/types";

/** The badge's title: the launchpad, the chain and the quote ("A Pump.fun coin from Solana, priced in SOL"). */
export const originTitle = (origin: OriginKey): string => `A ${ORIGINS[origin].launchpad} coin from ${ORIGINS[origin].name}, priced in ${ORIGINS[origin].quote}`;

/** An origin's chip by its key; nothing for no origin. */
export function OriginChip({ origin }: { origin: OriginKey | null | undefined }) {
  if (!isOriginKey(origin)) return null;
  return (
    <span className={`chip origin ${origin}`} title={originTitle(origin)}>
      {ORIGINS[origin].name}
    </span>
  );
}

/** The origin badge. Nothing for other markets: only memecoins show where they come from. */
export function OriginBadge({ v }: { v: Pick<MarketView, "category" | "origin"> }) {
  if (v.category !== "memecoin") return null;
  return <OriginChip origin={v.origin} />;
}
