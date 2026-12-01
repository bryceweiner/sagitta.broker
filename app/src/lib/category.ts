// The site's asset categories are @sagitta/sdk's: stocks, crypto and memecoins as filter chips, with stablecoins and
// other feeds under All, in that order everywhere (owner: tokenized stocks lead). The category follows from the list a
// market's relayed feed is on (the SDK's entryCategory): a stock token's feed (xStocks, Ondo or Backpack) is a stock, a
// relayed Chainlink feed crypto, a stablecoin or other by its own class, and a pool market a memecoin.
import { CATEGORY_LABEL, categoryRank, FILTER_CATEGORIES, isFilterCategory, RENAMED_CATEGORY, type FilterCategory } from "@sagitta/sdk";
import type { Category } from "../data/types";

export type Cat = FilterCategory;
export const CATS: Cat[] = [...FILTER_CATEGORIES];
export const CAT_LABEL: Record<Category, string> = { ...CATEGORY_LABEL };
/** "No stock markets live", "No memecoin markets in this portfolio". */
export const CAT_PLURAL: Record<Cat, string> = { stock: "stock markets", crypto: "crypto markets", memecoin: "memecoin markets" };
/** A `?cat=` value, an old link's name (meme, major, stonk) read as its new one. */
export const parseCat = (s: string | null | undefined): Cat | null => (isFilterCategory(s) ? s : s && Object.hasOwn(RENAMED_CATEGORY, s) ? RENAMED_CATEGORY[s]! : null);
export const inCat = (c: Category, cat: Cat) => c === cat;
/** Board order: stocks, crypto, memecoins, stablecoins, other. */
export const catRank = (c: Category) => categoryRank(c);
export const isStock = (v: { category: Category }) => v.category === "stock";
