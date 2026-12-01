// The card's root and footer: no ground of its own (the docs/brand constellation background is spliced
// underneath at render time), the footer carries the brand glyph and the outlined wordmark instead of live text,
// and a 2px rule, the house divider.
import type { Assets } from "../assets";
import { col, h, micro, row, type El, type Kid } from "../el";
import { C, F, H, PAD, W } from "../theme";

/** The footer's height including its rule and gap above, so cards can size their main area. */
export const FOOTER = 66;

export function frame(a: Assets, footerRight: string, main: El): El {
  return col(
    { width: W, height: H, padding: `${PAD.top}px ${PAD.x}px ${PAD.bottom}px`, fontFamily: F.body, color: C.textPrimary },
    main,
    footer(a, footerRight),
  );
}

function footer(a: Assets, right: string): El {
  const mark = 24;
  return row(
    { alignItems: "center", justifyContent: "space-between", borderTop: `2px solid ${C.rule}`, paddingTop: 16, marginTop: 22, height: FOOTER - 22 },
    row(
      { alignItems: "center", gap: 14 },
      h("img", { src: a.glyph, width: 34, height: 34 }),
      h("img", { src: a.wordmark, width: Math.round(mark * a.wordmarkAspect), height: mark }),
    ),
    micro(right),
  );
}

/** A bordered panel in the house style: square, 2px rule, the see-through surface, optional hard shadow. */
export function panel(style: Record<string, unknown>, ...kids: Kid[]): El {
  return col({ border: `2px solid ${C.rule}`, background: C.panel, ...style }, ...kids);
}
