// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IBurnVault, IV4Burner} from "../../src/interfaces/IBurnVault.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed, ISignerSet} from "../../src/interfaces/IRelay.sol";
import {IPoolManagerMin, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {IV4MarketFactory} from "../../src/interfaces/IV4MarketFactory.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {Montra} from "../../src/core/lib/Montra.sol";
import {SignerSet} from "../../src/relay/SignerSet.sol";
import {V4BurnPrice} from "../../src/v4/V4BurnPrice.sol";
import {V4Burner} from "../../src/v4/V4Burner.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {MockBurner, MockBurnToken, MockPriceSource} from "../mocks/BurnVaultMocks.sol";
import {MontraHookMock} from "../mocks/MontraMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {V4Kit} from "../utils/V4Kit.sol";

/// DeployCore on Elysium's shape, offline on CoreFixture's mock externals: the SignerSet deploys before the Registry,
/// which takes it as feed owner and is bound to it by the deployer; the HYPE/USD display feed is the SignerSet's and is
/// never registered; V4StateRoots and the V4MarketFactory on it deploy on the PoolManager; the launch setup adds
/// versions 1 and 2 with the SignerSet as guardian, starts the burn on the house token's Montra pool (a mock of Montra's
/// hook at its address, the PoolManager's slot0 mocked) through the vault's one bootstrap, and pins that pool, so the
/// house token's own market lists before it graduates (owner, 2026-11-30); and `_checkCore` refuses a SignerSet, a feed
/// owner, a HYPE/USD feed or a v4 record that differs from the deploy's.
contract DeployCoreTest is CoreFixture {
    function setUp() public {
        vm.warp(T0);
        prm = _fixtureParams();
        // V4StateRoots on Montra's PoolManager, as on Elysium (the burn's price source)
        prm.poolManager = LaunchConfig.POOL_MANAGER;
        core = _deployCore(prm, address(this));
    }

    function test_theCoreDeploysWithTheSignerSetAndPassesStep3() public view {
        assertEq(core.registry.feedOwner(), address(core.signerSet), "the Registry's feed owner");
        assertEq(core.signerSet.registry(), address(core.registry), "bound by the deployer");
        assertEq(core.signerSet.timelock(), address(core.timelock));
        assertEq(core.signerSet.guardian(), GUARDIAN);
        assertEq(core.signerSet.sentinel(), SENTINEL);
        assertEq(core.signerSet.threshold(), 1);
        assertTrue(core.signerSet.isSigner(signer));
        assertEq(core.roots.poolManager(), LaunchConfig.POOL_MANAGER);
        IV4MarketFactory v4 = core.v4Factory;
        assertEq(v4.version(), 2, "V4MarketFactory, version 2");
        assertEq(v4.roots(), address(core.roots), "on the roots the burn reads");
        assertEq(v4.registry(), address(core.registry));
        assertEq(v4.marketImpl(), address(core.marketImpl), "the one Market implementation");
        assertEq(v4.stockFactory(), prm.stockFactory);
        for (uint256 i; i < CORE_CONTRACTS; ++i) {
            assertGt(_initSizes[i], 0, "every initcode measured");
        }
        _checkCore(core, prm, address(this));
    }

    /// The deploy's house key is Montra's launch key, the one V4MarketFactory takes for a coin and allows as a pin.
    function test_theHouseKeyIsMontrasLaunchKey() public pure {
        address token = address(0x5A61);
        assertEq(keccak256(abi.encode(_houseKey(token))), keccak256(abi.encode(Montra.launchKey(token))));
        assertEq(LaunchConfig.MONTRA_HOOK, Montra.HOOK);
        assertEq(LaunchConfig.MONTRA_FEE, Montra.FEE);
        assertEq(LaunchConfig.MONTRA_TICK_SPACING, Montra.TICK_SPACING);
    }

    /// The launch bootstrap: versions 1 and 2, the SignerSet as guardian, the proof fee (2.4e14), no quotes, no
    /// blocked coins, and with no house token no pin.
    function test_theLaunchSetupAddsBothVersionsWithTheSignerSetAsGuardian() public {
        LaunchConfig.FeedSpec[] memory none = new LaunchConfig.FeedSpec[](0);
        IRegistry.Setup memory s = _launchSetup(core, prm, none, new address[](0));
        assertEq(s.factories.length, 2);
        assertEq(s.factories[0], address(core.factory));
        assertEq(s.factories[1], address(core.v4Factory));
        assertEq(s.guardian, address(core.signerSet));
        assertEq(s.proofFee, LaunchConfig.PROOF_FEE);
        assertEq(s.proofFee, 2.4e14);
        assertEq(s.quotes.length + s.blockedCoins.length, 0);
        assertEq(s.pins.length, 0, "no house token, no pin");
        // no house token on these mocks: the vault's half of the setup is its seal
        _setupVault(core, prm, _deployBurn(core, prm));
        core.registry.bootstrap(s);
        _checkBootstrap(core, prm, none, new address[](0), address(this));
        assertEq(core.registry.versionCount(), 2);
        assertEq(core.registry.versionOfFactory(address(core.v4Factory)), 2);
        assertEq(core.registry.proofFee(), 2.4e14);
        assertTrue(core.burnVault.isSealed());
        assertEq(core.burnVault.token(), address(0));
    }

    /// Testnet staging's shape (no PoolManager): neither V4StateRoots nor V4MarketFactory, version 1 alone.
    function test_noPoolManagerNoVersionTwo() public {
        Params memory p = _fixtureParams();
        // another delay, so this second core's timelock (and so every contract after it) has its own CREATE2 address
        p.minDelay = prm.minDelay + 1;
        Core memory c = _deployCore(p, address(this));
        assertEq(address(c.roots), address(0));
        assertEq(address(c.v4Factory), address(0));
        IRegistry.Setup memory s = _launchSetup(c, p, new LaunchConfig.FeedSpec[](0), new address[](0));
        assertEq(s.factories.length, 1);
        assertEq(s.pins.length, 0);
    }

    /// The timelock shape of the same setup (a deployment sealed before its setup): the SignerSet as guardian and the proof fee in
    /// the batch, then each blocked coin.
    function test_theSetupBatch() public {
        address[] memory blocked = new address[](1);
        blocked[0] = address(_coin("STOCK"));
        Op[] memory ops = _setupOps(core, prm, blocked);
        assertEq(ops.length, 7);
        assertEq(ops[0].data, abi.encodeCall(IRegistry.addVersion, (address(core.factory))));
        assertEq(ops[1].data, abi.encodeCall(IRegistry.addVersion, (address(core.v4Factory))));
        assertEq(ops[4].data, abi.encodeCall(IRegistry.setGuardian, (address(core.signerSet))));
        assertEq(ops[5].data, abi.encodeCall(IRegistry.setProofFee, (LaunchConfig.PROOF_FEE)));
        assertEq(ops[6].data, abi.encodeCall(IRegistry.blockCoin, (blocked[0])));
        core.registry.seal();
        _govern(ops);
        _checkSetup(core, prm, new LaunchConfig.FeedSpec[](0), new address[](0), false);
        assertTrue(core.registry.coinBlocked(blocked[0]));
    }

    /// The timelock shape of a setup with a house token carries the same pin as the bootstrap: the batch ends with
    /// pinPool(the house token, its Montra pool's oracle), and governing it leaves that pin.
    function test_theSetupBatchPinsTheHousePool() public {
        (MockBurnToken token,) = _house(30_000);
        prm.houseToken = address(token);
        address oracle = core.roots.poolOracle(_houseKey(address(token)));
        Op[] memory ops = _setupOps(core, prm, new address[](0));
        assertEq(ops.length, 7);
        assertEq(ops[6].data, abi.encodeCall(IRegistry.pinPool, (address(token), oracle)));
        core.registry.seal();
        _govern(ops);
        assertEq(core.registry.pinnedPool(address(token)), oracle);
        assertEq(core.registry.versionCount(), 2);
    }

    /// Each SignerSet property the parameters fix, the Registry's feed owner and the v4 record, refused when they
    /// differ.
    function test_checkCoreRefusesAMiswiredCore() public {
        Params memory p = prm;
        p.guardian = address(1);
        vm.expectRevert(bytes("signerSet: guardian"));
        this.checkCoreExternal(core, p);
        p = prm;
        p.sentinel = address(1);
        vm.expectRevert(bytes("signerSet: sentinel"));
        this.checkCoreExternal(core, p);
        p = prm;
        p.signerThreshold = 2;
        vm.expectRevert(bytes("signerSet: threshold"));
        this.checkCoreExternal(core, p);
        p = prm;
        p.signers = new address[](2);
        (p.signers[0], p.signers[1]) = (signer, signer);
        vm.expectRevert(bytes("signerSet: signer count"));
        this.checkCoreExternal(core, p);
        p = prm;
        p.signers[0] = address(1);
        vm.expectRevert(bytes("signerSet: a signer is not active"));
        this.checkCoreExternal(core, p);

        Core memory c = core;
        c.v4Factory = IV4MarketFactory(address(0));
        vm.expectRevert(bytes("v4: no V4MarketFactory on the PoolManager"));
        this.checkCoreExternal(c, prm);
        c = core;
        c.roots = IV4StateRoots(address(new V4StateRoots(LaunchConfig.POOL_MANAGER)));
        vm.expectRevert(bytes("v4Factory: marketImpl/roots"));
        this.checkCoreExternal(c, prm);
        p = prm;
        p.stockFactory = address(1);
        vm.expectRevert(bytes("factory: stockFactory"));
        this.checkCoreExternal(core, p);
        p = prm;
        p.poolManager = address(0);
        vm.expectRevert(bytes("v4: V4StateRoots without a PoolManager"));
        this.checkCoreExternal(core, p);

        vm.prank(address(core.timelock));
        core.registry.setFeedOwner(address(1));
        vm.expectRevert(bytes("registry: feedOwner"));
        this.checkCoreExternal(core, prm);
    }

    /// HYPE/USD for display (shared decision 1): the SignerSet's RelayedFeed for LaunchConfig.hypeUsd() (the source
    /// keccak256("hyperliquid:HYPE/USD"), 8 decimals, "HYPE / USD"), deployed with the core and in no Registry entry,
    /// before or after the bootstrap. The relay posts its rounds as any feed's; a rerun deploys nothing; and
    /// `_checkCore` refuses a core whose HYPE/USD feed is another one, or has been registered.
    function test_theHypeUsdFeedIsTheSignerSetsAndNeverRegistered() public {
        LaunchConfig.FeedSpec memory h = LaunchConfig.hypeUsd();
        assertEq(h.source, keccak256("hyperliquid:HYPE/USD"));
        assertEq(h.decimals, 8);
        assertEq(h.description, "HYPE / USD");
        IRelayedFeed feed = IRelayedFeed(core.hypeUsd);
        assertEq(core.hypeUsd, core.signerSet.predictFeed(h.source, h.decimals, h.description));
        assertEq(feed.owner(), address(core.signerSet));
        assertEq(feed.source(), h.source);
        assertEq(feed.decimals(), 8);
        assertEq(feed.description(), "HYPE / USD");
        (,,, uint256 updatedAt,) = feed.latestRoundData();
        assertEq(updatedAt, 0, "no round until the relay posts one");
        assertEq(_deployHypeUsd(core), core.hypeUsd, "a rerun finds it and deploys nothing");
        // a round as the relay posts it: Hyperliquid's mid at 8 decimals ($63.99)
        _post(feed, 6_399_000_000, uint32(block.timestamp), 0);
        (, int256 answer,,,) = feed.latestRoundData();
        assertEq(answer, 6_399_000_000);
        // the launch bootstrap names no HYPE/USD entry
        LaunchConfig.FeedSpec[] memory none = new LaunchConfig.FeedSpec[](0);
        core.registry.bootstrap(_launchSetup(core, prm, none, new address[](0)));
        assertEq(core.registry.feed(ListingLib.feedId(core.hypeUsd)).proxy, address(0));
        _checkCore(core, prm, address(this));

        Core memory c = core;
        c.hypeUsd = address(1);
        vm.expectRevert(bytes("hypeUsd: not the SignerSet's HYPE/USD feed"));
        this.checkCoreExternal(c, prm);
        // registered through the timelock (nothing does this): the deploy's check refuses the core
        _govern1(
            abi.encodeCall(
                IRegistry.setFeed,
                (
                    ListingLib.feedId(core.hypeUsd),
                    IRegistry.Feed({
                        proxy: core.hypeUsd, feedClass: IMarket.FeedClass.Crypto, listable: true, symbol: "HYPE"
                    })
                )
            )
        );
        vm.expectRevert(bytes("hypeUsd: registered in the Registry (it is for display only)"));
        this.checkCoreExternal(core, prm);
    }

    /// A SignerSet the deployer never bound fails `_checkCore`; the deploy's own is bound once, and a rerun of the
    /// binding sends nothing.
    function test_theBindingIsTheDeployersOnce() public {
        address[] memory signers = new address[](1);
        signers[0] = signer;
        Core memory c = core;
        c.signerSet =
            ISignerSet(address(new SignerSet(address(core.timelock), address(this), GUARDIAN, SENTINEL, signers, 1)));
        vm.expectRevert(bytes("signerSet: not bound to the Registry"));
        this.checkCoreWith(c, prm, address(core.signerSet));
        _bindRegistry(core);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.AlreadyBound.selector, address(core.registry)));
        core.signerSet.bindRegistry(address(core.registry));
        // the fresh set cannot be bound to a Registry whose feed owner is another set
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.NotItsFeedOwner.selector, address(core.registry)));
        c.signerSet.bindRegistry(address(core.registry));
    }

    // ───────────────────────────── the burn at launch ─────────────────────────────

    /// $SAGITTA's stand-in on a Montra pool: Montra's hook (a mock at its address) knows the pool at `ratePips`, and the
    /// PoolManager's slot0 for it holds a price (initialized).
    function _house(uint256 ratePips) internal returns (MockBurnToken token, bytes32 id) {
        token = new MockBurnToken();
        vm.etch(LaunchConfig.MONTRA_HOOK, type(MontraHookMock).runtimeCode);
        id = MontraHookMock(LaunchConfig.MONTRA_HOOK).setPool(_houseKey(address(token)), ratePips, 0);
        vm.etch(LaunchConfig.POOL_MANAGER, hex"00");
        _slot0(id, uint256(1000) << 96);
    }

    function _slot0(bytes32 id, uint256 word) internal {
        vm.mockCall(
            LaunchConfig.POOL_MANAGER,
            abi.encodeCall(IPoolManagerMin.extsload, (keccak256(abi.encode(id, uint256(6))))),
            abi.encode(bytes32(word))
        );
    }

    /// The launch setup with a house token: its pool's oracle, V4BurnPrice and V4Burner (the hook's 3% buy fee read
    /// as a 300 bp skim), then the vault's bootstrap of the token, the price source, the burner and maxSpend, which
    /// seals it, then the Registry's bootstrap; _checkBootstrap reads it all, and the deployer keeps no power.
    function test_theLaunchSetupStartsTheBurnOnTheHousePool() public {
        (MockBurnToken token, bytes32 id) = _house(30_000);
        prm.houseToken = address(token);
        assertEq(prm.maxSpend, LaunchConfig.MAX_SPEND, "0.05 HYPE");
        _checkHouse(prm);
        Burn memory b = _deployBurn(core, prm);
        assertEq(b.oracle, core.roots.oracleOf(id), "V4StateRoots' clone for the house pool");
        V4Burner burner = V4Burner(b.burner);
        assertEq(burner.skimBps(), 300, "Montra's buy fee: 30,000 pips");
        assertEq(burner.token(), address(token));
        vm.expectEmit(address(core.burnVault));
        emit IBurnVault.Sealed(true);
        _setupVault(core, prm, b);
        core.registry.bootstrap(_launchSetup(core, prm, new LaunchConfig.FeedSpec[](0), new address[](0)));
        _checkBootstrap(core, prm, new LaunchConfig.FeedSpec[](0), new address[](0), address(this));
        IBurnVault v = core.burnVault;
        assertTrue(v.isSealed());
        assertEq(v.token(), address(token));
        assertEq(v.priceSource(), b.price);
        assertEq(v.burner(), b.burner);
        assertEq(v.maxSpend(), LaunchConfig.MAX_SPEND);
        // a rerun sends nothing to a sealed vault
        _setupVault(core, prm, b);
        // the deployer's power over the vault is gone
        vm.expectRevert(IBurnVault.AlreadySealed.selector);
        v.bootstrap(address(token), b.price, address(0), 0);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OnlyTimelock.selector, address(this)));
        v.setBurner(address(0));
    }

    /// $SAGITTA's own market on launch day (owner, 2026-11-30). The house token launched that morning sits at stage 0
    /// (Below) and inside its early-buy window. The deploy waits for the window to end (the burner reads the buy fee
    /// only after it), then the Registry's bootstrap pins the house pool's oracle, the one the burn reads; V4MarketFactory
    /// takes that pin past its stage gate, and anyone lists the market. A coin launched the same day with no pin stays
    /// refused at the stage gate.
    function test_theBootstrapPinsTheHousePoolSoItsMarketListsOnLaunchDay() public {
        (MockBurnToken token, bytes32 id) = _house(30_000);
        uint256 until = block.timestamp + 600;
        MontraHookMock hook = MontraHookMock(LaunchConfig.MONTRA_HOOK);
        hook.setEarlyBuyFeeUntil(id, until);
        prm.houseToken = address(token);
        _checkHouse(prm);
        LaunchConfig.FeedSpec[] memory none = new LaunchConfig.FeedSpec[](0);
        IRegistry.Setup memory s = _launchSetup(core, prm, none, new address[](0));
        assertEq(s.pins.length, 1);
        assertEq(s.pins[0].coin, address(token));
        assertEq(s.pins[0].pool, core.roots.poolOracle(_houseKey(address(token))), "the house pool's oracle");
        // pass 2 waits for the window, then builds the burn and bootstraps
        vm.warp(until);
        Burn memory b = _deployBurn(core, prm);
        assertEq(b.oracle, s.pins[0].pool, "the pin is the burn's own oracle");
        _setupVault(core, prm, b);
        vm.expectEmit(address(core.registry));
        emit IRegistry.PoolPinned(address(token), b.oracle);
        core.registry.bootstrap(_launchSetup(core, prm, none, new address[](0)));
        _checkBootstrap(core, prm, none, new address[](0), address(this));
        assertEq(core.registry.pinnedPool(address(token)), b.oracle);
        (PoolKey memory k, bool designated) = core.v4Factory.canonicalV4(address(token));
        assertEq(keccak256(abi.encode(k)), id, "the house pool");
        assertTrue(designated, "through the pin, at stage 0");
        // anyone lists it, once a reading of the pool is posted (here written as post() would write it)
        V4Kit.inject(b.oracle, uint32(block.timestamp - 1), -1000, uint160(2 ** 96), keeper);
        IV4StateRoots.RootProof memory noProof;
        uint256 seed = core.v4Factory.seedWei();
        vm.deal(LISTER, seed);
        vm.prank(LISTER);
        (address m,,) = core.v4Factory.createV4Market{value: seed}(
            address(token), bytes32(uint256(11)), bytes32(uint256(12)), noProof, new bytes[](0)
        );
        IMarket.Config memory cfg = IMarketApi(m).config();
        assertEq(cfg.source, b.oracle, "on the pool the burn reads");
        assertEq(uint8(cfg.kind), uint8(IMarket.MarketKind.V4));
        assertEq(cfg.proofFee, LaunchConfig.PROOF_FEE);
        (bool open,) = core.registry.mintGate(m);
        assertTrue(open);
        // the same day's other launch, unpinned, waits for its graduation
        MockBurnToken other = new MockBurnToken();
        hook.setPool(_houseKey(address(other)), 30_000, 0);
        vm.expectRevert(abi.encodeWithSelector(IV4MarketFactory.NotGraduated.selector, address(other), 0));
        core.v4Factory.canonicalV4(address(other));
    }

    /// The pin does not open the early-buy window: had the bootstrap landed inside it (the deploy waits, but the rule
    /// does not rely on that), the pinned house pool is refused until the window ends.
    function test_thePinnedHousePoolWaitsForItsEarlyBuyWindow() public {
        (MockBurnToken token, bytes32 id) = _house(30_000);
        prm.houseToken = address(token);
        Burn memory b = _deployBurn(core, prm);
        _setupVault(core, prm, b);
        core.registry.bootstrap(_launchSetup(core, prm, new LaunchConfig.FeedSpec[](0), new address[](0)));
        uint256 until = block.timestamp + 60;
        MontraHookMock(LaunchConfig.MONTRA_HOOK).setEarlyBuyFeeUntil(id, until);
        vm.expectRevert(abi.encodeWithSelector(IV4MarketFactory.EarlyBuyWindow.selector, until));
        core.v4Factory.canonicalV4(address(token));
        vm.warp(until);
        (, bool designated) = core.v4Factory.canonicalV4(address(token));
        assertTrue(designated);
    }

    /// From pass 2's bootstrap on the vault has a live burner, and every burn credits its grid readings' posters, owed
    /// until claimed or expired: `_checkCore`, which run() asserts on every pass and verify() again, holds on a vault
    /// that has burned and owes those fees, and still requires nothing owed before the first burn.
    function test_checkCoreHoldsAfterABurnThatOwesGridFees() public {
        MockBurnToken token = new MockBurnToken();
        MockPriceSource price = new MockPriceSource(address(token), 1e21);
        MockBurner burner = new MockBurner(core.burnVault, token, 1e21);
        IBurnVault v = core.burnVault;
        v.bootstrap(address(token), address(price), address(burner), LaunchConfig.MAX_SPEND);
        core.registry.bootstrap(_launchSetup(core, prm, new LaunchConfig.FeedSpec[](0), new address[](0)));
        _checkCore(core, prm, address(this));
        // a burn in the next window, paying the four grid readings' poster
        uint256 k = block.timestamp / 600 + 1;
        vm.warp(k * 600 + 1);
        price.setGridWindow(k, address(0xB0B));
        v.deposit{value: 1 ether}();
        v.buyAndBurn();
        assertEq(v.totalOwed(), 4 * LaunchConfig.GRID_FEE, "four grid fees owed to their poster");
        assertGt(v.lastBurnAt(), 0);
        _checkCore(core, prm, address(this));
    }

    /// The house pool must be one Montra launched and prices in native HYPE, initialized on the PoolManager: each
    /// failure is named before anything is deployed for it.
    function test_checkHouseRefusesAPoolMontraDoesNotPrice() public {
        (MockBurnToken token, bytes32 id) = _house(30_000);
        Params memory p = prm;
        vm.expectRevert(bytes("house: no house token"));
        this.checkHouseExternal(p);
        p.houseToken = address(token);
        this.checkHouseExternal(p);
        MontraHookMock hook = MontraHookMock(LaunchConfig.MONTRA_HOOK);
        hook.setQuoteIsCurrency0(id, false);
        vm.expectRevert(bytes("house: the pool is not quoted in native HYPE"));
        this.checkHouseExternal(p);
        hook.setQuoteIsCurrency0(id, true);
        _slot0(id, 0);
        vm.expectRevert(bytes("house: the pool is not initialized on the PoolManager"));
        this.checkHouseExternal(p);
        // a token Montra never launched: the hook knows no pool for it
        p.houseToken = address(new MockBurnToken());
        vm.expectRevert(bytes("house: Montra's hook does not know this pool (the house token is not a Montra launch)"));
        this.checkHouseExternal(p);
        p.poolManager = address(0);
        vm.expectRevert(bytes("house: no PoolManager to burn on"));
        this.checkHouseExternal(p);
        vm.etch(LaunchConfig.MONTRA_HOOK, "");
        p.poolManager = LaunchConfig.POOL_MANAGER;
        vm.expectRevert(bytes("house: Montra's hook has no code on this chain"));
        this.checkHouseExternal(p);
    }

    /// While the house pool's early-buy surcharge runs, the burner cannot be built (its constructor reverts
    /// EarlyBuyWindow, which a CREATE2 deployer does not pass on), so the deploy reads the window's end from the hook
    /// and waits for it.
    function test_theBurnerWaitsForTheEarlyBuyWindow() public {
        (MockBurnToken token, bytes32 id) = _house(30_000);
        prm.houseToken = address(token);
        uint256 until = block.timestamp + 1_800;
        MontraHookMock(LaunchConfig.MONTRA_HOOK).setEarlyBuyFeeUntil(id, until);
        assertEq(_earlyBuyFeeUntil(prm), until);
        address price = address(new V4BurnPrice(core.roots.deployPoolOracle(_houseKey(address(token)))));
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.EarlyBuyWindow.selector, until));
        new V4Burner(address(core.burnVault), LaunchConfig.POOL_MANAGER, price);
        vm.expectRevert(bytes("CoreFixture: deploy V4Burner"));
        this.deployBurnExternal(prm);
        vm.warp(until);
        Burn memory b = _deployBurn(core, prm);
        assertEq(V4Burner(b.burner).skimBps(), 300);
    }

    /// _checkVault refuses a vault the launch setup did not leave as it should: unsealed, sealed with no setup though
    /// there is a house token, or set up beyond it (another maxSpend); and _checkBurn a buy fee that leaves no room
    /// under the vault's floor discount (a 12.5% fee plus the 3% allowance reach 15%).
    function test_checkVaultRefusesASetupThatIsNotTheLaunchs() public {
        (MockBurnToken token,) = _house(30_000);
        Params memory p = prm;
        p.houseToken = address(token);
        vm.expectRevert(bytes("bootstrap: the BurnVault is not sealed"));
        this.checkVaultExternal(core, p);
        Burn memory b = _deployBurn(core, p);
        // each a fresh copy of the fixture's parameters (a memory struct assigned from memory would alias)
        Params memory more = prm;
        more.houseToken = address(token);
        more.maxSpend = LaunchConfig.MAX_SPEND + 1;
        _setupVault(core, more, b);
        vm.expectRevert(bytes("bootstrap: the BurnVault's maxSpend"));
        this.checkVaultExternal(core, p);
        this.checkVaultExternal(core, more);
        vm.expectRevert(bytes("bootstrap: the BurnVault was set up with no house token"));
        this.checkVaultExternal(core, prm);

        // a 12.5% fee: the burner builds, but its skim and allowance reach the vault's 15% discount
        (MockBurnToken dear,) = _house(125_000);
        Params memory q = prm;
        q.houseToken = address(dear);
        Burn memory d = _deployBurn(core, q);
        assertEq(V4Burner(d.burner).skimBps(), 1_250);
        vm.expectRevert(bytes("burn: the pool's buy fee and the burner's allowance reach the vault's floor discount"));
        this.checkBurnExternal(core, q, d);
    }

    function checkHouseExternal(Params memory p) external view {
        _checkHouse(p);
    }

    function deployBurnExternal(Params memory p) external returns (Burn memory) {
        return _deployBurn(core, p);
    }

    function checkVaultExternal(Core memory c, Params memory p) external {
        _checkVault(c, p, address(this));
    }

    function checkBurnExternal(Core memory c, Params memory p, Burn memory b) external view {
        _checkBurn(c, p, b);
    }

    function checkCoreExternal(Core memory c, Params memory p) external view {
        _checkCore(c, p, address(this));
    }

    function checkCoreWith(Core memory c, Params memory p, address feedOwner) external view {
        _checkCore(c, p, address(this), feedOwner);
    }
}
