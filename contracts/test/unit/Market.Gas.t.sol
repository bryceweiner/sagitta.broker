// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice GasMeter with value: what a call costs the frame that makes it (the CALL, the clone's DELEGATECALL and
///         everything the Market does), as a contract's first touch of the market in a transaction.
interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function totalSupply() external view returns (uint256);
}

contract ValueMeter {
    function measure(address target, uint256 value, bytes calldata data) external payable returns (uint256 used) {
        uint256 before = gasleft();
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        used = before - gasleft();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    receive() external payable {}
}

/// core.md v2 §13's table, measured on the mocks (cold, one call per transaction, no intrinsic or calldata gas).
/// The pool mock and the feed mock cost about what the canonical pool and an OCR2 aggregator cost per read.
contract MarketGasTest is MarketFixture {
    /// forge-config: default.isolate = true
    function test_gas() public {
        _deployCore();
        ValueMeter meter = new ValueMeter();
        vm.deal(address(meter), 100 ether);
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);

        // an idle commit that pays one merged move first
        _warp(5);
        pool.swap(100);
        _warp(1);
        pool.touch();
        _snap("commitMint_idlePaysNewest", meter.measure(address(m), 0.1 ether, _mintCall(address(meter))));
        _snap("commitMint_intoWaitingQueue", meter.measure(address(m), 0.1 ether, _mintCall(address(meter))));
        uint256 sh = _shares(m, UP, alice) / 4;
        address up = m.config().upToken;
        vm.prank(alice);
        // the side token returns true or reverts
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        IERC20Min(up).transfer(address(meter), sh);
        bytes memory redeem = abi.encodeCall(IMarketApi.commitRedeem, (UP, sh, address(meter), address(0)));
        _snap("commitRedeem_intoWaitingQueue", meter.measure(address(m), 0, redeem));
        _snap("poke_pendingHead", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.poke, ())));
        _pair(pool, 100);
        bytes memory exec = abi.encodeCall(IMarketApi.execute, (64, keeper));
        _snap("execute_onePair_twoMintsOneRedeem", meter.measure(address(m), 0, exec));
        _snap("poke_idleNothingNew", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.poke, ())));
        _warp(5);
        pool.swap(150);
        _warp(1);
        pool.touch();
        _snap("poke_idlePaysMove", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.poke, ())));
        for (uint256 i; i < 8; ++i) {
            meter.measure(address(m), 0.01 ether, _mintCall(address(meter)));
        }
        _pair(pool, 150);
        bytes memory execToMeter = abi.encodeCall(IMarketApi.execute, (64, address(meter)));
        _snap("execute_onePair_eightMints", meter.measure(address(m), 0, execToMeter));
        _snap("claim", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.claim, (address(meter)))));
        vm.prank(keeper);
        m.claim(keeper);
        _snap("collectFees", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.collectFees, ())));
        _snap("donate", meter.measure(address(m), 0.01 ether, abi.encodeCall(IMarketApi.donate, (UP))));
        registry.setRetired(address(m), true);
        _snap("retire", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.retire, ())));
        _snap("needsWork", meter.measure(address(m), 0, abi.encodeCall(IMarketApi.needsWork, ())));
        _gasSecure(meter);
        _gasSunset(meter);
        _gasFeed(meter);
        _gasEpochs(meter);
    }

    /// Fix round 4 (epochs, core.md §5.12): the execute whose one mint rolls its side (the outer frame deploys and
    /// binds the epoch-1 token, the settlement writes the pool), then a convert of epoch-0 tokens, and an epoch-0
    /// redeem's commit and execute (one conversion hop inside the settlement).
    function _gasEpochs(ValueMeter meter) internal {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        address up0 = m.config().upToken;
        // UP crafted at 1,000 units below the bound, its pot unchanged; alice's epoch-0 balance (and the token's
        // supply) raised to match, so I3 holds and her tokens are a real share of the side
        (uint256 upPot,) = m.pots();
        uint256 bound_ = (uint256(1) << 127) - 1_000;
        uint256 extra = bound_ - IERC20Min(up0).totalSupply();
        deal(up0, alice, _shares(m, UP, alice) + extra, true);
        vm.store(address(m), bytes32(0), bytes32(upPot | bound_ << 96));
        uint256 sh = _shares(m, UP, alice);
        _mint(m, carol, UP, 0.1 ether);
        _pair(pool, 0);
        bytes memory exec = abi.encodeCall(IMarketApi.execute, (64, keeper));
        _snap("execute_oneMintRollsItsSide", meter.measure(address(m), 0, exec));
        (uint256 e,) = m.epoch(UP);
        assertEq(e, 1);
        vm.prank(alice);
        // the side token returns true or reverts
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        IERC20Min(up0).transfer(address(meter), sh / 2);
        bytes memory conv = abi.encodeCall(IMarketApi.convert, (UP, 0, sh / 4));
        _snap("convert_oneHop", meter.measure(address(m), 0, conv));
        bytes memory redeemOld =
            abi.encodeCall(IMarketApi.commitRedeemEpoch, (UP, 0, sh / 4, address(meter), address(0)));
        _snap("commitRedeemEpoch_oneHop", meter.measure(address(m), 0, redeemOld));
        _pair(pool, 0);
        _snap("execute_oneOldEpochRedeem", meter.measure(address(m), 0, exec));
    }

    /// Fix round 3: a Sunset commit behind a pre-latch mint still Pending at retire(), once its pair and the freeze
    /// pair are both stored: it secures the pre-latch barrier (one _secure pass) and the freeze pair (one more
    /// maturing read and store).
    function _gasSunset(ValueMeter meter) internal {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        uint256 t = _mint(m, carol, UP, 0.1 ether);
        registry.setRetired(address(m), true);
        _warp(1);
        m.retire();
        _pair(pool, 40);
        _warp(1);
        uint256 sh = _shares(m, UP, alice) / 4;
        address up = m.config().upToken;
        vm.prank(alice);
        // the side token returns true or reverts
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        IERC20Min(up).transfer(address(meter), sh);
        bytes memory redeem = abi.encodeCall(IMarketApi.commitRedeem, (UP, sh, address(meter), address(0)));
        _snap("commitRedeem_sunsetSecuresBarrierAndFreeze", meter.measure(address(m), 0, redeem));
        // both were stored: the pre-latch barrier's pair at its id, the freeze pair at FREEZE_KEY (slot 12)
        assertTrue(vm.load(address(m), keccak256(abi.encode(t, uint256(12)))) != 0);
        assertTrue(vm.load(address(m), keccak256(abi.encode(type(uint256).max, uint256(12)))) != 0);
    }

    /// Fix round 2: a commit behind a lost run of 32 tickets jumps it with one binary search (6 probes) and secures the
    /// Ready barrier behind it, on an 8-slot ring.
    function _gasLostRun(ValueMeter meter) internal {
        V3PoolMock pool = _newPool(0, 8);
        IMarketApi m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        _warp(1);
        for (uint256 i; i < 32; ++i) {
            _mint(m, carol, UP, 0.001 ether);
        }
        _warp(1);
        pool.touch();
        _mint(m, carol, UP, 0.001 ether);
        for (uint256 i; i < 7; ++i) {
            _warp(1);
            pool.touch();
        }
        _warp(1);
        _snap("commitMint_jumpsLostRunAndSecures", meter.measure(address(m), 0.1 ether, _mintCall(address(meter))));
    }

    /// A commit into a waiting queue whose head's pair is already stored: it secures that reading (fix round).
    function _gasSecure(ValueMeter meter) internal {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        _mint(m, carol, UP, 0.1 ether);
        _pair(pool, 40);
        _warp(1);
        _snap("commitMint_securesBarrier", meter.measure(address(m), 0.1 ether, _mintCall(address(meter))));
        _gasLostRun(meter);
    }

    /// Feed: a commit, one round with a ticket on it, then ten rounds in one poke.
    function _gasFeed(ValueMeter meter) internal {
        bytes memory exec = abi.encodeCall(IMarketApi.execute, (64, keeper));
        (MockChainlinkProxy proxy, MockAggregator agg) = _newFeed(2_000e8);
        IMarketApi f = _listFeed(proxy, IMarket.FeedClass.Crypto);
        _snap("feed_commitMint", meter.measure(address(f), 0.1 ether, _mintCall(address(meter))));
        _warp(61);
        agg.setRound(2, 2_001e8, block.timestamp, block.timestamp);
        _snap("feed_execute_oneRoundOneMint", meter.measure(address(f), 0, exec));
        for (uint256 i; i < 10; ++i) {
            _warp(30);
            // casting to 'int256' is safe because i < 10
            // forge-lint: disable-next-line(unsafe-typecast)
            agg.setRound(3 + i, 2_001e8 + int256(i + 1) * 1e6, block.timestamp, block.timestamp);
        }
        _snap("feed_poke_tenRounds", meter.measure(address(f), 0, abi.encodeCall(IMarketApi.poke, ())));
    }

    function _mintCall(address who) internal pure returns (bytes memory) {
        return abi.encodeCall(IMarketApi.commitMint, (UP, who, address(0), address(0)));
    }

    function _snap(string memory name, uint256 used) internal {
        vm.snapshotValue("Market", name, used);
    }
}
