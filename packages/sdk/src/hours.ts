// Market hours for stock tokens that follow their stock's session (the Solana line's app/src/lib/hours.ts, its pure
// calendar): the box fills a stock row's `session` from it, so every client and the share cards read the same word,
// and the app's pages and the mock board call it too. xStocks' and Backpack's tokens trade around the clock. Ondo's
// 24/5 tokens follow the US equity session: nothing from Friday 20:00 to Sunday 20:00 US Eastern or on US market
// holidays. Early closes are not modelled, and holidays only through 2027.

import type { IssuerKey } from "@sagitta/config/solana";

export type Hours = "24/7" | "24/5";

/** Whether a 24/5 token's stock is trading, why not, and when that next changes. */
export interface Session {
  readonly open: boolean;
  /** The next open or close, unix seconds; null for 24/7. */
  readonly next: number | null;
  readonly why: "weekend" | "holiday" | null;
  /** The holiday this closure includes, if any ("Thanksgiving"). */
  readonly holiday: string | null;
}

/** The API's word for a stock's session (api-types StockMarket.session). */
export type StockSession = "open" | "closed" | "weekend";

/** NYSE full-day closures, as observed (a Saturday holiday moves to Friday, a Sunday one to Monday). */
export const HOLIDAYS: Readonly<Record<string, string>> = {
  "2026-01-01": "New Year's Day",
  "2026-01-19": "Martin Luther King Jr. Day",
  "2026-02-16": "Presidents' Day",
  "2026-04-03": "Good Friday",
  "2026-05-25": "Memorial Day",
  "2026-06-19": "Juneteenth",
  "2026-07-03": "Independence Day",
  "2026-09-07": "Labor Day",
  "2026-11-26": "Thanksgiving",
  "2026-12-25": "Christmas",
  "2027-01-01": "New Year's Day",
  "2027-01-18": "Martin Luther King Jr. Day",
  "2027-02-15": "Presidents' Day",
  "2027-03-26": "Good Friday",
  "2027-05-31": "Memorial Day",
  "2027-06-18": "Juneteenth",
  "2027-07-05": "Independence Day",
  "2027-09-06": "Labor Day",
  "2027-11-25": "Thanksgiving",
  "2027-12-24": "Christmas",
};

/** The hours an issuer's tokens keep: Ondo's follow their stock's session (24/5); xStocks' and Backpack's trade around the clock. */
export const stockHours = (issuer: IssuerKey): Hours => (issuer === "ondo" ? "24/5" : "24/7");

const WEEKDAY: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
let fmt: Intl.DateTimeFormat | null = null;

type Et = { readonly date: string; readonly day: number; readonly hour: number };
const cache = new Map<number, Et>();
/** The US Eastern date, weekday and hour. Eastern offsets are whole hours, so one lookup per UTC hour. */
function et(ts: number): Et {
  const hourTs = Math.floor(ts / 3600) * 3600;
  let p = cache.get(hourTs);
  if (p === undefined) {
    fmt ??= new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const x: Record<string, string> = {};
    for (const part of fmt.formatToParts(new Date(hourTs * 1000))) x[part.type] = part.value;
    p = { date: `${x.year}-${x.month}-${x.day}`, day: WEEKDAY[x.weekday ?? ""] ?? 0, hour: Number(x.hour) % 24 };
    if (cache.size > 4096) cache.clear();
    cache.set(hourTs, p);
  }
  return p;
}

/** The 24/5 session a moment belongs to: each runs from 20:00 ET the evening before to 20:00 ET on its own date. */
const sessionDay = (ts: number): Et => et(ts + 4 * 3600);

/** Why a 24/5 token's stock is closed at `ts` (unix seconds), or null while it trades. */
export function closure(ts: number): "weekend" | "holiday" | null {
  const d = sessionDay(ts);
  if (d.day === 0 || d.day === 6) return "weekend";
  return HOLIDAYS[d.date] ? "holiday" : null;
}

export function isSessionOpen(hours: Hours, ts: number): boolean {
  return hours === "24/7" || closure(ts) === null;
}

/** Whether the session is open at `ts`, why not, and when that next changes. */
export function session(hours: Hours, ts: number): Session {
  if (hours === "24/7") return { open: true, next: null, why: null, holiday: null };
  const why = closure(ts);
  const open = why === null;
  let holiday = why === "holiday" ? (HOLIDAYS[sessionDay(ts).date] ?? null) : null;
  let next: number | null = null;
  // boundaries sit on 20:00 Eastern, a whole UTC hour; the longest stretch either way is under a week
  for (let i = 0, t = Math.floor(ts / 3600) * 3600 + 3600; i < 24 * 8; i++, t += 3600) {
    const c = closure(t);
    if ((c === null) !== open) {
      next = t;
      break;
    }
    // a weekend that runs into a holiday is one closure: name the holiday
    if (!open && holiday === null && c === "holiday") holiday = HOLIDAYS[sessionDay(t).date] ?? null;
  }
  return { open, next, why, holiday };
}

/** The API's word for a stock's session: open, closed (a holiday), weekend; null for a token that trades around the clock. */
export function stockSession(hours: Hours, ts: number): StockSession | null {
  if (hours === "24/7") return null;
  const why = closure(ts);
  return why === "weekend" ? "weekend" : why === "holiday" ? "closed" : "open";
}
