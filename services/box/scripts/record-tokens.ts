// Records the fixtures test/tokens.test.ts replays (test/fixtures/tokens.json): GeckoTerminal's and DexScreener's
// answers for the calls /api/search and /api/runners make, and every on-chain read they make, from Robinhood Chain
// mainnet through the official RPC. Read-only and keyless; paced under each host's limit. The default test run never
// calls out: it serves these.
//
//   bun scripts/record-tokens.ts
//
// HTTP bodies are trimmed to the fields the parsers read. Calls are keyed `<target>:<calldata>`.

import { MAINNET } from "@sagitta/config";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { Memo } from "../src/api/memo";
import { createLogger } from "../src/log";
import { SagittaApi } from "../src/sagitta/context";
import { classify, dsRows, multicallReader, TokenService, upstreams, type Reader } from "../src/sagitta/tokens";
import { FIXTURE_SEARCHES, fixtureCatalog } from "../test/tokens-fixture";

const OUT = new URL("../test/fixtures/tokens.json", import.meta.url);
const UA = "sagitta-box/fixtures (+https://sagitta.broker)";

const keep = (o: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
const h24 = (x: unknown) => ({ h24: (x as Record<string, unknown> | undefined)?.h24 ?? null });

/** Only what gtPoolRows, gtTokenRows and dsRows read. */
function trim(url: string, body: unknown): unknown {
  const b = body as Record<string, unknown[] | undefined>;
  if (url.includes("dexscreener")) {
    return {
      pairs: ((b.pairs ?? []) as Record<string, unknown>[])
        .filter((p) => p.chainId === "robinhood")
        .map((p) => ({
          ...keep(p, ["chainId", "pairAddress", "priceUsd", "marketCap", "fdv"]),
          baseToken: keep(p.baseToken as Record<string, unknown>, ["address", "symbol", "name"]),
          quoteToken: keep(p.quoteToken as Record<string, unknown>, ["address", "symbol", "name"]),
          volume: h24(p.volume),
          liquidity: keep((p.liquidity ?? {}) as Record<string, unknown>, ["usd"]),
          priceChange: h24(p.priceChange),
          info: keep((p.info ?? {}) as Record<string, unknown>, ["imageUrl"]),
        })),
    };
  }
  const attrs = (x: Record<string, unknown>, k: readonly string[]) => keep((x.attributes ?? {}) as Record<string, unknown>, k);
  const data = ((b.data ?? []) as Record<string, unknown>[]).map((d) => {
    const a = (d.attributes ?? {}) as Record<string, unknown>;
    const { dex: _dex, network: _net, ...relationships } = (d.relationships ?? {}) as Record<string, unknown>;
    const base = { id: d.id, type: d.type, relationships };
    if (d.type === "token")
      return { ...base, attributes: { ...attrs(d, ["address", "symbol", "name", "image_url", "price_usd", "market_cap_usd", "fdv_usd", "total_reserve_in_usd"]), volume_usd: h24(a.volume_usd) } };
    return {
      ...base,
      attributes: {
        ...attrs(d, ["address", "name", "base_token_price_usd", "quote_token_price_usd", "market_cap_usd", "fdv_usd", "reserve_in_usd"]),
        volume_usd: h24(a.volume_usd),
        price_change_percentage: h24(a.price_change_percentage),
      },
    };
  });
  const included = ((b.included ?? []) as Record<string, unknown>[]).map((d) =>
    d.type === "token"
      ? { id: d.id, type: d.type, attributes: attrs(d, ["address", "symbol", "name", "image_url"]) }
      : { id: d.id, type: d.type, attributes: { ...attrs(d, ["address", "reserve_in_usd"]), price_change_percentage: h24((d.attributes as Record<string, unknown>).price_change_percentage) } },
  );
  return { data, included };
}

const httpBodies: Record<string, unknown> = {};
let last = 0;
const pacedFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const wait = last + 2_500 - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    last = Date.now();
    const r = await fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), "user-agent": UA } });
    const body = await r.json();
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    httpBodies[url] = trim(url, body);
    return new Response(JSON.stringify(httpBodies[url]), { status: 200, headers: { "content-type": "application/json" } });
  },
  { preconnect: () => {} },
) as typeof fetch;

const client = createPublicClient({ transport: http(MAINNET.publicRpc, { fetchOptions: { headers: { "user-agent": UA } }, retryCount: 3 }) });
const calls: Record<string, Hex | null> = {};
const live = multicallReader((tx) => client.call(tx), "0xcA11bde05977b3631167028862bE2a173976CA11" as Address);
const reader: Reader = async (cs) => {
  const out = await live(cs);
  // a Pons factory's getLaunchedToken struct: only its first word (the token) is read
  cs.forEach((c, i) => (calls[`${c.target.toLowerCase()}:${c.data}`] = c.data.startsWith("0x3cf28b5a") ? (out[i]?.slice(0, 66) as Hex | undefined) ?? null : (out[i] ?? null)));
  await Bun.sleep(600);
  return out;
};

const api = new SagittaApi({ db: () => null, deployment: null, chainId: MAINNET.id, client: null, memo: new Memo(), log: createLogger({ level: "error", sink: () => {} }) });
const svc = new TokenService(api, { upstreams: upstreams(pacedFetch), reader, catalog: fixtureCatalog() });

const runners = await svc.runners(null);
console.log(`runners: ${runners.runners.length}${runners.error ? ` (error: ${runners.error})` : ""}`);
for (const r of runners.runners) console.log(`  ${r.badge.padEnd(6)} ${r.symbol.padEnd(10)} ${r.mint} ${r.listable ? `pool ${r.listable.id}` : r.feed ? `feed ${r.feed}` : (r.reason ?? "")}`);
for (const q of FIXTURE_SEARCHES) {
  const s = await svc.search(q, null);
  console.log(`search ${q}: ${s.tokens.map((t) => `${t.symbol}(${t.category}${t.launchpad ? ",launchpad" : ""}${t.verified ? "" : ",unverified"})`).join(" ")}${s.error ? ` error: ${s.error}` : ""}`);
}
// DexScreener for the fallback test, whatever GeckoTerminal said, and the chain's answers for its tokens
const q0 = FIXTURE_SEARCHES[0]!;
const dsBody = await (await pacedFetch(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q0)}`)).json();
const dsTokens = dsRows(dsBody, q0).map((r) => r.address);
await classify(reader, fixtureCatalog(), dsTokens);
console.log(`dexscreener ${q0}: ${dsTokens.length} token rows`);

await Bun.write(OUT, `${JSON.stringify({ recorded_at: new Date().toISOString(), chain_id: MAINNET.id, http: httpBodies, calls }, null, 1)}\n`);
console.log(`wrote ${OUT.pathname}: ${Object.keys(httpBodies).length} bodies, ${Object.keys(calls).length} calls`);
