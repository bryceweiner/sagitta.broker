// An exact Uniswap V3 tick profile rebuilt from Mint and Burn logs (liquidityGross and liquidityNet per tick).
//
// A pool starts with no initialized ticks at Initialize; every Mint adds `amount` to liquidityGross at both ends,
// +amount to liquidityNet at tickLower and −amount at tickUpper, and a Burn subtracts the same. A tick is initialized
// while its liquidityGross is nonzero (Tick.update). Replaying every log from creation therefore gives the whole
// profile at any moment, which the hourly archive samples (±1,300 ticks) only showed once an hour.

export class TickProfile {
  /** Initialized ticks, ascending. */
  private readonly sorted: number[] = [];
  private readonly net = new Map<number, bigint>();
  private readonly gross = new Map<number, bigint>();

  get size(): number {
    return this.sorted.length;
  }

  /** Applies a Mint (sign +1) or Burn (sign −1) of `amount` liquidity on [lower, upper). */
  modify(lower: number, upper: number, amount: bigint, sign: 1 | -1): void {
    if (amount === 0n) return;
    const d = sign === 1 ? amount : -amount;
    this.bump(lower, d, d);
    this.bump(upper, d, -d);
  }

  private bump(t: number, dGross: bigint, dNet: bigint): void {
    const g0 = this.gross.get(t) ?? 0n;
    const g1 = g0 + dGross;
    if (g1 < 0n) throw new Error(`liquidityGross below zero at tick ${t}`);
    const n1 = (this.net.get(t) ?? 0n) + dNet;
    if (g1 === 0n) {
      this.gross.delete(t);
      this.net.delete(t);
      const i = this.indexOf(t);
      if (i < this.sorted.length && this.sorted[i] === t) this.sorted.splice(i, 1);
      return;
    }
    if (g0 === 0n) this.sorted.splice(this.indexOf(t), 0, t);
    this.gross.set(t, g1);
    this.net.set(t, n1);
  }

  /** First index whose tick is ≥ t. */
  private indexOf(t: number): number {
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sorted[mid]! < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Initialized ticks in [lo, hi] with their liquidityNet, ascending (the archive sampler's shape). */
  window(lo: number, hi: number): [number, bigint][] {
    const out: [number, bigint][] = [];
    for (let i = this.indexOf(lo); i < this.sorted.length && this.sorted[i]! <= hi; i++) {
      const t = this.sorted[i]!;
      out.push([t, this.net.get(t)!]);
    }
    return out;
  }

  /** Number of initialized ticks in [lo, hi) (a band walk reads each one: about 9.3k gas per tick, core.md §5.5a). */
  count(lo: number, hi: number): number {
    return this.indexOf(hi) - this.indexOf(lo);
  }
}
