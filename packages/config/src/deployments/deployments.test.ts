import { expect, test } from "bun:test";
import { getAddress, toHex } from "viem";
import { scanDir } from "../../scripts/no-testnet";
import { elysiumTestnetMarkers } from "../elysium-testnet";
import { findTestnetMarkers, testnetMarkers, TESTNET, TESTNET_CONTRACTS, TESTNET_HOST } from "../testnet";
import raw from "./46630.json";
import { STAGING_CHAIN_ID, STAGING_DEPLOYMENT, STAGING_START, stagingStartBlock } from "./46630";
import { parseDeployment, type Deployment } from "./types";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

function sample(): Record<string, unknown> {
  return {
    chainId: 46630,
    status: "deployed",
    deployer: A(1),
    weth: A(2),
    core: { timelock: A(3), burnVault: A(4), registry: A(5), marketImpl: A(6), factory: A(7), sideImpl: A(8) },
    governance: { safe: A(9), guardian: A(10), timelockDelay: 300 },
    uniswapV3: {
      factory: A(11),
      nonfungiblePositionManager: A(12),
      swapRouter02: A(13),
      quoterV2: A(14),
      positionDescriptor: A(15),
      nftDescriptor: A(16),
      poolInitCodeHash: H(17),
    },
    feedOwner: A(1),
    requesterGate: A(18),
    coins: [{ symbol: "TSTA", name: "Test Coin A", address: A(19), pool: A(20), fee: 10000, designated: true }],
    feeds: [
      {
        symbol: "ETH",
        description: "ETH / USD",
        feedId: H(21),
        proxy: A(22),
        aggregator: A(23),
        decimals: 8,
        feedClass: "Crypto",
        source: A(24),
      },
    ],
    stocks: { factory: A(25), tokens: [{ symbol: "TSKA", address: A(26), uid: H(27), blocked: true }] },
  };
}

test("the committed testnet record loads: pending, or a full deployment on chain 46630", () => {
  expect(STAGING_CHAIN_ID).toBe(46630);
  expect((raw as { chainId: number }).chainId).toBe(46630);
  if (STAGING_DEPLOYMENT === null) {
    // raw is typed from whichever record is committed; once it is deployed, this branch no longer runs
    expect(raw as unknown).toEqual({ chainId: 46630, status: "pending" });
    return;
  }
  const d: Deployment = STAGING_DEPLOYMENT;
  // every address EIP-55 checksummed, as forge writes them
  const addresses = JSON.stringify(d).match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? [];
  for (const a of addresses) expect(getAddress(a)).toBe(a as `0x${string}`);
  for (const f of d.feeds) expect(f.feedId.toLowerCase()).toBe(`${toHex("SAGITTA.FEED")}${f.proxy.slice(2).toLowerCase()}`);
  expect(d.feeds.map((f) => f.symbol)).toEqual(expect.arrayContaining(["ETH", "BTC"]));
});

