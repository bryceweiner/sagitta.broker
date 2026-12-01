// lib/prove.ts and lib/fork-proof.ts on the recorded mainnet fixtures and synthetic blocks. Nothing calls out.
import { describe, expect, test } from "bun:test";
import { PONS_V2_POOLS, type PoolKey } from "@sagitta/config";
import { fromRlp, keccak256, toRlp, type Hex } from "viem";
import { forkHeaders } from "./fork-proof";
import { loadFixtures, rpcBlock, type ProofFixture } from "./fixtures";
import { decodeHeader, LONDON_FIELDS, type RpcBlock } from "./header";
import { pairForSecond, proveSlot0, type ProofRpc } from "./prove";

const QUANTITIES = new Set(["difficulty", "number", "gasLimit", "gasUsed", "timestamp", "baseFeePerGas"]);
/** A header RLP back into eth_getBlockByNumber's shape (the fixture keeps the child as RLP only). */
function blockFromRlp(rlp: Hex, hash: Hex): RpcBlock {
  const { items } = decodeHeader(rlp);
  const o: Record<string, unknown> = {};
  LONDON_FIELDS.forEach((name, i) => {
    const v = items[i]!;
    o[name] = QUANTITIES.has(name) ? (v === "0x" ? "0x0" : `0x${BigInt(v).toString(16)}`) : v;
  });
  return { ...o, hash, number: o.number as Hex } as RpcBlock;
}

const TT = PONS_V2_POOLS[1];
const { fixture } = loadFixtures().find((f) => !f.file.includes("/"))!;

