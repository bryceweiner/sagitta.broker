// The page's one site session (./site.ts) and the fetch every API call goes through. main.tsx starts it in the browser
// (never on the mock board, which reads no API); unstarted, as in the unit tests, it sends no token and waits for none.
// Each tab keeps its own token in sessionStorage. The newest any tab got sits in localStorage too, and the tabs answer
// each other over a BroadcastChannel (storage events where the channel is missing), so a new tab starts at once with
// another tab's token while it gets its own. Every part is optional: with storage or the channel blocked, the tab runs
// on its own, in memory.
import { API_URL, TURNSTILE_SITE_KEY } from "../config";
import { SiteSession, siteKey, type SiteShare, type SiteStorage } from "./site";
import { turnstileToken, warmTurnstile } from "./turnstile";

/** The named storage when it works, else none: storage blocked, memory only. */
function storageOf(name: "localStorage" | "sessionStorage"): SiteStorage | null {
  try {
    const s = (globalThis as { [k: string]: unknown })[name] as Storage | undefined;
    if (!s) return null;
    // a storage that is present but refuses writes (some private modes) is no cache
    const probe = `${siteKey(API_URL)}:probe`;
    s.setItem(probe, "1");
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

/** The site's other tabs: a BroadcastChannel by the cache key, and the storage event for the cache key itself. */
export function tabShare(key: string): SiteShare {
  let channel: BroadcastChannel | null = null;
  try {
    channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(key);
    // never what keeps a process alive (the unit tests run this outside a browser)
    (channel as unknown as { unref?: () => void } | null)?.unref?.();
  } catch {
    channel = null;
  }
  return {
    post(m) {
      try {
        channel?.postMessage(m);
      } catch {
        // the other tabs find their own
      }
    },
    listen(fn) {
      const onMessage = (e: MessageEvent) => fn(e.data);
      const onStorage = (e: StorageEvent) => {
        if (e.key !== key || !e.newValue) return;
        try {
          fn({ type: "token", held: JSON.parse(e.newValue) });
        } catch {
          // not a token
        }
      };
      try {
        channel?.addEventListener("message", onMessage);
      } catch {
        // no channel
      }
      try {
        if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
      } catch {
        // no storage events
      }
      return () => {
        try {
          channel?.removeEventListener("message", onMessage);
          if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
        } catch {
          // nothing to stop
        }
      };
    },
  };
}

export const site = new SiteSession({
  api: API_URL,
  turnstile: () => turnstileToken(TURNSTILE_SITE_KEY),
  warm: () => warmTurnstile(),
  storage: storageOf("localStorage"),
  tabStorage: storageOf("sessionStorage"),
  share: tabShare(siteKey(API_URL)),
});

/** fetch with the site token, for every call to the API (the data client) and nothing else: chain reads never carry it. */
export const siteFetch = site.fetch;

export type { SiteOffReason, SiteState, SiteStatus } from "./site";
