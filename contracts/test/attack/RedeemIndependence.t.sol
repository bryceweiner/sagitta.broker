// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {HostileReceiver} from "../mocks/MockRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {RequestableAggregatorMock, EACProxyMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice core.md v2 (e) and I18 on the real stack: no exit path calls the Registry or the BurnVault, so redemptions
///         survive both reverting outright; and a feed that only reverts still reaches the frozen NAV within MAX_WAIT.
contract RedeemIndependenceTest is CoreFixture {
    function setUp() public {
        _deployStack();
    }

    /// commitRedeem, every execution (redeems and the queued mint), claim, claimFor and reclaim succeed with the
    /// Registry and the BurnVault etched to revert after the commits; only collectFees, which pays the BurnVault,
    /// waits, and keeps the accrued burn.
    function test_redeemClaimReclaimWithRegistryAndBurnVaultEtched() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        _mint(m, carol, UP, 0.05 ether);
        HostileReceiver h = new HostileReceiver();
        uint256 hs = _shares(m, UP, alice) / 4;
        ISideToken up = _token(m, UP);
        vm.prank(alice);
        // the side token returns true or reverts
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        up.transfer(address(h), hs);
        // a DOWN redeem whose settlement will be quarantined (its token reverts at the burn), for reclaim
        uint256 qid = _redeem(m, bob, DOWN, _shares(m, DOWN, bob) / 4);

        vm.etch(address(core.registry), hex"fe");
        vm.etch(address(core.burnVault), hex"fe");

        // commits: an EOA's redeem, and a contract's whose push will fail into owed
        uint256 rid = _redeem(m, alice, UP, _shares(m, UP, alice) / 2);
        h.setMode(HostileReceiver.Mode.Revert, address(m));
        h.forward(address(m), 0, abi.encodeCall(IMarketApi.commitRedeem, (UP, hs, address(h), address(h))));
        // the DOWN token reverts for the next settlement only
        address down = address(_token(m, DOWN));
        bytes memory downCode = down.code;
        _pair(pool, 4);
        vm.etch(down, hex"fe");
        uint256 aliceBefore = alice.balance;
        _exec(m);
        vm.etch(down, downCode);

        assertGt(_shares(m, UP, carol), 0, "the queued mint filled without the Registry");
        assertGt(alice.balance, aliceBefore, "the redeem paid without the Registry or the BurnVault");
        assertEq(m.state().head, m.state().tail, "every ticket settled");
        assertGt(m.owed(address(h)), 0, "the refused push is owed");
        assertTrue(rid > qid);
        _claimsAndReclaimWithoutRegistry(m, h, qid);
    }

    function _claimsAndReclaimWithoutRegistry(IMarketApi m, HostileReceiver h, uint256 qid) internal {
        (address to,, uint256 stuck,) = m.stuckReturn(qid);
        assertEq(to, bob);
        assertGt(stuck, 0, "the reverting burn quarantined that redeem alone");
        // claim, claimFor and reclaim, still with the Registry and the BurnVault etched
        h.setMode(HostileReceiver.Mode.Accept, address(m));
        uint256 hOwed = m.owed(address(h));
        h.forward(address(m), 0, abi.encodeCall(IMarketApi.claim, (address(h))));
        assertEq(h.received(), hOwed);
        vm.prank(keeper);
        m.claimFor(keeper);
        uint256 bobShares = _shares(m, DOWN, bob);
        m.reclaim(qid);
        assertEq(_shares(m, DOWN, bob), bobShares + stuck, "reclaim returns the quarantined shares");
        // the one call that pays the BurnVault waits for it, and loses nothing
        uint256 accrued = m.state().accruedBurn;
        vm.expectRevert();
        m.collectFees();
        assertEq(m.state().accruedBurn, accrued);
        assertTrue(_solvent(m));
    }

    /// A Feed market keeps taking redeems while its proxy reverts (Feed commits read nothing), and the MAX_WAIT
    /// freeze turns the silence into one frozen NAV for every holder.
    function test_commitRedeemSucceedsWithRevertingFeed() public {
        (EACProxyMock proxy, RequestableAggregatorMock agg, bytes32 id) =
            _allowFeed("ETH", IMarket.FeedClass.Crypto, 3000e8);
        IMarketApi m = _listFeed(id);
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _round(agg, 3001e8, 61);
        _exec(m);
        assertTrue(m.isLive(UP) && m.isLive(DOWN));
        // the proxy now reverts every read (an access controller), and the Registry is gone too
        proxy.setFault(MockChainlinkProxy.Fault.Revert);
        vm.etch(address(core.registry), hex"fe");
        uint256 rid = _redeem(m, alice, UP, _shares(m, UP, alice));
        _warp(1 hours);
        _exec(m);
        assertEq(m.state().head, rid, "no reading: the redeem waits");
        _warp(MAX_WAIT);
        uint256 before = alice.balance;
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen), "MAX_WAIT turned the silence into a freeze");
        assertGt(alice.balance, before, "the redeem settled at the frozen NAV");
        // the other holder exits at the same frozen NAV (less the fee), with no minimum
        _redeem(m, bob, DOWN, _shares(m, DOWN, bob));
        _exec(m);
        assertEq(_shares(m, DOWN, bob), 0);
        assertTrue(_solvent(m));
    }

    /// I18's last clause on a Pool market: a pool that never writes again freezes Silent at MAX_WAIT, and a redeem
    /// committed before settles at the frozen NAV.
    function test_silentPoolReachesFrozenNav() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        _redeem(m, alice, UP, _shares(m, UP, alice));
        _warp(MAX_WAIT - 1);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        _warp(1);
        uint256 before = alice.balance;
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertGt(alice.balance, before);
        ISideToken up = _token(m, UP);
        assertEq(up.balanceOf(alice), 0);
    }
}
