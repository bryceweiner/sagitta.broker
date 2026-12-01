// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed, ISignerSet} from "../../src/interfaces/IRelay.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";

/// @dev A factory whose registry() view tries to list: the Registry reads it through STATICCALL inside bootstrap.
contract ListingFromAViewFactory {
    address internal immutable REG;

    constructor(address reg) {
        REG = reg;
    }

    /// Not a view here, on purpose: addVersion calls it as IFactoryBase.registry(), a view, so through STATICCALL.
    function registry() external returns (address) {
        IRegistry.Listing memory l;
        IRegistry(REG).registerMarket(l);
        return REG;
    }
}

/// @dev Deploy.s.sol's record step on a broadcast record given as JSON.
contract RecordStepHarness is Deploy {
    function receipt(string memory json, address registry, bytes32 expectedInput)
        external
        view
        returns (bytes32 txHash, uint256 blockNumber)
    {
        return _bootstrapReceipt(json, registry, expectedInput);
    }
}

/// @notice The launch bootstrap (owner, 2026-11-10: "We don't need it for launch: there's no users"), at Elysium's
///         launch shape on CoreFixture's mock externals: version 1, the tunables, the SignerSet as guardian, the proof
///         fee and 60 relayed feeds (real RelayedFeeds the SignerSet deployed, each with a signed first round, as
///         Deploy.s.sol's first pass leaves them) in one Registry.bootstrap from the deployer, then sealed. Only the
///         bootstrapper, only once; it seals; after the seal every setter is timelock-only; nothing lists before the
///         seal; one bad entry reverts the whole setup; and its end state, slot for slot, is what the timelock path
///         leaves for the same setup.
contract RegistryBootstrapTest is CoreFixture {
    /// @dev About the launch batch (docs/params-elysium.md): the 13 crypto feeds and the qualifying stock tokens.
    uint256 internal constant FEEDS = 60;

    LaunchConfig.FeedSpec[] internal specs;
    address[] internal feeds;

    function setUp() public {
        vm.warp(T0);
        prm = _fixtureParams();
        core = _deployCore(prm, address(this));
        // the vault's half of the launch setup, which _checkBootstrap reads: no house token here, so sealed with none
        _setupVault(core, prm, _deployBurn(core, prm));
        for (uint256 i; i < FEEDS; ++i) {
            string memory stem = string.concat("F", vm.toString(i));
            // casting to 'bytes12' is safe because the stems are at most 3 bytes
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes12 sym = bytes12(bytes(stem));
            specs.push(
                LaunchConfig.FeedSpec({
                    symbol: sym,
                    source: keccak256(abi.encode("launch source", i)),
                    cls: i % 2 == 0 ? IMarket.FeedClass.Crypto : IMarket.FeedClass.Equity24x5,
                    decimals: i % 3 == 0 ? 8 : 18,
                    description: string.concat(stem, " / USD")
                })
            );
        }
        feeds = _deployFeeds(core, specs);
        for (uint256 i; i < FEEDS; ++i) {
            _post(IRelayedFeed(feeds[i]), _answer(i), uint32(block.timestamp), 0);
        }
        vm.deal(LISTER, 10 ether);
    }

    /// @dev 100 plus a little, at the feed's decimals.
    function _answer(uint256 i) internal view returns (int256) {
        // casting to 'int256' is safe because i < FEEDS
        // forge-lint: disable-next-line(unsafe-typecast)
        return int256((100 + i) * uint256(10) ** specs[i].decimals);
    }

    function _setup() internal view returns (IRegistry.Setup memory) {
        return _launchSetup(core, prm, specs, feeds);
    }

    function _bootstrap() internal {
        core.registry.bootstrap(_setup());
    }

    /// @dev A fresh round on the first feed, so a listing seeds now.
    function _refreshFirst() internal {
        _relayedRound(IRelayedFeed(feeds[0]), _answer(0), 1, 0);
    }

    // ───────────────────────────── only the bootstrapper, only once, then sealed ─────────────────────────────

    function test_theDeployerIsTheBootstrapperAndNothingIsSealedYet() public view {
        assertEq(core.registry.bootstrapper(), address(this));
        assertFalse(core.registry.isSealed());
        assertEq(core.registry.versionCount(), 0);
        assertEq(core.signerSet.registry(), address(core.registry), "the deploy bound the SignerSet");
        assertEq(core.registry.feedOwner(), address(core.signerSet));
    }

    /// Only the bootstrapper bootstraps; only it and the timelock seal.
    function testFuzz_onlyTheBootstrapperBootstrapsOrSeals(address caller) public {
        vm.assume(caller != address(this));
        IRegistry.Setup memory s = _setup();
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.NotBootstrapper.selector, caller));
        core.registry.bootstrap(s);
        if (caller != address(core.timelock)) {
            vm.prank(caller);
            vm.expectRevert(abi.encodeWithSelector(IRegistry.NotBootstrapper.selector, caller));
            core.registry.seal();
        }
        assertFalse(core.registry.isSealed());
    }

    /// The recovery should a deployment never seal: the timelock seals (it can already apply everything the bootstrap
    /// applies). The bootstrapper's power ends there, and the Registry lists.
    function test_theTimelockMaySealARegistryNeverSealed() public {
        _govern(_setupOps(core, prm, new address[](0)));
        vm.recordLogs();
        _govern1(abi.encodeCall(IRegistry.seal, ()));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool sealedFalse;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(core.registry) && logs[i].topics[0] == IRegistry.Sealed.selector) {
                sealedFalse = !abi.decode(logs[i].data, (bool));
            }
        }
        assertTrue(sealedFalse, "Sealed(false)");
        assertTrue(core.registry.isSealed());
        IRegistry.Setup memory s = _setup();
        vm.expectRevert(IRegistry.AlreadySealed.selector);
        core.registry.bootstrap(s);
        vm.expectRevert(IRegistry.AlreadySealed.selector);
        core.registry.seal();
        vm.prank(address(core.timelock));
        vm.expectRevert(IRegistry.AlreadySealed.selector);
        core.registry.seal();
        _govern(_feedOps(core, specs, feeds));
        _refreshFirst();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        (address m,,) = core.factory.createFeedMarket{value: seed}(
            ListingLib.feedId(feeds[0]), bytes32(uint256(1)), bytes32(uint256(2))
        );
        assertTrue(core.registry.isMarket(m));
    }

    /// Not the timelock, the Safe, the guardian, the sentinel or the SignerSet either: the bootstrap is the deployer's
    /// alone.
    function test_noGovernanceRoleBootstraps() public {
        address[5] memory who = [address(core.timelock), SAFE, GUARDIAN, SENTINEL, address(core.signerSet)];
        IRegistry.Setup memory s = _setup();
        for (uint256 i; i < who.length; ++i) {
            vm.prank(who[i]);
            vm.expectRevert(abi.encodeWithSelector(IRegistry.NotBootstrapper.selector, who[i]));
            core.registry.bootstrap(s);
        }
    }

    /// The whole setup through the setters' own paths and events, then Sealed(true) last; _checkBootstrap reads it all
    /// back and finds the deployer powerless.
    function test_bootstrapAppliesTheWholeSetupAndSeals() public {
        vm.recordLogs();
        _bootstrap();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_checkBootstrap(core, prm, specs, feeds, address(this)), FEEDS);
        assertEq(core.registry.guardian(), address(core.signerSet), "the SignerSet guards the Registry");
        bytes32[9] memory topics = [
            IRegistry.VersionAdded.selector,
            IRegistry.MinMintSet.selector,
            IRegistry.RedeemParamsSet.selector,
            IRegistry.GuardianSet.selector,
            IRegistry.ProofFeeSet.selector,
            IRegistry.QuoteSet.selector,
            IRegistry.CoinBlocked.selector,
            IRegistry.FeedSet.selector,
            IRegistry.Sealed.selector
        ];
        uint256[9] memory want = [uint256(1), 1, 1, 1, 1, 0, 0, FEEDS, 1];
        for (uint256 k; k < topics.length; ++k) {
            uint256 n;
            for (uint256 i; i < logs.length; ++i) {
                if (logs[i].emitter == address(core.registry) && logs[i].topics[0] == topics[k]) ++n;
            }
            assertEq(n, want[k], "one event per entry, as the timelock setters emit");
        }
        Vm.Log memory last = logs[logs.length - 1];
        assertEq(last.emitter, address(core.registry));
        assertEq(last.topics[0], IRegistry.Sealed.selector);
        assertTrue(abi.decode(last.data, (bool)), "Sealed(true): bootstrapped");
        assertTrue(core.registry.isSealed());
    }

    function test_onlyOnce() public {
        _bootstrap();
        IRegistry.Setup memory s = _setup();
        vm.expectRevert(IRegistry.AlreadySealed.selector);
        core.registry.bootstrap(s);
        vm.expectRevert(IRegistry.AlreadySealed.selector);
        core.registry.seal();
    }

    /// seal() without a setup (a deployment set up through the timelock): Sealed(false), and the bootstrap is closed.
    function test_sealWithoutABootstrap() public {
        vm.expectEmit(address(core.registry));
        emit IRegistry.Sealed(false);
        core.registry.seal();
        assertTrue(core.registry.isSealed());
        assertEq(core.registry.versionCount(), 0);
        IRegistry.Setup memory s = _setup();
        vm.expectRevert(IRegistry.AlreadySealed.selector);
        core.registry.bootstrap(s);
        // the timelock path then sets it up
        _govern(_setupOps(core, prm, new address[](0)));
        assertEq(core.registry.versionCount(), 1);
        assertEq(core.registry.guardian(), address(core.signerSet));
    }

    // ───────────────────────────── after the seal: the timelock only ─────────────────────────────

    /// Every timelock setter refuses the bootstrapper (and any caller but the timelock) after the seal, and the
    /// guardian's pause refuses it too; the timelock still governs. The deployer has nothing left on the SignerSet
    /// either: its one binding is spent, and every SignerSet setter is the timelock's.
    function testFuzz_afterTheSealEverySetterIsTimelockOnly(address caller) public {
        vm.assume(caller != address(core.timelock));
        _bootstrap();
        bytes[] memory calls = _setterCalls();
        address[2] memory who = [address(this), caller];
        for (uint256 w; w < who.length; ++w) {
            for (uint256 i; i < calls.length; ++i) {
                vm.prank(who[w]);
                (bool ok, bytes memory err) = address(core.registry).call(calls[i]);
                assertFalse(ok, "a setter took a call from outside the timelock");
                assertEq(err, abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, who[w]));
            }
        }
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyGuardian.selector, address(this)));
        core.registry.pause(IRegistry.Scope.Global, bytes32(0));
        ISignerSet set = core.signerSet;
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.AlreadyBound.selector, address(core.registry)));
        set.bindRegistry(address(core.registry));
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, address(this)));
        set.addSigner(address(this));
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, address(this)));
        set.setThreshold(1);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, address(this)));
        set.setGuardian(address(this));
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, address(this)));
        set.setSentinel(address(this));
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyRemover.selector, address(this)));
        set.removeSigner(signer);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyGuardianOrSentinel.selector, address(this)));
        set.pause(IRegistry.Scope.Global, bytes32(0));
        _govern1(abi.encodeCall(IRegistry.setMinMint, (2e16)));
        assertEq(core.registry.minMint(), 2e16, "the timelock still governs");
    }

    /// One call per timelock setter of IRegistry (onlyTimelock runs first, so the arguments only need to decode).
    function _setterCalls() internal view returns (bytes[] memory c) {
        IRegistry.Feed memory f = IRegistry.Feed({
            proxy: feeds[0], feedClass: IMarket.FeedClass.Crypto, listable: false, symbol: specs[0].symbol
        });
        IRegistry.RedeemParams memory rp =
            IRegistry.RedeemParams({minRedeem: 1e14, execBountyCap: 0, pushStipend: 50_000});
        c = new bytes[](14);
        c[0] = abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Global, bytes32(0)));
        c[1] = abi.encodeCall(IRegistry.addVersion, (address(0xF00)));
        c[2] = abi.encodeCall(IRegistry.sunsetVersion, (1));
        c[3] = abi.encodeCall(IRegistry.sunsetMarket, (address(0xBEEF)));
        c[4] = abi.encodeCall(IRegistry.setMinMint, (1e16));
        c[5] = abi.encodeCall(IRegistry.setProofFee, (1e15));
        c[6] = abi.encodeCall(IRegistry.setRedeemParams, (rp));
        c[7] = abi.encodeCall(IRegistry.setFeed, (ListingLib.feedId(f.proxy), f));
        c[8] = abi.encodeCall(IRegistry.blockCoin, (address(0xC0)));
        c[9] = abi.encodeCall(IRegistry.pinPool, (address(0xC0), address(0x900)));
        c[10] = abi.encodeCall(IRegistry.setFeedOwner, (address(this)));
        c[11] = abi.encodeCall(IRegistry.setQuote, (address(weth), false));
        c[12] = abi.encodeCall(IRegistry.pinQuotePool, (address(0xC0), address(0xC1), address(0x900)));
        c[13] = abi.encodeCall(IRegistry.setGuardian, (address(this)));
    }

    // ───────────────────────────── no market before the seal ─────────────────────────────

    /// A version and a feed added through the timelock, but no seal: a listing reverts NotSealed; after seal() it
    /// lists.
    function test_noMarketBeforeTheSeal() public {
        _govern(_setupOps(core, prm, new address[](0)));
        _govern(_feedOps(core, specs, feeds));
        bytes32 id = ListingLib.feedId(feeds[0]);
        _refreshFirst();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        vm.expectRevert(IRegistry.NotSealed.selector);
        core.factory.createFeedMarket{value: seed}(id, bytes32(uint256(1)), bytes32(uint256(2)));
        core.registry.seal();
        vm.prank(LISTER);
        (address m,,) = core.factory.createFeedMarket{value: seed}(id, bytes32(uint256(1)), bytes32(uint256(2)));
        assertTrue(core.registry.isMarket(m));
    }

    /// A factory that tries to list from inside the bootstrap (its registry() view) cannot: addVersion reads it through
    /// STATICCALL, where registerMarket's transient lock cannot be taken, so the attempt halts with no revert data
    /// before it reaches the body (where NotSealed stands behind it: test_noMarketBeforeTheSeal). The whole bootstrap
    /// reverts with that same empty data.
    function test_nothingListsFromInsideTheBootstrap() public {
        IRegistry.Setup memory s = _setup();
        address[] memory two = new address[](2);
        (two[0], two[1]) = (s.factories[0], address(new ListingFromAViewFactory(address(core.registry))));
        s.factories = two;
        (bool ok, bytes memory err) =
            address(core.registry).call{gas: 50_000_000}(abi.encodeCall(IRegistry.bootstrap, (s)));
        assertFalse(ok, "the bootstrap went through");
        assertEq(err.length, 0, "the static-context halt: no revert data, so not a Registry error");
        _untouched();
    }

    // ───────────────────────────── the record step proves equality ─────────────────────────────

    /// The state checks (_checkBootstrap) find every expected entry but not an extra one: a bootstrap with one more feed
    /// or a quote passes them. Deploy.s.sol's record step refuses it: the transaction's input must be exactly the launch
    /// setup's.
    function test_theRecordStepRefusesASetupBeyondTheLaunchConfiguration() public {
        RecordStepHarness h = new RecordStepHarness();
        IRegistry.Setup memory s = _setup();
        bytes32 expected = keccak256(abi.encodeCall(IRegistry.bootstrap, (s)));
        (bytes32 txHash, uint256 blockNumber) = h.receipt(_broadcast(_setup()), address(core.registry), expected);
        assertEq(txHash, BOOT_TX);
        assertEq(blockNumber, 0x1b4);

        IRegistry.Setup memory extraFeed = _setup();
        IRelayedFeed xtra = IRelayedFeed(core.signerSet.deployFeed(keccak256("xtra"), 18, "XTRA / USD"));
        _post(xtra, 42e18, uint32(block.timestamp), 0);
        IRegistry.FeedEntry[] memory more = new IRegistry.FeedEntry[](FEEDS + 1);
        for (uint256 i; i < FEEDS; ++i) {
            more[i] = extraFeed.feeds[i];
        }
        bytes12 xtraSym = "XTRA";
        more[FEEDS] = IRegistry.FeedEntry({
            id: ListingLib.feedId(address(xtra)),
            feed: IRegistry.Feed({
                proxy: address(xtra), feedClass: IMarket.FeedClass.Crypto, listable: true, symbol: xtraSym
            })
        });
        extraFeed.feeds = more;
        IRegistry.Setup memory extraQuote = _setup();
        address[] memory quotes = new address[](1);
        quotes[0] = address(_coin("XQ"));
        extraQuote.quotes = quotes;

        // the extra feed applies and the state checks pass it all the same
        uint256 snap = vm.snapshotState();
        core.registry.bootstrap(extraFeed);
        assertEq(_checkBootstrap(core, prm, specs, feeds, address(this)), FEEDS, "a presence check passes a superset");
        vm.revertToState(snap);

        bytes memory why =
            bytes("the bootstrap transaction's setup is not exactly the launch configuration (run()'s _launchSetup)");
        vm.expectRevert(why);
        h.receipt(_broadcast(extraFeed), address(core.registry), expected);
        vm.expectRevert(why);
        h.receipt(_broadcast(extraQuote), address(core.registry), expected);
    }

    bytes32 internal constant BOOT_TX = bytes32(uint256(0xB0075));

    /// A forge broadcast record (run-latest.json's shape) holding one bootstrap transaction to the Registry with this
    /// setup, and its receipt: status 1, block 0x1b4, the Registry's Sealed log.
    function _broadcast(IRegistry.Setup memory s) internal view returns (string memory) {
        string memory reg = vm.toString(address(core.registry));
        string memory txs = string.concat(
            "{\"transactions\":[{\"hash\":\"",
            vm.toString(BOOT_TX),
            "\",\"transactionType\":\"CALL\",\"transaction\":{\"to\":\"",
            reg,
            "\",\"input\":\"",
            vm.toString(abi.encodeCall(IRegistry.bootstrap, (s))),
            "\"}}]"
        );
        string memory receipts = string.concat(
            ",\"receipts\":[{\"status\":\"0x1\",\"transactionHash\":\"",
            vm.toString(BOOT_TX),
            "\",\"blockNumber\":\"0x1b4\",\"logs\":[{\"address\":\"",
            reg,
            "\",\"topics\":[\"",
            vm.toString(IRegistry.Sealed.selector),
            "\"],\"data\":\"",
            vm.toString(abi.encode(true)),
            "\"}]}]}"
        );
        return string.concat(txs, receipts);
    }

    // ───────────────────────────── a partial or invalid setup reverts whole ─────────────────────────────

    /// One bad entry anywhere (a version twice or with no code, a tunable out of bounds, a bad quote, a zero blocked
    /// coin, a feed with a bad id, stem or owner, a pin of the zero coin) reverts the whole bootstrap: nothing is
    /// written, nothing is sealed, and the valid setup still goes through afterwards.
    function testFuzz_anInvalidEntryRevertsTheWholeSetup(uint8 kind, uint256 pick) public {
        IRegistry.Setup memory s = _setup();
        uint256 k = kind % 12;
        if (k == 0) {
            address[] memory twice = new address[](2);
            (twice[0], twice[1]) = (s.factories[0], s.factories[0]);
            s.factories = twice;
        } else if (k == 1) {
            s.factories[0] = address(0xF00); // no code
        } else if (k == 2) {
            s.minMint = bound(pick, 0, 1e16 - 1);
        } else if (k == 3) {
            // casting to 'uint32' is safe because the bound's top is type(uint32).max
            // forge-lint: disable-next-line(unsafe-typecast)
            s.redeemParams.pushStipend = uint32(bound(pick, 200_001, type(uint32).max));
        } else if (k == 4) {
            s.proofFee = pick % 2 == 0 ? bound(pick, 0, 2.4e14 - 1) : bound(pick, 1e16 + 1, type(uint256).max);
        } else if (k == 5) {
            s.quotes = new address[](1);
            s.quotes[0] = address(weth);
        } else if (k == 6) {
            s.blockedCoins = new address[](1);
        } else if (k == 7) {
            s.feeds[pick % FEEDS].id = bytes32(uint256(s.feeds[pick % FEEDS].id) ^ 1);
        } else if (k == 8) {
            s.feeds[pick % FEEDS].feed.symbol = "F-1";
        } else if (k == 9) {
            vm.mockCall(feeds[pick % FEEDS], abi.encodeWithSignature("owner()"), abi.encode(address(0xBAD)));
        } else if (k == 10) {
            s.pins = new IRegistry.Pin[](1);
            s.pins[0] = IRegistry.Pin({coin: address(0), pool: address(0x9001)});
        } else {
            s.quotes = new address[](1);
            s.quotes[0] = address(0x5E1F); // no code
        }
        vm.expectRevert();
        core.registry.bootstrap(s);
        _untouched();
        vm.clearMockedCalls();
        _bootstrap();
        assertEq(_checkBootstrap(core, prm, specs, feeds, address(this)), FEEDS);
    }

    /// Nothing of the setup landed: no version, the constructor's tunables, no guardian, no feed, not sealed.
    function _untouched() internal view {
        IRegistry r = core.registry;
        assertFalse(r.isSealed(), "sealed");
        assertEq(r.versionCount(), 0, "a version");
        assertEq(r.guardian(), address(0), "a guardian");
        assertEq(r.minMint(), 5e16, "minMint");
        for (uint256 i; i < FEEDS; ++i) {
            assertEq(r.feed(ListingLib.feedId(feeds[i])).proxy, address(0), "a feed");
        }
    }

    // ───────────────────────────── the same end state as the timelock path ─────────────────────────────

    /// From one deployed stack: the timelock path (the Safe schedules the batch and one operation per setFeed, 72 h,
    /// executed, then seal()) and the bootstrap at the same time leave the Registry's storage identical, slot for slot,
    /// and emit the same events (but Sealed's flag), in their own order.
    function test_bootstrapEndStateEqualsTheTimelockPath() public {
        uint256 delay = core.timelock.getMinDelay();
        uint256 snap = vm.snapshotState();

        vm.recordLogs();
        vm.startStateDiffRecording();
        _timelockPath(_setupOps(core, prm, new address[](0)), _feedOps(core, specs, feeds));
        core.registry.seal();
        (bytes32[] memory slotsA, bytes32[] memory valuesA) = _changes(vm.stopAndReturnStateDiff());
        bytes32[] memory logsA = _registryLogs(vm.getRecordedLogs(), false);
        uint256 executedAt = block.timestamp;

        vm.revertToState(snap);
        vm.warp(T0 + delay);
        assertEq(block.timestamp, executedAt, "both at the same time, so each version's addedAt matches");
        vm.recordLogs();
        vm.startStateDiffRecording();
        _bootstrap();
        (bytes32[] memory slotsB, bytes32[] memory valuesB) = _changes(vm.stopAndReturnStateDiff());
        bytes32[] memory logsB = _registryLogs(vm.getRecordedLogs(), true);

        assertGt(slotsA.length, FEEDS);
        assertEq(slotsA, slotsB, "the same Registry slots changed");
        assertEq(valuesA, valuesB, "to the same values");
        assertEq(logsA, logsB, "the same events");
        _checkBootstrap(core, prm, specs, feeds, address(this));
    }

    /// The timelock path: the Safe schedules the batch and one operation per setFeed, the delay passes, and all of it
    /// executes.
    function _timelockPath(Op[] memory batch, Op[] memory feedOps) internal {
        uint256 delay = core.timelock.getMinDelay();
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _split(batch);
        vm.startPrank(SAFE);
        core.timelock.scheduleBatch(t, v, d, bytes32(0), SETUP_SALT, delay);
        for (uint256 i; i < feedOps.length; ++i) {
            core.timelock.schedule(feedOps[i].target, 0, feedOps[i].data, bytes32(0), _feedSalt(feeds[i]), delay);
        }
        vm.warp(block.timestamp + delay);
        core.timelock.executeBatch(t, v, d, bytes32(0), SETUP_SALT);
        for (uint256 i; i < feedOps.length; ++i) {
            core.timelock.execute(feedOps[i].target, 0, feedOps[i].data, bytes32(0), _feedSalt(feeds[i]));
        }
        vm.stopPrank();
    }

    /// The Registry's storage slots whose value changed, ascending, with their final values.
    function _changes(Vm.AccountAccess[] memory acc)
        internal
        view
        returns (bytes32[] memory slots, bytes32[] memory values)
    {
        bytes32[] memory s = new bytes32[](1024);
        bytes32[] memory first = new bytes32[](1024);
        bytes32[] memory last = new bytes32[](1024);
        uint256 n;
        for (uint256 i; i < acc.length; ++i) {
            if (acc[i].reverted) continue;
            for (uint256 j; j < acc[i].storageAccesses.length; ++j) {
                Vm.StorageAccess memory a = acc[i].storageAccesses[j];
                if (a.account != address(core.registry) || !a.isWrite || a.reverted) continue;
                uint256 k;
                while (k < n && s[k] != a.slot) ++k;
                if (k == n) {
                    (s[n], first[n]) = (a.slot, a.previousValue);
                    ++n;
                }
                last[k] = a.newValue;
            }
        }
        uint256 m;
        for (uint256 k; k < n; ++k) {
            if (last[k] == first[k]) continue;
            (s[m], last[m]) = (s[k], last[k]);
            ++m;
        }
        // insertion sort by slot
        for (uint256 i = 1; i < m; ++i) {
            for (uint256 j = i; j > 0 && uint256(s[j - 1]) > uint256(s[j]); --j) {
                (s[j - 1], s[j]) = (s[j], s[j - 1]);
                (last[j - 1], last[j]) = (last[j], last[j - 1]);
            }
        }
        slots = new bytes32[](m);
        values = new bytes32[](m);
        for (uint256 k; k < m; ++k) {
            (slots[k], values[k]) = (s[k], last[k]);
        }
    }

    /// The Registry's logs as hashes, ascending (order-free), with Sealed's flag checked and then left out.
    function _registryLogs(Vm.Log[] memory logs, bool bootstrapped) internal view returns (bytes32[] memory h) {
        uint256 n;
        h = new bytes32[](logs.length);
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(core.registry)) continue;
            if (logs[i].topics[0] == IRegistry.Sealed.selector) {
                assertEq(abi.decode(logs[i].data, (bool)), bootstrapped, "Sealed's flag");
                continue;
            }
            h[n++] = keccak256(abi.encode(logs[i].topics, logs[i].data));
        }
        for (uint256 i = 1; i < n; ++i) {
            for (uint256 j = i; j > 0 && uint256(h[j - 1]) > uint256(h[j]); --j) {
                (h[j - 1], h[j]) = (h[j], h[j - 1]);
            }
        }
        assembly ("memory-safe") {
            mstore(h, n)
        }
    }

    // ───────────────────────────── gas ─────────────────────────────

    /// The launch shape's bootstrap on real relayed feeds (snapshots/Bootstrap.json); the rehearsal reads the receipt.
    function test_gas() public {
        IRegistry.Setup memory s = _setup();
        bytes memory data = abi.encodeCall(IRegistry.bootstrap, (s));
        uint256 g = gasleft();
        core.registry.bootstrap(s);
        uint256 used = g - gasleft();
        vm.snapshotValue("Bootstrap", "bootstrap_launchShape_execution", used);
        vm.snapshotValue("Bootstrap", "bootstrap_launchShape_calldataBytes", data.length);
        assertLt(used, 32_000_000);
    }
}

