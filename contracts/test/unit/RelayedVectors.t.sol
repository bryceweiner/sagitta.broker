// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {Find, Reading} from "../../src/core/lib/Reading.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed} from "../../src/interfaces/IRelay.sol";
import {RelayedFeed} from "../../src/relay/RelayedFeed.sol";
import {SignerSet} from "../../src/relay/SignerSet.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {FeedReader} from "./FeedReading.t.sol";
import {CodeStub, RelayKit} from "./RelayedFeed.t.sol";

// The pool vectors' row types, as vm.parseJsonTypeArray reads them (fields by name, in the structs' order).
string constant POOL_SOURCE_TYPE =
    "PoolSourceCase(string description,string name,string origin,bytes32 originId,bytes32 pool,bytes32 source,string stem)";
string constant POOL_DESCRIPTION_TYPE =
    "PoolDescriptionCase(string description,string name,bool ok,string origin,bytes32 originId,string stem)";
string constant POOL_READING_TYPE =
    "PoolReadingCase(int256 answer,int256 answerTickWad,uint256[] dens,int256[] marks,int256 meanTickWad,string name,uint256[] nums,string origin,uint256 ref,uint256 round,int256[] ticks)";
string constant POOL_TICKET_TYPE =
    "PoolTicketCase(uint256 before,uint256 commit,uint256[] marks,uint256 round,uint256 time)";

