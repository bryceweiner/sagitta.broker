// The box half of the share cards: GET /api/og draws a market's, a wallet's or the site's card (services/og renders
// it), and GET /api/page?path=<site path> answers the link-preview meta for one page of the site, which the site's
// Cloudflare Pages Function writes into the SPA shell for every visitor (app/functions/_middleware.ts), as the box's own
// site hosts do (site/preview.ts).
// The data comes from the API's market snapshot and the indexer's store (cards.ts), never a chain
// read per request; each market's card is prerendered when its state changes, so a crawler's request is a cache hit;
// /api/page answers the meta as JSON (the Function does the shell rewrite at the edge) instead of the whole shell; a
// render that fails or runs late, or any other failure, answers the static site card and is never cached. Both routes
// are exempt from the gate's tiers, but a request that misses the cache (a render, or a page's meta rebuilt) spends one
// unit of the caller's per-IP miss budget first (gate.ts miss(), API_CARD_MISS_LIMIT) and past it is answered 429. A
// card's data is held per card (market or wallet, whatever else the query carries) for CARD_DATA_TTL_MS, and building it
// anew is a miss too, charged before the work: a query with extra parameters reaches the same held card.

import type { Card, MarketCardData } from "@sagitta/og/types";
import { pageMeta, previewPath, resolveOrigins, routeOf, type Origins, type PageMeta } from "@sagitta/og/meta";
import { CARD_CACHE, CARD_CACHE_NONE, CARD_CACHE_TAGGED, NO_POSITIONS_CARD, parseCardQuery, placeholderCard, type CardQuery } from "@sagitta/og/query";
import { cardKey, OgRenderer, type Rendered } from "@sagitta/og/renderer";
import { previewMarket } from "@sagitta/og/resolve";
import { LruCache } from "@sagitta/og/cache";
import { HttpError, json } from "../api/http";
import type { Router } from "../api/router";
import type { BoxConfig } from "../config";
import { errorMessage, type Logger } from "../log";
import type { SagittaApi, Snapshot } from "../sagitta/context";
import { hypeUsdOrNull } from "../sagitta/reads";
import { boardOf, cardSignature, houseCoinOf, marketCardData, pinsOf, walletCardData, type BoardEntry } from "./cards";

/** The site's X account, for twitter:site. */
export const X_HANDLE = "@sagittabroker";

/** /api/page's answer: the meta is cheap to rebuild, and a market's pots move, so the edge holds it briefly. */
export const PAGE_META_CACHE = "public, max-age=15, s-maxage=30, stale-while-revalidate=300";

/** Where each network's pages and cards live (decisions.md, "Hosts"); a local box serves its own cards. */
export function publicOrigins(c: Pick<BoxConfig, "network" | "local" | "port">): Origins {
  const net = c.network === "mainnet" ? {} : { site: "https://staging.sagitta.broker", api: "https://api-staging.sagitta.broker" };
  return resolveOrigins(c.local ? { ...net, api: `http://127.0.0.1:${c.port}` } : net);
}

export interface OgServiceOptions {
  readonly api: SagittaApi;
  readonly origins: Origins;
  readonly xHandle?: string | null;
  /** Default: one Bun Worker (services/og). Tests pass an in-thread one. */
  readonly renderer?: OgRenderer;
  readonly log?: Logger;
  /** A request's whole budget: past it, the static site card answers. Default 4,000 ms. */
  readonly deadlineMs?: number;
  /** Pages whose meta is held, and for how long. Defaults: 512, 15 s. */
  readonly pageEntries?: number;
  readonly pageTtlMs?: number;
}

/** A path the site serves, from /api/page's query: `path`, or the older parameters (key, wallet, ref). */
export function sitePath(q: URLSearchParams): string {
  const path = q.get("path");
  if (path !== null) {
    // a path on the site, never a URL: "/x", not "//host" or "https://…"; no control characters
    if (!/^\/(?!\/)[^\s\u0000-\u001f\u007f]{0,511}$/.test(path)) throw new HttpError(400, "path: a site path starting with /, at most 512 characters");
    return path;
  }
  const ref = q.get("ref");
  const tail = ref && /^0x[0-9a-fA-F]{40}$/.test(ref) ? `?ref=${ref}` : "";
  const key = q.get("key");
  const wallet = q.get("wallet") ?? q.get("owner");
  if (key && /^[A-Za-z0-9._-]{1,66}$/.test(key)) return `/m/${key}${tail}`;
  if (wallet && /^0x[0-9a-fA-F]{40}$/.test(wallet)) return `/p/${wallet}${tail}`;
  return `/${tail}`;
}

/** How long a card's data is held for every query that names the same card. */
export const CARD_DATA_TTL_MS = 15_000;

