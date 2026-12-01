// The new flows' components, rendered on the server: a ticket's maturity and payees, a refund with its reason, the
// payees disclosure, the older-epochs table with its Convert and Cash out, and roll and convert events in the feed.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createConfig, http } from "@wagmi/core";
import { WagmiProvider } from "wagmi";
import { EPOCHS, TICKET } from "@sagitta/copy";
import { MarketsResponse } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { getAddress } from "viem";
import { toView } from "../data/api";
import type { Ev, Position, Ticket } from "../data/types";
import { elysium } from "../wallet/chain";
import { eventRow } from "./Terminal";
import { forcedLabel, OldEpochs, owedHere, Payees, TicketRow, ticketState } from "./Tickets";
import { ToastProvider } from "./Toasts";

const T = 1_793_793_600;
const board = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value);
const pons = toView(board.markets.find((m) => m.kind === "pool")!, undefined, T);
const nvda = toView(board.markets.find((m) => m.kind === "feed")!, undefined, T);
const ME = getAddress("0xa11ce00000000000000000000000000000000001");
const BOB = getAddress("0xb0b0000000000000000000000000000000000002");

const ticket = (o: Partial<Ticket> = {}): Ticket => ({
  id: "1",
  market: pons.key,
  ticker: pons.ticker,
  side: 0,
  op: "mint",
  owner: ME,
  recipient: ME,
  refundTo: ME,
  amount: "10000000000000000",
  committedAt: T - 30,
  state: "pending",
  filledAt: null,
  fill: null,
  maturity: "waiting",
  ...o,
});

/** Server markup without React's dev warnings about hooks in an SSR tree. */
function html(node: React.ReactNode): string {
  const error = console.error;
  console.error = () => {};
  try {
    return renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
  } finally {
    console.error = error;
  }
}
const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("tickets", () => {
  test("a waiting ticket fills at the next reading, named for its market kind", () => {
    expect(ticketState(ticket(), pons, T).label).toBe(`${TICKET.fills}: the pool's next trade`);
    expect(ticketState(ticket({ market: nvda.key }), nvda, T).label).toBe(`${TICKET.fills}: the first relayed round observed more than 60 s after the commit`);
  });

  test("a due ticket is ready for anyone to execute; a forced redeem settles at the frozen NAV; a refund says why", () => {
    expect(ticketState(ticket({ state: "matured", maturity: "due" }), pons, T)).toEqual({ label: `matured · ${TICKET.matured}`, cls: "accent" });
    expect(ticketState(ticket({ state: "matured", maturity: "forced", op: "redeem" }), pons, T).label).toBe("the market froze first · settles at the frozen NAV on the next execute");
    expect(ticketState(ticket({ state: "refunded", reason: "the mint gate closed" }), pons, T)).toEqual({ label: "refunded · the mint gate closed", cls: "warn" });
    expect(ticketState(ticket({ state: "refunded" }), pons, T).label).toBe("refunded · its reading was lost");
  });

  test("a forced mint refunds whole to its refundTo (Market._execMint: RefundReason.Unmatured), never a fill at the frozen NAV", () => {
    const own = ticketState(ticket({ state: "matured", maturity: "forced" }), pons, T).label;
    expect(own).toBe("the market froze first · refunds whole to 0xa11c…0001 on the next execute");
    expect(own).not.toContain("NAV");
    expect(forcedLabel({ op: "mint", refundTo: BOB })).toContain("refunds whole to 0xb0b0…0002");
    // the row names the refundTo once, in the label
    const row = text(html(<TicketRow t={ticket({ state: "matured", maturity: "forced", refundTo: BOB })} v={pons} now={T} me={ME} />));
    expect(row.match(/0xb0b0…0002/g)).toHaveLength(1);
    expect(row).not.toContain("frozen NAV");
  });

  test("owed per market: a row for this market only; a total with no per-market rows has no Collect on any market page", () => {
    const owed = (market: string | null) => ({ wallet: ME, eth: "0", owed: "5", positions: [], tickets: [], equity_hype: 0, referrer: null, owedBy: [{ market: market as never, ticker: "PONS", owed: "5" }] });
    expect(owedHere(owed(pons.key), pons)?.owed).toBe("5");
    expect(owedHere(owed(pons.key), nvda)).toBeNull();
    const total = { ...owed(pons.key), owed: "250000000000000000", owedBy: [] };
    expect(owedHere(total, pons)).toBeNull();
    expect(owedHere(total, nvda)).toBeNull();
  });

  test("a row names a recipient or refundTo that isn't the wallet, and a redeem's epoch", () => {
    const own = text(html(<TicketRow t={ticket()} v={pons} now={T} me={ME} />));
    expect(own).toContain("Buy");
    expect(own).not.toContain("refunds to");
    const other = text(html(<TicketRow t={ticket({ refundTo: BOB, op: "redeem", epoch: 2, amount: "1000000000000000000" })} v={pons} now={T} me={ME} />));
    expect(other).toContain("refunds to 0xb0b0…0002");
    expect(other).toContain("epoch 2");
  });

  test("the payees default to the wallet and show an address once one is typed", () => {
    expect(text(html(<Payees tab="mint" me={ME} to="" refund="" onTo={() => {}} onRefund={() => {}} disabled={false} />))).toContain(`Shares to ${TICKET.you} · ${TICKET.refundTo} ${TICKET.you}`);
    const typed = text(html(<Payees tab="redeem" me={ME} to={BOB} refund="nope" onTo={() => {}} onRefund={() => {}} disabled={false} />));
    expect(typed).toContain("HYPE to 0xb0b0…0002");
    expect(typed).toContain(`${TICKET.refundTo} ?`);
  });

  test("a v4 market's refund note says an unproven price costs the forfeit; elsewhere a refund comes back whole", () => {
    // a relayed feed's market, every one on Elysium: its round is never lost, so a refund is a buy the freeze caught or
    // one too small to fill
    const feed = text(html(<Payees tab="mint" me={ME} to="" refund="" onTo={() => {}} onRefund={() => {}} disabled={false} />));
    expect(feed).toContain("A refund comes back whole: a buy still waiting when the market freezes, or one too small to fill. A relayed round is never lost.");
    expect(feed).not.toContain("reading is lost");
    // a pool market (dormant on Elysium) can lose its reading
    const pool = text(html(<Payees tab="mint" me={ME} to="" refund="" onTo={() => {}} onRefund={() => {}} disabled={false} pool />));
    expect(pool).toContain("reading is lost or the market closes first.");
    const v4 = text(html(<Payees tab="mint" me={ME} to="" refund="" onTo={() => {}} onRefund={() => {}} disabled={false} v4 />));
    expect(v4).toContain("comes back less its proof fee and 2%");
    expect(v4).not.toContain("A refund comes back whole");
  });
});

