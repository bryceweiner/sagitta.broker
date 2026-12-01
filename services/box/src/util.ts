// Small helpers shared across the box.

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** `ms` spread by ±`fraction` (0.1 = ±10%), so periodic work on one box does not run in lockstep. */
export function jitter(ms: number, fraction: number, random: () => number = Math.random): number {
  if (fraction <= 0) return ms;
  return Math.round(ms * (1 + fraction * (2 * random() - 1)));
}

/** A JSON-RPC quantity ("0x1a") or a plain number as a safe integer, else null. */
export function quantity(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === "bigint") return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  if (typeof value === "string" && /^0x[0-9a-fA-F]{1,14}$/.test(value)) return Number.parseInt(value, 16);
  return null;
}

export function toQuantity(value: number | bigint): `0x${string}` {
  return `0x${value.toString(16)}`;
}

/** JSON.stringify that writes bigints as decimal strings (API bodies carry wei amounts). */
export function stringify(value: unknown, space?: number): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), space);
}
