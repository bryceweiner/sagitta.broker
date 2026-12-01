// Shared decision 4 (docs/decisions.md, "The box on Elysium"): the box runs on Elysium, and every Elysium lane activates
// on both of its networks (99901 and 99801) once the network's record is deployed: the relay, the watchdog and the
// sentinel's brake, the stock watch, the listings, the indexer's readings fold, the share prices, governance's feed
// identity, /api/price on the HYPE/USD feed, the burn lane on V4StateRoots, and beside the record's V4MarketFactory
// (version 2, Montra coins: memecoins M4) the v4 market prover, its alarm and the make-whole check. The Robinhood Chain
// watches (the Pons and quote watches) stay dormant there, and the Robinhood Chain networks, kept for its tests, run none
// of Elysium's. Nothing leaves 127.0.0.1.

import { afterEach, describe, expect, test } from "bun:test";
import { buildCore } from "../src/app";
import { type BoxConfig, loadConfig, relayRuns } from "../src/config";
import { BURN_LANE } from "../src/keeper/burn";
import { RELAY_LANE } from "../src/keeper/relay";
import { LISTINGS_LANE } from "../src/listings/chores";
import { createLogger } from "../src/log";
import { relayedSignerSet, sagittaApi, sagittaPluginOptions } from "../src/sagitta/module";
import { ELY, elysiumRecord } from "./elysium-record";
import { tempDir } from "./fakes";

