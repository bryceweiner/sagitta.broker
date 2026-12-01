// Pinned (hearted) markets, remembered per browser. Out of the box the house market and the BTC and SOL feeds are
// pinned; an explicit heart or un-heart always wins over that default. The
// house market is matched on its coin's address (a copycat ticker never rides in), and the feed
// defaults on the allowlisted feed's pair, which no lister can choose.
import { useMemo, useSyncExternalStore } from "react";
import { DEFAULT_FEED_PINS } from "../config";
import type { MarketView } from "../data/types";
import { isHouse } from "./order";

const KEY = "pins";
type Pinnable = Pick<MarketView, "key" | "asset" | "oracle">;
const isDefault = (v: Pinnable) => isHouse(v) || (v.oracle.kind === "feed" && DEFAULT_FEED_PINS.includes(v.oracle.pair));

/** `on`: hearted by hand. `off`: un-hearted by hand (only matters for a default pin). Both hold market keys. */
type Saved = { on: string[]; off: string[] };
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);

function read(): Saved {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? "null") as { on?: unknown; off?: unknown } | null;
    return { on: strings(j?.on), off: strings(j?.off) };
  } catch {
    return { on: [], off: [] };
  }
}

let state: Saved = typeof window === "undefined" ? { on: [], off: [] } : read();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
function write(next: Saved) {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* kept for this tab only */
  }
  emit();
}
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY || e.key === null) {
      state = read();
      emit();
    }
  });
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

const keyOf = (v: Pinnable) => v.key.toLowerCase();
const pinnedIn = (s: Saved, v: Pinnable) => {
  const k = keyOf(v);
  return s.on.includes(k) || (!s.off.includes(k) && isDefault(v));
};

/** Pin state for any list of markets. `isPinned` changes identity whenever a heart flips, so memos keyed on it re-sort. */
export function usePins() {
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  return useMemo(
    () => ({
      isPinned: (v: Pinnable) => pinnedIn(s, v),
      toggle: (v: Pinnable) => {
        const k = keyOf(v);
        if (pinnedIn(state, v)) write({ on: state.on.filter((x) => x !== k), off: [...state.off.filter((x) => x !== k), k] });
        else write({ on: [...state.on.filter((x) => x !== k), k], off: state.off.filter((x) => x !== k) });
      },
    }),
    [s],
  );
}
