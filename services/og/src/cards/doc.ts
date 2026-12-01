// A docs.sagitta.broker page's card: its section and title, with its one-line description, on the brand background, so
// a docs link unfurls as that page. The site's frame, fonts and constellation: the words sit in the left column and the
// right stays sky. docs/site renders one per page at build time (src/integrations/cards.ts).
import type { Assets } from "../assets";
import { body, col, display, h, micro, type El } from "../el";
import { drawable } from "../text";
import { C, COL, H, PAD } from "../theme";
import type { DocCardData } from "../types";
import { FOOTER, frame } from "./frame";
import { fitDisplay } from "./market";

/** The footer's right-hand label: where the page lives. */
export const DOCS_HOST = "docs.sagitta.broker";

export function docCard(a: Assets, d: DocCardData): El {
  const mainH = H - PAD.top - PAD.bottom - FOOTER;
  const title = drawable(d.title, a.has, 80) || "Sagitta Docs";
  const section = drawable(d.section ?? "", a.has, 40);
  const description = drawable(d.description ?? "", a.has, 180);
  // Up to three lines of display type in the left column: size by length, as the site card's headline.
  const size = title.length <= 18 ? 74 : title.length <= 40 ? 60 : 48;
  return frame(
    a,
    DOCS_HOST,
    col(
      { width: COL.left, height: mainH, justifyContent: "center", gap: 26 },
      micro(section ? `Docs · ${section}` : "Docs", C.accent),
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", width: COL.left } },
        display(title, Math.min(size, fitDisplay(title, COL.left * 3, size)), C.textPrimary, { lineHeight: 1.08, flexWrap: "wrap", width: COL.left }),
      ),
      description ? body(description, 25, C.textSecondary, { width: COL.left }) : null,
    ),
  );
}
