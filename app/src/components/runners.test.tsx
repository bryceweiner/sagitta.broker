// The runners strip (owner, 2026-11-07): each card badged Stock, Coin or Major, stocks first, and one door each: its
// market, else /new filled in to list it. On Elysium the strip draws the board's memecoins from all three origins, each
// with its origin badge; /new lists feeds only, a stock token's or a crypto feed's, each ready to list.
import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createConfig, http } from "@wagmi/core";
import { CHAINLINK_FEEDS, PONS } from "@sagitta/config";
import { chainlinkEntry, stockEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { RunnersResponse } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { mock, type Runner } from "../data";
import { ApiClient } from "../data/api";
import { feedCatalog, feedParam } from "../lib/feeds";
import { FeedPicker } from "../pages/NewMarket";
import NewMarket from "../pages/NewMarket";
import { elysium } from "../wallet/chain";
import { WalletProviders } from "../wallet/context";
import { BADGE_LABEL, RunnerCard, runnerOrder, runnerPath } from "./Runners";
import { boardRunners } from "../lib/runners";
import { OriginBadge, OriginChip } from "./Origin";
import { ToastProvider } from "./Toasts";

const config = createConfig({ chains: [elysium], transports: { [elysium.id]: http("http://127.0.0.1:9") } });
const TSLA = CHAINLINK_FEEDS.find((f) => f.key === "TSLA")!;
const ETH = CHAINLINK_FEEDS.find((f) => f.key === "ETH")!;
const MARKET = "0xaa00000000000000000000000000000000000001" as const;

function html(node: ReactNode, path = "/"): string {
  const error = console.error;
  console.error = () => {};
  try {
    return renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <WalletProviders kit={{ config, open: null, kind: "injected" }}>
          <ToastProvider>{node}</ToastProvider>
        </WalletProviders>
      </MemoryRouter>,
    );
  } finally {
    console.error = error;
  }
}

const runner = (o: Partial<Runner>): Runner => ({
  address: PONS.token,
  symbol: "PONS",
  name: "Pons",
  priceUsd: 1,
  mc: 1e6,
  vol24: null,
  chg24: 2,
  category: "memecoin",
  badge: "launchpad",
  market: null,
  listable: null,
  feed: null,
  ...o,
});
const pons = runner({ listable: { pool: PONS.tokenPool, depthEth: 12 } });
const ponsLive = runner({ market: { key: MARKET, levUp: 118, levDown: 85 } });
const ponsDry = runner({ symbol: "DRY", address: "0x00000000000000000000000000000000000d7e01" });
const stock = runner({ symbol: "TSLA", name: "Tesla • Robinhood Token", address: TSLA.token!, category: "stock", badge: "stock", feed: TSLA.proxy });
const stockLive = { ...stock, market: { key: MARKET, levUp: 90, levDown: 110 } };
const stockNoFeed = runner({ symbol: "ZZZZ", category: "stock", badge: "stock" });
const major = runner({ symbol: "ETH", name: "Ether", address: "0x00000000000000000000000000000000000e7e01", category: "crypto", badge: "major", feed: ETH.proxy });

