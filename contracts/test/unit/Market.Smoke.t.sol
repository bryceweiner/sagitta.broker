// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

contract MarketSmokeTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    function setUp() public {
        _deployCore();
        pool = _newPool(1000, 1024);
        m = _listPool(pool, true);
    }

    function test_seedAndRoundTrip() public {
        (uint256 up, uint256 down) = m.pots();
        assertEq(up, DUST);
        assertEq(down, DUST);
        assertEq(m.leverage(), 100);
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _pair(pool, 1000);
        IMarket.Progress memory p = _exec(m);
        assertEq(p.tickets, 2);
        assertGt(_shares(m, UP, alice), 0);
        assertGt(_shares(m, DOWN, bob), 0);
        assertTrue(_solvent(m));
        // a 1% move up: DOWN pays UP
        _warp(5);
        pool.swap(1100);
        _warp(1);
        pool.touch();
        vm.prank(carol);
        m.poke();
        (up, down) = m.pots();
        assertGt(up, down);
        uint256 sh = _shares(m, UP, alice);
        _redeem(m, alice, UP, sh);
        _pair(pool, 1100);
        uint256 before = alice.balance;
        _exec(m);
        assertGt(alice.balance, before);
        assertTrue(_solvent(m));
    }
}
