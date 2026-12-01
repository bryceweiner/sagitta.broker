// The pin batches the thin-pool watch (watch.ts) wrote, as kv "squat.pins" keeps them: read by the governance alert,
// which treats a scheduled pin the box did not prebuild (or withdrew) as critical. No imports, so both sides can use it.

/**
 * A pin batch the watch wrote: when, its file and sha256, its timelock operation id, and whether it was withdrawn ("do
 * not sign"); `cancel`: withdrawn while scheduled, the phase ops were last paged to cancel it in.
 */
export type WrittenPin = { at: number; file: string; sha: string; id?: string; voided?: boolean; cancel?: "waiting" | "ready" };

/** The pins the watch prebuilt and still stands by, as `${coin}:${quote}:${pool}` keys in lower case. */
export function prebuiltPins(kv: { getJson<T>(k: string): T | undefined }): Set<string> {
  const all = kv.getJson<Record<string, WrittenPin | number>>("squat.pins") ?? {};
  return new Set(Object.entries(all).filter(([, v]) => typeof v === "number" || !v.voided).map(([k]) => k.toLowerCase()));
}
