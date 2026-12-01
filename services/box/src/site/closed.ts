// The box process while COMING_SOON is on and there is nothing behind the front yet (config.ts closedOnly: no deployment
// record, no WATCH_* setup): the closed front (front.ts) and nothing else. No database, no RPC client, no keeper, prover,
// indexer, listings, alerts or backups, and no signing key is read into a signer, so it starts with no mainnet
// deployment record, no key and no RPC configured. main.ts runs it in place of createBox; once a record or the setup
// exists, createBox runs the whole box behind the same closed front.

import { type BoxConfig, siteHostsServed } from "../config";
import { errorMessage, type Logger } from "../log";
import { closedFront, closedHealth, type Front } from "./front";
import { LANDING_DIR, loadLanding, plain } from "./landing";

export interface ClosedBox {
  readonly url: string;
  readonly front: Front;
  stop(): Promise<void>;
}

export interface ClosedOptions {
  log?: Logger;
  /** Tests point it at another copy of the page. */
  landingDir?: string;
}

export function createClosedBox(config: BoxConfig, o: ClosedOptions = {}): ClosedBox {
  if (!config.comingSoon) throw new Error("createClosedBox runs only with COMING_SOON on; createBox runs the live box");
  const landing = loadLanding(o.landingDir ?? LANDING_DIR);
  const startedAt = Date.now();
  const front = closedFront({ hosts: siteHostsServed(config), landing, health: () => closedHealth(config, startedAt) });
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    // nothing here reads a body
    maxRequestBodySize: 64 * 1024,
    idleTimeout: 30,
    fetch: (req, srv) => front(req, srv.requestIP(req)?.address ?? null),
    error: (err) => {
      o.log?.error("server error", { err: errorMessage(err) });
      return plain(500, "Internal Server Error", new Request("http://box/"));
    },
  });
  let stopped = false;
  return {
    url: `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${server.port}`,
    front,
    async stop() {
      if (stopped) return;
      stopped = true;
      await Promise.race([server.stop(), Bun.sleep(5_000)]);
      await server.stop(true);
    },
  };
}
