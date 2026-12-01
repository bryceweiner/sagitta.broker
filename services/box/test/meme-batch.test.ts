// The memecoin launch batch's rule (scripts/meme-batch.ts; docs/params-elysium.md, "Launch batch"): GeckoTerminal's
// answer parsed, the five-per-launchpad pick with unused places to the others, and the classification's refusals that
// need no read (a pool that is no launchpad's canonical pool). No network.

import { describe, expect, test } from "bun:test";
import { WSOL } from "@sagitta/config/solana";
import { montraLaunchKey, poolId } from "@sagitta/sdk";
import { classify, type GeckoPool, geckoPools, pickRunners, planText, readTrending, type Runner } from "../scripts/meme-batch";
import { pumpswapCanonical } from "../src/signer/pumpswap";

const runner = (origin: Runner["origin"], stem: string, vol: number, coin = `${stem}-coin`): Runner => ({
  origin,
  launchpad: origin === "solana" ? "Pump.fun" : origin === "robinhood" ? "Pons" : "Montra",
  pool: `${stem}-pool`,
  coin,
  stem,
  description: origin === "elysium" ? null : `${stem} / ${origin === "solana" ? "SOL" : "ETH"}`,
  key: null,
  volumeUsdH24: vol,
  name: stem,
  page: 1,
  position: 1,
});

describe("pickRunners: five per launchpad, unused places to the others, fifteen in all", () => {
  test("each launchpad's top five when every launchpad has five", () => {
    const all = [
      ...Array.from({ length: 8 }, (_, i) => runner("solana", `S${i}`, 1_000_000 - i)),
      ...Array.from({ length: 7 }, (_, i) => runner("robinhood", `R${i}`, 50_000 - i)),
      ...Array.from({ length: 9 }, (_, i) => runner("elysium", `E${i}`, 500_000 - i)),
    ];
    const picked = pickRunners(all);
    expect(picked).toHaveLength(15);
    expect(picked.map((r) => r.stem)).toEqual(["S0", "S1", "S2", "S3", "S4", "E0", "E1", "E2", "E3", "E4", "R0", "R1", "R2", "R3", "R4"]);
  });

  test("a launchpad with two gives its three places to the next highest of the others", () => {
    const all = [
      ...Array.from({ length: 8 }, (_, i) => runner("solana", `S${i}`, 1_000_000 - i * 10)),
      runner("robinhood", "R0", 60_000),
      runner("robinhood", "R1", 40_000),
      ...Array.from({ length: 9 }, (_, i) => runner("elysium", `E${i}`, 999_995 - i * 10)),
    ];
    const picked = pickRunners(all);
    expect(picked).toHaveLength(15);
    expect(picked.filter((r) => r.origin === "robinhood").map((r) => r.stem)).toEqual(["R0", "R1"]);
    // the three spare places: S5, E5 and S6 (999,950, 999,945 and 999,940)
    expect(picked.filter((r) => r.origin === "solana")).toHaveLength(7);
    expect(picked.filter((r) => r.origin === "elysium")).toHaveLength(6);
    expect(picked.slice(0, 2).map((r) => r.stem)).toEqual(["S0", "E0"]);
  });

  test("fewer than fifteen eligible lists them all; a coin counts once", () => {
    const all = [runner("solana", "A", 10, "same"), runner("solana", "A2", 5, "same"), runner("elysium", "B", 7)];
    expect(pickRunners(all).map((r) => r.stem)).toEqual(["A", "B"]);
    expect(pickRunners(all, 1, 1).map((r) => r.stem)).toEqual(["A"]);
  });
});

