// The app's builds, and the check each must pass before it ships.
//
// - production: `bun run build` (`vite build`), into dist/. Elysium mainnet only. It refuses to start unless the mainnet
//   record (packages/config/src/deployments/99901.json) is complete (mainnetRecordProblems), except with
//   SAGITTA_ALLOW_PENDING_MAINNET=1 for a local preview, which marks the build so check-build refuses it. It ends with
//   packages/config's no-testnet guard, and infra/pages/deploy.sh also runs `bun scripts/check-build.ts production dist`
//   before uploading it: no staging marker of any kind, no preview mark, and a complete mainnet record.
//
// Both deployed builds write Cloudflare Pages `_headers` with the site's Content-Security-Policy for their own API and
// chain endpoints (contentSecurityPolicy), frame-ancestors 'none' and the companions in SECURITY_HEADERS, and carry
// the same policy in their shell (CSP_META) for the Pages Function's routes.
// - staging: `bun run build:staging` (`vite build --mode staging`), into dist-staging/. Elysium testnet (99801) and the
//   staging deployment record (99801.json, which the staging deploy writes), the staging API, and noindex everywhere. Its script ends with
//   `bun scripts/check-build.ts staging dist-staging`, which fails unless every staging marker is there.
//
// - mock: `bun run dev` and `bun run build:mock` (`--mode mock`, into dist-mock/). The mock board, a dev mode: it is
//   the only build that bundles src/data/mock/, and nothing deploys it. Both builds above swap that module for
//   src/data/mock-off.ts, and check-build refuses any mock board text in a production build.
//
// Only Vite's `--mode staging` selects the staging build and only `--mode mock` the mock board; no environment
// variable can.
//
// vite.config.ts imports this file, and Vite loads its config under Node: so it holds constants only, with no import
// and no Bun API. The check itself is scripts/check-build.ts.

export type BuildMode = "production" | "staging" | "mock";

/** The `--mode` value that selects the staging build. */
export const STAGING_MODE = "staging";
/** The `--mode` value that selects the mock board (dev only, never deployed). */
export const MOCK_MODE = "mock";
export const PRODUCTION_DIR = "dist";
export const STAGING_DIR = "dist-staging";
export const MOCK_DIR = "dist-mock";

/**
 * Text only the mock board carries: its storage key, its clock override, its banner and its client. A production
 * build may hold none of them (check-build.ts), and the mock build must hold them all (check-build.test.ts).
 */
export const MOCK_MARKERS = ["sagitta:mock:", "mockAt", "A simulated board", "nothing leaves this browser"] as const;

/**
 * Where a production bundle may still say "mock": third-party code the wallet stack ships, matched with its context.
 * Each entry names why. Anything else that says "mock" (or "staging") fails the production check.
 */
export const MOCK_WORD_ALLOWED: readonly { readonly context: RegExp; readonly reason: string }[] = [
  { context: /"jest-websocket-mock"/, reason: "Reown AppKit's lazy chunk embeds a dependency's package.json devDependencies" },
  { context: /mocked-quote-id/, reason: "Reown AppKit's onramp controller (lazy chunk) names a placeholder quote id" },
];

/** The API each build talks to (the box's two processes behind the sagitta-box tunnel). */
export const PRODUCTION_API = "https://api.sagitta.broker";
export const STAGING_API = "https://api-staging.sagitta.broker";
export const STAGING_API_HOST = new URL(STAGING_API).host;
/** Where each build is served: sagitta.broker, and staging.sagitta.broker behind Cloudflare Access. */
export const PRODUCTION_SITE = "https://sagitta.broker";
export const STAGING_SITE = "https://staging.sagitta.broker";
/** The environment variable that points a staging, mock or dev build at another API (the e2e suite's local fixture). */
export const API_OVERRIDE_ENV = "SAGITTA_API";
/**
 * The environment variable that points a staging, mock or dev build's chain reads at one JSON-RPC endpoint instead of
 * its network's public ones (the e2e fixture's fake chain, the local stack's anvil). A deployed build reads the public
 * endpoints from the visitor's browser (src/config.ts CHAIN_RPCS); the API serves no RPC.
 */
