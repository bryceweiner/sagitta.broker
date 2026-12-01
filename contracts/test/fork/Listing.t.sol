// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Registry} from "../../src/core/Registry.sol";
import {MarketFactory} from "../../src/core/MarketFactory.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IFactoryBase} from "../../src/interfaces/IMarketFactory.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {IUniswapV3PoolOracle} from "../../src/interfaces/IExternal.sol";
import {RhAddresses} from "../utils/RhAddresses.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {deployMarket} from "../utils/MarketImpl.sol";

/// @notice The pool listing rules against the live chain (core.md v2 §10 fork/Listing.t.sol, I24): a Registry and a
///         version-1 factory deployed on a fork with the real V3 factory, WETH and StockFactory, and the real Market,
///         whose seed() reads the real pool. These tests need the network and skip unless FORK=1 and RH_RPC_URL are
///         set:
///             FORK=1 RH_RPC_URL=<node> forge test --match-path 'test/fork/*'
///         They hold the dormant Pool path (no Elysium market uses it). The feed listings of the real ETH/USD and
///         wstETH/stETH proxies are dropped (E3 fix round 4, docs/port-map.md): a chain-4663 Chainlink proxy answers
///         answeredInRound in the fifth reply word, which the flag reader refuses by design (docs/decisions.md,
///         "Flags"), so such a market could never seed.
/// @dev Read-only against the chain: deployments and listings change local fork state only.
contract ListingForkTest is Test {
    uint256 internal constant HEAD_LAG = 5;
    address internal constant TIMELOCK = address(0x7111E10C);
    address internal constant BURN_VAULT = address(0xB022);
    address internal constant LISTER = address(0x115732);
    uint256 internal constant SEED = 2e9;

    bool internal live;
    Registry internal registry;
    MarketFactory internal factory;
    uint256 internal saltNonce;

    function setUp() public {
        live = vm.envOr("FORK", false);
        if (!live) return;
        string memory url = vm.rpcUrl("rh");
        vm.createSelectFork(url, _uint(vm.rpc(url, "eth_blockNumber", "[]")) - HEAD_LAG);
        registry = new Registry(
            TIMELOCK, RhAddresses.WETH, BURN_VAULT, RhAddresses.CHAINLINK_PROXY_OWNER, address(0), address(this)
        );
        IMarketApi impl =
            deployMarket(address(registry), BURN_VAULT, RhAddresses.WETH, SEED / 2, SEED / 2, SEED / 2, 1e12, 1e14);
        factory = new MarketFactory(
            1,
            address(registry),
            address(impl),
            RhAddresses.V3_FACTORY,
            RhAddresses.WETH,
            RhAddresses.STOCK_FACTORY,
            SEED
        );
        vm.prank(TIMELOCK);
        registry.addVersion(address(factory));
        registry.seal();
        vm.deal(LISTER, 1 ether);
    }

    modifier onlyLive() {
        if (!live) vm.skip(true, "needs the network: set FORK=1 and RH_RPC_URL");
        _;
    }

    function test_fork_wethRefused() public onlyLive {
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.BadCoin.selector, RhAddresses.WETH));
        factory.createPoolMarket{value: SEED}(RhAddresses.WETH, 500, _salt(), _salt());
    }

    /// NVDA answers uid() and the StockFactory maps that uid back to NVDA.
    function test_fork_stockTokenRefused() public onlyLive {
        assertTrue(factory.isStockToken(RhAddresses.NVDA));
        assertFalse(factory.isStockToken(RhAddresses.PONS));
        assertFalse(factory.isStockToken(RhAddresses.WETH));
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.StockToken.selector, RhAddresses.NVDA));
        factory.createPoolMarket{value: SEED}(RhAddresses.NVDA, 3000, _salt(), _salt());
    }

    /// PONS names its 1% launch pool through liquidityPool(): the designation binds, and the listing seeds from it.
    function test_fork_ponsCoinMustUseLiquidityPool() public onlyLive {
        (address pool, bool designated) = factory.canonicalPool(RhAddresses.PONS, 3000);
        assertEq(pool, RhAddresses.PONS_WETH_POOL);
        assertTrue(designated);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.NotCanonical.selector, RhAddresses.PONS_WETH_POOL));
        factory.createPoolMarket{value: SEED}(RhAddresses.PONS, 3000, _salt(), _salt());
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        (address m, address up, address down) = factory.createPoolMarket{value: SEED}(RhAddresses.PONS, 10_000, a, b);
        IMarket.Config memory cfg = IMarketApi(m).config();
        assertEq(cfg.source, RhAddresses.PONS_WETH_POOL);
        assertEq(cfg.coin, RhAddresses.PONS);
        assertEq(cfg.upOnRise, RhAddresses.PONS < RhAddresses.WETH);
        assertGt(IMarketApi(m).state().lastObs, 0, "seeded");
        assertEq(registry.listingNonce(ListingLib.coinKey(RhAddresses.PONS)), 1);
        assertTrue(registry.coinBlocked(up) && registry.coinBlocked(down));
        assertGt(bytes(ISideToken(up).symbol()).length, 2);
        (,,,, uint16 next,,) = IUniswapV3PoolOracle(RhAddresses.PONS_WETH_POOL).slot0();
        assertGe(next, factory.minCardinality());
    }

    function _salt() internal returns (bytes32) {
        return bytes32(++saltNonce);
    }

    function _uint(bytes memory data) internal pure returns (uint256 out) {
        for (uint256 i; i < data.length; ++i) {
            out = (out << 8) | uint8(data[i]);
        }
    }
}
