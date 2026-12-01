// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {SagittaTimelock} from "../../src/gov/SagittaTimelock.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRelayedFeed} from "../../src/interfaces/IRelay.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {DeployCore} from "../../script/DeployCore.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {StagingConfig} from "../../script/staging/StagingConfig.sol";
import {StagingDeploy} from "../../script/staging/StagingDeploy.s.sol";
import {RelayKit} from "../unit/RelayedFeed.t.sol";

/// StagingDeploy's passes, with CREATE2 from this harness in CreateX's place and no broadcast (DeployPassHarness's
/// pattern): the harness is the deployer, and its core.json lives under deployments/unit-test/ (gitignored).
contract StagingPassHarness is StagingDeploy {
    string internal _testDir = "deployments/unit-test/staging";

    function outDir() external view returns (string memory) {
        return _testDir;
    }

    function _dir() internal view override returns (string memory) {
        return _testDir;
    }

    function _nodeBlock() internal pure override returns (uint256) {
        return 4_242;
    }

    function _deploy(string memory name, bytes memory initCode) internal override returns (address a) {
        bytes32 salt = keccak256(bytes(name));
        a = vm.computeCreate2Address(salt, keccak256(initCode), address(this));
        if (a.code.length > 0) return a;
        if (keccak256(bytes(name)) == keccak256("SagittaTimelock")) _freshTimelock = true;
        assembly ("memory-safe") {
            a := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        require(a != address(0), string.concat("StagingPassHarness: deploy ", name));
    }

    function _startBroadcast() internal override {}

    function _stopBroadcast() internal override {}

    function stagingParams(
        address proposer,
        address guardian,
        address sentinel,
        address[] memory signers,
        uint256 delay
    ) external view returns (Params memory) {
        return _stagingParams(proposer, guardian, sentinel, signers, 1, delay);
    }

    /// One pass and run()'s checks after it, then run()'s core.json.
    function pass(Params memory p, LaunchConfig.FeedSpec[] memory fs)
        external
        returns (Core memory c, address[] memory feeds, bool sealedNow)
    {
        _deployer = address(this);
        (c, feeds, sealedNow) = _pass(p, fs);
        _checkCore(c, p, address(this));
        if (sealedNow) _checkBootstrap(c, p, fs, feeds, address(this));
        _writeOutputs(c, p, fs, feeds);
    }
}

/// Mainnet's script on the testnet: refused before it reads a key.
contract MainnetParamsHarness is Deploy {
    function params() external view returns (Params memory) {
        return _params();
    }
}

/// Staging on Elysium's testnet (docs/decisions.md, "Staging"): mainnet's two passes with the testnet's WHYPE, no
/// V4StateRoots and no burn, a short delay, and a staging proposer in the Safe's place; refused on any other chain, as
/// the mainnet script refuses the testnet.
contract StagingDeployTest is RelayKit {
    StagingPassHarness internal h;
    DeployCore.Params internal p;
    LaunchConfig.FeedSpec[] internal fs;
    address internal proposer = makeAddr("staging proposer");
    address internal poster = makeAddr("poster");

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.chainId(StagingConfig.TESTNET_CHAIN_ID);
        h = new StagingPassHarness();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (vm.exists(h.outDir())) vm.removeDir(h.outDir(), true);
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        p = h.stagingParams(proposer, makeAddr("guardian"), makeAddr("sentinel"), signers, StagingConfig.DEFAULT_DELAY);
        fs.push(LaunchConfig.FeedSpec("BTC", keccak256("BTC feed"), IMarket.FeedClass.Crypto, 8, "BTC / USD"));
        fs.push(LaunchConfig.FeedSpec("TSLA", keccak256("TSLAx mint"), IMarket.FeedClass.Equity24x5, 18, "TSLAx / USD"));
    }

    function _post(address feed, int256 answer) internal {
        uint32 obs = uint32(block.timestamp);
        IRelayedFeed f = IRelayedFeed(feed);
        bytes memory sigs = _sigs(_one(KEY_A), f.postDigest(answer, obs, 1, 0, poster));
        vm.prank(poster);
        f.post(answer, obs, 1, 0, sigs);
    }

    function test_theTestnetsParameters() public view {
        assertEq(p.weth, StagingConfig.WETH, "the testnet's WHYPE");
        assertTrue(p.weth != LaunchConfig.WETH, "never mainnet's");
        assertEq(p.poolManager, address(0), "no Montra, so no V4StateRoots");
        assertEq(p.houseToken, address(0), "no burn");
        assertEq(p.minDelay, 300, "a five-minute delay by default");
        assertEq(p.safe, proposer, "the staging proposer holds the Safe's roles");
        // everything else is mainnet's
        assertEq(p.minMint, LaunchConfig.MIN_MINT);
        assertEq(p.maxSpend, LaunchConfig.MAX_SPEND);
        assertEq(p.gridFee, LaunchConfig.GRID_FEE);
    }

    function test_onlyOnTheTestnet() public {
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        vm.expectRevert(
            bytes("StagingDeploy: Elysium testnet (chain 99801) only; mainnet's deploy is script/Deploy.s.sol")
        );
        h.stagingParams(proposer, makeAddr("guardian"), makeAddr("sentinel"), signers, 300);
        vm.chainId(31_337);
        vm.expectRevert(
            bytes("StagingDeploy: Elysium testnet (chain 99801) only; mainnet's deploy is script/Deploy.s.sol")
        );
        h.stagingParams(proposer, makeAddr("guardian"), makeAddr("sentinel"), signers, 300);
    }

    function test_theKeysAreCheckedAsOnMainnet() public {
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        vm.expectRevert(bytes("ELYSIUM_STAGING_PROPOSER: the staging timelock's proposer"));
        h.stagingParams(address(0), makeAddr("guardian"), makeAddr("sentinel"), signers, 300);
        vm.expectRevert(bytes("SAFE and GUARDIAN"));
        h.stagingParams(proposer, proposer, makeAddr("sentinel"), signers, 300);
        vm.expectRevert(bytes("ELYSIUM_STAGING_TIMELOCK_DELAY: more than 0 s"));
        h.stagingParams(proposer, makeAddr("guardian"), makeAddr("sentinel"), signers, 0);
        vm.expectRevert(bytes("ELYSIUM_SENTINEL: the keeper box's sentinel key"));
        h.stagingParams(proposer, makeAddr("guardian"), address(0), signers, 300);
    }

    function test_theMainnetScriptRefusesTheTestnet() public {
        MainnetParamsHarness m = new MainnetParamsHarness();
        vm.expectRevert(
            bytes(
                "Elysium testnet: script/staging/StagingDeploy.s.sol deploys staging (its WHYPE, no Montra, a short delay)"
            )
        );
        m.params();
    }

    /// Pass 1 deploys and stops until both launch feeds hold a round; pass 2 bootstraps and seals the Registry and
    /// seals the vault with no setup; the timelock answers to the staging proposer after 300 s; core.json is what the
    /// record writer takes for 99801 (the testnet's WHYPE, no V4StateRoots, no burn block).
    function test_twoPassesOnTheTestnet() public {
        (DeployCore.Core memory c, address[] memory feeds, bool sealedNow) = h.pass(p, fs);
        assertFalse(sealedNow, "pass 1 stops before the bootstrap");
        assertEq(address(c.roots), address(0), "no V4StateRoots on the testnet");
        assertEq(address(c.v4Factory), address(0), "no V4MarketFactory on the testnet (no Montra)");
        assertEq(c.registry.weth(), StagingConfig.WETH);
        _post(feeds[0], 60_000e8);
        _post(feeds[1], 400e18);
        (c, feeds, sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow && c.registry.isSealed(), "pass 2 seals the Registry");
        assertTrue(c.burnVault.isSealed(), "the vault is sealed");
        assertEq(c.burnVault.token(), address(0), "with no setup: staging burns nothing");
        SagittaTimelock t = c.timelock;
        assertEq(t.getMinDelay(), 300);
        assertTrue(t.hasRole(t.PROPOSER_ROLE(), proposer) && t.hasRole(t.CANCELLER_ROLE(), proposer), "the proposer");
        assertTrue(t.hasRole(t.EXECUTOR_ROLE(), address(0)), "the open executor");
        assertEq(c.registry.guardian(), address(c.signerSet));
        // core.json, for packages/config/scripts/elysium-record.ts
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat(h.outDir(), "/core.json"));
        assertEq(vm.parseJsonUint(json, ".chainId"), StagingConfig.TESTNET_CHAIN_ID);
        assertEq(vm.parseJsonAddress(json, ".weth"), StagingConfig.WETH);
        assertEq(vm.parseJsonUint(json, ".timelockDelay"), 300);
        assertEq(vm.parseJsonAddress(json, ".safe"), proposer);
        assertFalse(vm.keyExistsJson(json, ".stateRoots"), "no V4StateRoots in core.json");
        assertFalse(vm.keyExistsJson(json, ".v4Factory"), "no V4MarketFactory in core.json");
        assertEq(vm.parseJsonAddress(json, ".hypeUsd"), c.hypeUsd);
        assertEq(vm.parseJsonUint(json, ".startBlock"), 4_242);
    }
}
