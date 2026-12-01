// Untrusted strings (ERC-20 symbols and names come from anyone's contract) made safe to draw and to put in meta
// tags: no control or bidi characters, no zero-width tricks, collapsed whitespace, a hard length cap.
// Platform-free: plain ES2022.

// Every range is written as an escape, so nothing invisible sits in the source itself:
// - C0 and C1 controls; soft hyphen U+00AD; combining grapheme joiner U+034F; Arabic letter mark U+061C;
// - Hangul fillers U+115F, U+1160, U+3164, U+FFA0; Khmer inherent vowels U+17B4, U+17B5;
// - Mongolian selectors and vowel separator U+180B–U+180F; variation selectors U+FE00–U+FE0F;
// - zero-width and bidi controls U+200B–U+200F, U+202A–U+202E, U+2060–U+206F; BOM U+FEFF;
// - interlinear annotation and other specials U+FFF0–U+FFFB;
// - tag characters and variation selectors 17–256, U+E0000–U+E01EF (surrogates: no `u` flag).
const INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\uddef]/g;

/** NFC, invisible characters removed, whitespace collapsed, at most `max` code points (an ellipsis marks a cut). */
export function plain(s: string, max: number): string {
  // Whitespace (newlines, tabs) becomes a space first, so removing the invisibles cannot glue two words together.
  // The BOM goes before that: JS counts it as whitespace, but it is zero-width.
  const flat = s
    .normalize("NFC")
    .replace(/\ufeff/g, "")
    .replace(/\s+/g, " ")
    .replace(INVISIBLE, "")
    .replace(/ {2,}/g, " ")
    .trim();
  const cps = [...flat];
  if (cps.length <= max) return flat;
  return `${cps.slice(0, Math.max(1, max - 1)).join("").trimEnd()}…`;
}

/** A stock token's symbol reads plain, as a brokerage shows a ticker (TSLAx); a coin's or a feed's as a cashtag ($KOI). */
export const tickerText = (m: { readonly category?: string | null; readonly kind?: string }, sym: string) => (m.kind === "stock" || m.category === "stock" ? sym : `$${sym}`);

/**
 * How a card and its preview name a market: a stock token by its own symbol (TSLAx), a memecoin by its cashtag ($KOI),
 * and a Chainlink feed by its pair (SOL/USD), since that is what the feed prices.
 */
export function marketLabel(m: { readonly category?: string | null; readonly kind: string; readonly quote: string }, sym: string): string {
  if (m.kind === "stock" || m.category === "stock") return sym;
  if (m.kind === "feed") return `${sym}/${m.quote}`;
  return `$${sym}`;
}

/** As `plain`, also dropping every code point the card's fonts cannot draw, so no tofu box ever lands on a card. */
export function drawable(s: string, has: (codePoint: number) => boolean, max: number): string {
  const kept = [...plain(s, Number.MAX_SAFE_INTEGER)].filter((c) => c === " " || has(c.codePointAt(0)!)).join("");
  return plain(kept, max);
}
