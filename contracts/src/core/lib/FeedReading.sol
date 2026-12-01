// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibCall} from "solady/utils/LibCall.sol";
import {IChainlinkProxy} from "../../interfaces/IExternal.sol";
import {IMarket} from "../../interfaces/IMarket.sol";
import {FeedMath} from "./FeedMath.sol";
import {Find, Reading} from "./Reading.sol";

/// @title FeedReading
/// @notice Readings of a feed through its proxyAddress, round by round (core.md v2 §4.3, §4.5): every round applies
///         once, in id order, never merged; phases continue in order; a round matures tickets by its observation time
///         less FEED_LAG (POOL_LAG on a Pool-class feed, a memecoin's pool reading); older and invalid rounds are
///         consumed without effect. On Elysium every feed is a RelayedFeed
///         (src/relay/RelayedFeed.sol): one phase of rounds that the signer set signs, with each round's flags in the
///         fifth reply word, where Chainlink answers answeredInRound. The signer sets the Solana line's two flags
///         (docs/decisions.md, "Flags"). CLOSURE marks the first reading after the issuer's closure, which pays its
///         move and matures nothing new. STEP marks a round whose move is its own: on a stock token's feed, a reading
///         across a corporate action; on a copied Chainlink feed, a copy that follows every Chainlink round since the
///         last copy, none of which moved the price (the relay's step rule), which is the ordinary copy. Only a
///         flagged round's move of 2,000 ticks or more applies unpaid (the Market's _apply). A round that repeats the
///         last price applies like any other, since Jupiter repeats prices at new block ids, and silence never closes
///         a market.
/// @dev Internal. Every read is a gas-checked try-staticcall with an exact reply bound: the
///      caller must hold READ_GAS · 64/63 + CALL_RESERVE before each one, else the whole call reverts
///      InsufficientGas, so no caller can starve a read into "no round", a phase rollover, a refund or a freeze
///      (I20). A revert, a reply of the wrong length or an out-of-range word is a failed read; failed reads give
///      None (retried later) and never a decision, except that a failed or empty next round lets the cursor move on
///      to a later phase the proxy already reports. The proxy's owner can repoint it at any time (external trust,
///      core.md R4), and only a permissioned requester can call requestNewRound (V2F-14: the setup checks and the
///      keeper alerts cover it; no reader can tell a requested round from any other).
library FeedReading {
    /// @dev Gas each read may use: the first round costs 16.6k cold, phase decimals 8.7k (core.md §12).
    uint256 internal constant READ_GAS = 60_000;
    /// @dev Gas kept back past each read, as the Market's CALL_RESERVE (core.md §3.1).
    uint256 internal constant CALL_RESERVE = 40_000;
    /// @dev Round reads per `next` call: the next round, then at most three later phases' first rounds.
    uint256 internal constant MAX_PHASE_STEPS = 4;
    /// @dev The flags a relayed round carries in its fifth reply word (the signers' byte, which RelayedFeed stores as
    ///      signed). This version reads these two bits and ignores the others.
    uint8 internal constant CLOSURE = 1;
    uint8 internal constant STEP = 2;

    /// @notice One phase aggregator's decimals, kept for the rest of one Market call, and the market's feed class as
    ///         the lag needs it.
    struct Cache {
        uint16 phase;
        uint8 decimals;
        bool set;
        // the market's feed is Pool-class: its rounds mature at POOL_LAG, their flags unread (MarketCore._next sets it)
        bool pool;
    }

    /// @dev A getRoundData result: Ok, NotYet (updatedAt == 0, a round past the latest) or Fail.
    enum RoundStatus {
        Ok,
        NotYet,
        Fail
    }

    struct Round {
        int256 answer;
        uint256 startedAt;
        uint256 updatedAt;
        // the fifth reply word: the relayed round's flags, at most 255
        uint256 flags;
    }

    /// @notice The round after `cursor`, classified for the Market to apply.
    /// @dev Reads round (ph, n + 1) of the cursor's phase ph. When that round is empty or fails and the proxy reports
    ///      a later phase, continues at (ph + 1, 1), so an old aggregator that reverts past its latest round is
    ///      followed too and a superseded phase whose first round is empty or failing is passed over; at most
    ///      MAX_PHASE_STEPS round reads. Old-phase rounds therefore drain before a switch. When every read fails and
    ///      the steps ran out on a phase the proxy reports (MAX_PHASE_STEPS - 1 superseded phases passed), the call
    ///      returns that progress as a round consumed without effect (EmptyPhases) with cursor (that phase, 0), so the
    ///      next call starts there: any run of empty phases is crossed, three per reading (fix round 3; before, the
    ///      skip was never kept and three empty phases stranded the cursor for good). Of the round found, with
    ///      obs = min(startedAt, updatedAt):
    ///        - obs <= lastObs: Older (a phase overlap);
    ///        - its phase aggregator's decimals() unreadable: None;
    ///        - FeedMath.tickWad invalid: Invalid;
    ///        - otherwise valid, with its flags and time = obs - FEED_LAG (FeedMath.maturityTime's Crypto class), or
    ///          time = lastTime when the round carries CLOSURE, so it matures nothing new; on a Pool-class feed (the
    ///          cache says so) time = obs - POOL_LAG (maturityTime's Pool class) and the flags are dropped, so neither
    ///          CLOSURE nor STEP applies.
    ///      Older, Invalid and EmptyPhases come back Found with valid = false: the cursor moves past them and nothing
    ///      else changes. None: the next round is not written yet, every read failed, the decimals could not be
    ///      read, or the cursor's round number is exhausted with no later phase. Held is never returned: a repeated
    ///      price is a reading.
    ///      Which phase prices a round is the proxy's to say. If an old aggregator kept receiving rounds after a
    ///      switch (not seen), a poke landing in a gap between them would move the cursor to the new phase for good
    ///      (V2F-13): no data-only rule can tell without the switch time, so the keeper watches phaseId() and
    ///      proposedAggregator() instead.
    /// @param proxy The feed's proxyAddress (a clone arg).
    /// @param cursor phase << 32 | round of the last round consumed.
    /// @param lastObs The observation time of the last valid round applied.
    /// @param lastTime The market's maturity time so far, a CLOSURE round's time.
    /// @param cache Decimals already read in this call, updated in place, and the feed's class (`pool`), set by the
    ///        caller.
    /// @return find None or Found.
    /// @return r The round as a reading (zero when None).
    function next(address proxy, uint48 cursor, uint40 lastObs, uint40 lastTime, Cache memory cache)
        internal
        view
        returns (Find find, Reading memory r)
    {
        uint256 ph;
        uint256 n;
        Round memory d;
        {
            bool passed;
            (ph, n, d, passed) = _locate(proxy, cursor);
            if (passed) return (Find.Found, _label(r, ph, 0, IMarket.SkipReason.EmptyPhases));
        }
        if (n == 0) return (Find.None, r);
        uint256 obs = d.startedAt < d.updatedAt ? d.startedAt : d.updatedAt;
        if (obs <= lastObs) return (Find.Found, _label(r, ph, n, IMarket.SkipReason.Older));
        (bool okDec, uint256 dec) = _decimals(proxy, ph, cache);
        if (!okDec) return (Find.None, r);
        (bool okTick, int256 tick) = FeedMath.tickWad(d.answer, dec);
        if (!okTick) return (Find.Found, _label(r, ph, n, IMarket.SkipReason.Invalid));
        _label(r, ph, n, IMarket.SkipReason.Older); // a valid reading: skip keeps the default
        r.tickWad = tick;
        // a pool round's flags are not read (the signers set none): every move pays and every round matures
        // casting to 'uint8' is safe because _round refuses a fifth word above 255
        // forge-lint: disable-next-line(unsafe-typecast)
        if (!cache.pool) r.flags = uint8(d.flags);
        // casting to 'uint40' is safe because obs - lag <= obs <= updatedAt <= block.timestamp
        // forge-lint: disable-next-line(unsafe-typecast)
        r.time =
            uint40(FeedMath.maturityTime(cache.pool ? IMarket.FeedClass.Pool : IMarket.FeedClass.Crypto, obs, lastObs));
        if (r.flags & CLOSURE != 0) r.time = lastTime;
        // forge-lint: disable-next-line(unsafe-typecast)
        r.obs = uint40(obs);
        r.valid = true;
        return (Find.Found, r);
    }

    /// @notice The proxy's latest round, for seed(): its tick, with time = obs = min(startedAt, updatedAt).
    /// @dev None when latestRoundData fails, is empty or in the future, or names a round that cannot be a cursor
    ///      (round 0, or 2^32 and above), or when its phase aggregator's decimals cannot be read. An invalid answer
    ///      comes back Found with valid = false (seed() refuses it).
    /// @param proxy The feed's proxyAddress.
    /// @param cache Decimals already read in this call; updated in place.
    /// @return find None or Found.
    /// @return r The round as a reading.
    function latest(address proxy, Cache memory cache) internal view returns (Find find, Reading memory r) {
        (bool ok, uint256 id, Round memory d) = _latestRound(proxy);
        if (!ok) return (Find.None, r);
        uint256 ph = id >> 64;
        // casting to 'uint64' is intended: the low 64 bits are the aggregator's round (EACAggregatorProxy.parseIds)
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 n = uint64(id);
        if (n == 0 || n > type(uint32).max) return (Find.None, r);
        (bool okDec, uint256 dec) = _decimals(proxy, ph, cache);
        if (!okDec) return (Find.None, r);
        (bool okTick, int256 tick) = FeedMath.tickWad(d.answer, dec);
        // id < 2^80 and n < 2^32, so (ph << 64) | n is id itself
        _label(r, ph, n, IMarket.SkipReason.Invalid);
        if (!okTick) return (Find.Found, r);
        uint256 obs = d.startedAt < d.updatedAt ? d.startedAt : d.updatedAt;
        r.tickWad = tick;
        // casting to 'uint40' is safe because obs <= updatedAt <= block.timestamp
        // forge-lint: disable-next-line(unsafe-typecast)
        r.time = uint40(obs);
        // forge-lint: disable-next-line(unsafe-typecast)
        r.obs = uint40(obs);
        r.valid = true;
        r.skip = IMarket.SkipReason.Older;
        return (Find.Found, r);
    }

    /// @dev The first readable round after `cursor`: (ph, n + 1), then round 1 of each later phase the proxy reports,
    ///      at most MAX_PHASE_STEPS round reads and one phaseId() read. n = 0 when there is none yet; `passed` when the
    ///      reads ran out on round 1 of a phase no later than phaseId() after passing MAX_PHASE_STEPS - 1 superseded
    ///      phases, each with an empty or failing next round (ph is then that last phase).
    function _locate(address proxy, uint48 cursor)
        private
        view
        returns (uint256 ph, uint256 n, Round memory d, bool passed)
    {
        ph = cursor >> 32;
        // casting to 'uint32' is intended: the cursor's low 32 bits are its round
        // forge-lint: disable-next-line(unsafe-typecast)
        n = uint256(uint32(cursor)) + 1;
        uint256 latestPhase;
        bool phaseRead;
        for (uint256 step = 1;; ++step) {
            RoundStatus st;
            (st, d) = _round(proxy, ph, n);
            if (st == RoundStatus.Ok) return (ph, n, d, false);
            // every phase before ph was superseded (latestPhase > it) with nothing next in it: keep that progress
            if (step == MAX_PHASE_STEPS) return (ph, 0, d, true);
            if (!phaseRead) {
                bool ok;
                (ok, latestPhase) = _phaseId(proxy);
                if (!ok) return (0, 0, d, false);
                phaseRead = true;
            }
            if (latestPhase <= ph) return (0, 0, d, false);
            ++ph;
            n = 1;
        }
    }

    /// @dev Labels `r` as round (ph, n), consumed without effect for `why` unless the caller then marks it valid.
    function _label(Reading memory r, uint256 ph, uint256 n, IMarket.SkipReason why)
        private
        pure
        returns (Reading memory)
    {
        // casting to 'uint48' and 'uint80' is safe because ph < 2^16 and n < 2^32
        // forge-lint: disable-next-line(unsafe-typecast)
        r.cursor = uint48((ph << 32) | n);
        // forge-lint: disable-next-line(unsafe-typecast)
        r.roundId = uint80((ph << 64) | n);
        r.skip = why;
        return r;
    }

    /// @dev latestRoundData(): fails on a revert, a reply other than 160 bytes, an empty or future round, an id past
    ///      uint80, or a fifth word above 255 (no relayed round's flags).
    function _latestRound(address proxy) private view returns (bool ok, uint256 id, Round memory d) {
        _gasCheck();
        (bool success, bool exceeded, bytes memory ret) = LibCall.tryStaticCall(
            proxy, READ_GAS, 160, abi.encodeWithSelector(IChainlinkProxy.latestRoundData.selector)
        );
        if (!success || exceeded || ret.length != 160) return (false, 0, d);
        (id, d.answer, d.startedAt, d.updatedAt, d.flags) =
            abi.decode(ret, (uint256, int256, uint256, uint256, uint256));
        ok = d.updatedAt != 0 && d.updatedAt <= block.timestamp && id >> 80 == 0 && d.flags <= type(uint8).max;
    }

    /// @dev getRoundData(ph << 64 | n): a revert or a reply other than 160 bytes is Fail; updatedAt == 0 is NotYet
    ///      (DualAggregator and RelayedFeed answer a round past their latest with zeros); a returned id other than
    ///      the one requested, updatedAt in the future, or a fifth word above 255 (no relayed round's flags) is Fail.
    ///      A round number past uint32 is Fail without a read.
    ///      The hot path (one read per round, up to 32 per call): one staticcall into scratch memory past the free
    ///      pointer, with the reply size checked exactly, so nothing is allocated, copied or decoded. The struct's
    ///      words are meaningful only when the status is Ok.
    function _round(address proxy, uint256 ph, uint256 n) private view returns (RoundStatus, Round memory d) {
        if (n > type(uint32).max) return (RoundStatus.Fail, d);
        uint256 rid = (ph << 64) | n;
        _gasCheck();
        bool ok;
        uint256 id;
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, shl(224, 0x9a6fc8f5)) // getRoundData(uint80)
            mstore(add(m, 0x04), rid)
            // Yul evaluates arguments right to left: call first, then test the reply's size
            ok := staticcall(READ_GAS, proxy, m, 0x24, m, 0xa0)
            ok := and(ok, eq(returndatasize(), 0xa0))
            id := mload(m)
            mstore(d, mload(add(m, 0x20))) // answer
            mstore(add(d, 0x20), mload(add(m, 0x40))) // startedAt
            mstore(add(d, 0x40), mload(add(m, 0x60))) // updatedAt
            mstore(add(d, 0x60), mload(add(m, 0x80))) // flags
        }
        if (!ok) return (RoundStatus.Fail, d);
        if (d.updatedAt == 0) return (RoundStatus.NotYet, d);
        if (id != rid || d.updatedAt > block.timestamp || d.flags > type(uint8).max) return (RoundStatus.Fail, d);
        return (RoundStatus.Ok, d);
    }

    /// @dev proxy.phaseId(), the proxy's current phase.
    function _phaseId(address proxy) private view returns (bool ok, uint256 phase) {
        _gasCheck();
        (bool success, bool exceeded, bytes memory ret) =
            LibCall.tryStaticCall(proxy, READ_GAS, 32, abi.encodeWithSelector(IChainlinkProxy.phaseId.selector));
        if (!success || exceeded || ret.length != 32) return (false, 0);
        phase = abi.decode(ret, (uint256));
        ok = phase <= type(uint16).max;
    }

    /// @dev phaseAggregators(ph).decimals(), read once per phase per call.
    function _decimals(address proxy, uint256 ph, Cache memory cache) private view returns (bool, uint256) {
        if (cache.set && cache.phase == ph) return (true, cache.decimals);
        _gasCheck();
        (bool success, bool exceeded, bytes memory ret) = LibCall.tryStaticCall(
            proxy, READ_GAS, 32, abi.encodeWithSelector(IChainlinkProxy.phaseAggregators.selector, ph)
        );
        if (!success || exceeded || ret.length != 32) return (false, 0);
        uint256 aggregator = abi.decode(ret, (uint256));
        if (aggregator == 0 || aggregator >> 160 != 0) return (false, 0);
        _gasCheck();
        (success, exceeded, ret) = LibCall.tryStaticCall(
            // casting to 'uint160' is safe because the word was checked to fit
            // forge-lint: disable-next-line(unsafe-typecast)
            address(uint160(aggregator)),
            READ_GAS,
            32,
            abi.encodeWithSelector(IChainlinkProxy.decimals.selector)
        );
        if (!success || exceeded || ret.length != 32) return (false, 0);
        uint256 dec = abi.decode(ret, (uint256));
        if (dec > type(uint8).max) return (false, 0);
        // casting to 'uint16' and 'uint8' is safe because ph < 2^16 and dec was checked to fit
        // forge-lint: disable-next-line(unsafe-typecast)
        cache.phase = uint16(ph);
        // forge-lint: disable-next-line(unsafe-typecast)
        cache.decimals = uint8(dec);
        cache.set = true;
        return (true, dec);
    }

    /// @dev EIP-150: a read gets its full READ_GAS only while gasleft() >= READ_GAS · 64/63 plus what the caller
    ///      still needs afterwards.
    function _gasCheck() private view {
        uint256 need = READ_GAS * 64 / 63 + CALL_RESERVE;
        if (gasleft() < need) revert IMarket.InsufficientGas(need, gasleft());
    }
}
