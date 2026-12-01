// v4 markets as the site renders them, from the e2e fixture's API rows (api-types-checked) mapped by data/api.ts:
// - the Take position ticket's proof fee (HYPE and its share of the trade, on top of a mint, with a cash-out, none
//   while frozen), what a mint sends in all, the forfeit if its price goes unproven, and the order summary's line;
// - the price-proof card (target, deadlines, posted or waiting, newest proven) and when it offers "Post price proof";
// - the loss-run and freeze-due notes; a lost ticket's forfeit with its make-whole status;
// - the house token's burn panel, with its move and pay computed from the API's fields, and nothing without one;
// - a quote market priced in its quote with the HYPE figure for reference only.
// The Market's V4 path, which no Elysium market reaches (no V4MarketFactory is deployed there): the site keeps its v4
// code, dormant, and these tests hold it beside the fixture's stock market, which has none of it.
import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createConfig, http } from "@wagmi/core";
import { MarketsResponse, type FeedEvent } from "@sagitta/api-types";
import { BURN_PANEL, FORFEIT, PROOF, QUOTE_MARKET, STOCK as STOCK_COPY } from "@sagitta/copy";
import { forfeitOf, forfeitSlice, PROOF_FEE_DEFAULT, redeemForfeit } from "@sagitta/sdk";
import { fakeChain, fixtureMarkets } from "../../e2e/fixture/chain";
import { HYPE_USD, markets } from "../../e2e/fixture/server";
import { refundTicket, ticketForfeit, ticketForfeitUnknown, toEv, toView } from "../data/api";
import type { MarketView } from "../data/types";
import { oracleTag } from "../lib/order";
import { hypeWei } from "../lib/format";
import { FORFEIT_PCT, shownWindow, v4Consts } from "../lib/v4";
import { elysium } from "../wallet/chain";
import { WalletProviders } from "../wallet/context";
import { TicketCard } from "../pages/MarketPage";
import { MarketBar } from "./Terminal";
import { ToastProvider } from "./Toasts";
import { BurnCard, ForfeitNote, LossRunNote, ProofCard } from "./V4";

const T = Math.floor(Date.now() / 1000);
const board = MarketsResponse.parse(markets(fakeChain(fixtureMarkets(T, { v4: true }))));
const view = (sym: string) => toView(board.markets.find((m) => m.ticker === sym)!, undefined, T);
/** The fixture's stock market (xStocks' TSLAx on its relayed feed): no v4 terms, proof or burn. */
const STOCK = view("TSLA");
const TSTV = view("TSTV");
const TSTU = view("TSTU");
const config = createConfig({ chains: [elysium], transports: { [elysium.id]: http("http://127.0.0.1:9") } });

/** Server markup of `el` at `search`, as text: tags and React's separators out, entities decoded, spaces collapsed. */
function text(el: ReactElement, search = "", path = "/m/x"): string {
  const error = console.error;
  console.error = () => {};
  try {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[`${path}${search}`]}>
        <WalletProviders kit={{ config, open: null, kind: "injected" }}>
          <ToastProvider>{el}</ToastProvider>
        </WalletProviders>
      </MemoryRouter>,
    );
    return html
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  } finally {
    console.error = error;
  }
}

describe("the API's v4 fields on the site's market view", () => {
  test("venue, terms, proof status and the burn panel; a quote market's quote and reference price", () => {
    expect(TSTV.oracle).toMatchObject({ kind: "pool", venue: "uniswap-v4", quote: "HYPE", quoteToken: null, refEth: null, feeBps: 0 });
    expect(TSTV.v4).toMatchObject({ proofFee: PROOF_FEE_DEFAULT.toString(), freezeDue: false, lossRun: null });
    expect(TSTV.proof).toMatchObject({ posted: false });
    expect(TSTV.proof!.postBy! - TSTV.proof!.nextTarget!).toBe(120);
    expect(TSTV.burn).toMatchObject({ moveCapPct: 0.2998, expectedPayPct: 25.9 });
    expect(TSTU.oracle).toMatchObject({ venue: "uniswap-v4", quote: "USDG" });
    if (TSTU.oracle.kind !== "pool") throw new Error("pool");
    expect(TSTU.oracle.quoteToken).toMatch(/^0x/);
    expect(TSTU.oracle.refEth).toBeCloseTo(0.0063 / HYPE_USD, 12);
    expect(TSTU.v4!.lossRun!.open).toBe(true);
    expect(TSTU.burn).toBeNull();
    expect(STOCK.v4).toBeNull();
    expect(STOCK.oracle).toMatchObject({ kind: "stock", venue: "jupiter", quote: "USD", issuer: "xstocks" });
  });
});

