// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibClone} from "solady/utils/LibClone.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {Market} from "../../src/core/Market.sol";
import {MarketExec} from "../../src/core/MarketExec.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";

/// @notice A stand-in implementation for a clone: every call goes to the real MarketCommit facet, and its own
///         facets(), which the Market reads by a plain staticcall, answers as REPLY says. All its state is immutable,
///         so the delegatecalled half reads nothing of the clone's storage.
contract RouterStub {
    enum Reply {
        // the four facets, as a router answers
        Facets,
        Revert,
        // three words
        Short,
        // five words
        Long,
        // four words, the first with bits above an address set
        Dirty,
        // burns all the gas it is given
        BurnGas
    }

    Reply internal immutable REPLY;
    address internal immutable EXEC;
    address internal immutable COMMIT;
    address internal immutable SETTLE;
    address internal immutable MISC;

    constructor(Reply r, address exec, address commit, address settle, address misc) {
        (REPLY, EXEC, COMMIT, SETTLE, MISC) = (r, exec, commit, settle, misc);
    }

    function facets() external view returns (address, address, address, address) {
        Reply r = REPLY;
        if (r == Reply.Revert) revert("no facets");
        if (r == Reply.BurnGas) {
            while (true) {}
        }
        if (r == Reply.Short || r == Reply.Long || r == Reply.Dirty) {
            (address e, address c, address s, address m) = (EXEC, COMMIT, SETTLE, MISC);
            // the reply over memory from 0: it returns at once, so no Solidity memory is read after it
            assembly {
                mstore(0x00, e)
                mstore(0x20, c)
                mstore(0x40, s)
                mstore(0x60, m)
                mstore(0x80, m)
                let size := 0x80
                if eq(r, 2) { size := 0x60 }
                if eq(r, 3) { size := 0xa0 }
                if eq(r, 4) { mstore(0x00, or(e, shl(200, 1))) }
                return(0x00, size)
            }
        }
        return (EXEC, COMMIT, SETTLE, MISC);
    }

    fallback() external payable {
        address c = COMMIT;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), c, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }

    receive() external payable {
        revert();
    }
}

/// @notice The router with its selector table exposed.
contract MarketRouterHarness is Market {
    constructor(address exec, address commit, address settle, address misc) Market(exec, commit, settle, misc) {}

    function route(bytes4 s) external view returns (address facet, bool cloneOnly) {
        return _route(s);
    }
}

/// @notice Refuses ETH until armed (so its first push is owed); once armed, its receive() calls into each of the four
///         facets and records each revert's selector.
contract FacetReentrant {
    IMarketApi internal immutable M;
    bool public armed;
    bytes4[5] public got;

    constructor(IMarketApi m) {
        M = m;
    }

    function arm() external {
        armed = true;
    }

    function forward(bytes calldata data) external {
        (bool ok,) = address(M).call(data);
        require(ok, "forward");
    }

    receive() external payable {
        require(armed, "refused");
        IMarket.SettleTerms memory terms = IMarket.SettleTerms(IMarket.SettleMode.Normal, address(this), true);
        bytes[5] memory calls = [
            abi.encodeCall(IMarketApi.poke, ()),
            abi.encodeCall(IMarketApi.donate, (IMarket.Side.Up)),
            abi.encodeCall(IMarketApi.claim, (address(this))),
            abi.encodeCall(IMarketApi.pots, ()),
            abi.encodeCall(IMarketApi.settleTicket, (0, terms))
        ];
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = address(M).call(calls[i]);
            require(!ok && ret.length >= 4, "a call got in");
            // casting to 'bytes4' is intended: the revert's selector
            // forge-lint: disable-next-line(unsafe-typecast)
            got[i] = bytes4(ret);
        }
    }
}

