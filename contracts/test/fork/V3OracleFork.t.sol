// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {V3Oracle} from "../../src/core/lib/V3Oracle.sol";
import {RhAddresses} from "../utils/RhAddresses.sol";
import {ForkSwapper, IV3SwapPool} from "../utils/ForkSwapper.sol";

/// @notice V3Oracle across a frame, with the gas each read used inside the frame.
contract V3OracleGasReader {
    function newest(address pool)
        external
        view
        returns (uint256 gasUsed, bool ok, uint32 olderTs, uint32 newerTs, int256 twapWad, uint16 index)
    {
        uint256 g = gasleft();
        (ok, olderTs, newerTs, twapWad, index) = V3Oracle.newest(pool);
        gasUsed = g - gasleft();
    }

    function maturing(address pool, uint256 commitTime, uint16 k)
        external
        view
        returns (uint256 gasUsed, V3Oracle.Status status, uint32 olderTs, uint32 newerTs, int256 twapWad)
    {
        uint256 g = gasleft();
        (status, olderTs, newerTs, twapWad) = V3Oracle.maturing(pool, commitTime, k);
        gasUsed = g - gasleft();
    }
}

/// @notice V3Oracle against the real PONS/WETH 1% pool on a live Robinhood Chain fork (core.md v2 §10
///         fork/V3OracleFork.t.sol). Every expectation is computed independently from raw slot0 and observations
///         reads: the newest pair, an anchor found by scanning the ring, the first pair after a commit time, and the
///         exact mean tick. These tests need the network and skip unless FORK=1 and RH_RPC_URL are set:
///             FORK=1 RH_RPC_URL=<node> forge test --match-path 'test/fork/*'
/// @dev Forks a few blocks behind head (public endpoints keep state ~64-110 blocks). Swaps run on the local fork only.
contract V3OracleForkTest is Test {
    uint256 internal constant HEAD_LAG = 5;
    address internal constant POOL = RhAddresses.PONS_WETH_POOL;

    bool internal live;
    V3OracleGasReader internal reader;

    function setUp() public {
        live = vm.envOr("FORK", false);
        if (!live) return;
        string memory url = vm.rpcUrl("rh");
        vm.createSelectFork(url, _uint(vm.rpc(url, "eth_blockNumber", "[]")) - HEAD_LAG);
        reader = new V3OracleGasReader();
    }

    modifier onlyLive() {
        if (!live) vm.skip(true, "needs the network: set FORK=1 and RH_RPC_URL");
        _;
    }

    // ───────────────────────────── raw reads (independent of V3Oracle) ─────────────────────────────

    function _slot0() internal view returns (uint256 index, uint256 cardinality, int256 liveTick) {
        (bool ok, bytes memory ret) = POOL.staticcall(abi.encodeWithSignature("slot0()"));
        require(ok && ret.length == 224, "slot0");
        (, liveTick, index, cardinality,,,) =
            abi.decode(ret, (uint256, int256, uint256, uint256, uint256, uint256, uint256));
    }

    function _obs(uint256 i) internal view returns (uint256 ts, int256 cumulative, bool initialized) {
        (bool ok, bytes memory ret) = POOL.staticcall(abi.encodeWithSignature("observations(uint256)", i));
        require(ok && ret.length == 128, "observations");
        uint256 init;
        (ts, cumulative,, init) = abi.decode(ret, (uint256, int256, uint256, uint256));
        initialized = init == 1;
    }

    function _back(uint256 i, uint256 by, uint256 c) internal pure returns (uint256) {
        return (i + c - by % c) % c;
    }

    /// @dev The exact mean tick of the pair (x, y), 1e18-scaled. By the lemma of core.md §4.1 one tick held over the
    ///      whole interval, so the cumulative difference divides exactly.
    function _pairTick(uint256 x, uint256 y) internal view returns (uint256 tsX, uint256 tsY, int256 tick) {
        int256 cx;
        int256 cy;
        (tsX, cx,) = _obs(x);
        (tsY, cy,) = _obs(y);
        require(tsY > tsX, "consecutive writes are in increasing seconds");
        // casting to 'int256' is safe because timestamps fit in 32 bits
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 dt = int256(tsY - tsX);
        assertEq((cy - cx) % dt, 0, "the pair spans one tick: the cumulative divides exactly");
        tick = (cy - cx) / dt * 1e18;
    }

    // ───────────────────────────── tests ─────────────────────────────

    function test_fork_poolIsPonsWethOnePercent() public onlyLive {
        assertEq(IV3SwapPool(POOL).token0(), RhAddresses.WETH);
        assertEq(IV3SwapPool(POOL).token1(), RhAddresses.PONS);
        assertEq(IV3SwapPool(POOL).fee(), 10_000);
        (bool ok, bytes memory ret) = RhAddresses.V3_FACTORY
            .staticcall(
                abi.encodeWithSignature("getPool(address,address,uint24)", RhAddresses.PONS, RhAddresses.WETH, 10_000)
            );
        assertTrue(ok);
        assertEq(abi.decode(ret, (address)), POOL, "the factory's PONS/WETH 1% pool");
        (, uint256 c,) = _slot0();
        assertGe(c, 1_024, "cardinality at least MIN_CARDINALITY");
    }

    /// newest(): the pair (observationIndex - 1, observationIndex), its two timestamps and its exact tick.
    function test_fork_newestMatchesStoredPair() public onlyLive {
        (uint256 i, uint256 c,) = _slot0();
        (uint256 t0, uint256 t1, int256 tick) = _pairTick(_back(i, 1, c), i);
        (, bool ok, uint32 ta, uint32 tb, int256 tw, uint16 index) = reader.newest(POOL);
        assertTrue(ok);
        assertEq(index, i);
        assertEq(ta, t0);
        assertEq(tb, t1);
        assertEq(tw, tick);
        assertLe(tb, block.timestamp);
        assertLe(tw, 887_272e18);
        assertGe(tw, -887_272e18);
    }

    /// maturing() against a scan of the ring, for commits at many points of the stored history: after a write in
    /// its own second (the anchor is that write), before a write in its own second (the anchor is the write before,
    /// so the same-second write is skipped), and between writes.
    function test_fork_maturingMatchesIndependentScan() public onlyLive {
        (uint256 i, uint256 c,) = _slot0();
        // sized for a public endpoint's ~6 s state window
        uint256[5] memory backs = [uint256(3), 5, 34, 377, 987];
        for (uint256 j; j < backs.length; ++j) {
            uint256 k = _back(i, backs[j], c);
            (uint256 tk,,) = _obs(k);
            uint256 a = (k + 1) % c;
            uint256 b = (k + 2) % c;
            // a commit at tk, after write k in its own second: matures at (k + 1, k + 2)
            _checkReady(tk, k, a, b);
            // a commit at the next write's second, before that write: the anchor is still k; skips k + 1
            (uint256 ta,,) = _obs(a);
            _checkReady(ta, k, b, (k + 3) % c);
            // a commit strictly between the writes, when they are more than a second apart
            if (ta > tk + 1) _checkReady(tk + 1, k, a, b);
        }
    }

    function _checkReady(uint256 commitTime, uint256 k, uint256 a, uint256 b) internal view {
        (uint256 ta, uint256 tb, int256 tick) = _pairTick(a, b);
        assertGt(ta, commitTime, "a.ts > commitTime");
        (
            ,
            V3Oracle.Status st,
            uint32 olderTs,
            uint32 newerTs,
            int256 tw
            // casting to 'uint16' is safe because k < cardinality <= 65535
            // forge-lint: disable-next-line(unsafe-typecast)
        ) = reader.maturing(POOL, commitTime, uint16(k));
        assertEq(uint8(st), uint8(V3Oracle.Status.Ready), "Ready");
        assertEq(olderTs, ta);
        assertEq(newerTs, tb);
        assertEq(tw, tick);
    }

    /// Pending at the head of the ring, Lost for an anchor the ring has wrapped past.
    function test_fork_maturingPendingAndLost() public onlyLive {
        (uint256 i, uint256 c,) = _slot0();
        (uint256 ti,,) = _obs(i);
        // casting to 'uint16' is safe because indices are below the cardinality
        // forge-lint: disable-next-line(unsafe-typecast)
        (, V3Oracle.Status st,,,) = reader.maturing(POOL, ti, uint16(i));
        assertEq(uint8(st), uint8(V3Oracle.Status.Pending), "no write since the commit");
        uint256 prev = _back(i, 1, c);
        (uint256 tp,,) = _obs(prev);
        // forge-lint: disable-next-line(unsafe-typecast)
        (, st,,,) = reader.maturing(POOL, tp, uint16(prev));
        assertEq(uint8(st), uint8(V3Oracle.Status.Pending), "only a is stored");
        // the oldest slot was overwritten after any commit before its write
        uint256 oldest = (i + 1) % c;
        (uint256 to,,) = _obs(oldest);
        // forge-lint: disable-next-line(unsafe-typecast)
        (, st,,,) = reader.maturing(POOL, to - 1, uint16(oldest));
        assertEq(uint8(st), uint8(V3Oracle.Status.Lost));
    }

    /// core.md §10's limits, cold: newest <= 15k, maturing <= 18k.
    function test_fork_newestGasCold() public onlyLive {
        (uint256 used, bool ok,,,,) = reader.newest(POOL);
        assertTrue(ok);
        emit log_named_uint("newest gas, cold", used);
        assertLe(used, 15_000);
    }

    function test_fork_maturingGasCold() public onlyLive {
        // an anchor 40 writes back, read cold: slot0 and three observations (k, a, b)
        (uint256 i, uint256 c,) = _slot0();
        uint256 k = _back(i, 40, c);
        (uint256 tk,,) = _obs(k);
        vm.cool(POOL);
        // forge-lint: disable-next-line(unsafe-typecast)
        (uint256 used, V3Oracle.Status st,,,) = reader.maturing(POOL, tk, uint16(k));
        assertEq(uint8(st), uint8(V3Oracle.Status.Ready));
        emit log_named_uint("maturing gas, cold", used);
        assertLe(used, 18_000);
    }

    // ───────────────────────────── I13 on the deployed pool code ─────────────────────────────

    /// A real push and its revert inside one second, with a poke between them: the poke reads the tick at the end of
    /// the previous second, and the next second's write records the reverted tick, never the push.
    function test_fork_sameSecondPushRevertNeverRead() public onlyLive {
        ForkSwapper s = new ForkSwapper();
        deal(RhAddresses.WETH, address(s), 50 ether);
        vm.warp(block.timestamp + 1);
        (,, int256 before) = _slot0();
        // push: sell 5 WETH (token0), so the tick falls; the swap writes the pre-swap tick at this second
        (, int256 out1) = s.swap(POOL, true, 5 ether);
        (,, int256 pushed) = _slot0();
        assertLt(pushed, before, "the push moved the live tick");
        (, bool ok,,, int256 poke,) = reader.newest(POOL);
        assertTrue(ok);
        assertEq(poke, before * 1e18, "the poke reads the end of the previous second");
        // revert in the same second: sell the PONS back
        s.swap(POOL, false, -out1);
        (,, int256 reverted) = _slot0();
        vm.warp(block.timestamp + 1);
        s.swap(POOL, true, 0.2 ether); // the next second's first write
        (, bool ok2, uint32 ta,, int256 tw,) = reader.newest(POOL);
        assertTrue(ok2);
        assertEq(ta, block.timestamp - 1, "the pair closes the push's second");
        assertEq(tw, reverted * 1e18, "T_end of the push's second: the reverted tick");
        assertGt(tw, pushed * 1e18, "the push is never a reading");
    }

    /// Allowed play: a push held across the second boundary is the next pair's reading.
    function test_fork_pushHeldAcrossSecondIsRead() public onlyLive {
        ForkSwapper s = new ForkSwapper();
        deal(RhAddresses.WETH, address(s), 50 ether);
        vm.warp(block.timestamp + 1);
        (, int256 out1) = s.swap(POOL, true, 5 ether);
        (,, int256 pushed) = _slot0();
        vm.warp(block.timestamp + 1);
        s.swap(POOL, false, -out1); // the revert, a second later, writes the held tick
        (,,,, int256 tw,) = reader.newest(POOL);
        assertEq(tw, pushed * 1e18);
    }

    /// vm.rpc returns a JSON-RPC quantity as its big-endian bytes.
    function _uint(bytes memory data) internal pure returns (uint256 out) {
        for (uint256 i; i < data.length; ++i) {
            out = (out << 8) | uint8(data[i]);
        }
    }
}
