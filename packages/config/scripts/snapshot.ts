// Rebuilds the Chainlink feed table (src/rh-chainlink.ts) and the stock-token table (src/rh-stocks.ts) from chain 4663
// and two public directories, and checks every hand-written address in src/rh.ts. Read-only: no transaction is sent.
//
//   bun scripts/snapshot.ts          check: exit 1 if the committed tables or addresses no longer match the chain
//   bun scripts/snapshot.ts --write  rewrite both generated files; nothing is written if any problem was found
//
// Sources: the StockFactory's Deployed events and each token's own getters; Chainlink's directory for this chain;
// api.robinhood.com/rhj/assets for which tokens Robinhood lists. Both directories are untrusted: every field used is
// checked first, every address in them is re-read on chain, and the generated files hold only JSON literals (q below).
// RPC: $RH_RPC_URL if set (never printed), else the official endpoint.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeEventLog, getAddress, keccak256, parseAbi, toEventSelector, type Hex } from "viem";
import * as rh from "../src/rh";
import { CHAINLINK, INFRA, PONS, STOCKS, TOKENS, UNISWAP, type Address } from "../src/rh";
import type { ChainlinkFeed, FeedClass } from "../src/rh-chainlink";
import type { StockToken } from "../src/rh-stocks";
import { ALWAYS_ON_NAME, collectAddresses, readDirectory, row, q, show } from "./checks";
import { endpoint, getJson, multiRead, rpc, type Read } from "./lib";

const write = process.argv.includes("--write");
const e = endpoint();
const problems: string[] = [];
const ZERO: Address = "0x0000000000000000000000000000000000000000";

const head = await rpc<{ number: Hex; timestamp: Hex }>(e, "eth_getBlockByNumber", ["latest", false]);
const blockNumber = parseInt(head.number, 16);
const blockTime = parseInt(head.timestamp, 16);
if (!Number.isSafeInteger(blockNumber) || !Number.isSafeInteger(blockTime)) throw new Error(`unexpected head block ${show(head)}`);
const block: Hex = `0x${blockNumber.toString(16)}`;
const at = new Date(blockTime * 1000).toISOString();
console.log(`chain 4663 via ${e.name}, block ${blockNumber} (${at})`);

