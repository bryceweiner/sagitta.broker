// The staging build's network: Elysium testnet (99801) and the staging deployment record. Only `bun run build:staging`
// bundles this file: vite.config.ts swaps it in for ./network.ts in `--mode staging`, and no source imports it by name.
// It is the only app file that imports @sagitta/config/elysium-testnet or the 99801 record.
import { ELYSIUM_TESTNET_DEPLOYMENT } from "@sagitta/config/deployments/99801";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import type { Network } from "./network";

// vite.config.ts refuses a staging build while the record is pending, so this holds the deployed record. The testnet
// has one public endpoint, Kinetiq's.
export const NETWORK: Network = { build: "staging", chain: ELYSIUM_TESTNET, rpcs: [ELYSIUM_TESTNET.publicRpc], deployment: ELYSIUM_TESTNET_DEPLOYMENT };

// Every value the production module exports, this one exports too, with the same type.
({ NETWORK }) satisfies typeof import("./network");
