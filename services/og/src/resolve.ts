// Which market a link preview or a card is for. /m/:key, the rewrite form /api/page?key= and /api/og?m= all carry a
// market key: an address, or a slug (`sol-usd`, `sol-usd-1a2b3c4d5e6f`, `tslax`, `koi-1a2b3c4d5e6f`). Several markets can
// sit on one coin, one stock token or one feed, so a key is resolved over the whole board by the sdk's /m/:key rules (packages/sdk
// README, "The /m/:key slugs"): siblings resolve to their lead, and look-alikes are never guessed between.
// Platform-free: plain ES2022 (tsconfig.platform-free.json), like meta.ts and query.ts.
import { cleanSymbol, resolveMarketKey, type MarketIdentity } from "@sagitta/sdk";

/**
 * The market a /m/:key, /api/page?key= or /api/og?m= names on `board`, or null. A key that leaves a choice (one
 * symbol on several coins, a ground tag collision) or names nothing gives null, and the page previews as the site:
 * a preview never guesses. `pins` maps a name to a market address, as in `resolveMarketKey` (the house market, so a
 * bare `/m/sagitta` unfurls); `reserved` says which names no coin answers (`reservedName`), as the site passes it.
 */
export function previewMarket<T extends MarketIdentity>(key: string, board: readonly T[], pins: Readonly<Record<string, string>> = {}, reserved?: (name: string) => boolean): T | null {
  const m = resolveMarketKey(key, board, pins, reserved);
  return m.type === "found" ? m.market : null;
}

const lower = (s: string | undefined) => (s ?? "").toLowerCase();
/**
 * What siblings share: a coin market's coin, a stock market's token (its relayed feed), or a feed market's pair, which is
 * also how their slugs group. A market without its asset stands alone.
 */
const groupOf = (m: MarketIdentity) =>
  m.kind === "feed" ? `feed:${cleanSymbol(m.symbol).toLowerCase()}-${cleanSymbol(m.quote ?? "USD").toLowerCase()}` : m.asset ? `${m.kind}:${lower(m.asset)}` : `market:${lower(m.address)}`;

/** How many other markets on `board` sit on `m`'s coin, stock token or feed, each with its own pots: `MarketCardData.siblings`. */
export function siblingCount(m: MarketIdentity, board: readonly MarketIdentity[]): number {
  const g = groupOf(m);
  return board.filter((o) => lower(o.address) !== lower(m.address) && o.kind === m.kind && groupOf(o) === g).length;
}