describe("the Take position ticket on a v4 market", () => {
  const line = PROOF.line(2, 2);

  test("a mint shows the proof fee in HYPE and as a share of the trade, what it sends in all, its forfeit if unproven, and the line", () => {
    const t = text(<TicketCard v={TSTV} book={null} now={T} onDone={() => {}} />, "?amt=0.01");
    // the fee against the 0.01 HYPE ticket: 2.4e14 / 1e16
    expect(t).toContain(`${PROOF.fee} ${hypeWei(PROOF_FEE_DEFAULT, 6)} · ${PROOF.onMint} · ${PROOF.share("2.4%")}`);
    expect(t).toContain(`${PROOF.total} ${hypeWei(10n ** 16n + PROOF_FEE_DEFAULT, 6)}`);
    expect(t).toContain(`${PROOF.ifLost} ${PROOF.ifLostValue(hypeWei(forfeitOf(10n ** 16n, PROOF_FEE_DEFAULT), 6))}`);
    expect(t).toContain(line);
    expect(t).toContain("within 2 minutes");
    expect(t).toContain("Sagitta's prover posts the proof; if it's late, Post price proof lets your wallet post it.");
    // a 0.001 HYPE amount pays about 24% on top
    expect(text(<TicketCard v={TSTV} book={null} now={T} onDone={() => {}} />, "?amt=0.001")).toContain(PROOF.share("24%"));
  });

  test("a cash-out sends the fee with it", () => {
    const t = text(<TicketCard v={TSTV} book={null} now={T} onDone={() => {}} />, "?tab=redeem&amt=1");
    expect(t).toContain(`${PROOF.fee} ${hypeWei(PROOF_FEE_DEFAULT, 6)} · ${PROOF.onCashOut}`);
    expect(t).toContain(line);
  });

  test("none while the market is frozen", () => {
    const frozen: MarketView = { ...TSTV, status: "frozen", mintOpen: false };
    expect(text(<TicketCard v={frozen} book={null} now={T} onDone={() => {}} />, "?tab=redeem&amt=1")).toContain(`${PROOF.fee} ${PROOF.frozen}`);
  });

  test("a stock market's ticket has no proof fee and no proof line", () => {
    const t = text(<TicketCard v={STOCK} book={null} now={T} onDone={() => {}} />, "?amt=0.01");
    expect(t).not.toContain(PROOF.fee);
    expect(t).not.toContain(line);
  });

  test("a due freeze is said on the ticket", () => {
    const due: MarketView = { ...TSTV, v4: { ...TSTV.v4!, freezeDue: true } };
    expect(text(<TicketCard v={due} book={null} now={T} onDone={() => {}} />)).toContain(PROOF.freezeDue(7));
  });

  test("while a freeze is due, no forfeit line and no mint estimates: a ticket committed now settles whole", () => {
    const due: MarketView = { ...TSTV, v4: { ...TSTV.v4!, freezeDue: true } };
    const now = text(<TicketCard v={TSTV} book={null} now={T} onDone={() => {}} />, "?amt=0.01");
    expect(now).toContain(PROOF.ifLost);
    expect(now).toContain("You get (est.)");
    const t = text(<TicketCard v={due} book={null} now={T} onDone={() => {}} />, "?amt=0.01");
    expect(t).not.toContain(PROOF.ifLost);
    expect(t).not.toContain("You get (est.)");
    expect(t).toContain(PROOF.fee);
  });
});

