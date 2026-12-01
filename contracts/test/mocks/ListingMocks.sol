// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {V3PoolMock} from "./V3PoolMock.sol";
import {MockAggregator, MockChainlinkProxy} from "./MockChainlinkProxy.sol";

/// @notice A token whose every view is scripted per selector: symbol(), liquidityPool(), uid(), asset(), underlying(),
///         UNDERLYING_ASSET_ADDRESS() and anything else the listing rules probe. An unscripted selector reverts with
///         no data, as a missing function does.
contract ProbeTokenMock {
    enum Mode {
        // revert with empty data (the function does not exist)
        Missing,
        // return `data` as is
        Raw,
        // revert with a reason
        Revert,
        // burn every unit of gas it is given
        BurnGas
    }

    struct Reply {
        Mode mode;
        bytes data;
    }

    mapping(bytes4 selector => Reply) internal _replies;

    /// @notice Answer `selector` with one ABI word.
    function setWord(bytes4 selector, uint256 word) external {
        _replies[selector] = Reply({mode: Mode.Raw, data: abi.encode(word)});
    }

    function setAddress(bytes4 selector, address a) external {
        _replies[selector] = Reply({mode: Mode.Raw, data: abi.encode(a)});
    }

    /// @notice Answer `selector` with these exact return bytes.
    function setRaw(bytes4 selector, bytes calldata data) external {
        _replies[selector] = Reply({mode: Mode.Raw, data: data});
    }

    /// @notice Answer symbol() with an ABI-encoded string.
    function setSymbol(string calldata s) external {
        _replies[bytes4(keccak256("symbol()"))] = Reply({mode: Mode.Raw, data: abi.encode(s)});
    }

    function setMode(bytes4 selector, Mode m) external {
        _replies[selector].mode = m;
    }

    fallback(bytes calldata) external returns (bytes memory) {
        Reply storage r = _replies[msg.sig];
        Mode m = r.mode;
        if (m == Mode.Missing) revert();
        if (m == Mode.Revert) revert("scripted");
        if (m == Mode.BurnGas) {
            while (true) {}
        }
        return r.data;
    }
}

/// @notice The Uniswap V3 factory's getPool as a symmetric table, plus createPool deploying a V3PoolMock.
contract V3FactoryMock {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;

    function setPool(address a, address b, uint24 fee, address pool) public {
        getPool[a][b][fee] = pool;
        getPool[b][a][fee] = pool;
    }

    function createPool(address a, address b, uint24 fee, int24 tick) external returns (address pool) {
        pool = address(new V3PoolMock(tick));
        setPool(a, b, fee, pool);
    }
}

/// @notice Robinhood's StockFactory: tokenAddress(uid) from a table, or a scripted fault.
contract StockFactoryMock {
    enum Fault {
        None,
        Revert,
        // a 16-byte reply
        Short,
        // a word with its high 96 bits set
        Dirty,
        BurnGas
    }

    mapping(bytes32 uid => address token) internal _tokens;
    Fault public fault;

    function setToken(bytes32 uid, address token) external {
        _tokens[uid] = token;
    }

    function setFault(Fault f) external {
        fault = f;
    }

    function tokenAddress(bytes32 uid) external view returns (address) {
        Fault f = fault;
        if (f == Fault.Revert) revert("stock");
        if (f == Fault.BurnGas) {
            while (true) {}
        }
        if (f == Fault.Short) {
            assembly {
                mstore(0, 1)
                return(0, 16)
            }
        }
        if (f == Fault.Dirty) {
            address t = _tokens[uid];
            assembly {
                mstore(0, or(shl(160, 1), t))
                return(0, 32)
            }
        }
        return _tokens[uid];
    }
}

/// @notice A Chainlink SimpleWriteAccessController: checkEnabled() only.
contract AccessControllerMock {
    bool public checkEnabled;

    constructor(bool enabled) {
        checkEnabled = enabled;
    }

    function setCheckEnabled(bool enabled) external {
        checkEnabled = enabled;
    }
}

/// @notice A DualAggregator with its round-request gate (V2F-14).
contract RequestableAggregatorMock is MockAggregator {
    address public requesterAccessController;
    bool public requesterReverts;

    constructor(uint8 decimals_, address controller) MockAggregator(decimals_) {
        requesterAccessController = controller;
    }

    function setRequester(address controller, bool reverts) external {
        requesterAccessController = controller;
        requesterReverts = reverts;
    }

    function getRequesterAccessController() external view returns (address) {
        require(!requesterReverts, "no requester gate");
        return requesterAccessController;
    }
}

/// @notice EACAggregatorProxy v6 with its administrative views (V2F-09): owner(), aggregator() (the current phase's
///         aggregator unless overridden), proposedAggregator() and accessController().
contract EACProxyMock is MockChainlinkProxy {
    address public owner;
    address public proposedAggregator;
    address public accessController;
    address internal _aggregatorOverride;
    bool internal _overridden;

    constructor(address owner_) {
        owner = owner_;
    }

    function setOwner(address o) external {
        owner = o;
    }

    function setProposedAggregator(address a) external {
        proposedAggregator = a;
    }

    function setAccessController(address a) external {
        accessController = a;
    }

    function overrideAggregator(address a) external {
        _aggregatorOverride = a;
        _overridden = true;
    }

    function aggregator() external view returns (address) {
        return _overridden ? _aggregatorOverride : _aggregators[_phaseId];
    }
}
