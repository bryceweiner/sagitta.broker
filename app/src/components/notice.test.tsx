// The site notice (components/Notice.tsx): nothing while the page has its site token or is getting one; while it runs
// without one, a quiet line worded by why, with a way to try again. The words are plain and say the site still works.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SiteOffReason, SiteState } from "../session/site";
import { SITE_NOTICE, SiteNotice } from "./Notice";

const session = (state: SiteState) => ({ state, subscribe: () => () => {}, refresh: async () => {} });
/** The notice's markup, with React's escaped apostrophes put back. */
const html = (state: SiteState) => renderToStaticMarkup(<SiteNotice session={session(state)} />).replaceAll("&#x27;", "'");

describe("the site notice", () => {
  test("silent unless the page is off", () => {
    for (const status of ["idle", "pending", "ready"] as const) expect(html({ status, reason: null })).toBe("");
  });

  test("worded by cause: Turnstile did not run, the server issues no sessions, a passing problem; neutral when unknown", () => {
    const reasons: SiteOffReason[] = ["check", "server", "temporary", "unknown"];
    const texts = reasons.map((reason) => html({ status: "off", reason }));
    expect(texts[0]).toContain("the site's automatic browser check didn't run, perhaps because a content blocker stopped it");
    expect(texts[1]).toContain("the site isn't setting up browser sessions at the moment");
    expect(texts[2]).toContain("a passing problem kept the site from setting up this browser's session");
    expect(texts[3]).toContain("the page keeps trying to speed back up");
    // each different, each a quiet note with a retry, each saying trading is unaffected
    expect(new Set(texts).size).toBe(4);
    for (const t of texts) {
      expect(t).toContain('role="note"');
      expect(t).toContain("try again");
      expect(t).toContain("Trading still works.");
    }
    // an off page with no reason reads neutrally
    expect(html({ status: "off", reason: null })).toContain(SITE_NOTICE.unknown);
  });

  test("no blame, no jargon: it never says error, failed, blocked or token", () => {
    for (const text of Object.values(SITE_NOTICE)) expect(text).not.toMatch(/\b(error|failed|blocked|token|turnstile|captcha)\b/i);
  });
});
