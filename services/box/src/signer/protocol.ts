// The price signer's socket protocol: JSON over HTTP on a unix socket (/run/sagitta-ely-signer/signer.sock), spoken by
// the keeper's relay chore and the watchdog. A request names only what to sign for (the relayed feed and the poster);
// the signer reads everything else from the chains (which Solana account the feed relays, its newest round, which
// markets read it and the thresholds their tickets wait for), recomputes the round itself and refuses what it cannot
// stand behind. Nothing in a request is a price, a time or a choice of reading. A pool request (memecoins) names the
// feed's origin and pool too, since its source word is a hash of them: the signer checks the word against the feed's
// own source before it reads anything else.

import { z } from "zod";

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "a 20-byte hex address");

/**
 * A stock token feed's next round: the first Jupiter observation of the token at or past the earliest threshold the
 * feed's markets wait for. On a feed no market reads, or when a listing asks (`listing`), a listing round, signed only
 * while the feed holds no round fresh enough to list on.
 */
export const StockRequest = z.object({
  kind: z.literal("stock"),
  feed: Address,
  poster: Address,
  /** Compute and answer without signing (a dry run): `signature` comes back null. */
  dryRun: z.boolean().optional(),
  listing: z.boolean().optional(),
});
export type StockRequest = z.infer<typeof StockRequest>;

/**
 * A Chainlink feed's next copied round: the newest round of its Solana feed account this signer observed, once tickets
 * wait for one past it (or a listing asks), by the relay's copy policy (docs/decisions.md, "Flags").
 */
export const FeedRequest = z.object({
  kind: z.literal("feed"),
  feed: Address,
  poster: Address,
  dryRun: z.boolean().optional(),
  listing: z.boolean().optional(),
});
export type FeedRequest = z.infer<typeof FeedRequest>;

/**
 * The HYPE/USD display feed's next round (docs/decisions.md, "HYPE/USD"): the newest Hyperliquid HYPE mid this signer
 * sampled that can still post, once the cadence says a round is due (a move of 0.5% from the feed's last answer, or an
 * hour since its last observation), and only while CoinGecko, when it answers, is within 2% of it. The standby signs
 * one only once it has been due for STANDBY_DELAY_S (the primary's turn first).
 */
export const HypeRequest = z.object({
  kind: z.literal("hype"),
  feed: Address,
  poster: Address,
  dryRun: z.boolean().optional(),
});
export type HypeRequest = z.infer<typeof HypeRequest>;

/**
 * A memecoin pool feed's next round (docs/params-elysium.md, "Memecoins"): the mean of the pool's price at T − 10, T − 5
 * and T, T on the 5 s grid, for the earliest round the feed's tickets wait for (T = poolTargetOf(commit), the first grid
 * time past it that can still post), or, on a feed no market reads (one not yet in the Registry included) or when a
 * listing asks (`listing`), a listing round at the newest grid time whose marks are final, signed only while the feed
 * holds no round fresh enough to list on. A pool feed not yet in the Registry, or with no market, takes a round only after
 * the listing rules (the canonical pool, the coin's refusals, the stem, the pool's age). `origin` and `pool` must give the
 * feed's own source word (keccak256(abi.encode("sagitta.pool.v1", origin, pool))).
 */
export const PoolRequest = z.object({
  kind: z.literal("pool"),
  feed: Address,
  poster: Address,
  /** The pool's chain: solana (a Pump.fun coin's PumpSwap pool) or robinhood (a Pons V2 coin's v4 pool). */
  origin: z.enum(["solana", "robinhood"]),
  /** The pool as its origin writes it: a PumpSwap pool account (base58) or a v4 PoolId (32 bytes of hex). */
  pool: z.string().regex(/^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{32,44})$/, "a PumpSwap pool account or a v4 PoolId"),
  dryRun: z.boolean().optional(),
  listing: z.boolean().optional(),
});
export type PoolRequest = z.infer<typeof PoolRequest>;

/** One round as signed: the answer at the feed's decimals, its observation time, its ref and flags (decimal strings). */
export interface RoundJson {
  readonly answer: string;
  readonly observedAt: number;
  readonly ref: string;
  readonly flags: number;
}

/**
 * Why a round was refused: `rpc` (a chain or a source did not read), `rule` (the relay's rules refuse it), `window`
 * (no observation past the threshold yet, or every one too old to land in its 60 s window), `wait` (no ticket waits for
 * a round, or a copied round would repeat the feed's answer; on a listing, the feed's round lists as it is: fresh enough
 * to list on, or a copied price that holds), `signed` (signed before with another value), `adjust` (a
 * stock reading inside an issuer's balance adjustment that may still be under way: signed once it has ended), `clock`
 * (the Solana tip, Elysium's tip and the box's clock disagree by more than the gate allows), `removed` (this signer's
 * key is not an active signer of the SignerSet: the sentinel or the guardian removed it, and only the timelock adds it
 * back, so any round it signed would revert), `unseen` (the issuer read saw a stock mint's supply rise by more than its
 * tracked authorities minted: issuance none of them signed, refused until it is understood and the mint is listed in
 * that signer's ELYSIUM_SIGNER_MINT_WALK_MINTS).
 */
export type RefusalCause = "rpc" | "rule" | "window" | "wait" | "signed" | "adjust" | "clock" | "removed" | "unseen";