describe("the price-proof card", () => {
  const p = TSTV.proof!;
  const at = (now: number, over: Partial<NonNullable<MarketView["proof"]>> = {}) => text(<ProofCard v={{ ...TSTV, proof: { ...p, ...over } }} now={now} onDone={() => {}} />);

  test("the target second, the fetch-by and post-by times, waiting, the newest proven price, and Post price proof once it's late", () => {
    const t = at(p.nextTarget! + 8);
    for (const label of [PROOF.nextTarget, PROOF.fetchBy, PROOF.postBy, PROOF.newest, PROOF.waiting, PROOF.button, PROOF.anyone]) expect(t).toContain(label);
    expect(t).toContain(PROOF.feeEach(hypeWei(PROOF_FEE_DEFAULT, 6)));
  });

  test("no button while the second runs, once it is posted, or after its window closed", () => {
    const running = at(p.nextTarget! - 1);
    expect(running).toContain(PROOF.running);
    expect(running).not.toContain(PROOF.button);
    const posted = at(p.nextTarget! + 8, { posted: true });
    expect(posted).toContain(PROOF.posted);
    expect(posted).not.toContain(PROOF.button);
    const closed = at(p.postBy! + 1);
    expect(closed).toContain(PROOF.closed);
    expect(closed).not.toContain(PROOF.button);
    expect(at(T, { nextTarget: null, fetchBy: null, postBy: null })).toContain(PROOF.idle);
  });

  test("nothing on a market that isn't v4", () => {
    expect(text(<ProofCard v={STOCK} now={T} onDone={() => {}} />)).toBe("");
  });

  test("a frozen market's card says no proof fee is charged, never the listing's fee as if live", () => {
    const t = text(<ProofCard v={{ ...TSTV, status: "frozen" }} now={T} onDone={() => {}} />);
    expect(t).toContain(PROOF.frozen);
    expect(t).not.toContain(PROOF.feeEach(hypeWei(PROOF_FEE_DEFAULT, 6)));
  });
});

describe("loss runs and a due freeze, in plain words", () => {
  test("an open run says what it means; a due freeze says what happens next", () => {
    expect(text(<LossRunNote v={TSTU} now={T} />)).toContain(PROOF.lossRun(6, 7));
    expect(text(<LossRunNote v={TSTV} now={T} />)).toBe("");
    expect(text(<LossRunNote v={{ ...TSTV, v4: { ...TSTV.v4!, freezeDue: true } }} now={T} />)).toContain(PROOF.freezeDue(7));
    expect(text(<LossRunNote v={{ ...TSTU, status: "frozen" }} now={T} />)).toBe("");
  });
});

describe("a lost ticket's forfeit", () => {
  const f = { eth: (4n * 10n ** 14n + PROOF_FEE_DEFAULT).toString(), fee: PROOF_FEE_DEFAULT.toString(), shares: null };

  test("the HYPE to the burn with the proof fee in it, a cash-out's shares, and made whole once paid", () => {
    const t = text(<ForfeitNote f={f} />);
    expect(t).toContain(`gave up ${hypeWei(f.eth, 6)} · proof fee ${hypeWei(f.fee, 6)} included`);
    expect(t).not.toContain("made whole");
    expect(text(<ForfeitNote f={{ ...f, shares: (4n * 10n ** 16n).toString() }} />)).toContain("0.04 sh given");
    // once paid back: the amount made whole, and the line no longer reads as a plain loss
    const paid = text(<ForfeitNote f={{ ...f, madeWhole: { eth: f.eth, at: T, tx: null } }} />);
    expect(paid).toContain(`${hypeWei(f.eth, 6)} made whole`);
    expect(paid).toContain(FORFEIT.gaveUpPaidBack(hypeWei(f.eth, 6)));
    expect(text(<ForfeitNote f={{ ...f, madeWhole: null }} />)).not.toContain("made whole");
  });

  test("the feed's forfeit rides the refund event onto the history and the refunded ticket", () => {
    const e: FeedEvent = {
      sig: `0x${"ab".repeat(32)}`,
      log_index: 0,
      block: 1,
      ts: T,
      kind: "refund",
      market: TSTV.key,
      ticker: "TSTV",
      actor: "0xa11ce00000000000000000000000000000000001",
      side: 0,
      quote: "19600000000000000",
      ticket: "2",
      reason: "reading lost",
      forfeit: { hype: f.eth, proof_fee: f.fee, shares: null },
    };
    const ev = toEv(e);
    expect(ev.forfeit).toEqual({ eth: f.eth, fee: f.fee, shares: null });
    expect(refundTicket(ev, "0xa11ce00000000000000000000000000000000001").forfeit).toEqual(ev.forfeit!);
    expect(toEv({ ...e, forfeit: { ...e.forfeit!, made_whole: { hype: f.eth, at: T, sig: null } } }).forfeit!.madeWhole).toEqual({ eth: f.eth, at: T, tx: null });
  });

  test("a pending ticket read on chain shows what it gives up if its price goes unproven, until it has waited 7 days", () => {
    const t = { kind: 0 as const, side: 0 as const, amount: 10n ** 16n, epoch: 0, feePaid: true, maturity: "waiting" as const, commitTime: T - 60 };
    expect(ticketForfeit(t, TSTV, T)).toBe(forfeitOf(10n ** 16n, PROOF_FEE_DEFAULT).toString());
    expect(ticketForfeit({ ...t, maturity: "due" }, TSTV, T)).toBeNull();
    expect(ticketForfeit(t, STOCK, T)).toBeNull();
    // a week after its commit an unproven price freezes the market with no forfeit: nothing to show, and nothing unknown
    expect(ticketForfeit(t, TSTV, T - 60 + 604_799)).toBe(forfeitOf(10n ** 16n, PROOF_FEE_DEFAULT).toString());
    expect(ticketForfeit(t, TSTV, T - 60 + 604_800)).toBeNull();
    expect(ticketForfeitUnknown(t, TSTV, T - 60 + 604_800)).toBe(false);
  });

  test("an older epoch's cash-out: its slice carried into current shares (previewConvert) is sold, never the fee alone; unread, it says so", () => {
    const v = { ...TSTV, epoch: [1, 0] as [number, number] };
    const fee = PROOF_FEE_DEFAULT;
    const t = { kind: 1 as const, side: 0 as const, amount: 10n ** 18n, epoch: 0, feePaid: true, maturity: "waiting" as const, commitTime: T - 60 };
    const units = forfeitSlice(10n ** 18n) / 2n; // what the closed epoch's pool converts the slice to
    const s = v.side[0];
    const k = v4Consts(v);
    const want = redeemForfeit({ shares: 10n ** 18n, supply: BigInt(s.supply), pot: BigInt(s.pot), fee, virtualShares: k.virtualShares, virtualAssets: k.virtualAssets, dust: k.dust, units }).ethToBurn;
    expect(ticketForfeit({ ...t, sliceUnits: units }, v)).toBe(want.toString());
    expect(want).toBeGreaterThan(fee);
    expect(ticketForfeit(t, v)).toBeNull();
    expect(ticketForfeitUnknown(t, v)).toBe(true);
    expect(ticketForfeitUnknown({ ...t, sliceUnits: units }, v)).toBe(false);
    expect(FORFEIT.ifLostUnknown(FORFEIT_PCT)).toContain("2% of its shares");
  });
});

