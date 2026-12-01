// memo's semantics: stale-while-revalidate, one shared load, and nothing kept from a failed load.

import { describe, expect, test } from "bun:test";
import { forget, Memo, memo, peek } from "../src/api/memo";

function clocked() {
  const t = { now: 0 };
  return { t, m: new Memo({ now: () => t.now }) };
}

describe("memo", () => {
  test("fresh: the cached value, no work", async () => {
    const { t, m } = clocked();
    let calls = 0;
    const load = async () => ++calls;
    expect(await m.memo("k", 100, 100, load)).toBe(1);
    t.now = 99;
    expect(await m.memo("k", 100, 100, load)).toBe(1);
    expect(calls).toBe(1);
  });

  test("stale: the old value now, one background refresh", async () => {
    const { t, m } = clocked();
    let calls = 0;
    const load = async () => {
      const n = ++calls;
      if (n > 1) await Bun.sleep(20);
      return n;
    };
    await m.memo("k", 100, 100, load);
    t.now = 150;
    expect(await m.memo("k", 100, 100, load)).toBe(1);
    expect(await m.memo("k", 100, 100, load)).toBe(1); // the refresh is still in flight: no second one
    expect(calls).toBe(2);
    await Bun.sleep(40);
    expect(m.peek<number>("k")).toBe(2);
    expect(await m.memo("k", 100, 100, load)).toBe(2); // refreshed at t=150, so fresh again
    expect(calls).toBe(2);
  });

  test("expired: await, with concurrent callers sharing one load", async () => {
    const { m } = clocked();
    let calls = 0;
    const load = async () => {
      calls++;
      await Bun.sleep(10);
      return "v";
    };
    expect(await Promise.all([m.memo("k", 100, 0, load), m.memo("k", 100, 0, load), m.memo("k", 100, 0, load)])).toEqual(["v", "v", "v"]);
    expect(calls).toBe(1);
  });

  test("a failed refresh falls back to what is held; nothing held means it throws", async () => {
    const { t, m } = clocked();
    await m.memo("k", 10, 0, async () => "old");
    t.now = 1_000;
    expect(await m.memo<string>("k", 10, 0, async () => Promise.reject(new Error("upstream down")))).toBe("old");
    expect(m.memo<string>("fresh", 10, 0, async () => Promise.reject(new Error("upstream down")))).rejects.toThrow("upstream down");
  });

  test("a failed load with nothing held leaves no entry behind; a held value keeps its entry", async () => {
    const { t, m } = clocked();
    const down = async (): Promise<number> => Promise.reject(new Error("upstream down"));
    for (let i = 0; i < 500; i++) await m.memo(`/api/coin/0x${i}`, 10, 0, down).catch(() => undefined);
    expect(m.size).toBe(0);
    await m.memo("held", 10, 0, async () => 1);
    t.now = 1_000;
    expect(await m.memo("held", 10, 0, down)).toBe(1);
    expect(m.size).toBe(1);
  });

  test("fn receives the previous value (incremental loaders)", async () => {
    const { t, m } = clocked();
    await m.memo<number[]>("k", 10, 0, async (prev) => [...(prev ?? []), 1]);
    t.now = 100;
    expect(await m.memo<number[]>("k", 10, 0, async (prev) => [...(prev ?? []), 2])).toEqual([1, 2]);
  });

  test("evicts expired, then oldest, beyond maxEntries", async () => {
    const m = new Memo({ maxEntries: 10 });
    for (let i = 0; i < 50; i++) await m.memo(`k${i}`, 60_000, 0, async () => i);
    expect(m.size).toBeLessThanOrEqual(10);
    expect(m.peek("k49")).toBe(49);
  });

  test("a pinned key survives a flood of one-off keys, expired or not", async () => {
    const t = { now: 0 };
    const small = new Memo({ maxEntries: 10, now: () => t.now });
    await small.memo("snapshot", 5, 5, async () => "s", { pin: true });
    t.now = 1_000; // the pinned entry is long expired
    for (let i = 0; i < 200; i++) await small.memo(`who:${i}`, 60_000, 0, async () => i);
    expect(small.size).toBeLessThanOrEqual(11);
    expect(small.peek("snapshot")).toBe("s");
    expect(small.peek("who:0")).toBeUndefined();
  });

  test("the module-level API shares one store", async () => {
    await memo("shared", 60_000, 0, async () => 7);
    expect(peek("shared")).toBe(7);
    forget("shared");
    expect(peek("shared")).toBeUndefined();
  });
});
