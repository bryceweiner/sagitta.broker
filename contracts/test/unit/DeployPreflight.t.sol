// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IBurnVault, IV4BurnPrice} from "../../src/interfaces/IBurnVault.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed, ISignerSet} from "../../src/interfaces/IRelay.sol";
import {IPoolManagerMin, PoolKey} from "../../src/interfaces/IV4.sol";
import {RelayedFeed} from "../../src/relay/RelayedFeed.sol";
import {SignerSet} from "../../src/relay/SignerSet.sol";
import {V4Burner} from "../../src/v4/V4Burner.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {DeployCore} from "../../script/DeployCore.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {MockBurnVault, MockRegistry, WethMock} from "../mocks/MockRegistry.sol";
import {Market} from "../../src/core/Market.sol";
import {deployMarket} from "../utils/MarketImpl.sol";
import {MockBurnToken} from "../mocks/BurnVaultMocks.sol";
import {MontraHookMock} from "../mocks/MontraMocks.sol";
import {CodeStub, RelayKit} from "./RelayedFeed.t.sol";

// ───────────────────────────── the run guards (fix rounds 1 and 2, restored in fix round 4) ─────────────────────────────

/// Exposes Deploy.s.sol's run guards; `anvil` stands in for the anvil_nodeInfo probe.
contract DeployGuardsHarness is Deploy {
    bool public anvil;
    bool public dry;

    function setAnvil(bool on) external {
        anvil = on;
    }

    function _isAnvil() internal view override returns (bool) {
        return anvil;
    }

    function setDry(bool on) external {
        dry = on;
    }

    function guards(address safe) external {
        Params memory p;
        p.safe = safe;
        _checkRunGuards(p, dry);
    }

    function checkSafe(address safe) external view {
        _checkSafe(safe);
    }
}

/// Deploy.s.sol with no ELYSIUM_HOUSE_TOKEN (its other parameters unread: the check comes first).
contract DeployNoHouseHarness is Deploy {
    function _params() internal pure override returns (Params memory p) {}
}

/// The M1 review: on Elysium mainnet recordBootstrap() and verify() need ELYSIUM_HOUSE_TOKEN as run()'s pass 2 does
/// (DeployPassesTest), since both rebuild the launch setup, its house pin and the vault's token among it; each refuses
/// before reading the deployment.
contract DeployHouseTokenTest is Test {
    function test_everyEntryPointNeedsTheHouseTokenOnMainnet() public {
        DeployNoHouseHarness h = new DeployNoHouseHarness();
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        bytes memory why = bytes(
            "ELYSIUM_HOUSE_TOKEN: $SAGITTA's address on Montra (it launches after the first rounds, before pass 2)"
        );
        vm.expectRevert(why);
        h.recordBootstrap();
        vm.expectRevert(why);
        h.verify();
        // off mainnet the check passes, and the entry point goes on to read the deployment
        vm.chainId(31_337);
        bytes memory missing = abi.encodeWithSignature("Error(string)", string(why));
        try h.verify() {}
        catch (bytes memory err) {
            assertTrue(keccak256(err) != keccak256(missing), "off mainnet the house token is not required");
        }
    }
}

/// A Safe proxy's observable surface: the singleton in slot 0, getThreshold(), getOwners() and Safe 1.4.1's
/// getModulesPaginated (an empty page unless a module is enabled).
contract SafeProxyMock {
    address internal singleton;
    uint256 internal threshold;
    address[] internal owners;
    address public module;

    constructor(address singleton_, uint256 threshold_, uint256 ownerCount) {
        singleton = singleton_;
        threshold = threshold_;
        for (uint256 i; i < ownerCount; ++i) {
            owners.push(msg.sender);
        }
    }

    function enableModule(address m) external {
        module = m;
    }

    function getThreshold() external view returns (uint256) {
        return threshold;
    }

    function getOwners() external view returns (address[] memory) {
        return owners;
    }

    function getModulesPaginated(address, uint256) external view returns (address[] memory a, address next) {
        next = address(1);
        if (module == address(0)) return (a, next);
        a = new address[](1);
        a[0] = module;
    }
}

/// A Safe from before 1.3 (or any contract with the right slot 0 and views) with no module view at all.
contract SafeNoModuleView {
    address internal singleton;

    constructor(address s) {
        singleton = s;
    }

    function getThreshold() external pure returns (uint256) {
        return 1;
    }

    function getOwners() external view returns (address[] memory o) {
        o = new address[](1);
        o[0] = msg.sender;
    }
}

/// The deploy's run guards on Elysium mainnet (fix round 1 item 8, fix round 2 item 3; restored in fix round 4 after
/// fix round 3 dropped them, re-review quality Low):
/// - DRY_RUN asserts an anvil node and never relaxes the Safe check;
/// - SAFE must be a Safe, not just a contract: a proxy of the SafeL2 1.4.1 singleton with threshold >= 1, at least that
///   many owners and (fix round 4, re-review governance Low) no enabled module.
/// The testnet (99801), which has no Safe 1.4.1, takes an EOA.
contract DeployGuardsTest is Test {
    string internal constant NOT_A_CONTRACT = "SAFE must be the Safe (a contract) on Elysium mainnet";
    DeployGuardsHarness internal h;
    address internal safe;

    function setUp() public {
        h = new DeployGuardsHarness();
        vm.etch(LaunchConfig.SAFE_SINGLETON, hex"00");
        safe = address(new SafeProxyMock(LaunchConfig.SAFE_SINGLETON, 1, 1));
    }

    function test_dryRunNeedsAnvilAndNeverRelaxesTheSafeCheck() public {
        address eoa = makeAddr("eoa-safe");
        // DRY_RUN off an anvil node: refused
        h.setDry(true);
        vm.expectRevert(bytes("DRY_RUN needs an anvil fork: anvil_nodeInfo did not answer"));
        h.guards(safe);
        // DRY_RUN on anvil, Elysium mainnet: the Safe check still runs
        h.setAnvil(true);
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        vm.expectRevert(bytes(NOT_A_CONTRACT));
        h.guards(eoa);
        h.guards(safe);
        // mainnet without DRY_RUN: the Safe must be a contract
        h.setDry(false);
        vm.expectRevert(bytes(NOT_A_CONTRACT));
        h.guards(eoa);
        h.guards(safe);
        // the testnet takes an EOA
        vm.chainId(99_801);
        h.guards(eoa);
    }

    function test_safeMustBeASafeOnMainnet() public {
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        string memory notProxy =
            "SAFE: not a proxy of the SafeL2 1.4.1 singleton (elysium.ts ELYSIUM_INFRA.safe.singletonL2v141)";
        // any contract (here: the harness, slot 0 empty) is not a Safe
        vm.expectRevert(bytes(notProxy));
        h.guards(address(h));
        // a proxy of another singleton
        address other = address(new SafeProxyMock(address(0xBEEF), 1, 1));
        vm.etch(address(0xBEEF), hex"00");
        vm.expectRevert(bytes(notProxy));
        h.guards(other);
        // the right singleton but no threshold, or fewer owners than the threshold
        address zero = address(new SafeProxyMock(LaunchConfig.SAFE_SINGLETON, 0, 1));
        vm.expectRevert(bytes("SAFE: threshold must be >= 1 and <= its owner count"));
        h.guards(zero);
        address short = address(new SafeProxyMock(LaunchConfig.SAFE_SINGLETON, 2, 1));
        vm.expectRevert(bytes("SAFE: threshold must be >= 1 and <= its owner count"));
        h.guards(short);
        // a token-like contract with the right slot 0 that answers neither view
        address mute = makeAddr("mute");
        vm.etch(mute, hex"00");
        vm.store(mute, bytes32(0), bytes32(uint256(uint160(LaunchConfig.SAFE_SINGLETON))));
        vm.expectRevert(bytes("SAFE: getThreshold() failed"));
        h.guards(mute);
        // the owner's 1-of-1 and a 2-of-3
        h.guards(safe);
        h.guards(address(new SafeProxyMock(LaunchConfig.SAFE_SINGLETON, 2, 3)));
    }

    /// The re-review's PoC (lg4 LG4SafeModules), inverted: a Safe with an enabled module is refused, since the module
    /// acts as the Safe (proposer and sole canceller) with no owner signature. A contract with no module view
    /// is refused too.
    function test_safeWithAModuleIsRefused() public {
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        SafeProxyMock withModule = new SafeProxyMock(LaunchConfig.SAFE_SINGLETON, 1, 1);
        withModule.enableModule(address(0xBAD));
        vm.expectRevert(bytes("SAFE: a module is enabled (it could act as the Safe without the owners)"));
        h.checkSafe(address(withModule));
        vm.expectRevert(bytes("SAFE: a module is enabled (it could act as the Safe without the owners)"));
        h.guards(address(withModule));
        address noView = address(new SafeNoModuleView(LaunchConfig.SAFE_SINGLETON));
        vm.expectRevert(bytes("SAFE: getModulesPaginated() failed"));
        h.checkSafe(noView);
        // the module gone: accepted
        withModule.enableModule(address(0));
        h.checkSafe(address(withModule));
    }
}

