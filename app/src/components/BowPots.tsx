// The pots drawn as two halves of a bow, per the spec: the mark's crescent (docs/brand/mark-up.svg, 11 units at the grip)
// split where the UP pot's share of the total ends, with the arrow nocked at the split. Both halves stay copper; the
// words and numbers carry UP and DOWN.
import { useId } from "react";
import { color } from "@sagitta/tokens";
import { usePrices } from "../hooks/price";
import { hypeNum, hype, lev as fmtLev, usdShort } from "../lib/format";

const CRESCENT = "M-77.94 -45A104.29 104.29 0 0 1 77.94 -45A138.56 138.56 0 0 0 -77.94 -45Z";
const SPAN = 155.88;

export function BowPots({ up, down, levUp, levDown, size = "sm" }: { up: bigint; down: bigint; levUp: number; levDown: number; size?: "sm" | "lg" }) {
  const id = `b${useId().replace(/:/g, "")}`;
  const px = usePrices();
  const total = up + down;
  const empty = total === 0n;
  const u = empty ? 0.5 : Number(up) / Number(total);
  const x = -77.94 + SPAN * Math.min(0.995, Math.max(0.005, u));
  const label = empty ? "Both pots empty" : `UP pot ${(u * 100).toFixed(0)} percent, DOWN pot ${(100 - u * 100).toFixed(0)} percent`;
  return (
    <div className={`bowpots ${size}`}>
      <svg viewBox="-92 -104 184 72" role="img" aria-label={label}>
        <defs>
          <linearGradient id={`${id}c`} gradientUnits="userSpaceOnUse" x1="80" y1="-100" x2="-80" y2="-30">
            <stop offset="0" stopColor={color.accentHi} />
            <stop offset="0.45" stopColor={color.accent} />
            <stop offset="1" stopColor={color.accentShade} />
          </linearGradient>
          <clipPath id={`${id}u`}>
            <rect x="-92" y="-104" width={x + 92 - 1.2} height="80" />
          </clipPath>
          <clipPath id={`${id}d`}>
            <rect x={x + 1.2} y="-104" width={92 - x} height="80" />
          </clipPath>
        </defs>
        {/* the braced string */}
        <path d="M-77.94 -45L77.94 -45" className="bp-string" />
        {empty ? (
          <path d={CRESCENT} className="bp-empty" />
        ) : (
          <>
            <path d={CRESCENT} fill={`url(#${id}c)`} clipPath={`url(#${id}u)`} />
            <path d={CRESCENT} fill={`url(#${id}c)`} opacity="0.55" clipPath={`url(#${id}d)`} />
            {/* the arrow, nocked on the string at the split */}
            <path d={`M${x.toFixed(2)} -36V-92`} className="bp-arrow" />
            <path d={`M${x.toFixed(2)} -100L${(x + 5).toFixed(2)} -89L${x.toFixed(2)} -92L${(x - 5).toFixed(2)} -89Z`} className="bp-head" />
          </>
        )}
      </svg>
      <div className="bp-legend num">
        <span className="up">
          <span aria-hidden>▲</span> UP {hype(hypeNum(up), 3)}
          {size === "lg" && <small> · {usdShort(px.weiUsd(up))}</small>}
          <b> · pays {fmtLev(levUp)}</b>
        </span>
        <span className="down">
          <b>pays {fmtLev(levDown)} · </b>
          {size === "lg" && <small>{usdShort(px.weiUsd(down))} · </small>}
          {hype(hypeNum(down), 3)} DOWN <span aria-hidden>▼</span>
        </span>
      </div>
    </div>
  );
}
