// The box's front door: which answer a request gets, by its Host header. Through the tunnel (infra/box/cloudflared.yml.tmpl)
// sagitta.broker and www.sagitta.broker reach the same port as api.sagitta.broker, with their own Host.
//
// COMING_SOON on (owner, 2026-11-09: "API requests should return 'Unauthorized' to any request if the 'Coming Soon'
// toggle is active"), the closed front (closedFront). It closes only the public surface: behind it the box runs as usual
// (createBox) once it has a deployment record or the setup's WATCH_* contracts, and before that runs nothing
// (closed.ts):
//   - the site's hosts: GET and HEAD on any path get the landing page (landing.ts), any other method 405;
//   - every other host (api.sagitta.broker, an unknown one, none): 401 with the plain-text body "Unauthorized", whatever
//     the method or path, preflights and /health included;
//   - the one exception: GET or HEAD /health asked by the box itself (deploy.sh's health check, an operator's curl on
//     the box), which reports the mode (and, with the whole box behind it, its usual checks). The port listens on
//     loopback only, but through the tunnel every outside request
//     arrives from loopback too, so a request is the box's own only when it comes from a loopback address and carries
//     none of the headers Cloudflare's edge adds to every request it forwards (CF-Connecting-IP, CF-Ray and the rest).
// COMING_SOON off, the live front (createBox, app.ts): the site's hosts get the app build (files.ts) or, without one,
// the landing page; every other host gets the API router exactly as before.

import { type BoxConfig, siteHostsServed, VERSION } from "../config";
import { json, NO_STORE } from "../api/http";
import type { Logger } from "../log";
import type { AppBuild } from "./files";
import { type Landing, plain } from "./landing";
import type { MetaSource } from "./preview";

/** The request's host, lowercase, without its port or a trailing dot ("" when it names none). */
export function hostOf(req: Request): string {
  const raw = (req.headers.get("host") ?? "").trim().toLowerCase();
  const host = raw.startsWith("[") ? raw.slice(0, raw.indexOf("]") + 1) : raw.split(":")[0]!;
  return host.replace(/\.$/, "");
}

/** Headers Cloudflare's edge sets on every request it forwards, and a client cannot remove. */
export const EDGE_HEADERS = ["cf-connecting-ip", "cf-ray", "cdn-loop", "cf-visitor", "cf-ipcountry", "x-forwarded-for"] as const;

/** True when the request came through Cloudflare (any edge header present). */
export function fromEdge(req: Request): boolean {
  return EDGE_HEADERS.some((h) => req.headers.has(h));
}

export function isLoopbackAddress(addr: string | null | undefined): boolean {
  if (!addr) return false;
  const a = addr.toLowerCase();
  return a === "::1" || /^127(\.\d{1,3}){3}$/.test(a) || /^::ffff:127(\.\d{1,3}){3}$/.test(a);
}

/** The box asking itself: a loopback peer with no edge header. */
export function fromBox(req: Request, peer: string | null | undefined): boolean {
  return isLoopbackAddress(peer) && !fromEdge(req);
}

/** The closed front's answer to everything that is not the site: 401, plain text, never cached. */
export function unauthorized(req: Request): Response {
  return plain(401, "Unauthorized", req, { "www-authenticate": "Bearer" });
}

/** What the closed front's local /health reports: the mode, and nothing that runs (nothing does). */
export function closedHealth(config: Pick<BoxConfig, "revision" | "network" | "chainId" | "role">, startedAt: number, now = Date.now()): Response {
  return json(
    {
      ok: true,
      service: "sagitta-box",
      // deploy.sh's health check reads this: no keeper runs, so it waits for no keeper
      mode: "coming_soon",
      version: VERSION,
      revision: config.revision,
      network: config.network,
      chain_id: config.chainId,
      uptime_s: Math.floor((now - startedAt) / 1000),
      site_hosts: siteHostsServed(config),
    },
    { cache: NO_STORE },
  );
}

export type Front = (req: Request, peer: string | null) => Response | Promise<Response>;

const urlOf = (req: Request): URL | null => {
  try {
    return new URL(req.url);
  } catch {
    return null;
  }
};

/**
 * The closed front (COMING_SOON on): the landing page on the site's hosts, 401 everywhere else but the box's own /health,
 * which `health` answers (the mode alone, or the whole box's checks with the mode).
 */
export function closedFront(o: { hosts: readonly string[]; landing: Landing; health: () => Response | Promise<Response> }): Front {
  const ownHealth = async (head: boolean) => {
    const res = await o.health();
    return head ? new Response(null, { status: res.status, headers: res.headers }) : res;
  };
  return (req, peer) => {
    const url = urlOf(req);
    if (!url) return unauthorized(req);
    if (o.hosts.includes(hostOf(req))) return o.landing.serve(req, url);
    if (url.pathname === "/health" && (req.method === "GET" || req.method === "HEAD") && fromBox(req, peer)) return ownHealth(req.method === "HEAD");
    return unauthorized(req);
  };
}

/**
 * The live front's site half (COMING_SOON off): the app build when the release carries one, else the landing page.
 * `meta` asks the API router for a page's link-preview meta, in-process, counted as the visitor's request.
 */
export function siteHandler(o: { build: AppBuild | null; landing: Landing }): (req: Request, meta: MetaSource) => Promise<Response> | Response {
  return (req, meta) => {
    const url = urlOf(req);
    if (!url) return plain(400, "Bad Request", req);
    return o.build ? o.build.serve(req, url, meta) : o.landing.serve(req, url);
  };
}

/** Says at start what the site's hosts will get, so the log shows it. */
export function describeSite(log: Logger, hosts: readonly string[], build: AppBuild | null, dir: string, closed = false): void {
  if (closed) {
    log.info("site: COMING_SOON is on: the landing page on the site's hosts, 401 Unauthorized for every other request; the box runs as usual behind it", { hosts: hosts.join(",") || "none" });
    return;
  }
  if (!hosts.length) return;
  if (build) log.info("site: the app build", { hosts: hosts.join(","), dir });
  else log.warn("site: no app build in this release, so the site's hosts show the landing page", { hosts: hosts.join(","), dir });
}
