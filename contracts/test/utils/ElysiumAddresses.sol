// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";

/// @notice Elysium mainnet (99901) values the fork tests read. packages/config/src/elysium.ts is the only source of
///         addresses: each constant names its elysium.ts key after `elysium:`, or `probe` for a contract the tests
///         identify on chain themselves. packages/config/src/elysium-sol.test.ts checks every tagged constant.
library ElysiumAddresses {
    uint256 internal constant CHAIN_ID = 99_901; // elysium: ELYSIUM.id
    /// @dev Kinetiq's public endpoint: the fork tests' default when ELYSIUM_RPC_URL is unset. It serves archive state.
    string internal constant PUBLIC_RPC = "https://rpc.elysium.kinetiq.xyz"; // elysium: ELYSIUM.publicRpc
    address internal constant ARB_SYS = 0x0000000000000000000000000000000000000064; // elysium: ELYSIUM_NITRO.arbSys
    address internal constant BLOCK_HASH_HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935; // elysium: ELYSIUM_NITRO.blockHashHistory
    uint256 internal constant BLOCK_HASH_HISTORY_LENGTH = 393_168; // elysium: ELYSIUM_NITRO.blockHashHistoryLength
    address internal constant MONTRA_REGISTRY = 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7; // elysium: MONTRA.registry
    address internal constant POOL_MANAGER = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1; // elysium: MONTRA.poolManager
    /// @dev Montra's launch hook. The fork tests check that the registry's hooks() names it.
    address internal constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC; // probe: Montra's launch hook

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice The endpoint a fork test forks: ELYSIUM_RPC_URL, else Kinetiq's public endpoint.
    function rpcUrl() internal view returns (string memory) {
        return VM.envOr("ELYSIUM_RPC_URL", string(PUBLIC_RPC));
    }
}
