// Clients and guards the staging tools share. Writes go to chain 46630 (the testnet, or an anvil fork of it, which
// reports the same id); safe.ts alone may also act on chain 4663, and on Elysium's chains 99901 and 99801, and only when
// told so (`--chain`). The mainnet reader has no account, so it cannot sign or send. Keys never come from a plaintext
// variable for the deployer: see lib/keys.ts.

import { MAINNET } from "@sagitta/config";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { TESTNET } from "@sagitta/config/testnet";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Account,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";

export const STAGING_CHAIN_ID = TESTNET.id;
/** The official testnet endpoint refuses requests without a User-Agent. */
export const USER_AGENT = "sagitta-staging/1.0";
/** Anvil's public development mnemonic: fork rehearsals only, never a real account. */
export const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";

export const testnet = defineChain({
  id: TESTNET.id,
  name: TESTNET.name,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [TESTNET.publicRpc] } },
});

export const mainnet = defineChain({
  id: MAINNET.id,
  name: MAINNET.name,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [MAINNET.publicNodeRpc] } },
});

export const elysium = defineChain({ id: ELYSIUM.id, name: ELYSIUM.name, nativeCurrency: ELYSIUM.nativeCurrency, rpcUrls: { default: { http: [ELYSIUM.publicRpc] } } });
export const elysiumTestnet = defineChain({ id: ELYSIUM_TESTNET.id, name: ELYSIUM_TESTNET.name, nativeCurrency: ELYSIUM_TESTNET.nativeCurrency, rpcUrls: { default: { http: [ELYSIUM_TESTNET.publicRpc] } }, testnet: true });

/** Elysium's chains (mainnet 99901, testnet 99801), where safe.ts governs the box's deployment (`--chain`). */
export const ELYSIUM_CHAIN_IDS: readonly number[] = [ELYSIUM.id, ELYSIUM_TESTNET.id];
export const isElysium = (chainId: number): boolean => ELYSIUM_CHAIN_IDS.includes(chainId);

/** The chains a staging tool may act on: the testnet, mainnet for safe.ts's explicit `--chain 4663`, and Elysium's two. */
export const CHAINS: Readonly<Record<number, Chain>> = { [TESTNET.id]: testnet, [MAINNET.id]: mainnet, [ELYSIUM.id]: elysium, [ELYSIUM_TESTNET.id]: elysiumTestnet };

/** The chain `--chain` names: 46630 by default, 4663 when asked, anything else refused. */
export function chainFlag(flag: string | undefined, allowed: readonly number[] = [TESTNET.id]): number {
  const id = flag === undefined ? TESTNET.id : Number(flag);
  if (!Number.isSafeInteger(id) || !allowed.includes(id)) throw new Error(`--chain ${flag}: this tool acts on chain ${allowed.join(" or ")} only`);
  return id;
}

export function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

/** The testnet (or fork) endpoint: --rpc, else RH_TESTNET_RPC_URL, else the official one. Printed by host only. */
export function stagingRpc(flag: string | undefined): string {
  return flag ?? process.env.RH_TESTNET_RPC_URL ?? TESTNET.publicRpc;
}

/**
 * A chain's endpoint: --rpc, else RH_TESTNET_RPC_URL or RH_RPC_URL, else the official public one; on Elysium the box's
 * provider endpoint (ELYSIUM_RPC_URL, or ELYSIUM_TESTNET_RPC_URL), else Kinetiq's public one. Printed by host only.
 */
export function rpcFor(chainId: number, flag: string | undefined): string {
  if (chainId === TESTNET.id) return stagingRpc(flag);
  if (chainId === ELYSIUM.id) return flag ?? process.env.ELYSIUM_RPC_URL ?? ELYSIUM.publicRpc;
  if (chainId === ELYSIUM_TESTNET.id) return flag ?? process.env.ELYSIUM_TESTNET_RPC_URL ?? ELYSIUM_TESTNET.publicRpc;
  return flag ?? process.env.RH_RPC_URL ?? MAINNET.publicRpc;
}

export function hostOf(url: string): string {
  return new URL(url).host;
}

export type Staging = {
  readonly url: string;
  readonly client: PublicClient;
  readonly chain: Chain;
  /** True when the node answers anvil_nodeInfo: a local fork, where time can be moved and nothing is real. */
  readonly anvil: boolean;
};

/** A public client on `chainId` (46630 unless a caller passes 4663 explicitly), refusing a node on any other chain. */
export async function connectStaging(url: string, chainId: number = STAGING_CHAIN_ID): Promise<Staging> {
  const chain = CHAINS[chainId] ?? fail(`chain ${chainId}: the staging tools act on chain 46630 (and safe.ts on 4663, 99901 and 99801) only`);
  const client = createPublicClient({
    chain,
    transport: http(url, { fetchOptions: { headers: { "User-Agent": USER_AGENT } }, timeout: 60_000 }),
  });
  const id = await client.getChainId();
  if (id !== chainId) fail(`${hostOf(url)} is chain ${id}; this run acts on chain ${chainId} only`);
  let anvil = false;
  try {
    await client.request({ method: "anvil_nodeInfo" as never, params: [] as never });
    anvil = true;
  } catch {
    anvil = false;
  }
  return { url, client, chain, anvil };
}

/** A read-only mainnet client (no account, so it cannot sign or send). */
export function mainnetReader(url = process.env.STAGING_MAINNET_RPC ?? MAINNET.publicNodeRpc): PublicClient {
  return createPublicClient({
    chain: mainnet,
    transport: http(url, { fetchOptions: { headers: { "User-Agent": USER_AGENT } }, timeout: 30_000 }),
  });
}

/** Anvil's development account `index`: refused unless the node is an anvil fork. */
export function anvilAccount(s: Staging, index: number): Account {
  if (!s.anvil) fail("anvil development accounts are for fork rehearsals only; this node is not anvil");
  return mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index });
}

export function wallet(s: Staging, account: Account): WalletClient {
  return createWalletClient({
    account,
    chain: s.chain,
    transport: http(s.url, { fetchOptions: { headers: { "User-Agent": USER_AGENT } }, timeout: 60_000 }),
  });
}

/** Moves a fork's clock forward and mines a block; on the live testnet, waits the time out instead. */
export async function advance(s: Staging, seconds: number): Promise<void> {
  if (s.anvil) {
    await s.client.request({ method: "evm_increaseTime" as never, params: [seconds] as never });
    await s.client.request({ method: "evm_mine" as never, params: [] as never });
  } else {
    await Bun.sleep(seconds * 1000);
  }
}

// ───────────────────────────── gas log ─────────────────────────────

export type GasRow = { step: string; gasUsed: bigint; tx: Hex };

export class GasLog {
  readonly rows: GasRow[] = [];

  add(step: string, r: TransactionReceipt): void {
    if (r.status !== "success") fail(`${step}: transaction ${r.transactionHash} reverted`);
    this.rows.push({ step, gasUsed: r.gasUsed, tx: r.transactionHash });
    console.log(`  ${step}: ${r.gasUsed} gas (${r.transactionHash})`);
  }

  /** Appends the rows to a JSON-lines file (one object per transaction). */
  async save(path: string): Promise<void> {
    const file = Bun.file(path);
    const before = (await file.exists()) ? await file.text() : "";
    const lines = this.rows.map((r) => JSON.stringify({ step: r.step, gasUsed: Number(r.gasUsed), tx: r.tx }));
    await Bun.write(path, before + lines.map((l) => `${l}\n`).join(""));
  }
}