export const CHAIN_RPC_OVERRIDE_ENV = "SAGITTA_CHAIN_RPC";
/**
 * The mock board's stand-in for $SAGITTA (src/config.ts): a nonzero address, the token alone as the launch deploy's
 * record names it (its burn block), or "none". For the mock build and its dev server only (the e2e suite's mock board
 * sets an address); every other build reads the deployment record's burn block, and refuses the variable.
 */
export const MOCK_HOUSE_ENV = "SAGITTA_MOCK_HOUSE";

/** SAGITTA_MOCK_HOUSE as a house-token record's JSON ({ token }), "" when unset (the record's own); throws on anything else. */
export function mockHouseRecord(value: string | undefined): string {
  const v = (value ?? "").trim();
  if (v === "") return "";
  if (v === "none") return JSON.stringify({ token: null });
  if (/^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v)) return JSON.stringify({ token: v });
  throw new Error(`${MOCK_HOUSE_ENV} must be a nonzero address (the token alone, as on launch day) or "none"`);
}

/**
 * Cloudflare Turnstile's site key for each deployed build (owner, 2026-11-07). Public: it ships in the bundle. One
 * invisible widget serves both, on sagitta.broker, staging.sagitta.broker and the Pages previews; each box checks that
 * the check was passed on its own hosts.
 */
export const TURNSTILE_SITE_KEYS: Readonly<Record<"production" | "staging", string>> = {
  production: "0x4AAAAAAF3E1VWLXs1PUGnM",
  staging: "0x4AAAAAAF3E1VWLXs1PUGnM",
};
/**
 * Cloudflare's always-pass test key for an invisible widget: the dev server, the mock board and the test builds (any
 * build pointed at another API with SAGITTA_API, or at another chain endpoint with SAGITTA_CHAIN_RPC). A real box refuses its tokens, so such a page runs on the budget for
 * callers without a key; check-build refuses it in a production or staging build.
 */
export const TURNSTILE_TEST_SITE_KEY = "1x00000000000000000000BB";
/** Turnstile's script, the one third-party script the site loads. src/config.ts names the same URL. */
export const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
/** The exact URL src/session/turnstile.ts loads it from (src/config.ts TURNSTILE_LOAD_URL), so a preload is used. */
export const TURNSTILE_LOAD_URL = `${TURNSTILE_SCRIPT}&onload=sagittaTurnstileLoaded`;

/**
 * What every build that reads the API puts in index.html's head: a connection to Turnstile's host, and its script
 * fetched alongside the bundle instead of after it (the first polls wait for the site token, which needs the script).
 */
export const TURNSTILE_HEAD = [
  `<link rel="preconnect" href="${new URL(TURNSTILE_SCRIPT).origin}" />`,
  `<link rel="preload" as="script" href="${TURNSTILE_LOAD_URL.replace(/&/g, "&amp;")}" />`,
].join("\n    ");

/** The Turnstile site key a build carries. */
export function turnstileSiteKey(mode: BuildMode, command: "build" | "serve", override: boolean): string {
  if (mode === "mock" || command === "serve" || override) return TURNSTILE_TEST_SITE_KEY;
  return TURNSTILE_SITE_KEYS[mode];
}

export const NOINDEX = "noindex, nofollow";
/** What the staging build adds to index.html's head. */
export const ROBOTS_META = `<meta name="robots" content="${NOINDEX}" />`;
/** The staging build's robots.txt: no crawler, anywhere. */
export const ROBOTS_TXT = "User-agent: *\nDisallow: /\n";
/** The staging build's Pages redirects: the apex's legacy /api paths go to the staging API. */
export const STAGING_REDIRECTS = `# Cloudflare Pages, staging build (app/scripts/build-mode.ts). /api paths go to the staging API.\n/api ${STAGING_API}/api 308\n/api/* ${STAGING_API}/api/:splat 308\n`;

/**
 * The staging build's index.html: "Staging · " in the title, noindex, and every production API and site URL turned to
 * staging's (the noscript line, the API the Pages Function asks, the static preview's og:url and card).
 */
export function stagingIndexHtml(html: string): string {
  return html
    .replace("<title>", "<title>Staging · ")
    .replace("</title>", `</title>\n    ${ROBOTS_META}`)
    .replaceAll(`${PRODUCTION_API}/api`, `${STAGING_API}/api`)
    .replaceAll(`"${PRODUCTION_API}"`, `"${STAGING_API}"`)
    .replaceAll(`"${PRODUCTION_SITE}/`, `"${STAGING_SITE}/`);
}