function fakeRpc(f: ProofFixture, proofIndex = 2, tamper = false): ProofRpc {
  const b = rpcBlock(f);
  const n = blockFromRlp((f.block as unknown as { next: { headerRlp: Hex; hash: Hex } }).next.headerRlp, (f.block as unknown as { next: { hash: Hex } }).next.hash);
  return {
    async call<T>(method: string, params: readonly unknown[]): Promise<T> {
      if (method === "eth_getBlockByNumber") {
        const want = params[0] === "latest" ? BigInt(n.number) : BigInt(params[0] as string);
        if (want === BigInt(b.number)) return b as T;
        if (want === BigInt(n.number)) return n as T;
        return null as T;
      }
      if (method === "eth_getProof") {
        const sp = f.poolManager.storageProofs[proofIndex]!;
        const accountProof = tamper ? [f.poolManager.accountProof[0]!.replace(/.$/, (c) => (c === "0" ? "1" : "0")) as Hex, ...f.poolManager.accountProof.slice(1)] : f.poolManager.accountProof;
        return { accountProof, storageHash: f.poolManager.storageHash, storageProof: [{ key: sp.key, value: sp.value, proof: sp.proof }] } as T;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

describe("proveSlot0 on a recorded mainnet block", () => {
  const b = rpcBlock(fixture);
  const tau = fixture.block.timestamp;
  const next = { ...b, number: `0x${(BigInt(b.number) + 1n).toString(16)}` } as RpcBlock;

  test("TT/ETH's slot0 at the fixture's second: both headers as recorded, the word decoded, every node checked", async () => {
    const rpc = fakeRpc(fixture);
    const pair = await pairForSecond(rpc, tau, 1n);
    expect(BigInt(pair.b.number)).toBe(BigInt(fixture.block.number));
    const p = await proveSlot0(rpc, TT.key as PoolKey, tau, pair.b, pair.next);
    expect(p.headerB).toBe(fixture.block.headerRlp);
    expect(keccak256(p.headerNext)).toBe((fixture.block as unknown as { next: { hash: Hex } }).next.hash);
    expect(p.tick).toBe(fixture.pools[1]!.slot0.tick);
    expect(p.sqrtPriceX96).toBe(BigInt(fixture.pools[1]!.slot0.sqrtPriceX96));
    expect(p.stateRoot).toBe(fixture.block.stateRoot);
    expect(p.slot0Proof).toEqual(fixture.poolManager.storageProofs[2]!.proof);
  });

  test("refused: a second the pair does not bracket, a tampered account proof, another slot's proof", async () => {
    const rpc = fakeRpc(fixture);
    const pair = await pairForSecond(rpc, tau, 1n);
    await expect(proveSlot0(rpc, TT.key as PoolKey, tau + 1, pair.b, pair.next)).rejects.toThrow(/do not bracket/);
    // a child that doesn't name the first block as its parent is refused before anything is fetched
    await expect(proveSlot0(rpc, TT.key as PoolKey, tau, pair.b, { ...pair.next, parentHash: `0x${"11".repeat(32)}` })).rejects.toThrow(/parentHash/);
    await expect(proveSlot0(rpc, TT.key as PoolKey, tau, pair.b, next)).rejects.toThrow();
    await expect(proveSlot0(fakeRpc(fixture, 2, true), TT.key as PoolKey, tau, pair.b, pair.next)).rejects.toThrow(/does not hash/);
    await expect(proveSlot0(fakeRpc(fixture, 6), TT.key as PoolKey, tau, pair.b, pair.next)).rejects.toThrow();
  });
});

describe("pairForSecond", () => {
  // blocks 100..140, four per second from t = 1000
  const blocks = Array.from({ length: 41 }, (_, i) => ({ number: `0x${(100 + i).toString(16)}`, hash: `0x${"0".repeat(63)}${i % 10}`, timestamp: `0x${(1000 + Math.floor(i / 4)).toString(16)}` }) as unknown as RpcBlock);
  const rpc: ProofRpc = {
    async call<T>(_m: string, params: readonly unknown[]): Promise<T> {
      const n = params[0] === "latest" ? 140 : Number(BigInt(params[0] as string));
      return (blocks[n - 100] ?? null) as T;
    },
  };
  test("the last block of the second and its child", async () => {
    const { b, next } = await pairForSecond(rpc, 1003, 40n);
    expect(Number(BigInt(b.number))).toBe(115);
    expect(Number(BigInt(next.number))).toBe(116);
  });
  test("refused: a second not over yet, or too far back", async () => {
    await expect(pairForSecond(rpc, 1010, 40n)).rejects.toThrow(/not over/);
    await expect(pairForSecond(rpc, 999, 40n)).rejects.toThrow(/more than 40 blocks back/);
  });
});

describe("fork headers (rehearsals only)", () => {
  const zero = `0x${"0".repeat(64)}` as Hex;
  const anvilBlock = (n: number, ts: number) => ({ ...rpcBlock(fixture), number: `0x${n.toString(16)}`, timestamp: `0x${ts.toString(16)}`, stateRoot: zero }) as RpcBlock;
  const anvil: ProofRpc = { call: async <T>(m: string) => (m === "anvil_nodeInfo" ? ({} as T) : (null as T)) };

  test("the block's header carries the account trie's root, the child's links to it, and the child's hash is certified", async () => {
    const sent: Hex[] = [];
    const adapt = forkHeaders(anvil, async (_to, data) => {
      sent.push(data);
    });
    const proof = fixture.poolManager.accountProof;
    const { headerB, headerNext, stateRoot } = await adapt(anvilBlock(7, 100), anvilBlock(8, 101), proof);
    expect(stateRoot).toBe(keccak256(proof[0]!));
    expect((fromRlp(headerB, "hex") as Hex[])[3]).toBe(keccak256(proof[0]!));
    expect((fromRlp(headerNext, "hex") as Hex[])[0]).toBe(keccak256(headerB));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.toLowerCase()).toContain(keccak256(headerNext).slice(2));
    expect(toRlp(fromRlp(headerNext, "hex") as Hex[])).toBe(headerNext);
  });

  test("refused on a node that is not anvil, and on a block that carries a state root", async () => {
    const notAnvil: ProofRpc = { call: async () => Promise.reject(new Error("method not found")) };
    await expect(forkHeaders(notAnvil, async () => {})(anvilBlock(7, 100), anvilBlock(8, 101), ["0x01"])).rejects.toThrow(/not anvil/);
    await expect(forkHeaders(anvil, async () => {})(rpcBlock(fixture), anvilBlock(8, 101), ["0x01"])).rejects.toThrow(/carries a state root/);
  });
});
