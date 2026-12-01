// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {PonsV2} from "../../src/core/lib/PonsV2.sol";

/// @notice Pons V2's launch factory as a listing reads it: getLaunchedToken(coin) returns the 15-word static struct
///         (480 bytes) PonsV2LaunchFactory returns, with scripted faults. Etched at the stack's address (no
///         constructor; storage starts empty).
contract PonsFactoryMock {
    struct L {
        bool exists;
        address pairToken;
        uint24 poolFee;
        int24 tickSpacing;
        uint8 phase;
        uint16 creatorTaxBps;
    }

    // 0 none, 1 revert, 2 a 448-byte reply, 3 a 512-byte reply, 4 a dirty pairToken word, 5 phase 9, 6 burn all gas
    uint256 public fault;
    mapping(address => L) public rec;

    function setFault(uint256 f) external {
        fault = f;
    }

    function setLaunch(address coin, bool exists, address pair, uint24 fee, int24 ts, uint8 phase, uint16 tax)
        external
    {
        rec[coin] = L(exists, pair, fee, ts, phase, tax);
    }

    function getLaunchedToken(address coin) external view {
        uint256 f = fault;
        if (f == 1) revert("pons");
        if (f == 6) {
            while (true) {}
        }
        L memory l = rec[coin];
        uint256[15] memory w;
        w[0] = uint160(coin);
        w[1] = 0xC0;
        w[2] = 0xDE;
        w[3] = 0xFEE;
        w[4] = uint160(l.pairToken);
        w[5] = 4.2 ether;
        w[6] = l.poolFee;
        w[7] = uint256(int256(l.tickSpacing));
        w[8] = l.creatorTaxBps;
        w[9] = 0;
        w[10] = l.phase;
        w[14] = l.exists ? 1 : 0;
        if (f == 4) w[4] = type(uint256).max;
        if (f == 5) w[10] = 9;
        uint256 size = f == 2 ? 448 : f == 3 ? 512 : 480;
        assembly {
            return(w, size)
        }
    }
}

/// @notice The Pons V2 meme hook's launches(poolId): the 13-word static tuple (416 bytes) a public struct getter
///         returns, and its factory() (the stack's own factory unless overridden), each with scripted faults.
contract PonsHookMock {
    struct H {
        bool registered;
        address memecoin;
        address quoteToken;
        uint16 creatorTaxBps;
        uint16 hookFeeBps;
    }

    // 0 none, 1 revert, 2 a 384-byte reply, 3 a dirty hookFeeBps word
    uint256 public fault;
    mapping(bytes32 => H) public reg;
    // factory(): the stack's own factory unless overridden (C3a C3: the owner's setFactory)
    address public factoryOverride;
    // factory() faults: 0 none, 1 revert, 2 a 64-byte reply, 3 a dirty word
    uint256 public factoryFault;

    function setFault(uint256 f) external {
        fault = f;
    }

    function setFactory(address f) external {
        factoryOverride = f;
    }

    function setFactoryFault(uint256 f) external {
        factoryFault = f;
    }

    function factory() external view returns (address) {
        uint256 f = factoryFault;
        if (f == 1) revert("hook");
        address a = factoryOverride;
        if (a == address(0)) a = address(this) == PonsV2.HOOK_A ? PonsV2.FACTORY_A : PonsV2.FACTORY_B;
        if (f == 2) {
            assembly {
                mstore(0x00, a)
                mstore(0x20, 0)
                return(0x00, 0x40)
            }
        }
        if (f == 3) {
            assembly {
                mstore(0x00, or(a, shl(160, 1)))
                return(0x00, 0x20)
            }
        }
        return a;
    }

    function setLaunch(bytes32 poolId, bool registered, address coin, address quote, uint16 tax, uint16 hookFee)
        external
    {
        reg[poolId] = H(registered, coin, quote, tax, hookFee);
    }

    function launches(bytes32 poolId) external view {
        uint256 f = fault;
        if (f == 1) revert("hook");
        H memory h = reg[poolId];
        uint256[13] memory w;
        w[0] = h.registered ? 1 : 0;
        w[1] = 0;
        w[2] = uint160(h.memecoin);
        w[3] = uint160(h.quoteToken);
        w[7] = h.creatorTaxBps;
        w[10] = h.hookFeeBps;
        w[11] = 300;
        if (f == 3) w[10] = 1 << 20;
        uint256 size = f == 2 ? 384 : 416;
        assembly {
            return(w, size)
        }
    }
}

/// @notice Etches the Pons mocks at both stacks' constant addresses.
library PonsMocks {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function install() internal {
        VM.etch(PonsV2.FACTORY_A, type(PonsFactoryMock).runtimeCode);
        VM.etch(PonsV2.FACTORY_B, type(PonsFactoryMock).runtimeCode);
        VM.etch(PonsV2.HOOK_A, type(PonsHookMock).runtimeCode);
        VM.etch(PonsV2.HOOK_B, type(PonsHookMock).runtimeCode);
    }

    function factory(uint256 i) internal pure returns (PonsFactoryMock) {
        return PonsFactoryMock(i == 0 ? PonsV2.FACTORY_A : PonsV2.FACTORY_B);
    }

    function hook(uint256 i) internal pure returns (PonsHookMock) {
        return PonsHookMock(i == 0 ? PonsV2.HOOK_A : PonsV2.HOOK_B);
    }
}
