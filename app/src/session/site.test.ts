// The page's site session (./site.ts): the first token (Turnstile, then POST /api/session), the header on the data
// client's calls, the first polls waiting for it, a new token before expiry and on the API's refresh hint, and a page
// that carries on without one when Turnstile fails or the API gives none. Turnstile, fetch, storage and timers are
// fakes; nothing reaches a network.
import { afterEach, describe, expect, test } from "bun:test";
import { ApiClient } from "../data/api";
import { pollLoop } from "../lib/poll";
import { resetRateLimitPause } from "../lib/backoff";
import { REFRESH_BEFORE_MS, SiteSession, type SiteShare, type SiteStorage } from "./site";

const API = "https://api.example";
const T0 = 1_793_793_600_000;

afterEach(resetRateLimitPause);

type Call = { url: string; method: string; site: string | null; body: string | null };

/** A clock, a scheduler the test runs by hand, a storage, a Turnstile and an API, all fake. */
function rig(o: { turnstile?: () => Promise<string>; session?: (n: number) => Response; answer?: (url: string) => Response; storage?: SiteStorage } = {}) {
  let now = T0;
  const timers: { fn: () => void; at: number; live: boolean }[] = [];
  const calls: Call[] = [];
  let minted = 0;
  let turnstiles = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, method: init?.method ?? "GET", site: headers.get("x-sagitta-site"), body: typeof init?.body === "string" ? init.body : null });
    if (url === `${API}/api/session`) {
      minted++;
      return o.session ? o.session(minted) : Response.json({ token: `tok${minted}`, expires_at: Math.floor(now / 1000) + 1_800, ttl_s: 1_800, limit: 1_500, window_s: 60 });
    }
    if (o.answer) return o.answer(url);
    return Response.json({ hypeUsd: 3_000, at: now });
  };
  const store = new Map<string, string>();
  const storage: SiteStorage = o.storage ?? { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) };
  const s = new SiteSession({
    api: API,
    turnstile:
      o.turnstile ??
      (async () => {
        turnstiles++;
        return `turnstile-${turnstiles}`;
      }),
    fetch,
    storage,
    tabStorage: storage,
    now: () => now,
    schedule: (fn, ms) => {
      const t = { fn, at: now + ms, live: true };
      timers.push(t);
      return () => void (t.live = false);
    },
  });
  /** Moves the clock and runs every timer that falls due, in order. */
  const advance = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      next.live = false;
      next.fn();
      await settle();
    }
    now = until;
  };
  const jump = (ms: number) => void (now += ms);
  return { s, calls, store, advance, jump, timers: () => timers.filter((t) => t.live).map((t) => t.at - now), turnstiles: () => turnstiles, minted: () => minted, now: () => now };
}

