// Base58 (Bitcoin's alphabet, as Solana writes keys): a byte count, for the checks that a public key is 32 bytes and a
// signature 64, as @solana/kit's isAddress checks a key; and the bytes themselves, for a relayed feed's `source` (its
// Solana account's 32 bytes: feed-identity.ts). Platform-free: BigInt only.

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** How many bytes a base58 string decodes to (each leading "1" is a zero byte), or null when it is not base58. */
export function base58Bytes(s: string): number | null {
  let n = 0n;
  for (const c of s) {
    const d = ALPHABET.indexOf(c);
    if (d < 0) return null;
    n = n * 58n + BigInt(d);
  }
  let bytes = 0;
  while (bytes < s.length && s[bytes] === "1") bytes++;
  for (; n > 0n; n >>= 8n) bytes++;
  return bytes;
}

/** A base58 string's bytes (each leading "1" a zero byte), or null when it is not base58. */
export function base58Decode(s: string): Uint8Array | null {
  let n = 0n;
  for (const c of s) {
    const d = ALPHABET.indexOf(c);
    if (d < 0) return null;
    n = n * 58n + BigInt(d);
  }
  const out: number[] = [];
  for (; n > 0n; n >>= 8n) out.unshift(Number(n & 255n));
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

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
