// Merkle-Patricia proof verification for eth_getProof output: account proofs against a state root and storage proofs
// against an account's storage root. It handles inclusion and exclusion (absent key) proofs and inline (<32-byte) nodes.
// The recorder uses it to reject fixtures whose proofs do not match the header it recorded, and proof.ts checks every
// proof locally before it is posted. Moved here from scripts/lib/mpt.ts (which re-exports it). Platform-free: viem only.

import { fromRlp, hexToBigInt, keccak256, pad, type Hex } from "viem";

type Node = Hex | readonly Node[];

const EMPTY = "0x";

function toNibbles(bytes: Hex): number[] {
  const hex = bytes.slice(2);
  const out: number[] = [];
  for (const c of hex) out.push(Number.parseInt(c, 16));
  return out;
}

/** Hex-prefix (compact) path decoding: flag nibble 0/1 = extension, 2/3 = leaf; odd flags carry one path nibble. */
function decodeCompactPath(encoded: Hex): { leaf: boolean; path: number[] } {
  const nibbles = toNibbles(encoded);
  const flag = nibbles[0];
  if (flag === undefined || flag > 3) throw new Error(`bad compact path ${encoded}`);
  return { leaf: flag >= 2, path: nibbles.slice(flag % 2 === 1 ? 1 : 2) };
}

function startsWith(path: readonly number[], prefix: readonly number[]): boolean {
  return prefix.length <= path.length && prefix.every((n, i) => path[i] === n);
}

/**
 * Walks `proof` from `root` along keccak256(`key`). Returns the RLP-encoded leaf value, or null when the proof shows the
 * key is absent. Throws when the proof is malformed or does not hash up to `root`.
 */
export function verifyProof(root: Hex, key: Hex, proof: readonly Hex[]): Hex | null {
  const path = toNibbles(keccak256(key));
  let cursor = 0;
  let expected: Hex = root.toLowerCase() as Hex;

  for (let i = 0; i < proof.length; i++) {
    const encoded = (proof[i] as Hex).toLowerCase() as Hex;
    if (keccak256(encoded) !== expected) throw new Error(`proof node ${i} does not hash to the reference above it`);
    const isLast = i === proof.length - 1;
    const end = (value: Hex | null): Hex | null => {
      if (!isLast) throw new Error(`proof continues after its end at node ${i}`);
      return value;
    };
    let node: Node = fromRlp(encoded, "hex") as Node;

    // Inline children are walked without consuming a proof entry; a hash reference moves on to the next entry.
    for (;;) {
      if (!Array.isArray(node)) throw new Error(`proof node ${i} is not a list`);
      const items = node as readonly Node[];
      if (items.length === 17) {
        if (cursor === path.length) {
          const value = items[16] as Hex;
          return end(value === EMPTY ? null : value);
        }
        const child = items[path[cursor] as number] as Node;
        cursor++;
        if (child === EMPTY) return end(null);
        if (Array.isArray(child)) {
          node = child;
          continue;
        }
        if ((child as Hex).length !== 66) throw new Error(`proof node ${i}: bad child reference`);
        expected = child as Hex;
        break;
      }
      if (items.length === 2) {
        const { leaf, path: segment } = decodeCompactPath(items[0] as Hex);
        const rest = path.slice(cursor);
        if (leaf) {
          const matches = segment.length === rest.length && startsWith(rest, segment);
          return end(matches ? (items[1] as Hex) : null);
        }
        if (!startsWith(rest, segment)) return end(null);
        cursor += segment.length;
        const next = items[1] as Node;
        if (Array.isArray(next)) {
          node = next;
          continue;
        }
        if ((next as Hex).length !== 66) throw new Error(`proof node ${i}: bad extension reference`);
        expected = next as Hex;
        break;
      }
      throw new Error(`proof node ${i} has ${items.length} items`);
    }
  }
  throw new Error("proof ends before reaching a leaf or an empty slot");
}

export type Account = { nonce: bigint; balance: bigint; storageRoot: Hex; codeHash: Hex };

const quantity = (h: Hex) => (h === EMPTY ? 0n : hexToBigInt(h));

/** Verifies an account proof against a state root. Returns null for an account that does not exist. */
export function verifyAccountProof(stateRoot: Hex, address: Hex, proof: readonly Hex[]): Account | null {
  const leaf = verifyProof(stateRoot, address, proof);
  if (leaf === null) return null;
  const fields = fromRlp(leaf, "hex");
  if (!Array.isArray(fields) || fields.length !== 4) throw new Error("account leaf is not [nonce, balance, storageRoot, codeHash]");
  const [nonce, balance, storageRoot, codeHash] = fields as Hex[];
  return {
    nonce: quantity(nonce as Hex),
    balance: quantity(balance as Hex),
    storageRoot: storageRoot as Hex,
    codeHash: codeHash as Hex,
  };
}

/** Verifies a storage proof against an account's storage root. An absent slot reads as 0. */
export function verifyStorageProof(storageRoot: Hex, slot: Hex, proof: readonly Hex[]): { value: bigint; present: boolean } {
  // The trie path is keccak256 of the 32-byte slot, however short the caller wrote it.
  const leaf = verifyProof(storageRoot, pad(slot, { size: 32 }), proof);
  if (leaf === null) return { value: 0n, present: false };
  const value = fromRlp(leaf, "hex");
  if (Array.isArray(value)) throw new Error("storage leaf is a list");
  return { value: quantity(value as Hex), present: true };
}