/// Replays the shared vectors in test/vectors/relayed.json against the relay contracts. packages/sdk/scripts/
/// gen-relayed-vectors.ts writes them from packages/sdk/src/relayed.ts, the signer's and the watchdog's side:
/// - every Post digest equals RelayedFeed.postDigest on that feed's address and chain;
/// - signatures packed by the SDK pass SignerSet.verify;
/// - a stock answer's FeedMath.tickWad is the tick the SDK gives its price literal;
/// - each posted round's storage word is the one the SDK decodes a round's ref from;
/// - the flag rule the SDK states for previews: relayedTime is FeedReading.next's (here), and unpaidStep is
///   MarketCore._apply's gate on a deployed Feed market (RelayedVectorsMarketTest, below);
/// - memecoin pool readings (`pool`): the origins' ids and the pool feeds' source words (here, and listed on the
///   Registry itself by RelayedVectorsPoolTest, below, with every description), each reading's ticks, mean and answer
///   (FeedMath.tickWad for a ratio's tick, Solidity's signed division for the mean, Solady's expWad for the answer,
///   FeedMath.tickWad for the tick the Market reads), the answer's bounds, every class's maturity time, a pool round's
///   time through FeedReading.next with its flags unread, and which round a ticket at commit c rides (here, and on a
///   Pool-class market below).
contract RelayedVectorsTest is RelayKit {
    string internal constant VECTORS = "test/vectors/relayed.json";

    struct DigestCase {
        string name;
        address feed;
        uint256 chainId;
        int256 answer;
        uint32 observedAt;
        uint56 ref;
        uint8 flags;
        address poster;
        bytes32 digest;
    }

    struct SigCase {
        string name;
        bytes32 digest;
        bytes32[] keys;
        address[] signers;
        bytes sigs;
    }

    struct AnswerCase {
        string price;
        int256 answer;
        int256 tickWad;
    }

    struct TimeCase {
        uint256 flags;
        uint256 lastObs;
        uint256 lastTime;
        uint256 obs;
        uint256 time;
    }

    struct StepCase {
        int256 du;
        uint256 flags;
        bool unpaid;
    }

    struct RoundCase {
        uint256 n;
        int256 answer;
        uint32 observedAt;
        uint32 postedAt;
        uint56 ref;
        uint8 flags;
        bytes32 slot;
        bytes32 word;
    }

    struct PoolOriginCase {
        string caip2;
        bytes32 id;
        string key;
    }

    struct PoolSourceCase {
        string description;
        string name;
        string origin;
        bytes32 originId;
        bytes32 pool;
        bytes32 source;
        string stem;
    }

    struct PoolDescriptionCase {
        string description;
        string name;
        bool ok;
        string origin;
        bytes32 originId;
        string stem;
    }

    struct PoolReadingCase {
        int256 answer;
        int256 answerTickWad;
        uint256[] dens;
        int256[] marks;
        int256 meanTickWad;
        string name;
        uint256[] nums;
        string origin;
        uint256 ref;
        uint256 round;
        int256[] ticks;
    }

    struct PoolBoundCase {
        int256 answer;
        bool postable;
        int256 tickWad;
    }

    struct PoolMaturityCase {
        uint8 feedClass;
        uint256 lastObs;
        uint256 obs;
        uint256 time;
    }

    struct PoolTicketCase {
        uint256 before;
        uint256 commit;
        uint256[] marks;
        uint256 round;
        uint256 time;
    }

    function _json() internal view returns (string memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.readFile(VECTORS);
    }

    function _rows(string memory key, string memory typeDescription) internal view returns (bytes memory) {
        return vm.parseJsonTypeArray(_json(), key, typeDescription);
    }

    function test_vectors_typehash() public {
        RelayedFeed feed = new RelayedFeed(bytes32(0), 18, "");
        assertEq(feed.POST_TYPEHASH(), vm.parseJsonBytes32(_json(), ".typehash"), "POST_TYPEHASH");
    }

    /// Each digest on its own feed address and chain: the feed's code is placed there, and Solady's EIP712 rebuilds the
    /// domain for the address and chain it runs at.
    function test_vectors_postDigest() public {
        DigestCase[] memory cs = abi.decode(
            _rows(
                ".digests",
                "DigestCase(string name,address feed,uint256 chainId,int256 answer,uint32 observedAt,uint56 ref,uint8 flags,address poster,bytes32 digest)"
            ),
            (DigestCase[])
        );
        assertGt(cs.length, 40, "digest vectors");
        RelayedFeed template = new RelayedFeed(bytes32(0), 18, "");
        for (uint256 i; i < cs.length; ++i) {
            DigestCase memory c = cs[i];
            vm.chainId(c.chainId);
            vm.etch(c.feed, address(template).code);
            assertEq(
                RelayedFeed(c.feed).postDigest(c.answer, c.observedAt, c.ref, c.flags, c.poster),
                c.digest,
                string.concat("digest: ", c.name)
            );
        }
    }

    /// The SDK's packing (ascending signers, r ‖ s ‖ v) is what SignerSet.verify reads, at a threshold of all of them.
    function test_vectors_signatures() public {
        SigCase[] memory cs = abi.decode(
            _rows(".signatures", "SigCase(string name,bytes32 digest,bytes32[] keys,address[] signers,bytes sigs)"),
            (SigCase[])
        );
        assertEq(cs.length, 3, "signature vectors");
        address stub = address(new CodeStub());
        for (uint256 i; i < cs.length; ++i) {
            SigCase memory c = cs[i];
            for (uint256 j; j < c.keys.length; ++j) {
                bool found;
                for (uint256 k; k < c.signers.length; ++k) {
                    if (vm.addr(uint256(c.keys[j])) == c.signers[k]) found = true;
                }
                assertTrue(found, string.concat("signer of key: ", c.name));
            }
            SignerSet set = new SignerSet(stub, address(this), address(0), address(0), c.signers, c.signers.length);
            set.verify(c.digest, c.sigs);
            // one signature short of the threshold is refused
            if (c.signers.length > 1) {
                bytes memory fewer = new bytes(c.sigs.length - 65);
                for (uint256 b; b < fewer.length; ++b) {
                    fewer[b] = c.sigs[b];
                }
                vm.expectRevert();
                set.verify(c.digest, fewer);
            }
        }
    }

    /// Price text → answer (the SDK, as integers) → tick (FeedMath): the tick of the literal itself, bit for bit.
    function test_vectors_answers() public view {
        AnswerCase[] memory cs =
            abi.decode(_rows(".answers", "AnswerCase(string price,int256 answer,int256 tickWad)"), (AnswerCase[]));
        assertGt(cs.length, 30, "answer vectors");
        for (uint256 i; i < cs.length; ++i) {
            (bool ok, int256 tick) = FeedMath.tickWad(cs[i].answer, 18);
            assertTrue(ok, string.concat("tick of ", cs[i].price));
            assertEq(tick, cs[i].tickWad, string.concat("tick of ", cs[i].price));
        }
    }

    /// Rounds posted in order land at the slots the SDK computes, packed as it decodes them (RelayedFeed's layout).
    function test_vectors_storedRounds() public {
        RoundCase[] memory cs = abi.decode(
            _rows(
                ".rounds",
                "RoundCase(uint256 n,int256 answer,uint32 observedAt,uint32 postedAt,uint56 ref,uint8 flags,bytes32 slot,bytes32 word)"
            ),
            (RoundCase[])
        );
        assertGt(cs.length, 10, "round vectors");
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        SignerSet set = new SignerSet(address(new CodeStub()), address(this), address(0), address(0), signers, 1);
        RelayedFeed feed = RelayedFeed(set.deployFeed(keccak256("vectors"), 18, "VECTORS / USD"));
        address poster = makeAddr("poster");
        for (uint256 i; i < cs.length; ++i) {
            RoundCase memory c = cs[i];
            assertEq(c.n, i + 1, "rounds in order");
            vm.warp(c.postedAt);
            bytes memory sigs = _sigs(_one(KEY_A), feed.postDigest(c.answer, c.observedAt, c.ref, c.flags, poster));
            vm.prank(poster);
            feed.post(c.answer, c.observedAt, c.ref, c.flags, sigs);
        }
        for (uint256 i; i < cs.length; ++i) {
            RoundCase memory c = cs[i];
            assertEq(keccak256(abi.encode(c.n, uint256(2))), c.slot, "the round's slot");
            assertEq(vm.load(address(feed), c.slot), c.word, "the round's word");
        }
    }

    /// A relayed round's maturity time through FeedReading.next itself: obs - FEED_LAG, or the market's last time when it
    /// carries CLOSURE, whatever else its flags hold.
    function test_vectors_flagRuleTimes() public {
        TimeCase[] memory cs = abi.decode(
            _rows(
                ".flagRule.times", "TimeCase(uint256 flags,uint256 lastObs,uint256 lastTime,uint256 obs,uint256 time)"
            ),
            (TimeCase[])
        );
        assertGt(cs.length, 15, "time vectors");
        FeedReader reader = new FeedReader();
        uint48 p1 = uint48(1) << 32;
        for (uint256 i; i < cs.length; ++i) {
            TimeCase memory c = cs[i];
            vm.warp(c.obs + 10);
            MockChainlinkProxy proxy = new MockChainlinkProxy();
            MockAggregator agg = new MockAggregator(8);
            proxy.addPhase(address(agg));
            agg.setRound(1, 100e8, c.lastObs, c.lastObs);
            agg.setRound(2, 101e8, c.obs, c.obs + 1);
            // casting to 'uint8' is safe because the vectors' flags are a byte
            // forge-lint: disable-next-line(unsafe-typecast)
            agg.setFlags(2, uint8(c.flags));
            // casting to 'uint40' is safe because the vectors' times fit 40 bits
            // forge-lint: disable-next-line(unsafe-typecast)
            (Find found, Reading memory r) = reader.next(address(proxy), p1 | 1, uint40(c.lastObs), uint40(c.lastTime));
            assertEq(uint8(found), uint8(Find.Found), "found");
            assertTrue(r.valid, "a valid reading");
            assertEq(uint256(r.time), c.time, "the reading's time");
            assertEq(uint256(r.flags), c.flags, "its flags");
        }
    }

    // ───────────────────────────── memecoin pool readings (`pool`) ─────────────────────────────

    /// The signed-off rule's numbers are the contracts': POOL_LAG and FEED_LAG, KeepMath's ln 1.0001, int128's max as
    /// the largest answer, 18 decimals, and the 15 s window of 3 marks on the 5 s grid.
    function test_vectors_poolConstants() public view {
        string memory json = _json();
        assertEq(vm.parseJsonUint(json, ".pool.constants.poolLag"), FeedMath.POOL_LAG, "POOL_LAG");
        assertEq(vm.parseJsonUint(json, ".pool.constants.feedLag"), FeedMath.FEED_LAG, "FEED_LAG");
        assertEq(vm.parseJsonUint(json, ".pool.constants.ln"), KeepMath.LN_1_0001_WAD, "ln 1.0001");
        assertEq(
            vm.parseJsonUint(json, ".pool.constants.maxAnswer"), uint256(uint128(type(int128).max)), "int128's max"
        );
        assertEq(vm.parseJsonUint(json, ".pool.constants.decimals"), 18, "decimals");
        uint256 grid = vm.parseJsonUint(json, ".pool.constants.grid");
        assertEq(
            grid * vm.parseJsonUint(json, ".pool.constants.marks"), vm.parseJsonUint(json, ".pool.constants.window")
        );
        assertEq(vm.parseJsonString(json, ".pool.constants.tag"), "sagitta.pool.v1", "the source tag");
    }

    /// Each origin's id is keccak256 of its CAIP-2 id (the relayed two the Registry's constants), and each pool feed's
    /// source word keccak256(abi.encode("sagitta.pool.v1", origin, pool)).
    function test_vectors_poolOriginsAndSources() public view {
        PoolOriginCase[] memory os = abi.decode(
            _rows(".pool.origins", "PoolOriginCase(string caip2,bytes32 id,string key)"), (PoolOriginCase[])
        );
        assertEq(os.length, 3, "three origins");
        for (uint256 i; i < os.length; ++i) {
            assertEq(keccak256(bytes(os[i].caip2)), os[i].id, string.concat("the origin's id: ", os[i].key));
        }
        assertEq(os[0].id, keccak256("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), "Solana mainnet");
        assertEq(os[1].id, keccak256("eip155:4663"), "Robinhood Chain");
        PoolSourceCase[] memory cs = abi.decode(_rows(".pool.sources", POOL_SOURCE_TYPE), (PoolSourceCase[]));
        assertGt(cs.length, 15, "source vectors");
        for (uint256 i; i < cs.length; ++i) {
            PoolSourceCase memory c = cs[i];
            assertEq(
                keccak256(abi.encode("sagitta.pool.v1", c.originId, c.pool)),
                c.source,
                string.concat("source: ", c.name)
            );
        }
    }

    /// Every reading: each mark's tick from its price (a PumpSwap ratio's by FeedMath.tickWad at 18 decimals of
    /// floor(quote × 1e18 / base); a Pons slot0 tick negated, ETH being currency0), their mean by Solidity's signed
    /// division (truncated toward zero), the answer by Solady's expWad of mean × ln 1.0001, a round's answer (in
    /// (0, int128's max]), and the tick the Market reads back from it (FeedMath.tickWad at 18 decimals).
    function test_vectors_poolReadings() public view {
        PoolReadingCase[] memory cs = abi.decode(_rows(".pool.readings", POOL_READING_TYPE), (PoolReadingCase[]));
        assertGt(cs.length, 60, "reading vectors");
        uint256 recorded;
        for (uint256 i; i < cs.length; ++i) {
            PoolReadingCase memory c = cs[i];
            assertEq(c.marks.length, 3, string.concat("three marks: ", c.name));
            for (uint256 k; k < c.nums.length; ++k) {
                // casting to 'int256' is safe because a ratio's floor here is below 2^191
                // forge-lint: disable-next-line(unsafe-typecast)
                (bool ok, int256 t) = FeedMath.tickWad(int256(c.nums[k] * 1e18 / c.dens[k]), 18);
                assertTrue(ok, string.concat("a PumpSwap mark's tick: ", c.name));
                assertEq(t, c.marks[k], string.concat("a PumpSwap mark's tick: ", c.name));
            }
            for (uint256 k; k < c.ticks.length; ++k) {
                assertEq(-c.ticks[k] * 1e18, c.marks[k], string.concat("a Pons mark's tick: ", c.name));
            }
            if (c.nums.length + c.ticks.length > 0) ++recorded;
            int256 mean = (c.marks[0] + c.marks[1] + c.marks[2]) / 3;
            assertEq(mean, c.meanTickWad, string.concat("the mean: ", c.name));
            // casting to 'int256' is safe because LN_1_0001_WAD < 2^47
            // forge-lint: disable-next-line(unsafe-typecast)
            int256 answer = FixedPointMathLib.expWad(mean * int256(KeepMath.LN_1_0001_WAD) / 1e18);
            assertEq(answer, c.answer, string.concat("the answer: ", c.name));
            assertTrue(answer > 0 && answer <= type(int128).max, string.concat("a round's answer: ", c.name));
            (bool okA, int256 tick) = FeedMath.tickWad(answer, 18);
            assertTrue(okA, string.concat("the Market's tick: ", c.name));
            assertEq(tick, c.answerTickWad, string.concat("the Market's tick: ", c.name));
        }
        assertGt(recorded, 40, "readings from prices");
    }

    /// The answer's edges by Solady's expWad: positive from the floor tick up, within int128's max to the ceiling tick.
    function test_vectors_poolBounds() public view {
        PoolBoundCase[] memory cs = abi.decode(
            _rows(".pool.bounds", "PoolBoundCase(int256 answer,bool postable,int256 tickWad)"), (PoolBoundCase[])
        );
        assertEq(cs.length, 9, "bound vectors");
        for (uint256 i; i < cs.length; ++i) {
            // casting to 'int256' is safe because LN_1_0001_WAD < 2^47
            // forge-lint: disable-next-line(unsafe-typecast)
            int256 a = FixedPointMathLib.expWad(cs[i].tickWad * int256(KeepMath.LN_1_0001_WAD) / 1e18);
            assertEq(a, cs[i].answer, "the bound's answer");
            assertEq(a > 0 && a <= type(int128).max, cs[i].postable, "postable");
        }
    }

    /// FeedMath.maturityTime of every class: obs - 60 (Crypto; Equity24x5 but after more than 23 h of silence, then
    /// lastObs - 60) and obs - 15 (Pool), floored at 0.
    function test_vectors_poolMaturityEveryClass() public view {
        PoolMaturityCase[] memory cs = abi.decode(
            _rows(".pool.maturity", "PoolMaturityCase(uint8 feedClass,uint256 lastObs,uint256 obs,uint256 time)"),
            (PoolMaturityCase[])
        );
        assertGt(cs.length, 80, "maturity vectors");
        uint256[3] memory per;
        for (uint256 i; i < cs.length; ++i) {
            PoolMaturityCase memory c = cs[i];
            assertEq(FeedMath.maturityTime(IMarket.FeedClass(c.feedClass), c.obs, c.lastObs), c.time, "maturityTime");
            ++per[c.feedClass];
        }
        assertTrue(per[0] > 20 && per[1] > 20 && per[2] > 20, "every class");
    }

    /// A pool round through FeedReading.next on a Pool-class market (the cache says so, as MarketCore._next sets it):
    /// its time is obs - 15 and its flags are not read, CLOSURE included.
    function test_vectors_poolRoundTimes() public {
        TimeCase[] memory cs = abi.decode(
            _rows(".pool.times", "TimeCase(uint256 flags,uint256 lastObs,uint256 lastTime,uint256 obs,uint256 time)"),
            (TimeCase[])
        );
        assertGt(cs.length, 15, "pool time vectors");
        FeedReader reader = new FeedReader();
        uint48 p1 = uint48(1) << 32;
        for (uint256 i; i < cs.length; ++i) {
            TimeCase memory c = cs[i];
            vm.warp(c.obs + 10);
            MockChainlinkProxy proxy = new MockChainlinkProxy();
            MockAggregator agg = new MockAggregator(18);
            proxy.addPhase(address(agg));
            agg.setRound(1, 1e18, c.lastObs, c.lastObs);
            agg.setRound(2, 2e18, c.obs, c.obs + 1);
            // casting to 'uint8' is safe because the vectors' flags are a byte
            // forge-lint: disable-next-line(unsafe-typecast)
            agg.setFlags(2, uint8(c.flags));
            // casting to 'uint40' is safe because the vectors' times fit 40 bits
            // forge-lint: disable-next-line(unsafe-typecast)
            (Find found, Reading memory r) =
                reader.nextPool(address(proxy), p1 | 1, uint40(c.lastObs), uint40(c.lastTime));
            assertEq(uint8(found), uint8(Find.Found), "found");
            assertTrue(r.valid, "a valid reading");
            assertEq(uint256(r.time), c.time, "the pool round's time");
            assertEq(uint256(r.flags), 0, "its flags are not read");
        }
    }

    /// Which round a ticket at commit c rides (the SDK's poolTargetOf): T on the 5 s grid, its marks T - 10, T - 5 and
    /// T, the first at least 6 s after c; the round at T matures it (FeedMath.maturityTime's Pool class: T - 15 > c) and
    /// the one at T - 5 does not.
    function test_vectors_poolTickets() public view {
        PoolTicketCase[] memory cs = abi.decode(_rows(".pool.tickets", POOL_TICKET_TYPE), (PoolTicketCase[]));
        assertGt(cs.length, 15, "ticket vectors");
        for (uint256 i; i < cs.length; ++i) {
            PoolTicketCase memory c = cs[i];
            assertEq(c.round % 5, 0, "on the grid");
            assertEq(c.marks.length, 3, "three marks");
            assertEq(c.marks[0], c.round - 10, "T - 10");
            assertEq(c.marks[1], c.round - 5, "T - 5");
            assertEq(c.marks[2], c.round, "T");
            assertGe(c.marks[0], c.commit + 6, "every mark 6 s or more after the commit");
            assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, c.round, 0), c.time, "the round's time");
            assertGt(c.time, c.commit, "the round at T matures the ticket");
            assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, c.round - 5, 0), c.before, "the round before's time");
            assertLe(c.before, c.commit, "the round at T - 5 does not");
        }
    }
}

