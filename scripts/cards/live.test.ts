// `bun run cards:check`, against a fake deployment served by an injected fetch: nothing leaves the process.
import { describe, expect, test } from "bun:test";
import { CARD_HEIGHT, CARD_WIDTH } from "./check";
import { checkLive, SAMPLE_MARKET, SAMPLE_WALLET, sitePages, TWITTERBOT } from "./live";

/** A PNG's signature and IHDR, which is all the check reads of it. */
function png(w = CARD_WIDTH, h = CARD_HEIGHT): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, w);
  v.setUint32(20, h);
  return b;
}

const head = (path: string, image: string, o: { card?: string } = {}) =>
  `<!doctype html><html><head><title>t</title><meta name="sagitta:api" content="https://api.sagitta.broker" />` +
  `<meta property="og:title" content="A page" /><meta property="og:description" content="What it is." />` +
  `<meta property="og:url" content="https://sagitta.broker${path}" /><meta property="og:image" content="${image}" />` +
  `<meta property="og:image:width" content="1200" /><meta property="og:image:height" content="630" />` +
  `<meta property="og:image:alt" content="A card" /><meta name="twitter:card" content="${o.card ?? "summary_large_image"}" />` +
  `<meta name="twitter:image" content="${image}" /></head><body><div id="root"></div></body></html>`;

function site(o: { badCard?: boolean; staticOn?: string; smallCard?: string; noMarkets?: boolean } = {}) {
  const seen: { url: string; ua: string | null }[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    seen.push({ url, ua: new Headers(init?.headers).get("user-agent") });
    const u = new URL(url);
    const html = (body: string, source = "api") => new Response(body, { headers: { "content-type": "text/html", "x-sagitta-card": source } });
    if (u.host === "sagitta.broker") {
      if (u.pathname === "/_routes.json") return Response.json({ version: 1, include: ["/m/*", "/p/*"], exclude: [] });
      const card = u.pathname.startsWith("/m/") ? `https://api.sagitta.broker/api/og?m=${u.pathname.slice(3)}` : "https://api.sagitta.broker/api/og";
      return html(head(u.pathname, card, { card: o.badCard && u.pathname === "/winners" ? "summary" : undefined }), u.pathname === o.staticOn ? "static" : "api");
    }
    if (u.host === "api.sagitta.broker") {
      if (u.pathname === "/api/markets") return Response.json({ markets: o.noMarkets ? [] : [{ market: "0xaa01", category: "stock" }, { market: "0xaa02", category: "stock" }, { market: "0xaa03", category: "memecoin" }] });
      if (u.pathname === "/api/og") return new Response(u.search === o.smallCard ? png(600, 315) : png(), { headers: { "content-type": "image/png" } });
    }
    if (u.host === "docs.sagitta.broker") {
      if (u.pathname === "/sitemap-index.xml") return new Response("<sitemapindex><sitemap><loc>https://docs.sagitta.broker/sitemap-0.xml</loc></sitemap></sitemapindex>");
      if (u.pathname === "/sitemap-0.xml") return new Response("<urlset><url><loc>https://docs.sagitta.broker/</loc></url><url><loc>https://docs.sagitta.broker/trading/fees/</loc></url></urlset>");
      if (u.pathname.startsWith("/og/")) return new Response(png(), { headers: { "content-type": "image/png" } });
      const card = `https://docs.sagitta.broker/og${u.pathname === "/" ? "/index" : u.pathname.replace(/\/$/, "")}.png`;
      return html(head(u.pathname, card).replace("https://sagitta.broker", "https://docs.sagitta.broker"), "");
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetch, seen };
}

describe("cards:check", () => {
  test("every routed page, with a market of each category and a wallet, and every docs page; all as Twitterbot", async () => {
    const s = site();
    const r = await checkLive(s.fetch, "https://sagitta.broker", { docs: "https://docs.sagitta.broker" });
    expect(r.pages.map((p) => p.url)).toEqual([
      "https://sagitta.broker/",
      "https://sagitta.broker/trade",
      "https://sagitta.broker/new",
      "https://sagitta.broker/me",
      "https://sagitta.broker/winners",
      "https://sagitta.broker/arena",
      "https://sagitta.broker/404",
      "https://sagitta.broker/m/0xaa01",
      "https://sagitta.broker/m/0xaa03",
      `https://sagitta.broker/p/${SAMPLE_WALLET}`,
      "https://docs.sagitta.broker/",
      "https://docs.sagitta.broker/trading/fees/",
    ]);
    expect(r.failed).toBe(0);
    expect(r.warned).toBe(0);
    // every page and every card was fetched as X's crawler
    expect(s.seen.filter((x) => !x.url.endsWith("/api/markets")).every((x) => x.ua === TWITTERBOT)).toBe(true);
  });

  test("with no market listed yet, BTC / USD's page stands in for the market pages (an Elysium launch market)", async () => {
    const pages = await sitePages(site({ noMarkets: true }).fetch, "https://sagitta.broker");
    expect(SAMPLE_MARKET).toBe("/m/btc-usd");
    expect(pages.filter((p) => p.includes("/m/"))).toEqual([`https://sagitta.broker${SAMPLE_MARKET}`]);
  });

  test("a wrong tag or a wrong-size card fails; a static card warns, and fails with --strict", async () => {
    const bad = await checkLive(site({ badCard: true, smallCard: "?m=0xaa03" }).fetch, "https://sagitta.broker");
    expect(bad.pages.filter((p) => p.problems.length).map((p) => [p.url, p.problems])).toEqual([
      ["https://sagitta.broker/winners", ["twitter:card is summary, not summary_large_image"]],
      ["https://sagitta.broker/m/0xaa03", ["its card is 600 × 315, not 1200 × 630"]],
    ]);
    const warn = await checkLive(site({ staticOn: "/winners" }).fetch, "https://sagitta.broker");
    expect([warn.failed, warn.warned]).toEqual([0, 1]);
    const strict = await checkLive(site({ staticOn: "/winners" }).fetch, "https://sagitta.broker", { strict: true });
    expect(strict.failed).toBe(1);
  });
});
