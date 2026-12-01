// URL as state: every choice a user makes lands in the address bar (replace, not push), and share links snapshot it.
import { useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { shareUrl } from "./ref";

export function useQuery() {
  const [sp, setSp] = useSearchParams();
  const set = useCallback(
    (patch: Record<string, string | number | null | undefined>) =>
      setSp(
        (q) => {
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === undefined || v === "") q.delete(k);
            else q.set(k, String(v));
          }
          return q;
        },
        { replace: true },
      ),
    [setSp],
  );
  return { sp, get: (k: string) => sp.get(k), set };
}

/** The page exactly as it is now (path + query + hash), with the connected wallet as referrer. */
export function currentShare(wallet: string | null | undefined) {
  return shareUrl(window.location.pathname + window.location.search + window.location.hash, wallet);
}

export function setHash(h: string) {
  history.replaceState(null, "", h ? `#${h}` : window.location.pathname + window.location.search);
}

/** Opens every closed <details> around `el`, itself included, so a deep link into a folded panel (the market page's
 *  Inside this market: #pots, #rules, #oracle, #chores, #hood) scrolls to something visible. */
export function revealTarget(el: Element) {
  for (let d: HTMLDetailsElement | null = el.closest("details"); d; d = d.parentElement?.closest("details") ?? null) {
    if (!d.open) d.open = true;
  }
}
