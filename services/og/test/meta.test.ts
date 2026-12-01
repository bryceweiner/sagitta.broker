import { describe, expect, test } from "bun:test";
import { BOARD, KOI, KOI_2, SOL, SOL_2, SUNSET, TSLAON, TSLAX } from "../src/fixtures";
import { esc, headHtml, injectHead, metaElements, metaTags, PAGES, pageMeta, PREVIEW_PARAMS, previewPath, resolveOrigins, routeOf, splitUrl } from "../src/meta";

const REF = "0x5a9177aB0c1D2e3F405162738495a6B7c8D9e0F1";
// One snapshot per route and state: the head a crawler sees.
describe("preview heads", () => {
  const cases: [string, Parameters<typeof pageMeta>[0]][] = [
    ["site", { url: "https://sagitta.broker/" }],
    ["site, shared", { url: `https://sagitta.broker/?ref=${REF}` }],
    ["market, memecoin", { url: "https://sagitta.broker/m/koi", market: KOI }],
    ["market, memecoin, side shared by a wallet, tagged", { url: `https://sagitta.broker/m/koi?side=up&ref=${REF}`, market: KOI, tag: "r1834" }],
    ["market, stock token live", { url: "https://sagitta.broker/m/tslax", market: TSLAX }],
    ["market, stock token closed", { url: "https://sagitta.broker/m/tslaon", market: TSLAON }],
    ["market, Chainlink live", { url: "https://sagitta.broker/m/sol?s=12", market: SOL }],
    ["market, Chainlink, the feed's second market", { url: "https://sagitta.broker/m/sol-usd-e71100000002", market: SOL_2 }],
    ["market, memecoin, the coin's second market", { url: "https://sagitta.broker/m/koi-2b3c4d5e6f70", market: KOI_2 }],
    ["market, sunset with an empty side", { url: `/m/${BOARD[6]!.address}`, market: SUNSET }],
    ["market, unknown", { url: "https://sagitta.broker/m/nope", market: null }],
    ["market, rewrite form", { url: "https://sagitta.broker/api/page?key=koi", market: KOI }],
    ["wallet", { url: `https://sagitta.broker/p/${REF}` }],
    ["wallet, rewrite form, X handle", { url: `https://sagitta.broker/api/page?owner=${REF}`, xHandle: "@sagittabroker" }],
  ];
  for (const [name, input] of cases) {
    test(name, () => {
      const m = pageMeta(input);
      expect(`${headHtml(m)}\n<!-- cache-control: ${m.cacheControl} -->`).toMatchSnapshot();
    });
  }
});

