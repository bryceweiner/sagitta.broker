// The bare link: the elevator pitch, with the constellation left clear on the right. Changes: Sagitta's copy
// (tokenized stocks first, then crypto feeds, settled in HYPE); one joined row, a house device;
// an optional eyebrow/headline/body gives /meta and a wallet with no positions a branded card of their own.
import type { Assets } from "../assets";
import { body, col, display, h, micro, row, type El } from "../el";
import { plain } from "../text";
import { C, COL, H, PAD } from "../theme";
import type { SiteCardData } from "../types";
import { FOOTER, frame } from "./frame";
import { fitDisplay } from "./market";

/** Three steps, numbered in Roman capitals. */
const STEPS = [
  ["I", "Choose a market"],
  ["II", "Take aim"],
  ["III", "Exit any time"],
] as const;

/** The house's joined button row: boxes sharing 2px rules. */
function steps(): El {
  return row(
    { border: `2px solid ${C.ruleBright}`, background: C.panel },
    ...STEPS.map(([n, s], i) =>
      row(
        { alignItems: "center", gap: 12, padding: "10px 18px", borderLeft: i === 0 ? "none" : `2px solid ${C.ruleBright}` },
        display(n, 28, C.accent),
        body(s, 20, C.textPrimary),
      ),
    ),
  );
}

function pitch(): El {
  const size = 76;
  return col(
    { gap: 6 },
    display("Call it.", size),
    display("100×,", size, C.accent),
    row({ gap: 22 }, display("Up", size, C.up), display("or", size, C.textSecondary), display("down.", size, C.down)),
  );
}

function custom(d: SiteCardData): El {
  const headline = plain(d.headline ?? "", 90);
  // Up to three lines of display type in the left column: size by length.
  const size = headline.length <= 24 ? 72 : headline.length <= 48 ? 58 : 46;
  return col(
    { gap: 22 },
    d.eyebrow ? micro(plain(d.eyebrow, 60), C.accent) : null,
    h("div", { style: { display: "flex", flexWrap: "wrap", width: COL.left } }, display(headline, Math.min(size, fitDisplay(headline, COL.left * 3, size)), C.textPrimary, { lineHeight: 1.08, flexWrap: "wrap", width: COL.left })),
    d.body ? body(plain(d.body, 220), 24, C.textSecondary, { width: COL.left }) : null,
  );
}

export function siteCard(a: Assets, d: SiteCardData = {}): El {
  const mainH = H - PAD.top - PAD.bottom - FOOTER;
  const main = d.headline
    ? col({ width: COL.left, height: mainH, justifyContent: "center" }, custom(d))
    : col(
        { width: COL.left, height: mainH, justifyContent: "space-between" },
        micro("±100× · up or down · Elysium", C.accent),
        pitch(),
        body("Tokenized stocks first, then crypto feeds. On every reading the losing pot moves to the winning one. Nothing liquidates.", 24, C.textSecondary, { width: COL.left }),
        steps(),
      );
  return frame(a, "Settles in HYPE", main);
}
