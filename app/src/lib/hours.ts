// Market hours for stock tokens that follow their stock's session. The calendar is the SDK's (@sagitta/sdk hours.ts,
// platform-free: the US market holidays through 2027, the 20:00 Eastern session boundary, Ondo's 24/5 and the other
// issuers' 24/7): the box fills a stock row's `session` from it, the share cards print it, and the site and the mock
// board read it here, so all of them say a token's market is closed at the same moment. This module adds only what
// the pages print (the labels) and the regular session the mock board's stock prices move most in.
//
// xStocks' and Backpack's tokens trade around the clock. Ondo's 24/5 tokens follow the US equity session: nothing from
// Friday 20:00 to Sunday 20:00 US Eastern or on US market holidays. A relayed feed has no silence rule: a closure is a
// round's CLOSURE flag (docs/decisions.md, "Flags"), which the signer sets on an Ondo token's first reading after a gap.
// A 24/5 feed read directly (a dormant kind here) goes quiet over the same hours; its last print usually lands near
// Friday's 16:00 close, so a weekend's silence measures about 53 h. Early closes are not modelled.
import { closure, HOLIDAYS, isSessionOpen, session as calendarSession, stockHours, stockSession, type Hours } from "@sagitta/sdk";
import type { FeedSession } from "../data/types";

export { closure, HOLIDAYS, stockHours, stockSession, type Hours };
export type Session = FeedSession;

/** Hours the 24/5 feeds are closed over a plain weekend (Fri 20:00 to Sun 20:00 ET). */
export const WEEKEND_CLOSED_HOURS = 48;
/** The weekend silence a 24/5 feed read directly shows on chain: its last round lands near Friday's 16:00 close. */
export const WEEKEND_SILENCE_HOURS = 53;

/** Whether a token's stock is trading at `ts` (24/7 always). */
export const isOpen = (hours: Hours, ts: number): boolean => isSessionOpen(hours, ts);

/** Whether the session is open at `ts`, why not, and when that next changes (the SDK's calendar). */
export const session = (hours: Hours, ts: number): Session => calendarSession(hours, ts);

const regular = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Monday to Friday 09:30 to 16:00 ET, outside holidays: the regular session, when the stock prices move most. */
export function isRegularHours(ts: number): boolean {
  if (closure(ts) !== null) return false;
  const x: Record<string, string> = {};
  for (const part of regular.formatToParts(new Date(ts * 1000))) x[part.type] = part.value;
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(x.weekday ?? "");
  const h = (Number(x.hour) % 24) + Number(x.minute) / 60;
  return day >= 1 && day <= 5 && h >= 9.5 && h < 16;
}

/** "Sun 8:00 PM ET" */
export function etLabel(ts: number): string {
  return (
    new Date(ts * 1000).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" }) + " ET"
  );
}

/** "41h 12m", "12m", "45s" */
export function untilLabel(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "the weekend", "Thanksgiving", "the weekend and Labor Day": what a closed session is closed for. */
export function closureLabel(s: Session): string {
  if (s.open) return "";
  if (s.why === "holiday") return s.holiday ?? "a market holiday";
  return s.holiday ? `the weekend and ${s.holiday}` : "the weekend";
}
