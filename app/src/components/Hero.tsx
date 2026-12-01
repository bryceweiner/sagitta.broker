// The rotating three-line hero: the house device from fly-trader (web/src/site.ts L74-91) as betterbot's React version
// draws it (components/layout/HeroHeadline.tsx). Every passage sits in one grid cell, so nothing reflows on a swap;
// the middle line is copper. Reduced motion gets the first passage only. The Pro board and the Simple front page both
// open with it; `className` lets each size it.
import { useEffect, useState } from "react";

// Lines stay under ~16 characters so each passage holds three lines on a 390 px phone.
// Stocks lead (owner, 2026-11-07): the first passage, which reduced motion keeps, names them.
const PASSAGES: ReadonlyArray<readonly [string, string, string]> = [
  ["NVDA. TSLA. SPY.", "Long or short.", "100× either way."],
  ["Every reading", "pays the winner.", "In HYPE."],
  ["Stocks and crypto,", "two pots each.", "One bow."],
];
const HOLD_MS = 4000;

export function Hero({ className = "" }: { className?: string }) {
  const [index, setIndex] = useState(0);
  const [leaving, setLeaving] = useState<number | null>(null);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const id = setInterval(() => {
      setIndex((i) => {
        setLeaving(i);
        return (i + 1) % PASSAGES.length;
      });
    }, HOLD_MS);
    return () => clearInterval(id);
  }, []);
  return (
    <h1 className={`hero-title display ${className}`}>
      {PASSAGES.map((lines, i) => {
        const state = i === index ? (leaving === null ? "" : "hero-in") : i === leaving ? "hero-out" : "hero-idle";
        return (
          <span key={lines.join("|")} aria-hidden={i !== index} className={`passage ${state}`}>
            <span className="line">{lines[0]}</span>
            <span className="line accent">{lines[1]}</span>
            <span className="line">{lines[2]}</span>
          </span>
        );
      })}
    </h1>
  );
}
