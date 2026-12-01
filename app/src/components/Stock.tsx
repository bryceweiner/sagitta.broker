// What marks a stock market on every list: a Stock badge in the stock accent, the company name beside the ticker, the
// token's issuer, and, for a token that follows its stock's session, where that session stands.
import type { MarketView } from "../data/types";
import { isStock } from "../lib/category";
import { issuerName, sessionView, stockName, type SessionView } from "../lib/stocks";

/** The Stock badge. Nothing for other markets: the badge is what sets stocks apart. */
export function StockBadge({ v }: { v: Pick<MarketView, "category" | "oracle"> }) {
  if (!isStock(v)) return null;
  const issuer = v.oracle.kind === "stock" ? issuerName(v.oracle.issuer) : null;
  return (
    <span className="chip stock" title={`A tokenized stock${issuer ? ` from ${issuer}` : ""}, priced from the token's own market by relayed prices`}>
      Stock
    </span>
  );
}

/** A stock token's issuer and symbol: "xStocks · TSLAx". Nothing for other markets. */
export function TokenTag({ v }: { v: Pick<MarketView, "symbol" | "oracle"> }) {
  if (v.oracle.kind !== "stock") return null;
  return (
    <span className="micro token-tag">
      {issuerName(v.oracle.issuer)} · {v.symbol}
    </span>
  );
}

/** A session chip: "open", "closed · weekend", "closed" or "24/7", in visible words. */
export function SessionChipFor({ s }: { s: SessionView | null }) {
  if (!s) return null;
  return (
    <span className={`chip session ${s.state}`} title={s.title}>
      <i className="session-dot" aria-hidden />
      {s.text}
    </span>
  );
}

/** A market's session chip, for a stock token. */
export function SessionChip({ v }: { v: Pick<MarketView, "oracle"> }) {
  return <SessionChipFor s={sessionView(v)} />;
}

/** The company behind a stock's ticker, when known. */
export function StockName({ v, className = "" }: { v: Pick<MarketView, "category" | "ticker" | "name">; className?: string }) {
  if (!isStock(v)) return null;
  const name = stockName(v);
  return name ? <span className={`stock-name ${className}`}>{name}</span> : null;
}