export function buildMode(viteMode: string | undefined): BuildMode {
  return viteMode === STAGING_MODE ? "staging" : viteMode === MOCK_MODE ? "mock" : "production";
}

// ───────────── security headers ─────────────

/**
 * The public JSON-RPC endpoints each deployed build reads the chain from (src/network.ts, src/network.staging.ts), as
 * @sagitta/config names them (check-build.test.ts checks they agree; this file may import nothing). When the owner sets
 * mainnet's second browser endpoint (packages/config ELYSIUM_BROWSER_RPC_BACKUP), it is added here too, after Kinetiq's.
 */
export const NETWORK_RPCS: Readonly<Record<"production" | "staging", readonly string[]>> = {
  production: ["https://rpc.elysium.kinetiq.xyz"],
  staging: ["https://testnet-rpc.elysium.kinetiq.xyz"],
};

/** Cloudflare Turnstile: its script, and the iframe the widget runs its check in. */
export const TURNSTILE_ORIGIN = new URL(TURNSTILE_SCRIPT).origin;

/**
 * What Reown AppKit and the WalletConnect client in its lazy chunk reach, with the features the site turns on
 * (src/wallet/appkit.ts: no email, socials, onramp, swaps or Coinbase), as the built chunk names them:
 * - connect: the blockchain API (rpc.walletconnect.org), the relay (a websocket), the event log (pulse), the wallet list,
 *   remote config and wallet images (api.web3modal.org, fetched and shown as blob: URLs), and the Verify API's key;
 * - frame: the Verify API's attestation iframe (both of its trusted origins);
 * - img: wallet images, when shown straight from the wallet list;
 * - font: the modal's own typeface.
 */
export const APPKIT_ORIGINS = {
  connect: ["https://rpc.walletconnect.org", "wss://relay.walletconnect.org", "https://pulse.walletconnect.org", "https://api.web3modal.org", "https://verify.walletconnect.org", "https://verify.walletconnect.com"],
  frame: ["https://verify.walletconnect.org", "https://verify.walletconnect.com"],
  img: ["https://api.web3modal.org"],
  font: ["https://fonts.reown.com"],
} as const;

/** What a build's policy depends on: the API it reads and the chain endpoints its browsers call. */
export type PolicyInput = { readonly api: string; readonly rpcs: readonly string[] };

/** An endpoint's origin: a CSP source names origins, and an RPC path (the e2e fixture's /chain) is on its API's. */
const originOf = (url: string) => new URL(url).origin;
const uniq = (xs: readonly string[]) => [...new Set(xs)];

/**
 * The site's Content-Security-Policy for a build. Scripts come from the site itself and Turnstile only (no inline
 * script, no eval: the bundle needs neither); the page talks to its API, its chain endpoints and AppKit's hosts, and
 * frames only Turnstile and the WalletConnect Verify iframe. Fonts are self-hosted (@fontsource), plus AppKit's.
 * Images: the site's own, data: (injected wallets' EIP-6963 icons and the burner's), blob: (AppKit's wallet images),
 * the API's share cards and AppKit's wallet list. style-src keeps 'unsafe-inline' because React writes style
 * attributes (positions, widths, chart colours) and AppKit's Lit components add style elements; neither can carry a
 * nonce or a hash on a static site. Nobody may frame the site (frame-ancestors 'none').
 */
