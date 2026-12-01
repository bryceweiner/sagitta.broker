// A generic handler registry for Sagitta's own contract events, written into `trade_event`, the feed table the plan's
// P2.2 lists. A contract is registered with its viem ABI and a handler per event name, and handlers turn decoded events
// into trade events (and may write their own tables through ctx.db). Factory children (a market and its side tokens)
// are templates a handler spawns with ctx.spawn. `plugin.ts` registers the core contracts with the SDK's ABIs.
//
// The feed kinds: a pot redeem is a "sell" here, a redeem ticket's fill, and there is no "settle" (Sagitta has no
// curves). The rest are the v2 core's own events (docs/design/core.md §8.1): every commit, fill, refund and reading, the lifecycle and the
// epochs. /api/feed shows the ones api-types' FEED_KINDS lists and keeps the rest in the table.

import { decodeEventLog, toEventSelector, type Abi, type AbiEvent } from "viem";
import type { Database } from "../db";
import { jsonText } from "../db";
import type { ChildSource, ChunkContext, IndexedLog, IndexerPlugin, LogSource } from "../engine";
import type { Address, Hex } from "../rpc";

export const TRADE_EVENT_KINDS = [
  "listed",
  "seed",
  "commit",
  "buy",
  "sell",
  "refund",
  "quarantine",
  "reclaim",
  "claim",
  "rebalance",
  "reanchor",
  "skip",
  "donate",
  "retire",
  "relatch",
  "freeze",
  "roll",
  "convert",
  "collect",
  "burn",
  "prove",
  "forfeit",
] as const;
export type TradeEventKind = (typeof TRADE_EVENT_KINDS)[number];

/** Which event feeds which kind (plugin.ts wires them; a test checks every kind has a source). */
export const EVENT_KINDS: Readonly<Record<string, TradeEventKind | readonly TradeEventKind[]>> = {
  "Registry.MarketRegistered": "listed",
  "Market.Seeded": "seed",
  "Market.Committed": "commit",
  "Market.Executed": ["buy", "sell"],
  "Market.Refunded": "refund",
  "Market.Quarantined": "quarantine",
  "Market.Reclaimed": "reclaim",
  "Market.Claimed": "claim",
  // paid > 0 moves ETH between the pots; paid = 0 (a dead side, or a Feed step of 1.2214x or more) only moves the base
  "Market.Rebalanced": ["rebalance", "reanchor"],
  "Market.ReadingSkipped": "skip",
  "Market.Donated": "donate",
  "Market.Retired": "retire",
  "Market.Relatched": "relatch",
  "Market.Frozen": "freeze",
  "Market.EpochRolled": "roll",
  "Market.Converted": "convert",
  "Market.FeesCollected": "collect",
  "BurnVault.BoughtAndBurned": "burn",
  // V4 (C3): a reading's poster paid the proof fees of the tickets it matured; a ticket whose own target was Lost
  "Market.ProofFeesPaid": "prove",
  "Market.Forfeited": "forfeit",
};

export type TradeEvent = {
  readonly kind: TradeEventKind;
  readonly market: Address;
  readonly actor?: Address | null;
  /** 0 = UP, 1 = DOWN. */
  readonly side?: 0 | 1 | null;
  /** Side-token amount (raw). */
  readonly tokens?: bigint | null;
  /** ETH moved (wei). */
  readonly eth?: bigint | null;
  /** Ticket id, for commit/execute/refund. */
  readonly ticket?: bigint | null;
  /** Anything else worth keeping (bigints become decimal strings). */
  readonly data?: Record<string, unknown> | null;
};

export type DecodedEvent = {
  readonly eventName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly log: IndexedLog;
};

export type EventHandler = (ev: DecodedEvent, ctx: ChunkContext) => TradeEvent | readonly TradeEvent[] | null | undefined | void;

export type ContractDef = {
  readonly abi: Abi;
  /** By event name. Events without a handler are not fetched at all. */
  readonly handlers: Readonly<Record<string, EventHandler>>;
};

export type ContractSpec = ContractDef & {
  /** Unique; the source id is `sagitta:<id>`. */
  readonly id: string;
  readonly addresses: readonly Address[];
  readonly startBlock: number;
};

const MIGRATIONS = [
  `
  CREATE TABLE trade_event (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    ts INTEGER NOT NULL,
    source TEXT NOT NULL,
    contract TEXT NOT NULL,
    event TEXT NOT NULL,
    kind TEXT NOT NULL,
    market TEXT NOT NULL,
    actor TEXT,
    side INTEGER,
    tokens TEXT,
    eth TEXT,
    ticket TEXT,
    data TEXT,
    PRIMARY KEY (block_number, log_index, seq)
  ) WITHOUT ROWID;
  CREATE INDEX trade_event_by_market ON trade_event (market, block_number, log_index);
  CREATE INDEX trade_event_by_actor ON trade_event (actor, block_number, log_index);
  CREATE INDEX trade_event_by_kind ON trade_event (kind, ts);
  `,
] as const;

type Compiled = { readonly topic0: Hex[]; readonly byTopic: ReadonlyMap<Hex, { event: AbiEvent; handler: EventHandler }> };

function compile(def: ContractDef, where: string): Compiled {
  const byTopic = new Map<Hex, { event: AbiEvent; handler: EventHandler }>();
  for (const [name, handler] of Object.entries(def.handlers)) {
    const event = def.abi.find((x): x is AbiEvent => x.type === "event" && x.name === name);
    if (!event) throw new Error(`${where}: no event ${name} in the ABI`);
    if (event.anonymous) throw new Error(`${where}: anonymous event ${name} has no selector to filter on`);
    byTopic.set(toEventSelector(event).toLowerCase() as Hex, { event, handler });
  }
  if (byTopic.size === 0) throw new Error(`${where}: no handlers`);
  return { topic0: [...byTopic.keys()], byTopic };
}

