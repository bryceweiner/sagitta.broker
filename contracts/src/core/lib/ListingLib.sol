// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibString} from "solady/utils/LibString.sol";

/// @title ListingLib
/// @notice The pure parts of a listing (core.md v2 §6.2, D-20, D-30): listing keys, the market clone's salt and the
///         side tokens' names. The Registry, the MarketFactory and the SDK share them. The market's immutable args are
///         MarketArgs.encode (135 bytes: core.md §3.1's 133 and the leverage), the Market's own layout.
/// @dev packages/sdk/src/listing.ts
///      mirrors every function bit for bit, and contracts/test/vectors/listing.json pins both sides.
///
///      Listing keys. A Pool market's key is its coin, `bytes32(uint256(uint160(coin)))`, whose high 96 bits are zero.
///      A Feed market's key is its feed id, `FEED_TAG ‖ proxy`: the high 96 bits are the ASCII tag "SAGITTA.FEED" and
///      the low 160 bits are the Chainlink proxy itself. So the two key spaces never meet, and a proxy has exactly one
///      feed id in every Registry and version. A key is not a lock: any number of markets list on one key, and the
///      key's listing nonce gives each its own salt.
library ListingLib {
    /// @notice The high 96 bits of every feed id: "SAGITTA.FEED" in ASCII.
    bytes12 internal constant FEED_TAG = "SAGITTA.FEED";

    /// @notice A side-token symbol stem keeps at most this many characters (D-30).
    uint256 internal constant SYMBOL_MAX = 12;

    /// @notice The stem when nothing in the raw symbol survives (D-30).
    string internal constant SYMBOL_FALLBACK = "COIN";

    /// @notice A side token's name or symbol fits SideToken's 31-byte packing.
    uint256 internal constant NAME_MAX = 31;

    /// @notice A side token's names (D-30).
    struct Names {
        string upName;
        string upSymbol;
        string downName;
        string downSymbol;
    }

    /// @notice A Pool market's listing key: the coin, zero-extended.
    /// @param coin The memecoin.
    /// @return key `bytes32(uint256(uint160(coin)))`.
    function coinKey(address coin) internal pure returns (bytes32 key) {
        return bytes32(uint256(uint160(coin)));
    }

    /// @notice A Feed market's listing key and allowlist id: `FEED_TAG ‖ proxy`.
    /// @param proxy The Chainlink proxyAddress.
    /// @return id The feed id.
    function feedId(address proxy) internal pure returns (bytes32 id) {
        return bytes32(FEED_TAG) | bytes32(uint256(uint160(proxy)));
    }

    /// @notice Whether `id` is a feed id: its high 96 bits are FEED_TAG.
    /// @param id A listing key.
    /// @return isFeed True for `FEED_TAG ‖ proxy` with any proxy.
    function isFeedId(bytes32 id) internal pure returns (bool isFeed) {
        // casting to 'bytes12' keeps the high 96 bits on purpose: that is the tag
        // forge-lint: disable-next-line(unsafe-typecast)
        return bytes12(id) == FEED_TAG;
    }

    /// @notice The proxy a feed id names (its low 160 bits).
    /// @param id A feed id.
    /// @return proxy The Chainlink proxy.
    function proxyOf(bytes32 id) internal pure returns (address proxy) {
        // casting to 'uint160' drops the tag on purpose: the low 160 bits are the proxy
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(uint256(id)));
    }

    /// @notice The market clone's CREATE2 salt: the listing key and its listing nonce (D-20), so the n-th market on a
    ///         coin or feed has its own address.
    /// @param listingKey The listing's key.
    /// @param nonce The key's listing nonce before this listing (Registry.listingNonce).
    /// @return salt `keccak256(abi.encode(listingKey, nonce))`.
    function marketSalt(bytes32 listingKey, uint32 nonce) internal pure returns (bytes32 salt) {
        // Plain Solidity: the salt is computed once per listing.
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(listingKey, nonce));
    }

    /// @notice A symbol stem: the raw symbol's [A-Za-z0-9] bytes, in order, at most SYMBOL_MAX of them, or
    ///         SYMBOL_FALLBACK when none survive (D-30). Every other byte, multi-byte UTF-8 included, is dropped.
    /// @param raw The raw symbol bytes (a coin's symbol() as MetadataReaderLib reads it, or a feed's bytes12).
    /// @return sym The stem, 1 to 12 ASCII letters and digits.
    function sanitizeSymbol(bytes memory raw) internal pure returns (string memory sym) {
        bytes memory out = new bytes(SYMBOL_MAX);
        uint256 n;
        for (uint256 i; i < raw.length && n < SYMBOL_MAX; ++i) {
            bytes1 c = raw[i];
            if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
                out[n] = c;
                ++n;
            }
        }
        if (n == 0) return SYMBOL_FALLBACK;
        assembly ("memory-safe") {
            mstore(out, n)
        }
        return string(out);
    }

    /// @notice The side tokens' names from a stem: "Sagitta <SYM> UP" / "<SYM>UP" and "Sagitta <SYM> DOWN" /
    ///         "<SYM>DN" (D-30). With a sanitized stem every name fits SideToken's 31-byte packing.
    /// @param sym The stem (sanitizeSymbol's output).
    /// @return names The four strings.
    function sideNames(string memory sym) internal pure returns (Names memory names) {
        names.upName = string.concat("Sagitta ", sym, " UP");
        names.upSymbol = string.concat(sym, "UP");
        names.downName = string.concat("Sagitta ", sym, " DOWN");
        names.downSymbol = string.concat(sym, "DN");
    }

    /// @notice A later epoch's side-token names (fix round 4, core.md §5.12): epoch 0's name with " #n" and its symbol
    ///         with "n", each stem cut (by bytes; the stems are ASCII) so that the result fits 31 bytes.
    /// @param name0 Epoch 0's name.
    /// @param symbol0 Epoch 0's symbol.
    /// @param n The epoch, at least 1.
    /// @return name The name, at most 31 bytes.
    /// @return symbol The symbol, at most 31 bytes.
    function epochNames(string memory name0, string memory symbol0, uint256 n)
        internal
        pure
        returns (string memory name, string memory symbol)
    {
        string memory num = LibString.toString(n);
        name = _fit(name0, string.concat(" #", num));
        symbol = _fit(symbol0, num);
    }

    /// @notice The CREATE2 salt a market deploys its epoch-n token of `side` with (fix round 4): `side << 32 | n`. Its
    ///         first 20 bytes are zero (SideTokenClones' rule for a salt anyone may use); only the market can deploy
    ///         at the address, since the market is the CREATE2 deployer.
    /// @param side 0 = UP, 1 = DOWN.
    /// @param n The epoch (a uint32).
    /// @return salt The salt.
    function epochSalt(uint8 side, uint256 n) internal pure returns (bytes32 salt) {
        salt = bytes32((uint256(side) << 32) | n);
    }

    function _fit(string memory stem, string memory suffix) private pure returns (string memory) {
        uint256 room = NAME_MAX - bytes(suffix).length;
        if (bytes(stem).length > room) stem = LibString.slice(stem, 0, room);
        return string.concat(stem, suffix);
    }
}
