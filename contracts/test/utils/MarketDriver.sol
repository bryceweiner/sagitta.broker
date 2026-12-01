// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice Drives a real Market on the mock sources (V3PoolMock, MockChainlinkProxy and its subclasses) the way
///         governance and the chain do, for the Registry and factory suites that need a lock holder in a given status.
abstract contract MarketDriver is CommonBase {
    uint256 private constant _FEED_LAG = 60;

    /// @notice Sunset (through `timelock`, unless the market's Registry already retires it), retire(), one reading
    ///         after the latch, and a poke: the D-67 freeze, Frozen(Retired).
    function _driveFrozen(address market, address timelock) internal {
        IMarketApi m = IMarketApi(market);
        if (m.status() == IMarket.Status.Frozen) return;
        if (m.status() == IMarket.Status.Active) _driveSunset(market, timelock);
        _readingAfterNow(m);
        m.poke();
        require(m.status() == IMarket.Status.Frozen, "MarketDriver: not frozen");
    }

    /// @notice Sunset through the market's own Registry (unless it already retires the market), then retire().
    function _driveSunset(address market, address timelock) internal {
        IMarketApi m = IMarketApi(market);
        IRegistry r = IRegistry(m.params().registry);
        if (!r.isRetired(market)) {
            vm.prank(timelock);
            r.sunsetMarket(market);
        }
        m.retire();
    }

    /// @notice A reading whose time is after now: for a Pool, writes at now + 1 and now + 2 (the pair (a, b) with
    ///         a.ts > now); for a Feed, a new round (a different answer) observed more than FEED_LAG from now.
    function _readingAfterNow(IMarketApi m) internal {
        IMarket.Config memory c = m.config();
        if (c.kind == IMarket.MarketKind.Pool) {
            vm.warp(block.timestamp + 1);
            V3PoolMock(c.source).touch();
            vm.warp(block.timestamp + 1);
            V3PoolMock(c.source).touch();
        } else {
            MockChainlinkProxy p = MockChainlinkProxy(c.source);
            MockAggregator agg = MockAggregator(p.phaseAggregators(p.phaseId()));
            vm.warp(block.timestamp + _FEED_LAG + 2);
            (, int256 answer,,,) = agg.latestRoundData();
            agg.setRound(agg.latestRound() + 1, answer + 1, block.timestamp, block.timestamp);
        }
    }
}
