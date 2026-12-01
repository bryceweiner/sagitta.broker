// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibClone} from "solady/utils/LibClone.sol";

/// @title SideTokenClones
/// @notice Deterministic clones of a SideToken implementation at CREATE2 addresses, so that a listing's side-token
///         addresses are known before the listing is sent.
/// @dev A clone's address depends only on the deployer (the factory), the salt and the implementation, never on the
///      market, so it can be predicted before its market exists (IFactoryBase.predictSideToken).
///
///      Runtime code: the canonical 45-byte EIP-1167 proxy,
///      `363d3d373d3d3d363d73 ‖ implementation ‖ 5af43d82803e903d91602b57fd5bf3`, which block explorers recognise
///      as a proxy of the verified implementation.
///
///      Creation code: Solady's clone-with-immutable-args path with empty args, `61002d3d81600a3d39f3`. It is NOT the
///      EIP-1167 reference creation code `3d602d80600a3d3981f3` (OpenZeppelin `Clones`), although both are 10 bytes
///      and deploy the same runtime. The 55-byte init code, and so its hash and every CREATE2 address, differs from
///      the reference's and from Solady's two-argument `cloneDeterministic` (0age's 44-byte runtime, 53 bytes of init
///      code), the call written in core.md §6.2. The factory, its `sideTokenInitCodeHash()` and every off-chain
///      prediction (the SDK's) must all use this library's `initCode`: an address predicted from either other init
///      code is silently wrong.
///
///      Listings use plain salts bound to the lister (D-23): its address, then a nonce.
library SideTokenClones {
    /// @notice A salt's address already has code (a front-run or a reused salt). Same signature and selector as
    ///         `IMarketFactory.SaltTaken`.
    /// @param salt The salt.
    /// @param predicted The address it maps to.
    error SaltTaken(bytes32 salt, address predicted);

    /// @notice The 55-byte init code of a clone of `implementation`: Solady's `61002d3d81600a3d39f3`, then the runtime.
    /// @param implementation The SideToken implementation.
    /// @return The init code.
    function initCode(address implementation) internal pure returns (bytes memory) {
        return LibClone.initCode(implementation, "");
    }

    /// @notice keccak256 of the init code: the hash every CREATE2 prediction uses.
    /// @param implementation The SideToken implementation.
    /// @return The init code hash.
    function initCodeHash(address implementation) internal pure returns (bytes32) {
        return LibClone.initCodeHash(implementation, "");
    }

    /// @notice The address a clone of `implementation` deployed by `deployer` with `salt` lands at.
    /// @dev The CREATE2 formula, keccak256(0xff ‖ deployer ‖ salt ‖ initCodeHash)[12:], in plain Solidity, so the
    ///      result is a clean address (Solady's `predictDeterministicAddress` leaves the upper 96 bits dirty).
    /// @param implementation The SideToken implementation.
    /// @param salt The CREATE2 salt.
    /// @param deployer The deploying contract (the factory).
    /// @return The clone's address.
    function predict(address implementation, bytes32 salt, address deployer) internal pure returns (address) {
        // Plain Solidity on purpose, so the address comes out clean; assembly would save only a few gas.
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 hash = keccak256(abi.encodePacked(bytes1(0xff), deployer, salt, initCodeHash(implementation)));
        return address(uint160(uint256(hash)));
    }

    /// @notice Deploys a clone of `implementation` from this contract with `salt`.
    /// @dev The salt must start with 20 zero bytes (a salt anyone may use) or with `lister`, so that nobody can
    ///      front-run a lister's own salt (Solady `SaltDoesNotStartWith`). A salt whose address already has code
    ///      reverts `SaltTaken` before CREATE2 would fail with Solady's `DeploymentFailed`.
    /// @param implementation The SideToken implementation.
    /// @param salt The CREATE2 salt.
    /// @param lister The account listing the market (the factory's msg.sender).
    /// @return token The new clone, still uninitialized.
    function deploy(address implementation, bytes32 salt, address lister) internal returns (address token) {
        LibClone.checkStartsWith(salt, lister);
        address predicted = predict(implementation, salt, address(this));
        if (predicted.code.length != 0) revert SaltTaken(salt, predicted);
        token = LibClone.cloneDeterministic(implementation, "", salt);
    }
}
