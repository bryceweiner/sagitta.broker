// Fake upstreams for the box tests: real Bun.serve servers on 127.0.0.1 with random ports. They record what they
// receive, so tests can assert limits, headers and routing. Nothing here talks to a real network.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, type UpstreamSpec } from "../src/rpc/upstreams";
import { Secret } from "../src/secret";

export type RpcReply = { result: unknown } | { error: { code: number; message: string; data?: unknown } } | Response;
export type RpcHandler = (method: string, params: unknown[], req: Request) => RpcReply | Promise<RpcReply>;

export interface RecordedCall {
  method: string;
  params: unknown[];
  userAgent: string | null;
  search: string;
  batch: boolean;
}

export interface FakeRpc {
  url: string;
  calls: RecordedCall[];
  /** Highest number of eth_getLogs in flight at once. */
  maxLogsInFlight: number;
  handle: RpcHandler;
  methods(): string[];
  stop(): void;
}

const ok = (result: unknown): RpcReply => ({ result });

/** Default answers: chain id 4663, a head at 0x1000, logs echoing their range, a revert for eth_call to 0xdead. */
export const defaultHandler: RpcHandler = (method, params) => {
  switch (method) {
    case "eth_chainId":
      return ok("0x1237");
    case "eth_blockNumber":
      return ok("0x1000");
    case "eth_getBalance":
      return ok("0xde0b6b3a7640000");
    case "eth_getLogs": {
      const f = params[0] as { fromBlock: string; toBlock: string };
      return ok([{ blockNumber: f.fromBlock, logIndex: "0x0", address: "0x0000000000000000000000000000000000000001" }]);
    }
    case "eth_call":
      return ok(`0x${"0".repeat(63)}1`);
    case "eth_sendRawTransaction":
      return ok(`0x${"ab".repeat(32)}`);
    default:
      return ok(null);
  }
};

/** The default answers as Elysium's node gives them: chain id 99901 (the box's chain on every production box). */
export const elysiumHandler: RpcHandler = (method, params, req) => (method === "eth_chainId" ? ok("0x1863d") : defaultHandler(method, params, req));

export function fakeRpc(handler: RpcHandler = defaultHandler, opts: { delayMs?: number; rejectBatches?: boolean } = {}): FakeRpc {
  let logsInFlight = 0;
  const fake: FakeRpc = {
    url: "",
    calls: [],
    maxLogsInFlight: 0,
    handle: handler,
    methods: () => fake.calls.map((c) => c.method),
    stop: () => server.stop(true),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as unknown;
      const search = new URL(req.url).search;
      if (Array.isArray(body)) {
        fake.calls.push({ method: "(batch)", params: body, userAgent: req.headers.get("user-agent"), search, batch: true });
        if (opts.rejectBatches) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "batch size 1" } });
      }
      const call = body as { id: number; method: string; params: unknown[] };
      fake.calls.push({ method: call.method, params: call.params, userAgent: req.headers.get("user-agent"), search, batch: false });
      const logs = call.method === "eth_getLogs";
      if (logs) fake.maxLogsInFlight = Math.max(fake.maxLogsInFlight, ++logsInFlight);
      try {
        if (opts.delayMs) await Bun.sleep(opts.delayMs);
        const reply = await fake.handle(call.method, call.params ?? [], req);
        if (reply instanceof Response) return reply;
        return Response.json({ jsonrpc: "2.0", id: call.id, ...reply });
      } finally {
        if (logs) logsInFlight--;
      }
    },
  });
  fake.url = `http://127.0.0.1:${server.port}/`;
  return fake;
}

/** An upstream spec for tests: generous limits unless overridden, so only the behaviour under test shows. */
export function spec(name: string, url: string, overrides: Partial<UpstreamSpec> = {}): UpstreamSpec {
  return {
    ...LIMITS.official,
    name,
    url: new Secret(url),
    ratePerSec: 1_000,
    burst: 1_000,
    maxInFlight: 64,
    maxLogsInFlight: 64,
    timeoutMs: 2_000,
    logsTimeoutMs: 2_000,
    ...overrides,
  };
}

export interface TelegramMessage {
  token: string;
  chatId: string;
  text: string;
  at: number;
}

