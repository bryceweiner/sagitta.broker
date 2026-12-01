// /api/ref: referral earnings now come from the market's FeesAccrued events (the referrer's 10% share of a referred
// mint's 4% fee), not stake-pool deposits; `lamports` -> `deposit` (wei) and `scanned` is dropped (the indexer reads
// everything). /api/price: {solUsd} -> {hypeUsd}, nullable. /api/deployment: the program check becomes versions and pause state.
// /api/raypool -> /api/poolapr (Uniswap fee APR), same body.
import { z } from "zod";
import { Address, ChainId, TxHash, UnixMillis, UnixSeconds, Wei } from "./primitives";

// ───────────── /api/ref ─────────────

export const RefQuery = z.object({ w: Address.meta({ description: "The referrer's wallet" }) });

export const RefHit = z
  .object({
    sig: TxHash,
    log_index: z.int().nonnegative(),
    ts: UnixSeconds,
    funder: Address.meta({ description: "The referred wallet whose mint paid the fee" }),
    deposit: Wei.meta({ description: "The referred mint's gross HYPE, wei" }),
    fee: Wei.meta({ description: "The referrer's share, wei" }),
  })
  .meta({ description: "One referred mint" });
export type RefHit = z.output<typeof RefHit>;

export const RefResponse = z
  .object({
    wallet: Address,
    referrals: z.int().nonnegative().meta({ description: "Distinct referred wallets" }),
    deposits: Wei.meta({ description: "Their mints' gross HYPE, wei" }),
    earned: Wei.meta({ description: "Referral shares earned, wei (credited to owed: claim pays them out)" }),
    recent: z.array(RefHit).meta({ description: "Newest 20" }),
  })
  .meta({ description: "Referral earnings of one wallet" });
export type RefResponse = z.output<typeof RefResponse>;

// ───────────── /api/price ─────────────

export const PriceResponse = z
  .object({
    hypeUsd: z
      .number()
      .positive()
      .nullable()
      .meta({
        description:
          "USD per HYPE, from Sagitta's HYPE/USD display feed (a relayed feed of Hyperliquid's HYPE mid, which no market settles on); null while its newest round was observed more than 2 h ago, or before its first round",
      }),
    at: UnixMillis.nullable().meta({ description: "When the newest round was observed; null before the first round" }),
  })
  .meta({ description: "HYPE/USD for display" });
export type PriceResponse = z.output<typeof PriceResponse>;

// ───────────── /api/deployment ─────────────

export const DeploymentVersion = z
  .object({
    version: z.int().positive(),
    factory: Address,
    live: z.boolean().meta({ description: "New listings go to this version" }),
    sunset: z.boolean().meta({ description: "Mints closed for good; its pots stay redeemable forever" }),
    paused: z.boolean().meta({ description: "The guardian paused new mints" }),
    markets: z.int().nonnegative(),
  })
  .meta({ description: "One factory version" });
export type DeploymentVersion = z.output<typeof DeploymentVersion>;

export const DeploymentResponse = z
  .object({
    chain_id: ChainId,
    available: z.boolean().meta({ description: "Trading is open" }),
    reason: z.string().nullable().meta({ description: "Why not, in words" }),
    registry: Address.nullable(),
    timelock: Address.nullable(),
    guardian: Address.nullable(),
    versions: z.array(DeploymentVersion),
  })
  .meta({ description: "Contract versions and pause state" });
export type DeploymentResponse = z.output<typeof DeploymentResponse>;

// ───────────── /api/poolapr (was /api/raypool) ─────────────

export const PoolAprQuery = z.object({ id: Address.meta({ description: "A Uniswap V3 pool" }) });

export const PoolAprResponse = z
  .object({
    day: z.number().meta({ description: "Fee APR over the last day, percent" }),
    week: z.number().meta({ description: "Fee APR over the last week, percent" }),
    tvl: z.number().nonnegative().meta({ description: "USD" }),
    feeRate: z.number().nonnegative().meta({ description: "The pool's fee as a fraction (0.01 = 1%)" }),
  })
  .meta({ description: "A pool's fee APRs" });
export type PoolAprResponse = z.output<typeof PoolAprResponse>;
