// Display strings for amounts, prices, percents and times. Pure and platform-free: no Intl, no locale, no clock.
// Every number is formatted by hand in en-US style, so the output is identical in Bun, browsers and Hermes.
//
// Conventions:
// - Missing or unusable input prints "—".
// - Negative numbers use U+2212 (−), never a hyphen. A value that displays as zero carries no sign.
// - Base-unit amounts (wei, share units) are bigint and are truncated toward zero, so a displayed amount never
//   exceeds what is held or enforced. Floats (USD, ratios) are rounded.

const MINUS = "−";
const NONE = "—";

/** Inserts commas between groups of three digits. `int` is a string of digits. A loop, so it stays linear. */
function group(int: string): string {
  let out = "";
  for (let i = 0; i < int.length; i++) out += (i > 0 && (int.length - i) % 3 === 0 ? "," : "") + int[i];
  return out;
}

/** True when a formatted magnitude ("0.00", "0") shows no non-zero digit. */
function showsZero(s: string): boolean {
  return !/[1-9]/.test(s);
}

/** Drops trailing zeros of a fraction, and the point if nothing is left after it. */
function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** `toFixed` for a finite, non-negative number of any size (`toFixed` switches to exponent form at 1e21). */
function fixed(a: number, digits: number): string {
  if (a < 1e21) return a.toFixed(digits);
  const int = BigInt(a).toString(); // every double at or above 2^53 is an integer
  return digits > 0 ? `${int}.${"0".repeat(digits)}` : int;
}

/** `digits` decimals, integer part grouped. */
function grouped(a: number, digits: number): string {
  const [int = "0", frac] = fixed(a, digits).split(".");
  return group(int) + (frac ? `.${frac}` : "");
}

