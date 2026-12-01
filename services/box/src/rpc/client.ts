// Server-side JSON-RPC routing shared by every box component: the keeper, the indexer and the API, in process. It is
// never served over HTTP (owner, 2026-11-07). Upstreams are tried in order
// (OrbitFlare, then the official endpoint, then PublicNode); the primary gets two tries with a breath between and the
// rest one each; an upstream's own failure (HTTP 429/401/403/5xx, a fault-type JSON-RPC error, a timeout) moves the
// call on, while a real answer such as a revert comes back as it is. An upstream lagging the freshest head goes to the
// back of the line.
//
// New here: per-upstream token buckets admit calls by priority (prover > keeper > indexer > api > probe, the head probes
// that take only spare capacity), each holding a share back for the prover's reads (limiter.ts), eth_getLogs is held to
// each upstream's span, address and in-flight limits, and an upstream that keeps failing rests for a while.

import { errorMessage, type Logger } from "../log";
import { quantity, sleep } from "../util";
import { type Attempt, type FaultKind, isUpstreamFault, type JsonRpcErrorObject, RpcError, UpstreamsFailed } from "./errors";
import { Limiter, type Priority } from "./limiter";
import type { UpstreamSpec } from "./upstreams";

export interface CallOptions {
  priority: Priority;
  signal?: AbortSignal;
  /** Serve from this upstream only, without fallback (e.g. the indexer reads a head and its logs from one upstream). */
  only?: string;
  /** Per-attempt timeout; default from the upstream spec. */
  timeoutMs?: number;
  /** Tries on the first upstream (default 2, a breath between); 1 for a caller racing a deadline (the prover). */
  primaryTries?: number;
  /** Upstream names to try first, in order (the rest keep theirs): the standby prover prefers another primary. */
  prefer?: readonly string[];
  /**
   * How long to wait for capacity on one upstream; default by priority (a deep-archive call waits little). A "prover"
   * call waits at least the prover's default (2 s) on the last upstream it may use: with nowhere left to move on to, a
   * short wait would only turn it away busy.
   */
  maxWaitMs?: number;
}

/** The chain's answer to one call: a result, or a JSON-RPC error that is not an upstream fault. */
export type RpcAnswer = { via: string; result: unknown } | { via: string; error: JsonRpcErrorObject };

export interface UpstreamStatus {
  name: string;
  state: "up" | "lagging" | "down";
  head: number | null;
  headAgeMs: number | null;
  queued: number;
  inFlight: number;
  calls: number;
  faults: number;
}

export interface RpcClientOptions {
  userAgent: string;
  log: Logger;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  /** How often (at most) to probe every upstream's head while calls are flowing. 0 disables. Default 10 s. */
  probeIntervalMs?: number;
  /** How long a call may wait for capacity on one upstream, per priority. */
  maxWaitMs?: Partial<Record<Priority, number>>;
  /** Pause between the primary's two tries. Default 200 ms. */
  retryBreathMs?: number;
  /**
   * Whether a JSON-RPC error is the upstream's fault (try the next one) rather than the chain's answer. Default: the EVM
   * rules (errors.ts isUpstreamFault); the relay's Solana reads pass isSolanaUpstreamFault, the Solana line's table.
   */
  faults?: (err: JsonRpcErrorObject, method: string) => boolean;
}

type Outcome = { ok: true; answer: RpcAnswer } | { ok: false; fault: Attempt };

interface UpstreamState {
  spec: UpstreamSpec;
  limiter: Limiter;
  failures: number;
  downUntil: number;
  head: { block: number; at: number } | null;
  calls: number;
  faults: number;
}

const DEFAULT_MAX_WAIT_MS: Record<Priority, number> = { prover: 2_000, keeper: 20_000, indexer: 10_000, api: 3_000, probe: 1_000 };
/**
 * An upstream more than this many blocks away from the freshest confirmed head (~30 s of 0.1 s blocks), behind it or
 * ahead of it, goes to the back of the line. A head is confirmed when another upstream reports one within this many
 * blocks of it, so no single upstream can rank itself first, or push the others back, by the head it reports.
 */
