// Rehearsals only: proofs on an anvil fork (Elysium's, for E9's launch rehearsal, services/box/scripts/rehearse-elysium.ts;
// chain 4663's, for the dormant Robinhood Chain scripts). Anvil has no ArbSys (0x64 holds 0xfe on a fork) and, in fork
// mode, writes a zero state root into the headers of the blocks it mines, while its eth_getProof is built from its own
// account trie. So the rehearsal installs contracts/script/RehearsalV4.sol's ForkHashSource at 0x64 (anvil_setCode), and
// this adapter rebuilds the block's header with the root of that trie (keccak of the account proof's first node) and the
// child's header with that header's hash as its parent, then certifies the child's hash at 0x64. V4StateRoots checks the
// rest as on the chain. It refuses any node that is not anvil, and any block whose header already carries a state root.

import { encodeFunctionData, keccak256, parseAbi, toRlp, type Address, type Hex } from "viem";
import { headerItems, HEADER_INDEX, type RpcBlock } from "./header";
import type { HeaderAdapter, ProofRpc } from "./prove";

export const ARB_SYS = "0x0000000000000000000000000000000000000064" as Address;
export const FORK_HASH_SOURCE_ABI = parseAbi(["function certify(uint256 n, bytes32 h)", "function certified(uint256 n) view returns (bytes32)", "function arbBlockNumber() view returns (uint256)"]);
const ZERO_ROOT = `0x${"0".repeat(64)}`;

/** Sends `data` to 0x64 from an anvil account and waits for it (the caller's wallet). */
export type ForkSend = (to: Address, data: Hex) => Promise<void>;

/** The node answers anvil's own RPC method. */
export async function isAnvil(rpc: ProofRpc): Promise<boolean> {
  try {
    await rpc.call("anvil_nodeInfo", []);
    return true;
  } catch {
    return false;
  }
}

/** The ForkHashSource's runtime code at 0x64, from the forge build (contracts/out). */
export async function installHashSource(rpc: ProofRpc, contractsDir: string): Promise<void> {
  if (!(await isAnvil(rpc))) throw new Error("the fork hash source goes on an anvil fork only");
  const artifact = (await Bun.file(`${contractsDir}/out/RehearsalV4.sol/ForkHashSource.json`).json()) as { deployedBytecode: { object: Hex } };
  await rpc.call("anvil_setCode", [ARB_SYS, artifact.deployedBytecode.object]);
}

/** The adapter: headers rebuilt around anvil's own account trie, the child's hash certified at 0x64. */
export function forkHeaders(rpc: ProofRpc, send: ForkSend): HeaderAdapter {
  return async (b: RpcBlock, next: RpcBlock, accountProof: readonly Hex[]) => {
    if (!(await isAnvil(rpc))) throw new Error("fork headers on a node that is not anvil");
    if (String(b.stateRoot).toLowerCase() !== ZERO_ROOT) throw new Error(`block ${BigInt(b.number)} carries a state root: use the node's own headers`);
    const first = accountProof[0];
    if (!first) throw new Error("an empty account proof");
    const stateRoot = keccak256(first);
    const itemsB = [...headerItems(b).items];
    itemsB[HEADER_INDEX.stateRoot] = stateRoot;
    const headerB = toRlp(itemsB);
    const itemsN = [...headerItems(next).items];
    itemsN[0] = keccak256(headerB);
    const headerNext = toRlp(itemsN);
    await send(ARB_SYS, encodeFunctionData({ abi: FORK_HASH_SOURCE_ABI, functionName: "certify", args: [BigInt(next.number), keccak256(headerNext)] }));
    return { headerB, headerNext, stateRoot };
  };
}
