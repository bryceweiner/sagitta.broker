// /api/og and /api/page keep their query parameters (Solana keys become addresses, and a market may also be named by
// its /m/:key slug). The box's RPC is internal, and there are no vanity salts and no vault or war cards or pages
// (owner, 2026-11-09).
import { z } from "zod";
import { Address, MarketKey } from "./primitives";

// ───────────── /api/og, /api/page ─────────────

export const OgQuery = z.object({
  m: MarketKey.optional().meta({ description: "A market, by address or /m/:key slug: its card" }),
  side: z.enum(["0", "1"]).optional().meta({ description: "With m and owner: a position card (0 = UP, 1 = DOWN)" }),
  owner: Address.optional().meta({ description: "A wallet: its portfolio card (or, with m and side, its position card)" }),
  meta: z.string().optional().meta({ description: "Any value: the /meta card" }),
});

export const PageQuery = z.object({
  path: z
    .string()
    .max(512)
    .regex(/^\/(?!\/)/)
    .optional()
    .meta({ description: "A path on the site, such as /m/tslax or /p/0x…: the meta of that page. Takes precedence over the rest" }),
  key: MarketKey.optional().meta({ description: "/m/:key: a market, by address or slug" }),
  wallet: Address.optional().meta({ description: "/p/:wallet: a portfolio" }),
  ref: Address.optional().meta({ description: "A referrer, kept in the canonical URL" }),
});

/** One page's link preview: what the site writes into its head as the title, description, canonical URL and Open Graph and X tags. */
export const PageMetaResponse = z
  .object({
    title: z.string(),
    description: z.string(),
    url: z.string().meta({ description: "The page's canonical URL" }),
    image: z.string().meta({ description: "Its card: an absolute https URL of a 1200 × 630 PNG on the API host" }),
    imageAlt: z.string(),
    siteName: z.string(),
    xHandle: z.string().nullable(),
    cacheControl: z.string().meta({ description: "The Cache-Control the page's HTML should carry" }),
  })
  .meta({ description: "A page's link-preview meta" });
export type PageMetaResponse = z.output<typeof PageMetaResponse>;

// ───────────── /api (the spec) ─────────────

export const SpecQuery = z.object({
  spec: z.literal("1").optional().meta({
    description: "1: the OpenAPI document as JSON (the same document as Accept: application/json). Any other query on /api is redirected (301) to /api or /api?spec=1",
  }),
});

