// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {HostileReceiver, MockRegistry} from "../mocks/MockRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// Records the gas its receive() starts with; refuses ETH while `refuse` is set (so its first push is owed).
contract GasProbe {
    uint256 public seen;
    bool public refuse = true;

    function setRefuse(bool r) external {
        refuse = r;
    }

    function forward(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        require(ok, "forward");
        return ret;
    }

    receive() external payable {
        uint256 g = gasleft();
        require(!refuse, "refused");
        seen = g;
    }
}

/// core.md v2 §5.6-§5.9: settlement isolation and quarantine (I27, I33), pushes and owed (D-7), claims (D-13), the
/// executor bounty (I26, D-43), collectFees to the BurnVault only (I17), reentrancy and read-only reentrancy (I28),
/// and governance stopping at the commit (I18, I19).
contract MarketExecuteTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;
    HostileReceiver internal hostile;

    function setUp() public {
        _deployCore();
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        hostile = new HostileReceiver();
        vm.deal(address(hostile), 10 ether);
    }

    // ───────────────────────────── bounty ─────────────────────────────

    /// min(execBountyCap, the ticket's 10% share), credited once per call; the rest of the share accrues to burn.
    function test_executorBountyCappedAndCredited() public {
        _mint(m, carol, UP, 10 ether); // share 0.04 ETH: capped
        _mint(m, carol, DOWN, MIN_MINT); // share 4e12: paid whole
        _pair(pool, 0);
        uint256 burn0 = m.state().accruedBurn;
        address payee = makeAddr("payee");
        vm.expectEmit(true, false, true, true, address(m));
        emit IMarket.Credited(payee, 0, IMarket.CreditReason.Executor, BOUNTY_CAP + FeeMath.feeOf(MIN_MINT) / 10);
        vm.prank(keeper);
        m.execute(64, payee);
        uint256 bigFee = FeeMath.feeOf(10 ether);
        uint256 smallFee = FeeMath.feeOf(MIN_MINT);
        assertEq(m.owed(payee), BOUNTY_CAP + smallFee / 10);
        assertEq(m.state().accruedBurn - burn0, bigFee * 3 / 10 + (bigFee / 10 - BOUNTY_CAP) + smallFee * 3 / 10);
    }

    /// An implicit rejected beneficiary (Multicall3 as caller) forfeits the bounty to burn; an explicit one reverts.
    function test_bountyNotCapturableViaMulticall3() public {
        _mint(m, carol, UP, 1 ether);
        _pair(pool, 0);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, MULTICALL3));
        m.execute(64, MULTICALL3);
        uint256 burn0 = m.state().accruedBurn;
        vm.prank(MULTICALL3);
        m.poke();
        assertEq(m.owed(MULTICALL3), 0);
        uint256 fee = FeeMath.feeOf(1 ether);
        assertEq(m.state().accruedBurn - burn0, fee * 3 / 10 + fee / 10);
    }

    // ───────────────────────────── pushes, owed, claims ─────────────────────────────

    /// A push the recipient refuses, or whose stipend it burns, is owed instead; nothing blocks the queue.
    function test_failedPushCreditsOwed() public {
        hostile.setMode(HostileReceiver.Mode.Revert, address(m));
        _redeemFor(address(hostile), bob);
        hostile.setMode(HostileReceiver.Mode.BurnGas, address(m));
        _pair(pool, 0);
        _exec(m);
        uint256 owedNow = m.owed(address(hostile));
        assertGt(owedNow, 0);
        assertTrue(_solvent(m));
        // the recipient claims it elsewhere
        address sink = makeAddr("sink");
        hostile.forward(address(m), 0, abi.encodeCall(IMarketApi.claim, (sink)));
        assertEq(sink.balance, owedNow);
        assertEq(m.owed(address(hostile)), 0);
    }

    /// The market's views revert inside every one of its calls, so a receive() that reads one fails into owed.
    function test_viewReadingReceiveFailsIntoOwed() public {
        hostile.setMode(HostileReceiver.Mode.ReadView, address(m));
        _redeemFor(address(hostile), bob);
        _pair(pool, 0);
        _exec(m);
        assertGt(m.owed(address(hostile)), 0);
        assertEq(hostile.received(), 0);
        // a full-gas claim to it reverts for the same reason (Reentrancy() from the view)
        hostile.setMode(HostileReceiver.Mode.ReadView, address(m));
        vm.expectRevert();
        hostile.forward(address(m), 0, abi.encodeCall(IMarketApi.claim, (address(hostile))));
    }

    /// One transient lock covers every mutating function: a receive() that pokes back reverts (I28).
    function test_reentryReverts() public {
        hostile.setMode(HostileReceiver.Mode.Reenter, address(m));
        _redeemFor(address(hostile), bob);
        _pair(pool, 0);
        _exec(m);
        uint256 owedNow = m.owed(address(hostile));
        assertGt(owedNow, 0);
        vm.expectRevert();
        hostile.forward(address(m), 0, abi.encodeCall(IMarketApi.claim, (address(hostile))));
        // settleTicket is this market's alone, and only under its own lock
        IMarket.SettleTerms memory terms = IMarket.SettleTerms(IMarket.SettleMode.Normal, keeper, true);
        vm.expectRevert(abi.encodeWithSelector(IMarket.NotSelf.selector, address(this)));
        m.settleTicket(0, terms);
        // the market itself, but outside its own lock: _lockHeld() reads Solady's slot, so this is refused too, and
        // every settlement that succeeds above proves the slot is the one the guard writes
        vm.prank(address(m));
        vm.expectRevert(abi.encodeWithSelector(IMarket.NotSelf.selector, address(m)));
        m.settleTicket(0, terms);
    }

    /// claimFor pays the account itself or leaves the credit in place; it never redirects (D-13).
    function test_claimForPaysOrRestores() public {
        hostile.setMode(HostileReceiver.Mode.Revert, address(m));
        _redeemFor(address(hostile), bob);
        _pair(pool, 0);
        _exec(m);
        uint256 owedNow = m.owed(address(hostile));
        assertEq(m.claimFor(address(hostile)), 0);
        assertEq(m.owed(address(hostile)), owedNow);
        hostile.setMode(HostileReceiver.Mode.Accept, address(m));
        assertEq(m.claimFor(address(hostile)), owedNow);
        assertEq(m.owed(address(hostile)), 0);
        assertEq(hostile.received(), owedNow);
        assertEq(m.claimFor(address(hostile)), 0);
        vm.expectRevert(abi.encodeWithSelector(IMarket.NothingOwed.selector, address(this)));
        m.claim(address(this));
    }

    /// Accrued burn leaves only through collectFees, to the immutable BurnVault (I17).
    function test_collectFeesSendsOnlyToBurnVault() public {
        uint256 amount = m.state().accruedBurn;
        assertGt(amount, 0);
        vm.prank(carol);
        assertEq(m.collectFees(), amount);
        assertEq(burnVault.received(), amount);
        assertEq(m.state().accruedBurn, 0);
        assertEq(m.collectFees(), 0);
        assertTrue(_solvent(m));
    }

    // ───────────────────────────── governance stops at the commit ─────────────────────────────

    /// No execution calls the Registry: queued mints and redeems settle with it closed, sunset, or etched to revert
    /// (I18, I19).
    function test_executionNeverCallsRegistry() public {
        _mint(m, carol, UP, 0.2 ether);
        _redeem(m, alice, UP, _shares(m, UP, alice) / 3);
        registry.setClosed(address(m), true);
        vm.etch(address(registry), hex"fe");
        _pair(pool, 30);
        vm.expectCall(address(registry), bytes(""), 0);
        _exec(m);
        assertGt(_shares(m, UP, carol), 0);
        (uint64 head, uint64 tail) = m.queue();
        assertEq(head, tail);
        // exits stay open too
        _redeem(m, bob, DOWN, _shares(m, DOWN, bob));
        assertGt(m.claimFor(keeper), 0);
    }

    /// A pause closes commitMint and donate only; a queued mint fills unchanged (V2-26).
    function test_pauseLeavesQueuedMintsUnchanged() public {
        _mint(m, carol, UP, 0.2 ether);
        _pair(pool, -20);
        uint256 snap = vm.snapshotState();
        _exec(m);
        uint256 open = _shares(m, UP, carol);
        vm.revertToState(snap);
        registry.setClosed(address(m), true);
        vm.prank(carol);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.commitMint{value: 0.1 ether}(UP, carol, address(0), address(0));
        vm.prank(carol);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.donate{value: 0.1 ether}(UP);
        _exec(m);
        assertEq(_shares(m, UP, carol), open);
    }

    /// A failed or malformed gate read is a closed gate, never an open one.
    function test_gateFailuresReadClosed() public {
        MockRegistry.GateFault[4] memory faults = [
            MockRegistry.GateFault.Revert,
            MockRegistry.GateFault.Short,
            MockRegistry.GateFault.BadFlag,
            MockRegistry.GateFault.BurnGas
        ];
        for (uint256 i; i < 4; ++i) {
            registry.setGateFault(faults[i]);
            vm.prank(carol);
            vm.expectRevert(IMarket.MintClosed.selector);
            m.commitMint{value: 0.1 ether}(UP, carol, address(0), address(0));
        }
        registry.setGateFault(MockRegistry.GateFault.None);
        // the implementation's floor binds when the gate reports less
        registry.setMinMint(1);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BelowMinimum.selector, MIN_MINT_FLOOR - 1, MIN_MINT_FLOOR));
        m.commitMint{value: MIN_MINT_FLOOR - 1}(UP, carol, address(0), address(0));
    }

    // ───────────────────────────── isolation and quarantine ─────────────────────────────

    /// A reverting side-token call quarantines that ticket alone: a mint's gross is owed to its refundTo, and the
    /// other tickets settle (I27).
    function test_revertingSideTokenQuarantinesOnlyThatTicket() public {
        address up = m.config().upToken;
        uint256 a = _mint(m, carol, UP, 0.3 ether);
        _mint(m, carol, DOWN, 0.3 ether);
        _pair(pool, 0);
        vm.mockCallRevert(
            up, abi.encodeWithSelector(ISideToken.mint.selector), abi.encodeWithSignature("Error(string)", "t")
        );
        vm.expectEmit(address(m));
        emit IMarket.Quarantined(a, carol, IMarket.Kind.Mint, UP, 0.3 ether, bytes4(0x08c379a0));
        _exec(m);
        assertEq(m.owed(carol), 0.3 ether);
        assertGt(_shares(m, DOWN, carol), 0);
        assertEq(m.state().escrow, 0);
        assertTrue(_solvent(m));
    }

    /// A quarantined redeem's shares stay in custody until anyone's reclaim delivers them to refundTo (I33).
    function test_quarantinedRedeemSharesReclaim() public {
        address down = m.config().downToken;
        uint256 sh = _shares(m, DOWN, bob);
        uint256 id = _redeem(m, bob, DOWN, sh);
        _pair(pool, 0);
        vm.mockCallRevert(down, abi.encodeWithSelector(ISideToken.burn.selector), "token");
        _exec(m);
        vm.clearMockedCalls();
        (address to, IMarket.Side side, uint256 stuck, uint256 epochId) = m.stuckReturn(id);
        assertEq(to, bob);
        assertEq(uint8(side), uint8(DOWN));
        assertEq(stuck, sh);
        assertEq(epochId, 0, "epoch 0's tokens");
        assertEq(m.state().downEscrowShares, 0);
        vm.prank(carol);
        assertEq(m.reclaim(id), sh);
        assertEq(_shares(m, DOWN, bob), sh);
        vm.expectRevert(abi.encodeWithSelector(IMarket.NothingStuck.selector, id));
        m.reclaim(id);
    }

    /// A settlement that succeeds with any reply but 3 words is a bug: the whole call reverts (I27).
    function test_malformedSettleReplyReverts() public {
        _mint(m, carol, UP, 0.3 ether);
        _pair(pool, 0);
        vm.mockCall(address(m), abi.encodeWithSelector(IMarketApi.settleTicket.selector), abi.encode(uint256(1)));
        vm.prank(keeper);
        vm.expectRevert();
        m.execute(64, keeper);
    }

    /// A settlement starved of gas reverts the call; it never quarantines (I20).
    function test_starvedSettleNeverQuarantines() public {
        uint256 id = _mint(m, carol, UP, 0.3 ether);
        _pair(pool, 0);
        vm.prank(keeper);
        (bool ok, bytes memory ret) = address(m).call{gas: 300_000}(abi.encodeCall(IMarketApi.execute, (64, keeper)));
        assertTrue(!ok);
        // casting to 'bytes4' is intended: the revert's selector
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IMarket.InsufficientGas.selector);
        (, bool pending) = m.ticket(id);
        assertTrue(pending);
        assertEq(m.owed(carol), 0);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// `holder` (a contract) gets DOWN shares from `from` and commits a redeem of them to itself.
    function _redeemFor(address holder, address from) internal {
        ISideToken down = _token(m, DOWN);
        uint256 sh = down.balanceOf(from) / 2;
        vm.prank(from);
        // the side token returns true or reverts
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        down.transfer(holder, sh);
        hostile.forward(address(m), 0, abi.encodeCall(IMarketApi.commitRedeem, (DOWN, sh, holder, address(0))));
    }
}

