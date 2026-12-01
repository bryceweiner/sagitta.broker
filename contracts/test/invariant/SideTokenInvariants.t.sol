// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {SideToken} from "../../src/core/SideToken.sol";
import {SideTokenFactoryHarness} from "../utils/SideTokenFactoryHarness.sol";

/// Drives one initialized SideToken with the market's mint, pull and burn, holders' transfers (to address(0) too),
/// approvals, permits and transferFroms, and every privileged call made by someone else (mint, burn and pull by non-markets; initialize
/// again by anyone, the factory included). Ghosts count what was minted and burned, and any privileged call that
/// should have reverted but did not.
contract SideTokenHandler is Test {
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    /// Per mint; 64 calls a run stay far below 2^256.
    uint256 internal constant MAX_MINT = 1e36;

    SideToken internal token;
    address internal market;
    address internal factory;

    address[] internal holders;
    uint256[] internal keys;

    uint256 public ghostMinted;
    uint256 public ghostBurned;
    uint256 public ghostForbiddenSuccesses;
    /// A transfer or transferFrom that returned false instead of true or a revert.
    uint256 public ghostFalseReturns;
    /// Shares holders sent to address(0): stranded there, and still in the supply.
    uint256 public ghostStranded;

    constructor(SideToken token_, address market_, address factory_) {
        token = token_;
        market = market_;
        factory = factory_;
        for (uint256 i; i < 5; ++i) {
            uint256 key = uint256(keccak256(abi.encode("sagitta.sidetoken.holder", i)));
            keys.push(key);
            holders.push(vm.addr(key));
        }
    }

    // ───────────────────────────── the market ─────────────────────────────

    function mint(uint256 toSeed, uint256 amount) external {
        amount = bound(amount, 0, MAX_MINT);
        vm.prank(market);
        token.mint(_account(toSeed), amount);
        ghostMinted += amount;
    }

    function marketPull(uint256 fromSeed, uint256 amount) external {
        address from = _holder(fromSeed);
        amount = bound(amount, 0, token.balanceOf(from));
        vm.prank(market);
        token.marketPull(from, amount);
    }

    function burn(uint256 amount) external {
        amount = bound(amount, 0, token.balanceOf(market));
        vm.prank(market);
        token.burn(amount);
        ghostBurned += amount;
    }

    // ───────────────────────────── holders ─────────────────────────────

    function transfer(uint256 fromSeed, uint256 toSeed, uint256 amount) external {
        address from = _holder(fromSeed);
        amount = bound(amount, 0, token.balanceOf(from));
        vm.prank(from);
        if (!token.transfer(_account(toSeed), amount)) ++ghostFalseReturns;
    }

    /// Solady accepts it; it is not a burn.
    function transferToZero(uint256 fromSeed, uint256 amount) external {
        address from = _holder(fromSeed);
        amount = bound(amount, 0, token.balanceOf(from));
        vm.prank(from);
        if (!token.transfer(address(0), amount)) ++ghostFalseReturns;
        ghostStranded += amount;
    }

    function approve(uint256 ownerSeed, uint256 spenderSeed, uint256 amount) external {
        vm.prank(_holder(ownerSeed));
        token.approve(_holder(spenderSeed), amount);
    }

    function transferFrom(uint256 ownerSeed, uint256 spenderSeed, uint256 toSeed, uint256 amount) external {
        address owner = _holder(ownerSeed);
        address spender = _holder(spenderSeed);
        uint256 balance = token.balanceOf(owner);
        uint256 allowed = token.allowance(owner, spender);
        amount = bound(amount, 0, balance < allowed ? balance : allowed);
        vm.prank(spender);
        if (!token.transferFrom(owner, _account(toSeed), amount)) ++ghostFalseReturns;
    }

    function permit(uint256 ownerSeed, uint256 spenderSeed, uint256 value) external {
        uint256 i = ownerSeed % keys.length;
        address owner = holders[i];
        address spender = _holder(spenderSeed);
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(token.name())), keccak256("1"), block.chainid, address(token))
        );
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, token.nonces(owner), block.timestamp));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[i], keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        token.permit(owner, spender, value, block.timestamp, v, r, s);
    }

    // ───────────────────────────── everyone else ─────────────────────────────

    function forbiddenMint(address caller, uint256 toSeed, uint256 amount) external {
        if (caller == market) return;
        vm.prank(caller);
        try token.mint(_account(toSeed), amount) {
            ++ghostForbiddenSuccesses;
        } catch {}
    }

    function forbiddenBurn(address caller, uint256 amount) external {
        if (caller == market) return;
        vm.prank(caller);
        try token.burn(amount) {
            ++ghostForbiddenSuccesses;
        } catch {}
    }

    function forbiddenPull(address caller, uint256 fromSeed, uint256 amount) external {
        if (caller == market) return;
        vm.prank(caller);
        try token.marketPull(_holder(fromSeed), amount) {
            ++ghostForbiddenSuccesses;
        } catch {}
    }

    function reinitialize(address caller, address newMarket, uint8 newSide, bool asFactory) external {
        vm.prank(asFactory ? factory : caller);
        try token.initialize(newMarket, newSide, "Sagitta X UP", "XUP") {
            ++ghostForbiddenSuccesses;
        } catch {}
    }

    // ───────────────────────────── views ─────────────────────────────

    function holderCount() external view returns (uint256) {
        return holders.length;
    }

    function holderAt(uint256 i) external view returns (address) {
        return holders[i];
    }

    /// Every account the handler can move shares to: the holders, the market's custody and address(0).
    function sumOfBalances() external view returns (uint256 sum) {
        for (uint256 i; i < holders.length; ++i) {
            sum += token.balanceOf(holders[i]);
        }
        sum += token.balanceOf(market) + token.balanceOf(address(0));
    }

    function _holder(uint256 seed) internal view returns (address) {
        return holders[seed % holders.length];
    }

    function _account(uint256 seed) internal view returns (address) {
        uint256 i = seed % (holders.length + 1);
        return i == holders.length ? market : holders[i];
    }
}

