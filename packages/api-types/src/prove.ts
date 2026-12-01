// The price-proof endpoints for v4 markets (C3). GET /api/proofs-due lists the target seconds that wait on a proof and
// the house token's burn grid; POST /api/prove builds the post of one target's proof, for the caller to sign. They carry
// what the arena's keeper view (proofs_due, burn_grid) and its `prove` kind did. The rest of the arena
// is dropped with the agent CLIs (owner, 2026-11-09).
// Request bodies read amounts the way the arena did: `tau` as a number or a decimal string.
import { z } from "zod";
import { Address, Bytes32, UnixMillis, UnixSeconds } from "./primitives";
import { singleTx } from "./tx";

// ───────────────────────────── GET /api/proofs-due ─────────────────────────────

export const ProofDue = z
  .object({
    oracle: Address.meta({ description: "The pool's V4PoolOracle: post the proof here" }),
    pool_id: Bytes32.nullable(),
    tau: UnixSeconds.meta({ description: "The target second" }),
    fetch_by: UnixSeconds.meta({ description: "tau + 10 s: fetch the proof before this (shallow nodes stop serving it)" }),
    post_by: UnixSeconds.meta({ description: "tau + 120 s: posts revert from this second on" }),
    markets: z
      .array(
        z.object({
          market: Address,
          ticker: z.string(),
          kind: z.enum(["ticket", "retire", "relatch"]).meta({ description: "What waits on it: tickets, or the retire barrier (latched or re-latched)" }),
          tickets: z.int().nonnegative(),
          exposure_hype: z.number().nonnegative().meta({ description: "The tickets' value at commit" }),
          earns_hype: z.number().nonnegative().meta({ description: "What posting it earns: the tickets' proof fees (the retire barrier's reading also pays one fee from the market's burn share)" }),
          freeze_due: z.boolean().meta({ description: "freezeDue(): post every target committed by the due moment" }),
        }),
      )
      .min(1),
    posted: z.boolean().meta({ description: "Its reading is stored (as indexed)" }),
  })
  .meta({ description: "One v4 target second on one pool: every market waiting on it, grouped" });
export type ProofDue = z.output<typeof ProofDue>;

export const BurnGrid = z
  .object({
    oracle: Address.meta({ description: "The house token's pool oracle" }),
    next_window: UnixSeconds.meta({ description: "The next burn window's opening (nextBurnWindow())" }),
    grid: z
      .array(z.object({ tau: UnixSeconds, posted: z.boolean() }))
      .length(4)
      .meta({ description: "The four grid seconds that window's burn needs (j·600 - 1 for j = k, k - 1, k - 2, k - 3), freshest first, each with whether it is proven" }),
    ready: z.boolean().meta({ description: "All four are proven" }),
  })
  .meta({ description: "The readings the next burn needs; post each within 120 s of its second. Each one a burn uses pays its poster the BurnVault's grid fee, once" });
export type BurnGrid = z.output<typeof BurnGrid>;

export const ProofsDueResponse = z
  .object({
    at: UnixMillis.meta({ description: "When the list was made" }),
    proofs_due: z.array(ProofDue).meta({ description: "v4 target seconds whose proof window is open (or that are not proven yet), oldest first, grouped by pool and second" }),
    burn_grid: BurnGrid.nullable().meta({ description: "The house token's burn readings; null while it has no burn" }),
  })
  .meta({ description: "The price proofs due (GET /api/proofs-due). Anyone may post any of them" });
export type ProofsDueResponse = z.output<typeof ProofsDueResponse>;

// ───────────────────────────── POST /api/prove ─────────────────────────────

/** A body amount read with Number(), so a decimal string ("1800000001") parses as well as a number. */
const DECIMAL = /^\s*(?:\d+\.?\d*|\.\d+)\s*$/;
const decimal = <S extends z.ZodType<number>>(schema: S) => z.preprocess((v: number | string) => (typeof v === "string" && DECIMAL.test(v) ? Number(v) : v), schema);

export const ProveRequest = z
  .object({
    payer: Address.meta({ description: "The wallet whose key will sign the transaction, and which pays for it", examples: ["0xa11ce00000000000000000000000000000000001"] }),
    market: z.string().min(1).meta({ description: "Market address, ticker, side symbol or the coin's address", examples: ["FROGE"] }),
    tau: decimal(z.int().positive())
      .optional()
      .meta({ description: "The second to prove (default: the market's next target). Its proof window must still be open: tau + 120 s" }),
    beneficiary: Address.optional().meta({ description: "Earns the proof fees of the tickets the reading matures (default: payer)" }),
  })
  .meta({ description: "POST /api/prove: the post of one v4 market's price proof" });
export type ProveRequest = z.input<typeof ProveRequest>;

export const ProveSummary = z
  .object({
    ticker: z.string(),
    market: Address,
    oracle: Address,
    tau: UnixSeconds,
    post_by: UnixSeconds.meta({ description: "Send before this second, or the post reverts TooLate" }),
    tickets: z.int().nonnegative().meta({ description: "Tickets of this market waiting on the second" }),
    earns_hype: z.number().nonnegative().meta({ description: "Their proof fees, credited to the beneficiary when the reading applies" }),
    beneficiary: Address,
    root_stored: z.boolean().meta({ description: "The second's root is already stored, so the transaction posts the reading alone" }),
  })
  .meta({ description: "What the post does, for the caller to check before signing" });

export const ProveResponse = singleTx(ProveSummary).meta({ description: "One post transaction, unsigned" });
export type ProveResponse = z.output<typeof ProveResponse>;
