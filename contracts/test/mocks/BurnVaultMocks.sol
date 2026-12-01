// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ERC20} from "solady/tokens/ERC20.sol";
import {IBurnVault} from "../../src/interfaces/IBurnVault.sol";

/// @notice The burn token ($Sagitta stands in): an open-mint ERC-20, plus a test-only `shrink` that lowers any
///         balance (a rebasing token's DEAD balance can fall).
contract MockBurnToken is ERC20 {
    function name() public pure override returns (string memory) {
        return "Mock Sagitta";
    }

    function symbol() public pure override returns (string memory) {
        return "mSAG";
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function shrink(address from, uint256 amount) external {
        _burn(from, amount);
    }
}

/// @notice A token whose balanceOf replies with `size` bytes (any size but 32 is malformed), or reverts at 0.
contract MalformedBalanceToken {
    uint256 internal immutable SIZE;

    constructor(uint256 size) {
        SIZE = size;
    }

    fallback() external {
        uint256 size = SIZE;
        assembly ("memory-safe") {
            if iszero(size) { revert(0, 0) }
            mstore(0, 7)
            mstore(0x20, 7)
            return(0, size)
        }
    }
}

/// @notice A stored-data price source stand-in (IBurnPrice): `tokensFor(ethIn) = ethIn · tokensPerEth / 1e18`, with
///         failure modes for the vault's NoPrice path, and `gridReadings` answering whatever the test sets (all zeros,
///         no grid reading, by default), with its own failure modes.
contract MockPriceSource {
    enum Mode {
        Normal,
        Revert,
        Short, // a 31-byte reply
        Long, // a 64-byte reply
        Guzzle, // burns all the gas it is given
        Fixed // replies `fixedReply` whatever ethIn is
    }

    address internal _token;
    uint256 public tokensPerEth;
    Mode public mode;
    uint256 public fixedReply;
    /// When nonzero, token() replies with this raw word (e.g. a dirty address).
    uint256 public tokenWordOverride;
    /// What gridReadings replies: four tau words, then four poster words (raw, so a dirty address can be set).
    uint256[4] internal _gridTaus;
    uint256[4] internal _gridPosters;
    /// gridReadings' failure modes: Normal, Revert, Short (a 255-byte reply), Long (a 288-byte reply), Guzzle.
    Mode public gridMode;

    constructor(address token_, uint256 tokensPerEth_) {
        _token = token_;
        tokensPerEth = tokensPerEth_;
    }

    function token() external view returns (address t) {
        uint256 w = tokenWordOverride;
        if (w != 0) {
            assembly ("memory-safe") {
                mstore(0, w)
                return(0, 32)
            }
        }
        return _token;
    }

    function setToken(address token_) external {
        _token = token_;
    }

    function setTokensPerEth(uint256 tokensPerEth_) external {
        tokensPerEth = tokensPerEth_;
    }

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function setFixedReply(uint256 reply) external {
        mode = Mode.Fixed;
        fixedReply = reply;
    }

    function setTokenWordOverride(uint256 word) external {
        tokenWordOverride = word;
    }

    /// Sets one gridReadings slot: grid second `tau` (0: unused) and its poster word (the low 160 bits an address).
    function setGridReading(uint256 i, uint256 tau, uint256 posterWord) external {
        _gridTaus[i] = tau;
        _gridPosters[i] = posterWord;
    }

    /// The four grid seconds a V4BurnPrice reads in window k (grid(k - i) at index i), all posted by `poster`.
    function setGridWindow(uint256 k, address poster) external {
        for (uint256 i; i < 4; ++i) {
            _gridTaus[i] = (k - i) * 600 - 1;
            _gridPosters[i] = uint256(uint160(poster));
        }
    }

    function clearGrid() external {
        delete _gridTaus;
        delete _gridPosters;
    }

    function setGridMode(Mode mode_) external {
        gridMode = mode_;
    }

    function gridReadings() external view returns (uint256[4] memory taus, uint256[4] memory posters) {
        Mode m = gridMode;
        if (m == Mode.Revert) revert("grid down");
        if (m == Mode.Guzzle) {
            while (true) {}
        }
        (taus, posters) = (_gridTaus, _gridPosters);
        if (m == Mode.Short || m == Mode.Long) {
            bytes memory enc = abi.encode(taus, posters, uint256(7));
            uint256 size = m == Mode.Short ? 255 : 288;
            assembly ("memory-safe") {
                return(add(enc, 0x20), size)
            }
        }
    }

    function tokensFor(uint256 ethIn) external view returns (uint256 out) {
        Mode m = mode;
        if (m == Mode.Revert) revert("price source down");
        if (m == Mode.Guzzle) {
            while (true) {}
        }
        out = m == Mode.Fixed ? fixedReply : ethIn * tokensPerEth / 1e18;
        if (m == Mode.Short || m == Mode.Long) {
            uint256 size = m == Mode.Short ? 31 : 64;
            assembly ("memory-safe") {
                mstore(0, out)
                mstore(0x20, out)
                return(0, size)
            }
        }
    }
}

/// @notice A burn-module stand-in (IBurner). By default it "swaps" at `tokensPerEth` by minting the bought tokens to
///         DEAD and keeping the ETH. Knobs cover every way a module can misbehave.
contract MockBurner {
    enum Reenter {
        None,
        Swallow, // re-enters buyAndBurn inside burn() and catches the revert
        Bubble // re-enters buyAndBurn inside burn() and lets the revert bubble
    }

    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    IBurnVault public immutable VAULT;
    MockBurnToken public immutable BURN_TOKEN;

    address public token;
    uint256 public tokensPerEth;
    /// What minOut(ethIn) replies.
    uint256 public minOutReply;
    bool public minOutReverts;
    bool public minOutShortReply;
    /// Deliver exactly the minOut the vault passes, from thin air, whatever was paid (a self-dealing module).
    bool public deliverExactlyMinOut;
    /// Tokens go here instead of DEAD.
    address public deliverTo = DEAD;
    /// Share of msg.value sent back to the vault through deposit(), in bps.
    uint256 public refundBps;
    /// Where the ETH goes after the burn (address(0): the burner keeps it).
    address public ethSink;
    /// Tokens removed from DEAD after delivering (a balance that falls).
    uint256 public shrinkDead;
    bool public burnReverts;
    Reenter public reenter;
    /// Calls burn() makes back into the vault's views, setters and deposit while the vault's lock is held.
    bool public probeVault;

    // records
    uint256 public calls;
    uint256 public lastValue;
    uint256 public lastMinOut;
    bytes public lastReentryError;
    address public seenToken;
    uint256 public seenPreviewSpend;
    bytes public seenSetterError;

    constructor(IBurnVault vault_, MockBurnToken token_, uint256 tokensPerEth_) {
        VAULT = vault_;
        BURN_TOKEN = token_;
        token = address(token_);
        tokensPerEth = tokensPerEth_;
    }

    // ───────────────────────────── knobs ─────────────────────────────

    function setToken(address token_) external {
        token = token_;
    }

    function setTokensPerEth(uint256 v) external {
        tokensPerEth = v;
    }

    function setMinOutReply(uint256 v) external {
        minOutReply = v;
    }

    function setMinOutReverts(bool v) external {
        minOutReverts = v;
    }

    function setMinOutShortReply(bool v) external {
        minOutShortReply = v;
    }

    function setDeliverExactlyMinOut(bool v) external {
        deliverExactlyMinOut = v;
    }

    function setDeliverTo(address v) external {
        deliverTo = v;
    }

    function setRefundBps(uint256 v) external {
        refundBps = v;
    }

    function setEthSink(address v) external {
        ethSink = v;
    }

    function setShrinkDead(uint256 v) external {
        shrinkDead = v;
    }

    function setBurnReverts(bool v) external {
        burnReverts = v;
    }

    function setReenter(Reenter v) external {
        reenter = v;
    }

    function setProbeVault(bool v) external {
        probeVault = v;
    }

    // ───────────────────────────── IBurner ─────────────────────────────

    function minOut(uint256) external view returns (uint256 out) {
        if (minOutReverts) revert("minOut down");
        out = minOutReply;
        if (minOutShortReply) {
            assembly ("memory-safe") {
                mstore(0, out)
                return(0, 31)
            }
        }
    }

    error BurnFailed(uint256 value);

    function burn(uint256 minOut_) external payable returns (uint256 delivered) {
        ++calls;
        lastValue = msg.value;
        lastMinOut = minOut_;
        if (burnReverts) revert BurnFailed(msg.value);
        if (reenter == Reenter.Swallow) {
            try VAULT.buyAndBurn() {
                lastReentryError = "no revert";
            } catch (bytes memory err) {
                lastReentryError = err;
            }
        } else if (reenter == Reenter.Bubble) {
            VAULT.buyAndBurn();
        }
        if (probeVault) _probe();
        delivered = deliverExactlyMinOut ? minOut_ : msg.value * tokensPerEth / 1e18;
        BURN_TOKEN.mint(deliverTo, delivered);
        if (shrinkDead > 0) BURN_TOKEN.shrink(DEAD, shrinkDead);
        uint256 refund = msg.value * refundBps / 10_000;
        if (refund > 0) VAULT.deposit{value: refund}();
        if (ethSink != address(0) && address(this).balance > 0) {
            (bool ok,) = ethSink.call{value: address(this).balance}("");
            require(ok, "sink refused");
        }
    }

    function _probe() internal {
        seenToken = VAULT.token();
        seenPreviewSpend = VAULT.previewSpend();
        VAULT.totals();
        VAULT.lastBurnAt();
        try VAULT.setMaxSpend(0) {
            seenSetterError = "no revert";
        } catch (bytes memory err) {
            seenSetterError = err;
        }
    }

    receive() external payable {}
}

/// @notice A timelock stand-in that forwards any call when asked, so a test can make the timelock call a setter in the
///         middle of a burn.
contract ForwardingTimelock {
    function forward(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }
}

/// @notice A burner whose burn() makes the timelock call a vault setter mid-burn; the setter must hit the lock.
contract TimelockPokingBurner {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address internal immutable TOKEN;
    ForwardingTimelock internal immutable TIMELOCK;
    address internal immutable VAULT;
    bytes public setterError;

    constructor(address token_, ForwardingTimelock timelock_, address vault_) {
        TOKEN = token_;
        TIMELOCK = timelock_;
        VAULT = vault_;
    }

    function token() external view returns (address) {
        return TOKEN;
    }

    function minOut(uint256) external pure returns (uint256) {
        return 0;
    }

    function burn(uint256 minOut_) external payable returns (uint256) {
        try TIMELOCK.forward(VAULT, abi.encodeCall(IBurnVault.setMaxSpend, (1))) {
            setterError = "no revert";
        } catch (bytes memory err) {
            setterError = err;
        }
        MockBurnToken(TOKEN).mint(DEAD, minOut_);
        return minOut_;
    }
}
