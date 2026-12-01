// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IPoolManagerMin, PoolKey} from "../../src/interfaces/IV4.sol";
import {ElysiumAddresses} from "../utils/ElysiumAddresses.sol";

/// Montra's registry: its contracts by ASCII key (right-padded), and its launch hooks.
interface IMontraRegistry {
    function get(bytes32 key) external view returns (address);
    function hooks() external view returns (address[] memory);
}

/// Montra's lens (the registry's `lens`): a pool as Montra's own app reads it (Montra's published ABI).
interface IMontraLens {
    struct Config {
        uint24 totalFeePips;
        uint24 lpFeePips;
        uint24 protocolFeePips;
        bool exists;
        bool quoteIsCurrency0;
        bool liquiditySealed;
        bool seeded;
        bool feeLocked;
        uint40 earlyBuyFeeUntil;
        int24 graduationTick;
        int24 lpLineTick;
        uint8 stage;
        uint32 lpCrossedAt;
        uint16 lpHeldSeconds;
        uint24 totalFeeMinPips;
        uint24 totalFeeMaxPips;
        address liquidityPolicy;
        int24 seedTickLower;
        int24 seedTickUpper;
        uint24 earlyBuyFeeStartPips;
        uint32 earlyBuyFeeWindow;
        uint128 seedLiquidity;
        address recipient;
    }

    struct PoolView {
        PoolKey key;
        Config config;
        uint160 sqrtPriceX96;
        int24 tick;
        uint24 poolLpFee;
        uint128 activeLiquidity;
        uint24 totalFee;
        uint24 lpFee;
        uint24 protocolFee;
        uint24 creatorFee;
        uint256 effectiveTotalFee;
        uint24 buyFee;
        uint256 buyEffectiveTotalFee;
        uint24 coreProtocolFeeZeroForOne;
        uint24 coreProtocolFeeOneForZero;
        uint256 pendingCreator;
        uint256 tab;
        uint256 harvestableQuote;
        uint256 harvestableToken;
        uint256 pendingProtocol;
        uint256 graduationProgressBps;
        uint256 lpLineProgressBps;
        uint256 lpLineHeldSeconds;
        uint256 lpLineHoldSeconds;
    }

    function poolView(address hook, bytes32 poolId) external view returns (PoolView memory);
}

