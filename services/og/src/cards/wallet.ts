// A wallet's book (/p/:wallet): how many sides it is on, what they are worth at pot NAV, and its five largest.
// Worth is shares × NAV in HYPE (there is no curve price), with a USD hint when the box passes HYPE/USD;
// pending tickets and claimable HYPE join the summary; the rows sit in a house panel on the right.
import type { Assets } from "../assets";
import { body, col, display, h, micro, mono, row, tri, type El } from "../el";
import { hype, lev, money, short } from "../format";
import { drawable, tickerText } from "../text";
import { C, COL, H, HARD_SHADOW, PAD } from "../theme";
import type { WalletCardData, WalletPosition } from "../types";
import { FOOTER, frame, panel } from "./frame";
import { fitMono } from "./market";

const ROWS = 5;
/** Five rows plus the "+N more" line fill the main area; fewer rows end the panel early, showing more sky. */
const ROW_H = 80;

function line(p: WalletPosition, has: Assets["has"], last: boolean): El {
  const up = p.side === "up";
  const color = up ? C.up : C.down;
  const sym = tickerText(p, drawable(p.symbol, has, 9) || "COIN");
  return row(
    { justifyContent: "space-between", alignItems: "center", padding: "0 22px", height: ROW_H, borderBottom: last ? "none" : `2px solid ${C.rule}` },
    row(
      { alignItems: "center", gap: 12 },
      mono(sym, 24, C.textPrimary),
      tri(up, 15, color),
      mono(up ? "UP" : "DOWN", 18, color),
    ),
    col(
      { alignItems: "flex-end", gap: 2 },
      mono(hype(p.worthHype), 22, C.textMono),
      p.payout === null || p.payout === undefined ? null : mono(`${lev(p.payout)} payout`, 15, C.textSecondary, 400),
    ),
  );
}

export function walletCard(w: WalletCardData, a: Assets): El {
  const mainH = H - PAD.top - PAD.bottom - FOOTER;
  const positions = [...w.positions].sort((x, y) => (y.worthHype ?? 0) - (x.worthHype ?? 0));
  const n = positions.length;
  const total = positions.reduce((s, p) => s + (p.worthHype ?? 0), 0);
  const worth = hype(total);
  const extras = [
    w.pendingTickets ? `${w.pendingTickets} pending ticket${w.pendingTickets === 1 ? "" : "s"}` : null,
    w.claimableHype ? `${hype(w.claimableHype)} to claim` : null,
  ].filter((x): x is string => x !== null);

  const left = col(
    { width: COL.left, height: mainH, justifyContent: "space-between" },
    col(
      { gap: 14 },
      row({ gap: 12, alignItems: "center" }, micro(short(w.address), C.textMono, 19, false), micro("· book")),
      display(n ? `${n} position${n === 1 ? "" : "s"}` : "No positions", 72),
    ),
    col(
      { gap: 10 },
      micro("Worth at pot NAV"),
      mono(worth, fitMono(worth, COL.left, 64, 32), C.textPrimary),
      w.hypeUsd ? mono(`≈ ${money(total * w.hypeUsd)}`, 26, C.textSecondary, 400) : null,
    ),
    extras.length
      ? micro(extras.join(" · "), C.accent)
      : body(n ? "Every side at ±100×. Nothing liquidates, and the other side pays." : "Take aim at sagitta.broker. Nothing liquidates.", 24),
  );

  // An empty book leaves the right side to the constellation.
  const shown = positions.slice(0, ROWS);
  const right = shown.length
    ? panel(
        { width: COL.right, alignSelf: "flex-start", boxShadow: HARD_SHADOW },
        ...shown.map((p, i) => line(p, a.has, i === shown.length - 1 && n <= ROWS)),
        n > ROWS ? row({ height: 46, alignItems: "center", padding: "0 22px" }, micro(`+${n - ROWS} more`)) : null,
      )
    : null;
  return frame(a, "±100× · nothing liquidates", h("div", { style: { display: "flex", gap: COL.gap, height: mainH } }, left, right));
}
