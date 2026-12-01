// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {TimelockController} from "@openzeppelin-contracts/governance/TimelockController.sol";

/// @title SagittaTimelock
/// @notice The governance timelock (D-68): OpenZeppelin's TimelockController with no admin and a delay that can
///         never go below 72 hours on Elysium mainnet. The Safe holds the proposer and canceller roles; the deploy
///         grants the executor role to address(0), so once an operation's delay has passed anyone may execute it
///         (OZ's onlyRoleOrOpenRole). Scheduling and cancelling stay with the Safe.
/// @dev OZ 5.7 keeps `_minDelay` private and writes it only in its constructor and in `updateDelay`, so the two
///      checks below are the whole floor. OZ grants DEFAULT_ADMIN_ROLE only to the timelock itself when the admin
///      argument is address(0), so `grantRole`, `revokeRole` and `updateDelay` are possible only as delayed operations
///      of the timelock on itself. A role granted that way, DEFAULT_ADMIN_ROLE included, can grant and revoke roles
///      but can neither call `updateDelay` nor execute an operation before its delay. An `updateDelay` operation
///      below the floor reverts when executed, stays Ready and never completes.
///
///      The floor is 72 h on Elysium mainnet (99901) and 0 on any other chain, so a testnet rehearsal may use a delay of
///      minutes. The delay has no ceiling, and any large one freezes governance for that long: every operation
///      scheduled after it, the one that would lower it again included, waits the full delay (259,200,000, a seconds
///      and milliseconds slip, is 8.2 years). Above 2^256 − 1 − block.timestamp every later `schedule` overflows and
///      governance stops for good. Only a proposer (the Safe) can schedule such an operation, and its own delay of at
///      least 72 h is the window in which a canceller (the Safe) cancels it, so keepers treat any operation that
///      targets the timelock itself as critical (core.md §2, Deployment step 5). An open executor changes none of
///      this: it can run only what the Safe scheduled, only once it is ready, with the payload the Safe signed, and it
///      chooses only when after the delay (an operation the Safe wants stopped is cancelled within the delay).
///
///      Ready window: an operation can be executed only from its ready time until GRACE after it. Past that it stays
///      Ready in OZ's state machine (getOperationState is unchanged), but `execute` and `executeBatch` revert
///      `OperationExpired`; the Safe can still cancel it, and to run it later the Safe schedules it again (a fresh
///      salt, or the same one after the cancel) and waits the full delay. So an operation the Safe scheduled and then
///      left unexecuted cannot be run by anyone months later, at a moment of their choosing. `isOperationExpired` and
///      `expiresAt` read the window. A below-floor `updateDelay` operation (refused when executed) expires like any
///      other.
contract SagittaTimelock is TimelockController {
    /// @notice The lowest delay on Elysium mainnet.
    uint256 public constant DELAY_FLOOR = 72 hours;

    /// @notice Elysium mainnet (Robinhood Chain's 4663 on that line).
    uint256 public constant MAINNET_CHAIN_ID = 99_901;

    /// @notice How long after its ready time an operation can still be executed: 14 days. The operations after the
    ///         launch bootstrap (listing batches, pins, the switch-on) are executed within hours of their 72 h delay,
    ///         and the keepers execute what they build in the same run, so two weeks leaves room for a holiday or a
    ///         stalled keeper while keeping the time an unexecuted operation stays runnable short.
    uint256 public constant GRACE = 14 days;

    /// @notice The constructor or `updateDelay` asked for a delay below the floor.
    /// @param delay The delay asked for.
    /// @param floor `delayFloor()`.
    error DelayBelowFloor(uint256 delay, uint256 floor);

    /// @notice `execute` or `executeBatch` of an operation whose ready window closed.
    /// @param id The operation.
    /// @param expiredAt Its ready time plus GRACE: the last second it could be executed.
    error OperationExpired(bytes32 id, uint256 expiredAt);

    /// @notice Deploys the timelock with no admin: it administers itself.
    /// @param minDelay The initial delay, at least `delayFloor()`.
    /// @param proposers Accounts granted the proposer and canceller roles (the Safe).
    /// @param executors Accounts granted the executor role: [address(0)] on Sagitta, so anyone may execute.
    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors)
        TimelockController(minDelay, proposers, executors, address(0))
    {
        uint256 floor = delayFloor();
        if (minDelay < floor) revert DelayBelowFloor(minDelay, floor);
    }

    /// @notice The lowest delay this chain allows: 72 h on Elysium mainnet, 0 elsewhere.
    /// @return The floor in seconds.
    function delayFloor() public view returns (uint256) {
        return block.chainid == MAINNET_CHAIN_ID ? DELAY_FLOOR : 0;
    }

    /// @notice The last second operation `id` can be executed: its ready time plus GRACE. 0 when the operation is
    ///         not pending (unset, cancelled or done).
    /// @param id The operation.
    /// @return The last second, inclusive.
    function expiresAt(bytes32 id) public view returns (uint256) {
        uint256 readyAt = getTimestamp(id);
        if (readyAt <= DONE_TIMESTAMP) return 0; // unset (0) or done (1)
        // a ready time within GRACE of 2^256 - 1 (a delay that large) saturates instead of overflowing
        return readyAt > type(uint256).max - GRACE ? type(uint256).max : readyAt + GRACE;
    }

    /// @notice Whether operation `id` is pending and its ready window has closed: it can no longer be executed, only
    ///         cancelled.
    /// @param id The operation.
    /// @return True once block.timestamp is past `expiresAt(id)`.
    function isOperationExpired(bytes32 id) public view returns (bool) {
        uint256 last = expiresAt(id);
        return last != 0 && block.timestamp > last;
    }

    /// @notice OZ's `execute`, refused once the operation's ready window has closed.
    function execute(address target, uint256 value, bytes calldata payload, bytes32 predecessor, bytes32 salt)
        public
        payable
        override
    {
        _checkWindow(hashOperation(target, value, payload, predecessor, salt));
        super.execute(target, value, payload, predecessor, salt);
    }

    /// @notice OZ's `executeBatch`, refused once the operation's ready window has closed.
    function executeBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt
    ) public payable override {
        _checkWindow(hashOperationBatch(targets, values, payloads, predecessor, salt));
        super.executeBatch(targets, values, payloads, predecessor, salt);
    }

    /// @notice Changes the delay for future operations. Only the timelock itself may call it (an executed
    ///         operation), and never below `delayFloor()`.
    /// @param newDelay The new delay in seconds.
    function updateDelay(uint256 newDelay) public override {
        uint256 floor = delayFloor();
        if (newDelay < floor) revert DelayBelowFloor(newDelay, floor);
        super.updateDelay(newDelay);
    }

    /// @dev Reverts `OperationExpired` when `id` is pending and past its ready window. Any other state is left to
    ///      OZ's own checks (an unset, waiting or done operation reverts there).
    function _checkWindow(bytes32 id) internal view {
        uint256 last = expiresAt(id);
        if (last != 0 && block.timestamp > last) revert OperationExpired(id, last);
    }
}
