// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {ListingLib} from "../src/core/lib/ListingLib.sol";
import {IBurnVault} from "../src/interfaces/IBurnVault.sol";
import {IMarket} from "../src/interfaces/IMarket.sol";
import {IMarketFactory} from "../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../src/interfaces/IRegistry.sol";
import {IRelayedFeed, ISignerSet} from "../src/interfaces/IRelay.sol";
import {ISideToken} from "../src/interfaces/ISideToken.sol";
import {LaunchConfig} from "./LaunchConfig.sol";
import {IMarketApi} from "../src/interfaces/IMarketApi.sol";

/// @title RehearseMainnet
/// @notice The markets half of a mainnet rehearsal, on an anvil fork of Elysium after script/Deploy.s.sol's two passes
///         have deployed the core and the launch feeds there and bootstrapped the launch setup (the Registry sealed):
///
///         - `markets()` (broadcast by the lister): one real listing on each launch feed core.json names (its `feeds`
///           rows, where a stem may repeat); writes markets.json beside core.json, one row per market.
///         - `trade()` (no broadcast: a simulation on the fork's state, where time can move): on the first two markets,
///           mints on both sides (one with a referrer), their fills at the first relayed round observed more than 60 s
///           after the commits, a redeem and its fill, the referrer's and the keeper's claims, collectFees into the
///           BurnVault, and after every step each market's balance covering its liabilities (I1). The rounds are signed
///           by a rehearsal key that the timelock, impersonated on the fork, adds to the SignerSet with a threshold of
///           1: the real signers' keys never reach the fork.
///
///         Both refuse any node but anvil (anvil_nodeInfo must answer), as Deploy.s.sol's DRY_RUN does: markets()
///         broadcasts real listings, so a command line aimed at Elysium itself must stop before it sends anything.
///
///         Environment: DEPLOY_DIR (as Deploy.s.sol's; default "deployments"). Pass the rehearsal's
///         FOUNDRY_BROADCAST (broadcast/dry-run) to markets() too, so its broadcast record stays with the rehearsal's
///         (gitignored).
contract RehearseMainnet is Script {
    /// @dev The rehearsal's signer, a fork-only key.
    uint256 internal constant REHEARSAL_KEY = uint256(keccak256("sagitta.rehearsal.signer"));

    // ───────────────────────────── markets() ─────────────────────────────

    function markets() external {
        _checkAnvil();
        (IRegistry registry, IMarketFactory factory, string memory core) = _core();
        uint256 n;
        while (vm.keyExistsJson(core, _at(".feeds", n))) ++n;
        require(n != 0, "core.json names no launch feed");
        uint256 seed = factory.seedWei();
        vm.startBroadcast();
        // the broadcaster lists, so each salt starts with its address (FactoryBase's lister rule, D-23)
        (, address lister,) = vm.readCallers();
        string memory json = "[";
        for (uint256 i; i < n; ++i) {
            string memory row = _at(".feeds", i);
            address feed = vm.parseJsonAddress(core, string.concat(row, ".feed"));
            string memory name = string.concat(
                vm.parseJsonString(core, string.concat(row, ".symbol")),
                " (",
                vm.parseJsonString(core, string.concat(row, ".description")),
                ")"
            );
            bytes32 id = ListingLib.feedId(feed);
            require(registry.feed(id).listable, string.concat(name, ": not listable"));
            (address m,,) = factory.createFeedMarket{value: seed}(id, _salt(lister, 2 * i), _salt(lister, 2 * i + 1));
            require(IMarketApi(m).status() == IMarket.Status.Active, "a feed market is not Active");
            json = string.concat(
                json,
                i == 0 ? "\n  {\"feed\": \"" : ",\n  {\"feed\": \"",
                vm.toString(feed),
                "\", \"market\": \"",
                vm.toString(m),
                "\"}"
            );
            console2.log("listed %s on its relayed feed: %s", name, m);
        }
        vm.stopBroadcast();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.writeFile(string.concat(_dir(), "/markets.json"), string.concat(json, "\n]\n"));
    }

    // ───────────────────────────── trade() ─────────────────────────────

    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);
    address internal carol = address(0xCA201); // the referrer
    address internal keeper = address(0x6EE9E2);

    function trade() external {
        _checkAnvil();
        (IRegistry registry,, string memory core) = _core();
        _addRehearsalSigner(ISignerSet(vm.parseJsonAddress(core, ".signerSet")));
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat(_dir(), "/markets.json"));
        uint256 n;
        while (n < 2 && vm.keyExistsJson(json, _at("$", n))) ++n;
        require(n != 0, "markets.json names no market");
        IMarketApi[] memory ms = new IMarketApi[](n);
        string[] memory names = new string[](n);
        for (uint256 i; i < n; ++i) {
            ms[i] = IMarketApi(vm.parseJsonAddress(json, string.concat(_at("$", i), ".market")));
            names[i] = vm.toString(address(ms[i]));
        }
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
        vm.deal(keeper, 1 ether);

        for (uint256 i; i < n; ++i) {
            vm.prank(alice);
            ms[i].commitMint{value: 0.5 ether}(IMarket.Side.Up, alice, carol, alice);
            vm.prank(bob);
            ms[i].commitMint{value: 0.3 ether}(IMarket.Side.Down, bob, address(0), bob);
            _solvent(ms[i], "after the commits");
        }
        console2.log("committed: %s markets x (0.5 HYPE UP with a referrer, 0.3 HYPE DOWN)", n);

        // the first rounds observed more than FEED_LAG after the commits
        vm.warp(block.timestamp + 61);
        for (uint256 i; i < n; ++i) {
            _round(ms[i], 1_001);
            vm.prank(keeper);
            IMarket.Progress memory p = ms[i].execute(64, keeper);
            require(p.tickets == 2, string.concat("two mints fill on ", names[i]));
            _solvent(ms[i], "after the mints filled");
        }
        console2.log("executed by the keeper: every mint filled at the first round observed 60 s after its commit");

        // a redeem of all of alice's UP shares on each market, and its fill
        for (uint256 i; i < n; ++i) {
            ISideToken up = ISideToken(ms[i].config().upToken);
            uint256 shares = up.balanceOf(alice);
            require(shares > 0, "alice holds UP shares");
            vm.prank(alice);
            ms[i].commitRedeem(IMarket.Side.Up, shares, alice, alice);
            _solvent(ms[i], "after the redeem commits");
        }
        vm.warp(block.timestamp + 61);
        for (uint256 i; i < n; ++i) {
            _round(ms[i], 1_004);
            uint256 before = alice.balance;
            vm.prank(keeper);
            IMarket.Progress memory p = ms[i].execute(64, keeper);
            require(p.tickets == 1, "the redeem fills");
            uint256 paid = alice.balance - before;
            require(paid > 0, "the redeem paid alice in HYPE");
            console2.log("redeemed on %s: %s wei to alice", names[i], paid);
            _solvent(ms[i], "after the redeem filled");
        }

        // the referrer's share and the keeper's bounties, claimed; the burn share swept to the BurnVault
        IBurnVault vault = IBurnVault(registry.burnVault());
        uint256 vaultBefore = address(vault).balance;
        for (uint256 i; i < n; ++i) {
            uint256 owedCarol = ms[i].owed(carol);
            require(owedCarol > 0, "the referrer is owed its share");
            vm.prank(carol);
            require(ms[i].claim(carol) == owedCarol, "the referrer claims its share");
            uint256 owedKeeper = ms[i].owed(keeper);
            require(owedKeeper > 0, "the keeper is owed its bounties");
            vm.prank(keeper);
            require(ms[i].claim(keeper) == owedKeeper, "the keeper claims its bounties");
            ms[i].collectFees();
            require(ms[i].state().accruedBurn == 0, "collectFees swept the burn share");
            _solvent(ms[i], "after the claims and collectFees");
        }
        require(address(vault).balance > vaultBefore, "the BurnVault received the burn share");
        console2.log("claimed by the referrer and the keeper; BurnVault +%s wei", address(vault).balance - vaultBefore);
        console2.log("trade rehearsal OK: every balance >= liabilities");
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// The rehearsal's signer, added by the timelock (impersonated on the fork) with a threshold of 1.
    function _addRehearsalSigner(ISignerSet set) internal {
        address timelock = set.timelock();
        vm.startPrank(timelock);
        set.addSigner(vm.addr(REHEARSAL_KEY));
        if (set.threshold() != 1) set.setThreshold(1);
        vm.stopPrank();
    }

    /// A round on market `m`'s feed, observed now, at its last answer times `permille`/1000, signed by the rehearsal
    /// key and posted by the keeper.
    function _round(IMarketApi m, int256 permille) internal {
        IRelayedFeed feed = IRelayedFeed(m.config().source);
        (, int256 last,,,) = feed.latestRoundData();
        require(last > 0, "the feed has a round before the rehearsal's");
        int256 answer = last * permille / 1_000;
        // casting to 'uint32' is safe until the year 2106
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 obs = uint32(block.timestamp);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(REHEARSAL_KEY, feed.postDigest(answer, obs, 0, 0, keeper));
        vm.prank(keeper);
        feed.post(answer, obs, 0, 0, abi.encodePacked(r, s, v));
    }

    function _solvent(IMarketApi m, string memory when) internal view {
        require(address(m).balance >= m.liabilities(), string.concat("I1: balance below liabilities ", when));
    }

    function _core() internal view returns (IRegistry registry, IMarketFactory factory, string memory json) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile(string.concat(_dir(), "/core.json"));
        registry = IRegistry(vm.parseJsonAddress(json, ".registry"));
        factory = IMarketFactory(vm.parseJsonAddress(json, ".factory"));
        require(block.chainid == LaunchConfig.MAINNET_CHAIN_ID, "the rehearsal runs on a fork of Elysium mainnet");
        require(registry.isSealed(), "the Registry is not sealed: the deploy's bootstrap has not run");
    }

    /// @notice The rehearsal's guard: the node must be anvil, so neither entry point, markets()'s broadcast above all,
    ///         can reach Elysium itself (Deploy.s.sol's DRY_RUN guard, made unconditional here).
    function _checkAnvil() internal {
        require(_isAnvil(), "RehearseMainnet runs only on an anvil fork: anvil_nodeInfo did not answer");
    }

    /// @notice The node answers anvil's own RPC method (forge forwards vm.rpc to the --rpc-url node). Virtual: the
    ///         unit tests have no node.
    function _isAnvil() internal virtual returns (bool) {
        try vm.rpc("anvil_nodeInfo", "[]") returns (bytes memory) {
            return true;
        } catch {
            return false;
        }
    }

    /// @notice <DEPLOY_DIR>/<chainid>, as Deploy.s.sol's.
    function _dir() internal view virtual returns (string memory) {
        return string.concat(vm.envOr("DEPLOY_DIR", string("deployments")), "/", vm.toString(block.chainid));
    }

    function _at(string memory array, uint256 i) internal pure returns (string memory) {
        return string.concat(array, "[", vm.toString(i), "]");
    }

    /// A side-token salt bound to the lister (its first 20 bytes), as the site and the box build them.
    function _salt(address lister, uint256 n) internal pure returns (bytes32) {
        // casting to 'uint96' is safe: n is a small listing index
        // forge-lint: disable-next-line(unsafe-typecast)
        return bytes32(abi.encodePacked(lister, uint96(n)));
    }
}