/// Supply accounting and authorization hold under any sequence of the handler's calls. The handler bounds every
/// amount it moves and catches the reverts it expects, so any other revert fails the run.
/// forge-config: default.invariant.fail-on-revert = true
contract SideTokenInvariants is Test {
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    SideTokenFactoryHarness internal factory;
    SideToken internal token;
    SideTokenHandler internal handler;
    address internal market = makeAddr("market");

    function setUp() public {
        factory = new SideTokenFactoryHarness(address(0));
        token = SideToken(factory.list(bytes32(uint256(1)), market, 1, "Sagitta PONS DOWN", "PONSDN"));
        handler = new SideTokenHandler(token, market, address(factory));

        bytes4[] memory selectors = new bytes4[](13);
        selectors[0] = SideTokenHandler.mint.selector;
        selectors[1] = SideTokenHandler.marketPull.selector;
        selectors[2] = SideTokenHandler.burn.selector;
        selectors[3] = SideTokenHandler.transfer.selector;
        selectors[4] = SideTokenHandler.approve.selector;
        selectors[5] = SideTokenHandler.transferFrom.selector;
        selectors[6] = SideTokenHandler.permit.selector;
        selectors[7] = SideTokenHandler.forbiddenMint.selector;
        selectors[8] = SideTokenHandler.forbiddenBurn.selector;
        selectors[9] = SideTokenHandler.forbiddenPull.selector;
        selectors[10] = SideTokenHandler.reinitialize.selector;
        selectors[11] = SideTokenHandler.reinitialize.selector; // twice the weight: the one-shot initializer
        selectors[12] = SideTokenHandler.transferToZero.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function invariant_supplyEqualsSumOfBalances() public view {
        assertEq(token.totalSupply(), handler.sumOfBalances());
    }

    function invariant_supplyIsMintedMinusBurned() public view {
        assertEq(token.totalSupply(), handler.ghostMinted() - handler.ghostBurned());
    }

    /// With the one above: a holder's transfer to address(0) never lowers the supply, only the market's burn does.
    function invariant_transferToZeroIsNotABurn() public view {
        assertEq(token.balanceOf(address(0)), handler.ghostStranded());
    }

    function invariant_onlyMarketMintsBurnsPullsAndInitializeRanOnce() public view {
        assertEq(handler.ghostForbiddenSuccesses(), 0);
    }

    function invariant_transfersReturnTrueOrRevert() public view {
        assertEq(handler.ghostFalseReturns(), 0);
    }

    function invariant_bindingNeverChanges() public view {
        assertEq(token.market(), market);
        assertEq(token.side(), 1);
        assertEq(token.name(), "Sagitta PONS DOWN");
        assertEq(token.symbol(), "PONSDN");
        assertEq(token.factory(), address(factory));
        assertEq(token.decimals(), 18);
    }

    function invariant_permit2NeverHasAnAllowance() public view {
        uint256 n = handler.holderCount();
        for (uint256 i; i < n; ++i) {
            assertEq(token.allowance(handler.holderAt(i), PERMIT2), 0);
        }
        assertEq(token.allowance(market, PERMIT2), 0);
    }
}
