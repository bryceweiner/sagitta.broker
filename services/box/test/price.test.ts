// GET /api/price on Elysium (shared decision 1): the record's HYPE/USD display feed read live (latestRoundData), its
// answer at 8 decimals as USD per HYPE; null once its newest round was observed more than 2 h ago, and before its
// first round; 502 when the feed cannot be read. The wallets board and the portfolio price their USD figures with it,
// and stay up (USD null) without one.
import { describe, expect, test } from "bun:test";
import { PriceResponse, routes, WalletsResponse } from "@sagitta/api-types";
import { ELYSIUM_HYPE_USD } from "@sagitta/config/elysium";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/log";
import { type ApiClient, SagittaApi } from "../src/sagitta/context";
import { sagittaApi, sagittaRoutes } from "../src/sagitta/module";
import { hypeUsdOrNull } from "../src/sagitta/reads";
import { ELY, elysiumRecord } from "./elysium-record";

const quiet = createLogger({ level: "error", sink: () => {} });
const NOW_S = 1_795_861_277;

/** A client whose HYPE/USD feed answers `round` (roundId, answer, startedAt, updatedAt, answeredInRound), or throws. */
function clientOf(round: readonly [bigint, bigint, bigint, bigint, bigint] | "fail", seen: string[] = []): ApiClient {
  return {
    readContract: (async (p: { address: string; functionName: string }) => {
      seen.push(`${p.address.toLowerCase()}:${p.functionName}`);
      if (round === "fail") throw new Error("rate limited");
      return round;
    }) as never,
    multicall: (async () => []) as never,
    getBlockNumber: (async () => 1n) as never,
    call: (async () => ({ data: "0x" })) as never,
    getBalance: (async () => 0n) as never,
  };
}

function api(client: ApiClient | null, feed: { feed: `0x${string}`; decimals: number; staleS: number | null } | null = { feed: ELY.hypeUsd, decimals: 8, staleS: ELYSIUM_HYPE_USD.staleS }) {
  return new SagittaApi({ db: () => null, deployment: null, chainId: 99_801, client, memo: new Memo(), hypeUsd: feed, now: () => NOW_S * 1000, log: quiet });
}

async function get(a: SagittaApi, path: string) {
  const router = new Router(quiet);
  sagittaRoutes(router, a);
  const res = await router.handle(new Request(`http://box${path}`), "127.0.0.1");
  return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as unknown };
}

// 62.8635 USD per HYPE (Hyperliquid's HYPE mid recorded on 2026-11-28) at the feed's 8 decimals
const ANSWER = 6_286_350_000n;
const round = (observedAt: number): readonly [bigint, bigint, bigint, bigint, bigint] => [(1n << 64n) | 7n, ANSWER, BigInt(observedAt), BigInt(observedAt + 4), 0n];

describe("GET /api/price: USD per HYPE from the HYPE/USD display feed", () => {
  test("a fresh round: its answer at 8 decimals, observed at its startedAt", async () => {
    const seen: string[] = [];
    const r = await get(api(clientOf(round(NOW_S - 30), seen)), "/api/price");
    expect(r.status).toBe(200);
    expect(r.cache).toBe(routes.getPrice.cache);
    expect(PriceResponse.parse(r.body)).toEqual({ hypeUsd: 62.8635, at: (NOW_S - 30) * 1000 });
    // the record's HYPE/USD feed, and nothing else
    expect(seen).toEqual([`${ELY.hypeUsd.toLowerCase()}:latestRoundData`]);
  });

  test("older than 2 h: null, with the round's time; exactly 2 h still serves", async () => {
    expect(PriceResponse.parse((await get(api(clientOf(round(NOW_S - 7_201))), "/api/price")).body)).toEqual({ hypeUsd: null, at: (NOW_S - 7_201) * 1000 });
    expect(PriceResponse.parse((await get(api(clientOf(round(NOW_S - 7_200))), "/api/price")).body)).toEqual({ hypeUsd: 62.8635, at: (NOW_S - 7_200) * 1000 });
  });

  test("before the first round (zeros past the latest): null", async () => {
    expect(PriceResponse.parse((await get(api(clientOf([0n, 0n, 0n, 0n, 0n])), "/api/price")).body)).toEqual({ hypeUsd: null, at: null });
  });

  test("a round read before the reads fail still turns null once it is 2 h old: the limit holds for what the memo serves", async () => {
    let now = NOW_S * 1000;
    let reads = 0;
    const good = clientOf(round(NOW_S - 60));
    const failing: ApiClient = { ...good, readContract: (async (p: never) => (++reads === 1 ? good.readContract(p) : Promise.reject(new Error("upstreams failed")))) as never };
    const a = new SagittaApi({ db: () => null, deployment: null, chainId: 99_801, client: failing, memo: new Memo({ now: () => now }), hypeUsd: { feed: ELY.hypeUsd, decimals: 8, staleS: ELYSIUM_HYPE_USD.staleS }, now: () => now, log: quiet });
    expect(PriceResponse.parse((await get(a, "/api/price")).body)).toEqual({ hypeUsd: 62.8635, at: (NOW_S - 60) * 1000 });
    // an hour on, every read failing: the round the memo holds still serves, inside the limit
    now += 3_600_000;
    expect(PriceResponse.parse((await get(a, "/api/price")).body)).toEqual({ hypeUsd: 62.8635, at: (NOW_S - 60) * 1000 });
    // three hours on: the same round, 10,860 s old, is null, with its time, as a stale round read fresh is
    now += 2 * 3_600_000;
    expect(PriceResponse.parse((await get(a, "/api/price")).body)).toEqual({ hypeUsd: null, at: (NOW_S - 60) * 1000 });
    expect(await hypeUsdOrNull(a)).toBeNull();
    expect(reads).toBeGreaterThan(2);
  });

  test("an unreadable feed, or none: 502; hypeUsdOrNull is null either way", async () => {
    for (const a of [api(clientOf("fail")), api(null), api(clientOf(round(NOW_S)), null)]) {
      expect((await get(a, "/api/price")).status).toBe(502);
      expect(await hypeUsdOrNull(a)).toBeNull();
    }
    expect(await hypeUsdOrNull(api(clientOf(round(NOW_S - 60))))).toBe(62.8635);
  });

  test("the wallets board answers without a price: its USD figures null", async () => {
    const r = await get(api(clientOf(round(NOW_S - 9_000))), "/api/leaders");
    expect(r.status).toBe(200);
    expect(WalletsResponse.parse(r.body)).toEqual({ wallets: [] });
  });

  test("the box wires the record's HYPE/USD feed on both networks, 8 decimals, the 2 h stale limit", () => {
    for (const [network, chainId] of [["mainnet", 99_901], ["testnet", 99_801]] as const) {
      const config = loadConfig({ BOX_NETWORK: network }, { elysium: elysiumRecord(chainId) });
      const a = sagittaApi({ config, rpc: {} as never, memo: new Memo(), log: quiet }, () => null);
      expect(a.o.hypeUsd).toEqual({ feed: ELY.hypeUsd, decimals: 8, staleS: 7_200 });
    }
    // no deployed record: no feed, so /api/price answers 502 rather than any other coin's price
    const pending = sagittaApi({ config: loadConfig({}, { elysium: null }), rpc: {} as never, memo: new Memo(), log: quiet }, () => null);
    expect(pending.o.hypeUsd).toBeNull();
  });
});
