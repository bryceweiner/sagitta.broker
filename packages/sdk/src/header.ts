// Rebuilds a block header's RLP from eth_getBlockByNumber output and checks keccak(RLP) against the block hash: the
// headers a V4StateRoots root proof carries (proof.ts). Moved here from scripts/lib/header.ts so the box's prover and
// the app's self-proving share it; scripts/lib/header.ts re-exports it. Platform-free: viem only.
//
// Robinhood Chain (Nitro, ArbOS 61) headers are the 16 London fields: keccak(RLP) equals the block hash. Nitro reuses
// some of them: extraData holds the send root, mixHash packs sendCount | l1BlockNumber | ArbOS format version (8 bytes
// each), and nonce holds the count of delayed messages read.

import { fromRlp, keccak256, toRlp, type Hex } from "viem";

/** The London header fields in RLP order. stateRoot is index 3, number 8, timestamp 11. */
export const LONDON_FIELDS = [
  "parentHash",
  "sha3Uncles",
  "miner",
  "stateRoot",
  "transactionsRoot",
  "receiptsRoot",
  "logsBloom",
  "difficulty",
  "number",
  "gasLimit",
  "gasUsed",
  "timestamp",
  "extraData",
  "mixHash",
  "nonce",
  "baseFeePerGas",
] as const;

/**
 * Fields later Ethereum forks append, in RLP order. Nitro returns none of them today. If a node ever reports them they
 * are appended after the London fields, and the hash check decides whether that was right.
 */
export const EXTENSION_FIELDS = [
  "withdrawalsRoot",
  "blobGasUsed",
  "excessBlobGas",
  "parentBeaconBlockRoot",
  "requestsHash",
] as const;

/** Header fields that RLP encodes as integers (minimal big-endian, zero as the empty string). */
const QUANTITIES: ReadonlySet<string> = new Set([
  "difficulty",
  "number",
  "gasLimit",
  "gasUsed",
  "timestamp",
  "baseFeePerGas",
  "blobGasUsed",
  "excessBlobGas",
]);

export const HEADER_INDEX = { stateRoot: 3, number: 8, timestamp: 11 } as const;

/** eth_getBlockByNumber output as raw JSON-RPC hex strings. */
export type RpcBlock = { hash: Hex; number: Hex } & Record<string, unknown>;

/** Minimal big-endian bytes of a JSON-RPC quantity: "0x0" -> "0x", "0x1" -> "0x01". */
export function quantityToRlpBytes(quantity: string): Hex {
  const value = BigInt(quantity);
  if (value === 0n) return "0x";
  const hex = value.toString(16);
  return `0x${hex.length % 2 ? `0${hex}` : hex}`;
}

function field(block: RpcBlock, name: string): string {
  const value = block[name];
  if (typeof value !== "string" || !value.startsWith("0x")) throw new Error(`block ${block.number}: missing header field ${name}`);
  return value;
}

/** The header's RLP items as hex strings, in order. */
export function headerItems(block: RpcBlock): { names: string[]; items: Hex[] } {
  const names: string[] = [...LONDON_FIELDS];
  for (const name of EXTENSION_FIELDS) {
    if (block[name] === undefined || block[name] === null) break;
    names.push(name);
  }
  const items = names.map((name) => {
    const value = field(block, name);
    return QUANTITIES.has(name) ? quantityToRlpBytes(value) : (value.toLowerCase() as Hex);
  });
  return { names, items };
}

/** Encodes the header and checks that its keccak equals the block hash. Throws on a mismatch. */
export function encodeHeader(block: RpcBlock): { rlp: Hex; fieldCount: number } {
  const { items } = headerItems(block);
  const rlp = toRlp(items);
  const hash = keccak256(rlp);
  if (hash !== block.hash.toLowerCase()) {
    throw new Error(`block ${BigInt(block.number)}: keccak(header RLP) ${hash} != block hash ${block.hash}`);
  }
  return { rlp, fieldCount: items.length };
}

/** Splits a header RLP into its items. Requires at least the 16 London fields; later fields are allowed. */
export function decodeHeader(rlp: Hex): { items: Hex[]; stateRoot: Hex; number: bigint; timestamp: bigint } {
  const decoded = fromRlp(rlp, "hex");
  if (!Array.isArray(decoded)) throw new Error("header RLP is not a list");
  const items = decoded.map((item) => {
    if (Array.isArray(item)) throw new Error("header RLP has a nested list");
    return item as Hex;
  });
  if (items.length < LONDON_FIELDS.length) throw new Error(`header RLP has ${items.length} fields, expected >= 16`);
  const at = (i: number) => items[i] as Hex;
  return {
    items,
    stateRoot: at(HEADER_INDEX.stateRoot),
    number: at(HEADER_INDEX.number) === "0x" ? 0n : BigInt(at(HEADER_INDEX.number)),
    timestamp: at(HEADER_INDEX.timestamp) === "0x" ? 0n : BigInt(at(HEADER_INDEX.timestamp)),
  };
}
