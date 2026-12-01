import { describe, expect, test } from "bun:test";
import { UNISWAP } from "@sagitta/config";
import { keccak256, type Hex } from "viem";
import { loadFixtures } from "./fixtures";
import { verifyAccountProof, verifyProof, verifyStorageProof } from "./mpt";

const fixtures = loadFixtures();

/** Flips the last hex digit. */
const flip = (h: Hex): Hex => `${h.slice(0, -1)}${h.endsWith("0") ? "1" : "0"}` as Hex;

describe("Merkle-Patricia proofs", () => {
  for (const { file, fixture } of fixtures) {
    const pm = fixture.poolManager;
    const stateRoot = fixture.block.stateRoot;

    test(`${file}: the PoolManager account proof verifies against the header's stateRoot`, () => {
      const account = verifyAccountProof(stateRoot, pm.address, pm.accountProof);
      expect(account).not.toBeNull();
      expect(account?.storageRoot).toBe(pm.storageHash);
      expect(account?.codeHash).toBe(pm.codeHash);
      expect(account?.nonce).toBe(BigInt(pm.nonce));
      expect(account?.balance).toBe(BigInt(pm.balance));
      expect(pm.address.toLowerCase()).toBe(UNISWAP.v4.poolManager.toLowerCase());
    });

    test(`${file}: every storage proof verifies, including the exclusion proof`, () => {
      for (const sp of pm.storageProofs) {
        const { value, present } = verifyStorageProof(pm.storageHash, sp.key, sp.proof);
        expect(present).toBe(sp.present);
        expect(value).toBe(BigInt(sp.value));
      }
      expect(pm.storageProofs.filter((sp) => !sp.present)).toHaveLength(1);
    });

    test(`${file}: the V3 pool's proofs verify under the same stateRoot`, () => {
      for (const v3 of fixture.v3Pools) {
        const account = verifyAccountProof(stateRoot, v3.address, v3.accountProof);
        expect(account?.storageRoot).toBe(v3.storageHash);
        for (const sp of v3.storageProofs) {
          expect(verifyStorageProof(v3.storageHash, sp.key, sp.proof).value).toBe(BigInt(sp.value));
        }
      }
    });

    test(`${file}: a proof does not verify under another root, for another key, or with a changed node`, () => {
      const sp = pm.storageProofs[0];
      const other = pm.storageProofs[2];
      if (!sp || !other) throw new Error("fixture has too few storage proofs");
      expect(() => verifyStorageProof(flip(pm.storageHash), sp.key, sp.proof)).toThrow(/does not hash/);
      expect(() => verifyStorageProof(pm.storageHash, other.key, sp.proof)).toThrow();
      const tampered = sp.proof.map((node, i) => (i === sp.proof.length - 1 ? flip(node) : node));
      expect(() => verifyStorageProof(pm.storageHash, sp.key, tampered)).toThrow(/does not hash/);
      // The PoolManager's account proof is not the V3 pool's.
      const v3 = fixture.v3Pools[0];
      if (!v3) throw new Error("fixture has no V3 pool");
      expect(() => verifyAccountProof(stateRoot, v3.address, pm.accountProof)).toThrow();
    });

    test(`${file}: a truncated proof is rejected`, () => {
      const sp = pm.storageProofs[0];
      if (!sp) throw new Error("fixture has no storage proofs");
      expect(() => verifyProof(pm.storageHash, sp.key, sp.proof.slice(0, -1))).toThrow(/ends before/);
      expect(keccak256(sp.proof[0] as Hex)).toBe(pm.storageHash);
    });
  }
});
