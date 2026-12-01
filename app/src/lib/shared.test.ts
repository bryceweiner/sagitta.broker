// One request for every caller that wants the same answer (./shared.ts): callers in flight share it, callers within the
// TTL reuse it, a failure is not kept, and clear() forgets everything, a request in flight included.
import { describe, expect, test } from "bun:test";
import { Shared } from "./shared";

function rig() {
  let now = 0;
  let asked = 0;
  const pending: { resolve: (v: number) => void; reject: (e: Error) => void }[] = [];
  const shared = new Shared({ now: () => now });
  const load = () => {
    asked++;
    return new Promise<number>((resolve, reject) => pending.push({ resolve, reject }));
  };
  return { shared, load, asked: () => asked, pending, tick: (ms: number) => void (now += ms) };
}

describe("Shared", () => {
  test("callers while a request is in flight share it: one request, one answer for all", async () => {
    const r = rig();
    const all = [r.shared.get("k", 5_000, r.load), r.shared.get("k", 5_000, r.load), r.shared.get("k", 5_000, r.load)];
    expect(r.asked()).toBe(1);
    r.pending[0]!.resolve(7);
    expect(await Promise.all(all)).toEqual([7, 7, 7]);
  });

  test("callers within the TTL of the answer reuse it; past it, one new request", async () => {
    const r = rig();
    const first = r.shared.get("k", 5_000, r.load);
    r.pending[0]!.resolve(1);
    await first;
    r.tick(4_999);
    expect(await r.shared.get("k", 5_000, r.load)).toBe(1);
    expect(r.asked()).toBe(1);
    r.tick(1);
    const next = r.shared.get("k", 5_000, r.load);
    expect(r.asked()).toBe(2);
    r.pending[1]!.resolve(2);
    expect(await next).toBe(2);
  });

  test("keys are apart: each asks once", async () => {
    const r = rig();
    void r.shared.get("a", 5_000, r.load);
    void r.shared.get("b", 5_000, r.load);
    void r.shared.get("a", 5_000, r.load);
    expect(r.asked()).toBe(2);
  });

  test("a failure reaches every caller in flight and is not kept: the next caller asks again", async () => {
    const r = rig();
    const a = r.shared.get("k", 5_000, r.load);
    const b = r.shared.get("k", 5_000, r.load);
    r.pending[0]!.reject(new Error("429"));
    await expect(a).rejects.toThrow("429");
    await expect(b).rejects.toThrow("429");
    void r.shared.get("k", 5_000, r.load);
    expect(r.asked()).toBe(2);
  });

  test("clear() forgets the answers and the request in flight, whose late answer is not kept", async () => {
    const r = rig();
    const old = r.shared.get("k", 5_000, r.load);
    r.shared.clear();
    const fresh = r.shared.get("k", 5_000, r.load);
    expect(r.asked()).toBe(2);
    r.pending[0]!.resolve(1);
    r.pending[1]!.resolve(2);
    expect(await old).toBe(1);
    expect(await fresh).toBe(2);
    expect(await r.shared.get("k", 5_000, r.load)).toBe(2);
    expect(r.asked()).toBe(2);
  });

  test("clear(quietMs): for that long no answer is reused, while requests in flight are still shared", async () => {
    const r = rig();
    r.shared.clear(15_000);
    const a = r.shared.get("k", 5_000, r.load);
    const b = r.shared.get("k", 5_000, r.load);
    expect(r.asked()).toBe(1);
    r.pending[0]!.resolve(1);
    await Promise.all([a, b]);
    // answered, but within the quiet window: the next caller asks again
    r.tick(1_000);
    const again = r.shared.get("k", 5_000, r.load);
    expect(r.asked()).toBe(2);
    r.pending[1]!.resolve(2);
    await again;
    // past the window, answers are reused within their TTL again
    r.tick(14_000);
    const c = r.shared.get("k", 5_000, r.load);
    expect(r.asked()).toBe(3);
    r.pending[2]!.resolve(3);
    await c;
    r.tick(1_000);
    expect(await r.shared.get("k", 5_000, r.load)).toBe(3);
    expect(r.asked()).toBe(3);
  });

  test("holds at most `max` answers, the oldest going first", async () => {
    let n = 0;
    const s = new Shared({ max: 2 });
    for (const k of ["a", "b", "c"]) await s.get(k, 60_000, async () => ++n);
    expect(await s.get("c", 60_000, async () => ++n)).toBe(3);
    expect(await s.get("a", 60_000, async () => ++n)).toBe(4);
  });
});
