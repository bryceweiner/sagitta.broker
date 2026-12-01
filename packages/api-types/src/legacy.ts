// The category rename's compatibility window (owner, 2026-11-07): the categories became stock · crypto · memecoin ·
// stable · other, and the old names (meme, major, stonk) are still read on input, so an older box response, a
// cached one or a `?cat=meme` link keeps working. They are read as the new names and never sent: what parses is always
// a new name. Every field and query that carries a category uses these; `Category` and `Cat` (primitives.ts) stay the
// documented names. This module is not one openapi.ts names components from, so the codecs inline: a response documents
// a `$ref` to Category or Cat, a query the names it accepts.
import { z } from "zod";
import { Cat, Category } from "./primitives";

/** The old category names and what each reads as now. */
export const LEGACY_CATEGORY = { meme: "memecoin", major: "crypto", stonk: "stock" } as const;
type Legacy = keyof typeof LEGACY_CATEGORY;
const LEGACY = Object.keys(LEGACY_CATEGORY) as Legacy[];
const renamed = <T extends string>(v: T | Legacy) => ((LEGACY_CATEGORY as Record<string, string>)[v] ?? v) as T;

/** A category on input: a new name, or an old one read as its new name. Parses to Category; sends only new names. */
export const CategoryIn = z.codec(
  z.enum([...Category.options, ...LEGACY]).meta({ description: "Asset category: stock, crypto, memecoin, stable or other (the names used before the 2026-11-07 rename are still read, as their new names)" }),
  Category,
  { decode: (v) => renamed<z.output<typeof Category>>(v), encode: (v) => v },
);

/** A category filter on input, the same way. */
export const CatIn = z.codec(
  z.enum([...Cat.options, ...LEGACY]).meta({ description: "Category filter: stock, crypto or memecoin (the names used before the 2026-11-07 rename are still read, as their new names)" }),
  Cat,
  { decode: (v) => renamed<z.output<typeof Cat>>(v), encode: (v) => v },
);
