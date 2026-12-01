// The wallet stack. With a Reown project ID (REOWN_PROJECT_ID at build), Reown AppKit runs the modal over wagmi, themed
// square and copper; without one, the site offers the injected wallets (EIP-6963 discovery) and the burner, with no
// WalletConnect QR. AppKit is a separate chunk, loaded only when a project ID exists.
import { createConfig, injected, type Config } from "@wagmi/core";
import { burner } from "./burner";
import { POLLING_INTERVAL, elysium, transport } from "./chain";

export type WalletKit = {
  config: Config;
  /** Opens AppKit's modal; null without a project ID (the site's own wallet menu takes over). */
  open: ((view?: "Connect" | "Account") => void) | null;
  kind: "appkit" | "injected";
};

/** Reown project IDs are 32 hex characters; anything else falls back to injected wallets. */
export const PROJECT_ID = /^[0-9a-f]{32}$/i.test(__REOWN_PROJECT_ID__) ? __REOWN_PROJECT_ID__ : "";

export async function createWalletKit(): Promise<WalletKit> {
  if (PROJECT_ID) {
    try {
      const { createAppKitWallet } = await import("./appkit");
      return createAppKitWallet(PROJECT_ID);
    } catch (e) {
      console.warn("AppKit failed to load; falling back to injected wallets", e);
    }
  }
  const config = createConfig({
    chains: [elysium],
    connectors: [injected({ shimDisconnect: true }), burner()],
    transports: { [elysium.id]: transport() },
    pollingInterval: POLLING_INTERVAL,
    multiInjectedProviderDiscovery: true,
  });
  return { config, open: null, kind: "injected" };
}
