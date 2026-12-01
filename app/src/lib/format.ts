// Display formatting. Amounts are HYPE, Elysium's native coin (wei, 18 decimals); prices keep six digits of precision
// with a subscript zero count for tiny prices.
import { nowSec } from "./clock";

/** The unit every pot, fee and payout is shown in. */
export const UNIT = "HYPE";

const SUB = "₀₁₂₃₄₅₆₇₈₉";

/** Prices to 6 digits of precision: 6 decimals from 1 up, 6 significant below, subscript zero-count when tiny. */
export function price(x: number): string {
  if (!Number.isFinite(x)) return "—";
  if (x === 0) return "0";
  if (x >= 1000) return x.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (x >= 1) return x.toFixed(x >= 100 ? 2 : 4);
  const [mant = "0", exp = "0"] = x.toExponential(4).split("e");
  const zeros = -Number(exp) - 1;
  const digits = mant.replace(".", "").replace("-", "");
  if (zeros < 4) return x.toFixed(zeros + 5);
  return `0.0${[...String(zeros)].map((d) => SUB[Number(d)]).join("")}${digits}`;
}

/** A base-unit amount with `decimals`, at most `dp` decimals, thousands separated. */
export function amount(raw: bigint, decimals = 18, dp = 4): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").slice(0, dp).replace(/0+$/, "");
  return `${neg ? "−" : ""}${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
}

/** Wei → HYPE as a number, for display maths only. */
export const hypeNum = (wei: bigint | string | null | undefined): number => (wei === null || wei === undefined ? 0 : Number(BigInt(wei)) / 1e18);

/** "0.4213 HYPE", "12.4 HYPE", "0.0₅42 HYPE" */
export function hype(x: number | null | undefined, dp?: number): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  const s = x < 0 ? "−" : "";
  if (a === 0) return `0 ${UNIT}`;
  const d = dp ?? (a >= 100 ? 1 : a >= 1 ? 3 : a >= 0.001 ? 4 : 6);
  if (a < 0.000_001) return `${s}${price(a)} ${UNIT}`;
  return `${s}${a.toLocaleString("en-US", { minimumFractionDigits: Math.min(d, 2), maximumFractionDigits: d })} ${UNIT}`;
}
/** Wei → "0.4213 HYPE". */
export const hypeWei = (wei: bigint | string | null | undefined, dp?: number) => hype(wei === null || wei === undefined ? null : hypeNum(wei), dp);

/** Share counts: 1,234.5 · 4.2M. */
export function shares(raw: bigint | string): string {
  const n = Number(BigInt(raw)) / 1e18;
  if (n >= 1e6) return n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 2 });
  return n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 0 : 2 });
}

export function compact(n: number): string {
  return n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 2 });
}

/** A decimal string → base units, or null when it is not a plain number with at most `decimals` decimals. */
export function parseAmount(s: string, decimals = 18): bigint | null {
  const t = s.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [w = "", f = ""] = t.split(".");
  if (f.length > decimals) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

export const pct = (x: number, dp = 1) => `${(x * 100).toFixed(dp)}%`;
// past 10,000× the number is "the other pot is empty", not a payout anyone will see; say that instead of printing billions
export const lev = (x: number) =>
  Number.isNaN(x) ? "—" : !Number.isFinite(x) || x >= 10_000 ? ">10,000×" : `${x >= 1000 ? Math.round(x).toLocaleString() : x.toFixed(x < 10 ? 1 : 0)}×`;
/** 0x1234…abcd */
export const short = (k: string) => (k.length > 12 ? `${k.slice(0, 6)}…${k.slice(-4)}` : k);
export function ago(ts: number, now = nowSec()) {
  const s = Math.max(0, Math.round(now - ts));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Money amounts: $1,234.56 · $12.34; tiny amounts fall back to price precision. */
export function usd(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  const s = x < 0 ? "−" : "";
  if (a >= 1) return `${s}$${a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (a === 0) return "$0";
  return `${s}$${price(a)}`;
}
/** Prices (oracle, NAV): always 6 digits of precision. */
export function usdPrice(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  return `$${price(x)}`;
}
/** Big money, short: $1.23K · $4.5M · $812. */
export function usdShort(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  const s = x < 0 ? "−" : "";
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${s}$${(a / 1e3).toFixed(1)}K`;
  if (a >= 1) return `${s}$${a.toFixed(a >= 100 ? 0 : 2)}`;
  return a === 0 ? "$0" : `${s}$${a.toFixed(2)}`;
}

/** "3m", "5h", "2d" since a unix time. */
export function age(born: number | null | undefined, now = nowSec()): string {
  if (born === null || born === undefined) return "—";
  const s = Math.max(0, now - born);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

/** "45s", "12m", "3.4h" */
export function held(s: number): string {
  if (s < 60) return `${Math.max(1, Math.round(s))}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
}

/** A quote as people write it: "cbBTC" for the API's CBBTC, anything else as given (HYPE, USD, USDG). */
export const quoteLabel = (q: string) => (q.toUpperCase() === "CBBTC" ? "cbBTC" : q);

/**
 * A price in its market's quote: "$207.31" for a stock token, a USD feed or a USDG market (USDG is a dollar),
 * "0.0₅4213 HYPE" for a HYPE-priced coin, "0.0₇2104 BTC" for a cbBTC market (cbBTC is a bitcoin), and the token's symbol
 * for any other quote.
 */
export function quotePrice(x: number, q: string): string {
  const u = q.toUpperCase();
  if (u === "USD" || u === "USDG") return usdPrice(x);
  if (u === "CBBTC") return `${price(x)} BTC`;
  return `${price(x)} ${u === UNIT ? UNIT : q}`;
}
