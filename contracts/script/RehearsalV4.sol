// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IPoolManagerMin, IUnlockCallback, PoolKey} from "../src/interfaces/IV4.sol";

/// @notice Rehearsal only: the hash source V4StateRoots reads at 0x64, installed with anvil_setCode by
///         scripts/lib/fork-proof.ts for E9's launch rehearsal on an anvil fork of Elysium
///         (services/box/scripts/rehearse-elysium.ts, whose burn proves its grid readings through it) and for the
///         dormant chain-4663 scripts. Anvil has no Arbitrum precompiles (0x64 holds the byte 0xfe on
///         a fork), and in fork mode it writes a zero state root into the headers of the blocks it mines, so a proof
///         fetched from it cannot verify against its own header. The rehearsal's prover (scripts/rehearse-v4.ts)
///         therefore takes anvil's eth_getProof for the block, rebuilds the block's header with the root of anvil's
///         own account trie (the first node of the account proof) and the child's header with that header's hash as
///         its parent, and certifies the child's hash here. V4StateRoots then checks everything else exactly as on
///         the chain: the RLP widths, the parent link, the last block of the second, the hash, both trie walks and the
///         slot0 word.
/// @dev Mirrors ArbSys's two reads: arbBlockNumber() is the block being executed, arbBlockHash(n) serves
///      [current - 256, current - 1] and reverts otherwise. A certified hash wins over blockhash(n). No constructor
///      (anvil_setCode runs none) and no owner: anyone certifies, which is right for a local fork and nothing else.
///      Never deployed to a real network.
contract ForkHashSource {
    error InvalidBlockNumber(uint256 requested, uint256 current);

    event Certified(uint256 indexed blockNumber, bytes32 blockHash);

    mapping(uint256 blockNumber => bytes32) public certified;

    function arbBlockNumber() external view returns (uint256) {
        return block.number;
    }

    function arbBlockHash(uint256 n) external view returns (bytes32 h) {
        if (n >= block.number || n + 256 < block.number) revert InvalidBlockNumber(n, block.number);
        h = certified[n];
        if (h == 0) h = blockhash(n);
    }

    function certify(uint256 n, bytes32 h) external {
        certified[n] = h;
        emit Certified(n, h);
    }
}

/// @dev The one token call the swapper makes.
interface IERC20Transfer {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @notice Rehearsal only: exact-input swaps on a native-ETH Uniswap v4 pool through the real PoolManager (its hook
///         included), so the rehearsal's v4 readings have real price moves to prove. `buy` spends msg.value of ETH
///         for the token and sends it to `to`; `sell` spends `amount` of the token this contract holds for ETH.
contract RehearsalV4Swapper is IUnlockCallback {
    uint160 internal constant MIN_SQRT_PRICE = 4_295_128_739;
    uint160 internal constant MAX_SQRT_PRICE = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    // slither-disable-next-line naming-convention
    IPoolManagerMin internal immutable POOL_MANAGER;

    constructor(address poolManager_) {
        POOL_MANAGER = IPoolManagerMin(poolManager_);
    }

    /// @notice msg.value of ETH for the token, to `to`.
    function buy(PoolKey calldata key, address to) external payable returns (uint256 out) {
        out = abi.decode(POOL_MANAGER.unlock(abi.encode(key, true, msg.value, to)), (uint256));
    }

    /// @notice `amount` of the token (held here) for ETH, to `to`.
    function sell(PoolKey calldata key, uint256 amount, address to) external returns (uint256 out) {
        out = abi.decode(POOL_MANAGER.unlock(abi.encode(key, false, amount, to)), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(POOL_MANAGER), "only the PoolManager");
        (PoolKey memory key, bool zeroForOne, uint256 amountIn, address to) =
            abi.decode(data, (PoolKey, bool, uint256, address));
        int256 d = POOL_MANAGER.swap(
            key,
            IPoolManagerMin.SwapParams({
                zeroForOne: zeroForOne,
                // casting is safe: a rehearsal swap is far below 2^127
                // forge-lint: disable-next-line(unsafe-typecast)
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE + 1 : MAX_SQRT_PRICE - 1
            }),
            ""
        );
        int256 a0 = d >> 128;
        // casting to 'int128' takes the lower 128 bits on purpose: amount1
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 a1 = int128(d);
        uint256 out;
        if (zeroForOne) {
            POOL_MANAGER.sync(address(0));
            // casting is safe: the swap owes a nonnegative amount of each side it pays
            // forge-lint: disable-next-line(unsafe-typecast)
            POOL_MANAGER.settle{value: uint256(-a0)}();
            // forge-lint: disable-next-line(unsafe-typecast)
            out = uint256(a1);
            POOL_MANAGER.take(key.currency1, to, out);
        } else {
            POOL_MANAGER.sync(key.currency1);
            // forge-lint: disable-next-line(unsafe-typecast)
            require(IERC20Transfer(key.currency1).transfer(address(POOL_MANAGER), uint256(-a1)), "pay");
            POOL_MANAGER.settle();
            // forge-lint: disable-next-line(unsafe-typecast)
            out = uint256(a0);
            POOL_MANAGER.take(address(0), to, out);
        }
        return abi.encode(out);
    }

    receive() external payable {}
}
