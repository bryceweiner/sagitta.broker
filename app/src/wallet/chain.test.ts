// The site's chain transport (./chain.ts): the network's public endpoints in order, the next one at once when one fails,
// and a rest after a rate limit (its Retry-After, else 10 s doubling to 2 minutes) during which no call goes there.
// When every endpoint rests, a read fails fast and asks nobody. fetch and the clock are fakes: nothing reaches a network.
import { afterEach, describe, expect, test } from "bun:test";
import { createPublicClient } from "viem";
import { isResting, rateLimited, resetRests, REST_MS, restingUntil, elysium, transport } from "./chain";

const A = "https://rpc.a.example";
const B = "https://rpc.b.example";

afterEach(resetRests);

type Answer = { status: number; headers?: Record<string, string>; body?: unknown };

/** A fake fetch: each endpoint answers from its own script (its last answer repeats), and every call is recorded. */
function rig(script: Record<string, Answer[]>) {
  const calls: string[] = [];
  let now = 1_000_000;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).replace(/\/$/, "");
    calls.push(url);
    const list = script[url]!;
    const a = list.length > 1 ? list.shift()! : list[0]!;
    const { id } = JSON.parse(String(init?.body)) as { id: number };
    const body = a.body ?? (a.status === 200 ? { jsonrpc: "2.0", id, result: url === A ? "0x1" : "0x2" } : a.status === 429 ? "Too Many Requests" : "Bad Gateway");
    const json = typeof body !== "string";
    return new Response(json ? JSON.stringify({ ...(body as object), id }) : body, { status: a.status, headers: { "content-type": json ? "application/json" : "text/plain", ...a.headers } });
  }) as typeof fetch;
  const client = createPublicClient({ chain: elysium, transport: transport([A, B], { fetchFn, now: () => now }) });
  return { calls, client, advance: (ms: number) => void (now += ms), now: () => now };
}

describe("the public endpoints", () => {
  test("the first answers while it can; the backup only when it can't", async () => {
    const r = rig({ [A]: [{ status: 200 }], [B]: [{ status: 200 }] });
    expect(await r.client.getBlockNumber({ cacheTime: 0 })).toBe(1n);
    expect(r.calls).toEqual([A]);
  });

  test("a 429 rests the endpoint for its Retry-After: the call goes to the backup, and so do the next ones", async () => {
    const r = rig({ [A]: [{ status: 429, headers: { "retry-after": "30" } }, { status: 200 }], [B]: [{ status: 200 }] });
    expect(await r.client.getBlockNumber({ cacheTime: 0 })).toBe(2n);
    expect(r.calls).toEqual([A, B]);
    expect(restingUntil(A)).toBe(r.now() + 30_000);
    expect(await r.client.getBlockNumber({ cacheTime: 0 })).toBe(2n);
    expect(r.calls).toEqual([A, B, B]);
    // the rest over, the first endpoint is asked again
    r.advance(30_001);
    expect(await r.client.getBlockNumber({ cacheTime: 0 })).toBe(1n);
    expect(r.calls).toEqual([A, B, B, A]);
  });

  test("without a Retry-After the rest is 10 s, doubling with each refusal in a row, up to 2 minutes", async () => {
    const r = rig({ [A]: [{ status: 429 }], [B]: [{ status: 200 }] });
    const rests: number[] = [];
    for (let i = 0; i < 6; i++) {
      await r.client.getBlockNumber({ cacheTime: 0 });
      rests.push(restingUntil(A) - r.now());
      r.advance(restingUntil(A) - r.now() + 1);
    }
    expect(rests).toEqual([10_000, 20_000, 40_000, 80_000, REST_MS.max, REST_MS.max]);
  });

  test("a JSON-RPC 'limit exceeded' in a 200 rests the endpoint too", async () => {
    const r = rig({ [A]: [{ status: 200, body: { jsonrpc: "2.0", error: { code: -32005, message: "request rate exceeded" } } }], [B]: [{ status: 200 }] });
    expect(await r.client.getBlockNumber({ cacheTime: 0 })).toBe(2n);
    expect(restingUntil(A)).toBe(r.now() + REST_MS.first);
  });

  test("when every endpoint rests, a read fails at once and asks nobody", async () => {
    const r = rig({ [A]: [{ status: 429 }], [B]: [{ status: 429, headers: { "retry-after": "5" } }] });
    await expect(r.client.getBlockNumber({ cacheTime: 0 })).rejects.toThrow();
    expect(r.calls).toEqual([A, B]);
    const err = await r.client.getBlockNumber({ cacheTime: 0 }).catch((e: unknown) => e);
    expect(isResting(err)).toBe(true);
    expect(r.calls).toEqual([A, B]);
  });

  test("a failure that is not a rate limit moves on without resting", async () => {
    const r = rig({ [A]: [{ status: 502 }], [B]: [{ status: 200 }] });
    expect(await r.client.getBlockNumber({ cacheTime: 0 })).toBe(2n);
    expect(restingUntil(A)).toBe(0);
  });

  test("rate limits are read from the status, the code and the node's own words, never from the request quoted back", () => {
    expect(rateLimited({ status: 429, headers: new Headers({ "retry-after": "7" }) })).toEqual({ retryAfterMs: 7_000 });
    expect(rateLimited({ code: -32005 })).toEqual({ retryAfterMs: null });
    expect(rateLimited({ code: -32000, details: "rate limited, slow down" })).toEqual({ retryAfterMs: null });
    expect(rateLimited({ cause: { status: 429 } })).toEqual({ retryAfterMs: null });
    expect(rateLimited({ status: 500, message: 'Request body: {"id":429,"method":"eth_call"}', cause: new Error("x") })).toBeNull();
    expect(rateLimited({ code: 3, details: "execution reverted" })).toBeNull();
  });
});
