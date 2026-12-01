import { describe, expect, test } from "bun:test";
import { createLogger, silentLogger } from "../src/log";
import { msUntilUtc, Scheduler } from "../src/sched";
import { captureLog } from "./fakes";

describe("msUntilUtc", () => {
  test("later today, or tomorrow once the time has passed", () => {
    const at = (iso: string) => new Date(iso);
    expect(msUntilUtc(3, 0, at("2026-11-04T02:00:00Z"))).toBe(60 * 60_000);
    expect(msUntilUtc(3, 0, at("2026-11-04T03:00:00Z"))).toBe(24 * 60 * 60_000);
    expect(msUntilUtc(3, 0, at("2026-11-04T23:30:00Z"))).toBe(3.5 * 60 * 60_000);
    expect(msUntilUtc(0, 0, at("2026-12-31T23:59:00Z"))).toBe(60_000); // across the year
  });
});

describe("Scheduler", () => {
  test("every: repeats; a failing run is logged and the schedule goes on", async () => {
    const cap = captureLog();
    const s = new Scheduler(createLogger({ sink: cap.sink, journald: false }));
    let runs = 0;
    s.every("tick", 15, () => {
      runs++;
      if (runs === 1) throw new Error("first run fails");
    });
    await Bun.sleep(100);
    s.stop();
    expect(runs).toBeGreaterThanOrEqual(3);
    expect(cap.lines.some((l) => l.includes("job failed") && l.includes("first run fails"))).toBe(true);
  });

  test("a job never overlaps itself", async () => {
    const s = new Scheduler(silentLogger);
    let active = 0;
    let most = 0;
    s.every(
      "slow",
      5,
      async () => {
        most = Math.max(most, ++active);
        await Bun.sleep(30);
        active--;
      },
      0,
    );
    await Bun.sleep(100);
    s.stop();
    expect(most).toBe(1);
  });

  test("once runs once; stop cancels what has not run", async () => {
    const s = new Scheduler(silentLogger);
    let a = 0;
    let b = 0;
    s.once("a", 5, () => void a++);
    s.once("b", 200, () => void b++);
    await Bun.sleep(40);
    s.stop();
    await Bun.sleep(200);
    expect([a, b]).toEqual([1, 0]);
  });
});
