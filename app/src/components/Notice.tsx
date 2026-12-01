// On the mock board (a dev build) a slim strip says the board is simulated (data/mock/ui.tsx). Elsewhere a quiet line
// shows only while the page has no site token (src/session), worded by why: Turnstile did not run here, the API is not
// issuing sessions, a passing failure, or (when the page cannot tell) neutrally. Meanwhile the page reads on the
// smaller budget for callers without a key, so its numbers may pause. Factory
// versions and pause state come from /api/deployment once the API serves it.
import { useSyncExternalStore } from "react";
import { mock, MockNotice } from "../data";
import { site } from "../session";
import type { SiteOffReason, SiteState } from "../session/site";

/** What the notice says for each reason the page has no site token. */
export const SITE_NOTICE: Readonly<Record<SiteOffReason, string>> = {
  check: "Live numbers may update slowly here: the site's automatic browser check didn't run, perhaps because a content blocker stopped it. Trading still works.",
  server: "Live numbers may update slowly: the site isn't setting up browser sessions at the moment. Trading still works.",
  temporary: "Live numbers may update slowly for a moment: a passing problem kept the site from setting up this browser's session, and it will try again by itself. Trading still works.",
  unknown: "Live numbers may update slowly here, and the page keeps trying to speed back up. Trading still works.",
};

/** The session the notice watches: the page's own, or a stand-in in the tests. */
export interface NoticeSession {
  readonly state: SiteState;
  subscribe(fn: () => void): () => void;
  refresh(): Promise<void>;
}

export function SiteNotice({ session = site }: { session?: NoticeSession }) {
  const state = useSyncExternalStore(
    session.subscribe,
    () => session.state,
    () => session.state,
  );
  if (state.status !== "off") return null;
  return (
    <aside className="notice" role="note" aria-live="polite">
      <span>{SITE_NOTICE[state.reason ?? "unknown"]}</span>
      <span className="notice-acts">
        <button type="button" className="linkish" onClick={() => void session.refresh()}>
          try again
        </button>
      </span>
    </aside>
  );
}

export function Notice() {
  return mock ? <MockNotice m={mock} /> : <SiteNotice />;
}