/** Lets pending promise chains run. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const refresh = (status = 200) => new Response(JSON.stringify({ hypeUsd: 3_000, at: 0 }), { status, headers: { "x-sagitta-site": "refresh", "content-type": "application/json" } });

describe("the first token", () => {
  test("Turnstile, then POST /api/session with its token and no site header; then every call carries the site token", async () => {
    const r = rig();
    expect(r.s.status).toBe("idle");
    expect(r.s.token()).toBeNull();
    r.s.start();
    expect(r.s.status).toBe("pending");
    await r.s.ready();
    expect(r.s.status).toBe("ready");
    expect(r.calls).toEqual([{ url: `${API}/api/session`, method: "POST", site: null, body: JSON.stringify({ turnstile: "turnstile-1" }) }]);
    expect(r.s.headers()).toEqual({ "X-Sagitta-Site": "tok1" });
    // the data client: every GET carries it
    const api = new ApiClient(API, null, r.s.fetch);
    await api.price();
    expect(r.calls.at(-1)).toMatchObject({ url: `${API}/api/price`, method: "GET", site: "tok1" });
    // kept for the tab's reloads
    expect(JSON.parse(r.store.get(`sagitta:site:${API}`)!)).toEqual({ token: "tok1", expiresAt: T0 + 1_800_000, mintedAt: T0 });
    expect(r.turnstiles()).toBe(1);
  });

  test("calls made before the token wait for it, then carry it", async () => {
    let pass!: (t: string) => void;
    const r = rig({ turnstile: () => new Promise((resolve) => (pass = resolve)) });
    r.s.start();
    const early = r.s.fetch(`${API}/api/price`);
    await settle();
    expect(r.calls).toEqual([]);
    pass("t");
    await early;
    expect(r.calls.map((c) => `${c.method} ${c.url.slice(API.length)} ${c.site}`)).toEqual(["POST /api/session null", "GET /api/price tok1"]);
  });

  test("but only for 8 seconds: a Turnstile that never answers leaves the page on the budget without a key", async () => {
    const r = rig({ turnstile: () => new Promise(() => {}) });
    r.s.start();
    let done = false;
    const early = r.s.fetch(`${API}/api/price`).then(() => (done = true));
    await r.advance(7_999);
    expect(done).toBe(false);
    await r.advance(1);
    await early;
    expect(r.calls).toEqual([{ url: `${API}/api/price`, method: "GET", site: null, body: null }]);
  });

  test("a session that never started (the mock board, the unit tests) waits for nothing and sends nothing", async () => {
    const r = rig();
    await r.s.ready();
    await r.s.fetch(`${API}/api/price`);
    expect(r.calls).toEqual([{ url: `${API}/api/price`, method: "GET", site: null, body: null }]);
    expect(r.turnstiles()).toBe(0);
  });

  test("a token cached by this tab is used without Turnstile; one about to end is not", async () => {
    const r = rig();
    r.store.set(`sagitta:site:${API}`, JSON.stringify({ token: "cached", expiresAt: T0 + 10 * 60_000 }));
    r.s.start();
    await r.s.ready();
    expect(r.s.token()).toBe("cached");
    expect(r.turnstiles()).toBe(0);
    const old = rig();
    old.store.set(`sagitta:site:${API}`, JSON.stringify({ token: "stale", expiresAt: T0 + 10_000 }));
    old.s.start();
    await old.s.ready();
    expect(old.s.token()).toBe("tok1");
    const junk = rig();
    junk.store.set(`sagitta:site:${API}`, "{not json");
    junk.s.start();
    await junk.s.ready();
    expect(junk.s.token()).toBe("tok1");
  });

  test("storage that throws (private mode, blocked) costs nothing: memory is enough", async () => {
    const boom = () => {
      throw new Error("denied");
    };
    const r = rig({ storage: { getItem: boom, setItem: boom, removeItem: boom } });
    r.s.start();
    await r.s.ready();
    expect(r.s.token()).toBe("tok1");
  });
});

describe("a new token", () => {
  test("five minutes before the old one ends, from a new Turnstile run", async () => {
    const r = rig();
    r.s.start();
    await r.s.ready();
    expect(r.timers()).toContain(1_800_000 - REFRESH_BEFORE_MS);
    await r.advance(1_800_000 - REFRESH_BEFORE_MS);
    expect(r.turnstiles()).toBe(2);
    expect(r.s.token()).toBe("tok2");
    expect(r.s.status).toBe("ready");
  });

  test("its life is counted on the page's clock from ttl_s, whatever the server's clock says", async () => {
    const r = rig({ session: (n) => Response.json({ token: `tok${n}`, expires_at: 100, ttl_s: 1_800, limit: 1_500, window_s: 60 }) });
    r.s.start();
    await r.s.ready();
    expect(r.s.token()).toBe("tok1");
  });

  test("a token that ran out while the tab slept is not sent, and a new one is asked for", async () => {
    const r = rig();
    r.s.start();
    await r.s.ready();
    // asleep: the clock moves, no timer runs
    r.jump(1_800_000);
    expect(r.s.token()).toBeNull();
    await settle();
    expect(r.s.token()).toBe("tok2");
  });

  test("on the API's refresh hint, for a token that has worked a while: a new one at once; a stale hint is ignored", async () => {
    let hint = false;
    const r = rig({ answer: () => (hint ? refresh() : Response.json({ hypeUsd: 3_000, at: 0 })) });
    r.s.start();
    await r.s.ready();
    await r.advance(5 * 60_000);
    hint = true;
    await r.s.fetch(`${API}/api/price`);
    await settle();
    expect(r.minted()).toBe(2);
    expect(r.s.token()).toBe("tok2");
    hint = false;
    await r.s.fetch(`${API}/api/price`);
    expect(r.calls.at(-1)!.site).toBe("tok2");
    // a late answer to a call that carried tok1 changes nothing now
    r.s.note(refresh(), "tok1");
    await settle();
    expect(r.minted()).toBe(2);
    expect(r.s.token()).toBe("tok2");
  });

  test("a hint within a minute of the token is a failure: backed off, and from the second in a row the notice shows", async () => {
    const r = rig({ answer: () => refresh() });
    r.s.start();
    await r.s.ready();
    await r.s.fetch(`${API}/api/price`); // tok1 refused at once
    await settle();
    expect(r.minted()).toBe(1);
    expect(r.s.token()).toBeNull();
    expect(r.s.state).toEqual({ status: "pending", reason: null });
    expect(r.timers()).toEqual([60_000]);
    await r.advance(60_000); // tok2
    expect(r.minted()).toBe(2);
    await r.s.fetch(`${API}/api/price`); // refused at once again
    await settle();
    expect(r.s.state).toEqual({ status: "off", reason: "unknown" });
    // the backoff kept growing through the mint in between
    expect(r.timers()).toEqual([120_000]);
    await r.advance(120_000); // tok3: held and sent, but the notice stays until one works for a minute
    expect(r.s.token()).toBe("tok3");
    expect(r.s.status).toBe("off");
  });

  test("a network whose calls leave by several addresses: at most a handful of sessions in 10 minutes", async () => {
    // every call that carries a token comes back refused: the API sees another address than the one that asked
    const r = rig({ answer: () => refresh() });
    r.s.start();
    await r.s.ready();
    for (let t = 0; t < 600_000; t += 10_000) {
      await r.s.fetch(`${API}/api/price`); // a poll every 10 s
      await settle();
      await r.advance(10_000);
    }
    expect(r.minted()).toBeLessThanOrEqual(4);
    expect(r.s.state).toEqual({ status: "off", reason: "unknown" });
    // calls without a token went on: the page kept reading
    expect(r.calls.filter((c) => c.url.endsWith("/api/price") && c.site === null).length).toBeGreaterThan(50);
  });

  test("a token that works for a minute ends the run: the notice goes, and the backoff starts over", async () => {
    let refuse = true;
    const r = rig({ answer: () => (refuse ? refresh() : Response.json({ hypeUsd: 3_000, at: 0 })) });
    r.s.start();
    await r.s.ready();
    for (let i = 0; i < 2; i++) {
      await r.s.fetch(`${API}/api/price`);
      await settle();
      await r.advance(r.timers()[0]!);
    }
    expect(r.s.status).toBe("off");
    refuse = false;
    await r.s.fetch(`${API}/api/price`);
    expect(r.s.status).toBe("off"); // not yet a minute old
    await r.advance(60_000);
    await r.s.fetch(`${API}/api/price`);
    expect(r.s.state).toEqual({ status: "ready", reason: null });
    // a later refusal of an old token asks again at once
    refuse = true;
    await r.advance(60_000);
    const before = r.minted();
    await r.s.fetch(`${API}/api/price`);
    await settle();
    expect(r.minted()).toBe(before + 1);
  });
});

describe("without a token", () => {
  test("Turnstile blocked: the page goes on without one, says so, and tries again later", async () => {
    let blocked = true;
    const r = rig({ turnstile: async () => (blocked ? Promise.reject(new Error("Turnstile's script was blocked")) : "ok") });
    const seen: string[] = [];
    r.s.subscribe(() => seen.push(r.s.status));
    r.s.start();
    await r.s.ready();
    expect(r.s.status).toBe("off");
    await r.s.fetch(`${API}/api/price`);
    expect(r.calls).toEqual([{ url: `${API}/api/price`, method: "GET", site: null, body: null }]);
    expect(r.timers()).toEqual([60_000]);
    blocked = false;
    await r.advance(60_000);
    expect(r.s.status).toBe("ready");
    expect(seen).toEqual(["pending", "off", "pending", "ready"]);
  });

  test("the API refuses (403) or is down (503 with Retry-After): off, retried after the longer of its wait and the backoff", async () => {
    const r = rig({ session: () => new Response(JSON.stringify({ error: "site sessions are off on this server" }), { status: 503, headers: { "retry-after": "600", "content-type": "application/json" } }) });
    r.s.start();
    await r.s.ready();
    expect(r.s.status).toBe("off");
    expect(r.timers()).toEqual([600_000]);
    const f = rig({ session: () => new Response(JSON.stringify({ error: "the site check failed" }), { status: 403 }) });
    f.s.start();
    await f.s.ready();
    expect(f.s.status).toBe("off");
    expect(f.timers()).toEqual([60_000]);
    // the backoff doubles, to 15 minutes at most
    await f.advance(60_000);
    expect(f.timers()).toEqual([120_000]);
    for (let i = 0; i < 6; i++) await f.advance(f.timers()[0]!);
    expect(f.timers()).toEqual([900_000]);
  });

  test("why it is off: Turnstile did not run, the server issues no sessions, a passing failure, or unknown", async () => {
    const off = async (o: Parameters<typeof rig>[0]) => {
      const r = rig(o);
      r.s.start();
      await r.s.ready();
      return r.s.state;
    };
    const json = (status: number, error: string, retry?: string) =>
      new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", ...(retry ? { "retry-after": retry } : {}) } });
    expect(await off({ turnstile: () => Promise.reject(new Error("blocked")) })).toEqual({ status: "off", reason: "check" });
    expect(await off({ session: () => json(503, "site sessions are off on this server", "600") })).toEqual({ status: "off", reason: "server" });
    expect(await off({ session: () => json(503, "the site check could not be confirmed with Cloudflare just now: try again shortly", "30") })).toEqual({ status: "off", reason: "temporary" });
    expect(await off({ session: () => json(429, "rate limited", "60") })).toEqual({ status: "off", reason: "temporary" });
    expect(await off({ session: () => json(403, "the site check failed, expired or was used already: run it again") })).toEqual({ status: "off", reason: "unknown" });
    const unreachable = rig({ session: () => Promise.reject(new TypeError("fetch failed")) as never });
    unreachable.s.start();
    await unreachable.s.ready();
    expect(unreachable.s.state).toEqual({ status: "off", reason: "temporary" });
  });

  test("a failed early refresh keeps the token that still works", async () => {
    let fail = false;
    const r = rig({ turnstile: async () => (fail ? Promise.reject(new Error("offline")) : "t") });
    r.s.start();
    await r.s.ready();
    fail = true;
    await r.advance(1_800_000 - REFRESH_BEFORE_MS);
    expect(r.s.status).toBe("ready");
    expect(r.s.token()).toBe("tok1");
  });

  test("the try-again button's refresh runs once even when pressed twice", async () => {
    let n = 0;
    const r = rig({
      turnstile: async () => {
        n++;
        throw new Error("blocked");
      },
    });
    r.s.start();
    await r.s.ready();
    await Promise.all([r.s.refresh(), r.s.refresh()]);
    expect(n).toBe(2);
  });
});

describe("polls", () => {
  test("the first load waits for the site token; a 429 is a pause, not an error", async () => {
    let open!: () => void;
    const ready = new Promise<void>((resolve) => (open = resolve));
    const loads: number[] = [];
    const errors: unknown[] = [];
    const timers: number[] = [];
    const stop = pollLoop({
      load: async () => {
        loads.push(loads.length);
        return 1;
      },
      ready: () => ready,
      every: () => 10_000,
      onData: () => {},
      onError: (e) => errors.push(e),
      schedule: (_fn, ms) => {
        timers.push(ms);
        return () => {};
      },
    });
    await settle();
    expect(loads).toEqual([]);
    open();
    await settle();
    expect(loads).toEqual([0]);
    expect(timers).toEqual([10_000]);
    stop();
    const { ApiError } = await import("@sagitta/api-types");
    const limited = new ApiError("http", 429, "rate limited", `${API}/api/price`);
    limited.retryAfterS = 30;
    const errs: unknown[] = [];
    const stop2 = pollLoop({ load: () => Promise.reject(limited), ready: async () => {}, every: () => 10_000, onData: () => {}, onError: (e) => errs.push(e), schedule: () => () => {} });
    await settle();
    expect(errs).toEqual([]);
    stop2();
    expect(errors).toEqual([]);
  });

  test("stopped before the token arrives: no load at all", async () => {
    let open!: () => void;
    const ready = new Promise<void>((resolve) => (open = resolve));
    let loads = 0;
    const stop = pollLoop({ load: async () => ++loads, ready: () => ready, every: () => 10_000, onData: () => {}, onError: () => {}, schedule: () => () => {} });
    stop();
    open();
    await settle();
    expect(loads).toBe(0);
  });
});

/**
 * Several tabs of the site in one browser: one clock and scheduler, one API, a message bus between the tabs standing in
 * for the BroadcastChannel, and one localStorage, or none (storage blocked).
 */
