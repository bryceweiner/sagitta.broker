// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../interfaces/IMarket.sol";

/// @title MarketArgs
/// @notice The Market clone's immutable args (core.md v2 §3.1), packed big-endian, 163 bytes: the 133 bytes of §3.1,
///         then `leverage`, then (C3) `proofFee` and `quote`. The factory encodes them with `encode`; the Market reads each
///         field at its offset from its own code (Solady's CWIA clone puts the args after the 45-byte proxy runtime).
/// @dev `leverage` is the one field beyond §3.1. Every v2 listing passes 100; a clone arg instead of a constant lets
///      a later decision (O-5, equity feeds) list some feeds at lower leverage without new Market bytecode. The
///      Market's seed() refuses a leverage outside [1, 100]. `proofFee` (uint64) is Registry.proofFee() at a V4
///      listing's creation (D-14: a market's terms never change) and 0 for Pool and Feed listings; seed() refuses a
///      nonzero fee on any other kind. `quote` (C3) is the asset the source prices the coin in, as the listing named
///      it: WHYPE for a Pool listing, native HYPE (0) for a V4 one, 0 for a Feed. Every v2 listing is HYPE-quoted, so the
///      Market reads it nowhere yet; it is a listing term so that a later version can list other quotes with a
///      conversion to HYPE without another change to the layout.
///      packages/sdk/src/market.ts mirrors `encode` (`encodeMarketArgs`), so the SDK can predict a market's CREATE2
///      address; contracts/test/vectors/math.json pins both (`marketArgs`).
library MarketArgs {
    /// @dev Field offsets (bytes) and sizes.
    uint256 internal constant FACTORY = 0; // 20
    uint256 internal constant SOURCE = 20; // 20
    uint256 internal constant UP_TOKEN = 40; // 20
    uint256 internal constant DOWN_TOKEN = 60; // 20
    uint256 internal constant COIN = 80; // 20
    uint256 internal constant KIND = 100; // 1
    uint256 internal constant UP_ON_RISE = 101; // 1
    uint256 internal constant FEED_CLASS = 102; // 1
    uint256 internal constant MIN_REDEEM = 103; // 12
    uint256 internal constant EXEC_BOUNTY_CAP = 115; // 12
    uint256 internal constant PUSH_STIPEND = 127; // 4
    uint256 internal constant VERSION = 131; // 2
    uint256 internal constant LEVERAGE = 133; // 2
    uint256 internal constant PROOF_FEE = 135; // 8
    uint256 internal constant QUOTE = 143; // 20
    /// @dev The args' length.
    uint256 internal constant LENGTH = 163;

    /// @notice Packs a market's args.
    /// @param c The clone args as `IMarket.config()` reports them.
    /// @param leverage The market's leverage (100 for every v2 listing).
    /// @return args 163 bytes.
    function encode(IMarket.Config memory c, uint16 leverage) internal pure returns (bytes memory args) {
        // two packs, to stay clear of the stack limit
        bytes memory head = abi.encodePacked(c.factory, c.source, c.upToken, c.downToken, c.coin);
        args = abi.encodePacked(
            head,
            uint8(c.kind),
            c.upOnRise,
            uint8(c.feedClass),
            c.minRedeem,
            c.execBountyCap,
            c.pushStipend,
            c.version,
            leverage,
            c.proofFee,
            c.quote
        );
    }
}
