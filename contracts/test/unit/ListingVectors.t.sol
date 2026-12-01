// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {LibString} from "solady/utils/LibString.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";

/// Replays the shared vectors in test/vectors/listing.json, which packages/sdk/scripts/gen-listing-vectors.ts writes
/// from the TypeScript mirror (packages/sdk/src/listing.ts). Every ListingLib result must equal its vector exactly.
/// Fuzz tests check the sanitizer and the names against a plain reference model and SideToken's 31-byte packing.
/// The market's clone args are MarketArgs.encode, whose vectors live in math.json (SettleVectors.t.sol).
contract ListingVectorsTest is Test {
    string internal constant VECTORS = "test/vectors/listing.json";

    struct CoinKeyCase {
        address coin;
        bytes32 key;
    }

    struct FeedIdCase {
        address proxy;
        bytes32 id;
    }

    struct IsFeedIdCase {
        bytes32 id;
        bool isFeed;
    }

    struct MarketSaltCase {
        bytes32 listingKey;
        uint256 nonce;
        bytes32 salt;
    }

    struct SanitizeCase {
        bytes raw;
        string sym;
    }

    struct SideNamesCase {
        string sym;
        string upName;
        string upSymbol;
        string downName;
        string downSymbol;
    }

    struct EpochNamesCase {
        string name0;
        string symbol0;
        uint256 n;
        string name;
        string symbol;
    }

    struct EpochSaltCase {
        uint256 side;
        uint256 n;
        bytes32 salt;
    }

    function _rows(string memory key, string memory typeDescription) internal view returns (bytes memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.parseJsonTypeArray(vm.readFile(VECTORS), key, typeDescription);
    }

    function _at(string memory fn, uint256 i) internal pure returns (string memory) {
        return string.concat(fn, " vector #", vm.toString(i));
    }

    function test_vectors_coinKey() public view {
        CoinKeyCase[] memory cs =
            abi.decode(_rows(".coinKey", "CoinKeyCase(address coin,bytes32 key)"), (CoinKeyCase[]));
        assertGt(cs.length, 40);
        for (uint256 i; i < cs.length; ++i) {
            assertEq(ListingLib.coinKey(cs[i].coin), cs[i].key, _at("coinKey", i));
            assertFalse(ListingLib.isFeedId(cs[i].key), _at("coinKey is no feed id", i));
        }
    }

    function test_vectors_feedId() public view {
        FeedIdCase[] memory cs = abi.decode(_rows(".feedId", "FeedIdCase(address proxy,bytes32 id)"), (FeedIdCase[]));
        assertGt(cs.length, 40);
        for (uint256 i; i < cs.length; ++i) {
            assertEq(ListingLib.feedId(cs[i].proxy), cs[i].id, _at("feedId", i));
            assertEq(ListingLib.proxyOf(cs[i].id), cs[i].proxy, _at("proxyOf", i));
            assertTrue(uint256(cs[i].id) >> 160 != 0, _at("high 96 bits", i));
        }
    }

    function test_vectors_isFeedId() public view {
        IsFeedIdCase[] memory cs =
            abi.decode(_rows(".isFeedId", "IsFeedIdCase(bytes32 id,bool isFeed)"), (IsFeedIdCase[]));
        assertGt(cs.length, 100);
        for (uint256 i; i < cs.length; ++i) {
            assertEq(ListingLib.isFeedId(cs[i].id), cs[i].isFeed, _at("isFeedId", i));
        }
    }

    function test_vectors_marketSalt() public view {
        MarketSaltCase[] memory cs = abi.decode(
            _rows(".marketSalt", "MarketSaltCase(bytes32 listingKey,uint256 nonce,bytes32 salt)"), (MarketSaltCase[])
        );
        assertGt(cs.length, 40);
        for (uint256 i; i < cs.length; ++i) {
            // casting to 'uint32' is safe because the vectors hold uint32 nonces
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(ListingLib.marketSalt(cs[i].listingKey, uint32(cs[i].nonce)), cs[i].salt, _at("marketSalt", i));
        }
    }

    function test_vectors_sanitizeSymbol() public view {
        SanitizeCase[] memory cs =
            abi.decode(_rows(".sanitizeSymbol", "SanitizeCase(bytes raw,string sym)"), (SanitizeCase[]));
        assertGt(cs.length, 60);
        for (uint256 i; i < cs.length; ++i) {
            assertEq(ListingLib.sanitizeSymbol(cs[i].raw), cs[i].sym, _at("sanitizeSymbol", i));
        }
    }

    function test_vectors_sideNames() public view {
        SideNamesCase[] memory cs = abi.decode(
            _rows(
                ".sideNames",
                "SideNamesCase(string sym,string upName,string upSymbol,string downName,string downSymbol)"
            ),
            (SideNamesCase[])
        );
        assertGt(cs.length, 20);
        for (uint256 i; i < cs.length; ++i) {
            ListingLib.Names memory n = ListingLib.sideNames(cs[i].sym);
            assertEq(n.upName, cs[i].upName, _at("upName", i));
            assertEq(n.upSymbol, cs[i].upSymbol, _at("upSymbol", i));
            assertEq(n.downName, cs[i].downName, _at("downName", i));
            assertEq(n.downSymbol, cs[i].downSymbol, _at("downSymbol", i));
        }
    }

    /// Fix round 4 (epochs, core.md §5.12): a later epoch's token names and the market's CREATE2 salt for it.
    function test_vectors_epochNames() public view {
        EpochNamesCase[] memory cs = abi.decode(
            _rows(".epochNames", "EpochNamesCase(string name0,string symbol0,uint256 n,string name,string symbol)"),
            (EpochNamesCase[])
        );
        assertGt(cs.length, 200);
        for (uint256 i; i < cs.length; ++i) {
            (string memory name, string memory symbol) = ListingLib.epochNames(cs[i].name0, cs[i].symbol0, cs[i].n);
            assertEq(name, cs[i].name, _at("epochNames name", i));
            assertEq(symbol, cs[i].symbol, _at("epochNames symbol", i));
            assertTrue(LibString.packOne(name) != bytes32(0), _at("name packs", i));
            assertTrue(LibString.packOne(symbol) != bytes32(0), _at("symbol packs", i));
        }
    }

    function test_vectors_epochSalt() public view {
        EpochSaltCase[] memory cs =
            abi.decode(_rows(".epochSalt", "EpochSaltCase(uint256 side,uint256 n,bytes32 salt)"), (EpochSaltCase[]));
        assertGt(cs.length, 19);
        for (uint256 i; i < cs.length; ++i) {
            // casting to 'uint8' is safe because the vectors hold sides 0 and 1
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(ListingLib.epochSalt(uint8(cs[i].side), cs[i].n), cs[i].salt, _at("epochSalt", i));
            assertEq(uint256(cs[i].salt) >> 96, 0, _at("the first 20 bytes are zero", i));
        }
    }

    /// The sanitizer against a plain model: keep [A-Za-z0-9] in order, at most 12, else "COIN"; every stem's names
    /// pack into SideToken's 31 bytes.
    function testFuzz_sanitizeMatchesModel(bytes calldata raw) public pure {
        bytes memory model;
        for (uint256 i; i < raw.length && model.length < 12; ++i) {
            bytes1 c = raw[i];
            bool keep = (c >= "0" && c <= "9") || (c >= "A" && c <= "Z") || (c >= "a" && c <= "z");
            if (keep) model = bytes.concat(model, c);
        }
        string memory want = model.length == 0 ? "COIN" : string(model);
        string memory sym = ListingLib.sanitizeSymbol(raw);
        assertEq(sym, want);
        ListingLib.Names memory n = ListingLib.sideNames(sym);
        assertLe(bytes(n.downName).length, 31);
        assertTrue(LibString.packOne(n.upName) != bytes32(0));
        assertTrue(LibString.packOne(n.downName) != bytes32(0));
        assertTrue(LibString.packOne(n.upSymbol) != bytes32(0));
        assertTrue(LibString.packOne(n.downSymbol) != bytes32(0));
    }

    /// Coin keys and feed ids never meet: a coin key's high 96 bits are zero, a feed id's are the tag.
    function testFuzz_keySpacesDisjoint(address coin, address proxy) public pure {
        bytes32 c = ListingLib.coinKey(coin);
        bytes32 f = ListingLib.feedId(proxy);
        assertTrue(c != f);
        assertFalse(ListingLib.isFeedId(c));
        assertTrue(ListingLib.isFeedId(f));
        assertEq(ListingLib.proxyOf(f), proxy);
    }
}