function browser(o: { storage?: boolean; answer?: (url: string) => Response } = {}) {
  let now = T0;
  const timers: { fn: () => void; at: number; live: boolean }[] = [];
  let minted = 0;
  let turnstiles = 0;
  const listeners = new Set<{ tab: number; fn: (m: unknown) => void }>();
  const bus = (tab: number): SiteShare => ({
    // delivered later and as a copy, as a channel delivers
    post: (m) => {
      for (const l of listeners) if (l.tab !== tab) queueMicrotask(() => l.fn(structuredClone(m)));
    },
    listen: (fn) => {
      const l = { tab, fn };
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  });
  const store = new Map<string, string>();
  const storage: SiteStorage | null = o.storage === false ? null : { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) };
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url === `${API}/api/session`) {
      minted++;
      return Response.json({ token: `tok${minted}`, expires_at: Math.floor(now / 1000) + 1_800, ttl_s: 1_800, limit: 1_500, window_s: 60 });
    }
    return o.answer ? o.answer(url) : Response.json({ hypeUsd: 3_000, at: now });
  };
  let tabs = 0;
  const tabStore = (): SiteStorage | null => {
    if (o.storage === false) return null;
    const m = new Map<string, string>();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
  };
  const open = (turnstile?: () => Promise<string>) =>
    new SiteSession({
      api: API,
      turnstile: turnstile ?? (async () => `turnstile-${++turnstiles}`),
      fetch,
      storage,
      tabStorage: tabStore(),
      share: bus(++tabs),
      now: () => now,
      schedule: (fn, ms) => {
        const t = { fn, at: now + ms, live: true };
        timers.push(t);
        return () => void (t.live = false);
      },
    });
  const advance = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      next.live = false;
      next.fn();
      await settle();
    }
    now = until;
  };
  /** A message on the channel from outside every tab. */
  const send = (m: unknown) => {
    for (const l of listeners) queueMicrotask(() => l.fn(m));
  };
  return { open, advance, send, minted: () => minted, turnstiles: () => turnstiles };
}

