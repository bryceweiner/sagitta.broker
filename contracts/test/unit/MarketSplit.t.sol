// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {HostileReceiver} from "../mocks/MockRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {MarketMonolith} from "../utils/MarketMonolith.sol";

/// The Market split's proof of no behaviour change (plan E2; E2 review, C1f and R1). Random sequences of the Market's
/// operations run in lockstep on two clones of each market over one source: one of the router (the split, as every
/// market is listed) and one of test/utils/MarketMonolith.sol (the unsplit Market from b438f50). After every step the
/// two must agree on each call's outcome (success, return data, revert data), the events it emitted, the ETH it moved
/// to or from every account, every side token's balances and supply, and every public view, each clone's own addresses
/// (the market, its side tokens of every epoch, its implementation) read as one. A Pool market on an 8-slot ring (so
/// anchors are overwritten and tickets lost) and three Feed markets (24/7, 24/5, and a memecoin's pool reading, which
/// fills at POOL_LAG) are fuzzed, and one directed run drives both sides of a Pool market through epoch rolls,
/// old-epoch redeems and converts.
///
/// Keeping it true: MarketMonolith.sol is the unsplit code, so a change to MarketCore or a facet that changes what a
/// market does must be made in MarketMonolith.sol too, in the same commit, or these tests fail. E3's flag rule is one:
/// it is mirrored there, and the Feed rounds here carry its CLOSURE and STEP flags, so both rules run in lockstep. The
/// memecoins' pool lag is another: mirrored there, and run here on the Pool-class pair.
/// .github/scripts/layouts.sh holds the two storage layouts equal. What the split does differently on purpose stays
/// out of the random operations and is tested on its own: it refuses its router and four facets as payees, where the
/// monolith refuses only itself (MarketRouter.t.sol), and each of its calls costs more gas, so nothing here runs near a
/// gas limit.
contract MarketSplitTest is MarketFixture {
    struct Pair {
        IMarketApi mono;
        IMarketApi split;
        bool pool;
        MockAggregator agg;
    }

    /// @dev Steps per fuzz run.
    uint256 internal constant STEPS = 32;

    address internal monoImpl;
    V3PoolMock internal pool;
    Pair internal poolPair;
    Pair internal cryptoPair;
    Pair internal equityPair;
    Pair internal poolFeedPair;
    /// @dev An actor that refuses every push, so its exits are owed (HostileReceiver, Revert mode).
    HostileReceiver internal deny;

    function setUp() public {
        _deployCore();
        // from its artifact, so its 51 KB of creation code stays out of this contract (the import compiles it)
        string memory name = type(MarketMonolith).name;
        monoImpl = vm.deployCode(
            string.concat(name, ".sol:", name),
            abi.encode(address(registry), address(burnVault), address(weth), DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR)
        );
        deny = new HostileReceiver();
        deny.setMode(HostileReceiver.Mode.Revert, address(0));
        vm.deal(address(deny), 1_000 ether);
        pool = _newPool(0, 8);
        poolPair = _listBoth(IMarket.MarketKind.Pool, address(pool), false, IMarket.FeedClass.Crypto);
        (MockChainlinkProxy proxy, MockAggregator agg) = _newFeed(3000e8);
        cryptoPair = _listBoth(IMarket.MarketKind.Feed, address(proxy), true, IMarket.FeedClass.Crypto);
        cryptoPair.agg = agg;
        (proxy, agg) = _newFeed(150e8);
        equityPair = _listBoth(IMarket.MarketKind.Feed, address(proxy), true, IMarket.FeedClass.Equity24x5);
        equityPair.agg = agg;
        (proxy, agg) = _newFeed(2e8);
        poolFeedPair = _listBoth(IMarket.MarketKind.Feed, address(proxy), true, IMarket.FeedClass.Pool);
        poolFeedPair.agg = agg;
    }

    // ───────────────────────────── the runs ─────────────────────────────

    /// forge-config: default.fuzz.runs = 256
    /// forge-config: ci.fuzz.runs = 256
    function testFuzz_poolMarketsAgree(uint256 seed) public {
        _run(poolPair, seed);
    }

    /// forge-config: default.fuzz.runs = 256
    /// forge-config: ci.fuzz.runs = 256
    function testFuzz_feedMarketsAgree(uint256 seed) public {
        uint256 k = seed % 3;
        _run(k == 0 ? cryptoPair : k == 1 ? equityPair : poolFeedPair, seed / 3);
    }

    /// Both sides of a Pool market roll their epochs, as in Market.Epochs: a 10% swing crushes the losing pot, its
    /// trader tops it back up at the crushed NAV, filled at an unmoved pair, so its supply grows about 40-fold a swing
    /// (the fee's own-pot share bounds the price base from below), and a side rolls after about nine. The traders also
    /// redeem old-epoch tokens and convert others, and the two clones agree at every step.
    function test_epochRollsAgree() public {
        Pair memory p = poolPair;
        address upT = makeAddr("upTrader");
        address dnT = makeAddr("downTrader");
        vm.deal(upT, 1e9 ether);
        vm.deal(dnT, 1e9 ether);
        _topUp(p, UP, upT);
        _topUp(p, DOWN, dnT);
        _pair(pool, 0);
        _both(p, keeper, 0, abi.encodeCall(IMarketApi.execute, (64, keeper)));
        int24 tick;
        for (uint256 i; i < 40; ++i) {
            tick = tick == 0 ? int24(1000) : int24(0);
            _pair(pool, tick);
            _both(p, keeper, 0, abi.encodeCall(IMarketApi.poke, ()));
            _checkViews(p);
            _topUp(p, UP, upT);
            _topUp(p, DOWN, dnT);
            if (i % 3 == 2) {
                _oldEpochExit(p, UP, upT, i);
                _oldEpochExit(p, DOWN, dnT, i);
            }
            _pair(pool, tick);
            _both(p, keeper, 0, abi.encodeCall(IMarketApi.execute, (64, keeper)));
            _checkViews(p);
        }
        (uint256 eu,) = p.split.epoch(UP);
        (uint256 ed,) = p.split.epoch(DOWN);
        assertGe(eu, 2, "UP rolled");
        assertGe(ed, 2, "DOWN rolled");
        _sweep(p);
    }

    /// The Pool paths a random run rarely reaches, on the 8-slot ring: a ticket whose anchor is overwritten is refunded
    /// (ReadingLost) while the commit behind it secures its own pair; then a sunset whose freeze pair is lost
    /// re-latches, freezes Retired at the next pair, and settles what is left Forced. The two clones agree throughout.
    function test_lostReadingsAndASunsetAgree() public {
        Pair memory p = poolPair;
        _both(p, alice, 1 ether, abi.encodeCall(IMarketApi.commitMint, (UP, alice, address(0), address(0))));
        _both(p, bob, 1 ether, abi.encodeCall(IMarketApi.commitMint, (DOWN, bob, address(0), address(0))));
        _pair(pool, 0);
        _both(p, keeper, 0, abi.encodeCall(IMarketApi.execute, (64, keeper)));
        _checkViews(p);
        // a mint whose anchor the ring overwrites (nine pairs on eight slots) before anyone executes
        _both(p, carol, 0.5 ether, abi.encodeCall(IMarketApi.commitMint, (UP, carol, address(0), address(0))));
        for (int24 i; i < 9; ++i) {
            _pair(pool, i * 20);
        }
        // a commit behind it secures its own maturing pair once written, so the ring can no longer take it
        _both(p, bob, 0.3 ether, abi.encodeCall(IMarketApi.commitMint, (DOWN, bob, address(0), address(0))));
        _pair(pool, 100);
        _both(p, alice, 0.2 ether, abi.encodeCall(IMarketApi.commitMint, (UP, alice, address(0), address(0))));
        for (int24 i; i < 9; ++i) {
            _pair(pool, 100 + i * 10);
        }
        _both(p, keeper, 0, abi.encodeCall(IMarketApi.execute, (64, keeper)));
        _checkViews(p);
        // the sunset: retire, a Sunset redeem, then the freeze pair lost to a burst of writes
        registry.setRetired(address(p.mono), true);
        registry.setRetired(address(p.split), true);
        _both(p, carol, 0, abi.encodeCall(IMarketApi.retire, ()));
        uint256 sh = ISideToken(p.mono.config().downToken).balanceOf(bob) / 3;
        _both(p, bob, 0, abi.encodeCall(IMarketApi.commitRedeem, (DOWN, sh, bob, address(0))));
        _checkViews(p);
        for (int24 i; i < 10; ++i) {
            _pair(pool, 200 + i * 15);
        }
        _both(p, keeper, 0, abi.encodeCall(IMarketApi.execute, (64, keeper)));
        _checkViews(p);
        _pair(pool, 300);
        _both(p, keeper, 0, abi.encodeCall(IMarketApi.execute, (64, keeper)));
        _checkViews(p);
        // a Frozen market's redeem settles Forced; then every claim
        sh = ISideToken(p.mono.config().upToken).balanceOf(alice) / 2;
        _both(p, alice, 0, abi.encodeCall(IMarketApi.commitRedeem, (UP, sh, alice, address(0))));
        _both(p, keeper, 0, abi.encodeCall(IMarketApi.execute, (64, keeper)));
        _both(p, keeper, 0, abi.encodeCall(IMarketApi.claim, (keeper)));
        _both(p, alice, 0, abi.encodeCall(IMarketApi.collectFees, ()));
        _checkViews(p);
        assertEq(uint8(p.split.status()), uint8(IMarket.Status.Frozen), "frozen");
        _sweep(p);
    }

    function _run(Pair memory p, uint256 seed) internal {
        _checkViews(p);
        for (uint256 i; i < STEPS; ++i) {
            _step(p, uint256(keccak256(abi.encode(seed, i))));
            _checkViews(p);
        }
        _sweep(p);
    }

    // ───────────────────────────── operations ─────────────────────────────

    /// One operation, weighted so tickets fill often: mints, a new reading then an execute, and redeems and claims
    /// by accounts that hold something, with the rarer paths (gate, retire, convert, reclaim) now and then.
    function _step(Pair memory p, uint256 r) internal {
        uint256 op = r % 64;
        r >>= 6;
        if (op < 16) {
            _mintOp(p, r);
        } else if (op < 25) {
            _redeemOp(p, r);
        } else if (op < 35) {
            _moveOp(p, r);
            _executeOp(p, r >> 128);
        } else if (op < 42) {
            _executeOp(p, r);
        } else if (op < 48) {
            _moveOp(p, r);
        } else if (op < 52) {
            _warpOp(r);
        } else if (op < 54) {
            _donateOp(p, r);
        } else if (op < 57) {
            _claimOp(p, r);
        } else if (op == 57) {
            _both(p, _actor(r), 0, abi.encodeCall(IMarketApi.collectFees, ()));
        } else if (op == 58) {
            _gateOp(p);
        } else if (op == 59) {
            _retireOp(p, r);
        } else if (op == 60) {
            _convertOp(p, r);
        } else if (op < 63) {
            _transferOp(p, r);
        } else {
            _both(p, _actor(r), 0, abi.encodeCall(IMarketApi.reclaim, (r % 64)));
        }
    }

    function _mintOp(Pair memory p, uint256 r) internal {
        address who = _actor(r);
        IMarket.Side side = IMarket.Side((r >> 4) & 1);
        // now and then below the minimum, else up to about 2 ETH
        uint256 value = (r >> 8) % 16 == 0 ? MIN_MINT - 1 : MIN_MINT + (r >> 16) % 2 ether;
        address recipient = (r >> 80) % 4 == 0 ? _actor(r >> 82) : who;
        address referrer = (r >> 90) % 3 == 0 ? _actor(r >> 92) : address(0);
        address refundTo = (r >> 100) % 3 == 0 ? _actor(r >> 102) : address(0);
        uint256 bad = (r >> 110) % 32;
        if (bad < 3) {
            // a payee the market refuses: itself, its UP token or its implementation, each clone's own
            _both(
                p,
                who,
                value,
                abi.encodeCall(IMarketApi.commitMint, (side, _refused(p, true, bad), referrer, refundTo)),
                abi.encodeCall(IMarketApi.commitMint, (side, _refused(p, false, bad), referrer, refundTo))
            );
            return;
        }
        _both(p, who, value, abi.encodeCall(IMarketApi.commitMint, (side, recipient, referrer, refundTo)));
    }

    function _redeemOp(Pair memory p, uint256 r) internal {
        IMarket.Side side = IMarket.Side((r >> 4) & 1);
        if ((r >> 60) % 32 == 0) {
            // a redeem to a payee the market refuses: each clone's own market
            _both(
                p,
                _actor(r),
                0,
                abi.encodeCall(IMarketApi.commitRedeem, (side, 1, _refused(p, true, 0), address(0))),
                abi.encodeCall(IMarketApi.commitRedeem, (side, 1, _refused(p, false, 0), address(0)))
            );
            return;
        }
        (uint256 e,) = p.mono.epoch(side);
        // an old epoch's tokens now and then, once the side has rolled
        bool old = e > 0 && (r >> 8) % 3 == 0;
        uint256 ep = old ? (r >> 10) % e : e;
        address who = _holder(p, side, ep, r);
        uint256 shares = _portion(p, side, ep, who, r >> 20);
        address recipient = (r >> 40) % 4 == 0 ? _actor(r >> 42) : who;
        address refundTo = (r >> 50) % 3 == 0 ? _actor(r >> 52) : address(0);
        bytes memory data = old || (r >> 70) % 4 == 0
            ? abi.encodeCall(IMarketApi.commitRedeemEpoch, (side, ep, shares, recipient, refundTo))
            : abi.encodeCall(IMarketApi.commitRedeem, (side, shares, recipient, refundTo));
        _both(p, who, 0, data);
    }

    /// The first actor from `r`'s pick on that holds tokens of the side's epoch `ep`, else the pick itself.
    function _holder(Pair memory p, IMarket.Side side, uint256 ep, uint256 r) internal view returns (address) {
        ISideToken t = ISideToken(p.mono.epochInfo(side, ep).token);
        for (uint256 k; k < 4; ++k) {
            if (t.balanceOf(_actor(r + k)) > 0) return _actor(r + k);
        }
        return _actor(r);
    }

    /// 1% to 100% of `who`'s tokens of the side's epoch `ep` (`r` picks), or 1 when it holds none.
    function _portion(Pair memory p, IMarket.Side side, uint256 ep, address who, uint256 r)
        internal
        view
        returns (uint256)
    {
        uint256 bal = ISideToken(p.mono.epochInfo(side, ep).token).balanceOf(who);
        return bal == 0 ? 1 : bal * (1 + r % 100) / 100;
    }

    function _executeOp(Pair memory p, uint256 r) internal {
        address who = r % 3 == 0 ? _actor(r >> 2) : keeper;
        if ((r >> 8) % 5 == 0) {
            _both(p, who, 0, abi.encodeCall(IMarketApi.poke, ()));
            return;
        }
        uint256[7] memory budgets = [uint256(0), 1, 2, 3, 8, 64, 200];
        address[4] memory beneficiaries = [address(0), who, keeper, alice];
        _both(p, who, 0, abi.encodeCall(IMarketApi.execute, (budgets[(r >> 12) % 7], beneficiaries[(r >> 16) % 4])));
    }

    /// New source data: a Pool pair, a lone write (its pair still pending), or a burst that can overwrite the small
    /// ring; or one to three Feed rounds, moving up to 25% each (a step is 2,000 ticks, about 22%), now and then
    /// carrying the signers' flags (E3): CLOSURE, STEP or both, so both clones apply the flag rule on every kind of
    /// move, a flagged step and a flagged move below 2,000 ticks among them.
    function _moveOp(Pair memory p, uint256 r) internal {
        if (p.pool) {
            int24[8] memory moves = [int24(0), 5, -5, 60, -60, 300, -300, 2500];
            int24 t = pool.liveTick() + moves[(r >> 3) % 8];
            if (t > 800_000 || t < -800_000) t = 0;
            uint256 kind = r % 8;
            if (kind < 5) {
                _pair(pool, t);
            } else if (kind == 5) {
                _warp(1);
                pool.swap(t);
            } else if (kind == 6) {
                _warp(1);
                pool.touch();
            } else {
                for (uint256 n = 1 + (r >> 16) % 6; n > 0; --n) {
                    _pair(pool, t);
                }
            }
            return;
        }
        int256[9] memory bps = [int256(0), 10, -10, 100, -100, 500, -500, 2500, -2500];
        uint256 id = p.agg.latestRound();
        (, int256 answer,,,) = p.agg.latestRoundData();
        for (uint256 k = 1 + r % 3; k > 0; --k) {
            r >>= 8;
            answer = answer * (10_000 + bps[r % 9]) / 10_000;
            if (answer <= 0) answer = 1;
            _warp(1 + (r >> 4) % 90);
            p.agg.setRound(++id, answer, block.timestamp - (r >> 12) % 3, block.timestamp);
            // flags 1 (CLOSURE), 2 (STEP) or 3 (both) on about three rounds in eight
            uint256 f = (r >> 20) % 8;
            // casting to 'uint8' is safe because f < 3
            // forge-lint: disable-next-line(unsafe-typecast)
            if (f < 3) p.agg.setFlags(id, uint8(f + 1));
        }
    }

    function _warpOp(uint256 r) internal {
        uint256[8] memory dts = [uint256(1), 7, 30, 61, 300, 3600, 1 days, 8 days];
        uint256 k = r % 8;
        // a week's silence (a Silent freeze) only now and then
        if (k == 7 && (r >> 3) % 4 != 0) k = 6;
        _warp(dts[k]);
    }

    function _donateOp(Pair memory p, uint256 r) internal {
        IMarket.Side side = IMarket.Side((r >> 4) & 1);
        _both(p, _actor(r), (r >> 8) % 0.1 ether, abi.encodeCall(IMarketApi.donate, (side)));
    }

    /// A claim by an account the market owes (the keeper's bounties included), to itself or another actor; or claimFor.
    function _claimOp(Pair memory p, uint256 r) internal {
        address who = _actor(r);
        address[5] memory owedTo = [alice, bob, carol, address(deny), keeper];
        for (uint256 k; k < 5; ++k) {
            address a = owedTo[(r + k) % 5];
            if (p.mono.owed(a) > 0) {
                who = a;
                break;
            }
        }
        uint256 kind = (r >> 4) % 8;
        if (kind < 4) {
            _both(p, who, 0, abi.encodeCall(IMarketApi.claim, (kind == 0 ? _actor(r >> 8) : who)));
        } else if (kind == 4) {
            // claim's destination refused: each clone's own market
            _both(
                p,
                who,
                0,
                abi.encodeCall(IMarketApi.claim, (_refused(p, true, 0))),
                abi.encodeCall(IMarketApi.claim, (_refused(p, false, 0)))
            );
        } else {
            _both(p, keeper, 0, abi.encodeCall(IMarketApi.claimFor, (_actor(r >> 8))));
        }
    }

    /// Pauses or reopens both clones' mint gates together.
    function _gateOp(Pair memory p) internal {
        bool closed = !registry.closed(address(p.mono));
        registry.setClosed(address(p.mono), closed);
        registry.setClosed(address(p.split), closed);
    }

    /// retire() (NotRetired until the Registry reports both clones retired, which happens now and then).
    function _retireOp(Pair memory p, uint256 r) internal {
        if ((r >> 4) % 4 == 0) {
            registry.setRetired(address(p.mono), true);
            registry.setRetired(address(p.split), true);
        }
        _both(p, _actor(r), 0, abi.encodeCall(IMarketApi.retire, ()));
    }

    /// convert() of an old epoch's tokens (BadEpoch while the side has not rolled).
    function _convertOp(Pair memory p, uint256 r) internal {
        IMarket.Side side = IMarket.Side((r >> 4) & 1);
        (uint256 e,) = p.mono.epoch(side);
        uint256 ep = e == 0 ? 0 : (r >> 8) % e;
        uint256 amount = e == 0 ? 1 : _portion(p, side, ep, _actor(r), r >> 16);
        _both(p, _actor(r), 0, abi.encodeCall(IMarketApi.convert, (side, ep, amount)));
    }

    /// A side-token transfer between two actors, the same in both clones' tokens.
    function _transferOp(Pair memory p, uint256 r) internal {
        address from = _actor(r);
        address to = _actor(r >> 2);
        IMarket.Side side = IMarket.Side((r >> 4) & 1);
        (uint256 e,) = p.mono.epoch(side);
        address tm = p.mono.epochInfo(side, e).token;
        address ts = p.split.epochInfo(side, e).token;
        uint256 amount = ISideToken(tm).balanceOf(from) * ((r >> 8) % 101) / 100;
        bytes memory data = abi.encodeCall(ISideToken.transfer, (to, amount));
        (bool okM,) = _call(from, tm, 0, data);
        (bool okS,) = _call(from, ts, 0, data);
        assertEq(okM, okS, "a side-token transfer");
    }

    /// The trader's side back to a pot of 1,000,000 ETH, by a mint from the trader (nothing when it holds at least
    /// that). The size only shortens the run: from a larger supply, fewer 40-fold swings reach the 2^127 bound.
    function _topUp(Pair memory p, IMarket.Side side, address trader) internal {
        (uint256 up, uint256 down) = p.mono.pots();
        uint256 pot = side == UP ? up : down;
        if (pot >= 1e6 ether) return;
        uint256 value = 1e6 ether - pot;
        if (value < MIN_MINT) value = MIN_MINT;
        _both(p, trader, value, abi.encodeCall(IMarketApi.commitMint, (side, trader, address(0), address(0))));
    }

    /// Half of the trader's tokens of a closed epoch (`i` modulo the current one) redeemed, and an eighth converted.
    function _oldEpochExit(Pair memory p, IMarket.Side side, address trader, uint256 i) internal {
        (uint256 e,) = p.mono.epoch(side);
        if (e == 0) return;
        uint256 ep = i % e;
        uint256 bal = ISideToken(p.mono.epochInfo(side, ep).token).balanceOf(trader);
        if (bal == 0) return;
        _both(p, trader, 0, abi.encodeCall(IMarketApi.commitRedeemEpoch, (side, ep, bal / 2, trader, address(0))));
        _both(p, trader, 0, abi.encodeCall(IMarketApi.convert, (side, ep, bal / 8)));
    }

    // ───────────────────────────── lockstep calls ─────────────────────────────

    function _both(Pair memory p, address who, uint256 value, bytes memory data) internal {
        _both(p, who, value, data, data);
    }

    /// One call on each clone, as `who` with `value` (calldata `dm` on the monolith's, `ds` on the split's), at the
    /// same block: the outcomes, the return or revert data, the events and the ETH each account gained or lost must
    /// agree.
    function _both(Pair memory p, address who, uint256 value, bytes memory dm, bytes memory ds) internal {
        Outcome memory a = _one(p.mono, monoImpl, who, value, dm);
        Outcome memory b = _one(p.split, address(impl), who, value, ds);
        assertEq(a.ok, b.ok, "one clone reverted and the other did not");
        assertEq(a.ret, b.ret, "return or revert data");
        assertEq(a.logs, b.logs, "events");
        for (uint256 i; i < 6; ++i) {
            assertEq(a.eth[i], b.eth[i], "ETH moved");
        }
    }

    /// What one call did, with the clone's own addresses read through _own.
    struct Outcome {
        bool ok;
        bytes ret;
        bytes logs;
        int256[6] eth;
    }

    function _one(IMarketApi m, address implementation, address who, uint256 value, bytes memory data)
        internal
        returns (Outcome memory o)
    {
        int256[6] memory b0 = _eth();
        vm.recordLogs();
        bytes memory ret;
        (o.ok, ret) = _call(who, address(m), value, data);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        int256[6] memory b1 = _eth();
        address[] memory own = _own(m, implementation);
        o.ret = _norm(ret, own, o.ok ? 0 : 4);
        o.logs = _logs(logs, own);
        for (uint256 i; i < 6; ++i) {
            o.eth[i] = b1[i] - b0[i];
        }
    }

    function _call(address who, address target, uint256 value, bytes memory data)
        internal
        returns (bool ok, bytes memory ret)
    {
        if (who == address(deny)) {
            (ok, ret) = address(deny).call(abi.encodeCall(HostileReceiver.forward, (target, value, data)));
            if (ok) ret = abi.decode(ret, (bytes));
        } else {
            vm.prank(who);
            (ok, ret) = target.call{value: value}(data);
        }
    }

    function _actor(uint256 r) internal view returns (address) {
        return [alice, bob, carol, address(deny)][r % 4];
    }

    /// A payee each clone refuses as its own: 0 the market, 1 its UP token, 2 its implementation.
    function _refused(Pair memory p, bool onMono, uint256 which) internal view returns (address) {
        IMarketApi m = onMono ? p.mono : p.split;
        if (which == 0) return address(m);
        if (which == 1) return m.config().upToken;
        return onMono ? monoImpl : address(impl);
    }

    /// The balances of every account a market pays or charges, the BurnVault's included.
    function _eth() internal view returns (int256[6] memory b) {
        address[6] memory a = [alice, bob, carol, address(deny), keeper, address(burnVault)];
        for (uint256 i; i < 6; ++i) {
            b[i] = int256(a[i].balance);
        }
    }

    // ───────────────────────────── views ─────────────────────────────

    /// Every public view of both clones, and their ETH and side tokens.
    function _checkViews(Pair memory p) internal view {
        address[] memory om = _own(p.mono, monoImpl);
        address[] memory os = _own(p.split, address(impl));
        bytes[] memory calls = _viewCalls(p, false);
        for (uint256 i; i < calls.length; ++i) {
            _sameView(p, om, os, calls[i]);
        }
        assertEq(address(p.mono).balance, address(p.split).balance, "the clones' ETH");
        _sameTokens(p, om, os);
    }

    /// Every ticket view of every id either clone ever issued.
    function _sweep(Pair memory p) internal view {
        address[] memory om = _own(p.mono, monoImpl);
        address[] memory os = _own(p.split, address(impl));
        bytes[] memory calls = _viewCalls(p, true);
        for (uint256 i; i < calls.length; ++i) {
            _sameView(p, om, os, calls[i]);
        }
    }

    function _sameView(Pair memory p, address[] memory om, address[] memory os, bytes memory data) internal view {
        (bool okM, bytes memory rm) = address(p.mono).staticcall(data);
        (bool okS, bytes memory rs) = address(p.split).staticcall(data);
        assertEq(okM, okS, "a view reverted on one clone only");
        assertEq(_norm(rm, om, okM ? 0 : 4), _norm(rs, os, okS ? 0 : 4), "a view differs");
    }

    /// The calldata of every view at the arguments that matter now: each side, each epoch (and the one past it),
    /// each account, each actor's holdings, and the tickets around the queue (every id, with `all`).
    function _viewCalls(Pair memory p, bool all) internal view returns (bytes[] memory c) {
        (uint64 head, uint64 tail) = p.mono.queue();
        uint256 lo = all || head < 4 ? 0 : head - 4;
        // 28 market and account views, at most 26 a side, 3 queue windows, 3 per ticket id
        c = new bytes[](83 + 3 * (tail + 1 - lo));
        uint256 n;
        c[n++] = abi.encodeCall(IMarketApi.pots, ());
        c[n++] = abi.encodeCall(IMarketApi.state, ());
        c[n++] = abi.encodeCall(IMarketApi.status, ());
        c[n++] = abi.encodeCall(IMarketApi.queue, ());
        c[n++] = abi.encodeCall(IMarketApi.liabilities, ());
        c[n++] = abi.encodeCall(IMarketApi.needsWork, ());
        c[n++] = abi.encodeCall(IMarketApi.freezeDue, ());
        c[n++] = abi.encodeCall(IMarketApi.config, ());
        c[n++] = abi.encodeCall(IMarketApi.params, ());
        c[n++] = abi.encodeCall(IMarketApi.leverage, ());
        address[6] memory accounts = [alice, bob, carol, address(deny), keeper, address(0)];
        for (uint256 i; i < 6; ++i) {
            c[n++] = abi.encodeCall(IMarketApi.owed, (accounts[i]));
            c[n++] = abi.encodeCall(IMarketApi.referrerOf, (accounts[i]));
            c[n++] = abi.encodeCall(IMarketApi.accountSnapshot, (accounts[i]));
        }
        for (uint8 s; s < 2; ++s) {
            n = _sideViewCalls(p, IMarket.Side(s), c, n);
        }
        c[n++] = abi.encodeCall(IMarketApi.tickets, (0, 256));
        c[n++] = abi.encodeCall(IMarketApi.tickets, (head, 2));
        c[n++] = abi.encodeCall(IMarketApi.tickets, (tail, 3));
        for (uint256 id = lo; id <= tail; ++id) {
            c[n++] = abi.encodeCall(IMarketApi.ticket, (id));
            c[n++] = abi.encodeCall(IMarketApi.matured, (id));
            c[n++] = abi.encodeCall(IMarketApi.stuckReturn, (id));
        }
        assembly ("memory-safe") {
            mstore(c, n)
        }
    }

    function _sideViewCalls(Pair memory p, IMarket.Side side, bytes[] memory c, uint256 n)
        internal
        view
        returns (uint256)
    {
        c[n++] = abi.encodeCall(IMarketApi.nav, (side));
        c[n++] = abi.encodeCall(IMarketApi.isLive, (side));
        c[n++] = abi.encodeCall(IMarketApi.epoch, (side));
        (uint256 e,) = p.mono.epoch(side);
        for (uint256 k; k <= e + 1 && k < 6; ++k) {
            c[n++] = abi.encodeCall(IMarketApi.epochInfo, (side, k));
            c[n++] = abi.encodeCall(IMarketApi.previewConvert, (side, k, 1e30));
        }
        c[n++] = abi.encodeCall(IMarketApi.previewMint, (side, MIN_MINT, alice));
        c[n++] = abi.encodeCall(IMarketApi.previewMint, (side, 1 ether, address(deny)));
        c[n++] = abi.encodeCall(IMarketApi.previewMint, (side, 1e30, bob));
        ISideToken t = ISideToken(p.mono.epochInfo(side, e).token);
        address[4] memory holders = [alice, bob, carol, address(deny)];
        for (uint256 i; i < 4; ++i) {
            uint256 b = t.balanceOf(holders[i]);
            c[n++] = abi.encodeCall(IMarketApi.previewRedeem, (side, b));
            c[n++] = abi.encodeCall(IMarketApi.previewRedeem, (side, b / 2));
        }
        return n;
    }

    /// Every epoch's side tokens of both clones: each holder's balance, the market's custody, and the supply.
    function _sameTokens(Pair memory p, address[] memory om, address[] memory os) internal view {
        assertEq(om.length, os.length, "epoch counts");
        address[5] memory holders = [alice, bob, carol, address(deny), keeper];
        for (uint256 k = 2; k < om.length; ++k) {
            ISideToken tm = ISideToken(om[k]);
            ISideToken ts = ISideToken(os[k]);
            assertEq(tm.totalSupply(), ts.totalSupply(), "a side token's supply");
            assertEq(tm.balanceOf(address(p.mono)), ts.balanceOf(address(p.split)), "a market's custody");
            for (uint256 i; i < 5; ++i) {
                assertEq(tm.balanceOf(holders[i]), ts.balanceOf(holders[i]), "a holder's side tokens");
            }
        }
    }

    // ───────────────────────────── one clone's own addresses ─────────────────────────────

    /// The addresses only this clone has, in an order both clones share: the market, its implementation, then its
    /// UP tokens and its DOWN tokens of every epoch so far.
    function _own(IMarketApi m, address implementation) internal view returns (address[] memory a) {
        (uint256 eu,) = m.epoch(UP);
        (uint256 ed,) = m.epoch(DOWN);
        a = new address[](4 + eu + ed);
        (a[0], a[1]) = (address(m), implementation);
        uint256 k = 2;
        for (uint256 e; e <= eu; ++e) {
            a[k++] = m.epochInfo(UP, e).token;
        }
        for (uint256 e; e <= ed; ++e) {
            a[k++] = m.epochInfo(DOWN, e).token;
        }
    }

    /// `d` with every 32-byte word from `start` on that is one of `own` replaced by that address's place in it.
    function _norm(bytes memory d, address[] memory own, uint256 start) internal pure returns (bytes memory out) {
        out = bytes.concat(d);
        for (uint256 off = start; off + 32 <= out.length; off += 32) {
            bytes32 w;
            assembly ("memory-safe") {
                w := mload(add(add(out, 0x20), off))
            }
            bytes32 tag = _tag(w, own);
            if (tag != w) {
                assembly ("memory-safe") {
                    mstore(add(add(out, 0x20), off), tag)
                }
            }
        }
    }

    function _tag(bytes32 w, address[] memory own) internal pure returns (bytes32) {
        for (uint256 i; i < own.length; ++i) {
            if (w == bytes32(uint256(uint160(own[i])))) return keccak256(abi.encode("own address", i));
        }
        return w;
    }

    /// The logs, each with its emitter, topics and data words read through `own`.
    function _logs(Vm.Log[] memory logs, address[] memory own) internal pure returns (bytes memory out) {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            out = bytes.concat(out, _tag(bytes32(uint256(uint160(l.emitter))), own));
            for (uint256 j; j < l.topics.length; ++j) {
                out = bytes.concat(out, _tag(l.topics[j], own));
            }
            out = bytes.concat(out, bytes32(l.data.length), _norm(l.data, own, 0));
        }
    }

    function _listBoth(IMarket.MarketKind kind, address source, bool upOnRise, IMarket.FeedClass cls)
        internal
        returns (Pair memory p)
    {
        p.mono = _listOn(monoImpl, _config(kind, source, upOnRise, cls));
        p.split = _listOn(address(impl), _config(kind, source, upOnRise, cls));
        p.pool = kind == IMarket.MarketKind.Pool;
    }

    /// MarketFixture._list on the given implementation.
    function _listOn(address implementation, IMarket.Config memory c) internal returns (IMarketApi m) {
        m = IMarketApi(LibClone.clone(implementation, MarketArgs.encode(c, 100)));
        m.seed{value: 2 * DUST}();
        tokens.initialize(c.upToken, address(m), 0, "Sagitta X UP", "XUP");
        tokens.initialize(c.downToken, address(m), 1, "Sagitta X DOWN", "XDN");
    }
}
