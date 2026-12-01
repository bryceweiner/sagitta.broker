// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm, stdError} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin-contracts/governance/TimelockController.sol";
import {IAccessControl} from "@openzeppelin-contracts/access/IAccessControl.sol";
import {SagittaTimelock} from "../../src/gov/SagittaTimelock.sol";
import {GasMeter} from "../utils/GasMeter.sol";

/// SagittaTimelock (D-68, invariant I34 in docs/design/core.md): on Elysium mainnet the delay never goes below 72 h. The
/// constructor and `updateDelay` revert `DelayBelowFloor` below it, a reverted `updateDelay` operation never
/// completes, and no role the timelock grants can change the delay or execute an operation early. The timelock has no
/// admin but itself; off Elysium mainnet the floor is 0. The Safe alone schedules and cancels; the executor is open
/// (EXECUTOR_ROLE held by address(0), owner 2026-11-07), so anyone executes a ready operation and nobody an unready one.
contract SagittaTimelockTest is Test {
    uint256 internal constant FLOOR = 72 hours;
    uint256 internal constant MAINNET = 99_901;
    uint256 internal constant TESTNET = 99_801;
    bytes32 internal constant ROLE_GRANTED = keccak256("RoleGranted(bytes32,address,address)");
    /// Bit 2 = OperationState.Ready, the state `execute` expects.
    bytes32 internal constant READY_BITMAP = bytes32(uint256(1) << 2);
    bytes32 internal constant BATCH_SALT = keccak256("batch");

    address internal safe = makeAddr("safe");
    SagittaTimelock internal timelock;
    uint256 internal saltNonce;

    function setUp() public {
        vm.chainId(MAINNET);
        vm.warp(1_800_000_000);
        timelock = _deploy(FLOOR);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Constructor
    // ------------------------------------------------------------------------------------------------------------

    function test_constants() public view {
        assertEq(timelock.DELAY_FLOOR(), 72 hours);
        assertEq(timelock.MAINNET_CHAIN_ID(), 99_901);
        assertEq(timelock.delayFloor(), FLOOR);
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    function test_constructorBelowFloorReverts() public {
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, FLOOR - 1, FLOOR));
        _deploy(FLOOR - 1);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, 0, FLOOR));
        _deploy(0);
    }

    function testFuzz_constructorBelowFloorReverts(uint256 minDelay) public {
        minDelay = bound(minDelay, 0, FLOOR - 1);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, minDelay, FLOOR));
        _deploy(minDelay);
    }

    function testFuzz_constructorAtOrAboveFloor(uint256 minDelay) public {
        minDelay = bound(minDelay, FLOOR, 100 * 365 days);
        assertEq(_deploy(minDelay).getMinDelay(), minDelay);
    }

    /// admin = address(0): OZ grants DEFAULT_ADMIN_ROLE to the timelock alone. A deployment with the Safe as the one
    /// proposer and an open executor emits exactly four RoleGranted events, and the deployer holds nothing.
    function test_selfAdministeredWithExactlyFourRoles() public {
        vm.recordLogs();
        SagittaTimelock t = _deploy(FLOOR);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        bytes32[4] memory roles = [t.DEFAULT_ADMIN_ROLE(), t.PROPOSER_ROLE(), t.CANCELLER_ROLE(), t.EXECUTOR_ROLE()];
        address[4] memory holders = [address(t), safe, safe, address(0)];
        uint256 granted;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != ROLE_GRANTED) continue;
            assertEq(logs[i].topics[1], roles[granted]);
            assertEq(address(uint160(uint256(logs[i].topics[2]))), holders[granted]);
            ++granted;
        }
        assertEq(granted, 4);

        for (uint256 i; i < 4; ++i) {
            assertFalse(t.hasRole(roles[i], address(this)), "deployer");
            if (i < 3) assertFalse(t.hasRole(roles[i], address(0)), "open role other than EXECUTOR");
        }
        assertTrue(t.hasRole(t.EXECUTOR_ROLE(), address(0)), "the executor is open");
        assertFalse(t.hasRole(t.EXECUTOR_ROLE(), safe), "the Safe needs no EXECUTOR");
        assertTrue(t.hasRole(t.DEFAULT_ADMIN_ROLE(), address(t)));
        assertFalse(t.hasRole(t.DEFAULT_ADMIN_ROLE(), safe), "the Safe is not an admin");
    }

    // ------------------------------------------------------------------------------------------------------------
    // The open executor: only the Safe schedules and cancels, anyone executes a ready operation
    // ------------------------------------------------------------------------------------------------------------

    /// Any account (a keeper, a stranger, a contract) executes an operation the Safe scheduled, once it is ready.
    function testFuzz_anyoneExecutesAReadyOperation(address caller) public {
        vm.assume(caller != address(timelock));
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR);
        vm.prank(caller);
        timelock.execute(address(timelock), 0, data, bytes32(0), salt);
        assertTrue(timelock.isOperationDone(id));
        assertEq(timelock.getMinDelay(), FLOOR + 1 hours);
    }

    /// Nobody, the Safe included, executes an operation before its delay has passed, or one never scheduled.
    function testFuzz_nobodyExecutesEarlyOrUnscheduled(address caller, uint256 early) public {
        vm.assume(caller != address(timelock));
        early = bound(early, 1, FLOOR);
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR - early);
        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(TimelockController.TimelockUnexpectedOperationState.selector, id, READY_BITMAP)
        );
        timelock.execute(address(timelock), 0, data, bytes32(0), salt);

        // a payload or salt the Safe did not schedule is no operation at all
        bytes memory other = abi.encodeCall(timelock.updateDelay, (FLOOR + 2 hours));
        bytes32 otherId = timelock.hashOperation(address(timelock), 0, other, bytes32(0), salt);
        vm.warp(block.timestamp + early);
        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(TimelockController.TimelockUnexpectedOperationState.selector, otherId, READY_BITMAP)
        );
        timelock.execute(address(timelock), 0, other, bytes32(0), salt);
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    /// A batch executes for anyone once ready, exactly once.
    function testFuzz_anyoneExecutesAReadyBatch(address caller) public {
        vm.assume(caller != address(timelock));
        (address[] memory targets, uint256[] memory values, bytes[] memory payloads) = _twoGrants();
        vm.prank(safe);
        timelock.scheduleBatch(targets, values, payloads, bytes32(0), BATCH_SALT, FLOOR);
        vm.warp(block.timestamp + FLOOR);
        vm.prank(caller);
        timelock.executeBatch(targets, values, payloads, bytes32(0), BATCH_SALT);
        assertTrue(timelock.hasRole(timelock.CANCELLER_ROLE(), makeAddr("second canceller")));
        bytes32 id = timelock.hashOperationBatch(targets, values, payloads, bytes32(0), BATCH_SALT);
        uint256 doneBitmap = 1 << 2;
        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(
                TimelockController.TimelockUnexpectedOperationState.selector, id, bytes32(doneBitmap)
            )
        );
        timelock.executeBatch(targets, values, payloads, bytes32(0), BATCH_SALT);
    }

    /// Only the Safe schedules: anyone else is refused, for a single operation and a batch, at any delay.
    function testFuzz_onlyTheSafeSchedules(address caller, uint256 delay) public {
        vm.assume(caller != safe);
        delay = bound(delay, FLOOR, 365 days);
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        bytes32 proposer = timelock.PROPOSER_ROLE();
        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, proposer)
        );
        timelock.schedule(address(timelock), 0, data, bytes32(0), bytes32(0), delay);
        (address[] memory targets, uint256[] memory values, bytes[] memory payloads) = _twoGrants();
        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, proposer)
        );
        timelock.scheduleBatch(targets, values, payloads, bytes32(0), bytes32(0), delay);
    }

    /// Only the Safe cancels: anyone else is refused, and the operation stays pending; the Safe's cancel removes it, so
    /// nobody can execute it afterwards.
    function testFuzz_onlyTheSafeCancels(address caller) public {
        vm.assume(caller != safe);
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        bytes32 canceller = timelock.CANCELLER_ROLE();
        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, canceller)
        );
        timelock.cancel(id);
        assertTrue(timelock.isOperationPending(id));

        vm.prank(safe);
        timelock.cancel(id);
        vm.warp(block.timestamp + FLOOR);
        vm.prank(caller);
        vm.expectRevert(
            abi.encodeWithSelector(TimelockController.TimelockUnexpectedOperationState.selector, id, READY_BITMAP)
        );
        timelock.execute(address(timelock), 0, data, bytes32(0), salt);
    }

    /// The open executor does not reach the floor: an updateDelay below it, executed by anyone, still reverts and the
    /// operation never completes; the schedule below the delay is refused before any executor is involved.
    function testFuzz_openExecutorKeepsTheFloor(address caller, uint256 newDelay) public {
        vm.assume(caller != address(timelock));
        newDelay = bound(newDelay, 0, FLOOR - 1);
        bytes memory data = abi.encodeCall(timelock.updateDelay, (newDelay));
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockInsufficientDelay.selector, FLOOR - 1, FLOOR));
        timelock.schedule(address(timelock), 0, data, bytes32(0), bytes32(0), FLOOR - 1);
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, newDelay, FLOOR));
        timelock.execute(address(timelock), 0, data, bytes32(0), salt);
        assertFalse(timelock.isOperationDone(id));
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    // ------------------------------------------------------------------------------------------------------------
    // updateDelay
    // ------------------------------------------------------------------------------------------------------------

    function test_updateDelayBelowFloorRevertsThroughExecute() public {
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR - 1));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, FLOOR - 1, FLOOR));
        _executeSelf(data, salt);

        // The operation stays Ready and never completes: refused by the floor through its window, then by the window.
        assertTrue(timelock.isOperationReady(id));
        vm.warp(block.timestamp + 14 days);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, FLOOR - 1, FLOOR));
        _executeSelf(data, salt);
        uint256 last = block.timestamp;
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.OperationExpired.selector, id, last));
        _executeSelf(data, salt);
        assertTrue(timelock.isOperationReady(id));
        assertFalse(timelock.isOperationDone(id));
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    function test_updateDelayZeroReverts() public {
        bytes memory data = abi.encodeCall(timelock.updateDelay, (0));
        (, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, 0, FLOOR));
        _executeSelf(data, salt);
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    function test_updateDelayAtOrAboveFloorWorks() public {
        _updateDelay(FLOOR + 1 days);
        assertEq(timelock.getMinDelay(), FLOOR + 1 days);
        // Back down to exactly the floor is allowed, through an operation that waits the longer delay.
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR));
        (, bytes32 salt) = _scheduleSelf(data, FLOOR + 1 days);
        vm.warp(block.timestamp + FLOOR + 1 days);
        vm.expectEmit(address(timelock));
        emit TimelockController.MinDelayChange(FLOOR + 1 days, FLOOR);
        _executeSelf(data, salt);
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    function testFuzz_updateDelay(uint256 newDelay) public {
        newDelay = bound(newDelay, 0, 100 * 365 days);
        bytes memory data = abi.encodeCall(timelock.updateDelay, (newDelay));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR);
        if (newDelay < FLOOR) {
            vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, newDelay, FLOOR));
            _executeSelf(data, salt);
            assertEq(timelock.getMinDelay(), FLOOR);
            assertFalse(timelock.isOperationDone(id));
        } else {
            _executeSelf(data, salt);
            assertEq(timelock.getMinDelay(), newDelay);
            assertTrue(timelock.isOperationDone(id));
        }
    }

    function testFuzz_directUpdateDelayReverts(address caller, uint256 newDelay) public {
        vm.assume(caller != address(timelock));
        vm.prank(caller);
        if (newDelay < FLOOR) {
            vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, newDelay, FLOOR));
        } else {
            vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockUnauthorizedCaller.selector, caller));
        }
        timelock.updateDelay(newDelay);
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    /// The Safe grants an EOA DEFAULT_ADMIN_ROLE through a 72 h operation. The admin can then grant itself every
    /// other role without delay, but it still cannot call updateDelay, schedule below the delay, execute early, or
    /// get an updateDelay below the floor through.
    function test_grantedAdminCannotLowerDelay() public {
        address admin = makeAddr("admin");
        bytes memory grant = abi.encodeCall(timelock.grantRole, (timelock.DEFAULT_ADMIN_ROLE(), admin));
        (, bytes32 grantSalt) = _scheduleSelf(grant, FLOOR);
        vm.warp(block.timestamp + FLOOR);
        _executeSelf(grant, grantSalt);
        assertTrue(timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), admin));

        vm.startPrank(admin);
        timelock.grantRole(timelock.PROPOSER_ROLE(), admin);
        timelock.grantRole(timelock.EXECUTOR_ROLE(), admin);

        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, 0, FLOOR));
        timelock.updateDelay(0);
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockUnauthorizedCaller.selector, admin));
        timelock.updateDelay(FLOOR + 1);

        bytes memory lower = abi.encodeCall(timelock.updateDelay, (1 hours));
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockInsufficientDelay.selector, 0, FLOOR));
        timelock.schedule(address(timelock), 0, lower, bytes32(0), bytes32(0), 0);
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockInsufficientDelay.selector, FLOOR - 1, FLOOR));
        timelock.schedule(address(timelock), 0, lower, bytes32(0), bytes32(0), FLOOR - 1);

        timelock.schedule(address(timelock), 0, lower, bytes32(0), bytes32(0), FLOOR);
        bytes32 id = timelock.hashOperation(address(timelock), 0, lower, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + FLOOR - 1);
        vm.expectRevert(
            abi.encodeWithSelector(TimelockController.TimelockUnexpectedOperationState.selector, id, READY_BITMAP)
        );
        timelock.execute(address(timelock), 0, lower, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 1);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.DelayBelowFloor.selector, 1 hours, FLOOR));
        timelock.execute(address(timelock), 0, lower, bytes32(0), bytes32(0));
        vm.stopPrank();

        assertEq(timelock.getMinDelay(), FLOOR);
    }

    function test_operationsWaitTheFullDelay() public {
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1));
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockInsufficientDelay.selector, FLOOR - 1, FLOOR));
        timelock.schedule(address(timelock), 0, data, bytes32(0), bytes32(0), FLOOR - 1);

        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR - 1);
        vm.expectRevert(
            abi.encodeWithSelector(TimelockController.TimelockUnexpectedOperationState.selector, id, READY_BITMAP)
        );
        _executeSelf(data, salt);
        vm.warp(block.timestamp + 1);
        _executeSelf(data, salt);
        assertEq(timelock.getMinDelay(), FLOOR + 1);
    }

    function test_safeCanCancel() public {
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1));
        (bytes32 id,) = _scheduleSelf(data, FLOOR);
        vm.prank(safe);
        timelock.cancel(id);
        assertFalse(timelock.isOperation(id));
    }

    /// D-68 sets no ceiling, which is the residual in SagittaTimelock's natspec: a large delay holds every operation
    /// scheduled after it, the fix included, for that long, and the maximum makes every later schedule overflow.
    function test_noCeilingLargeDelayHoldsLaterOperations() public {
        uint256 slip = 259_200_000; // 72 h written in milliseconds and read as seconds: 8.2 years
        _updateDelay(slip);
        bytes memory fix = abi.encodeCall(timelock.updateDelay, (FLOOR));
        vm.prank(safe);
        vm.expectRevert(abi.encodeWithSelector(TimelockController.TimelockInsufficientDelay.selector, FLOOR, slip));
        timelock.schedule(address(timelock), 0, fix, bytes32(0), bytes32(0), FLOOR);
        (bytes32 id, bytes32 salt) = _scheduleSelf(fix, slip);
        vm.warp(block.timestamp + slip - 1);
        vm.expectRevert(
            abi.encodeWithSelector(TimelockController.TimelockUnexpectedOperationState.selector, id, READY_BITMAP)
        );
        _executeSelf(fix, salt);
        vm.warp(block.timestamp + 1);
        _executeSelf(fix, salt);
        assertEq(timelock.getMinDelay(), FLOOR);

        _updateDelay(type(uint256).max);
        vm.prank(safe);
        vm.expectRevert(stdError.arithmeticError);
        timelock.schedule(address(timelock), 0, fix, bytes32(0), keccak256("after the maximum"), type(uint256).max);
    }

    // ------------------------------------------------------------------------------------------------------------
    // The ready window: executable from the ready time to GRACE after it, cancellable always
    // ------------------------------------------------------------------------------------------------------------

    function test_graceIsFourteenDays() public view {
        assertEq(timelock.GRACE(), 14 days);
    }

    /// An operation executes at the last second of its window, for anyone.
    function test_executesAtTheLastSecondOfTheWindow() public {
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        uint256 readyAt = block.timestamp + FLOOR;
        assertEq(timelock.expiresAt(id), readyAt + 14 days);
        vm.warp(readyAt + 14 days);
        assertFalse(timelock.isOperationExpired(id));
        vm.prank(makeAddr("anyone"));
        timelock.execute(address(timelock), 0, data, bytes32(0), salt);
        assertTrue(timelock.isOperationDone(id));
        assertEq(timelock.expiresAt(id), 0);
        assertFalse(timelock.isOperationExpired(id));
    }

    /// One second past the window, nobody executes it, the Safe included; it still reads Ready in OZ's state machine.
    function testFuzz_nobodyExecutesPastTheWindow(address caller, uint256 late) public {
        vm.assume(caller != address(timelock));
        late = bound(late, 1, 10 * 365 days);
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        uint256 last = block.timestamp + FLOOR + 14 days;
        vm.warp(last + late);
        assertTrue(timelock.isOperationExpired(id));
        assertTrue(timelock.isOperationReady(id));
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.OperationExpired.selector, id, last));
        timelock.execute(address(timelock), 0, data, bytes32(0), salt);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.OperationExpired.selector, id, last));
        _executeSelf(data, salt);
        assertEq(timelock.getMinDelay(), FLOOR);
    }

    /// A batch past its window is refused the same way.
    function test_batchPastTheWindowReverts() public {
        (address[] memory targets, uint256[] memory values, bytes[] memory payloads) = _twoGrants();
        vm.prank(safe);
        timelock.scheduleBatch(targets, values, payloads, bytes32(0), BATCH_SALT, FLOOR);
        bytes32 id = timelock.hashOperationBatch(targets, values, payloads, bytes32(0), BATCH_SALT);
        uint256 last = block.timestamp + FLOOR + 14 days;
        vm.warp(last + 1);
        vm.expectRevert(abi.encodeWithSelector(SagittaTimelock.OperationExpired.selector, id, last));
        timelock.executeBatch(targets, values, payloads, bytes32(0), BATCH_SALT);
        assertFalse(timelock.hasRole(timelock.CANCELLER_ROLE(), makeAddr("second canceller")));
    }

    /// The Safe cancels an expired operation, and can schedule the same payload and salt again: it waits the full
    /// delay and then executes within its new window.
    function test_expiredOperationIsCancelledAndScheduledAgain() public {
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        (bytes32 id, bytes32 salt) = _scheduleSelf(data, FLOOR);
        vm.warp(block.timestamp + FLOOR + 14 days + 1);
        vm.prank(safe);
        timelock.cancel(id);
        assertFalse(timelock.isOperation(id));
        assertEq(timelock.expiresAt(id), 0);
        assertFalse(timelock.isOperationExpired(id));

        vm.prank(safe);
        timelock.schedule(address(timelock), 0, data, bytes32(0), salt, FLOOR);
        vm.warp(block.timestamp + FLOOR - 1);
        vm.expectRevert(
            abi.encodeWithSelector(TimelockController.TimelockUnexpectedOperationState.selector, id, READY_BITMAP)
        );
        _executeSelf(data, salt);
        vm.warp(block.timestamp + 1);
        _executeSelf(data, salt);
        assertEq(timelock.getMinDelay(), FLOOR + 1 hours);
    }

    /// The window is read from the operation's own ready time: an unset operation has none, a waiting one has its own.
    function test_windowViews() public {
        bytes32 unset = keccak256("no such operation");
        assertEq(timelock.expiresAt(unset), 0);
        assertFalse(timelock.isOperationExpired(unset));
        bytes memory data = abi.encodeCall(timelock.updateDelay, (FLOOR + 1 hours));
        (bytes32 id,) = _scheduleSelf(data, FLOOR + 3 days);
        assertEq(timelock.expiresAt(id), block.timestamp + FLOOR + 3 days + 14 days);
        assertFalse(timelock.isOperationExpired(id));
    }

    // ------------------------------------------------------------------------------------------------------------
    // Other chains
    // ------------------------------------------------------------------------------------------------------------

    function test_floorIsZeroOffMainnet() public {
        uint256[3] memory chains = [TESTNET, 31_337, 1];
        for (uint256 i; i < chains.length; ++i) {
            vm.chainId(chains[i]);
            SagittaTimelock t = _deploy(0);
            assertEq(t.delayFloor(), 0);
            assertEq(t.getMinDelay(), 0);

            bytes memory data = abi.encodeCall(t.updateDelay, (5 minutes));
            vm.prank(safe);
            t.schedule(address(t), 0, data, bytes32(0), bytes32(0), 0);
            vm.prank(safe);
            t.execute(address(t), 0, data, bytes32(0), bytes32(0));
            assertEq(t.getMinDelay(), 5 minutes);

            data = abi.encodeCall(t.updateDelay, (0));
            vm.prank(safe);
            t.schedule(address(t), 0, data, bytes32(0), bytes32(0), 5 minutes);
            vm.warp(block.timestamp + 5 minutes);
            vm.prank(safe);
            t.execute(address(t), 0, data, bytes32(0), bytes32(0));
            assertEq(t.getMinDelay(), 0);
        }
    }

    // ------------------------------------------------------------------------------------------------------------
    // Gas snapshot (snapshots/SagittaTimelock.json)
    // ------------------------------------------------------------------------------------------------------------

    /// The cost of a schedule and its execute to the calling frame (the Safe is a contract), each cold in its own
    /// transaction, and of the deployment as a whole transaction (a plain CREATE, intrinsic gas and initcode
    /// included; the real deploy goes through CreateX).
    /// forge-config: default.isolate = true
    function test_gas() public {
        GasMeter meter = new GasMeter();
        address[] memory accounts = new address[](1);
        accounts[0] = address(meter);
        address[] memory open = new address[](1);
        SagittaTimelock t = new SagittaTimelock(FLOOR, accounts, open);
        vm.snapshotGasLastCall("SagittaTimelock", "deploy_wholeTransaction");

        bytes memory data = abi.encodeCall(t.updateDelay, (FLOOR + 1 days));
        uint256 used =
            meter.measure(address(t), abi.encodeCall(t.schedule, (address(t), 0, data, bytes32(0), bytes32(0), FLOOR)));
        vm.snapshotValue("SagittaTimelock", "schedule_updateDelay", used);
        vm.warp(block.timestamp + FLOOR);
        used = meter.measure(address(t), abi.encodeCall(t.execute, (address(t), 0, data, bytes32(0), bytes32(0))));
        vm.snapshotValue("SagittaTimelock", "execute_updateDelay", used);
        assertEq(t.getMinDelay(), FLOOR + 1 days);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------------------------------------------------

    /// As the deploy scripts build it: the Safe proposes and cancels, the executor is open (address(0)).
    function _deploy(uint256 minDelay) internal returns (SagittaTimelock) {
        address[] memory proposers = new address[](1);
        proposers[0] = safe;
        address[] memory executors = new address[](1);
        return new SagittaTimelock(minDelay, proposers, executors);
    }

    /// Two role grants of the timelock on itself, as a batch.
    function _twoGrants()
        internal
        returns (address[] memory targets, uint256[] memory values, bytes[] memory payloads)
    {
        targets = new address[](2);
        values = new uint256[](2);
        payloads = new bytes[](2);
        targets[0] = address(timelock);
        targets[1] = address(timelock);
        payloads[0] = abi.encodeCall(timelock.grantRole, (timelock.CANCELLER_ROLE(), makeAddr("second canceller")));
        payloads[1] = abi.encodeCall(timelock.grantRole, (timelock.PROPOSER_ROLE(), makeAddr("second proposer")));
    }

    /// Schedules a call of the timelock on itself, as the Safe, with a fresh salt.
    function _scheduleSelf(bytes memory data, uint256 delay) internal returns (bytes32 id, bytes32 salt) {
        salt = bytes32(++saltNonce);
        vm.prank(safe);
        timelock.schedule(address(timelock), 0, data, bytes32(0), salt, delay);
        id = timelock.hashOperation(address(timelock), 0, data, bytes32(0), salt);
    }

    function _executeSelf(bytes memory data, bytes32 salt) internal {
        vm.prank(safe);
        timelock.execute(address(timelock), 0, data, bytes32(0), salt);
    }

    /// Schedules and executes `updateDelay(newDelay)` after the current delay.
    function _updateDelay(uint256 newDelay) internal {
        bytes memory data = abi.encodeCall(timelock.updateDelay, (newDelay));
        (, bytes32 salt) = _scheduleSelf(data, timelock.getMinDelay());
        vm.warp(block.timestamp + timelock.getMinDelay());
        _executeSelf(data, salt);
    }
}