/// @notice The bootstrap at the launch list's cap (LaunchConfig.MAX_LAUNCH_FEEDS; docs/decisions.md, "Launch list cap"):
///         that many real relayed feeds, each with a signed first round, listed by one Registry.bootstrap. The whole
///         transaction (its 21,000, its calldata and its execution), with forge's 130% gas estimate on top, stays under
///         Elysium's 32,000,000-gas cap on one transaction (LaunchConfig.MAX_TX_GAS), so pass 2 lands with a full list.
contract RegistryBootstrapCapTest is CoreFixture {
    LaunchConfig.FeedSpec[] internal specs;
    address[] internal feeds;

    function setUp() public {
        vm.warp(T0);
        prm = _fixtureParams();
        core = _deployCore(prm, address(this));
        for (uint256 i; i < LaunchConfig.MAX_LAUNCH_FEEDS; ++i) {
            specs.push(
                LaunchConfig.FeedSpec({
                    symbol: "GOOGL",
                    source: keccak256(abi.encode("cap source", i)),
                    cls: IMarket.FeedClass.Equity24x5,
                    decimals: 18,
                    description: "GOOGLx / USD"
                })
            );
        }
        feeds = _deployFeeds(core, specs);
        for (uint256 i; i < feeds.length; ++i) {
            _post(IRelayedFeed(feeds[i]), 300e18, uint32(block.timestamp), 0);
        }
    }

    function test_gasAtTheCap() public {
        IRegistry.Setup memory s = _launchSetup(core, prm, specs, feeds);
        bytes memory data = abi.encodeCall(IRegistry.bootstrap, (s));
        uint256 g = gasleft();
        core.registry.bootstrap(s);
        uint256 used = g - gasleft();
        // EIP-2028: 4 gas a zero byte, 16 any other
        uint256 calldataGas;
        for (uint256 i; i < data.length; ++i) {
            calldataGas += data[i] == 0 ? 4 : 16;
        }
        uint256 txGas = 21_000 + calldataGas + used;
        vm.snapshotValue("Bootstrap", "bootstrap_launchCap_execution", used);
        vm.snapshotValue("Bootstrap", "bootstrap_launchCap_tx", txGas);
        assertTrue(core.registry.isSealed(), "sealed");
        assertTrue(core.registry.feed(ListingLib.feedId(feeds[0])).listable, "the first launch feed listed");
        assertTrue(core.registry.feed(ListingLib.feedId(feeds[feeds.length - 1])).listable, "the last one too");
        assertLt(txGas * 13 / 10, LaunchConfig.MAX_TX_GAS, "the bootstrap at the cap, with forge's 130% estimate");
    }
}