// ---- stock tokens -------------------------------------------------------------------------------------------------
const DEPLOYED = parseAbi(["event Deployed(bytes32 indexed uid, address stock, string name, string symbol)"]);
const deployedTopic = toEventSelector(DEPLOYED[0]);
const deployed: { uid: Hex; stock: Address }[] = [];
const WINDOW = 9_999_999; // the official endpoint serves <= 10M blocks per query for one address
for (let from = STOCKS.factoryStartBlock; from <= blockNumber; from += WINDOW) {
  const to = Math.min(from + WINDOW - 1, blockNumber);
  const logs = await rpc<{ data: Hex; topics: [Hex, ...Hex[]] }[]>(e, "eth_getLogs", [
    { address: STOCKS.factory, topics: [deployedTopic], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` },
  ]);
  for (const log of logs) {
    const { args } = decodeEventLog({ abi: DEPLOYED, data: log.data, topics: log.topics });
    deployed.push({ uid: args.uid, stock: getAddress(args.stock) });
  }
}
const tokenReads: Read[] = deployed.flatMap((d) => [
  { to: d.stock, sig: "symbol() view returns (string)" },
  { to: d.stock, sig: "name() view returns (string)" },
  { to: d.stock, sig: "uid() view returns (bytes32)" },
  { to: d.stock, sig: "ACCESS_CONTROLLED_REGISTRY() view returns (address)" },
  { to: d.stock, sig: "decimals() view returns (uint8)" },
]);
const tokenRes = await multiRead(e, tokenReads, block);
type Asset = { id: string; status: string; deployments: { contractAddress: string; chainId: number }[] };
let listedUids: Set<string> | null = null;
try {
  const api = await getJson<{ assets: Asset[] }>(STOCKS.assetsApi);
  listedUids = new Set(
    api.assets
      .filter((a) => a.status === "ASSET_STATUS_ACTIVE" && a.deployments.some((d) => d.chainId === 4663))
      .map((a) => a.id.toLowerCase()),
  );
} catch (err) {
  problems.push(`stock assets API unreachable or malformed (${(err as Error).message}); "listed" not checked`);
}
const stocks: StockToken[] = deployed.map((d, i) => {
  const [symbol, name, uid, registry, decimals] = tokenRes.slice(i * 5, i * 5 + 5);
  if (!symbol?.ok || !name?.ok || !uid?.ok || !registry?.ok || !decimals?.ok) problems.push(`stock ${d.stock}: a getter reverted`);
  if (uid?.ok && (uid.value as string).toLowerCase() !== d.uid.toLowerCase()) problems.push(`stock ${d.stock}: uid() differs from its Deployed event`);
  if (registry?.ok && getAddress(registry.value as string) !== STOCKS.registry) problems.push(`stock ${d.stock}: registry is not STOCKS.registry`);
  if (decimals?.ok && Number(decimals.value) !== STOCKS.decimals) problems.push(`stock ${d.stock}: decimals ${decimals.value}`);
  return {
    symbol: String(symbol?.value ?? ""),
    name: String(name?.value ?? ""),
    address: d.stock,
    uid: d.uid,
    listed: listedUids ? listedUids.has(d.uid.toLowerCase()) : false,
  };
});
stocks.sort((a, b) => a.symbol.localeCompare(b.symbol));
const bySymbol = new Map(stocks.map((s) => [s.symbol, s]));
if (bySymbol.size !== stocks.length) problems.push("two stock tokens share a symbol");

// ---- Chainlink feeds: the directory checked field by field (scripts/checks.ts), then every proxy re-read on chain ---
const dir = readDirectory(await getJson<unknown>(CHAINLINK.directory), problems);
const PROXY_SIGS = [
  "description() view returns (string)",
  "decimals() view returns (uint8)",
  "aggregator() view returns (address)",
  "owner() view returns (address)",
  "phaseId() view returns (uint16)",
  "latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
];
const SVR_SIGS = ["description() view returns (string)", "aggregator() view returns (address)", "owner() view returns (address)"];
const feedReads: Read[] = dir.flatMap((f) => {
  const svr = f.svrProxy;
  return [...PROXY_SIGS.map((sig) => ({ to: f.proxy, sig })), ...(svr ? SVR_SIGS.map((sig) => ({ to: svr, sig })) : [])];
});
const feedRes = await multiRead(e, feedReads, block);
/**
 * Hours a feed may go without a new round. The longest gaps over each feed's last 250 rounds (2026-11-04) were 96 h for
 * equity feeds (a holiday weekend; an early close before a Friday holiday can run longer) and 24 h, the heartbeat, for
 * every other class. Both limits add a margin.
 */
const MAX_ROUND_AGE_H = { equity: 120, other: 25 } as const;
let cursor = 0;
const take = (n: number) => {
  const r = feedRes.slice(cursor, cursor + n);
  cursor += n;
  return r;
};
const feeds: ChainlinkFeed[] = dir.map((f) => {
  const [desc, dec, agg, owner, phase, round] = take(PROXY_SIGS.length);
  const svr = f.svrProxy ? take(SVR_SIGS.length) : null;
  const proxy = f.proxy;
  if (![desc, dec, agg, owner, phase, round].every((r) => r?.ok)) problems.push(`feed ${proxy}: a getter reverted`);
  const description = String(desc?.value ?? "");
  const aggregator = agg?.ok ? getAddress(String(agg.value)) : ZERO;
  if (dec?.ok && Number(dec.value) !== f.decimals) problems.push(`feed ${proxy}: decimals ${dec.value} on chain, ${f.decimals} in the directory`);
  if (owner?.ok && getAddress(String(owner.value)) !== CHAINLINK.proxyOwner) problems.push(`feed ${proxy}: unexpected proxy owner`);
  if (svr) {
    const [svrDesc, svrAgg, svrOwner] = svr;
    if (!svrDesc?.ok || String(svrDesc.value) !== description) problems.push(`feed ${proxy}: SVR proxy description differs`);
    if (!svrAgg?.ok || getAddress(String(svrAgg.value)) !== aggregator) problems.push(`feed ${proxy}: SVR proxy reads a different aggregator`);
    if (!svrOwner?.ok || getAddress(String(svrOwner.value)) !== CHAINLINK.proxyOwner) problems.push(`feed ${proxy}: unexpected SVR proxy owner`);
  }
  // Chainlink's around-the-clock stock feeds read "Robinhood TSLA (24/7)": the stock's own token, keyed TSLA247 so its
  // side tokens (TSLA247UP, TSLA247DN) never collide with the 24/5 feed's
  const always = f.alwaysOn ? ALWAYS_ON_NAME.exec(description.trim()) : null;
  if (f.alwaysOn && !always) problems.push(`feed ${proxy}: the directory names an around-the-clock stock feed, the proxy says ${show(description)}`);
  const m = always ? null : /^(?:Robinhood\s+)?(.+?)\s*(?:\/|-)\s*([A-Za-z]+)(\s+Exchange Rate)?$/.exec(description.trim());
  if (!m && !always) problems.push(`feed ${proxy}: cannot parse description ${show(description)}`);
  else if (m && Boolean(m[3]) !== f.rate) problems.push(`feed ${proxy}: the directory's attributeType and description ${show(description)} disagree on "exchange rate"`);
  const equity = f.marketHours === "us_equities_24/5";
  let base = (always?.[1] ?? m?.[1] ?? description).toUpperCase();
  const quote = always ? "USD" : (m?.[2] ?? "").toUpperCase();
  if (equity && base.startsWith("RH") && bySymbol.has(base.slice(2))) base = base.slice(2);
  const key = always ? `${base}247` : quote === "USD" ? base : `${base}/${quote}`;
  // The class comes from the directory's fields. The directory has no commodity label (it calls GLD "Crypto / Pegged
  // Asset"), so a round-the-clock feed for a Robinhood stock token is classed commodity; Chainlink's around-the-clock
  // stock feeds are equities whose market hours are 24/7.
  const cls: FeedClass = equity || always ? "equity" : f.rate ? "exchange-rate" : f.stable ? "stablecoin" : bySymbol.has(base) ? "commodity" : "crypto";
  const token = cls === "equity" || cls === "commodity" ? (bySymbol.get(base)?.address ?? null) : null;
  if (cls === "equity" && !token) problems.push(`feed ${key}: no stock token with that symbol`);
  if (round?.ok) {
    const [, answer, , updatedAt] = round.value as readonly bigint[];
    const ageH = (blockTime - Number(updatedAt)) / 3600;
    const limit = equity ? MAX_ROUND_AGE_H.equity : MAX_ROUND_AGE_H.other;
    if (!(answer! > 0n)) problems.push(`feed ${key}: latest answer ${answer} is not positive`);
    if (ageH > limit) problems.push(`feed ${key}: latest round is ${ageH.toFixed(1)} h old, over the ${limit} h limit for its class`);
  }
  return {
    key,
    description,
    proxy,
    svrProxy: f.svrProxy,
    aggregator,
    phase: phase?.ok ? Number(phase.value) : 0,
    decimals: dec?.ok ? Number(dec.value) : 0,
    class: cls,
    marketHours: f.marketHours,
    heartbeat: f.heartbeat,
    deviationPct: f.threshold,
    token,
    since: 0,
  };
});
// when each feed began: its first round (phase 1, round 1), read through the proxy. A feed younger than the 30 clean
// days of core.md §7.4 cannot list yet (rh.ts launchFeedsAt)
const firstRounds = await multiRead(e, feeds.map((f) => ({ to: f.proxy, sig: "getRoundData(uint80) view returns (uint80, int256, uint256, uint256, uint80)", args: [(1n << 64n) | 1n] })), block);
feeds.forEach((f, i) => {
  const r = firstRounds[i];
  const at = r?.ok ? Number((r.value as readonly bigint[])[3]) : 0;
  if (!(at > 0)) problems.push(`feed ${f.key}: its first round could not be read`);
  (f as { since: number }).since = at;
});
feeds.sort((a, b) => a.class.localeCompare(b.class) || a.key.localeCompare(b.key));
if (new Set(feeds.map((f) => f.key)).size !== feeds.length) problems.push("two feeds share a key");
if (!feeds.some((f) => f.proxy === CHAINLINK.ethUsd && f.key === "ETH")) problems.push("CHAINLINK.ethUsd is not the ETH/USD proxy");
// A new aggregator behind a proxy starts a new phase: the proxy owner re-pointed the feed. --write accepts it.
const committedFeeds = new Map<string, Partial<ChainlinkFeed>>(rh.CHAINLINK_FEEDS.map((f) => [f.proxy, f]));
for (const f of feeds) {
  const old = committedFeeds.get(f.proxy);
  if (!old || old.phase === undefined || (old.phase === f.phase && old.aggregator === f.aggregator)) continue;
  const change = `feed ${f.key}: phase ${old.phase} -> ${f.phase}, aggregator ${old.aggregator} -> ${f.aggregator}`;
  if (write) console.log(`note: ${change}`);
  else problems.push(`${change} (the proxy owner switched aggregators)`);
}

// ---- every feed proxy runs Chainlink's one proxy code (CHAINLINK.proxyCodeHash) ------------------------------------------
for (const f of feeds) {
  const code = await rpc<Hex>(e, "eth_getCode", [f.proxy, block]);
  if (keccak256(code) !== CHAINLINK.proxyCodeHash) problems.push(`feed ${f.key}: the proxy's code hash is not CHAINLINK.proxyCodeHash`);
}

// ---- hand-written addresses: code, and the periphery's wiring --------------------------------------------------------
const NO_CODE = new Set<string>([TOKENS.eth, rh.ARBITRUM.arbSys].map((a) => a.toLowerCase()));
const accounts = new Set<string>(); // owners and operators may be EOAs
const handWritten = collectAddresses(
  // CHAINLINK.proxyCodeHash is a 32-byte hash, checked against every proxy above, not an address
  { ARBITRUM: rh.ARBITRUM, TOKENS: rh.TOKENS, UNISWAP: rh.UNISWAP, PONS: rh.PONS, PONS_V2_POOLS: rh.PONS_V2_POOLS, INFRA: rh.INFRA, CHAINLINK: { ...rh.CHAINLINK, proxyCodeHash: null }, STOCKS: rh.STOCKS },
  "rh",
  problems,
).filter(([path, a]) => {
  if (/\.(owner|proxyOwner|feeSweepOperator|protocolFeeRecipient)$/.test(path)) return void accounts.add(a), false;
  return !NO_CODE.has(a.toLowerCase());
});
for (const [path, address] of handWritten) {
  const code = await rpc<Hex>(e, "eth_getCode", [address, block]);
  if (code === "0x") problems.push(`${path} ${address}: no code`);
}
const wiring: [string, Read, string][] = [
  ["v3 NPM factory", { to: UNISWAP.v3.nonfungiblePositionManager, sig: "factory() view returns (address)" }, UNISWAP.v3.factory],
  ["v3 NPM WETH9", { to: UNISWAP.v3.nonfungiblePositionManager, sig: "WETH9() view returns (address)" }, TOKENS.weth],
  ["SwapRouter02 factory", { to: UNISWAP.v3.swapRouter02, sig: "factory() view returns (address)" }, UNISWAP.v3.factory],
  ["SwapRouter02 factoryV2", { to: UNISWAP.v3.swapRouter02, sig: "factoryV2() view returns (address)" }, UNISWAP.v2.factory],
  ["SwapRouter02 positionManager", { to: UNISWAP.v3.swapRouter02, sig: "positionManager() view returns (address)" }, UNISWAP.v3.nonfungiblePositionManager],
  ["QuoterV2 factory", { to: UNISWAP.v3.quoterV2, sig: "factory() view returns (address)" }, UNISWAP.v3.factory],
  ["V2 router factory", { to: UNISWAP.v2.router02, sig: "factory() view returns (address)" }, UNISWAP.v2.factory],
  ["V2 router WETH", { to: UNISWAP.v2.router02, sig: "WETH() view returns (address)" }, TOKENS.weth],
  ["v4 PositionManager poolManager", { to: UNISWAP.v4.positionManager, sig: "poolManager() view returns (address)" }, UNISWAP.v4.poolManager],
  ["v4 StateView poolManager", { to: UNISWAP.v4.stateView, sig: "poolManager() view returns (address)" }, UNISWAP.v4.poolManager],
  ["v4 Quoter poolManager", { to: UNISWAP.v4.quoter, sig: "poolManager() view returns (address)" }, UNISWAP.v4.poolManager],
  ["UniversalRouter poolManager", { to: UNISWAP.v4.universalRouter, sig: "poolManager() view returns (address)" }, UNISWAP.v4.poolManager],
  ["UniversalRouter 2.1.2 poolManager", { to: UNISWAP.v4.universalRouterV212, sig: "poolManager() view returns (address)" }, UNISWAP.v4.poolManager],
  ["PONS pool = PONS.liquidityPool()", { to: PONS.token, sig: "liquidityPool() view returns (address)" }, PONS.tokenPool],
  ["Pons V1 active locker", { to: PONS.v1.activeFactory, sig: "locker() view returns (address)" }, PONS.v1.lockers[0]],
  ["Pons V1 legacy locker", { to: PONS.v1.legacyFactory, sig: "locker() view returns (address)" }, PONS.v1.lockers[1]],
  ...PONS.v2.stacks.flatMap((s, i): [string, Read, string][] => [
    [`Pons V2 stack ${i} hook`, { to: s.factory, sig: "memeHook() view returns (address)" }, s.hook],
    [`Pons V2 stack ${i} locker`, { to: s.factory, sig: "locker() view returns (address)" }, s.locker],
    [`Pons V2 stack ${i} feeEscrow`, { to: s.factory, sig: "feeEscrow() view returns (address)" }, s.feeEscrow],
    [`Pons V2 stack ${i} buybackVault`, { to: s.factory, sig: "buybackVault() view returns (address)" }, s.buybackVault],
    [`Pons V2 stack ${i} launchDeployer`, { to: s.factory, sig: "launchDeployer() view returns (address)" }, s.launchDeployer],
    [`Pons V2 stack ${i} graduationExecutor`, { to: s.factory, sig: "graduationExecutor() view returns (address)" }, s.graduationExecutor],
    [`Pons V2 stack ${i} launchForwarder`, { to: s.factory, sig: "launchForwarder() view returns (address)" }, s.launchForwarder],
    [`Pons V2 stack ${i} graduationGuard`, { to: s.factory, sig: "graduationGuard() view returns (address)" }, s.graduationGuard],
    [`Pons V2 stack ${i} owner`, { to: s.factory, sig: "owner() view returns (address)" }, s.owner],
  ]),
  ["Pons V2 operator", { to: PONS.v2.stacks[0].hook, sig: "feeSweepOperator() view returns (address)" }, PONS.v2.stacks[0].feeSweepOperator],
  ["Pons V2 protocol recipient", { to: PONS.v2.stacks[0].hook, sig: "protocolFeeRecipient() view returns (address)" }, PONS.v2.stacks[0].protocolFeeRecipient],
  ["Pons V1 owner", { to: PONS.v1.activeFactory, sig: "owner() view returns (address)" }, PONS.v1.owner],
  ["Multicall3 sanity", { to: INFRA.multicall3, sig: "getChainId() view returns (uint256)" }, "4663"],
];
const wiringRes = await multiRead(e, wiring.map((w) => w[1]), block);
wiring.forEach(([label, , expected], i) => {
  const r = wiringRes[i]!;
  const got = r.ok ? String(r.value) : "reverted";
  if (got.toLowerCase() !== expected.toLowerCase()) problems.push(`${label}: ${got}, expected ${expected}`);
});

// ---- write or compare: every generated value goes through q() or row() (scripts/checks.ts) ----------------------------
const header = "// Generated by packages/config/scripts/snapshot.ts. Do not edit by hand.\n";
const feedFile =
  header +
  `// Chainlink feeds on chain 4663: Chainlink's directory, each proxy re-read on chain (description, decimals,
// aggregator, phaseId, owner, latest round) at block ${blockNumber} (${at}). heartbeat and deviationPct
// are the directory's figures and are not checked on chain. svrProxy reads the same aggregator as proxy. Equity prices
// already include the token's uiMultiplier; token is the Robinhood stock token with the same symbol. A key ending in 247
// is Chainlink's around-the-clock feed for that stock ("Robinhood TSLA (24/7)": market hours 24/7).
import type { Address } from "./rh";

export type FeedClass = "equity" | "commodity" | "crypto" | "stablecoin" | "exchange-rate";
export type MarketHours = "us_equities_24/5" | "24/7";

export type ChainlinkFeed = {
  readonly key: string;
  readonly description: string;
  readonly proxy: Address;
  readonly svrProxy: Address | null;
  /** proxy.aggregator() at the snapshot. The proxy owner can switch it, which starts a new phase. */
  readonly aggregator: Address;
  /** proxy.phaseId() at the snapshot. */
  readonly phase: number;
  readonly decimals: number;
  readonly class: FeedClass;
  readonly marketHours: MarketHours;
  readonly heartbeat: number;
  readonly deviationPct: number;
  readonly token: Address | null;
  /** When the feed began: its first round's time (unix seconds). */
  readonly since: number;
};

export const CHAINLINK_SNAPSHOT = { block: ${q(blockNumber)}, at: ${q(at)} } as const;

export const CHAINLINK_FEEDS: readonly ChainlinkFeed[] = [
${feeds.map(row).join("\n")}
];
`;
const stockFile =
  header +
  `// Robinhood stock tokens: every Deployed event of STOCKS.factory up to block ${blockNumber} (${at}), with the
// token's current symbol() and name(). listed: the token's uid is an active chain-4663 asset in STOCKS.assetsApi.
// New tokens keep arriving; services follow the factory's Deployed events rather than this snapshot.
import type { Address } from "./rh";

export type StockToken = {
  readonly symbol: string;
  readonly name: string;
  readonly address: Address;
  readonly uid: \`0x\${string}\`;
  readonly listed: boolean;
};

export const STOCKS_SNAPSHOT = { block: ${q(blockNumber)}, at: ${q(at)} } as const;

export const STOCK_TOKENS: readonly StockToken[] = [
${stocks.map(row).join("\n")}
];
`;
console.log(`${stocks.length} stock tokens (${stocks.filter((s) => s.listed).length} listed), ${feeds.length} feeds, ${handWritten.length} hand-written contract addresses, ${wiring.length} wiring checks, ${accounts.size} owner/operator accounts`);
if (!write) {
  const strip = (x: unknown) => JSON.stringify(x);
  if (strip(rh.CHAINLINK_FEEDS) !== strip(feeds)) problems.push("src/rh-chainlink.ts differs from the chain and directory (run with --write)");
  const committed = rh.STOCK_TOKENS.map((s) => (listedUids ? s : { ...s, listed: false }));
  if (strip(committed) !== strip(stocks)) problems.push("src/rh-stocks.ts differs from the chain (run with --write)");
}
for (const p of problems) console.log(`problem: ${p}`);
if (problems.length) {
  if (write) console.log("nothing written: fix the problems above, then run --write again");
  process.exit(1);
}
if (write) {
  writeFileSync(fileURLToPath(new URL("../src/rh-chainlink.ts", import.meta.url)), feedFile);
  writeFileSync(fileURLToPath(new URL("../src/rh-stocks.ts", import.meta.url)), stockFile);
  console.log("wrote src/rh-chainlink.ts and src/rh-stocks.ts");
}
console.log("ok");
