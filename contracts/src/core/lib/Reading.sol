// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../interfaces/IMarket.sol";

/// @notice What a reader found for the Market's next step (core.md v2 §5.3 `_next`).
enum Find {
    // nothing to apply yet: retried later (the MAX_WAIT rule turns lasting silence into a freeze)
    None,
    // a reading to apply (Feed: possibly one consumed without effect, `valid` false)
    Found,
    // Pool only: the barrier's anchor was overwritten (V3Oracle.Status.Lost); FeedReading never returns it
    Lost
}

/// @notice One reading as the Market applies it (core.md v2 §5.3). Pool readings carry cursor 0, roundId 0 and
///         valid true; a Feed round consumed without effect carries valid false, its skip reason, its cursor and its
///         roundId, and zeros elsewhere.
struct Reading {
    // the reading's 1e18-scaled tick (Pool: T_end(time) · 1e18; Feed: FeedMath.tickWad)
    int256 tickWad;
    // maturity time: a ticket is due once commitTime < lastTime = max of these (Pool: the older write's second)
    uint40 time;
    // data time (Pool: the newer write; Feed: min(startedAt, updatedAt))
    uint40 obs;
    // Feed: phase << 32 | round of this round. Pool: 0
    uint48 cursor;
    // Feed: phase << 64 | round, as the proxy numbers it. Pool: 0
    uint80 roundId;
    // false for a Feed round consumed without effect
    bool valid;
    // why such a round was consumed (meaningful only when valid is false)
    IMarket.SkipReason skip;
    // Feed: the relayed round's flags (FeedReading.CLOSURE, FeedReading.STEP). Pool and V4: 0
    uint8 flags;
}