describe("page.ts behaviour", () => {
  test("og:url keeps only the parameters that change the page, in one order: ref, side and s", () => {
    const m = pageMeta({ url: `https://sagitta.broker/m/koi?key=koi&owner=${REF}&utm_source=x&s=4&side=up&ref=${REF}&ref=0xother#x`, market: KOI });
    expect(m.url).toBe(`https://sagitta.broker/m/koi?ref=${REF}&side=up&s=4`);
    // a cache-buster or a malformed value is dropped, so it is the same page
    expect(pageMeta({ url: "/m/koi?x=random&side=sideways&ref=0xnope", market: KOI }).url).toBe("https://sagitta.broker/m/koi");
    expect(pageMeta({ url: `/p/${REF}?side=up&s=a.b-1` }).url).toBe(`https://sagitta.broker/p/${REF}?s=a.b-1`);
  });

  test("previewPath: the page's own path with its kept parameters, the key every cache holds it under", () => {
    expect(previewPath(`/m/koi?utm=1&s=9&ref=${REF}&side=1`)).toBe(`/m/koi?ref=${REF}&side=1&s=9`);
    expect(previewPath("/m/koi?x=1")).toBe("/m/koi");
    expect(previewPath(`/p/${REF}/?side=up`)).toBe(`/p/${REF}/`);
    expect(previewPath("/winners?period=7d")).toBe("/winners");
    for (const [path, keep] of Object.entries(PREVIEW_PARAMS)) expect(keep.length, path).toBeGreaterThan(0);
  });

  test("called in the rewrite form, og:url is still the public path", () => {
    expect(pageMeta({ url: `https://sagitta.broker/api/page?key=koi&ref=${REF}`, market: KOI }).url).toBe(
      `https://sagitta.broker/m/koi?ref=${REF}`,
    );
    expect(pageMeta({ url: `/api/page?owner=${REF}` }).url).toBe(`https://sagitta.broker/p/${REF}`);
  });

  test("og:url comes from config, never from the host or scheme the request arrived on", () => {
    const url = (u: string) => pageMeta({ url: u, market: KOI }).url;
    // The box answers /api/page on the API host, over plain http behind the tunnel.
    expect(url("https://api.sagitta.broker/api/page?key=koi")).toBe("https://sagitta.broker/m/koi");
    expect(url("http://api.sagitta.broker/api/page?key=koi")).toBe("https://sagitta.broker/m/koi");
    expect(url(`http://sagitta.broker/m/koi?ref=${REF}`)).toBe(`https://sagitta.broker/m/koi?ref=${REF}`);
    expect(url("http://127.0.0.1:8787/api/page")).toBe("https://sagitta.broker/");
    // Whatever a Host header claims.
    expect(url("https://evil.example/m/koi")).toBe("https://sagitta.broker/m/koi");
    expect(url(`https://sagitta.broker.evil.example/p/${REF}`)).toBe(`https://sagitta.broker/p/${REF}`);
    expect(url("https://evil.example/winners")).toBe("https://sagitta.broker/winners");
    // The route's public path, normalized; any other path re-encoded.
    expect(url("/m/koi/")).toBe("https://sagitta.broker/m/koi");
    expect(url('/x/"><script>/a+b')).toBe("https://sagitta.broker/x/%22%3E%3Cscript%3E/a%2Bb");
    expect(url("/x/%E0%A4%A")).toBe("https://sagitta.broker/x/%25E0%25A4%25A");
    expect(url("/api/pag%65?ref=x")).toBe("https://sagitta.broker/");
    // A lone surrogate (only a JS caller can pass one) becomes U+FFFD instead of throwing.
    expect(url("/x/\ud800?a=\udc00b")).toBe("https://sagitta.broker/x/%EF%BF%BD");
  });

  test("configured origins must be https with no path; http only on a loopback dev server", () => {
    expect(resolveOrigins()).toEqual({ site: "https://sagitta.broker", api: "https://api.sagitta.broker" });
    expect(resolveOrigins({ site: "https://Staging.Sagitta.Broker/", api: "https://api-staging.sagitta.broker:8443" })).toEqual({
      site: "https://staging.sagitta.broker",
      api: "https://api-staging.sagitta.broker:8443",
    });
    expect(resolveOrigins({ site: "http://127.0.0.1:8787", api: "http://localhost:8787" }).site).toBe("http://127.0.0.1:8787");
    for (const bad of ["http://sagitta.broker", "https://sagitta.broker/app", "https://sagitta.broker?x=1", "javascript:alert(1)", "", "https://", "https://a b", 'https://x"y']) {
      expect(() => resolveOrigins({ site: bad })).toThrow("origins.site");
    }
    expect(() => pageMeta({ url: "/", origins: { api: "http://api.sagitta.broker" } })).toThrow("origins.api");
  });

  test("a bad referrer is ignored", () => {
    const m = pageMeta({ url: "https://sagitta.broker/m/koi?ref=0xnope&side=up", market: KOI });
    expect(m.description).not.toContain("Shared by");
    expect(m.image).toBe("https://api.sagitta.broker/api/og?m=koi");
  });

  test("each preview says what the market is: a stock token by its own symbol and name, a coin by cashtag, a feed by its pair", () => {
    const stock = pageMeta({ url: "/m/tslax", market: TSLAX });
    expect(stock.title).toBe("TSLAx · Tesla xStock · ±100× UP and DOWN pots");
    expect(stock.description).toStartWith("Tesla xStock (TSLAx), a tokenized stock priced by its own market. UP pot 5.512 HYPE (76× payout) · DOWN pot 4.209 HYPE (131× payout) · price $");
    expect(stock.imageAlt).toStartWith("TSLAx ±100×");
    expect(stock.title + stock.description).not.toContain("$TSLA");
    const closed = pageMeta({ url: "/m/tslaon", market: TSLAON });
    expect(closed.title).toBe("TSLAon · Tesla (Ondo Tokenized) · ±100× UP and DOWN pots");
    expect(closed.description).toContain("Its market is closed until the next session.");
    const coin = pageMeta({ url: "/m/koi", market: KOI });
    expect(coin.title).toBe("$KOI · ±100× UP and DOWN pots");
    expect(coin.description).toStartWith("$KOI, a memecoin priced by its Uniswap pool. UP pot 12.35 HYPE");
    expect(coin.description).toContain("Moving its pool 1% costs 1.73 HYPE.");
    // a coin whose cost is not measured yet says nothing of it
    expect(pageMeta({ url: "/m/koi", market: { ...KOI, manipulationCostHype: null } }).description).not.toContain("Moving its pool");
    const feed = pageMeta({ url: "/m/sol-usd", market: SOL });
    expect(feed.title).toBe("SOL/USD · ±100× UP and DOWN pots");
    expect(feed.description).toStartWith("SOL/USD (Solana), priced by its Chainlink feed. UP pot");
    // readings post when a ticket needs one: an open market says nothing of its feed, a stale one says so
    expect(feed.description).not.toContain("Its feed");
    expect(pageMeta({ url: "/m/sol-usd", market: { ...SOL, feed: { state: "stale" } } }).description).toContain("Its feed is stale.");
    // without a category, a feed market still reads as its pair and a stock market as its token, never as a cashtag
    expect(pageMeta({ url: "/m/sol-usd", market: { ...SOL, category: null } }).title).toBe("SOL/USD · ±100× UP and DOWN pots");
    expect(pageMeta({ url: "/m/tslax", market: { ...TSLAX, category: null } }).title).toBe("TSLAx · Tesla xStock · ±100× UP and DOWN pots");
    // every market's preview settles in HYPE
    for (const m of [stock, closed, coin, feed]) expect(m.description).toContain("Nothing liquidates; every reading settles in HYPE.");
    // the site's own preview leads with stocks, as the shell's does
    expect(pageMeta({ url: "/" }).description).toMatch(/^Go long or short at 100× on tokenized stocks/);
  });

  test("the app's other pages get their own title and line, with the site card", () => {
    for (const [path, page] of Object.entries(PAGES)) {
      for (const asked of [path, `${path}/`, `https://sagitta.broker${path}?ref=${REF}`]) {
        const m = pageMeta({ url: asked });
        expect(m.title).toBe(page.title);
        expect(m.description).toStartWith(page.description);
        expect(m.image).toBe("https://api.sagitta.broker/api/og");
        expect(m.url).toStartWith(`https://sagitta.broker${path}`);
      }
    }
    // a path the app has no page for previews as the site, at its own URL
    const missing = pageMeta({ url: "/no-such-page" });
    expect(missing.title).toBe(pageMeta({ url: "/" }).title);
    expect(missing.url).toBe("https://sagitta.broker/no-such-page");
  });

  test("a bad state tag is ignored", () => {
    expect(pageMeta({ url: "/m/koi", market: KOI, tag: "x&y=1" }).image).toBe("https://api.sagitta.broker/api/og?m=koi");
    expect(pageMeta({ url: "/m/koi", market: KOI, tag: "r9" }).image).toBe("https://api.sagitta.broker/api/og?m=koi&v=r9");
  });

  test("origins can point at staging", () => {
    const m = pageMeta({ url: "/p/" + REF, origins: { site: "https://staging.sagitta.broker", api: "https://api-staging.sagitta.broker" } });
    expect(m.url).toBe(`https://staging.sagitta.broker/p/${REF}`);
    expect(m.image).toBe(`https://api-staging.sagitta.broker/api/og?owner=${REF}`);
  });

  test("hostile market data is escaped everywhere and never splices replacement patterns", () => {
    const evil = `"><script>alert(1)</script>&$'\u202e`;
    const m = pageMeta({ url: "/m/koi", market: { ...KOI, symbol: evil } });
    const head = headHtml(m);
    expect(head).not.toContain("<script>");
    expect(head).not.toContain("\u202e");
    expect(head).toContain("&lt;script&gt;");
    // "$&" and "$'" in a replacement string would splice the matched text back in.
    const shell = '<html><head><title>old</title><meta name="description" content="old" /></head><body></body></html>';
    const html = injectHead(shell, pageMeta({ url: "/m/x", market: { ...KOI, symbol: "&'X" } }));
    expect(html).toContain("<title>$&amp;&#39;X · ±100× UP and DOWN pots</title>");
    expect(html.match(/<title>/g)?.length).toBe(1);
    expect(html).not.toContain("old");
  });

  test("injectHead replaces the shell's title, description and any og/twitter tags, once", () => {
    const shell = [
      "<!doctype html><html><head>",
      '<meta charset="UTF-8" />',
      "<title>static</title>",
      '<meta name="description" content="static" />',
      '<meta property="og:title" content="static" />',
      '<meta name="twitter:card" content="summary" />',
      "</head><body><div id=\"root\"></div></body></html>",
    ].join("\n");
    const html = injectHead(shell, pageMeta({ url: "/m/koi", market: KOI }));
    expect(html).toMatchSnapshot();
    expect(html.match(/property="og:title"/g)?.length).toBe(1);
    expect(html.match(/name="twitter:card"/g)?.length).toBe(1);
    expect(html.match(/name="description"/g)?.length).toBe(1);
  });

  test("injectHead adds a title and description to a bare shell", () => {
    const html = injectHead("<html><head></head><body></body></html>", pageMeta({ url: "/" }));
    expect(html).toContain("<title>sagitta.broker — call the move at 100×</title>");
    expect(html).toContain('<meta name="description"');
  });

  test("metaElements lists what metaTags writes, for HTMLRewriter", () => {
    const m = pageMeta({ url: "/m/koi", market: KOI, xHandle: "@sagittabroker" });
    const keys = metaElements(m).map((t) => t.key);
    expect(keys).toContain("og:image");
    expect(keys).toContain("twitter:site");
    expect(metaElements(m).map((t) => t.html).join("\n")).toBe(metaTags(m));
    expect(pageMeta({ url: "/", xHandle: "not a handle" }).xHandle).toBeNull();
  });
});

