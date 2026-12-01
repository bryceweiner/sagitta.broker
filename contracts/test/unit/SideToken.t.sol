// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "solady/tokens/ERC20.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {LibString} from "solady/utils/LibString.sol";
import {SideToken} from "../../src/core/SideToken.sol";
import {SideTokenClones} from "../../src/core/lib/SideTokenClones.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {GasMeter} from "../utils/GasMeter.sol";
import {SideTokenFactoryHarness} from "../utils/SideTokenFactoryHarness.sol";

/// SideToken (docs/design/core.md §3.2) and its clone helper: the ABI against ISideToken, the one-shot factory-only
/// initializer, market-only mint, burn and pull, supply accounting, EIP-2612 permit with Permit2's infinite allowance
/// off (D-24), the storage layout, the EIP-1167 runtime under Solady's creation code, CREATE2 prediction and a fixed
/// CREATE2 vector.
contract SideTokenTest is Test {
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    /// @dev A fixed CREATE2 vector for a clone of VECTOR_IMPL deployed by VECTOR_FACTORY. Recomputed by hand:
    /// keccak256(0xff ‖ VECTOR_FACTORY ‖ VECTOR_SALT ‖ VECTOR_INIT_CODE_HASH)[12:] = VECTOR_TOKEN.
    /// packages/sdk/test/side-token-create2.json carries the same vector.
    address internal constant VECTOR_IMPL = 0x00000000000000000000000000000000000051DE;
    address internal constant VECTOR_FACTORY = 0x000000000000000000000000000000000000FaC7;
    bytes32 internal constant VECTOR_INIT_CODE_HASH =
        0x0f68f117e4ff0b56e0953bc44c2f34e31d2592f61642fa52575e97c011c2c713;
    bytes32 internal constant VECTOR_SALT = 0x00000000000000000000000000000000000000003f9fe623ddef35e1cf09aba4;
    address internal constant VECTOR_TOKEN = 0x5a9177a0392e6d82512cE5F76a87FD755a5552d3;
    /// @dev What two other clone kinds hash to for VECTOR_IMPL: the EIP-1167 reference creation code (OpenZeppelin
    /// `Clones`) and Solady's two-argument clone (0age's proxy). An address predicted with either is wrong on this
    /// factory.
    bytes32 internal constant VECTOR_EIP1167_REFERENCE_HASH =
        0xc3df2ab9f6c60491cb572ebc731beb80e6f8ccf4a6f5cc15e611f1bbb5318485;
    bytes32 internal constant VECTOR_SOLADY_MINIMAL_HASH =
        0x1a9c59d04ecbc15477a427de51b19d36324a94a7224d7c7bd899127b979f05dc;

    SideTokenFactoryHarness internal factory;
    SideToken internal impl;
    SideToken internal up;
    SideToken internal down;

    address internal market = makeAddr("market");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_800_000_000);
        factory = new SideTokenFactoryHarness(address(0));
        impl = SideToken(factory.SIDE_IMPL());
        up = SideToken(factory.list(bytes32(uint256(1)), market, 0, "Sagitta PONS UP", "PONSUP"));
        down = SideToken(factory.list(bytes32(uint256(2)), market, 1, "Sagitta PONS DOWN", "PONSDN"));
    }

    // ------------------------------------------------------------------------------------------------------------
    // ABI
    // ------------------------------------------------------------------------------------------------------------

    /// SideToken cannot inherit ISideToken (the interface redeclares Solady's ERC-20 events), so this pins the ABI.
    /// Each `C.f.selector` below only compiles if `f` exists: on SideToken for what it declares, on its base ERC20
    /// (whose public functions SideToken inherits) for the rest. Each must equal the interface's selector, and their
    /// XOR must equal the interface id, so a function added to ISideToken fails this test until it is implemented.
    function test_abiMatchesISideToken() public pure {
        bytes4[19] memory have = [
            SideToken.name.selector,
            SideToken.symbol.selector,
            ERC20.decimals.selector,
            ERC20.totalSupply.selector,
            ERC20.balanceOf.selector,
            ERC20.allowance.selector,
            ERC20.approve.selector,
            ERC20.transfer.selector,
            ERC20.transferFrom.selector,
            ERC20.nonces.selector,
            ERC20.permit.selector,
            ERC20.DOMAIN_SEPARATOR.selector,
            SideToken.initialize.selector,
            SideToken.factory.selector,
            SideToken.market.selector,
            SideToken.side.selector,
            SideToken.mint.selector,
            SideToken.burn.selector,
            SideToken.marketPull.selector
        ];
        bytes4[19] memory want = [
            ISideToken.name.selector,
            ISideToken.symbol.selector,
            ISideToken.decimals.selector,
            ISideToken.totalSupply.selector,
            ISideToken.balanceOf.selector,
            ISideToken.allowance.selector,
            ISideToken.approve.selector,
            ISideToken.transfer.selector,
            ISideToken.transferFrom.selector,
            ISideToken.nonces.selector,
            ISideToken.permit.selector,
            ISideToken.DOMAIN_SEPARATOR.selector,
            ISideToken.initialize.selector,
            ISideToken.factory.selector,
            ISideToken.market.selector,
            ISideToken.side.selector,
            ISideToken.mint.selector,
            ISideToken.burn.selector,
            ISideToken.marketPull.selector
        ];
        bytes4 xor;
        for (uint256 i; i < have.length; ++i) {
            assertEq(have[i], want[i]);
            xor ^= have[i];
        }
        assertEq(xor, type(ISideToken).interfaceId);
        // Solady emits the standard topics; the interface declares the same events.
        assertEq(ISideToken.Transfer.selector, keccak256("Transfer(address,address,uint256)"));
        assertEq(ISideToken.Approval.selector, keccak256("Approval(address,address,uint256)"));
        assertEq(ISideToken.Initialized.selector, keccak256("Initialized(address,uint8,string,string)"));
        // The clone helper's error is the factory's.
        assertEq(SideTokenClones.SaltTaken.selector, IFactoryBase.SaltTaken.selector);
    }

    function test_noOwnerAndEighteenDecimals() public {
        (bool ok,) = address(up).call(abi.encodeWithSignature("owner()"));
        assertFalse(ok, "no owner");
        assertEq(up.decimals(), 18);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Initialization
    // ------------------------------------------------------------------------------------------------------------

    function test_initializeBindsMarketSideAndMetadata() public {
        address token = factory.deploy(bytes32(uint256(3)));
        vm.expectEmit(token);
        emit ISideToken.Initialized(market, 1, "Sagitta PONS DOWN", "PONSDN");
        factory.initialize(token, market, 1, "Sagitta PONS DOWN", "PONSDN");
        SideToken t = SideToken(token);
        assertEq(t.market(), market);
        assertEq(t.side(), 1);
        assertEq(t.name(), "Sagitta PONS DOWN");
        assertEq(t.symbol(), "PONSDN");
        assertEq(t.factory(), address(factory));
        assertEq(t.totalSupply(), 0);
    }

    function test_implementationIsLocked() public {
        assertEq(impl.factory(), address(factory));
        assertEq(impl.market(), address(1));
        vm.prank(address(factory));
        vm.expectRevert(ISideToken.AlreadyInitialized.selector);
        impl.initialize(market, 0, "Sagitta PONS UP", "PONSUP");
        vm.prank(market);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyMarket.selector, market));
        impl.mint(alice, 1);
    }

    function test_initializeRunsOnce() public {
        vm.prank(address(factory));
        vm.expectRevert(ISideToken.AlreadyInitialized.selector);
        up.initialize(makeAddr("otherMarket"), 1, "Sagitta X DOWN", "XDN");
        assertEq(up.market(), market);
        assertEq(up.side(), 0);
        assertEq(up.name(), "Sagitta PONS UP");
    }

    /// Fix round 4: only the factory, or the market binding the clone to itself (an epoch roll), initializes.
    function testFuzz_onlyFactoryInitializes(address caller) public {
        vm.assume(caller != address(factory) && caller != market);
        address token = factory.deploy(bytes32(uint256(3)));
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyFactory.selector, caller));
        ISideToken(token).initialize(market, 0, "Sagitta PONS UP", "PONSUP");
    }

    /// Fix round 4 (epochs): a market binds a clone to itself, and only to itself.
    function test_marketBindsAnEpochCloneToItselfOnly() public {
        address token = factory.deploy(bytes32(uint256(4)));
        vm.prank(market);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyFactory.selector, market));
        ISideToken(token).initialize(makeAddr("otherMarket"), 0, "Sagitta PONS UP #1", "PONSUP1");
        vm.prank(market);
        ISideToken(token).initialize(market, 1, "Sagitta PONS DOWN #1", "PONSDN1");
        assertEq(ISideToken(token).market(), market);
        assertEq(ISideToken(token).side(), 1);
        vm.prank(market);
        vm.expectRevert(ISideToken.AlreadyInitialized.selector);
        ISideToken(token).initialize(market, 1, "Sagitta PONS DOWN #1", "PONSDN1");
    }

    /// P1 follow-up (round-4 governance Low): a contract the factory did not create cannot bind a clone of the verified
    /// implementation to itself, so nobody can mint a working lookalike named like a real side token (the PoC
    /// inverted). The factory's own markets still bind their epoch tokens.
    function test_selfBindNeedsAMarketTheFactoryCreated() public {
        address stranger = makeAddr("stranger");
        address token = factory.deploy(bytes32(uint256(5)));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyFactory.selector, stranger));
        ISideToken(token).initialize(stranger, 0, "Sagitta PONS UP", "PONSUP");
        assertEq(ISideToken(token).market(), address(0), "still unbound");
        // once the factory records it as one of its markets, the same call binds
        factory.setMarket(stranger, true);
        vm.prank(stranger);
        ISideToken(token).initialize(stranger, 0, "Sagitta PONS UP #1", "PONSUP1");
        assertEq(ISideToken(token).market(), stranger);
    }

    function test_initializeRejectsBadParams() public {
        address token = factory.deploy(bytes32(uint256(3)));
        string memory len31 = "Sagitta ABCDEFGHIJKLMNOPQR DOWN";
        string memory len32 = "Sagitta ABCDEFGHIJKLMNOPQRS DOWN";
        assertEq(bytes(len31).length, 31);
        assertEq(bytes(len32).length, 32);

        vm.expectRevert(SideToken.BadParams.selector);
        factory.initialize(token, address(0), 0, "n", "s");
        vm.expectRevert(SideToken.BadParams.selector);
        factory.initialize(token, market, 2, "n", "s");
        vm.expectRevert(SideToken.BadParams.selector);
        factory.initialize(token, market, 0, "", "s");
        vm.expectRevert(SideToken.BadParams.selector);
        factory.initialize(token, market, 0, "n", "");
        vm.expectRevert(SideToken.BadParams.selector);
        factory.initialize(token, market, 0, len32, "s");
        vm.expectRevert(SideToken.BadParams.selector);
        factory.initialize(token, market, 0, "n", len32);

        // 31 bytes is the most the packed slot holds.
        factory.initialize(token, market, 0, len31, len31);
        assertEq(SideToken(token).name(), len31);
        assertEq(SideToken(token).symbol(), len31);
    }

    /// The longest names D-30 produces: a 12-character symbol on the DOWN side.
    function test_longestFactoryNamesFit() public {
        address token = factory.list(bytes32(uint256(3)), market, 1, "Sagitta ABCDEFGHIJKL DOWN", "ABCDEFGHIJKLDN");
        assertEq(SideToken(token).name(), "Sagitta ABCDEFGHIJKL DOWN");
        assertEq(SideToken(token).symbol(), "ABCDEFGHIJKLDN");
    }

    function testFuzz_metadataRoundTripsOrReverts(string memory name_, string memory symbol_) public {
        address token = factory.deploy(bytes32(uint256(3)));
        uint256 n = bytes(name_).length;
        uint256 s = bytes(symbol_).length;
        if (n == 0 || n > 31 || s == 0 || s > 31) {
            vm.expectRevert(SideToken.BadParams.selector);
            factory.initialize(token, market, 0, name_, symbol_);
            return;
        }
        factory.initialize(token, market, 0, name_, symbol_);
        assertEq(SideToken(token).name(), name_);
        assertEq(SideToken(token).symbol(), symbol_);
    }

    function test_uninitializedCloneIsInert() public {
        SideToken t = SideToken(factory.deploy(bytes32(uint256(3))));
        assertEq(t.market(), address(0));
        assertEq(t.name(), "");
        assertEq(t.symbol(), "");
        vm.prank(market);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyMarket.selector, market));
        t.mint(alice, 1);
    }

    function test_storageLayoutPinned() public view {
        // Slot 0: market (bits 0-159) and side (bits 160-167). Slots 1 and 2: the packed name and symbol.
        assertEq(vm.load(address(down), bytes32(uint256(0))), bytes32(uint256(uint160(market)) | (uint256(1) << 160)));
        assertEq(vm.load(address(down), bytes32(uint256(1))), LibString.packOne("Sagitta PONS DOWN"));
        assertEq(vm.load(address(down), bytes32(uint256(2))), LibString.packOne("PONSDN"));
        assertEq(vm.load(address(up), bytes32(uint256(0))), bytes32(uint256(uint160(market))));
        assertEq(vm.load(address(impl), bytes32(uint256(0))), bytes32(uint256(1)), "implementation locked");
        assertEq(vm.load(address(impl), bytes32(uint256(1))), bytes32(0));
    }

    // ------------------------------------------------------------------------------------------------------------
    // Mint, burn, pull: market only
    // ------------------------------------------------------------------------------------------------------------

    function testFuzz_onlyMarketMintsBurnsAndPulls(address caller, address to, uint256 amount) public {
        vm.assume(caller != market);
        vm.prank(market);
        up.mint(alice, 100);

        vm.startPrank(caller);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyMarket.selector, caller));
        up.mint(to, amount);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyMarket.selector, caller));
        up.burn(amount);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyMarket.selector, caller));
        up.marketPull(alice, amount);
        vm.stopPrank();

        assertEq(up.totalSupply(), 100);
        assertEq(up.balanceOf(alice), 100);
    }

    function test_marketIsBoundPerToken() public {
        address otherMarket = makeAddr("otherMarket");
        SideToken other = SideToken(factory.list(bytes32(uint256(3)), otherMarket, 0, "Sagitta X UP", "XUP"));
        vm.prank(market);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyMarket.selector, market));
        other.mint(alice, 1);
        vm.prank(otherMarket);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyMarket.selector, otherMarket));
        up.mint(alice, 1);
    }

    function test_mintEmitsTransferFromZero() public {
        vm.expectEmit(address(up));
        emit ISideToken.Transfer(address(0), alice, 5e18);
        vm.prank(market);
        up.mint(alice, 5e18);
        assertEq(up.balanceOf(alice), 5e18);
        assertEq(up.totalSupply(), 5e18);
    }

    function test_mintOverflowReverts() public {
        vm.startPrank(market);
        up.mint(alice, type(uint256).max);
        vm.expectRevert(ERC20.TotalSupplyOverflow.selector);
        up.mint(bob, 1);
        vm.stopPrank();
    }

    function test_marketPullMovesIntoCustodyWithoutAllowance() public {
        vm.startPrank(market);
        up.mint(alice, 10);
        vm.expectEmit(address(up));
        emit ISideToken.Transfer(alice, market, 4);
        up.marketPull(alice, 4);
        vm.stopPrank();
        assertEq(up.balanceOf(alice), 6);
        assertEq(up.balanceOf(market), 4);
        assertEq(up.allowance(alice, market), 0);
        assertEq(up.totalSupply(), 10, "pulled shares stay in supply");
    }

    function test_marketPullBeyondBalanceReverts() public {
        vm.startPrank(market);
        up.mint(alice, 10);
        vm.expectRevert(ERC20.InsufficientBalance.selector);
        up.marketPull(alice, 11);
        vm.stopPrank();
    }

    /// marketPull is the only allowance bypass: the market's plain transferFrom still needs one.
    function test_marketHasNoImplicitAllowance() public {
        vm.prank(market);
        up.mint(alice, 10);
        vm.prank(market);
        vm.expectRevert(ERC20.InsufficientAllowance.selector);
        // The call reverts, so there is no return value to check.
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        up.transferFrom(alice, market, 1);
    }

    function test_burnTakesOnlyTheMarketsOwnBalance() public {
        vm.startPrank(market);
        up.mint(alice, 10);
        up.marketPull(alice, 3);
        vm.expectEmit(address(up));
        emit ISideToken.Transfer(market, address(0), 2);
        up.burn(2);
        vm.expectRevert(ERC20.InsufficientBalance.selector);
        up.burn(2);
        vm.stopPrank();
        assertEq(up.balanceOf(market), 1);
        assertEq(up.balanceOf(alice), 7, "a holder's balance is never burned");
        assertEq(up.totalSupply(), 8);
    }

    /// Solady lets a holder transfer to address(0). That is not a burn: the supply stays and the shares are stranded
    /// at address(0). Only the market's burn, Transfer(market, 0), lowers the supply.
    function test_transferToZeroIsNotABurn() public {
        vm.prank(market);
        up.mint(alice, 100);
        vm.expectEmit(address(up));
        emit ISideToken.Transfer(alice, address(0), 30);
        vm.prank(alice);
        assertTrue(up.transfer(address(0), 30));
        assertEq(up.totalSupply(), 100, "not a burn");
        assertEq(up.balanceOf(address(0)), 30, "stranded");

        vm.startPrank(market);
        up.marketPull(alice, 20);
        vm.expectEmit(address(up));
        emit ISideToken.Transfer(market, address(0), 20);
        up.burn(20);
        vm.stopPrank();
        assertEq(up.totalSupply(), 80);
        assertEq(up.balanceOf(address(0)), 30, "a burn credits no one");
    }

    function testFuzz_supplyAccounting(uint128 toAlice, uint128 toBob, uint128 pull, uint128 burnt) public {
        vm.startPrank(market);
        up.mint(alice, toAlice);
        up.mint(bob, toBob);
        pull = uint128(bound(pull, 0, toAlice));
        up.marketPull(alice, pull);
        burnt = uint128(bound(burnt, 0, pull));
        up.burn(burnt);
        vm.stopPrank();
        assertEq(up.totalSupply(), uint256(toAlice) + toBob - burnt);
        assertEq(up.balanceOf(alice) + up.balanceOf(bob) + up.balanceOf(market), up.totalSupply());
        assertEq(up.balanceOf(market), pull - burnt);
        assertEq(down.totalSupply(), 0, "the other side is untouched");
    }

    function test_transfersArePlain() public {
        vm.prank(market);
        up.mint(alice, 100);
        vm.prank(alice);
        assertTrue(up.transfer(bob, 40));
        vm.prank(alice);
        assertTrue(up.approve(bob, 10));
        vm.prank(bob);
        assertTrue(up.transferFrom(alice, bob, 10));
        assertEq(up.balanceOf(alice), 50);
        assertEq(up.balanceOf(bob), 50);
        assertEq(up.allowance(alice, bob), 0);
        assertEq(up.totalSupply(), 100, "no fee, no burn");
    }

    // ------------------------------------------------------------------------------------------------------------
    // EIP-2612 permit and Permit2
    // ------------------------------------------------------------------------------------------------------------

    function test_domainSeparatorUsesStoredNameAndCloneAddress() public view {
        bytes32 expected = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Sagitta PONS UP"), keccak256("1"), block.chainid, address(up))
        );
        assertEq(up.DOMAIN_SEPARATOR(), expected);
        assertTrue(up.DOMAIN_SEPARATOR() != down.DOMAIN_SEPARATOR());
    }

    function testFuzz_permit(uint256 ownerKey, address spender, uint256 value, uint256 deadline) public {
        ownerKey = bound(ownerKey, 1, SECP256K1_ORDER - 1);
        deadline = bound(deadline, block.timestamp, type(uint256).max);
        address owner = vm.addr(ownerKey);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, _permitDigest(up, owner, spender, value, 0, deadline));

        vm.expectEmit(address(up));
        emit ISideToken.Approval(owner, spender, value);
        up.permit(owner, spender, value, deadline, v, r, s);
        assertEq(up.allowance(owner, spender), value);
        assertEq(up.nonces(owner), 1);

        vm.expectRevert(ERC20.InvalidPermit.selector);
        up.permit(owner, spender, value, deadline, v, r, s);
    }

    function test_permitThenTransferFrom() public {
        uint256 key = 0xA11CE;
        address owner = vm.addr(key);
        vm.prank(market);
        up.mint(owner, 10);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _permitDigest(up, owner, bob, 6, 0, block.timestamp));
        up.permit(owner, bob, 6, block.timestamp, v, r, s);
        vm.prank(bob);
        assertTrue(up.transferFrom(owner, bob, 6));
        assertEq(up.balanceOf(bob), 6);
        assertEq(up.allowance(owner, bob), 0);
    }

    function test_permitRejectsExpiredWrongSignerAndOtherSide() public {
        uint256 key = 0xA11CE;
        address owner = vm.addr(key);
        uint256 deadline = block.timestamp + 1 hours;

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _permitDigest(up, owner, bob, 1, 0, block.timestamp - 1));
        vm.expectRevert(ERC20.PermitExpired.selector);
        up.permit(owner, bob, 1, block.timestamp - 1, v, r, s);

        (v, r, s) = vm.sign(0xB0B, _permitDigest(up, owner, bob, 1, 0, deadline));
        vm.expectRevert(ERC20.InvalidPermit.selector);
        up.permit(owner, bob, 1, deadline, v, r, s);

        // A permit for UP cannot be replayed on DOWN: each clone has its own domain.
        (v, r, s) = vm.sign(key, _permitDigest(up, owner, bob, 1, 0, deadline));
        vm.expectRevert(ERC20.InvalidPermit.selector);
        down.permit(owner, bob, 1, deadline, v, r, s);
        up.permit(owner, bob, 1, deadline, v, r, s);
        assertEq(up.allowance(owner, bob), 1);
        assertEq(down.allowance(owner, bob), 0);
    }

    function test_permit2HasNoStandingAllowance() public {
        vm.prank(market);
        up.mint(alice, 100);
        assertEq(up.allowance(alice, PERMIT2), 0);
        vm.prank(PERMIT2);
        vm.expectRevert(ERC20.InsufficientAllowance.selector);
        // The call reverts, so there is no return value to check.
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        up.transferFrom(alice, PERMIT2, 1);
        // A finite approval works (Solady's infinite-allowance guard would have reverted it).
        vm.prank(alice);
        up.approve(PERMIT2, 5);
        assertEq(up.allowance(alice, PERMIT2), 5);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Clones and salts
    // ------------------------------------------------------------------------------------------------------------

    /// The runtime is the canonical EIP-1167 proxy; the creation code in front of it is Solady's, not the reference.
    function test_cloneRuntimeIsEip1167AndCreationCodeIsSolady() public view {
        bytes memory runtime =
            abi.encodePacked(hex"363d3d373d3d3d363d73", address(impl), hex"5af43d82803e903d91602b57fd5bf3");
        assertEq(address(up).code, runtime);
        assertEq(address(down).code, runtime);
        assertEq(runtime.length, 45);
        assertEq(SideTokenClones.initCode(address(impl)), abi.encodePacked(hex"61002d3d81600a3d39f3", runtime));
        assertEq(factory.sideTokenInitCodeHash(), keccak256(SideTokenClones.initCode(address(impl))));
    }

    /// Three clone kinds, three init code hashes, for the same implementation: only this library's predicts the clone.
    function test_initCodeHashDiffersFromOtherCloneKinds() public pure {
        bytes memory runtime =
            abi.encodePacked(hex"363d3d373d3d3d363d73", VECTOR_IMPL, hex"5af43d82803e903d91602b57fd5bf3");
        bytes memory eipReference = abi.encodePacked(hex"3d602d80600a3d3981f3", runtime);
        assertEq(SideTokenClones.initCode(VECTOR_IMPL).length, 55);
        assertEq(eipReference.length, 55, "same length, different bytes");
        assertEq(SideTokenClones.initCodeHash(VECTOR_IMPL), VECTOR_INIT_CODE_HASH);
        assertEq(keccak256(eipReference), VECTOR_EIP1167_REFERENCE_HASH);
        assertEq(LibClone.initCode(VECTOR_IMPL).length, 53);
        assertEq(LibClone.initCodeHash(VECTOR_IMPL), VECTOR_SOLADY_MINIMAL_HASH);
        assertTrue(VECTOR_INIT_CODE_HASH != VECTOR_EIP1167_REFERENCE_HASH);
        assertTrue(VECTOR_INIT_CODE_HASH != VECTOR_SOLADY_MINIMAL_HASH);
    }

    function testFuzz_predictMatchesCreate2AndDeploy(uint96 tail, address lister) public {
        bytes32 salt = bytes32(uint256(tail));
        address predicted = factory.predictSideToken(salt);
        vm.assume(predicted.code.length == 0);
        assertEq(predicted, vm.computeCreate2Address(salt, factory.sideTokenInitCodeHash(), address(factory)));
        vm.prank(lister);
        assertEq(factory.deploy(salt), predicted);
    }

    function testFuzz_listerSaltIsTheListersOnly(address lister, address other, uint96 tail) public {
        vm.assume(lister != address(0) && other != lister);
        bytes32 salt = bytes32((uint256(uint160(lister)) << 96) | tail);
        vm.prank(other);
        vm.expectRevert(LibClone.SaltDoesNotStartWith.selector);
        factory.deploy(salt);
        vm.prank(lister);
        assertEq(factory.deploy(salt), factory.predictSideToken(salt));
    }

    function test_reusedSaltRevertsSaltTaken() public {
        bytes32 salt = bytes32(uint256(1));
        assertEq(factory.predictSideToken(salt), address(up));
        vm.expectRevert(abi.encodeWithSelector(SideTokenClones.SaltTaken.selector, salt, address(up)));
        factory.deploy(salt);
    }

    function test_cloneAddressIsMarketIndependent() public {
        // Same salt, same factory and implementation: the same address whatever market the token is bound to.
        address predicted = factory.predictSideToken(bytes32(uint256(3)));
        address token = factory.list(bytes32(uint256(3)), makeAddr("anyMarket"), 1, "Sagitta Y DOWN", "YDN");
        assertEq(token, predicted);
    }

    /// End to end on the vector: an implementation whose FACTORY is VECTOR_FACTORY is placed at VECTOR_IMPL, the
    /// harness at VECTOR_FACTORY, and the listing lands at VECTOR_TOKEN.
    function test_vectorSaltLandsOnPredictedAddress() public {
        vm.prank(VECTOR_FACTORY);
        SideToken source = new SideToken();
        vm.etch(VECTOR_IMPL, address(source).code);
        vm.store(VECTOR_IMPL, bytes32(0), bytes32(uint256(1))); // locked, as its constructor would leave it
        vm.etch(VECTOR_FACTORY, address(new SideTokenFactoryHarness(VECTOR_IMPL)).code);
        SideTokenFactoryHarness f = SideTokenFactoryHarness(VECTOR_FACTORY);

        assertEq(f.sideTokenInitCodeHash(), VECTOR_INIT_CODE_HASH);
        assertEq(f.predictSideToken(VECTOR_SALT), VECTOR_TOKEN);

        address token = f.list(VECTOR_SALT, market, 0, "Sagitta PONS UP", "PONSUP");
        assertEq(token, VECTOR_TOKEN);
        assertEq(SideToken(token).market(), market);
        assertEq(SideToken(token).factory(), VECTOR_FACTORY);
        vm.prank(market);
        SideToken(token).mint(alice, 1);
        assertEq(SideToken(token).balanceOf(alice), 1);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Gas snapshot (snapshots/SideToken.json)
    // ------------------------------------------------------------------------------------------------------------

    /// What each call costs the contract frame that makes it, with everything cold: the CALL (2,600 for the token's
    /// address), the DELEGATECALL to the implementation (2,600) and every storage slot, as a contract's first touch of
    /// the token in a transaction. That is the case the Market's per-ticket settlement budget (TICKET_GAS) and
    /// commitRedeem have to cover. Isolation runs each top-level call as its own transaction. The GasMeter is the
    /// factory, the market and the spender, so no call comes from an EOA. Calldata and the 21,000 intrinsic gas of
    /// the enclosing transaction are not included.
    /// forge-config: default.isolate = true
    function test_gas() public {
        GasMeter meter = new GasMeter();
        vm.prank(address(meter));
        address meterImpl = address(new SideToken());
        SideTokenFactoryHarness cloner = new SideTokenFactoryHarness(meterImpl);
        bytes32 salt = bytes32(uint256(3));
        address token = cloner.predictSideToken(salt);

        _snap("clone", meter.measure(address(cloner), abi.encodeCall(cloner.deploy, (salt))));
        _snap(
            "initialize",
            meter.measure(token, abi.encodeCall(SideToken.initialize, (address(meter), 0, "Sagitta PONS UP", "PONSUP")))
        );
        _snap("mint_newHolder", meter.measure(token, abi.encodeCall(SideToken.mint, (alice, 100e18))));
        _snap("mint_existingHolder", meter.measure(token, abi.encodeCall(SideToken.mint, (alice, 100e18))));
        _snap("marketPull", meter.measure(token, abi.encodeCall(SideToken.marketPull, (alice, 50e18))));
        _snap("burn_partOfCustody", meter.measure(token, abi.encodeCall(SideToken.burn, (25e18))));
        _snap("burn_allOfCustody", meter.measure(token, abi.encodeCall(SideToken.burn, (25e18))));

        meter.measure(token, abi.encodeCall(SideToken.mint, (address(meter), 10e18)));
        _snap("transfer_newHolder", meter.measure(token, abi.encodeCall(ERC20.transfer, (bob, 5e18))));
        _gasPermitAndTransferFrom(meter, token);
    }

    function _gasPermitAndTransferFrom(GasMeter meter, address token) internal {
        uint256 key = 0xA11CE;
        address owner = vm.addr(key);
        meter.measure(token, abi.encodeCall(SideToken.mint, (owner, 10e18)));
        bytes32 digest = _permitDigest(SideToken(token), owner, address(meter), 10e18, 0, block.timestamp);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        bytes memory permitCall = abi.encodeCall(ERC20.permit, (owner, address(meter), 10e18, block.timestamp, v, r, s));
        _snap("permit", meter.measure(token, permitCall));
        _snap("transferFrom", meter.measure(token, abi.encodeCall(ERC20.transferFrom, (owner, bob, 4e18))));
        _snap("balanceOf", meter.measure(token, abi.encodeCall(ERC20.balanceOf, (owner))));
    }

    function _snap(string memory name, uint256 used) internal {
        vm.snapshotValue("SideToken", name, used);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------------------------------------------------

    function _permitDigest(
        SideToken token,
        address owner,
        address spender,
        uint256 value,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(token.name())), keccak256("1"), block.chainid, address(token))
        );
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonce, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }
}
