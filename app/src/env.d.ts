/// <reference types="vite/client" />

// Build-time constants from vite.config.ts `define`.

/** Reown project ID (public). Empty: AppKit is off and the site offers injected wallets and the burner. */
declare const __REOWN_PROJECT_ID__: string;
/** Base URL of the public API, without a trailing slash. */
declare const __SAGITTA_API__: string;
/**
 * A JSON-RPC endpoint that replaces the network's public ones for every chain read (SAGITTA_CHAIN_RPC: the e2e fixture's
 * fake chain, the local stack's anvil). Empty in every deployed build, which reads the public endpoints.
 */
declare const __SAGITTA_CHAIN_RPC__: string;
/** Cloudflare Turnstile's site key (public): the real widget's in production and staging, the test key elsewhere. */
declare const __TURNSTILE_SITE_KEY__: string;
/**
 * The mock board's stand-in for $SAGITTA (SAGITTA_MOCK_HOUSE, as a house-token record's JSON, { token }); empty in every
 * other build, which reads the deployment record's burn block.
 */
declare const __SAGITTA_HOUSE__: string;