/** A positive finite number to `n` significant digits in plain decimal notation, never exponent form. */
function sig(a: number, n: number): string {
  const [m = "0", e = "0"] = a.toExponential(n - 1).split("e");
  const digits = m.replace(".", "");
  const exp = Number(e);
  if (exp < 0) return `0.${"0".repeat(-exp - 1)}${digits}`;
  if (exp + 1 >= digits.length) return digits + "0".repeat(exp + 1 - digits.length);
  return `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

function bigintOf(x: bigint | string | null | undefined): bigint | null {
  if (typeof x === "bigint") return x;
  if (typeof x !== "string" || x.trim() === "") return null;
  try {
    return BigInt(x);
  } catch {
    return null;
  }
}

function decimalsOf(decimals: number): number {
  if (!Number.isInteger(decimals) || decimals < 0) throw new RangeError(`decimals has to be an integer ≥ 0: ${decimals}`);
  return decimals;
}

// ---------------------------------------------------------------------------------------------------------------
// Base-unit amounts
// ---------------------------------------------------------------------------------------------------------------

/**
 * Exact decimal string of `value` base units: "1.5", "-0.000001", "0". The same output as viem's `formatUnits`:
 * plain ASCII, no grouping, no trailing zeros. For machine use (inputs, "Max" buttons, JSON); `parseAmount` reads it
 * back exactly.
 */
export function formatUnits(value: bigint, decimals: number): string {
  const d = decimalsOf(decimals);
  const neg = value < 0n;
  const digits = (neg ? -value : value).toString().padStart(d + 1, "0");
  const int = digits.slice(0, digits.length - d);
  const frac = digits.slice(digits.length - d).replace(/0+$/, "");
  return `${neg ? "-" : ""}${int}${frac ? `.${frac}` : ""}`;
}

/**
 * Parses what a person typed into base units. Returns null for anything that is not a plain positive decimal with
 * at most `decimals` fraction digits. Commas are accepted only as correct thousands grouping ("1,234.5"); a decimal
 * comma ("0,5") is refused rather than read as 5. Never rounds: extra fraction digits are refused, not dropped.
 */
export function parseAmount(input: string, decimals: number): bigint | null {
  const d = decimalsOf(decimals);
  let s = input.trim();
  if (s.includes(",")) {
    if (!/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(s)) return null;
    s = s.replace(/,/g, "");
  }
  if (!/^\d*(?:\.\d*)?$/.test(s) || s === "" || s === ".") return null; // `\d*\.?\d*` backtracks quadratically
  const [int = "", frac = ""] = s.split(".");
  if (frac.length > d) return null;
  const v = BigInt(int || "0") * 10n ** BigInt(d) + BigInt(frac.padEnd(d, "0") || "0");
  return v > 0n ? v : null;
}

/** `parseAmount` for ETH: wei from "0.05". */
export function parseEth(input: string): bigint | null {
  return parseAmount(input, 18);
}

/**
 * Base units for display, truncated to `maxFrac` decimals with thousands separators: "412,750,000", "1.5", "−1.5".
 * Accepts a bigint or a decimal (or 0x) string; anything else prints "—".
 */
export function units(amount: bigint | string | null | undefined, decimals = 18, maxFrac = 4): string {
  const v = bigintOf(amount);
  if (v === null) return NONE;
  const neg = v < 0n;
  const [int = "0", frac = ""] = formatUnits(neg ? -v : v, decimals).split(".");
  const f = frac.slice(0, maxFrac).replace(/0+$/, "");
  const out = group(int) + (f ? `.${f}` : "");
  return (neg && !showsZero(out) ? MINUS : "") + out;
}

/** Base units as a float, for USD maths and ratios only: never for an amount sent on chain. */
export function unitsFloat(amount: bigint, decimals = 18): number {
  return Number(formatUnits(amount, decimals));
}

/**
 * ETH from wei: up to `digits` decimals (truncated), at least two, grouped: "1.2345", "12,345.67", "0.50", "0.00".
 * An amount too small for `digits` shows two significant digits instead of a misleading zero: 4e11 wei is
 * "0.0000004".
 */
export function eth(wei: bigint | string | null | undefined, digits = 4): string {
  const v = bigintOf(wei);
  if (v === null) return NONE;
  const neg = v < 0n;
  const a = neg ? -v : v;
  const [int = "0", frac = ""] = formatUnits(a, 18).split(".");
  let f = frac.slice(0, digits);
  if (a > 0n && int === "0" && showsZero(f)) {
    const lead = frac.length - frac.replace(/^0+/, "").length;
    f = frac.slice(0, lead + 2);
  }
  f = f.replace(/0+$/, "").padEnd(Math.min(2, digits), "0");
  return (neg ? MINUS : "") + group(int) + (f ? `.${f}` : "");
}

/** Signed ETH from wei: "+0.042", "−0.01", "0.00". */
export function ethDelta(wei: bigint | string | null | undefined, digits = 4): string {
  const v = bigintOf(wei);
  if (v === null) return NONE;
  return (v > 0n ? "+" : "") + eth(v, digits);
}

// ---------------------------------------------------------------------------------------------------------------
// Floats: money, prices, compact numbers
// ---------------------------------------------------------------------------------------------------------------

/** Money: "$1,234.50", "$0.50", "−$3.00". Below a cent, four significant digits: "$0.00004125". */
export function usd(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  const a = Math.abs(x);
  if (a !== 0 && a < 0.01) return `${x < 0 ? MINUS : ""}$${trimZeros(sig(a, 4))}`;
  const s = grouped(a, 2);
  return `${x < 0 && !showsZero(s) ? MINUS : ""}$${s}`;
}

/** Signed money: "+$1.23", "−$1.23", and "$0.00" for anything that shows as zero. */
export function signedUsd(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  const s = usd(Math.abs(x));
  return showsZero(s) ? s : `${x < 0 ? MINUS : "+"}${s}`;
}

const COMPACT: readonly [number, string][] = [
  [1e12, "T"],
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
];

function compactAbs(a: number): string {
  let i = COMPACT.findIndex(([v]) => a >= v);
  if (i === -1) {
    const s = trimZeros(fixed(a, 2));
    if (Number(s) < 1000) return s;
    i = COMPACT.length - 1; // 999.996 rounds up to 1K
  }
  let [v, unit] = COMPACT[i]!;
  let s = trimZeros(fixed(a / v, 2));
  if (Number(s) >= 1000 && i > 0) {
    [v, unit] = COMPACT[i - 1]!;
    s = trimZeros(fixed(a / v, 2));
  }
  return s + unit;
}

/** Compact number, at most two decimals: "41.25K", "1.35M", "2B", "999". */
export function compact(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  const s = compactAbs(Math.abs(x));
  return (x < 0 && !showsZero(s) ? MINUS : "") + s;
}

/** Compact money: "$41.25K", "$1.35M", "−$2B". */
export function usdCompact(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  const s = compactAbs(Math.abs(x));
  return `${x < 0 && !showsZero(s) ? MINUS : ""}$${s}`;
}

/** A grouped number with `digits` decimals (rounded): "1,234", "35", "1,234.5". */
export function num(x: number | null | undefined, digits = 0): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  const s = grouped(Math.abs(x), digits);
  return (x < 0 && !showsZero(s) ? MINUS : "") + s;
}

const SUB = "₀₁₂₃₄₅₆₇₈₉";

/**
 * A price to six significant digits, so every tick shows: "1,234.57", "412.530", "0.00123456". Four or more zeros
 * after the point fold into a subscript count: 1.23456e-7 is "0.0₆123456". From a million up, the grouped integer.
 */
export function price(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  if (x === 0) return "0";
  const a = Math.abs(x);
  const s = x < 0 ? MINUS : "";
  if (a >= 1e6) return s + grouped(a, 0);
  const f = sig(a, 6);
  const tiny = /^0\.(0{4,})(\d+)$/.exec(f);
  if (tiny) return `${s}0.0${[...String(tiny[1]!.length)].map((d) => SUB[Number(d)]).join("")}${tiny[2]}`;
  const [int = "0", frac] = f.split(".");
  return s + group(int) + (frac ? `.${frac}` : "");
}

/** A USD price: "$412.530", "$0.0₅412497". */
export function usdPrice(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  return `${x < 0 ? MINUS : ""}$${price(Math.abs(x))}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Ratios
// ---------------------------------------------------------------------------------------------------------------

function percent(x: number, digits: number, plus: string): string {
  const s = grouped(Math.abs(x) * 100, digits);
  const sign = showsZero(s) ? "" : x < 0 ? MINUS : plus;
  return `${sign}${s}%`;
}

/** A fraction as a percent: 0.123 is "12.3%", −0.05 is "−5.0%". */
export function pct(x: number | null | undefined, digits = 1): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  return percent(x, digits, "");
}