test("parseDeployment types a full record and refuses a malformed one", () => {
  const d = parseDeployment(sample(), 46630)!;
  expect(d.core.registry).toBe(A(5));
  expect(d.governance.timelockDelay).toBe(300);
  expect(d.feeds[0]!.feedClass).toBe("Crypto");
  expect(parseDeployment({ chainId: 46630, status: "pending" }, 46630)).toBeNull();
  expect(() => parseDeployment(sample(), 4663)).toThrow(/chainId is not 4663/);
  const bad = (edit: (o: Record<string, any>) => void) => {
    const o = sample() as Record<string, any>;
    edit(o);
    return () => parseDeployment(o, 46630);
  };
  expect(bad((o) => (o.status = "live"))).toThrow(/status/);
  expect(bad((o) => (o.core.registry = "0x1234"))).toThrow(/core.registry/);
  expect(bad((o) => (o.core.factory = `0x${"0".repeat(40)}`))).toThrow(/core.factory/);
  expect(bad((o) => (o.feeds[0].feedClass = "Equity"))).toThrow(/feedClass/);
  expect(bad((o) => (o.coins = []))).toThrow(/coins/);
  expect(bad((o) => (o.governance.timelockDelay = -1))).toThrow(/timelockDelay/);
  expect(bad((o) => (o.stocks.tokens[0].uid = "0x12"))).toThrow(/uid/);
  // version 2 and the quotes are optional (the testnet has no v4) and checked when present
  expect(d.v4).toBeUndefined();
  const v4 = { stateRoots: A(30), oracleImpl: A(31), factory: A(32), sideImpl: A(33), poolManager: A(34), proofFee: "160000000000000" };
  const withV4 = parseDeployment({ ...sample(), v4, quotes: [{ symbol: "USDG", address: A(35) }] }, 46630)!;
  expect(withV4.v4).toEqual(v4);
  expect(withV4.quotes).toEqual([{ symbol: "USDG", address: A(35) }]);
  expect(bad((o) => (o.v4 = { ...v4, factory: "0x12" }))).toThrow(/v4.factory/);
  expect(bad((o) => (o.v4 = { ...v4, proofFee: "0" }))).toThrow(/v4.proofFee/);
  expect(bad((o) => (o.quotes = [{ symbol: "USDG", address: A(0) }]))).toThrow(/quotes\[0\].address/);
  // the testnet's pinned v4 test coins, when present
  expect(d.v4Coins).toBeUndefined();
  const v4Coin = { symbol: "TSTV", name: "Test Coin V", address: A(36), poolId: `0x${"ab".repeat(32)}` as const, oracle: A(37), fee: 10_000, tickSpacing: 200, poolTool: A(38) };
  const withCoins = parseDeployment({ ...sample(), v4, v4Coins: [v4Coin] }, 46630)!;
  expect(withCoins.v4Coins).toEqual([v4Coin]);
  expect(testnetMarkers(withCoins)).toEqual(expect.arrayContaining([A(30), A(31), A(32), A(33), A(36), A(37), A(38)].map((a) => a.toLowerCase())));
  expect(testnetMarkers(withCoins)).not.toContain(A(34).toLowerCase());
  expect(bad((o) => (o.v4Coins = [{ ...v4Coin, poolId: "0x12" }]))).toThrow(/v4Coins\[0\].poolId/);
});

// No production build may carry anything testnet: the package's main entry never reaches the testnet module or a chain
// record, no shipped source imports either, and no build output holds a testnet marker (the chain id, a testnet host,
// testnet WETH or a staging contract).
const ROOT = `${import.meta.dir}/../../../..`;