export interface FakeTelegram {
  url: string;
  messages: TelegramMessage[];
  /** Replace to script replies: return a Response to override the default `{ ok: true }`. */
  reply: (n: number) => Response | null;
  stop(): void;
}

export function fakeTelegram(): FakeTelegram {
  let n = 0;
  const fake: FakeTelegram = { url: "", messages: [], reply: () => null, stop: () => server.stop(true) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const m = /^\/bot([^/]+)\/sendMessage$/.exec(new URL(req.url).pathname);
      if (!m || req.method !== "POST") return new Response("not found", { status: 404 });
      const body = (await req.json()) as { chat_id: string; text: string };
      const scripted = fake.reply(++n);
      if (scripted) return scripted;
      fake.messages.push({ token: m[1] ?? "", chatId: String(body.chat_id), text: body.text, at: Date.now() });
      return Response.json({ ok: true, result: { message_id: n } });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  return fake;
}

export interface FakeHttpLog {
  url: string;
  hits: { method: string; path: string; body: string; userAgent: string | null }[];
  status: number;
  stop(): void;
}

/** Records every request (Healthchecks pings) and answers with `status`. */
export function fakeHttpLog(): FakeHttpLog {
  const fake: FakeHttpLog = { url: "", hits: [], status: 200, stop: () => server.stop(true) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      fake.hits.push({ method: req.method, path: new URL(req.url).pathname, body: await req.text(), userAgent: req.headers.get("user-agent") });
      return new Response("OK", { status: fake.status });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  return fake;
}

export interface FakeS3 {
  url: string;
  objects: Map<string, Uint8Array>;
  requests: { method: string; path: string; signed: boolean }[];
  failPuts: boolean;
  stop(): void;
}

/** A path-style S3 endpoint with just PUT and HEAD, enough for Bun's S3Client write() and stat(). */
export function fakeS3(): FakeS3 {
  const fake: FakeS3 = { url: "", objects: new Map(), requests: [], failPuts: false, stop: () => server.stop(true) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      fake.requests.push({ method: req.method, path, signed: (req.headers.get("authorization") ?? "").startsWith("AWS4-HMAC-SHA256") });
      if (req.method === "PUT") {
        if (fake.failPuts) return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
        fake.objects.set(path, new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { status: 200, headers: { etag: '"fake"' } });
      }
      if (req.method === "HEAD") {
        const o = fake.objects.get(path);
        if (!o) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: { "content-length": String(o.byteLength), etag: '"fake"', "last-modified": new Date().toUTCString(), "content-type": "application/gzip" },
        });
      }
      return new Response(null, { status: 405 });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  return fake;
}

/** A fresh temporary directory, and a function that removes it. */
export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "sagitta-box-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Collects log lines. */
export function captureLog(): { lines: string[]; sink: (line: string) => void } {
  const lines: string[] = [];
  return { lines, sink: (line) => lines.push(line) };
}

/** Waits until `check` passes or `timeoutMs` elapses. */
export async function eventually(check: () => boolean, timeoutMs = 3_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(stepMs);
  }
}

/**
 * A manual clock: `now` and timers that move only when the test calls `advance`, so nothing waits on real time. Timers
 * fire in deadline order (then in the order they were set), each with `now` at its own deadline.
 */
export interface ManualClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(handle: unknown): void;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Moves time forward by `ms`, firing every timer that falls due on the way. */
  advance(ms: number): void;
  /** Timers set and not yet fired or cleared. */
  readonly waiting: number;
}

export function manualClock(start = 1_000_000): ManualClock {
  let t = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: ManualClock = {
    now: () => t,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          clock.clearTimeout(id);
          reject(signal?.reason);
        };
        const id = clock.setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    advance(ms) {
      const end = t + Math.max(0, ms);
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const e of timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
    get waiting() {
      return timers.size;
    },
  };
  return clock;
}

// Shapes only: these look like real values but are not anyone's credentials.
export const FAKE = {
  orbitflareKey: "test-orbitflare-key-0123456789",
  telegramToken: "123456789:AAtest-token-abcdefghijklmnopqrstu",
  hcUuid: "0b5c3a4e-1d2f-4a6b-9c8d-7e6f5a4b3c2d",
  r2KeyId: "test-r2-access-key-id",
  r2Secret: "test-r2-secret-access-key-0123456789abcdef",
  accountId: "0123456789abcdef0123456789abcdef",
} as const;
