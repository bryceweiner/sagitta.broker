// Market hours for Chainlink feeds, from the `marketHours` attribute Chainlink publishes per feed. Chain 4663 has two:
//
// - "Crypto" (23 feeds, including ETH, BTC, LINK and GLD): 24/7/365, no close.
// - "US_Equities_24/5" (the 35 Robinhood stock and ETF feeds): "24 hours a day, 5 days a week: 18:00 ET Sunday to 17:00
//   ET Friday ... Feeds are not updated on weekends or US equity market holidays" (docs.chain.link, "Selecting Quality
//   Data Feeds", read 2026-11-04). A holiday is treated like a Saturday: closed from 17:00 ET the evening before to
//   18:00 ET on the holiday itself, when the session for the next trading day opens.
//
// Observed on AAPL / USD over the weekend of 2026-10-31 (test/fixtures/chainlink-aapl-weekend.json): the last round on
// Friday came at 15:51 EDT and the first after the weekend at Sunday 20:00:44 EST, a 53.2 h gap, inside the documented
// closure. Early closes (13:00 ET after Thanksgiving and on Christmas Eve) are not modelled; the Sunday 18:00–20:00
// open hours tend to be quiet.
//
// Everything is computed from rules (US DST since 2007, NYSE's holiday rules), so it needs no data file and no Intl.

export type FeedSchedule = "crypto" | "us_equities_24/5";

export type MarketState = {
  readonly open: boolean;
  readonly reason: "weekend" | "holiday" | null;
  /** The next open/close transition (unix s), or null for a market that never closes. */
  readonly next: number | null;
};

const DAY = 86_400_000;
const CLOSE_MIN = 17 * 60; // 17:00 ET
const OPEN_MIN = 18 * 60; // 18:00 ET

// ---------- calendar rules ----------

/** Day of month of the nth `weekday` (0 = Sunday) of `month` (0-based) in `year`; n = -1 for the last one. */
export function nthWeekday(year: number, month: number, weekday: number, n: number): number {
  if (n > 0) {
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  }
  const last = new Date(Date.UTC(year, month + 1, 0));
  return last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7);
}

/** Easter Sunday (Gregorian, anonymous algorithm) as [month (0-based), day]. */
export function easter(year: number): [number, number] {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);

/** A fixed-date holiday moved off the weekend: Saturday to Friday, Sunday to Monday. */
function observed(y: number, m: number, d: number): string {
  const dow = new Date(Date.UTC(y, m, d)).getUTCDay();
  return dow === 6 ? iso(y, m, d - 1) : dow === 0 ? iso(y, m, d + 1) : iso(y, m, d);
}

const holidayCache = new Map<number, ReadonlySet<string>>();

/**
 * NYSE full-day holidays in `year`, as YYYY-MM-DD. New Year's Day on a Saturday is not moved back into December (NYSE
 * Rule 7.2); Juneteenth counts from 2022.
 */
export function nyseHolidays(year: number): ReadonlySet<string> {
  const hit = holidayCache.get(year);
  if (hit) return hit;
  const out = new Set<string>();
  const ny = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  if (ny !== 6) out.add(observed(year, 0, 1));
  out.add(iso(year, 0, nthWeekday(year, 0, 1, 3))); // Martin Luther King Jr. Day
  out.add(iso(year, 1, nthWeekday(year, 1, 1, 3))); // Washington's Birthday
  const [em, ed] = easter(year);
  out.add(iso(year, em, ed - 2)); // Good Friday
  out.add(iso(year, 4, nthWeekday(year, 4, 1, -1))); // Memorial Day
  if (year >= 2022) out.add(observed(year, 5, 19)); // Juneteenth
  out.add(observed(year, 6, 4)); // Independence Day
  out.add(iso(year, 8, nthWeekday(year, 8, 1, 1))); // Labor Day
  out.add(iso(year, 10, nthWeekday(year, 10, 4, 4))); // Thanksgiving
  out.add(observed(year, 11, 25)); // Christmas
  holidayCache.set(year, out);
  return out;
}

// ---------- US Eastern time ----------

/** Whether US Eastern is on daylight time at `utcMs`: second Sunday of March 07:00 UTC to first Sunday of November 06:00 UTC. */
export function easternDst(utcMs: number): boolean {
  const y = new Date(utcMs).getUTCFullYear();
  const start = Date.UTC(y, 2, nthWeekday(y, 2, 0, 2), 7);
  const end = Date.UTC(y, 10, nthWeekday(y, 10, 0, 1), 6);
  return utcMs >= start && utcMs < end;
}

