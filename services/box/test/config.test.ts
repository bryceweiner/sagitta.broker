import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { boxTarget, boxUnit, ConfigError, describeConfig, KNOWN_VARIABLES, loadConfig, relayPosters, relayRuns, safeguardTodo, SIGNER_VARIABLES } from "../src/config";
import { createLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { ELY, elysiumRecord, R } from "./elysium-record";
import { FAKE } from "./fakes";

type Records = NonNullable<Parameters<typeof loadConfig>[1]>;
// Elysium mainnet as it is before its launch record, whatever packages/config holds now.
const pre = (env: Parameters<typeof loadConfig>[0]) => loadConfig(env, { elysium: null });
// Robinhood Chain, as its tests run the box (no variable selects it: loadConfig's records.chain does)
const rh = (env: Parameters<typeof loadConfig>[0], records: Omit<Records, "chain"> = {}) => loadConfig(env, { ...records, chain: "robinhood" });
// Robinhood Chain's mainnet as it was before its launch record.
const rhPre = (env: Parameters<typeof loadConfig>[0]) => rh(env, { mainnet: null });

// a provider endpoint's whole URL, its key in the path (as Elysium providers give them)
const PROVIDER = `https://elysium.provider.example/v2/${FAKE.orbitflareKey}`;

const full = {
  ELYSIUM_RPC_URL: PROVIDER,
  TELEGRAM_BOT_TOKEN: FAKE.telegramToken,
  TELEGRAM_OPS_CHAT_ID: "-1001",
  TELEGRAM_FEED_CHAT_ID: "@sagittabroker",
  HC_PING_KEEPER: FAKE.hcUuid,
  HC_PING_INDEXER: "https://hc-ping.com/abc/indexer",
  CLOUDFLARE_ACCOUNT_ID: FAKE.accountId,
  R2_ACCESS_KEY_ID: FAKE.r2KeyId,
  R2_SECRET_ACCESS_KEY: FAKE.r2Secret,
  KEEPER_ADDRESS: "0x00000000000000000000000000000000000000aa",
};

// Robinhood Chain's upstreams (its tests): OrbitFlare first
const rhFull = {
  ...Object.fromEntries(Object.entries(full).filter(([k]) => k !== "ELYSIUM_RPC_URL")),
  ORBITFLARE_RH_URL: "https://ams.robinhood.rpc.orbitflare.com",
  ORBITFLARE_RH_LICENSE_KEY: FAKE.orbitflareKey,
};

function problems(env: Record<string, string>, records: Records = {}): string[] {
  try {
    loadConfig(env, records);
  } catch (err) {
    if (err instanceof ConfigError) return [...err.problems];
    throw err;
  }
  return [];
}
const rhProblems = (env: Record<string, string>) => problems(env, { chain: "robinhood" });

describe("loadConfig", () => {
  test("an empty environment gives safe defaults with every optional feature off: the box on Elysium", () => {
    const c = loadConfig({});
    expect(c.network).toBe("mainnet");
    expect(c.chain).toBe("elysium");
    expect(c.chainId).toBe(99_901);
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(8787);
    // no provider key yet: Kinetiq's public endpoint alone
    expect(c.upstreams.map((u) => u.name)).toEqual(["kinetiq"]);
    expect(c.keeper).toMatchObject({ enabled: true, dryRun: true, loopMs: 60_000, address: null });
    expect(c.telegram).toBeNull();
    expect(c.r2).toBeNull();
    expect(c.healthchecks.size).toBe(0);
    expect(c.trustCloudflare).toBe(true);
    expect(c.userAgent).toMatch(/^sagitta-box\/\d+\.\d+\.\d+ \(\+https:\/\/sagitta\.broker\)$/);
  });

  test("a full environment: the provider's endpoint first, then Kinetiq's, both the elysium block's", () => {
    const c = loadConfig(full);
    expect(c.upstreams.map((u) => u.name)).toEqual(["provider", "kinetiq"]);
    expect(c.upstreams[0]!.url.reveal()).toBe(PROVIDER);
    expect(c.upstreams).toEqual(c.elysium.upstreams);
    expect(c.telegram?.chats).toEqual({ ops: "-1001", feed: "@sagittabroker" });
    expect(c.healthchecks.get("keeper")?.reveal()).toBe(`https://hc-ping.com/${FAKE.hcUuid}`);
    expect(c.warnings).toEqual([]);
    // Robinhood Chain's upstream variables mean nothing here: named
    expect(loadConfig({ ...full, ORBITFLARE_RH_URL: "https://x.example", RH_PUBLIC_RPC_URL: "https://y.example" }).warnings).toEqual([
      "ORBITFLARE_RH_URL, RH_PUBLIC_RPC_URL: Robinhood Chain's upstreams, not read on Elysium (this box reads ELYSIUM_RPC_URL); remove them",
    ]);
  });

  test("Robinhood Chain (its tests): a full environment turns on OrbitFlare first, with the key as ?api_key=", () => {
    const c = rh(rhFull);
    expect(c.chain).toBe("robinhood");
    expect(c.chainId).toBe(4663);
    expect(rh({}).upstreams.map((u) => u.name)).toEqual(["official", "publicnode"]);
    expect(c.upstreams.map((u) => u.name)).toEqual(["orbitflare", "official", "publicnode"]);
    const url = new URL(c.upstreams[0]!.url.reveal());
    expect(url.host).toBe("ams.robinhood.rpc.orbitflare.com");
    expect(url.searchParams.get("api_key")).toBe(FAKE.orbitflareKey);
    expect(c.upstreams[0]).toMatchObject({ maxLogSpan: 150, maxLogsInFlight: 1 });
    expect(c.upstreams[2]).toMatchObject({ maxLogAddresses: 10 });
    expect(c.telegram?.chats).toEqual({ ops: "-1001", feed: "@sagittabroker" });
    expect(c.healthchecks.get("keeper")?.reveal()).toBe(`https://hc-ping.com/${FAKE.hcUuid}`);
    expect(c.healthchecks.get("indexer")?.reveal()).toBe("https://hc-ping.com/abc/indexer");
    expect(c.r2?.endpoint.reveal()).toBe(`https://${FAKE.accountId}.r2.cloudflarestorage.com`);
    expect(c.r2?.bucket).toBe("sagitta-backups");
    expect(c.r2?.prefix).toBe("box/");
    expect(c.keeper.address).toBe(full.KEEPER_ADDRESS as `0x${string}`);
  });

  test("testnet: Elysium's testnet 99801 on its own endpoints and the staging port", () => {
    const c = loadConfig({ BOX_NETWORK: "testnet" });
    expect(c.chainId).toBe(99_801);
    expect(c.port).toBe(8788);
    expect(c.upstreams.map((u) => u.name)).toEqual(["kinetiq"]);
    const keyed = loadConfig({ BOX_NETWORK: "testnet", ELYSIUM_TESTNET_RPC_URL: "https://testnet.provider.example/k", ELYSIUM_TESTNET_PUBLIC_RPC_URL: "http://127.0.0.1:8545/" });
    expect(keyed.upstreams.map((u) => [u.name, u.url.reveal()])).toEqual([
      ["provider", "https://testnet.provider.example/k"],
      ["kinetiq", "http://127.0.0.1:8545/"],
    ]);
    // Robinhood Chain's testnet (its tests)
    const r = rh({ BOX_NETWORK: "testnet" });
    expect([r.chainId, r.upstreams.map((u) => u.name)]).toEqual([46630, ["testnet"]]);
  });

  test("a local node: ELYSIUM_PUBLIC_RPC_URL takes Kinetiq's place; INDEXER_CHUNK_BLOCKS widens the indexer's chunks", () => {
    const local = loadConfig({ ELYSIUM_RPC_URL: "http://127.0.0.1:8545/", ELYSIUM_PUBLIC_RPC_URL: "http://127.0.0.1:8545/", INDEXER_CHUNK_BLOCKS: "1000" });
    expect(local.upstreams.map((u) => [u.name, u.url.reveal()])).toEqual([
      ["provider", "http://127.0.0.1:8545/"],
      ["kinetiq", "http://127.0.0.1:8545/"],
    ]);
    expect(local.indexerChunk).toBe(1_000);
    expect(loadConfig({}).indexerChunk).toBeNull();
    expect(problems({ ELYSIUM_PUBLIC_RPC_URL: "http://rpc.example.com" })).toEqual([expect.stringContaining("ELYSIUM_PUBLIC_RPC_URL: must be https")]);
  });

  test("Robinhood Chain (its tests): RH_TESTNET_RATE scales the testnet upstream for a local node", () => {
    const polite = rh({ BOX_NETWORK: "testnet" });
    expect(polite.upstreams[0]).toMatchObject({ ratePerSec: 3, maxInFlight: 2 });
    const local = rh({ BOX_NETWORK: "testnet", RH_TESTNET_RATE: "200" });
    expect(local.upstreams[0]).toMatchObject({ ratePerSec: 200, burst: 100, maxInFlight: 50, maxLogSpan: 1_000 });
  });

  test("the deployment: Elysium's record through the box's adapter once deployed; none before it", () => {
    // before the record: no deployment on either network, and a testnet box still starts (its signer serves the deploy)
    expect(pre({}).deployment).toBeNull();
    expect(loadConfig({ BOX_NETWORK: "testnet" }, { elysium: null }).deployment).toBeNull();
    // a pending record (written between the deploy's passes) runs nothing either
    const pending = loadConfig({ BOX_NETWORK: "testnet" }, { elysium: elysiumRecord(99_801, (r) => (r.status = "pending")) });
    expect(pending.deployment).toBeNull();
    expect(describeConfig(pending).find((l) => l.startsWith("deployment"))).toBe(`deployment   the record is pending (registry ${ELY.registry}): no market job until it is deployed`);
    for (const [network, chainId] of [["mainnet", 99_901], ["testnet", 99_801]] as const) {
      const c = loadConfig({ BOX_NETWORK: network }, { elysium: elysiumRecord(chainId) });
      expect(c.chainId).toBe(chainId);
      expect(c.deployment).toMatchObject({
        chainId,
        startBlock: 7_000,
        core: { timelock: ELY.timelock, burnVault: ELY.burnVault, registry: ELY.registry, marketImpl: ELY.marketImpl, marketFacets: [...ELY.facets], factory: ELY.factory, sideImpl: ELY.sideImpl },
        governance: { safe: ELY.safe, guardian: ELY.guardian, timelockDelay: network === "mainnet" ? 259_200 : 300 },
        // V4StateRoots on Montra's PoolManager, and the V4MarketFactory on it (version 2, Montra coins)
        v4: { stateRoots: ELY.v4StateRoots, poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", factory: ELY.v4Factory },
        relay: { signerSet: ELY.signerSet, hypeUsd: ELY.hypeUsd, feeds: [ELY.hypeUsd, ELY.feeds.SOL, ELY.feeds.TSLAX, ELY.feeds.TSLAON] },
      });
      expect(c.deployment!.record.chain).toBe("elysium");
      // the market scans start at the record's first block; the prover on the V4MarketFactory's markets; the relay runs
      expect(c.keeper.marketsFromBlock).toBe(7_000);
      expect(c.prover.enabled).toBe(true);
      expect(relayRuns(c)).toBe(true);
      expect(describeConfig(c).find((l) => l.startsWith("network"))).toBe(`network      ${network} (chain ${chainId})`);
      expect(describeConfig(c).find((l) => l.startsWith("deployment"))).toBe(`deployment   chain ${chainId}, registry ${ELY.registry}, signer set ${ELY.signerSet}`);
      // PROVER_ENABLED=0 switches it off; a record without a V4MarketFactory has none, whatever PROVER_ENABLED says
      expect(describeConfig(loadConfig({ BOX_NETWORK: network, PROVER_ENABLED: "0" }, { elysium: elysiumRecord(chainId) })).find((l) => l.startsWith("prover"))).toBe("prover       off (PROVER_ENABLED=0)");
      const bare = loadConfig({ BOX_NETWORK: network, PROVER_ENABLED: "1" }, { elysium: elysiumRecord(chainId, (r) => ((r.core.v4StateRoots = null), (r.core.v4Factory = null))) });
      expect(bare.prover.enabled).toBe(false);
      expect(describeConfig(bare).find((l) => l.startsWith("prover"))).toBe("prover       off (no v4 contracts on this chain)");
    }
    // the keeper box's summary on Elysium names amounts in HYPE, and the burn line shows the grid's caps it runs under
    const keeper = loadConfig(
      { BOX_ROLE: "keeper", KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}`, KEEPER_PEER_ADDRESS: "0x00000000000000000000000000000000000000bb", BURN_ENABLED: "1", PROVER_ENABLED: "1" },
      { elysium: elysiumRecord(99_901) },
    );
    const lines = describeConfig(keeper);
    expect(lines.find((l) => l.startsWith("prover"))).toStartWith("prover       on, every 1000 ms");
    expect(lines.find((l) => l.startsWith("prover"))).toContain("net spend at most 0.5 HYPE an hour");
    expect(lines.find((l) => l.startsWith("treasury"))).toContain("tops the API box's keeper up to 1 HYPE below 0.5 HYPE, then sweeps the balance above 2.5 HYPE (KEEPER_SWEEP_FLOAT_ETH)");
    expect(lines.find((l) => l.startsWith("burn"))).toContain("spending at most 0.05 HYPE an hour net of their grid fees (BURN_GRID_SPEND_CAP_ETH) within the net cap of 0.5 HYPE an hour (PROVER_NET_SPEND_CAP_ETH)");
    // no amount in ETH anywhere in the summary (the env names keep their _ETH suffix)
    for (const l of lines) expect(l.replace(/[A-Z_]+_ETH\b/g, ""), l).not.toMatch(/\bETH\b/);
  });

  test("Robinhood Chain (its tests): testnet runs against the staging deployment record; mainnet before its record has none", async () => {
    const { STAGING_DEPLOYMENT } = await import("@sagitta/config/deployments/46630");
    const t = rhPre({ BOX_NETWORK: "testnet" });
    expect(t.deployment?.record).toEqual({ chain: "robinhood", deployment: STAGING_DEPLOYMENT! });
    expect(t.deployment?.chainId).toBe(46630);
    expect(describeConfig(t).find((l) => l.startsWith("deployment"))).toContain(`registry ${STAGING_DEPLOYMENT!.core.registry}`);
    expect(describeConfig(t).find((l) => l.startsWith("network"))).toBe("network      testnet (chain 46630)");
    expect(rhPre({}).deployment).toBeNull();
    expect(relayRuns(t)).toBe(false);
  });

  test("check-config says what it sees of $SAGITTA on Elysium: the record's burn block, from the launch deploy on", () => {
    const house = (c: ReturnType<typeof loadConfig>) => describeConfig(c).find((l) => l.startsWith("house"));
    // before the launch deploy's record: nothing yet, and sagitta.json (the Robinhood Chain line's) is not read
    expect(house(pre({}))).toBe("house        $SAGITTA comes with the launch deploy: its record's burn block names it (no deployed record yet); the burn lane waits on the BurnVault");
    expect(describeConfig(pre({}), { token: R(0x5a) }).find((l) => l.startsWith("house"))).toBe(house(pre({})));
    // the launch deploy's record: the token on its Montra pool, the modules and the launch maxSpend
    const burn = { token: R(0x5a), poolId: `0x${"ab".repeat(32)}`, oracle: R(2), priceSource: R(3), burner: R(4), skimBps: 300, maxSpend: "50000000000000000" };
    const main = loadConfig({}, { elysium: elysiumRecord(99_901, (r) => (r.burn = burn)) });
    expect(house(main)).toBe(
      `house        token ${R(0x5a)} on its Montra pool 0x${"ab".repeat(32)} (the record's burn block): the BurnVault burns it from the launch setup on, price source ${R(3)}, burner ${R(4)} (skim 300 bps), maxSpend 50000000000000000 wei as the launch setup set it; no market lists on it, so no house market`,
    );
    // a deployment whose vault was sealed with no setup (testnet staging)
    expect(house(loadConfig({ BOX_NETWORK: "testnet" }, { elysium: elysiumRecord(99_801) }))).toBe(
      "house        no house token in the record: the BurnVault was sealed with no setup, so nothing burns until the timelock sets its token, price source and burner",
    );
  });

  test("Robinhood Chain (its tests): check-config says what it sees of sagitta.json: no token, the token alone (launch day), or switched on", () => {
    const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
    const main = rh({});
    const line = (h: Parameters<typeof describeConfig>[1]) => describeConfig(main, h).find((l) => l.startsWith("house"));
    expect(line({ token: null })).toBe("house        $SAGITTA has no token yet (sagitta.json): no burn panel; burns start after the switch-on");
    expect(line({ token: A(0x5a) })).toBe(
      `house        token set (${A(0x5a)}); burns start after the switch-on: no market, price source or burner in sagitta.json yet, so no burn panel shows and the burn lane waits on the BurnVault`,
    );
    const on = { token: A(0x5a), symbol: "SAGITTA", stack: "A" as const, poolId: `0x${"ab".repeat(32)}` as const, oracle: A(2), burnPrice: A(3), burner: A(4), market: A(5), maxSpend: "6000000000000000" };
    expect(line(on)).toContain(`switched on: token ${A(0x5a)}, market ${A(5)}, price source ${A(3)}, burner ${A(4)}`);
    expect(describeConfig(rh({ BOX_NETWORK: "testnet" }), { token: A(0x5a) }).find((l) => l.startsWith("house"))).toBe("house        none on this network ($SAGITTA is on mainnet only)");
    // by default, the committed record
    expect(describeConfig(main).find((l) => l.startsWith("house"))).toBeDefined();
  });

  test("KEEPER_PRIVATE_KEY: a Secret, its address the keeper's, never echoed", () => {
    // anvil's public development account 0: a throwaway key everyone knows
    const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
    const c = loadConfig({ BOX_NETWORK: "testnet", KEEPER_PRIVATE_KEY: key });
    expect(c.keeper.privateKey?.reveal()).toBe(key);
    expect(c.keeper.address).toBe(address);
    const shown = [JSON.stringify(c.keeper, (_, v) => (typeof v === "bigint" ? String(v) : v)), String(c.keeper.privateKey), Bun.inspect(c), ...describeConfig(c)].join("\n");
    expect(shown).not.toContain(key.slice(2));
    expect(describeConfig(c).find((l) => l.startsWith("keeper"))).toContain(`key for ${address}`);
    expect(loadConfig({ KEEPER_PRIVATE_KEY: key.slice(2) }).keeper.address).toBe(address);
    expect(loadConfig({ KEEPER_PRIVATE_KEY: key, KEEPER_ADDRESS: address.toLowerCase() }).keeper.address).toBe(address.toLowerCase() as `0x${string}`);
    expect(problems({ KEEPER_PRIVATE_KEY: key, KEEPER_ADDRESS: full.KEEPER_ADDRESS })).toEqual([expect.stringContaining("not KEEPER_ADDRESS's")]);
    const bad = `0x${"zz".repeat(32)}`;
    const p = problems({ KEEPER_PRIVATE_KEY: bad });
    expect(p).toEqual(["KEEPER_PRIVATE_KEY: must be a 32-byte hex private key"]);
    expect(problems({ KEEPER_PRIVATE_KEY: `0x${"0".repeat(64)}` })).toEqual(["KEEPER_PRIVATE_KEY: is not a valid secp256k1 private key"]);
    expect(loadConfig({}).keeper.privateKey).toBeNull();
    expect(loadConfig({ KEEPER_PRIVATE_KEY: key }).warnings).toEqual([]);
  });

  test("no secret ever shows in JSON, String() or Bun.inspect", () => {
    for (const c of [loadConfig(full), rh(rhFull)]) {
      const dumps = [JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? String(v) : v)), Bun.inspect(c), String(c.telegram?.token), describeConfig(c).join("\n")];
      for (const d of dumps) {
        // the provider's key sits in its URL path on Elysium, in ?api_key= on Robinhood Chain's OrbitFlare
        for (const value of [FAKE.orbitflareKey, FAKE.telegramToken, FAKE.hcUuid, FAKE.r2KeyId, FAKE.r2Secret, FAKE.accountId]) expect(d).not.toContain(value);
      }
    }
  });

  test("CLOUDFLARE_ACCOUNT_ID alone leaves backups off without an error", () => {
    expect(loadConfig({ CLOUDFLARE_ACCOUNT_ID: FAKE.accountId }).r2).toBeNull();
  });

  test("the two-box split (Robinhood Chain's upstreams, its tests): BOX_ROLE, KEEPER_ROLE, the standby's delays, the prover, the burn and the peer key", () => {
    const pre = rhPre;
    const full = rhFull;
    const problems = rhProblems;
    const d = pre({});
    expect(d.role).toBe("api");
    expect(d.keeper.role).toBe("primary");
    expect(d.keeper.standby).toEqual({ proveMs: [4_000, 7_000], execMs: [20_000, 40_000], burnMs: [4_000, 6_000] });
    // mainnet's record is pending: no v4 contracts, so no prover; the burn is on by default on mainnet
    expect(d.prover).toMatchObject({ enabled: false, loopMs: 1_000, gasCap: 40_000_000n, order: "exposure", maxFeeWei: 10n ** 9n, prefer: [] });
    expect(d.keeper.maxFeeWei).toBe(10n ** 9n);
    // HYPE amounts on this line (docs/params-elysium.md, "Keeper settings")
    expect(d.burn).toEqual({ enabled: true, minWei: 5n * 10n ** 15n });
    expect(d.keeper.minBalanceWei).toBe(25n * 10n ** 16n);
    expect(d.prover.netCapWei).toBe(5n * 10n ** 17n);
    expect(d.prover.netCapWei).toBeGreaterThan(d.prover.gridCapWei);
    expect(pre({ BOX_NETWORK: "testnet" }).burn.enabled).toBe(false);
    const k = pre({
      ...full,
      BOX_ROLE: "keeper",
      ORBITFLARE_RATE: "15",
      PROVER_LOOP_MS: "500",
      PROVE_ORDER: "time",
      BURN_MIN_ETH: "0.01",
      KEEPER_PEER_ADDRESS: "0x00000000000000000000000000000000000000bb",
      SQUAT_RATIO: "20",
      TREASURY_SAFE: "0x00000000000000000000000000000000000000cc",
    });
    expect(k.role).toBe("keeper");
    // a split rate takes a burst of 2: 14 + 2 here and 7 + 2 on the API box stay within the key's 25
    expect(k.upstreams[0]).toMatchObject({ name: "orbitflare", ratePerSec: 15, burst: 2 });
    expect(pre(full).upstreams[0]).toMatchObject({ ratePerSec: 22, burst: 3 });
    expect(problems({ ...full, ORBITFLARE_RATE: "22" })).toEqual([expect.stringContaining("ORBITFLARE_RATE")]);
    // the fee ceilings, in gwei
    const fees = pre({ PROVER_MAX_FEE_GWEI: "2.5", KEEPER_MAX_FEE_GWEI: "0.5" });
    expect([fees.prover.maxFeeWei, fees.keeper.maxFeeWei]).toEqual([2_500_000_000n, 500_000_000n]);
    expect(problems({ PROVER_MAX_FEE_GWEI: "0" })).toEqual([expect.stringContaining("PROVER_MAX_FEE_GWEI")]);
    expect(problems({ PROVER_MAX_FEE_GWEI: "abc" })).toEqual([expect.stringContaining("PROVER_MAX_FEE_GWEI")]);
    // Pinax: reserved, its key a secret in a header; half set is an error
    const px = pre({ PINAX_API_KEY: "pinax-key-placeholder-0000" });
    expect(px.upstreams.at(-1)).toMatchObject({ name: "pinax", reserved: true });
    expect(describeConfig(px).join("\n")).not.toContain("pinax-key-placeholder");
    expect(problems({ PINAX_RH_URL: "https://robinhood.rpc.pinax.network/v1/" })).toEqual([expect.stringContaining("PINAX_RH_URL")]);
    expect(k.prover).toMatchObject({ loopMs: 500, order: "time" });
    expect(k.burn.minWei).toBe(10n ** 16n);
    expect(k.keeper.peerAddress).toBe("0x00000000000000000000000000000000000000bb");
    expect(k.squatRatio).toBe(20);
    expect(k.treasury).toBe("0x00000000000000000000000000000000000000cc");
    expect(describeConfig(k)[0]).toContain("keeper box (no API, no indexer), keeper primary");
    const sb = pre({ KEEPER_ROLE: "standby", STANDBY_PROVE_DELAY_MS: "5000-8000", STANDBY_EXEC_DELAY_MS: "30000" });
    expect(sb.keeper.standby.proveMs).toEqual([5_000, 8_000]);
    expect(sb.keeper.standby.execMs).toEqual([30_000, 30_000]);
    expect(describeConfig(sb)[0]).toContain("keeper standby (acts on work still undone: proofs after 5-8 s");
    expect(problems({ BOX_ROLE: "keeper", KEEPER_ROLE: "standby" })).toEqual([expect.stringContaining("BOX_ROLE, KEEPER_ROLE")]);
    expect(problems({ STANDBY_PROVE_DELAY_MS: "9000-4000" })).toEqual([expect.stringContaining("STANDBY_PROVE_DELAY_MS")]);
    expect(problems({ STANDBY_PROVE_DELAY_MS: "12000" })).toEqual([expect.stringContaining("STANDBY_PROVE_DELAY_MS")]);
    expect(problems({ KEEPER_PEER_ADDRESS: "nope" })).toEqual(["KEEPER_PEER_ADDRESS: must be a 20-byte hex address"]);
    expect(problems({ ...full, ORBITFLARE_RATE: "40" })).toEqual([expect.stringContaining("ORBITFLARE_RATE")]);
    expect(pre({ PROVER_GAS_KAP: "1" }).warnings).toEqual(["PROVER_GAS_KAP: not a variable the box reads (typo?)"]);
  });

  test("half-set features are errors, named by variable", () => {
    expect(rhProblems({ ORBITFLARE_RH_URL: "https://x.example" })[0]).toContain("ORBITFLARE_RH_LICENSE_KEY");
    expect(rhProblems({ ORBITFLARE_RH_LICENSE_KEY: FAKE.orbitflareKey })[0]).toContain("ORBITFLARE_RH_URL");
    expect(problems({ TELEGRAM_BOT_TOKEN: FAKE.telegramToken })[0]).toContain("TELEGRAM_OPS_CHAT_ID");
    expect(problems({ TELEGRAM_FEED_CHAT_ID: "-1002" })[0]).toContain("TELEGRAM_BOT_TOKEN");
    expect(problems({ R2_ACCESS_KEY_ID: FAKE.r2KeyId })[0]).toContain("R2_SECRET_ACCESS_KEY");
    expect(problems({ R2_ACCESS_KEY_ID: FAKE.r2KeyId, R2_SECRET_ACCESS_KEY: FAKE.r2Secret })[0]).toContain("CLOUDFLARE_ACCOUNT_ID");
  });

  test("bad values are reported by name and never echoed", () => {
    const secretLooking = "sk_live_should_never_be_echoed_123";
    const p = problems({
      BOX_PORT: secretLooking,
      DRY_RUN: secretLooking,
      BOX_NETWORK: secretLooking,
      ELYSIUM_RPC_URL: `http://${secretLooking}.example`,
      TELEGRAM_BOT_TOKEN: secretLooking,
      TELEGRAM_OPS_CHAT_ID: secretLooking,
      KEEPER_ADDRESS: secretLooking,
      HC_PING_KEEPER: secretLooking,
      BACKUP_AT_UTC: secretLooking,
    });
    expect(p.length).toBeGreaterThanOrEqual(9);
    expect(p.join("\n")).not.toContain(secretLooking);
    for (const name of ["BOX_PORT", "DRY_RUN", "BOX_NETWORK", "ELYSIUM_RPC_URL", "TELEGRAM_BOT_TOKEN", "KEEPER_ADDRESS", "HC_PING_KEEPER", "BACKUP_AT_UTC"]) {
      expect(p.some((x) => x.startsWith(name))).toBe(true);
    }
  });

  test("plain http only for loopback; no credentials in URLs", () => {
    expect(loadConfig({ ELYSIUM_RPC_URL: "http://127.0.0.1:9999/" }).upstreams[0]?.url.reveal()).toBe("http://127.0.0.1:9999/");
    expect(problems({ ELYSIUM_RPC_URL: "http://rpc.example.com" })[0]).toContain("https");
    expect(problems({ ELYSIUM_RPC_URL: "https://user:pw@rpc.example.com" })[0]).toContain("credentials");
    expect(rhProblems({ RH_PUBLIC_RPC_URL: "http://rpc.example.com" })[0]).toContain("https");
  });

  test("DRY_RUN=0 goes live; the balance threshold parses without floats", () => {
    const c = loadConfig({ DRY_RUN: "0", KEEPER_MIN_BALANCE_ETH: "0.015" });
    expect(c.keeper.dryRun).toBe(false);
    expect(c.keeper.minBalanceWei).toBe(15_000_000_000_000_000n);
  });

  test("systemd's STATE_DIRECTORY is the default data directory", () => {
    expect(loadConfig({ STATE_DIRECTORY: "/var/lib/sagitta" }).dbPath).toBe("/var/lib/sagitta/box.sqlite");
    expect(loadConfig({ STATE_DIRECTORY: "/var/lib/sagitta", BOX_DATA_DIR: "/tmp/x" }).dbPath).toBe("/tmp/x/box.sqlite");
  });

  test("unknown BOX_ variables and a forgeable client IP are warnings", () => {
    const c = loadConfig({ BOX_PROT: "1", BOX_HOST: "0.0.0.0" });
    expect(c.warnings.some((w) => w.startsWith("BOX_PROT"))).toBe(true);
    expect(c.warnings.some((w) => w.startsWith("BOX_TRUST_CLOUDFLARE"))).toBe(true);
  });

  test("keeper economics: mainnet sends only what pays, staging always; limits parse and are named when bad", async () => {
    const { STAGING_FIRST_LISTING_BLOCK } = await import("@sagitta/config/deployments/46630");
    const main = pre({}).keeper;
    expect(main).toMatchObject({ requireProfit: true, marginBps: 2_000, roundGasCap: 10_000_000n, maxTickets: 64, maxSends: 16, minClaimWei: 25n * 10n ** 15n, minCollectWei: 25n * 10n ** 16n, feedTicketWei: 5n * 10n ** 16n, marketsFromBlock: null });
    // staging: the record's first block (Robinhood Chain's tests: the staging record's first listing)
    const test_ = loadConfig({ BOX_NETWORK: "testnet" }, { elysium: elysiumRecord(99_801) }).keeper;
    expect(test_).toMatchObject({ requireProfit: false, minClaimWei: 0n, minCollectWei: 0n, marketsFromBlock: 7_000 });
    expect(rhPre({ BOX_NETWORK: "testnet" }).keeper.marketsFromBlock).toBe(STAGING_FIRST_LISTING_BLOCK);
    const set = loadConfig(
      {
        BOX_NETWORK: "testnet",
        KEEPER_REQUIRE_PROFIT: "1",
        KEEPER_PROFIT_MARGIN_BPS: "500",
        KEEPER_ROUND_GAS_CAP: "2000000",
        KEEPER_MAX_TICKETS: "32",
        KEEPER_MAX_SENDS: "4",
        KEEPER_MIN_CLAIM_ETH: "0.002",
        KEEPER_MIN_COLLECT_ETH: "0.05",
        KEEPER_FEED_MIN_TICKET_ETH: "0.01",
        KEEPER_MARKETS_FROM_BLOCK: "123",
      },
      { elysium: elysiumRecord(99_801) },
    );
    expect(set.keeper).toMatchObject({ requireProfit: true, marginBps: 500, roundGasCap: 2_000_000n, maxTickets: 32, maxSends: 4, minClaimWei: 2n * 10n ** 15n, minCollectWei: 5n * 10n ** 16n, feedTicketWei: 10n ** 16n, marketsFromBlock: 123 });
    expect(set.warnings).toEqual([]);
    expect(describeConfig(set).find((l) => l.startsWith("keeper econ"))).toBe(
      "keeper econ  sends when what a call earns covers gas + 5% (a v4 execute counts the keeper's own proof fees); unpaid Chainlink executes (a ticket of 0.01 HYPE or more) up to 0.1 HYPE of gas a day, 2000000 gas a minute, 4 sends per chore, execute(32)",
    );
    expect(describeConfig(pre({ BOX_NETWORK: "testnet" })).find((l) => l.startsWith("keeper econ"))).toContain("always sends");
    expect(describeConfig(set).find((l) => l.startsWith("markets"))).toBe("markets      the indexer, else factory logs from block 123");
    expect(problems({ KEEPER_MAX_TICKETS: "65", KEEPER_MIN_CLAIM_ETH: "lots", KEEPER_REQUIRE_PROFIT: "maybe" })).toEqual([
      "KEEPER_REQUIRE_PROFIT: must be 1 or 0",
      "KEEPER_MAX_TICKETS: must be an integer from 1 to 64",
      "KEEPER_MIN_CLAIM_ETH: must be a decimal HYPE amount such as 0.01",
    ]);
  });

  test("the waiver's daily budget, and the treasury sweep: on the keeper box alone, on staging only when asked, limits named when bad", () => {
    // HYPE amounts on this line (docs/params-elysium.md, "Keeper settings")
    expect(loadConfig({}).keeper.waiverBudgetWei).toBe(10n ** 17n);
    expect(loadConfig({ KEEPER_WAIVER_BUDGET_ETH: "0.01" }).keeper.waiverBudgetWei).toBe(10n ** 16n);
    const off = loadConfig({ KEEPER_WAIVER_BUDGET_ETH: "0" });
    expect(off.keeper.waiverBudgetWei).toBe(0n);
    expect(describeConfig(off).find((l) => l.startsWith("keeper econ"))).toContain("unpaid Chainlink executes (a ticket of 0.05 HYPE or more) off (KEEPER_WAIVER_BUDGET_ETH=0)");
    expect(loadConfig({ BOX_ROLE: "keeper" }).sweep).toEqual({ enabled: true, floatWei: 25n * 10n ** 17n, minWei: 25n * 10n ** 16n, topUpLowWei: 5n * 10n ** 17n, topUpTargetWei: 10n ** 18n });
    expect(loadConfig({ BOX_ROLE: "keeper", KEEPER_SWEEP_ENABLED: "0" }).sweep.enabled).toBe(false);
    // never on the API box (the standby), even when asked; the setting is named
    const api = loadConfig({ KEEPER_SWEEP_ENABLED: "1" });
    expect(api.sweep.enabled).toBe(false);
    expect(api.warnings).toEqual([expect.stringContaining("KEEPER_SWEEP_ENABLED: ignored on the API box")]);
    expect(describeConfig(api).find((l) => l.startsWith("treasury"))).toBe("treasury     no sweep or top-up on the API box (the keeper box does both)");
    // staging: off unless asked (the testnet record pinned pending, so no relay asks the keeper box for its peer)
    expect(loadConfig({ BOX_NETWORK: "testnet", BOX_ROLE: "keeper" }, { elysium: null }).sweep.enabled).toBe(false);
    expect(loadConfig({ BOX_NETWORK: "testnet", BOX_ROLE: "keeper", KEEPER_SWEEP_ENABLED: "1" }, { elysium: null }).sweep.enabled).toBe(true);
    const set = loadConfig({
      BOX_ROLE: "keeper",
      KEEPER_SWEEP_FLOAT_ETH: "2.4",
      KEEPER_SWEEP_MIN_ETH: "0.05",
      KEEPER_TOPUP_LOW_ETH: "0.01",
      KEEPER_TOPUP_TARGET_ETH: "0.03",
      KEEPER_PEER_ADDRESS: "0x00000000000000000000000000000000000000bb",
      TREASURY_SAFE: "0x00000000000000000000000000000000000000cc",
    });
    expect(set.sweep).toEqual({ enabled: true, floatWei: 24n * 10n ** 17n, minWei: 5n * 10n ** 16n, topUpLowWei: 10n ** 16n, topUpTargetWei: 3n * 10n ** 16n });
    expect(set.warnings.filter((w) => /SWEEP|TOPUP|TREASURY/.test(w))).toEqual([]);
    expect(describeConfig(set).find((l) => l.startsWith("treasury"))).toBe(
      "treasury     dry run: logs what it would send; tops the API box's keeper up to 0.03 HYPE below 0.01 HYPE, then sweeps the balance above 2.4 HYPE (KEEPER_SWEEP_FLOAT_ETH) to TREASURY_SAFE 0x00000000000000000000000000000000000000cc at most once a day, from 0.05 HYPE",
    );
    expect(problems({ BOX_ROLE: "keeper", KEEPER_TOPUP_LOW_ETH: "0.05", KEEPER_TOPUP_TARGET_ETH: "0.04" })).toEqual(["KEEPER_TOPUP_LOW_ETH, KEEPER_TOPUP_TARGET_ETH: the top-up target must be above the low mark"]);
    expect(problems({ KEEPER_SWEEP_MIN_ETH: "0", KEEPER_SWEEP_FLOAT_ETH: "much", KEEPER_WAIVER_BUDGET_ETH: "-1" })).toEqual([
      "KEEPER_WAIVER_BUDGET_ETH: must be a decimal HYPE amount such as 0.01",
      "KEEPER_SWEEP_FLOAT_ETH: must be a decimal HYPE amount such as 0.01",
      "KEEPER_SWEEP_MIN_ETH: must be above 0, so dust is never swept",
    ]);
  });

  test("API limits: 2 per IP without a key in every network, the site's hosts per network, every value named when bad", () => {
    for (const network of ["mainnet", "testnet"] as const) {
      expect(loadConfig({ BOX_NETWORK: network }).limits).toMatchObject({ windowMs: 60_000, external: 2, key: 30, site: 300, siteIp: 3_000, session: 20, sessionGlobal: 600, issuePerIp: 3, issuePerAddress: 3 });
    }
    expect(loadConfig({}).limits).toMatchObject({ siteHosts: ["sagitta.broker", "www.sagitta.broker"], domain: "api.sagitta.broker" });
    expect(loadConfig({ BOX_NETWORK: "testnet" }).limits).toMatchObject({
      siteHosts: ["staging.sagitta.broker", "*.sagitta-ely.pages.dev"],
      domain: "api-staging.sagitta.broker",
    });
    const set = loadConfig({
      SITE_HOSTS: "Sagitta.Broker, localhost *.example.pages.dev sagitta.example.",
      API_SITE_LIMIT: "900",
      API_SITE_IP_LIMIT: "1800",
      API_SESSION_LIMIT: "50",
      API_SESSION_GLOBAL_LIMIT: "900",
      API_KEY_LIMIT: "60",
      API_EXTERNAL_LIMIT: "5",
      API_LIMIT_WINDOW_MS: "30000",
      API_KEY_ISSUE_IP_LIMIT: "10",
      API_KEY_ISSUE_ADDRESS_LIMIT: "2",
    }).limits;
    expect(set).toMatchObject({ siteHosts: ["sagitta.broker", "localhost", "*.example.pages.dev", "sagitta.example"], site: 900, siteIp: 1_800, session: 50, sessionGlobal: 900, key: 60, external: 5, windowMs: 30_000, issuePerIp: 10, issuePerAddress: 2 });
    expect(describeConfig(loadConfig({})).find((l) => l.startsWith("api limits"))).toBe(
      "api limits   per 60 s: 2 per IP without a key, 30 per key, 300 per site token and 3000 per IP across them; keys 3/day per IP, 3/day per address",
    );
    for (const bad of ["https://sagitta.broker", "sagitta.broker/path", "a.*.example.com", "*.", "sagitta.broker:443", "-x.example.com"]) {
      expect(problems({ SITE_HOSTS: bad }), bad).toEqual(["SITE_HOSTS: each must be a hostname such as sagitta.broker, or *.example.pages.dev for one label under a host"]);
    }
    // the variable an Origin check used to read is named, with what replaced it
    expect(loadConfig({ SITE_ORIGINS: "https://sagitta.broker" }).warnings).toEqual([
      "SITE_ORIGINS: no longer read: an Origin grants nothing, the site tier needs a site token (SITE_HOSTS names the site's hosts)",
    ]);
    // so are the RPC relay's: the box serves no RPC over HTTP, and the arena's chain budget is fixed
    const relay = loadConfig({ RELAY_IP_LIMIT: "100000", RELAY_IP_WINDOW_MS: "10000" });
    expect(relay.warnings).toEqual([
      "RELAY_IP_LIMIT: no longer read: the box serves no RPC over HTTP (owner, 2026-11-07); remove it",
      "RELAY_IP_WINDOW_MS: no longer read: the box serves no RPC over HTTP (owner, 2026-11-07); remove it",
    ]);
    expect(relay.chainReads).toEqual({ windowMs: 10_000, maxPerWindow: 120 });
    expect(problems({ API_EXTERNAL_LIMIT: "0", API_KEY_LIMIT: "x" })).toEqual(["API_KEY_LIMIT: must be an integer from 1 to 1000000", "API_EXTERNAL_LIMIT: must be an integer from 1 to 1000000"]);
    expect(loadConfig({ API_EXTRENAL_LIMIT: "5" }).warnings.some((w) => w.startsWith("API_EXTRENAL_LIMIT"))).toBe(true);
  });

  test("site sessions: off without TURNSTILE_SECRET_KEY, on with it; the secret is never shown", () => {
    const off = loadConfig({});
    expect(off.turnstile).toBeNull();
    expect(describeConfig(off).find((l) => l.startsWith("site "))).toBe("site         sessions off (TURNSTILE_SECRET_KEY unset): no one gets the site tier");
    const secret = "0x4AAAAAAAconfig-test-secret-xyz";
    const on = loadConfig({ TURNSTILE_SECRET_KEY: secret, BOX_NETWORK: "testnet" });
    expect(on.turnstile?.secret.reveal()).toBe(secret);
    expect(on.warnings).toEqual([]);
    expect(describeConfig(on).find((l) => l.startsWith("site "))).toBe(
      "site         sessions on (Turnstile, passed on staging.sagitta.broker *.sagitta-ely.pages.dev), 20 new sessions per IP and 600 in all per 60 s",
    );
    const shown = [JSON.stringify(on, (_k, v) => (typeof v === "bigint" ? String(v) : v)), Bun.inspect(on), ...describeConfig(on)].join("\n");
    expect(shown).not.toContain(secret);
    expect(problems({ TURNSTILE_SECRET_KEY: "short" })).toEqual(["TURNSTILE_SECRET_KEY: must be the widget's secret key from the Cloudflare dashboard (Turnstile)"]);
  });

  test("Cloudflare's test secrets and example.com only on a local box: loopback, with no tunnel in front", () => {
    const local = { BOX_HOST: "127.0.0.1", BOX_TRUST_CLOUDFLARE: "0" };
    expect(loadConfig(local).local).toBe(true);
    expect(loadConfig({}).local).toBe(false); // loopback, but behind the tunnel: production
    expect(loadConfig({ BOX_HOST: "0.0.0.0", BOX_TRUST_CLOUDFLARE: "0" }).local).toBe(false);
    for (const secret of ["1x0000000000000000000000000000000AA", "2x0000000000000000000000000000000AA", "3x0000000000000000000000000000000AA"]) {
      expect(problems({ TURNSTILE_SECRET_KEY: secret }), secret).toEqual([
        "TURNSTILE_SECRET_KEY: is one of Cloudflare's test secrets, which decide every check the same way: only a local box (BOX_HOST loopback, BOX_TRUST_CLOUDFLARE=0) may use one",
      ]);
      expect(problems({ TURNSTILE_SECRET_KEY: secret, BOX_HOST: "::1" }), secret).toHaveLength(1);
      expect(loadConfig({ ...local, TURNSTILE_SECRET_KEY: secret }).turnstile?.secret.reveal()).toBe(secret);
    }
    for (const hosts of ["example.com", "sagitta.broker example.com", "EXAMPLE.COM."]) {
      expect(problems({ SITE_HOSTS: hosts }), hosts).toEqual([
        "SITE_HOSTS: example.com is the hostname of Cloudflare's test keys, which anyone can pass: only a local box (BOX_HOST loopback, BOX_TRUST_CLOUDFLARE=0) may list it",
      ]);
    }
    expect(loadConfig({ ...local, SITE_HOSTS: "example.com" }).limits.siteHosts).toEqual(["example.com"]);
    // a lookalike is just a host
    expect(loadConfig({ SITE_HOSTS: "example.com.evil.test" }).limits.siteHosts).toEqual(["example.com.evil.test"]);
  });

  test("the switch-over: the API box with a peer keeper must be the standby; the keeper box is always the primary", () => {
    const peer = { KEEPER_PEER_ADDRESS: "0x00000000000000000000000000000000000000bb" };
    expect(problems(peer)).toEqual([expect.stringContaining("KEEPER_ROLE, KEEPER_PEER_ADDRESS: the API box has a peer keeper")]);
    expect(problems({ ...peer, KEEPER_ROLE: "primary" })).toHaveLength(1);
    expect(loadConfig({ ...peer, KEEPER_ROLE: "standby" }).keeper.role).toBe("standby");
    expect(loadConfig({ ...peer, BOX_ROLE: "keeper" }).keeper.role).toBe("primary");
  });

  test("mainnet without backups or Healthchecks: named loudly (check-config prints them first), never on testnet", () => {
    const bare = pre({});
    expect(bare.gaps).toEqual([expect.stringContaining("R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY: unset on mainnet"), expect.stringContaining("HC_PING_*: no Healthchecks check on mainnet")]);
    expect(describeConfig(bare).filter((l) => l.startsWith("WARNING"))).toHaveLength(2);
    // backups without BACKUP_PUBLIC_KEY go up unencrypted: named too
    const sealed = { BACKUP_PUBLIC_KEY: "A".repeat(400) };
    expect(pre(full).gaps).toEqual([expect.stringContaining("BACKUP_PUBLIC_KEY: unset on mainnet"), "HC_PING_BACKUP: unset on mainnet, so nothing outside the box notices that part stop"]);
    // the API box's checks: keeper, backup, indexer; one missing is named
    expect(pre({ ...full, ...sealed }).gaps).toEqual(["HC_PING_BACKUP: unset on mainnet, so nothing outside the box notices that part stop"]);
    expect(pre({ ...full, ...sealed, HC_PING_BACKUP: FAKE.hcUuid }).gaps).toEqual([]);
    // the keeper box: keeper and backup (no indexer)
    const k = pre({ BOX_ROLE: "keeper", HC_PING_KEEPER: FAKE.hcUuid });
    expect(k.gaps).toEqual([expect.stringContaining("the keeper box's database"), "HC_PING_BACKUP: unset on mainnet, so nothing outside the box notices that part stop"]);
    expect(pre({ BOX_NETWORK: "testnet" }).gaps).toEqual([]);
  });

  test("share-card cache misses per IP: API_CARD_MISS_LIMIT, 60 by default", () => {
    expect(loadConfig({}).limits.cardMiss).toBe(60);
    expect(loadConfig({ API_CARD_MISS_LIMIT: "5" }).limits.cardMiss).toBe(5);
    expect(problems({ API_CARD_MISS_LIMIT: "0" })).toEqual([expect.stringContaining("API_CARD_MISS_LIMIT")]);
  });

  test("Elysium's deployment record, once deployed, is the relay's deployment; ELYSIUM_* may only repeat it", () => {
    const record = elysiumRecord(99_801);
    // the committed mainnet record is pending, so a mainnet box's relay takes its deployment from ELYSIUM_* alone; the
    // testnet's is deployed (staging, 2026-11-30), so a testnet box's relay deployment is that record's
    expect(loadConfig({}).elysium).toMatchObject({ record: null, deployment: null });
    const staged = loadConfig({ BOX_NETWORK: "testnet" }).elysium;
    expect(staged.deployment).toMatchObject({ signerSet: staged.record?.core.signerSet, registry: staged.record?.core.registry });
    const c = loadConfig({ BOX_NETWORK: "testnet" }, { elysium: record });
    expect(c.elysium.record?.core.signerSet).toBe(ELY.signerSet);
    const ofRecord = { signerSet: ELY.signerSet, registry: ELY.registry, fromBlock: 7_000, hypeUsd: ELY.hypeUsd };
    expect(c.elysium.deployment).toEqual(ofRecord);
    // the same deployment repeated is fine; another is refused
    expect(loadConfig({ BOX_NETWORK: "testnet", ELYSIUM_SIGNER_SET: ELY.signerSet, ELYSIUM_REGISTRY: ELY.registry, ELYSIUM_FROM_BLOCK: "1" }, { elysium: record }).elysium.deployment).toEqual(ofRecord);
    expect(() => loadConfig({ BOX_NETWORK: "testnet", ELYSIUM_SIGNER_SET: R(12), ELYSIUM_REGISTRY: ELY.registry, ELYSIUM_FROM_BLOCK: "1" }, { elysium: record })).toThrow(/name another deployment than Elysium's record/);
  });
});

describe("the relay's settings (config.ts `elysium`)", () => {
  const RELAY = { ELYSIUM_SIGNER_SET: "0x0000000000000000000000000000000000005e75", ELYSIUM_REGISTRY: "0x0000000000000000000000000000000000000e91", ELYSIUM_FROM_BLOCK: "12000000" } as const;
  const PEER = "0x00000000000000000000000000000000000000bb";

  test("the relay's deployment: the SignerSet, the Registry (every factory version's markets) and the first block; the HYPE/USD feed predicted", () => {
    const c = loadConfig(RELAY);
    expect(c.elysium.deployment).toEqual({ signerSet: RELAY.ELYSIUM_SIGNER_SET, registry: RELAY.ELYSIUM_REGISTRY, fromBlock: 12_000_000, hypeUsd: null });
    // before the record (core.json between the deploy's passes): the signer reads these, the box's lanes wait for the record
    expect(describeConfig(c).find((l) => l.startsWith("elysium"))).toContain(`registry ${RELAY.ELYSIUM_REGISTRY} (every factory version's markets) from block 12000000, waiting for the network's record to be deployed`);
    expect(describeConfig(rh(RELAY)).find((l) => l.startsWith("elysium"))).toContain("off on this test chain (4663)");
    // the factory alone no longer names a deployment: named as retired
    expect(loadConfig({ ELYSIUM_FACTORY: "0x0000000000000000000000000000000000000fac" }).warnings).toContain(
      "ELYSIUM_FACTORY: no longer read: the relay finds every factory version's markets from the Registry; set ELYSIUM_REGISTRY (core.json's registry) instead",
    );
    // a misspelt ELYSIUM_ variable is named
    expect(loadConfig({ ELYSIUM_SIGNERSET: "x" }).warnings).toContain("ELYSIUM_SIGNERSET: not a variable the box reads (typo?)");
  });

  test("a box with a peer must name it, or the watchdog would fire on the other box's rounds", () => {
    // the keeper box always has the API box beside it
    expect(() => loadConfig({ ...RELAY, BOX_ROLE: "keeper" })).toThrow(/KEEPER_PEER_ADDRESS: the keeper box's watchdog takes the API box's keeper/);
    expect(loadConfig({ ...RELAY, BOX_ROLE: "keeper", KEEPER_PEER_ADDRESS: PEER }).keeper.peerAddress).toBe(PEER);
    // the API box's standby has the keeper box beside it
    expect(() => loadConfig({ ...RELAY, KEEPER_ROLE: "standby" })).toThrow(/KEEPER_PEER_ADDRESS: the standby's watchdog/);
    expect(loadConfig({ ...RELAY, KEEPER_ROLE: "standby", KEEPER_PEER_ADDRESS: PEER }).keeper.role).toBe("standby");
    // a lone API box (no keeper box yet) has no other poster; without the relay, nothing is asked of either
    expect(loadConfig(RELAY).keeper.peerAddress).toBeNull();
    expect(loadConfig({ BOX_ROLE: "keeper" }).role).toBe("keeper");
    // the posters the watchdog takes: both boxes' keepers
    const both = loadConfig({ ...RELAY, BOX_ROLE: "keeper", KEEPER_ADDRESS: "0x00000000000000000000000000000000000000aa", KEEPER_PEER_ADDRESS: PEER });
    expect(relayPosters(both)).toEqual(["0x00000000000000000000000000000000000000aa", PEER]);
    expect(describeConfig(both).find((l) => l.startsWith("elysium"))).toContain(`takes rounds from 0x00000000000000000000000000000000000000aa, ${PEER}`);
  });

  test("the relay runs once the box's chain is Elysium and its record's Registry is the relay's", () => {
    // before the record: off; with it deployed, on, on both networks
    const c = loadConfig(RELAY);
    expect(relayRuns(c)).toBe(false);
    for (const [network, chainId] of [["mainnet", 99_901], ["testnet", 99_801]] as const) expect(relayRuns(loadConfig({ BOX_NETWORK: network }, { elysium: elysiumRecord(chainId) }))).toBe(true);
    const on = loadConfig({}, { elysium: elysiumRecord(99_901) });
    // a Registry that is not the relay's, or a chain that is not Elysium (Robinhood Chain's tests): off
    expect(relayRuns({ ...on, deployment: { ...on.deployment!, core: { ...on.deployment!.core, registry: "0x0000000000000000000000000000000000000e92" } } })).toBe(false);
    expect(relayRuns({ ...on, chainId: 4663 })).toBe(false);
    expect(relayRuns(rh(RELAY))).toBe(false);
  });
});

describe("this line's units, targets and names in the box's operator texts", () => {
  test("each box's own unit and deploy.sh target, never the other lines' (sagitta-box, sagitta-keeper; env production)", () => {
    const of = (network: "mainnet" | "testnet", role: "api" | "keeper") => [boxUnit({ network, role }), boxTarget({ network, role })];
    expect(of("mainnet", "api")).toEqual(["sagitta-ely-box", "ely-production"]);
    expect(of("mainnet", "keeper")).toEqual(["sagitta-ely-keeper", "ely-keeper"]);
    expect(of("testnet", "api")).toEqual(["sagitta-ely-box-staging", "ely-staging"]);
    expect(of("testnet", "keeper")).toEqual(["sagitta-ely-staging-keeper", "ely-staging-keeper"]);
  });

  test("a missing safeguard is set under this line's .env names, then this box's env and deploy", () => {
    const api = safeguardTodo({ network: "mainnet", role: "api" });
    expect(api).toContain("ELYSIUM_R2_ACCESS_KEY_ID and ELYSIUM_R2_SECRET_ACCESS_KEY");
    expect(api).toContain("ELYSIUM_BACKUP_PUBLIC_KEY");
    expect(api).toContain("ELYSIUM_HC_PING_<NAME>");
    expect(api).toContain("infra/box/deploy.sh env ely-production and deploy.sh ely-production");
    const keeper = safeguardTodo({ network: "mainnet", role: "keeper" });
    expect(keeper).toContain("ELYSIUM_KEEPER_BOX_R2_ACCESS_KEY_ID");
    expect(keeper).toContain("ELYSIUM_KEEPER_BOX_HC_PING_<NAME>");
    expect(keeper).toContain("the sealing key ELYSIUM_BACKUP_PUBLIC_KEY");
    expect(keeper).toContain("deploy.sh env ely-keeper and deploy.sh ely-keeper");
    for (const t of [api, keeper]) expect(t).not.toMatch(/runbook 9|sagitta-box|sagitta-keeper\b|env production|env keeper\b/);
  });
});

describe("Robinhood Chain as a memecoin origin (config.ts rhOrigin): a provider's key in a header", () => {
  const KEY = "solid-rpc-header-key-0123456789abcdef";
  const SOLID = "https://rpc.solidrpc.io/evm/4663";
  const keyed = { ELYSIUM_RH_RPC_URL: SOLID, ELYSIUM_RH_RPC_API_KEY: KEY };

  test("ELYSIUM_RH_RPC_API_KEY is X-API-Key on ELYSIUM_RH_RPC_URL's origin, the archive's only when it shares it, never the official endpoint's", () => {
    const c = loadConfig({ ...keyed, ELYSIUM_RH_ARCHIVE_RPC_URL: `${SOLID}/archive` });
    const [provider, official] = c.rhOrigin.upstreams;
    expect([provider!.name, official!.name]).toEqual(["rh-provider", "rh-official"]);
    expect(provider!.headers?.["X-API-Key"]?.reveal()).toBe(KEY);
    expect(official!.headers).toBeUndefined();
    expect(c.rhOrigin.archive!.headers?.["X-API-Key"]?.reveal()).toBe(KEY);
    // an archive on another origin gets no key; no key set, no header anywhere
    expect(loadConfig({ ...keyed, ELYSIUM_RH_ARCHIVE_RPC_URL: "https://rh-archive.provider.example/k" }).rhOrigin.archive!.headers).toBeUndefined();
    expect(loadConfig({ ELYSIUM_RH_RPC_URL: SOLID }).rhOrigin.upstreams.every((u) => u.headers === undefined)).toBe(true);
    // check-config says it is keyed by header, never the key; nor does the config's JSON
    const lines = describeConfig(c);
    expect(lines.find((l) => l.startsWith("rh origin"))).toBe("rh origin    rh-provider (keyed by header), rh-official; archive rh-archive (keyed by header)");
    expect(lines.join("\n")).not.toContain(KEY);
    expect(JSON.stringify(c, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).not.toContain(KEY);
    expect(Bun.inspect(c)).not.toContain(KEY);
    // the key with no endpoint, or one that cannot be a header, is named and never echoed
    expect(problems({ ELYSIUM_RH_RPC_API_KEY: KEY })).toEqual(["ELYSIUM_RH_RPC_API_KEY: set ELYSIUM_RH_RPC_URL too (the key is sent to its origin only), or neither"]);
    const spaced = problems({ ELYSIUM_RH_RPC_URL: SOLID, ELYSIUM_RH_RPC_API_KEY: "has a space-inside" });
    expect(spaced).toEqual(["ELYSIUM_RH_RPC_API_KEY: does not look like an API key (8 to 1024 printable characters, no spaces)"]);
    expect(spaced.join("\n")).not.toContain("space-inside");
  });

  test("the RPC client sends the key to its own upstream only: not to the fallback it falls back to, never in a log line, no redirect followed", async () => {
    const c = loadConfig(keyed);
    const seen: { origin: string; key: string | null; redirect: string | undefined }[] = [];
    const lines: string[] = [];
    const log = createLogger({ level: "debug", sink: (l) => void lines.push(l) });
    const client = new RpcClient(c.rhOrigin.upstreams, {
      userAgent: "sagitta-test",
      log,
      probeIntervalMs: 0,
      retryBreathMs: 0,
      fetch: async (url, init) => {
        seen.push({ origin: new URL(url).origin, key: new Headers(init.headers).get("x-api-key"), redirect: init.redirect });
        // the provider refuses (as it does a URL with no key), echoing what it was sent; the official endpoint answers
        if (url.startsWith(SOLID)) return new Response(JSON.stringify({ error: `Missing or invalid API key: ${KEY}` }), { status: 401 });
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1237" }));
      },
    });
    // twice: the provider's third refusal rests it, which is logged
    for (let i = 0; i < 2; i++) expect(await client.call<string>("eth_chainId", [], { priority: "keeper" })).toBe("0x1237");
    expect(seen.slice(0, 3).map((x) => [x.origin, x.key])).toEqual([
      ["https://rpc.solidrpc.io", KEY],
      ["https://rpc.solidrpc.io", KEY],
      ["https://rpc.mainnet.chain.robinhood.com", null],
    ]);
    // every request to the provider carried the key with no redirect to follow; none to the official endpoint did
    for (const x of seen) expect(x).toEqual(x.origin === "https://rpc.solidrpc.io" ? { origin: x.origin, key: KEY, redirect: "error" } : { origin: "https://rpc.mainnet.chain.robinhood.com", key: null, redirect: undefined });
    expect(lines.some((l) => l.includes("upstream resting") && l.includes("rh-provider"))).toBe(true);
    // a library's error that carries the key (a fetch error's text) is scrubbed from the line too
    log.error(`fetch failed with X-API-Key ${KEY}`);
    expect(lines.join("\n")).not.toContain(KEY);
  });
});

describe("the env examples", () => {
  test("every ELYSIUM_ variable the box and the signer read is listed in .env.example and in each box env example", () => {
    const root = join(import.meta.dir, "..", "..", "..");
    const names = [...new Set([...KNOWN_VARIABLES.filter((n) => n.startsWith("ELYSIUM_")), ...SIGNER_VARIABLES, "HELIUS_API_KEY", "JUPITER_API_KEY"])];
    expect(names).toContain("ELYSIUM_HC_PING_SIGNER");
    for (const file of [".env.example", "infra/box/box.env.example", "infra/box/keeper-box.env.example", "infra/box/box-staging.env.example", "infra/box/keeper-box-staging.env.example"]) {
      const text = readFileSync(join(root, file), "utf8");
      for (const n of names) expect({ file, n, listed: new RegExp(`\\b${n}\\b`).test(text) }).toEqual({ file, n, listed: true });
    }
  });
});
