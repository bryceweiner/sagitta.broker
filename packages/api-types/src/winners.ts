// Renames: *_sol -> *_hype. Dropped: `rate` and the per-win `unit`/`cost`/`out`/`gain` raw fields (Sagitta settles in
// native HYPE, so there is no r-fstacc rate to convert by).
import { z } from "zod";
import { CategoryIn } from "./legacy";
import { Address, nullableNumber, SideIndex, TxHash, UnixSeconds } from "./primitives";

export const Win = z
  .object({
    sig: TxHash,
    log_index: z.int().nonnegative().meta({ description: "One keeper transaction can fill many redeems: sig and log_index name one win" }),
    ts: UnixSeconds,
    wallet: Address,
    kind: z.enum(["exit"]).meta({ description: "exit: an UP/DOWN redeem" }),
    market: Address,
    ticker: z.string(),
    side: SideIndex.optional(),
    cost_hype: z.number().nonnegative().meta({ description: "The average cost basis of the shares sold" }),
    out_hype: z.number().nonnegative(),
    gain_hype: z.number().meta({ description: "out − cost; negative in `losses`" }),
    ret: z.number().meta({ description: "gain / cost" }),
    hold_s: z.number().nonnegative().meta({ description: "Seconds held, cost-weighted" }),
    per_hour_hype: nullableNumber,
    category: CategoryIn.optional(),
  })
  .meta({ description: "One realized win: an exit that paid more than it cost" });
export type Win = z.output<typeof Win>;

export const RaceLeader = z
  .object({
    wallet: Address,
    net_hype: z.number(),
    won_hype: z.number().nonnegative(),
    lost_hype: z.number().nonnegative(),
    ref_hype: z.number().nonnegative().meta({ description: "Referral fees earned: they count toward net, not as trades" }),
    trades: z.int().nonnegative(),
    best_hype: z.number(),
    best_sig: z.union([TxHash, z.literal("")]).meta({ description: "The best trade's transaction, or empty" }),
    first: UnixSeconds,
    last: UnixSeconds,
  })
  .meta({ description: "One wallet's net realized P&L over a window" });
export type RaceLeader = z.output<typeof RaceLeader>;

export const RaceRound = z
  .object({
    start: UnixSeconds,
    end: UnixSeconds,
    prizes_hype: z.array(z.number().nonnegative()),
    prize_hype: z.number().nonnegative(),
    final: z.boolean(),
    leaders: z.array(RaceLeader),
  })
  .meta({ description: "One 24 h prize race" });
export type RaceRound = z.output<typeof RaceRound>;

export const Race = z
  .object({
    rule: z.string(),
    live: RaceRound.nullable(),
    last: RaceRound.nullable(),
    rolling: z.array(RaceLeader).nullable().meta({ description: "The trailing 24 h when no round is live" }),
  })
  .meta({ description: "The daily race on net P&L over 24 h" });
export type Race = z.output<typeof Race>;

export const RefRow = z
  .object({
    wallet: Address,
    earned_hype: z.number().nonnegative(),
    referred_hype: z.number().nonnegative(),
    deposits: z.int().nonnegative(),
    referred_wallets: z.int().nonnegative(),
    last: UnixSeconds,
  })
  .meta({ description: "One referrer's earnings over a window" });
export type RefRow = z.output<typeof RefRow>;

const windows = <T extends z.ZodType>(row: T) =>
  z.object({ "24h": z.array(row), "7d": z.array(row), "30d": z.array(row), all: z.array(row) });

export const WinnersResponse = z
  .object({
    at: UnixSeconds.meta({ description: "Newest block time the indexer has folded in" }),
    count: z.int().nonnegative().meta({ description: "Count of closed gains since launch" }),
    wallets: z.int().nonnegative().meta({ description: "Wallets with a realized win, all time" }),
    total_hype: z.number().meta({ description: "Total of closed gains since launch" }),
    exits: z.int().nonnegative(),
    race: Race,
    boards: windows(RaceLeader).meta({ description: "Top 50 wallets by closed P&L, for 24h, 7d, 30d and since launch" }),
    refs: windows(RefRow).extend({ at: UnixSeconds }).meta({ description: "Referrers ranked by what they earned, for the same periods" }),
    wins: z.array(Win).meta({ description: "The newest realized wins (at most 1,000), newest first" }),
  })
  .meta({ description: "The winner feed: the newest realized wins and all-time counts, plus the race and the boards" });
export type WinnersResponse = z.output<typeof WinnersResponse>;
