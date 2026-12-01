// Reown AppKit over wagmi, themed like the site (theme.css, direction C): dark, rounded corners, the copper accent,
// Space Grotesk. Every extra AppKit feature is off; the burner rides along as a wagmi connector.
import { createAppKit } from "@reown/appkit";
import { defineChain } from "@reown/appkit/networks";
import { WagmiAdapter } from "@reown/appkit-adapter-wagmi";
import { baseAccount } from "@wagmi/connectors";
import { color } from "@sagitta/tokens";
import { CHAIN, SITE_URL } from "../config";
import { burner } from "./burner";
import { POLLING_INTERVAL, elysium, transport } from "./chain";
import type { WalletKit } from "./kit";

export function createAppKitWallet(projectId: string): WalletKit {
  const network = defineChain({
    ...elysium,
    caipNetworkId: `eip155:${CHAIN.id}`,
    chainNamespace: "eip155",
  });
  const adapter = new WagmiAdapter({
    projectId,
    networks: [network],
    // Base Account (Coinbase's smart wallet), which AppKit 1.8 adds by itself (its enableBaseAccount option is never
    // applied in 1.8.24), but with the SDK's telemetry off: on, the SDK runs an inline script on every page, which the
    // site's policy refuses (script-src 'self' and Turnstile only), so every visit logged a CSP violation. AppKit adds
    // no second one once a connector with its id is here. Found by scripts/rehearse-site.sh.
    connectors: [burner(), baseAccount({ appName: "Sagitta", preference: { telemetry: false } })],
    transports: { [elysium.id]: transport() },
    pollingInterval: POLLING_INTERVAL,
    ssr: false,
  });
  const origin = typeof location === "undefined" ? SITE_URL : location.origin;
  const modal = createAppKit({
    adapters: [adapter],
    networks: [network],
    defaultNetwork: network,
    projectId,
    metadata: {
      name: "Sagitta",
      description: "100× UP and DOWN pots on Elysium",
      url: origin,
      icons: [`${origin}/favicon.svg`],
    },
    features: { email: false, socials: false, analytics: false, swaps: false, onramp: false, send: false, history: false },
    enableCoinbase: false,
    themeMode: "dark",
    themeVariables: {
      "--w3m-accent": color.accent,
      "--w3m-border-radius-master": "3px",
      "--w3m-font-family": '"Space Grotesk", system-ui, -apple-system, "Segoe UI", sans-serif',
      "--w3m-z-index": 1000,
    },
  });
  return {
    config: adapter.wagmiConfig,
    open: (view) => void modal.open(view ? { view } : undefined),
    kind: "appkit",
  };
}
