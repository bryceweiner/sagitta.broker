// Each docs page's own share card, so a docs link unfurls as that page: its section and title on the brand background
// (services/og's doc card). scripts/doc-cards.ts draws one per built page at /og/<page>.png; the route middleware
// (src/route-data.ts) points the page's og:image and twitter:image at it, as absolute URLs on the docs host;
// scripts/check-cards.ts checks every built page's tags and card.
import { SITE_URL } from "./site";

/** Where a page's card is served: /og/trading/fees.png, /og/index.png for the home page, /og/404.png. */
export function cardPath(id: string): string {
  const slug = id.replace(/^\/+|\/+$/g, "");
  return `/og/${slug === "" || slug === "index" ? "index" : slug}.png`;
}

/** The page a built file is (`trading/fees/index.html` → "trading/fees", `index.html` → "index", `404.html` → "404"). */
export function pageId(file: string): string {
  const path = file.replace(/\\/g, "/");
  if (path === "index.html") return "index";
  if (path.endsWith("/index.html")) return path.slice(0, -"/index.html".length);
  return path.replace(/\.html$/, "");
}

/** The card's alt text. */
export const cardAlt = (title: string) => `${title} · Sagitta Docs`;

export type HeadTag = { tag: "meta"; attrs: Record<string, string> };

/** The page's card tags: og:image (with its size and alt text), and the same picture for X. */
export function cardHead(id: string, title: string): HeadTag[] {
  const image = `${SITE_URL}${cardPath(id)}`;
  const alt = cardAlt(title);
  return [
    { tag: "meta", attrs: { property: "og:image", content: image } },
    { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
    { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
    { tag: "meta", attrs: { property: "og:image:alt", content: alt } },
    { tag: "meta", attrs: { name: "twitter:image", content: image } },
    { tag: "meta", attrs: { name: "twitter:image:alt", content: alt } },
  ];
}
