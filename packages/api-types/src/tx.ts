// Unsigned transactions. Sagitta returns the four fields
// a wallet needs, and the caller signs and sends them itself. The server signs nothing.
import { z } from "zod";
import { Address, ChainId, Hex, Wei } from "./primitives";

export const TxRequest = z
  .object({
    to: Address.meta({ description: "Contract to call" }),
    data: Hex.meta({ description: "Calldata" }),
    value: Wei.meta({ description: "Wei to send with the call, as a decimal string" }),
    chainId: ChainId,
  })
  .meta({ description: "A transaction for the payer to sign and send through any Elysium RPC endpoint" });
export type TxRequest = z.output<typeof TxRequest>;

/** `{ tx, summary }`: one transaction. */
export const singleTx = <S extends z.ZodType>(summary: S) => z.object({ tx: TxRequest, summary });

/** `{ txs, steps, summary }`: transactions to sign and send in order, one step label per transaction. */
export const multiTx = <S extends z.ZodType>(summary: S) =>
  z
    .object({
      txs: z.array(TxRequest).min(1).meta({ description: "Submit them one after another, each after the previous one confirms" }),
      steps: z.array(z.string()).min(1).meta({ description: "One label per transaction" }),
      note: z.string().optional(),
      summary,
    })
    .refine((v) => v.txs.length === v.steps.length, { message: "one step label per transaction", path: ["steps"] });