describe("runner badges", () => {
  test("stocks lead the strip, then the API's order", () => {
    expect(runnerOrder([pons, major, stock, ponsLive, stockLive]).map((r) => `${r.badge}:${r.market ? "m" : "-"}`)).toEqual(["stock:-", "stock:m", "launchpad:-", "major:-", "launchpad:m"]);
  });

  test("each badge's door: the market, else /new filled in, else nothing to press", () => {
    expect(runnerPath(ponsLive)).toBe(`/m/${MARKET}`);
    expect(runnerPath(stockLive)).toBe(`/m/${MARKET}`);
    expect(runnerPath(pons)).toBe(`/new?coin=${PONS.token}`);
    expect(runnerPath(stock)).toBe(`/new?feed=${TSLA.proxy}`);
    expect(runnerPath(major)).toBe(`/new?feed=${ETH.proxy}`);
    expect(runnerPath(ponsDry)).toBeNull();
    expect(runnerPath(stockNoFeed)).toBeNull();
    // the door follows the data, not the badge: a feed wins over a pool, whatever the card says
    expect(runnerPath({ ...pons, feed: TSLA.proxy })).toBe(`/new?feed=${TSLA.proxy}`);
    expect(runnerPath({ ...stockNoFeed, listable: { pool: PONS.tokenPool, depthEth: 3 } })).toBe(`/new?coin=${stockNoFeed.address}`);
  });

  test("a runner with a badge the app doesn't know is left out", () => {
    const odd = { ...pons, symbol: "ODD", badge: "memecoin" } as unknown as Runner;
    expect(runnerOrder([odd, pons, stock]).map((r) => r.symbol)).toEqual(["TSLA", "PONS"]);
  });

  test("the mock board badges only true Pons launches as Pons", async () => {
    const rows = await mock!.runners();
    const pons = rows.filter((r) => r.badge === "launchpad").map((r) => r.symbol);
    expect(pons).toContain("FROGE");
    for (const notPons of ["OWL", "TYGR", "ZOOT"]) expect(rows.map((r) => r.symbol)).not.toContain(notPons);
    expect(rows.filter((r) => r.badge === "stock").length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.badge === "major").length).toBeGreaterThan(0);
    // each badge's door lands where the runner says
    for (const r of rows) {
      const path = runnerPath(r);
      if (r.market) expect(path).toBe(`/m/${r.market.key}`);
      else if (r.feed) expect(path).toStartWith("/new?feed=");
      else expect(path).toBe(`/new?coin=${r.address}`);
    }
  });

  test("each card shows its badge, a stock's in the board's stock accent, and its one button", () => {
    const stockCard = html(<RunnerCard r={stock} />);
    expect(stockCard).toContain(`class="chip stock"`);
    expect(stockCard).toContain(`>${BADGE_LABEL.stock}<`);
    expect(stockCard).toContain(">TSLA<"); // a stock's ticker reads plain
    expect(stockCard).toContain("Tesla");
    expect(stockCard).toContain(`href="/new?feed=${TSLA.proxy}"`);
    const ponsCard = html(<RunnerCard r={pons} />);
    expect(ponsCard).toContain(`class="chip launchpad"`);
    expect(ponsCard).toContain(`>${BADGE_LABEL.launchpad}<`);
    expect(ponsCard).toContain("$PONS");
    expect(ponsCard).toContain(`href="/new?coin=${PONS.token}"`);
    const majorCard = html(<RunnerCard r={major} />);
    expect(majorCard).toContain(`class="chip major"`);
    expect(majorCard).toContain(`href="/new?feed=${ETH.proxy}"`);
    expect(html(<RunnerCard r={ponsLive} />)).toContain(`href="/m/${MARKET}"`);
    for (const dry of [ponsDry, stockNoFeed]) {
      const card = html(<RunnerCard r={dry} />);
      expect(card).toContain("runner-act off");
      expect(card).not.toMatch(/href="\/(new|m)\b/);
    }
    // no slang on the cards
    for (const card of [stockCard, ponsCard, majorCard]) expect(card).not.toMatch(/\bLFG\b|be first/i);
  });

  test("the API's runners carry their badge and feed into the app", async () => {
    // the documented runner is a launchpad coin (on Elysium, where no coin lists, the box answers /api/runners 400); a stock
    // and a major, the strip's other badges, as a chain where coins list sends them
    const example = RunnersResponse.parse(EXAMPLES.getRunners!.response!.runners!.value);
    const coin = example.runners[0]!;
    expect(coin).toMatchObject({ badge: "launchpad", launchpad: true });
    const others = [
      { ...coin, mint: TSLA.token!, symbol: "TSLA", name: "Tesla", launchpad: false, category: "stock" as const, badge: "stock" as const, market: null, listable: null, feed: TSLA.proxy, venue_hint: null },
      { ...coin, mint: "0x00000000000000000000000000000000000e7e01", symbol: "ETH", name: "Ether", launchpad: false, category: "crypto" as const, badge: "major" as const, market: null, listable: null, feed: ETH.proxy, venue_hint: null },
    ];
    const body = RunnersResponse.parse({ ...example, runners: [...example.runners, ...others] });
    const api = new ApiClient("https://api.example", null as never);
    (api as unknown as { api: { runners: () => Promise<unknown> } }).api = { runners: async () => body };
    const rows = await api.runners();
    expect(rows.map((r) => r.badge)).toEqual(["launchpad", "stock", "major"]);
    const tsla = rows.find((r) => r.badge === "stock")!;
    expect(tsla.feed).toBe(TSLA.proxy);
    expect(runnerPath(tsla)).toBe(`/new?feed=${TSLA.proxy}`);
    // a major with no market yet lists on its own Chainlink feed too
    const major = rows.find((r) => r.badge === "major")!;
    expect(major.feed).toBeTruthy();
    expect(runnerPath(major)).toBe(`/new?feed=${major.feed}`);
  });
});

