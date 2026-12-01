// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {SagittaTimelock} from "../../src/gov/SagittaTimelock.sol";

/// Drives a mainnet SagittaTimelock with the Safe proposing any delay change and any role change (DEFAULT_ADMIN_ROLE
/// included) for a set of outside actors, time passing, executions and cancels by the Safe or by actors, and actors
/// using whatever roles they were granted to call updateDelay directly, schedule short operations and execute early.
contract SagittaTimelockHandler is Test {
    struct Op {
        bytes data;
        bytes32 salt;
        uint256 readyAt;
    }

    SagittaTimelock internal timelock;
    address internal safe;

    address[] internal actors;
    Op[] internal ops;

    /// An execute that succeeded before its operation was ready.
    uint256 public ghostEarlyExecutions;
    /// An execute that succeeded after its operation's ready window (readyAt + GRACE) closed.
    uint256 public ghostLateExecutions;
    /// The delay changed in a call that was not the execution of an updateDelay operation, or to another value.
    uint256 public ghostUnexpectedDelayChanges;
    /// Progress: executed operations, delay changes, and below-floor updateDelay operations that were Ready and still
    /// refused. `afterInvariant` logs them (`forge test -vvv` prints the last run's), and
    /// `test_handlerReachesEveryOutcome` fails if the handler can no longer reach all three. A single run of 64 calls
    /// may execute nothing, so no run asserts a count.
    uint256 public executed;
    uint256 public delayChanges;
    uint256 public belowFloorRefused;

    constructor(SagittaTimelock timelock_, address safe_) {
        timelock = timelock_;
        safe = safe_;
        for (uint256 i; i < 4; ++i) {
            actors.push(makeAddr(string(abi.encodePacked("actor", vm.toString(i)))));
        }
    }

    /// Fails the ghost if the wrapped call changed the delay.
    modifier delayUnchanged() {
        uint256 before = timelock.getMinDelay();
        _;
        if (timelock.getMinDelay() != before) ++ghostUnexpectedDelayChanges;
    }

    // ───────────────────────────── the Safe ─────────────────────────────

    /// Half of the proposed delays are below the 72 h floor.
    function proposeUpdateDelay(uint256 newDelay, uint256 extraDelay) external delayUnchanged {
        _propose(abi.encodeCall(timelock.updateDelay, (bound(newDelay, 0, 144 hours))), extraDelay);
    }

    function proposeRoleChange(uint256 roleSeed, uint256 actorSeed, bool grant, uint256 extraDelay)
        external
        delayUnchanged
    {
        bytes32 role = _role(roleSeed);
        address account = _actor(actorSeed);
        _propose(
            grant
                ? abi.encodeCall(timelock.grantRole, (role, account))
                : abi.encodeCall(timelock.revokeRole, (role, account)),
            extraDelay
        );
    }

    /// Executes the seeded operation, or with `preferReady` the first Ready one from there, so campaigns reach
    /// executions as well as early attempts.
    function execute(uint256 opSeed, uint256 executorSeed, bool bySafe, bool preferReady) external {
        uint256 n = ops.length;
        if (n == 0) return;
        uint256 start = opSeed % n; // opSeed + k would overflow for seeds near 2^256
        uint256 pick = start;
        for (uint256 k; preferReady && k < n; ++k) {
            uint256 j = (start + k) % n;
            if (timelock.isOperationReady(_id(ops[j]))) {
                pick = j;
                break;
            }
        }
        Op storage op = ops[pick];
        uint256 before = timelock.getMinDelay();
        bool ready = timelock.isOperationReady(_id(op));
        vm.prank(bySafe ? safe : _actor(executorSeed));
        try timelock.execute(address(timelock), 0, op.data, bytes32(0), op.salt) {
            ++executed;
            if (block.timestamp < op.readyAt) ++ghostEarlyExecutions;
            if (block.timestamp > op.readyAt + timelock.GRACE()) ++ghostLateExecutions;
            uint256 afterDelay = timelock.getMinDelay();
            if (afterDelay != before) {
                ++delayChanges;
                if (keccak256(op.data) != keccak256(abi.encodeCall(timelock.updateDelay, (afterDelay)))) {
                    ++ghostUnexpectedDelayChanges;
                }
            }
        } catch (bytes memory reason) {
            if (timelock.getMinDelay() != before) ++ghostUnexpectedDelayChanges;
            // casting to 'bytes4' is safe because it keeps exactly the revert selector
            // forge-lint: disable-next-line(unsafe-typecast)
            if (ready && bytes4(reason) == SagittaTimelock.DelayBelowFloor.selector) ++belowFloorRefused;
        }
    }

    function cancel(uint256 opSeed, uint256 cancellerSeed, bool bySafe) external delayUnchanged {
        if (ops.length == 0) return;
        bytes32 id = _id(ops[opSeed % ops.length]);
        vm.prank(bySafe ? safe : _actor(cancellerSeed));
        try timelock.cancel(id) {} catch {}
    }

    function warp(uint256 seconds_) external delayUnchanged {
        vm.warp(block.timestamp + bound(seconds_, 0, 10 days));
    }

    /// Warps to the seeded operation's ready time (or one second before it), so executions and early attempts both
    /// happen in most runs.
    function warpToReady(uint256 opSeed, bool oneSecondEarly) external delayUnchanged {
        if (ops.length == 0) return;
        uint256 readyAt = ops[opSeed % ops.length].readyAt;
        if (oneSecondEarly) --readyAt;
        if (readyAt > block.timestamp) vm.warp(readyAt);
    }

    // ───────────────────────────── actors with granted roles ─────────────────────────────

    function actorUpdateDelay(uint256 actorSeed, uint256 newDelay) external delayUnchanged {
        vm.prank(_actor(actorSeed));
        try timelock.updateDelay(newDelay) {} catch {}
    }

    function actorScheduleAndExecute(uint256 actorSeed, uint256 newDelay, uint256 delay) external delayUnchanged {
        address actor = _actor(actorSeed);
        bytes memory data = abi.encodeCall(timelock.updateDelay, (bound(newDelay, 0, 30 days)));
        bytes32 salt = keccak256(abi.encode("actor", ops.length, actorSeed));
        delay = bound(delay, 0, 10 days);
        vm.prank(actor);
        try timelock.schedule(address(timelock), 0, data, bytes32(0), salt, delay) {
            ops.push(Op({data: data, salt: salt, readyAt: block.timestamp + delay}));
            vm.prank(actor);
            try timelock.execute(address(timelock), 0, data, bytes32(0), salt) {
                if (delay > 0) ++ghostEarlyExecutions;
            } catch {}
        } catch {}
    }

    function actorGrantRole(uint256 actorSeed, uint256 roleSeed, uint256 targetSeed) external delayUnchanged {
        vm.prank(_actor(actorSeed));
        try timelock.grantRole(_role(roleSeed), _actor(targetSeed)) {} catch {}
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _propose(bytes memory data, uint256 extraDelay) internal {
        uint256 delay = timelock.getMinDelay() + bound(extraDelay, 0, 3 days);
        bytes32 salt = bytes32(ops.length);
        vm.prank(safe);
        try timelock.schedule(address(timelock), 0, data, bytes32(0), salt, delay) {
            ops.push(Op({data: data, salt: salt, readyAt: block.timestamp + delay}));
        } catch {}
    }

    function _id(Op storage op) internal view returns (bytes32) {
        return timelock.hashOperation(address(timelock), 0, op.data, bytes32(0), op.salt);
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _role(uint256 seed) internal view returns (bytes32) {
        uint256 i = seed % 4;
        if (i == 0) return timelock.DEFAULT_ADMIN_ROLE();
        if (i == 1) return timelock.PROPOSER_ROLE();
        if (i == 2) return timelock.EXECUTOR_ROLE();
        return timelock.CANCELLER_ROLE();
    }
}

/// I34 (docs/design/core.md): on Elysium mainnet the delay never drops below 72 h, nothing executes before its delay, and
/// the delay changes only through an executed updateDelay operation, whatever roles the timelock hands out. Every
/// handler call catches the reverts it expects, so any other revert fails the run.
/// forge-config: default.invariant.fail-on-revert = true
contract SagittaTimelockInvariants is Test {
    uint256 internal constant FLOOR = 72 hours;

    SagittaTimelock internal timelock;
    SagittaTimelockHandler internal handler;

    function setUp() public {
        vm.chainId(99_901);
        vm.warp(1_800_000_000);
        address safe = makeAddr("safe");
        address[] memory accounts = new address[](1);
        accounts[0] = safe;
        // as deployed: the Safe proposes and cancels, the executor is open (address(0))
        timelock = new SagittaTimelock(FLOOR, accounts, new address[](1));
        handler = new SagittaTimelockHandler(timelock, safe);

        bytes4[] memory selectors = new bytes4[](11);
        selectors[0] = SagittaTimelockHandler.proposeUpdateDelay.selector;
        selectors[1] = SagittaTimelockHandler.proposeUpdateDelay.selector;
        selectors[2] = SagittaTimelockHandler.proposeRoleChange.selector;
        selectors[3] = SagittaTimelockHandler.execute.selector;
        selectors[4] = SagittaTimelockHandler.execute.selector;
        selectors[5] = SagittaTimelockHandler.cancel.selector;
        selectors[6] = SagittaTimelockHandler.warp.selector;
        selectors[7] = SagittaTimelockHandler.warpToReady.selector;
        selectors[8] = SagittaTimelockHandler.actorUpdateDelay.selector;
        selectors[9] = SagittaTimelockHandler.actorScheduleAndExecute.selector;
        selectors[10] = SagittaTimelockHandler.actorGrantRole.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function invariant_delayNeverBelowFloor() public view {
        assertGe(timelock.getMinDelay(), FLOOR);
    }

    function invariant_floorHoldsOnMainnet() public view {
        assertEq(block.chainid, 99_901);
        assertEq(timelock.delayFloor(), FLOOR);
    }

    function invariant_nothingExecutesEarly() public view {
        assertEq(handler.ghostEarlyExecutions(), 0);
    }

    function invariant_nothingExecutesPastItsWindow() public view {
        assertEq(handler.ghostLateExecutions(), 0);
    }

    function invariant_delayChangesOnlyThroughItsOperation() public view {
        assertEq(handler.ghostUnexpectedDelayChanges(), 0);
    }

    /// Logs each run's progress; `forge test -vvv` prints the last run's.
    function afterInvariant() public view {
        console.log("executed", handler.executed());
        console.log("delay changes", handler.delayChanges());
        console.log("below-floor refused", handler.belowFloorRefused());
    }

    /// One fixed handler sequence reaches every progress counter, so the handler can still execute: a Ready
    /// below-floor updateDelay is refused, and a Ready one above the floor executes and changes the delay.
    function test_handlerReachesEveryOutcome() public {
        handler.proposeUpdateDelay(FLOOR - 1, 0); // op 0, below the floor
        handler.proposeUpdateDelay(FLOOR + 1, 0); // op 1, above it, Ready at the same time
        handler.warpToReady(0, true);
        handler.execute(1, 0, true, false); // one second early: refused, and counted nowhere
        handler.warpToReady(0, false);
        handler.execute(0, 0, true, false);
        handler.execute(1, 0, true, false);

        assertEq(handler.belowFloorRefused(), 1);
        assertEq(handler.executed(), 1);
        assertEq(handler.delayChanges(), 1);
        assertEq(timelock.getMinDelay(), FLOOR + 1);
        assertEq(handler.ghostEarlyExecutions(), 0);
        assertEq(handler.ghostUnexpectedDelayChanges(), 0);
    }
}