/// Live, on a fork of Elysium mainnet: Montra's PoolManager keeps each pool's state where the burn's price path proves
/// it. Pool.State sits at keccak256(poolId, 6), the pools mapping's slot on Robinhood Chain too: its slot0 word (sqrtP,
/// tick, protocol fee, LP fee) and its liquidity three words on are exactly what Montra's own lens reads for the pool.
/// Checked at the second ElysiumFixtures.t.sol replays offline (the slot0 its recorded proof posts through V4StateRoots
/// and V4PoolOracle is the lens's), and live on the pools Montra's hook charged fees on lately.
/// Needs the network: FORK=1 forge test --match-path test/fork/ElysiumPoolsSlot.t.sol, with ELYSIUM_RPC_URL or else
/// Kinetiq's public endpoint (an archive endpoint, as the recorded second needs; shared and rate-limited: if it refuses
/// calls, set ELYSIUM_RPC_URL to a provider's archive endpoint). ELYSIUM_MONTRA_POOL adds a pool of your choice.
contract ElysiumPoolsSlotForkTest is Test {
    uint256 internal constant POOLS_SLOT = 6;
    /// Pool.State: slot0, feeGrowthGlobal0X128, feeGrowthGlobal1X128, then liquidity.
    uint256 internal constant LIQUIDITY_OFFSET = 3;
    uint256 internal constant HEAD_LAG = 40;
    /// The live test's look-back for the hook's FeeAccrued logs, and the most pools it checks from them.
    uint256 internal constant LOG_SPAN = 2_000;
    uint256 internal constant MAX_POOLS = 6;
    bytes32 internal constant FEE_ACCRUED = keccak256("FeeAccrued(bytes32,bool,int256,uint256,uint256)");
    /// The registry's keys: ASCII, right-padded.
    bytes32 internal constant KEY_POOL_MANAGER = "poolManager";
    bytes32 internal constant KEY_LENS = "lens";
    string internal constant FIXTURE = "test/fixtures/proofs/elysium/11708151.json";

    string internal url;

    function setUp() public {
        if (!vm.envOr("FORK", false)) {
            vm.skip(true, "needs the network: set FORK=1 (ELYSIUM_RPC_URL, else Kinetiq's public endpoint)");
        }
        url = ElysiumAddresses.rpcUrl();
    }

    /// At the recorded second, the slot0 the fixture's proof carries (ElysiumFixtures.t.sol posts it through
    /// V4StateRoots and V4PoolOracle) is the word at keccak256(poolId, 6), and it is what Montra's lens read then.
    function test_theRecordedProofsSlot0IsWhatMontrasLensRead() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(FIXTURE);
        vm.createSelectFork(url, vm.parseJsonUint(json, ".block.number"));
        assertEq(block.chainid, ElysiumAddresses.CHAIN_ID);
        assertEq(vm.parseJsonAddress(json, ".poolManager.address"), ElysiumAddresses.POOL_MANAGER);
        bytes32 id = vm.parseJsonBytes32(json, ".pool.poolId");
        assertEq(vm.parseJsonAddress(json, ".pool.key.hooks"), ElysiumAddresses.MONTRA_HOOK);
        IMontraLens.PoolView memory v = _checkPool(id);
        assertEq(v.sqrtPriceX96, vm.parseJsonUint(json, ".pool.sqrtPriceX96"), "the recorded proof's sqrtP");
        assertEq(v.tick, vm.parseJsonInt(json, ".pool.tick"), "the recorded proof's tick");
    }

    /// Now: the registry names the PoolManager and the hook, and every pool the hook charged fees on in the last 2,000
    /// blocks (at most six, plus ELYSIUM_MONTRA_POOL when set) keeps its state at keccak256(poolId, 6).
    function test_livePoolsKeepTheirStateAtThePoolsSlot() public {
        uint256 head = _uint(vm.rpc(url, "eth_blockNumber", "[]")) - HEAD_LAG;
        vm.createSelectFork(url, head);
        assertEq(block.chainid, ElysiumAddresses.CHAIN_ID);
        bytes32[] memory topics = new bytes32[](1);
        topics[0] = FEE_ACCRUED;
        Vm.EthGetLogs[] memory logs = vm.eth_getLogs(head - LOG_SPAN, head, ElysiumAddresses.MONTRA_HOOK, topics);
        bytes32[] memory ids = new bytes32[](MAX_POOLS + 1);
        uint256 count;
        bytes32 extra = vm.envOr("ELYSIUM_MONTRA_POOL", bytes32(0));
        if (extra != 0) ids[count++] = extra;
        uint256 cap = count + MAX_POOLS;
        for (uint256 i; i < logs.length && count < cap; ++i) {
            bytes32 id = logs[i].topics[1];
            bool seen;
            for (uint256 j; j < count; ++j) {
                if (ids[j] == id) seen = true;
            }
            if (!seen) ids[count++] = id;
        }
        assertGt(count, 0, "a pool traded through Montra's hook in the last 2,000 blocks");
        emit log_named_uint("fork block", head);
        for (uint256 i; i < count; ++i) {
            IMontraLens.PoolView memory v = _checkPool(ids[i]);
            emit log_named_bytes32("pool", ids[i]);
            emit log_named_int("  tick", v.tick);
            emit log_named_uint("  active liquidity", v.activeLiquidity);
        }
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// Montra's registry names the PoolManager and the hook; the pool's key hashes to its id and names the hook; and the
    /// lens reads exactly the pool's words at the pools slot. Returns the lens's view.
    function _checkPool(bytes32 id) internal view returns (IMontraLens.PoolView memory v) {
        IMontraRegistry registry = IMontraRegistry(ElysiumAddresses.MONTRA_REGISTRY);
        assertEq(registry.get(KEY_POOL_MANAGER), ElysiumAddresses.POOL_MANAGER, "the registry's PoolManager");
        address[] memory hooks = registry.hooks();
        bool known;
        for (uint256 i; i < hooks.length; ++i) {
            if (hooks[i] == ElysiumAddresses.MONTRA_HOOK) known = true;
        }
        assertTrue(known, "the registry names the launch hook");
        address lens = registry.get(KEY_LENS);
        assertGt(lens.code.length, 0, "the registry's lens");
        v = IMontraLens(lens).poolView(ElysiumAddresses.MONTRA_HOOK, id);
        assertEq(keccak256(abi.encode(v.key)), id, "the lens's key hashes to the pool id");
        assertEq(v.key.hooks, ElysiumAddresses.MONTRA_HOOK);

        uint256 base = uint256(keccak256(abi.encode(id, POOLS_SLOT)));
        uint256 slot0 = uint256(IPoolManagerMin(ElysiumAddresses.POOL_MANAGER).extsload(bytes32(base)));
        assertGt(slot0, 0, "an initialized pool");
        // slot0's fields (v4's Slot0 layout): sqrtPriceX96 in bits 0-159, tick in 160-183, the protocol fee in
        // 184-207 (zeroForOne in its low 12 bits, oneForZero in its high 12), the LP fee in 208-231
        // casting to 'uint160' and 'uint24' is intended: each takes its own bits of the slot0 word
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(uint160(slot0), v.sqrtPriceX96, "sqrtPriceX96");
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(int24(uint24(slot0 >> 160)), v.tick, "tick");
        // forge-lint: disable-next-line(unsafe-typecast)
        uint24 protocolFee = uint24(slot0 >> 184);
        assertEq(protocolFee & 0xfff, v.coreProtocolFeeZeroForOne, "protocol fee, zeroForOne");
        assertEq(protocolFee >> 12, v.coreProtocolFeeOneForZero, "protocol fee, oneForZero");
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(uint24(slot0 >> 208), v.poolLpFee, "LP fee");
        uint256 liquidity =
            uint256(IPoolManagerMin(ElysiumAddresses.POOL_MANAGER).extsload(bytes32(base + LIQUIDITY_OFFSET)));
        assertEq(liquidity, v.activeLiquidity, "active liquidity");
    }

    function _uint(bytes memory data) internal pure returns (uint256 out) {
        for (uint256 i; i < data.length; ++i) {
            out = (out << 8) | uint8(data[i]);
        }
    }
}
