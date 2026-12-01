// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IBurnVault} from "../src/interfaces/IBurnVault.sol";
import {IV4StateRoots} from "../src/interfaces/IV4.sol";
import {V4BurnPrice} from "../src/v4/V4BurnPrice.sol";
import {V4Burner} from "../src/v4/V4Burner.sol";
import {DeployCore} from "./DeployCore.sol";
import {LaunchConfig} from "./LaunchConfig.sol";

/// @title NewBurner
/// @notice A new burner for the BurnVault's house pool on Elysium (docs/decisions.md, "BurnVault batches on Elysium"):
///         after a burn stop, or when Montra's buy fee on the pool has risen above the burner's skim (V4Burner reads the
///         fee once, as it is built, so a higher fee makes every burn fall short of minOut and the box's burn-depth
///         chore warns). It deploys V4BurnPrice on the pool's existing V4PoolOracle (the launch setup made it through
///         V4StateRoots) and V4Burner(the BurnVault, Montra's PoolManager, that price source), each by CREATE from the
///         broadcaster (the modules have no admin, so whoever deploys them holds nothing), after the same checks the
///         deploy's launch setup makes: the vault holds a token, its pool is a Montra launch Montra's hook knows, the
///         pool's early-buy surcharge is over, and the burner's skim plus its allowance stay under the vault's floor
///         discount (DeployCore._checkBurn). Nothing changes on the vault: `scripts/sagitta-new-burner.ts` then writes the
///         timelock batch (setPriceSource, setBurner, setMaxSpend), which `scripts/staging/safe.ts batch` checks byte
///         for byte against contracts/out before the Safe signs it.
///
///             ELYSIUM_BURN_VAULT=<record's core.burnVault> ELYSIUM_STATE_ROOTS=<record's core.v4StateRoots> \
///               forge script script/NewBurner.s.sol --rpc-url elysium --broadcast --slow --account <any funded account>
///
///         DRY_RUN=true refuses any node but anvil, as Deploy.s.sol's does. Elysium mainnet only (an anvil fork of it
///         included): the testnet has no Montra.
contract NewBurner is Script, DeployCore {
    function run() external returns (address price, address burner) {
        require(
            block.chainid == LaunchConfig.MAINNET_CHAIN_ID,
            "NewBurner: Elysium mainnet only (the testnet has no Montra)"
        );
        if (vm.envOr("DRY_RUN", false)) {
            require(_isAnvil(), "DRY_RUN needs an anvil fork: anvil_nodeInfo did not answer");
        }
        Core memory c;
        c.burnVault = IBurnVault(vm.envAddress("ELYSIUM_BURN_VAULT"));
        c.roots = IV4StateRoots(vm.envAddress("ELYSIUM_STATE_ROOTS"));
        // only the Montra and floor-discount fields of mainnet's parameters are read below
        Params memory p = _mainnetParams(address(0), address(0), address(0), new address[](0), 0);
        p.houseToken = c.burnVault.token();
        require(p.houseToken != address(0), "the BurnVault has no token: the launch setup sets it");
        require(c.roots.poolManager() == p.poolManager, "ELYSIUM_STATE_ROOTS: not V4StateRoots on Montra's PoolManager");
        _checkHouse(p);
        uint256 until = _earlyBuyFeeUntil(p);
        require(
            until <= block.timestamp,
            "the house pool's early-buy surcharge still runs: V4Burner reads the buy fee as it is built; run it again after"
        );
        Burn memory b;
        b.oracle = c.roots.oracleOf(keccak256(abi.encode(_houseKey(p.houseToken))));
        require(b.oracle != address(0), "no V4PoolOracle for the house pool: the launch setup deploys it");

        vm.startBroadcast();
        b.price = address(new V4BurnPrice(b.oracle));
        b.burner = address(new V4Burner(address(c.burnVault), p.poolManager, b.price));
        vm.stopBroadcast();
        _checkBurn(c, p, b);

        console2.log("V4BurnPrice %s (oracle %s)", b.price, b.oracle);
        console2.log("V4Burner    %s (skim %s bps)", b.burner, V4Burner(b.burner).skimBps());
        console2.log("next: bun scripts/sagitta-new-burner.ts --chain 99901 --price <V4BurnPrice> --burner <V4Burner>");
        return (b.price, b.burner);
    }

    /// @notice The node answers anvil's own RPC method (DRY_RUN's guard).
    function _isAnvil() internal returns (bool) {
        try vm.rpc("anvil_nodeInfo", "[]") returns (bytes memory) {
            return true;
        } catch {
            return false;
        }
    }

    /// @dev DeployCore's deploy hook, by CREATE as run()'s own `new`s (nothing here reaches it: CreateX's salts are the
    ///      deploy's). A hook that only reverted would make every DeployCore path after a `_deploy` unreachable code.
    function _deploy(string memory, bytes memory initCode) internal override returns (address a) {
        assembly ("memory-safe") {
            a := create(0, add(initCode, 0x20), mload(initCode))
        }
        require(a != address(0), "NewBurner: CREATE failed");
    }
}
