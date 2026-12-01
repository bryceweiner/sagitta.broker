// Compact growable columns for the replay's per-pool series, and their binary round trip under backtest/data/.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

export class Columns<K extends string> {
  n = 0;
  private cap: number;
  readonly cols: Record<K, Float64Array>;

  constructor(
    readonly names: readonly K[],
    cap = 1 << 16,
  ) {
    this.cap = cap;
    this.cols = Object.fromEntries(names.map((k) => [k, new Float64Array(cap)])) as Record<K, Float64Array>;
  }

  push(row: Record<K, number>): void {
    if (this.n === this.cap) this.grow();
    for (const k of this.names) this.cols[k][this.n] = row[k];
    this.n++;
  }

  /** Overwrites the last row. */
  setLast(row: Record<K, number>): void {
    for (const k of this.names) this.cols[k][this.n - 1] = row[k];
  }

  get(k: K, i: number): number {
    return this.cols[k][i]!;
  }

  private grow(): void {
    this.cap *= 2;
    for (const k of this.names) {
      const a = new Float64Array(this.cap);
      a.set(this.cols[k]);
      (this.cols as Record<K, Float64Array>)[k] = a;
    }
  }

  save(file: string): void {
    const header = Buffer.from(`${JSON.stringify({ names: this.names, n: this.n })}\n`);
    const parts: Buffer[] = [header];
    for (const k of this.names) parts.push(Buffer.from(this.cols[k].buffer, 0, this.n * 8));
    writeFileSync(file, Buffer.concat(parts));
  }

  static load<K extends string>(file: string): Columns<K> {
    if (!existsSync(file)) throw new Error(`missing ${file}: run replay first`);
    const buf = readFileSync(file);
    const nl = buf.indexOf(10);
    const { names, n } = JSON.parse(buf.subarray(0, nl).toString()) as { names: K[]; n: number };
    const c = new Columns<K>(names, Math.max(1, n));
    let off = nl + 1;
    for (const k of names) {
      const bytes = buf.subarray(off, off + n * 8);
      c.cols[k].set(new Float64Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
      off += n * 8;
    }
    c.n = n;
    return c;
  }
}

/** Index of the last element ≤ x in an ascending column (−1 if none). */
export function lastAtOrBefore(a: Float64Array, n: number, x: number): number {
  let lo = 0;
  let hi = n - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! <= x) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Index of the first element ≥ x in an ascending column (n if none). */
export function firstAtOrAfter(a: Float64Array, n: number, x: number): number {
  let lo = 0;
  let hi = n - 1;
  let ans = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! >= x) {
      ans = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return ans;
}

export const quantile = (sorted: number[], q: number): number => {
  if (!sorted.length) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
};

export const round = (x: number, d = 4): number => (Number.isFinite(x) ? Number(x.toFixed(d)) : x);
