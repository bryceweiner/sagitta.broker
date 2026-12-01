// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IPoolManagerMin, IUnlockCallback, PoolKey} from "../../src/interfaces/IV4.sol";
import {ElysiumAddresses} from "../utils/ElysiumAddresses.sol";

interface IMontraHook {
    function poolKey(bytes32 poolId) external view returns (PoolKey memory);
    function currentBuyFeeRate(bytes32 poolId) external view returns (uint256);
}

/// Buys a Montra coin the way V4Burner does: one exact-input zeroForOne swap of native HYPE inside the PoolManager's
/// unlock, with a price limit and empty hookData, then sync, settle and take of the whole output to DEAD. Unlike
/// V4Burner it reports a partial fill instead of reverting, so the test can see one.
contract MontraBuyer is IUnlockCallback {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    IPoolManagerMin internal immutable PM;
    PoolKey internal key;

    constructor(address pm) {
        PM = IPoolManagerMin(pm);
    }

    function buy(PoolKey calldata k, uint160 limit) external payable returns (int256 amount0, uint256 out) {
        key = k;
        (amount0, out) = abi.decode(PM.unlock(abi.encode(msg.value, limit)), (int256, uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(PM), "only the PoolManager");
        (uint256 ethIn, uint160 limit) = abi.decode(data, (uint256, uint160));
        int256 d = PM.swap(
            key,
            // forge-lint: disable-next-line(unsafe-typecast)
            IPoolManagerMin.SwapParams({zeroForOne: true, amountSpecified: -int256(ethIn), sqrtPriceLimitX96: limit}),
            ""
        );
        int256 amount0 = d >> 128;
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 amount1 = int128(d);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 paid = uint256(-amount0);
        PM.sync(address(0));
        PM.settle{value: paid}();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 out = amount1 > 0 ? uint256(amount1) : 0;
        if (out > 0) PM.take(key.currency1, DEAD, out);
        return abi.encode(amount0, out);
    }

    receive() external payable {}
}

/// Live, on a fork of Elysium mainnet: what V4Burner relies on when it buys $SAGITTA on its Montra pool. Montra's hook
/// takes its fee on the HYPE leg (beforeSwap returns a delta), so these check that a contract's direct swap with empty
/// hookData is accepted, that an exact-input buy still debits exactly the HYPE specified, that the whole output reaches
/// DEAD, how much of the input the hook keeps against currentBuyFeeRate (in pips), and what a price limit does.
/// Needs the network: FORK=1 forge test --match-path test/fork/ElysiumMontra.t.sol, with ELYSIUM_RPC_URL or else
/// Kinetiq's public endpoint (shared and rate-limited: if it refuses calls, set ELYSIUM_RPC_URL to a provider's). The
/// pool is ELYSIUM_MONTRA_POOL, else a graduated HYPE pool recorded on 2026-11-27.
contract ElysiumMontraForkTest is Test {
    address internal constant PM = ElysiumAddresses.POOL_MANAGER;
    address internal constant HOOK = ElysiumAddresses.MONTRA_HOOK;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    bytes32 internal constant DEFAULT_POOL = 0x24063109d94aeb152bf89c14a6f5a2e98a4a8b7e3270f6fc012692f77065169f;
    uint256 internal constant POOLS_SLOT = 6;
    uint160 internal constant MIN_SQRT_PRICE = 4_295_128_739;
    bytes32 internal constant SWAP = keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");
    /// v4-core's WrappedError(address,bytes4,bytes,bytes), the hook's afterSwap selector and its PartialFillRejected().
    bytes4 internal constant WRAPPED_ERROR = 0x90bfb865;
    bytes4 internal constant AFTER_SWAP = 0xb47b2fb1;
    bytes4 internal constant PARTIAL_FILL_REJECTED = 0xa1b44d46;

    bytes32 internal id;
    PoolKey internal key;
    MontraBuyer internal buyer;

    function setUp() public {
        if (!vm.envOr("FORK", false)) {
            vm.skip(true, "needs the network: set FORK=1 (ELYSIUM_RPC_URL, else Kinetiq's public endpoint)");
        }
        vm.createSelectFork(ElysiumAddresses.rpcUrl());
        assertEq(block.chainid, ElysiumAddresses.CHAIN_ID);
        id = vm.envOr("ELYSIUM_MONTRA_POOL", DEFAULT_POOL);
        key = IMontraHook(HOOK).poolKey(id);
        assertEq(keccak256(abi.encode(key)), id);
        assertEq(key.currency0, address(0), "quoted in native HYPE");
        buyer = new MontraBuyer(PM);
        vm.deal(address(this), 100 ether);
    }

    function _sqrtP() internal view returns (uint160) {
        return uint160(uint256(IPoolManagerMin(PM).extsload(keccak256(abi.encode(id, POOLS_SLOT)))));
    }

    /// The swap's input that reached the pool, from the PoolManager's Swap event (the pool's own delta, before the hook's).
    function _poolInput(Vm.Log[] memory logs) internal pure returns (uint256 input, uint24 lpFee) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != SWAP) continue;
            (int128 a0,,,,, uint24 fee) = abi.decode(logs[i].data, (int128, int128, uint160, uint128, int24, uint24));
            // forge-lint: disable-next-line(unsafe-typecast)
            return (uint256(uint128(a0 < 0 ? -a0 : a0)), fee);
        }
        revert("no Swap event");
    }

    function test_directExactInputBuyDebitsExactlyTheInput() public {
        uint256 ethIn = 0.05 ether;
        uint160 before = _sqrtP();
        uint256 deadBefore = _balance(key.currency1, DEAD);
        vm.recordLogs();
        (int256 amount0, uint256 out) = buyer.buy{value: ethIn}(key, MIN_SQRT_PRICE + 1);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(amount0, -int256(ethIn), "the caller pays exactly the HYPE specified: the hook's fee is inside it");
        assertGt(out, 0);
        assertEq(_balance(key.currency1, DEAD) - deadBefore, out, "the whole output reaches DEAD");
        assertLt(_sqrtP(), before, "a buy lowers sqrtP (HYPE is currency0)");
        (uint256 input, uint24 lpFee) = _poolInput(logs);
        uint256 rate = IMontraHook(HOOK).currentBuyFeeRate(id);
        uint256 hookPips = (ethIn - input) * 1e6 / ethIn;
        emit log_named_uint("currentBuyFeeRate (pips)", rate);
        emit log_named_uint("hook's take of the input (pips)", hookPips);
        emit log_named_uint("LP fee the pool charged (pips)", lpFee);
        // the hook keeps the total less the LP part, and the pool charges the LP part in the swap itself
        assertApproxEqAbs(hookPips + lpFee, rate, 2, "hook's take + the LP fee = the buy fee rate");
    }

    /// A buy that would cross its price limit is refused whole by the hook (afterSwap: PartialFillRejected), where a
    /// plain v4 pool would fill part of it. Either way V4Burner burns nothing that window and its move cap holds.
    function test_aPriceLimitHitIsRefusedWhole() public {
        uint160 limit = uint160(uint256(_sqrtP()) * 9_999 / 10_000);
        try buyer.buy{value: 50 ether}(key, limit) {
            assertTrue(false, "a buy that crosses its limit must not fill");
        } catch (bytes memory reason) {
            // casting to 'bytes4' is intended: the revert's selector
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(reason), WRAPPED_ERROR, "the PoolManager wraps the hook's revert");
            (address target, bytes4 hookCall, bytes memory inner,) =
                abi.decode(_tail(reason), (address, bytes4, bytes, bytes));
            assertEq(target, HOOK);
            assertEq(hookCall, AFTER_SWAP);
            // casting to 'bytes4' is intended: the hook's error selector
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(inner), PARTIAL_FILL_REJECTED);
        }
    }

    /// `b` without its first four bytes (a revert's selector).
    function _tail(bytes memory b) internal pure returns (bytes memory t) {
        t = new bytes(b.length - 4);
        for (uint256 i; i < t.length; ++i) {
            t[i] = b[i + 4];
        }
    }

    function _balance(address token, address who) internal view returns (uint256) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature("balanceOf(address)", who));
        require(ok && r.length == 32, "balanceOf");
        return abi.decode(r, (uint256));
    }
}
