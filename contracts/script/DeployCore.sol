// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {SagittaTimelock} from "../src/gov/SagittaTimelock.sol";
import {ListingLib} from "../src/core/lib/ListingLib.sol";
import {Montra} from "../src/core/lib/Montra.sol";
import {IBurnVault} from "../src/interfaces/IBurnVault.sol";
import {IMarket} from "../src/interfaces/IMarket.sol";
import {IMarketApi} from "../src/interfaces/IMarketApi.sol";
import {Market} from "../src/core/Market.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../src/interfaces/IRegistry.sol";
import {ISideToken} from "../src/interfaces/ISideToken.sol";
import {ISignerSet} from "../src/interfaces/IRelay.sol";
import {IV4MarketFactory} from "../src/interfaces/IV4MarketFactory.sol";
import {IPoolManagerMin, IV4PoolOracle, IV4StateRoots, PoolKey} from "../src/interfaces/IV4.sol";
import {IV4BurnPrice} from "../src/interfaces/IBurnVault.sol";
import {RelayedFeed} from "../src/relay/RelayedFeed.sol";
import {V4Burner} from "../src/v4/V4Burner.sol";
import {LaunchConfig} from "./LaunchConfig.sol";

/// @dev What the deploy reads of Montra's launch hook about the house pool (scripts/elysium/probe.ts reads the same).
interface IMontraHookView {
    function poolKey(bytes32 poolId) external view returns (PoolKey memory);
    function quoteOf(bytes32 poolId) external view returns (address);
}

/// @dev The per-feed check as an external call, so a failure can be caught and reported by name.
interface ILaunchFeedCheck {
    function checkLaunchFeed(ISignerSet set, LaunchConfig.FeedSpec memory f, address feed) external view;
}

/// @dev CreateX (0xba5E…a5Ed): CREATE2 with a guarded salt.
interface ICreateX {
    function deployCreate2(bytes32 salt, bytes memory initCode) external payable returns (address newContract);
}

/// @dev OZ 5.7 TimelockController's scheduling and execution calls, as the Safe sends them.
interface ITimelockOps {
    function schedule(
        address target,
        uint256 value,
        bytes calldata data,
        bytes32 predecessor,
        bytes32 salt,
        uint256 delay
    ) external;
    function scheduleBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt,
        uint256 delay
    ) external;
    function execute(address target, uint256 value, bytes calldata payload, bytes32 predecessor, bytes32 salt)
        external
        payable;
    function executeBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt
    ) external payable;
}

