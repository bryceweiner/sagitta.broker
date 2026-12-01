// The make-whole refunds, checked on the Mac before the Ledger signs them (safe.ts make-whole). New code.
//
// The box decides which forfeits the house owes (services/box/src/keeper/makewhole.ts) and writes them to a forfeits
// file: each one's market, ticket and Forfeited transaction, with the refund address and amount it read. Nothing in
// that file is trusted here. For each forfeit this reads the chain itself, from the Mac's own RPC:
// - the market is one the Registry knows (isMarket) and a v4 market (config().kind);
// - the transaction succeeded and carries that market's Forfeited for that ticket: its ethToBurn is the refund, whole;
// - the same transaction's Refunded for that ticket names the address the ticket was refunded to: the refund goes there;
// - both equal what the box wrote (a mismatch stops everything: the box's file is wrong or was changed);
// - no forfeit appears twice, in the file or in the Mac's own ledger of refunds already paid.
// The refunds become one MultiSendCallOnly of plain ETH transfers from the treasury Safe, printed in words with the
// box's reason for each, for the owner to read before signing.

import { marketAbi, registryAbi } from "@sagitta/sdk";
import { decodeEventLog, formatEther, getAddress, type Address, type Hex } from "viem";

/** What the box writes (lostReport): the forfeits it judged the house owes. */
export interface ForfeitsFile {
  readonly kind: "sagitta-make-whole";
  readonly version: 1;
  readonly chainId: number;
  readonly treasury: Address;
  readonly forfeits: readonly { readonly market: Address; readonly ticket: number; readonly tx: Hex; readonly refundTo: Address; readonly ethToBurn: string; readonly reason: string }[];
}

/** The chain reads the check needs (the Mac's RPC in safe.ts, a fake in the tests). */
export interface MakeWholeReads {
  /** The receipt of a transaction, or null when the node has none. */
  receipt(tx: Hex): Promise<{ readonly status: "success" | "reverted"; readonly logs: readonly { readonly address: Address; readonly topics: readonly Hex[]; readonly data: Hex }[] } | null>;
  /** Registry.isMarket(market). */
  isMarket(market: Address): Promise<boolean>;
  /** The market's config().kind (2: V4). */
  kind(market: Address): Promise<number>;
}

export interface CheckedRefunds {
  readonly transfers: { readonly to: Address; readonly value: bigint }[];
  readonly total: bigint;
  /** "<market>:<ticket>", lowercase: what the paid ledger records once the Safe transaction lands. */
  readonly keys: string[];
  readonly lines: string[];
}

/** A V4 market's MarketKind. */
const KIND_V4 = 2;

const key = (market: string, ticket: number) => `${market.toLowerCase()}:${ticket}`;

/** The refunds a forfeits file asks for, each checked against the chain; throws with the reason on the first problem. */
export async function checkRefunds(raw: unknown, o: { readonly chainId: number; readonly treasury: Address; readonly paid: ReadonlySet<string>; readonly reads: MakeWholeReads }): Promise<CheckedRefunds> {
  const doc = raw as ForfeitsFile;
  if (!doc || doc.kind !== "sagitta-make-whole" || doc.version !== 1 || !Array.isArray(doc.forfeits)) throw new Error("not a make-whole forfeits file (boxcli lost-report writes one)");
  if (doc.chainId !== o.chainId) throw new Error(`the file is for chain ${doc.chainId}, not ${o.chainId}`);
  if (getAddress(doc.treasury) !== getAddress(o.treasury)) throw new Error(`the file pays from ${doc.treasury}, but this signs only from the Safe ${o.treasury}`);
  if (doc.forfeits.length === 0) throw new Error("the file lists no forfeit");
  const seen = new Set<string>();
  const transfers: { to: Address; value: bigint }[] = [];
  const lines: string[] = [];
  for (const f of doc.forfeits) {
    const market = getAddress(f.market);
    const ticket = Number(f.ticket);
    if (!Number.isSafeInteger(ticket) || ticket < 0) throw new Error(`a forfeit names ticket ${String(f.ticket)}`);
    if (!/^0x[0-9a-fA-F]{64}$/.test(f.tx)) throw new Error(`ticket ${ticket} on ${market}: ${f.tx} is not a transaction hash`);
    const k = key(market, ticket);
    if (seen.has(k)) throw new Error(`ticket ${ticket} on ${market} is listed twice`);
    if (o.paid.has(k)) throw new Error(`ticket ${ticket} on ${market} was already made whole (the paid ledger has it)`);
    seen.add(k);
    if (!(await o.reads.isMarket(market))) throw new Error(`${market} is not a market the Registry knows`);
    if ((await o.reads.kind(market)) !== KIND_V4) throw new Error(`${market} is not a v4 market: only v4 tickets forfeit`);
    const r = await o.reads.receipt(f.tx);
    if (!r || r.status !== "success") throw new Error(`ticket ${ticket} on ${market}: the transaction ${f.tx} ${r ? "reverted" : "was not found"}`);
    let ethToBurn: bigint | null = null;
    let refundedTo: Address | null = null;
    for (const l of r.logs) {
      if (getAddress(l.address) !== market) continue;
      try {
        const ev = decodeEventLog({ abi: marketAbi, topics: l.topics as [Hex, ...Hex[]], data: l.data }) as unknown as { eventName: string; args: { id: bigint; ethToBurn?: bigint; to?: Address } };
        if (ev.args.id !== BigInt(ticket)) continue;
        if (ev.eventName === "Forfeited") ethToBurn = ev.args.ethToBurn!;
        else if (ev.eventName === "Refunded") refundedTo = getAddress(ev.args.to!);
      } catch {
        // another event of the market's
      }
    }
    if (ethToBurn === null) throw new Error(`ticket ${ticket} on ${market}: the transaction ${f.tx} has no Forfeited for it`);
    if (refundedTo === null) throw new Error(`ticket ${ticket} on ${market}: the transaction ${f.tx} has no Refunded for it`);
    if (ethToBurn === 0n) throw new Error(`ticket ${ticket} on ${market}: its forfeit is 0`);
    if (BigInt(f.ethToBurn) !== ethToBurn) throw new Error(`ticket ${ticket} on ${market}: the file says ${f.ethToBurn} wei, the chain's Forfeited says ${ethToBurn}`);
    if (getAddress(f.refundTo) !== refundedTo) throw new Error(`ticket ${ticket} on ${market}: the file pays ${f.refundTo}, but the ticket was refunded to ${refundedTo}`);
    transfers.push({ to: refundedTo, value: ethToBurn });
    lines.push(`${formatEther(ethToBurn)} ETH to ${refundedTo}: ticket ${ticket} on ${market} (forfeit ${f.tx}). The box's reason: ${String(f.reason).slice(0, 300)}`);
  }
  const total = transfers.reduce((t, x) => t + x.value, 0n);
  return { transfers, total, keys: [...seen], lines };
}

/** Registry.isMarket and Market.config().kind, for MakeWholeReads (safe.ts). */
export const MAKE_WHOLE_ABIS = { registryAbi, marketAbi } as const;
