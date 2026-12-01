import { describe, expect, test } from "bun:test";
import { BusyError, Limiter, type Priority } from "../src/rpc/limiter";

describe("Limiter", () => {
  test("holds the rate: burst, then one token per 1/rate", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 20, burst: 2, maxInFlight: 100 });
    const t0 = performance.now();
    for (let i = 0; i < 6; i++) (await l.acquire("keeper", { maxWaitMs: 5_000 }))();
    const elapsed = performance.now() - t0;
    // 2 from the burst, then 4 more at 50 ms each
    expect(elapsed).toBeGreaterThanOrEqual(180);
    expect(elapsed).toBeLessThan(1_000);
  });

  test("admits strictly by priority, then by arrival", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 50, burst: 1, maxInFlight: 1 });
    const first = await l.acquire("probe", { maxWaitMs: 5_000 });
    const order: string[] = [];
    const queued = (p: Priority, tag: string) =>
      l.acquire(p, { maxWaitMs: 5_000 }).then((release) => {
        order.push(tag);
        release();
      });
    const all = Promise.all([queued("probe", "probe-1"), queued("api", "api"), queued("probe", "probe-2"), queued("keeper", "keeper"), queued("indexer", "indexer"), queued("prover", "prover")]);
    first();
    await all;
    expect(order).toEqual(["prover", "keeper", "indexer", "api", "probe-1", "probe-2"]);
  });

  test("each upstream holds a share back for the prover: a token and a place in flight nobody else may take", () => {
    // testnet's limits: 3 calls a second, a burst of 2, 2 in flight
    let t = 0;
    const l = new Limiter({ name: "testnet", ratePerSec: 3, burst: 2, maxInFlight: 2, now: () => t });
    // the indexer's backfill holds one place with a slow log read; neither it nor the keeper may take the last place
    const log = l.tryAcquire("indexer", true)!;
    expect(log).not.toBeNull();
    expect(l.tryAcquire("indexer")).toBeNull();
    expect(l.tryAcquire("keeper")).toBeNull();
    // the prover's proof fetch finds its share at once
    const proof = l.tryAcquire("prover");
    expect(proof).not.toBeNull();
    proof!();
    log();
    // the bucket at its floor: the indexer waits for two tokens, the prover needs one
    t += 400; // 1.2 tokens
    expect(l.tryAcquire("indexer")).toBeNull();
    const next = l.tryAcquire("prover");
    expect(next).not.toBeNull();
    next!();
    t += 1_000; // the bucket full again: the indexer takes one and leaves one
    const a = l.tryAcquire("indexer")!;
    expect(a).not.toBeNull();
    expect(l.tryAcquire("indexer")).toBeNull();
    expect(l.stats().tokens).toBeGreaterThanOrEqual(1);
    a();
    // nothing is held where there is no room for it: a burst of 1 and one place in flight
    const one = new Limiter({ name: "one", ratePerSec: 3, burst: 1, maxInFlight: 1, now: () => t });
    expect(one.tryAcquire("indexer")).not.toBeNull();
  });

  test("a prover waiter goes ahead of a queued indexer backlog as soon as a token comes", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 20, burst: 2, maxInFlight: 4 });
    const order: string[] = [];
    const take = (p: Priority, tag: string) =>
      l.acquire(p, { maxWaitMs: 5_000 }).then((release) => {
        order.push(tag);
        release();
      });
    // drain to the floor, then a backlog of the indexer and one prover call behind it
    (await l.acquire("indexer", { maxWaitMs: 1_000 }))();
    const all = [1, 2, 3, 4].map((i) => take("indexer", `i${i}`));
    all.push(take("prover", "prover"));
    await Promise.all(all);
    expect(order[0]).toBe("prover");
  });

  test("an indexer backlog can't starve the API: after two indexer turns an api call goes, the keeper still first", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 1, maxInFlight: 1 });
    const first = await l.acquire("probe", { maxWaitMs: 5_000 });
    const order: string[] = [];
    const queued = (p: Priority, tag: string) =>
      l.acquire(p, { maxWaitMs: 5_000 }).then((release) => {
        order.push(tag);
        if (tag === "i3") void queued("keeper", "keeper"); // arrives mid-backlog: still next
        release();
      });
    const all = [1, 2, 3, 4, 5, 6].map((i) => queued("indexer", `i${i}`));
    all.push(queued("api", "a1"), queued("probe", "r1"), queued("api", "a2"));
    first();
    await Promise.all(all);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["i1", "i2", "a1", "i3", "keeper", "i4", "a2", "i5", "i6", "r1"]);
  });

  test("with no api or probe call waiting, the indexer runs unbroken", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 1, maxInFlight: 1 });
    const first = await l.acquire("keeper", { maxWaitMs: 5_000 });
    const order: string[] = [];
    const all = [1, 2, 3, 4, 5].map((i) =>
      l.acquire("indexer", { maxWaitMs: 5_000 }).then((release) => {
        order.push(`i${i}`);
        release();
      }),
    );
    first();
    await Promise.all(all);
    expect(order).toEqual(["i1", "i2", "i3", "i4", "i5"]);
  });

  test("a full log slot holds back only log calls", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 10, maxInFlight: 10, maxLogsInFlight: 1 });
    const logs1 = await l.acquire("indexer", { logs: true, maxWaitMs: 1_000 });
    let logs2Admitted = false;
    const logs2 = l.acquire("keeper", { logs: true, maxWaitMs: 1_000 }).then((r) => {
      logs2Admitted = true;
      return r;
    });
    const call = await l.acquire("probe", { maxWaitMs: 1_000 });
    expect(logs2Admitted).toBe(false);
    call();
    logs1();
    (await logs2)();
    expect(logs2Admitted).toBe(true);
    expect(l.stats().logsInFlight).toBe(0);
  });

  test("a waiter not admitted before its deadline gets BusyError", async () => {
    const l = new Limiter({ name: "slow", ratePerSec: 1, burst: 1, maxInFlight: 1 });
    const hold = await l.acquire("keeper", { maxWaitMs: 1_000 });
    const err = await l.acquire("probe", { maxWaitMs: 60 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BusyError);
    expect((err as BusyError).upstream).toBe("slow");
    hold();
    expect(l.stats().queued).toBe(0);
  });

  test("pause admits nothing until it ends", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 5, maxInFlight: 5 });
    l.pause(Date.now() + 120);
    const t0 = performance.now();
    (await l.acquire("keeper", { maxWaitMs: 1_000 }))();
    expect(performance.now() - t0).toBeGreaterThanOrEqual(100);
  });

  test("tryAcquire never jumps an equal or higher priority waiter", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 1, maxInFlight: 1 });
    const hold = l.tryAcquire("probe");
    expect(hold).not.toBeNull();
    const waiting = l.acquire("keeper", { maxWaitMs: 1_000 });
    hold?.();
    expect(l.tryAcquire("probe")).toBeNull();
    (await waiting)();
  });

  test("an aborted waiter is rejected and leaves the queue", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1, burst: 1, maxInFlight: 1 });
    const hold = await l.acquire("keeper", { maxWaitMs: 1_000 });
    const ctrl = new AbortController();
    const p = l.acquire("api", { maxWaitMs: 5_000, signal: ctrl.signal });
    ctrl.abort(new Error("stop"));
    expect(await p.catch((e: Error) => e.message)).toBe("stop");
    expect(l.stats().queued).toBe(0);
    hold();
  });

  test("api and probe hold at most 4 x maxInFlight places in line; past that they are busy at once", async () => {
    // no share held back for the prover here: the keeper holds both places in flight
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 10, maxInFlight: 2, reserve: { tokens: 0, inFlight: 0 } });
    const holds = [await l.acquire("keeper", { maxWaitMs: 1_000 }), await l.acquire("keeper", { maxWaitMs: 1_000 })];
    const settled: string[] = [];
    const wait = (p: Priority) =>
      l.acquire(p, { maxWaitMs: 5_000 }).then(
        (release) => {
          settled.push(`${p}:ok`);
          release();
        },
        (e: unknown) => void settled.push(`${p}:${e instanceof BusyError ? "busy" : "other"}`),
      );
    const all = [...Array.from({ length: 20 }, () => wait("probe")), ...Array.from({ length: 10 }, () => wait("api"))];
    await Bun.sleep(0);
    expect(settled.filter((x) => x === "probe:busy")).toHaveLength(12);
    expect(settled.filter((x) => x === "api:busy")).toHaveLength(2);
    expect(l.stats().queued).toBe(16);
    // the box's own work is never turned away for a full line
    const keepers = Array.from({ length: 50 }, () => wait("keeper"));
    expect(l.stats().queued).toBe(66);
    for (const h of holds) h();
    await Promise.all([...all, ...keepers]);
    expect(settled.filter((x) => x.endsWith(":ok"))).toHaveLength(66);
    expect(settled.slice(14, 64).every((x) => x === "keeper:ok")).toBe(true);
  });

  test("a waiter with no time to wait is busy at once and never queues", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 1, maxInFlight: 1 });
    const hold = await l.acquire("indexer", { maxWaitMs: 1_000 });
    expect(await l.acquire("probe", { maxWaitMs: 0 }).catch((e: unknown) => e)).toBeInstanceOf(BusyError);
    expect(l.stats().queued).toBe(0);
    hold();
  });

  test("each waiter keeps its own deadline, wherever it is in line", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000, burst: 5, maxInFlight: 1 });
    const hold = await l.acquire("keeper", { maxWaitMs: 1_000 });
    const t0 = performance.now();
    const patient = l.acquire("probe", { maxWaitMs: 2_000 });
    const hasty = await l
      .acquire("probe", { maxWaitMs: 40 })
      .then(() => "admitted")
      .catch((e: unknown) => (e instanceof BusyError ? performance.now() - t0 : "other"));
    expect(typeof hasty).toBe("number");
    expect(hasty as number).toBeLessThan(500);
    hold();
    (await patient)();
    expect(l.stats()).toMatchObject({ queued: 0, inFlight: 0 });
  });

  test("admission work stays linear: 20,000 waiters in and out", async () => {
    const l = new Limiter({ name: "t", ratePerSec: 1_000_000, burst: 1_000_000, maxInFlight: 1 });
    const hold = await l.acquire("keeper", { maxWaitMs: 1_000 });
    const t0 = performance.now();
    const waiters = Array.from({ length: 20_000 }, (_, i) =>
      l.acquire(i % 2 ? "keeper" : "indexer", { maxWaitMs: 60_000 }).then((release) => release()),
    );
    hold();
    await Promise.all(waiters);
    // the sorted, rescanned queue this replaced needed seconds for this
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(l.stats()).toMatchObject({ queued: 0, inFlight: 0 });
  });
});