describe("GeckoTerminal's answer", () => {
  const body = {
    data: [
      { id: "solana_P1", attributes: { address: "P1", name: "AAA / SOL", volume_usd: { h24: "123.5" } }, relationships: { base_token: { data: { id: "solana_M1" } }, quote_token: { data: { id: `solana_${WSOL.mint}` } }, dex: { data: { id: "pumpswap" } } } },
      { id: "solana_P2", attributes: { address: "P2", name: "BBB / USDC", volume_usd: { h24: null } }, relationships: {} },
    ],
  };

  test("parses a page in its order, tokens without the network prefix", () => {
    expect(geckoPools("solana", 2, body)).toEqual([
      { network: "solana", page: 2, position: 1, pool: "P1", name: "AAA / SOL", base: "M1", quote: WSOL.mint, dex: "pumpswap", volumeUsdH24: 123.5 },
      { network: "solana", page: 2, position: 2, pool: "P2", name: "BBB / USDC", base: "", quote: "", dex: "", volumeUsdH24: 0 },
    ]);
    expect(() => geckoPools("solana", 1, { errors: [] })).toThrow("no data list");
  });

  test("reads pages 1 to 5 of each network at duration 24h, retrying a 429, and saves every answer", async () => {
    const urls: string[] = [];
    const saved: string[] = [];
    let first429 = true;
    const pools = await readTrending({
      networks: ["solana", "elysium"],
      fetch: async (url) => {
        urls.push(url);
        if (first429) {
          first429 = false;
          return new Response("slow down", { status: 429 });
        }
        return new Response(JSON.stringify(body));
      },
      save: (name) => saved.push(name),
      sleep: async () => {},
    });
    expect(urls).toHaveLength(11);
    expect(urls[1]).toBe("https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=1");
    expect(urls.at(-1)).toBe("https://api.geckoterminal.com/api/v2/networks/elysium/trending_pools?duration=24h&page=5");
    expect(saved).toEqual(["solana-1.json", "solana-2.json", "solana-3.json", "solana-4.json", "solana-5.json", "elysium-1.json", "elysium-2.json", "elysium-3.json", "elysium-4.json", "elysium-5.json"]);
    expect(pools).toHaveLength(20);
  });
});

describe("classify: refusals before any read", () => {
  const deps = { sources: { solana: null, robinhood: null, pons: null }, elysium: null, T: 1_800_000_000 };
  const pool = (o: Partial<GeckoPool>): GeckoPool => ({ network: "solana", page: 1, position: 1, pool: "", name: "", base: "", quote: "", dex: "", volumeUsdH24: 1, ...o });
  const mint = "daKZvBEvEvtnX5nhHjoNiuSTWQu5EFWBEJDPkZnm7or";

  test("Solana: not in WSOL, or not pump.fun's graduation pool of the coin", async () => {
    expect(await classify(pool({ pool: "x", base: mint, quote: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }), deps)).toEqual({ refused: "not quoted in wrapped SOL" });
    expect(await classify(pool({ pool: "11111111111111111111111111111111", base: mint, quote: WSOL.mint }), deps)).toEqual({ refused: "not pump.fun's graduation pool of its coin in WSOL" });
    // the canonical pool goes on to the chain's own reads (none here)
    expect(await classify(pool({ pool: pumpswapCanonical(mint, WSOL.mint).pool, base: mint, quote: WSOL.mint }), deps)).toEqual({ refused: "this run reads no Solana" });
  });

  test("Robinhood Chain and Elysium: only v4 pools; Montra only on a coin's launch key in native HYPE", async () => {
    expect(await classify(pool({ network: "robinhood", pool: "0x1234" }), deps)).toEqual({ refused: "not a Uniswap v4 pool (a Pons V2 coin's pool is one)" });
    const coin = "0x597E37295E8Ee74d55969def5007dD5Afb3A6b2a";
    const other = `0x${"ab".repeat(32)}`;
    expect(await classify(pool({ network: "elysium", pool: other, base: coin, quote: "0x0000000000000000000000000000000000000000" }), { ...deps, elysium: { call: async () => Promise.reject(new Error("no read")) } })).toEqual({ refused: "not a coin's Montra launch pool in native HYPE" });
    expect(await classify(pool({ network: "elysium", pool: poolId(montraLaunchKey(coin)), base: coin }), deps)).toEqual({ refused: "this run reads no Elysium" });
  });
});

test("planText names each runner and the count per launchpad", () => {
  const lines = planText({ rule: "", readAt: "2026-12-01T12:00:00.000Z", T: 0, networks: ["solana", "robinhood", "elysium"], per: 5, total: 15, runners: [runner("solana", "AAA", 1234.4), runner("elysium", "BBB", 99)], refused: [], answers: [] });
  expect(lines[0]).toContain("2 runners");
  expect(lines[1]).toContain('Pump.fun AAA');
  expect(lines[1]).toContain('pool feed "AAA / SOL"');
  expect(lines.at(-1)).toBe("by launchpad: Pump.fun 1, Pons 0, Montra 1; 0 pools refused");
});