describe("older epochs", () => {
  test("each closed epoch's tokens show what they convert to and are worth, with Convert and Cash out", () => {
    const config = createConfig({ chains: [elysium], transports: { [elysium.id]: http("http://127.0.0.1:9") } });
    const positions: Position[] = [
      {
        market: pons.key,
        ticker: pons.ticker,
        side: 0,
        symbol: "PONSUP",
        shares: "0",
        valueEth: 0.0123,
        category: "memecoin",
        epoch: 1,
        old: [{ epoch: 0, token: getAddress("0x1000000000000000000000000000000000000001"), balance: "2000000000000000000", converted: "1333333333333333333", valueEth: 0.0123 }],
      },
    ];
    const out = text(
      html(
        <WagmiProvider config={config}>
          <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
              <OldEpochs v={pons} positions={positions} me={ME} onDone={() => {}} />
            </ToastProvider>
          </QueryClientProvider>
        </WagmiProvider>,
      ),
    );
    expect(out).toContain(EPOCHS.title);
    expect(out).toContain("epoch 0");
    expect(out).toContain("2 ");
    expect(out).toContain("1.33");
    expect(out).toContain(EPOCHS.convert);
    expect(out).toContain("Cash out");
  });
});

describe("the feed", () => {
  const ev = (o: Partial<Ev>): Ev => ({ id: "x", tx: `0x${"1".repeat(64)}`, ts: T - 5, kind: "roll", market: pons.key, ticker: "PONS", actor: BOB, ...o });
  test("a roll and a convert read as events of their own", () => {
    expect(eventRow(ev({ kind: "roll", side: 0, epoch: 1 }), true)).toMatchObject({ title: "UP → epoch 1", sub: "rolled to a fresh token · $PONS" });
    expect(eventRow(ev({ kind: "convert", side: 1, epoch: 0, shares: "12500000000000000000" }), false)).toMatchObject({ sub: "converted epoch-0 DOWN", value: "12.5 sh" });
  });
});
