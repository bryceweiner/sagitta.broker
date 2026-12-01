// One HYPE/USD price for the whole site: GET /api/price's `hypeUsd`, the box's reading of the HYPE/USD display feed (a
// relayed feed of Hyperliquid's HYPE mid, which no market settles on), null while its newest round is over 2 h old. Every
// USD figure the site shows is a HYPE amount at this price, and shows nothing without one. Pots settle in native HYPE.
import { createContext, useContext, type ReactNode } from "react";
import { usePoll } from "../hooks";
import { client } from "../data";
import { quotePrice } from "../lib/format";

type Prices = { hypeUsd: number | null };
const Ctx = createContext<Prices>({ hypeUsd: null });

export function PriceProvider({ children }: { children: ReactNode }) {
  const p = usePoll(() => client.price(), [], 30_000);
  return <Ctx.Provider value={{ hypeUsd: p.data?.hypeUsd ?? null }}>{children}</Ctx.Provider>;
}

export function usePrices() {
  const { hypeUsd } = useContext(Ctx);
  const hypeToUsd = (x: number | null | undefined) => (hypeUsd !== null && x !== null && x !== undefined && Number.isFinite(x) ? x * hypeUsd : null);
  return {
    hypeUsd,
    /** HYPE (number) → USD */
    usd: hypeToUsd,
    /** wei → USD */
    weiUsd: (w: bigint | string | null | undefined) => (w === null || w === undefined ? null : hypeToUsd(Number(BigInt(w)) / 1e18)),
    /** An oracle price in its own quote: "0.0₅4213 HYPE" for a pool market, "$207.31" for a feed or a USDG market. */
    quote: (x: number, q: string) => quotePrice(x, q),
  };
}
