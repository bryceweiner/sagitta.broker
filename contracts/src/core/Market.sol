// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../interfaces/IMarket.sol";
import {IMarketApi} from "../interfaces/IMarketApi.sol";

/// @title Market
/// @notice The implementation every market clone points to: a router that sends each IMarketApi selector to the facet
///         that holds it, by delegatecall, so the facet runs on the clone's storage and reads the clone's args.
///         Elysium caps a contract at 24,576 bytes, and the Market's code, kept as it is, runs to about 51 KB, so it
///         is split into four facets over one storage layout (MarketCore): MarketExec, MarketCommit, MarketSettle and
///         MarketMisc (docs/decisions.md, "The Market split"). The router has no state and no admin, and its facets
///         are fixed at construction.
/// @dev As before the split, the implementation itself is no market: a selector its facet guards with onlyClone
///      reverts NotClone when called on the router (each facet's own onlyClone guards calls on the facet). The views
///      and params() answer anywhere, as they did. A selector the Market does not have, and a plain transfer, revert
///      with no data, as a contract without a fallback does. The constructor checks that the four facets carry the
///      same parameters, so every facet sees the same immutables.
contract Market {
    // slither-disable-start naming-convention
    address internal immutable SELF;
    address internal immutable EXEC;
    address internal immutable COMMIT;
    address internal immutable SETTLE;
    address internal immutable MISC;

    // slither-disable-end naming-convention

    /// @param exec MarketExec: poke and execute.
    /// @param commit MarketCommit: seed, the commits and donate.
    /// @param settle MarketSettle: settleTicket and the views.
    /// @param misc MarketMisc: convert, reclaim, retire, the claims, collectFees and needsWork.
    constructor(address exec, address commit, address settle, address misc) {
        bytes32 p = keccak256(abi.encode(IMarketApi(misc).params()));
        if (
            keccak256(abi.encode(IMarketApi(exec).params())) != p
                || keccak256(abi.encode(IMarketApi(commit).params())) != p
                || keccak256(abi.encode(IMarketApi(settle).params())) != p
        ) revert IMarket.BadParams();
        SELF = address(this);
        EXEC = exec;
        COMMIT = commit;
        SETTLE = settle;
        MISC = misc;
    }

    /// @notice The four facets, in the constructor's order.
    function facets() external view returns (address exec, address commit, address settle, address misc) {
        return (EXEC, COMMIT, SETTLE, MISC);
    }

    // slither-disable-next-line locked-ether
    fallback() external payable {
        (address facet, bool cloneOnly) = _route(msg.sig);
        if (facet == address(0)) {
            assembly {
                revert(0, 0)
            }
        }
        if (cloneOnly && address(this) == SELF) revert IMarket.NotClone();
        // calldata to memory from 0 and the reply over it: the call ends in this block, so no Solidity memory is read
        // after it
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), facet, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }

    /// @dev A plain transfer reverts with no data, as before the split. The fallback would refuse it too (no selector
    ///      routes); this says so in the ABI, as solc asks of a contract with a payable fallback.
    // slither-disable-next-line locked-ether
    receive() external payable {
        assembly {
            revert(0, 0)
        }
    }

    /// @dev The facet that holds selector `s`, and whether that function is onlyClone; (0, false) for any other.
    function _route(bytes4 s) internal view returns (address facet, bool cloneOnly) {
        if (s == IMarketApi.execute.selector || s == IMarketApi.poke.selector) return (EXEC, true);
        if (
            s == IMarketApi.commitMint.selector || s == IMarketApi.commitRedeem.selector
                || s == IMarketApi.commitRedeemEpoch.selector || s == IMarketApi.donate.selector
                || s == IMarketApi.seed.selector
        ) return (COMMIT, true);
        if (
            s == IMarketApi.convert.selector || s == IMarketApi.reclaim.selector || s == IMarketApi.retire.selector
                || s == IMarketApi.claim.selector || s == IMarketApi.claimFor.selector
                || s == IMarketApi.collectFees.selector
        ) return (MISC, true);
        if (s == IMarketApi.needsWork.selector || s == IMarketApi.params.selector) return (MISC, false);
        if (
            s == IMarketApi.settleTicket.selector || s == IMarketApi.pots.selector || s == IMarketApi.nav.selector
                || s == IMarketApi.isLive.selector || s == IMarketApi.leverage.selector
                || s == IMarketApi.previewMint.selector || s == IMarketApi.previewRedeem.selector
                || s == IMarketApi.ticket.selector || s == IMarketApi.tickets.selector
                || s == IMarketApi.matured.selector || s == IMarketApi.stuckReturn.selector
                || s == IMarketApi.status.selector || s == IMarketApi.freezeDue.selector
                || s == IMarketApi.queue.selector || s == IMarketApi.config.selector || s == IMarketApi.state.selector
                || s == IMarketApi.owed.selector || s == IMarketApi.referrerOf.selector
                || s == IMarketApi.accountSnapshot.selector || s == IMarketApi.liabilities.selector
                || s == IMarketApi.epoch.selector || s == IMarketApi.epochInfo.selector
                || s == IMarketApi.previewConvert.selector
        ) return (SETTLE, false);
        return (address(0), false);
    }
}
