// The landing page (owner, 2026-11-09): one static page in services/box/landing, read into memory at start and served
// on the site's hosts while COMING_SOON is on, and while the release carries no app build. No framework and no script:
// index.html, its stylesheet, the brand's mark, wordmark and favicon, two self-hosted faces and the share card. The page
// is `/` and every other path; its own files are under ASSET_PREFIX, and an unknown file there is a 404.
// Two paths keep their meaning whatever the front shows: the site's permanent files under /c/ (app/public/c, shipped
// in every release: the logo Pons stores for $SAGITTA at token launch), and /.well-known/security.txt, a redirect to the
// docs site's, which each docs build regenerates (RFC 9116). The app build's _redirects sends it there too.
//
// Headers: a strict policy with no origin but the page's own (default-src 'none', no script at all), never framed
// (frame-ancestors 'none', X-Frame-Options DENY), nosniff and a trimmed referrer. The page is cached a minute at most,
// so flipping the switch shows within one; its files five.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

/** Where the page lives in the repository (and so in every release, under services/box). */
export const LANDING_DIR = join(import.meta.dir, "..", "..", "landing");
/** The page's own files are served under this prefix, by file name. */
export const ASSET_PREFIX = "/_landing/";

/** The site's permanent files (app/public/c), in the repository and so in every release (deploy.sh ships the folder). */
export const BRAND_DIR = join(import.meta.dir, "..", "..", "..", "..", "app", "public", "c");
/** Served at the same path as on the live site, so a link stored once (the $SAGITTA logo on Pons) never changes. */
export const BRAND_PREFIX = "/c/";

/** security.txt lives on the docs site, which regenerates its Expires on every build; the site's hosts redirect there. */
export const SECURITY_TXT_PATH = "/.well-known/security.txt";
export const SECURITY_TXT_URL = "https://docs.sagitta.broker/.well-known/security.txt";

/** The page's policy: its own styles, images and faces, nothing else; no script, no frame, no form. */
export const LANDING_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The headers every answer of the landing page carries besides its policy (the app build's companions). */
export const LANDING_HEADERS: readonly (readonly [string, string])[] = [
  ["X-Frame-Options", "DENY"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
];

/** A minute for the page, five for its files: short, so a switch of the front shows quickly. */
export const LANDING_CACHE = "public, max-age=60";
export const LANDING_ASSET_CACHE = "public, max-age=300";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** A file the page may name: lowercase letters, digits, dots and dashes, with a type above. */
const NAME = /^[a-z0-9][a-z0-9.-]{0,80}$/;

export interface Landing {
  /** index.html's bytes. */
  readonly page: Uint8Array;
  /** Its files by name (index.html excluded). */
  readonly files: ReadonlyMap<string, { readonly body: Uint8Array; readonly type: string }>;
  /** The site's permanent files (BRAND_DIR) by name, served under BRAND_PREFIX. */
  readonly brand: ReadonlyMap<string, { readonly body: Uint8Array; readonly type: string }>;
  /**
   * The answer to a GET or HEAD on the site's hosts: security.txt's redirect, a permanent file, one of the page's files
   * (a 404 under either prefix for an unknown one), or the page.
   */
  serve(req: Request, url: URL): Response;
}

/** Plain-text answers that are never cached (an error, a refusal). */
export function plain(status: number, text: string, req: Request, extra: Record<string, string> = {}): Response {
  return new Response(req.method === "HEAD" ? null : text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra },
  });
}

/** A site host answers GET and HEAD only. */
export function methodNotAllowed(req: Request): Response {
  return plain(405, "Method Not Allowed", req, { allow: "GET, HEAD" });
}

/** The files of a folder the front serves by name: known types and plain names only (index.html never). */
function readFiles(dir: string): Map<string, { body: Uint8Array; type: string }> {
  const files = new Map<string, { body: Uint8Array; type: string }>();
  for (const name of readdirSync(dir).sort()) {
    const type = TYPES[extname(name)];
    if (name === "index.html" || !type || !NAME.test(name)) continue;
    files.set(name, { body: new Uint8Array(readFileSync(join(dir, name))), type });
  }
  return files;
}

/**
 * Reads the page and its files, and the site's permanent files. Throws when index.html is missing: a release without its
 * landing page must not start. A release without BRAND_DIR (one staged before it was shipped) serves no permanent file.
 */
export function loadLanding(dir: string = LANDING_DIR, brandDir: string = BRAND_DIR): Landing {
  const page = new Uint8Array(readFileSync(join(dir, "index.html")));
  const files = readFiles(dir);
  const brand = existsSync(brandDir) ? readFiles(brandDir) : new Map<string, { body: Uint8Array; type: string }>();
  const headers = (type: string, cache: string): Headers => {
    const h = new Headers({ "content-type": type, "cache-control": cache, "content-security-policy": LANDING_CSP });
    for (const [k, v] of LANDING_HEADERS) h.set(k, v);
    return h;
  };
  const serveFile = (req: Request, file: { body: Uint8Array; type: string } | undefined): Response => {
    if (!file) return plain(404, "Not Found", req);
    const h = headers(file.type, LANDING_ASSET_CACHE);
    h.set("content-length", String(file.body.byteLength));
    return new Response(req.method === "HEAD" ? null : file.body, { status: 200, headers: h });
  };
  return {
    page,
    files,
    brand,
    serve(req, url) {
      if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed(req);
      const head = req.method === "HEAD";
      if (url.pathname === SECURITY_TXT_PATH) {
        return new Response(null, { status: 301, headers: { location: SECURITY_TXT_URL, "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" } });
      }
      if (url.pathname.startsWith(BRAND_PREFIX)) return serveFile(req, brand.get(url.pathname.slice(BRAND_PREFIX.length)));
      if (url.pathname.startsWith(ASSET_PREFIX)) return serveFile(req, files.get(url.pathname.slice(ASSET_PREFIX.length)));
      const h = headers(TYPES[".html"]!, LANDING_CACHE);
      h.set("content-length", String(page.byteLength));
      return new Response(head ? null : page, { status: 200, headers: h });
    },
  };
}
