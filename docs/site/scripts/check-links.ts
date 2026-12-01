// Internal link check over a built site: `bun scripts/check-links.ts dist`.
//
// Every internal URL in every HTML page (a, link, img, script, source, srcset, og:image, ...) must resolve
// to a file in the build, every #fragment to an id on its target page, and every link to a page must end
// in "/" (the site uses trailingSlash: "always"). A page's own URL in its metadata (canonical, og:url) must
// be the page itself. Same-origin absolute URLs count as internal; other origins are not fetched. The build
// must never contain docs/brand/logo-reference.webp.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { FORBIDDEN_BRAND_FILES } from "../src/integrations/brand";
import { SITE_URL } from "../src/lib/site";

export interface Broken {
  /** The page (path relative to the build directory) that holds the link. */
  page: string;
  url: string;
  reason: string;
}

export interface Report {
  pages: number;
  links: number;
  broken: Broken[];
}

/** A URL found on a page. `self` marks metadata that names the page's own URL. */
export interface FoundUrl {
  url: string;
  self: boolean;
}

/** Elements and the attribute on each that holds a URL; `self` for the page's own URL. */
const URL_ATTRIBUTES: readonly [selector: string, attribute: string, self: boolean][] = [
  ["a[href]", "href", false],
  ["area[href]", "href", false],
  ["link[href]", "href", false],
  ["img[src]", "src", false],
  ["img[srcset]", "srcset", false],
  ["source[src]", "src", false],
  ["source[srcset]", "srcset", false],
  ["script[src]", "src", false],
  ["iframe[src]", "src", false],
  ["video[src]", "src", false],
  ["video[poster]", "poster", false],
  ["use[href]", "href", false],
  ['meta[property="og:image"]', "content", false],
  ['meta[name="twitter:image"]', "content", false],
  ['meta[property="og:url"]', "content", true],
];

/**
 * The 404 page is served for every missing path, so the self URL in its metadata is never followed (Starlight
 * gives it /404/). Its other links are still checked.
 */
const NOT_FOUND_PAGE = "404.html";

const IGNORED_SCHEMES = /^(mailto|tel|javascript|data|blob):/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** The URL a built file is served at: `trading/fees/index.html` → `/trading/fees/`, `404.html` → `/404.html`. */
export function pageUrl(file: string): string {
  const path = file.split(sep).join("/");
  if (path === "index.html") return "/";
  if (path.endsWith("/index.html")) return `/${path.slice(0, -"index.html".length)}`;
  return `/${path}`;
}

/** The URLs in a srcset attribute. */
export function srcsetUrls(srcset: string): string[] {
  return srcset
    .split(",")
    .map((candidate) => candidate.trim().split(/\s+/)[0] ?? "")
    .filter(Boolean);
}

/**
 * Where an attribute value points, as a decoded site path and fragment, or null when it is not internal
 * (another origin, mailto:, data:, ...). Throws on a URL that can't be parsed or decoded, such as a malformed
 * percent-escape (URIError); checkLinks reports those as broken.
 */
export function internalTarget(raw: string, fromPage: string, origin = SITE_URL): { path: string; hash: string } | null {
  const value = raw.trim();
  if (!value || IGNORED_SCHEMES.test(value)) return null;
  const site = new URL(origin);
  if (HAS_SCHEME.test(value) || value.startsWith("//")) {
    const url = new URL(value, site);
    if (url.origin !== site.origin) return null;
  }
  const url = new URL(value, new URL(fromPage, site));
  return { path: decodeURIComponent(url.pathname), hash: decodeURIComponent(url.hash.slice(1)) };
}

/** The ids on a page and the URLs it uses. */
export async function scanHtml(html: string): Promise<{ ids: Set<string>; urls: FoundUrl[] }> {
  const ids = new Set<string>();
  const urls: FoundUrl[] = [];
  let rewriter = new HTMLRewriter()
    .on("[id]", {
      element(el) {
        const id = el.getAttribute("id");
        if (id) ids.add(id);
      },
    })
    .on("a[name]", {
      element(el) {
        const name = el.getAttribute("name");
        if (name) ids.add(name);
      },
    });
  for (const [selector, attribute, self] of URL_ATTRIBUTES) {
    rewriter = rewriter.on(selector, {
      element(el) {
        const value = el.getAttribute(attribute);
        if (value === null) return;
        const isSelf = self || (el.tagName === "link" && el.getAttribute("rel") === "canonical");
        for (const url of attribute === "srcset" ? srcsetUrls(value) : [value]) urls.push({ url, self: isSelf });
      },
    });
  }
  await rewriter.transform(new Response(html)).arrayBuffer();
  return { ids, urls };
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
}

/** Checks every HTML page under `dir` (a finished build). */
export async function checkLinks(dir: string, origin = SITE_URL): Promise<Report> {
  const files = await listFiles(dir);
  const served = new Set(files);
  const pages = files.filter((f) => f.endsWith(".html"));
  const broken: Broken[] = [];

  for (const file of files) {
    const name = file.split("/").pop() ?? "";
    if (FORBIDDEN_BRAND_FILES.includes(name)) broken.push({ page: file, url: "", reason: "file must never be published" });
  }

  const scanned = new Map<string, { ids: Set<string>; urls: FoundUrl[] }>();
  for (const page of pages) scanned.set(page, await scanHtml(await readFile(join(dir, page), "utf8")));

  let links = 0;
  for (const [page, { ids, urls }] of scanned) {
    const from = pageUrl(page);
    for (const { url, self } of urls) {
      if (self && page === NOT_FOUND_PAGE) continue;
      let target: ReturnType<typeof internalTarget>;
      try {
        target = internalTarget(url, from, origin);
      } catch {
        // One bad href must not abort the whole check: report it and go on.
        broken.push({ page, url, reason: "malformed URL" });
        continue;
      }
      if (!target) {
        if (self) broken.push({ page, url, reason: "the page's own URL is not on this site" });
        continue;
      }
      links++;
      const fail = (reason: string) => broken.push({ page, url, reason });
      if (self && target.path !== from) {
        fail(`the page's own URL should be ${from}`);
        continue;
      }
      if (FORBIDDEN_BRAND_FILES.some((f) => target.path.endsWith(`/${f}`))) {
        fail("links a file that must never be published");
        continue;
      }
      const rel = target.path.replace(/^\//, "");
      let file: string | null = null;
      if (target.path.endsWith("/")) {
        if (served.has(`${rel}index.html`)) file = `${rel}index.html`;
      } else if (served.has(rel)) {
        file = rel;
      } else if (served.has(`${rel}/index.html`)) {
        fail(`page link without its trailing slash (use ${target.path}/)`);
        continue;
      }
      if (file === null) {
        fail("no such file in the build");
        continue;
      }
      if (target.hash && file.endsWith(".html")) {
        const targetIds = file === page ? ids : scanned.get(file)?.ids;
        if (!targetIds?.has(target.hash)) fail(`no element with id "${target.hash}" on ${pageUrl(file)}`);
      }
    }
  }
  return { pages: pages.length, links, broken };
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "dist";
  const report = await checkLinks(dir);
  for (const b of report.broken) console.error(`✗ ${b.page}: ${b.url || "(file)"}: ${b.reason}`);
  const summary = `${report.pages} pages, ${report.links} internal links, ${report.broken.length} broken`;
  if (report.pages === 0) {
    console.error(`check-links: no HTML pages in ${dir}; build the site first`);
    process.exit(1);
  }
  if (report.broken.length > 0) {
    console.error(`check-links: ${summary}`);
    process.exit(1);
  }
  console.log(`check-links: ${summary}`);
}