export interface RefusedJson {
  readonly why: string;
  readonly cause?: RefusalCause;
  /** The observation the refusal is about (a Jupiter blockId, a Chainlink round id), when there is one. */
  readonly ref?: string;
}

export interface SignResponse {
  readonly signer: string;
  readonly feed: string;
  readonly chainId: number;
  readonly poster: string;
  /** The round signed (or computed, for a dry run), or null when refused. */
  readonly round: RoundJson | null;
  /** The EIP-712 Post digest of the round for the poster, or null. */
  readonly digest: string | null;
  /** The signer's 65-byte signature (r ‖ s ‖ v) of the digest, or null for a dry run or a refusal. */
  readonly signature: string | null;
  readonly refused: readonly RefusedJson[];
}

/** What the signer recorded for one signed round (the watchdog audits rounds against it). */
export interface AuditEntry {
  readonly feed: string;
  readonly kind: "stock" | "feed" | "hype";
  readonly ref: string;
  readonly observedAt: number;
  readonly answer: string;
  readonly flags: number;
  readonly signer: string;
  readonly poster: string;
  readonly at: number;
  /**
   * A stock round's Jupiter entry hash, price literal and evidence; a copied round's source and the rounds before it; a
   * HYPE/USD round's mid, fetch time and CoinGecko's price (or none).
   */
  readonly inputs: string;
}

/** One of the signer's own Jupiter samples, as the watchdog compares a posted stock round with it. */
export interface SampleJson {
  readonly blockId: string;
  readonly tickWad: string;
  readonly price: string;
  /** floor(price × 1e18): the round's answer for this sample. */
  readonly answer: string | null;
  readonly hash: string;
}

/** The signer's sample of a token at a `blockId` (exactly), and its samples either side of it. */
export interface SampleResponse {
  readonly sample: SampleJson | null;
  readonly before: SampleJson | null;
  readonly after: SampleJson | null;
}

/** One Chainlink round as this signer observed it on its Solana feed account. */
export interface ObservedRoundJson {
  readonly round: string;
  readonly answer: string;
  readonly timestamp: number;
  readonly decimals: number;
}

/** The signer's observation of a Chainlink round (exactly), and whether it saw every round between two ids. */
export interface ObservedResponse {
  readonly round: ObservedRoundJson | null;
}

/** One mark of a signed pool round, as the signer read it: its time, tick, ref and what it read. */
export interface PoolMarkJson {
  readonly m: number;
  readonly tickWad: string;
  readonly ref: string;
  /** Pump.fun: the price's ratio and the transactions it took; Pons: the pair's block, its hashes, the tick, the Swap check. */
  readonly inputs: string;
}

/** What the signer recorded for one signed pool round (signer.sqlite's pool_signed and pool_marks: the marks' audit log). */
export interface PoolAuditEntry {
  readonly feed: string;
  readonly origin: "solana" | "robinhood";
  readonly pool: string;
  readonly observedAt: number;
  readonly ref: string;
  readonly answer: string;
  readonly meanTickWad: string;
  readonly flags: number;
  readonly signer: string;
  readonly poster: string;
  readonly at: number;
  /** A listing round: the pool's listing rules were checked, and `coin` is the coin they named. */
  readonly listing: boolean;
  readonly coin: string | null;
  readonly marks: readonly PoolMarkJson[];
}

/** A Pons mark's proof as the signer's follower took it (decimal and hex strings), or null when it holds none. */
export interface PonsMarkJson {
  readonly m: number;
  readonly poolId: string;
  readonly block: { readonly number: string; readonly hash: string; readonly timestamp: number };
  readonly next: { readonly number: string; readonly hash: string; readonly timestamp: number };
  readonly headerB: string;
  readonly headerNext: string;
  readonly stateRoot: string;
  readonly storageRoot: string;
  readonly accountProof: readonly string[];
  readonly slot0Proof: readonly string[];
  readonly sqrtPriceX96: string;
  readonly tick: number;
}

export interface HealthResponse {
  readonly ok: true;
  readonly signer: string;
  readonly role: "primary" | "standby";
  readonly chainId: number;
  /** The clock gate's last reading: the Solana tip's and Elysium's tip's times (unix seconds), or null. */
  readonly tips: { readonly solana: number; readonly elysium: number } | null;
  /** The Pons rounds' gate's last reading: Robinhood Chain's tip and Elysium's (unix seconds), or null. */
  readonly rhTips?: { readonly robinhood: number; readonly elysium: number } | null;
  /** Memecoin pools followed now: Pump.fun pools, Pons pools. */
  readonly pools?: { readonly solana: number; readonly robinhood: number };
  /** Tokens with samples kept. */
  readonly sampled: number;
  /** Tokens with open thresholds (the hot set). */
  readonly hot: number;
  /** Jupiter calls a second the hot set needs (one call per 50 tokens each 2 s). */
  readonly needRps?: number;
  /** Jupiter calls a second made over the last 10 minutes (the hot set and the capped rotation). */
  readonly callRps?: number;
  /** Chainlink feed accounts with rounds observed. */
  readonly feeds: number;
  /** The newest HYPE mid sampled (Hyperliquid's allMids) and its fetch time (unix seconds), or null. */
  readonly hype?: { readonly mid: string; readonly observedAt: number } | null;
}
