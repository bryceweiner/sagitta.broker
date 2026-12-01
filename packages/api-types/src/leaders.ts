// The leaderboard rows. Raw amounts (`in`, `out`, `net`, `quote`, `vol`) are wei.
import { z } from "zod";
import { Address, clampedInt, nullableNumber, SideIndex, SignedWei, UnixSeconds, Wei } from "./primitives";

export const Holder = z
  .object({
    owner: Address,
    tokens: z.number().nonnegative(),
    valueUsd: nullableNumber.meta({ description: "tokens × NAV × HYPE/USD; null without a price" }),
    redeemUsd: nullableNumber.meta({ description: "valueUsd after the 4% fee" }),
    redeem_hype: z.number().nonnegative().meta({ description: "What a sell of the holding pays at the current NAV after the 4% fee, in HYPE (no price needed)" }),
    share: z.number().min(0).max(1).meta({ description: "Of the circulating supply" }),
  })
  .meta({ description: "One holder of one side" });
export type Holder = z.output<typeof Holder>;

export const MarketBoard = z
  .object({
    market: Address,
    ticker: z.string(),
    sides: z.tuple([z.array(Holder), z.array(Holder)]).meta({ description: "Top 10 holders of [UP, DOWN]" }),
    leverage: z.tuple([nullableNumber, nullableNumber]),
  })
  .meta({ description: "A market's biggest holders on each side, UP and DOWN (GET /api/leaders?m=)" });
export type MarketBoard = z.output<typeof MarketBoard>;

export const WalletRow = z
  .object({
    owner: Address,
    value_hype: z.number().nonnegative().meta({ description: "Every open position at the current NAVs, in HYPE: what the board ranks by" }),
    valueUsd: nullableNumber.meta({ description: "value_hype in USD at /api/price's HYPE/USD; null without a price" }),
    positions: z.int().nonnegative(),
    biggest: z.object({ ticker: z.string(), side: SideIndex, value_hype: z.number().nonnegative(), valueUsd: nullableNumber }).nullable(),
  })
  .meta({ description: "One wallet's positions across every market" });
export type WalletRow = z.output<typeof WalletRow>;

export const ActiveRow = z
  .object({
    owner: Address,
    in: Wei.meta({ description: "HYPE into mints, wei" }),
    out: Wei.meta({ description: "HYPE out of redeems, wei" }),
    net: SignedWei.meta({ description: "out − in, wei" }),
    trades: z.int().nonnegative(),
    markets: z.int().nonnegative(),
    last: UnixSeconds,
    top: z.object({ market: Address, ticker: z.string(), side: SideIndex, quote: Wei }).nullable(),
  })
  .meta({ description: "A wallet's activity in the window, counting positions since closed" });
export type ActiveRow = z.output<typeof ActiveRow>;

export const MarketStat = z
  .object({
    market: Address,
    vol: Wei.nullable().meta({ description: "HYPE volume (mints + redeems), wei; null when unread" }),
    trades: z.int().nonnegative(),
    traders: z.int().nonnegative(),
    last: UnixSeconds.nullable(),
    born: UnixSeconds.nullable().meta({ description: "When it was listed" }),
  })
  .meta({ description: "A market's activity in the window (the board sorts on it)" });
export type MarketStat = z.output<typeof MarketStat>;

const hours = z.int().min(1).max(168);

/** `span`: hours 1–168, 24 when empty, 0 or junk, clamped otherwise. */
const span = () => clampedInt(1, 168, 24);

/** The view comes from the first of m, markets and active that is present, else top wallets. */
export const LeadersQuery = z.object({
  m: Address.optional().meta({ description: "A market address: its largest UP and DOWN holders" }),
  active: span().optional().meta({ description: "Hours (1–168; empty or 0 means 24, out of range clamps): the busiest wallets, ranked by volume" }),
  markets: span().optional().meta({ description: "Hours (1–168; empty or 0 means 24, out of range clamps): volume, trade count and traders for each market, with its listing time" }),
});

export const WalletsResponse = z.object({ wallets: z.array(WalletRow) }).meta({ description: "Top wallets by value (GET /api/leaders)" });
export const ActiveResponse = z.object({ active: z.array(ActiveRow), hours }).meta({ description: "Most active wallets (GET /api/leaders?active=)" });
export const MarketStatsResponse = z.object({ markets: z.array(MarketStat), hours }).meta({ description: "Per-market stats (GET /api/leaders?markets=)" });
export type WalletsResponse = z.output<typeof WalletsResponse>;
export type ActiveResponse = z.output<typeof ActiveResponse>;
export type MarketStatsResponse = z.output<typeof MarketStatsResponse>;

export const LeadersResponse = z
  .union([MarketBoard, WalletsResponse, ActiveResponse, MarketStatsResponse])
  .meta({ description: "By query: a market's holders, top wallets, active wallets, or market stats" });
