// Deterministic randomness for the mock simulation: the same seed gives the same board on every reload.
import { getAddress } from "viem";
import type { Address, Hash } from "../types";

/** 53-bit string hash (cyrb53). */
export function hash53(s: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** A small, fast PRNG (mulberry32) with the draws the simulation needs. */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 1;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** Standard normal (Box-Muller). */
  normal(): number {
    const u = Math.max(this.next(), 1e-12);
    const v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  /** A size around `median`, spread by `sigma` in log space. */
  lognormal(median: number, sigma: number): number {
    return median * Math.exp(sigma * this.normal());
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)] as T;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}

/** 32 hex bytes from a string, cheaply (no keccak per event). */
export function fakeHash(s: string): Hash {
  let out = "";
  for (let i = 0; out.length < 64; i++) out += hash53(s, i).toString(16).padStart(14, "0").slice(0, 14);
  return `0x${out.slice(0, 64)}`;
}

/** A checksummed address from a string, optionally with a fixed hex prefix. */
export function fakeAddress(s: string, prefix = ""): Address {
  const body = fakeHash(`addr:${s}`).slice(2, 42);
  return getAddress(`0x${(prefix + body).slice(0, 40)}`);
}
