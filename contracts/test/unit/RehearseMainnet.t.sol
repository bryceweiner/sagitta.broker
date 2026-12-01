// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {IRelayedFeed} from "../../src/interfaces/IRelay.sol";
import {DeployCore} from "../../script/DeployCore.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {RehearseMainnet} from "../../script/RehearseMainnet.s.sol";
import {DeployPassHarness} from "./DeployPreflight.t.sol";
import {RelayKit} from "./RelayedFeed.t.sol";

/// RehearseMainnet with `anvil` standing in for the anvil_nodeInfo probe, reading and writing the deploy harness's
/// fixed test directory.
contract RehearseHarness is RehearseMainnet {
    bool public anvil;
    string internal _testDir;

    constructor(string memory dir) {
        _testDir = dir;
    }

    function setAnvil(bool on) external {
        anvil = on;
    }

    function _isAnvil() internal view override returns (bool) {
        return anvil;
    }

    function _dir() internal view override returns (string memory) {
        return _testDir;
    }
}

/// The mainnet rehearsal's markets half: both entry points refuse any node but anvil (markets() broadcasts real
/// listings), and on a deployed and sealed core, markets() lists one market per core.json `feeds` row, two of them
/// under one stem, and trade() fills, redeems and claims on the first two (E3 review: the anvil guard Deploy.s.sol's
/// DRY_RUN has, and core.json's feeds as rows).
contract RehearseMainnetTest is RelayKit {
    string internal constant DIR = "deployments/unit-test/rehearsal";
    string internal constant NOT_ANVIL = "RehearseMainnet runs only on an anvil fork: anvil_nodeInfo did not answer";

    DeployPassHarness internal h;
    RehearseHarness internal r;
    DeployCore.Params internal p;
    LaunchConfig.FeedSpec[] internal fs;
    address internal poster = makeAddr("poster");

    function setUp() public {
        vm.warp(1_800_000_000);
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (vm.exists(DIR)) vm.removeDir(DIR, true);
        h = new DeployPassHarness();
        h.setDir(DIR);
        r = new RehearseHarness(DIR);
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        p = h.params(makeAddr("safe"), makeAddr("guardian"), makeAddr("sentinel"), signers);
        fs.push(LaunchConfig.FeedSpec("BTC", keccak256("BTC feed"), IMarket.FeedClass.Crypto, 8, "BTC / USD"));
        fs.push(LaunchConfig.FeedSpec("NVDA", keccak256("NVDAx mint"), IMarket.FeedClass.Equity24x5, 18, "NVDAx / USD"));
        fs.push(
            LaunchConfig.FeedSpec("NVDA", keccak256("NVDAon mint"), IMarket.FeedClass.Equity24x5, 18, "NVDAon / USD")
        );
    }

    function _post(address feed, int256 answer) internal {
        uint32 obs = uint32(block.timestamp);
        IRelayedFeed f = IRelayedFeed(feed);
        bytes memory sigs = _sigs(_one(KEY_A), f.postDigest(answer, obs, 1, 0, poster));
        vm.prank(poster);
        f.post(answer, obs, 1, 0, sigs);
    }

    function test_bothEntryPointsRefuseANodeOtherThanAnvil() public {
        vm.expectRevert(bytes(NOT_ANVIL));
        r.markets();
        vm.expectRevert(bytes(NOT_ANVIL));
        r.trade();
    }

    function test_marketsListsEveryFeedRowAndTradeRunsOnTheFirstTwo() public {
        // the deploy's two passes and its core.json, as Deploy.s.sol writes them
        (, address[] memory feeds,) = h.pass(p, fs);
        _post(feeds[0], 60_000e8);
        _post(feeds[1], 180e18);
        _post(feeds[2], 181e18);
        (DeployCore.Core memory c,, bool sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow);
        h.writeOutputs(c, p, fs, feeds);
        // the rehearsal, on a fork of Elysium mainnet (anvil stands in)
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        r.setAnvil(true);
        vm.deal(DEFAULT_SENDER, 1 ether);
        r.markets();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat(DIR, "/markets.json"));
        for (uint256 i; i < feeds.length; ++i) {
            string memory row = string.concat("$[", vm.toString(i), "]");
            assertEq(vm.parseJsonAddress(json, string.concat(row, ".feed")), feeds[i], "one market per feed row");
            IMarketApi m = IMarketApi(vm.parseJsonAddress(json, string.concat(row, ".market")));
            assertEq(m.config().source, feeds[i]);
            assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        }
        assertFalse(vm.keyExistsJson(json, "$[3]"));
        r.trade();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.removeDir(DIR, true);
    }
}