test("the main entry reaches neither the testnet module nor a deployment record", async () => {
  const seen = new Set<string>();
  const walk = async (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await Bun.file(file).text();
    for (const m of text.matchAll(/(?:import|export)[^"']*from\s+["'](\.[^"']+)["']/g)) {
      const base = new URL(m[1]!, `file://${file}`).pathname;
      const next = [base, `${base}.ts`, `${base}/index.ts`].find((p) => Bun.file(p).size > 0 && !p.endsWith("/"));
      if (next) await walk(next);
    }
  };
  await walk(new URL("../index.ts", `file://${import.meta.dir}/`).pathname);
  const reached = [...seen].map((f) => f.slice(f.indexOf("/src/") + 1));
  expect(reached.some((f) => f.startsWith("src/deployments/"))).toBe(false);
  expect(reached).not.toContain("src/testnet.ts");
  expect(reached).toContain("src/rh.ts");
  // and nothing the main entry exports carries a marker
  const main = await import("../index");
  expect(findTestnetMarkers(JSON.stringify(main, (_, v) => (typeof v === "bigint" ? v.toString() : v)))).toEqual([]);
});

/** The sources that reach a production bundle: the app, the docs site, the OG worker and the packages they import. */
const SHIPPED = ["app/src", "docs/site/src", "services/og/src", "packages/api-types/src", "packages/sdk/src", "packages/tokens/src"];
/**
 * The staging-only sources. The docs site's components render testnet facts only under `astro build --mode staging`
 * (docs/site/src/lib/build-mode.ts), and the production build renders nothing from them. The app's
 * network.staging.ts is bundled only by `vite build --mode staging`, which swaps it in for network.ts (app/vite.config.ts),
 * and nothing imports it by name (checked below). What ships is still checked: check-shipping.ts, no-testnet.ts and
 * app/scripts/check-build.ts read the production dist and fail on any testnet or staging marker.
 */
const STAGING_ONLY = new Set([
  "docs/site/src/components/ChainTable.astro",
  "docs/site/src/components/TestnetContracts.astro",
  "app/src/network.staging.ts",
]);

/**
 * A testnet module or record named as a module specifier (quoted), as an import or a dynamic import names it:
 * Elysium's testnet module and its 99801 record, and Robinhood Chain's testnet module and its 46630 record.
 */
const TESTNET_IMPORT =
  /["']@sagitta\/config\/(?:elysium-testnet|testnet|deployments\/(?:99801|46630))["']|["'][./]*\/(?:elysium-testnet|deployments\/(?:99801|46630))(?:\.json|\.ts)?["']/;

test("no shipped source imports a testnet module or record, Elysium's or Robinhood Chain's, or names a testnet marker", async () => {
  let files = 0;
  const glob = new Bun.Glob("**/*.{ts,tsx,astro,mdx,md,css,json}");
  // both testnets' markers: Elysium's (chain 99801, its endpoints, its WHYPE, the 99801 record's contracts) and RH's
  const markers = [...elysiumTestnetMarkers(), ...testnetMarkers()];
  for (const dir of SHIPPED) for await (const rel of glob.scan({ cwd: `${ROOT}/${dir}` })) {
    const f = `${dir}/${rel}`;
    if (/\.test\.tsx?$/.test(f) || STAGING_ONLY.has(f)) continue;
    files++;
    const text = await Bun.file(`${ROOT}/${f}`).text();
    expect(TESTNET_IMPORT.test(text), f).toBe(false);
    expect(findTestnetMarkers(text, markers), f).toEqual([]);
  }
  expect(files).toBeGreaterThan(50);
  for (const f of STAGING_ONLY) expect(await Bun.file(`${ROOT}/${f}`).exists(), f).toBe(true);
  // the staging network module is the one app file that names the testnet module and its record
  const staging = await Bun.file(`${ROOT}/app/src/network.staging.ts`).text();
  expect(staging).toContain('"@sagitta/config/elysium-testnet"');
  expect(staging).toContain('"@sagitta/config/deployments/99801"');
  // the guard knows both specifiers, and a plain mainnet import is not one
  for (const bad of ['import { X } from "@sagitta/config/elysium-testnet";', 'import r from "../deployments/99801.json";', 'await import("@sagitta/config/testnet")', 'from "@sagitta/config/deployments/46630"']) {
    expect(TESTNET_IMPORT.test(bad), bad).toBe(true);
  }
  for (const ok of ['from "@sagitta/config/elysium"', 'from "@sagitta/config/deployments/99901"']) expect(TESTNET_IMPORT.test(ok), ok).toBe(false);
  // the API document the box serves and the docs render
  expect(findTestnetMarkers(await Bun.file(`${ROOT}/packages/api-types/openapi.json`).text(), markers)).toEqual([]);
});

test("no shipped source imports the app's staging network module by name: only vite --mode staging swaps it in", async () => {
  const glob = new Bun.Glob("**/*.{ts,tsx}");
  for (const dir of SHIPPED) for await (const rel of glob.scan({ cwd: `${ROOT}/${dir}` })) {
    const f = `${dir}/${rel}`;
    if (STAGING_ONLY.has(f)) continue;
    expect(/["'][^"']*network\.staging(?:\.tsx?)?["']/.test(await Bun.file(`${ROOT}/${f}`).text()), f).toBe(false);
  }
  const vite = await Bun.file(`${ROOT}/app/vite.config.ts`).text();
  expect(vite).toContain('new URL("./src/network.staging.ts", import.meta.url)');
});

// The builds run scripts/no-testnet.ts themselves (app and docs `build`); this checks whatever output is on disk.
for (const dir of ["docs/site/dist", "app/dist"]) {
  test.skipIf(!(await Bun.file(`${ROOT}/${dir}/index.html`).exists()))(`the built ${dir} carries no testnet marker`, async () => {
    expect(await scanDir(`${ROOT}/${dir}`)).toEqual([]);
  });
}

test("the markers: chain id, hosts, WETH and every staging contract, matched without case", () => {
  const m = testnetMarkers();
  expect(m).toEqual(expect.arrayContaining(["46630", "0xb626", TESTNET_HOST, TESTNET_CONTRACTS.weth.toLowerCase()]));
  expect(new URL(TESTNET.publicRpc).host.endsWith(TESTNET_HOST)).toBe(true);
  expect(new URL(TESTNET.explorer).host.endsWith(TESTNET_HOST)).toBe(true);
  if (STAGING_DEPLOYMENT) {
    expect(m).toContain(STAGING_DEPLOYMENT.core.registry.toLowerCase());
    expect(m).toContain(STAGING_DEPLOYMENT.governance.safe.toLowerCase());
    // mainnet addresses and the owner's accounts may appear on a mainnet page
    expect(m).not.toContain(STAGING_DEPLOYMENT.governance.guardian.toLowerCase());
    for (const f of STAGING_DEPLOYMENT.feeds) expect(m).not.toContain(f.source.toLowerCase());
  }
  expect(findTestnetMarkers("chain 46630 here")).toEqual(["46630"]);
  expect(findTestnetMarkers("<td>46630</td>")).toEqual(["46630"]);
  expect(findTestnetMarkers('{"chainId":"0xB626"}')).toEqual(["0xb626"]);
  expect(findTestnetMarkers("index-a46630b.js 1466301 0xb6260")).toEqual([]);
  expect(findTestnetMarkers("https://explorer.testnet.chain.robinhood.com/tx/1")).toEqual([TESTNET_HOST]);
  const weth = TESTNET_CONTRACTS.weth;
  expect(findTestnetMarkers(`to: "${weth.toUpperCase().replace("0X", "0x")}"`)).toEqual([weth.toLowerCase()]);
  expect(findTestnetMarkers(`calldata 0xa9059cbb000000000000000000000000${weth.slice(2).toLowerCase()}`)).toEqual([weth.toLowerCase()]);
  expect(findTestnetMarkers("chain 4663 at https://rpc.mainnet.chain.robinhood.com")).toEqual([]);
});

test("scanDir finds a marker in a built page and skips binaries", async () => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/sagitta-no-testnet-${process.pid}`;
  await Bun.write(`${dir}/ok/index.html`, "<p>chain 4663</p>");
  await Bun.write(`${dir}/bad/x/index.html`, "<td>46630</td>");
  await Bun.write(`${dir}/bad/font.woff2`, "46630");
  expect(await scanDir(`${dir}/ok`)).toEqual([]);
  expect(await scanDir(`${dir}/bad`)).toEqual([{ file: `${dir}/bad/x/index.html`, markers: ["46630"] }]);
});

// With an RPC for chain 46630 (STAGING_CHECK_RPC), a deployed record must point at code: a simulated StagingDeploy (no
// --broadcast) writes nothing, and this catches a record whose broadcast never landed. STAGING_CHECK_RECORD checks
// another record file (the fork rehearsal's) instead of the committed one.
const CHECK_RPC = process.env.STAGING_CHECK_RPC;
const CHECKED = process.env.STAGING_CHECK_RECORD
  ? parseDeployment(await Bun.file(process.env.STAGING_CHECK_RECORD).json(), STAGING_CHAIN_ID)
  : STAGING_DEPLOYMENT;
test.skipIf(!CHECK_RPC || CHECKED === null)("every contract in the testnet record has code (STAGING_CHECK_RPC)", async () => {
  const d = CHECKED!;
  const rpc = async (method: string, params: unknown[]) => {
    const r = await fetch(CHECK_RPC!, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "sagitta-staging/1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await r.json()) as { result: string }).result;
  };
  expect(Number(await rpc("eth_chainId", []))).toBe(STAGING_CHAIN_ID);
  const contracts = testnetMarkers(d).filter((m) => /^0x[0-9a-f]{40}$/.test(m));
  expect(contracts.length).toBeGreaterThan(20);
  for (const a of contracts) expect(await rpc("eth_getCode", [a, "latest"]), a).not.toBe("0x");
}, 60_000);

test("STAGING_START is for the committed record's Registry, and no other Registry gets its block", () => {
  if (STAGING_DEPLOYMENT === null) return;
  // a redeploy rewrites 46630.json with a new Registry: its deploy block goes into STAGING_START with it
  expect(STAGING_START.registry.toLowerCase()).toBe(STAGING_DEPLOYMENT.core.registry.toLowerCase());
  expect(stagingStartBlock(STAGING_DEPLOYMENT.core.registry)).toBe(STAGING_START.block);
  expect(stagingStartBlock(STAGING_DEPLOYMENT.core.registry.toLowerCase())).toBe(STAGING_START.block);
  expect(stagingStartBlock(A(5))).toBeNull();
});
