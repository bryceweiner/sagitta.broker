// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {BurnVault} from "../../src/core/BurnVault.sol";
import {IV4Burner} from "../../src/interfaces/IBurnVault.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {IPoolManagerMin, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4BurnPrice} from "../../src/v4/V4BurnPrice.sol";
import {V4Burner} from "../../src/v4/V4Burner.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {DeployCore} from "../../script/DeployCore.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {ElysiumAddresses} from "../utils/ElysiumAddresses.sol";
import {V4Kit} from "../utils/V4Kit.sol";

interface IMontraHookReads {
    function poolKey(bytes32 poolId) external view returns (PoolKey memory);
    function currentBuyFeeRate(bytes32 poolId) external view returns (uint256);
}

/// Live, on a fork of Elysium mainnet: BurnVault.buyAndBurn through V4Burner on a live Montra pool, built as the launch
/// setup builds the burn (DeployCore._deployBurn and _setupVault): V4StateRoots on Montra's PoolManager, the pool's
/// V4PoolOracle, V4BurnPrice, a V4Burner that reads the live hook's buy fee as it is built, and the vault's one
/// bootstrap. The pool stands in for $SAGITTA's: ELYSIUM_MONTRA_POOL, else the graduated HYPE pool ElysiumMontra.t.sol
/// records.
/// The four grid readings are written into the oracle at the pool's live sqrtP, standing in for proven ones (the proof
/// path itself is ElysiumFixtures.t.sol's, on a recorded Montra proof). It checks the burn spends exactly its HYPE,
/// takes the whole output to DEAD above minOut, moves sqrtP at most 15 bps, pays the hook exactly its buy fee and its
/// readings their grid fees, and that a burn past the move cap is refused whole: by Montra's hook (PartialFillRejected,
/// wrapped by the PoolManager) when the spend would cross the limit, and by V4Burner (Partial(0, spend)) when the price
/// was pushed up before the burn. Either way nothing is burned that window and the vault is unchanged.
/// Needs the network: FORK=1 forge test --match-path test/fork/ElysiumBurn.t.sol, with ELYSIUM_RPC_URL or else Kinetiq's
/// public endpoint (shared and rate-limited: if it refuses calls, set ELYSIUM_RPC_URL to a provider's), as the other
/// Elysium fork tests (ElysiumAddresses.rpcUrl).
contract ElysiumBurnForkTest is Test {
    address internal constant PM = ElysiumAddresses.POOL_MANAGER;
    address internal constant HOOK = ElysiumAddresses.MONTRA_HOOK;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    bytes32 internal constant DEFAULT_POOL = 0x24063109d94aeb152bf89c14a6f5a2e98a4a8b7e3270f6fc012692f77065169f;
    uint256 internal constant POOLS_SLOT = 6;
    uint256 internal constant PERIOD = 600;
    bytes32 internal constant SWAP = keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");
    /// v4-core's WrappedError(address,bytes4,bytes,bytes), the hook's afterSwap selector and its PartialFillRejected().
    bytes4 internal constant WRAPPED_ERROR = 0x90bfb865;
    bytes4 internal constant AFTER_SWAP = 0xb47b2fb1;
    bytes4 internal constant PARTIAL_FILL_REJECTED = 0xa1b44d46;

    bytes32 internal id;
    PoolKey internal key;
    address internal token;
    BurnVault internal vault;
    V4StateRoots internal roots;
    address internal oracle;
    V4BurnPrice internal price;
    V4Burner internal burner;
    address internal poster = makeAddr("grid poster");

    function setUp() public {
        if (!vm.envOr("FORK", false)) {
            vm.skip(true, "needs the network: set FORK=1 (ELYSIUM_RPC_URL, else Kinetiq's public endpoint)");
        }
        vm.createSelectFork(ElysiumAddresses.rpcUrl());
        assertEq(block.chainid, LaunchConfig.MAINNET_CHAIN_ID);
        // the deploy's constants are elysium.ts's, as the fork tests' are
        assertEq(LaunchConfig.POOL_MANAGER, PM);
        assertEq(LaunchConfig.MONTRA_HOOK, HOOK);
        id = vm.envOr("ELYSIUM_MONTRA_POOL", DEFAULT_POOL);
        key = IMontraHookReads(HOOK).poolKey(id);
        assertEq(keccak256(abi.encode(key)), id, "the hook's key hashes to its pool id");
        // the shape the deploy's house key assumes (DeployCore._houseKey)
        assertEq(key.currency0, address(0), "quoted in native HYPE");
        assertEq(key.fee, LaunchConfig.MONTRA_FEE, "the dynamic-fee flag");
        assertEq(key.tickSpacing, LaunchConfig.MONTRA_TICK_SPACING);
        assertEq(key.hooks, HOOK);
        token = key.currency1;
        // the launch setup's burn: this test is the vault's timelock and its deployer (the bootstrapper)
        vault = new BurnVault(
            address(this),
            LaunchConfig.FLOOR_DISCOUNT_BPS,
            LaunchConfig.MAX_SPEND_CEILING,
            LaunchConfig.GRID_FEE,
            address(this)
        );
        roots = new V4StateRoots(PM);
        oracle = roots.deployPoolOracle(key);
        price = new V4BurnPrice(oracle);
        burner = new V4Burner(address(vault), PM, address(price));
        vault.bootstrap(token, address(price), address(burner), LaunchConfig.MAX_SPEND);
        assertTrue(vault.isSealed());
        vm.deal(address(this), 10_000 ether);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// The pool's live sqrtPriceX96 (slot0's low 160 bits, read as V4Burner reads it).
    function _live() internal view returns (uint160) {
        return uint160(uint256(IPoolManagerMin(PM).extsload(keccak256(abi.encode(id, POOLS_SLOT)))));
    }

    /// The HYPE the pool's active liquidity stands for at `sp`: L·2^96 / sqrtP (Pool.State's liquidity is word 3).
    function _depth(uint160 sp) internal view returns (uint256) {
        uint256 base = uint256(keccak256(abi.encode(id, POOLS_SLOT)));
        uint256 liquidity = uint256(IPoolManagerMin(PM).extsload(bytes32(base + 3))) & type(uint128).max;
        return (liquidity << 96) / sp;
    }

    /// The four grid readings window k's burn uses, grid(k - i) = (k - i)·600 - 1, written into the oracle at `sp` with
    /// `poster` as their poster (V4PoolOracle storage: s0 newestTau, s1 readings[tau], s2 posterOf[tau]).
    function _grid(uint256 k, uint160 sp) internal {
        for (uint256 i; i < 4; ++i) {
            uint256 tau = (k - i) * PERIOD - 1;
            vm.store(oracle, keccak256(abi.encode(tau, uint256(1))), bytes32(uint256(sp)));
            vm.store(oracle, keccak256(abi.encode(tau, uint256(2))), bytes32(uint256(uint160(poster))));
        }
        vm.store(oracle, bytes32(0), bytes32(k * PERIOD - 1));
    }

    /// The next window with its four readings at `sp`, the clock at its opening second, the spend capped at `maxSpend`
    /// and the vault funded so that 5% of its free balance is at least that.
    function _burnWindow(uint160 sp, uint256 maxSpend) internal returns (uint256 funded) {
        vault.setMaxSpend(maxSpend);
        uint256 k = block.timestamp / PERIOD + 1;
        _grid(k, sp);
        vm.warp(k * PERIOD + 1);
        funded = maxSpend * 40 + 4 * LaunchConfig.GRID_FEE;
        vault.deposit{value: funded}();
        assertEq(vault.previewSpend(), maxSpend);
    }

    function _balance(address who) internal view returns (uint256) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature("balanceOf(address)", who));
        require(ok && r.length == 32, "balanceOf");
        return abi.decode(r, (uint256));
    }

    /// The swap's input that reached the pool and the LP fee it charged, from the PoolManager's Swap event.
    function _poolInput(Vm.Log[] memory logs) internal pure returns (uint256 input, uint24 lpFee) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != SWAP) continue;
            (int128 a0,,,,, uint24 fee) = abi.decode(logs[i].data, (int128, int128, uint160, uint128, int24, uint24));
            // forge-lint: disable-next-line(unsafe-typecast)
            return (uint256(uint128(a0 < 0 ? -a0 : a0)), fee);
        }
        revert("no Swap event");
    }

    /// `b` without its first four bytes (a revert's selector).
    function _tail(bytes memory b) internal pure returns (bytes memory t) {
        t = new bytes(b.length - 4);
        for (uint256 i; i < t.length; ++i) {
            t[i] = b[i + 4];
        }
    }

    // ───────────────────────────── the burn ─────────────────────────────

    /// A burn inside a window on the live pool: exactly the spend leaves the vault, Montra's hook keeps exactly its buy
    /// fee of it, the whole output reaches DEAD above max(floor, minOut), sqrtP moves at most 15 bps, and the four grid
    /// readings earn their poster the grid fee. The spend is what the move cap carries here: at most 0.05% of the
    /// pool's HYPE depth, at most the launch maxSpend.
    function test_buyAndBurnOnALiveMontraPool() public {
        uint160 sp = _live();
        uint256 spend = _depth(sp) * 5 / 10_000;
        if (spend > LaunchConfig.MAX_SPEND) spend = LaunchConfig.MAX_SPEND;
        assertGt(spend, 0, "a pool with HYPE depth");
        uint256 rate = IMontraHookReads(HOOK).currentBuyFeeRate(id);
        assertEq(burner.skimBps(), (rate + 99) / 100, "the skim is the live buy fee in bps, rounded up");
        uint256 funded = _burnWindow(sp, spend);
        uint256 minOut = burner.minOut(spend);
        uint256 deadBefore = _balance(DEAD);
        vm.recordLogs();
        uint256 g = gasleft();
        (uint256 spent, uint256 burned) = vault.buyAndBurn();
        emit log_named_uint("buyAndBurn gas, four grid fees credited (execution)", g - gasleft());
        _checkFee(vm.getRecordedLogs(), spend, rate);
        assertEq(spent, spend, "exactly the spend");
        assertEq(address(vault).balance, funded - spend, "the vault holds the rest, its credited grid fees included");
        assertGe(burned, minOut, "at least the burner's minOut");
        assertEq(_balance(DEAD) - deadBefore, burned, "the whole output reaches DEAD");
        _checkMove(sp);
        assertEq(vault.owed(poster), 4 * LaunchConfig.GRID_FEE, "the burn paid its four grid readings");
        assertEq(vault.lastBurnAt(), block.timestamp);
        emit log_named_uint("pool HYPE depth (wei)", _depth(sp));
        emit log_named_uint("spend (wei)", spend);
        emit log_named_uint("tokens burned", burned);
        emit log_named_uint("buy fee (pips)", rate);
    }

    /// The launch setup's maxSpend, spent whole, moves sqrtP under the 15 bp cap on any pool at least as deep as a fresh
    /// Montra launch (about 42.3 HYPE of seed depth at its opening price, of which maxSpend is at most 0.12%). With a
    /// young pool as ELYSIUM_MONTRA_POOL this is the launch's own first full burn (2026-11-28: 11.5 bp of sqrtP at 42.27
    /// HYPE, about 23 bp of price, since the price is sqrtP squared).
    function test_theLaunchMaxSpendBurnsInsideTheMoveCap() public {
        uint160 sp = _live();
        if (LaunchConfig.MAX_SPEND * 10_000 > _depth(sp) * 12) vm.skip(true, "a pool shallower than a fresh launch");
        uint256 funded = _burnWindow(sp, LaunchConfig.MAX_SPEND);
        (uint256 spent,) = vault.buyAndBurn();
        assertEq(spent, LaunchConfig.MAX_SPEND, "the whole launch maxSpend");
        assertEq(address(vault).balance, funded - spent);
        _checkMove(sp);
    }

    /// Montra's hook kept exactly its buy fee of the spend: the pool swapped the rest (its Swap event's input).
    function _checkFee(Vm.Log[] memory logs, uint256 spend, uint256 rate) internal pure {
        (uint256 input, uint24 lpFee) = _poolInput(logs);
        uint256 hookPips = (spend - input) * 1e6 / spend;
        assertApproxEqAbs(hookPips + lpFee, rate, 2, "the hook kept exactly its buy fee of the spend");
    }

    /// The burn lowered sqrtP by at most 15 bps of where it stood.
    function _checkMove(uint160 sp) internal {
        uint160 afterSp = _live();
        assertLt(afterSp, sp, "a buy lowers sqrtP (HYPE is currency0)");
        assertGe(uint256(afterSp), uint256(sp) * 9_985 / 10_000, "the move cap: at most 15 bps of sqrtP");
        emit log_named_uint("sqrtP move (bps x 100)", (uint256(sp) - afterSp) * 1_000_000 / sp);
    }

    /// A spend the move cap cannot carry (about 1% of the pool's HYPE depth): the swap would cross V4Burner's price
    /// limit, so Montra's hook refuses the partial fill (afterSwap reverts PartialFillRejected, which the PoolManager
    /// wraps in WrappedError) and the whole buyAndBurn reverts: no HYPE spent, nothing burned, no grid fee credited, the
    /// cooldown untouched, the pool where it stood.
    function test_aBurnPastTheMoveCapIsRefusedWhole() public {
        uint160 sp = _live();
        uint256 spend = _depth(sp) / 100;
        if (spend > LaunchConfig.MAX_SPEND_CEILING) {
            vm.skip(true, "a pool this deep carries the vault's whole spend ceiling inside the move cap");
        }
        uint256 funded = _burnWindow(sp, spend);
        uint256 deadBefore = _balance(DEAD);
        try vault.buyAndBurn() {
            assertTrue(false, "a burn past the move cap must not go through");
        } catch (bytes memory reason) {
            // casting to 'bytes4' is intended: the revert's selector
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(reason), WRAPPED_ERROR, "the PoolManager wraps the hook's revert");
            (address target, bytes4 hookCall, bytes memory inner,) =
                abi.decode(_tail(reason), (address, bytes4, bytes, bytes));
            assertEq(target, HOOK);
            assertEq(hookCall, AFTER_SWAP);
            // casting to 'bytes4' is intended: the hook's error selector
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(inner), PARTIAL_FILL_REJECTED);
        }
        assertEq(address(vault).balance, funded, "no HYPE left the vault");
        assertEq(_balance(DEAD), deadBefore, "nothing burned");
        assertEq(vault.owed(poster), 0, "the credits reverted with the burn");
        assertEq(vault.lastBurnAt(), 0, "the cooldown is untouched");
        assertEq(_live(), sp, "the pool where it stood");
    }

    /// A price pushed up before the burn (the live sqrtP 20 bps under the proven readings): V4Burner's limit is already
    /// at or above the live price, so it reverts Partial(0, spend) before any swap; the window is skipped.
    function test_aPricePushedUpBeforeTheBurnSkipsTheWindow() public {
        uint160 sp = _live();
        uint256 spend = _depth(sp) * 5 / 10_000;
        if (spend > LaunchConfig.MAX_SPEND) spend = LaunchConfig.MAX_SPEND;
        // casting to 'uint160' is safe because sp is a uint160 times 1.002, far below 2^160
        // forge-lint: disable-next-line(unsafe-typecast)
        uint160 proven = uint160(uint256(sp) * 10_020 / 10_000);
        uint256 funded = _burnWindow(proven, spend);
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.Partial.selector, 0, spend));
        vault.buyAndBurn();
        assertEq(address(vault).balance, funded);
        assertEq(vault.lastBurnAt(), 0);
        assertEq(_live(), sp);
    }
}