// ───────────────────────────── the per-feed check, on real relayed feeds ─────────────────────────────

/// DeployCore._checkFeed, offline: every require fails on its own (the re-review's quality Low: a require whose
/// deletion no test notices is no check). One healthy RelayedFeed passes; then each case breaks one property, most by
/// a mocked view of the real feed, and expects that require's reason.
contract DeployCheckFeedTest is RelayKit, DeployCore {
    SignerSet internal set;
    RelayedFeed internal feed;
    LaunchConfig.FeedSpec internal f;
    address internal poster = makeAddr("poster");

    function _deploy(string memory, bytes memory) internal pure override returns (address) {
        return address(0);
    }

    function setUp() public {
        vm.warp(1_800_000_000);
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        set = new SignerSet(address(new CodeStub()), address(this), address(0), address(0), signers, 1);
        f = LaunchConfig.FeedSpec("NVDAX", keccak256("NVDAx mint"), IMarket.FeedClass.Equity24x5, 18, "NVDAx / USD");
        feed = RelayedFeed(set.deployFeed(f.source, f.decimals, f.description));
        _postTo(feed, 180e18);
    }

    function _postTo(RelayedFeed to, int256 answer) internal {
        uint32 obs = uint32(block.timestamp);
        bytes memory sigs = _sigs(_one(KEY_A), to.postDigest(answer, obs, 1, 0, poster));
        vm.prank(poster);
        to.post(answer, obs, 1, 0, sigs);
    }

    /// The check fails with the feed's name (its stem and description: stems repeat across issuers) and `why`.
    function _fails(string memory why) internal {
        vm.expectRevert(bytes(string.concat(_feedName(f), ": ", why)));
        this.checkLaunchFeed(set, f, address(feed));
    }

    function test_aHealthyFeedPasses() public view {
        this.checkLaunchFeed(set, f, address(feed));
    }

    /// The address must be the SignerSet's for the spec: another description, decimals or source names another
    /// address, and another set's feed for the same spec is not this set's.
    function test_notTheSignerSetsFeed() public {
        string memory why = "not the SignerSet's feed for its source, decimals and description";
        f.description = "NVDAx / USDC";
        _fails(why);
        f.description = "NVDAx / USD";
        f.decimals = 8;
        _fails(why);
        f.decimals = 18;
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        SignerSet other = new SignerSet(address(new CodeStub()), address(this), address(0), address(0), signers, 1);
        RelayedFeed theirs = RelayedFeed(other.deployFeed(f.source, f.decimals, f.description));
        _postTo(theirs, 180e18);
        vm.expectRevert(bytes(string.concat("NVDAX (NVDAx / USD): ", why)));
        this.checkLaunchFeed(set, f, address(theirs));
    }

    function test_notDeployed() public {
        f.source = keccak256("another mint");
        address predicted = set.predictFeed(f.source, f.decimals, f.description);
        vm.expectRevert(bytes("NVDAX (NVDAx / USD): not deployed"));
        this.checkLaunchFeed(set, f, predicted);
    }

    function test_owner() public {
        vm.mockCall(address(feed), abi.encodeWithSignature("owner()"), abi.encode(makeAddr("other")));
        _fails("owner");
    }

    function test_source() public {
        vm.mockCall(address(feed), abi.encodeWithSignature("source()"), abi.encode(keccak256("other")));
        _fails("source");
    }

    function test_decimals() public {
        vm.mockCall(address(feed), abi.encodeWithSignature("decimals()"), abi.encode(uint8(8)));
        _fails("decimals");
    }

    function test_description() public {
        vm.mockCall(address(feed), abi.encodeWithSignature("description()"), abi.encode("NVDA / USD"));
        _fails("description");
    }

    function test_phase() public {
        vm.mockCall(address(feed), abi.encodeWithSignature("phaseId()"), abi.encode(uint16(2)));
        _fails("phase");
    }

    function test_aggregator() public {
        vm.mockCall(
            address(feed), abi.encodeWithSignature("phaseAggregators(uint16)", uint16(1)), abi.encode(address(1))
        );
        _fails("aggregator");
        vm.clearMockedCalls();
        vm.mockCall(address(feed), abi.encodeWithSignature("aggregator()"), abi.encode(address(1)));
        _fails("aggregator");
    }

    /// A feed with no round yet fails (setFeed needs a positive latest answer), as does a latest answer of 0.
    function test_noFirstRound() public {
        f.source = keccak256("a new mint");
        RelayedFeed fresh = RelayedFeed(set.deployFeed(f.source, f.decimals, f.description));
        vm.expectRevert(bytes("NVDAX (NVDAx / USD): no first round"));
        this.checkLaunchFeed(set, f, address(fresh));
        f.source = keccak256("NVDAx mint");
        vm.mockCall(
            address(feed),
            abi.encodeWithSignature("latestRoundData()"),
            abi.encode(uint80((1 << 64) | 1), int256(0), block.timestamp, block.timestamp, uint80(0))
        );
        _fails("no first round");
    }

    /// Every failure is reported by name and none stops the others; a feed with no round is named for pass 1. Two
    /// issuers' tokens on one ticker share a stem, so a feed is named by its stem and description.
    function test_failuresAndMissingRoundsAreEachNamed() public {
        LaunchConfig.FeedSpec[] memory fs = new LaunchConfig.FeedSpec[](4);
        fs[0] = f;
        fs[1] = LaunchConfig.FeedSpec("BTC", keccak256("BTC feed"), IMarket.FeedClass.Crypto, 8, "BTC / USD");
        fs[2] = LaunchConfig.FeedSpec("ETH", keccak256("ETH feed"), IMarket.FeedClass.Crypto, 8, "ETH / USD");
        fs[3] =
            LaunchConfig.FeedSpec("NVDA", keccak256("NVDAon mint"), IMarket.FeedClass.Equity24x5, 18, "NVDAon / USD");
        address[] memory feeds = new address[](4);
        for (uint256 i; i < 4; ++i) {
            feeds[i] = set.deployFeed(fs[i].source, fs[i].decimals, fs[i].description);
        }
        _postTo(RelayedFeed(feeds[2]), 2_000e8);
        (string memory names, uint256 n) = _feedsWithoutRound(fs, feeds);
        assertEq(n, 2);
        assertEq(names, "BTC (BTC / USD), NVDA (NVDAon / USD)");
        (string[] memory why, uint256 failed) = _feedFailures(set, fs, feeds);
        assertEq(failed, 2);
        assertEq(why[0], "");
        assertEq(why[1], "BTC (BTC / USD): no first round");
        assertEq(why[2], "");
        assertEq(why[3], "NVDA (NVDAon / USD): no first round");
    }

    /// The list as a table: stems by setFeed's rule, at most 18 decimals, no source twice and never HYPE/USD's. A stem
    /// may repeat (shared decision 3): xStocks', Ondo's and Backpack's tokens on one ticker all list under it.
    function test_feedSetRefusesABadTable() public {
        LaunchConfig.FeedSpec[] memory fs = new LaunchConfig.FeedSpec[](4);
        fs[0] = LaunchConfig.FeedSpec("TSLA", keccak256("TSLAx mint"), IMarket.FeedClass.Equity24x5, 18, "TSLAx / USD");
        fs[1] = LaunchConfig.FeedSpec("BTC", keccak256("BTC feed"), IMarket.FeedClass.Crypto, 8, "BTC / USD");
        fs[2] =
            LaunchConfig.FeedSpec("TSLA", keccak256("TSLAon mint"), IMarket.FeedClass.Equity24x5, 18, "TSLAon / USD");
        fs[3] = LaunchConfig.FeedSpec("TSLA", keccak256("TSLA mint"), IMarket.FeedClass.Equity24x5, 18, "TSLA / USD");
        this.checkFeedSet(fs);
        // a source twice: one feed per source, whatever the stem or description
        fs[2].source = fs[0].source;
        vm.expectRevert(bytes("TSLA (TSLAx / USD): source twice"));
        this.checkFeedSet(fs);
        fs[2].source = keccak256("TSLAon mint");
        fs[1].source = fs[3].source;
        vm.expectRevert(bytes("BTC (BTC / USD): source twice"));
        this.checkFeedSet(fs);
        fs[1].source = keccak256("BTC feed");
        // HYPE/USD's source: that feed is for display and is never registered
        fs[3].source = LaunchConfig.HYPE_USD_SOURCE;
        vm.expectRevert(bytes("TSLA (TSLA / USD): HYPE/USD's source (a display feed, never listed)"));
        this.checkFeedSet(fs);
        fs[3].source = keccak256("TSLA mint");
        fs[1].decimals = 19;
        vm.expectRevert(bytes("BTC (BTC / USD): more than 18 decimals"));
        this.checkFeedSet(fs);
        fs[1].decimals = 8;
        fs[1].symbol = "BTC-USD";
        vm.expectRevert(bytes("BTC-USD (BTC / USD): a stem is 1 to 12 ASCII letters and digits"));
        this.checkFeedSet(fs);
        fs[1].symbol = bytes12(0);
        vm.expectRevert(bytes(" (BTC / USD): a stem is 1 to 12 ASCII letters and digits"));
        this.checkFeedSet(fs);
    }

    /// One bootstrap transaction carries the whole launch list, so the list stops at MAX_LAUNCH_FEEDS rows, before
    /// anything deploys: the cap passes, one row more is refused.
    function test_feedSetRefusesAListLongerThanOneBootstrapCarries() public {
        uint256 cap = LaunchConfig.MAX_LAUNCH_FEEDS;
        LaunchConfig.FeedSpec[] memory fs = new LaunchConfig.FeedSpec[](cap + 1);
        for (uint256 i; i < fs.length; ++i) {
            fs[i] =
                LaunchConfig.FeedSpec("TSLA", keccak256(abi.encode("mint", i)), IMarket.FeedClass.Equity24x5, 18, "");
        }
        vm.expectRevert(
            bytes(
                string.concat(
                    "the launch list has ",
                    vm.toString(cap + 1),
                    " feeds, more than the ",
                    vm.toString(cap),
                    " one bootstrap transaction carries (LaunchConfig.MAX_LAUNCH_FEEDS): keep the most liquid stock",
                    " tokens and list the rest later"
                )
            )
        );
        this.checkFeedSet(fs);
        assembly ("memory-safe") {
            mstore(fs, cap)
        }
        this.checkFeedSet(fs);
    }

    function checkFeedSet(LaunchConfig.FeedSpec[] memory fs) external pure {
        _checkFeedSet(fs);
    }
}

