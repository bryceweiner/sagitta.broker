// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibClone} from "solady/utils/LibClone.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IV4PoolOracle, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {MarketFixture} from "./MarketFixture.sol";
import {V4Kit} from "./V4Kit.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice MarketFixture plus V4 markets (C3): a real V4StateRoots and V4PoolOracle clones, readings injected into the
///         oracle's storage as post() writes them (V4Kit.inject, the proof window enforced), and commits that pay the
///         proof fee. A V4 market's source is its oracle, its coin currency1 of an (ETH, coin) key, so upOnRise is
///         false: the tick is the log price of ETH in the coin, and UP wins when it falls.
abstract contract V4MarketFixture is MarketFixture {
    uint64 internal constant FEE = 1.2e14;
    uint256 internal constant WINDOW = 120;
    uint256 internal constant GAP = 21_600;
    address internal constant PM = address(0x8366a39CC670B4001A1121B8F6A443A643e40951);

    V4StateRoots internal roots;
    address internal prover = makeAddr("prover");
    uint256 internal poolNonce;

    function _deployV4() internal {
        _deployCore();
        roots = new V4StateRoots(PM);
    }

    /// @notice A fresh pool oracle (an ETH/coin key with a distinct coin each time).
    function _newOracle() internal returns (address) {
        // forge-lint: disable-next-line(unsafe-typecast)
        PoolKey memory k = PoolKey(address(0), address(uint160(0xC0FFEE00) + uint160(++poolNonce)), 0, 200, address(0));
        return roots.deployPoolOracle(k);
    }

    /// @notice A V4 market on `oracle` with `fee`, seeded on a reading of the previous second at `tick`.
    function _listV4(address oracle, uint64 fee, int24 tick) internal returns (IMarketApi m) {
        _post(oracle, uint32(block.timestamp - 1), tick);
        m = _listV4NoSeedReading(oracle, fee);
    }

    function _listV4NoSeedReading(address oracle, uint64 fee) internal returns (IMarketApi m) {
        IMarket.Config memory c = _config(IMarket.MarketKind.V4, oracle, false, IMarket.FeedClass.Crypto);
        c.proofFee = fee;
        m = _list(c, 100);
    }

    /// @notice Stores the reading of second `tau` (it must be over and inside its window), posted by `prover`.
    function _post(address oracle, uint32 tau, int24 tick) internal {
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, tau, tick, uint160(2 ** 96 + uint256(uint24(tick))), prover);
    }

    function _postBy(address oracle, uint32 tau, int24 tick, address poster) internal {
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, tau, tick, uint160(2 ** 96 + uint256(uint24(tick))), poster);
    }

    /// @notice Posts the target (c + 1) of a ticket committed at `c` at `tick`, warping just past it first if needed.
    function _postTarget(address oracle, uint256 c, int24 tick) internal {
        if (block.timestamp <= c + 1) vm.warp(c + 2);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 1), tick);
    }

    function _fee(IMarketApi m) internal view returns (uint256) {
        return m.status() == IMarket.Status.Frozen ? 0 : m.config().proofFee;
    }

    function _mintV4(IMarketApi m, address who, IMarket.Side side, uint256 gross) internal returns (uint256 id) {
        uint256 v = gross + _fee(m);
        vm.prank(who);
        id = m.commitMint{value: v}(side, who, address(0), address(0));
    }

    function _redeemV4(IMarketApi m, address who, IMarket.Side side, uint256 shares) internal returns (uint256 id) {
        uint256 v = _fee(m);
        vm.prank(who);
        id = m.commitRedeem{value: v}(side, shares, who, address(0));
    }

    function _oracleOf(IMarketApi m) internal view returns (address) {
        return m.config().source;
    }

    /// @notice Both sides live on a V4 market: alice mints UP, bob mints DOWN, both filled at their target at `tick`.
    function _openBothV4(IMarketApi m, uint256 each, int24 tick) internal {
        _mintV4(m, alice, UP, each);
        _mintV4(m, bob, DOWN, each);
        _postTarget(_oracleOf(m), block.timestamp, tick);
        _exec(m);
    }

    /// @notice A loss run brought to the brink of its freeze (review B1's set-up): `loser` mints 0.001 ETH UP every 5 h,
    ///         each target withheld while a later reading is posted 125 s on and an execute settles it Lost, until one
    ///         more loss at or after runStart + MAX_WAIT (and within GAP of the last, at runStart + 165 h) makes the
    ///         freeze due. Returns runStart: the block time of the first loss (C9), 125 s after the first mint.
    function _matureLossRun(IMarketApi m, address loser) internal returns (uint256 runStart) {
        uint256 t0 = block.timestamp;
        address o = _oracleOf(m);
        for (uint256 k;; ++k) {
            uint256 c = t0 + k * 5 hours;
            if (c + 125 >= t0 + MAX_WAIT) break;
            vm.warp(c);
            _mintV4(m, loser, UP, 0.001 ether);
            vm.warp(c + 125);
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(o, uint32(block.timestamp - 1), 1000);
            _exec(m);
            require(m.status() == IMarket.Status.Active, "the run froze early");
        }
        runStart = t0 + 125;
        require(m.state().cursor == runStart, "one run, from the first loss");
    }

    /// @notice Escrow's meaning on V4 (I5, I47): pending mint gross plus the proof fee of every pending ticket that
    ///         paid one and has not matured.
    function _escrowMirror(IMarketApi m) internal view returns (uint256 want) {
        (uint64 head, uint64 tail) = m.queue();
        IMarket.State memory st = m.state();
        uint256 fee = m.config().proofFee;
        for (uint256 id = head; id < tail; ++id) {
            (IMarket.Ticket memory t,) = m.ticket(id);
            if (t.kind == IMarket.Kind.Mint) want += t.amount;
            if (t.feePaid && t.commitTime >= st.lastTime) want += fee;
        }
    }
}
