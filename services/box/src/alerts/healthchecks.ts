// Healthchecks.io pings, one check per HC_PING_<NAME> variable (keeper and indexer on the box; the probe check
// belongs to the Cloudflare Worker). A ping URL is a secret, since anyone holding it can ping, so it is never logged.
// Pings never throw and are throttled per check, so a fast loop cannot run into Healthchecks' own limits.

import { errorMessage, type Logger } from "../log";
import type { Secret } from "../secret";

export type PingKind = "success" | "start" | "fail";

export interface HealthchecksOptions {
  log: Logger;
  userAgent: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  /** At most one ping of the same kind per check per interval. Default 60 s. */
  minIntervalMs?: number;
  timeoutMs?: number;
  retryDelayMs?: number;
}

export class Healthchecks {
  readonly #checks: ReadonlyMap<string, Secret>;
  readonly #last = new Map<string, { kind: PingKind; at: number }>();
  readonly #log: Logger;
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly #now: () => number;
  readonly #ua: string;
  readonly #minIntervalMs: number;
  readonly #timeoutMs: number;
  readonly #retryDelayMs: number;

  constructor(checks: ReadonlyMap<string, Secret>, o: HealthchecksOptions) {
    this.#checks = checks;
    this.#log = o.log;
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.#now = o.now ?? Date.now;
    this.#ua = o.userAgent;
    this.#minIntervalMs = o.minIntervalMs ?? 60_000;
    this.#timeoutMs = o.timeoutMs ?? 10_000;
    this.#retryDelayMs = o.retryDelayMs ?? 1_000;
  }

  has(name: string): boolean {
    return this.#checks.has(name);
  }

  names(): string[] {
    return [...this.#checks.keys()];
  }

  /** True when a ping was delivered; false when the check is unset, throttled or unreachable. */
  async ping(name: string, kind: PingKind = "success", body = ""): Promise<boolean> {
    const url = this.#checks.get(name);
    if (!url) return false;
    const now = this.#now();
    const last = this.#last.get(name);
    if (last && last.kind === kind && now - last.at < this.#minIntervalMs) return false;
    this.#last.set(name, { kind, at: now });
    const target = kind === "success" ? url.reveal() : `${url.reveal()}/${kind}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.#fetch(target, {
          method: "POST",
          headers: { "content-type": "text/plain; charset=utf-8", "user-agent": this.#ua },
          body: body.slice(0, 10_000),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        void res.body?.cancel().catch(() => undefined);
        if (res.ok) return true;
        if (res.status < 500) {
          this.#log.warn("healthchecks refused a ping", { check: name, kind, status: res.status });
          return false;
        }
      } catch (err) {
        this.#log.debug("healthchecks ping failed", { check: name, kind, err: errorMessage(err) });
      }
      if (attempt === 0) await Bun.sleep(this.#retryDelayMs);
    }
    this.#log.warn("healthchecks unreachable", { check: name, kind });
    return false;
  }
}