export class ContractEventsPlugin implements IndexerPlugin {
  readonly name = "sagitta-events";
  readonly migrations = MIGRATIONS;
  readonly templates: Readonly<Record<string, (child: ChildSource) => LogSource>>;
  private readonly specs = new Map<string, LogSource>();

  /** `templates`: contracts a handler can spawn (e.g. "market"), by name. */
  constructor(o: { templates?: Readonly<Record<string, ContractDef>> } = {}) {
    const t: Record<string, (child: ChildSource) => LogSource> = {};
    for (const [name, def] of Object.entries(o.templates ?? {})) {
      const c = compile(def, `template ${name}`);
      t[name] = (child) => this.source(child.id, [child.address], child.startBlock, c);
    }
    this.templates = t;
  }

  /** A contract at fixed addresses (the factory, the fee router, the burn vault). */
  register(spec: ContractSpec): void {
    const id = `sagitta:${spec.id}`;
    if (this.specs.has(id)) throw new Error(`contract ${spec.id} registered twice`);
    this.specs.set(id, this.source(id, spec.addresses, spec.startBlock, compile(spec, `contract ${spec.id}`)));
  }

  sources(): readonly LogSource[] {
    return [...this.specs.values()];
  }

  rollback(db: Database, forkPoint: number): void {
    db.query("DELETE FROM trade_event WHERE block_number > ?").run(forkPoint);
  }

  private source(id: string, addresses: readonly Address[], startBlock: number, c: Compiled): LogSource {
    return {
      id,
      addresses: addresses.map((a) => a.toLowerCase() as Address),
      topic0: c.topic0,
      startBlock,
      handle: (logs, ctx) => {
        const put = ctx.db.query(
          `INSERT INTO trade_event (block_number, log_index, seq, tx_hash, block_hash, ts, source, contract, event, kind, market, actor, side,
             tokens, eth, ticket, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        );
        for (const log of logs) {
          const hit = c.byTopic.get(log.topics[0]!);
          if (!hit) continue;
          const decoded = decodeEventLog({ abi: [hit.event], data: log.data, topics: log.topics as [Hex, ...Hex[]] });
          const out = hit.handler({ eventName: decoded.eventName as string, args: (decoded.args ?? {}) as Record<string, unknown>, log }, ctx);
          const rows = out === null || out === undefined ? [] : Array.isArray(out) ? (out as readonly TradeEvent[]) : [out as TradeEvent];
          rows.forEach((e, seq) => {
            if (!(TRADE_EVENT_KINDS as readonly string[]).includes(e.kind)) throw new Error(`${id}: unknown trade event kind ${e.kind}`);
            put.run(
              log.blockNumber,
              log.logIndex,
              seq,
              log.transactionHash,
              log.blockHash,
              log.timestamp,
              id,
              log.address,
              decoded.eventName as string,
              e.kind,
              e.market.toLowerCase(),
              e.actor?.toLowerCase() ?? null,
              e.side ?? null,
              e.tokens?.toString() ?? null,
              e.eth?.toString() ?? null,
              e.ticket?.toString() ?? null,
              e.data ? jsonText(e.data) : null,
            );
          });
        }
      },
    };
  }
}

// ---------- reads (for /api/feed) ----------

export type TradeEventRow = {
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly seq: number;
  readonly txHash: Hex;
  readonly ts: number;
  readonly event: string;
  readonly kind: TradeEventKind;
  readonly market: Address;
  readonly actor: Address | null;
  readonly side: 0 | 1 | null;
  readonly tokens: bigint | null;
  readonly eth: bigint | null;
  readonly ticket: bigint | null;
  readonly data: Record<string, unknown> | null;
};

type Row = {
  block_number: number;
  log_index: number;
  seq: number;
  tx_hash: string;
  ts: number;
  event: string;
  kind: TradeEventKind;
  market: string;
  actor: string | null;
  side: number | null;
  tokens: string | null;
  eth: string | null;
  ticket: string | null;
  data: string | null;
};

/** Newest first, filtered by market, actor and kinds. */
export function tradeEvents(db: Database, o: { market?: Address; actor?: Address; kinds?: readonly TradeEventKind[]; limit?: number } = {}): TradeEventRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (o.market) {
    where.push("market = ?");
    args.push(o.market.toLowerCase());
  }
  if (o.actor) {
    where.push("actor = ?");
    args.push(o.actor.toLowerCase());
  }
  if (o.kinds?.length) {
    where.push(`kind IN (${o.kinds.map(() => "?").join(", ")})`);
    args.push(...o.kinds);
  }
  args.push(Math.min(Math.max(o.limit ?? 60, 1), 500));
  return db
    .query<Row, (string | number)[]>(
      `SELECT * FROM trade_event ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY block_number DESC, log_index DESC, seq DESC LIMIT ?`,
    )
    .all(...args)
    .map((r) => ({
      blockNumber: r.block_number,
      logIndex: r.log_index,
      seq: r.seq,
      txHash: r.tx_hash as Hex,
      ts: r.ts,
      event: r.event,
      kind: r.kind,
      market: r.market as Address,
      actor: r.actor as Address | null,
      side: r.side === null ? null : (r.side as 0 | 1),
      tokens: r.tokens === null ? null : BigInt(r.tokens),
      eth: r.eth === null ? null : BigInt(r.eth),
      ticket: r.ticket === null ? null : BigInt(r.ticket),
      data: r.data === null ? null : (JSON.parse(r.data) as Record<string, unknown>),
    }));
}