/** The held-data key of the card a query names (only the parts card() reads), or null for a card built without data. */
export function cardDataKey(q: CardQuery): string | null {
  if (q.kind === "market") return `m:${q.key.toLowerCase()}`;
  if (q.kind === "wallet") return `w:${q.owner.toLowerCase()}`;
  return null;
}

/** Charges a cache miss to the caller (the gate's per-IP miss budget): null to go on, or the answer to give instead. */
export type OnMiss = () => Response | null;

/** A card's state tag: changes whenever anything the card shows does, so a tagged image URL never changes picture. */
export const tagOf = (card: Card) => cardKey(card).split("#")[1] ?? "";

class Late extends Error {}

function deadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Late(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

interface Board {
  readonly s: Snapshot;
  readonly board: BoardEntry[];
  readonly pins: Record<string, string>;
}

export class OgService {
  readonly og: OgRenderer;
  readonly #o: OgServiceOptions;
  /** Each market's card data and the state it was built from (by market address): new state, new data. */
  readonly #cards = new Map<string, { sig: string; data: MarketCardData }>();
  readonly #pages: LruCache<{ at: number; meta: PageMeta }>;
  /** Each card's data by cardDataKey, while younger than CARD_DATA_TTL_MS. */
  readonly #held = new LruCache<{ at: number; card: Card }>({ maxEntries: 1_024, maxBytes: 8 * 1024 * 1024, sizeOf: () => 4_096 });
  readonly #deadline: number;
  readonly #ttl: number;
  readonly #counts = { prerendered: 0, pages: 0, pageHits: 0, fallbacks: 0 };

  constructor(o: OgServiceOptions) {
    this.#o = o;
    this.og = o.renderer ?? new OgRenderer();
    this.#deadline = o.deadlineMs ?? 4_000;
    this.#ttl = o.pageTtlMs ?? 15_000;
    this.#pages = new LruCache({ maxEntries: o.pageEntries ?? 512, maxBytes: 4 * 1024 * 1024, sizeOf: (e) => 256 + e.meta.description.length * 2 + e.meta.title.length * 2 });
  }

  async #board(): Promise<Board> {
    const s = await this.#o.api.snapshot();
    const board = boardOf(s);
    // the API's own house (sagitta.json through houseOfRecord), so a card's market is the one its link opens in the app:
    // its recorded market once the record names one
    const house = this.#o.api.o.house;
    return { s, board, pins: pinsOf(board, houseCoinOf(house), house?.market ?? null) };
  }

  /**
   * A market's card data: the held one while what it prints is unchanged (cards.ts cardSignature), so its asOf, key and
   * picture stay put through moves too small to show.
   */
  #market(b: Board, entry: BoardEntry): MarketCardData | null {
    const m = entry.m;
    const data = marketCardData(b.s, entry, b.board, this.#o.api.series(m, 500, b.s.relayed.get(m.source.toLowerCase())?.scale ?? 1), this.#o.api.nowS());
    if (!data) return null;
    const sig = cardSignature(data);
    const held = this.#cards.get(m.address);
    if (held && held.sig === sig) return held.data;
    this.#cards.set(m.address, { sig, data });
    return data;
  }

  /**
   * Builds every market's card data and prerenders each card whose state changed since the last pass: a crawler that
   * asks for it then gets a cache hit. Returns how many were sent to render.
   */
  async refresh(): Promise<number> {
    const b = await this.#board();
    let n = 0;
    for (const entry of b.board) {
      const before = this.#cards.get(entry.m.address)?.data;
      const data = this.#market(b, entry);
      if (!data || data === before) continue;
      n++;
      this.#counts.prerendered++;
      void this.og.prerender({ kind: "market", data });
    }
    return n;
  }

  /** The card a query asks for: a market's (a position's is drawn as its market's for now), a wallet's, or a site card. */
  async card(q: CardQuery): Promise<Card> {
    if (q.kind === "market") {
      const b = await this.#board();
      const entry = previewMarket(q.key, b.board, b.pins);
      const data = entry ? this.#market(b, entry) : null;
      return data ? { kind: "market", data } : { kind: "site" };
    }
    if (q.kind === "wallet") {
      const b = await this.#board();
      // to the minute: the card shows no time, so a repeat within the minute is the same card, a cache hit
      const minute = Math.floor(this.#o.api.nowS() / 60) * 60;
      const data = walletCardData(b.s, this.#o.api.dbOrNull(), b.board, q.owner, minute, await hypeUsdOrNull(this.#o.api));
      // a wallet with nothing on the book gets one shared card, without its address: any number of fresh addresses
      // is one render
      return data.positions.length === 0 && !data.pendingTickets ? NO_POSITIONS_CARD : { kind: "wallet", data };
    }
    return placeholderCard(q) ?? { kind: "site" };
  }

  /** GET /api/og: the card's PNG, or the static site card (never cached) on any failure or past the deadline. */
  async image(url: URL, onMiss?: OnMiss): Promise<Response> {
    const q = parseCardQuery(url.searchParams);
    let out: Rendered;
    let cache: string;
    try {
      const t0 = Date.now();
      const key = cardDataKey(q);
      const held = key ? this.#held.get(key) : undefined;
      let card: Card;
      let charged = false;
      if (key && held && t0 - held.at < CARD_DATA_TTL_MS) card = held.card;
      else {
        // its data to build: charged to the caller first
        if (key && onMiss) {
          const refused = onMiss();
          if (refused) return refused;
          charged = true;
        }
        card = await deadline(this.card(q), this.#deadline);
        if (key) this.#held.set(key, { at: t0, card });
      }
      // a render to come: charged to the caller first, unless the data build already was
      const refused = onMiss && !charged && !this.og.has(card) ? onMiss() : null;
      if (refused) return refused;
      // one deadline for the whole request: the card's data and its render
      ({ out, cache } = await deadline(
        (async () => {
          const r = await this.og.render(card);
          // a tagged URL is cached as immutable only while it names the picture it gets
          const tagged = "tag" in q && q.tag !== null && q.tag === tagOf(card);
          return { out: r, cache: r.source === "fallback" ? CARD_CACHE_NONE : tagged ? CARD_CACHE_TAGGED : CARD_CACHE };
        })(),
        Math.max(1, this.#deadline - (Date.now() - t0)),
      ));
    } catch (err) {
      this.#o.log?.warn("og card fell back", { err: errorMessage(err) });
      out = { png: await this.og.fallback(), key: "fallback", source: "fallback", error: errorMessage(err) };
      cache = CARD_CACHE_NONE;
    }
    if (out.source === "fallback") this.#counts.fallbacks++;
    return new Response(out.png, {
      headers: { "content-type": "image/png", "content-length": String(out.png.byteLength), "cache-control": cache, "x-og-source": out.source },
    });
  }

  /** Whether a path's meta is held fresh (a hit). */
  held(path: string): boolean {
    const held = this.#pages.peek(path);
    return !!held && Date.now() - held.at < this.#ttl;
  }

  /** The link-preview meta for a site path; market pages carry their card's state tag, so X re-fetches a new picture. */
  async meta(path: string): Promise<PageMeta> {
    const held = this.#pages.get(path);
    const now = Date.now();
    if (held && now - held.at < this.#ttl) {
      this.#counts.pageHits++;
      return held.meta;
    }
    this.#counts.pages++;
    const route = routeOf(path);
    let market: MarketCardData | null = null;
    let tag: string | null = null;
    let complete = true;
    if (route.kind === "market") {
      try {
        const b = await deadline(this.#board(), this.#deadline);
        const entry = previewMarket(route.key, b.board, b.pins);
        market = entry ? this.#market(b, entry) : null;
        if (market) tag = tagOf({ kind: "market", data: market });
      } catch (err) {
        // the site's own meta stands in, and is not held: the next request tries again
        this.#o.log?.warn("page meta without its market", { err: errorMessage(err) });
        complete = false;
      }
    }
    const meta = pageMeta({ url: path, market, tag, origins: this.#o.origins, xHandle: this.#o.xHandle ?? X_HANDLE });
    if (complete) this.#pages.set(path, { at: now, meta });
    return meta;
  }

  /**
   * GET /api/page?path=…: the meta as JSON. The path keeps only the parameters that change the page (og's previewPath),
   * so `?x=<anything>` is the same held entry, never a fresh one.
   */
  async page(url: URL, onMiss?: OnMiss): Promise<Response> {
    const path = previewPath(sitePath(url.searchParams));
    const refused = onMiss && !this.held(path) ? onMiss() : null;
    if (refused) return refused;
    const meta = await this.meta(path);
    return json(meta, { cache: PAGE_META_CACHE });
  }

  stats() {
    return { ...this.#counts, markets: this.#cards.size, pagesHeld: this.#pages.size, renderer: this.og.stats() };
  }

  close(): void {
    this.og.close();
  }
}

/**
 * Mounts GET /api/og and GET /api/page (both exempt from the gate's tiers: api-types LIMIT_EXEMPT), each charging a
 * cache miss to the caller's per-IP miss budget when the router has a gate.
 */
export function ogRoutes(router: Router, svc: OgService): void {
  const onMiss = (ip: string): OnMiss | undefined => (router.gate ? () => router.gate!.miss(ip) : undefined);
  router.get("/api/og", (_req, ctx) => svc.image(ctx.url, onMiss(ctx.ip)), { description: "Share card (PNG, 1200 × 630): a market, a wallet, or the site" });
  router.get("/api/page", (_req, ctx) => svc.page(ctx.url, onMiss(ctx.ip)), { description: "Link-preview meta for one page of the site" });
}