describe("the house token's burn panel", () => {
  test("the next window, vault, next spend, the move and pay from the API's figures, and the exit lead; no launchpad fee sweep", () => {
    const t = text(<BurnCard v={TSTV} now={T} />);
    expect(t).toContain(BURN_PANEL.moveLine("0.30%", "26%", "100×"));
    expect(t).toContain("up to ~0.30%, which can pay up to ~26% of the DOWN pot at 100×");
    expect(t).toContain("commit at least 2 s before a window opens");
    for (const label of [BURN_PANEL.nextWindow, BURN_PANEL.vault, BURN_PANEL.nextSpend]) expect(t).toContain(label);
    expect(t).not.toContain("in fees");
    expect(t).toContain(BURN_PANEL.note("TSTV"));
  });

  test("a window that closed on a stale figure is never shown as open: the next window instead", () => {
    const at = TSTV.burn!.nextWindow;
    expect(text(<BurnCard v={TSTV} now={at + 3} />)).toContain(BURN_PANEL.openNow);
    const late = text(<BurnCard v={TSTV} now={at + 30} />);
    expect(late).not.toContain(BURN_PANEL.openNow);
    expect(late).toContain("in 9m");
    expect(shownWindow(at, at + 30)).toEqual({ at: at + 600, open: false });
  });

  test("a market without a burn shows nothing for it", () => {
    expect(text(<BurnCard v={TSTU} now={T} />)).toBe("");
    expect(text(<BurnCard v={STOCK} now={T} />)).toBe("");
  });
});

describe("a quote market", () => {
  test("its price is in the quote token, with the HYPE figure marked reference only", () => {
    const t = text(<MarketBar v={TSTU} />);
    expect(t).toContain("/USDG");
    expect(t).toContain("$0.0063");
    expect(t).toContain(QUOTE_MARKET.reference);
    // a HYPE-priced market carries no reference figure
    expect(text(<MarketBar v={TSTV} />)).not.toContain(QUOTE_MARKET.reference);
  });

  test("its oracle tag names its pool's pair and venue", () => {
    expect(oracleTag(TSTU)).toBe("Uniswap v4 · TSTU/USDG · proven");
    expect(oracleTag(TSTV)).toBe("Uniswap v4 · TSTV/HYPE · proven");
    expect(oracleTag(STOCK)).toBe(`${STOCK_COPY.issuer.xstocks} · TSLAx · relayed price`);
  });
});
