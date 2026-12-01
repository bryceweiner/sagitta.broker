// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {FeedReading} from "../../src/core/lib/FeedReading.sol";
import {SagittaTimelock} from "../../src/gov/SagittaTimelock.sol";
import {IBurnVault} from "../../src/interfaces/IBurnVault.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {ISignerSet} from "../../src/interfaces/IRelay.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MockBurnToken, MockPriceSource} from "../mocks/BurnVaultMocks.sol";
import {HostileReceiver} from "../mocks/MockRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {RequestableAggregatorMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice Drives the real stack (DeployCore's contracts; the timelock at zero delay off Elysium mainnet) with a Pool
///         market on an 8-slot ring, so readings get lost, and an Equity24x5 Feed market: commits from EOAs and a
///         hostile contract, pokes, executes with any budget, single-ticket executes, pool writes, feed rounds (moves,
///         repeats, steps flagged STEP, invalid answers, closures flagged CLOSURE), donations, claims, fee collection,
///         and governance (guardian
///         pauses through the SignerSet, timelock unpauses, tunables, blocks, sunsets) followed by retire(). Every advance's logs are walked
///         against ghost commit times, so I8, I9, I11, I16, I21 and I36 are checked at each reading and execution.
///         P1 follow-up: `brink` takes a side to the edge of its supply bound, so the runs cross epoch rolls, and
///         old-epoch redeems and converts run beside them; I3 and I4 are checked per epoch.
contract CoreHandler is Test {
    uint256 internal constant MAX_STEP_TICK_WAD = 2_000e18;
    uint256 internal constant FEED_LAG = 60;
    uint256 internal constant V = 1e9;
    uint256 internal constant A = 1e9;
    uint256 internal constant MIN_LIVE = 1e12;
    uint256 internal constant MAX_SUPPLY = 1 << 127;
    /// @dev brink leaves this much room under MAX_SUPPLY: any mint of 1e15 wei or more into a pot below 1,000 ETH
    ///      would pass it, so the next fill rolls.
    uint256 internal constant BRINK_GAP = 1 << 100;

    IMarketApi[2] public markets;
    V3PoolMock public pool;
    RequestableAggregatorMock public agg;
    SagittaTimelock internal tl;
    IRegistry internal reg;
    IBurnVault public vault;
    address internal safe;
    address internal guardian;
    ISignerSet internal signers;
    HostileReceiver public hostile;
    /// @dev A burn setup every check of an unsealed vault's bootstrap would pass: a token answering balanceOf and a
    ///      module answering token() with it (price source and burner both), so only the seal refuses it.
    MockBurnToken internal probeToken;
    MockPriceSource internal probeModule;
    address[4] internal actors;
    address public keeper;
    int24 internal tick;
    int256 internal price = 200e8;
    uint256 internal govNonce;

    // ghosts
    mapping(address => mapping(uint256 => uint256)) internal _commitTime;
    mapping(address => uint256) internal _obsAtLastTime;
    mapping(address => uint256) internal _maxCursor;
    /// @dev The Feed market's rounds flagged STEP, by the proxy's round id (phase 1).
    mapping(uint256 => bool) internal _stepRound;
    uint256 public collected;
    string public violation;
    uint256 public readings;
    uint256 public executions;
    uint256 public losses;
    uint256 public freezes;
    uint256 public navChecks;
    uint256 public adminCalls;
    uint256 public brinks;
    uint256 public rolls;
    uint256 public oldRedeems;
    uint256 public converts;

    // per-walk scratch
    address internal _wm;
    uint256 internal _wHead;
    uint256 internal _wTail;
    uint256 internal _wLastTime;
    uint256 internal _wLastObs;
    bool internal _wFrozen;
    bool internal _wSunset;
    /// @dev The latch: post-latch tickets (commitTime >= it) wait behind the retire barrier (fix round 3).
    uint256 internal _wRetireTime;
    /// @dev The retire barrier's time: the latch, or its re-latch once a lost freeze pair moved it (fix round 4: the
    ///      walk used to take retireTime for both, so the designed re-latched freeze read as an I11 and I8 violation).
    uint256 internal _wBarrierTime;
    uint256 public relatches;
    mapping(uint256 => bool) internal _wSettled;
    /// @dev I10: the last Feed round id consumed (Rebalanced or ReadingSkipped), per market.
    mapping(address => uint256) internal _lastRoundId;

    struct Wiring {
        IMarketApi pm;
        IMarketApi fm;
        V3PoolMock pool;
        RequestableAggregatorMock agg;
        SagittaTimelock tl;
        IRegistry reg;
        IBurnVault vault;
        address safe;
        address guardian;
        ISignerSet signers;
        address keeper;
    }

    constructor(Wiring memory w, address[3] memory eoas) {
        markets = [w.pm, w.fm];
        pool = w.pool;
        agg = w.agg;
        tl = w.tl;
        reg = w.reg;
        vault = w.vault;
        safe = w.safe;
        guardian = w.guardian;
        signers = w.signers;
        keeper = w.keeper;
        hostile = new HostileReceiver();
        vm.deal(address(hostile), 100 ether);
        probeToken = new MockBurnToken();
        probeModule = new MockPriceSource(address(probeToken), 1e18);
        actors = [eoas[0], eoas[1], eoas[2], address(hostile)];
        tick = w.pool.liveTick();
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory st = markets[i].state();
            _obsAtLastTime[address(markets[i])] = st.lastObs;
            _maxCursor[address(markets[i])] = st.cursor;
            // the seeded round, as a round id: phase << 64 | round
            if (i == 1) _lastRoundId[address(markets[i])] = (uint256(st.cursor >> 32) << 64) | uint32(st.cursor);
            _recordQueued(markets[i]);
        }
    }

    function _m(uint256 seed) internal view returns (IMarketApi) {
        return markets[seed % 2];
    }

    function _fail(string memory why) internal {
        if (bytes(violation).length == 0) violation = why;
    }

    function _allow(bytes memory err, bytes4 a, bytes4 b, bytes4 c) internal pure {
        // casting to 'bytes4' reads the revert selector on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes4 sel = err.length >= 4 ? bytes4(err) : bytes4(0);
        if (sel != a && sel != b && sel != c) {
            assembly ("memory-safe") {
                revert(add(err, 0x20), mload(err))
            }
        }
    }

    function _recordQueued(IMarketApi m) internal {
        (uint64 head, uint64 tail) = m.queue();
        for (uint256 id = head; id < tail; ++id) {
            (IMarket.Ticket memory t,) = m.ticket(id);
            _commitTime[address(m)][id] = t.commitTime;
        }
    }

    // ───────────────────────────── commits ─────────────────────────────

    function commitMint(uint256 mSeed, uint256 aSeed, bool up, uint256 amount, bool referred) external {
        address ref = referred ? actors[(aSeed % 4 + 1) % 4] : address(0);
        _commitMint(_m(mSeed), actors[aSeed % 4], up, bound(amount, 5e16, 2 ether), ref);
    }

    function _commitMint(IMarketApi m, address who, bool up, uint256 amount, address ref) internal {
        bytes memory data =
            abi.encodeCall(IMarketApi.commitMint, (up ? IMarket.Side.Up : IMarket.Side.Down, who, ref, address(0)));
        (bool ok, bytes memory ret) = _send(m, who, amount, data);
        if (ok) _commitTime[address(m)][abi.decode(ret, (uint256))] = block.timestamp;
        else _allow(ret, IMarket.MintClosed.selector, IMarket.WrongStatus.selector, IMarket.BelowMinimum.selector);
    }

    function commitRedeem(uint256 mSeed, uint256 aSeed, bool up, uint256 frac) external {
        IMarketApi m = _m(mSeed);
        address who = actors[aSeed % 4];
        IMarket.Side side = up ? IMarket.Side.Up : IMarket.Side.Down;
        (, address token) = m.epoch(side);
        uint256 shares = ISideToken(token).balanceOf(who) * bound(frac, 1, 100) / 100;
        if (shares == 0) return;
        bytes memory data = abi.encodeCall(IMarketApi.commitRedeem, (side, shares, who, address(0)));
        (bool ok, bytes memory ret) = _send(m, who, 0, data);
        if (ok) _commitTime[address(m)][abi.decode(ret, (uint256))] = block.timestamp;
        else _allow(ret, IMarket.BelowMinimum.selector, IMarket.ZeroAmount.selector, bytes4(0));
    }

    /// A redeem of a closed epoch's tokens (commitRedeemEpoch): its ticket converts them at its execution.
    function commitRedeemOld(uint256 mSeed, uint256 aSeed, bool up, uint256 frac, uint256 eSeed) external {
        IMarketApi m = _m(mSeed);
        address who = actors[aSeed % 4];
        IMarket.Side side = up ? IMarket.Side.Up : IMarket.Side.Down;
        (uint256 cur,) = m.epoch(side);
        if (cur == 0) return;
        uint256 e = eSeed % cur;
        uint256 shares = ISideToken(m.epochInfo(side, e).token).balanceOf(who) * bound(frac, 1, 100) / 100;
        if (shares == 0) return;
        bytes memory data = abi.encodeCall(IMarketApi.commitRedeemEpoch, (side, e, shares, who, address(0)));
        (bool ok, bytes memory ret) = _send(m, who, 0, data);
        if (ok) {
            _commitTime[address(m)][abi.decode(ret, (uint256))] = block.timestamp;
            ++oldRedeems;
        } else {
            _allow(ret, IMarket.BelowMinimum.selector, IMarket.ZeroAmount.selector, bytes4(0));
        }
    }

    /// convert(): a closed epoch's tokens into the current epoch's, in any status; it never reverts on a balance held.
    function convert(uint256 mSeed, uint256 aSeed, bool up, uint256 frac, uint256 eSeed) external {
        IMarketApi m = _m(mSeed);
        address who = actors[aSeed % 3];
        IMarket.Side side = up ? IMarket.Side.Up : IMarket.Side.Down;
        (uint256 cur,) = m.epoch(side);
        if (cur == 0) return;
        uint256 e = eSeed % cur;
        uint256 amount = ISideToken(m.epochInfo(side, e).token).balanceOf(who) * bound(frac, 1, 100) / 100;
        if (amount == 0) return;
        bytes32 f0 = _funds(m);
        vm.prank(who);
        m.convert(side, e, amount);
        ++converts;
        if (_funds(m) != f0) _fail("I38: a convert moved ETH or supply");
    }

    /// Takes a live side to the edge of its supply bound, as two-sided play does over days (core.md §5.12): its supply
    /// grows to MAX_SUPPLY - BRINK_GAP at a fixed pot, the new units minted to an EOA actor in the current epoch's
    /// token, so I3 holds. The side's next fill rolls it, and `andMint` commits one (P1 follow-up: no run used to cross
    /// a roll, so I4's custody check only ever saw epoch 0).
    function brink(uint256 mSeed, uint256 aSeed, bool up, bool andMint) external {
        IMarketApi m = _m(mSeed);
        IMarket.Side side = up ? IMarket.Side.Up : IMarket.Side.Down;
        bytes32 slot = bytes32(uint256(uint8(side)) * 2);
        uint256 w = uint256(vm.load(address(m), slot));
        uint256 supply = (w >> 96) & type(uint128).max;
        uint256 target = MAX_SUPPLY - BRINK_GAP;
        if (supply < MIN_LIVE || supply >= target) return;
        (, address token) = m.epoch(side);
        vm.prank(address(m));
        ISideToken(token).mint(actors[aSeed % 3], target - supply);
        vm.store(address(m), slot, bytes32((w & ~(uint256(type(uint128).max) << 96)) | (target << 96)));
        ++brinks;
        if (andMint) _commitMint(m, actors[(aSeed % 4 + 1) % 4], up, 5e16, address(0));
    }

    function donate(uint256 mSeed, uint256 aSeed, bool up, uint256 amount) external {
        IMarketApi m = _m(mSeed);
        address who = actors[aSeed % 4];
        amount = bound(amount, 1, 0.5 ether);
        bytes memory data = abi.encodeCall(IMarketApi.donate, (up ? IMarket.Side.Up : IMarket.Side.Down));
        (bool ok, bytes memory ret) = _send(m, who, amount, data);
        if (!ok) _allow(ret, IMarket.WrongStatus.selector, IMarket.DeadSide.selector, IMarket.MintClosed.selector);
    }

    function _send(IMarketApi m, address who, uint256 value, bytes memory data) internal returns (bool, bytes memory) {
        if (who == address(hostile)) {
            try hostile.forward(address(m), value, data) returns (bytes memory r) {
                return (true, r);
            } catch (bytes memory err) {
                return (false, err);
            }
        }
        vm.deal(who, who.balance + value);
        vm.prank(who);
        return address(m).call{value: value}(data);
    }

    // ───────────────────────────── advances (walked) ─────────────────────────────

    function poke(uint256 mSeed, uint256 aSeed) external {
        IMarketApi m = _m(mSeed);
        _advance(m, actors[aSeed % 3], abi.encodeCall(IMarketApi.poke, ()), false);
    }

    function execute(uint256 mSeed, uint256 budget, bool toKeeper) external {
        IMarketApi m = _m(mSeed);
        address b = toKeeper ? keeper : address(0);
        _advance(m, keeper, abi.encodeCall(IMarketApi.execute, (bound(budget, 0, 70), b)), false);
    }

    /// I21: one ticket alone (budget 1); when the call applies no reading, no side with shares loses NAV.
    function executeOne(uint256 mSeed) external {
        _advance(_m(mSeed), keeper, abi.encodeCall(IMarketApi.execute, (1, keeper)), true);
    }

    function _advance(IMarketApi m, address caller, bytes memory data, bool navCheck) internal {
        IMarket.State memory s0 = m.state();
        _beginWalk(m, s0);
        vm.recordLogs();
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(m).call(data);
        if (!ok) {
            _fail("I27: an advance reverted");
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool moved = _walk(m, logs);
        IMarket.State memory s1 = m.state();
        _afterWalk(m, s0, s1, logs.length);
        if (navCheck && !moved) _checkNav(s0, s1);
    }

    function _beginWalk(IMarketApi m, IMarket.State memory s) internal {
        _wm = address(m);
        (_wHead, _wTail) = (s.head, s.tail);
        (_wLastTime, _wLastObs) = (s.lastTime, s.lastObs);
        _wFrozen = s.status == IMarket.Status.Frozen;
        _wSunset = s.status == IMarket.Status.Sunset;
        _wRetireTime = s.retireTime;
        // a re-latch (by an earlier advance or a Sunset commit's secure) sits at RELATCH_KEY of slot 12
        uint256 rl = uint256(vm.load(address(m), keccak256(abi.encode(type(uint256).max - 1, uint256(12)))));
        _wBarrierTime = rl == 0 ? s.retireTime : rl >> 16;
        for (uint256 id = s.head; id < s.tail; ++id) {
            _wSettled[id] = false;
        }
    }

    /// @return moved Whether a reading, a freeze or a donation changed pots in this call.
    function _walk(IMarketApi m, Vm.Log[] memory logs) internal returns (bool moved) {
        bool pool_ = address(m) == address(markets[0]);
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            bytes32 t0 = logs[i].topics[0];
            if (t0 == IMarket.Rebalanced.selector) {
                _onReading(uint40(uint256(logs[i].topics[1])), logs[i].data, pool_);
                if (!pool_) {
                    (, uint80 rid) = abi.decode(logs[i].data, (uint40, uint80));
                    _onRound(rid);
                }
                moved = true;
            } else if (t0 == IMarket.ReadingSkipped.selector) {
                // I10: the cursor moves one consumed round at a time, in id order
                _onRound(uint256(logs[i].topics[1]));
            } else if (t0 == IMarket.Executed.selector) {
                _onExecuted(uint256(logs[i].topics[1]), abi.decode(logs[i].data, (IMarket.Execution)), pool_);
            } else if (t0 == IMarket.Refunded.selector) {
                uint256 id = uint256(logs[i].topics[1]);
                _wSettled[id] = true;
                (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                if (why == IMarket.RefundReason.ReadingLost) ++losses;
                if (why == IMarket.RefundReason.Unmatured && !_wFrozen) _fail("I19: Unmatured outside a freeze");
            } else if (t0 == IMarket.Quarantined.selector) {
                _wSettled[uint256(logs[i].topics[1])] = true;
            } else if (t0 == IMarket.EpochRolled.selector) {
                ++rolls;
            } else if (t0 == IMarket.Frozen.selector) {
                _wFrozen = true;
                ++freezes;
                moved = true;
            } else if (t0 == IMarket.Relatched.selector) {
                // the retire barrier moved to this time; the partition stays at the latch
                (uint40 time,) = abi.decode(logs[i].data, (uint40, uint16));
                if (!_wSunset || time < _wBarrierTime) _fail("I14: a re-latch outside Sunset or back in time");
                _wBarrierTime = time;
                ++relatches;
            }
        }
    }

    /// I10: every Feed round the market consumes, applied or skipped, has a higher id than the one before.
    function _onRound(uint256 rid) internal {
        if (rid <= _lastRoundId[_wm]) _fail("I10: a Feed round id did not increase");
        _lastRoundId[_wm] = rid;
    }

    function _onReading(uint40 time, bytes memory data, bool pool_) internal {
        (uint40 obs, uint80 rid,, int256 du,, uint256 paid,,) =
            abi.decode(data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
        if (_wFrozen) _fail("I16: a reading after the freeze");
        // I9: no reading applies while a due ticket waits
        for (uint256 id = _wHead; id < _wTail; ++id) {
            if (!_wSettled[id] && _commitTime[_wm][id] < _wLastTime) _fail("I9: a reading while a due ticket waits");
        }
        if (time > obs) _fail("I36/I10: reading time after its observation");
        if (obs <= _wLastObs) _fail("I10: lastObs did not grow");
        if (pool_) {
            _checkRuleA(time);
        }
        // casting to 'uint256' is safe because |du| is below 2^255 (two in-range ticks)
        // forge-lint: disable-next-line(unsafe-typecast)
        else if ((du < 0 ? uint256(-du) : uint256(du)) >= MAX_STEP_TICK_WAD && _stepRound[rid] && paid != 0) {
            _fail("I36: a flagged step paid");
        }
        if (time > _wLastTime) {
            _wLastTime = time;
            _obsAtLastTime[_wm] = obs;
        }
        _wLastObs = obs;
        ++readings;
    }

    /// I11: while a ticket or the retire barrier waits, the applied pair is the barrier's maturing pair (its older write
    /// is the first write after the barrier's time: the latch, or its re-latch); an idle market applies the newest pair.
    function _checkRuleA(uint40 time) internal {
        uint256 head = _wHead;
        while (head < _wTail && _wSettled[head]) ++head;
        bool set;
        uint256 c;
        if (head < _wTail && !(_wSunset && _commitTime[_wm][head] >= _wRetireTime)) {
            (set, c) = (true, _commitTime[_wm][head]);
        } else if (_wSunset) {
            (set, c) = (true, _wBarrierTime);
        }
        uint256 n = pool.writeCount();
        uint256 expected;
        if (set) {
            for (uint256 i; i < n; ++i) {
                if (pool.writeTimes(i) > c) {
                    expected = pool.writeTimes(i);
                    break;
                }
            }
        } else {
            expected = pool.writeTimes(n - 2);
        }
        if (time != expected) _fail("I11: a pair other than the barrier's maturing pair applied");
    }

    function _onExecuted(uint256 id, IMarket.Execution memory e, bool pool_) internal {
        _wSettled[id] = true;
        ++executions;
        uint256 c = _commitTime[_wm][id];
        if (e.forced) {
            if (!_wFrozen) _fail("I8: a Forced execution before the freeze");
            return;
        }
        // I8: a Normal execution needs commitTime < lastTime, set by the ticket's own maturing reading
        if (c >= e.readingTime) _fail("I8: executed before it matured");
        if (e.readingTime != _wLastTime) _fail("I8: executed at a reading other than the current one");
        if (pool_) {
            // a post-latch ticket waits behind the retire barrier: its first pair after the (re-)latch (core.md I8)
            uint256 after_ = _wRetireTime != 0 && c >= _wRetireTime && _wBarrierTime > c ? _wBarrierTime : c;
            uint256 n = pool.writeCount();
            for (uint256 i; i < n; ++i) {
                uint256 w = pool.writeTimes(i);
                if (w > after_) {
                    if (w != e.readingTime) _fail("I8: not the ticket's first pair after its commit");
                    break;
                }
            }
        } else if (c + FEED_LAG >= _obsAtLastTime[_wm]) {
            _fail("I36: matured by a round observed within FEED_LAG");
        }
    }

    function _afterWalk(IMarketApi m, IMarket.State memory s0, IMarket.State memory s1, uint256 nLogs) internal {
        if (s1.lastTime < s0.lastTime || s1.lastObs < s0.lastObs) _fail("I10: a reading clock went back");
        if (s1.lastTime != _wLastTime || s1.lastObs != _wLastObs) _fail("walk out of step with the market's clocks");
        if (uint8(s1.status) < uint8(s0.status)) _fail("I16: the status went back");
        if (address(m) == address(markets[1])) {
            if (s1.cursor < _maxCursor[address(m)]) _fail("I10: the Feed cursor went back");
            _maxCursor[address(m)] = s1.cursor;
        }
        if (s0.status == IMarket.Status.Frozen && nLogs == 0 && (s1.upPot != s0.upPot || s1.downPot != s0.downPot)) {
            _fail("I16: frozen pots moved without an execution");
        }
    }

    function _checkNav(IMarket.State memory s0, IMarket.State memory s1) internal {
        _navSide(s0.upPot, s0.upSupply, s1.upPot, s1.upSupply);
        _navSide(s0.downPot, s0.downSupply, s1.downPot, s1.downSupply);
    }

    function _navSide(uint256 p0, uint256 q0, uint256 p1, uint256 q1) internal {
        if (q0 == 0 || q1 == 0) return;
        ++navChecks;
        if ((p1 + A) * (q0 + V) < (p0 + A) * (q1 + V)) _fail("I21: an execution lowered a side's NAV");
    }

    // ───────────────────────────── sources ─────────────────────────────

    function swap(int256 delta, uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 30));
        // casting to 'int24' is safe because the bound keeps it within 300
        // forge-lint: disable-next-line(unsafe-typecast)
        tick += int24(bound(delta, -300, 300));
        pool.swap(tick);
    }

    function touch(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 30));
        pool.touch();
    }

    /// Laps the ring with nobody executing: cardinality + 2 writes a second apart, so a waiting ticket's anchor, or a
    /// Sunset market's retire anchor and its freeze pair, is overwritten (fix round 4: the re-latch path, which the
    /// fuzzer otherwise rarely reaches).
    function lapRing(uint256 extra) external {
        (,,, uint16 card,,,) = pool.slot0();
        uint256 n = uint256(card) + 2 + extra % 3;
        for (uint256 i; i < n; ++i) {
            vm.warp(block.timestamp + 1);
            pool.touch();
        }
    }

    function round(uint256 dt, uint256 kind, int256 moveBps) external {
        uint256 k = kind % 10;
        if (k == 9) vm.warp(block.timestamp + 30 hours); // a closure
        vm.warp(block.timestamp + bound(dt, 1, 3_600));
        int256 answer;
        if (k <= 5) {
            price = price * (10_000 + bound(moveBps, -300, 300)) / 10_000;
            answer = price;
        } else if (k == 6) {
            answer = price; // a repeat: a reading like any other
        } else if (k == 7) {
            price = moveBps % 2 == 0 ? price * 13 / 10 : price * 10 / 13; // a step, flagged below
            answer = price;
        } else if (k == 8) {
            answer = 0; // invalid
        } else {
            price = price * 101 / 100;
            answer = price;
        }
        if (price < 1e6) price = 1e6;
        uint256 n = agg.latestRound() + 1;
        agg.setRound(n, answer, block.timestamp, block.timestamp);
        // the signers flag a corporate action STEP and the first reading after a closure CLOSURE; a few moves of a
        // step's size go unflagged and pay
        if (k == 7 && moveBps % 5 != 0) {
            agg.setFlags(n, FeedReading.STEP);
            _stepRound[(uint256(1) << 64) | n] = true;
        } else if (k == 9) {
            agg.setFlags(n, FeedReading.CLOSURE);
        }
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 2 days));
    }

    // ───────────────────────────── payments ─────────────────────────────

    function claim(uint256 mSeed, uint256 aSeed) external {
        IMarketApi m = _m(mSeed);
        address who = aSeed % 5 == 4 ? keeper : actors[aSeed % 4];
        if (m.owed(who) == 0) return;
        if (who == address(hostile)) {
            hostile.setMode(HostileReceiver.Mode.Accept, address(m));
            hostile.forward(address(m), 0, abi.encodeCall(IMarketApi.claim, (address(hostile))));
        } else {
            vm.prank(who);
            m.claim(who);
        }
    }

    function claimFor(uint256 mSeed, uint256 aSeed) external {
        _m(mSeed).claimFor(actors[aSeed % 4]);
    }

    function collectFees(uint256 mSeed) external {
        collected += _m(mSeed).collectFees();
    }

    function setHostile(uint256 mode, uint256 mSeed) external {
        hostile.setMode(HostileReceiver.Mode(mode % 5), address(_m(mSeed)));
    }

    // ───────────────────────────── governance (I17) ─────────────────────────────

    function admin(uint256 action, uint256 mSeed, uint256 value) external {
        IMarketApi m = _m(mSeed);
        bytes32 f0 = _funds(markets[0]);
        bytes32 f1 = _funds(markets[1]);
        uint256 a = action % 8;
        bytes32 target = bytes32(uint256(uint160(address(m))));
        if (a == 0) {
            // the guardian key pauses through the SignerSet, the Registry's guardian
            vm.prank(guardian);
            signers.pause(IRegistry.Scope.Market, target);
        } else if (a == 1) {
            vm.prank(guardian);
            signers.pause(IRegistry.Scope.Global, bytes32(0));
        } else if (a == 2) {
            _govern(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Market, target)));
        } else if (a == 3) {
            _govern(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Global, bytes32(0))));
        } else if (a == 4) {
            _govern(abi.encodeCall(IRegistry.setMinMint, (bound(value, 1e16, 1e18))));
        } else if (a == 5) {
            _govern(abi.encodeCall(IRegistry.blockCoin, (address(uint160(bound(value, 1, type(uint160).max))))));
        } else if (a == 6 && value % 16 == 0) {
            _govern(abi.encodeCall(IRegistry.sunsetMarket, (address(m))));
        } else if (a == 7) {
            IRegistry.RedeemParams memory rp = IRegistry.RedeemParams({
                minRedeem: uint96(bound(value, 1e13, 1e15)), execBountyCap: 1e15, pushStipend: 50_000
            });
            _govern(abi.encodeCall(IRegistry.setRedeemParams, (rp)));
        }
        ++adminCalls;
        if (_funds(markets[0]) != f0 || _funds(markets[1]) != f1) _fail("I17: an admin call moved market funds");
    }

    /// Owner, 2026-11-10: the Registry was sealed by the deploy's bootstrap, so its bootstrapper (the deployer) changes
    /// nothing: a second bootstrap (with a setup valid in any state, so an unsealed Registry would take it), a seal, any
    /// timelock setter and a pause all refuse it; the timelock's own seal() refuses too (AlreadySealed); no market fund
    /// moves. Owner, 2026-11-28: the BurnVault's launch setup is spent the same way (the deployer is its bootstrapper
    /// too): its bootstrap and its seal refuse the deployer, and no HYPE leaves the vault.
    function bootstrapperTries(uint256 action, uint256 value) external {
        address b = reg.bootstrapper();
        bytes32 f0 = _funds(markets[0]);
        bytes32 f1 = _funds(markets[1]);
        uint256 a = action % 9;
        bytes memory call_;
        address from = b;
        if (a >= 7) {
            // the BurnVault's launch setup is spent too (sealed with no setup here): a bootstrap or a seal is refused.
            // The bootstrap is one an unsealed vault would take (a readable token, modules bound to it, a cap within
            // the ceiling), so only the seal can refuse it
            uint256 vaultBefore = address(vault).balance;
            uint256 cap = value % (vault.maxSpendCeiling() + 1);
            vm.prank(b);
            (bool vok,) = address(vault)
                .call(
                    a == 7
                        ? abi.encodeCall(
                            IBurnVault.bootstrap, (address(probeToken), address(probeModule), address(probeModule), cap)
                        )
                        : abi.encodeCall(IBurnVault.seal, ())
                );
            if (vok) _fail("sealed: the bootstrapper changed the BurnVault");
            if (address(vault).balance != vaultBefore) _fail("sealed: the bootstrapper moved the BurnVault's HYPE");
            if (_funds(markets[0]) != f0 || _funds(markets[1]) != f1) {
                _fail("sealed: the bootstrapper moved market funds");
            }
            return;
        }
        if (a == 0) {
            // no version, quote, coin or feed: only tunables, valid whatever the Registry already holds
            IRegistry.Setup memory s;
            s.minMint = bound(value, 1e16, 1e18);
            s.redeemParams = IRegistry.RedeemParams({minRedeem: 1e14, execBountyCap: 1e15, pushStipend: 50_000});
            s.guardian = b;
            s.proofFee = 1.6e14;
            call_ = abi.encodeCall(IRegistry.bootstrap, (s));
        } else if (a == 6) {
            call_ = abi.encodeCall(IRegistry.seal, ());
            from = address(tl);
        } else if (a == 1) {
            call_ = abi.encodeCall(IRegistry.seal, ());
        } else if (a == 2) {
            call_ = abi.encodeCall(IRegistry.setMinMint, (bound(value, 1e16, 1e18)));
        } else if (a == 3) {
            call_ = abi.encodeCall(IRegistry.blockCoin, (markets[value % 2].config().upToken));
        } else if (a == 4) {
            call_ = abi.encodeCall(IRegistry.setGuardian, (b));
        } else {
            call_ = abi.encodeCall(IRegistry.pause, (IRegistry.Scope.Global, bytes32(0)));
        }
        vm.prank(from);
        (bool ok,) = address(reg).call(call_);
        if (ok) _fail("sealed: the bootstrapper changed the Registry, or the timelock sealed it again");
        if (_funds(markets[0]) != f0 || _funds(markets[1]) != f1) _fail("sealed: the bootstrapper moved market funds");
    }

    /// retire() once the Registry retires the market (a market call: it may pay the newest pair).
    function retire(uint256 mSeed) external {
        IMarketApi m = _m(mSeed);
        if (m.status() != IMarket.Status.Active || !reg.isRetired(address(m))) return;
        m.retire();
    }

    function _govern(bytes memory call_) internal {
        bytes32 salt = bytes32(++govNonce);
        vm.prank(safe);
        tl.schedule(address(reg), 0, call_, bytes32(0), salt, 0);
        vm.prank(safe);
        tl.execute(address(reg), 0, call_, bytes32(0), salt);
    }

    function _funds(IMarketApi m) internal view returns (bytes32) {
        IMarket.State memory s = m.state();
        return keccak256(
            abi.encode(
                s.upPot, s.downPot, s.upSupply, s.downSupply, s.escrow, s.totalOwed, s.accruedBurn, address(m).balance
            )
        );
    }

    /// The fixed schedule's checks: what the runs reach.
    function counts() external view returns (uint256, uint256, uint256, uint256) {
        return (brinks, rolls, oldRedeems, converts);
    }

    function creditors() external view returns (address[6] memory) {
        return [actors[0], actors[1], actors[2], actors[3], keeper, address(0x115732)];
    }
}

