// What scripts/record-tokens.ts records and test/tokens.test.ts replays: mainnet's catalog with its listed tokens cut to
// three stocks and the two majors (one GeckoTerminal tokens/multi call), and the searches.
import { mainnetCatalog, type Catalog } from "../src/sagitta/tokens";

export const FIXTURE_LISTED = ["TSLA", "NVDA", "AAPL", "WETH", "cbBTC"];
/** The first one is also recorded from DexScreener, for the fallback test. */
export const FIXTURE_SEARCHES = ["cash", "pons", "tsla"] as const;

/** When the fixture was recorded (2026-11): every stock still on its 24/5 feed. */
export const FIXTURE_TIME = 1_794_000_000;

export function fixtureCatalog(): Catalog {
  const c = mainnetCatalog(null, FIXTURE_TIME);
  return { ...c, listed: c.listed.filter((t) => FIXTURE_LISTED.includes(t.symbol)) };
}
