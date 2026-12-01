// No dead links (owner, 2026-11-07: "Trade" and "Read the math" on the front page went nowhere). Every link the site can
// show must land:
// - an internal href must resolve to one of the router's routes (App.tsx ROUTES; the not-found catch-all doesn't
//   count), and a #fragment to an element the target page renders (or, for an in-page anchor, declares);
// - a docs.sagitta.broker href must name a page the docs site builds (docs/site's content collection) with the
//   trailing slash the site uses, and a #fragment a heading or id on it;
// - an api.sagitta.broker href must name a route packages/api-types documents;
// - other hosts (x.com, t.me, the explorer, wallets) stay unchecked.
// Two sources: each route rendered (server markup, as a crawler gets it) with every anchor collected, plus every link
// literal in the app's source (to=, href=, nav(), share paths, /new?feed= builders), which covers the links that only
// render with data. A bare #anchor must name an id the same page renders, or the same source file sets. A template link
// that starts with an expression must start with one of our hosts or a known other host (COMPUTED_HOSTS).
// Known limits: links built in pieces outside one literal (withCat's `${path}?cat=`) are checked through their parts, and
// an anchor named at run time (`#${id}`) only through the ids its file sets.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { matchRoutes, MemoryRouter } from "react-router-dom";
import { createConfig, http } from "@wagmi/core";
import { PONS } from "@sagitta/config";
import { routes as API_ROUTES } from "@sagitta/api-types";
import App, { ROUTES } from "./App";
import { MODES, setMode, type Mode } from "./lib/mode";
import { HouseRules } from "./components/Terminal";
import { RunnerCard } from "./components/Runners";
import { ToastProvider } from "./components/Toasts";
import { API_ENDPOINTS, API_URL, DOCS_URL, SITE_URL } from "./config";
import type { Runner } from "./data";
import { PriceProvider } from "./hooks/price";
import { elysium } from "./wallet/chain";
import { WalletProviders } from "./wallet/context";

const ROOT = join(import.meta.dir, "../..");
const config = createConfig({ chains: [elysium], transports: { [elysium.id]: http("http://127.0.0.1:9") } });
const MARKET = "0xaa00000000000000000000000000000000000001";
const WALLET = "0xa11ce00000000000000000000000000000000001";

/** Server markup of `node` at `path`, inside the providers every page needs, without React's dev noise. */
function render(path: string, node: ReactNode = <App />): string {
  const error = console.error;
  console.error = () => {};
  try {
    return renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <WalletProviders kit={{ config, open: null, kind: "injected" }}>
          <ToastProvider>
            <PriceProvider>{node}</PriceProvider>
          </ToastProvider>
        </WalletProviders>
      </MemoryRouter>,
    );
  } finally {
    console.error = error;
  }
}

/** The same, in one view (lib/mode.ts): / and /m/:key render a different page in each. */
function renderIn(mode: Mode, path: string): string {
  setMode(mode);
  try {
    return render(path);
  } finally {
    setMode("simple");
  }
}

const unescape = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'");
const hrefsOf = (html: string) => [...html.matchAll(/<a\b[^>]*?\shref="([^"]*)"/g)].map((m) => unescape(m[1]!));
const idsOf = (html: string) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!));

// ---------------------------------------------------------------- what exists

/** The docs site's pages (Starlight's docsLoader: the file path, index folded into its folder), each with its anchors. */
function docsPages(): Map<string, Set<string>> {
  const base = join(ROOT, "docs/site/src/content/docs");
  const pages = new Map<string, Set<string>>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.mdx?$/.test(name)) {
        const src = readFileSync(p, "utf8");
        const slug = /^slug:\s*(\S+)/m.exec(src)?.[1] ?? relative(base, p).replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "").toLowerCase();
        if (slug === "404") continue;
        const anchors = new Set<string>();
        for (const m of src.replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6}\s+(.+)$/gm))
          anchors.add(
            m[1]!
              .trim()
              .toLowerCase()
              .replace(/[^\p{L}\p{N}\s_-]/gu, "")
              .replace(/\s/g, "-"),
          );
        for (const m of src.matchAll(/\sid="([^"]+)"/g)) anchors.add(m[1]!);
        pages.set(slug ? `/${slug}/` : "/", anchors);
      }
    }
  };
  walk(base);
  return pages;
}
const DOCS = docsPages();
const API_PATHS = new Set(Object.values(API_ROUTES).map((r) => (r as { path: string }).path));
const APP_ROUTES = ROUTES.map((r) => ({ path: r.path }));

