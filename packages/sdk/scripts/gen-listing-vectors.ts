// Writes contracts/test/vectors/listing.json, the shared vectors that pin src/listing.ts and
// contracts/src/core/lib/ListingLib.sol to each other (contracts/test/unit/ListingVectors.t.sol replays them in
// Solidity; src/listing.test.ts in TypeScript).
//
//   bun packages/sdk/scripts/gen-listing-vectors.ts          (or: bun run --cwd packages/sdk listing-vectors)
//
// The cases are deterministic: fixed edge cases plus a seeded generator.

import * as L from "../src/listing";
import type { Hex } from "../src/market";

const OUT = `${import.meta.dir}/../../../contracts/test/vectors/listing.json`;

// SplitMix64 on BigInt, the same generator as gen-vectors.ts.
const MASK64 = (1n << 64n) - 1n;
let seed = 0x5a9177a1n;
function next64(): bigint {
  seed = (seed + 0x9e3779b97f4a7c15n) & MASK64;
  let z = seed;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return z ^ (z >> 31n);
}
function below(n: number): number {
  return Number(next64() % BigInt(n));
}
function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = below(256);
  return out;
}
function hex(bytes: Uint8Array): Hex {
  return `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
}
const addr = (): Hex => hex(randomBytes(20));
const word = (): Hex => hex(randomBytes(32));
function uint(bits: number): bigint {
  let r = 0n;
  for (let i = 0; i < bits; i += 64) r = (r << 64n) | next64();
  return r & ((1n << BigInt(bits)) - 1n);
}

const ZERO: Hex = `0x${"00".repeat(20)}`;
const MAX: Hex = `0x${"ff".repeat(20)}`;
const ascii = (s: string) => new TextEncoder().encode(s);

// ── listing keys (a coin or a feed id; each keys a listing nonce, not a lock) ──
const addresses: Hex[] = [ZERO, MAX, "0x0000000000000000000000000000000000000001", "0x78f3556b67e17df817d51ef5a990cdaf09e8d3a9"];
for (let i = 0; i < 40; i++) addresses.push(addr());
const coinKey = addresses.map((coin) => ({ coin, key: L.coinKey(coin) }));
const feedId = addresses.map((proxy) => ({ proxy, id: L.feedId(proxy) }));

const ids: Hex[] = [...feedId.map((r) => r.id), ...coinKey.map((r) => r.key)];
for (let i = 0; i < 20; i++) ids.push(word());
// the tag with one bit flipped, and the tag's bytes shifted by one
for (let i = 0; i < 12; i++) {
  const b = new Uint8Array(32);
  b.set(new Uint8Array([0x53, 0x41, 0x47, 0x49, 0x54, 0x54, 0x41, 0x2e, 0x46, 0x45, 0x45, 0x44]), 0);
  b[i] = (b[i] ?? 0) ^ (1 << below(8));
  ids.push(hex(b));
}
const isFeedId = ids.map((id) => ({ id, isFeed: L.isFeedId(id) }));

// ── market salts ──
const marketSalt: { listingKey: Hex; nonce: string; salt: Hex }[] = [];
for (const listingKey of [`0x${"00".repeat(32)}` as Hex, coinKey[3]!.key, feedId[3]!.id]) {
  for (const nonce of [0n, 1n, 2n, 0xffff_ffffn]) {
    marketSalt.push({ listingKey, nonce: nonce.toString(), salt: L.marketSalt(listingKey, nonce) });
  }
}
for (let i = 0; i < 40; i++) {
  const listingKey = i % 2 === 0 ? L.coinKey(addr()) : L.feedId(addr());
  const nonce = uint(32);
  marketSalt.push({ listingKey, nonce: nonce.toString(), salt: L.marketSalt(listingKey, nonce) });
}

// ── symbols ──
const raws: Uint8Array[] = [
  new Uint8Array(0),
  ascii("PONS"),
  ascii("$PONS"),
  ascii("PEPE.e"),
  ascii("ETH"),
  ascii("ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
  ascii("abcdefghijkl"),
  ascii("0123456789xyz"),
  ascii("  spaced  out  "),
  ascii("@/[`{"),
  ascii("09AZaz"),
  new TextEncoder().encode("🐸FROG"),
  new TextEncoder().encode("ÜBER"),
  new Uint8Array([0x4d, 0x4b, 0x52, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  new Uint8Array([0x45, 0, 0x54, 0x48]),
  new Uint8Array(32).fill(0x41),
];
for (let i = 0; i < 60; i++) {
  const n = below(41);
  const b = new Uint8Array(n);
  // half printable ASCII, half any byte
  for (let j = 0; j < n; j++) b[j] = i % 2 === 0 ? 0x20 + below(0x5f) : below(256);
  raws.push(b);
}
const sanitizeSymbol = raws.map((raw) => ({ raw: hex(raw), sym: L.sanitizeSymbol(raw) }));
const sideNames = [...new Set(sanitizeSymbol.map((r) => r.sym))].map((sym) => ({ sym, ...L.sideNames(sym) }));

// ── epochs (fix round 4): deterministic, after every random draw, so the sets above are unchanged ──
const epochNs = [1n, 2n, 9n, 10n, 99n, 100n, 12_345n, 999_999n, 0xffff_ffffn];
const epochNames: { name0: string; symbol0: string; n: string; name: string; symbol: string }[] = [];
for (const r of sideNames.slice(0, 12)) {
  for (const [name0, symbol0] of [
    [r.upName, r.upSymbol],
    [r.downName, r.downSymbol],
  ] as const) {
    for (const n of epochNs) epochNames.push({ name0, symbol0, n: n.toString(), ...L.epochNames(name0, symbol0, n) });
  }
}
const epochSalt: { side: string; n: string; salt: Hex }[] = [];
for (const side of [0, 1] as const) {
  for (const n of [0n, ...epochNs]) epochSalt.push({ side: String(side), n: n.toString(), salt: L.epochSalt(side, n) });
}

const vectors = {
  meta: {
    generator: "packages/sdk/scripts/gen-listing-vectors.ts (bun)",
    format: "Hex strings are lowercase; integers are decimal strings; raw is the symbol's bytes as hex.",
  },
  coinKey,
  feedId,
  isFeedId,
  marketSalt,
  sanitizeSymbol,
  sideNames,
  epochNames,
  epochSalt,
};

const rows = (k: string, v: unknown[]) => `  "${k}": [\n${v.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`;
const body = Object.entries(vectors)
  .map(([k, v]) => (Array.isArray(v) ? rows(k, v) : `  "${k}": ${JSON.stringify(v)}`))
  .join(",\n");
await Bun.write(OUT, `{\n${body}\n}\n`);
console.log(`wrote ${OUT}`);
