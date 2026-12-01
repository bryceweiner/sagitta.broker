// @sagitta/og: Open Graph cards (PNG) and link-preview heads for sagitta.broker. See README.md.
//
// The box imports this; it never reads the chain. Hand it plain data objects (types.ts) and it hands back PNGs
// and <head> markup. The link-preview half (meta, query, resolve, format, text) is platform-free and also importable
// on its own as "@sagitta/og/meta", "@sagitta/og/query" and "@sagitta/og/resolve".
export * from "./types";
export { OgRenderer, cardId, cardKey, FALLBACK_PNG, type Rendered, type RendererOptions } from "./renderer";
export { renderCard, cardSvg, rasterize, element, compose } from "./render";
export { LruCache, Inflight, stableJson } from "./cache";
export {
  pageMeta,
  routeOf,
  metaTags,
  metaElements,
  headHtml,
  injectHead,
  esc,
  splitUrl,
  resolveOrigins,
  ORIGINS,
  SITE_NAME,
  PAGE_CACHE,
  PAGES,
  PREVIEW_PARAMS,
  previewPath,
  type PageMeta,
  type PageMetaInput,
  type PageRoute,
  type MetaElement,
  type Origins,
} from "./meta";
export {
  parseCardQuery,
  cardCacheControl,
  placeholderCard,
  NO_POSITIONS_CARD,
  CARD_CACHE,
  CARD_CACHE_TAGGED,
  CARD_CACHE_NONE,
  type CardQuery,
  type QueryLike,
} from "./query";
export { previewMarket, siblingCount } from "./resolve";
export { DOCS_HOST } from "./cards/doc";
export { marketLabel, tickerText, plain } from "./text";
export * as format from "./format";