describe("/new, filled in from a runner", () => {
  // the deployment's feeds as the record names them: TSLAx's and SOL / USD's relayed feeds
  const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
  // a feed row as the record writes it (shared decision 2): {symbol, source, feed, decimals, description, feedClass}
  const entry = (e: ReturnType<typeof stockEntry>, address: `0x${string}`) => ({
    symbol: e.stem,
    feed: address,
    source: e.source,
    decimals: e.decimals,
    description: e.description,
    feedClass: e.feedClass,
  });
  const TSLAX_FEED = "0x00000000000000000000000000000000000075A1" as const;
  const deployment = {
    feeds: [entry(chainlinkEntry(SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!), A(0x501)), entry(stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!), TSLAX_FEED)],
  };

  test("a coin's link opens no coin listing: /new lists feeds only", () => {
    const page = html(<NewMarket />, runnerPath(pons)!);
    expect(page).not.toContain("Or list a memecoin");
    expect(page).toContain("A stock token or a crypto feed");
  });

  test("a stock token's feed opens on /new, ready to list", () => {
    const path = `/new?feed=${TSLAX_FEED}`;
    const proxy = feedParam(new URLSearchParams(path.split("?")[1]).get("feed"));
    expect(proxy).toBe(TSLAX_FEED);
    const picker = html(<FeedPicker feeds={feedCatalog(deployment)} error={null} selected={proxy} onSelect={() => {}} />, path);
    expect(picker).toContain("nm-feed-pick stock");
    expect(picker).toContain("<b>TSLAx</b>");
    expect(picker).toContain("Tesla");
    expect(picker).toContain("xStocks");
    expect(picker).toContain("Connect to list"); // the one button, waiting on a wallet
    expect(picker).toMatch(/aria-pressed="true"[^>]*title="TSLAx \/ USD"|title="TSLAx \/ USD"[^>]*aria-pressed="true"/);
  });

  test("the feed list leads with stocks", () => {
    const all = feedCatalog(deployment);
    expect(all.map((f) => f.category)).toEqual(["stock", "crypto"]);
    expect(feedParam("not an address")).toBeNull();
  });
});

describe("memecoins from all three origins (MVP, 2026-12-01)", () => {
  test("the strip draws the board's memecoins, one card per coin with its origin badge, the biggest move first", async () => {
    const snap = await mock!.markets();
    const runners = boardRunners(snap.markets, snap.at);
    expect(runners.map((r) => r.origin).sort()).toEqual(["elysium", "robinhood", "solana"]);
    expect(runners.every((r) => r.badge === "launchpad" && r.market !== null && r.priceUsd === null)).toBe(true);
    const moves = runners.map((r) => Math.abs(r.chg24 ?? 0));
    expect(moves).toEqual([...moves].sort((a, b) => b - a));
    // the mock's own strip carries them too, each with its origin
    expect((await mock!.runners()).filter((r) => r.origin).map((r) => r.origin).sort()).toEqual(["elysium", "robinhood", "solana"]);
    const card = html(<RunnerCard r={runners.find((r) => r.origin === "robinhood")!} />);
    expect(card).toContain("Robinhood Chain");
    expect(card).toContain("chip origin robinhood");
  });

  test("the origin badge shows on memecoins only, with the launchpad, the chain and the quote in its title", async () => {
    const snap = await mock!.markets();
    const coins = snap.markets.filter((v) => v.category === "memecoin");
    expect(coins.map((v) => [v.ticker, v.origin, v.oracle.quote])).toEqual([
      ["PIP", "solana", "SOL"],
      ["MOSS", "robinhood", "ETH"],
      ["KITE", "elysium", "HYPE"],
    ]);
    expect(coins.find((v) => v.origin === "elysium")!.oracle).toMatchObject({ kind: "pool", venue: "uniswap-v4" });
    expect(html(<OriginBadge v={coins[0]!} />)).toContain('title="A Pump.fun coin from Solana, priced in SOL"');
    expect(html(<OriginBadge v={coins[2]!} />)).toContain(">Elysium<");
    const stock = snap.markets.find((v) => v.category === "stock")!;
    expect(renderToStaticMarkup(<OriginBadge v={{ ...stock, origin: "solana" }} />)).toBe("");
    expect(renderToStaticMarkup(<OriginChip origin={null} />)).toBe("");
  });
});
