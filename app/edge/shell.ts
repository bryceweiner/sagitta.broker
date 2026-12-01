// What index.html and the Pages Function agree on (edge/cards.ts). Constants only: the Function's bundle imports this
// file alone of the build's config, so it names no host but the ones the shell itself names.

/**
 * The meta tag in index.html naming the build's API (vite.config.ts writes the staging API into the staging shell, from
 * scripts/build-mode.ts). The Pages Function reads it from the shell it serves, so the production build's Function asks
 * the production API and the staging build's the staging API.
 */
export const API_META = "sagitta:api";

/**
 * The shell's own link preview (index.html): the site card, served from the build's own public/ (a copy of
 * services/og/static/fallback.png), so a link unfurls with a picture even when the API cannot answer.
 */
export const SITE_CARD_PATH = "/og/site.png";

/**
 * The meta tag in a deployed build's shell carrying its Content-Security-Policy (scripts/build-mode.ts CSP_META, which
 * writes it). Pages applies `_headers` to static files only, so the Function sends the shell's policy itself.
 */
export const CSP_META = "sagitta:csp";

/** The policy the Function sends when a shell carries none: nobody may frame the page. */
export const FALLBACK_CSP = "frame-ancestors 'none'";

/** The headers every page carries besides the policy (scripts/build-mode.ts SECURITY_HEADERS, the same list). */
export const SECURITY_HEADERS: readonly (readonly [string, string])[] = [
  ["X-Frame-Options", "DENY"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
];
