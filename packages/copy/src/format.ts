// Only what the toasts and pills print. Addresses shorten EVM-style (0x1234…abcd) instead of base58's 4…4.
const SUB = "₀₁₂₃₄₅₆₇₈₉";

/** Prices to 6 digits of precision: 6 decimals from 1 up, 6 significant below, a subscript zero-count when tiny. */
export function price(x: number): string {
  if (!Number.isFinite(x)) return "—";
  if (x === 0) return "0";
  if (x >= 1000) return x.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (x >= 1) return x.toFixed(6);
  const [mant = "", exp = "0"] = x.toExponential(5).split("e");
  const zeros = -Number(exp) - 1;
  const digits = mant.replace(".", "");
  if (zeros < 4) return x.toFixed(zeros + 6);
  return `0.0${[...String(zeros)].map((d) => SUB[Number(d)]).join("")}${digits}`;
}

/** Money amounts: $1,234.56 · $12.34; tiny amounts fall back to price precision. */
export function usd(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  if (x >= 1) return `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (x === 0) return "$0";
  return `$${price(x)}`;
}

/** HYPE amounts in copy: four decimals, trailing zeros kept so a column lines up. */
export const hype = (x: number) => `${x.toFixed(4)} HYPE`;

/** Leverage: past 10,000× the number means "the other pot is empty", so say that instead of printing billions. */
export const lev = (x: number | null) =>
  x === null || Number.isNaN(x) ? "—" : !Number.isFinite(x) || x >= 10_000 ? ">10,000×" : `${x >= 1000 ? Math.round(x).toLocaleString("en-US") : x.toFixed(x < 10 ? 1 : 0)}×`;

/** 0x1234…abcd */
export const short = (address: string) => (address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address);

const pad = (n: number) => String(n).padStart(2, "0");
/** A countdown: 01:02:03. */
export const clock = (secs: number) => {
  const s = Math.max(0, Math.floor(secs));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
};

/** How long a position was held: 42s · 7m · 3.5h. */
export const heldStr = (s: number) => (s < 60 ? `${Math.max(1, Math.round(s))}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
