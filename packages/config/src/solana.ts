// The Solana sources the Elysium relay reads (docs/decisions.md, "Prices"): mainnet-beta's RPC endpoints, its slot
// timing, the token programs and Chainlink's store, the stock issuers and Jupiter, and for memecoins PumpSwap, pump.fun
// and wrapped SOL (docs/decisions.md, "Elysium memecoins"). Elysium has no oracle of its own, so every relayed Elysium
// market prices from one of these, relayed by the signer set: a stock token's Jupiter price, one of the 13 Chainlink feeds
// (sol-chainlink.ts), or a Pump.fun coin's PumpSwap pool; the stock tokens are in sol-stocks.ts. This file and those two
// are the only place Solana addresses live on this line, and the signer reads Solana mainnet whichever Elysium chain it
// signs for (staging relays the same mainnet prices).
//
// Every value was checked on mainnet or in its program's source on 2026-11-11/12 (the Solana line's
// docs/solana-feasibility.md). Platform-free: no DOM, window or Node built-ins, so the future Expo app imports it
// unchanged. Imported as `@sagitta/config/solana`; the package's main entry stays the EVM constants, whose names
// (CHAINLINK among them) these would shadow.

/** A base58 public key, case-sensitive (32 bytes; 32 to 44 characters). */
export type Pubkey = string;

// ---------------------------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------------------------

/**
 * Slot timing. The 200 ms slot (SIMD-0525) is the target; 30 one-minute samples on 2026-11-11 measured 214.5 ms. A
 * leader holds 4 consecutive slots.
 */
export const SLOTS = { targetMs: 200, measuredMs: 214.5, leaderWindow: 4, epoch: 432_000 } as const;

// ---------------------------------------------------------------------------------------------------------------
// RPC
// ---------------------------------------------------------------------------------------------------------------

/**
 * A keyed upstream: Helius on the owner's paid plan (30M requests a month, 2026-11-15). Its URL carries the key, so it
 * comes from the box's environment and is never printed: the variable `env` holds the whole URL and always wins; while
 * it is unset, a provider that takes a bare key (`key`) has its URL built from that key (keyedRpcUrl). `history` marks
 * the one to ask first for getSignaturesForAddress and getTransaction.
 */
export interface KeyedRpc {
  readonly name: "helius";
  readonly env: string;
  readonly key?: KeyedEndpoint;
  readonly history: boolean;
}

/** A provider's endpoint that takes a bare key as a query parameter (Helius: `?api-key=`). */
export interface KeyedEndpoint {
  /** The variable holding the bare key. One key serves every cluster's endpoint. */
  readonly env: string;
  /** The cluster's endpoint, without the key. */
  readonly endpoint: string;
  /** The query parameter the key goes in. */
  readonly param: string;
}

export interface ClusterRpc {
  /**
   * The cluster's genesis hash (`getGenesisHash`): what an RPC must answer before a client trusts it for this cluster.
   * Read from the cluster's public endpoint on 2026-11-13.
   */
  readonly genesisHash: string;
  /** Keyless endpoints, in order: the fallback. */
  readonly public: readonly string[];
  /** The keyed accounts, in order. */
  readonly keyed: readonly KeyedRpc[];
}

/**
 * A keyed upstream's URL from an environment the caller hands in (never read here): its own variable when set, which
 * always wins; else, for a provider that takes a bare key, its endpoint with that key (URL-encoded); else null. `from`
 * names the variable the URL came from, so messages can name variables and never values. The URL carries the key: the
 * caller keeps it secret and checks it.
 */
export function keyedRpcUrl(k: KeyedRpc, env: Readonly<Record<string, string | undefined>>): { readonly url: string; readonly from: string } | null {
  const url = env[k.env]?.trim();
  if (url) return { url, from: k.env };
  if (!k.key) return null;
  const key = env[k.key.env]?.trim();
  if (!key) return null;
  return { url: `${k.key.endpoint}?${k.key.param}=${encodeURIComponent(key)}`, from: k.key.env };
}

/**
 * Mainnet-beta's endpoints, as the relay reads them: Helius first (the shared paid key, HELIUS_API_KEY, read by name
 * only; ELYSIUM_SOLANA_RPC_URL, a whole URL, wins over the URL that key makes), then the public endpoints.
 */
export const SOLANA_RPC: ClusterRpc = {
  genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  public: ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"],
  keyed: [{ name: "helius", env: "ELYSIUM_SOLANA_RPC_URL", key: { env: "HELIUS_API_KEY", endpoint: "https://mainnet.helius-rpc.com/", param: "api-key" }, history: true }],
};

/** Reads that need it: v1 transactions are live on mainnet, so `getTransaction` fails unless the caller accepts version 1. */
export const MAX_SUPPORTED_TRANSACTION_VERSION = 1;

