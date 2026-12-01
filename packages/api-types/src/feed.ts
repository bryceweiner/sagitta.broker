// One indexer row per event log. EVM transactions can carry many events (a keeper's execute fills many tickets), so each
// event adds `log_index` and `block`; `sig` is the transaction hash. `quote` is HYPE in wei.
// Kinds: `settle` is dropped with the curves; `commit`, `refund`, `donate` and
// `reanchor` are new (core design §7.2), and so are `roll` (EpochRolled: a side's epoch closed and a fresh token took
// over) and `convert` (Converted: a holder moved closed-epoch tokens into the current epoch), which carry `epoch`. A
// v4 refund carries its `forfeit` when the ticket's own price went unproven, with Sagitta's make-whole refund once paid.
import { z } from "zod";
import { Address, clampedInt, SideIndex, TxHash, UnixMillis, UnixSeconds, Wei } from "./primitives";

export const FEED_KINDS = ["buy", "sell", "claim", "rebalance", "listed", "burn", "commit", "refund", "donate", "reanchor", "roll", "convert"] as const;

export const FeedKind = z.enum(FEED_KINDS).meta({
  description:
    "buy / sell: a mint or redeem ticket filled · commit: a ticket queued · refund: a ticket refunded · claim: owed HYPE paid out · rebalance: a reading moved HYPE between the pots · listed: a new market · burn: $Sagitta bought and burned · donate: a tip into the pots · reanchor: the price anchor reset without a move · roll: a side's epoch closed and a fresh token took over (old tokens convert at their epoch's rate) · convert: a holder moved closed-epoch tokens into the current epoch",
});
export type FeedKind = z.output<typeof FeedKind>;

/** A lost ticket's forfeit (Market.Forfeited), and Sagitta's refund of it under the make-whole policy. */
export const Forfeit = z
  .object({
    hype: Wei.meta({ description: "What went to the burn, in wei: the proof fee plus 2% of the principal, rounded up (a redeem's 2% is shares, sold at the NAV of the moment)" }),
    proof_fee: Wei.meta({ description: "The proof fee within `hype`, in wei" }),
    shares: z.number().nonnegative().nullable().meta({ description: "A redeem's shares given up (UI units); null for a mint" }),
    made_whole: z
      .object({
        hype: Wei.meta({ description: "What Sagitta's treasury paid back, in wei" }),
        at: UnixSeconds,
        sig: TxHash.nullable().meta({ description: "The payment's transaction, when known" }),
      })
      .nullable()
      .optional()
      .meta({ description: "Sagitta's refund of this forfeit under its make-whole policy (its own provers missed the price); null while none was paid" }),
  })
  .meta({ description: "A lost ticket's forfeit: the rest of the ticket came back" });
export type Forfeit = z.output<typeof Forfeit>;

export const FeedEvent = z
  .object({
    sig: TxHash.meta({ description: "Transaction hash" }),
    log_index: z.int().nonnegative(),
    block: z.int().nonnegative().meta({ description: "L2 block number" }),
    ts: UnixSeconds,
    kind: FeedKind,
    market: Address,
    ticker: z.string(),
    actor: Address.meta({ description: "Who it was for: the ticket's recipient, the claimer, the lister or the caller" }),
    side: SideIndex.optional(),
    tokens: z.number().nonnegative().optional().meta({ description: "Shares (UI units), or $Sagitta burned" }),
    quote: Wei.optional().meta({ description: "HYPE moved to or from the actor, in wei: gross for mints, net for redeems" }),
    paid: z
      .object({ from: SideIndex, to: SideIndex, amount: Wei })
      .optional()
      .meta({ description: "A pot-to-pot move in this event, in wei" }),
    ticket: Wei.optional().meta({ description: "Ticket id (commit, refund, buy, sell)" }),
    reason: z.string().optional().meta({ description: "refund: why, in words" }),
    epoch: z.int().nonnegative().optional().meta({ description: "roll: the epoch the side rolled to · convert: the epoch the tokens came from" }),
    forfeit: Forfeit.optional().meta({ description: "refund on a v4 market: what the ticket gave up because no proof of its own price landed within 2 minutes" }),
  })
  .meta({ description: "One trade-feed event" });
export type FeedEvent = z.output<typeof FeedEvent>;

export const FeedQuery = z.object({
  m: Address.optional().meta({ description: "A market: its latest events" }),
  w: Address.optional().meta({ description: "A wallet: its moves across every market" }),
  n: clampedInt(1, 200, 40).optional().meta({ description: "With w: how many events, 1–200 (default 40; empty or 0 means 40, out of range clamps)" }),
});

export const FeedResponse = z
  .object({ events: z.array(FeedEvent).meta({ description: "Newest first" }), at: UnixMillis })
  .meta({ description: "Recent events for all markets, a single market, or a single wallet" });
export type FeedResponse = z.output<typeof FeedResponse>;
