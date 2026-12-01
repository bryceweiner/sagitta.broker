// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice The two Registry reads a Market makes (core.md v2 §1.2): `mintGate` (commitMint, donate) and `isRetired`
///         (retire). Each can be closed, set or made to fail, so tests can show which Market paths read it and
///         that none of the exit paths do.
contract MockRegistry {
    enum GateFault {
        None,
        // reverts
        Revert,
        // a 32-byte reply
        Short,
        // a flag word of 2
        BadFlag,
        // burns all the gas it is given
        BurnGas
    }

    uint256 public minMint = 1e15;
    mapping(address => bool) public closed;
    mapping(address => bool) public retired;
    GateFault public gateFault;
    bool public retiredReverts;

    function setMinMint(uint256 m) external {
        minMint = m;
    }

    /// @notice Closes (pauses) or reopens one market's mint gate.
    function setClosed(address market, bool c) external {
        closed[market] = c;
    }

    function setRetired(address market, bool r) external {
        retired[market] = r;
    }

    function setGateFault(GateFault f) external {
        gateFault = f;
    }

    function setRetiredReverts(bool r) external {
        retiredReverts = r;
    }

    function mintGate(address market) external view returns (bool open, uint256 min) {
        GateFault f = gateFault;
        if (f == GateFault.Revert) revert("gate");
        if (f == GateFault.BurnGas) {
            while (true) {}
        }
        if (f == GateFault.Short) {
            assembly {
                mstore(0, 1)
                return(0, 32)
            }
        }
        if (f == GateFault.BadFlag) {
            uint256 m = minMint;
            assembly {
                mstore(0, 2)
                mstore(32, m)
                return(0, 64)
            }
        }
        return (!closed[market], minMint);
    }

    function isRetired(address market) external view returns (bool) {
        require(!retiredReverts, "retired");
        return retired[market];
    }
}

/// @notice The BurnVault's receiving side: it accepts collectFees() and counts what arrived.
contract MockBurnVault {
    uint256 public received;

    receive() external payable {
        received += msg.value;
    }
}

/// @notice An ETH recipient that refuses every push, or burns its stipend, or reads a market view mid-call.
contract HostileReceiver {
    enum Mode {
        Accept,
        Revert,
        BurnGas,
        // staticcalls pots(), and requires it to succeed
        ReadView,
        // calls poke(), and requires it to succeed
        Reenter
    }

    Mode public mode;
    address public market;
    uint256 public received;

    function setMode(Mode m, address market_) external {
        mode = m;
        market = market_;
    }

    receive() external payable {
        Mode m = mode;
        if (m == Mode.Revert) revert("no");
        if (m == Mode.BurnGas) {
            while (true) {}
        }
        if (m == Mode.ReadView) {
            (bool ok,) = market.staticcall(abi.encodeWithSignature("pots()"));
            require(ok, "view reverted");
        }
        if (m == Mode.Reenter) {
            (bool ok,) = market.call(abi.encodeWithSignature("poke()"));
            require(ok, "reentry reverted");
        }
        received += msg.value;
    }

    /// @notice Lets the receiver act as a holder: forwards any call (commits, claims) to `target`.
    function forward(address target, uint256 value, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }
}

/// @notice WETH9's deposit-on-receive: receive() credits msg.sender. A push into it "succeeds", but the ETH becomes
///         WETH owned by the sender, which a market cannot move: the reason WETH is never a payee (fix round).
contract WethMock {
    mapping(address => uint256) public balanceOf;

    receive() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }
}
