// The local stack's keys and its relayed rounds, shared by e2e/local/stack.ts (the deploy's first rounds) and
// e2e/local/flow.e2e.ts (the round each ticket waits for). Every key here is a throwaway everyone knows: anvil's
// development accounts and one more for the price signer, on a chain that exists only on 127.0.0.1. The ABI comes from
// the SDK's generated file itself, not the package's entry: Playwright's Node loader runs the flow, and the entry pulls
// in JSON modules it takes no import of without attributes.
import { relayedFeedAbi } from "../../../packages/sdk/src/abi/index";
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** Elysium's testnet chain id: the local node answers as 99801, as the staging build expects. */
export const CHAIN_ID = 99_801;

/** anvil's development keys, each with its part in the stack. */
export const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  keeper: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  lister: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
} as const satisfies Record<string, Hex>;
/** Staging's proposer (the testnet has no Safe), the guardian and the sentinel: anvil's accounts 1, 2 and 3. */
export const PROPOSER: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const GUARDIAN: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
export const SENTINEL: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
/** The one price signer the SignerSet lists (threshold 1). */
export const SIGNER_KEY: Hex = "0x00000000000000000000000000000000000000000000000000000000005a1e57";
export const SIGNER: Address = privateKeyToAccount(SIGNER_KEY).address;

export const localChain = (rpc: string) =>
  defineChain({ id: CHAIN_ID, name: "local", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } });

let ref = BigInt(Date.now());

/**
 * One relayed round of `answer` (at the feed's decimals) on `feed`, observed at the node's newest block time and signed
 * by the price signer over the feed's own Post digest, posted by the keeper; resolves once it has landed.
 */
export async function postRound(rpc: string, feed: Address, answer: bigint, flags = 0): Promise<{ observedAt: number }> {
  const chain = localChain(rpc);
  const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 200 });
  const keeper = privateKeyToAccount(KEYS.keeper);
  const observedAt = Number((await pub.getBlock()).timestamp);
  const r = ++ref;
  const digest = (await pub.readContract({ address: feed, abi: relayedFeedAbi, functionName: "postDigest", args: [answer, observedAt, r, flags, keeper.address] })) as Hex;
  const sig = await privateKeyToAccount(SIGNER_KEY).sign({ hash: digest });
  const wallet = createWalletClient({ chain, account: keeper, transport: http(rpc) });
  const hash = await wallet.writeContract({ address: feed, abi: relayedFeedAbi, functionName: "post", args: [answer, observedAt, r, flags, sig] });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`the round on ${feed} reverted`);
  return { observedAt };
}
