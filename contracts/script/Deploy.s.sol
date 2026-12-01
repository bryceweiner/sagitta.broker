// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {Vm} from "forge-std/Vm.sol";
import {SagittaTimelock} from "../src/gov/SagittaTimelock.sol";
import {ListingLib} from "../src/core/lib/ListingLib.sol";
import {IBurnVault} from "../src/interfaces/IBurnVault.sol";
import {IMarket} from "../src/interfaces/IMarket.sol";
import {IFactoryBase, IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../src/interfaces/IRegistry.sol";
import {ISignerSet} from "../src/interfaces/IRelay.sol";
import {IV4StateRoots, PoolKey} from "../src/interfaces/IV4.sol";
import {IV4MarketFactory} from "../src/interfaces/IV4MarketFactory.sol";
import {V4BurnPrice} from "../src/v4/V4BurnPrice.sol";
import {V4Burner} from "../src/v4/V4Burner.sol";
import {DeployCore, ICreateX, ILaunchFeedCheck, LaunchFeedCheck} from "./DeployCore.sol";
import {LaunchConfig} from "./LaunchConfig.sol";
import {IMarketApi} from "../src/interfaces/IMarketApi.sol";

/// @notice The two Safe views the deploy checks SAFE with.
interface ISafeMin {
    function getThreshold() external view returns (uint256);
    function getOwners() external view returns (address[] memory);
    /// @dev Safe 1.4.1 ModuleManager: a page of enabled modules from `start` (SENTINEL_MODULES = address(1)).
    function getModulesPaginated(address start, uint256 pageSize)
        external
        view
        returns (address[] memory array, address next);
}

/// @title Deploy
/// @notice The deployment (core.md v2 §2) on Elysium through CreateX, with the launch setup applied and sealed by the
///         deployer (owner, 2026-11-10), in two passes of the same `run()`, each reusing whatever already exists at
///         its CreateX address:
///
///         1. Pass 1, broadcast by the deployer: the preflight (the chain, CreateX, the Safe on chain 99901, a
///            deployer that is none of the Safe, the guardian, the sentinel and the signers, the launch list, and the
///            house token's Montra pool when one is given: on launch day there is none yet, since $SAGITTA launches on
///            Montra after the first rounds), then SagittaTimelock, BurnVault (its bootstrapper the deployer), the
///            SignerSet (the guardian, the sentinel and the first signers), the Registry (its bootstrapper the
///            deployer, its feed owner the SignerSet), the SignerSet bound to the Registry, the HYPE/USD display feed
///            (the SignerSet's RelayedFeed for LaunchConfig.hypeUsd(), never registered), the Market's four facets and
///            its router, the version-1 MarketFactory (no V3 factory: no pool listings), V4StateRoots on Montra's
///            PoolManager, the version-2 V4MarketFactory on it (Montra coins), and every launch feed (a RelayedFeed the
///            SignerSet deploys). While any launch feed has no round yet, the pass stops there, naming them, and writes
///            core.json: the relay posts each feed's first round.
///         2. Pass 2, the same command with ELYSIUM_HOUSE_TOKEN (on chain 99901 it stops without it, before anything
///            is sent): everything is reused, every launch feed passes `_checkFeed` (it logs each
///            failure and stops, so no feed is dropped), and the deployer sends the launch setup (owner, 2026-11-28:
///            burns start at launch): the house pool's V4PoolOracle, V4BurnPrice and V4Burner (the pass waits first
///            while the pool's early-buy surcharge runs, since the burner reads the buy fee as it is built), the
///            BurnVault's bootstrap (the house token, the price source, the burner, maxSpend; it seals the vault), then
///            Registry.bootstrap (versions 1 and 2, the tunables, the SignerSet as guardian, the proof fee, one setFeed
///            per launch feed and the pin of the house token's Montra pool, so its own market lists that day) and the
///            seal, in one transaction. It asserts §2 step 3 (the delay and floor, the exact role
///            set from the RoleGranted logs on the pass that deployed the timelock, the wiring, the SignerSet, no
///            owner(), the size caps) and the bootstrap (the Registry sealed by exactly one Sealed(true), every tunable
///            and feed in place, the vault sealed with its setup, the deployer holding no power), and writes
///            `<DEPLOY_DIR>/<chainid>/core.json`.
///         3. `recordBootstrap()` (no broadcast): the bootstrap's transaction and block, from forge's broadcast record
///            (the receipt with the Registry's Sealed log), into core.json, once its input is checked to be exactly
///            bootstrap(the launch setup): the proof that nothing beyond the launch configuration was set. core.json's
///            status then reads "deployed". A forge script cannot know a transaction's hash while it runs, so this is
///            its own step.
///         4. `verify()` (no broadcast) re-asserts §2 step 3 and the bootstrap, checks that V4MarketFactory takes the
///            pinned house pool for the house token, simulates two markets on the first launch feed (one feed, two
///            markets at distinct addresses) and a pool listing refused (NoPool).
///         From the seal on, every Registry, BurnVault and SignerSet change is a timelock operation the Safe schedules
///         and anyone executes after 72 h; the guardian and the sentinel can only remove a signer and pause mints.
///
///         Environment (this line's own names are ELYSIUM_-prefixed, CLAUDE.md's env-name rule; SAFE, GUARDIAN,
///         DEPLOY_DIR, DRY_RUN and BOOTSTRAP_BROADCAST are the Robinhood Chain script's own inputs, kept with their
///         meaning): SAFE, GUARDIAN, ELYSIUM_SENTINEL and ELYSIUM_SIGNERS (comma-separated) are required;
///         ELYSIUM_SIGNER_THRESHOLD (default 1); ELYSIUM_HOUSE_TOKEN ($SAGITTA's address on Montra: launch day launches
///         it after pass 1 and the first rounds, owner 2026-12-01, so pass 1 runs without it; on chain 99901 run()
///         requires it from pass 2's work on, the burn modules, the bootstrap or the seal, or the check of a sealed
///         Registry, and recordBootstrap() and verify() require it; without it, elsewhere, the vault is sealed with
///         no setup);
///         ELYSIUM_LAUNCH_FEEDS (default <DEPLOY_DIR>/<chainid>/launch-feeds.json: a JSON array of {symbol, source,
///         feedClass, decimals, description}, written off chain from the config lists, with `source` a 32-byte hex
///         word and `feedClass` "Crypto" or "Equity24x5"; a symbol may repeat, a source may not; fs_permissions limit
///         it to deployments/); DEPLOY_DIR (default "deployments"); DRY_RUN (default false: true asserts the node is an
///         anvil fork and refuses anything else, so a rehearsal command line can never broadcast to the chain itself);
///         FOUNDRY_BROADCAST (forge's own; recordBootstrap() reads its run-latest.json there, default "broadcast"). On
///         chain 99901 SAFE must be a Safe in every run, a rehearsal included: a proxy of the SafeL2 1.4.1 singleton
///         answering getThreshold() >= 1 and getOwners() with at least that many owners, and no enabled module (fix
///         rounds 1 and 2). The testnet has no Safe 1.4.1, so there SAFE may be any account.
///
///         core.json (`_writeOutputs`) carries everything the Elysium deployment record's writer needs
///         (packages/config's 99901.json and 99801.json; docs/decisions.md, "Deploy record"): the chain, the status, the
///         start block, the launch time, the timelock delay, WHYPE, the deployer, the bootstrap's transaction and block,
///         every core address (the Market's four facets and the HYPE/USD feed among them), V4StateRoots and the
///         V4MarketFactory on it (`v4Factory`), the governance
///         keys (the Safe, the guardian, the sentinel, the signers and the threshold), the burn block (the BurnVault's
///         launch setup: the house token, its Montra pool's id, the pool oracle, the price source, the burner, its
///         skim and maxSpend; null with no house token or before the vault's setup), every launch feed as a row of
///         {symbol, source, feed, decimals, description, feedClass}, and the contracts' sizes.
///
///         Signing (docs/runbooks/elysium.md, launch-day steps 2 and 5): `--account <deployer> --sender <its
///         address>`, the address from `cast wallet address --account <deployer>`. forge takes run()'s msg.sender,
///         the deployer every CreateX salt and bootstrapper names, from --sender or a lone --private-key, never from
///         a keystore, so the preflight refuses Foundry's default sender before anything is simulated or written.
///
///         Rehearsal on an anvil fork of Elysium (nothing reaches the chain): `anvil --fork-url <Elysium RPC>`, a 1-of-1
///         Safe 1.4.1 created on the fork for SAFE, a live Montra coin standing in for $SAGITTA as ELYSIUM_HOUSE_TOKEN
///         (the fork is chain 99901, where the preflight requires it), the launch list in
///         deployments/dry-run/99901/launch-feeds.json, then
///             DRY_RUN=true SAFE=<the Safe> GUARDIAN=<g> ELYSIUM_SENTINEL=<s> ELYSIUM_SIGNERS=<k> \
///               ELYSIUM_HOUSE_TOKEN=<the coin> DEPLOY_DIR=deployments/dry-run FOUNDRY_BROADCAST=broadcast/dry-run \
///               forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --slow \
///               --private-key <anvil key>
///         (pass 1), each feed's first round signed by <k>'s key and posted, the same command again (pass 2), then
///         `--sig 'recordBootstrap()'` and `--sig 'verify()'` with the same environment (verify() holds the vault's setup
///         to ELYSIUM_HOUSE_TOKEN, so without it a vault set up for the coin fails as "set up with no house token"), and
///         RehearseMainnet.s.sol's markets() (with the same DEPLOY_DIR and FOUNDRY_BROADCAST, --broadcast) and trade();
///         each refuses any node but anvil.
///
///         Role layout (§2 step 3): the timelock holds DEFAULT_ADMIN over itself; the Safe holds PROPOSER and
///         CANCELLER; EXECUTOR is open (address(0)). No other contract has an admin: the Registry, the BurnVault and
///         the SignerSet obey the timelock (the deployer's bootstraps and binding are spent in the deploy), and the
///         Market's router and facets, both factories, V4StateRoots, the burn modules and every RelayedFeed have none.
contract Deploy is Script, DeployCore {
    /// @dev Salt entropy: bytes 21–31 of every CreateX salt are keccak256(SALT_TAG ‖ name)'s first 11 bytes.
    string internal constant SALT_TAG = "sagitta.core.v1.";

    bytes32 internal constant ROLE_GRANTED = keccak256("RoleGranted(bytes32,address,address)");
    /// @dev The Registry's and the BurnVault's Sealed(bool): each ends its bootstrapper's power.
    bytes32 internal constant SEALED = keccak256("Sealed(bool)");

    address internal _deployer;
    bool internal _freshTimelock;

    // ───────────────────────────── entry points ─────────────────────────────

    /// @notice One pass (see the contract's notes): pass 1 deploys and stops while a launch feed has no round; pass 2
    ///         reuses everything, checks every feed, bootstraps and seals. A sealed Registry is checked, never
    ///         bootstrapped again.
    function run() external returns (Core memory c) {
        _deployer = msg.sender;
        Params memory p = _params();
        LaunchConfig.FeedSpec[] memory fs = _launchFeeds();
        _preflight(p, fs);
        address[] memory feeds;
        bool sealedNow;
        (c, feeds, sealedNow) = _pass(p, fs);
        _checkCore(c, p, _deployer);
        if (sealedNow) {
            uint256 set = _checkBootstrap(c, p, fs, feeds, _deployer);
            // version 2, V4MarketFactory, comes with a PoolManager (Elysium mainnet: Montra coins)
            console2.log(
                "bootstrap: sealed with %s, the SignerSet as guardian and %s of %s feeds",
                c.registry.versionCount() == 1 ? "version 1" : "version 1 and version 2 (Montra coins)",
                set,
                fs.length
            );
            if (p.houseToken != address(0)) {
                console2.log(
                    "burn: the BurnVault burns %s from now on, at most %s wei a burn", p.houseToken, p.maxSpend
                );
            } else {
                console2.log("burn: no house token; the BurnVault is sealed with no setup (the timelock sets it)");
            }
        }
        _writeOutputs(c, p, fs, feeds);
        _log(c);
    }

    /// @notice No broadcast, after pass 2: the bootstrap's transaction hash and block into core.json (bootstrapTx,
    ///         bootstrapBlock), from forge's record of that pass's broadcast: the receipt, with status 1, that holds the
    ///         Registry's Sealed log, of the one transaction to the Registry that calls bootstrap, whose input must be
    ///         exactly bootstrap(_launchSetup(...)) for core.json's contracts and the launch list. That equality is what
    ///         proves the Registry holds the launch configuration and nothing more: run()'s and verify()'s state checks
    ///         find every expected entry but cannot see an extra one. BOOTSTRAP_BROADCAST names another record file
    ///         (default <FOUNDRY_BROADCAST>/<this script's file>/<chainid>/run-latest.json).
    function recordBootstrap() external {
        _checkHouseToken(_params());
        Core memory c = _readCore();
        require(c.registry.isSealed(), "the Registry is not sealed: pass 2 has not broadcast the bootstrap");
        LaunchConfig.FeedSpec[] memory fs = _launchFeeds();
        bytes32 expected =
            keccak256(abi.encodeCall(IRegistry.bootstrap, (_launchSetup(c, _params(), fs, _predictFeeds(c, fs)))));
        string memory file = vm.envOr(
            "BOOTSTRAP_BROADCAST",
            string.concat(
                vm.envOr("FOUNDRY_BROADCAST", string("broadcast")),
                "/",
                _scriptFile(),
                "/",
                vm.toString(block.chainid),
                "/run-latest.json"
            )
        );
        // forge's own broadcast record (fs_permissions: ./broadcast)
        // forge-lint: disable-next-line(unsafe-cheatcode)
        (bytes32 txHash, uint256 blockNumber) = _bootstrapReceipt(vm.readFile(file), address(c.registry), expected);
        string memory path = string.concat(_dir(), "/core.json");
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.writeJson(vm.toString(txHash), path, ".bootstrapTx");
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.writeJson(vm.toString(blockNumber), path, ".bootstrapBlock");
        // the record's status: the core is deployed, sealed with exactly the launch setup
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.writeJson("deployed", path, ".status");
        console2.log("bootstrap: transaction %s in block %s", vm.toString(txHash), blockNumber);
        console2.log("bootstrap: its input is exactly the launch setup");
    }

    /// @notice No broadcast: §2 step 3 and the bootstrap re-asserted on the deployed contracts (with core.json's
    ///         deployer, and the bootstrap's transaction recorded), then two markets on the first launch feed simulated
    ///         (they change the simulation's state only), each at its own addresses, and a pool listing refused.
    function verify() external {
        Params memory p = _params();
        _checkHouseToken(p);
        Core memory c = _readCore();
        address deployer = _recordedDeployer();
        _checkCore(c, p, deployer);
        LaunchConfig.FeedSpec[] memory fs = _launchFeeds();
        address[] memory feeds = _predictFeeds(c, fs);
        uint256 set = _checkBootstrap(c, p, fs, feeds, deployer);
        console2.log("bootstrap verified: sealed; %s of %s feeds allowlisted", set, fs.length);
        if (p.houseToken != address(0)) {
            // $SAGITTA's own market (owner, 2026-11-30): version 2 takes the pinned house pool, past the launch's
            // checks (the stage gate among them)
            (PoolKey memory k, bool designated) = c.v4Factory.canonicalV4(p.houseToken);
            require(
                designated && keccak256(abi.encode(k)) == keccak256(abi.encode(_houseKey(p.houseToken))),
                "verify: V4MarketFactory does not take the house pool for the house token"
            );
            console2.log("the house token lists on its pinned Montra pool (V4MarketFactory, version 2)");
        }

        address lister = address(0x115732);
        vm.deal(lister, 1 ether);
        uint256 seed = c.factory.seedWei();
        bytes32 id = ListingLib.feedId(feeds[0]);
        vm.prank(lister);
        (address m1,,) = c.factory.createFeedMarket{value: seed}(id, bytes32(uint256(3)), bytes32(uint256(4)));
        vm.prank(lister);
        (address m2,,) = c.factory.createFeedMarket{value: seed}(id, bytes32(uint256(5)), bytes32(uint256(6)));
        require(IMarketApi(m1).status() == IMarket.Status.Active, "verify: a market on the first launch feed");
        require(m2 != m1 && IMarketApi(m2).status() == IMarket.Status.Active, "verify: a second market on it");
        console2.log("simulated listings on %s: %s and %s", _feedName(fs[0]), m1, m2);
        vm.prank(lister);
        try c.factory.createPoolMarket{value: seed}(lister, 10_000, bytes32(uint256(7)), bytes32(uint256(8))) {
            revert("verify: a pool listing went through");
        } catch (bytes memory err) {
            require(
                keccak256(err) == keccak256(abi.encodeWithSelector(IFactoryBase.NoPool.selector)),
                "verify: a pool listing did not fail NoPool"
            );
        }
        console2.log("pool listings refused: NoPool (no V3 factory)");
    }

    // ───────────────────────────── the two passes ─────────────────────────────

    /// @notice The core (reused where it exists), the SignerSet bound, the launch feeds deployed; then, while a launch
    ///         feed has no round (or the house pool's early-buy surcharge runs), nothing more (pass 1); else every
    ///         launch feed checked and the launch setup sent (pass 2): the burn modules and the BurnVault's bootstrap,
    ///         then the Registry's bootstrap and seal, unless the Registry is sealed already. `sealedNow` is whether the
    ///         Registry is sealed at the end.
    function _pass(Params memory p, LaunchConfig.FeedSpec[] memory fs)
        internal
        returns (Core memory c, address[] memory feeds, bool sealedNow)
    {
        _freshTimelock = false;
        vm.recordLogs();
        _startBroadcast();
        c = _deployCore(p, _deployer);
        feeds = _deployFeeds(c, fs);
        _stopBroadcast();
        _checkRecordedCore(c);
        if (_freshTimelock) _checkRoleLogs(c.timelock, p, vm.getRecordedLogs());
        if (c.registry.isSealed()) {
            // the launch setup it holds names the house token's pin and the vault's token
            _checkHouseToken(p);
            console2.log("the Registry is already sealed: checking its launch setup");
            return (c, feeds, true);
        }
        (string memory missing, uint256 n) = _feedsWithoutRound(fs, feeds);
        if (n != 0) {
            console2.log("pass 1: %s of %s launch feeds have no round yet: %s", n, fs.length, missing);
            console2.log("pass 1 done: once the relay has posted each first round, run the same command again");
            if (p.houseToken == address(0) && block.chainid == LaunchConfig.MAINNET_CHAIN_ID) {
                console2.log("(after $SAGITTA's Montra launch, with ELYSIUM_HOUSE_TOKEN set: pass 2 requires it)");
            }
            return (c, feeds, false);
        }
        // pass 2's work starts here (the burn modules, the bootstrap, the seal): on Elysium mainnet it needs the token
        _checkHouseToken(p);
        _checkLaunchFeeds(c, fs, feeds);
        // a rerun after the vault's half went through: its setup must be this run's before the Registry's is sent
        if (c.burnVault.isSealed()) _checkVault(c, p, _deployer);
        if (p.houseToken != address(0) && !c.burnVault.isSealed()) {
            _checkHouse(p);
            uint256 until = _earlyBuyFeeUntil(p);
            if (until > block.timestamp) {
                console2.log(
                    "the house pool's early-buy surcharge runs until %s, %s s from now", until, until - block.timestamp
                );
                console2.log("V4Burner reads the pool's buy fee only after it: run the same command again then");
                return (c, feeds, false);
            }
        }
        vm.recordLogs();
        _startBroadcast();
        // the launch setup (owner, 2026-11-28: burns start at launch): the vault's half first, then the Registry's,
        // which seals it; every value through its setter's own checks
        Burn memory b = _deployBurn(c, p);
        _setupVault(c, p, b);
        c.registry.bootstrap(_launchSetup(c, p, fs, feeds));
        _stopBroadcast();
        _checkSealedLogs(address(c.registry), address(c.burnVault), p.houseToken != address(0), vm.getRecordedLogs());
        return (c, feeds, true);
    }

    /// @notice `_checkFeed` on every launch feed (before any broadcast of the bootstrap): each failure logged, then a
    ///         stop. Never a silent drop: a feed that fails holds the bootstrap until the list or the feed is fixed.
    function _checkLaunchFeeds(Core memory c, LaunchConfig.FeedSpec[] memory fs, address[] memory feeds) internal {
        (string[] memory why, uint256 failed) = _feedFailures(c.signerSet, fs, feeds);
        for (uint256 i; i < fs.length; ++i) {
            if (bytes(why[i]).length != 0) console2.log("LAUNCH FEED FAILS: %s", why[i]);
        }
        require(
            failed == 0, string.concat(vm.toString(failed), " launch feeds fail their checks (each is logged above)")
        );
        console2.log("pass 2: all %s launch feeds pass their checks", fs.length);
    }

    /// @notice A core.json an earlier pass wrote names this very core. CreateX reuses only identical initcode, so a pass
    ///         run with other parameters than the first would deploy a second core beside it: it stops instead, and
    ///         nothing is broadcast.
    function _checkRecordedCore(Core memory c) internal view {
        string memory path = string.concat(_dir(), "/core.json");
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (!vm.exists(path)) return;
        // forge-lint: disable-next-line(unsafe-cheatcode)
        _checkSameCore(vm.readFile(path), c);
    }

    /// @notice `json`'s Registry and SignerSet, where it names them, are `c`'s.
    function _checkSameCore(string memory json, Core memory c) internal view {
        bool same = true;
        if (vm.keyExistsJson(json, ".registry")) same = vm.parseJsonAddress(json, ".registry") == address(c.registry);
        if (vm.keyExistsJson(json, ".signerSet")) {
            same = same && vm.parseJsonAddress(json, ".signerSet") == address(c.signerSet);
        }
        require(same, "core.json names another core: run every pass with the first pass's keys and signers");
    }

    function _startBroadcast() internal virtual {
        vm.startBroadcast(_deployer);
    }

    function _stopBroadcast() internal virtual {
        vm.stopBroadcast();
    }

    // ───────────────────────────── DeployCore hook: CreateX ─────────────────────────────

    /// @dev Permissioned and cross-chain protected: the deployer's 20 bytes, then 0x01, then 11 bytes of entropy.
    ///      CreateX guards it as keccak256(abi.encode(deployer, chainid, salt)). A contract already at the predicted
    ///      address is reused, so the second pass (or an interrupted run) resumes.
    function _deploy(string memory name, bytes memory initCode) internal virtual override returns (address deployed) {
        bytes32 salt = _salt(name);
        address predicted = _predict(salt, initCode);
        if (predicted.code.length > 0) {
            console2.log("reusing %s at %s", name, predicted);
            return predicted;
        }
        if (keccak256(bytes(name)) == keccak256("SagittaTimelock")) _freshTimelock = true;
        deployed = ICreateX(LaunchConfig.CREATEX).deployCreate2(salt, initCode);
        require(deployed == predicted, string.concat(name, ": CreateX address"));
    }

    function _salt(string memory name) internal view returns (bytes32) {
        return bytes32(abi.encodePacked(_deployer, bytes1(0x01), bytes11(keccak256(abi.encodePacked(SALT_TAG, name)))));
    }

    function _predict(bytes32 salt, bytes memory initCode) internal view returns (address) {
        bytes32 guarded = keccak256(abi.encode(_deployer, block.chainid, salt));
        return address(
            uint160(
                uint256(keccak256(abi.encodePacked(bytes1(0xff), LaunchConfig.CREATEX, guarded, keccak256(initCode))))
            )
        );
    }

    // ───────────────────────────── configuration and checks ─────────────────────────────

    /// @notice Elysium mainnet's parameters with the run's keys. The testnet is staging's (script/staging/
    ///         StagingDeploy.s.sol: its own WHYPE, no Montra and a short delay), so this script refuses chain 99801
    ///         rather than deploy mainnet's WHYPE and PoolManager there. Virtual: StagingDeploy overrides it.
    function _params() internal view virtual returns (Params memory p) {
        require(
            block.chainid != TESTNET_CHAIN_ID,
            "Elysium testnet: script/staging/StagingDeploy.s.sol deploys staging (its WHYPE, no Montra, a short delay)"
        );
        p = _mainnetParams(
            vm.envAddress("SAFE"),
            vm.envAddress("GUARDIAN"),
            vm.envAddress("ELYSIUM_SENTINEL"),
            vm.envAddress("ELYSIUM_SIGNERS", ","),
            vm.envOr("ELYSIUM_SIGNER_THRESHOLD", uint256(1))
        );
        p.houseToken = vm.envOr("ELYSIUM_HOUSE_TOKEN", address(0));
        _checkKeys(p);
    }

    /// @notice The script's file, under which forge keeps its broadcast records (recordBootstrap() reads them).
    function _scriptFile() internal pure virtual returns (string memory) {
        return "Deploy.s.sol";
    }

    /// @notice Elysium's testnet, which StagingDeploy deploys (packages/config's elysium-testnet.ts).
    uint256 internal constant TESTNET_CHAIN_ID = 99_801;

    /// @notice The run's keys: a proposer (the Safe; staging's proposer on the testnet) and a guardian, set and distinct,
    ///         a sentinel, and at least one signer with a threshold from 1 to their count.
    function _checkKeys(Params memory p) internal pure {
        require(p.safe != address(0) && p.guardian != address(0) && p.safe != p.guardian, "SAFE and GUARDIAN");
        require(p.sentinel != address(0), "ELYSIUM_SENTINEL: the keeper box's sentinel key");
        require(
            p.signers.length != 0 && p.signerThreshold != 0 && p.signerThreshold <= p.signers.length,
            "ELYSIUM_SIGNERS and ELYSIUM_SIGNER_THRESHOLD: at least one signer, 1 <= threshold <= signers"
        );
    }

    /// @notice The launch feeds, from ELYSIUM_LAUNCH_FEEDS (default <DEPLOY_DIR>/<chainid>/launch-feeds.json).
    function _launchFeeds() internal view returns (LaunchConfig.FeedSpec[] memory) {
        string memory path = vm.envOr("ELYSIUM_LAUNCH_FEEDS", string.concat(_dir(), "/launch-feeds.json"));
        // the launch list written off chain from the config lists (fs_permissions: ./deployments)
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return _parseLaunchFeeds(vm.readFile(path));
    }

    /// @notice A JSON array of {symbol, source, feedClass, decimals, description}: the stem (at most 12 bytes; stock
    ///         tokens of different issuers on one ticker share it), the source as a 32-byte hex word, "Crypto" or
    ///         "Equity24x5", the decimals and the feed's description.
    function _parseLaunchFeeds(string memory json) internal view returns (LaunchConfig.FeedSpec[] memory fs) {
        uint256 n;
        while (vm.keyExistsJson(json, _at("$", n))) ++n;
        fs = new LaunchConfig.FeedSpec[](n);
        for (uint256 i; i < n; ++i) {
            string memory k = _at("$", i);
            bytes memory sym = bytes(vm.parseJsonString(json, string.concat(k, ".symbol")));
            require(sym.length != 0 && sym.length <= 12, string.concat("launch feeds: ", k, ".symbol is 1 to 12 bytes"));
            uint256 dec = vm.parseJsonUint(json, string.concat(k, ".decimals"));
            require(dec <= 18, string.concat("launch feeds: ", k, ".decimals above 18"));
            // casting to 'bytes12' is safe because the symbol is at most 12 bytes; to 'uint8' because dec <= 18
            // forge-lint: disable-next-line(unsafe-typecast)
            fs[i].symbol = bytes12(sym);
            fs[i].source = vm.parseJsonBytes32(json, string.concat(k, ".source"));
            fs[i].cls = _feedClass(vm.parseJsonString(json, string.concat(k, ".feedClass")), k);
            // forge-lint: disable-next-line(unsafe-typecast)
            fs[i].decimals = uint8(dec);
            fs[i].description = vm.parseJsonString(json, string.concat(k, ".description"));
        }
    }

    function _feedClass(string memory name, string memory key) internal pure returns (IMarket.FeedClass) {
        bytes32 h = keccak256(bytes(name));
        if (h == keccak256("Crypto")) return IMarket.FeedClass.Crypto;
        if (h == keccak256("Equity24x5")) return IMarket.FeedClass.Equity24x5;
        revert(string.concat("launch feeds: ", key, ".feedClass is not Crypto or Equity24x5"));
    }

    /// @notice Before any broadcast or output: a deployer that is not Foundry's default sender, the chain, CreateX, the
    ///         Safe, the deployer's roles, the launch list, and the house token's pool against Montra's hook wherever
    ///         it is given. Pass 1 needs no house token (launch day launches $SAGITTA on Montra after the first rounds,
    ///         owner 2026-12-01); `_pass` requires it on Elysium mainnet from pass 2's work on.
    function _preflight(Params memory p, LaunchConfig.FeedSpec[] memory fs) internal {
        // forge takes run()'s msg.sender from --sender, or from a lone --private-key, never from a keystore: an
        // --account run without --sender runs as Foundry's default sender, and would simulate (and write core.json for) a
        // core whose salts and bootstrappers name that address before forge refused to broadcast
        require(
            _deployer != DEFAULT_SENDER,
            "preflight: the deployer is Foundry's default sender: pass --sender <the --account's address> (cast wallet address --account <it>)"
        );
        require(LaunchConfig.CREATEX.code.length > 0, "CreateX is not deployed on this chain");
        _checkRunGuards(p, vm.envOr("DRY_RUN", false));
        _checkDeployer(p, _deployer);
        require(fs.length != 0, "launch feeds: none");
        _checkFeedSet(fs);
        console2.log("preflight: %s launch feeds", fs.length);
        if (p.houseToken != address(0)) {
            _checkHouse(p);
            console2.log("preflight: the house token %s is a Montra launch quoted in native HYPE", p.houseToken);
        } else if (block.chainid == LaunchConfig.MAINNET_CHAIN_ID) {
            console2.log("preflight: no house token yet (pass 2 requires ELYSIUM_HOUSE_TOKEN)");
        }
    }

    /// @notice ELYSIUM_HOUSE_TOKEN on Elysium mainnet, wherever the launch setup is sent or checked: run()'s pass 2
    ///         (its launch setup pins the token's pool and starts its burn) and its check of a sealed Registry, and
    ///         recordBootstrap() and verify(), which rebuild that setup and hold the chain to it (the house pin, the
    ///         vault's token), so without it they would check another setup than the one sent. Pass 1 needs none.
    function _checkHouseToken(Params memory p) internal view {
        if (block.chainid == LaunchConfig.MAINNET_CHAIN_ID) {
            require(
                p.houseToken != address(0),
                "ELYSIUM_HOUSE_TOKEN: $SAGITTA's address on Montra (it launches after the first rounds, before pass 2)"
            );
        }
    }

    /// @notice DRY_RUN only on an anvil node (anvil_nodeInfo answers). On Elysium mainnet: SAFE a Safe in every run
    ///         (_checkSafe). DRY_RUN never relaxes the Safe check (fix round 1).
    function _checkRunGuards(Params memory p, bool dry) internal {
        if (dry) {
            require(_isAnvil(), "DRY_RUN needs an anvil fork: anvil_nodeInfo did not answer");
            console2.log("DRY_RUN: an anvil node; nothing reaches the chain itself");
        }
        if (block.chainid == LaunchConfig.MAINNET_CHAIN_ID) _checkSafe(p.safe);
    }

    /// @notice SAFE is a Safe: a contract whose singleton (a Safe proxy's slot 0) is the SafeL2 1.4.1 singleton, with a
    ///         threshold of at least 1, at least that many owners and no enabled module. Any other contract, a token or
    ///         a typo, would hold the timelock's proposer and canceller roles for good and brick governance
    ///         (no HYPE at risk). A module calls execTransactionFromModule as the Safe with no owner signature, so it
    ///         could schedule and cancel timelock operations; the owners would not be the whole key set
    ///         (fix round 4, re-review governance Low). The guard and the fallback handler are logged: neither adds a
    ///         signer, and the keeper alerts on the Safe's EnabledModule, ChangedGuard and ChangedThreshold (§2 step 5).
    function _checkSafe(address safe) internal view {
        require(safe.code.length > 0, "SAFE must be the Safe (a contract) on Elysium mainnet");
        address singleton = address(uint160(uint256(vm.load(safe, bytes32(0)))));
        require(
            singleton == LaunchConfig.SAFE_SINGLETON && singleton.code.length > 0,
            "SAFE: not a proxy of the SafeL2 1.4.1 singleton (elysium.ts ELYSIUM_INFRA.safe.singletonL2v141)"
        );
        // plain staticcalls with a checked reply, so a contract that answers with nothing fails with a reason
        (bool ok, bytes memory r) = safe.staticcall(abi.encodeCall(ISafeMin.getThreshold, ()));
        require(ok && r.length == 32, "SAFE: getThreshold() failed");
        uint256 threshold = abi.decode(r, (uint256));
        (ok, r) = safe.staticcall(abi.encodeCall(ISafeMin.getOwners, ()));
        require(ok && r.length >= 64, "SAFE: getOwners() failed");
        uint256 owners = abi.decode(r, (address[])).length;
        require(threshold >= 1 && owners >= threshold, "SAFE: threshold must be >= 1 and <= its owner count");
        (ok, r) = safe.staticcall(abi.encodeCall(ISafeMin.getModulesPaginated, (SAFE_SENTINEL, 1)));
        require(ok && r.length >= 96, "SAFE: getModulesPaginated() failed");
        (address[] memory modules,) = abi.decode(r, (address[], address));
        require(modules.length == 0, "SAFE: a module is enabled (it could act as the Safe without the owners)");
        console2.log("SAFE: a %s-of-%s Safe, no module", threshold, owners);
        console2.log("SAFE guard: %s", address(uint160(uint256(vm.load(safe, SAFE_GUARD_SLOT)))));
        console2.log("SAFE fallback handler: %s", address(uint160(uint256(vm.load(safe, SAFE_FALLBACK_SLOT)))));
    }

    /// @dev Safe 1.4.1's SENTINEL_MODULES, and the guard's and the fallback handler's storage slots
    ///      (keccak256("guard_manager.guard.address"), keccak256("fallback_manager.handler.address")).
    address internal constant SAFE_SENTINEL = address(1);
    bytes32 internal constant SAFE_GUARD_SLOT = 0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8;
    bytes32 internal constant SAFE_FALLBACK_SLOT = 0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5;

    /// @dev The feed checker: a helper created in the local simulation (not broadcast; `_pass` runs the checks between
    ///      its broadcasts). A self-call is refused in a forge script.
    function _feedChecker() internal virtual override returns (ILaunchFeedCheck) {
        return ILaunchFeedCheck(address(new LaunchFeedCheck()));
    }

    /// @notice The node answers anvil's own RPC method (forge script and tests forward vm.rpc to the --rpc-url node).
    function _isAnvil() internal virtual returns (bool) {
        try vm.rpc("anvil_nodeInfo", "[]") returns (bytes memory) {
            return true;
        } catch {
            return false;
        }
    }

    /// @notice The exact role set: the timelock's deployment granted DEFAULT_ADMIN to itself, PROPOSER and CANCELLER
    ///         to the Safe and EXECUTOR to address(0) (the open executor), and nothing else.
    function _checkRoleLogs(SagittaTimelock t, Params memory p, Vm.Log[] memory logs) internal view {
        uint256 n;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(t) || logs[i].topics[0] != ROLE_GRANTED) continue;
            bytes32 role = logs[i].topics[1];
            address account = address(uint160(uint256(logs[i].topics[2])));
            bool expected = (role == t.DEFAULT_ADMIN_ROLE() && account == address(t))
                || (account == p.safe && (role == t.PROPOSER_ROLE() || role == t.CANCELLER_ROLE()))
                || (account == OPEN_EXECUTOR && role == t.EXECUTOR_ROLE());
            require(expected, "timelock: unexpected RoleGranted");
            ++n;
        }
        require(n == 4, "timelock: role count");
    }

    /// @notice The launch setup sealed the Registry exactly once (Sealed(true)) and the BurnVault at most once (none on a
    ///         rerun that finds it sealed), with its setup exactly when there is a house token; nothing else emitted
    ///         Sealed.
    function _checkSealedLogs(address registry, address vault, bool house, Vm.Log[] memory logs) internal pure {
        uint256 n;
        uint256 nVault;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics.length == 0 || logs[i].topics[0] != SEALED) continue;
            bool withSetup = abi.decode(logs[i].data, (bool));
            if (logs[i].emitter == vault) {
                require(withSetup == house, "the BurnVault's seal does not match the house token");
                ++nVault;
                continue;
            }
            require(logs[i].emitter == registry, "Sealed from another contract");
            require(withSetup, "the Registry was sealed without the launch setup");
            ++n;
        }
        require(n == 1, "bootstrap: not exactly one Sealed log from the Registry");
        require(nVault <= 1, "bootstrap: the BurnVault sealed twice");
    }

    /// @notice From forge's broadcast record (run-latest.json): the one transaction to `registry` whose input calls
    ///         bootstrap, whose input must hash to `expectedInput` (the launch setup, exactly), then its receipt: status 1,
    ///         and a log of the Registry's Sealed. Returns its hash and block.
    function _bootstrapReceipt(string memory json, address registry, bytes32 expectedInput)
        internal
        view
        returns (bytes32 txHash, uint256 blockNumber)
    {
        uint256 found;
        for (uint256 i; vm.keyExistsJson(json, _at(".transactions", i)); ++i) {
            string memory t = _at(".transactions", i);
            if (!vm.keyExistsJson(json, string.concat(t, ".transaction.to"))) continue;
            if (vm.parseJsonAddress(json, string.concat(t, ".transaction.to")) != registry) continue;
            bytes memory input = vm.parseJsonBytes(json, string.concat(t, ".transaction.input"));
            // casting to 'bytes4' keeps the selector, on purpose (the input holds at least 4 bytes)
            // forge-lint: disable-next-line(unsafe-typecast)
            if (input.length < 4 || bytes4(input) != IRegistry.bootstrap.selector) continue;
            require(
                keccak256(input) == expectedInput,
                "the bootstrap transaction's setup is not exactly the launch configuration (run()'s _launchSetup)"
            );
            txHash = vm.parseJsonBytes32(json, string.concat(t, ".hash"));
            ++found;
        }
        require(found == 1, "the broadcast record holds no single bootstrap transaction (BOOTSTRAP_BROADCAST)");
        for (uint256 i; vm.keyExistsJson(json, _at(".receipts", i)); ++i) {
            string memory r = _at(".receipts", i);
            if (vm.parseJsonBytes32(json, string.concat(r, ".transactionHash")) != txHash) continue;
            require(vm.parseJsonUint(json, string.concat(r, ".status")) == 1, "the bootstrap transaction failed");
            bool sealedLog;
            for (uint256 j; vm.keyExistsJson(json, _at(string.concat(r, ".logs"), j)); ++j) {
                string memory l = _at(string.concat(r, ".logs"), j);
                if (vm.parseJsonAddress(json, string.concat(l, ".address")) != registry) continue;
                bytes32[] memory topics = vm.parseJsonBytes32Array(json, string.concat(l, ".topics"));
                if (topics.length != 0 && topics[0] == SEALED) sealedLog = true;
            }
            require(sealedLog, "the bootstrap receipt has no Sealed log from the Registry");
            return (txHash, vm.parseJsonUint(json, string.concat(r, ".blockNumber")));
        }
        revert("the broadcast record has no receipt for the bootstrap transaction");
    }

    function _at(string memory array, uint256 i) internal pure returns (string memory) {
        return string.concat(array, "[", vm.toString(i), "]");
    }

    // ───────────────────────────── outputs ─────────────────────────────

    /// @notice <DEPLOY_DIR>/<chainid>, where every pass reads and writes core.json. Virtual so the unit tests' harnesses
    ///         use a fixed directory of their own, never a core.json a local run left behind.
    function _dir() internal view virtual returns (string memory) {
        return string.concat(vm.envOr("DEPLOY_DIR", string("deployments")), "/", vm.toString(block.chainid));
    }

    /// @notice core.json's numeric `key` once a pass has written it (kept from the first pass), else `fallback_`.
    function _recordedUint(string memory key, uint256 fallback_) internal view returns (uint256) {
        string memory path = string.concat(_dir(), "/core.json");
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (!vm.exists(path)) return fallback_;
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(path);
        if (!vm.keyExistsJson(json, key)) return fallback_;
        return vm.parseJsonUint(json, key);
    }

    /// @notice core.json's launchTime once a pass has written it (the block time of the first pass), else this block's.
    function _launchTime() internal view returns (uint256) {
        return _recordedUint(".launchTime", block.timestamp);
    }

    /// @notice core.json's startBlock once a pass has written it, else the node's block now (`_nodeBlock`). The first
    ///         pass writes core.json in its local simulation, before forge broadcasts anything, so the block it records
    ///         is at or before the pass's first transaction: the block an indexer of the deployment starts from.
    function _startBlock() internal returns (uint256) {
        string memory path = string.concat(_dir(), "/core.json");
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (vm.exists(path)) {
            // forge-lint: disable-next-line(unsafe-cheatcode)
            string memory json = vm.readFile(path);
            if (vm.keyExistsJson(json, ".startBlock")) return vm.parseJsonUint(json, ".startBlock");
        }
        return _nodeBlock();
    }

    /// @notice The node's own block number (eth_blockNumber): an Elysium block, never the parent-chain value the
    ///         NUMBER opcode returns on chain (CLAUDE.md, L1 values). Virtual: the unit tests have no node.
    function _nodeBlock() internal virtual returns (uint256 n) {
        bytes memory r = vm.rpc("eth_blockNumber", "[]");
        require(r.length != 0 && r.length <= 32, "eth_blockNumber: no block number");
        for (uint256 i; i < r.length; ++i) {
            n = (n << 8) | uint8(r[i]);
        }
    }

    /// @notice core.json: everything the Elysium deployment record's writer needs (docs/decisions.md, "Deploy
    ///         record"). The chain, the status ("pending" until recordBootstrap() records the bootstrap, then
    ///         "deployed"), the start block and launch time (both kept from the first pass), the timelock's delay,
    ///         WHYPE, the deployer, the Safe and the guardian, the bootstrap's transaction and block ("pending" until
    ///         recordBootstrap() reads them from the broadcast record; a rerun keeps what it recorded), every core
    ///         address (the SignerSet, the Market's facets and the HYPE/USD feed among them), V4StateRoots, the
    ///         governance keys, the burn block (`_burnJson`: the vault's launch setup, or null), every launch feed as a
    ///         row (a stem may repeat), and the sizes. Both passes write it.
    function _writeOutputs(Core memory c, Params memory p, LaunchConfig.FeedSpec[] memory fs, address[] memory feeds)
        internal
    {
        string memory dir = _dir();
        vm.createDir(dir, true);
        (string memory bootTx, string memory bootBlock) = _recordedBootstrap();
        string memory head = string.concat(
            "{\n  \"chainId\": ",
            vm.toString(block.chainid),
            ",\n",
            _kv("status", bytes(bootTx).length == 66 ? "deployed" : "pending"),
            "  \"startBlock\": ",
            vm.toString(_startBlock()),
            ",\n  \"launchTime\": ",
            vm.toString(_launchTime()),
            ",\n  \"timelockDelay\": ",
            vm.toString(p.minDelay),
            ",\n"
        );
        head = string.concat(
            head,
            _kv("weth", vm.toString(p.weth)),
            _kv("deployer", vm.toString(_deployer)),
            _kv("safe", vm.toString(p.safe)),
            _kv("guardian", vm.toString(p.guardian))
        );
        head = string.concat(head, _kv("bootstrapTx", bootTx), "  \"bootstrapBlock\": ", bootBlock, ",\n");
        string memory body =
            string.concat(_coreJson(c), _v4Json(c, p), _govJson(p), _burnJson(c), _feedsJson(fs, feeds));
        // the script writes its own outputs under DEPLOY_DIR (fs_permissions: ./deployments)
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.writeFile(string.concat(dir, "/core.json"), string.concat(head, body, _sizesJson(c), "\n}\n"));
        console2.log("wrote %s/core.json", dir);
    }

    /// @notice The core's addresses, the SignerSet's, the Market's four facets and the HYPE/USD feed among them, and the
    ///         side-token implementation.
    function _coreJson(Core memory c) internal view returns (string memory a) {
        a = string.concat(
            _kv("timelock", vm.toString(address(c.timelock))),
            _kv("burnVault", vm.toString(address(c.burnVault))),
            _kv("signerSet", vm.toString(address(c.signerSet)))
        );
        a = string.concat(
            a, _kv("registry", vm.toString(address(c.registry))), _kv("marketImpl", vm.toString(address(c.marketImpl)))
        );
        a = string.concat(a, _facetsJson(c));
        a = string.concat(
            a, _kv("factory", vm.toString(address(c.factory))), _kv("sideImpl", vm.toString(c.factory.sideImpl()))
        );
        a = string.concat(a, _kv("hypeUsd", vm.toString(c.hypeUsd)));
    }

    /// @notice The governance keys: the Safe (proposer and canceller), the guardian (the Ledger), the sentinel, the
    ///         first price signers and their threshold.
    function _govJson(Params memory p) internal pure returns (string memory out) {
        out = string.concat(
            "  \"governance\": {\"safe\": \"",
            vm.toString(p.safe),
            "\", \"guardian\": \"",
            vm.toString(p.guardian),
            "\", \"sentinel\": \"",
            vm.toString(p.sentinel),
            "\", \"signers\": ["
        );
        for (uint256 i; i < p.signers.length; ++i) {
            out = string.concat(out, i == 0 ? "\"" : ", \"", vm.toString(p.signers[i]), "\"");
        }
        out = string.concat(out, "], \"threshold\": ", vm.toString(p.signerThreshold), "},\n");
    }

    /// @notice An existing core.json's recorded bootstrap (a rerun keeps it), else "pending" for both, as JSON values
    ///         (the hash quoted by _kv, the block bare).
    function _recordedBootstrap() internal view returns (string memory txHash, string memory blockNumber) {
        string memory path = string.concat(_dir(), "/core.json");
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (vm.exists(path)) {
            // forge-lint: disable-next-line(unsafe-cheatcode)
            string memory json = vm.readFile(path);
            if (vm.keyExistsJson(json, ".bootstrapTx") && vm.keyExistsJson(json, ".bootstrapBlock")) {
                string memory t = vm.parseJsonString(json, ".bootstrapTx");
                if (bytes(t).length == 66) {
                    return (t, vm.toString(vm.parseJsonUint(json, ".bootstrapBlock")));
                }
            }
        }
        return ("pending", "\"pending\"");
    }

    /// @notice core.json's deployer: the Registry's bootstrapper. verify() also requires the bootstrap's transaction
    ///         recorded (recordBootstrap()).
    function _recordedDeployer() internal view returns (address deployer) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat(_dir(), "/core.json"));
        deployer = vm.parseJsonAddress(json, ".deployer");
        require(
            vm.keyExistsJson(json, ".bootstrapTx") && bytes(vm.parseJsonString(json, ".bootstrapTx")).length == 66,
            "core.json: the bootstrap's transaction is not recorded (run recordBootstrap() first)"
        );
    }

    /// @notice V4StateRoots and its pool-oracle implementation, the V4MarketFactory (version 2) on it, the PoolManager it
    ///         proves against, the proof fee and the burn modules' sources; empty without a PoolManager.
    function _v4Json(Core memory c, Params memory p) internal view returns (string memory) {
        if (address(c.roots) == address(0)) return "";
        string memory a = string.concat(
            _kv("stateRoots", vm.toString(address(c.roots))),
            _kv("oracleImpl", vm.toString(c.roots.oracleImpl())),
            _kv("v4Factory", vm.toString(address(c.v4Factory)))
        );
        return string.concat(
            a,
            _kv("poolManager", vm.toString(c.roots.poolManager())),
            "  \"proofFee\": ",
            vm.toString(p.proofFee),
            ",\n",
            _switchOnSourcesJson()
        );
    }

    /// @notice The record's burn block (shared decision 2): the burn the launch setup started, as the BurnVault holds it
    ///         once sealed with a house token: the token, its Montra pool's id, the pool oracle, the price source, the
    ///         burner (with the buy fee it read, in bps) and maxSpend, a decimal wei string. null before the vault's
    ///         setup, or with no house token (the vault sealed with no setup: the timelock sets it later).
    function _burnJson(Core memory c) internal view returns (string memory) {
        IBurnVault v = c.burnVault;
        address token = v.token();
        if (!v.isSealed() || token == address(0)) return "  \"burn\": null,\n";
        bytes32 id = keccak256(abi.encode(_houseKey(token)));
        string memory a = string.concat(
            "  \"burn\": {\"token\": \"",
            vm.toString(token),
            "\", \"poolId\": \"",
            vm.toString(id),
            "\", \"oracle\": \"",
            vm.toString(c.roots.oracleOf(id)),
            "\", \"priceSource\": \"",
            vm.toString(v.priceSource())
        );
        return string.concat(
            a,
            "\", \"burner\": \"",
            vm.toString(v.burner()),
            "\", \"skimBps\": ",
            vm.toString(V4Burner(v.burner()).skimBps()),
            ", \"maxSpend\": \"",
            vm.toString(v.maxSpend()),
            "\"},\n"
        );
    }

    /// @notice Every launch feed, in the list's order, as a row {symbol, source, feed, decimals, description, feedClass}:
    ///         an array, since stock tokens of different issuers share a stem.
    function _feedsJson(LaunchConfig.FeedSpec[] memory fs, address[] memory feeds)
        internal
        pure
        returns (string memory out)
    {
        out = "  \"feeds\": [";
        for (uint256 i; i < fs.length; ++i) {
            string memory row = string.concat(
                i == 0 ? "\n    {\"symbol\": \"" : ",\n    {\"symbol\": \"",
                _symbolString(fs[i].symbol),
                "\", \"source\": \"",
                vm.toString(fs[i].source),
                "\", \"feed\": \"",
                vm.toString(feeds[i])
            );
            out = string.concat(
                out,
                row,
                "\", \"decimals\": ",
                vm.toString(fs[i].decimals),
                ", \"description\": ",
                _jsonString(fs[i].description),
                ", \"feedClass\": \"",
                fs[i].cls == IMarket.FeedClass.Crypto ? "Crypto" : "Equity24x5",
                "\"}"
            );
        }
        out = string.concat(out, fs.length == 0 ? "],\n" : "\n  ],\n");
    }

    /// @notice `s` as a JSON string literal: quoted, with `"`, `\` and control characters escaped (a description comes
    ///         from the launch list and is written back as it was read).
    function _jsonString(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        bytes memory out = new bytes(2 + 6 * b.length);
        bytes16 hexDigits = "0123456789abcdef";
        uint256 n;
        out[n++] = '"';
        for (uint256 i; i < b.length; ++i) {
            bytes1 ch = b[i];
            if (ch == '"' || ch == "\\") {
                out[n++] = "\\";
                out[n++] = ch;
            } else if (uint8(ch) < 0x20) {
                (out[n], out[n + 1], out[n + 2], out[n + 3]) = ("\\", "u", "0", "0");
                (out[n + 4], out[n + 5]) = (hexDigits[uint8(ch) >> 4], hexDigits[uint8(ch) & 15]);
                n += 6;
            } else {
                out[n++] = ch;
            }
        }
        out[n++] = '"';
        assembly ("memory-safe") {
            mstore(out, n)
        }
        return string(out);
    }

    /// @notice C3a verify-f2 VF2-2: the solc metadata source hashes (keccak256 of each source file, every import
    ///         included) of the burn modules, V4BurnPrice and V4Burner, from their artifacts in out/. On Elysium the
    ///         launch setup deploys both; a later module the timelock names is built from contracts/out, and `safe.ts
    ///         batch` compares out/'s hashes with these first (scripts/staging/lib/build.ts), so out/ built from other
    ///         sources of any file the modules compile is refused. This script imports both modules, so their
    ///         artifacts are this build's; the creation code read back must be the one compiled with the script.
    function _switchOnSourcesJson() internal view returns (string memory out) {
        require(
            keccak256(vm.getCode("V4BurnPrice.sol:V4BurnPrice")) == keccak256(type(V4BurnPrice).creationCode)
                && keccak256(vm.getCode("V4Burner.sol:V4Burner")) == keccak256(type(V4Burner).creationCode),
            "out/: the switch-on modules' artifacts are not this build's (run forge build)"
        );
        string[2] memory names = ["V4BurnPrice", "V4Burner"];
        out = "  \"switchOnSources\": {";
        for (uint256 i; i < names.length; ++i) {
            // reads the build's own artifact (fs_permissions: ./out)
            // forge-lint: disable-next-line(unsafe-cheatcode)
            string memory json = vm.readFile(string.concat("out/", names[i], ".sol/", names[i], ".json"));
            string[] memory paths = vm.parseJsonKeys(json, ".metadata.sources");
            require(paths.length > 0, "out/: an artifact without metadata sources");
            out = string.concat(out, i == 0 ? "" : ", ", "\"", names[i], "\": {");
            for (uint256 j; j < paths.length; ++j) {
                bytes32 h = vm.parseJsonBytes32(json, string.concat(".metadata.sources['", paths[j], "'].keccak256"));
                out = string.concat(out, j == 0 ? "" : ", ", "\"", paths[j], "\": \"", vm.toString(h), "\"");
            }
            out = string.concat(out, "}");
        }
        out = string.concat(out, "},\n");
    }

    function _sizesJson(Core memory c) internal view returns (string memory) {
        address[12] memory a = [
            address(c.timelock),
            address(c.burnVault),
            address(c.registry),
            address(c.marketImpl),
            address(c.factory),
            address(c.roots),
            address(c.v4Factory),
            c.marketFacets[0],
            c.marketFacets[1],
            c.marketFacets[2],
            c.marketFacets[3],
            address(c.signerSet)
        ];
        string[12] memory names = [
            "SagittaTimelock",
            "BurnVault",
            "Registry",
            "Market",
            "MarketFactory",
            "V4StateRoots",
            "V4MarketFactory",
            "MarketExec",
            "MarketCommit",
            "MarketSettle",
            "MarketMisc",
            "SignerSet"
        ];
        string memory out = "  \"sizes\": {";
        for (uint256 i; i < CORE_CONTRACTS; ++i) {
            if (a[i] == address(0)) continue;
            out = string.concat(
                out,
                i == 0 ? "" : ", ",
                "\"",
                names[i],
                "\": {\"runtime\": ",
                vm.toString(a[i].code.length),
                ", \"initcode\": ",
                vm.toString(_initSizes[i]),
                "}"
            );
        }
        return string.concat(out, "}");
    }

    function _kv(string memory k, string memory v) internal pure returns (string memory) {
        return string.concat("  \"", k, "\": \"", v, "\",\n");
    }

    function _readCore() internal view returns (Core memory c) {
        // reads back the run() output it wrote (fs_permissions: ./deployments)
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat(_dir(), "/core.json"));
        c.timelock = SagittaTimelock(payable(vm.parseJsonAddress(json, ".timelock")));
        c.burnVault = IBurnVault(vm.parseJsonAddress(json, ".burnVault"));
        c.signerSet = ISignerSet(vm.parseJsonAddress(json, ".signerSet"));
        c.registry = IRegistry(vm.parseJsonAddress(json, ".registry"));
        c.marketImpl = IMarketApi(vm.parseJsonAddress(json, ".marketImpl"));
        // the facets as recorded, so verify()'s _checkFacets holds the deployed router to them
        c.marketFacets = _recordedFacets(json);
        c.factory = IMarketFactory(vm.parseJsonAddress(json, ".factory"));
        if (vm.keyExistsJson(json, ".stateRoots")) c.roots = IV4StateRoots(vm.parseJsonAddress(json, ".stateRoots"));
        if (vm.keyExistsJson(json, ".v4Factory")) {
            c.v4Factory = IV4MarketFactory(vm.parseJsonAddress(json, ".v4Factory"));
        }
        require(vm.keyExistsJson(json, ".hypeUsd"), "core.json: no hypeUsd (written before the HYPE/USD feed)");
        c.hypeUsd = vm.parseJsonAddress(json, ".hypeUsd");
    }

    function _log(Core memory c) internal view {
        console2.log("SagittaTimelock %s", address(c.timelock));
        console2.log("BurnVault       %s", address(c.burnVault));
        console2.log("SignerSet       %s", address(c.signerSet));
        console2.log("Registry        %s", address(c.registry));
        console2.log("Market impl     %s (runtime %s B)", address(c.marketImpl), address(c.marketImpl).code.length);
        console2.log("MarketFactory   %s", address(c.factory));
        console2.log("V4StateRoots    %s", address(c.roots));
        console2.log("V4MarketFactory %s (version 2: Montra coins)", address(c.v4Factory));
        console2.log("HYPE/USD feed   %s (display only, never registered)", c.hypeUsd);
        if (c.burnVault.token() != address(0)) {
            console2.log("V4BurnPrice     %s", c.burnVault.priceSource());
            console2.log("V4Burner        %s", c.burnVault.burner());
        }
    }
}