const KEEPER = "0x00000000000000000000000000000000000000aa";
const PEER = "0x00000000000000000000000000000000000000bb";
// anvil's public development account 0: a throwaway key everyone knows
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const quiet = { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const ENV = {
  mainnet: { BOX_NETWORK: "mainnet", ELYSIUM_RPC_URL: "http://127.0.0.1:9/", ELYSIUM_PUBLIC_RPC_URL: "http://127.0.0.1:9/" },
  testnet: { BOX_NETWORK: "testnet", ELYSIUM_TESTNET_RPC_URL: "http://127.0.0.1:9/", ELYSIUM_TESTNET_PUBLIC_RPC_URL: "http://127.0.0.1:9/" },
} as const;

function box(config: BoxConfig) {
  const core = buildCore(config, quiet);
  cleanups.push(() => core.close());
  const lanes = Object.fromEntries(core.keeper.status().lanes.map((l) => [l.name, l.chores]));
  return { core, chores: core.keeper.status().chores, lanes };
}

/** The v4 markets' lanes: on Elysium beside the record's V4MarketFactory (Montra coins), as on Robinhood Chain. */
const V4_LANES = ["prove", "prove-fetch", "prove-markets", "prove-watch", "forfeit-watch"];
const RH_ONLY = ["pons-hooks", "quote-squat"];

describe("every Elysium lane on Elysium's networks", () => {
  for (const [network, chainId] of [["mainnet", 99_901], ["testnet", 99_801]] as const) {
    test(`${network} (${chainId}), the keeper box: the market chores, the relay, the watchdog, the stock watch, the burn lane on V4StateRoots and the v4 prover on the V4MarketFactory`, () => {
      const tmp = tempDir();
      cleanups.push(() => tmp.cleanup());
      const config = loadConfig({ ...ENV[network], BOX_ROLE: "keeper", BOX_DATA_DIR: tmp.dir, KEEPER_PRIVATE_KEY: KEY, KEEPER_PEER_ADDRESS: PEER, BURN_ENABLED: "1" }, { elysium: elysiumRecord(chainId) });
      expect([config.chain, config.chainId, relayRuns(config)]).toEqual(["elysium", chainId, true]);
      // the record's V4StateRoots and its V4MarketFactory (version 2): the burn, and the v4 markets' prover
      expect(config.deployment?.v4).toEqual({ stateRoots: ELY.v4StateRoots, poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", factory: ELY.v4Factory });
      expect(config.prover.enabled).toBe(true);
      const { core, chores, lanes } = box(config);
      for (const c of ["markets", "retire", "execute", "claim", "relay", "relay-hype", "watchdog", "stock-watch", "prover-fees", "burn", "burn-claim", "burn-depth", ...V4_LANES]) expect(chores, c).toContain(c);
      expect(lanes[RELAY_LANE]).toEqual(["relay", "relay-hype"]);
      expect(lanes[BURN_LANE]).toEqual(["burn", "burn-claim"]);
      expect(lanes.prove).toEqual(["prove"]);
      // the Robinhood Chain watches stay dormant; the listings and the governance alerts are the API box's
      for (const c of [...RH_ONLY, "governance", "listings-watch", "listings-execute", "listings-launch"]) expect(chores, c).not.toContain(c);
      // the keeper signs for Elysium's chain
      expect(core.signer?.address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    });

    test(`${network} (${chainId}), the API box: the standby's relay and watchdog, the listings, governance by feed identity, the readings fold and the share prices`, () => {
      const tmp = tempDir();
      cleanups.push(() => tmp.cleanup());
      const config = loadConfig({ ...ENV[network], BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, KEEPER_ROLE: "standby", KEEPER_PEER_ADDRESS: PEER, LISTINGS_ENABLED: "1" }, { elysium: elysiumRecord(chainId) });
      const { core, chores, lanes } = box(config);
      // the standby's prover too (it posts a target only once it is still unposted after its delay)
      for (const c of ["relay", "relay-hype", "watchdog", "stock-watch", "governance", ...V4_LANES]) expect(chores, c).toContain(c);
      expect(lanes[LISTINGS_LANE]).toEqual(["listings-watch", "listings-execute", "listings-launch"]);
      for (const c of RH_ONLY) expect(chores, c).not.toContain(c);
      // governance checks a scheduled setFeed by feed identity against the record's SignerSet, named with its own ABI
      expect(relayedSignerSet(config)).toBe(ELY.signerSet);
      expect(core.deps.alerts.names.known(ELY.signerSet)).toBe("SignerSet");
      // the indexer folds the readings ledger from the SignerSet, from the record's first block, bound to Elysium's chain
      expect(sagittaPluginOptions(config, config.keeper.marketsFromBlock!)).toMatchObject({ registry: ELY.registry, burnVault: ELY.burnVault, chainId, startBlock: 7_000, signerSet: ELY.signerSet, v4StateRoots: ELY.v4StateRoots });
      // the API reads the stock tokens' share-price multipliers from Solana, and the chain through Elysium's viem chain
      const api = sagittaApi(core.deps, () => null);
      expect(api.o.scaled).not.toBeNull();
      expect(api.o.chainId).toBe(chainId);
      expect(api.o.client?.chain?.id).toBe(chainId);
      // its deployment carries the relay, so every payee guard the API builds refuses the SignerSet and the relayed feeds
      expect(api.o.deployment?.relay).toEqual({ signerSet: ELY.signerSet, feeds: [ELY.hypeUsd, ELY.feeds.SOL, ELY.feeds.TSLAX, ELY.feeds.TSLAON] });
      expect(api.o.deployment?.core.marketFacets).toEqual([...ELY.facets]);
      expect(api.o.deployment?.v4).toBeUndefined();
    });
  }

  test("Robinhood Chain (its tests): none of Elysium's lanes, whatever ELYSIUM_* says", () => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    const config = loadConfig(
      { BOX_NETWORK: "testnet", BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, RH_TESTNET_RPC_URL: "http://127.0.0.1:9/", LISTINGS_ENABLED: "1", ELYSIUM_SIGNER_SET: ELY.signerSet, ELYSIUM_REGISTRY: ELY.registry, ELYSIUM_FROM_BLOCK: "1" },
      // no Elysium record on the test chain: the committed testnet record is deployed and names another deployment
      { chain: "robinhood", elysium: null },
    );
    expect([config.chain, config.chainId, relayRuns(config)]).toEqual(["robinhood", 46_630, false]);
    const { core, chores } = box(config);
    for (const c of ["relay", "relay-hype", "watchdog", "stock-watch", "listings-watch", "listings-execute", "listings-launch"]) expect(chores, c).not.toContain(c);
    expect(relayedSignerSet(config)).toBeNull();
    expect(sagittaPluginOptions(config, 1)?.signerSet).toBeUndefined();
    expect(sagittaApi(core.deps, () => null).o.scaled).toBeNull();
  });

  test("a record without V4StateRoots and V4MarketFactory (testnet staging's): no burn lane and no v4 market lane", () => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    const bare = elysiumRecord(99_801, (r) => {
      r.core.v4StateRoots = null;
      r.core.v4Factory = null;
    });
    const config = loadConfig({ ...ENV.testnet, BOX_ROLE: "keeper", BOX_DATA_DIR: tmp.dir, KEEPER_PRIVATE_KEY: KEY, KEEPER_PEER_ADDRESS: PEER, BURN_ENABLED: "1" }, { elysium: bare });
    expect(config.deployment?.v4).toBeUndefined();
    expect(config.prover.enabled).toBe(false);
    const { chores } = box(config);
    expect(chores).toContain("relay");
    for (const c of [...V4_LANES, "burn"]) expect(chores, c).not.toContain(c);
  });

  test("before the record (pending, or none yet): no market job, no Elysium lane", () => {
    for (const [network, chainId] of [["mainnet", 99_901], ["testnet", 99_801]] as const) {
      for (const elysium of [null, elysiumRecord(chainId, (r) => (r.status = "pending"))]) {
        const tmp = tempDir();
        cleanups.push(() => tmp.cleanup());
        const config = loadConfig({ ...ENV[network], BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, LISTINGS_ENABLED: "1" }, { elysium });
        expect(config.deployment).toBeNull();
        expect(box(config).chores).toEqual(["chain-head", "keeper-balance"]);
      }
    }
  });
});
