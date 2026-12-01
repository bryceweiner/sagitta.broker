// The house coin's strip, which closes the Pro board and the Simple front page (both render it once $SAGITTA has an
// address): the fee split, one burn per 10-minute window, its contract, the vault's HYPE, and the coins burned from
// BurnVault.totals() as the API read them, else the house market's burn panel. On launch day (an address, no market) it
// says no burn has run yet, and once one has, it counts them: the vault burns from the launch setup on.
import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createConfig, http } from "@wagmi/core";
import type { BurnStats, MarketView } from "../data";
import { elysium } from "../wallet/chain";
import { WalletProviders } from "../wallet/context";
import { explorerAddress } from "../config";
import { CoinStrip } from "./CoinStrip";

const config = createConfig({ chains: [elysium], transports: { [elysium.id]: http("http://127.0.0.1:9") } });

/** Server markup of `node` as text: tags out, entities decoded, spaces collapsed. */
function text(node: ReactNode): string {
  const error = console.error;
  console.error = () => {};
  try {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <WalletProviders kit={{ config, open: null, kind: "injected" }}>{node}</WalletProviders>
      </MemoryRouter>,
    );
    return html
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  } finally {
    console.error = error;
  }
}

const burn: BurnStats = { vaultEth: "1500000000000000000", accrued24hEth: "20000000000000000", burned: "1250000", buyAndBurn: true };
const CA = "0x5a61770000000000000000000000000000000001";

describe("the house coin's strip", () => {
  test("the fee split, one burn per 10-minute window, the vault and the coins burned", () => {
    const t = text(<CoinStrip id="coin" burn={burn} house={null} address={CA} listed />);
    expect(t).toContain("30% of fees → burn");
    expect(t).toContain("At most one burn runs in each 10-minute window, in its first 10 seconds");
    expect(t).toContain("Burn vault 1.50 HYPE");
    expect(t).toContain("$SAGITTA burned 1.25M in every burn so far");
    expect(t).not.toMatch(/until|not live|yet|once a minute|graduates/i);
  });

  test("without the vault's totals, the house market's burn panel; without either, a dash", () => {
    const house = { burn: { burnedCoin: 89_000 } } as unknown as MarketView;
    expect(text(<CoinStrip id="coin" burn={null} house={house} listed />)).toContain("$SAGITTA burned 89K in every burn so far");
    const none = text(<CoinStrip id="coin" burn={null} house={null} listed />);
    expect(none).toContain("Burn vault —");
    expect(none).toContain("$SAGITTA burned —");
    expect(none).not.toContain("in every burn so far");
  });

  test("launch day: an address and no market; the coin, its contract and the vault filling, no burn yet, never a graduation", () => {
    const fresh: BurnStats = { vaultEth: "250000000000000000", accrued24hEth: "0", burned: "0", buyAndBurn: false };
    const t = text(<CoinStrip id="coin" burn={fresh} house={null} address={CA} listed={false} />);
    expect(t).toContain("The coin · $SAGITTA");
    expect(t).toContain("30% of fees → burn");
    expect(t).toContain("Contract 0x5a61…0001");
    expect(t).toContain("Burn vault 0.25 HYPE");
    expect(t).toContain("$SAGITTA burned 0 no burn yet");
    expect(t).not.toContain("in every burn so far");
    // a Montra launch has no curve to graduate from
    expect(t).not.toMatch(/graduat/i);
    // the vault burns from the launch setup on, with no market on the coin: once a burn has run, it counts them
    expect(text(<CoinStrip id="coin" burn={burn} house={null} address={CA} listed={false} />)).toContain("$SAGITTA burned 1.25M in every burn so far");
    // with the vault's totals unread, nothing is claimed either way
    const unread = text(<CoinStrip id="coin" burn={null} house={null} address={CA} listed={false} />);
    expect(unread).toContain("$SAGITTA burned —");
    expect(unread).not.toMatch(/no burn yet|in every burn so far/);
    // the contract links to the explorer, never to a market that does not exist
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <WalletProviders kit={{ config, open: null, kind: "injected" }}>
          <CoinStrip id="coin" burn={fresh} house={null} address={CA} listed={false} />
        </WalletProviders>
      </MemoryRouter>,
    );
    expect([...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual([expect.stringContaining("x.com/intent"), explorerAddress(CA)]);
  });
});
