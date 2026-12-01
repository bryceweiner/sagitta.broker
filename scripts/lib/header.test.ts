import { describe, expect, test } from "bun:test";
import { keccak256 } from "viem";
import { loadFixtures, rpcBlock } from "./fixtures";
import { decodeHeader, encodeHeader, headerItems, LONDON_FIELDS, quantityToRlpBytes } from "./header";

const fixtures = loadFixtures();

describe("header RLP", () => {
  test("there are recorded fixtures", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(2);
  });

  test("quantities encode as minimal big-endian bytes", () => {
    expect(quantityToRlpBytes("0x0")).toBe("0x");
    expect(quantityToRlpBytes("0x1")).toBe("0x01");
    expect(quantityToRlpBytes("0x100")).toBe("0x0100");
    expect(quantityToRlpBytes("0x4000000000000")).toBe("0x04000000000000");
  });

  for (const { file, fixture } of fixtures) {
    test(`${file}: the 16 London fields rebuild the recorded RLP, which hashes to the block hash`, () => {
      const { rlp, fieldCount } = encodeHeader(rpcBlock(fixture));
      expect(fieldCount).toBe(LONDON_FIELDS.length);
      expect(rlp).toBe(fixture.block.headerRlp);
      expect(keccak256(rlp)).toBe(fixture.block.hash);
    });

    test(`${file}: stateRoot, number and timestamp decode by index`, () => {
      const decoded = decodeHeader(fixture.block.headerRlp);
      expect(decoded.items.length).toBe(fixture.block.headerFieldCount);
      expect(decoded.stateRoot).toBe(fixture.block.stateRoot);
      expect(decoded.number).toBe(BigInt(fixture.block.number));
      expect(decoded.timestamp).toBe(BigInt(fixture.block.timestamp));
    });

    test(`${file}: a changed field breaks the hash check`, () => {
      const block = { ...rpcBlock(fixture), gasUsed: "0x1" };
      expect(() => encodeHeader(block)).toThrow(/keccak\(header RLP\)/);
    });

    test(`${file}: a reported post-London field is appended, and the hash check rejects it here`, () => {
      const block = { ...rpcBlock(fixture), withdrawalsRoot: fixture.block.stateRoot };
      expect(headerItems(block).names).toEqual([...LONDON_FIELDS, "withdrawalsRoot"]);
      expect(() => encodeHeader(block)).toThrow(/keccak\(header RLP\)/);
    });
  }

  test("a missing field is an error", () => {
    const first = fixtures[0];
    if (!first) throw new Error("no fixtures");
    const { mixHash: _dropped, ...block } = rpcBlock(first.fixture);
    expect(() => encodeHeader(block as ReturnType<typeof rpcBlock>)).toThrow(/missing header field mixHash/);
  });

  test("fewer than 16 fields is rejected", () => {
    expect(() => decodeHeader("0xcf808080808080808080808080808080")).toThrow(/15 fields/);
  });
});