// ---------------------------------------------------------------------------------------------------------------
// Programs and Chainlink
// ---------------------------------------------------------------------------------------------------------------

export const SOLANA_PROGRAMS = {
  /** The System program: no mint or feed account is its own (the stock-list generator's checks refuse it). */
  system: "11111111111111111111111111111111",
  /** The legacy SPL Token program. */
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  /** Token-2022: every stock token. */
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
} as const satisfies Record<string, Pubkey>;

/**
 * Chainlink on Solana: the store program owns every feed (transmissions) account, which `read_feed_v2` reads directly.
 * The store is upgradeable, so readers fail closed on any layout they do not expect. The 13 feeds are in
 * sol-chainlink.ts.
 */
export const CHAINLINK = {
  store: "HEvSKofvBgfaexv23kMabbYqxasxU3mQ4ibBMEmJWHny",
  /** The OCR2 program: owns each feed's aggregator state (the directory's `contractAddress`), never read by Sagitta. */
  ocr2: "cjg3oHmg9uuPsP8D6g29NWvhySJkdYdAo9D25PRbKXJ",
  directory: "https://reference-data-directory.vercel.app/feeds-solana-mainnet.json",
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Venues and launchpads (memecoins: Pump.fun coins on PumpSwap)
// ---------------------------------------------------------------------------------------------------------------

/**
 * How a market reads its prices, as its badge says. `relayed`: a signed reading, a pool's price over a window of its
 * finalized history (or a stock token's Jupiter price at a stated slot), posted by Sagitta's signers.
 */
export type ReadingPath = "relayed";

/** The venue kinds, numbered as the Solana line's decoders number them. */
export type VenueKey = "pumpswap";

export interface Venue {
  readonly kind: 1;
  readonly name: string;
  readonly program: Pubkey;
  readonly path: ReadingPath;
}

/**
 * The venue graduated coins list on (docs/decisions.md, "Elysium memecoins": only Pump.fun's graduates come from Solana,
 * so the Solana line's Raydium CLMM, CPMM and Meteora venues are not ported). PumpSwap and DAMM v2 share their account
 * discriminators, so a reader checks the owner.
 */
export const VENUES: Readonly<Record<VenueKey, Venue>> = {
  pumpswap: { kind: 1, name: "PumpSwap", program: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", path: "relayed" },
};

/** The venue a program id belongs to, or null. Exact, case-sensitive comparison. */
export function venueOf(program: Pubkey): VenueKey | null {
  for (const [key, v] of Object.entries(VENUES)) if (v.program === program) return key as VenueKey;
  return null;
}

/**
 * Where graduates come from, and how a canonical pool is recognised (the Solana line's docs/solana-feasibility.md,
 * Appendix C).
 * - pump.fun → PumpSwap: pool = PDA(["pool", u16 LE 0, poolAuthority, base, quote], PumpSwap), poolAuthority =
 *   PDA(["pool-authority", base], pump.fun); the pool's index is 0 and its creator is that authority.
 */
export const LAUNCHPADS = {
  pumpFun: { program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", poolAuthoritySeed: "pool-authority", poolSeed: "pool" },
} as const;

/**
 * Wrapped SOL, the quote of every Pump.fun pool that lists (the Solana line's QUOTES.SOL): a Pump.fun coin's price is in
 * SOL, in raw units (lamports per raw unit of the coin).
 */
export const WSOL = { symbol: "SOL", mint: "So11111111111111111111111111111111111111112", decimals: 9, program: SOLANA_PROGRAMS.token } as const;

/**
 * Metaplex's token metadata program and its account seed (the Solana line's METAPLEX_PROGRAM): a legacy SPL coin's symbol
 * lives in its metadata account, PDA(["metadata", program, mint], program). A Token-2022 coin carries its own (TokenMetadata).
 * The signers read a Pump.fun coin's symbol from either before they attest its listing round (its stem must name it).
 */
export const METAPLEX = { program: "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", seed: "metadata" } as const;

/**
 * The Solana mints each Chainlink feed prices, by the feed's `key` (sol-chainlink.ts), refused as relayed coins, wrapped
 * SOL among them (the Solana line's bootstrap blocked them: owner, 2026-11-15, decision brief item 25): a pool-priced
 * market beside the Chainlink market on the same asset invites confusion and price games. Each is the mint Jupiter's
 * token list verifies for the feed's asset (an exchange-rate feed's: the token it prices), read on chain on 2026-11-15 as
 * an initialized SPL Token or Token-2022 mint. The BTC feed blocks Coinbase's wrapped BTC, the most traded BTC on Solana
 * (Wormhole's WBTC has its own feed). USDAI / USD and OUSD / USD found no verified Solana mint, so they block nothing.
 */
export const FEED_ASSET_MINTS: Readonly<Record<string, readonly Pubkey[]>> = {
  SOL: [WSOL.mint],
  BTC: ["cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij"],
  WBTC: ["3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh"],
  EURC: ["HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr"],
  JLP: ["27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4"],
  JUP: ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"],
  SYRUPUSDCXR: ["AvZZF1YaZDziPY2RCK4oJrRVrbN3mTD9NL24hPeaZeUj"],
  SOLVBTCXR: ["SoLvHDFVstC74Jr9eNLTDoG4goSUsn1RENmjNtFKZvW"],
  LBTCXR: ["LBTCgU4b3wsFKsPwBn1rRZDx5DoFutM6RPiEt1TPDsY"],
  REUSDXR: ["2uxaYT1fVrp6Fg2BrxQcyKSW91hefM6dG9krpbeDiirT"],
  SUSDAIXR: ["sUSDai6Y3GxysDEtA9BVcEFTaog6UZpYUVxJiMhAKYE"],
  USDAI: [],
  OUSD: [],
};

/**
 * The coins the Solana line's bootstrap blocked (BlockCoin): wrapped SOL and every Chainlink feed's asset mint, each once.
 * On Elysium the signers refuse a Pump.fun coin whose mint is one of them (the listing checks, M3).
 */
export const BOOTSTRAP_COIN_BLOCKS: readonly Pubkey[] = [...new Set([WSOL.mint, ...Object.values(FEED_ASSET_MINTS).flat()])];

// ---------------------------------------------------------------------------------------------------------------
// Stock issuers
// ---------------------------------------------------------------------------------------------------------------

export type IssuerKey = "xstocks" | "ondo" | "backpack";

export interface StockIssuer {
  /** The issuer's tag, as the Solana line's core numbered it: 1 xStocks, 2 Ondo, 3 Backpack. */
  readonly tag: 1 | 2 | 3;
  readonly name: string;
  /** How a mint is recognised on chain: never by its symbol, which copycats reuse. */
  readonly mintAuthority: Pubkey | null;
  readonly freezeAuthority: Pubkey | null;
  /** The symbol suffix of the issuer's tokens ("TSLAx", "TSLAon"), stripped to read the ticker; "" for none. */
  readonly suffix: string;
  /** The token's decimals, the same for every mint of the issuer. */
  readonly decimals: number;
}

/**
 * The three stock issuers (the Solana line's docs/solana-feasibility.md, Appendix A §2). Every issuer's mints are
 * Token-2022 with ScaledUiAmount, so a stock is priced per raw unit (Jupiter's `usdPricePrescaled`): splits and dividend
 * multipliers never move a market. xStocks are recognised by their mint authority, Ondo by its mint-authority PDA,
 * Backpack by its shared freeze authority (each Backpack token has its own mint-authority PDA).
 */
export const STOCK_ISSUERS: Readonly<Record<IssuerKey, StockIssuer>> = {
  xstocks: { tag: 1, name: "xStocks", mintAuthority: "7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj", freezeAuthority: null, suffix: "x", decimals: 8 },
  ondo: { tag: 2, name: "Ondo Global Markets", mintAuthority: "9foMHsSDq7nMg4WPusSz9eY7tyxyukqborA8GyU5cUxD", freezeAuthority: null, suffix: "on", decimals: 9 },
  backpack: { tag: 3, name: "Backpack", mintAuthority: null, freezeAuthority: "2cVYpagTt7ZGc3mmTXBa7fAznUtx5DUu6aCq8uVDaf4a", suffix: "", decimals: 6 },
};

/** The issuer of a stock-token mint from its authorities, or null for a mint no issuer controls. */
export function issuerOf(mintAuthority: Pubkey | null, freezeAuthority: Pubkey | null): IssuerKey | null {
  for (const [key, i] of Object.entries(STOCK_ISSUERS) as [IssuerKey, StockIssuer][]) {
    if (i.mintAuthority !== null && i.mintAuthority === mintAuthority) return key;
    if (i.freezeAuthority !== null && i.freezeAuthority === freezeAuthority) return key;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Jupiter
// ---------------------------------------------------------------------------------------------------------------

/**
 * Jupiter's Price API v3 (relayed stock prices) and Tokens API v2 (the stock list). Keyless use is 0.5 requests a
 * second and being retired; each box has a free key from portal.jup.ag (header `x-api-key`, 1 request a second). A
 * paid tier waits for its trigger in docs/owner-checklist.md.
 */
export const JUPITER = {
  price: "https://api.jup.ag/price/v3",
  tokens: "https://api.jup.ag/tokens/v2",
  keyHeader: "x-api-key",
  /** ids per Price API call. */
  maxIds: 50,
  keylessRps: 0.5,
  freeRps: 1,
} as const;

export * from "./sol-chainlink";
export * from "./sol-stocks";
export { base58Bytes } from "./base58";