/** The rendered markup of each route a link can reach, in either view, for its fragments. */
const rendered = new Map<string, Set<string>>();
const idsOn = (pathname: string) => {
  if (!rendered.has(pathname)) rendered.set(pathname, new Set(MODES.flatMap((m) => [...idsOf(renderIn(m, pathname))])));
  return rendered.get(pathname)!;
};

// ---------------------------------------------------------------- the check

/**
 * Why `href` (found on `page`) is dead, or null. `declared` holds the ids the app's source sets anywhere, for an in-page
 * #anchor whose element only renders with data.
 */
function dead(href: string, declared: Set<string>): string | null {
  if (/^(mailto|tel):/i.test(href)) return null;
  if (href.startsWith(DOCS_URL)) {
    const rest = href.slice(DOCS_URL.length) || "/";
    const [path, frag] = rest.split("#") as [string, string | undefined];
    const anchors = DOCS.get(path.split("?")[0]!);
    if (!anchors) return `no docs page at ${path}${path.endsWith("/") ? "" : " (docs pages end in /)"}`;
    return frag && !anchors.has(frag) ? `no #${frag} on docs page ${path}` : null;
  }
  if (href.startsWith(API_URL)) {
    const path = href.slice(API_URL.length).split(/[?#]/)[0]!;
    return API_PATHS.has(path) ? null : `the API documents no ${path}`;
  }
  const local = href.startsWith(SITE_URL) ? href.slice(SITE_URL.length) || "/" : href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(local) || local.startsWith("//")) return null; // another host: unchecked
  if (local.startsWith("#")) return declared.has(local.slice(1)) ? null : `nothing on the page has id "${local.slice(1)}"`;
  if (!local.startsWith("/")) return `a relative link (${local})`;
  const [path, frag] = local.split("#") as [string, string | undefined];
  const pathname = path.split("?")[0]!;
  if (PUBLIC.has(pathname)) return null; // a file app/public serves (the favicon)
  if (!matchRoutes(APP_ROUTES, pathname)) return `no route matches ${pathname}`;
  if (frag && !idsOn(pathname).has(frag) && !declared.has(frag)) return `${pathname} renders nothing with id "${frag}"`;
  if (frag && !idsOn(pathname).has(frag)) return `${pathname} renders no #${frag} until its data loads`;
  return null;
}

// ---------------------------------------------------------------- the app's source

/** Every string and template literal in transpiled JS, a template's `${expr}` kept as \u0001expr\u0002. */
function literals(js: string): { text: string; key: string | null }[] {
  const out: { text: string; key: string | null }[] = [];
  let i = 0;
  let last = "";
  const keyBefore = (at: number) => /(?:^|[{,\s])"?([A-Za-z_$][\w$-]*)"?\s*:\s*$/.exec(js.slice(Math.max(0, at - 64), at))?.[1] ?? null;
  const quoted = (q: string) => {
    let s = "";
    for (i++; i < js.length && js[i] !== q; i++) s += js[i] === "\\" ? js[++i] : js[i];
    i++;
    return s;
  };
  const template = (): string => {
    let s = "";
    for (i++; i < js.length && js[i] !== "`"; ) {
      if (js[i] === "\\") {
        s += js[i + 1];
        i += 2;
      } else if (js[i] === "$" && js[i + 1] === "{") {
        const start = (i += 2);
        for (let depth = 1; i < js.length && depth > 0; ) {
          const c = js[i]!;
          if (c === '"' || c === "'") quoted(c);
          else if (c === "`") template();
          else {
            depth += c === "{" ? 1 : c === "}" ? -1 : 0;
            i++;
          }
        }
        const expr = js.slice(start, i - 1);
        out.push(...literals(expr));
        s += `\u0001${expr.trim()}\u0002`;
      } else s += js[i++];
    }
    i++;
    return s;
  };
  while (i < js.length) {
    const c = js[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const at = i;
      out.push({ text: c === "`" ? template() : quoted(c), key: keyBefore(at) });
      last = '"';
    } else if (c === "/" && js[i + 1] === "/") i = js.indexOf("\n", i) + 1 || js.length;
    else if (c === "/" && js[i + 1] === "*") i = js.indexOf("*/", i + 2) + 2 || js.length;
    else if (c === "/" && (last === "" || "(,=:[!&|?{};+-*%<>~^".includes(last) || /^(return|typeof|case|in|of|new|void|throw|await)$/.test(last))) {
      let cls = false;
      for (i++; i < js.length && (cls || js[i] !== "/"); i++) {
        if (js[i] === "\\") i++;
        else if (js[i] === "[") cls = true;
        else if (js[i] === "]") cls = false;
      }
      for (i++; /[a-z]/.test(js[i] ?? ""); i++);
      last = "re";
    } else if (/\s/.test(c)) i++;
    else if (/[\w$]/.test(c)) {
      const start = i;
      while (i < js.length && /[\w$]/.test(js[i]!)) i++;
      last = js.slice(start, i);
    } else {
      last = c;
      i++;
    }
  }
  return out;
}

/** Our hosts, by the expressions the source writes them with (appkit.ts names the site's own `origin`). */
const HOSTS: Record<string, string> = { DOCS_URL, API_URL, SITE_URL, origin: SITE_URL };
// every file app/public serves, its subfolders included (cli/README.md and cli/NASH.md; the .mjs bundles are built)
const PUBLIC = new Set(
  readdirSync(join(import.meta.dir, "../public"), { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => `/${relative(join(import.meta.dir, "../public"), join(d.parentPath, d.name)).split(sep).join("/")}`),
);
/**
 * A template's expressions as values: the three hosts by name; after a "/", "=", "?", "&" or "#" a placeholder segment
 * ("/m/${key}" is "/m/x"); anywhere else a suffix the code appends ("/new${query}" is "/new").
 */
const fill = (t: string) =>
  t.replace(/\u0001([^\u0002]*)\u0002/g, (_, e: string, at: number) => HOSTS[e] ?? (at > 0 && "/=?&#".includes(t[at - 1]!) ? "x" : ""));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "mock" ? [] : sourceFiles(p);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}
const tsx = new Bun.Transpiler({ loader: "tsx" });
const ts = new Bun.Transpiler({ loader: "ts" });
const SOURCE = sourceFiles(join(import.meta.dir)).map((p) => ({
  file: relative(ROOT, p),
  lits: literals((p.endsWith(".tsx") ? tsx : ts).transformSync(readFileSync(p, "utf8"))),
}));
/** The ids a source file sets itself (JSX id="…", the market page's <Anchor id="…">): what its own #anchors may name. */
const idsDeclaredIn = (lits: readonly { text: string; key: string | null }[]) => new Set(lits.filter((l) => l.key === "id" && /^[\w-]+$/.test(l.text)).map((l) => l.text));

/**
 * Template links that start with an expression which is a host we don't serve, by that expression. Anything else that
 * starts with an expression is a link this test can't resolve, and fails it until it is named here or written plainly.
 */
const COMPUTED_HOSTS: Record<string, string> = {
  "CHAIN.explorer": "the block explorer of the build's chain (config.ts explorerTx and explorerAddress)",
};

/** A literal that is a link target: an app path, an in-page #anchor, or a URL on one of our hosts. */
function linkOf(text: string): string | null {
  const t = fill(text);
  if (t === "#" || /\s/.test(t)) return null;
  // a bare host (config.ts), or a host followed straight by a computed path (the onboarding card's `${API_URL}${e}`): those
  // paths are checked where they're declared (API_ENDPOINTS below)
  if (Object.values(HOSTS).includes(t)) return null;
  const host = Object.keys(HOSTS).find((name) => text.startsWith(`\u0001${name}\u0002`));
  if (host && text.slice(host.length + 2).startsWith("\u0001")) return null;
  // a URL on a host computed at run time: one we know is another host (the explorer's `${CHAIN.explorer}/tx/${hash}`) is
  // unchecked, any other is flagged by the source test below
  const lead = /^\u0001([^\u0002]*)\u0002/.exec(text);
  if (!host && lead) {
    // only a URL shape counts (`${base}/path`); `${n}%` or `${a}-${b}` is text
    const rest = fill(text.slice(lead[0].length));
    if (!/^\/[\w-]/.test(rest) || /\s/.test(rest)) return null;
    return Object.hasOwn(COMPUTED_HOSTS, lead[1]!) ? null : `\u0000${lead[1]}`;
  }
  // a file the app serves from app/public (the favicon)
  if (PUBLIC.has(t)) return null;
  if (Object.values(HOSTS).some((h) => t.startsWith(h))) return t;
  if (/^#\u0001[^\u0002]*\u0002$/.test(text)) return null; // an anchor named at run time (the market page's section links)
  if (/^#[\w-]+$/.test(t)) return t;
  if (!/^\/(?:$|[a-z?#])/.test(t)) return null;
  if (t.startsWith("/api")) return `${API_URL}${t}`; // the API's paths, which the onboarding card prefixes with API_URL
  // a prefix ("/m/", "/p/") stands for the paths that start with it
  return t.length > 1 && t.endsWith("/") ? `${t}x` : t;
}

// ---------------------------------------------------------------- the tests

const PAGES = ["/", `/m/${MARKET}`, "/m/pons", "/trade", "/new", `/new?coin=${PONS.token}`, "/new?feed=0x4A1166a659A55625345e9515b32adECea5547C38", "/me", `/p/${WALLET}`, "/winners", "/arena", "/no-such-page"];

describe("links", () => {
  test("the checker knows a dead link from a live one", () => {
    const none = new Set<string>();
    expect(dead("/", none)).toBeNull();
    expect(dead(`/m/${MARKET}?side=1`, none)).toBeNull();
    expect(dead("/#math", none)).toBeNull();
    expect(dead("/new#feeds", none)).toBeNull();
    expect(dead(`${DOCS_URL}/trading/pots/`, none)).toBeNull();
    expect(dead(`${DOCS_URL}/`, none)).toBeNull();
    expect(dead(DOCS_URL, none)).toBeNull();
    expect(dead(`${API_URL}/api/markets`, none)).toBeNull();
    expect(dead("https://x.com/sagittabroker", none)).toBeNull();
    expect(dead("/nope", none)).toContain("no route");
    expect(dead("/#nope", none)).toContain("nothing with id");
    expect(dead(`${DOCS_URL}/trading/nope/`, none)).toContain("no docs page");
    expect(dead(`${DOCS_URL}/trading/pots`, none)).toContain("end in /");
    expect(dead(`${API_URL}/api/nope`, none)).toContain("documents no");
    // the two the owner hit: the nav's Trade (now /trade before any market was opened) and the house rules' math link
    expect(dead("/trade", none)).toBeNull();
    expect(idsOn("/").has("math")).toBe(true);
  });

  test("every API endpoint the onboarding card lists is one the API documents", () => {
    for (const e of API_ENDPOINTS) expect(dead(`${API_URL}${e}`, new Set()), e).toBeNull();
  });

  test("every route renders, and every anchor on it lands, in both views", () => {
    const bad: string[] = [];
    let n = 0;
    for (const mode of MODES)
      for (const page of PAGES) {
        const html = renderIn(mode, page);
        const ids = idsOf(html);
        expect(html.length, `${mode} ${page}`).toBeGreaterThan(500);
        for (const href of hrefsOf(html)) {
          n++;
          // the not-found page may link to where it is (the mock board's banner does)
          if (page === "/no-such-page" && href.startsWith(page)) continue;
          // a bare #anchor must be on the page as rendered
          const why = dead(href, ids);
          if (why) bad.push(`${mode} ${page}: ${href} — ${why}`);
        }
      }
    expect(bad).toEqual([]);
    expect(n).toBeGreaterThan(PAGES.length * MODES.length * 10);
  });

  test("the house rules' math link and each runner's button land", () => {
    const runner = (o: Partial<Runner>): Runner => ({
      address: PONS.token,
      symbol: "PONS",
      name: "Pons",
      priceUsd: 1,
      mc: 1e6,
      vol24: null,
      chg24: 3,
      category: "memecoin",
      badge: "launchpad",
      market: null,
      listable: null,
      feed: null,
      ...o,
    });
    const nodes = [
      <HouseRules key="rules" />,
      <RunnerCard key="a" r={runner({ market: { key: MARKET, levUp: 120, levDown: 80 } })} />,
      <RunnerCard key="b" r={runner({ listable: { pool: PONS.tokenPool, depthEth: 12 } })} />,
      <RunnerCard key="c" r={runner({ symbol: "TSLA", badge: "stock", category: "stock", feed: "0x4A1166a659A55625345e9515b32adECea5547C38" })} />,
      <RunnerCard key="d" r={runner({ symbol: "ETH", badge: "major", category: "crypto", feed: "0x0000000000000000000000000000000000000e7e" })} />,
    ];
    const hrefs = nodes.flatMap((n) => hrefsOf(render("/", n)));
    expect(hrefs).toContain("/#math");
    expect(hrefs.filter((h) => h.startsWith("/new?") || h.startsWith("/m/")).length).toBe(4);
    for (const href of hrefs) expect(dead(href, new Set()), href).toBeNull();
  });

  test("every link literal in the app's source lands", () => {
    const bad: string[] = [];
    const found: string[] = [];
    for (const { file, lits } of SOURCE) {
      const ids = idsDeclaredIn(lits);
      for (const l of lits) {
        if (l.key === "className" || l.key === "id") continue;
        const href = linkOf(l.text);
        if (!href) continue;
        if (href.startsWith("\u0000")) {
          bad.push(`${file}: a link computed from \`${href.slice(1)}\` that this test can't resolve (name it in COMPUTED_HOSTS if it's another host)`);
          continue;
        }
        found.push(href);
        // an in-page #anchor must name an id the same file sets
        const why = dead(href, ids);
        if (why) bad.push(`${file}: ${JSON.stringify(fill(l.text))} — ${why}`);
      }
    }
    expect(bad).toEqual([]);
    // the scan sees the links that only render with data: markets, the docs, /new's feed links, the board's sections;
    // and it sees the footer's Privacy and Terms, so those docs pages must exist
    for (const must of ["/m/x", `${DOCS_URL}/trading/pots/`, `${DOCS_URL}/privacy/`, `${DOCS_URL}/terms/`, "/new#feeds", "/new?coin=x", "/#math", "/trade", "#math"]) expect(found).toContain(must);
  });

  test("an anchor names an id on its own page, not anywhere in the app", () => {
    expect(dead("#math", new Set(["coin"]))).toContain("nothing on the page");
    expect(dead("#math", new Set(["math"]))).toBeNull();
    expect(linkOf("\u0001someHost\u0002/x")).toBe("\u0000someHost");
    expect(linkOf("\u0001CHAIN.explorer\u0002/tx/\u0001hash\u0002")).toBeNull();
  });

  test("the docs link back to pages the app routes", () => {
    const bad: string[] = [];
    for (const [page] of DOCS) {
      const file = page === "/" ? "index" : page.slice(1, -1);
      const path = [`${file}.mdx`, `${file}.md`, `${file}/index.mdx`].map((f) => join(ROOT, "docs/site/src/content/docs", f)).find((p) => {
        try {
          return statSync(p).isFile();
        } catch {
          return false;
        }
      });
      if (!path) continue;
      const prose = readFileSync(path, "utf8").replace(/```[\s\S]*?```/g, "");
      for (const m of prose.matchAll(/\]\((https:\/\/sagitta\.broker[^)\s]*)\)/g)) {
        const why = dead(m[1]!, new Set());
        if (why) bad.push(`docs ${page}: ${m[1]} — ${why}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