describe("the site's other tabs", () => {
  test("a new tab starts at once with another tab's token, and uses its own once it has it: each tab keeps its own budget", async () => {
    const b = browser();
    const one = b.open();
    one.start();
    await one.ready();
    let pass!: (t: string) => void;
    const two = b.open(() => new Promise((resolve) => (pass = resolve)));
    two.start();
    // no wait: the first tab's token, while this tab's own Turnstile run goes on
    await two.ready();
    expect(two.token()).toBe("tok1");
    expect(two.status).toBe("ready");
    pass("two's");
    await settle();
    expect(two.token()).toBe("tok2");
    // and the first tab keeps its own: one token per tab
    expect(one.token()).toBe("tok1");
    expect(b.minted()).toBe(2);
  });

  test("with storage blocked, a new tab asks the others, starts with an answer, then uses its own", async () => {
    const b = browser({ storage: false });
    const one = b.open();
    one.start();
    await one.ready();
    let pass!: (t: string) => void;
    const two = b.open(() => new Promise((resolve) => (pass = resolve)));
    two.start();
    // the first tab answers the ask before Turnstile does: the wait ends with its token
    await two.ready();
    expect(two.token()).toBe("tok1");
    pass("two's");
    await settle();
    expect(two.token()).toBe("tok2");
    expect(one.token()).toBe("tok1");
  });

  test("a reload of a tab keeps that tab's own token; a tab with its own never takes another's", async () => {
    const b = browser();
    const one = b.open();
    one.start();
    await one.ready();
    const two = b.open();
    two.start();
    await two.ready();
    await settle();
    expect([one.token(), two.token()]).toEqual(["tok1", "tok2"]);
    // two hours of both tabs: each refreshes its own, one token per tab every 25 minutes
    await b.advance(2 * 3_600_000);
    await settle();
    expect(one.token()).not.toBe(two.token());
    expect(b.minted()).toBeLessThanOrEqual(2 + 2 * Math.ceil((2 * 3_600_000) / (1_800_000 - REFRESH_BEFORE_MS)));
  });

  test("a token the API refuses at once is a failure in every tab that used it: no tab asks again at once", async () => {
    // every call that carries a token is refused, in both tabs
    const b = browser({ storage: false, answer: () => refresh() });
    const one = b.open();
    one.start();
    await one.ready();
    const two = b.open();
    two.start();
    await two.ready();
    for (let t = 0; t < 600_000; t += 10_000) {
      await one.fetch(`${API}/api/price`);
      await two.fetch(`${API}/api/price`);
      await settle();
      await b.advance(10_000);
    }
    // one tab alone stays at 4 or fewer (above), so two at about twice that; tabs passing tokens back and forth would loop
    expect(b.minted()).toBeLessThanOrEqual(10);
  });

  test("a message that is no token, an older or used-up one, or any token for a tab with its own, changes nothing", async () => {
    const b = browser({ storage: false });
    const one = b.open();
    one.start();
    await one.ready();
    const junk: unknown[] = [
      null,
      1,
      "x",
      { type: "token" },
      { type: "token", held: { token: 5, expiresAt: T0 + 3_600_000 } },
      { type: "token", held: { token: "nan", expiresAt: Number.NaN } },
      { type: "token", held: { token: "older", expiresAt: T0 + 60_000 } },
      { type: "token", held: { token: "spent", expiresAt: T0 + 10_000 } },
      { type: "token", held: { token: "newer", expiresAt: T0 + 3_600_000, mintedAt: T0 } },
    ];
    for (const m of junk) b.send(m);
    await settle();
    expect(one.token()).toBe("tok1");
  });
});
