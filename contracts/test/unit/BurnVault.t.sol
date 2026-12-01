// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {BurnVault} from "../../src/core/BurnVault.sol";
import {BurnMath} from "../../src/core/lib/BurnMath.sol";
import {IBurnVault} from "../../src/interfaces/IBurnVault.sol";
import {SagittaTimelock} from "../../src/gov/SagittaTimelock.sol";
import {
    MockBurnToken,
    MalformedBalanceToken,
    MockPriceSource,
    MockBurner,
    ForwardingTimelock,
    TimelockPokingBurner
} from "../mocks/BurnVaultMocks.sol";

/// @notice Measures what a call with value costs the contract frame that makes it (GasMeter sends no value).
contract ValueGasMeter {
    function measure(address target, uint256 value, bytes calldata data) external returns (uint256 used) {
        uint256 before = gasleft();
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        used = before - gasleft();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    receive() external payable {}
}

/// @notice Measures a CREATE from a contract frame, as a deployer such as CreateX pays it: the 32,000 base, the
///         initcode, the constructor and the code deposit. (`vm.snapshotGasLastCall` ignores creations and would
///         report the last CALL instead.)
contract CreateGasMeter {
    function deploy(bytes calldata initcode) external returns (address deployed, uint256 used) {
        bytes memory code = initcode;
        uint256 before = gasleft();
        assembly ("memory-safe") {
            deployed := create(0, add(code, 0x20), mload(code))
        }
        used = before - gasleft();
        require(deployed != address(0), "create failed");
    }
}

/// @notice Sends ETH the old way: a value call with no gas of its own, so the callee runs on the 2,300-gas stipend
///         alone, as transfer() and send() do.
contract StipendSender {
    function send(address payable to, uint256 amount) external {
        (bool ok,) = to.call{value: amount, gas: 0}("");
        require(ok, "stipend send failed");
    }

    receive() external payable {}
}

/// @notice A burner that tries to claim from the vault inside burn(), then delivers minOut to DEAD.
contract ClaimingBurner {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    IBurnVault internal immutable VAULT;
    MockBurnToken internal immutable TOKEN;
    bytes public claimError;

    constructor(IBurnVault vault_, MockBurnToken token_) {
        VAULT = vault_;
        TOKEN = token_;
    }

    function token() external view returns (address) {
        return address(TOKEN);
    }

    function minOut(uint256) external pure returns (uint256) {
        return 0;
    }

    function burn(uint256 minOut_) external payable returns (uint256) {
        try VAULT.claim(address(this)) {
            claimError = "no revert";
        } catch (bytes memory err) {
            claimError = err;
        }
        TOKEN.mint(DEAD, minOut_);
        return minOut_;
    }
}

/// BurnVault (core.md §3.4, §7.2; invariant I35): each buyAndBurn spends min(5% of the balance, maxSpend) at most
/// once per 60 s through the timelocked burner, and DEAD must gain at least max(the floor, the burner's minOut); the
/// token is set once; the only ETH that leaves is a spend. The burner module itself is P4.4, so a mock stands in.
contract BurnVaultTest is Test {
    uint256 internal constant DISCOUNT = 1_500;
    uint256 internal constant CEILING = 0.1 ether;
    /// GRID_FEE: the launch proof fee.
    uint256 internal constant GRID_FEE = 1.6e14;
    /// The mocks quote and fill 1,000 tokens (18 decimals) per ETH.
    uint256 internal constant RATE = 1_000e18;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant T0 = 1_800_000_000;
    /// OutOfBounds keys.
    bytes32 internal constant KEY_TIMELOCK = "timelock";
    bytes32 internal constant KEY_CEILING = "maxSpendCeiling";
    bytes32 internal constant KEY_MAX_SPEND = "maxSpend";
    bytes32 internal constant KEY_GRID_FEE = "gridFee";
    bytes32 internal constant KEY_BOOTSTRAPPER = "bootstrapper";

    address internal safe = makeAddr("safe");
    address internal funder = makeAddr("funder");
    address internal keeper = makeAddr("keeper");
    /// The account named at construction that may apply the launch setup once (bootstrap) or seal without one.
    address internal deployer = makeAddr("deployer");
    SagittaTimelock internal timelock;
    BurnVault internal vault;
    MockBurnToken internal sag;
    MockPriceSource internal source;
    MockBurner internal burner;

    function setUp() public {
        vm.chainId(99_901);
        vm.warp(T0);
        address[] memory accounts = new address[](1);
        accounts[0] = safe;
        timelock = new SagittaTimelock(72 hours, accounts, accounts);
        vault = new BurnVault(address(timelock), DISCOUNT, CEILING, GRID_FEE, deployer);
        sag = new MockBurnToken();
        source = new MockPriceSource(address(sag), RATE);
        burner = new MockBurner(vault, sag, RATE);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Constructor, constants, storage
    // ------------------------------------------------------------------------------------------------------------

    function test_constantsAndInitialState() public view {
        assertEq(vault.MAX_SPEND_BPS(), 500);
        assertEq(vault.COOLDOWN(), 60);
        assertEq(vault.DEAD(), DEAD);
        assertEq(vault.VIEW_GAS(), 100_000);
        assertEq(vault.MIN_FLOOR_DISCOUNT_BPS(), 100);
        assertEq(vault.MAX_FLOOR_DISCOUNT_BPS(), 3_000);
        assertEq(vault.GRID_READINGS(), 4);
        assertEq(vault.MIN_GRID_FEE(), 2e13);
        assertEq(vault.MAX_GRID_FEE(), 1e15);
        assertEq(vault.CREDIT_EXPIRY(), 90 days);
        assertEq(vault.gridFee(), GRID_FEE);
        assertEq(vault.totalOwed(), 0);
        assertEq(vault.timelock(), address(timelock));
        assertEq(vault.floorDiscountBps(), DISCOUNT);
        assertEq(vault.maxSpendCeiling(), CEILING);
        assertEq(vault.token(), address(0));
        assertEq(vault.priceSource(), address(0));
        assertEq(vault.burner(), address(0));
        assertEq(vault.maxSpend(), 0);
        assertEq(vault.lastBurnAt(), 0);
        (uint256 deposited, uint256 spent, uint256 burned) = vault.totals();
        assertEq(deposited + spent + burned, 0);
        assertEq(vault.previewSpend(), 0);
    }

    function test_constructorDiscountBounds() public {
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.BadFloorDiscount.selector, 99));
        new BurnVault(address(timelock), 99, CEILING, GRID_FEE, deployer);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.BadFloorDiscount.selector, 3_001));
        new BurnVault(address(timelock), 3_001, CEILING, GRID_FEE, deployer);
        assertEq(new BurnVault(address(timelock), 100, CEILING, GRID_FEE, deployer).floorDiscountBps(), 100);
        assertEq(new BurnVault(address(timelock), 3_000, CEILING, GRID_FEE, deployer).floorDiscountBps(), 3_000);
    }

    function testFuzz_constructorDiscountBounds(uint256 bps) public {
        if (bps < 100 || bps > 3_000) {
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.BadFloorDiscount.selector, bps));
            new BurnVault(address(timelock), bps, CEILING, GRID_FEE, deployer);
        } else {
            assertEq(new BurnVault(address(timelock), bps, CEILING, GRID_FEE, deployer).floorDiscountBps(), bps);
        }
    }

    /// A timelock with no code could never call a setter and a zero ceiling could never allow a spend: either would
    /// strand the burn share for the Registry's life (impl-notes, P1.4a).
    function test_constructorRejectsWhatCouldNeverBurn() public {
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_TIMELOCK));
        new BurnVault(address(0), DISCOUNT, CEILING, GRID_FEE, deployer);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_TIMELOCK));
        new BurnVault(safe, DISCOUNT, CEILING, GRID_FEE, deployer); // an account with no code
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_CEILING));
        new BurnVault(address(timelock), DISCOUNT, 0, GRID_FEE, deployer);
        assertEq(new BurnVault(address(timelock), DISCOUNT, 1, GRID_FEE, deployer).maxSpendCeiling(), 1);
    }

    /// GRID_FEE is the Registry's proofFee bounds, [2e13, 1e15], and has no setter.
    function testFuzz_constructorGridFeeBounds(uint256 fee) public {
        if (fee < 2e13 || fee > 1e15) {
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_GRID_FEE));
            new BurnVault(address(timelock), DISCOUNT, CEILING, fee, deployer);
        } else {
            assertEq(new BurnVault(address(timelock), DISCOUNT, CEILING, fee, deployer).gridFee(), fee);
        }
    }

    function test_constructorGridFeeEnds() public {
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_GRID_FEE));
        new BurnVault(address(timelock), DISCOUNT, CEILING, 2e13 - 1, deployer);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_GRID_FEE));
        new BurnVault(address(timelock), DISCOUNT, CEILING, 1e15 + 1, deployer);
        assertEq(new BurnVault(address(timelock), DISCOUNT, CEILING, 2e13, deployer).gridFee(), 2e13);
        assertEq(new BurnVault(address(timelock), DISCOUNT, CEILING, 1e15, deployer).gridFee(), 1e15);
    }

    /// core.md §3.4: s0 burner · lastBurnAt; s1 token; s2 priceSource; s3 maxSpend; s4 deposited · spent; s5 burned;
    /// s6 totalOwed; s7 owed[account]; s8 gridPaid[window >> 8]; s9 creditedAt[account].
    function test_storageLayout() public {
        _configure(0.07 ether);
        _fund(1 ether);
        uint256 k = block.timestamp / 600;
        source.setGridWindow(k, keeper);
        (uint256 spent, uint256 burned) = vault.buyAndBurn();
        uint256 s0 = _slot(0);
        assertEq(s0 & type(uint160).max, uint160(address(burner)));
        assertEq((s0 >> 160) & type(uint40).max, block.timestamp);
        assertEq(s0 >> 200, 0);
        assertEq(_slot(1), uint160(address(sag)));
        assertEq(_slot(2), uint160(address(source)));
        assertEq(_slot(3), 0.07 ether);
        uint256 s4 = _slot(4);
        assertEq(s4 & type(uint128).max, 1 ether);
        assertEq(s4 >> 128, spent);
        assertEq(_slot(5), burned);
        assertEq(_slot(6), 4 * GRID_FEE);
        assertEq(uint256(vm.load(address(vault), keccak256(abi.encode(keeper, uint256(7))))), 4 * GRID_FEE);
        uint256 bits = uint256(vm.load(address(vault), keccak256(abi.encode(k >> 8, uint256(8)))));
        for (uint256 j = k - 3; j <= k; ++j) {
            assertEq(bits >> (j & 255) & 1, 1);
        }
        assertEq(uint256(vm.load(address(vault), keccak256(abi.encode(keeper, uint256(9))))), block.timestamp);
        assertEq(_slot(9), 0);
        assertEq(_slot(10), 0);
    }

    function _slot(uint256 i) internal view returns (uint256) {
        return uint256(vm.load(address(vault), bytes32(i)));
    }

    /// No owner, and no fallback: ETH enters only through deposit() and receive().
    function test_noOwnerAndNoFallback() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(vault).call(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
        (ok,) = address(vault).call{value: 1}(hex"12345678");
        assertFalse(ok);
        (ok,) = address(vault).call{value: 1}(abi.encodeWithSignature("withdraw(uint256)", 1));
        assertFalse(ok);
        assertEq(address(vault).balance, 0);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Deposits
    // ------------------------------------------------------------------------------------------------------------

    function test_depositAndReceiveCountAndEmit() public {
        address market = makeAddr("market");
        vm.deal(market, 3 ether);
        vm.expectEmit(address(vault));
        emit IBurnVault.Deposited(market, 1 ether);
        vm.prank(market);
        vault.deposit{value: 1 ether}();
        // a market's collectFees: SafeTransferLib.safeTransferETH, all gas, empty calldata
        vm.expectEmit(address(vault));
        emit IBurnVault.Deposited(market, 2 ether);
        vm.prank(market);
        (bool ok,) = address(vault).call{value: 2 ether}("");
        assertTrue(ok);
        (uint256 deposited,,) = vault.totals();
        assertEq(deposited, 3 ether);
        assertEq(address(vault).balance, 3 ether);
    }

    function test_zeroDepositDoesNothing() public {
        vm.recordLogs();
        vault.deposit();
        (bool ok,) = address(vault).call("");
        assertTrue(ok);
        assertEq(vm.getRecordedLogs().length, 0);
        (uint256 deposited,,) = vault.totals();
        assertEq(deposited, 0);
    }

    /// receive() writes the deposit total, so a 2,300-gas transfer() reverts and the sender keeps its ETH. Markets
    /// (collectFees) and extensions (deposit) forward all gas.
    function test_stipendTransferReverts() public {
        StipendSender sender = new StipendSender();
        vm.deal(address(sender), 1 ether);
        vm.expectRevert();
        sender.send(payable(address(vault)), 1 ether);
        assertEq(address(sender).balance, 1 ether);
    }

    /// ETH forced in without a call (SELFDESTRUCT) is not a deposit, but it is spendable like any other.
    function test_forcedEthIsSpendable() public {
        _configure(CEILING);
        vm.deal(address(vault), 1 ether);
        (uint256 deposited,,) = vault.totals();
        assertEq(deposited, 0);
        (uint256 spent,) = vault.buyAndBurn();
        assertEq(spent, 0.05 ether);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Setters
    // ------------------------------------------------------------------------------------------------------------

    function test_settersOnlyTimelock() public {
        address[2] memory callers = [makeAddr("eve"), safe]; // the Safe proposes; only the timelock executes
        for (uint256 i; i < callers.length; ++i) {
            address c = callers[i];
            bytes memory err = abi.encodeWithSelector(IBurnVault.OnlyTimelock.selector, c);
            vm.startPrank(c);
            vm.expectRevert(err);
            vault.setToken(address(sag));
            vm.expectRevert(err);
            vault.setPriceSource(address(source));
            vm.expectRevert(err);
            vault.setBurner(address(burner));
            vm.expectRevert(err);
            vault.setBurner(address(0));
            vm.expectRevert(err);
            vault.setMaxSpend(1);
            vm.stopPrank();
        }
    }

    function testFuzz_settersOnlyTimelock(address caller, uint8 which, address arg, uint256 amount) public {
        vm.assume(caller != address(timelock));
        bytes memory data;
        uint256 w = which % 4;
        if (w == 0) data = abi.encodeCall(vault.setToken, (arg));
        else if (w == 1) data = abi.encodeCall(vault.setPriceSource, (arg));
        else if (w == 2) data = abi.encodeCall(vault.setBurner, (arg));
        else data = abi.encodeCall(vault.setMaxSpend, (amount));
        vm.prank(caller);
        (bool ok, bytes memory ret) = address(vault).call(data);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(IBurnVault.OnlyTimelock.selector, caller));
    }

    function test_setterEvents() public {
        vm.startPrank(address(timelock));
        vm.expectEmit(address(vault));
        emit IBurnVault.TokenSet(address(sag));
        vault.setToken(address(sag));
        vm.expectEmit(address(vault));
        emit IBurnVault.PriceSourceSet(address(source));
        vault.setPriceSource(address(source));
        vm.expectEmit(address(vault));
        emit IBurnVault.BurnerSet(address(burner));
        vault.setBurner(address(burner));
        vm.expectEmit(address(vault));
        emit IBurnVault.MaxSpendSet(0.07 ether);
        vault.setMaxSpend(0.07 ether);
        vm.stopPrank();
        assertEq(vault.token(), address(sag));
        assertEq(vault.priceSource(), address(source));
        assertEq(vault.burner(), address(burner));
        assertEq(vault.maxSpend(), 0.07 ether);
    }

    /// I35: the token is set once.
    function test_tokenSetOnce() public {
        MockBurnToken other = new MockBurnToken();
        vm.startPrank(address(timelock));
        vault.setToken(address(sag));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.TokenAlreadySet.selector, address(sag)));
        vault.setToken(address(other));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.TokenAlreadySet.selector, address(sag)));
        vault.setToken(address(sag));
        vm.stopPrank();
        assertEq(vault.token(), address(sag));
    }

    /// A token set once must answer balanceOf(DEAD) as buyAndBurn reads it, or the burn share would strand.
    function test_setTokenRejectsWhatCouldNeverBurn() public {
        address[6] memory bad = [
            address(0),
            safe, // no code
            DEAD,
            address(new MalformedBalanceToken(0)), // reverts
            address(new MalformedBalanceToken(31)),
            address(new MalformedBalanceToken(64))
        ];
        vm.startPrank(address(timelock));
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(IBurnVault.NoToken.selector);
            vault.setToken(bad[i]);
        }
        vm.stopPrank();
        assertEq(vault.token(), address(0));
    }

    /// A module set before the token would be bound to "no token" and stay mismatched once the token is set.
    function test_modulesNeedTheTokenFirst() public {
        vm.startPrank(address(timelock));
        vm.expectRevert(IBurnVault.NoToken.selector);
        vault.setPriceSource(address(source));
        vm.expectRevert(IBurnVault.NoToken.selector);
        vault.setBurner(address(burner));
        source.setToken(address(0)); // a module that answers token() with 0 cannot bind either
        vm.expectRevert(IBurnVault.NoToken.selector);
        vault.setPriceSource(address(source));
        vault.setBurner(address(0)); // disabling is always allowed
        vm.stopPrank();
    }

    function test_moduleTokenMismatch() public {
        address other = address(new MockBurnToken());
        address noToken = address(new MalformedBalanceToken(0)); // reverts on every call
        vm.startPrank(address(timelock));
        vault.setToken(address(sag));

        source.setToken(other);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.TokenMismatch.selector, other, address(sag)));
        vault.setPriceSource(address(source));
        burner.setToken(other);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.TokenMismatch.selector, other, address(sag)));
        vault.setBurner(address(burner));

        // every failed read is address(0): a dirty word, an account with no code, a revert
        source.setToken(address(sag));
        source.setTokenWordOverride(uint256(uint160(address(sag))) | (1 << 160));
        bytes memory zeroMismatch = abi.encodeWithSelector(IBurnVault.TokenMismatch.selector, address(0), address(sag));
        vm.expectRevert(zeroMismatch);
        vault.setPriceSource(address(source));
        vm.expectRevert(zeroMismatch);
        vault.setBurner(safe);
        vm.expectRevert(zeroMismatch);
        vault.setPriceSource(noToken);
        vm.stopPrank();
        assertEq(vault.priceSource(), address(0));
        assertEq(vault.burner(), address(0));
    }

    /// I35: maxSpend never exceeds MAX_SPEND_CEILING.
    function test_maxSpendBounded() public {
        bytes memory err = abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_MAX_SPEND);
        vm.startPrank(address(timelock));
        vault.setMaxSpend(CEILING);
        assertEq(vault.maxSpend(), CEILING);
        vm.expectRevert(err);
        vault.setMaxSpend(CEILING + 1);
        vm.expectRevert(err);
        vault.setMaxSpend(type(uint256).max);
        vault.setMaxSpend(0);
        vm.stopPrank();
        assertEq(vault.maxSpend(), 0);
    }

    function testFuzz_maxSpendBounded(uint256 amount) public {
        vm.prank(address(timelock));
        if (amount > CEILING) {
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_MAX_SPEND));
            vault.setMaxSpend(amount);
            assertEq(vault.maxSpend(), 0);
        } else {
            vault.setMaxSpend(amount);
            assertEq(vault.maxSpend(), amount);
        }
    }

    // ------------------------------------------------------------------------------------------------------------
    // The launch setup (owner, 2026-11-28: burns start at launch)
    // ------------------------------------------------------------------------------------------------------------

    /// The deployer's one bootstrap: the four values through the setters' own paths and events, in the setters'
    /// order, then Sealed(true); the seal sits beside the token in s1, and burns run at once.
    function test_bootstrapAppliesTheSetupAndSeals() public {
        assertEq(vault.bootstrapper(), deployer);
        assertFalse(vault.isSealed());
        vm.expectEmit(address(vault));
        emit IBurnVault.TokenSet(address(sag));
        vm.expectEmit(address(vault));
        emit IBurnVault.PriceSourceSet(address(source));
        vm.expectEmit(address(vault));
        emit IBurnVault.BurnerSet(address(burner));
        vm.expectEmit(address(vault));
        emit IBurnVault.MaxSpendSet(0.07 ether);
        vm.expectEmit(address(vault));
        emit IBurnVault.Sealed(true);
        vm.prank(deployer);
        vault.bootstrap(address(sag), address(source), address(burner), 0.07 ether);
        assertTrue(vault.isSealed());
        assertEq(vault.token(), address(sag));
        assertEq(vault.priceSource(), address(source));
        assertEq(vault.burner(), address(burner));
        assertEq(vault.maxSpend(), 0.07 ether);
        assertEq(_slot(1), uint160(address(sag)) | (uint256(1) << 160), "s1: token, then the seal bit");
        _fund(1 ether);
        source.setGridWindow(block.timestamp / 600, keeper);
        (uint256 spent,) = vault.buyAndBurn();
        assertEq(spent, (1 ether - 4 * GRID_FEE) * 500 / 10_000, "5% of the free balance, after the grid fees");
        assertEq(vault.owed(keeper), 4 * GRID_FEE);
    }

    /// Only the bootstrapper bootstraps, once; after it bootstrap and seal revert for good, and every setter stays the
    /// timelock's.
    function test_bootstrapIsTheDeployersOnce() public {
        address[3] memory others = [makeAddr("eve"), safe, address(timelock)];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.NotBootstrapper.selector, others[i]));
            vault.bootstrap(address(sag), address(source), address(burner), 0.07 ether);
        }
        vm.prank(deployer);
        vault.bootstrap(address(sag), address(source), address(burner), 0.07 ether);
        vm.startPrank(deployer);
        vm.expectRevert(IBurnVault.AlreadySealed.selector);
        vault.bootstrap(address(sag), address(source), address(0), 0);
        vm.expectRevert(IBurnVault.AlreadySealed.selector);
        vault.seal();
        // the bootstrapper is nobody to the setters
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OnlyTimelock.selector, deployer));
        vault.setBurner(address(0));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OnlyTimelock.selector, deployer));
        vault.setMaxSpend(0);
        vm.stopPrank();
        vm.prank(address(timelock));
        vm.expectRevert(IBurnVault.AlreadySealed.selector);
        vault.seal();
        // the timelock still changes the modules and the cap
        vm.startPrank(address(timelock));
        vault.setMaxSpend(CEILING);
        vault.setBurner(address(0));
        vm.stopPrank();
        assertEq(vault.maxSpend(), CEILING);
        assertEq(vault.burner(), address(0));
    }

    /// The bootstrap takes each setter's checks: a token that cannot be read, modules bound to another token, a cap
    /// above the ceiling, and a token the timelock set already each revert it whole, seal included.
    function test_bootstrapTakesTheSettersChecks() public {
        MockBurnToken other = new MockBurnToken();
        vm.startPrank(deployer);
        vm.expectRevert(IBurnVault.NoToken.selector);
        vault.bootstrap(safe, address(source), address(burner), 0.07 ether);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.TokenMismatch.selector, address(sag), address(other)));
        vault.bootstrap(address(other), address(source), address(burner), 0.07 ether);
        burner.setToken(address(other));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.TokenMismatch.selector, address(other), address(sag)));
        vault.bootstrap(address(sag), address(source), address(burner), 0.07 ether);
        burner.setToken(address(sag));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_MAX_SPEND));
        vault.bootstrap(address(sag), address(source), address(burner), CEILING + 1);
        vm.stopPrank();
        assertFalse(vault.isSealed(), "a refused bootstrap leaves the vault unsealed");
        assertEq(vault.token(), address(0));
        vm.prank(address(timelock));
        vault.setToken(address(sag));
        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.TokenAlreadySet.selector, address(sag)));
        vault.bootstrap(address(sag), address(source), address(burner), 0.07 ether);
        // a burner of 0 (burns off) passes, as setBurner(0) does
        BurnVault fresh = new BurnVault(address(timelock), DISCOUNT, CEILING, GRID_FEE, deployer);
        vm.prank(deployer);
        fresh.bootstrap(address(sag), address(source), address(0), 0);
        assertTrue(fresh.isSealed());
        assertEq(fresh.burner(), address(0));
    }

    /// seal() with no setup: the bootstrapper's or the timelock's, once (Sealed(false)); nothing is set and the
    /// bootstrap is closed. Anyone else is refused.
    function test_sealWithoutASetup() public {
        vm.prank(makeAddr("eve"));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NotBootstrapper.selector, makeAddr("eve")));
        vault.seal();
        vm.expectEmit(address(vault));
        emit IBurnVault.Sealed(false);
        vm.prank(deployer);
        vault.seal();
        assertTrue(vault.isSealed());
        assertEq(vault.token(), address(0));
        vm.prank(deployer);
        vm.expectRevert(IBurnVault.AlreadySealed.selector);
        vault.bootstrap(address(sag), address(source), address(burner), 0.07 ether);
        // the timelock seals a vault the deployer never sealed (the recovery), and configures it as before
        BurnVault fresh = new BurnVault(address(timelock), DISCOUNT, CEILING, GRID_FEE, deployer);
        vm.prank(address(timelock));
        fresh.seal();
        assertTrue(fresh.isSealed());
        vm.prank(deployer);
        vm.expectRevert(IBurnVault.AlreadySealed.selector);
        fresh.bootstrap(address(sag), address(source), address(burner), 0.07 ether);
        vm.prank(address(timelock));
        fresh.setToken(address(sag));
        assertEq(fresh.token(), address(sag));
    }

    /// A zero bootstrapper could only ever be sealed by the timelock: refused at construction, as the Registry does.
    function test_constructorRefusesAZeroBootstrapper() public {
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.OutOfBounds.selector, KEY_BOOTSTRAPPER));
        new BurnVault(address(timelock), DISCOUNT, CEILING, GRID_FEE, address(0));
    }

    /// The 72 h timelock configures the vault in one batch; nothing lands early.
    function test_configuredThroughTheTimelockAfter72h() public {
        address[] memory targets = new address[](4);
        uint256[] memory values = new uint256[](4);
        bytes[] memory payloads = new bytes[](4);
        for (uint256 i; i < 4; ++i) {
            targets[i] = address(vault);
        }
        payloads[0] = abi.encodeCall(vault.setToken, (address(sag)));
        payloads[1] = abi.encodeCall(vault.setPriceSource, (address(source)));
        payloads[2] = abi.encodeCall(vault.setBurner, (address(burner)));
        payloads[3] = abi.encodeCall(vault.setMaxSpend, (CEILING));
        vm.prank(safe);
        timelock.scheduleBatch(targets, values, payloads, bytes32(0), bytes32(0), 72 hours);

        vm.warp(T0 + 72 hours - 1);
        vm.prank(safe);
        vm.expectRevert();
        timelock.executeBatch(targets, values, payloads, bytes32(0), bytes32(0));

        vm.warp(T0 + 72 hours);
        vm.prank(safe);
        timelock.executeBatch(targets, values, payloads, bytes32(0), bytes32(0));
        assertEq(vault.token(), address(sag));
        assertEq(vault.priceSource(), address(source));
        assertEq(vault.burner(), address(burner));
        assertEq(vault.maxSpend(), CEILING);

        _fund(1 ether);
        vm.prank(keeper);
        (uint256 spent,) = vault.buyAndBurn();
        assertEq(spent, 0.05 ether);
    }

    // ------------------------------------------------------------------------------------------------------------
    // buyAndBurn
    // ------------------------------------------------------------------------------------------------------------

    function test_buyAndBurnSendsTheSpendAndChecksDead() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 spend = 0.05 ether;
        uint256 quote = 50e18; // 0.05 ETH at 1,000 tokens per ETH
        uint256 floorOut = 42.5e18; // 15% below the quote
        vm.expectEmit(address(vault));
        emit IBurnVault.BoughtAndBurned(keeper, address(burner), spend, quote, floorOut, floorOut);
        vm.prank(keeper);
        (uint256 spent, uint256 burned) = vault.buyAndBurn();
        assertEq(spent, spend);
        assertEq(burned, quote);
        assertEq(address(vault).balance, 1 ether - spend);
        assertEq(address(burner).balance, spend);
        assertEq(sag.balanceOf(DEAD), quote);
        assertEq(burner.calls(), 1);
        assertEq(burner.lastValue(), spend);
        assertEq(burner.lastMinOut(), floorOut);
        assertEq(vault.lastBurnAt(), T0);
        (uint256 deposited, uint256 totalSpent, uint256 totalBurned) = vault.totals();
        assertEq(deposited, 1 ether);
        assertEq(totalSpent, spend);
        assertEq(totalBurned, quote);
    }

    /// I35: each spend is min(5% of the balance, maxSpend), whoever calls and whatever the modules say.
    function test_spendIsMinOfFivePercentAndMaxSpend() public {
        _configure(CEILING);
        _fund(1 ether); // 5% = 0.05 ETH < 0.1 ETH
        assertEq(vault.previewSpend(), 0.05 ether);
        (uint256 spent,) = vault.buyAndBurn();
        assertEq(spent, 0.05 ether);

        _fund(9.05 ether); // 10 ETH: 5% = 0.5 ETH > 0.1 ETH
        assertEq(address(vault).balance, 10 ether);
        assertEq(vault.previewSpend(), CEILING);
        vm.warp(block.timestamp + 600); // the next burn window (C3)
        (spent,) = vault.buyAndBurn();
        assertEq(spent, CEILING);

        vm.deal(address(vault), 2 ether); // the crossover: 5% of 2 ETH is the ceiling
        assertEq(vault.previewSpend(), CEILING);
        vm.prank(address(timelock));
        vault.setMaxSpend(0.01 ether); // a lower maxSpend binds below the ceiling
        assertEq(vault.previewSpend(), 0.01 ether);
        vm.warp(block.timestamp + 600);
        (spent,) = vault.buyAndBurn();
        assertEq(spent, 0.01 ether);

        vm.deal(address(vault), 19); // 5% rounds down
        assertEq(vault.previewSpend(), 0);
        vm.deal(address(vault), 20);
        assertEq(vault.previewSpend(), 1);
    }

    /// I35: at most one spend per 60 s; I48 (C3): only in the first 10 s of a 600 s window, so one per window.
    function test_cooldown() public {
        _configure(CEILING);
        _fund(10 ether);
        vault.buyAndBurn();
        bytes memory err = abi.encodeWithSelector(IBurnVault.Cooldown.selector, T0 + 60);
        vm.expectRevert(err);
        vault.buyAndBurn(); // the same second
        vm.warp(T0 + 9); // still inside the window
        vm.expectRevert(err);
        vault.buyAndBurn();
        vm.warp(T0 + 60); // the cooldown is over, but the window closed at T0 + 10
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NotInWindow.selector, T0 + 600));
        vault.buyAndBurn();
        assertEq(vault.nextBurnWindow(), T0 + 600);
        vm.warp(T0 + 600);
        vault.buyAndBurn();
        assertEq(vault.lastBurnAt(), T0 + 600);
        assertEq(burner.calls(), 2);
    }

    /// A call that fails anywhere changes nothing, so no failed call can use up the cooldown.
    function test_failedBurnConsumesNoCooldown() public {
        _configure(CEILING);
        _fund(1 ether);
        burner.setBurnReverts(true);
        vm.expectRevert(abi.encodeWithSelector(MockBurner.BurnFailed.selector, 0.05 ether));
        vault.buyAndBurn();
        assertEq(vault.lastBurnAt(), 0);
        (, uint256 spent, uint256 burned) = vault.totals();
        assertEq(spent + burned, 0);
        assertEq(address(vault).balance, 1 ether);
        burner.setBurnReverts(false);
        vault.buyAndBurn(); // at once
        assertEq(vault.lastBurnAt(), T0);
    }

    function testFuzz_cooldown(uint256 dt) public {
        dt = bound(dt, 0, 1 hours);
        _configure(CEILING);
        _fund(10 ether);
        vault.buyAndBurn();
        vm.warp(T0 + dt);
        if (dt < 60) {
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.Cooldown.selector, T0 + 60));
        } else if (dt % 600 >= 10) {
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.NotInWindow.selector, T0 + dt - dt % 600 + 600));
        }
        vault.buyAndBurn();
    }

    /// I35: the floor binds when the burner asks for nothing: DEAD must gain the quote less FLOOR_DISCOUNT_BPS.
    function test_floorBindsWhenBurnerMinOutZero() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 spend = 0.05 ether;
        uint256 floorOut = 42.5e18;
        assertEq(burner.minOut(spend), 0);
        burner.setDeliverExactlyMinOut(true);
        burner.setShrinkDead(1); // one token-wei short of the floor
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.BurnShort.selector, floorOut - 1, floorOut));
        vault.buyAndBurn();
        burner.setShrinkDead(0);
        vm.expectEmit(address(vault));
        emit IBurnVault.BoughtAndBurned(address(this), address(burner), spend, floorOut, floorOut, floorOut);
        vault.buyAndBurn();
        assertEq(burner.lastMinOut(), floorOut);
    }

    /// The burner's own minOut binds when it is above the floor.
    function test_burnerMinOutAboveFloorBinds() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 floorOut = 42.5e18;
        uint256 theirs = floorOut + 1e18;
        burner.setMinOutReply(theirs);
        burner.setTokensPerEth(850e18); // delivers exactly the floor
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.BurnShort.selector, floorOut, theirs));
        vault.buyAndBurn();
        burner.setTokensPerEth(RATE); // 50e18 >= theirs
        vm.expectEmit(address(vault));
        emit IBurnVault.BoughtAndBurned(address(this), address(burner), 0.05 ether, 50e18, theirs, floorOut);
        vault.buyAndBurn();
        assertEq(burner.lastMinOut(), theirs);
    }

    /// I35: a burner that re-enters gets the lock's revert, and the vault spends once.
    function test_reentrantBurnerSpendsOnce() public {
        _configure(CEILING);
        _fund(1 ether);
        burner.setReenter(MockBurner.Reenter.Swallow);
        (uint256 spent,) = vault.buyAndBurn();
        assertEq(burner.calls(), 1);
        assertEq(bytes4(burner.lastReentryError()), ReentrancyGuardTransient.Reentrancy.selector);
        assertEq(address(vault).balance, 1 ether - spent);
        (, uint256 totalSpent,) = vault.totals();
        assertEq(totalSpent, spent);

        // A burner that lets the re-entry revert fails the whole call, and nothing moves.
        vm.warp(T0 + 600);
        burner.setReenter(MockBurner.Reenter.Bubble);
        vm.expectRevert(ReentrancyGuardTransient.Reentrancy.selector);
        vault.buyAndBurn();
        assertEq(address(vault).balance, 1 ether - spent);
        assertEq(vault.lastBurnAt(), T0);
        assertEq(burner.calls(), 1);
    }

    /// Inside burn(), the views answer (a burner may read token()), setters refuse a non-timelock caller, and a
    /// refund through deposit() lands as a deposit.
    function test_viewsAnswerInsideBurn() public {
        _configure(CEILING);
        _fund(1 ether);
        burner.setProbeVault(true);
        vault.buyAndBurn();
        assertEq(burner.seenToken(), address(sag));
        assertEq(burner.seenPreviewSpend(), 0.0475 ether); // 5% of the 0.95 ETH left during the call
        assertEq(burner.seenSetterError(), abi.encodeWithSelector(IBurnVault.OnlyTimelock.selector, address(burner)));
    }

    /// Even the timelock cannot change a setting in the middle of a burn: the setters take the lock too.
    function test_settersHitTheLockInsideBurn() public {
        ForwardingTimelock fwd = new ForwardingTimelock();
        BurnVault v = new BurnVault(address(fwd), DISCOUNT, CEILING, GRID_FEE, deployer);
        TimelockPokingBurner pb = new TimelockPokingBurner(address(sag), fwd, address(v));
        fwd.forward(address(v), abi.encodeCall(v.setToken, (address(sag))));
        fwd.forward(address(v), abi.encodeCall(v.setPriceSource, (address(source))));
        fwd.forward(address(v), abi.encodeCall(v.setBurner, (address(pb))));
        fwd.forward(address(v), abi.encodeCall(v.setMaxSpend, (CEILING)));
        vm.deal(funder, 1 ether);
        vm.prank(funder);
        v.deposit{value: 1 ether}();
        v.buyAndBurn();
        assertEq(bytes4(pb.setterError()), ReentrancyGuardTransient.Reentrancy.selector);
        assertEq(v.maxSpend(), CEILING);
    }

    function test_burnerRefundIsADeposit() public {
        _configure(CEILING);
        _fund(1 ether);
        burner.setRefundBps(4_000); // 40% of the spend comes back
        vm.expectEmit(address(vault));
        emit IBurnVault.Deposited(address(burner), 0.02 ether);
        (uint256 spent,) = vault.buyAndBurn();
        (uint256 deposited, uint256 totalSpent,) = vault.totals();
        assertEq(deposited, 1.02 ether);
        assertEq(totalSpent, spent);
        assertEq(address(vault).balance, deposited - totalSpent);
    }

    /// The governance residual (core.md §7.2): a self-dealing price source and burner, both 72 h timelock settings,
    /// take at most one spend, min(5%, maxSpend), per 60 s of the burn share, and nothing else.
    function test_selfDealingModulesTakeAtMostOneSpendPerMinute() public {
        _configure(CEILING);
        _fund(10 ether);
        address thief = makeAddr("thief");
        source.setFixedReply(2); // a stub quote: the floor is 1 token-wei
        burner.setDeliverExactlyMinOut(true); // "burns" 1 token-wei from thin air
        burner.setEthSink(thief);
        uint256 taken;
        for (uint256 i; i < 10; ++i) {
            uint256 expected = _min(address(vault).balance * 500 / 10_000, CEILING);
            (uint256 spent, uint256 burned) = vault.buyAndBurn();
            assertEq(spent, expected);
            assertEq(burned, 1);
            taken += spent;
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.Cooldown.selector, block.timestamp + 60));
            vault.buyAndBurn();
            vm.warp(block.timestamp + 600); // the next window (C3)
        }
        assertEq(thief.balance, taken);
        assertEq(taken, 10 * CEILING);
        assertEq(address(vault).balance, 10 ether - taken);
    }

    // ------------------------------------------------------------------------------------------------------------
    // buyAndBurn refusals
    // ------------------------------------------------------------------------------------------------------------

    function test_noBurnerUntilSetAndAfterDisable() public {
        vm.expectRevert(IBurnVault.NoBurner.selector);
        vault.buyAndBurn();
        _configure(CEILING);
        _fund(1 ether);
        vm.prank(address(timelock));
        vault.setBurner(address(0));
        vm.expectRevert(IBurnVault.NoBurner.selector);
        vault.buyAndBurn();
        assertEq(address(vault).balance, 1 ether);
    }

    /// Unreachable through the setters (a burner needs the token first); the slot is cleared to pin the check.
    function test_noTokenRefused() public {
        _configure(CEILING);
        _fund(1 ether);
        vm.store(address(vault), bytes32(uint256(1)), bytes32(0));
        vm.expectRevert(IBurnVault.NoToken.selector);
        vault.buyAndBurn();
    }

    function test_nothingToSpend() public {
        _configure(CEILING);
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn(); // empty
        _fund(19); // 5% of 19 wei is 0
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn();
        _fund(1 ether);
        vm.prank(address(timelock));
        vault.setMaxSpend(0);
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn();
        vm.prank(address(timelock));
        vault.setMaxSpend(CEILING);
        source.setFixedReply(1); // the discounted floor rounds to 0 tokens
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn();
        source.setFixedReply(2); // floor 1
        (, uint256 burned) = vault.buyAndBurn();
        assertGe(burned, 1);
    }

    function test_noPrice() public {
        _configure(CEILING);
        _fund(1 ether);
        MockPriceSource.Mode[4] memory modes = [
            MockPriceSource.Mode.Revert,
            MockPriceSource.Mode.Short,
            MockPriceSource.Mode.Long,
            MockPriceSource.Mode.Guzzle
        ];
        for (uint256 i; i < modes.length; ++i) {
            source.setMode(modes[i]);
            vm.expectRevert(IBurnVault.NoPrice.selector);
            vault.buyAndBurn();
        }
        source.setMode(MockPriceSource.Mode.Normal);
        vm.store(address(vault), bytes32(uint256(2)), bytes32(0)); // no price source named yet
        vm.expectRevert(IBurnVault.NoPrice.selector);
        vault.buyAndBurn();
        assertEq(vault.lastBurnAt(), 0);
    }

    /// A call starved anywhere (a module read, the burn, the DEAD reads) reverts whole: no caller can use up the
    /// cooldown or a spend by sending too little gas.
    function test_starvedCallsChangeNothing() public {
        _configure(CEILING);
        _fund(1 ether);
        for (uint256 g = 10_000; g <= 150_000; g += 5_000) {
            (bool ok,) = address(vault).call{gas: g}(abi.encodeCall(vault.buyAndBurn, ()));
            assertFalse(ok);
            assertEq(vault.lastBurnAt(), 0);
            assertEq(address(vault).balance, 1 ether);
            assertEq(sag.balanceOf(DEAD), 0);
        }
        vault.buyAndBurn();
        assertEq(vault.lastBurnAt(), T0);
    }

    function test_burnerMinOutFailureReverts() public {
        _configure(CEILING);
        _fund(1 ether);
        burner.setMinOutReverts(true);
        vm.expectRevert("minOut down");
        vault.buyAndBurn();
        burner.setMinOutReverts(false);
        burner.setMinOutShortReply(true);
        vm.expectRevert();
        vault.buyAndBurn();
        assertEq(vault.lastBurnAt(), 0);
        assertEq(address(vault).balance, 1 ether);
    }

    function test_burnShortWhenNothingReachesDead() public {
        _configure(CEILING);
        _fund(1 ether);
        bytes memory err = abi.encodeWithSelector(IBurnVault.BurnShort.selector, 0, 42.5e18);
        burner.setTokensPerEth(0); // keeps the ETH, burns nothing
        vm.expectRevert(err);
        vault.buyAndBurn();
        burner.setTokensPerEth(RATE);
        burner.setDeliverTo(makeAddr("not dead")); // buys, but burns elsewhere
        vm.expectRevert(err);
        vault.buyAndBurn();
        assertEq(address(vault).balance, 1 ether);
    }

    /// A DEAD balance that falls (a rebasing token) counts as no gain, never as an underflow.
    function test_deadBalanceThatFallsIsShort() public {
        _configure(CEILING);
        _fund(1 ether);
        sag.mint(DEAD, 100e18);
        burner.setDeliverTo(makeAddr("elsewhere"));
        burner.setShrinkDead(1);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.BurnShort.selector, 0, 42.5e18));
        vault.buyAndBurn();
    }

    function test_codelessBurnerReverts() public {
        _configure(CEILING);
        _fund(1 ether);
        vm.etch(address(burner), "");
        vm.expectRevert();
        vault.buyAndBurn();
        assertEq(address(vault).balance, 1 ether);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Grid fees (owner, 2026-11-08: "the burn vault pays for its own grid readings")
    // ------------------------------------------------------------------------------------------------------------

    /// A burn credits each grid reading it uses GRID_FEE, to its poster, before it sizes the spend: the spend is
    /// 5% of the balance less what it owes, so it never spends a credited fee.
    function test_gridFeesCreditedBeforeTheSpend() public {
        _configure(CEILING);
        _fund(1 ether); // 5% binds: 0.05 ETH < maxSpend
        uint256 k = block.timestamp / 600;
        source.setGridWindow(k, keeper);
        for (uint256 i; i < 4; ++i) {
            vm.expectEmit(address(vault));
            emit IBurnVault.GridFeeCredited((k - i) * 600 - 1, keeper, GRID_FEE);
        }
        (uint256 spent,) = vault.buyAndBurn();
        uint256 owedAll = 4 * GRID_FEE;
        assertEq(spent, (1 ether - owedAll) * 500 / 10_000, "the spend excludes the credits");
        assertEq(vault.owed(keeper), owedAll);
        assertEq(vault.totalOwed(), owedAll);
        assertEq(address(vault).balance, 1 ether - spent);
        assertGe(address(vault).balance, vault.totalOwed());
        assertEq(vault.previewSpend(), (address(vault).balance - owedAll) * 500 / 10_000);
        for (uint256 i; i < 4; ++i) {
            assertTrue(vault.gridPaid((k - i) * 600 - 1));
        }
        assertFalse(vault.gridPaid((k - 4) * 600 - 1));
        assertFalse(vault.gridPaid((k + 1) * 600 - 1));
        assertFalse(vault.gridPaid(k * 600)); // not a grid second
        assertFalse(vault.gridPaid(type(uint256).max));
    }

    /// An anchor reused by the next window's burn is not paid again: the next burn pays only its new grid second.
    function test_anchorReuseIsNotPaidTwice() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 k = block.timestamp / 600;
        source.setGridWindow(k, keeper);
        vault.buyAndBurn();
        vm.warp(block.timestamp + 600);
        source.setGridWindow(k + 1, keeper); // grid(k + 1) new; grid(k) … grid(k - 2) the same readings
        vm.recordLogs();
        vault.buyAndBurn();
        assertEq(_gridCredits(), 1, "one credit: grid(k + 1)");
        assertEq(vault.owed(keeper), 5 * GRID_FEE);
        assertEq(vault.totalOwed(), 5 * GRID_FEE);
    }

    /// A window whose burn did not run leaves its grid reading unpaid; the next burn that uses it pays it.
    function test_skippedWindowReadingIsPaidLater() public {
        address other = makeAddr("other poster");
        _configure(CEILING);
        _fund(1 ether);
        uint256 k = block.timestamp / 600;
        source.setGridWindow(k, keeper);
        vault.buyAndBurn();
        // window k + 1: grid(k + 1) posted by `other`, but no burn runs
        vm.warp(block.timestamp + 600);
        source.setGridReading(0, (k + 1) * 600 - 1, uint160(other));
        burner.setBurnReverts(true);
        vm.expectPartialRevert(MockBurner.BurnFailed.selector);
        vault.buyAndBurn();
        assertFalse(vault.gridPaid((k + 1) * 600 - 1), "a reverted burn settles nothing");
        assertEq(vault.owed(other), 0);
        // window k + 2: grid(k + 2) by keeper and grid(k + 1) by other, both unpaid; grid(k), grid(k - 1) paid
        vm.warp(block.timestamp + 600);
        burner.setBurnReverts(false);
        source.setGridWindow(k + 2, keeper);
        source.setGridReading(1, (k + 1) * 600 - 1, uint160(other));
        vault.buyAndBurn();
        assertEq(vault.owed(other), GRID_FEE, "the skipped window's reading, paid by the later burn");
        assertEq(vault.owed(keeper), 5 * GRID_FEE);
        assertEq(vault.totalOwed(), 6 * GRID_FEE);
    }

    /// Only grid seconds of this window and the three before it are paid; a slot of tau 0, a second that is not a
    /// grid second, one in the future and one five windows back are ignored and stay unsettled.
    function test_onlyThisWindowsFourGridSecondsArePaid() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 k = block.timestamp / 600;
        source.setGridReading(0, (k + 1) * 600 - 1, uint160(keeper)); // the future
        source.setGridReading(1, (k - 4) * 600 - 1, uint160(keeper)); // too old
        source.setGridReading(2, k * 600 - 2, uint160(keeper)); // not a grid second
        source.setGridReading(3, 0, uint160(keeper)); // unused slot
        vault.buyAndBurn();
        assertEq(vault.totalOwed(), 0);
        assertFalse(vault.gridPaid((k + 1) * 600 - 1));
        assertFalse(vault.gridPaid((k - 4) * 600 - 1));
        // the oldest paid second: grid(k - 3)
        vm.warp(block.timestamp + 600);
        source.clearGrid();
        source.setGridReading(0, (k + 1 - 3) * 600 - 1, uint160(keeper));
        source.setGridReading(1, type(uint256).max, uint160(keeper)); // never overflows: not before now
        vault.buyAndBurn();
        assertEq(vault.totalOwed(), GRID_FEE);
    }

    /// A reading with no poster yet (not proven) or a poster word that is not a clean address is not settled: it is
    /// paid once a burn reports it proven.
    function test_unprovenOrDirtyPosterIsNotSettled() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 k = block.timestamp / 600;
        uint256 tau = k * 600 - 1;
        source.setGridReading(0, tau, 0);
        source.setGridReading(1, (k - 1) * 600 - 1, (uint256(1) << 160) | uint160(keeper));
        vault.buyAndBurn();
        assertFalse(vault.gridPaid(tau));
        assertFalse(vault.gridPaid((k - 1) * 600 - 1));
        assertEq(vault.totalOwed(), 0);
        vm.warp(block.timestamp + 600);
        source.setGridReading(0, tau, uint160(keeper));
        source.setGridReading(1, (k - 1) * 600 - 1, uint160(keeper));
        vault.buyAndBurn();
        assertEq(vault.owed(keeper), 2 * GRID_FEE);
    }

    /// The same second reported several times is paid once.
    function test_duplicateSecondsArePaidOnce() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 tau = _gridOf(block.timestamp / 600);
        for (uint256 i; i < 4; ++i) {
            source.setGridReading(i, tau, uint160(keeper));
        }
        vault.buyAndBurn();
        assertEq(vault.owed(keeper), GRID_FEE);
    }

    /// Posters the vault never pays (the vault, the timelock, the token, the modules, DEAD, Multicall3) forfeit their
    /// fee to the burn: the second is settled, nothing is owed, and the spend counts the whole balance.
    function test_rejectedPostersForfeitToTheBurn() public {
        _configure(CEILING);
        _fund(1 ether);
        address[7] memory bad = [
            address(vault),
            address(timelock),
            address(sag),
            address(source),
            address(burner),
            DEAD,
            0xcA11bde05977b3631167028862bE2a173976CA11
        ];
        uint256 k = block.timestamp / 600;
        for (uint256 b; b < bad.length; b += 4) {
            for (uint256 i; i < 4; ++i) {
                address poster = b + i < bad.length ? bad[b + i] : bad[0];
                source.setGridReading(i, (k - i) * 600 - 1, uint160(poster));
            }
            uint256 before = address(vault).balance;
            vm.recordLogs();
            (uint256 spent,) = vault.buyAndBurn();
            assertEq(_gridCredits(), 0);
            assertEq(spent, _min(before * 500 / 10_000, CEILING), "the forfeited fees stay spendable");
            for (uint256 i; i < 4; ++i) {
                assertTrue(vault.gridPaid((k - i) * 600 - 1), "settled");
            }
            assertEq(vault.totalOwed(), 0);
            for (uint256 i; i < bad.length; ++i) {
                assertEq(vault.owed(bad[i]), 0);
            }
            k += 4;
            vm.warp(k * 600);
        }
    }

    /// The timelock is never paid as a poster, so no governance path reaches the vault's ETH through claim.
    function test_timelockCannotClaim() public {
        _configure(CEILING);
        _fund(1 ether);
        source.setGridWindow(block.timestamp / 600, address(timelock));
        vault.buyAndBurn();
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NothingOwed.selector, address(timelock)));
        vault.claim(address(timelock));
    }

    /// claim sends the caller's credits to `to`, once; nothing owed and a bad recipient are refused; a refused send
    /// reverts and leaves the credit.
    function test_claim() public {
        _configure(CEILING);
        _fund(1 ether);
        source.setGridWindow(block.timestamp / 600, keeper);
        vault.buyAndBurn();
        address to = makeAddr("to");
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.BadRecipient.selector, address(0)));
        vault.claim(address(0));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.BadRecipient.selector, address(vault)));
        vault.claim(address(vault));
        vm.stopPrank();
        // a recipient that refuses ETH: the send reverts, the credit stays
        address refuser = address(new MockPriceSource(address(sag), RATE)); // no receive()
        vm.prank(keeper);
        vm.expectRevert();
        vault.claim(refuser);
        assertEq(vault.owed(keeper), 4 * GRID_FEE);
        uint256 balance = address(vault).balance;
        vm.expectEmit(address(vault));
        emit IBurnVault.Claimed(keeper, to, 4 * GRID_FEE);
        vm.prank(keeper);
        assertEq(vault.claim(to), 4 * GRID_FEE);
        assertEq(to.balance, 4 * GRID_FEE);
        assertEq(address(vault).balance, balance - 4 * GRID_FEE);
        assertEq(vault.owed(keeper), 0);
        assertEq(vault.totalOwed(), 0);
        (uint256 deposited, uint256 spent,) = vault.totals();
        assertEq(address(vault).balance, deposited - spent - 4 * GRID_FEE);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NothingOwed.selector, keeper));
        vault.claim(to);
    }

    /// A credit unclaimed for CREDIT_EXPIRY after its latest credit returns to the burn, by anyone: owed and totalOwed
    /// fall by it, the balance stays, and the next spend is sized from the larger free balance. Not a second earlier.
    function test_expireReturnsAnUnclaimedCreditToTheBurn() public {
        _configure(CEILING);
        _fund(1 ether);
        source.setGridWindow(block.timestamp / 600, keeper);
        vault.buyAndBurn();
        uint256 creditedAt = block.timestamp;
        uint256 expiresAt = creditedAt + 90 days;
        assertEq(vault.creditExpiresAt(keeper), expiresAt);
        address anyone = makeAddr("anyone");

        vm.warp(expiresAt - 1);
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.CreditNotExpired.selector, keeper, expiresAt));
        vault.expire(keeper);
        assertEq(vault.owed(keeper), 4 * GRID_FEE);

        vm.warp(expiresAt);
        uint256 balance = address(vault).balance;
        uint256 previewBefore = vault.previewSpend();
        vm.expectEmit(address(vault));
        emit IBurnVault.CreditExpired(keeper, 4 * GRID_FEE);
        vm.prank(anyone);
        assertEq(vault.expire(keeper), 4 * GRID_FEE);
        assertEq(vault.owed(keeper), 0);
        assertEq(vault.totalOwed(), 0);
        assertEq(vault.creditExpiresAt(keeper), 0);
        assertEq(address(vault).balance, balance, "nothing leaves the vault");
        assertEq(vault.previewSpend(), _min(balance * 500 / 10_000, CEILING));
        assertGe(vault.previewSpend(), previewBefore);
        (uint256 deposited, uint256 spent,) = vault.totals();
        assertEq(address(vault).balance, deposited - spent);

        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NothingOwed.selector, keeper));
        vault.expire(keeper);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NothingOwed.selector, keeper));
        vault.claim(keeper);
    }

    /// Each new credit restarts the account's clock: the whole owed amount waits CREDIT_EXPIRY from the latest one.
    function test_newCreditRestartsTheClock() public {
        _configure(CEILING);
        _fund(1 ether);
        source.setGridWindow(block.timestamp / 600, keeper);
        vault.buyAndBurn();
        uint256 first = block.timestamp;
        vm.warp(first + 60 days); // a window start: 60 days is a whole number of 600 s windows
        source.setGridWindow(block.timestamp / 600, keeper);
        vault.buyAndBurn();
        uint256 second = block.timestamp;
        assertEq(vault.owed(keeper), 8 * GRID_FEE);
        assertEq(vault.creditExpiresAt(keeper), second + 90 days);

        vm.warp(first + 90 days);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.CreditNotExpired.selector, keeper, second + 90 days));
        vault.expire(keeper);
        vm.warp(second + 90 days);
        assertEq(vault.expire(keeper), 8 * GRID_FEE);
        assertEq(vault.totalOwed(), 0);
    }

    /// A claim is never refused for age: a credit a year old still pays its poster in full while nobody expired it.
    function test_claimIsNeverRefusedForAge() public {
        _configure(CEILING);
        _fund(1 ether);
        source.setGridWindow(block.timestamp / 600, keeper);
        vault.buyAndBurn();
        vm.warp(block.timestamp + 365 days);
        address to = makeAddr("to");
        vm.prank(keeper);
        assertEq(vault.claim(to), 4 * GRID_FEE);
        assertEq(to.balance, 4 * GRID_FEE);
        assertEq(vault.creditExpiresAt(keeper), 0);
    }

    /// An account the vault owes nothing cannot be expired, whatever the time.
    function testFuzz_expireNothingOwed(address account, uint256 dt) public {
        vm.warp(block.timestamp + bound(dt, 0, 10 * 365 days));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NothingOwed.selector, account));
        vault.expire(account);
        assertEq(vault.creditExpiresAt(account), 0);
    }

    /// One account's expiry leaves every other account's credit, and the vault stays solvent for the rest.
    function test_expireTouchesOnlyItsAccount() public {
        _configure(CEILING);
        _fund(1 ether);
        address other = makeAddr("other poster");
        source.setGridWindow(block.timestamp / 600, keeper);
        vault.buyAndBurn();
        vm.warp(block.timestamp + 600);
        source.setGridWindow(block.timestamp / 600, other);
        vault.buyAndBurn(); // pays only this window's new grid second, to `other`
        assertEq(vault.owed(other), GRID_FEE);
        vm.warp(block.timestamp + 90 days - 600);
        vault.expire(keeper);
        assertEq(vault.owed(other), GRID_FEE);
        assertEq(vault.totalOwed(), GRID_FEE);
        assertGe(address(vault).balance, vault.totalOwed());
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.CreditNotExpired.selector, other, block.timestamp + 600));
        vault.expire(other);
    }

    /// A claim from inside a burn (the burner re-entering) meets the lock.
    function test_claimHitsTheLockInsideBurn() public {
        ClaimingBurner b = new ClaimingBurner(vault, sag);
        _configure(CEILING);
        vm.prank(address(timelock));
        vault.setBurner(address(b));
        _fund(1 ether);
        vault.buyAndBurn();
        assertEq(bytes4(b.claimError()), ReentrancyGuardTransient.Reentrancy.selector);
    }

    /// A vault too poor to pay the readings and still spend refuses the burn, and nothing changes.
    function test_tooPoorToPayTheReadings() public {
        _configure(CEILING);
        source.setGridWindow(block.timestamp / 600, keeper);
        _fund(3 * GRID_FEE); // less than the four fees
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn();
        _fund(GRID_FEE + 19); // 4 fees and 19 wei: 5% of 19 wei is 0
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn();
        assertEq(vault.totalOwed(), 0);
        assertFalse(vault.gridPaid(_gridOf(block.timestamp / 600)));
    }

    /// A burn runs only when it spends at least what it pays for its readings: a small vault after a pause (four
    /// fees, 6.4e14, against a spend of 2e13) reverts and credits nothing, the cooldown and every total untouched; at
    /// a spend exactly equal to the credits it burns, and pays them.
    function test_aBurnNeverPaysMoreForItsReadingsThanItSpends() public {
        _configure(CEILING);
        uint256 k = block.timestamp / 600;
        source.setGridWindow(k, keeper);
        _fund(4 * GRID_FEE + 4e14); // free balance 4e14: a 2e13 spend
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn();
        assertEq(vault.totalOwed(), 0);
        assertEq(vault.owed(keeper), 0);
        assertEq(vault.lastBurnAt(), 0);
        assertFalse(vault.gridPaid(_gridOf(k)));
        assertEq(address(vault).balance, 4 * GRID_FEE + 4e14);
        // one wei short: the free balance 20 · 4 fees - 1 spends 4 fees - 1
        vm.deal(address(vault), 4 * GRID_FEE + 20 * 4 * GRID_FEE - 1);
        vm.expectRevert(IBurnVault.NothingToSpend.selector);
        vault.buyAndBurn();
        // exactly: the spend equals the credits
        vm.deal(address(vault), 4 * GRID_FEE + 20 * 4 * GRID_FEE);
        (uint256 spent,) = vault.buyAndBurn();
        assertEq(spent, 4 * GRID_FEE);
        assertEq(vault.owed(keeper), 4 * GRID_FEE);
        assertGe(address(vault).balance, vault.totalOwed());
        // the next window: one new reading against a normal spend
        vm.warp(block.timestamp + 600);
        source.setGridWindow(k + 1, keeper);
        _fund(1 ether);
        (spent,) = vault.buyAndBurn();
        assertGe(spent, GRID_FEE);
        assertEq(vault.owed(keeper), 5 * GRID_FEE);
    }

    /// The price source's gridReadings must answer with exactly eight words: a revert, a short or long reply or a
    /// starved call is NoPrice, and nothing changes.
    function test_gridReadingsFailureIsNoPrice() public {
        _configure(CEILING);
        _fund(1 ether);
        source.setGridWindow(block.timestamp / 600, keeper);
        MockPriceSource.Mode[4] memory modes = [
            MockPriceSource.Mode.Revert,
            MockPriceSource.Mode.Short,
            MockPriceSource.Mode.Long,
            MockPriceSource.Mode.Guzzle
        ];
        for (uint256 i; i < modes.length; ++i) {
            source.setGridMode(modes[i]);
            vm.expectRevert(IBurnVault.NoPrice.selector);
            vault.buyAndBurn();
        }
        assertEq(vault.totalOwed(), 0);
        assertEq(vault.lastBurnAt(), 0);
        assertEq(address(vault).balance, 1 ether);
    }

    /// A self-dealing price source that names its own poster for every second still gets each grid second paid once:
    /// four for the first burn, then one per window.
    function test_selfDealingSourceTakesAtMostOneFeePerWindow() public {
        address eve = makeAddr("eve");
        _configure(CEILING);
        _fund(10 ether);
        uint256 k = block.timestamp / 600;
        for (uint256 w; w < 6; ++w) {
            source.setGridWindow(k + w, eve);
            vault.buyAndBurn();
            assertEq(vault.owed(eve), (4 + w) * GRID_FEE);
            vm.warp(block.timestamp + 600);
        }
    }

    /// Seconds already settled stay settled across a price source change: the same grid second is never paid twice.
    function test_settledSecondsSurviveAPriceSourceChange() public {
        _configure(CEILING);
        _fund(1 ether);
        uint256 k = block.timestamp / 600;
        source.setGridWindow(k, keeper);
        vault.buyAndBurn();
        MockPriceSource next = new MockPriceSource(address(sag), RATE);
        next.setGridWindow(k + 1, makeAddr("next poster"));
        vm.prank(address(timelock));
        vault.setPriceSource(address(next));
        vm.warp(block.timestamp + 600);
        vault.buyAndBurn();
        assertEq(vault.owed(makeAddr("next poster")), GRID_FEE, "grid(k + 1) only");
        assertEq(vault.totalOwed(), 5 * GRID_FEE);
    }

    /// Fuzz: over a run of windows with fuzzed reports (posters, gaps, failed burns), each grid second is credited at
    /// most once, every credit is GRID_FEE to its reported poster, the spend is sized from the free balance after the
    /// credits, and the balance always covers totalOwed.
    function testFuzz_gridCreditsAndSolvency(uint256 seed, uint96 fund_) public {
        _configure(CEILING);
        _fund(bound(uint256(fund_), 0, 5 ether));
        address[3] memory posters = [keeper, makeAddr("p1"), makeAddr("p2")];
        uint256 k0 = block.timestamp / 600;
        uint256 credited;
        for (uint256 w; w < 8; ++w) {
            uint256 k = k0 + w;
            vm.warp(k * 600 + (seed >> (w * 4)) % 10);
            for (uint256 i; i < 4; ++i) {
                uint256 r = uint256(keccak256(abi.encode(seed, w, i)));
                uint256 j = k - r % 6 + 1; // windows k + 1 … k - 4: some out of range
                address poster = r >> 8 & 3 == 0 ? address(0) : posters[(r >> 16) % 3];
                source.setGridReading(i, j * 600 - 1, uint160(poster));
            }
            burner.setBurnReverts(uint256(keccak256(abi.encode(seed, w))) % 5 == 0);
            uint256 balance = address(vault).balance;
            uint256 owedBefore = vault.totalOwed();
            vm.recordLogs();
            try vault.buyAndBurn() returns (uint256 spent, uint256) {
                uint256 n = _gridCredits();
                credited += n * GRID_FEE;
                uint256 owedAfter = vault.totalOwed();
                assertEq(owedAfter, owedBefore + n * GRID_FEE);
                assertEq(spent, _min((balance - owedAfter) * 500 / 10_000, CEILING), "the spend excludes credits");
                assertGe(spent, n * GRID_FEE, "a burn spends at least what it pays for its readings");
            } catch {
                assertEq(vault.totalOwed(), owedBefore, "a refused burn credits nothing");
                assertEq(address(vault).balance, balance);
            }
            assertGe(address(vault).balance, vault.totalOwed(), "solvent");
        }
        assertEq(vault.totalOwed(), credited);
        assertEq(vault.owed(posters[0]) + vault.owed(posters[1]) + vault.owed(posters[2]), credited);
        // each second once: no more credits than distinct grid seconds in the run's reach (8 windows + 3 anchors)
        assertLe(credited, 11 * GRID_FEE);
        for (uint256 i; i < 3; ++i) {
            uint256 o = vault.owed(posters[i]);
            if (o == 0) continue;
            vm.prank(posters[i]);
            vault.claim(posters[i]);
            assertEq(posters[i].balance, o);
        }
        assertEq(vault.totalOwed(), 0);
    }

    /// grid(j) = j·600 - 1, the second before window j opens.
    function _gridOf(uint256 j) internal pure returns (uint256) {
        return j * 600 - 1;
    }

    /// The GridFeeCredited logs recorded since vm.recordLogs().
    function _gridCredits() internal view returns (uint256 n) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == IBurnVault.GridFeeCredited.selector) ++n;
        }
    }

    // ------------------------------------------------------------------------------------------------------------
    // Fuzz: the spend, the floor and the only way out
    // ------------------------------------------------------------------------------------------------------------

    function testFuzz_spendIsMinOfFivePercentAndMaxSpend(uint256 balance, uint256 maxSpend_) public {
        balance = bound(balance, 0, 1e30);
        maxSpend_ = bound(maxSpend_, 0, CEILING);
        _configure(maxSpend_);
        vm.deal(address(vault), balance);
        uint256 expected = _min(balance * 500 / 10_000, maxSpend_);
        assertEq(vault.previewSpend(), expected);
        if (expected == 0) {
            vm.expectRevert(IBurnVault.NothingToSpend.selector);
            vault.buyAndBurn();
            return;
        }
        (uint256 spent, uint256 burned) = vault.buyAndBurn();
        assertEq(spent, expected);
        assertLe(spent * 10_000, balance * 500);
        assertLe(spent, maxSpend_);
        assertEq(address(vault).balance, balance - spent);
        assertGe(burned, BurnMath.floorOutOf(spent * RATE / 1e18, DISCOUNT));
    }

    /// DEAD gains at least max(floor, burner minOut) on every success, and a call succeeds exactly when it does.
    function testFuzz_deadGainsAtLeastMinOut(uint256 discount, uint256 quoteRate, uint256 fillRate, uint256 theirMinOut)
        public
    {
        discount = bound(discount, 100, 3_000);
        quoteRate = bound(quoteRate, 0, 1e30);
        fillRate = bound(fillRate, 0, 1e30);
        theirMinOut = bound(theirMinOut, 0, 1e30);
        BurnVault v = new BurnVault(address(timelock), discount, CEILING, GRID_FEE, deployer);
        MockBurner b = new MockBurner(v, sag, fillRate);
        source.setTokensPerEth(quoteRate);
        b.setMinOutReply(theirMinOut);
        vm.startPrank(address(timelock));
        v.setToken(address(sag));
        v.setPriceSource(address(source));
        v.setBurner(address(b));
        v.setMaxSpend(CEILING);
        vm.stopPrank();
        vm.deal(address(v), 1 ether);

        uint256 spend = 0.05 ether;
        uint256 floorOut = spend * quoteRate / 1e18 * (10_000 - discount) / 10_000;
        uint256 minOut = floorOut > theirMinOut ? floorOut : theirMinOut;
        uint256 delivered = spend * fillRate / 1e18;
        uint256 deadBefore = sag.balanceOf(DEAD);
        if (floorOut == 0) {
            vm.expectRevert(IBurnVault.NothingToSpend.selector);
            v.buyAndBurn();
        } else if (delivered < minOut) {
            vm.expectRevert(abi.encodeWithSelector(IBurnVault.BurnShort.selector, delivered, minOut));
            v.buyAndBurn();
        } else {
            vm.expectEmit(address(v));
            emit IBurnVault.BoughtAndBurned(address(this), address(b), spend, delivered, minOut, floorOut);
            (uint256 spent, uint256 burned) = v.buyAndBurn();
            assertEq(spent, spend);
            assertEq(burned, delivered);
            assertGe(sag.balanceOf(DEAD) - deadBefore, minOut);
            assertEq(address(b).balance, spend);
            return;
        }
        assertEq(address(v).balance, 1 ether);
        assertEq(v.lastBurnAt(), 0);
    }

    /// No call but buyAndBurn lowers the balance: arbitrary calldata, from anyone or from the timelock.
    function testFuzz_onlyBuyAndBurnMovesEth(address caller, bool asTimelock, bytes calldata data) public {
        vm.assume(data.length < 4 || bytes4(data[:4]) != vault.buyAndBurn.selector);
        _configure(CEILING);
        _fund(1 ether);
        uint256 before = address(vault).balance;
        vm.prank(asTimelock ? address(timelock) : caller);
        (bool ok,) = address(vault).call(data);
        ok; // success or failure, the balance must not fall
        assertGe(address(vault).balance, before);
    }

    /// Every vault function, called by the timelock with fuzzed arguments: only buyAndBurn moves ETH, by its spend
    /// (claim moves only credited fees, and the timelock is never credited).
    function testFuzz_everyFunctionMovesEthOnlyByASpend(uint8 which, address a, uint256 x) public {
        _configure(CEILING);
        _fund(1 ether);
        bytes[13] memory calls_ = [
            abi.encodeCall(vault.claim, (a)),
            abi.encodeCall(vault.expire, (a)),
            abi.encodeCall(vault.deposit, ()),
            abi.encodeCall(vault.buyAndBurn, ()),
            abi.encodeCall(vault.previewSpend, ()),
            abi.encodeCall(vault.setToken, (a)),
            abi.encodeCall(vault.setPriceSource, (a)),
            abi.encodeCall(vault.setBurner, (a)),
            abi.encodeCall(vault.setMaxSpend, (x)),
            abi.encodeCall(vault.totals, ()),
            abi.encodeCall(vault.token, ()),
            abi.encodeCall(vault.maxSpendCeiling, ()),
            abi.encodeCall(vault.lastBurnAt, ())
        ];
        uint256 i = which % calls_.length;
        uint256 before = address(vault).balance;
        uint256 expectedSpend = vault.previewSpend();
        vm.prank(address(timelock));
        (bool ok,) = address(vault).call(calls_[i]);
        if (i == 3 && ok) assertEq(address(vault).balance, before - expectedSpend);
        else assertEq(address(vault).balance, before);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Gas snapshot (snapshots/BurnVault.json)
    // ------------------------------------------------------------------------------------------------------------

    /// What each call costs the contract frame that makes it, cold, each in its own transaction (isolation): the
    /// deploying CREATE, a market's collectFees, an extension's deposit, the timelock's setters and a keeper's
    /// buyAndBurn. The buyAndBurn rows include the mock modules (a quote, a minOut and a mint to DEAD); the P4.4
    /// burner's swap comes on top. Calldata and the 21,000 intrinsic gas of the enclosing transaction are not
    /// included.
    /// forge-config: default.isolate = true
    function test_gas() public {
        ValueGasMeter meter = new ValueGasMeter();
        vm.deal(address(meter), 100 ether);
        CreateGasMeter creator = new CreateGasMeter();
        (address deployed, uint256 deployGas) = creator.deploy(
            abi.encodePacked(
                type(BurnVault).creationCode, abi.encode(address(meter), DISCOUNT, CEILING, GRID_FEE, deployer)
            )
        );
        _snap("deploy_create", deployGas);
        BurnVault v = BurnVault(payable(deployed));
        MockBurner b = new MockBurner(v, sag, RATE);
        // the launch setup in one call (the deploy's), on a vault whose bootstrapper is the meter
        (address booted,) = creator.deploy(
            abi.encodePacked(
                type(BurnVault).creationCode, abi.encode(address(meter), DISCOUNT, CEILING, GRID_FEE, address(meter))
            )
        );
        BurnVault bv = BurnVault(payable(booted));
        MockBurner bb = new MockBurner(bv, sag, RATE);
        _snap(
            "bootstrap",
            meter.measure(
                booted, 0, abi.encodeCall(bv.bootstrap, (address(sag), address(source), address(bb), CEILING))
            )
        );

        _snap("deposit_first", meter.measure(address(v), 1 ether, abi.encodeCall(v.deposit, ())));
        _snap("deposit_again", meter.measure(address(v), 1 ether, abi.encodeCall(v.deposit, ())));
        _snap("receive_collectFees", meter.measure(address(v), 1 ether, ""));
        _snap("setToken", meter.measure(address(v), 0, abi.encodeCall(v.setToken, (address(sag)))));
        _snap("setPriceSource", meter.measure(address(v), 0, abi.encodeCall(v.setPriceSource, (address(source)))));
        _snap("setBurner", meter.measure(address(v), 0, abi.encodeCall(v.setBurner, (address(b)))));
        _snap("setMaxSpend", meter.measure(address(v), 0, abi.encodeCall(v.setMaxSpend, (CEILING))));
        _snap("previewSpend", meter.measure(address(v), 0, abi.encodeCall(v.previewSpend, ())));
        _snap("buyAndBurn_first", meter.measure(address(v), 0, abi.encodeCall(v.buyAndBurn, ())));
        vm.warp(block.timestamp + 600);
        _snap("buyAndBurn_later", meter.measure(address(v), 0, abi.encodeCall(v.buyAndBurn, ())));
        (, uint256 spent,) = v.totals();
        assertEq(spent, 2 * CEILING); // 5% of 3 ETH and of 2.9 ETH, both capped at 0.1 ETH
        // grid fees: a burn after a pause pays four readings (owed and bitmap words cold), the next window's one
        vm.warp(block.timestamp + 600);
        source.setGridWindow(block.timestamp / 600, keeper);
        _snap("buyAndBurn_grid4", meter.measure(address(v), 0, abi.encodeCall(v.buyAndBurn, ())));
        vm.warp(block.timestamp + 600);
        source.setGridWindow(block.timestamp / 600, keeper);
        _snap("buyAndBurn_grid1", meter.measure(address(v), 0, abi.encodeCall(v.buyAndBurn, ())));
        assertEq(v.owed(keeper), 5 * GRID_FEE);
        vm.prank(keeper);
        uint256 g = gasleft();
        v.claim(keeper);
        _snap("claim", g - gasleft());
        vm.warp(block.timestamp + 600);
        source.setGridWindow(block.timestamp / 600, keeper);
        v.buyAndBurn();
        vm.warp(block.timestamp + 90 days);
        g = gasleft();
        v.expire(keeper);
        _snap("expire", g - gasleft());
    }

    function _snap(string memory name, uint256 used) internal {
        vm.snapshotValue("BurnVault", name, used);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------------------------------------------------

    function _configure(uint256 maxSpend_) internal {
        vm.startPrank(address(timelock));
        vault.setToken(address(sag));
        vault.setPriceSource(address(source));
        vault.setBurner(address(burner));
        vault.setMaxSpend(maxSpend_);
        vm.stopPrank();
    }

    function _fund(uint256 amount) internal {
        vm.deal(funder, amount);
        vm.prank(funder);
        vault.deposit{value: amount}();
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
