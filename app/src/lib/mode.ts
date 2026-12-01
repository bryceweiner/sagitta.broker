// Simple or Pro: how much of the site to show (owner, 2026-11-07: "the site is really intimidating"). Simple is the
// essentials (prices, Up or Down, what a move does to your stake, cash out); Pro is the full terminal. New visitors start
// in Simple; the header toggle switches, the choice is kept in this browser, and a link with ?view=simple|pro sets it.
import { useSyncExternalStore } from "react";

export type Mode = "simple" | "pro";
export const MODES: readonly Mode[] = ["simple", "pro"];
export const MODE_LABEL: Record<Mode, string> = { simple: "Simple", pro: "Pro" };

const KEY = "view";
const subs = new Set<() => void>();
let current: Mode | null = null;

export const parseMode = (s: string | null | undefined): Mode | null => (s === "simple" || s === "pro" ? s : null);

function stored(): Mode {
  try {
    return parseMode(localStorage.getItem(KEY)) ?? "simple";
  } catch {
    return "simple";
  }
}

function mark(m: Mode) {
  if (typeof document !== "undefined") document.documentElement.dataset.mode = m;
}

export function getMode(): Mode {
  if (current === null) {
    current = stored();
    mark(current);
  }
  return current;
}

export function setMode(m: Mode): void {
  if (m === getMode()) return;
  current = m;
  try {
    localStorage.setItem(KEY, m);
  } catch {
    /* private mode: the choice lasts this visit */
  }
  mark(m);
  for (const f of subs) f();
}

/** The `?view=` a link carries, if any. */
export const modeFromSearch = (search: string): Mode | null => parseMode(new URLSearchParams(search).get(KEY));

function subscribe(f: () => void) {
  subs.add(f);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEY) return;
    const m = parseMode(e.newValue) ?? "simple";
    if (m === current) return;
    current = m;
    mark(m);
    f();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    subs.delete(f);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useMode(): Mode {
  return useSyncExternalStore(subscribe, getMode, getMode);
}
