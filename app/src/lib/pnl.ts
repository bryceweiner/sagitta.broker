// Cost basis and P&L for a wallet's sides, from its own feed (mint and redeem fills), plus simple and compounded
// annualisation. Units: HYPE. A commit is not a trade until it fills, so commits and refunds carry no basis.
import type { Ev } from "../data/types";

export type Basis = { inEth: number; outEth: number; shIn: number; shOut: number; first: number; last: number; n: number };

/** Per `${market}:${side}`: what this wallet paid in, took out, and how many shares moved each way. */
export function basisByPosition(evs: Ev[], actor: string): Map<string, Basis> {
  const m = new Map<string, Basis>();
  const me = actor.toLowerCase();
  for (const e of evs) {
    if (e.actor.toLowerCase() !== me || e.side === undefined) continue;
    if (e.kind !== "mint" && e.kind !== "redeem") continue;
    const k = `${e.market.toLowerCase()}:${e.side}`;
    const b = m.get(k) ?? { inEth: 0, outEth: 0, shIn: 0, shOut: 0, first: e.ts, last: e.ts, n: 0 };
    const q = Number(BigInt(e.eth ?? "0")) / 1e18;
    const t = Number(BigInt(e.shares ?? "0")) / 1e18;
    if (e.kind === "mint") {
      b.inEth += q;
      b.shIn += t;
    } else {
      b.outEth += q;
      b.shOut += t;
    }
    b.first = Math.min(b.first, e.ts);
    b.last = Math.max(b.last, e.ts);
    b.n++;
    m.set(k, b);
  }
  return m;
}

export type Pnl = {
  /** total paid in */
  cost: number;
  /** taken out minus the cost of what was redeemed */
  realized: number;
  /** what's held now minus what it cost */
  unrealized: number;
  /** (realized + unrealized) / cost */
  ret: number;
  days: number;
  apr: number | null;
  apy: number | null;
};

const YEAR = 365.25;

/** Simple and compounded annualisation of a return earned over `days`. Under an hour it is noise, so null. */
export function annualize(ret: number, days: number): { apr: number | null; apy: number | null } {
  if (!(days >= 1 / 24)) return { apr: null, apy: null };
  const apr = ret * (YEAR / days);
  const apy = 1 + ret <= 0 ? -1 : Math.pow(1 + ret, YEAR / days) - 1;
  return { apr, apy };
}

/** Average cost basis: realized on what was redeemed, unrealized on what is still held (valued at `value`). */
export function positionPnl(b: Basis | undefined, heldShares: number, value: number, now: number): Pnl | null {
  if (!b || b.inEth <= 0 || b.shIn <= 0) return null;
  const cps = b.inEth / b.shIn;
  const soldCost = Math.min(b.inEth, cps * b.shOut);
  const realized = b.outEth - soldCost;
  const heldCost = Math.max(0, Math.min(b.inEth - soldCost, cps * heldShares));
  const unrealized = value - heldCost;
  const ret = (realized + unrealized) / b.inEth;
  const days = Math.max(0, (now - b.first) / 86400);
  return { cost: b.inEth, realized, unrealized, ret, days, ...annualize(ret, days) };
}

/** A wallet's positions as one: sums, and a cost-weighted holding period. */
export function aggregatePnl(items: (Pnl | null | undefined)[]): Pnl | null {
  const xs = items.filter((x): x is Pnl => !!x);
  if (!xs.length) return null;
  const cost = xs.reduce((s, x) => s + x.cost, 0);
  if (cost <= 0) return null;
  const realized = xs.reduce((s, x) => s + x.realized, 0);
  const unrealized = xs.reduce((s, x) => s + x.unrealized, 0);
  const days = xs.reduce((s, x) => s + x.days * x.cost, 0) / cost;
  const ret = (realized + unrealized) / cost;
  return { cost, realized, unrealized, ret, days, ...annualize(ret, days) };
}

/** "+12.3%", "−4.1%", ">9,999%": annualised numbers explode on young positions, so they are capped, not hidden. */
export function fmtAnnual(x: number | null): string {
  if (x === null || Number.isNaN(x)) return "—";
  if (x > 99.99) return ">9,999%";
  if (x < -99.99) return "<−9,999%";
  const p = Math.abs(x * 100);
  const digits = p >= 100 ? 0 : p >= 10 ? 1 : 2;
  return `${x < 0 ? "−" : "+"}${p.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })}%`;
}

export function fmtAge(days: number): string {
  if (days < 1 / 24) return `${Math.max(1, Math.round(days * 1440))} min`;
  if (days < 1) return `${Math.round(days * 24)} h`;
  if (days < 60) return `${days.toFixed(days < 10 ? 1 : 0)} d`;
  return `${(days / 30.44).toFixed(1)} mo`;
}

/**
 * Realized P&L from a wallet's own fills, average cost per position (the same rule as above): every redeem inside the
 * window realizes its proceeds minus the cost of the shares it moved. Port of Terminal.tsx `realizedFrom`.
 */
export function realizedFrom(evs: Ev[], me: string, since: number) {
  const pos = new Map<string, { q: number; t: number }>();
  let net = 0;
  let vol = 0;
  let closed = 0;
  let won = 0;
  const series: { ts: number; price: number }[] = [];
  const lower = me.toLowerCase();
  for (const e of [...evs].sort((a, b) => a.ts - b.ts)) {
    if (e.actor.toLowerCase() !== lower || e.side === undefined) continue;
    if (e.kind !== "mint" && e.kind !== "redeem") continue;
    const q = Number(BigInt(e.eth ?? "0")) / 1e18;
    const t = Number(BigInt(e.shares ?? "0")) / 1e18;
    const k = `${e.market}:${e.side}`;
    const p = pos.get(k) ?? { q: 0, t: 0 };
    const inWin = e.ts >= since;
    if (e.kind === "mint") {
      p.q += q;
      p.t += t;
    } else {
      const cost = p.t > 0 ? Math.min(p.q, (p.q / p.t) * t) : 0;
      p.q -= cost;
      p.t = Math.max(0, p.t - t);
      if (inWin) {
        const r = q - cost;
        net += r;
        closed++;
        if (r > 0) won++;
        series.push({ ts: e.ts, price: net });
      }
    }
    pos.set(k, p);
    if (inWin) vol += q;
  }
  return { net, vol, closed, won, series };
}