// ───────────────────────────── the launch list and the two passes ─────────────────────────────

/// Deploy.s.sol's launch-list parser.
contract LaunchFeedsHarness is Deploy {
    function parse(string memory json) external view returns (LaunchConfig.FeedSpec[] memory) {
        return _parseLaunchFeeds(json);
    }
}

/// ELYSIUM_LAUNCH_FEEDS: an array of {symbol, source, feedClass, decimals, description}, each field checked as it is
/// read.
contract DeployLaunchFeedsTest is Test {
    LaunchFeedsHarness internal h;

    function setUp() public {
        h = new LaunchFeedsHarness();
    }

    function _row(string memory symbol, string memory cls, string memory decimals)
        internal
        pure
        returns (string memory)
    {
        return string.concat(
            "{\"symbol\":\"",
            symbol,
            "\",\"source\":\"0x1111111111111111111111111111111111111111111111111111111111111111\",\"feedClass\":\"",
            cls,
            "\",\"decimals\":",
            decimals,
            ",\"description\":\"",
            symbol,
            " / USD\"}"
        );
    }

    function test_parsesEachRowInOrder() public view {
        string memory json = string.concat("[", _row("BTC", "Crypto", "8"), ",", _row("NVDAx", "Equity24x5", "18"), "]");
        LaunchConfig.FeedSpec[] memory fs = h.parse(json);
        bytes12 btc = "BTC";
        bytes12 nvdax = "NVDAx";
        assertEq(fs.length, 2);
        assertEq(fs[0].symbol, btc);
        assertEq(fs[0].source, bytes32(0x1111111111111111111111111111111111111111111111111111111111111111));
        assertEq(uint8(fs[0].cls), uint8(IMarket.FeedClass.Crypto));
        assertEq(fs[0].decimals, 8);
        assertEq(fs[0].description, "BTC / USD");
        assertEq(fs[1].symbol, nvdax);
        assertEq(uint8(fs[1].cls), uint8(IMarket.FeedClass.Equity24x5));
        assertEq(fs[1].decimals, 18);
        assertEq(h.parse("[]").length, 0, "an empty list parses (the preflight refuses it)");
    }

    function test_refusesABadField() public {
        vm.expectRevert(bytes("launch feeds: $[0].feedClass is not Crypto or Equity24x5"));
        h.parse(string.concat("[", _row("BTC", "Weekly", "8"), "]"));
        vm.expectRevert(bytes("launch feeds: $[0].symbol is 1 to 12 bytes"));
        h.parse(string.concat("[", _row("ABCDEFGHIJKLM", "Crypto", "8"), "]"));
        vm.expectRevert(bytes("launch feeds: $[1].decimals above 18"));
        h.parse(string.concat("[", _row("BTC", "Crypto", "8"), ",", _row("ETH", "Crypto", "19"), "]"));
    }
}

