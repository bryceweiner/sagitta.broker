// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IUniswapV3PoolOracle} from "../../interfaces/IExternal.sol";
import {TwapMath} from "./TwapMath.sol";

/// @title V3Oracle
/// @notice Readings of a Uniswap V3 pool from its stored observations, a two-observation read
///         (core.md v2 §4.1, §4.2). A reading is the mean tick between two consecutive stored writes o' -> o, which is
///         exactly the pool's tick at the end of second o'.ts: V3 writes at most once per second, a swap writes the
///         pre-swap tick, and nothing changes the tick without writing. So a reading visible in second s closed by
///         s - 1, and no push, poke or revert inside second s, in any order and any number of blocks, changes it.
/// @dev Stateless, internal, plain staticcalls of the canonical pool (its views never revert, so a failure reverts
///      the caller). Rule zero: slot0 is read for observationIndex and observationCardinality only, never its tick,
///      sqrtPriceX96 or unlocked flag; observe() and liquidity() are never called; time comes only from the stored
///      observations. `newest` is the newest write and the one stored before it; `read` takes their mean tick with
///      TwapMath.twapWad. There is no stale-ring sampling and no checkpoint: a 2-obs market never samples, so a quiet
///      ring means no new reading until the pool writes again.
library V3Oracle {
    /// @notice Where a ticket's maturing pair stands.
    enum Status {
        // the first write after the commit's second, or the write after it, is not stored yet
        Pending,
        // the pair is stored: olderTs, newerTs and twapWad are its reading
        Ready,
        // the commit's anchor observation was overwritten: the ring wrapped past it. The pair itself can still be
        // stored for one or two more writes; a loss is declared early, never wrongly.
        Lost
    }

    /// @notice The newest stored pair: observations(i) and the write before it, i = slot0.observationIndex.
    /// @dev Needs cardinality >= 2, both writes initialized and o'.ts < o.ts, else ok = false. Gas: slot0 and two
    /// observation reads, 13.5k cold on the PONS pool (fork).
    /// @param pool The canonical coin/WETH V3 pool.
    /// @return ok Whether the pool holds a pair.
    /// @return olderTs The older write's timestamp: the reading's time, the second it closes.
    /// @return newerTs The newer write's timestamp: the reading's obs.
    /// @return twapWad The reading, T_end(olderTs) · 1e18 (always a whole tick).
    /// @return index slot0.observationIndex, returned whether or not ok.
    function newest(address pool)
        internal
        view
        returns (bool ok, uint32 olderTs, uint32 newerTs, int256 twapWad, uint16 index)
    {
        uint16 cardinality;
        (,, index, cardinality,,,) = IUniswapV3PoolOracle(pool).slot0();
        if (cardinality < 2) return (false, 0, 0, 0, index);
        (uint32 t1, int56 c1,, bool init1) = IUniswapV3PoolOracle(pool).observations(index);
        (uint32 t0, int56 c0,, bool init0) =
            IUniswapV3PoolOracle(pool).observations(index == 0 ? cardinality - 1 : index - 1);
        if (!init1 || !init0 || t0 >= t1) return (false, 0, 0, 0, index);
        return (true, t0, t1, TwapMath.twapWad(c0, c1, t0, t1), index);
    }

    /// @notice The anchor an Active Pool commit stores: slot0.observationIndex, the newest write at the commit.
    /// @param pool The canonical pool.
    /// @return index slot0.observationIndex.
    function anchor(address pool) internal view returns (uint16 index) {
        (,, index,,,,) = IUniswapV3PoolOracle(pool).slot0();
    }

    /// @notice A ticket's maturing pair: the first stored pair (a, b) whose older write a has a.ts > commitTime.
    /// @dev The reading is T_end(a.ts), the closing tick of a second that began after the commit's second ended.
    ///      Whoever makes write a picks when it happens, never its value: until it, the tick cannot change without
    ///      writing. That defeats any move landing within the second after the commit. A committer who also makes
    ///      write a itself (a 1-unit in-range burn at c + 1) fixes the reading at the tick live at its commit, unless
    ///      someone moves the tick later in that second (V2F-19): the rule defeats fast arbitrage, not a pending
    ///      move that lands more than a second later. The pair that straddles the commit is rejected outright: its
    ///      reading is the live tick at the commit.
    ///      From the anchor k = slot0.observationIndex at the commit (core.md v2 §4.2), with C the current cardinality
    ///      and succ(j) = j + 1 < C ? j + 1 : 0:
    ///        1. obs[k].ts > commitTime: Lost. Writes after the commit have ts >= commitTime, at most one per second,
    ///           and with C >= 2 the first lands on another index, so an overwrite of k has ts > commitTime, while an
    ///           intact obs[k] has ts <= commitTime.
    ///        2. i == k: Pending. Else a = succ(k); when obs[a].ts <= commitTime (a write in the commit's own second,
    ///           after the commit), a = succ(a). a == i: Pending.
    ///        3. Otherwise b = succ(a): Ready, with twapWad(obs[a], obs[b]).
    ///      While obs[k] is intact every later write is intact, and successors follow the current cardinality,
    ///      growth included: the write that bumps C lands on the old C, which succ reaches once slot0 reports the
    ///      new C. At most slot0 and 4 observation reads (14.3k cold with three on the PONS pool, fork); no ring walk
    ///      or timestamp search, which costs ⌈log2 C⌉ reads and cannot tell a lost first write from a kept one.
    /// @param pool The canonical pool.
    /// @param commitTime The ticket's commitTime (or the retire barrier's retireTime, or the re-latch's time once a
    ///        lost freeze pair moved the barrier).
    /// @param k The anchor stored at the commit (or retireAnchor, or the re-latch's anchor).
    /// @return status Pending, Ready or Lost.
    /// @return olderTs Ready: a.ts, the reading's time. Otherwise 0.
    /// @return newerTs Ready: b.ts, the reading's obs. Otherwise 0.
    /// @return twapWad Ready: T_end(a.ts) · 1e18. Otherwise 0.
    function maturing(address pool, uint256 commitTime, uint16 k)
        internal
        view
        returns (Status status, uint32 olderTs, uint32 newerTs, int256 twapWad)
    {
        (,, uint16 i, uint16 cardinality,,,) = IUniswapV3PoolOracle(pool).slot0();
        if (lost(pool, commitTime, k)) return (Status.Lost, 0, 0, 0);
        if (i == k) return (Status.Pending, 0, 0, 0);
        uint256 a = _succ(k, cardinality);
        (uint32 ta, int56 ca,,) = IUniswapV3PoolOracle(pool).observations(a);
        if (ta <= commitTime) {
            if (a == i) return (Status.Pending, 0, 0, 0);
            a = _succ(a, cardinality);
            (ta, ca,,) = IUniswapV3PoolOracle(pool).observations(a);
        }
        if (a == i) return (Status.Pending, 0, 0, 0);
        (uint32 tb, int56 cb,,) = IUniswapV3PoolOracle(pool).observations(_succ(a, cardinality));
        return (Status.Ready, ta, tb, TwapMath.twapWad(ca, cb, ta, tb));
    }

    /// @notice maturing's rule 1 on its own: whether the anchor observation k stored at a commit at commitTime has been
    ///         overwritten (obs[k].ts > commitTime). One observation read; no slot0.
    /// @dev Monotone in commit order on one pool: an anchor is the newest write at its commit, and the ring overwrites
    ///      its oldest write first, so a later commit's anchor outlives an earlier one's (Market._firstNotLost).
    /// @param pool The canonical pool.
    /// @param commitTime The ticket's commitTime.
    /// @param k The anchor stored at the commit.
    /// @return gone Whether the anchor was overwritten.
    function lost(address pool, uint256 commitTime, uint16 k) internal view returns (bool gone) {
        (uint32 tk,,,) = IUniswapV3PoolOracle(pool).observations(k);
        return tk > commitTime;
    }

    /// @dev The ring's next index under cardinality c (Oracle.write's (index + 1) % cardinality).
    function _succ(uint256 j, uint256 c) private pure returns (uint256) {
        unchecked {
            return j + 1 < c ? j + 1 : 0;
        }
    }
}