/// Fix round 4 (re-review quality Low; PoC review2/q4 PoC.ClaimForGas): claimFor's send gets at least CLAIM_FOR_GAS.
/// The gas check used to run before the two writes, so with the least gas that passed it the recipient got about 93k;
/// it now runs right before the send. The owed credit is made in setUp, so the test's calls pay what a keeper's
/// transaction pays (cold, clean slots: a credit made in the same transaction would make the writes nearly free). At
/// the least gas with which claimFor pays, the recipient's receive() starts with at least 100,000 gas, and with less
/// the call reverts (never a starved send that restores owed and returns 0).
contract MarketClaimForGasTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;
    GasProbe internal probe;
    uint256 internal owed0;

    function setUp() public {
        _deployCore();
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        probe = new GasProbe();
        ISideToken down = _token(m, DOWN);
        uint256 sh = down.balanceOf(bob) / 2;
        vm.prank(bob);
        assertTrue(down.transfer(address(probe), sh));
        probe.forward(address(m), abi.encodeCall(IMarketApi.commitRedeem, (DOWN, sh, address(probe), address(0))));
        _pair(pool, 0);
        _exec(m);
        owed0 = m.owed(address(probe));
        assertGt(owed0, 0);
        probe.setRefuse(false);
    }

    function _claimFor(uint256 g) internal returns (bool ok, uint256 paid) {
        bytes memory ret;
        (ok, ret) = address(m).call{gas: g}(abi.encodeCall(IMarketApi.claimFor, (address(probe))));
        if (ok) paid = abi.decode(ret, (uint256));
    }

    /// The least gas that pays, found in one transaction per probe (vm.snapshotState keeps the slots cold and clean).
    function test_claimForSendGetsAtLeastClaimForGas() public {
        uint256 lo = 50_000;
        uint256 hi = 400_000;
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            (bool ok, uint256 paid) = _claimFor(mid);
            vm.revertToState(snap);
            if (ok) assertEq(paid, owed0, "a call that succeeds pays: never a starved send");
            if (ok) hi = mid;
            else lo = mid;
        }
        emit log_named_uint("least gas that pays", hi);
        (bool ok2,) = _claimFor(hi);
        assertTrue(ok2);
        assertEq(m.owed(address(probe)), 0, "paid");
        assertGe(probe.seen(), 100_000, "the send got at least CLAIM_FOR_GAS");
    }
}
