// Response helpers for the box API: JSON bodies, Cache-Control values, request body limits.
//
// The rules (docs/owner-checklist.md, "Plan deltas", API and web): every response carries
// Access-Control-Allow-Origin: *; public GETs need no custom request headers, so other sites' callers send no preflight
// (the site's own pages send their site token, X-Sagitta-Site, and are preflighted; preflights are never counted);
// errors are never cached, so every 4xx and 5xx goes out with Cache-Control: no-store. Cloudflare's cache rule
// uses Cache-Control when present and bypasses the cache otherwise, so s-maxage is what the edge keeps.

import { stringify } from "../util";

export const NO_STORE = "no-store";

export interface CacheOptions {
  /** Browser cache, seconds. */
  maxAge?: number;
  /** Shared (edge) cache, seconds. */
  sMaxAge?: number;
  staleWhileRevalidate?: number;
  immutable?: boolean;
}

/**
 * A public Cache-Control value. The board's, for example, is
 * cacheControl({ maxAge: 10, sMaxAge: 60, staleWhileRevalidate: 600 }).
 */
export function cacheControl(o: CacheOptions): string {
  const parts = ["public", `max-age=${Math.max(0, Math.floor(o.maxAge ?? 0))}`];
  if (o.sMaxAge !== undefined) parts.push(`s-maxage=${Math.max(0, Math.floor(o.sMaxAge))}`);
  if (o.staleWhileRevalidate !== undefined) parts.push(`stale-while-revalidate=${Math.max(0, Math.floor(o.staleWhileRevalidate))}`);
  if (o.immutable) parts.push("immutable");
  return parts.join(", ");
}

/** A handler error with an HTTP status and a message that is safe to show the caller. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface JsonInit {
  status?: number;
  /**
   * Cache-Control for a success. Unset, the route's policy applies (the router's default is no-store). Errors
   * always send no-store.
   */
  cache?: string;
  headers?: Record<string, string>;
}

export function json(body: unknown, init: JsonInit = {}): Response {
  const status = init.status ?? 200;
  const headers: Record<string, string> = { ...init.headers, "content-type": "application/json; charset=utf-8" };
  if (status >= 400) headers["cache-control"] = NO_STORE;
  else if (init.cache !== undefined) headers["cache-control"] = init.cache;
  return new Response(stringify(body), { status, headers });
}

/** The error shape: `{ "error": "..." }`. */
export function errorJson(status: number, message: string, headers: Record<string, string> = {}): Response {
  return json({ error: message }, { status, headers });
}

/** The request body as text, refusing more than `maxBytes` (413) whether or not Content-Length is sent. */
export async function readText(req: Request, maxBytes: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, "request body too large");
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, "request body too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
