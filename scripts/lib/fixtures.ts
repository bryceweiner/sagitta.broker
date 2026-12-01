// Loads the recorded proof fixtures (contracts/test/fixtures/proofs/*.json) for the scripts' tests.

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Hex } from "viem";
import type { RpcBlock } from "./header";

export const FIXTURE_DIR = resolve(import.meta.dir, "../../contracts/test/fixtures/proofs");

type StorageProof = { label: string; key: Hex; value: Hex; present: boolean; proof: Hex[] };
type AccountFixture = {
  address: Hex;
  nonce: number;
  balance: string;
  codeHash: Hex;
  storageHash: Hex;
  accountProof: Hex[];
  storageProofs: StorageProof[];
};

export type ProofFixture = {
  chainId: number;
  block: {
    number: number;
    hash: Hex;
    parentHash: Hex;
    stateRoot: Hex;
    timestamp: number;
    headerFieldCount: number;
    headerRlp: Hex;
    header: Record<string, Hex>;
  };
  poolManager: AccountFixture;
  pools: {
    name: string;
    poolId: Hex;
    slot0Key: Hex;
    liquidityKey: Hex;
    slot0: { raw: Hex; sqrtPriceX96: string; tick: number; protocolFee: number; lpFee: number };
    liquidity: { raw: Hex; value: string };
  }[];
  absent: { poolId: Hex; slot0Key: Hex }[];
  v3Pools: (AccountFixture & { name: string; slot0: { raw: Hex; tick: number }; liquidity: { raw: Hex; value: string } })[];
};

export function loadFixtures(): { file: string; fixture: ProofFixture }[] {
  return readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => ({ file, fixture: JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as ProofFixture }));
}

/** The fixture's raw header fields shaped like eth_getBlockByNumber output. */
export function rpcBlock(fixture: ProofFixture): RpcBlock {
  return { ...fixture.block.header, hash: fixture.block.hash, number: fixture.block.header.number as Hex };
}
