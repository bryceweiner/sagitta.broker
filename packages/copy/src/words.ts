// The other lines' words, which nothing this line ships may carry (docs/decisions.md, "Guard words"): WETH and Ether,
// SOL and ETH as amounts (the other lines' units), lamports, Robinhood except as Robinhood Chain (its stock tokens stay
// out), Raydium and Meteora (pools no market here reads), Blockscout (Robinhood Chain's explorer), validators, and the
// words the first port removed. Memecoins (docs/decisions.md, "Elysium memecoins", MVP 2026-12-01) let through the
// origins and launchpads a memecoin names: Solana, Robinhood Chain (and the API's origin key, robinhood), Elysium,
// Pump.fun, PumpSwap (its pools' venue), Pons and Montra; and SOL and ETH as a memecoin's quote (BONK / SOL, a price in
// ETH), never as an amount ("0.5 SOL", "2 ETH", or a template's " ETH" right after its amount) and never ETH as a pair's
// base (ETH / USD); and the front page's "from Solana, Robinhood, and Elysium chains" (owner, 2026-11-30). One list,
// read by every guard:
// - this package's voice test, over every string the copy exports (OTHER_WORDS);
// - the app's build check (app/scripts/check-build.ts), over the shell's and every static page's preview, and the app's
//   own words test over every string its shipped sources and its mock board carry (app/scripts/words.test.ts);
// - the share cards' test (services/og/test/words.test.ts) and the box's test of every string its API serves on
//   Elysium and its OpenAPI document (services/box/test/words.test.ts), with MARKET_TEXT_WORDS.
// Pure data, platform-free.

/**
 * Every other line's word, for prose: what the copy says. "Robinhood" passes only as Robinhood Chain, or as the origin key
 * on its own (a slug's `-robinhood-`, a quoted "robinhood"), or in the front page's "Robinhood, and Elysium chains".
 */
export const OTHER_WORDS =
  /\bWETH\b|\bEther\b|\d\s*(?:SOL|ETH)\b(?!\s*\/)|^\s+(?:SOL|ETH)\b(?!\s*\/)|\bETH\s*\/|lamports?\b|Robinhood(?![\s-]*Chain\b|["'`-]|$|, and Elysium chains)|Raydium|Meteora|Blockscout|validators|r-fstacc|degens/i;

/**
 * The same list for text that names markets: SOL / USD is a market here and a memecoin's pair ends in its quote (BONK /
 * SOL, PONS / ETH), so a card, a row or an example may name them; an amount in SOL or ETH never passes.
 */
export const MARKET_TEXT_WORDS = OTHER_WORDS;

/** The other line's words `text` carries, by `list` (OTHER_WORDS by default), in order. */
export function otherWords(text: string, list: RegExp = OTHER_WORDS): string[] {
  const all = new RegExp(list.source, list.flags.includes("g") ? list.flags : `${list.flags}g`);
  return [...text.matchAll(all)].map((m) => m[0]);
}
