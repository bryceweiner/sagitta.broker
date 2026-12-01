// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {FeedReading} from "../../src/core/lib/FeedReading.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed} from "../../src/interfaces/IRelay.sol";
import {SignerSet} from "../../src/relay/SignerSet.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";

/// Memecoins' pool feeds (the memecoins plan, M1; docs/decisions.md, "Elysium memecoins"): Registry.listPoolFeed lists a
/// relayed coin's pool feed permissionlessly once sealed, signer-attested. The feed must be the SignerSet's own
/// deployment for keccak256(abi.encode("sagitta.pool.v1", origin, pool)) at 18 decimals with the description
/// "STEM / SOL" (Solana) or "STEM / ETH" (Robinhood Chain), the pool must have no feed yet (one feed per pool, ever:
/// poolFeedOf), the feed id no entry, and it must pass a listable setFeed's checks, the signers' listing round among
/// them; it lists in the Pool class under the description's stem. MarketFactory.createPoolFeedMarket lists the feed when
/// it has no entry, then the market exactly as createFeedMarket does. The timelock delists and relists that same feed;
/// the guardian and the sentinel pause a market or every market on a feed (Scope.Feed), and only the timelock unpauses.
/// A Pool-class market fills at POOL_LAG (15 s) where every other feed keeps FEED_LAG (60 s), and its rounds' flags are
/// not read.
contract PoolFeedsTest is CoreFixture {
    bytes32 internal constant SOLANA = keccak256("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    bytes32 internal constant ROBINHOOD = keccak256("eip155:4663");
    /// A PumpSwap pool account's 32 bytes, and a Uniswap v4 PoolId on Robinhood Chain.
    bytes32 internal constant PUMP_POOL = bytes32(uint256(0xB0E5));
    bytes32 internal constant PONS_POOL = keccak256("a Pons V2 coin's v4 pool");
    /// BONK in SOL, at 18 decimals (about 1.5e-7 SOL).
    int256 internal constant P = 1.5e11;

    function setUp() public {
        _deployStack();
    }

    function _source(bytes32 origin, bytes32 pool) internal pure returns (bytes32) {
        return keccak256(abi.encode("sagitta.pool.v1", origin, pool));
    }

    /// The SignerSet's feed for the pool and `description` at `decimals`, deployed, with the signers' listing round
    /// posted when `round`.
    function _feed(bytes32 origin, bytes32 pool, uint8 decimals, string memory description, bool round)
        internal
        returns (IRelayedFeed f)
    {
        f = IRelayedFeed(core.signerSet.deployFeed(_source(origin, pool), decimals, description));
        if (round) _post(f, P, uint32(block.timestamp), 0);
    }

    function _list(IRelayedFeed f, bytes32 origin, bytes32 pool, string memory description)
        internal
        returns (bytes32 id)
    {
        vm.prank(makeAddr("anyone"));
        id = core.registry.listPoolFeed(address(f), origin, pool, description);
    }

    function _expectListRevert(IRelayedFeed f, bytes32 origin, bytes32 pool, string memory d, bytes memory err)
        internal
    {
        vm.prank(makeAddr("anyone"));
        vm.expectRevert(err);
        core.registry.listPoolFeed(address(f), origin, pool, d);
    }

    function _bad(IRelayedFeed f) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IRegistry.BadFeed.selector, ListingLib.feedId(address(f)));
    }

    function _poolMarket(IRelayedFeed f, bytes32 origin, bytes32 pool, string memory d)
        internal
        returns (IMarketApi m)
    {
        bytes32 a = _salt();
        bytes32 b = _salt();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        (address market,,) = core.factory.createPoolFeedMarket{value: seed}(address(f), origin, pool, d, a, b);
        m = IMarketApi(market);
    }

    /// createPoolFeedMarket for `f` expected to revert with `err`.
    function _expectMarketRevert(IRelayedFeed f, bytes32 origin, bytes32 pool, string memory d, bytes memory err)
        internal
    {
        bytes32 a = _salt();
        bytes32 b = _salt();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        vm.expectRevert(err);
        core.factory.createPoolFeedMarket{value: seed}(address(f), origin, pool, d, a, b);
    }

    /// The timelock's setFeed of a pool feed in its own class under `stem`: a delisting (listable = false) or a
    /// relisting.
    function _setPoolFeed(address proxy, bytes12 stem, bool listable) internal {
        IRegistry.Feed memory e =
            IRegistry.Feed({proxy: proxy, feedClass: IMarket.FeedClass.Pool, listable: listable, symbol: stem});
        _govern1(abi.encodeCall(IRegistry.setFeed, (ListingLib.feedId(proxy), e)));
    }

    function _open(IMarketApi m) internal view returns (bool open) {
        (open,) = core.registry.mintGate(address(m));
    }

    // ───────────────────────────── identity ─────────────────────────────

    /// The two origins are keccak256 of the CAIP-2 ids, and the source word abi-encodes the tag as a string: its offset,
    /// the origin, the pool, its length and its bytes (the vectors M2's TypeScript identity replays, from cast).
    function test_theOriginsAndTheSourceWord() public pure {
        assertEq(SOLANA, 0xac34a2a57879dd323ecc7d6ac5bde5aa2b94a61ed44d88a13859b549ff6d580d);
        assertEq(ROBINHOOD, 0x4c583a970094e332eaa480a6f7478093ea9b680af9ffceecda5867d8bb2afb4a);
        bytes32 tag = "sagitta.pool.v1";
        bytes memory laidOut = abi.encodePacked(uint256(0x60), SOLANA, PUMP_POOL, uint256(15), tag);
        assertEq(_source(SOLANA, PUMP_POOL), keccak256(laidOut));
        assertEq(_source(SOLANA, PUMP_POOL), 0x0ff4e8bc7be2a272cba254a954f8afe03744c9133e618e379e4636aa72704f85);
        assertEq(_source(ROBINHOOD, PUMP_POOL), 0xe6a00073f1208cdf1750c8783c6cf1c8e1836e6b7882d2edcff48d8b86ed4403);
    }

    /// Anyone lists the SignerSet's feed for a Pump.fun pool and for a Pons pool once its listing round has landed: in
    /// the Pool class, listable, under the description's stem; FeedSet, then PoolFeedListed; poolFeedOf names it.
    function test_anyoneListsTheSignersFeedForAPool() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        bytes32 id = ListingLib.feedId(address(f));
        vm.expectEmit(address(core.registry));
        emit IRegistry.FeedSet(id, address(f), IMarket.FeedClass.Pool, true, "BONK");
        vm.expectEmit(address(core.registry));
        emit IRegistry.PoolFeedListed(id, address(f), SOLANA, PUMP_POOL);
        assertEq(_list(f, SOLANA, PUMP_POOL, "BONK / SOL"), id);
        IRegistry.Feed memory e = core.registry.feed(id);
        assertEq(e.proxy, address(f));
        assertEq(uint8(e.feedClass), uint8(IMarket.FeedClass.Pool));
        assertTrue(e.listable);
        bytes12 bonk = "BONK";
        assertEq(e.symbol, bonk);
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PUMP_POOL)), id);
        IRelayedFeed g = _feed(ROBINHOOD, PONS_POOL, 18, "hey / ETH", true);
        _list(g, ROBINHOOD, PONS_POOL, "hey / ETH");
        bytes12 hey = "hey";
        assertEq(core.registry.feed(ListingLib.feedId(address(g))).symbol, hey);
        assertEq(core.registry.poolFeedOf(_source(ROBINHOOD, PONS_POOL)), ListingLib.feedId(address(g)));
        // a stem of 12, the longest
        IRelayedFeed h = _feed(SOLANA, keccak256("long"), 18, "ABCDEFGHIJ12 / SOL", true);
        _list(h, SOLANA, keccak256("long"), "ABCDEFGHIJ12 / SOL");
        bytes12 twelve = "ABCDEFGHIJ12";
        assertEq(core.registry.feed(ListingLib.feedId(address(h))).symbol, twelve);
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PONS_POOL)), bytes32(0), "no feed for an unlisted pool");
    }

    // ───────────────────────────── refusals ─────────────────────────────

    /// Before the seal nothing lists (NotSealed): no listing while the bootstrapper still has power.
    function test_nothingListsBeforeTheSeal() public {
        Params memory p = _fixtureParams();
        p.minDelay = prm.minDelay + 1;
        Core memory c = _deployCore(p, address(this));
        IRelayedFeed f = IRelayedFeed(c.signerSet.deployFeed(_source(SOLANA, PUMP_POOL), 18, "BONK / SOL"));
        vm.expectRevert(IRegistry.NotSealed.selector);
        c.registry.listPoolFeed(address(f), SOLANA, PUMP_POOL, "BONK / SOL");
    }

    /// Only the two origin chains: Elysium's own coins list on their v4 pools (V4MarketFactory), and no other chain is
    /// relayed (BadOrigin).
    function test_onlyTheTwoOrigins() public {
        bytes32[4] memory others = [
            keccak256("eip155:99901"),
            keccak256("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"),
            bytes32(0),
            SOLANA ^ bytes32(uint256(1))
        ];
        for (uint256 i; i < others.length; ++i) {
            IRelayedFeed f = _feed(others[i], PUMP_POOL, 18, "BONK / SOL", true);
            _expectListRevert(
                f, others[i], PUMP_POOL, "BONK / SOL", abi.encodeWithSelector(IRegistry.BadOrigin.selector, others[i])
            );
        }
    }

    /// The feed must be the SignerSet's for exactly this origin, pool, 18 decimals and description: a feed of another
    /// pool, origin, description or decimals, or one another SignerSet deployed, is refused (BadFeed), and so is the
    /// predicted address while nothing is deployed there.
    function test_theFeedMustBeTheSignersForThePool() public {
        IRelayedFeed other = _feed(SOLANA, keccak256("another pool"), 18, "BONK / SOL", true);
        _expectListRevert(other, SOLANA, PUMP_POOL, "BONK / SOL", _bad(other));
        IRelayedFeed rh = _feed(ROBINHOOD, PUMP_POOL, 18, "BONK / SOL", true);
        _expectListRevert(rh, SOLANA, PUMP_POOL, "BONK / SOL", _bad(rh));
        IRelayedFeed usdc = _feed(SOLANA, PUMP_POOL, 18, "BONK / USDC", true);
        _expectListRevert(usdc, SOLANA, PUMP_POOL, "BONK / SOL", _bad(usdc));
        IRelayedFeed eight = _feed(SOLANA, PUMP_POOL, 8, "BONK / SOL", true);
        _expectListRevert(eight, SOLANA, PUMP_POOL, "BONK / SOL", _bad(eight));
        // another SignerSet's feed of the same values sits at another address and is not this set's
        address[] memory signers = new address[](1);
        signers[0] = signer;
        SignerSet stranger = new SignerSet(address(core.timelock), address(this), GUARDIAN, SENTINEL, signers, 1);
        IRelayedFeed foreign = IRelayedFeed(stranger.deployFeed(_source(SOLANA, PUMP_POOL), 18, "BONK / SOL"));
        _expectListRevert(foreign, SOLANA, PUMP_POOL, "BONK / SOL", _bad(foreign));
        // nothing deployed at the predicted address yet
        IRelayedFeed missing =
            IRelayedFeed(core.signerSet.predictFeed(_source(SOLANA, keccak256("not yet")), 18, "BONK / SOL"));
        _expectListRevert(missing, SOLANA, keccak256("not yet"), "BONK / SOL", _bad(missing));
    }

    /// The attestation: until the signers' listing round has landed, the feed has no positive answer and setFeed's
    /// checks refuse it; once posted, it lists.
    function test_theListingRoundIsTheAttestation() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", false);
        _expectListRevert(f, SOLANA, PUMP_POOL, "BONK / SOL", _bad(f));
        _post(f, P, uint32(block.timestamp), 0);
        _list(f, SOLANA, PUMP_POOL, "BONK / SOL");
    }

    /// The description is "STEM / SOL" on Solana: a stem of 1 to 12 ASCII letters and digits, then exactly " / SOL".
    /// Any other shape is refused, even for the signers' own feed with a round.
    function test_theDescriptionIsStemSlashQuote() public {
        string[12] memory bad = [
            "BONK/SOL",
            "BONK  / SOL",
            "BONK /SOL",
            " / SOL",
            "BONK / ",
            "BONK",
            "ABCDEFGHIJKLM / SOL",
            "BONK / ABCDEFGHIJKLM",
            "BO-NK / SOL",
            "BONK / SO-L",
            "BONK / SOL ",
            "BONK / SOL / X"
        ];
        for (uint256 i; i < bad.length; ++i) {
            bytes32 pool = keccak256(abi.encode("form", i));
            IRelayedFeed f = _feed(SOLANA, pool, 18, bad[i], true);
            _expectListRevert(f, SOLANA, pool, bad[i], _bad(f));
        }
    }

    /// The quote is the origin's (the M1 review; the signed-off defaults, Pump.fun's WSOL pools and Pons' native-ETH
    /// pools): "SOL" for a Solana pool and "ETH" for a Robinhood Chain pool, exactly. Any other quote, the other
    /// origin's among them, is refused (BadFeed), even for the signers' own feed with its listing round.
    function test_theQuoteIsTheOrigins() public {
        string[6] memory solana =
            ["BONK / ETH", "BONK / WSOL", "BONK / USDC", "BONK / sol", "BONK / SOL2", "BONK / USD"];
        string[6] memory robinhood = ["HEY / SOL", "HEY / WETH", "HEY / USDC", "HEY / eth", "HEY / ETH2", "HEY / USD"];
        for (uint256 i; i < solana.length; ++i) {
            bytes32 pool = keccak256(abi.encode("quote", i));
            IRelayedFeed f = _feed(SOLANA, pool, 18, solana[i], true);
            _expectListRevert(f, SOLANA, pool, solana[i], _bad(f));
            IRelayedFeed g = _feed(ROBINHOOD, pool, 18, robinhood[i], true);
            _expectListRevert(g, ROBINHOOD, pool, robinhood[i], _bad(g));
        }
        // the right quote on each lists
        IRelayedFeed s = _feed(SOLANA, keccak256("quote"), 18, "BONK / SOL", true);
        _list(s, SOLANA, keccak256("quote"), "BONK / SOL");
        IRelayedFeed r = _feed(ROBINHOOD, keccak256("quote"), 18, "HEY / ETH", true);
        _list(r, ROBINHOOD, keccak256("quote"), "HEY / ETH");
    }

    /// A feed id with an entry is never listed again: not twice, and not after the timelock delisted it (FeedAlreadySet).
    function test_aListedOrDelistedFeedIsNotListedAgain() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        bytes32 id = _list(f, SOLANA, PUMP_POOL, "BONK / SOL");
        _expectListRevert(
            f, SOLANA, PUMP_POOL, "BONK / SOL", abi.encodeWithSelector(IRegistry.FeedAlreadySet.selector, id)
        );
        _setPoolFeed(address(f), "BONK", false);
        _expectListRevert(
            f, SOLANA, PUMP_POOL, "BONK / SOL", abi.encodeWithSelector(IRegistry.FeedAlreadySet.selector, id)
        );
    }

    /// One feed per pool, ever (the M1 review's first finding): once the timelock has delisted a pool's feed, the
    /// SignerSet's feed for the same pool under any other description is refused, its listing round signed, by
    /// listPoolFeed and by createPoolFeedMarket alike (FeedAlreadySet, naming the pool's feed); the review's own case,
    /// "BONK / WSOL", is refused before its quote is read. poolFeedOf keeps the delisted feed.
    function test_aDelistedPoolTakesNoOtherDescription() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        bytes32 id = _list(f, SOLANA, PUMP_POOL, "BONK / SOL");
        _setPoolFeed(address(f), "BONK", false);
        bytes memory held = abi.encodeWithSelector(IRegistry.FeedAlreadySet.selector, id);
        string[4] memory others = ["BONKK / SOL", "bonk / SOL", "BONK2 / SOL", "BONK / WSOL"];
        for (uint256 i; i < others.length; ++i) {
            IRelayedFeed g = _feed(SOLANA, PUMP_POOL, 18, others[i], true);
            _expectListRevert(g, SOLANA, PUMP_POOL, others[i], held);
            _expectMarketRevert(g, SOLANA, PUMP_POOL, others[i], held);
        }
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PUMP_POOL)), id);
        assertFalse(core.registry.feed(id).listable);
    }

    /// A listed pool takes no second feed either, so two feeds of one pool never list side by side (FeedAlreadySet,
    /// naming the first), on either origin; the same pool word under the other origin is another pool.
    function test_aListedPoolTakesNoSecondFeed() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        bytes32 id = _list(f, SOLANA, PUMP_POOL, "BONK / SOL");
        IRelayedFeed g = _feed(SOLANA, PUMP_POOL, 18, "BONK2 / SOL", true);
        bytes memory held = abi.encodeWithSelector(IRegistry.FeedAlreadySet.selector, id);
        _expectListRevert(g, SOLANA, PUMP_POOL, "BONK2 / SOL", held);
        _expectMarketRevert(g, SOLANA, PUMP_POOL, "BONK2 / SOL", held);
        IRelayedFeed p = _feed(ROBINHOOD, PONS_POOL, 18, "hey / ETH", true);
        bytes32 pid = _list(p, ROBINHOOD, PONS_POOL, "hey / ETH");
        IRelayedFeed q = _feed(ROBINHOOD, PONS_POOL, 18, "HEY / ETH", true);
        _expectListRevert(
            q, ROBINHOOD, PONS_POOL, "HEY / ETH", abi.encodeWithSelector(IRegistry.FeedAlreadySet.selector, pid)
        );
        IRelayedFeed r = _feed(ROBINHOOD, PUMP_POOL, 18, "BONK / ETH", true);
        bytes32 rid = _list(r, ROBINHOOD, PUMP_POOL, "BONK / ETH");
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PUMP_POOL)), id);
        assertEq(core.registry.poolFeedOf(_source(ROBINHOOD, PONS_POOL)), pid);
        assertEq(core.registry.poolFeedOf(_source(ROBINHOOD, PUMP_POOL)), rid);
        assertEq(core.registry.feed(ListingLib.feedId(address(g))).proxy, address(0), "the second feed has no entry");
    }

    // ───────────────────────────── createPoolFeedMarket and governance ─────────────────────────────

    /// The timelock relists a delisted pool feed, that same feed in its own class (setFeed: Pool, listable): its
    /// markets not yet retired reopen, and new ones list on it without listing it again; poolFeedOf never moves.
    function test_theTimelockRelistsTheOriginalFeed() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        IMarketApi m = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        bytes32 id = ListingLib.feedId(address(f));
        _setPoolFeed(address(f), "BONK", false);
        assertTrue(core.registry.isRetired(address(m)));
        assertFalse(_open(m));
        _setPoolFeed(address(f), "BONK", true);
        assertFalse(core.registry.isRetired(address(m)));
        assertTrue(_open(m), "a market not yet retired reopens");
        IRegistry.Feed memory e = core.registry.feed(id);
        assertEq(uint8(e.feedClass), uint8(IMarket.FeedClass.Pool));
        assertTrue(e.listable);
        _relayedRound(f, P, 1, 0);
        vm.recordLogs();
        IMarketApi m2 = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IRegistry.PoolFeedListed.selector, "the feed is not listed again");
        }
        assertEq(uint8(m2.config().feedClass), uint8(IMarket.FeedClass.Pool));
        assertEq(core.registry.listingNonce(id), 2);
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PUMP_POOL)), id);
    }

    /// The timelock can block a pool feed before anyone lists it: an entry set in advance (setFeed, listable = false)
    /// on the SignerSet's predicted feed for the pool's description holds that feed id, so listPoolFeed refuses it
    /// (FeedAlreadySet) and createPoolFeedMarket finds it not listable (FeedNotListable), its listing round signed. It
    /// holds the feed id, not the pool: the pool's other descriptions are held by the signers, who sign a listing
    /// round only for the stem that names the coin.
    function test_theTimelockBlocksAnUnlistedPoolFeedInAdvance() public {
        address predicted = core.signerSet.predictFeed(_source(SOLANA, PUMP_POOL), 18, "BONK / SOL");
        bytes32 id = ListingLib.feedId(predicted);
        _setPoolFeed(predicted, "BONK", false);
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        assertEq(address(f), predicted);
        _expectListRevert(
            f, SOLANA, PUMP_POOL, "BONK / SOL", abi.encodeWithSelector(IRegistry.FeedAlreadySet.selector, id)
        );
        _expectMarketRevert(
            f, SOLANA, PUMP_POOL, "BONK / SOL", abi.encodeWithSelector(IMarketFactory.FeedNotListable.selector, id)
        );
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PUMP_POOL)), bytes32(0));
    }

    /// createPoolFeedMarket on a feed that already has an entry of another class lists exactly what createFeedMarket
    /// lists: a market in the entry's own class and stem, the origin, pool and description unread; no pool feed is
    /// recorded.
    function test_createPoolFeedMarketOnAFeedWithAnotherClass() public {
        (, IRelayedFeed btc) = _relayedMarket("BTC", IMarket.FeedClass.Crypto, 60_000e18);
        _relayedRound(btc, 60_000e18, 1, 0);
        IMarketApi m = _poolMarket(btc, SOLANA, PUMP_POOL, "BONK / SOL");
        IMarket.Config memory cfg = m.config();
        assertEq(uint8(cfg.feedClass), uint8(IMarket.FeedClass.Crypto));
        assertEq(cfg.source, address(btc));
        assertEq(_token(m, UP).symbol(), "BTCUP");
        assertEq(core.registry.listingNonce(ListingLib.feedId(address(btc))), 2);
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PUMP_POOL)), bytes32(0));
    }

    /// listPoolFeed asks the feed owner the timelock names (setFeedOwner): once it names another SignerSet, the first
    /// set's feed for the pool no longer lists (BadFeed), and the new set's own feed does once its listing round has
    /// landed.
    function test_setFeedOwnerNamesTheSetThatPredicts() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        address[] memory signers = new address[](1);
        signers[0] = signer;
        SignerSet next = new SignerSet(address(core.timelock), address(this), GUARDIAN, SENTINEL, signers, 1);
        _govern1(abi.encodeCall(IRegistry.setFeedOwner, (address(next))));
        _relayedRound(f, P, 1, 0);
        _expectListRevert(f, SOLANA, PUMP_POOL, "BONK / SOL", _bad(f));
        IRelayedFeed g = IRelayedFeed(next.deployFeed(_source(SOLANA, PUMP_POOL), 18, "BONK / SOL"));
        assertTrue(address(g) != address(f));
        _expectListRevert(g, SOLANA, PUMP_POOL, "BONK / SOL", _bad(g));
        _post(g, P, uint32(block.timestamp), 0);
        assertEq(_list(g, SOLANA, PUMP_POOL, "BONK / SOL"), ListingLib.feedId(address(g)));
        assertEq(core.registry.poolFeedOf(_source(SOLANA, PUMP_POOL)), ListingLib.feedId(address(g)));
    }

    /// One call lists the feed and its first market (in the Pool class, the stem's side tokens); the next lists another
    /// market on it without listing the feed again; a feed with no listing round refuses the whole call (BadFeed).
    function test_createPoolFeedMarketListsTheFeedThenTheMarket() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        bytes32 id = ListingLib.feedId(address(f));
        vm.recordLogs();
        IMarketApi m1 = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        IMarket.Config memory cfg = m1.config();
        assertEq(uint8(cfg.kind), uint8(IMarket.MarketKind.Feed));
        assertEq(uint8(cfg.feedClass), uint8(IMarket.FeedClass.Pool));
        assertEq(cfg.source, address(f));
        assertEq(core.registry.record(address(m1)).listing.feedId, id);
        bool listed;
        bool created;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IRegistry.PoolFeedListed.selector) listed = true;
            if (logs[i].topics[0] == IFactoryBase.MarketCreated.selector) {
                IFactoryBase.Created memory c = abi.decode(logs[i].data, (IFactoryBase.Created));
                assertEq(uint8(c.feedClass), uint8(IMarket.FeedClass.Pool));
                assertEq(c.upSymbol, "BONKUP");
                assertEq(c.downSymbol, "BONKDN");
                created = true;
            }
        }
        assertTrue(listed && created, "the feed, then the market, in one call");
        vm.recordLogs();
        IMarketApi m2 = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IRegistry.PoolFeedListed.selector, "the feed is not listed twice");
        }
        assertTrue(address(m1) != address(m2));
        assertEq(core.registry.listingNonce(id), 2);
        // no listing round yet: the whole call reverts
        IRelayedFeed g = _feed(SOLANA, keccak256("young"), 18, "WIF / SOL", false);
        bytes32 a = _salt();
        bytes32 b = _salt();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        vm.expectRevert(_bad(g));
        core.factory.createPoolFeedMarket{value: seed}(address(g), SOLANA, keccak256("young"), "WIF / SOL", a, b);
    }

    /// The guardian (through the SignerSet) and the sentinel pause a pool feed's markets; the timelock delists the feed,
    /// which closes every market on it and makes each retirable; a delisted feed lists no new market (FeedNotListable),
    /// whatever createPoolFeedMarket's other arguments say.
    function test_theTimelockDelistsAndTheGuardianPauses() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        IMarketApi m = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        bytes32 target = bytes32(uint256(uint160(address(m))));
        vm.prank(GUARDIAN);
        core.signerSet.pause(IRegistry.Scope.Market, target);
        (bool open,) = core.registry.mintGate(address(m));
        assertFalse(open, "the guardian's pause");
        _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Market, target)));
        vm.prank(SENTINEL);
        core.signerSet.pause(IRegistry.Scope.Market, target);
        (open,) = core.registry.mintGate(address(m));
        assertFalse(open, "the sentinel's pause");
        _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Market, target)));
        bytes32 id = ListingLib.feedId(address(f));
        _setPoolFeed(address(f), "BONK", false);
        (open,) = core.registry.mintGate(address(m));
        assertFalse(open, "delisted");
        assertTrue(core.registry.isRetired(address(m)));
        _relayedRound(f, P, 1, 0);
        _expectMarketRevert(
            f, SOLANA, PUMP_POOL, "BONK / SOL", abi.encodeWithSelector(IMarketFactory.FeedNotListable.selector, id)
        );
    }

    // ───────────────────────────── a feed's pause (Scope.Feed) ─────────────────────────────

    /// The M1 review's second finding: the sentinel or the guardian (through the SignerSet, the Registry's guardian)
    /// closes every market on a feed at once (Scope.Feed, the feed id): those listed, and one listed while the pause
    /// holds, which lists closed. Nothing is retired, and a queued ticket still executes. Neither key can reopen it:
    /// only the timelock unpauses, and then every market on the feed reopens.
    function test_aFeedPauseClosesEveryMarketOnTheFeedNewOnesIncluded() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        IMarketApi m1 = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        bytes32 id = ListingLib.feedId(address(f));
        uint256 queued = _mint(m1, alice, UP, 1 ether);
        vm.expectEmit(address(core.registry));
        emit IRegistry.Paused(IRegistry.Scope.Feed, id, address(core.signerSet));
        vm.prank(SENTINEL);
        core.signerSet.pause(IRegistry.Scope.Feed, id);
        assertTrue(core.registry.paused(IRegistry.Scope.Feed, id));
        assertFalse(_open(m1), "the sentinel's feed pause closes the market");
        assertFalse(core.registry.isRetired(address(m1)), "and retires nothing");
        assertTrue(core.registry.feed(id).listable, "the feed stays listed");
        // a market listed while the pause holds lists closed
        _relayedRound(f, P, 1, 0);
        IMarketApi m2 = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        assertFalse(_open(m2), "a market listed later is closed too");
        vm.prank(alice);
        vm.expectRevert(IMarket.MintClosed.selector);
        m2.commitMint{value: 1 ether}(UP, alice, address(0), address(0));
        // the queued ticket executes unchanged
        _relayedRound(f, P, 16, 0);
        _exec(m1);
        assertFalse(_pending(m1, queued));
        // the guardian's pause again is idempotent; neither key can unpause
        vm.recordLogs();
        vm.prank(GUARDIAN);
        core.signerSet.pause(IRegistry.Scope.Feed, id);
        assertEq(vm.getRecordedLogs().length, 0, "idempotent: nothing emitted");
        address[3] memory keys = [GUARDIAN, SENTINEL, address(core.signerSet)];
        for (uint256 i; i < keys.length; ++i) {
            vm.prank(keys[i]);
            vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, keys[i]));
            core.registry.unpause(IRegistry.Scope.Feed, id);
        }
        _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Feed, id)));
        assertFalse(core.registry.paused(IRegistry.Scope.Feed, id));
        assertTrue(_open(m1) && _open(m2), "the timelock reopens every market on the feed");
    }

    /// A feed id is paused before anything lists on it (the predicted address's id): the feed lists, and its markets
    /// list closed. The timelock's delisting and relisting keep the pause (setFeed never touches it); its unpause
    /// opens them. Any feed's id takes the scope, a Crypto feed's too.
    function test_aFeedPausedBeforeItListsListsPaused() public {
        address predicted = core.signerSet.predictFeed(_source(SOLANA, PUMP_POOL), 18, "BONK / SOL");
        bytes32 id = ListingLib.feedId(predicted);
        vm.prank(GUARDIAN);
        core.signerSet.pause(IRegistry.Scope.Feed, id);
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        IMarketApi m = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        assertTrue(core.registry.feed(id).listable);
        assertFalse(_open(m), "listed paused");
        _setPoolFeed(address(f), "BONK", false);
        _setPoolFeed(address(f), "BONK", true);
        assertTrue(core.registry.paused(IRegistry.Scope.Feed, id), "setFeed keeps the pause");
        assertFalse(_open(m));
        _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Feed, id)));
        assertTrue(_open(m));
        // a Crypto feed's markets close the same way
        (IMarketApi cm, IRelayedFeed cf) = _relayedMarket("BTC", IMarket.FeedClass.Crypto, 60_000e18);
        vm.prank(SENTINEL);
        core.signerSet.pause(IRegistry.Scope.Feed, ListingLib.feedId(address(cf)));
        assertFalse(_open(cm));
        assertTrue(_open(m), "another feed's markets are untouched");
    }

    /// A Feed scope's target must be a feed id (FEED_TAG ‖ proxy), else BadFeed, from either key and the timelock;
    /// paused() answers false for it.
    function test_aFeedPauseNeedsAFeedId() public {
        IRelayedFeed f = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        IMarketApi m = _poolMarket(f, SOLANA, PUMP_POOL, "BONK / SOL");
        bytes32[3] memory bad = [bytes32(uint256(uint160(address(m)))), bytes32(0), ListingLib.coinKey(address(f))];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(GUARDIAN);
            vm.expectRevert(abi.encodeWithSelector(IRegistry.BadFeed.selector, bad[i]));
            core.signerSet.pause(IRegistry.Scope.Feed, bad[i]);
            assertFalse(core.registry.paused(IRegistry.Scope.Feed, bad[i]));
        }
        vm.prank(address(core.timelock));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadFeed.selector, bad[0]));
        core.registry.unpause(IRegistry.Scope.Feed, bad[0]);
        assertTrue(_open(m));
    }

    // ───────────────────────────── the fill lag ─────────────────────────────

    /// The signed-off lag (docs/params-elysium.md, "Memecoins"): a ticket on a Pool-class market fills at the first
    /// round observed more than POOL_LAG = 15 s after its commit, where a Crypto feed's ticket waits for FEED_LAG = 60 s.
    function test_aPoolFeedFillsAtFifteenSecondsWhereOtherFeedsKeepSixty() public {
        assertEq(FeedMath.POOL_LAG, 15);
        assertEq(FeedMath.FEED_LAG, 60);
        (IMarketApi cm, IRelayedFeed cf) = _relayedMarket("BTC", IMarket.FeedClass.Crypto, 60_000e18);
        IRelayedFeed pf = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        IMarketApi pm = _poolMarket(pf, SOLANA, PUMP_POOL, "BONK / SOL");
        uint256 c = block.timestamp;
        uint256 pid = _mint(pm, alice, UP, 1 ether);
        uint256 cid = _mint(cm, alice, UP, 1 ether);
        IMarketApi[2] memory ms = [pm, cm];
        IRelayedFeed[2] memory fs = [pf, cf];
        // observed at c + 15: obs - 15 = c, not past the commit, so neither fills
        _both(ms, fs, 15);
        assertTrue(_pending(pm, pid) && _pending(cm, cid), "c + 15 matures nothing");
        assertEq(pm.state().lastTime, c, "the pool round's time is obs - 15");
        // c + 16: the pool ticket fills; the Crypto ticket waits
        _both(ms, fs, 1);
        assertFalse(_pending(pm, pid), "a pool feed's ticket fills at c + 16");
        assertTrue(_pending(cm, cid), "a Crypto feed's ticket waits");
        assertEq(pm.state().lastTime, c + 1);
        // c + 60 still matures nothing on the Crypto feed; c + 61 does
        _both(ms, fs, 44);
        assertTrue(_pending(cm, cid), "c + 60");
        _both(ms, fs, 1);
        assertFalse(_pending(cm, cid), "a Crypto feed's ticket fills at c + 61");
        assertEq(cm.state().lastTime, c + 1);
    }

    /// A pool round's flags are not read (the M1 review: defence in depth; the signers set none on pool rounds and the
    /// watchdog checks): a round flagged CLOSURE still matures at its obs - 15, and a move of more than 1.2214× flagged
    /// STEP pays, where a Crypto feed's same rounds keep the last time and move the base unpaid.
    function test_aPoolRoundsFlagsAreNotRead() public {
        (IMarketApi cm, IRelayedFeed cf) = _relayedMarket("BTC", IMarket.FeedClass.Crypto, 60_000e18);
        IRelayedFeed pf = _feed(SOLANA, PUMP_POOL, 18, "BONK / SOL", true);
        IMarketApi pm = _poolMarket(pf, SOLANA, PUMP_POOL, "BONK / SOL");
        uint256 c = block.timestamp;
        uint256 pid = _mint(pm, alice, UP, 1 ether);
        _mint(pm, bob, DOWN, 1 ether);
        uint256 cid = _mint(cm, alice, UP, 1 ether);
        _mint(cm, bob, DOWN, 1 ether);
        uint40 cLast = cm.state().lastTime;
        // CLOSURE, observed 61 s on: the pool ticket fills at obs - 15; the Crypto ticket waits at the last time
        _flagged([pf, cf], [P, int256(60_000e18)], 61, FeedReading.CLOSURE);
        _exec(pm);
        _exec(cm);
        assertFalse(_pending(pm, pid), "CLOSURE is not read on a pool round");
        assertEq(pm.state().lastTime, c + 61 - 15);
        assertTrue(_pending(cm, cid), "a Crypto round's CLOSURE matures nothing new");
        assertEq(cm.state().lastTime, cLast);
        _relayedRound(cf, 60_000e18, 1, 0);
        _exec(cm);
        assertFalse(_pending(cm, cid));
        // STEP on a 1.3× move (2,623.6 ticks): the pool market pays it, the Crypto market moves its base unpaid
        IMarket.State memory p0 = pm.state();
        IMarket.State memory c0 = cm.state();
        _flagged([pf, cf], [P * 13 / 10, int256(78_000e18)], 1, FeedReading.STEP);
        _exec(pm);
        _exec(cm);
        assertGt(pm.state().upPot, p0.upPot, "STEP is not read on a pool round: the move pays");
        assertLt(pm.state().downPot, p0.downPot);
        assertGt(pm.state().lastTickWad, p0.lastTickWad);
        assertEq(cm.state().upPot, c0.upPot, "a Crypto round's flagged step is unpaid");
        assertEq(cm.state().downPot, c0.downPot);
        assertGt(cm.state().lastTickWad, c0.lastTickWad, "its base moved");
    }

    /// An Equity24x5 feed takes the other branch of the same rule: its rounds mature at obs - 60 and its flags are
    /// read, so a CLOSURE round keeps the market's last time and the next unflagged round matures at its obs - 60.
    function test_anEquity24x5FeedKeepsSixtySecondsAndItsFlags() public {
        (IMarketApi em, IRelayedFeed ef) = _relayedMarket("NVDA", IMarket.FeedClass.Equity24x5, 200e18);
        uint256 c = block.timestamp;
        uint256 id = _mint(em, alice, UP, 1 ether);
        _relayedRound(ef, 200e18, 60, 0);
        _exec(em);
        assertTrue(_pending(em, id), "c + 60 matures nothing");
        assertEq(em.state().lastTime, c);
        _relayedRound(ef, 201e18, 30, FeedReading.CLOSURE);
        _exec(em);
        assertTrue(_pending(em, id), "a CLOSURE round matures nothing new");
        assertEq(em.state().lastTime, c);
        _relayedRound(ef, 201e18, 1, 0);
        _exec(em);
        assertFalse(_pending(em, id));
        assertEq(em.state().lastTime, c + 91 - 60);
    }

    /// A round on each feed of `answers`, observed `dt` seconds on, flagged `flags`.
    function _flagged(IRelayedFeed[2] memory fs, int256[2] memory answers, uint256 dt, uint8 flags) internal {
        _warp(dt);
        for (uint256 i; i < 2; ++i) {
            // casting to 'uint32' is safe for test timestamps
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(fs[i], answers[i], uint32(block.timestamp), flags);
        }
    }

    /// One round on each feed (the pool feed's at P, the Crypto feed's at 60,000), observed `dt` seconds on, then an
    /// execute of each market.
    function _both(IMarketApi[2] memory ms, IRelayedFeed[2] memory fs, uint256 dt) internal {
        _warp(dt);
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(fs[0], P, uint32(block.timestamp), 0);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(fs[1], 60_000e18, uint32(block.timestamp), 0);
        _exec(ms[0]);
        _exec(ms[1]);
    }

    function _pending(IMarketApi m, uint256 id) internal view returns (bool pending) {
        (, pending) = m.ticket(id);
    }
}