export function contentSecurityPolicy(o: PolicyInput): string {
  const api = originOf(o.api);
  const rpcs = o.rpcs.map(originOf);
  const directives: [string, readonly string[]][] = [
    ["default-src", ["'self'"]],
    ["script-src", ["'self'", TURNSTILE_ORIGIN]],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", uniq(["'self'", "data:", "blob:", api, ...APPKIT_ORIGINS.img])],
    ["font-src", ["'self'", ...APPKIT_ORIGINS.font]],
    ["connect-src", uniq(["'self'", api, ...rpcs, ...APPKIT_ORIGINS.connect])],
    ["frame-src", [TURNSTILE_ORIGIN, ...APPKIT_ORIGINS.frame]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", ["'none'"]],
  ];
  return directives.map(([k, v]) => `${k} ${v.join(" ")}`).join("; ");
}

/** The headers every page of a deployed build carries besides the policy: never framed, never sniffed, a trimmed referrer. */
export const SECURITY_HEADERS: readonly (readonly [string, string])[] = [
  ["X-Frame-Options", "DENY"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
];

/**
 * The shell's copy of its build's policy (index.html's head), which the Pages Function reads and sends as a header on the
 * routes it serves (/m/*, /p/*), since Pages applies `_headers` to its static files only (edge/cards.ts).
 */
export const CSP_META = "sagitta:csp";

/** The meta tag a deployed build's shell carries with its policy. The policy holds no double quote or angle bracket. */
export function cspMeta(policy: string): string {
  if (/["<>&]/.test(policy)) throw new Error("a policy with a quote, an angle bracket or an ampersand cannot sit in a meta tag");
  return `<meta name="${CSP_META}" content="${policy}" />`;
}

/** A deployed build's Cloudflare Pages `_headers`: the policy and its companions on every path; staging adds noindex. */
export function headersFile(policy: string, o: { readonly noindex: boolean }): string {
  const lines = [`Content-Security-Policy: ${policy}`, ...SECURITY_HEADERS.map(([k, v]) => `${k}: ${v}`), ...(o.noindex ? [`X-Robots-Tag: ${NOINDEX}`] : [])];
  return `/*\n${lines.map((l) => `  ${l}`).join("\n")}\n`;
}

/**
 * The headers of a Pages `_headers` file's rule for every path (`/*`), by lowercase name, or null when it has none: what
 * check-build checks and what `vite preview` serves (vite.config.ts), as Cloudflare Pages would.
 */
export function headersForAll(file: string): Map<string, string> | null {
  const lines = file.split("\n");
  const at = lines.findIndex((l) => l.trim() === "/*");
  if (at < 0) return null;
  const out = new Map<string, string>();
  for (const l of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(l)) break;
    const i = l.indexOf(":");
    if (i > 0) out.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim());
  }
  return out;
}

// ───────────── the mainnet record ─────────────

/** The mainnet deployment record a production build bundles, from the repository root. */
export const MAINNET_RECORD_PATH = "packages/config/src/deployments/99901.json";
export const MAINNET_CHAIN_ID = 99901;
/** The staging deployment record a staging build bundles, from the repository root. */
export const STAGING_RECORD_PATH = "packages/config/src/deployments/99801.json";

/**
 * Set to 1 for a local preview of the production build while the mainnet record is pending or incomplete. Such a build
 * is marked (PREVIEW_META), and check-build refuses it, so it can never ship.
 */
export const PENDING_MAINNET_ENV = "SAGITTA_ALLOW_PENDING_MAINNET";
/** The mark a production build made with PENDING_MAINNET_ENV carries in every page's head. */
export const PREVIEW_META = '<meta name="sagitta:build" content="preview" />';

/**
 * Why a raw mainnet record (99901.json, parsed) cannot ship in a production build, or [] when it can. It mirrors
 * packages/config's parseElysiumDeployment (deployments/types.ts) field for field, in shared decision 2's shape: the
 * chain, the status, the start block, the timelock's delay, WHYPE, the core (the Market router's four distinct facets,
 * V4StateRoots or null, the HYPE/USD display feed), the launch feeds as rows (a stem may repeat, a source may not), the
 * burn's launch values or null, and the governance keys (distinct signers, a threshold from 1 to their count). It also
 * requires what a launch record always carries and the app, the CLIs and the box read: a positive start block. Every
 * problem is listed, not just the first.
 */
export function mainnetRecordProblems(raw: unknown): string[] {
  const out: string[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObj(raw)) return ["the record is not a JSON object"];
  if (raw.chainId !== MAINNET_CHAIN_ID) out.push(`chainId is not ${MAINNET_CHAIN_ID}`);
  if (raw.status === "pending") return [...out, 'status is "pending": the launch deploy has not written the record yet'];
  if (raw.status !== "deployed") return [...out, 'status is neither "pending" nor "deployed"'];
  const obj = (v: unknown, path: string): Record<string, unknown> => {
    if (isObj(v)) return v;
    out.push(`${path} is missing or not an object`);
    return {};
  };
  const arr = (v: unknown, path: string): unknown[] => {
    if (Array.isArray(v) && v.length > 0) return v;
    out.push(`${path} is missing or empty`);
    return [];
  };
  const str = (o: Record<string, unknown>, k: string, p: string) => {
    if (typeof o[k] !== "string" || (o[k] as string).length === 0) out.push(`${p}.${k} is not a non-empty string`);
  };
  const isAddr = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v);
  const addr = (o: Record<string, unknown>, k: string, p: string) => {
    if (!isAddr(o[k])) out.push(`${p}.${k} is not a nonzero 20-byte address`);
  };
  const hex32 = (o: Record<string, unknown>, k: string, p: string) => {
    if (typeof o[k] !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o[k] as string)) out.push(`${p}.${k} is not 32 bytes of hex`);
  };
  const int = (o: Record<string, unknown>, k: string, p: string, min = 0) => {
    const v = o[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) out.push(`${p}.${k} is not ${min > 0 ? "a positive" : "a non-negative"} integer`);
  };
  /** A list of addresses: each checked, and none twice. Returns the list's length. */
  const addrList = (v: unknown, p: string): number => {
    const list = arr(v, p);
    list.forEach((a, i) => {
      if (!isAddr(a)) out.push(`${p}[${i}] is not a nonzero 20-byte address`);
    });
    const lower = list.filter(isAddr).map((a) => a.toLowerCase());
    if (new Set(lower).size !== lower.length) out.push(`${p} names one address twice`);
    return list.length;
  };
  int(raw, "startBlock", "record", 1);
  int(raw, "timelockDelay", "record");
  addr(raw, "weth", "record");
  const core = obj(raw.core, "core");
  for (const k of ["timelock", "burnVault", "registry", "signerSet", "marketImpl", "factory", "sideImpl", "hypeUsd"]) addr(core, k, "core");
  const facets = addrList(core.marketFacets, "core.marketFacets");
  if (facets !== 0 && facets !== 4) out.push("core.marketFacets is not the router's four facets [exec, commit, settle, misc]");
  // V4StateRoots on Montra's PoolManager, or null on a deploy without one; the V4MarketFactory on it, or null with it
  if (core.v4StateRoots !== null) addr(core, "v4StateRoots", "core");
  if (core.v4Factory !== null) addr(core, "v4Factory", "core");
  if ((core.v4Factory === null) !== (core.v4StateRoots === null)) out.push("core.v4Factory and core.v4StateRoots are not both set or both null");
  const sources = new Set<string>();
  arr(raw.feeds, "feeds").forEach((v, i) => {
    const p = `feeds[${i}]`;
    const f = obj(v, p);
    str(f, "symbol", p);
    if (typeof f.symbol === "string" && !/^[A-Za-z0-9]{1,12}$/.test(f.symbol)) out.push(`${p}.symbol is not 1 to 12 letters and digits`);
    hex32(f, "source", p);
    // a stem may repeat (stock tokens of different issuers on one ticker), a source may not (shared decision 3)
    if (typeof f.source === "string") {
      if (sources.has(f.source.toLowerCase())) out.push(`${p}.source repeats an earlier feed's source`);
      sources.add(f.source.toLowerCase());
    }
    addr(f, "feed", p);
    int(f, "decimals", p);
    if (typeof f.decimals === "number" && f.decimals > 18) out.push(`${p}.decimals is more than 18`);
    str(f, "description", p);
    if (f.feedClass !== "Crypto" && f.feedClass !== "Equity24x5") out.push(`${p}.feedClass is neither Crypto nor Equity24x5`);
  });
  if (raw.burn !== undefined && raw.burn !== null) {
    const burn = obj(raw.burn, "burn");
    for (const k of ["token", "oracle", "priceSource", "burner"]) addr(burn, k, "burn");
    hex32(burn, "poolId", "burn");
    int(burn, "skimBps", "burn");
    if (!/^[1-9][0-9]{0,29}$/.test(String(burn.maxSpend))) out.push("burn.maxSpend is not a positive decimal wei amount");
  }
  const gov = obj(raw.governance, "governance");
  for (const k of ["safe", "guardian", "sentinel"]) addr(gov, k, "governance");
  const signers = addrList(gov.signers, "governance.signers");
  int(gov, "threshold", "governance");
  if (typeof gov.threshold === "number" && (gov.threshold < 1 || gov.threshold > signers)) out.push("governance.threshold is not from 1 to the number of signers");
  return out;
}