/// @title DeployCore
/// @notice core.md v2 §2 as code, shared by script/Deploy.s.sol and the tests so that both run the same deployment:
///         the contracts in order (SagittaTimelock, BurnVault, SignerSet, Registry with the SignerSet as its feed
///         owner, the HYPE/USD display feed, the Market's four facets and its router, the version-1 MarketFactory, then
///         V4StateRoots and the version-2 V4MarketFactory on it when a PoolManager is given), the SignerSet bound to the
///         Registry, the launch feeds (RelayedFeeds the SignerSet deploys), the §2 step 3 assertions, the per-feed
///         checks, and the launch setup: the burn modules on the house token's Montra pool and the BurnVault's one
///         bootstrap (owner, 2026-11-28: burns start at launch), then one Registry.bootstrap call that applies the rest
///         and seals the Registry (owner, 2026-11-10).
/// @dev Creation code comes from the build artifacts (vm.getCode), so no caller embeds the Market's facets.
///      `_deploy` is the one hook: Deploy.s.sol deploys through CreateX with permissioned, cross-chain-protected salts
///      (the deployer's 20 bytes, then 0x01); tests use CREATE2 from the harness.
///
///      The launch setup (`_launchSetup`) is one bootstrap transaction from the deployer: version 1 and, with a
///      PoolManager, version 2, the tunables, the proof fee, the SignerSet as the Registry's guardian (it forwards
///      pauses from the guardian key and the sentinel), one listable setFeed per launch feed and, with a house token,
///      the pin of its Montra pool, then the seal; no quotes and no blocked coins, since no Pool market lists on
///      Elysium. A feed that fails setFeed's checks reverts it whole; Deploy.s.sol runs `_checkFeed` on every launch
///      feed first and stops on any failure. The timelock shapes of the same setup (`_setupOps`, one batch, and
///      `_feedOps`, one operation per setFeed: V2F-09) remain for the tests that compare both paths (testnet staging
///      bootstraps as mainnet does: script/staging/StagingDeploy.s.sol).
///
///      V4StateRoots and V4MarketFactory are optional: with `poolManager` 0 (the unit fixtures and testnet staging,
///      which has no Montra) neither is deployed, so the factory's size slot stays 0 and `Core.v4Factory` stays zero.
///      On Elysium mainnet V4StateRoots proves Montra's PoolManager, for the burn's price source and for Montra coins'
///      V4 markets, which V4MarketFactory (version 2, on the same roots) lists by its Montra rule (the memecoins plan).
///
///      $SAGITTA's own market on launch day (owner, 2026-11-30): a coin launched that day is not yet graduated, so the
///      Registry's bootstrap pins the house token's Montra pool (its V4PoolOracle, the one the burn reads), and
///      V4MarketFactory lists a pinned pool past the launch's checks, the stage gate among them, once the pool's
///      early-buy window is over. Anyone may
///      then list the market.
///
///      The burn at launch (`_deployBurn`, `_setupVault`): with a house token (Params.houseToken, $SAGITTA, launched on
///      Montra after pass 1 and the first rounds, before pass 2), its pool is (native HYPE, the token, Montra's
///      dynamic-fee flag, tick spacing 200, Montra's hook), checked against the hook (`_checkHouse`); the deploy makes
///      its V4PoolOracle (V4StateRoots' clone), V4BurnPrice and V4Burner, and the deployer's BurnVault.bootstrap sets
///      the token, the price source, the burner and maxSpend and seals the vault, before the Registry's seal. With none
///      (the unit fixtures, testnet staging) the deployer seals the vault with no setup. Either way the deployer keeps
///      no power over the vault.
abstract contract DeployCore is CommonBase {
    /// @notice Elysium's caps, the standard ones (EIP-170 and EIP-3860; docs/elysium-feasibility.md). Robinhood Chain
    ///         allowed 98,304 and 196,608, which the Market's code needed before its split into four facets.
    uint256 internal constant MAX_RUNTIME = 24_576;
    uint256 internal constant MAX_INITCODE = 49_152;
    /// @notice The timelock path's batch salt; each setFeed's salt is keccak256(abi.encode(FEED_SALT, feedId)).
    bytes32 internal constant SETUP_SALT = keccak256("sagitta.core.v1.setup");
    bytes32 internal constant FEED_SALT = keccak256("sagitta.core.v1.setFeed");
    /// @notice OZ's TimelockController treats EXECUTOR_ROLE held by address(0) as "anyone may execute" (onlyRoleOrOpenRole).
    address internal constant OPEN_EXECUTOR = address(0);

    struct Params {
        address safe;
        /// @dev The Ledger's key: the SignerSet's guardian (it removes a signer and pauses mints at once).
        address guardian;
        /// @dev The keeper box's hot key, which the watchdog fires: the SignerSet's sentinel (zero: unset).
        address sentinel;
        /// @dev The first price signers and their threshold (docs/decisions.md, "Signers").
        address[] signers;
        uint256 signerThreshold;
        address weth;
        /// @dev Both zero on Elysium, where MarketFactory then refuses every pool listing (NoPool).
        address v3Factory;
        address stockFactory;
        uint256 minDelay;
        uint256 floorDiscountBps;
        uint256 maxSpendCeiling;
        /// @dev The BurnVault's GRID_FEE: each grid reading a burn uses pays its poster this, once.
        uint256 gridFee;
        uint256 dust;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 minLiveSupply;
        uint256 minMintFloor;
        uint256 minMint;
        uint96 minRedeem;
        uint96 execBountyCap;
        uint32 pushStipend;
        /// @dev The PoolManager V4StateRoots proves (0: no V4StateRoots), and the proof fee the setup sets.
        address poolManager;
        uint256 proofFee;
        /// @dev $SAGITTA on Montra, whose burn the launch setup starts (0: none; the vault is sealed with no setup), and
        ///      the maxSpend the vault's bootstrap sets.
        address houseToken;
        uint256 maxSpend;
    }

    /// @notice The house token's burn modules: its pool's V4PoolOracle (a V4StateRoots clone), V4BurnPrice and
    ///         V4Burner. All zero without a house token.
    struct Burn {
        address oracle;
        address price;
        address burner;
    }

    struct Core {
        SagittaTimelock timelock;
        IBurnVault burnVault;
        /// @dev The price signers: the Registry's feed owner and guardian, and the deployer and owner of every feed.
        ISignerSet signerSet;
        IRegistry registry;
        /// @dev The router every market clone points to (core/Market.sol); its facets below, in its order.
        IMarketApi marketImpl;
        address[4] marketFacets;
        IMarketFactory factory;
        /// @dev Zero when Params.poolManager is 0.
        IV4StateRoots roots;
        /// @dev Version 2, on `roots`: Montra coins on their v4 pools. Zero when Params.poolManager is 0.
        IV4MarketFactory v4Factory;
        /// @dev HYPE/USD for display: the SignerSet's RelayedFeed for LaunchConfig.hypeUsd(), never registered in the
        ///      Registry (docs/decisions.md, "HYPE/USD").
        address hypeUsd;
    }

    /// @notice One timelock call.
    struct Op {
        address target;
        uint256 value;
        bytes data;
    }

    /// @notice How many contracts `_deployCore` can deploy, and their initcode sizes (0 when skipped): the timelock, the
    ///         BurnVault, the Registry, the Market's router, MarketFactory, V4StateRoots, V4MarketFactory (both 0 with
    ///         no PoolManager), the Market's four facets, then the SignerSet.
    uint256 internal constant CORE_CONTRACTS = 12;
    uint256[12] internal _initSizes;

    /// @notice Deploys `initCode` and returns its address.
    function _deploy(string memory name, bytes memory initCode) internal virtual returns (address);

    // ───────────────────────────── parameters ─────────────────────────────

    /// @notice core.md §12's values on Elysium (docs/params-elysium.md), with the Safe, the guardian, the sentinel and
    ///         the first signers.
    function _mainnetParams(
        address safe,
        address guardian,
        address sentinel,
        address[] memory signers,
        uint256 signerThreshold
    ) internal pure returns (Params memory p) {
        p.safe = safe;
        p.guardian = guardian;
        p.sentinel = sentinel;
        p.signers = signers;
        p.signerThreshold = signerThreshold;
        p.weth = LaunchConfig.WETH;
        p.v3Factory = LaunchConfig.V3_FACTORY;
        p.stockFactory = LaunchConfig.STOCK_FACTORY;
        p.minDelay = LaunchConfig.MIN_DELAY;
        p.floorDiscountBps = LaunchConfig.FLOOR_DISCOUNT_BPS;
        p.maxSpendCeiling = LaunchConfig.MAX_SPEND_CEILING;
        p.gridFee = LaunchConfig.GRID_FEE;
        p.dust = LaunchConfig.DUST;
        p.virtualShares = LaunchConfig.VIRTUAL_SHARES;
        p.virtualAssets = LaunchConfig.VIRTUAL_ASSETS;
        p.minLiveSupply = LaunchConfig.MIN_LIVE_SUPPLY;
        p.minMintFloor = LaunchConfig.MIN_MINT_FLOOR;
        p.minMint = LaunchConfig.MIN_MINT;
        p.minRedeem = LaunchConfig.MIN_REDEEM;
        p.execBountyCap = LaunchConfig.EXEC_BOUNTY_CAP;
        p.pushStipend = LaunchConfig.PUSH_STIPEND;
        p.poolManager = LaunchConfig.POOL_MANAGER;
        p.proofFee = LaunchConfig.PROOF_FEE;
        p.maxSpend = LaunchConfig.MAX_SPEND;
    }

    // ───────────────────────────── deployment (§2 steps 1-2) ─────────────────────────────

    /// @notice The contracts, each constructor fed the previous addresses (§2 step 2): the timelock first (the BurnVault
    ///         and the SignerSet require its code), then the BurnVault, the SignerSet, the Registry with the SignerSet as
    ///         its feed owner (which the deployer binds to the SignerSet at once), the HYPE/USD display feed (the
    ///         SignerSet's, never registered), the Market's facets and router, the MarketFactory and, with a PoolManager,
    ///         V4StateRoots (which creates the pool-oracle implementation) and V4MarketFactory on it (version 2, the
    ///         same Market implementation; its constructor holds Montra's registry to the PoolManager and the hook).
    /// @param deployer The account that sends the bootstraps (or the seals) and binds the Registry: the Registry's and
    ///        the BurnVault's bootstrapper, and the SignerSet's. A constructor argument, since CreateX is the
    ///        constructor's caller.
    function _deployCore(Params memory p, address deployer) internal returns (Core memory c) {
        // the Safe proposes and cancels; the executor is open (address(0)): once an operation's delay has passed,
        // anyone may execute it, so each change needs one signature, the Safe's schedule
        address[] memory proposers = new address[](1);
        proposers[0] = p.safe;
        address[] memory executors = new address[](1);
        executors[0] = OPEN_EXECUTOR;
        bytes memory code;

        code = bytes.concat(
            vm.getCode("SagittaTimelock.sol:SagittaTimelock"), abi.encode(p.minDelay, proposers, executors)
        );
        _initSizes[0] = code.length;
        c.timelock = SagittaTimelock(payable(_deploy("SagittaTimelock", code)));

        code = bytes.concat(
            vm.getCode("BurnVault.sol:BurnVault"),
            abi.encode(address(c.timelock), p.floorDiscountBps, p.maxSpendCeiling, p.gridFee, deployer)
        );
        _initSizes[1] = code.length;
        c.burnVault = IBurnVault(_deploy("BurnVault", code));

        // the price signers (docs/decisions.md, "Signers"): the timelock adds them and sets the threshold; the
        // guardian and the sentinel remove one and pause mints at once; the deployer binds the Registry, once
        code = bytes.concat(
            vm.getCode("SignerSet.sol:SignerSet"),
            abi.encode(address(c.timelock), deployer, p.guardian, p.sentinel, p.signers, p.signerThreshold)
        );
        _initSizes[11] = code.length;
        c.signerSet = ISignerSet(_deploy("SignerSet", code));

        // the feed owner setFeed checks is the SignerSet, which deploys and owns every RelayedFeed
        code = bytes.concat(
            vm.getCode("Registry.sol:Registry"),
            abi.encode(address(c.timelock), p.weth, address(c.burnVault), address(c.signerSet), address(0), deployer)
        );
        _initSizes[2] = code.length;
        c.registry = IRegistry(_deploy("Registry", code));
        _bindRegistry(c);
        // HYPE/USD for display (docs/decisions.md, "HYPE/USD"): the SignerSet's feed, which no setFeed ever names
        c.hypeUsd = _deployHypeUsd(c);

        // the Market: its four facets with one set of arguments, then the router over them (docs/decisions.md, "The
        // Market split")
        bytes memory marketArgs = abi.encode(
            address(c.registry),
            address(c.burnVault),
            p.weth,
            p.dust,
            p.virtualShares,
            p.virtualAssets,
            p.minLiveSupply,
            p.minMintFloor
        );
        string[4] memory facetNames = ["MarketExec", "MarketCommit", "MarketSettle", "MarketMisc"];
        for (uint256 i; i < 4; ++i) {
            code = bytes.concat(vm.getCode(string.concat(facetNames[i], ".sol:", facetNames[i])), marketArgs);
            _initSizes[7 + i] = code.length;
            c.marketFacets[i] = _deploy(facetNames[i], code);
        }
        code = bytes.concat(
            vm.getCode("Market.sol:Market"),
            abi.encode(c.marketFacets[0], c.marketFacets[1], c.marketFacets[2], c.marketFacets[3])
        );
        _initSizes[3] = code.length;
        c.marketImpl = IMarketApi(_deploy("Market", code));

        code = bytes.concat(
            vm.getCode("MarketFactory.sol:MarketFactory"),
            abi.encode(
                uint16(1), address(c.registry), address(c.marketImpl), p.v3Factory, p.weth, p.stockFactory, 2 * p.dust
            )
        );
        _initSizes[4] = code.length;
        c.factory = IMarketFactory(_deploy("MarketFactory", code));

        if (p.poolManager == address(0)) return c;
        code = bytes.concat(vm.getCode("V4StateRoots.sol:V4StateRoots"), abi.encode(p.poolManager));
        _initSizes[5] = code.length;
        c.roots = IV4StateRoots(_deploy("V4StateRoots", code));

        code = bytes.concat(
            vm.getCode("V4MarketFactory.sol:V4MarketFactory"),
            abi.encode(
                uint16(2),
                address(c.registry),
                address(c.marketImpl),
                address(c.roots),
                p.weth,
                p.stockFactory,
                2 * p.dust
            )
        );
        _initSizes[6] = code.length;
        c.v4Factory = IV4MarketFactory(_deploy("V4MarketFactory", code));
    }

    /// @notice The deployer binds the Registry to the SignerSet, once (SignerSet.bindRegistry checks that the Registry's
    ///         feed owner is the set). A rerun finds it bound and sends nothing; a set bound elsewhere fails `_checkCore`.
    function _bindRegistry(Core memory c) internal {
        if (c.signerSet.registry() == address(0)) c.signerSet.bindRegistry(address(c.registry));
    }

    /// @notice The HYPE/USD display feed: the SignerSet's RelayedFeed for LaunchConfig.hypeUsd() (deployFeed, CREATE2
    ///         by anyone), deployed when its predicted address has no code, so a rerun sends nothing. It is never
    ///         registered: no setFeed in the launch setup or after names it (`_checkHypeUsd`).
    function _deployHypeUsd(Core memory c) internal returns (address feed) {
        LaunchConfig.FeedSpec memory h = LaunchConfig.hypeUsd();
        feed = c.signerSet.predictFeed(h.source, h.decimals, h.description);
        if (feed.code.length != 0) return feed;
        require(c.signerSet.deployFeed(h.source, h.decimals, h.description) == feed, "hypeUsd: deployFeed's address");
    }

    /// @notice The launch feeds: each spec's RelayedFeed, deployed by the SignerSet (deployFeed, CREATE2 by anyone) when
    ///         its predicted address has no code yet, so a rerun sends nothing. The addresses, in the specs' order.
    function _deployFeeds(Core memory c, LaunchConfig.FeedSpec[] memory fs) internal returns (address[] memory feeds) {
        feeds = _predictFeeds(c, fs);
        for (uint256 i; i < fs.length; ++i) {
            if (feeds[i].code.length != 0) continue;
            address f = c.signerSet.deployFeed(fs[i].source, fs[i].decimals, fs[i].description);
            require(f == feeds[i], string.concat(_feedName(fs[i]), ": deployFeed's address"));
        }
    }

    /// @notice Each spec's RelayedFeed address: the SignerSet's predictFeed(source, decimals, description).
    function _predictFeeds(Core memory c, LaunchConfig.FeedSpec[] memory fs)
        internal
        view
        returns (address[] memory feeds)
    {
        feeds = new address[](fs.length);
        for (uint256 i; i < fs.length; ++i) {
            feeds[i] = c.signerSet.predictFeed(fs[i].source, fs[i].decimals, fs[i].description);
        }
    }

    // ───────────────────────────── the burn at launch ─────────────────────────────

    /// @notice The house token's Montra pool: (native HYPE, the token, the dynamic-fee flag, tick spacing 200, Montra's
    ///         launch hook), the shape of every Montra launch (docs/elysium-feasibility.md).
    function _houseKey(address token) internal pure returns (PoolKey memory) {
        return PoolKey({
            currency0: address(0),
            currency1: token,
            fee: LaunchConfig.MONTRA_FEE,
            tickSpacing: LaunchConfig.MONTRA_TICK_SPACING,
            hooks: LaunchConfig.MONTRA_HOOK
        });
    }

    /// @notice The house pool before anything is deployed for it: Montra's hook knows it (its poolKey(poolId) is
    ///         exactly the key) and prices it in native HYPE (quoteOf is 0), and the pool is initialized on the
    ///         PoolManager (a nonzero sqrtPriceX96 in its slot0). Each failure names what failed.
    function _checkHouse(Params memory p) internal view {
        require(p.houseToken != address(0), "house: no house token");
        require(p.poolManager != address(0), "house: no PoolManager to burn on");
        PoolKey memory k = _houseKey(p.houseToken);
        bytes32 id = keccak256(abi.encode(k));
        IMontraHookView hook = IMontraHookView(k.hooks);
        require(address(hook).code.length > 0, "house: Montra's hook has no code on this chain");
        PoolKey memory known = hook.poolKey(id);
        require(
            keccak256(abi.encode(known)) == id,
            "house: Montra's hook does not know this pool (the house token is not a Montra launch)"
        );
        require(hook.quoteOf(id) == address(0), "house: the pool is not quoted in native HYPE");
        uint256 slot0 = uint256(IPoolManagerMin(p.poolManager).extsload(keccak256(abi.encode(id, uint256(6)))));
        require(slot0 & type(uint160).max != 0, "house: the pool is not initialized on the PoolManager");
    }

    /// @notice When the house pool's early-buy surcharge ends (Montra's poolConfig, word 8): V4Burner reads the buy fee
    ///         only from that second on, so the deploy waits for it before the burner.
    function _earlyBuyFeeUntil(Params memory p) internal view returns (uint256 until) {
        PoolKey memory k = _houseKey(p.houseToken);
        (bool ok, bytes memory r) =
            k.hooks.staticcall(abi.encodeWithSignature("poolConfig(bytes32)", keccak256(abi.encode(k))));
        require(ok && r.length == 736, "house: Montra's poolConfig did not answer 23 words");
        assembly ("memory-safe") {
            until := mload(add(r, 0x120))
        }
    }

    /// @notice The house token's burn modules, each reused where it exists: the pool's V4PoolOracle (V4StateRoots
    ///         deploys it, idempotent), V4BurnPrice on it and V4Burner(BurnVault, PoolManager, V4BurnPrice), which reads
    ///         the hook's buy fee as it is built. Nothing without a house token.
    function _deployBurn(Core memory c, Params memory p) internal returns (Burn memory b) {
        if (p.houseToken == address(0)) return b;
        require(address(c.roots) != address(0), "burn: no V4StateRoots (no PoolManager)");
        b.oracle = c.roots.deployPoolOracle(_houseKey(p.houseToken));
        bytes memory code = bytes.concat(vm.getCode("V4BurnPrice.sol:V4BurnPrice"), abi.encode(b.oracle));
        b.price = _deploy("V4BurnPrice", code);
        code =
            bytes.concat(vm.getCode("V4Burner.sol:V4Burner"), abi.encode(address(c.burnVault), p.poolManager, b.price));
        b.burner = _deploy("V4Burner", code);
    }

    /// @notice The BurnVault's half of the launch setup, by the deployer: with a house token, one bootstrap of the token,
    ///         the price source, the burner and maxSpend, which seals the vault; without one, the seal alone. A sealed
    ///         vault is left as it is (a rerun), and `_checkVault` reads what it holds.
    function _setupVault(Core memory c, Params memory p, Burn memory b) internal {
        IBurnVault v = c.burnVault;
        if (v.isSealed()) return;
        if (p.houseToken == address(0)) v.seal();
        else v.bootstrap(p.houseToken, b.price, b.burner, p.maxSpend);
    }

    // ───────────────────────────── assertions (§2 step 3) ─────────────────────────────

    /// @notice §2 step 3: the delay and its floor, the exact role set, every immutable wiring (the Registry's
    ///         bootstrapper is the deployer, when one is given; its feed owner is the SignerSet, bound to it), the
    ///         SignerSet's keys, threshold and signers, the HYPE/USD display feed (the SignerSet's, not registered), no
    ///         owner() anywhere but on that feed, and the chain's size caps. Holds before and after the bootstrap, and
    ///         after burns: pass 2 gives the vault a live burner, and a burn's grid fees stay owed to their posters.
    function _checkCore(Core memory c, Params memory p, address deployer) internal view {
        _checkCore(c, p, deployer, address(c.signerSet));
    }

    /// @notice `_checkCore` with the Registry's expected feed owner (the SignerSet on every deployment; the tests name
    ///         another to see the check refuse it).
    function _checkCore(Core memory c, Params memory p, address deployer, address feedOwner) internal view {
        SagittaTimelock t = c.timelock;
        require(t.getMinDelay() == p.minDelay, "timelock: delay");
        require(p.minDelay >= t.delayFloor(), "timelock: below floor");
        if (block.chainid == LaunchConfig.MAINNET_CHAIN_ID) {
            require(t.delayFloor() == 72 hours && t.getMinDelay() == 72 hours, "timelock: 72 h on Elysium mainnet");
        }
        _checkRoles(t, p, deployer);

        IRegistry r = c.registry;
        require(r.timelock() == address(t), "registry: timelock");
        require(r.weth() == p.weth, "registry: weth");
        require(r.burnVault() == address(c.burnVault), "registry: burnVault");
        require(r.feedOwner() == feedOwner, "registry: feedOwner");
        (bool okPred, bytes memory pred) = address(r).staticcall(abi.encodeWithSignature("predecessor()"));
        require(okPred && abi.decode(pred, (address)) == address(0), "registry: predecessor");
        if (deployer != address(0)) require(r.bootstrapper() == deployer, "registry: bootstrapper is the deployer");
        _checkSignerSet(c, p);
        _checkHypeUsd(c);

        IBurnVault v = c.burnVault;
        require(v.timelock() == address(t), "burnVault: timelock");
        require(v.floorDiscountBps() == p.floorDiscountBps, "burnVault: floorDiscountBps");
        require(v.maxSpendCeiling() == p.maxSpendCeiling, "burnVault: maxSpendCeiling (V2F-21 (4))");
        require(v.gridFee() == p.gridFee, "burnVault: gridFee");
        // only a burn credits grid fees, and they stay owed until claimed or expired: from pass 2's bootstrap on anyone
        // may burn (burns start at launch), so a vault owes nothing only until its first burn (verify(), a rerun)
        if (v.lastBurnAt() == 0) require(v.totalOwed() == 0, "burnVault: nothing owed before the first burn");
        if (deployer != address(0)) require(v.bootstrapper() == deployer, "burnVault: bootstrapper is the deployer");
        // before its seal nothing is set; after it, _checkVault reads the launch setup
        if (!v.isSealed()) {
            require(v.burner() == address(0) && v.token() == address(0), "burnVault: nothing set before its setup");
        }

        IMarket.Params memory mp = c.marketImpl.params();
        require(mp.registry == address(r) && mp.burnVault == address(v), "market: registry/burnVault");
        require(mp.weth == p.weth, "market: weth (never a payee)");
        require(mp.dust == p.dust && mp.virtualShares == p.virtualShares, "market: dust/V");
        require(mp.virtualAssets == p.virtualAssets && mp.minLiveSupply == p.minLiveSupply, "market: A/minLive");
        require(mp.minMintFloor == p.minMintFloor, "market: minMintFloor");

        IMarketFactory f = c.factory;
        require(f.version() == 1 && f.registry() == address(r), "factory: version/registry");
        require(f.marketImpl() == address(c.marketImpl), "factory: marketImpl");
        require(f.v3Factory() == p.v3Factory && f.weth() == p.weth, "factory: v3Factory/weth");
        require(f.stockFactory() == p.stockFactory, "factory: stockFactory");
        require(f.seedWei() == 2 * p.dust && f.minCardinality() == 1024, "factory: seed/cardinality");
        address side = f.sideImpl();
        require(ISideToken(side).factory() == address(f) && ISideToken(side).market() == address(1), "factory: side");

        _checkFacets(c);
        address[11] memory all = [
            address(t),
            address(v),
            address(c.signerSet),
            address(r),
            address(c.marketImpl),
            address(f),
            side,
            c.marketFacets[0],
            c.marketFacets[1],
            c.marketFacets[2],
            c.marketFacets[3]
        ];
        for (uint256 i; i < all.length; ++i) {
            require(!_answersOwner(all[i]), "a deployed contract answers owner()");
            require(all[i].code.length > 0 && all[i].code.length <= MAX_RUNTIME, "runtime size");
        }
        _checkV4(c, p);
        for (uint256 i; i < CORE_CONTRACTS; ++i) {
            require(_initSizes[i] == 0 || _initSizes[i] <= MAX_INITCODE, "initcode size");
        }
    }

    /// @notice The SignerSet: governed by the timelock, bound to the Registry, with the guardian, the sentinel, the
    ///         threshold and exactly the signers of the parameters (a repeated signer counts once, so it fails here).
    function _checkSignerSet(Core memory c, Params memory p) internal view {
        ISignerSet s = c.signerSet;
        require(s.timelock() == address(c.timelock), "signerSet: timelock");
        require(s.registry() == address(c.registry), "signerSet: not bound to the Registry");
        require(s.guardian() == p.guardian, "signerSet: guardian");
        require(s.sentinel() == p.sentinel, "signerSet: sentinel");
        require(s.threshold() == p.signerThreshold, "signerSet: threshold");
        require(s.activeCount() == p.signers.length, "signerSet: signer count");
        for (uint256 i; i < p.signers.length; ++i) {
            require(s.isSigner(p.signers[i]), "signerSet: a signer is not active");
        }
    }

    /// @notice The HYPE/USD display feed: at the SignerSet's address for LaunchConfig.hypeUsd(), deployed, naming the
    ///         SignerSet as its owner and the spec's source, decimals and description, and absent from the Registry, so no
    ///         market can list or settle on it (docs/decisions.md, "HYPE/USD"). It may have no round yet.
    function _checkHypeUsd(Core memory c) internal view {
        LaunchConfig.FeedSpec memory h = LaunchConfig.hypeUsd();
        address feed = c.hypeUsd;
        require(
            feed == c.signerSet.predictFeed(h.source, h.decimals, h.description),
            "hypeUsd: not the SignerSet's HYPE/USD feed"
        );
        require(feed.code.length > 0 && feed.code.length <= MAX_RUNTIME, "hypeUsd: runtime size");
        RelayedFeed r = RelayedFeed(feed);
        require(r.owner() == address(c.signerSet) && r.source() == h.source, "hypeUsd: owner or source");
        require(
            r.decimals() == h.decimals && keccak256(bytes(r.description())) == keccak256(bytes(h.description)),
            "hypeUsd: decimals or description"
        );
        require(
            c.registry.feed(ListingLib.feedId(feed)).proxy == address(0),
            "hypeUsd: registered in the Registry (it is for display only)"
        );
    }

    /// @notice The Market's router points at the four facets the deploy made, in order, and each facet holds its own
    ///         functions (E2 review). The router's constructor checks only that the four carry the same parameters, so
    ///         a router built over them in another order would send execute or the claims to a facet without them,
    ///         and what was committed to its markets could never execute or be claimed. Called directly, a facet
    ///         refuses its own onlyClone functions with NotClone and settleTicket with NotSelf, and reverts with no data
    ///         on a function it does not hold; each probe below names a function only its own facet holds.
    function _checkFacets(Core memory c) internal view {
        (address fe, address fc, address fs, address fm) = Market(payable(address(c.marketImpl))).facets();
        require(
            fe == c.marketFacets[0] && fc == c.marketFacets[1] && fs == c.marketFacets[2] && fm == c.marketFacets[3],
            "market: the router's facets"
        );
        IMarket.SettleTerms memory terms = IMarket.SettleTerms(IMarket.SettleMode.Normal, address(0), false);
        require(
            _refuses(fe, abi.encodeCall(IMarketApi.execute, (1, address(0))), IMarket.NotClone.selector),
            "market: the first facet is not MarketExec"
        );
        require(
            _refuses(
                fc,
                abi.encodeCall(IMarketApi.commitMint, (IMarket.Side.Up, address(1), address(0), address(0))),
                IMarket.NotClone.selector
            ),
            "market: the second facet is not MarketCommit"
        );
        require(
            _refuses(fs, abi.encodeCall(IMarketApi.settleTicket, (0, terms)), IMarket.NotSelf.selector),
            "market: the third facet is not MarketSettle"
        );
        require(
            _refuses(fm, abi.encodeCall(IMarketApi.claim, (address(1))), IMarket.NotClone.selector),
            "market: the fourth facet is not MarketMisc"
        );
    }

    /// @notice Whether `target` refuses `data`, run as a staticcall, with error `sel` (its selector first).
    function _refuses(address target, bytes memory data, bytes4 sel) internal view returns (bool) {
        (bool ok, bytes memory r) = target.staticcall(data);
        // casting to 'bytes4' is intended: the revert's selector
        // forge-lint: disable-next-line(unsafe-typecast)
        return !ok && r.length >= 4 && bytes4(r) == sel;
    }

    /// @notice core.json's line naming the Market's four facets, in the router's order. A later verify() reads them
    ///         back (_recordedFacets), so its _checkFacets holds the router to the record (E2 review: verify() read no
    ///         facets, so it could never pass).
    function _facetsJson(Core memory c) internal pure returns (string memory) {
        return string.concat(
            "  \"marketFacets\": [\"",
            vm.toString(c.marketFacets[0]),
            "\", \"",
            vm.toString(c.marketFacets[1]),
            "\", \"",
            vm.toString(c.marketFacets[2]),
            "\", \"",
            vm.toString(c.marketFacets[3]),
            "\"],\n"
        );
    }

    /// @notice The four facets a core.json records (_facetsJson).
    function _recordedFacets(string memory json) internal view returns (address[4] memory f) {
        require(vm.keyExistsJson(json, ".marketFacets"), "core.json: no marketFacets (written before the Market split)");
        address[] memory a = vm.parseJsonAddressArray(json, ".marketFacets");
        require(a.length == 4, "core.json: marketFacets must name the Market's four facets");
        (f[0], f[1], f[2], f[3]) = (a[0], a[1], a[2], a[3]);
    }

    /// @notice With a PoolManager: V4StateRoots on it with its pool-oracle implementation, and V4MarketFactory, version
    ///         2, on those roots, this Registry, the Market implementation, WHYPE, the parameters' StockFactory and seed,
    ///         with its own side-token implementation; none answering owner() (no admin at all); and Montra's registry
    ///         naming that PoolManager and the hook wherever it has code (the factory's constructor holds the same).
    ///         With no PoolManager, neither contract.
    function _checkV4(Core memory c, Params memory p) internal view {
        if (p.poolManager == address(0)) {
            require(address(c.roots) == address(0), "v4: V4StateRoots without a PoolManager");
            require(address(c.v4Factory) == address(0), "v4: V4MarketFactory without a PoolManager");
            return;
        }
        IV4StateRoots roots = c.roots;
        require(roots.poolManager() == p.poolManager, "v4: roots poolManager");
        IV4MarketFactory f = c.v4Factory;
        require(address(f) != address(0), "v4: no V4MarketFactory on the PoolManager");
        require(f.version() == 2 && f.registry() == address(c.registry), "v4Factory: version/registry");
        require(f.marketImpl() == address(c.marketImpl) && f.roots() == address(roots), "v4Factory: marketImpl/roots");
        require(f.weth() == p.weth && f.stockFactory() == p.stockFactory, "v4Factory: weth/stockFactory");
        require(f.seedWei() == 2 * p.dust, "v4Factory: seed");
        address side = f.sideImpl();
        require(ISideToken(side).factory() == address(f) && ISideToken(side).market() == address(1), "v4Factory: side");
        require(Montra.registryNames(p.poolManager), "v4: Montra's registry does not name the PoolManager and the hook");
        address[4] memory all = [address(roots), roots.oracleImpl(), address(f), side];
        for (uint256 i; i < all.length; ++i) {
            require(!_answersOwner(all[i]), "v4: a deployed contract answers owner()");
            require(all[i].code.length > 0 && all[i].code.length <= MAX_RUNTIME, "v4: runtime size");
        }
    }

    /// @notice PROPOSER and CANCELLER on the Safe only, EXECUTOR open (held by address(0) alone: anyone executes a
    ///         ready operation), DEFAULT_ADMIN on the timelock only (D-68, owner 2026-11-07). OZ's AccessControl is not
    ///         enumerable, so every other party the deployment touches is checked by name; Deploy.s.sol also checks the
    ///         deployment's RoleGranted logs (the exact set).
    function _checkRoles(SagittaTimelock t, Params memory p, address deployer) internal view {
        bytes32 proposer = t.PROPOSER_ROLE();
        bytes32 canceller = t.CANCELLER_ROLE();
        bytes32 executor = t.EXECUTOR_ROLE();
        bytes32 admin = t.DEFAULT_ADMIN_ROLE();
        require(t.hasRole(proposer, p.safe) && t.hasRole(canceller, p.safe), "timelock: Safe role");
        require(t.hasRole(executor, OPEN_EXECUTOR), "timelock: executor not open");
        require(!t.hasRole(executor, p.safe), "timelock: Safe holds EXECUTOR (the executor is open)");
        require(!t.hasRole(proposer, OPEN_EXECUTOR) && !t.hasRole(canceller, OPEN_EXECUTOR), "timelock: open proposer");
        require(!t.hasRole(admin, OPEN_EXECUTOR), "timelock: open admin");
        require(t.hasRole(admin, address(t)), "timelock: self-administered");
        require(!t.hasRole(admin, p.safe), "timelock: Safe is admin");
        bytes32[3] memory roles = [proposer, canceller, executor];
        for (uint256 i; i < 3; ++i) {
            require(!t.hasRole(roles[i], address(t)), "timelock: self role");
        }
        address[3] memory others = [deployer, p.guardian, p.sentinel];
        for (uint256 j; j < others.length; ++j) {
            if (others[j] == p.safe || others[j] == OPEN_EXECUTOR) continue;
            for (uint256 i; i < 3; ++i) {
                require(!t.hasRole(roles[i], others[j]), "timelock: stray role");
            }
            require(!t.hasRole(admin, others[j]), "timelock: stray role");
        }
    }

    function _answersOwner(address a) internal view returns (bool) {
        (bool ok, bytes memory ret) = a.staticcall(abi.encodeWithSignature("owner()"));
        return ok && ret.length >= 32;
    }

    /// @notice The deployer holds none of the lasting roles the parameters name: not the Safe, the guardian, the
    ///         sentinel or a price signer, as `_checkBootstrap` requires after the seal. Deploy.s.sol checks it before
    ///         its first pass sends anything: that pass broadcasts the whole core, and with such a deployer no later pass
    ///         could bootstrap it (the parameters are in the SignerSet's initcode, so other keys name another core).
    function _checkDeployer(Params memory p, address deployer) internal pure {
        require(
            deployer != p.safe && deployer != p.guardian && deployer != p.sentinel,
            "preflight: the deployer is the Safe, the guardian or the sentinel"
        );
        for (uint256 i; i < p.signers.length; ++i) {
            require(p.signers[i] != deployer, "preflight: the deployer is a price signer");
        }
    }

    // ───────────────────────────── the launch feeds ─────────────────────────────

    /// @notice One launch feed, before the bootstrap lists it. Fails with the feed's name (`_feedName`: its stem and its
    ///         description, since stems repeat) in the reason. Its address is the SignerSet's for the spec's source,
    ///         decimals and description and holds code; the feed names the SignerSet as owner and the spec's source,
    ///         decimals and description; it reads as phase 1 with itself as the phase's aggregator; and its first round is
    ///         posted (a positive answer, a nonzero updatedAt), which setFeed requires.
    function _checkFeed(ISignerSet set, LaunchConfig.FeedSpec memory f, address feed) internal view {
        string memory sym = _feedName(f);
        require(
            feed == set.predictFeed(f.source, f.decimals, f.description),
            string.concat(sym, ": not the SignerSet's feed for its source, decimals and description")
        );
        require(feed.code.length > 0, string.concat(sym, ": not deployed"));
        RelayedFeed r = RelayedFeed(feed);
        require(r.owner() == address(set), string.concat(sym, ": owner"));
        require(r.source() == f.source, string.concat(sym, ": source"));
        require(r.decimals() == f.decimals, string.concat(sym, ": decimals"));
        require(
            keccak256(bytes(r.description())) == keccak256(bytes(f.description)), string.concat(sym, ": description")
        );
        require(r.phaseId() == 1, string.concat(sym, ": phase"));
        require(r.phaseAggregators(1) == feed && r.aggregator() == feed, string.concat(sym, ": aggregator"));
        (, int256 answer,, uint256 updatedAt,) = r.latestRoundData();
        require(answer > 0 && updatedAt != 0, string.concat(sym, ": no first round"));
    }

    /// @notice The launch list as a table: at most MAX_LAUNCH_FEEDS rows (one bootstrap transaction carries them all,
    ///         under Elysium's per-transaction gas cap), each stem 1 to 12 ASCII letters and digits (setFeed's rule,
    ///         checked here before anything deploys), at most 18 decimals (RelayedFeed's limit), no source twice (a
    ///         source has one feed), and never HYPE/USD's source (that feed is for display and is never registered). A
    ///         stem may repeat: stock tokens of different issuers on one ticker share it (TSLAx, TSLAon and Backpack's
    ///         TSLA are all TSLA), as the Registry allows (setFeed checks a stem's form only; docs/decisions.md,
    ///         "Deploy").
    function _checkFeedSet(LaunchConfig.FeedSpec[] memory fs) internal pure {
        if (fs.length > LaunchConfig.MAX_LAUNCH_FEEDS) {
            revert(
                string.concat(
                    "the launch list has ",
                    vm.toString(fs.length),
                    " feeds, more than the ",
                    vm.toString(LaunchConfig.MAX_LAUNCH_FEEDS),
                    " one bootstrap transaction carries (LaunchConfig.MAX_LAUNCH_FEEDS): keep the most liquid stock"
                    " tokens and list the rest later"
                )
            );
        }
        bytes32 hype = LaunchConfig.HYPE_USD_SOURCE;
        for (uint256 i; i < fs.length; ++i) {
            string memory name = _feedName(fs[i]);
            require(_stemOk(fs[i].symbol), string.concat(name, ": a stem is 1 to 12 ASCII letters and digits"));
            require(fs[i].decimals <= 18, string.concat(name, ": more than 18 decimals"));
            require(fs[i].source != hype, string.concat(name, ": HYPE/USD's source (a display feed, never listed)"));
            for (uint256 j = i + 1; j < fs.length; ++j) {
                require(fs[i].source != fs[j].source, string.concat(name, ": source twice"));
            }
        }
    }

    /// @dev The Registry's stem rule (Registry._symbolOk): ASCII letters and digits, then zero padding, at least one.
    function _stemOk(bytes12 s) internal pure returns (bool) {
        uint256 n;
        for (uint256 i; i < 12; ++i) {
            bytes1 ch = s[i];
            if (ch == 0) continue;
            if (n != i) return false;
            if (!((ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a))) {
                return false;
            }
            ++n;
        }
        return n != 0;
    }

    /// @notice The launch feeds with no round yet, their names (`_feedName`) comma-separated, and how many:
    ///         Deploy.s.sol's first pass stops before the bootstrap while there is any, until the relay has posted each
    ///         feed's first round.
    function _feedsWithoutRound(LaunchConfig.FeedSpec[] memory fs, address[] memory feeds)
        internal
        view
        returns (string memory names, uint256 n)
    {
        for (uint256 i; i < fs.length; ++i) {
            (,,, uint256 updatedAt,) = RelayedFeed(feeds[i]).latestRoundData();
            if (updatedAt != 0) continue;
            names = string.concat(names, n == 0 ? "" : ", ", _feedName(fs[i]));
            ++n;
        }
    }

    /// @notice `_checkFeed` as an external call, so that `_feedFailures` can catch each failure.
    function checkLaunchFeed(ISignerSet set, LaunchConfig.FeedSpec memory f, address feed) external view {
        _checkFeed(set, f, feed);
    }

    /// @notice Who runs `checkLaunchFeed` for `_feedFailures`: this contract in the tests. A forge script may not call
    ///         its own address (forge refuses "usage of address(this)" in a script contract), so Deploy.s.sol overrides
    ///         this with a helper contract it creates in its local simulation, before any broadcast.
    function _feedChecker() internal virtual returns (ILaunchFeedCheck) {
        return ILaunchFeedCheck(address(this));
    }

    /// @notice `_checkFeed` for every launch feed, without stopping at the first failure: `why[i]` is empty for a feed
    ///         that passes, else the reason it fails (its symbol first). The caller reports every failure and drops none.
    function _feedFailures(ISignerSet set, LaunchConfig.FeedSpec[] memory fs, address[] memory feeds)
        internal
        returns (string[] memory why, uint256 failed)
    {
        why = new string[](fs.length);
        ILaunchFeedCheck checker = _feedChecker();
        for (uint256 i; i < fs.length; ++i) {
            try checker.checkLaunchFeed(set, fs[i], feeds[i]) {}
            catch Error(string memory reason) {
                why[i] = reason;
                ++failed;
            } catch {
                why[i] = string.concat(_feedName(fs[i]), ": a view reverted without a reason");
                ++failed;
            }
        }
    }

    /// @notice How the deploy names a launch feed in its messages: its stem, then its description in brackets, since
    ///         stems repeat across issuers ("TSLA (TSLAx / USD)", "TSLA (TSLAon / USD)").
    function _feedName(LaunchConfig.FeedSpec memory f) internal pure returns (string memory) {
        return string.concat(_symbolString(f.symbol), " (", f.description, ")");
    }

    /// @notice A feed symbol without its zero padding.
    function _symbolString(bytes12 s) internal pure returns (string memory) {
        uint256 n;
        while (n < 12 && s[n] != 0) ++n;
        bytes memory out = new bytes(n);
        for (uint256 i; i < n; ++i) {
            out[i] = s[i];
        }
        return string(out);
    }

    // ───────────────────────────── the setup (§2 step 4) ─────────────────────────────

    /// @notice The launch setup as one Registry.bootstrap call (owner, 2026-11-10): version 1, then version 2 (the
    ///         V4MarketFactory) when there is one, the tunables, the SignerSet as guardian (it forwards pause from the
    ///         guardian key and the sentinel), the proof fee, one listable setFeed per launch feed (`feeds[i]` is
    ///         `fs[i]`'s RelayedFeed) with its canonical feed id, and the house token's pin (`_housePins`). No quotes and
    ///         no blocked coins: no Pool market lists on Elysium. The same values as `_setupOps` and `_feedOps`
    ///         (unit/RegistryBootstrap.t.sol compares the two end states).
    function _launchSetup(Core memory c, Params memory p, LaunchConfig.FeedSpec[] memory fs, address[] memory feeds)
        internal
        view
        returns (IRegistry.Setup memory s)
    {
        require(fs.length == feeds.length, "setup: one address per launch feed");
        s.factories = _factories(c);
        s.minMint = p.minMint;
        s.redeemParams = IRegistry.RedeemParams({
            minRedeem: p.minRedeem, execBountyCap: p.execBountyCap, pushStipend: p.pushStipend
        });
        s.guardian = address(c.signerSet);
        s.proofFee = p.proofFee;
        s.quotes = new address[](0);
        s.blockedCoins = new address[](0);
        s.feeds = new IRegistry.FeedEntry[](fs.length);
        for (uint256 i; i < fs.length; ++i) {
            s.feeds[i] = IRegistry.FeedEntry({id: ListingLib.feedId(feeds[i]), feed: _feedEntry(fs[i], feeds[i])});
        }
        s.pins = _housePins(c, p);
    }

    /// @notice The versions, in order: the MarketFactory (1), then the V4MarketFactory (2) when there is one.
    function _factories(Core memory c) internal pure returns (address[] memory f) {
        f = new address[](address(c.v4Factory) == address(0) ? 1 : 2);
        f[0] = address(c.factory);
        if (f.length == 2) f[1] = address(c.v4Factory);
    }

    /// @notice The setup's pins: with a house token, its Montra pool's V4PoolOracle (V4StateRoots' clone for
    ///         `_houseKey`, the one the burn's price source reads; `_deployBurn` deploys it) on the token's HYPE route,
    ///         so V4MarketFactory lists $SAGITTA's own market past the launch's checks, the stage gate among them, on
    ///         launch day (owner, 2026-11-30);
    ///         with none, no pin.
    function _housePins(Core memory c, Params memory p) internal view returns (IRegistry.Pin[] memory pins) {
        if (p.houseToken == address(0)) return new IRegistry.Pin[](0);
        pins = new IRegistry.Pin[](1);
        pins[0] = IRegistry.Pin({coin: p.houseToken, pool: c.roots.poolOracle(_houseKey(p.houseToken))});
    }

    /// @notice The timelock path's critical batch (the tests, which compare it with the bootstrap): addVersion per
    ///         version (`_factories`), setMinMint, setRedeemParams, setGuardian (the SignerSet), setProofFee, one
    ///         blockCoin per `blocked` coin (the launch blocks none), then pinPool per pin (`_housePins`).
    function _setupOps(Core memory c, Params memory p, address[] memory blocked)
        internal
        view
        returns (Op[] memory ops)
    {
        address[] memory versions = _factories(c);
        IRegistry.Pin[] memory pins = _housePins(c, p);
        uint256 v = versions.length;
        ops = new Op[](v + 4 + blocked.length + pins.length);
        address r = address(c.registry);
        for (uint256 i; i < v; ++i) {
            ops[i] = _op(r, abi.encodeCall(IRegistry.addVersion, (versions[i])));
        }
        ops[v] = _op(r, abi.encodeCall(IRegistry.setMinMint, (p.minMint)));
        ops[v + 1] = _op(
            r,
            abi.encodeCall(
                IRegistry.setRedeemParams,
                (IRegistry.RedeemParams({
                        minRedeem: p.minRedeem, execBountyCap: p.execBountyCap, pushStipend: p.pushStipend
                    }))
            )
        );
        ops[v + 2] = _op(r, abi.encodeCall(IRegistry.setGuardian, (address(c.signerSet))));
        ops[v + 3] = _op(r, abi.encodeCall(IRegistry.setProofFee, (p.proofFee)));
        for (uint256 i; i < blocked.length; ++i) {
            ops[v + 4 + i] = _op(r, abi.encodeCall(IRegistry.blockCoin, (blocked[i])));
        }
        for (uint256 i; i < pins.length; ++i) {
            ops[v + 4 + blocked.length + i] = _op(r, abi.encodeCall(IRegistry.pinPool, (pins[i].coin, pins[i].pool)));
        }
    }

    /// @notice The timelock path's setFeeds: one operation per feed (V2F-09), each with its canonical feed id.
    function _feedOps(Core memory c, LaunchConfig.FeedSpec[] memory fs, address[] memory feeds)
        internal
        pure
        returns (Op[] memory ops)
    {
        require(fs.length == feeds.length, "setup: one address per launch feed");
        ops = new Op[](fs.length);
        for (uint256 i; i < fs.length; ++i) {
            ops[i] = _op(
                address(c.registry),
                abi.encodeCall(IRegistry.setFeed, (ListingLib.feedId(feeds[i]), _feedEntry(fs[i], feeds[i])))
            );
        }
    }

    /// @notice The Registry entry of one launch feed: listable, with its class and stem.
    function _feedEntry(LaunchConfig.FeedSpec memory f, address feed) internal pure returns (IRegistry.Feed memory) {
        return IRegistry.Feed({proxy: feed, feedClass: f.cls, listable: true, symbol: f.symbol});
    }

    /// @notice A zero-value call to `target`.
    function _op(address target, bytes memory data) internal pure returns (Op memory) {
        return Op({target: target, value: 0, data: data});
    }

    /// @notice The timelock salt of one setFeed operation.
    function _feedSalt(address feed) internal pure returns (bytes32) {
        return keccak256(abi.encode(FEED_SALT, ListingLib.feedId(feed)));
    }

    /// @notice scheduleBatch for a timelock batch, as the Safe sends it.
    function _scheduleBatchCall(Op[] memory ops, uint256 delay) internal pure returns (bytes memory) {
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _split(ops);
        return abi.encodeCall(ITimelockOps.scheduleBatch, (t, v, d, bytes32(0), SETUP_SALT, delay));
    }

    function _executeBatchCall(Op[] memory ops) internal pure returns (bytes memory) {
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _split(ops);
        return abi.encodeCall(ITimelockOps.executeBatch, (t, v, d, bytes32(0), SETUP_SALT));
    }

    function _scheduleCall(Op memory op, bytes32 salt, uint256 delay) internal pure returns (bytes memory) {
        return abi.encodeCall(ITimelockOps.schedule, (op.target, op.value, op.data, bytes32(0), salt, delay));
    }

    function _executeCall(Op memory op, bytes32 salt) internal pure returns (bytes memory) {
        return abi.encodeCall(ITimelockOps.execute, (op.target, op.value, op.data, bytes32(0), salt));
    }

    function _split(Op[] memory ops)
        internal
        pure
        returns (address[] memory targets, uint256[] memory values, bytes[] memory payloads)
    {
        targets = new address[](ops.length);
        values = new uint256[](ops.length);
        payloads = new bytes[](ops.length);
        for (uint256 i; i < ops.length; ++i) {
            (targets[i], values[i], payloads[i]) = (ops[i].target, ops[i].value, ops[i].data);
        }
    }

    // ───────────────────────────── after the setup ─────────────────────────────

    /// @notice After the bootstrap: the Registry sealed with the deployer as its bootstrapper, the whole launch setup
    ///         in place (`_checkSetup` with every feed required, the SignerSet as guardian), the BurnVault sealed with
    ///         its launch setup (`_checkVault`), the SignerSet as the parameters say, and the deployer holding no power:
    ///         no timelock role (`_checkRoles`), neither the Safe, the guardian, the sentinel nor a signer, a seal() from
    ///         it refused on the Registry and the vault (AlreadySealed) and a second bindRegistry refused
    ///         (AlreadyBound). Not a view: the probes are calls from the deployer, local to the simulation. A presence
    ///         check: an extra feed would pass it. Deploy.s.sol's recordBootstrap() proves equality (the bootstrap's
    ///         input is exactly the launch setup); the vault's four values are read whole.
    function _checkBootstrap(
        Core memory c,
        Params memory p,
        LaunchConfig.FeedSpec[] memory fs,
        address[] memory feeds,
        address deployer
    ) internal returns (uint256 feedsSet) {
        IRegistry r = c.registry;
        require(r.isSealed(), "bootstrap: the Registry is not sealed");
        require(r.bootstrapper() == deployer, "bootstrap: the bootstrapper is not the deployer");
        feedsSet = _checkSetup(c, p, fs, feeds, true);
        require(feedsSet == fs.length, "bootstrap: feeds");
        _checkSignerSet(c, p);
        require(
            deployer != p.safe && deployer != p.guardian && deployer != p.sentinel,
            "bootstrap: the deployer is the Safe, the guardian or the sentinel"
        );
        require(!c.signerSet.isSigner(deployer), "bootstrap: the deployer is a price signer");
        _checkRoles(c.timelock, p, deployer);
        vm.prank(deployer);
        try r.seal() {
            revert("bootstrap: the deployer could still seal");
        } catch (bytes memory err) {
            require(
                keccak256(err) == keccak256(abi.encodeWithSelector(IRegistry.AlreadySealed.selector)),
                "bootstrap: the deployer's seal() did not fail AlreadySealed"
            );
        }
        vm.prank(deployer);
        try c.signerSet.bindRegistry(address(r)) {
            revert("bootstrap: the deployer could bind the SignerSet again");
        } catch (bytes memory err) {
            require(
                keccak256(err) == keccak256(abi.encodeWithSelector(ISignerSet.AlreadyBound.selector, address(r))),
                "bootstrap: the deployer's bindRegistry did not fail AlreadyBound"
            );
        }
        _checkVault(c, p, deployer);
    }

    /// @notice The BurnVault after its half of the launch setup: sealed, with the deployer as its bootstrapper and its
    ///         seal() refused (AlreadySealed). With a house token: the token, maxSpend, and as price source and burner
    ///         the house pool's modules (`_checkBurn`); without one, nothing set.
    function _checkVault(Core memory c, Params memory p, address deployer) internal {
        IBurnVault v = c.burnVault;
        require(v.isSealed(), "bootstrap: the BurnVault is not sealed");
        require(v.bootstrapper() == deployer, "bootstrap: the BurnVault's bootstrapper is not the deployer");
        if (p.houseToken == address(0)) {
            require(
                v.token() == address(0) && v.priceSource() == address(0) && v.burner() == address(0)
                    && v.maxSpend() == 0,
                "bootstrap: the BurnVault was set up with no house token"
            );
        } else {
            require(v.token() == p.houseToken, "bootstrap: the BurnVault's token is not the house token");
            require(v.maxSpend() == p.maxSpend, "bootstrap: the BurnVault's maxSpend");
            bytes32 id = keccak256(abi.encode(_houseKey(p.houseToken)));
            _checkBurn(c, p, Burn({oracle: c.roots.oracleOf(id), price: v.priceSource(), burner: v.burner()}));
        }
        vm.prank(deployer);
        try v.seal() {
            revert("bootstrap: the deployer could still seal the BurnVault");
        } catch (bytes memory err) {
            require(
                keccak256(err) == keccak256(abi.encodeWithSelector(IBurnVault.AlreadySealed.selector)),
                "bootstrap: the deployer's BurnVault seal() did not fail AlreadySealed"
            );
        }
    }

    /// @notice The house token's burn modules: the oracle is V4StateRoots' own for the house pool, the price source
    ///         reads that oracle, the burner swaps on that pool for the house token, and its skim (the hook's buy fee)
    ///         plus its allowance stays under the vault's floor discount, so a burn's output can clear the floor.
    function _checkBurn(Core memory c, Params memory p, Burn memory b) internal view {
        bytes32 id = keccak256(abi.encode(_houseKey(p.houseToken)));
        require(b.oracle != address(0) && c.roots.isPoolOracle(b.oracle), "burn: no house pool oracle");
        require(keccak256(abi.encode(IV4PoolOracle(b.oracle).key())) == id, "burn: the oracle's pool");
        require(IV4BurnPrice(b.price).oracle() == b.oracle, "burn: the price source's oracle");
        require(IV4BurnPrice(b.price).token() == p.houseToken, "burn: the price source's token");
        V4Burner burner = V4Burner(b.burner);
        require(keccak256(abi.encode(burner.key())) == id, "burn: the burner's pool");
        require(burner.token() == p.houseToken, "burn: the burner's token");
        require(
            burner.skimBps() + burner.ALLOW_BPS() < p.floorDiscountBps,
            "burn: the pool's buy fee and the burner's allowance reach the vault's floor discount"
        );
        address[3] memory all = [b.oracle, b.price, b.burner];
        for (uint256 i; i < all.length; ++i) {
            require(!_answersOwner(all[i]), "burn: a module answers owner()");
            require(all[i].code.length > 0 && all[i].code.length <= MAX_RUNTIME, "burn: runtime size");
        }
    }

    /// @notice The state the setup leaves: version 1 live, and version 2 (the V4MarketFactory) when there is one, and no
    ///         other; the tunables, the proof fee, the SignerSet as guardian; the house token's HYPE route pinned to its
    ///         Montra pool's oracle when there is a house token; and every feed (`feeds[i]` for `fs[i]`) allowlisted,
    ///         listable, with its class and stem.
    function _checkSetup(
        Core memory c,
        Params memory p,
        LaunchConfig.FeedSpec[] memory fs,
        address[] memory feeds,
        bool feedsRequired
    ) internal view returns (uint256 feedsSet) {
        IRegistry r = c.registry;
        require(r.versionOfFactory(address(c.factory)) == 1 && r.isLiveFactory(address(c.factory)), "setup: version 1");
        address v4 = address(c.v4Factory);
        if (v4 != address(0)) require(r.versionOfFactory(v4) == 2 && r.isLiveFactory(v4), "setup: version 2");
        require(r.versionCount() == (v4 == address(0) ? 1 : 2), "setup: the versions");
        if (p.houseToken != address(0)) {
            require(
                r.pinnedPool(p.houseToken) == c.roots.poolOracle(_houseKey(p.houseToken)),
                "setup: the house token's pin is not its Montra pool's oracle"
            );
        }
        require(r.minMint() == p.minMint, "setup: minMint");
        IRegistry.RedeemParams memory rp = r.redeemParams();
        require(
            rp.minRedeem == p.minRedeem && rp.execBountyCap == p.execBountyCap && rp.pushStipend == p.pushStipend,
            "setup: redeem params"
        );
        require(r.proofFee() == p.proofFee, "setup: proofFee");
        require(r.guardian() == address(c.signerSet), "setup: the guardian is not the SignerSet");
        require(fs.length == feeds.length, "setup: one address per launch feed");
        for (uint256 i; i < fs.length; ++i) {
            IRegistry.Feed memory got = r.feed(ListingLib.feedId(feeds[i]));
            if (got.proxy == address(0)) {
                require(!feedsRequired, "setup: feed missing");
                continue;
            }
            require(got.proxy == feeds[i] && got.feedClass == fs[i].cls, "setup: feed entry");
            require(got.listable && got.symbol == fs[i].symbol, "setup: feed flags");
            ++feedsSet;
        }
    }
}

/// @notice Runs the per-feed check for Deploy.s.sol's second pass: a separate contract, created in the script's local
///         simulation (never broadcast), because forge refuses a script contract that calls its own address.
contract LaunchFeedCheck is DeployCore {
    /// @dev Never called: this contract only answers checkLaunchFeed. (A revert here would make _deployCore's tail
    ///      unreachable code, which solc warns about.)
    function _deploy(string memory, bytes memory) internal pure override returns (address) {
        return address(0);
    }
}
