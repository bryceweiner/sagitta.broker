// A stock's ticker reads plain everywhere (NVDA, as a brokerage shows it), never as a cashtag; a coin keeps its $.
// Rows that know only their market (feed events, tickets, owed lines, leaderboards) look its category up from the board.
import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createConfig, http } from "@wagmi/core";
import { MarketsResponse } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { PinButton } from "../components/PinButton";
import { RunnerCard } from "../components/Runners";
import { marketShare } from "../components/Share";
import { HouseRules, MarketBar, SideChip, eventRow } from "../components/Terminal";
import { ToastProvider } from "../components/Toasts";
import { toView } from "../data/api";
import type { Ev } from "../data/types";
import { elysium } from "../wallet/chain";
import { WalletProviders } from "../wallet/context";
import { categoryOf, noteCategories, tickerFor, tickerOf } from "./stocks";

const T = 1_793_793_600;
const board = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value);
const views = board.markets.map((m) => toView(m, undefined, T));
const tsla = views.find((v) => v.category === "stock")!;
const pons = views.find((v) => v.category === "memecoin" && v.ticker === "KOI")!;
const config = createConfig({ chains: [elysium], transports: { [elysium.id]: http("http://127.0.0.1:9") } });
/** Server markup inside the providers the pieces need, without React's dev warnings. */
function html(node: ReactNode): string {
  const error = console.error;
  console.error = () => {};
  try {
    return renderToStaticMarkup(
      <MemoryRouter>
        <WalletProviders kit={{ config, open: null, kind: "injected" }}>
          <ToastProvider>{node}</ToastProvider>
        </WalletProviders>
      </MemoryRouter>,
    );
  } finally {
    console.error = error;
  }
}

describe("a stock's ticker", () => {
  noteCategories(views);

  test("reads plain for a stock and as a cashtag for a coin, by category, by market or by an unambiguous ticker", () => {
    expect(tsla.ticker).toBe("TSLA");
    expect(tickerOf(tsla)).toBe("TSLA");
    expect(tickerOf(pons)).toBe("$KOI");
    expect(categoryOf(tsla.key.toUpperCase())).toBe("stock");
    expect(tickerFor({ ticker: "TSLA", market: tsla.key })).toBe("TSLA");
    expect(tickerFor({ ticker: "TSLA" })).toBe("TSLA");
    expect(tickerFor({ ticker: "PONS", market: pons.key })).toBe("$PONS");
    expect(tickerFor({ ticker: "WHOKNOWS" })).toBe("$WHOKNOWS");
  });

  test("a memecoin that copies a stock's symbol makes the bare ticker ambiguous: it keeps its cashtag, the stock doesn't", () => {
    noteCategories([{ key: "0x00000000000000000000000000000000c09c0001", ticker: "AMZN", category: "memecoin" }, { key: "0x00000000000000000000000000000000c09c0002", ticker: "AMZN", category: "stock" }]);
    expect(tickerFor({ ticker: "AMZN" })).toBe("$AMZN");
    expect(tickerFor({ ticker: "AMZN", market: "0x00000000000000000000000000000000c09c0002" })).toBe("AMZN");
  });

  test("never renders with a $ on the pieces that show it", () => {
    const ev: Ev = { id: "1", tx: `0x${"ab".repeat(32)}`, ts: T, kind: "mint", market: tsla.key, ticker: "TSLA", actor: "0xa11ce00000000000000000000000000000000001", side: 0, eth: "10000000000000000" };
    const share = marketShare(tsla, null);
    const shown = [
      html(<MarketBar v={tsla} to={`/m/${tsla.key}`} />),
      html(<PinButton v={tsla} />),
      html(<SideChip side={1} ticker="TSLA" market={tsla.key} />),
      html(<HouseRules ticker={tickerOf(tsla)} />),
      html(<>{eventRow(ev, true)?.sub}</>),
      html(<RunnerCard r={{ address: tsla.key, symbol: "TSLA", name: "Tesla", priceUsd: 1, mc: null, vol24: null, chg24: 1, category: "stock", badge: "stock", market: { key: tsla.key, levUp: 100, levDown: 100 }, listable: null, feed: null }} />),
      share.title,
      share.text,
    ];
    for (const s of shown) {
      expect(s).toContain("TSLA");
      expect(s).not.toContain("$TSLA");
    }
    // and a coin's still carries it
    expect(html(<SideChip side={0} ticker="PONS" market={pons.key} />)).toContain("$PONS");
  });
});
