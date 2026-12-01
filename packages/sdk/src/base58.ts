// Base58 (Bitcoin's alphabet, as Solana writes keys), both ways: a relayed feed's `source` is its Solana account's 32
// bytes (relayed.ts), and the signer reads Solana keys and instruction data in it. Platform-free: BigInt only.

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

/** Bytes as base58: each leading zero byte is a leading "1". */
export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** A base58 string's bytes (each leading "1" a zero byte). Throws RangeError on a character outside the alphabet. */
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const d = INDEX.get(c);
    if (d === undefined) throw new RangeError(`not base58: ${JSON.stringify(c)}`);
    n = n * 58n + d;
  }
  const out: number[] = [];
  for (; n > 0n; n >>= 8n) out.unshift(Number(n & 255n));
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/** A Solana public key's 32 bytes. Throws RangeError for anything that is not exactly 32 bytes of base58. */
export function pubkeyBytes(key: string): Uint8Array {
  const b = base58Decode(key);
  if (b.length !== 32) throw new RangeError(`a key is 32 bytes, not ${b.length}: ${key}`);
  return b;
}