/** US Eastern's offset from UTC in hours at `utcMs`. */
export const easternOffset = (utcMs: number): -4 | -5 => (easternDst(utcMs) ? -4 : -5);

type Local = { y: number; m: number; d: number; dow: number; min: number };

function eastern(utcMs: number): Local {
  const t = new Date(utcMs + easternOffset(utcMs) * 3_600_000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), dow: t.getUTCDay(), min: t.getUTCHours() * 60 + t.getUTCMinutes() };
}

/** UTC ms of a US Eastern wall-clock time (never near the 02:00 DST switch here). */
function easternToUtc(y: number, m: number, d: number, min: number): number {
  const guess = Date.UTC(y, m, d) + min * 60_000 + 5 * 3_600_000;
  return Date.UTC(y, m, d) + min * 60_000 - easternOffset(guess) * 3_600_000;
}

// ---------- schedules ----------

function closedReason(schedule: FeedSchedule, utcMs: number): MarketState["reason"] {
  if (schedule === "crypto") return null;
  const l = eastern(utcMs);
  if (l.dow === 6 || (l.dow === 5 && l.min >= CLOSE_MIN) || (l.dow === 0 && l.min < OPEN_MIN)) return "weekend";
  if (l.min < OPEN_MIN && nyseHolidays(l.y).has(iso(l.y, l.m, l.d))) return "holiday";
  if (l.min >= CLOSE_MIN) {
    const n = new Date(Date.UTC(l.y, l.m, l.d + 1));
    if (nyseHolidays(n.getUTCFullYear()).has(n.toISOString().slice(0, 10))) return "holiday";
  }
  return null;
}

/** Whether the feed's market is open at `ts` (unix s), why not, and when that changes. */
export function marketState(schedule: FeedSchedule, ts: number): MarketState {
  const ms = ts * 1000;
  const reason = closedReason(schedule, ms);
  if (schedule === "crypto") return { open: true, reason: null, next: null };
  // Transitions only happen at 17:00 or 18:00 ET: the first such boundary with a different state is the next change.
  const l = eastern(ms);
  for (let day = 0; day < 15; day++) {
    for (const min of [CLOSE_MIN, OPEN_MIN]) {
      const b = easternToUtc(l.y, l.m, l.d + day, min);
      if (b <= ms) continue;
      if ((closedReason(schedule, b) === null) !== (reason === null)) return { open: reason === null, reason, next: b / 1000 };
    }
  }
  return { open: reason === null, reason, next: null };
}

/** Open-market seconds in [a, b): how much of a feed's heartbeat has really elapsed. */
export function openSecondsBetween(schedule: FeedSchedule, a: number, b: number): number {
  if (b <= a) return 0;
  if (schedule === "crypto") return b - a;
  let t = a;
  let total = 0;
  while (t < b) {
    const s = marketState(schedule, t);
    const end = s.next === null ? b : Math.min(s.next, b);
    if (s.open) total += end - t;
    t = end;
  }
  return total;
}

export type FeedHealth = {
  readonly schedule: FeedSchedule;
  readonly market: MarketState;
  readonly lastUpdate: number | null;
  /** Wall-clock seconds since the last update. */
  readonly age: number | null;
  /** Open-market seconds since the last update. */
  readonly openAge: number | null;
  /** open: updating on schedule; closed: market hours say no updates; stale: open but past heartbeat + grace. */
  readonly state: "open" | "closed" | "stale" | "unknown";
};

/** A feed's status at `now` (unix s) given its last update. Staleness counts only open-market time. */
export function feedHealth(schedule: FeedSchedule, heartbeat: number, lastUpdate: number | null, now: number, graceSec = 300): FeedHealth {
  const market = marketState(schedule, now);
  if (lastUpdate === null) return { schedule, market, lastUpdate, age: null, openAge: null, state: market.open ? "unknown" : "closed" };
  const age = Math.max(0, now - lastUpdate);
  const openAge = openSecondsBetween(schedule, lastUpdate, now);
  const state = !market.open ? "closed" : openAge > heartbeat + graceSec ? "stale" : "open";
  return { schedule, market, lastUpdate, age, openAge, state };
}

/** Chainlink's `docs.marketHours` attribute to a schedule. */
export function scheduleOf(marketHours: string): FeedSchedule {
  const m = marketHours.toLowerCase();
  if (m === "crypto") return "crypto";
  if (m === "us_equities_24/5") return "us_equities_24/5";
  throw new Error(`no schedule for market hours "${marketHours}"`);
}