/// Live, on a fork of Elysium mainnet: the deploy's own launch setup (DeployCore, as script/Deploy.s.sol's second pass
/// runs it) on a live Montra pool standing in for $SAGITTA's: the house pool checked against Montra's hook
/// (_checkHouse), its early-buy window read, the whole core deployed (CREATE2 from this test in CreateX's place; the
/// V4MarketFactory's constructor reads Montra's live registry), the burn modules built, the BurnVault bootstrapped and
/// sealed before the Registry's bootstrap, which adds both versions and pins the house pool, and seals; every check of
/// the bootstrap passing (_checkBootstrap: the vault's token, modules and maxSpend, the house pin, the deployer holding
/// no power), the house token's own market listed on the pin, and then a burn in the next window on the live pool (grid
/// readings written at its live sqrtP, as in ElysiumBurnForkTest). The same launch day on a coin launched seconds
/// before the fork block (the M0 probe's fixture): the deploy waits for its early-buy window, and its market lists
/// through the pin while it is still at stage 0.
contract ElysiumLaunchSetupForkTest is Test, DeployCore {
    bytes32 internal constant DEFAULT_POOL = 0x24063109d94aeb152bf89c14a6f5a2e98a4a8b7e3270f6fc012692f77065169f;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// The M0 probe's block and a launch 5 s old at it (stage 0, early-buy window to 1,796,049,956): the fixture
    /// services/box/test/fixtures/meme/montra-13750208.json.
    uint256 internal constant FIXTURE_BLOCK = 13_750_208;
    bytes32 internal constant YOUNG_POOL = 0xa042ae199bb3006eb49f2e314c6bd8e45abbb0d6263d70f66879933469c27ff5;

    function _deploy(string memory name, bytes memory initCode) internal override returns (address a) {
        bytes32 salt = keccak256(bytes(name));
        assembly ("memory-safe") {
            a := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        require(a != address(0), string.concat("ElysiumLaunchSetupForkTest: deploy ", name));
    }

    function setUp() public {
        if (!vm.envOr("FORK", false)) {
            vm.skip(true, "needs the network: set FORK=1 (ELYSIUM_RPC_URL, else Kinetiq's public endpoint)");
        }
        vm.createSelectFork(ElysiumAddresses.rpcUrl());
        assertEq(block.chainid, LaunchConfig.MAINNET_CHAIN_ID);
    }

    function test_theLaunchSetupStartsTheBurnOnALiveMontraPool() public {
        PoolKey memory k =
            IMontraHookReads(LaunchConfig.MONTRA_HOOK).poolKey(vm.envOr("ELYSIUM_MONTRA_POOL", DEFAULT_POOL));
        address[] memory signers = new address[](1);
        signers[0] = makeAddr("signer");
        Params memory p = _mainnetParams(makeAddr("safe"), makeAddr("guardian"), makeAddr("sentinel"), signers, 1);
        p.houseToken = k.currency1;
        _checkHouse(p);
        assertLe(_earlyBuyFeeUntil(p), block.timestamp, "the pool's early-buy window is over");
        Core memory c = _deployCore(p, address(this));
        _checkCore(c, p, address(this));
        Burn memory b = _deployBurn(c, p);
        _setupVault(c, p, b);
        LaunchConfig.FeedSpec[] memory none = new LaunchConfig.FeedSpec[](0);
        c.registry.bootstrap(_launchSetup(c, p, none, new address[](0)));
        _checkBootstrap(c, p, none, new address[](0), address(this));
        assertEq(c.burnVault.token(), k.currency1);
        assertEq(c.burnVault.maxSpend(), LaunchConfig.MAX_SPEND);
        emit log_named_uint("burner skim (bps)", V4Burner(b.burner).skimBps());
        // the bootstrap's pin: the house token's own market lists on the pool the burn reads
        assertEq(c.registry.pinnedPool(k.currency1), b.oracle, "the house pin is the burn's oracle");
        _listHouse(c, k, b.oracle);

        // the next window: its four grid readings at the live price, then a burn of the launch maxSpend's share
        bytes32 id = keccak256(abi.encode(k));
        uint160 sp = uint160(uint256(IPoolManagerMin(p.poolManager).extsload(keccak256(abi.encode(id, uint256(6))))));
        uint256 kw = block.timestamp / 600 + 1;
        for (uint256 i; i < 4; ++i) {
            uint256 tau = (kw - i) * 600 - 1;
            vm.store(b.oracle, keccak256(abi.encode(tau, uint256(1))), bytes32(uint256(sp)));
            vm.store(b.oracle, keccak256(abi.encode(tau, uint256(2))), bytes32(uint256(uint160(makeAddr("poster")))));
        }
        vm.store(b.oracle, bytes32(0), bytes32(kw * 600 - 1));
        vm.warp(kw * 600 + 1);
        vm.deal(address(this), 10 ether);
        c.burnVault.deposit{value: 1 ether}();
        uint256 before = _balanceOf(k.currency1, DEAD);
        (uint256 spent, uint256 burned) = c.burnVault.buyAndBurn();
        assertGt(spent, 0);
        assertLe(spent, LaunchConfig.MAX_SPEND);
        assertEq(_balanceOf(k.currency1, DEAD) - before, burned, "the whole output reaches DEAD");
        assertGe(burned, V4Burner(b.burner).minOut(spent));
        emit log_named_uint("spent (wei)", spent);
        emit log_named_uint("burned", burned);
    }

    /// $SAGITTA's own market on launch day (owner, 2026-11-30), on a coin launched 5 s before the fork block: at stage 0
    /// and inside its 300 s early-buy window. The deploy waits for the window (the burner reads the buy fee only after
    /// it), then the launch setup builds the burn and the bootstrap pins the house pool; the coin, still at stage 0, lists
    /// through the pin, on the oracle the burn reads.
    function test_onLaunchDayTheBootstrapsPinListsAYoungHouseToken() public {
        vm.createSelectFork(ElysiumAddresses.rpcUrl(), FIXTURE_BLOCK);
        PoolKey memory k = IMontraHookReads(LaunchConfig.MONTRA_HOOK).poolKey(YOUNG_POOL);
        assertEq(keccak256(abi.encode(k)), YOUNG_POOL);
        address[] memory signers = new address[](1);
        signers[0] = makeAddr("signer");
        Params memory p = _mainnetParams(makeAddr("safe"), makeAddr("guardian"), makeAddr("sentinel"), signers, 1);
        p.houseToken = k.currency1;
        _checkHouse(p);
        uint256 until = _earlyBuyFeeUntil(p);
        assertGt(until, block.timestamp, "inside its early-buy window");
        // pass 2 waits for the window
        vm.warp(until);
        Core memory c = _deployCore(p, address(this));
        _checkCore(c, p, address(this));
        Burn memory b = _deployBurn(c, p);
        _setupVault(c, p, b);
        LaunchConfig.FeedSpec[] memory none = new LaunchConfig.FeedSpec[](0);
        c.registry.bootstrap(_launchSetup(c, p, none, new address[](0)));
        _checkBootstrap(c, p, none, new address[](0), address(this));
        (bool ok, bytes memory r) =
            LaunchConfig.MONTRA_HOOK.staticcall(abi.encodeWithSignature("poolConfig(bytes32)", YOUNG_POOL));
        require(ok && r.length == 736, "poolConfig");
        uint256 stage;
        assembly ("memory-safe") {
            stage := mload(add(r, 0x180))
        }
        assertEq(stage, 0, "still Below, not graduated");
        IMarketApi m = _listHouse(c, k, b.oracle);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        emit log_named_uint("burner skim (bps)", V4Burner(b.burner).skimBps());
    }

    /// The house token's market through V4MarketFactory, version 2: its pin designates the pool (past the stage gate),
    /// and a lister lists once a reading of the pool exists (its live slot0 written into the oracle as post() writes it,
    /// standing in for a proof).
    function _listHouse(Core memory c, PoolKey memory k, address oracle) internal returns (IMarketApi m) {
        (PoolKey memory got, bool designated) = c.v4Factory.canonicalV4(k.currency1);
        assertEq(keccak256(abi.encode(got)), keccak256(abi.encode(k)), "the house pool");
        assertTrue(designated, "through the bootstrap's pin");
        uint256 w = uint256(
            IPoolManagerMin(LaunchConfig.POOL_MANAGER)
                .extsload(keccak256(abi.encode(keccak256(abi.encode(k)), uint256(6))))
        );
        // casting to 'uint160' and 'int24' takes slot0's sqrtPriceX96 and tick fields, on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, uint32(block.timestamp - 1), int24(uint24(w >> 160)), uint160(w), address(this));
        address lister = makeAddr("lister");
        uint256 seed = c.v4Factory.seedWei();
        vm.deal(lister, seed);
        IV4StateRoots.RootProof memory none;
        vm.prank(lister);
        (address market,,) = c.v4Factory.createV4Market{value: seed}(
            k.currency1, bytes32(uint256(21)), bytes32(uint256(22)), none, new bytes[](0)
        );
        m = IMarketApi(market);
        IMarket.Config memory cfg = m.config();
        assertEq(cfg.source, oracle, "on the oracle the burn reads");
        assertEq(cfg.proofFee, LaunchConfig.PROOF_FEE);
        assertEq(c.registry.coinPool(k.currency1), oracle);
    }

    function _balanceOf(address token, address who) internal view returns (uint256) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature("balanceOf(address)", who));
        require(ok && r.length == 32, "balanceOf");
        return abi.decode(r, (uint256));
    }
}
