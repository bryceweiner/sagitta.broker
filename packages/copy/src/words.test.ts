// The guard words every check reads (./words.ts): what they refuse, and the words of this line they let through.
import { describe, expect, test } from "bun:test";
import { MARKET_TEXT_WORDS, OTHER_WORDS, otherWords } from "./words";

describe("the other lines' words", () => {
  test("prose: every other line's unit, its stock tokens, the pools and the explorer no market here reads are refused, in any case", () => {
    for (const word of ["0.5 ETH", "12 eth", "WETH", "Ether", "0.5 SOL", "2SOL", "lamports", "Robinhood Token", "Robinhood stock tokens", "on Robinhood.", "Raydium", "Meteora", "Blockscout", "validators", "ETH / USD"]) {
      expect(OTHER_WORDS.test(`a ${word} b`), word).toBe(true);
    }
    // this line's own words pass: its coin and wrapped coin, its chain, Solana as a price's source, its venues
    for (const word of ["HYPE", "WHYPE", "Elysium", "Solana", "Jupiter", "Chainlink", "Montra", "Uniswap v4", "gas", "eth_chainId", "Ethereum", "0x5a61770000000000000000000000000000000001"]) {
      expect(OTHER_WORDS.test(`a ${word} b`), word).toBe(false);
    }
    // the front page naming the chains memecoins come from (owner, 2026-11-30); Robinhood Chain itself passes as a
    // memecoin's origin (the memecoins test below)
    expect(OTHER_WORDS.test("with crypto and memecoins (from Solana, Robinhood, and Elysium chains) behind them")).toBe(false);
    for (const bad of ["Robinhood, and others", "Robinhood and Elysium chains", "a Robinhood Token"]) expect(OTHER_WORDS.test(bad), bad).toBe(true);
    // the same in text that names markets (the app's words test reads that list over its sources)
    expect(MARKET_TEXT_WORDS.test("memecoins (from Solana, Robinhood, and Elysium chains)")).toBe(false);
    for (const bad of ["Robinhood, and others", "a Robinhood Token"]) expect(MARKET_TEXT_WORDS.test(bad), bad).toBe(true);
  });

  test("memecoins: the origins and launchpads a memecoin names, and SOL and ETH as its quote, pass", () => {
    for (const ok of ["Robinhood Chain", "Pump.fun", "pump.fun", "PumpSwap", "pumpswap", "Pons", "$PONS", "Montra", "BONK / SOL", "PONS / ETH", "priced in SOL", "in its quote: SOL, ETH or HYPE", "bonk-robinhood-1a2b3c4d5e6f"]) {
      expect(OTHER_WORDS.test(`a ${ok} b`), ok).toBe(false);
    }
    // the origin key on its own, as a string or the API's enum value
    for (const key of ["robinhood", '"robinhood"', 'origin: "robinhood"']) expect(OTHER_WORDS.test(key), key).toBe(false);
  });

  test("text that names markets: SOL / USD is a market here, an amount in SOL or ETH never passes", () => {
    for (const ok of ["SOL / USD", "SOL/USD", "a market on SOL", "2 SOL/USD markets", "sol-usd", "BONK / ETH"]) expect(MARKET_TEXT_WORDS.test(ok), ok).toBe(false);
    for (const bad of ["0.5 SOL", "pays 12 SOL", "1.25SOL", "0.5 ETH", "ETH / USD", "Robinhood Token"]) expect(MARKET_TEXT_WORDS.test(bad), bad).toBe(true);
  });

  test("a template's text right after its amount (`${n} ETH`) is an amount too", () => {
    for (const bad of [" ETH", "  SOL pays"]) expect(OTHER_WORDS.test(bad), bad).toBe(true);
    for (const ok of [" SOL / USD", "ETH", "SOL"]) expect(OTHER_WORDS.test(ok), ok).toBe(false);
  });

  test("otherWords lists every hit in order, with either list", () => {
    expect(otherWords("Settled in 2 ETH on Robinhood Chain, not HYPE")).toEqual(["2 ETH"]);
    expect(otherWords("SOL / USD pays 0.5 SOL", MARKET_TEXT_WORDS)).toEqual(["5 SOL"]);
    expect(otherWords("HYPE on Elysium")).toEqual([]);
  });
});
