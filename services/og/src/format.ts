// The card's number formatting (usd, money, lev, short), plus fmtPct and fmtAge from app/api/_lib/pnl.ts and the
// war copy's compact/money from app/api/war.ts. Changes: amounts are HYPE; addresses are EVM; signs use
// U+2212; small numbers keep 4 significant digits instead of 6 so they fit a card.
// Platform-free: plain ES2022 (tsconfig.platform-free.json).

const SUB = "₀₁₂₃₄₅₆₇₈₉";
const subscript = (n: number) => [...String(n)].map((d) => SUB[Number(d)]).join("");
const MINUS = "−";

const group = (x: number, digits: number) =>
  x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/**
 * A positive number below 1 at `digits` significant digits. From four leading zeros the zero count goes in
 * subscript: 0.00004123 → 0.0₄4123.
 */
export function small(x: number, digits = 4): string {
  if (x === 0) return "0";
  const [mant = "0", exp = "0"] = x.toExponential(digits - 1).split("e");
  const zeros = -Number(exp) - 1;
  if (zeros < 0) return x.toFixed(digits - 1); // rounded up to 1 or more
  if (zeros < 4) return x.toFixed(zeros + digits);
  return `0.0${subscript(zeros)}${mant.replace(".", "")}`;
}

/** Drops trailing fractional zeros: 2.500 → 2.5, 0.7500 → 0.75, 3.000 → 3. */
const trim = (s: string) => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);

/** An unsigned amount with sensible decimals: 12,345 · 123.4 · 12.35 · 1.235 · 0.1235 · 0.0₄1235. */
export function amount(x: number): string {
  const a = Math.abs(x);
  if (a >= 1e6) return compact(a);
  if (a >= 1000) return group(a, 0);
  if (a >= 100) return trim(group(a, 1));
  if (a >= 10) return trim(group(a, 2));
  if (a >= 1) return trim(group(a, 3));
  return trim(small(a));
}

const signOf = (x: number) => (x < 0 ? MINUS : "");

/** HYPE amounts: "12.35 HYPE". */
export function hype(x: number | null | undefined, unit = " HYPE"): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  return `${signOf(x)}${amount(x)}${unit}`;
}

/** USD prices (Chainlink feeds): $1,234.56 · $412.35 · $0.1235 · $0.0₄1235. Port of usd(). */
export function usd(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  return `${signOf(x)}$${a >= 1 ? group(a, 2) : small(a)}`;
}

/** Money amounts (a USD hint next to HYPE): 2 decimals. Port of money(). */
export function money(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  return `${signOf(x)}$${a >= 1 ? group(a, 2) : small(a, 2)}`;
}

/** What a quote token's price reads in: USDG in dollars, cbBTC in bitcoin. */
const QUOTE_UNITS: Readonly<Record<string, string>> = { USDG: "USD", CBBTC: "BTC" };

/** A quote as a card names it: "cbBTC" for CBBTC, anything else as given. */
export const quoteName = (quote: string) => (quote.toUpperCase() === "CBBTC" ? "cbBTC" : quote);

/** A price in its quote: "0.0₅4123 HYPE", "$412.35" (a stock token, a feed, or a USDG market), "0.0₈4123 BTC" (a cbBTC market). */
export function price(x: number | null | undefined, quote: string): string {
  const unit = quote === "USD" ? "USD" : (QUOTE_UNITS[quote.toUpperCase()] ?? quote);
  return unit === "USD" ? usd(x) : hype(x, ` ${unit}`);
}

/** "Leverage now" as a payout multiple. Port of lev(). */
export function lev(x: number | null | undefined): string {
  if (x === null || x === undefined || Number.isNaN(x)) return "—";
  if (!Number.isFinite(x) || x >= 10_000) return ">10,000×";
  if (x >= 1000) return `${group(Math.round(x), 0)}×`;
  return `${x.toFixed(x < 10 ? 1 : 0)}×`;
}

/**
 * Leverage now for one side: L × the other pot / its own pot. An
 * empty side reads NaN ("—"), not unbounded: Sagitta moves nothing into a side with no live supply.
 */
export function payout(leverage: number, own: number, other: number): number {
  return own > 0 ? (leverage * other) / own : Number.NaN;
}

/** 0x12ab…cdef. Port of short(), at EVM width. */
export function short(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** A signed percentage of a fraction: +12.34% · −3.10% · +128%. Port of fmtPct(). */
export function pct(x: number | null | undefined): string {
  if (x === null || x === undefined || Number.isNaN(x)) return "—";
  if (x > 99.99) return ">9,999%";
  if (x < -99.99) return `<${MINUS}9,999%`;
  const p = Math.abs(x * 100);
  const digits = p >= 100 ? 0 : p >= 10 ? 1 : 2;
  const body = group(p, digits);
  if (Number(body.replace(/,/g, "")) === 0) return `${group(0, digits)}%`;
  return `${x < 0 ? MINUS : "+"}${body}%`;
}

/** A duration in seconds: 45 s · 12 min · 5 h · 2.5 d · 3.1 mo. Port of fmtAge(), which took days. */
export function age(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86_400) return `${Math.round(s / 3600)} h`;
  const days = s / 86_400;
  if (days < 60) return `${days.toFixed(days < 10 ? 1 : 0)} d`;
  return `${(days / 30.44).toFixed(1)} mo`;
}

/** A wait, in hours up to three days: 25 min · 41 h · 4.5 d. A 24/5 stock token's market closes for ~53 h each weekend. */
export function until(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 72 * 3600) return `${Math.round(s / 3600)} h`;
  return age(s);
}

/** 1.23K · 4.56M · 7.89B. Port of the war copy's compact(). */
export function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}K`;
  if (n >= 1) return n.toFixed(2);
  return n.toPrecision(3);
}
