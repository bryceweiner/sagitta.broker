// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MarketFactory} from "../../src/core/MarketFactory.sol";
import {Registry} from "../../src/core/Registry.sol";
import {V4MarketFactory} from "../../src/core/V4MarketFactory.sol";
import {Montra} from "../../src/core/lib/Montra.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {IV4MarketFactory} from "../../src/interfaces/IV4MarketFactory.sol";
import {IPoolManagerMin, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {ElysiumAddresses} from "../utils/ElysiumAddresses.sol";
import {deployMarket} from "../utils/MarketImpl.sol";
import {V4Kit} from "../utils/V4Kit.sol";

interface IMontraHookFork {
    function poolKey(bytes32 poolId) external view returns (PoolKey memory);
    function quoteOf(bytes32 poolId) external view returns (address);
}

/// Live, on a fork of Elysium mainnet: V4MarketFactory (version 2) with Montra's rule on Montra's own hook and registry
/// (the memecoins plan, M1). Its constructor holds the live registry to the PoolManager and the hook. A graduated
/// Montra coin quoted in native HYPE lists on its launch pool; a coin launched seconds before the fork block (stage 0,
/// inside its early-buy window, the M0 probe's fixture `montra-13750208.json`) is refused, and pinned it waits for its
/// window and then lists past the stage gate, as $SAGITTA's own market does on launch day; a coin Montra launched
/// against an ERC-20 is refused (native HYPE only). The seed reading is the pool's slot0 at the fork, written into its
/// oracle as post() writes it, standing in for a proof (the proof path is ElysiumFixtures.t.sol's, on a recorded Montra
/// proof). The stack is a Registry, the Market implementation and both versions, with this test as the timelock.
/// Needs the network: FORK=1 forge test --match-path test/fork/ElysiumMontraListing.t.sol, with ELYSIUM_RPC_URL or else
/// Kinetiq's public endpoint (which serves archive state, for the fixture's block).
contract ElysiumMontraListingForkTest is Test {
    address internal constant PM = ElysiumAddresses.POOL_MANAGER;
    address internal constant HOOK = ElysiumAddresses.MONTRA_HOOK;
    /// The graduated HYPE pool the other Elysium fork tests use (ElysiumMontra.t.sol).
    bytes32 internal constant GRADUATED_POOL = 0x24063109d94aeb152bf89c14a6f5a2e98a4a8b7e3270f6fc012692f77065169f;
    /// The M0 probe's block and, at it, a launch 5 s old (stage 0, its 300 s early-buy window running until
    /// YOUNG_UNTIL) and a pool quoted in an ERC-20 (KNTQ), from services/box/test/fixtures/meme/montra-13750208.json.
    uint256 internal constant FIXTURE_BLOCK = 13_750_208;
    bytes32 internal constant YOUNG_POOL = 0xa042ae199bb3006eb49f2e314c6bd8e45abbb0d6263d70f66879933469c27ff5;
    uint256 internal constant YOUNG_UNTIL = 1_796_049_956;
    bytes32 internal constant ERC20_POOL = 0x3e373dfe40db272433dca58527abac38dbd7acb0b6c92090c202a1eac7272a1d;
    address internal constant BURN_VAULT = address(0xB022);
    address internal constant LISTER = address(0x115732);

    Registry internal registry;
    V4StateRoots internal roots;
    V4MarketFactory internal v4;

    /// A fork of Elysium mainnet at `blockNumber` (0: the latest), and the stack on it: this test is the Registry's
    /// timelock and its bootstrapper; versions 1 (no V3 factory) and 2 (on V4StateRoots over Montra's PoolManager, with
    /// no StockFactory), as the launch deploys them.
    function _fork(uint256 blockNumber) internal {
        if (!vm.envOr("FORK", false)) {
            vm.skip(true, "needs the network: set FORK=1 (ELYSIUM_RPC_URL, else Kinetiq's public endpoint)");
        }
        if (blockNumber == 0) vm.createSelectFork(ElysiumAddresses.rpcUrl());
        else vm.createSelectFork(ElysiumAddresses.rpcUrl(), blockNumber);
        assertEq(block.chainid, ElysiumAddresses.CHAIN_ID);
        assertEq(Montra.HOOK, HOOK, "Montra.sol's hook is the fork tests'");
        assertEq(Montra.REGISTRY, ElysiumAddresses.MONTRA_REGISTRY);
        assertTrue(Montra.registryNames(PM), "Montra's registry names the PoolManager and the hook");
        uint256 seed = 2 * LaunchConfig.DUST;
        registry =
            new Registry(address(this), LaunchConfig.WETH, BURN_VAULT, address(0xFEED), address(0), address(this));
        IMarketApi impl = deployMarket(
            address(registry),
            BURN_VAULT,
            LaunchConfig.WETH,
            LaunchConfig.DUST,
            LaunchConfig.VIRTUAL_SHARES,
            LaunchConfig.VIRTUAL_ASSETS,
            LaunchConfig.MIN_LIVE_SUPPLY,
            LaunchConfig.MIN_MINT_FLOOR
        );
        MarketFactory v1 =
            new MarketFactory(1, address(registry), address(impl), address(0), LaunchConfig.WETH, address(0), seed);
        roots = new V4StateRoots(PM);
        v4 = new V4MarketFactory(
            2, address(registry), address(impl), address(roots), LaunchConfig.WETH, address(0), seed
        );
        registry.addVersion(address(v1));
        registry.addVersion(address(v4));
        registry.seal();
        vm.deal(LISTER, 1 ether);
    }

    /// poolConfig(id)'s stage (word 11) and early-buy window end (word 8).
    function _config(bytes32 id) internal view returns (uint256 stage, uint256 until) {
        (bool ok, bytes memory r) = HOOK.staticcall(abi.encodeWithSignature("poolConfig(bytes32)", id));
        require(ok && r.length == 736, "poolConfig");
        assembly ("memory-safe") {
            until := mload(add(r, 0x120))
            stage := mload(add(r, 0x180))
        }
    }

    /// The pool's slot0 at the fork, written into its oracle as the reading of the second before now.
    function _seed(PoolKey memory k) internal returns (address oracle) {
        oracle = roots.deployPoolOracle(k);
        uint256 w = uint256(IPoolManagerMin(PM).extsload(keccak256(abi.encode(keccak256(abi.encode(k)), uint256(6)))));
        // casting to 'uint160' and 'int24' takes slot0's sqrtPriceX96 and tick fields, on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, uint32(block.timestamp - 1), int24(uint24(w >> 160)), uint160(w), LISTER);
    }

    function _list(address coin) internal returns (IMarketApi) {
        IV4StateRoots.RootProof memory none;
        uint256 seed = v4.seedWei();
        vm.prank(LISTER);
        (address market,,) =
            v4.createV4Market{value: seed}(coin, bytes32(uint256(1)), bytes32(uint256(2)), none, new bytes[](0));
        return IMarketApi(market);
    }

    /// A graduated Montra coin lists on its launch pool, priced in native HYPE, at the Registry's proof fee.
    function test_aGraduatedLiveMontraPoolLists() public {
        _fork(0);
        PoolKey memory key = IMontraHookFork(HOOK).poolKey(GRADUATED_POOL);
        assertEq(keccak256(abi.encode(key)), GRADUATED_POOL);
        address coin = key.currency1;
        (uint256 stage, uint256 until) = _config(GRADUATED_POOL);
        emit log_named_uint("stage", stage);
        assertGe(stage, Montra.GRADUATED, "graduated");
        assertLe(until, block.timestamp, "no early-buy window");
        (PoolKey memory k, bool designated) = v4.canonicalV4(coin);
        assertEq(keccak256(abi.encode(k)), GRADUATED_POOL, "its launch pool");
        assertFalse(designated, "the launch itself");
        address oracle = _seed(k);
        IMarketApi m = _list(coin);
        IMarket.Config memory cfg = m.config();
        assertEq(uint8(cfg.kind), uint8(IMarket.MarketKind.V4));
        assertEq(cfg.source, oracle);
        assertEq(cfg.coin, coin);
        assertEq(cfg.quote, address(0), "native HYPE");
        assertEq(cfg.proofFee, 2.4e14);
        assertEq(registry.coinPool(coin), oracle, "the coin's route binds to its pool oracle");
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
    }

    /// A launch 5 s old (stage 0, inside its early-buy window) is refused (NotGraduated). Pinned, it waits for its window
    /// (EarlyBuyWindow) and then lists past the stage gate, still at stage 0: $SAGITTA's own launch day.
    function test_aYoungLiveMontraPoolIsRefusedAndAPinWaitsForItsWindow() public {
        _fork(FIXTURE_BLOCK);
        PoolKey memory key = IMontraHookFork(HOOK).poolKey(YOUNG_POOL);
        assertEq(keccak256(abi.encode(key)), YOUNG_POOL, "the hook knows the launch at the fixture's block");
        address coin = key.currency1;
        (uint256 stage, uint256 until) = _config(YOUNG_POOL);
        assertEq(stage, 0, "Below");
        assertEq(until, YOUNG_UNTIL);
        assertLt(block.timestamp, until, "inside its early-buy window");
        vm.expectRevert(abi.encodeWithSelector(IV4MarketFactory.NotGraduated.selector, coin, 0));
        v4.canonicalV4(coin);
        address oracle = roots.deployPoolOracle(key);
        registry.pinPool(coin, oracle);
        vm.expectRevert(abi.encodeWithSelector(IV4MarketFactory.EarlyBuyWindow.selector, until));
        v4.canonicalV4(coin);
        vm.warp(until);
        (PoolKey memory k, bool designated) = v4.canonicalV4(coin);
        assertEq(keccak256(abi.encode(k)), YOUNG_POOL);
        assertTrue(designated, "through the pin");
        _seed(k);
        IMarketApi m = _list(coin);
        assertEq(m.config().source, oracle, "listed at stage 0 through the pin");
    }

    /// Native HYPE only: a coin Montra launched against an ERC-20 has no HYPE launch pool on the hook.
    function test_aMontraPoolQuotedInAnErc20IsRefused() public {
        _fork(FIXTURE_BLOCK);
        PoolKey memory key = IMontraHookFork(HOOK).poolKey(ERC20_POOL);
        assertEq(keccak256(abi.encode(key)), ERC20_POOL);
        address quote = IMontraHookFork(HOOK).quoteOf(ERC20_POOL);
        assertTrue(quote != address(0), "quoted in an ERC-20");
        address coin = key.currency0 == quote ? key.currency1 : key.currency0;
        bytes32 hypeId = keccak256(abi.encode(Montra.launchKey(coin)));
        vm.expectRevert(abi.encodeWithSelector(IV4MarketFactory.HookNotRegistered.selector, hypeId));
        v4.canonicalV4(coin);
    }
}