/// @notice The Market's split (docs/decisions.md, "The Market split"): the router sends each of IMarketApi's 38
///         selectors to the facet that holds it, guards the onlyClone ones on itself as the unsplit implementation
///         did, and refuses any other selector and plain transfers. The rest of the suite runs every market through
///         the router, so the behaviour is checked there; these pin the table and the edges.
contract MarketRouterTest is MarketFixture {
    address internal exec;
    address internal commit;
    address internal settle;
    address internal misc;
    IMarketApi internal m;

    function setUp() public {
        _deployCore();
        (exec, commit, settle, misc) = Market(payable(address(impl))).facets();
        (MockChainlinkProxy proxy,) = _newFeed(3000e8);
        m = _listFeed(proxy, IMarket.FeedClass.Crypto);
    }

    function _cloneOnly() internal pure returns (bytes4[13] memory s) {
        s = [
            IMarketApi.execute.selector,
            IMarketApi.poke.selector,
            IMarketApi.commitMint.selector,
            IMarketApi.commitRedeem.selector,
            IMarketApi.commitRedeemEpoch.selector,
            IMarketApi.donate.selector,
            IMarketApi.seed.selector,
            IMarketApi.convert.selector,
            IMarketApi.reclaim.selector,
            IMarketApi.retire.selector,
            IMarketApi.claim.selector,
            IMarketApi.claimFor.selector,
            IMarketApi.collectFees.selector
        ];
    }

    function _anywhere() internal pure returns (bytes4[25] memory s) {
        s = [
            IMarketApi.needsWork.selector,
            IMarketApi.params.selector,
            IMarketApi.settleTicket.selector,
            IMarketApi.pots.selector,
            IMarketApi.nav.selector,
            IMarketApi.isLive.selector,
            IMarketApi.leverage.selector,
            IMarketApi.previewMint.selector,
            IMarketApi.previewRedeem.selector,
            IMarketApi.ticket.selector,
            IMarketApi.tickets.selector,
            IMarketApi.matured.selector,
            IMarketApi.stuckReturn.selector,
            IMarketApi.status.selector,
            IMarketApi.freezeDue.selector,
            IMarketApi.queue.selector,
            IMarketApi.config.selector,
            IMarketApi.state.selector,
            IMarketApi.owed.selector,
            IMarketApi.referrerOf.selector,
            IMarketApi.accountSnapshot.selector,
            IMarketApi.liabilities.selector,
            IMarketApi.epoch.selector,
            IMarketApi.epochInfo.selector,
            IMarketApi.previewConvert.selector
        ];
    }

    /// @dev Whether the 4 bytes of `s` occur in `code` (a dispatcher pushes each selector it answers).
    function _holds(address facet, bytes4 s) internal view returns (bool) {
        bytes memory c = facet.code;
        for (uint256 i; i + 4 <= c.length; ++i) {
            if (c[i] == s[0] && c[i + 1] == s[1] && c[i + 2] == s[2] && c[i + 3] == s[3]) return true;
        }
        return false;
    }

    function test_theTableSendsEverySelectorToTheFacetHoldingIt() public {
        MarketRouterHarness r = new MarketRouterHarness(exec, commit, settle, misc);
        bytes4[13] memory a = _cloneOnly();
        bytes4[25] memory b = _anywhere();
        for (uint256 i; i < a.length; ++i) {
            (address f, bool cloneOnly) = r.route(a[i]);
            assertTrue(f != address(0) && cloneOnly, "an onlyClone selector routes, guarded");
            assertTrue(_holds(f, a[i]), "its facet holds it");
        }
        for (uint256 i; i < b.length; ++i) {
            (address f, bool cloneOnly) = r.route(b[i]);
            assertTrue(f != address(0) && !cloneOnly, "a view, params or settleTicket routes, unguarded");
            assertTrue(_holds(f, b[i]), "its facet holds it");
        }
        (address none,) = r.route(Market.facets.selector);
        assertEq(none, address(0), "facets() is the router's own");
        (none,) = r.route(bytes4(0xdeadbeef));
        assertEq(none, address(0));
        // the expected facet for one selector of each group
        (address f1,) = r.route(IMarketApi.execute.selector);
        (address f2,) = r.route(IMarketApi.commitMint.selector);
        (address f3,) = r.route(IMarketApi.state.selector);
        (address f4,) = r.route(IMarketApi.convert.selector);
        assertEq(abi.encode(f1, f2, f3, f4), abi.encode(exec, commit, settle, misc));
    }

    function test_onTheImplementationTheGuardedSelectorsRevertAndTheViewsAnswer() public {
        bytes4[13] memory a = _cloneOnly();
        for (uint256 i; i < a.length; ++i) {
            (bool ok, bytes memory ret) = address(impl).call(abi.encodePacked(a[i], new bytes(256)));
            assertFalse(ok);
            // casting to 'bytes4' is intended: the revert's selector
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(ret), IMarket.NotClone.selector, "the implementation is no market");
        }
        // a view answers on the implementation (clone args, such as leverage(), mean something on a clone only)
        assertEq(impl.params().dust, DUST);
        impl.leverage();
        assertEq(m.leverage(), 100);
    }

    function test_aFacetCalledDirectlyIsNoMarketEither() public {
        vm.expectRevert(IMarket.NotClone.selector);
        IMarketApi(exec).poke();
    }

    function test_anUnknownSelectorAndAPlainTransferRevertWithNoData() public {
        (bool ok, bytes memory ret) = address(m).call(abi.encodeWithSelector(0xdeadbeef));
        assertFalse(ok);
        assertEq(ret.length, 0);
        (ok, ret) = address(m).call{value: 1 ether}("");
        assertFalse(ok);
        assertEq(ret.length, 0);
    }

    function test_theRouterRefusesFacetsWithOtherParameters() public {
        address other =
            address(new MarketExec(address(registry), address(burnVault), address(weth), DUST, V, A, MIN_LIVE, 2e14));
        vm.expectRevert(IMarket.BadParams.selector);
        new Market(other, commit, settle, misc);
    }

    function test_theRouterIsNeverAPayee() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, address(impl)));
        m.commitMint{value: 1 ether}(UP, address(impl), address(0), address(0));
    }

    /// E2 review (C1c): none of the Market's code is ever a payee. The router and each of its four facets is refused
    /// as a recipient, refundTo, claim destination or explicit beneficiary, and never binds as referrer: no facet has a
    /// receive(), so a push to one would stay owed for good, and shares minted to one could never move.
    function test_noFacetAndNotTheRouterIsEverAPayee() public {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi pm = _listPool(pool, true);
        _openBoth(pm, pool, 1 ether);
        assertGt(pm.owed(keeper), 0, "the keeper is owed its bounty, so its claim reaches the check");
        uint256 sh = _shares(pm, UP, alice) / 8;
        address[5] memory code = [address(impl), exec, commit, settle, misc];
        for (uint256 i; i < code.length; ++i) {
            address b = code[i];
            bytes memory refused = abi.encodeWithSelector(IMarket.BadRecipient.selector, b);
            vm.prank(alice);
            vm.expectRevert(refused);
            pm.commitMint{value: MIN_MINT}(UP, b, address(0), address(0));
            vm.prank(alice);
            vm.expectRevert(refused);
            pm.commitMint{value: MIN_MINT}(UP, alice, address(0), b);
            vm.prank(alice);
            vm.expectRevert(refused);
            pm.commitRedeem(UP, sh, b, address(0));
            vm.prank(alice);
            vm.expectRevert(refused);
            pm.commitRedeem(UP, sh, alice, b);
            vm.prank(alice);
            vm.expectRevert(refused);
            pm.commitRedeemEpoch(UP, 0, sh, alice, b);
            vm.prank(keeper);
            vm.expectRevert(refused);
            pm.execute(64, b);
            vm.prank(keeper);
            vm.expectRevert(refused);
            pm.claim(b);
            // a refused referrer never binds
            vm.prank(carol);
            pm.commitMint{value: MIN_MINT}(UP, carol, b, address(0));
            assertEq(pm.referrerOf(carol), address(0), "a facet bound as referrer");
        }
        _pair(pool, 0);
        _exec(pm);
        assertTrue(_solvent(pm));
    }

    /// C1c: the code set is read once per call, however many accounts the call checks: four calls, seven accounts
    /// (a mint's recipient, refundTo and referrer, a redeem's recipient and refundTo, an execute's beneficiary and a
    /// claim's destination), four staticcalls of the router's facets().
    function test_eachCallReadsTheCodeSetOnce() public {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi pm = _listPool(pool, true);
        _openBoth(pm, pool, 1 ether);
        uint256 sh = _shares(pm, UP, alice) / 4;
        vm.expectCall(address(impl), abi.encodeWithSelector(Market.facets.selector), 4);
        vm.prank(carol);
        pm.commitMint{value: MIN_MINT}(UP, carol, bob, alice);
        vm.prank(alice);
        pm.commitRedeem(UP, sh, alice, bob);
        _pair(pool, 0);
        vm.prank(keeper);
        pm.execute(64, keeper);
        vm.prank(keeper);
        pm.claim(keeper);
    }

    /// C1c: only a router's own reply counts, four clean address words. A clone of anything else (never a listed
    /// market) refuses every payee: the reply reverts, is short or long, carries bits above an address, or burns the
    /// read's gas. With a router's reply the payee is accepted, and the router answering is refused itself.
    function test_onlyARoutersReplyCountsAsTheCodeSet() public {
        (MockChainlinkProxy proxy,) = _newFeed(3000e8);
        for (uint256 i; i < 6; ++i) {
            RouterStub stub = new RouterStub(RouterStub.Reply(i), exec, commit, settle, misc);
            IMarket.Config memory c = _config(IMarket.MarketKind.Feed, address(proxy), true, IMarket.FeedClass.Crypto);
            IMarketApi clone = IMarketApi(LibClone.clone(address(stub), MarketArgs.encode(c, 100)));
            clone.seed{value: 2 * DUST}();
            if (RouterStub.Reply(i) == RouterStub.Reply.Facets) {
                vm.prank(alice);
                clone.commitMint{value: MIN_MINT}(UP, alice, address(0), address(0));
                vm.prank(alice);
                vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, address(stub)));
                clone.commitMint{value: MIN_MINT}(UP, address(stub), address(0), address(0));
            } else {
                vm.prank(alice);
                vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, alice));
                clone.commitMint{value: MIN_MINT}(UP, alice, address(0), address(0));
            }
        }
    }

    /// C1c: the router answers facets() within a fifth of the read's cap (MarketCore.FACETS_GAS, 10,000): it returns
    /// four immutables.
    function test_theFacetsReadIsFarBelowItsCap() public view {
        (bool ok, bytes memory r) = address(impl).staticcall{gas: 2_000}(abi.encodeWithSelector(Market.facets.selector));
        assertTrue(ok && r.length == 128);
    }

    /// C1c: a call too starved to read the code set reverts InsufficientGas before any check, so starving it can never
    /// turn a refusal into an acceptance or the reverse.
    function test_aCallTooStarvedToReadTheCodeSetReverts() public {
        vm.prank(alice);
        (bool ok, bytes memory ret) = address(m).call{value: MIN_MINT, gas: 45_000}(
            abi.encodeCall(IMarketApi.commitMint, (UP, alice, address(0), address(0)))
        );
        assertFalse(ok);
        // casting to 'bytes4' is intended: the revert's selector
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IMarket.InsufficientGas.selector);
    }

    /// The facets run in the clone's frame, so one transient lock covers them all: inside a claim's payout (the MISC
    /// facet holding the lock) poke (EXEC), donate (COMMIT), claim (MISC) and the view pots (SETTLE) revert
    /// Reentrancy(), and settleTicket refuses any caller but the market itself. Every settlement in the suite is
    /// the self-call the other way: clone, router, SETTLE facet, under the lock EXEC took.
    function test_oneLockCoversEveryFacet() public {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi pm = _listPool(pool, true);
        _openBoth(pm, pool, 1 ether);
        FacetReentrant r = new FacetReentrant(pm);
        ISideToken down = _token(pm, DOWN);
        uint256 sh = down.balanceOf(bob) / 2;
        vm.prank(bob);
        // the side token returns true or reverts
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        down.transfer(address(r), sh);
        r.forward(abi.encodeCall(IMarketApi.commitRedeem, (DOWN, sh, address(r), address(0))));
        _pair(pool, 0);
        _exec(pm);
        uint256 owedNow = pm.owed(address(r));
        assertGt(owedNow, 0, "the refused push is owed");
        r.arm();
        r.forward(abi.encodeCall(IMarketApi.claim, (address(r))));
        assertEq(address(r).balance, owedNow, "the claim paid, every call from inside it refused");
        bytes4 lock = ReentrancyGuardTransient.Reentrancy.selector;
        assertEq(abi.encode(r.got(0), r.got(1), r.got(2), r.got(3)), abi.encode(lock, lock, lock, lock));
        assertEq(r.got(4), IMarket.NotSelf.selector);
    }
}
