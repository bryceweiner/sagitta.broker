// The share cards as a box module (README "Plugging in a component"): GET /api/og and GET /api/page on the API's market
// snapshot, and a prerender pass every REFRESH_MS that renders each market's card once its state has changed, so the
// card a crawler asks for is already drawn. The renderer runs in its own Bun Worker (services/og).

import type { OgRenderer } from "@sagitta/og/renderer";
import { errorMessage } from "../log";
import type { BoxModule } from "../module";
import type { SagittaApi } from "../sagitta/context";
import { OgService, ogRoutes, publicOrigins } from "./service";

/** How often the prerender pass looks for markets whose state changed. */
export const REFRESH_MS = 20_000;

export interface OgModuleOptions {
  /** Tests pass an in-thread renderer. */
  readonly renderer?: OgRenderer;
  readonly refreshMs?: number;
}

/** `api` is the API module's context, which it builds when it mounts its routes (so list this module after it). */
export function ogModule(api: () => SagittaApi | null, o: OgModuleOptions = {}): BoxModule {
  let svc: OgService | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let first: ReturnType<typeof setTimeout> | null = null;
  return {
    name: "og",
    routes(router, deps) {
      const a = api();
      if (!a) throw new Error("the og module mounts after the API module, which builds the market snapshot it reads");
      svc = new OgService({ api: a, origins: publicOrigins(deps.config), log: deps.log.child("og"), ...(o.renderer ? { renderer: o.renderer } : {}) });
      ogRoutes(router, svc);
    },
    start(deps) {
      const s = svc;
      if (!s) return;
      const log = deps.log.child("og");
      const pass = () => void s.refresh().catch((err) => log.warn("prerender pass failed", { err: errorMessage(err) }));
      first = setTimeout(pass, 2_000);
      timer = setInterval(pass, o.refreshMs ?? REFRESH_MS);
    },
    stop() {
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
      svc?.close();
      svc = null;
    },
  };
}
