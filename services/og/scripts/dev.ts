// A local preview server with the sample data, wired the way the box will wire the real thing: every market key is
// resolved over the sample board by the sdk's /m/:key rules (previewMarket), so slugs, siblings and addresses behave
// as they will live.
//   bun scripts/dev.ts            then open http://127.0.0.1:8787/api/og?m=eth-usd or /m/eth-usd (view source)
// Cards: /api/og?m=<key> · ?owner=<0x…> · ?meta=1 · no query → the site card.
// Market keys: pons (the pinned hero coin), pons-1a2b3c4d5e6f and pons-2b3c4d5e6f70 (two markets on one coin),
// eth-usd (the feed's lead) and eth-usd-e71100000002 (its sibling), tsla-usd, wagmi-000000000001 (sunset), or an
// address. A key that leaves a choice or names nothing draws the site card, as the box does.
// Pages: /m/<key> · /p/<0x…> · / (the head is what a crawler sees).
import { BOARD, EMPTY_WALLET, PINS, WALLET } from "../src/fixtures";
import { injectHead, pageMeta, routeOf } from "../src/meta";
import { CARD_CACHE_NONE, cardCacheControl, parseCardQuery, placeholderCard } from "../src/query";
import { OgRenderer } from "../src/renderer";
import { previewMarket } from "../src/resolve";
import type { Card } from "../src/types";

const port = Number(process.env.PORT ?? 8787);
const origin = `http://127.0.0.1:${port}`;
const renderer = new OgRenderer();
const market = (key: string) => previewMarket(key, BOARD, PINS)?.card ?? null;
const SHELL = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>sagitta.broker</title></head><body><div id="root"></div></body></html>`;

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/og") {
      const q = parseCardQuery(url.searchParams);
      const m = q.kind === "market" ? market(q.key) : null;
      const card: Card = m
        ? { kind: "market", data: m }
        : q.kind === "wallet"
            ? { kind: "wallet", data: q.owner.toLowerCase() === EMPTY_WALLET.address.toLowerCase() ? EMPTY_WALLET : { ...WALLET, address: q.owner } }
            : (placeholderCard(q) ?? { kind: "site" });
      const out = await renderer.render(card);
      const cache = out.source === "fallback" ? CARD_CACHE_NONE : cardCacheControl(q);
      return new Response(out.png, { headers: { "content-type": "image/png", "cache-control": cache, "x-og-source": out.source } });
    }
    if (url.pathname === "/api/og/stats") return Response.json(renderer.stats());
    const route = routeOf(url.pathname + url.search);
    const meta = pageMeta({
      url: url.pathname + url.search,
      market: route.kind === "market" ? market(route.key) : null,
      origins: { site: origin, api: origin },
    });
    return new Response(injectHead(SHELL, meta), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": meta.cacheControl } });
  },
});
console.log(`og dev server on ${origin}`);