/// The pool vectors on the deployed stack: every source word and description the SDK gives lists, or is refused, on the
/// Registry itself (listPoolFeed computes the source word from the origin's id and the pool, and _poolStem reads the
/// description), and each ticket of `pool.tickets` fills on a Pool-class market at the round the SDK names, not at the
/// one before it.
contract RelayedVectorsPoolTest is CoreFixture {
    string internal constant VECTORS = "test/vectors/relayed.json";
    /// BONK in SOL at 18 decimals (raw units: lamports per raw unit of the coin).
    int256 internal constant P = 1.5e11;

    function setUp() public {
        _deployStack();
    }

    function _json() internal view returns (string memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.readFile(VECTORS);
    }

    /// The SignerSet's feed for `source` at 18 decimals with `description`, its listing round posted.
    function _feed(bytes32 source, string memory description) internal returns (IRelayedFeed f) {
        f = IRelayedFeed(core.signerSet.deployFeed(source, 18, description));
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(f, P, uint32(block.timestamp), 0);
    }

    function _pending(IMarketApi m, uint256 id) internal view returns (bool pending) {
        (, pending) = m.ticket(id);
    }

    /// Each source word the SDK gives is the Registry's: the SignerSet's feed for it, with the SDK's description, lists
    /// by listPoolFeed from the origin's id and the pool alone, in the Pool class under the SDK's stem, and poolFeedOf
    /// names it.
    function test_vectors_poolSourcesListOnTheRegistry() public {
        RelayedVectorsTest.PoolSourceCase[] memory cs = abi.decode(
            vm.parseJsonTypeArray(_json(), ".pool.sources", POOL_SOURCE_TYPE), (RelayedVectorsTest.PoolSourceCase[])
        );
        assertGt(cs.length, 15, "source vectors");
        for (uint256 i; i < cs.length; ++i) {
            RelayedVectorsTest.PoolSourceCase memory c = cs[i];
            IRelayedFeed f = _feed(c.source, c.description);
            bytes32 id = ListingLib.feedId(address(f));
            vm.prank(makeAddr("anyone"));
            assertEq(core.registry.listPoolFeed(address(f), c.originId, c.pool, c.description), id, c.name);
            assertEq(core.registry.poolFeedOf(c.source), id, string.concat("poolFeedOf: ", c.name));
            IRegistry.Feed memory e = core.registry.feed(id);
            assertEq(uint8(e.feedClass), uint8(IMarket.FeedClass.Pool), string.concat("the Pool class: ", c.name));
            assertTrue(e.listable, string.concat("listable: ", c.name));
            assertEq(e.symbol, bytes12(bytes(c.stem)), string.concat("the stem: ", c.name));
        }
    }

    /// The description's stem rule both ways: each description the SDK accepts lists under its stem; each it refuses is
    /// refused by the Registry (BadFeed), the feed being the SignerSet's for its pool otherwise.
    function test_vectors_poolDescriptionsOnTheRegistry() public {
        RelayedVectorsTest.PoolDescriptionCase[] memory cs = abi.decode(
            vm.parseJsonTypeArray(_json(), ".pool.descriptions", POOL_DESCRIPTION_TYPE),
            (RelayedVectorsTest.PoolDescriptionCase[])
        );
        assertGt(cs.length, 12, "description vectors");
        uint256 refused;
        for (uint256 i; i < cs.length; ++i) {
            RelayedVectorsTest.PoolDescriptionCase memory c = cs[i];
            bytes32 pool = keccak256(abi.encode("a description's pool", i));
            IRelayedFeed f = _feed(keccak256(abi.encode("sagitta.pool.v1", c.originId, pool)), c.description);
            bytes32 id = ListingLib.feedId(address(f));
            vm.prank(makeAddr("anyone"));
            if (c.ok) {
                core.registry.listPoolFeed(address(f), c.originId, pool, c.description);
                assertEq(
                    core.registry.feed(id).symbol, bytes12(bytes(c.stem)), string.concat("the stem: ", c.description)
                );
            } else {
                vm.expectRevert(abi.encodeWithSelector(IRegistry.BadFeed.selector, id));
                core.registry.listPoolFeed(address(f), c.originId, pool, c.description);
                ++refused;
            }
        }
        assertGt(refused, 8, "refused descriptions");
    }

    /// Each ticket of `pool.tickets` on a Pump.fun coin's Pool-class market: committed at c, it waits through the round
    /// observed at T - 5 (whose time T - 20 is not past c) and fills at the round observed at T (time T - 15 > c), the
    /// round the SDK's poolTargetOf names.
    function test_vectors_poolTicketsOnTheMarket() public {
        RelayedVectorsTest.PoolTicketCase[] memory cs = abi.decode(
            vm.parseJsonTypeArray(_json(), ".pool.tickets", POOL_TICKET_TYPE), (RelayedVectorsTest.PoolTicketCase[])
        );
        assertGt(cs.length, 15, "ticket vectors");
        bytes32 origin = keccak256("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
        bytes32 pool = bytes32(uint256(0xB0E5));
        IRelayedFeed f = _feed(keccak256(abi.encode("sagitta.pool.v1", origin, pool)), "BONK / SOL");
        bytes32 a = _salt();
        bytes32 b = _salt();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        (address market,,) =
            core.factory.createPoolFeedMarket{value: seed}(address(f), origin, pool, "BONK / SOL", a, b);
        IMarketApi m = IMarketApi(market);
        for (uint256 i; i < cs.length; ++i) {
            RelayedVectorsTest.PoolTicketCase memory c = cs[i];
            uint256 snap = vm.snapshotState();
            assertGt(c.commit, block.timestamp, "committed after the listing");
            vm.warp(c.commit);
            uint256 id = _mint(m, alice, UP, 1 ether);
            vm.warp(c.round - 5);
            // casting to 'uint32' is safe for test timestamps
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(f, P, uint32(c.round - 5), 0);
            _exec(m);
            assertTrue(_pending(m, id), "the round at T - 5 leaves it waiting");
            assertEq(m.state().lastTime, c.before, "its time");
            vm.warp(c.round);
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(f, P, uint32(c.round), 0);
            _exec(m);
            assertFalse(_pending(m, id), "the round at T fills it");
            assertEq(m.state().lastTime, c.time, "its time");
            vm.revertToState(snap);
        }
    }
}

/// The step half of the flag rule on the Market itself: each of the shared vectors' `flagRule.steps` (the SDK's
/// unpaidStep) is a reading that MarketCore._apply applies on a deployed Feed market reading a RelayedFeed. The reading
/// carries the case's flags, and the market's base (its lastTickWad, set in its storage) puts the reading's move at the
/// case's du to the wei. A case the SDK calls an unpaid step pays nothing where the same move unflagged pays; every
/// other case pays exactly what the same move pays unflagged. So a change to the Market's gate (another flag, no step
/// bound, another bound) fails here.
contract RelayedVectorsMarketTest is CoreFixture {
    string internal constant VECTORS = "test/vectors/relayed.json";
    int256 internal constant P = 180e18;
    /// @dev MarketCore's slot 6: int88 _lastTickWad in its low 88 bits, then _lastTime, _lastObs, _cursor, _retireTime.
    bytes32 internal constant BASE_SLOT = bytes32(uint256(6));

    IMarketApi internal m;
    IRelayedFeed internal feed;

    function setUp() public {
        _deployStack();
        (m, feed) = _relayedMarket("NVDAX", IMarket.FeedClass.Equity24x5, P);
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _relayedRound(feed, P + 1e18, 61, 0);
        _exec(m);
        require(m.isLive(UP) && m.isLive(DOWN), "both sides live");
    }

    function _steps() internal view returns (RelayedVectorsTest.StepCase[] memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(VECTORS);
        return abi.decode(
            vm.parseJsonTypeArray(json, ".flagRule.steps", "StepCase(int256 du,uint256 flags,bool unpaid)"),
            (RelayedVectorsTest.StepCase[])
        );
    }

    /// The market's base, written into its storage with the slot's other fields kept.
    function _setBase(int256 base) internal {
        uint256 w = uint256(vm.load(address(m), BASE_SLOT));
        uint256 low = (uint256(1) << 88) - 1;
        // casting to 'int88' and 'uint88' is safe because every base here is within 2^80 of the feed's tick
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 b = uint256(uint88(int88(base)));
        vm.store(address(m), BASE_SLOT, bytes32((w & ~low) | b));
        assertEq(m.state().lastTickWad, base, "the market's base");
    }

    /// A round of P with `flags`, 61 s on, applied by a poke from a base `du` below its tick: what its move paid.
    function _paid(int256 du, uint8 flags) internal returns (uint256 paid) {
        _relayedRound(feed, P, 61, flags);
        (, int256 tick) = FeedMath.tickWad(P, 18);
        _setBase(tick - du);
        vm.recordLogs();
        m.poke();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        int256 expected = m.config().upOnRise ? du : -du;
        uint256 applied;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Rebalanced.selector) continue;
            (,,, int256 duWad,, uint256 p,,) =
                abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
            assertEq(duWad, expected, "the reading's move is the case's");
            paid = p;
            ++applied;
        }
        assertEq(applied, 1, "the round applied once");
    }

    function test_vectors_flagRuleStepsOnTheMarket() public {
        RelayedVectorsTest.StepCase[] memory cs = _steps();
        assertGt(cs.length, 30, "step vectors");
        for (uint256 i; i < cs.length; ++i) {
            RelayedVectorsTest.StepCase memory c = cs[i];
            uint256 snap = vm.snapshotState();
            // casting to 'uint8' is safe because the vectors' flags are a byte
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 flagged = _paid(c.du, uint8(c.flags));
            vm.revertToState(snap);
            uint256 plain = _paid(c.du, 0);
            vm.revertToState(snap);
            if (c.unpaid) {
                assertEq(flagged, 0, "an unpaid step pays nothing");
                assertGt(plain, 0, "where the same move unflagged pays");
            } else {
                assertEq(flagged, plain, "any other reading pays what the same move pays unflagged");
            }
        }
    }
}
