// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {FactoryBase} from "../../src/core/FactoryBase.sol";
import {V4MarketFactory} from "../../src/core/V4MarketFactory.sol";
import {Montra} from "../../src/core/lib/Montra.sol";
import {PonsV2} from "../../src/core/lib/PonsV2.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IV4MarketFactory} from "../../src/interfaces/IV4MarketFactory.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {ProbeTokenMock} from "../mocks/ListingMocks.sol";
import {MontraHookMock, MontraMocks, MontraRawHookMock, MontraRegistryMock} from "../mocks/MontraMocks.sol";
import {PonsMocks} from "../mocks/PonsMocks.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {L2Chain} from "../utils/L2Chain.sol";
import {ListingFixture} from "../utils/ListingFixture.sol";
import {V4Kit} from "../utils/V4Kit.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// W5 (C3; core.md §6.1a, I45) on Elysium (the memecoins plan, M1): V4MarketFactory (version 2) with Montra's rule, on
/// the real Registry and Market implementation, Montra's hook mocked at its address and no StockFactory, as on Elysium.
/// A graduated Montra coin quoted in native HYPE lists on its own launch pool, seeded by a proof posted in the same
/// transaction; a coin below stage 2, inside its early-buy window, quoted in anything but native HYPE, unknown to the
/// hook or read out of shape is refused with its reason; pins (past the hook's other checks and the stage gate, never
/// inside the window) and the coin's binding decide first; the proof fee is the Registry's at listing, in [2.4e14, 1e16]; the constructor holds
/// Montra's registry to the roots' PoolManager and the hook; and version 1 still refuses Pons V2 coins unless pinned.
contract V4MarketFactoryTest is ListingFixture {
    address internal constant PM = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1;
    uint256 internal constant L2 = 50_000_000;

    V4StateRoots internal roots;
    V4MarketFactory internal v4;
    MontraHookMock internal hook;
    uint256 internal blockNo = L2 - 1_000;

    function setUp() public override {
        super.setUp();
        roots = new V4StateRoots(PM);
        // Elysium's: no StockFactory, so no coin is a stock token and none is probed for uid()
        v4 = new V4MarketFactory(2, address(registry), address(impl), address(roots), address(weth), address(0), SEED);
        vm.prank(TIMELOCK);
        registry.addVersion(address(v4));
        hook = MontraMocks.installHook();
        L2Chain.install(L2);
    }

    /// A Montra coin at `stage`, its early-buy window ending at `until` (0: none).
    function _montraCoin(uint256 stage, uint256 until) internal returns (ProbeTokenMock c, PoolKey memory k) {
        c = _coin("MEME");
        (k,) = MontraMocks.launch(address(c), stage, until);
    }

    /// A seed proof for `k` at tick 1000, of the second before now.
    function _seedProof(PoolKey memory k) internal returns (V4Kit.Second memory) {
        blockNo += 2;
        return
            V4Kit.second(PM, V4Kit.idOf(k), V4Kit.slot0Word(2 ** 96, 1000, 0, 0), uint32(block.timestamp - 1), blockNo);
    }

    function _list(address coin, PoolKey memory k) internal returns (address market) {
        V4Kit.Second memory s = _seedProof(k);
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        (market,,) = v4.createV4Market{value: SEED}(coin, a, b, s.root, s.slot0Proof);
    }

    function _expectListRevert(address coin, PoolKey memory k, bytes memory err) internal {
        V4Kit.Second memory s = _seedProof(k);
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(err);
        v4.createV4Market{value: SEED}(coin, a, b, s.root, s.slot0Proof);
    }

    function _readingPoster(address oracle, uint32 t) internal view returns (address poster) {
        (,,, poster) = IV4PoolOracle(oracle).readingAt(t);
    }

    // ───────────────────────────── Montra's rule ─────────────────────────────

    /// A graduated Montra coin (stage 2, 3 or 4) lists on its launch pool: the V4 market's source is that pool's
    /// oracle, its quote native HYPE, its proof fee the Registry's default, and the coin's HYPE route binds to it.
    function test_listsAGraduatedMontraCoin() public {
        for (uint256 stage = 2; stage <= 4; ++stage) {
            (ProbeTokenMock c, PoolKey memory k) = _montraCoin(stage, 0);
            assertEq(V4Kit.idOf(k), V4Kit.idOf(Montra.launchKey(address(c))));
            assertEq(k.currency0, address(0), "native HYPE");
            assertEq(k.fee, 0x800000, "the dynamic-fee flag");
            assertEq(k.tickSpacing, 200);
            assertEq(k.hooks, Montra.HOOK);
            (PoolKey memory got, bool designated) = v4.canonicalV4(address(c));
            assertEq(V4Kit.idOf(got), V4Kit.idOf(k));
            assertFalse(designated, "the launch itself, not a pin or a binding");
            address oracle = roots.poolOracle(k);
            vm.recordLogs();
            address market = _list(address(c), k);
            IMarket.Config memory cfg = IMarketApi(market).config();
            assertEq(uint8(cfg.kind), uint8(IMarket.MarketKind.V4));
            assertEq(cfg.source, oracle);
            assertEq(cfg.coin, address(c));
            assertEq(cfg.quote, address(0), "priced in native HYPE");
            assertFalse(cfg.upOnRise, "HYPE is currency0");
            assertEq(cfg.proofFee, 2.4e14, "the Registry's default");
            assertEq(cfg.version, 2);
            assertEq(registry.coinPool(address(c)), oracle, "the coin binds to its pool oracle");
            assertEq(_readingPoster(oracle, uint32(block.timestamp - 1)), LISTER, "the lister posted the seed reading");
            assertEq(IMarketApi(market).state().lastTickWad, 1000e18);
            (bool open,) = registry.mintGate(market);
            assertTrue(open);
            Vm.Log[] memory logs = vm.getRecordedLogs();
            bool created;
            for (uint256 j; j < logs.length; ++j) {
                if (logs[j].topics[0] == IFactoryBase.MarketCreated.selector) {
                    IFactoryBase.Created memory cr = abi.decode(logs[j].data, (IFactoryBase.Created));
                    assertEq(cr.symbol, "MEME");
                    assertEq(cr.fee, 0x800000);
                    assertFalse(cr.designated);
                    created = true;
                }
            }
            assertTrue(created);
            vm.warp(block.timestamp + 10);
        }
    }

    /// A coin below stage 2 (Below or Crossed) has not graduated: NotGraduated with its stage.
    function test_belowStageTwoRefused() public {
        for (uint256 stage; stage < 2; ++stage) {
            (ProbeTokenMock c, PoolKey memory k) = _montraCoin(stage, 0);
            _expectListRevert(
                address(c), k, abi.encodeWithSelector(IV4MarketFactory.NotGraduated.selector, address(c), stage)
            );
        }
    }

    /// Inside the early-buy window (a buy pays the anti-snipe surcharge) a graduated coin waits: EarlyBuyWindow(until),
    /// then it lists from `until` on.
    function test_theEarlyBuyWindowRefusesUntilItEnds() public {
        uint256 until = block.timestamp + 300;
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, until);
        _expectListRevert(address(c), k, abi.encodeWithSelector(IV4MarketFactory.EarlyBuyWindow.selector, until));
        vm.expectRevert(abi.encodeWithSelector(IV4MarketFactory.EarlyBuyWindow.selector, until));
        v4.canonicalV4(address(c));
        vm.warp(until);
        assertEq(IMarketApi(_list(address(c), k)).config().coin, address(c));
    }

    /// Native HYPE only: a pool the hook prices in an ERC-20 (quoteOf), or whose poolConfig does not have it with the
    /// quote as currency0, is refused; so is a coin whose Montra launch is quoted in an ERC-20 (its HYPE key is unknown).
    function test_aNonNativeQuoteIsRefused() public {
        ProbeTokenMock kntq = _coin("KNTQ");
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, 0);
        bytes32 id = V4Kit.idOf(k);
        hook.setQuote(id, address(kntq));
        _expectListRevert(address(c), k, abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, address(kntq)));
        hook.setQuote(id, address(0));
        hook.setQuoteIsCurrency0(id, false);
        _expectListRevert(address(c), k, abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, address(c)));
        hook.setQuoteIsCurrency0(id, true);
        hook.setExists(id, false);
        _expectListRevert(address(c), k, abi.encodeWithSelector(IV4MarketFactory.HookNotRegistered.selector, id));
        hook.setExists(id, true);
        _list(address(c), k);
        // a launch quoted in KNTQ: the hook knows (KNTQ, coin), not (HYPE, coin)
        ProbeTokenMock e = _coin("ERC20Q");
        (address c0, address c1) =
            address(e) < address(kntq) ? (address(e), address(kntq)) : (address(kntq), address(e));
        bytes32 erc = hook.setPool(PoolKey(c0, c1, 0x800000, 200, Montra.HOOK), 30_000, 0);
        hook.setStage(erc, 2);
        PoolKey memory hypeKey = Montra.launchKey(address(e));
        _expectListRevert(
            address(e),
            hypeKey,
            abi.encodeWithSelector(IV4MarketFactory.HookNotRegistered.selector, V4Kit.idOf(hypeKey))
        );
    }

    /// A coin Montra's hook does not know (no launch, or a launch on another hook or with another key) has no Montra
    /// pool: HookNotRegistered, since the hook answers zeros for an unknown pool id.
    function test_aPoolTheHookDoesNotKnowIsRefused() public {
        ProbeTokenMock c = _coin("NOLAUNCH");
        PoolKey memory k = Montra.launchKey(address(c));
        _expectListRevert(
            address(c), k, abi.encodeWithSelector(IV4MarketFactory.HookNotRegistered.selector, V4Kit.idOf(k))
        );
        // the hook knows a pool of the coin under a key other than its launch key (a foreign hook's, spacing 60)
        bytes32 other = hook.setPool(PoolKey(address(0), address(c), 0x800000, 60, address(0xB00C)), 30_000, 0);
        hook.setStage(other, 2);
        _expectListRevert(
            address(c), k, abi.encodeWithSelector(IV4MarketFactory.HookNotRegistered.selector, V4Kit.idOf(k))
        );
    }

    /// I45 on Montra: every hook read is exactly its static reply with clean words, else the listing fails closed.
    function test_probesFailClosed() public {
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, 0);
        bytes memory failed = abi.encodeWithSelector(IV4MarketFactory.MontraProbeFailed.selector, Montra.HOOK);
        // every read reverts; a short config; a dirty window end; a config that burns its gas; a dirty stage; a dirty
        // quote; a short poolKey; a dirty `exists`; a dirty `quoteIsCurrency0`
        uint8[9] memory faults = [1, 2, 3, 5, 6, 7, 8, 9, 10];
        for (uint256 i; i < faults.length; ++i) {
            hook.setFault(faults[i]);
            _expectListRevert(address(c), k, failed);
        }
        hook.setFault(0);
        _list(address(c), k);
    }

    /// Off chain 99901 a hook with no code is no launch (NoPool); on chain 99901 the same read fails closed.
    function test_aHookWithNoCodeIsNoLaunchOffElysium() public {
        ProbeTokenMock c = _coin("X");
        PoolKey memory k = Montra.launchKey(address(c));
        vm.etch(Montra.HOOK, "");
        _expectListRevert(address(c), k, abi.encodeWithSelector(IFactoryBase.NoPool.selector));
        vm.chainId(Montra.MAINNET_CHAIN_ID);
        vm.expectRevert(abi.encodeWithSelector(IV4MarketFactory.MontraProbeFailed.selector, Montra.HOOK));
        v4.canonicalV4(address(c));
    }

    /// A hook read starved below PROBE_GAS · 64/63 + CALL_RESERVE reverts InsufficientGas instead of answering wrongly:
    /// the launch's first read, and a pin's window read. With the gas it needs, the same call answers.
    function test_starvedMontraProbesRevert() public {
        (ProbeTokenMock c,) = _montraCoin(2, 0);
        uint256 need = Montra.PROBE_GAS * 64 / 63 + Montra.CALL_RESERVE;
        (bool ok, bytes memory ret) =
            address(v4).staticcall{gas: need - 1_000}(abi.encodeCall(v4.canonicalV4, (address(c))));
        assertFalse(ok);
        // casting to 'bytes4' reads the revert selector on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IFactoryBase.InsufficientGas.selector);
        (ok,) = address(v4).staticcall{gas: need + 400_000}(abi.encodeCall(v4.canonicalV4, (address(c))));
        assertTrue(ok, "with the gas it needs");
        (ProbeTokenMock d, PoolKey memory kd) = _montraCoin(0, 0);
        address o = roots.deployPoolOracle(kd);
        vm.prank(TIMELOCK);
        registry.pinPool(address(d), o);
        (ok, ret) = address(v4).staticcall{gas: need - 1_000}(abi.encodeCall(v4.canonicalV4, (address(d))));
        assertFalse(ok);
        // casting to 'bytes4' reads the revert selector on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IFactoryBase.InsufficientGas.selector);
        (ok,) = address(v4).staticcall{gas: need + 400_000}(abi.encodeCall(v4.canonicalV4, (address(d))));
        assertTrue(ok, "a pin's window read with the gas it needs");
    }

    /// The coin checks are FactoryBase's: WHYPE, a code-less coin and a blocked coin are refused. With no StockFactory
    /// (Elysium) no coin is a stock token: a coin answering uid() lists, and its uid() is never read.
    function test_coinChecksWithNoStockFactory() public {
        PoolKey memory k = Montra.launchKey(address(weth));
        _expectListRevert(address(weth), k, abi.encodeWithSelector(IFactoryBase.BadCoin.selector, address(weth)));
        _expectListRevert(address(0), k, abi.encodeWithSelector(IFactoryBase.BadCoin.selector, address(0)));
        (ProbeTokenMock b, PoolKey memory kb) = _montraCoin(2, 0);
        vm.prank(TIMELOCK);
        registry.blockCoin(address(b));
        _expectListRevert(address(b), kb, abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(b)));
        (ProbeTokenMock s, PoolKey memory ks) = _montraCoin(2, 0);
        s.setWord(bytes4(keccak256("uid()")), uint256(keccak256("NVDA")));
        assertEq(v4.stockFactory(), address(0));
        assertFalse(v4.isStockToken(address(s)));
        vm.expectCall(address(s), abi.encodeWithSelector(bytes4(keccak256("uid()"))), 0);
        _list(address(s), ks);
    }

    // ───────────────────────────── pins and bindings ─────────────────────────────

    /// A pin must be one of this factory's pool oracles on (native HYPE, the coin), with no hook or as the coin's own
    /// Montra pool; it skips the launch's other checks (poolKey, quoteOf, poolConfig.exists) and the stage gate (a
    /// launch-day coin at stage 0 lists through it) but not the early-buy window. A pinned hookless pool lists with no
    /// Montra launch at all.
    function test_pins() public {
        ProbeTokenMock c = _coin("PIN");
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(0xDEAD1));
        _expectListRevert(
            address(c),
            PoolKey(address(0), address(c), 0, 1, address(0)),
            abi.encodeWithSelector(IV4MarketFactory.BadPin.selector, address(0xDEAD1))
        );
        // a foreign hook, a Montra-hooked key other than the launch key, a key quoted in an ERC-20
        PoolKey memory foreign = PoolKey(address(0), address(c), 0x800000, 200, address(0xB00C));
        PoolKey memory spacing = PoolKey(address(0), address(c), 0x800000, 60, Montra.HOOK);
        ProbeTokenMock q = _coin("Q");
        (address c0, address c1) = address(c) < address(q) ? (address(c), address(q)) : (address(q), address(c));
        PoolKey memory erc20 = PoolKey(c0, c1, 3000, 60, address(0));
        PoolKey[3] memory bad = [foreign, spacing, erc20];
        for (uint256 i; i < 3; ++i) {
            address o = roots.deployPoolOracle(bad[i]);
            vm.prank(TIMELOCK);
            registry.pinPool(address(c), o);
            _expectListRevert(address(c), bad[i], abi.encodeWithSelector(IV4MarketFactory.BadPin.selector, o));
        }
        PoolKey memory noHook = PoolKey(address(0), address(c), 3000, 60, address(0));
        address o3 = roots.deployPoolOracle(noHook);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), o3);
        address market = _list(address(c), noHook);
        assertEq(IMarketApi(market).config().source, o3);
        (, bool designated) = v4.canonicalV4(address(c));
        assertTrue(designated);
    }

    /// $SAGITTA's case (owner, 2026-11-30): its Montra pool pinned on launch day, at stage 0 and inside its early-buy
    /// window. The window refuses; from its end the pin lists, past the stage gate. Unpinned the coin stays refused.
    function test_aPinnedLaunchListsPastTheStageGateOnceItsWindowEnds() public {
        uint256 until = block.timestamp + 600;
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(0, until);
        (ProbeTokenMock twin, PoolKey memory tk) = _montraCoin(0, until);
        address o = roots.deployPoolOracle(k);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), o);
        _expectListRevert(address(c), k, abi.encodeWithSelector(IV4MarketFactory.EarlyBuyWindow.selector, until));
        vm.warp(until);
        (PoolKey memory got, bool designated) = v4.canonicalV4(address(c));
        assertEq(V4Kit.idOf(got), V4Kit.idOf(k));
        assertTrue(designated);
        address market = _list(address(c), k);
        assertEq(IMarketApi(market).config().source, o, "the pinned launch pool, at stage 0");
        _expectListRevert(
            address(twin), tk, abi.encodeWithSelector(IV4MarketFactory.NotGraduated.selector, address(twin), 0)
        );
    }

    /// Off chain 99901 with no hook code, a pinned Montra launch pool has no window to read and lists.
    function test_aPinnedLaunchListsWithNoHookOffElysium() public {
        ProbeTokenMock c = _coin("OFF");
        PoolKey memory k = Montra.launchKey(address(c));
        vm.etch(Montra.HOOK, "");
        address o = roots.deployPoolOracle(k);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), o);
        assertEq(IMarketApi(_list(address(c), k)).config().source, o);
    }

    /// A pin's window read (Montra.checkWindow) fails closed as the launch's poolConfig read does: a hook that reverts,
    /// a short config, a dirty window end, a config that burns its gas, a dirty stage, a dirty `exists` or a dirty
    /// `quoteIsCurrency0` refuses the pinned launch (MontraProbeFailed). A dirty quoteOf or a short poolKey does not,
    /// since a pin reads neither. On chain 99901 a hook with no code fails closed too.
    function test_aPinnedLaunchsWindowReadFailsClosed() public {
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(0, 0);
        address o = roots.deployPoolOracle(k);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), o);
        bytes memory failed = abi.encodeWithSelector(IV4MarketFactory.MontraProbeFailed.selector, Montra.HOOK);
        uint8[7] memory faults = [1, 2, 3, 5, 6, 9, 10];
        for (uint256 i; i < faults.length; ++i) {
            hook.setFault(faults[i]);
            _expectListRevert(address(c), k, failed);
        }
        uint8[2] memory unread = [7, 8];
        for (uint256 i; i < unread.length; ++i) {
            hook.setFault(unread[i]);
            (PoolKey memory got, bool designated) = v4.canonicalV4(address(c));
            assertEq(V4Kit.idOf(got), V4Kit.idOf(k));
            assertTrue(designated, "a pin reads neither quoteOf nor poolKey");
        }
        hook.setFault(0);
        vm.etch(Montra.HOOK, "");
        vm.chainId(Montra.MAINNET_CHAIN_ID);
        vm.expectRevert(failed);
        v4.canonicalV4(address(c));
    }

    /// A pin of the coin's launch key that the hook does not know (no launch yet: poolConfig answers zeros) has no
    /// window, so the pin designates the pool, where the unpinned coin is refused (HookNotRegistered): the pin answers
    /// for the rest, as every pin does. The market still needs a reading of the pool: none (NoReading) until one is
    /// proven.
    function test_aPinOfALaunchKeyTheHookDoesNotKnow() public {
        ProbeTokenMock c = _coin("SOON");
        PoolKey memory k = Montra.launchKey(address(c));
        _expectListRevert(
            address(c), k, abi.encodeWithSelector(IV4MarketFactory.HookNotRegistered.selector, V4Kit.idOf(k))
        );
        address o = roots.deployPoolOracle(k);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), o);
        (PoolKey memory got, bool designated) = v4.canonicalV4(address(c));
        assertEq(V4Kit.idOf(got), V4Kit.idOf(k));
        assertTrue(designated);
        IV4StateRoots.RootProof memory none;
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(IMarket.NoReading.selector);
        v4.createV4Market{value: SEED}(address(c), a, b, none, new bytes[](0));
        assertEq(IMarketApi(_list(address(c), k)).config().source, o);
    }

    /// One binding per coin: a second listing uses the first one's oracle, whatever the hook says since (here, a
    /// window reopened); a coin bound to a V3 pool needs a pin to list on v4 (NotCanonical), and the pin closes the V3
    /// market (C3a C2).
    function test_bindings() public {
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, 0);
        address m1 = _list(address(c), k);
        address o = roots.poolOracle(k);
        hook.setEarlyBuyFeeUntil(V4Kit.idOf(k), block.timestamp + 100);
        vm.warp(block.timestamp + 5);
        address m2 = _list(address(c), k);
        assertTrue(m1 != m2);
        assertEq(IMarketApi(m2).config().source, o, "the binding");
        (, bool designated) = v4.canonicalV4(address(c));
        assertTrue(designated);

        ProbeTokenMock d = _coin("BND");
        (PoolKey memory kd,) = MontraMocks.launch(address(d), 2, 0);
        _pool(address(d), 10_000, 0);
        (address v3m,,) = _listPool(address(d), 10_000);
        address v3pool = registry.coinPool(address(d));
        _expectListRevert(address(d), kd, abi.encodeWithSelector(IFactoryBase.NotCanonical.selector, v3pool));
        address od = roots.deployPoolOracle(kd);
        vm.prank(TIMELOCK);
        registry.pinPool(address(d), od);
        address md = _list(address(d), kd);
        assertEq(registry.coinPool(address(d)), od);
        (bool open,) = registry.mintGate(v3m);
        assertFalse(open, "the V3 market on the replaced pool");
        (open,) = registry.mintGate(md);
        assertTrue(open);
    }

    // ───────────────────────────── the proof fee ─────────────────────────────

    /// The proof fee is copied at listing (D-14): a later setProofFee changes new listings only.
    function test_proofFeeSnapshotPerListing() public {
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, 0);
        address m1 = _list(address(c), k);
        vm.prank(TIMELOCK);
        registry.setProofFee(5e14);
        vm.warp(block.timestamp + 5);
        address m2 = _list(address(c), k);
        assertEq(IMarketApi(m1).config().proofFee, 2.4e14);
        assertEq(IMarketApi(m2).config().proofFee, 5e14);
    }

    /// In wei of HYPE: [2.4e14, 1e16] (docs/params-elysium.md, "Memecoins"), timelock only; 1e16 still fits the clone's
    /// uint64.
    function test_setProofFeeBounds() public {
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, address(this)));
        registry.setProofFee(1e15);
        vm.startPrank(TIMELOCK);
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, bytes32("proofFee")));
        registry.setProofFee(2.4e14 - 1);
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, bytes32("proofFee")));
        registry.setProofFee(1e16 + 1);
        vm.expectEmit(address(registry));
        emit IRegistry.ProofFeeSet(2.4e14);
        registry.setProofFee(2.4e14);
        registry.setProofFee(1e16);
        vm.stopPrank();
        assertEq(registry.proofFee(), 1e16);
        assertLt(uint256(1e16), uint256(type(uint64).max));
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, 0);
        assertEq(IMarketApi(_list(address(c), k)).config().proofFee, 1e16, "the ceiling, copied whole");
    }

    /// The SDK's proof fee (packages/sdk v4.ts, written into test/vectors/v4.json's constants) is the Registry's: its
    /// default, and its bounds, each edge in and the wei past it out.
    function test_vectors_proofFeeIsTheRegistrys() public {
        string memory json = _v4Vectors();
        uint256 lo = vm.parseJsonUint(json, ".meta.constants.PROOF_FEE_MIN");
        uint256 hi = vm.parseJsonUint(json, ".meta.constants.PROOF_FEE_MAX");
        assertEq(registry.proofFee(), vm.parseJsonUint(json, ".meta.constants.PROOF_FEE_DEFAULT"), "the default");
        vm.startPrank(TIMELOCK);
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, bytes32("proofFee")));
        registry.setProofFee(lo - 1);
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, bytes32("proofFee")));
        registry.setProofFee(hi + 1);
        registry.setProofFee(hi);
        assertEq(registry.proofFee(), hi, "the ceiling");
        registry.setProofFee(lo);
        assertEq(registry.proofFee(), lo, "the floor");
        vm.stopPrank();
    }

    struct MontraCase {
        address coin;
        bytes data;
        string name;
        uint256 now;
        bytes poolConfig;
        bytes poolKey;
        bytes quoteOf;
        string refusal;
        string reverts;
    }

    function _v4Vectors() internal view returns (string memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.readFile("test/vectors/v4.json");
    }

    function _has(string memory s, bytes1 c) internal pure returns (bool) {
        bytes memory b = bytes(s);
        for (uint256 i; i < b.length; ++i) {
            if (b[i] == c) return true;
        }
        return false;
    }

    /// The SDK's mirror of Montra's rule (v4.ts montraLaunchRefusal), case by case on the real factory: a hook that
    /// answers exactly each case's raw replies (or reverts the read), at the case's block time, and canonicalV4 either
    /// returns the coin's launch key (not designated) or reverts with exactly the revert data the mirror gives.
    function test_vectors_montraLaunchRule() public {
        MontraCase[] memory cs = abi.decode(
            vm.parseJsonTypeArray(
                _v4Vectors(),
                ".montra",
                "MontraCase(address coin,bytes data,string name,uint256 now,bytes poolConfig,bytes poolKey,bytes quoteOf,string refusal,string reverts)"
            ),
            (MontraCase[])
        );
        assertGt(cs.length, 20, "montra vectors");
        MontraRawHookMock raw = MontraMocks.installRawHook();
        uint256 refused;
        for (uint256 i; i < cs.length; ++i) {
            MontraCase memory c = cs[i];
            raw.setReply(bytes4(keccak256("poolKey(bytes32)")), c.poolKey, _has(c.reverts, "k"));
            raw.setReply(bytes4(keccak256("quoteOf(bytes32)")), c.quoteOf, _has(c.reverts, "q"));
            raw.setReply(bytes4(keccak256("poolConfig(bytes32)")), c.poolConfig, _has(c.reverts, "c"));
            vm.warp(c.now);
            if (c.data.length == 0) {
                (PoolKey memory k, bool designated) = v4.canonicalV4(c.coin);
                assertEq(V4Kit.idOf(k), V4Kit.idOf(Montra.launchKey(c.coin)), c.name);
                assertFalse(designated, c.name);
            } else {
                vm.expectRevert(c.data);
                v4.canonicalV4(c.coin);
                ++refused;
            }
        }
        assertGt(refused, 15, "refused cases");
    }

    // ───────────────────────────── seed, block ─────────────────────────────

    /// A listing with no proof and no recent reading reverts NoReading; with a reading already posted it lists.
    function test_seedNeedsARecentReading() public {
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, 0);
        IV4StateRoots.RootProof memory none;
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(IMarket.NoReading.selector);
        v4.createV4Market{value: SEED}(address(c), a, b, none, new bytes[](0));
        address o = roots.deployPoolOracle(k);
        V4Kit.inject(o, uint32(block.timestamp - 1), 77, 2 ** 96, address(this));
        vm.prank(LISTER);
        (address market,,) = v4.createV4Market{value: SEED}(address(c), a, b, none, new bytes[](0));
        assertEq(IMarketApi(market).state().lastTickWad, 77e18);
    }

    /// A blocked v4 coin closes and retires its markets as a V3 coin does (routeClosed).
    function test_blockCoinClosesV4Markets() public {
        (ProbeTokenMock c, PoolKey memory k) = _montraCoin(2, 0);
        address market = _list(address(c), k);
        vm.prank(TIMELOCK);
        registry.blockCoin(address(c));
        (bool open,) = registry.mintGate(market);
        assertFalse(open);
        assertTrue(registry.isRetired(market));
    }

    // ───────────────────────────── the constructor ─────────────────────────────

    /// The constructor holds Montra's registry, wherever it has code, to the roots' PoolManager and the hook; a registry
    /// with no code is no Montra off chain 99901, and on chain 99901 the factory cannot deploy without it. The roots
    /// are required; the StockFactory may be 0.
    function test_theConstructorChecksMontrasRegistry() public {
        vm.expectRevert(FactoryBase.BadParams.selector);
        new V4MarketFactory(3, address(registry), address(impl), address(0), address(weth), address(0), SEED);
        MontraRegistryMock r = MontraMocks.installRegistry(PM);
        V4MarketFactory ok =
            new V4MarketFactory(3, address(registry), address(impl), address(roots), address(weth), address(0), SEED);
        assertEq(ok.roots(), address(roots));
        address[] memory hs = new address[](2);
        (hs[0], hs[1]) = (address(0xB00C), Montra.HOOK);
        r.set(PM, hs);
        new V4MarketFactory(3, address(registry), address(impl), address(roots), address(weth), address(0), SEED);
        // another PoolManager, or a registry that no longer lists the hook
        r.set(address(0xBAD), hs);
        vm.expectRevert(FactoryBase.BadParams.selector);
        new V4MarketFactory(3, address(registry), address(impl), address(roots), address(weth), address(0), SEED);
        hs = new address[](1);
        hs[0] = address(0xB00C);
        r.set(PM, hs);
        vm.expectRevert(FactoryBase.BadParams.selector);
        new V4MarketFactory(3, address(registry), address(impl), address(roots), address(weth), address(0), SEED);
        // no registry: nothing to hold off Elysium, a revert on it
        vm.etch(Montra.REGISTRY, "");
        new V4MarketFactory(3, address(registry), address(impl), address(roots), address(weth), address(0), SEED);
        vm.chainId(Montra.MAINNET_CHAIN_ID);
        vm.expectRevert();
        new V4MarketFactory(3, address(registry), address(impl), address(roots), address(weth), address(0), SEED);
    }

    // ───────────────────────────── version 1 ─────────────────────────────

    /// O-1: version 1 refuses a coin a Pons V2 stack launched (its canonical venue is its v4 pool) unless pinned; a
    /// failing Pons probe fails closed. Dormant on Elysium, where version 1 has no V3 factory (NoPool first).
    function test_v1RefusesPonsV2CoinsUnlessPinned() public {
        PonsMocks.install();
        ProbeTokenMock c = _coin("PONS");
        (,, int24 ts) = PonsV2.stack(1);
        PonsMocks.factory(1).setLaunch(address(c), true, address(0), 0, ts, 2, 50);
        V3PoolMock p = _pool(address(c), 10_000, 0);
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.PonsV2Coin.selector, address(c)));
        factory.createPoolMarket{value: SEED}(address(c), 10_000, a, b);
        PonsMocks.factory(0).setFault(1);
        ProbeTokenMock e = _coin("E");
        _pool(address(e), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.PonsProbeFailed.selector, PonsV2.FACTORY_A));
        factory.createPoolMarket{value: SEED}(address(e), 10_000, a, b);
        PonsMocks.factory(0).setFault(0);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(p));
        vm.prank(LISTER);
        (address market,,) = factory.createPoolMarket{value: SEED}(address(c), 10_000, a, b);
        assertEq(IMarketApi(market).config().source, address(p));
    }
}