/** A signed percent: "+27.90%", "−3.44%", and "0.00%" for anything that rounds to zero. */
export function signedPct(x: number | null | undefined, digits = 2): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  return percent(x, digits, "+");
}

/** A price move with its arrow, so direction never rests on colour alone: "▲ 1.00%", "▼ 0.50%", "0.00%". */
export function movePct(x: number | null | undefined, digits = 2): string {
  if (x == null || !Number.isFinite(x)) return NONE;
  const s = grouped(Math.abs(x) * 100, digits);
  return showsZero(s) ? `${s}%` : `${x < 0 ? "▼" : "▲"} ${s}%`;
}

/**
 * An annualised return: "+12.3%", "−4.1%", "+0.42%", and "0.00%" for anything that shows as zero. Annualised numbers
 * explode on young positions, so they are capped, not hidden: ">9,999%" and "<−9,999%".
 */
export function annual(x: number | null | undefined): string {
  if (x == null || Number.isNaN(x)) return NONE;
  if (x > 99.99) return ">9,999%";
  if (x < -99.99) return `<${MINUS}9,999%`; // a simple annualisation can run far past −100%; the compounded one bottoms out at −100%
  const p = Math.abs(x * 100);
  const s = grouped(p, p >= 100 ? 0 : p >= 10 ? 1 : 2);
  return `${showsZero(s) ? "" : x < 0 ? MINUS : "+"}${s}%`;
}

