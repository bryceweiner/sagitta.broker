// A throwaway EVM signer that lives in this browser, as a wagmi connector, so a stranger can press buttons without
// trusting the site with a real wallet. The key is a viem local account kept in localStorage (or in memory for the
// life of the tab when storage refuses the write). It signs locally and sends raw transactions over the site's
// transport; it never prompts, because there is nothing to approve.
import { ChainNotConfiguredError, ConnectorNotConnectedError, createConnector } from "@wagmi/core";
import { createWalletClient, getAddress, http, numberToHex, SwitchChainError, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { POLLING_INTERVAL } from "./chain";

export const BURNER_ID = "burner";
/** One key per browser, 0x-hex. Bump the suffix if the format ever changes. */
const STORAGE_KEY = "burner:v1";
/** Set while the burner is the connected wallet, so a reload reconnects it. */
const CONNECTED_KEY = "burner:connected";
// a lit match in copper: the burner, not a logo
const ICON =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#f0915a" d="M12 2c1 3.5 4 5 4 9a4 4 0 0 1-8 0c0-1.6.7-2.6 1.4-3.6.4 1.2 1.1 1.9 1.6 1.9.6 0 .9-.6.9-1.3C11.9 6 10.6 4.6 12 2z"/><rect x="10.5" y="15" width="3" height="7" fill="#c8643a"/></svg>',
  );

let memKey: Hex | null = null;
/** False when localStorage refused the write: the key is in memory only and dies with the tab. */
export const burnerState = { persisted: true };

function stored(): Hex | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw && /^0x[0-9a-fA-F]{64}$/.test(raw) ? (raw as Hex) : null;
  } catch {
    return null;
  }
}
function setFlag(on: boolean) {
  try {
    if (on) localStorage.setItem(CONNECTED_KEY, "1");
    else localStorage.removeItem(CONNECTED_KEY);
  } catch {
    /* private mode */
  }
}
function flag(): boolean {
  try {
    return localStorage.getItem(CONNECTED_KEY) === "1";
  } catch {
    return false;
  }
}

/** The stored key, else the in-memory one, else (when `create`) a fresh key, saved if storage allows. */
function key(create: boolean): Hex | null {
  const k = stored() ?? memKey;
  if (k || !create) return k;
  const fresh = generatePrivateKey();
  try {
    localStorage.setItem(STORAGE_KEY, fresh);
    burnerState.persisted = true;
  } catch {
    burnerState.persisted = false;
    memKey = fresh;
  }
  return fresh;
}

let account: PrivateKeyAccount | null = null;
function accountFor(k: Hex): PrivateKeyAccount {
  if (!account || account.address !== privateKeyToAccount(k).address) account = privateKeyToAccount(k);
  return account;
}

/** The address the burner has (or would mint), without connecting. */
export function burnerAddress(): Address | null {
  const k = key(false);
  return k ? accountFor(k).address : null;
}

/** The 0x private key, for import into a wallet app. Only the export button calls this; never log it. */
export function exportBurnerSecret(): Hex | null {
  return key(false);
}

type Provider = { request(args: { method: string; params?: unknown }): Promise<unknown> };

export function burner() {
  let chainId: number | null = null;
  return createConnector<Provider>((config) => {
    const walletClient = (id?: number) => {
      const k = key(false);
      if (!k) throw new ConnectorNotConnectedError();
      const chain = config.chains.find((c) => c.id === (id ?? chainId)) ?? config.chains[0];
      const transport = config.transports?.[chain.id] ?? http();
      return createWalletClient({ account: accountFor(k), chain, transport, pollingInterval: POLLING_INTERVAL });
    };
    return {
      id: BURNER_ID,
      name: "Burner",
      type: "burner",
      icon: ICON,
      async setup() {
        chainId = config.chains[0].id;
      },
      async connect(parameters) {
        const k = key(true)!;
        const a = accountFor(k);
        chainId = parameters?.chainId ?? chainId ?? config.chains[0].id;
        setFlag(true);
        // wagmi types the accounts by `withCapabilities`; the burner has none
        return { accounts: [a.address], chainId } as never;
      },
      async disconnect() {
        // forgets the connection only; storage keeps the key, so the HYPE is still there next time
        setFlag(false);
      },
      async getAccounts() {
        const k = key(false);
        if (!k) throw new ConnectorNotConnectedError();
        return [accountFor(k).address];
      },
      async getChainId() {
        return chainId ?? config.chains[0].id;
      },
      async isAuthorized() {
        return flag() && !!key(false);
      },
      async switchChain({ chainId: id }) {
        const chain = config.chains.find((c) => c.id === id);
        if (!chain) throw new SwitchChainError(new ChainNotConfiguredError());
        chainId = id;
        config.emitter.emit("change", { chainId: id });
        return chain;
      },
      async getClient(parameters) {
        return walletClient(parameters?.chainId);
      },
      async getProvider() {
        // a minimal EIP-1193 face for anything that asks for one: accounts and chain answered locally, signing local,
        // everything else forwarded to the transport
        return {
          async request({ method, params }) {
            const k = key(false);
            const a = k ? accountFor(k) : null;
            if (method === "eth_accounts" || method === "eth_requestAccounts") return a ? [a.address] : [];
            if (method === "eth_chainId") return numberToHex(chainId ?? config.chains[0].id);
            if (!a) throw new ConnectorNotConnectedError();
            const client = walletClient();
            if (method === "personal_sign") return a.signMessage({ message: { raw: (params as [Hex])[0] } });
            if (method === "eth_sendTransaction") {
              const [tx] = params as [{ to?: Address; data?: Hex; value?: Hex; gas?: Hex }];
              return client.sendTransaction({
                account: a,
                chain: client.chain,
                to: tx.to ? getAddress(tx.to) : undefined,
                data: tx.data,
                value: tx.value ? BigInt(tx.value) : undefined,
                gas: tx.gas ? BigInt(tx.gas) : undefined,
              });
            }
            return client.request({ method, params } as never);
          },
        };
      },
      onAccountsChanged() {},
      onChainChanged(id) {
        config.emitter.emit("change", { chainId: Number(id) });
      },
      onDisconnect() {
        setFlag(false);
        config.emitter.emit("disconnect");
      },
    };
  });
}
