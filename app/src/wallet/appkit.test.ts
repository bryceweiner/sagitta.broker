// What the site asks of Reown AppKit (./appkit.ts): WalletConnect, the injected wallets and the burner, none of AppKit's
// extras, and Base Account with its SDK's telemetry off. AppKit 1.8 adds Base Account by itself (its enableBaseAccount
// option is never applied in 1.8.24) with telemetry on, and the SDK then runs an inline script on every page, which the
// site's policy refuses (script-src 'self' and Turnstile only): every visit logged a CSP violation. The site rehearsal
// (scripts/rehearse-site.sh, the first run of a production build with AppKit on under the policy) found it. AppKit and
// the connector are replaced here by recorders: nothing renders, nothing reaches a network.
import { expect, mock, test } from "bun:test";

type Options = Record<string, unknown>;
const seen: { appkit: Options | null; adapter: Options | null; baseAccount: Options[] } = { appkit: null, adapter: null, baseAccount: [] };
void mock.module("@reown/appkit", () => ({
  createAppKit: (o: Options) => {
    seen.appkit = o;
    return { open: async () => {} };
  },
}));
void mock.module("@reown/appkit/networks", () => ({ defineChain: (c: unknown) => c }));
void mock.module("@reown/appkit-adapter-wagmi", () => ({
  WagmiAdapter: class {
    wagmiConfig = {};
    constructor(o: Options) {
      seen.adapter = o;
    }
  },
}));
void mock.module("@wagmi/connectors", () => ({
  baseAccount: (o: Options) => {
    seen.baseAccount.push(o);
    return { id: "baseAccount" };
  },
}));

test("AppKit runs with every extra off and Coinbase's SDK off; Base Account comes from the site, its telemetry off", async () => {
  const { createAppKitWallet } = await import("./appkit");
  const kit = createAppKitWallet("0123456789abcdef0123456789abcdef");
  expect(kit.kind).toBe("appkit");
  const o = seen.appkit!;
  expect(o).not.toBeNull();
  expect(o.enableCoinbase).toBe(false);
  expect(o.features).toEqual({ email: false, socials: false, analytics: false, swaps: false, onramp: false, send: false, history: false });
  // the site's own connectors: the burner, and Base Account, so AppKit adds no Base Account of its own
  const connectors = seen.adapter!.connectors as unknown[];
  expect(connectors).toHaveLength(2);
  expect(connectors).toContainEqual({ id: "baseAccount" });
  expect(seen.baseAccount).toHaveLength(1);
  expect((seen.baseAccount[0]!.preference as { telemetry?: boolean }).telemetry).toBe(false);
});
