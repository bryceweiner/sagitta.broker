// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @dev forge-std's cheatcode address (Vm's own constant), for a free function, which has no `vm`.
Vm constant MARKET_IMPL_VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

/// @notice The Market implementation as script/DeployCore.sol builds it: the four facets with one set of constructor
///         arguments, then the router over them. Tests hold it, and every clone of it, as IMarketApi. The facets
///         deploy from their artifacts (deployCode), so their creation code never enters the caller's memory: the
///         heaviest fuzzers rebuild the whole core once per seed inside one test. A constructor check that fails
///         reverts here with the facet's own error (a test expecting one constructs a single facet).
function deployMarket(
    address registry,
    address burnVault,
    address weth,
    uint256 dust,
    uint256 virtualShares,
    uint256 virtualAssets,
    uint256 minLiveSupply,
    uint256 minMintFloor
) returns (IMarketApi) {
    bytes memory args = abi.encode(
        registry, burnVault, weth, dust, virtualShares, virtualAssets, minLiveSupply, minMintFloor
    );
    address exec = MARKET_IMPL_VM.deployCode("MarketExec.sol:MarketExec", args);
    address commit = MARKET_IMPL_VM.deployCode("MarketCommit.sol:MarketCommit", args);
    address settle = MARKET_IMPL_VM.deployCode("MarketSettle.sol:MarketSettle", args);
    address misc = MARKET_IMPL_VM.deployCode("MarketMisc.sol:MarketMisc", args);
    return IMarketApi(MARKET_IMPL_VM.deployCode("Market.sol:Market", abi.encode(exec, commit, settle, misc)));
}
