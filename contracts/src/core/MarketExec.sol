// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {MarketCore} from "./MarketCore.sol";

/// @title MarketExec
/// @notice One of the Market's four facets (execute and poke: the advance loop and the readers). The router (core/Market.sol), which every market clone
///         points to, delegatecalls each selector to its facet, so a facet runs on the clone's storage and reads
///         its args. The state and the internals are MarketCore's, unchanged.
contract MarketExec is MarketCore {
    constructor(
        address registry,
        address burnVault,
        address weth,
        uint256 dust,
        uint256 virtualShares,
        uint256 virtualAssets,
        uint256 minLiveSupply,
        uint256 minMintFloor
    ) MarketCore(registry, burnVault, weth, dust, virtualShares, virtualAssets, minLiveSupply, minMintFloor) {}

    /// @notice IMarketApi's.
    function poke() external onlyClone nonReentrant returns (Progress memory progress) {
        return _run(POKE_TICKETS, address(0));
    }

    /// @notice IMarketApi's.
    function execute(uint256 maxTickets, address beneficiary)
        external
        onlyClone
        nonReentrant
        returns (Progress memory progress)
    {
        return _run(maxTickets < MAX_TICKETS ? maxTickets : MAX_TICKETS, beneficiary);
    }
}
