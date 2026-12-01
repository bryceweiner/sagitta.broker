// The box API's route registry. Components register their routes (exact paths and `:param` segments, GET, POST or
// DELETE); the router answers HEAD for every GET, CORS preflights for every route, 404 and 405 itself, and gives every
// response the same headers: Access-Control-Allow-Origin: *, X-Content-Type-Options: nosniff, the rate-limit headers
// and the site token's refresh hint exposed to browsers, and a Cache-Control that is no-store for any error. With a
// gate (gate.ts), every request is counted against its tier before a route is even matched, and its RateLimit-*
// headers go on the answer.

import { ALLOWED_HEADERS, EXPOSED_HEADERS, SITE_HEADER, SITE_REFRESH, type Tier } from "@sagitta/api-types";
import { errorMessage, type Logger } from "../log";
import type { Gate } from "./gate";
import { errorJson, HttpError, NO_STORE } from "./http";
import type { KeyRow } from "./keys";

export type Method = "GET" | "POST" | "DELETE";

export interface RequestContext {
  url: URL;
  params: Readonly<Record<string, string>>;
  /** The caller's IP (CF-Connecting-IP behind the tunnel). */
  ip: string;
  /** The tier the gate counted this request against; null when exempt or when the router has no gate. */
  tier?: Tier | null;
  /** The API key the request presented, when it was valid. */
  key?: KeyRow;
}

export interface RouterOptions {
  /** The front gate: every request is counted against a tier before a route is matched. None: no limits (tests). */
  gate?: Gate | null;
}

export type Handler = (req: Request, ctx: RequestContext) => Response | Promise<Response>;

export interface RouteOptions {
  /** Cache-Control for a success when the handler sets none. Default no-store. */
  cache?: string;
  /** One line for the route listing. */
  description?: string;
}

export interface RouteInfo {
  method: Method;
  path: string;
  description?: string;
}

interface Route extends RouteInfo {
  parts: string[];
  handler: Handler;
  cache: string;
}

const split = (path: string) => path.split("/").filter((s) => s.length > 0);

function match(parts: string[], segments: string[]): Record<string, string> | null {
  if (parts.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const s = segments[i]!;
    if (p.startsWith(":")) {
      try {
        params[p.slice(1)] = decodeURIComponent(s);
      } catch {
        return null;
      }
    } else if (p !== s) return null;
  }
  return params;
}

/** What a browser may send with a preflight: a JSON body's content type, an API key in either header, a site token. */
const ALLOW_HEADERS = ALLOWED_HEADERS.map((h) => h.toLowerCase()).join(", ");
const EXPOSE = EXPOSED_HEADERS.join(", ");

export class Router {
  readonly #routes: Route[] = [];
  readonly #log: Logger;
  readonly #gate: Gate | null;

  constructor(log: Logger, o: RouterOptions = {}) {
    this.#log = log;
    this.#gate = o.gate ?? null;
  }

  /** The front gate, for a route that counts part of its own work (the share cards' cache misses). */
  get gate(): Gate | null {
    return this.#gate;
  }

  get(path: string, handler: Handler, opts: RouteOptions = {}): this {
    return this.#add("GET", path, handler, opts);
  }

  post(path: string, handler: Handler, opts: RouteOptions = {}): this {
    return this.#add("POST", path, handler, opts);
  }

  delete(path: string, handler: Handler, opts: RouteOptions = {}): this {
    return this.#add("DELETE", path, handler, opts);
  }

  list(): RouteInfo[] {
    return this.#routes.map(({ method, path, description }) => (description ? { method, path, description } : { method, path }));
  }

  async handle(req: Request, ip: string): Promise<Response> {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return finalize(errorJson(400, "bad request"), NO_STORE, false);
    }
    const head = req.method === "HEAD";
    // the front gate, before any route is matched: unknown paths count too
    const gate = this.#gate?.check(req, url, ip) ?? { pass: true as const, tier: null, headers: {} };
    if (!gate.pass) return finalize(gate.response, NO_STORE, head);
    const segments = split(url.pathname);
    const matches = this.#routes
      .map((route) => ({ route, params: match(route.parts, segments) }))
      .filter((m): m is { route: Route; params: Record<string, string> } => m.params !== null)
      // the most specific route first: fewer :params wins
      .sort((a, b) => Object.keys(a.params).length - Object.keys(b.params).length);
    const refresh = gate.refresh === true;
    if (matches.length === 0) return finalize(errorJson(404, "not found"), NO_STORE, head, gate.headers, refresh);

    const methods = [...new Set(matches.map((m) => m.route.method))];
    const allow = [...methods, ...(methods.includes("GET") ? ["HEAD"] : []), "OPTIONS"].join(", ");
    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": allow,
          // a JSON body's preflight asks for content-type, a key's for its header, the site's pages for the site token
          "access-control-allow-headers": ALLOW_HEADERS,
          "access-control-max-age": "86400",
          "cache-control": NO_STORE,
        },
      });
    }
    const found = matches.find((m) => m.route.method === (head ? "GET" : req.method));
    if (!found) return finalize(errorJson(405, "method not allowed", { allow }), NO_STORE, head, gate.headers, refresh);

    let res: Response;
    try {
      const ctx: RequestContext = { url, params: found.params, ip, tier: gate.tier, ...(gate.key ? { key: gate.key } : {}) };
      res = await found.route.handler(req, ctx);
    } catch (err) {
      if (err instanceof HttpError) res = errorJson(err.status, err.message, err.headers);
      else {
        this.#log.error("handler failed", { route: `${found.route.method} ${found.route.path}`, err: errorMessage(err) });
        res = errorJson(500, "internal error");
      }
    }
    return finalize(res, found.route.cache, head, gate.headers, refresh);
  }

  #add(method: Method, path: string, handler: Handler, opts: RouteOptions): this {
    if (!path.startsWith("/")) throw new Error(`route path must start with /: ${path}`);
    if (this.#routes.some((r) => r.method === method && r.path === path)) throw new Error(`duplicate route ${method} ${path}`);
    this.#routes.push({
      method,
      path,
      parts: split(path),
      handler,
      cache: opts.cache ?? NO_STORE,
      ...(opts.description ? { description: opts.description } : {}),
    });
    return this;
  }
}

/** Whether a Cache-Control value keeps the answer out of shared caches (Cloudflare's edge). */
const unshared = (cc: string) => /(?:^|[\s,])(?:no-store|private)(?:$|[\s,=])/i.test(cc);

/**
 * refresh: the request's site token was not valid. The answer says so (X-Sagitta-Site: refresh) and is never kept by a
 * shared cache, or the edge would replay the hint to every page.
 */
function finalize(res: Response, defaultCache: string, head: boolean, extra: Readonly<Record<string, string>> = {}, refresh = false): Response {
  const headers = new Headers(res.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-expose-headers", EXPOSE);
  headers.set("x-content-type-options", "nosniff");
  if (res.status >= 400 || refresh) headers.set("cache-control", NO_STORE);
  else if (!headers.has("cache-control")) headers.set("cache-control", defaultCache);
  if (refresh) headers.set(SITE_HEADER, SITE_REFRESH);
  // the gate's count for this request, only on an answer no shared cache keeps: the edge would replay one caller's
  // count to everyone. A handler's own 429 (search, the arena) keeps its own Retry-After.
  if (unshared(headers.get("cache-control") ?? "")) for (const [k, v] of Object.entries(extra)) if (!headers.has(k)) headers.set(k, v);
  return new Response(head ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}