/// Deploy.s.sol's passes, with CREATE2 from this harness in CreateX's place (reusing what exists, as CreateX's
/// prediction does) and no broadcast: the harness is the deployer. Its core.json lives in a fixed directory of the
/// test's own under deployments/unit-test/ (gitignored), which the test clears first, so no core.json a local anvil run
/// left in deployments/31337 is ever read (E3 review); and the node's block is a stand-in, since a unit test has no node.
contract DeployPassHarness is Deploy {
    string internal _testDir = "deployments/unit-test/passes";
    uint256 public nodeBlock = 12_345;

    function setDir(string memory d) external {
        _testDir = d;
    }

    function setNodeBlock(uint256 n) external {
        nodeBlock = n;
    }

    function outDir() external view returns (string memory) {
        return _testDir;
    }

    function _dir() internal view override returns (string memory) {
        return _testDir;
    }

    function _nodeBlock() internal view override returns (uint256) {
        return nodeBlock;
    }

    function _deploy(string memory name, bytes memory initCode) internal override returns (address a) {
        bytes32 salt = keccak256(bytes(name));
        a = vm.computeCreate2Address(salt, keccak256(initCode), address(this));
        if (a.code.length > 0) return a;
        if (keccak256(bytes(name)) == keccak256("SagittaTimelock")) _freshTimelock = true;
        assembly ("memory-safe") {
            a := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        require(a != address(0), string.concat("DeployPassHarness: deploy ", name));
    }

    function _startBroadcast() internal override {}

    function _stopBroadcast() internal override {}

    /// One pass and run()'s checks after it.
    function pass(Params memory p, LaunchConfig.FeedSpec[] memory fs)
        external
        returns (Core memory c, address[] memory feeds, bool sealedNow)
    {
        _deployer = address(this);
        (c, feeds, sealedNow) = _pass(p, fs);
        _checkCore(c, p, address(this));
        if (sealedNow) _checkBootstrap(c, p, fs, feeds, address(this));
    }

    /// run()'s preflight, with this harness as the deployer.
    function preflight(Params memory p, LaunchConfig.FeedSpec[] memory fs) external {
        _deployer = address(this);
        _preflight(p, fs);
    }

    /// run()'s preflight with `deployer` as run()'s msg.sender.
    function preflightAs(address deployer, Params memory p, LaunchConfig.FeedSpec[] memory fs) external {
        _deployer = deployer;
        _preflight(p, fs);
    }

    function params(address safe, address guardian, address sentinel, address[] memory signers)
        external
        pure
        returns (Params memory)
    {
        return _mainnetParams(safe, guardian, sentinel, signers, 1);
    }

    function checkSameCore(string memory json, Core memory c) external view {
        _checkSameCore(json, c);
    }

    /// run()'s core.json, for these parameters, launch list and core.
    function writeOutputs(Core memory c, Params memory p, LaunchConfig.FeedSpec[] memory fs, address[] memory feeds)
        external
    {
        _deployer = address(this);
        _writeOutputs(c, p, fs, feeds);
    }

    /// verify()'s and recordBootstrap()'s read of core.json.
    function readCore() external view returns (Core memory) {
        return _readCore();
    }

    function jsonString(string memory s) external pure returns (string memory) {
        return _jsonString(s);
    }

    function checkSealedLogs(address registry, address vault, bool house, Vm.Log[] memory logs) external pure {
        _checkSealedLogs(registry, vault, house, logs);
    }
}

/// The two passes (docs/decisions.md, "Deploy"): the first deploys the core, the HYPE/USD display feed and the launch
/// feeds, binds the Registry and stops while any feed has no round; the next, once the relay has posted every first
/// round, reuses all of it, checks every feed, bootstraps and seals; a later one finds the Registry sealed and sends
/// nothing. The launch list holds two issuers' tokens on one ticker (shared decision 3: both list under the stem NVDA).
contract DeployPassesTest is RelayKit {
    DeployPassHarness internal h;
    DeployCore.Params internal p;
    LaunchConfig.FeedSpec[] internal fs;
    address internal poster = makeAddr("poster");

    function setUp() public {
        vm.warp(1_800_000_000);
        h = new DeployPassHarness();
        _clear(h.outDir());
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        p = h.params(makeAddr("safe"), makeAddr("guardian"), makeAddr("sentinel"), signers);
        fs.push(LaunchConfig.FeedSpec("BTC", keccak256("BTC feed"), IMarket.FeedClass.Crypto, 8, "BTC / USD"));
        fs.push(LaunchConfig.FeedSpec("NVDA", keccak256("NVDAx mint"), IMarket.FeedClass.Equity24x5, 18, "NVDAx / USD"));
        fs.push(
            LaunchConfig.FeedSpec("NVDA", keccak256("NVDAon mint"), IMarket.FeedClass.Equity24x5, 18, "NVDAon / USD")
        );
    }

    /// Clears a test directory under deployments/unit-test/ (fs_permissions: ./deployments is read-write).
    function _clear(string memory dir) internal {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (vm.exists(dir)) vm.removeDir(dir, true);
    }

    function _post(address feed, int256 answer) internal {
        uint32 obs = uint32(block.timestamp);
        IRelayedFeed f = IRelayedFeed(feed);
        bytes memory sigs = _sigs(_one(KEY_A), f.postDigest(answer, obs, 1, 0, poster));
        vm.prank(poster);
        f.post(answer, obs, 1, 0, sigs);
    }

    /// A first round on every launch feed but the first (the relay's job between the two passes).
    function _postTheRest(address[] memory feeds) internal {
        for (uint256 i = 1; i < feeds.length; ++i) {
            // casting to 'int256' is safe because i < feeds.length, a handful
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(feeds[i], 180e18 + int256(i));
        }
    }

    function test_theFirstPassStopsUntilEveryFeedHasARoundAndTheNextSeals() public {
        (DeployCore.Core memory c, address[] memory feeds, bool sealedNow) = h.pass(p, fs);
        assertFalse(sealedNow, "pass 1 stops before the bootstrap");
        assertFalse(c.registry.isSealed());
        assertEq(c.signerSet.registry(), address(c.registry), "pass 1 binds the Registry");
        assertEq(c.roots.poolManager(), LaunchConfig.POOL_MANAGER, "V4StateRoots on Montra's PoolManager");
        assertEq(c.v4Factory.version(), 2, "V4MarketFactory, version 2");
        assertEq(c.v4Factory.roots(), address(c.roots), "on V4StateRoots");
        for (uint256 i; i < feeds.length; ++i) {
            assertGt(feeds[i].code.length, 0, "every launch feed is deployed");
            assertEq(feeds[i], c.signerSet.predictFeed(fs[i].source, fs[i].decimals, fs[i].description));
        }
        assertTrue(feeds[1] != feeds[2], "two feeds under one stem");
        // the HYPE/USD display feed: deployed in pass 1, with no round yet, and it never holds the bootstrap
        LaunchConfig.FeedSpec memory hype = LaunchConfig.hypeUsd();
        assertEq(c.hypeUsd, c.signerSet.predictFeed(hype.source, hype.decimals, hype.description), "HYPE/USD feed");
        assertGt(c.hypeUsd.code.length, 0, "pass 1 deploys the HYPE/USD feed");
        // one first round of three: still no bootstrap
        _post(feeds[0], 60_000e8);
        (,, sealedNow) = h.pass(p, fs);
        assertFalse(sealedNow, "a feed with no round holds the bootstrap");
        // every first round posted (none on HYPE/USD): the same command bootstraps and seals, reusing everything
        _postTheRest(feeds);
        DeployCore.Core memory again;
        address[] memory feeds2;
        (again, feeds2, sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow && again.registry.isSealed(), "pass 2 seals");
        assertEq(address(again.registry), address(c.registry), "the core is reused");
        assertEq(address(again.signerSet), address(c.signerSet));
        assertEq(again.hypeUsd, c.hypeUsd, "the HYPE/USD feed is reused");
        assertEq(keccak256(abi.encode(feeds2)), keccak256(abi.encode(feeds)), "the feeds are reused");
        assertEq(again.registry.guardian(), address(c.signerSet));
        assertEq(address(again.v4Factory), address(c.v4Factory), "the V4MarketFactory is reused");
        assertEq(again.registry.versionOfFactory(address(c.v4Factory)), 2, "the bootstrap adds it as version 2");
        // both NVDA feeds listed under the one stem, and HYPE/USD in no entry
        bytes12 nvda = "NVDA";
        assertEq(again.registry.feed(ListingLib.feedId(feeds[1])).symbol, nvda);
        assertEq(again.registry.feed(ListingLib.feedId(feeds[2])).symbol, nvda);
        assertEq(again.registry.feed(ListingLib.feedId(c.hypeUsd)).proxy, address(0), "HYPE/USD is never registered");
        // a later run finds it sealed and bootstraps nothing more
        (,, sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow);
    }

    /// core.json carries everything the Elysium record's writer needs (shared decision 2, docs/decisions.md "Deploy
    /// record"): the chain, the status, the start block (kept from the first pass), the timelock delay, WHYPE, every
    /// core address with the four facets and the HYPE/USD feed, the governance keys, and the launch feeds as rows, two
    /// of them under one stem; verify()'s read gives the core back.
    function test_coreJsonCarriesTheRecordsFields() public {
        h.setDir("deployments/unit-test/outputs");
        _clear("deployments/unit-test/outputs");
        (DeployCore.Core memory c, address[] memory feeds,) = h.pass(p, fs);
        h.setNodeBlock(777);
        h.writeOutputs(c, p, fs, feeds);
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile("deployments/unit-test/outputs/core.json");
        assertEq(vm.parseJsonUint(json, ".chainId"), block.chainid);
        assertEq(vm.parseJsonString(json, ".status"), "pending", "pending until the bootstrap is recorded");
        assertEq(vm.parseJsonUint(json, ".startBlock"), 777, "the node's block at the first pass");
        assertEq(vm.parseJsonUint(json, ".timelockDelay"), LaunchConfig.MIN_DELAY);
        assertEq(vm.parseJsonAddress(json, ".weth"), LaunchConfig.WETH);
        assertEq(vm.parseJsonAddress(json, ".signerSet"), address(c.signerSet));
        assertEq(vm.parseJsonAddress(json, ".hypeUsd"), c.hypeUsd);
        address[] memory facets = vm.parseJsonAddressArray(json, ".marketFacets");
        assertEq(facets.length, 4);
        for (uint256 i; i < 4; ++i) {
            assertEq(facets[i], c.marketFacets[i], "the facets in the router's order");
        }
        assertEq(vm.parseJsonAddress(json, ".stateRoots"), address(c.roots));
        assertEq(vm.parseJsonAddress(json, ".v4Factory"), address(c.v4Factory));
        assertEq(vm.parseJsonAddress(json, ".governance.safe"), p.safe);
        assertEq(vm.parseJsonAddress(json, ".governance.guardian"), p.guardian);
        assertEq(vm.parseJsonAddress(json, ".governance.sentinel"), p.sentinel);
        assertEq(vm.parseJsonAddressArray(json, ".governance.signers"), p.signers);
        assertEq(vm.parseJsonUint(json, ".governance.threshold"), p.signerThreshold);
        assertTrue(vm.keyExistsJson(json, ".burn"), "the burn block's key");
        assertFalse(vm.keyExistsJson(json, ".burn.token"), "null with no house token");
        for (uint256 i; i < fs.length; ++i) {
            string memory row = string.concat(".feeds[", vm.toString(i), "]");
            assertEq(vm.parseJsonString(json, string.concat(row, ".symbol")), i == 0 ? "BTC" : "NVDA");
            assertEq(vm.parseJsonBytes32(json, string.concat(row, ".source")), fs[i].source);
            assertEq(vm.parseJsonAddress(json, string.concat(row, ".feed")), feeds[i]);
            assertEq(vm.parseJsonUint(json, string.concat(row, ".decimals")), fs[i].decimals);
            assertEq(vm.parseJsonString(json, string.concat(row, ".description")), fs[i].description);
            assertEq(vm.parseJsonString(json, string.concat(row, ".feedClass")), i == 0 ? "Crypto" : "Equity24x5");
        }
        assertFalse(vm.keyExistsJson(json, ".feeds[3]"), "one row per launch feed");
        // a later pass keeps the first pass's start block, whatever the node's block is then
        h.setNodeBlock(999);
        h.writeOutputs(c, p, fs, feeds);
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile("deployments/unit-test/outputs/core.json");
        assertEq(vm.parseJsonUint(json, ".startBlock"), 777, "the start block is the first pass's");
        DeployCore.Core memory back = h.readCore();
        assertEq(address(back.registry), address(c.registry));
        assertEq(address(back.signerSet), address(c.signerSet));
        assertEq(back.hypeUsd, c.hypeUsd);
        assertEq(keccak256(abi.encode(back.marketFacets)), keccak256(abi.encode(c.marketFacets)));
        assertEq(address(back.v4Factory), address(c.v4Factory), "verify() reads the V4MarketFactory back");
        _clear("deployments/unit-test/outputs");
    }

    /// A description is written back as a JSON string: quotes, backslashes and control characters escaped.
    function test_aDescriptionIsWrittenAsAJsonString() public view {
        assertEq(h.jsonString("TSLAx / USD"), "\"TSLAx / USD\"");
        assertEq(h.jsonString("a \"b\" \\ c"), "\"a \\\"b\\\" \\\\ c\"");
        assertEq(h.jsonString(string(abi.encodePacked("x", bytes1(0x0a), "y"))), "\"x\\u000ay\"");
        assertEq(h.jsonString(""), "\"\"");
    }

    /// A pass whose parameters differ from the first pass's would deploy a second core: the core.json the first pass
    /// wrote names another Registry or SignerSet, and the pass stops.
    function test_aPassWithOtherParametersThanTheFirstStops() public {
        (DeployCore.Core memory c,,) = h.pass(p, fs);
        string memory json = string.concat(
            "{\"registry\": \"",
            vm.toString(address(c.registry)),
            "\", \"signerSet\": \"",
            vm.toString(address(c.signerSet)),
            "\"}"
        );
        h.checkSameCore(json, c);
        h.checkSameCore("{}", c);
        DeployCore.Core memory other = c;
        other.signerSet = ISignerSet(address(1));
        vm.expectRevert(bytes("core.json names another core: run every pass with the first pass's keys and signers"));
        h.checkSameCore(json, other);
        other = c;
        other.registry = IRegistry(address(1));
        vm.expectRevert(bytes("core.json names another core: run every pass with the first pass's keys and signers"));
        h.checkSameCore(json, other);
    }

    /// A feed that fails its checks holds the bootstrap, and the pass says how many failed.
    function test_aFeedThatFailsItsChecksHoldsTheBootstrap() public {
        (DeployCore.Core memory c, address[] memory feeds,) = h.pass(p, fs);
        _post(feeds[0], 60_000e8);
        _postTheRest(feeds);
        vm.mockCall(feeds[1], abi.encodeWithSignature("owner()"), abi.encode(address(1)));
        vm.expectRevert(bytes("1 launch feeds fail their checks (each is logged above)"));
        h.pass(p, fs);
        assertFalse(c.registry.isSealed());
    }

    /// A deployer that is the Safe, the guardian, the sentinel or a price signer stops in the preflight, before the
    /// first pass sends anything. The bootstrap check refuses it too, but only in the second pass: by then the first
    /// would have sent a core that no later pass could bootstrap.
    function test_aDeployerWithALastingRoleStopsInThePreflight() public {
        vm.etch(LaunchConfig.CREATEX, hex"00");
        h.preflight(p, fs);
        string memory roles = "preflight: the deployer is the Safe, the guardian or the sentinel";
        DeployCore.Params memory q = p;
        q.safe = address(h);
        vm.expectRevert(bytes(roles));
        h.preflight(q, fs);
        q = p;
        q.guardian = address(h);
        vm.expectRevert(bytes(roles));
        h.preflight(q, fs);
        q = p;
        q.sentinel = address(h);
        vm.expectRevert(bytes(roles));
        h.preflight(q, fs);
        q = p;
        q.signers = new address[](2);
        (q.signers[0], q.signers[1]) = (vm.addr(KEY_A), address(h));
        vm.expectRevert(bytes("preflight: the deployer is a price signer"));
        h.preflight(q, fs);
    }

    /// An --account run without --sender runs as Foundry's default sender (forge takes run()'s msg.sender from --sender
    /// or a lone --private-key, never from a keystore): the preflight stops it before anything is simulated or written,
    /// so no core.json names a core whose salts and bootstrappers are that address.
    function test_foundrysDefaultSenderStopsInThePreflight() public {
        vm.etch(LaunchConfig.CREATEX, hex"00");
        vm.expectRevert(
            bytes(
                "preflight: the deployer is Foundry's default sender: pass --sender <the --account's address> (cast wallet address --account <it>)"
            )
        );
        h.preflightAs(DEFAULT_SENDER, p, fs);
        h.preflightAs(address(0xD3B10), p, fs);
    }

    /// $SAGITTA's stand-in launched on Montra (a mock of Montra's hook at its address, the pool's slot0 mocked on the
    /// PoolManager), with an early-buy surcharge until `until` (0: none).
    function _house(uint256 until) internal returns (address token, bytes32 id) {
        token = address(new MockBurnToken());
        vm.etch(LaunchConfig.MONTRA_HOOK, type(MontraHookMock).runtimeCode);
        PoolKey memory k = PoolKey({
            currency0: address(0),
            currency1: token,
            fee: LaunchConfig.MONTRA_FEE,
            tickSpacing: LaunchConfig.MONTRA_TICK_SPACING,
            hooks: LaunchConfig.MONTRA_HOOK
        });
        id = MontraHookMock(LaunchConfig.MONTRA_HOOK).setPool(k, 30_000, until);
        vm.etch(LaunchConfig.POOL_MANAGER, hex"00");
        vm.mockCall(
            LaunchConfig.POOL_MANAGER,
            abi.encodeCall(IPoolManagerMin.extsload, (keccak256(abi.encode(id, uint256(6))))),
            abi.encode(bytes32(uint256(1000) << 96))
        );
    }

    /// Burns start at launch (owner, 2026-11-28): with a house token, pass 2 waits while the pool's early-buy surcharge
    /// runs (V4Burner reads the buy fee only after it), then deploys the pool's oracle, V4BurnPrice and V4Burner and
    /// sends the vault's bootstrap before the Registry's, in one setup; a later pass finds both sealed. Without a house
    /// token (the other tests here) the vault is sealed with no setup.
    function test_withAHouseTokenPassTwoStartsTheBurnBeforeTheSeal() public {
        (address token, bytes32 id) = _house(block.timestamp + 900);
        p.houseToken = token;
        (DeployCore.Core memory c, address[] memory feeds, bool sealedNow) = h.pass(p, fs);
        assertFalse(sealedNow);
        assertFalse(c.burnVault.isSealed(), "pass 1 leaves the vault for the setup");
        _post(feeds[0], 60_000e8);
        _postTheRest(feeds);
        // the surcharge still runs: nothing more is sent
        (,, sealedNow) = h.pass(p, fs);
        assertFalse(sealedNow, "the setup waits for the early-buy window");
        assertFalse(c.burnVault.isSealed());
        assertEq(c.roots.oracleOf(id), address(0), "no burn module yet");
        vm.warp(block.timestamp + 900);
        // the relayed rounds are now 900 s old: fresh ones, then the setup
        _post(feeds[0], 60_000e8);
        _postTheRest(feeds);
        // the pass itself holds the setup's Sealed logs to the Registry's once and the vault's once (_checkSealedLogs)
        (c,, sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow && c.registry.isSealed() && c.burnVault.isSealed());
        IBurnVault v = c.burnVault;
        assertEq(v.token(), token);
        assertEq(v.maxSpend(), LaunchConfig.MAX_SPEND);
        assertEq(IV4BurnPrice(v.priceSource()).oracle(), c.roots.oracleOf(id));
        assertEq(V4Burner(v.burner()).skimBps(), 300);
        // a later pass finds everything sealed and sends nothing
        (,, sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow);
    }

    /// On Elysium mainnet pass 2's work (the burn modules, the bootstrap, the seal) needs ELYSIUM_HOUSE_TOKEN: once every
    /// launch feed holds its first round, a pass without it stops before anything is sent, and so does the check of a
    /// sealed Registry (the launch setup it holds names the token). Pass 1 runs without it (the preflight test above;
    /// the harness's core check on chain 99901 also reads Montra's registry, which is not mocked here, so the passes that
    /// get past the gate run on the unit chain).
    function test_onElysiumMainnetPassTwoNeedsTheHouseToken() public {
        bytes memory why = bytes(
            "ELYSIUM_HOUSE_TOKEN: $SAGITTA's address on Montra (it launches after the first rounds, before pass 2)"
        );
        (DeployCore.Core memory c, address[] memory feeds, bool sealedNow) = h.pass(p, fs);
        assertFalse(sealedNow);
        _post(feeds[0], 60_000e8);
        _postTheRest(feeds);
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        vm.expectRevert(why);
        h.pass(p, fs);
        assertFalse(c.registry.isSealed() || c.burnVault.isSealed(), "nothing of pass 2 was sent");
        // with the token, the same deployment goes on to the launch setup
        vm.chainId(31_337);
        (address token,) = _house(0);
        p.houseToken = token;
        (,, sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow && c.registry.isSealed() && c.burnVault.isSealed());
        // a later pass on mainnet checks the sealed Registry's launch setup, which names the token
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        DeployCore.Params memory none = p;
        none.houseToken = address(0);
        vm.expectRevert(why);
        h.pass(none, fs);
    }

    /// A rerun that finds the vault sealed checks its setup against this run's before the Registry's bootstrap goes:
    /// a vault sealed with no setup while this run names a house token stops the pass, and the Registry stays unsealed.
    function test_aRerunChecksASealedVaultBeforeTheRegistrysBootstrap() public {
        (address token,) = _house(0);
        p.houseToken = token;
        (DeployCore.Core memory c, address[] memory feeds,) = h.pass(p, fs);
        _post(feeds[0], 60_000e8);
        _postTheRest(feeds);
        vm.prank(address(h));
        c.burnVault.seal();
        vm.expectRevert(bytes("bootstrap: the BurnVault's token is not the house token"));
        h.pass(p, fs);
        assertFalse(c.registry.isSealed(), "nothing was bootstrapped");
    }

    /// core.json's burn block once the launch setup has run (shared decision 2): the house token, its Montra pool's id,
    /// the pool oracle, the price source, the burner, its skim as a number and maxSpend as a decimal wei string, as the
    /// record's writer (packages/config/scripts/elysium-record.ts) reads them; null before the vault's setup.
    function test_coreJsonCarriesTheBurnBlockAfterTheLaunchSetup() public {
        string memory dir = "deployments/unit-test/burn";
        h.setDir(dir);
        _clear(dir);
        (address token, bytes32 id) = _house(0);
        p.houseToken = token;
        (DeployCore.Core memory c, address[] memory feeds,) = h.pass(p, fs);
        h.writeOutputs(c, p, fs, feeds);
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat(dir, "/core.json"));
        assertTrue(vm.keyExistsJson(json, ".burn"), "the burn block's key");
        assertFalse(vm.keyExistsJson(json, ".burn.token"), "null before the vault's setup");
        _post(feeds[0], 60_000e8);
        _postTheRest(feeds);
        bool sealedNow;
        (c,, sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow && c.burnVault.isSealed());
        h.writeOutputs(c, p, fs, feeds);
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile(string.concat(dir, "/core.json"));
        assertEq(vm.parseJsonAddress(json, ".burn.token"), token);
        assertEq(vm.parseJsonBytes32(json, ".burn.poolId"), id, "the house token's Montra pool");
        assertEq(vm.parseJsonAddress(json, ".burn.oracle"), c.roots.oracleOf(id));
        assertEq(vm.parseJsonAddress(json, ".burn.priceSource"), c.burnVault.priceSource());
        assertEq(vm.parseJsonAddress(json, ".burn.burner"), c.burnVault.burner());
        assertEq(vm.parseJsonUint(json, ".burn.skimBps"), 300, "the hook's 3% buy fee as the burner read it");
        assertEq(vm.parseJsonString(json, ".burn.maxSpend"), vm.toString(LaunchConfig.MAX_SPEND));
        _clear(dir);
    }

    function _sealed(address emitter, bool withSetup) internal pure returns (Vm.Log memory l) {
        l.topics = new bytes32[](1);
        l.topics[0] = keccak256("Sealed(bool)");
        l.data = abi.encode(withSetup);
        l.emitter = emitter;
    }

    /// The setup's Sealed logs: the Registry's exactly once, with its setup; the vault's at most once (none on a rerun
    /// that finds it sealed), with its setup exactly when there is a house token; nobody else's.
    function test_theSetupsSealedLogs() public {
        address r = makeAddr("registry");
        address v = makeAddr("vault");
        Vm.Log[] memory two = new Vm.Log[](2);
        (two[0], two[1]) = (_sealed(v, true), _sealed(r, true));
        h.checkSealedLogs(r, v, true, two);
        vm.expectRevert(bytes("the BurnVault's seal does not match the house token"));
        h.checkSealedLogs(r, v, false, two);
        two[0] = _sealed(v, false);
        h.checkSealedLogs(r, v, false, two);
        Vm.Log[] memory one = new Vm.Log[](1);
        one[0] = _sealed(r, true);
        h.checkSealedLogs(r, v, true, one);
        Vm.Log[] memory three = new Vm.Log[](3);
        (three[0], three[1], three[2]) = (_sealed(v, true), _sealed(v, true), _sealed(r, true));
        vm.expectRevert(bytes("bootstrap: the BurnVault sealed twice"));
        h.checkSealedLogs(r, v, true, three);
        one[0] = _sealed(r, false);
        vm.expectRevert(bytes("the Registry was sealed without the launch setup"));
        h.checkSealedLogs(r, v, true, one);
        one[0] = _sealed(makeAddr("other"), true);
        vm.expectRevert(bytes("Sealed from another contract"));
        h.checkSealedLogs(r, v, true, one);
        one[0] = _sealed(v, true);
        vm.expectRevert(bytes("bootstrap: not exactly one Sealed log from the Registry"));
        h.checkSealedLogs(r, v, true, one);
    }

    /// On Elysium mainnet pass 1 runs without ELYSIUM_HOUSE_TOKEN (launch day launches $SAGITTA on Montra after the
    /// first rounds, owner 2026-12-01): the preflight passes with none, and checks a token's pool against Montra's hook
    /// when one is given, before anything is sent.
    function test_onElysiumMainnetThePreflightRunsWithoutTheHouseToken() public {
        vm.etch(LaunchConfig.CREATEX, hex"00");
        vm.etch(LaunchConfig.SAFE_SINGLETON, hex"00");
        DeployCore.Params memory q = p;
        q.safe = address(new SafeProxyMock(LaunchConfig.SAFE_SINGLETON, 1, 1));
        vm.chainId(LaunchConfig.MAINNET_CHAIN_ID);
        h.preflight(q, fs);
        q.houseToken = address(new MockBurnToken());
        vm.etch(LaunchConfig.MONTRA_HOOK, type(MontraHookMock).runtimeCode);
        vm.expectRevert(bytes("house: Montra's hook does not know this pool (the house token is not a Montra launch)"));
        h.preflight(q, fs);
        (q.houseToken,) = _house(0);
        h.preflight(q, fs);
    }

    /// The deployed MarketFactory has no V3 and no stock factory (Elysium's): it lists Feed markets on a launch feed and
    /// refuses both pool listers, createPoolMarket with NoPool and createQuoteMarket with QuoteNotListable, since no
    /// quote is listable on Elysium.
    function test_theDeployedFactoryListsFeedMarketsAndRefusesPoolListings() public {
        (, address[] memory feeds,) = h.pass(p, fs);
        _post(feeds[0], 60_000e8);
        _postTheRest(feeds);
        (DeployCore.Core memory c,, bool sealedNow) = h.pass(p, fs);
        assertTrue(sealedNow);
        IMarketFactory f = c.factory;
        assertEq(f.v3Factory(), address(0));
        assertEq(f.stockFactory(), address(0));
        uint256 seed = f.seedWei();
        address lister = makeAddr("lister");
        address coin = makeAddr("coin");
        address quote = makeAddr("quote");
        vm.deal(lister, 1 ether);
        vm.prank(lister);
        (address m,,) =
            f.createFeedMarket{value: seed}(ListingLib.feedId(feeds[1]), bytes32(uint256(1)), bytes32(uint256(2)));
        assertEq(uint8(IMarketApi(m).status()), uint8(IMarket.Status.Active), "a Feed market lists");
        assertEq(IMarketApi(m).config().source, feeds[1]);
        vm.prank(lister);
        vm.expectRevert(IFactoryBase.NoPool.selector);
        f.createPoolMarket{value: seed}(coin, 10_000, bytes32(uint256(3)), bytes32(uint256(4)));
        vm.prank(lister);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, quote));
        f.createQuoteMarket{value: seed}(coin, quote, 10_000, bytes32(uint256(5)), bytes32(uint256(6)));
    }
}