const LAG_BLOCKS = 300;
const HEAD_FRESH_MS = 30_000;
/** Consecutive faults before an upstream rests; the rest doubles per further fault, up to 5 minutes. */
const DOWN_AFTER = 3;
const DOWN_BASE_MS = 10_000;
const DOWN_MAX_MS = 300_000;

export class RpcClient {
  readonly #ups: UpstreamState[];
  readonly #log: Logger;
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly #now: () => number;
  readonly #headers: Record<string, string>;
  readonly #maxWait: Record<Priority, number>;
  readonly #probeMs: number;
  readonly #breathMs: number;
  readonly #faults: (err: JsonRpcErrorObject, method: string) => boolean;
  #probedAt = 0;
  #id = 0;

  constructor(specs: readonly UpstreamSpec[], o: RpcClientOptions) {
    if (specs.length === 0) throw new Error("RpcClient needs at least one upstream");
    const names = new Set(specs.map((s) => s.name));
    if (names.size !== specs.length) throw new Error("RpcClient upstream names must be unique");
    this.#now = o.now ?? Date.now;
    this.#ups = specs.map((spec) => ({
      spec,
      limiter: new Limiter({
        name: spec.name,
        ratePerSec: spec.ratePerSec,
        burst: spec.burst,
        maxInFlight: spec.maxInFlight,
        maxLogsInFlight: spec.maxLogsInFlight,
        now: this.#now,
      }),
      failures: 0,
      downUntil: 0,
      head: null,
      calls: 0,
      faults: 0,
    }));
    this.#log = o.log;
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.#headers = { "content-type": "application/json", accept: "application/json", "user-agent": o.userAgent };
    this.#maxWait = { ...DEFAULT_MAX_WAIT_MS, ...o.maxWaitMs };
    this.#probeMs = o.probeIntervalMs ?? 10_000;
    this.#breathMs = o.retryBreathMs ?? 200;
    this.#faults = o.faults ?? isUpstreamFault;
  }

  get upstreamNames(): string[] {
    return this.#ups.map((u) => u.spec.name);
  }

  /** The log span of the upstream a call would go to first (or of `only`). */
  logSpan(only?: string): number {
    const u = this.#ranked(only, false)[0];
    return u ? u.spec.maxLogSpan : Math.min(...this.#ups.filter((x) => !x.spec.reserved).map((x) => x.spec.maxLogSpan));
  }

  /** The result, or throws RpcError (the chain's error answer) or UpstreamsFailed. */
  async call<T = unknown>(method: string, params: readonly unknown[], o: CallOptions): Promise<T> {
    return (await this.callWithMeta<T>(method, params, o)).result;
  }

  /**
   * One call raced across the first two upstreams: it goes to the first at once and, unless that one has answered
   * within `hedgeMs`, to the second as well; the first answer wins and the other attempt is aborted. A chain's error
   * answer from either is an answer. Each side is one try (primaryTries 1). With one upstream (or `only`), a plain call.
   */
  async hedged<T = unknown>(method: string, params: readonly unknown[], o: CallOptions & { hedgeMs?: number }): Promise<T> {
    const names = o.only !== undefined ? [] : this.#ranked(undefined, true, o.prefer).filter((u) => !ineligible(u.spec, method, params)).map((u) => u.spec.name);
    if (names.length < 2) return this.call<T>(method, params, o);
    const ctl = new AbortController();
    const signal = o.signal ? AbortSignal.any([o.signal, ctl.signal]) : ctl.signal;
    const one = (only: string) => this.callWithMeta<T>(method, params, { ...o, only, primaryTries: 1, signal });
    type Settled = { ok: true; value: T } | { ok: false; error: unknown };
    const settle = (p: Promise<{ result: T }>): Promise<Settled> => p.then((r) => ({ ok: true as const, value: r.result }), (error: unknown) => ({ ok: false as const, error }));
    const first = settle(one(names[0]!));
    const hedge = o.hedgeMs ?? 300;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const early = await Promise.race([first.then((r) => r), new Promise<null>((res) => (timer = setTimeout(() => res(null), hedge)))]);
    clearTimeout(timer);
    // an answer (a result, or the chain's own error) from the first: done
    if (early && (early.ok || early.error instanceof RpcError)) {
      ctl.abort();
      if (early.ok) return early.value;
      throw early.error;
    }
    const second = settle(one(names[1]!));
    const results: Settled[] = [];
    const winner = await new Promise<Settled | null>((resolve) => {
      let left = 2;
      for (const p of [first, second]) {
        void p.then((r) => {
          results.push(r);
          if (r.ok || r.error instanceof RpcError) resolve(r);
          else if (--left === 0) resolve(null);
        });
      }
    });
    ctl.abort();
    if (winner) {
      if (winner.ok) return winner.value;
      throw winner.error;
    }
    const attempts = results.flatMap((r) => (!r.ok && r.error instanceof UpstreamsFailed ? r.error.attempts : []));
    throw new UpstreamsFailed(method, attempts);
  }

  async callWithMeta<T = unknown>(method: string, params: readonly unknown[], o: CallOptions): Promise<{ result: T; via: string }> {
    const answer = await this.request(method, params, o);
    if ("error" in answer) throw new RpcError(answer.error, answer.via);
    return { result: answer.result as T, via: answer.via };
  }

  /**
   * One call with retries and fallbacks. Returns the chain's answer; throws UpstreamsFailed when none gave one.
   *
   * Keeper and indexer calls wait for capacity on each upstream in rank order, so they stay on the primary
   * (archive state, real log timestamps) whenever it can serve them. Probe and API calls first take whichever
   * upstream has capacity right now, so a saturated primary costs a user no latency, and only then wait.
   */
  async request(method: string, params: readonly unknown[], o: CallOptions): Promise<RpcAnswer> {
    const ranked = this.#ranked(o.only, true, o.prefer);
    if (ranked.length === 0) throw new UpstreamsFailed(method, [{ upstream: o.only ?? "-", kind: "ineligible", detail: "no such upstream" }]);
    // a reserved upstream (the deep archive) that is resting after a fault (a quota or auth refusal) is not asked again
    // until its rest is over: its free quota is spent only when it can answer
    if (o.only !== undefined && ranked[0]!.spec.reserved && ranked[0]!.downUntil > this.#now()) {
      throw new UpstreamsFailed(method, [{ upstream: o.only, kind: "busy", detail: `resting until ${new Date(ranked[0]!.downUntil).toISOString()}` }]);
    }
    const attempts: Attempt[] = [];
    const eligible: UpstreamState[] = [];
    for (const u of ranked) {
      const why = ineligible(u.spec, method, params);
      if (why) attempts.push({ upstream: u.spec.name, kind: "ineligible", detail: why });
      else eligible.push(u);
    }
    const wait = o.maxWaitMs ?? this.#maxWait[o.priority];
    const last = eligible[eligible.length - 1];
    const waitOn = (u: UpstreamState, w: number) => (w > 0 && o.priority === "prover" && u === last && !u.spec.reserved ? Math.max(w, this.#maxWait.prover) : w);
    const spill = o.only === undefined && (o.priority === "probe" || o.priority === "api");
    const tried = new Map<UpstreamState, number>();
    let pending = eligible;
    for (const maxWaitMs of spill ? [0, wait] : [wait]) {
      const busy: UpstreamState[] = [];
      for (const u of pending) {
        // the primary gets two real tries with a breath between, the rest one each
        const allowed = (u === eligible[0] ? Math.max(1, o.primaryTries ?? 2) : 1) - (tried.get(u) ?? 0);
        for (let i = 0; i < allowed; i++) {
          const out = await this.#attempt(u, method, params, o, waitOn(u, maxWaitMs));
          if (out.ok) return out.answer;
          attempts.push(out.fault);
          if (out.fault.kind === "busy") {
            busy.push(u);
            break;
          }
          tried.set(u, (tried.get(u) ?? 0) + 1);
          if (out.fault.status === 429) break; // throttled: the next upstream, not a second try here
          if (i + 1 < allowed) await sleep(this.#breathMs, o.signal);
        }
      }
      pending = busy;
      if (pending.length === 0) break;
    }
    throw new UpstreamsFailed(method, attempts);
  }

  status(): UpstreamStatus[] {
    const now = this.#now();
    return this.#ups.map((u) => {
      const s = u.limiter.stats();
      return {
        name: u.spec.name,
        state: u.downUntil > now ? "down" : this.#lagging(u, now) ? "lagging" : "up",
        head: u.head?.block ?? null,
        headAgeMs: u.head ? now - u.head.at : null,
        queued: s.queued,
        inFlight: s.inFlight,
        calls: u.calls,
        faults: u.faults,
      };
    });
  }

  #ranked(only: string | undefined, probe: boolean, prefer?: readonly string[]): UpstreamState[] {
    if (only !== undefined) return this.#ups.filter((u) => u.spec.name === only);
    if (probe) this.#maybeProbe();
    const now = this.#now();
    const up: UpstreamState[] = [];
    const lagging: UpstreamState[] = [];
    const down: UpstreamState[] = [];
    // the preferred ones first (in their order), then the configured order; a reserved upstream only by name
    const rank = (u: UpstreamState) => {
      const i = prefer?.indexOf(u.spec.name) ?? -1;
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const order = this.#ups.filter((u) => !u.spec.reserved).map((u, i) => ({ u, i })).sort((a, b) => rank(a.u) - rank(b.u) || a.i - b.i).map((x) => x.u);
    for (const u of order) (u.downUntil > now ? down : this.#lagging(u, now) ? lagging : up).push(u);
    // a lagging upstream keeps its turn just after every caught-up one; a resting one goes last but is still tried
    return [...up, ...lagging, ...down];
  }

  /** Whether an upstream of this name is configured (a reserved one included). */
  has(name: string): boolean {
    return this.#ups.some((u) => u.spec.name === name);
  }

  /** The highest fresh head that another upstream's fresh head confirms (within LAG_BLOCKS), or null when none is. */
  #freshest(now: number): number | null {
    const heads = this.#ups.filter((u) => !u.spec.reserved && u.head && now - u.head.at < HEAD_FRESH_MS).map((u) => u.head!.block);
    let top: number | null = null;
    heads.forEach((h, i) => {
      if (heads.some((o, j) => j !== i && Math.abs(o - h) <= LAG_BLOCKS) && (top === null || h > top)) top = h;
    });
    return top;
  }

  #lagging(u: UpstreamState, now: number): boolean {
    if (!u.head || now - u.head.at >= HEAD_FRESH_MS) return false;
    const top = this.#freshest(now);
    return top !== null && Math.abs(top - u.head.block) > LAG_BLOCKS;
  }

  /** At most every probeIntervalMs, ask every upstream for its head, using only spare probe-priority capacity. */
  #maybeProbe() {
    if (this.#probeMs <= 0) return;
    const now = this.#now();
    if (now - this.#probedAt < this.#probeMs) return;
    this.#probedAt = now;
    for (const u of this.#ups) {
      if (u.spec.reserved) continue;
      const release = u.limiter.tryAcquire("probe");
      if (!release) continue;
      void this.#post(u, "eth_blockNumber", [], { priority: "probe", timeoutMs: 1_500 }, true)
        .catch(() => undefined)
        .finally(release);
    }
  }

  async #attempt(u: UpstreamState, method: string, params: readonly unknown[], o: CallOptions, maxWaitMs: number): Promise<Outcome> {
    const logs = method === "eth_getLogs";
    if (logs && u.spec.maxLogAddresses) {
      const addresses = filterAddresses(params);
      if (addresses && addresses.length > u.spec.maxLogAddresses) return this.#splitAddresses(u, params, addresses, o, maxWaitMs);
    }
    let release: () => void;
    try {
      release = await u.limiter.acquire(o.priority, { logs, maxWaitMs, signal: o.signal });
    } catch (err) {
      if (o.signal?.aborted) throw o.signal.reason;
      return { ok: false, fault: { upstream: u.spec.name, kind: "busy", detail: errorMessage(err) } };
    }
    try {
      return await this.#post(u, method, params, o, false);
    } finally {
      release();
    }
  }

  /** PublicNode takes at most 10 addresses per log filter: query them in groups and merge. */
  async #splitAddresses(u: UpstreamState, params: readonly unknown[], addresses: string[], o: CallOptions, maxWaitMs: number): Promise<Outcome> {
    const max = u.spec.maxLogAddresses ?? addresses.length;
    const filter = params[0] as Record<string, unknown>;
    const merged: unknown[] = [];
    for (let i = 0; i < addresses.length; i += max) {
      // after the first group, wait for capacity: a half-read filter is wasted work
      const out = await this.#attempt(u, "eth_getLogs", [{ ...filter, address: addresses.slice(i, i + max) }], o, i === 0 ? maxWaitMs : this.#maxWait[o.priority]);
      if (!out.ok || "error" in out.answer) return out;
      if (!Array.isArray(out.answer.result)) return { ok: false, fault: this.#fault(u, "bad-response", "log result is not an array", {}) };
      merged.push(...out.answer.result);
    }
    return { ok: true, answer: { via: u.spec.name, result: sortLogs(merged) } };
  }

  async #post(u: UpstreamState, method: string, params: readonly unknown[], o: CallOptions, probe: boolean): Promise<Outcome> {
    u.calls++;
    const timeoutMs = o.timeoutMs ?? (method === "eth_getLogs" ? u.spec.logsTimeoutMs : u.spec.timeoutMs);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
    const fault = (kind: FaultKind, detail: string, extra: { status?: number; code?: number; rest?: boolean } = {}): Outcome => ({
      ok: false,
      fault: this.#fault(u, kind, detail, { ...extra, rest: !probe && extra.rest !== false }),
    });
    let res: Response;
    let text: string;
    try {
      res = await this.#fetch(u.spec.url.reveal(), {
        method: "POST",
        headers: u.spec.headers ? { ...this.#headers, ...Object.fromEntries(Object.entries(u.spec.headers).map(([k, v]) => [k, v.reveal()])) } : this.#headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#id, method, params }),
        signal,
        // a header carrying a key goes to its upstream's URL only: a redirect elsewhere is a fault, never followed with it
        ...(u.spec.headers ? { redirect: "error" as const } : {}),
      });
      if (res.status === 429) {
        const wait = retryAfterMs(res.headers.get("retry-after"));
        u.limiter.pause(this.#now() + wait);
        void res.body?.cancel().catch(() => undefined);
        return fault("http", `HTTP 429, resting ${wait} ms`, { status: 429, rest: false });
      }
      text = await res.text();
    } catch (err) {
      if (o.signal?.aborted) throw o.signal.reason;
      if (timeout.aborted) return fault("timeout", `no answer within ${timeoutMs} ms`);
      return fault("transport", errorMessage(err));
    }
    // an upstream's own auth or quota failure is not an answer to the caller
    if (res.status === 401 || res.status === 403 || res.status >= 500) return fault("http", `HTTP ${res.status}`, { status: res.status });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return fault("bad-response", `HTTP ${res.status}, body is not JSON`, { status: res.status });
    }
    if (!isRpcResponse(body)) return fault("bad-response", `HTTP ${res.status}, not a JSON-RPC response`, { status: res.status });
    if (body.error !== undefined && body.error !== null) {
      const error = rpcError(body.error);
      if (this.#faults(error, method)) return fault("rpc", `${error.code}: ${error.message.slice(0, 200)}`, { code: error.code });
      if (!probe) this.#ok(u);
      return { ok: true, answer: { via: u.spec.name, error } };
    }
    if (!("result" in body)) return fault("bad-response", "no result");
    if (method === "eth_blockNumber") {
      const head = quantity(body.result);
      if (head !== null) u.head = { block: head, at: this.#now() };
    }
    if (!probe) this.#ok(u);
    return { ok: true, answer: { via: u.spec.name, result: body.result } };
  }

  #fault(u: UpstreamState, kind: FaultKind, detail: string, extra: { status?: number; code?: number; rest?: boolean }): Attempt {
    u.faults++;
    if (extra.rest !== false && kind !== "busy") {
      u.failures++;
      // a reserved upstream (the deep archive's free quota) rests after its first fault
      if (u.failures >= (u.spec.reserved ? 1 : DOWN_AFTER)) {
        const wasUp = u.downUntil <= this.#now();
        const ms = Math.min(DOWN_MAX_MS, DOWN_BASE_MS * 2 ** (u.failures - (u.spec.reserved ? 1 : DOWN_AFTER)));
        u.downUntil = this.#now() + ms;
        if (wasUp) this.#log.warn("upstream resting", { upstream: u.spec.name, faults: u.failures, rest_s: ms / 1000, last: kind });
      }
    }
    return { upstream: u.spec.name, kind, detail, ...(extra.status ? { status: extra.status } : {}), ...(extra.code !== undefined ? { code: extra.code } : {}) };
  }

  #ok(u: UpstreamState) {
    if (u.failures >= DOWN_AFTER) this.#log.info("upstream recovered", { upstream: u.spec.name });
    u.failures = 0;
    u.downUntil = 0;
  }
}

