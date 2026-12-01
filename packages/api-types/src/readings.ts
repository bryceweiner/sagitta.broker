// /api/readings: every round posted to a market's relayed feed, so anyone can check a relayed price against the ledger.
// On Elysium every market prices from a relayed feed: a stock token's Jupiter price, or a copied round of one of the
// Chainlink feeds on Solana, signed by Sagitta's price signers (the signer set) and posted on chain as a round of the
// market's RelayedFeed, whose post() checks the signatures against the signer set. Each post is a Posted event, which
// the indexer reads. A stock round is Jupiter's price per raw unit at its blockId, observed at that block's time on
// Solana; a copied round keeps the Chainlink round's own answer, time and id. A memecoin's pool round (a Pump.fun or Pons
// coin) is the mean of three marks 5 s apart of its pool's history on its origin chain, observed at its last mark.
import { z } from "zod";
import { Origin } from "./market";
import { Address, MarketKey, nullableNumber, TxHash, UnixMillis, UnixSeconds, clampedInt } from "./primitives";

export const ReadingPath = z
  .enum(["stock", "chainlink", "pool"])
  .meta({
    description:
      "stock: a stock token's Jupiter price per raw unit at its blockId (ref), observed at that block's time on Solana; chainlink: a copied round of a Chainlink feed on Solana, its answer, time and round id (ref) as Chainlink wrote them; pool: a memecoin's pool round, the geometric mean of its pool's price at three marks 5 s apart (T − 10, T − 5, T) on its origin chain, observed at T, its ref the origin slot (Solana) or block (Robinhood Chain) of the last mark",
  });
export type ReadingPath = z.output<typeof ReadingPath>;

export const PostedRound = z
  .object({
    round: z.int().positive().meta({ description: "The round's number on the feed (1, 2, …); the feed's round id is (1 << 64) | round" }),
    answer: z.string().regex(/^[1-9][0-9]*$/).meta({ description: "The answer exactly as signed and stored, at the feed's decimals (a stock's: floor(price × 1e18))" }),
    price: nullableNumber.meta({
      description:
        "The answer for display: a stock's as its share price, USD per token as a wallet shows it (the signed per-raw-unit price divided by the token's ScaledUiAmount multiplier in force now, 1 for a mint without one), so it moves when the issuer updates the multiplier while answer stays as signed; a feed's answer in its quote; a memecoin's price per whole coin in its quote (the signed raw-unit price scaled by the coin's and the quote's decimals)",
    }),
    observed_at: UnixSeconds.meta({ description: "When the round was observed: a stock's blockId block time on Solana, a copied round's own timestamp, a pool round's last mark" }),
    ref: z.string().regex(/^(?:0|[1-9][0-9]*)$/).meta({ description: "The source's own reference: a stock reading's Jupiter blockId (a Solana slot), a copied round's Chainlink round id, or a pool round's last mark's origin slot or block" }),
    flags: z
      .int()
      .min(0)
      .max(255)
      .meta({
        description:
          "The round's flags, as signed: 1 the first stock reading after an issuer's closure (it pays its move and fills nothing new); 2 a step, a move applied unpaid when it is 2,000 ticks or more: on a stock round, a move across a corporate action the price did not absorb; on a copied Chainlink round, a move that is the round's own (the signers saw every Chainlink round since the last copy and none they left out moved the price; a copy that carries skipped rounds' moves is not flagged and pays in full)",
      }),
    poster: Address.meta({ description: "The account that posted it (post()'s caller), the one the signatures name" }),
    signers: z.array(Address).nullable().meta({ description: "The price signers whose signatures the post carried, recovered from the posting transaction; null while not read, or for a post made through another contract" }),
    tx: TxHash.meta({ description: "The post's transaction: replay it, or the ledger before it, to check the round" }),
    log_index: z.int().nonnegative(),
    block: z.int().nonnegative().meta({ description: "The block the round landed in" }),
    posted_at: UnixSeconds.meta({ description: "The block time it landed at: at most 60 s after observed_at (the post window)" }),
  })
  .meta({ description: "One signed round, as posted on chain" });
export type PostedRound = z.output<typeof PostedRound>;

export const ReadingsQuery = z.object({
  market: MarketKey.meta({ description: "A market: its address or its /m/:key slug" }),
  n: clampedInt(1, 500, 100).optional().meta({ description: "How many rounds, newest first, 1–500 (default 100)" }),
  before: z.coerce.number().int().positive().optional().meta({ description: "Only rounds numbered below this one (paging)" }),
});

export const ReadingsResponse = z
  .object({
    at: UnixMillis,
    market: Address,
    feed: Address.meta({ description: "The market's RelayedFeed: its rounds are the readings, and its owner() is the signer set" }),
    path: ReadingPath,
    source: z.string().meta({ description: "What the feed relays: the stock token's mint or the Chainlink feed account on Solana, or a memecoin's pool (a PumpSwap pool account, or a Robinhood Chain v4 PoolId)" }),
    origin: Origin.nullable().default(null).meta({ description: "A memecoin pool feed's origin chain; null for other feeds" }),
    decimals: z.int().min(0).max(18).meta({ description: "The answers' decimals (18 for a stock)" }),
    readings: z.array(PostedRound).meta({ description: "Newest first" }),
  })
  .meta({ description: "The relayed rounds of a market's feed, each with its poster, its signers and the transaction that posted it" });
export type ReadingsResponse = z.output<typeof ReadingsResponse>;