/// E2 review: core.json records the Market's four facets, and verify()'s _readCore reads them back, so its _checkFacets
/// holds the deployed router to the record (before, _readCore left them unset and verify() could never pass).
contract DeployFacetsRecordTest is Test, DeployCore {
    Core internal c;

    function _deploy(string memory, bytes memory) internal pure override returns (address) {
        return address(0);
    }

    function setUp() public {
        c.marketImpl = deployMarket(
            address(new MockRegistry()),
            address(new MockBurnVault()),
            address(new WethMock()),
            1e9,
            1e9,
            1e9,
            1e12,
            1e14
        );
        (address e, address cm, address s, address m) = Market(payable(address(c.marketImpl))).facets();
        c.marketFacets = [e, cm, s, m];
    }

    function recorded(string calldata json) external view returns (address[4] memory) {
        return _recordedFacets(json);
    }

    function checkFacets(Core calldata core) external view {
        _checkFacets(core);
    }

    function test_theRecordedFacetsReadBackAndHoldTheRouterToThem() public {
        Core memory k = c;
        string memory json =
            string.concat("{\n", _facetsJson(k), "  \"factory\": \"0x0000000000000000000000000000000000000001\"\n}\n");
        address[4] memory back = this.recorded(json);
        assertEq(abi.encode(back), abi.encode(k.marketFacets), "the facets read back");
        k.marketFacets = back;
        this.checkFacets(k);
        // a record that names the facets out of order (or any other address) fails verify()
        (k.marketFacets[1], k.marketFacets[2]) = (k.marketFacets[2], k.marketFacets[1]);
        vm.expectRevert(bytes("market: the router's facets"));
        this.checkFacets(k);
    }

    /// A router over the right facets in another order passes its own constructor (the four carry the same
    /// parameters) but would send execute to MarketMisc and the claims to MarketExec: the deploy's check refuses it.
    function test_aRouterOverTheFacetsInAnotherOrderFailsTheCheck() public {
        (address e, address cm, address s, address m) =
            (c.marketFacets[0], c.marketFacets[1], c.marketFacets[2], c.marketFacets[3]);
        Core memory k = c;
        k.marketImpl = IMarketApi(address(new Market(m, cm, s, e)));
        k.marketFacets = [m, cm, s, e];
        vm.expectRevert(bytes("market: the first facet is not MarketExec"));
        this.checkFacets(k);
        k.marketImpl = IMarketApi(address(new Market(e, s, cm, m)));
        k.marketFacets = [e, s, cm, m];
        vm.expectRevert(bytes("market: the second facet is not MarketCommit"));
        this.checkFacets(k);
    }

    function test_aRecordWithoutTheFourFacetsIsRefused() public {
        vm.expectRevert(bytes("core.json: no marketFacets (written before the Market split)"));
        this.recorded('{"marketImpl": "0x0000000000000000000000000000000000000001"}');
        vm.expectRevert(bytes("core.json: marketFacets must name the Market's four facets"));
        this.recorded(
            '{"marketFacets": ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002", "0x0000000000000000000000000000000000000003"]}'
        );
    }
}