/** Why an upstream cannot take this call as it stands, or null. */
function ineligible(spec: UpstreamSpec, method: string, params: readonly unknown[]): string | null {
  if (method !== "eth_getLogs") return null;
  const filter = params[0];
  if (!filter || typeof filter !== "object") return null; // malformed: let the upstream answer it
  const f = filter as Record<string, unknown>;
  if (typeof f.blockHash === "string") return null;
  const from = quantity(f.fromBlock);
  const to = quantity(f.toBlock);
  if (from === null || to === null) return "range: eth_getLogs needs numeric fromBlock and toBlock";
  const span = to - from + 1;
  if (span > spec.maxLogSpan) return `span ${span} > ${spec.maxLogSpan}`;
  return null;
}

function filterAddresses(params: readonly unknown[]): string[] | null {
  const f = params[0];
  if (!f || typeof f !== "object") return null;
  const a = (f as { address?: unknown }).address;
  if (!Array.isArray(a)) return null;
  return [...new Set(a.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()))];
}

function isRpcResponse(body: unknown): body is { result?: unknown; error?: unknown } {
  return !!body && typeof body === "object" && !Array.isArray(body) && ("result" in body || "error" in body);
}

function rpcError(e: unknown): JsonRpcErrorObject {
  const o = (e && typeof e === "object" ? e : {}) as { code?: unknown; message?: unknown; data?: unknown };
  const code = typeof o.code === "number" && Number.isInteger(o.code) ? o.code : -32603;
  const message = typeof o.message === "string" ? o.message.slice(0, 2_000) : "upstream error";
  return o.data === undefined ? { code, message } : { code, message, data: o.data };
}

/** Retry-After in seconds or as an HTTP date, clamped to 0.25–60 s; 1 s when absent. */
export function retryAfterMs(header: string | null, now = Date.now()): number {
  let ms = 1_000;
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) ms = secs * 1000;
    else {
      const at = Date.parse(header);
      if (Number.isFinite(at)) ms = at - now;
    }
  }
  return Math.min(60_000, Math.max(250, Math.round(ms)));
}

/** Logs in chain order: block number, then log index. */
export function sortLogs<T>(logs: T[]): T[] {
  const key = (l: unknown, k: "blockNumber" | "logIndex") => {
    const v = (l as Record<string, unknown> | null)?.[k];
    return typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v) ? BigInt(v) : -1n;
  };
  return logs.sort((a, b) => {
    const d = key(a, "blockNumber") - key(b, "blockNumber") || key(a, "logIndex") - key(b, "logIndex");
    return d < 0n ? -1 : d > 0n ? 1 : 0;
  });
}
