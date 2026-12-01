import { describe, expect, test } from "bun:test";
import type { SagittaMarket } from "@sagitta/indexer";
import { marketSlug } from "@sagitta/sdk";
import { HttpError } from "../src/api/http";
import { boardOf } from "../src/og/cards";
import type { Snapshot } from "../src/sagitta/context";
import { resolveMarket } from "../src/sagitta/prove";

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

function market(n: number, o: { kind: 0 | 1 | 2; symbol: string; stem?: string; createdAt?: number }): SagittaMarket {
  const stem = o.stem ?? o.symbol;
  return {
    address: addr(n),
    kind: o.kind,
    source: addr(1000 + n),
    coin: o.kind === 1 ? null : addr(2000 + n),
    symbol: o.symbol,
    symbols: [`${stem}UP`, `${stem}DN`],
    createdAt: o.createdAt ?? n,
  } as unknown as SagittaMarket;
}

function snap(markets: SagittaMarket[]): Snapshot {
  return { markets, feeds: new Map(), now: new Map(), rows: new Map() } as unknown as Snapshot;
}

function refused(s: Snapshot, ref: string): string {
  try {
    resolveMarket(s, ref);
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    return (err as Error).message;
  }
  throw new Error(`${ref} resolved`);
}

describe("resolveMarket", () => {
  const tslaFeed = market(1, { kind: 1, symbol: "TSLA" });
  const tslaCoin = market(2, { kind: 0, symbol: "TSLA" });
  const pepe = market(3, { kind: 2, symbol: "PEPE" });
  const xCoin = market(4, { kind: 0, symbol: "FOO", stem: "X" });

  test("an address names its market, whatever its symbol", () => {
    expect(resolveMarket(snap([tslaFeed, tslaCoin]), tslaCoin.address).address).toBe(tslaCoin.address);
  });

  test("a stock ticker names only the feed market, even with a coin listed under it first", () => {
    const s = snap([tslaCoin, tslaFeed]);
    expect(resolveMarket(s, "TSLA").address).toBe(tslaFeed.address);
    expect(resolveMarket(s, "tslaup").address).toBe(tslaFeed.address);
  });

  test("a stock ticker with no feed market yet is refused, never a coin", () => {
    expect(refused(snap([tslaCoin]), "TSLA")).toContain("stock or feed ticker");
    expect(refused(snap([tslaCoin]), "TSLAUP")).toContain("stock or feed ticker");
  });

  test("a stock token's own symbol is reserved as the CLIs reserve it (config's stock list), and the refusal names no Chainlink", () => {
    // TSLAx is xStocks' token and NVDAon Ondo's: no coin answers to either name, whatever case it is listed in
    const tslaxCoin = market(8, { kind: 0, symbol: "TSLAX" });
    const msg = refused(snap([tslaxCoin]), "TSLAx");
    expect(msg).toContain("stock or feed ticker");
    expect(msg).toContain("names only its stock or feed market");
    expect(msg).not.toContain("Chainlink");
    expect(refused(snap([market(9, { kind: 0, symbol: "NVDAON" })]), "nvdaon")).toContain("stock or feed ticker");
    // the coin is still reached by its address
    expect(resolveMarket(snap([tslaxCoin]), tslaxCoin.address).address).toBe(tslaxCoin.address);
  });

  test("a coin's side symbol on a reserved base is refused", () => {
    const fake = market(5, { kind: 0, symbol: "NOTTSLA", stem: "AAPL" });
    expect(refused(snap([fake]), "AAPLUP")).toContain("stock or feed ticker");
  });

  test("a lone coin answers to its ticker and its side symbols", () => {
    const s = snap([tslaFeed, pepe, xCoin]);
    expect(resolveMarket(s, "PEPE").address).toBe(pepe.address);
    expect(resolveMarket(s, "XUP").address).toBe(xCoin.address);
  });

  test("a ticker wins over another market's side symbol", () => {
    const xup = market(6, { kind: 0, symbol: "XUP" });
    expect(resolveMarket(snap([xCoin, xup]), "XUP").address).toBe(xup.address);
  });

  test("several coins under one name are listed, none picked", () => {
    const pepe2 = market(7, { kind: 0, symbol: "PEPE" });
    const msg = refused(snap([pepe, pepe2]), "PEPE");
    expect(msg).toContain("several markets match PEPE");
    expect(msg).not.toContain("lead");
    expect(msg).toContain("coin");
  });

  test("an unknown name is a 400", () => {
    expect(refused(snap([pepe]), "NOPE")).toContain("unknown market");
  });

  test("a relayed stock token's market answers its own symbol, its slug and its feed; the shared ticker lists every issuer's", () => {
    const tslax = market(8, { kind: 1, symbol: "TSLA" });
    const tslax2 = market(9, { kind: 1, symbol: "TSLA" });
    const tslaon = market(10, { kind: 1, symbol: "TSLA" });
    // the snapshot's relayed rows: TSLAx's feed reads both of the first two markets' source, TSLAon's the third's
    (tslax2 as { source: string }).source = tslax.source;
    const relayed = new Map([
      [tslax.source.toLowerCase(), { entry: { kind: "stock", symbol: "TSLAx", ticker: "TSLA" } }],
      [tslaon.source.toLowerCase(), { entry: { kind: "stock", symbol: "TSLAon", ticker: "TSLA" } }],
    ]);
    const s = { ...snap([tslax, tslax2, tslaon]), relayed } as unknown as Snapshot;
    expect(resolveMarket(s, "tslax").address).toBe(tslax.address);
    expect(resolveMarket(s, "TSLAon").address).toBe(tslaon.address);
    expect(resolveMarket(s, `tslax-${tslax2.address.slice(-12)}`).address).toBe(tslax2.address);
    expect(resolveMarket(s, tslax.source).address).toBe(tslax.address);
    const msg = refused(s, "TSLA");
    expect(msg).toContain("several markets match TSLA");
    expect(msg).toContain("stock token TSLAx");
    expect(msg).toContain("stock token TSLAon");
  });

  test("a copied Chainlink feed's market takes the site's slug of its pair, lbtc-btc for the LBTC-BTC exchange rate, and still answers its row's ticker", () => {
    const lbtc = market(11, { kind: 1, symbol: "LBTCXR" });
    const btc = market(12, { kind: 1, symbol: "BTC" });
    const relayed = new Map([
      [lbtc.source.toLowerCase(), { entry: { kind: "chainlink", symbol: "LBTCXR", ticker: "LBTCXR", description: "LBTC-BTC Exchange Rate" } }],
      [btc.source.toLowerCase(), { entry: { kind: "chainlink", symbol: "BTC", ticker: "BTC", description: "BTC / USD" } }],
    ]);
    const s = { ...snap([lbtc, btc]), relayed } as unknown as Snapshot;
    // the og board (the share cards', /api/og's and /api/page's) slugs it as the site does, from the feed's own name
    const board = boardOf(s);
    expect(board.map((b) => marketSlug(b, board))).toEqual(["lbtc-btc", "btc-usd"]);
    expect(resolveMarket(s, "lbtc-btc").address).toBe(lbtc.address);
    expect(resolveMarket(s, `lbtc-btc-${lbtc.address.slice(-12)}`).address).toBe(lbtc.address);
    expect(resolveMarket(s, "btc-usd").address).toBe(btc.address);
    // the ticker /api/markets lists it by still names it; its stem against USD is no slug the site gives
    expect(resolveMarket(s, "LBTCXR").address).toBe(lbtc.address);
    expect(refused(s, "lbtcxr-usd")).toContain("unknown market");
  });
});
