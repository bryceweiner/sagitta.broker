// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {SideToken} from "../../src/core/SideToken.sol";
import {SideTokenClones} from "../../src/core/lib/SideTokenClones.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";

/// @notice Test stand-in for the side-token steps of the P1.3 MarketFactory (`_create`, docs/design/core.md §6.2).
/// Like the real factory, it deploys its own SideToken implementation in its constructor (so the implementation's
/// FACTORY is this contract), clones it at a CREATE2 salt through SideTokenClones and initializes the clone. It is not
/// the factory: it has no Registry and no market.
contract SideTokenFactoryHarness {
    /// @notice The SideToken implementation this harness clones.
    address public immutable SIDE_IMPL;

    /// @notice Mirrors IFactoryBase.isMarket: every market this harness bound a token to, as the factory records
    ///         every market it creates (P1 follow-up), so those markets can bind their own epoch tokens.
    mapping(address => bool) public isMarket;

    /// @param implementation An existing implementation whose FACTORY is this harness's address, or address(0) to
    /// deploy a fresh one.
    constructor(address implementation) {
        SIDE_IMPL = implementation == address(0) ? address(new SideToken()) : implementation;
    }

    /// @notice Clones the implementation at `salt`, uninitialized. The caller is the lister.
    function deploy(bytes32 salt) external returns (address token) {
        token = SideTokenClones.deploy(SIDE_IMPL, salt, msg.sender);
    }

    /// @notice Initializes `token` as the factory.
    function initialize(address token, address market, uint8 side, string calldata name, string calldata symbol)
        external
    {
        isMarket[market] = true;
        ISideToken(token).initialize(market, side, name, symbol);
    }

    /// @notice Clones and initializes in one call, as `_create` does (which clones and seeds the market in between).
    function list(bytes32 salt, address market, uint8 side, string calldata name, string calldata symbol)
        external
        returns (address token)
    {
        token = SideTokenClones.deploy(SIDE_IMPL, salt, msg.sender);
        isMarket[market] = true;
        ISideToken(token).initialize(market, side, name, symbol);
    }

    /// @notice Records `market` as one of this harness's markets without binding a token.
    function setMarket(address market, bool created) external {
        isMarket[market] = created;
    }

    /// @notice Mirrors IFactoryBase.predictSideToken.
    function predictSideToken(bytes32 salt) external view returns (address) {
        return SideTokenClones.predict(SIDE_IMPL, salt, address(this));
    }

    /// @notice Mirrors IFactoryBase.sideTokenInitCodeHash.
    function sideTokenInitCodeHash() external view returns (bytes32) {
        return SideTokenClones.initCodeHash(SIDE_IMPL);
    }
}
