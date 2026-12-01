// A small scheduler for the box's periodic jobs: daily at a UTC time, every N ms, or once after a delay. A job never
// overlaps itself; a failing run is logged and the schedule goes on.

import { errorMessage, type Logger } from "./log";

/** Milliseconds from `now` to the next hh:mm UTC (tomorrow when that time has passed today). */
export function msUntilUtc(hour: number, minute: number, now: Date): number {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

type Job = () => unknown;

export class Scheduler {
  readonly #log: Logger;
  readonly #now: () => Date;
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #running = new Set<string>();
  #stopped = false;

  constructor(log: Logger, now: () => Date = () => new Date()) {
    this.#log = log;
    this.#now = now;
  }

  daily(name: string, hourUtc: number, minuteUtc: number, job: Job): void {
    const arm = () => this.#arm(name, msUntilUtc(hourUtc, minuteUtc, this.#now()), job, arm);
    arm();
  }

  every(name: string, ms: number, job: Job, firstInMs = ms): void {
    const arm = (delay: number) => this.#arm(name, delay, job, () => arm(ms));
    arm(firstInMs);
  }

  once(name: string, delayMs: number, job: Job): void {
    this.#arm(name, delayMs, job, null);
  }

  stop(): void {
    this.#stopped = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
  }

  #arm(name: string, delayMs: number, job: Job, rearm: (() => void) | null) {
    if (this.#stopped) return;
    const timer = setTimeout(async () => {
      this.#timers.delete(timer);
      if (this.#running.has(name)) this.#log.warn("job still running; this run skipped", { job: name });
      else {
        this.#running.add(name);
        try {
          await job();
        } catch (err) {
          this.#log.error("job failed", { job: name, err: errorMessage(err) });
        } finally {
          this.#running.delete(name);
        }
      }
      rearm?.();
    }, Math.max(0, delayMs));
    this.#timers.add(timer);
  }
}