// ERC-20 symbols come from anyone's contract, and listing is permissionless: each of these reaches a title.
const HOSTILE = [
  `"><script>alert(1)</script>`,
  `' onmouseover='alert(1)`,
  `" content="x" property="og:image`,
  `</title><script>alert(1)</script>`,
  `<img src=x onerror=alert(1)>`,
  `<!--`,
  `&quot;><svg onload=alert(1)>`,
  `&#34;&lt;b&gt;`,
  `$&$'$\`$1$<x>`,
  `javascript:alert(1)`,
  `\u202eGEP\u202c`,
  `PE\u200bPE\u0000\n\r\t\u2028`,
  `X\udb40\udc41\udb40\udd00Y`,
  `${"A".repeat(300)}"`,
];

/** The five entities esc() writes, undone. */
const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
/** One tag, with nothing in its value that could end the attribute or open a tag. */
const TAG_LINE = /^<meta (property|name)="[a-z:_]+" content="[^"'<>]*" \/>$/;

describe("hostile token symbols", () => {
  const SHELL = '<!doctype html><html><head><meta charset="UTF-8" /><title>sagitta.broker</title><meta name="description" content="x" /></head><body><div id="root"></div></body></html>';
  for (const sym of HOSTILE) {
    test(JSON.stringify(sym.slice(0, 40)), () => {
      const metas = [
        pageMeta({ url: "/m/koi", market: { ...KOI, symbol: sym, name: sym, source: sym } }),
        pageMeta({ url: `/m/koi?side=up&ref=${REF}`, market: { ...TSLAX, symbol: sym } }),
        pageMeta({ url: "/m/sol-usd", market: { ...SOL, symbol: sym, name: sym } }),
      ];
      for (const m of metas) {
        // Every tag is one well-formed line, and the natural hand-written template gives the same line.
        for (const t of metaElements(m)) {
          expect(t.html).toMatch(TAG_LINE);
          expect(`<meta ${t.attr}="${t.key}" content="${t.content}" />`).toBe(t.html);
        }
        for (const line of metaTags(m).split("\n")) expect(line).toMatch(TAG_LINE);
        // The escaping is lossless: a parser reads back exactly the plain-text field.
        const title = metaElements(m).find((t) => t.key === "og:title")!;
        expect(unesc(title.content)).toBe(m.title);
        // The whole head: one title, no raw markup from the symbol, nothing invisible.
        for (const html of [headHtml(m), injectHead(SHELL, m)]) {
          expect(html.match(/<title>/g)?.length).toBe(1);
          expect(html.match(/<\/title>/g)?.length).toBe(1);
          expect(html).not.toMatch(/<(script|img|svg|!--)/i);
          expect(html).not.toMatch(/[\u0000-\u0008\u200b-\u200f\u202a-\u202e\u2028]|\udb40/);
          expect(html.match(/<meta /g)?.length).toBe(metaElements(m).length + (html === headHtml(m) ? 1 : 2));
        }
        expect(injectHead(SHELL, m)).toContain('<div id="root"></div></body></html>');
      }
      // The symbol does reach the title, escaped, when it has anything visible left.
      if (sym.startsWith('"><script>')) {
        expect(metas[0]!.title).toContain('"><script>');
        expect(headHtml(metas[0]!)).toContain("&quot;&gt;&lt;script&gt;");
      }
    });
  }

  test("esc() escapes the five characters that matter in HTML, and only those", () => {
    expect(esc(`<a href="x" title='y'>&amp;</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;");
    expect(esc("$100× — up")).toBe("$100× — up");
  });
});

describe("routes", () => {
  test.each([
    ["/m/koi", { kind: "market", key: "koi", side: null }],
    ["/m/koi/", { kind: "market", key: "koi", side: null }],
    ["/m/koi?side=1", { kind: "market", key: "koi", side: "down" }],
    [`/p/${REF}`, { kind: "wallet", address: REF }],
    ["/p/0x1234", { kind: "site" }],
    ["/m/a%20b", { kind: "site" }],
    ["/m/koi/extra", { kind: "site" }],
    ["/api/page?key=koi&side=0", { kind: "market", key: "koi", side: "up" }],
    ["/", { kind: "site" }],
    ["https://sagitta.broker/winners", { kind: "site" }],
  ])("%s", (url, want) => {
    expect(routeOf(url)).toEqual(want as ReturnType<typeof routeOf>);
  });

  test("splitUrl handles absolute, relative, encoded and malformed input", () => {
    expect(splitUrl("https://sagitta.broker/m/x?a=1&b=%20c+d#h")).toEqual({
      origin: "https://sagitta.broker",
      path: "/m/x",
      query: [
        ["a", "1"],
        ["b", " c d"],
      ],
    });
    expect(splitUrl("/p?x=%E0%A4%A")).toEqual({ origin: null, path: "/p", query: [["x", "%E0%A4%A"]] });
    expect(splitUrl("")).toEqual({ origin: null, path: "/", query: [] });
  });
});
