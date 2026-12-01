// GET /api/portfolio: one wallet's whole book in one call, for /me and /p/:wallet. New here (owner, 2026-11-09: "a
// portfolio is a list of tokens in a wallet… we already have the prices, so building the portfolio is one call"). The
// indexer already folds every side-token Transfer into its positions, so the box answers from them, each valued at the
// board's NAV the way the wallets board values them, with the wallet's pending tickets and referrer as indexed. Its
// HYPE and the HYPE each market owes it are read live in one batch on the box's own node: the indexer folds owed HYPE per
// market only in total. The site reads no chain for a portfolio.
import { z } from "zod";
import { CategoryIn } from "./legacy";
import { Address, nullableNumber, Side, TxHash, UnixSeconds, Wei } from "./primitives";

export const PortfolioQuery = z.object({
  wallet: Address.meta({ description: "The wallet whose book to show" }),
});

export const PortfolioPosition = z
  .object({
    market: Address,
    ticker: z.string(),
    category: CategoryIn,
    side: Side,
    symbol: z.string().meta({ description: "The side's symbol (its current epoch's token)" }),
    epoch: z.int().nonnegative().meta({ description: "The epoch of the tokens held; below the side's current epoch, they convert first" }),
    current: z.boolean().meta({ description: "The side's current epoch" }),
    token: Address.meta({ description: "That epoch's token" }),
    shares: Wei.meta({ description: "Tokens held, base units" }),
    converted: Wei.meta({ description: "What they are in current-epoch shares (the same as shares in the current epoch)" }),
    value_hype: z.number().nonnegative().meta({ description: "converted × the board's NAV, before the 4% fee (the wallets board's value)" }),
    worth_hype: z.number().nonnegative().meta({ description: "What a cash-out pays at that NAV, after the 4% fee" }),
    cost_hype: z.number().nonnegative().meta({ description: "The cost basis still held, as the indexer folds it" }),
  })
  .meta({ description: "One side-token holding of one epoch" });
export type PortfolioPosition = z.output<typeof PortfolioPosition>;

export const PortfolioTicket = z
  .object({
    id: Wei.meta({ description: "Ticket id in its market" }),
    market: Address,
    ticker: z.string(),
    kind: z.enum(["mint", "redeem"]),
    side: Side,
    epoch: z.int().nonnegative().meta({ description: "redeem: the epoch of the shares in custody" }),
    amount: Wei.meta({ description: "mint: gross HYPE in escrow, wei · redeem: shares in custody, base units" }),
    recipient: Address,
    refund_to: Address,
    committed_at: UnixSeconds,
    matured: z.boolean().meta({ description: "A reading after the commit is applied (as indexed): anyone can execute it now" }),
    sig: TxHash.meta({ description: "The commit transaction" }),
    forfeit_hype_if_lost: nullableNumber.meta({
      description:
        "v4 markets: what the ticket gives to burn if no proof of its reading lands within 2 minutes while a later one does: its proof fee plus 2% of its principal, rounded up. null on other markets, for a ticket that settles in full whatever its reading, and when it can't be worked out",
    }),
  })
  .meta({ description: "A pending ticket the wallet committed or will receive" });
export type PortfolioTicket = z.output<typeof PortfolioTicket>;

export const PortfolioOwed = z
  .object({ market: Address, ticker: z.string(), wei: Wei, hype: z.number().positive() })
  .meta({ description: "HYPE one market owes the wallet: claim(to) on that market pays it" });
export type PortfolioOwed = z.output<typeof PortfolioOwed>;

export const PortfolioResponse = z
  .object({
    wallet: Address,
    at: UnixSeconds.meta({ description: "The newest block time the indexer has folded in: positions and tickets are as of then" }),
    block: z.int().nonnegative().nullable().meta({ description: "The newest block the indexer has folded in" }),
    hype: nullableNumber.meta({ description: "The wallet's HYPE, read live; null when the box could not read the chain" }),
    owed: z
      .array(PortfolioOwed)
      .nullable()
      .meta({ description: "Each market's owed(wallet), read live in one batch (the indexer folds owed HYPE only in total); null when the box could not read the chain" }),
    referrer: Address.nullable().meta({ description: "The referrer the wallet first bound, as indexed" }),
    positions: z.array(PortfolioPosition).meta({ description: "Every open holding, every market and side, older epochs included" }),
    pending: z.array(PortfolioTicket),
    totals: z
      .object({
        positions_hype: z.number().nonnegative().meta({ description: "The positions' worth_hype" }),
        pending_hype: z.number().nonnegative().meta({ description: "Pending mints' escrow plus pending redeems at the current NAV" }),
        owed_hype: z.number().nonnegative(),
        equity_hype: z.number().nonnegative().meta({ description: "hype + positions_hype + pending_hype + owed_hype" }),
        equity_usd: nullableNumber.meta({ description: "equity_hype in USD at the HYPE/USD price /api/price serves; null without one" }),
      })
      .meta({ description: "In HYPE, and the equity in USD" }),
  })
  .meta({ description: "One wallet's book (GET /api/portfolio)" });
export type PortfolioResponse = z.output<typeof PortfolioResponse>;