/**
 * Leverage: "100×", "2.5×", "1,234×". Past 10,000× the number means "the other pot is empty", not a payout anyone
 * will see, so it says ">10,000×" instead of printing billions.
 */
export function lev(x: number | null | undefined): string {
  if (x == null || Number.isNaN(x)) return NONE;
  if (!Number.isFinite(x) || x >= 10_000) return ">10,000×";
  if (x >= 1000) return `${group(String(Math.round(x)))}×`;
  return `${x.toFixed(x < 10 ? 1 : 0)}×`;
}

// ---------------------------------------------------------------------------------------------------------------
// Addresses and time
// ---------------------------------------------------------------------------------------------------------------

/** "0x2fC7f9E2911f20b2C4660d2AEf808aa91bDdb3D3" is "0x2fC7…b3D3". */
export function short(a: string | null | undefined, head = 4, tail = 4): string {
  if (!a) return NONE;
  const h = a.startsWith("0x") ? head + 2 : head;
  return a.length <= h + tail + 1 ? a : `${a.slice(0, h)}…${a.slice(-tail)}`;
}

/** Seconds elapsed as an age: "12s ago", "5m ago", "3h ago", "2d ago". */
export function ago(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return NONE;
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** A holding period given in days: "5 min", "3 h", "2.5 d", "14 d", "2.1 mo". */
export function age(days: number | null | undefined): string {
  if (days == null || !Number.isFinite(days)) return NONE;
  if (days < 1 / 24) return `${Math.max(1, Math.round(days * 1440))} min`;
  if (days < 1) return `${Math.round(days * 24)} h`;
  if (days < 60) return `${days.toFixed(days < 10 ? 1 : 0)} d`;
  return `${(days / 30.44).toFixed(1)} mo`;
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** Seconds as a duration: "6d 23h 59m", "2h 05m 10s", "5m 10s", "45s". */
export function duration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return NONE;
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (d > 0) return `${d}d ${p2(h)}h ${p2(m)}m`;
  if (h > 0) return `${h}h ${p2(m)}m ${p2(r)}s`;
  if (m > 0) return `${m}m ${p2(r)}s`;
  return `${r}s`;
}

/** A race clock's cells for `seconds` left: hours unbounded, minutes and seconds padded; `text` is "53:00:09". */
export interface Countdown {
  h: string;
  m: string;
  s: string;
  text: string;
  /** Whole seconds left, never negative. */
  left: number;
}

/** Splits the time left into clock cells. Anything at or past zero (or not finite) reads 00:00:00. */
export function countdown(seconds: number | null | undefined): Countdown {
  const left = seconds != null && Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = p2(Math.floor(left / 3600));
  const m = p2(Math.floor((left % 3600) / 60));
  const s = p2(left % 60);
  return { h, m, s, text: `${h}:${m}:${s}`, left };
}

/** Unix seconds as "2026-09-28 00:00 UTC" (or "2026-09-28"). */
export function utc(ts: number | null | undefined, withTime = true): string {
  if (ts == null || !Number.isFinite(ts) || ts <= 0 || ts > 8.64e12) return NONE;
  const iso = new Date(ts * 1000).toISOString();
  return withTime ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso.slice(0, 10);
}

/** The next Monday 00:00 UTC strictly after `nowS` (unix seconds). */
export function nextMondayUtc(nowS: number): number {
  const d = new Date(nowS * 1000);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
  const daysAhead = (8 - d.getUTCDay()) % 7 || 7;
  return midnight + daysAhead * 86400;
}