/// @notice §9's invariants on the real stack, by their core.md names (I1-I11, I16, I17, I21, I27, I36). The handler
///         walks every advance's logs, so the per-reading and per-execution properties are checked as they happen.
/// forge-config: default.invariant.fail-on-revert = true
contract CoreInvariantsTest is CoreFixture {
    CoreHandler internal h;
    IMarketApi internal pm;
    IMarketApi internal fm;
    V3PoolMock internal pool;

    function setUp() public {
        _deployStackWith(0);
        (pm, pool,) = _poolMarket("PEPE", 0, 8);
        _pinRing(pool);
        _openPool(pm, pool, 1 ether);
        (, RequestableAggregatorMock agg, bytes32 id) = _allowFeed("NVDA", IMarket.FeedClass.Equity24x5, 200e8);
        fm = _listFeed(id);
        _mint(fm, alice, UP, 1 ether);
        _mint(fm, bob, DOWN, 1 ether);
        _round(agg, 201e8, 61);
        _exec(fm);
        h = new CoreHandler(
            CoreHandler.Wiring({
                pm: pm,
                fm: fm,
                pool: pool,
                agg: agg,
                tl: core.timelock,
                reg: core.registry,
                vault: core.burnVault,
                safe: SAFE,
                guardian: GUARDIAN,
                signers: core.signerSet,
                keeper: keeper
            }),
            [alice, bob, carol]
        );
        targetContract(address(h));
    }

    function _markets() internal view returns (IMarketApi[2] memory) {
        return [pm, fm];
    }

    /// Owner, 2026-11-10: the Registry stays sealed, and the bootstrap is closed to its bootstrapper (this fixture,
    /// the deployer) for good.
    function invariant_registrySealed() public {
        assertTrue(core.registry.isSealed(), "the Registry is not sealed");
        assertEq(core.registry.bootstrapper(), address(this));
        try core.registry.seal() {
            fail();
        } catch (bytes memory err) {
            assertEq(err, abi.encodeWithSelector(IRegistry.AlreadySealed.selector), "seal() after the seal");
        }
    }

    /// The handler's walk found no violation of I8, I9, I10, I11, I16, I17, I19, I21, I27 or I36.
    function invariant_walkClean() public view {
        assertEq(h.violation(), "", h.violation());
    }

    function invariant_solvency() public view {
        for (uint256 i; i < 2; ++i) {
            IMarketApi m = _markets()[i];
            assertGe(address(m).balance, m.liabilities(), "I1");
        }
    }

    function invariant_potsAtLeastDust() public view {
        for (uint256 i; i < 2; ++i) {
            (uint256 up, uint256 down) = _markets()[i].pots();
            assertGe(up, 1e9, "I2 UP");
            assertGe(down, 1e9, "I2 DOWN");
        }
    }

    function invariant_emptySideHoldsDust() public view {
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory s = _markets()[i].state();
            if (s.upSupply == 0) assertEq(s.upPot, 1e9, "I2: an empty UP holds DUST");
            if (s.downSupply == 0) assertEq(s.downPot, 1e9, "I2: an empty DOWN holds DUST");
        }
    }

    /// I3 with epochs (fix round 4): supply is the current token's total supply plus the last closed epoch's claim,
    /// and every closed epoch's rest is its token's supply plus the claim of the epoch before (I38).
    function invariant_supplyMirror() public view {
        for (uint256 i; i < 2; ++i) {
            IMarketApi m = _markets()[i];
            for (uint256 s; s < 2; ++s) {
                IMarket.Side side = IMarket.Side(s);
                assertTrue(_supplyMirrors(m, side), "I3");
                (uint256 cur,) = m.epoch(side);
                uint256 prevClaim;
                for (uint256 e; e < cur; ++e) {
                    IMarket.EpochInfo memory info = m.epochInfo(side, e);
                    assertEq(info.rest, ISideToken(info.token).totalSupply() + prevClaim, "I38: a closed epoch's rest");
                    prevClaim = info.claim;
                }
            }
        }
    }

    function invariant_escrowMirror() public view {
        for (uint256 i; i < 2; ++i) {
            (uint256 mints,,) = _pending(_markets()[i]);
            assertEq(_markets()[i].state().escrow, mints, "I5");
        }
    }

    /// I4 with epochs (P1 follow-up): escrowShares mirrors the current epoch's pending redeems, and for every epoch
    /// of each side the pending redeems' shares of that epoch plus its quarantined (stuck) shares never exceed the
    /// market's balance of that epoch's token.
    function invariant_redeemCustody() public view {
        for (uint256 i; i < 2; ++i) {
            IMarketApi m = _markets()[i];
            (, uint256 upSh, uint256 downSh) = _pending(m);
            IMarket.State memory s = m.state();
            assertEq(s.upEscrowShares, upSh, "I4 UP");
            assertEq(s.downEscrowShares, downSh, "I4 DOWN");
            for (uint256 side; side < 2; ++side) {
                (uint256 cur,) = m.epoch(IMarket.Side(side));
                uint256[] memory held = _custody(m, IMarket.Side(side), cur, s);
                for (uint256 e; e <= cur; ++e) {
                    address token = m.epochInfo(IMarket.Side(side), e).token;
                    assertLe(held[e], ISideToken(token).balanceOf(address(m)), "I4 custody of an epoch");
                }
            }
        }
    }

    /// The shares each epoch's token must cover in custody on one side: pending redeems of that epoch and quarantined
    /// ones (stuckReturn carries the epoch since the P1 follow-up).
    function _custody(IMarketApi m, IMarket.Side side, uint256 cur, IMarket.State memory s)
        internal
        view
        returns (uint256[] memory held)
    {
        held = new uint256[](cur + 1);
        for (uint256 id = s.head; id < s.tail; ++id) {
            (IMarket.Ticket memory t,) = m.ticket(id);
            if (t.kind == IMarket.Kind.Redeem && t.side == side) held[t.epoch] += t.amount;
        }
        for (uint256 id; id < s.tail; ++id) {
            (, IMarket.Side ss, uint256 shares, uint256 e) = m.stuckReturn(id);
            if (shares != 0 && ss == side) held[e] += shares;
        }
    }

    function invariant_owedMirror() public view {
        address[6] memory who = h.creditors();
        for (uint256 i; i < 2; ++i) {
            IMarketApi m = _markets()[i];
            uint256 sum;
            for (uint256 j; j < who.length; ++j) {
                sum += m.owed(who[j]);
            }
            assertEq(m.state().totalOwed, sum, "I6");
        }
    }

    function invariant_queueShape() public view {
        for (uint256 i; i < 2; ++i) {
            IMarketApi m = _markets()[i];
            (uint64 head, uint64 tail) = m.queue();
            assertLe(head, tail, "I7: head <= tail");
            uint256 last;
            for (uint256 id = head; id < tail; ++id) {
                (IMarket.Ticket memory t, bool pending) = m.ticket(id);
                assertTrue(pending, "I7: a hole");
                assertGt(t.amount, 0, "I7: an empty ticket");
                assertGe(t.commitTime, last, "I7: commitTime decreased");
                last = t.commitTime;
            }
        }
    }

    function invariant_readingClocksMonotone() public view {
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory s = _markets()[i].state();
            assertLe(s.lastTime, s.lastObs, "I10/I36: lastTime <= lastObs");
        }
    }

    function invariant_lastTimeLeLastObs() public view {
        IMarket.State memory s = fm.state();
        assertLe(s.lastTime, s.lastObs, "I36");
    }

    /// I17: accrued burn reached only the immutable BurnVault, which received nothing else.
    function invariant_burnOnlyToBurnVault() public view {
        (uint256 deposited,,) = core.burnVault.totals();
        assertEq(deposited, h.collected(), "I17: BurnVault deposits are exactly the collected fees");
        assertEq(address(core.burnVault).balance, h.collected());
    }

    /// A fixed schedule through the same handler reaches what the invariants watch, so they are not vacuous: readings,
    /// executions, a loss on the 8-slot ring, single-ticket NAV checks, governance, and a freeze.
    function test_handlerReachesLossesExecutionsAndFreezes() public {
        h.commitMint(0, 0, true, 0.1 ether, false);
        h.commitMint(0, 2, false, 0.1 ether, false);
        h.commitMint(1, 1, false, 0.1 ether, true);
        h.round(61, 0, 50);
        h.touch(1);
        h.touch(1);
        // the first single-ticket execute applies the pair; the second settles the other ticket on it alone
        h.executeOne(0);
        h.executeOne(0);
        h.execute(0, 64, true);
        h.execute(1, 64, true);
        // a ticket whose anchor the 8-slot ring overwrites before anyone executes
        h.commitRedeem(0, 0, true, 10);
        for (uint256 i; i < 10; ++i) {
            h.touch(1);
        }
        h.execute(0, 64, false);
        assertGt(h.losses(), 0, "a loss");
        h.admin(0, 0, 0);
        h.admin(2, 0, 0);
        h.admin(4, 0, 2e15);
        h.admin(6, 1, 0);
        h.retire(1);
        h.round(120, 0, 10);
        h.poke(1, 0);
        h.collectFees(0);
        h.collectFees(1);
        assertGt(h.readings(), 0, "readings");
        assertGt(h.executions(), 0, "executions");
        assertGt(h.navChecks(), 0, "nav checks");
        assertGt(h.freezes(), 0, "the sunset market froze");
        assertEq(h.violation(), "", h.violation());
        invariant_solvency();
        invariant_owedMirror();
        invariant_burnOnlyToBurnVault();
    }

    /// P1 follow-up (round-4 quality Low): the handler never crossed a roll, so I4's custody check only saw epoch 0. The
    /// same actions now take both markets through rolls: a brink, a rolling mint, an old-epoch redeem pending across a
    /// second roll, a convert, a quarantine-free walk, and every invariant per epoch.
    function test_handlerCrossesRollsWithOldEpochRedeemsAndConverts() public {
        // alice holds the brink's units; bob's mint rolls UP, and alice's redeem queued behind it crosses the roll
        h.brink(0, 0, true, false);
        h.commitMint(0, 1, true, 0.1 ether, false);
        h.commitRedeem(0, 0, true, 30);
        h.touch(1);
        h.touch(1);
        h.execute(0, 64, true);
        (uint256 e,) = pm.epoch(UP);
        assertEq(e, 1, "the pool market's UP side rolled");
        (uint64 head, uint64 tail) = pm.queue();
        assertEq(head, tail, "the redeem pending across the roll settled, converted");
        // an epoch-0 redeem after the roll, and a convert
        h.commitRedeemOld(0, 0, true, 30, 0);
        h.convert(0, 0, true, 50, 0);
        h.touch(1);
        h.touch(1);
        h.execute(0, 64, true);
        // a second roll; carol converts her epoch-1 units across it
        h.brink(0, 2, true, false);
        h.commitMint(0, 1, true, 0.1 ether, false);
        h.touch(1);
        h.touch(1);
        h.execute(0, 64, true);
        (e,) = pm.epoch(UP);
        assertEq(e, 2, "a second roll");
        h.convert(0, 2, true, 100, 1);
        // the feed market's DOWN side
        h.brink(1, 1, false, false);
        h.commitMint(1, 2, false, 0.1 ether, false);
        h.round(61, 0, 20);
        h.execute(1, 64, true);
        (e,) = fm.epoch(DOWN);
        assertEq(e, 1, "the feed market's DOWN side rolled");
        (uint256 brinks, uint256 rolls, uint256 oldRedeems, uint256 converts) = h.counts();
        assertEq(brinks, 3);
        assertEq(rolls, 3);
        assertEq(oldRedeems, 1);
        assertEq(converts, 2);
        assertEq(h.violation(), "", h.violation());
        invariant_solvency();
        invariant_supplyMirror();
        invariant_escrowMirror();
        invariant_redeemCustody();
        invariant_owedMirror();
    }

    /// Fix round 4 (re-review quality Low; PoC review2/q4 PoC.WalkRelatch): the walk predated the re-latch and called
    /// the designed re-latched freeze a violation (I11, then I8 for a post-latch redeem filling at it). The same handler
    /// actions now walk clean: a sunset, retire(), a post-latch redeem while the freeze pair is Pending, a lap of the
    /// ring, the poke that re-latches, two writes, and the poke whose re-latched pair freezes the market and fills the
    /// redeem.
    function test_walkFollowsTheRelatchedFreeze() public {
        h.admin(6, 0, 0);
        h.retire(0);
        assertEq(uint8(pm.status()), uint8(IMarket.Status.Sunset));
        (, uint64 tail0) = pm.queue();
        h.commitRedeem(0, 1, false, 50);
        (, uint64 tail1) = pm.queue();
        assertEq(tail1, tail0 + 1, "the post-latch redeem is queued");
        h.lapRing(0);
        assertTrue(pm.needsWork().lost, "the freeze pair is lost");
        h.poke(0, 0);
        assertEq(h.relatches(), 1, "the advance re-latched");
        assertEq(uint8(pm.status()), uint8(IMarket.Status.Sunset));
        h.touch(1);
        h.touch(1);
        h.poke(0, 0);
        assertEq(uint8(pm.status()), uint8(IMarket.Status.Frozen));
        (uint64 head2,) = pm.queue();
        assertEq(head2, tail1, "the redeem settled at the re-latched freeze");
        assertEq(h.violation(), "", h.violation());
    }

    /// The same with the re-latch made by a Sunset commit's secure (fix round 4, _secureSunset): the walk reads it from
    /// storage at the next advance.
    function test_walkFollowsACommitsRelatch() public {
        h.admin(6, 0, 0);
        h.retire(0);
        h.commitRedeem(0, 1, false, 50);
        h.lapRing(0);
        h.commitRedeem(0, 0, true, 20); // finds the freeze barrier Lost and re-latches
        uint256 rl = uint256(vm.load(address(pm), keccak256(abi.encode(type(uint256).max - 1, uint256(12)))));
        assertEq(rl >> 16, block.timestamp, "the commit re-latched at its own moment");
        h.touch(1);
        h.touch(1);
        h.poke(0, 0);
        h.execute(0, 64, true);
        assertEq(uint8(pm.status()), uint8(IMarket.Status.Frozen));
        assertEq(h.violation(), "", h.violation());
    }

    /// Pending mint gross, and each side's pending redeem shares of its current epoch (escrowShares' scope).
    function _pending(IMarketApi m) internal view returns (uint256 mints, uint256 upShares, uint256 downShares) {
        (uint64 head, uint64 tail) = m.queue();
        (uint256 upEpoch,) = m.epoch(UP);
        (uint256 downEpoch,) = m.epoch(DOWN);
        for (uint256 id = head; id < tail; ++id) {
            (IMarket.Ticket memory t,) = m.ticket(id);
            if (t.kind == IMarket.Kind.Mint) mints += t.amount;
            else if (t.side == IMarket.Side.Up && t.epoch == upEpoch) upShares += t.amount;
            else if (t.side == IMarket.Side.Down && t.epoch == downEpoch) downShares += t.amount;
        }
    }
}
