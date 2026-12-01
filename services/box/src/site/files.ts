// The app's production build on the site's hosts, served as Cloudflare Pages would serve it (owner, 2026-11-09: the
// site runs on the box, not on Pages). `deploy.sh ely-production` copies app/dist into the release's site/ directory only
// after check-build passes on it; this serves that directory read-only:
//
// - routes: a file by its path, `/trade` from trade.html, `/404/` from 404/index.html, and index.html for any path no
//   file matches (the single-page fallback). Pages' own files (_headers, _redirects, _routes.json) and dotfiles are
//   never served;
// - `_redirects`: its exact and `/*` rules (the build's: /api and /api/* to the API host, 308), query kept;
// - `_headers`: its rule for every path (`/*`: the build's Content-Security-Policy, frame-ancestors 'none' and the
//   companions) on every answer;
// - `_routes.json`: the routes the build sends to its Pages Function (/m/*, /p/*) get their link preview here
//   instead (preview.ts);
// - Cache-Control: Vite's hashed files under /assets/ for a year, everything else revalidated on every visit.
// A site host answers GET and HEAD only; its 405 carries `_headers` too.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { type MetaSource, previewPage } from "./preview";

/** Pages' own files, read here, never served. */
const HIDDEN = new Set(["_headers", "_redirects", "_routes.json", "_worker.js"]);
export const IMMUTABLE = "public, max-age=31536000, immutable";
export const REVALIDATE = "public, max-age=0, must-revalidate";

/**
 * The headers of a Pages `_headers` file's rule for every path (`/*`), by lowercase name, or null when it has none.
 * port of app/scripts/build-mode.ts headersForAll (the same parser check-build and `vite preview` use).
 */
export function headersForAll(file: string): Map<string, string> | null {
  const lines = file.split("\n");
  const at = lines.findIndex((l) => l.trim() === "/*");
  if (at < 0) return null;
  const out = new Map<string, string>();
  for (const l of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(l)) break;
    const i = l.indexOf(":");
    if (i > 0) out.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim());
  }
  return out;
}

export interface Redirect {
  /** An exact path, or a prefix when `splat` (the rule ended in `/*`). */
  from: string;
  splat: boolean;
  to: string;
  status: number;
}

/** A Pages `_redirects` file's rules of the kinds the build writes: `<path> <to> [status]`, `<path>/*` with `:splat`. */
export function parseRedirects(file: string): Redirect[] {
  const out: Redirect[] = [];
  for (const raw of file.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [from, to, code] = line.split(/\s+/);
    if (!from?.startsWith("/") || !to) continue;
    const status = code ? Number(code) : 302;
    if (![301, 302, 303, 307, 308].includes(status)) continue;
    const splat = from.endsWith("/*");
    out.push({ from: splat ? from.slice(0, -1) : from, splat, to, status });
  }
  return out;
}

/** Where a path is redirected to, or null. */
export function redirectFor(rules: readonly Redirect[], url: URL): { location: string; status: number } | null {
  for (const r of rules) {
    const hit = r.splat ? url.pathname.startsWith(r.from) : url.pathname === r.from;
    if (!hit) continue;
    let location = r.splat ? r.to.replace(":splat", url.pathname.slice(r.from.length)) : r.to;
    if (url.search && !location.includes("?")) location += url.search;
    return { location, status: r.status };
  }
  return null;
}

/** `_routes.json`'s include patterns as path prefixes ("/m/*" → "/m/"), or none. */
export function previewRoutes(file: string | null): string[] {
  if (!file) return [];
  try {
    const parsed = JSON.parse(file) as { include?: unknown };
    if (!Array.isArray(parsed.include)) return [];
    return parsed.include.filter((p): p is string => typeof p === "string" && /^\/[\w-]+\/\*$/.test(p)).map((p) => p.slice(0, -1));
  } catch {
    return [];
  }
}

export interface AppBuild {
  readonly dir: string;
  /** index.html, read once: the shell every unmatched path and every preview starts from. */
  readonly shell: string;
  readonly headers: ReadonlyMap<string, string>;
  readonly redirects: readonly Redirect[];
  readonly previews: readonly string[];
  /** The answer to a request on a site host. `meta` asks GET /api/page for a preview route's meta. */
  serve(req: Request, url: URL, meta: MetaSource): Promise<Response>;
}

const read = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);

/** The file under `dir` a path maps to, by Pages' rules, or null (then the single-page fallback answers). */
export function resolveFile(dir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const segments = decoded.split("/").filter((s) => s.length > 0);
  // no dotfile, no step out, none of Pages' own files
  if (segments.some((s) => s.startsWith("."))) return null;
  if (segments.length === 1 && HIDDEN.has(segments[0]!)) return null;
  const rel = segments.join("/");
  const candidates = rel ? [rel, `${rel}.html`, `${rel}/index.html`] : ["index.html"];
  const root = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  for (const c of candidates) {
    const full = join(dir, c);
    if (!full.startsWith(root)) continue;
    try {
      // a case-insensitive disk (a Mac) would match /Trade to trade.html; Pages, and the box's disk, would not
      if (statSync(full).isFile() && readdirSync(dirname(full)).includes(basename(full))) return full;
    } catch {
      // not there: the next candidate
    }
  }
  return null;
}

/** The app build in `dir`, or null when it holds no index.html (no build was shipped with this release). */
export function loadAppBuild(dir: string): AppBuild | null {
  const shell = read(join(dir, "index.html"));
  if (shell === null) return null;
  const headers = headersForAll(read(join(dir, "_headers")) ?? "") ?? new Map<string, string>();
  const redirects = parseRedirects(read(join(dir, "_redirects")) ?? "");
  const previews = previewRoutes(read(join(dir, "_routes.json")));
  const base = (type: string | null, cache: string): Headers => {
    const h = new Headers();
    for (const [k, v] of headers) h.set(k, v);
    if (type) h.set("content-type", type);
    h.set("cache-control", cache);
    return h;
  };
  const html = "text/html; charset=utf-8";
  return {
    dir,
    shell,
    headers,
    redirects,
    previews,
    async serve(req, url, meta) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        // the refusal is one of the site's answers too, so it carries _headers like every other
        const h = base("text/plain; charset=utf-8", "no-store");
        h.set("allow", "GET, HEAD");
        return new Response("Method Not Allowed", { status: 405, headers: h });
      }
      const head = req.method === "HEAD";
      const moved = redirectFor(redirects, url);
      if (moved) {
        const h = base(null, "no-store");
        h.set("location", moved.location);
        return new Response(null, { status: moved.status, headers: h });
      }
      const file = resolveFile(dir, url.pathname);
      if (file) {
        const f = Bun.file(file);
        const cache = url.pathname.startsWith("/assets/") ? IMMUTABLE : REVALIDATE;
        const h = base(f.type || "application/octet-stream", cache);
        h.set("content-length", String(f.size));
        return new Response(head ? null : f, { status: 200, headers: h });
      }
      // no file: the shell, with the page's own link preview on the routes the build sends to its Function
      if (!head && previews.some((p) => url.pathname.startsWith(p))) return previewPage(shell, url, base(html, REVALIDATE), meta);
      return new Response(head ? null : shell, { status: 200, headers: base(html, REVALIDATE) });
    },
  };
}
