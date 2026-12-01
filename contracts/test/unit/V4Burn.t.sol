// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {BurnVault} from "../../src/core/BurnVault.sol";
import {IBurnVault, IV4BurnPrice, IV4Burner} from "../../src/interfaces/IBurnVault.sol";
import {IPoolManagerMin, IV4PoolOracle, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4BurnPrice} from "../../src/v4/V4BurnPrice.sol";
import {V4Burner} from "../../src/v4/V4Burner.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {MockBurnToken} from "../mocks/BurnVaultMocks.sol";
import {MontraHookMock} from "../mocks/MontraMocks.sol";
import {PoolManagerMock} from "../mocks/PoolManagerMock.sol";
import {V4Kit} from "../utils/V4Kit.sol";

/// @notice A sandwicher: buys the token before the burn and sells it after, through the same PoolManager.
contract Sandwich {
    PoolManagerMock internal pm;
    PoolKey internal key;
    uint256 internal tokens;

    constructor(PoolManagerMock pm_, PoolKey memory key_) {
        pm = pm_;
        key = key_;
    }

    function buy(uint256 ethIn) external payable {
        pm.unlock(abi.encode(true, ethIn));
    }

    function sellAll() external {
        pm.unlock(abi.encode(false, tokens));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (bool isBuy, uint256 amount) = abi.decode(data, (bool, uint256));
        if (isBuy) {
            // forge-lint: disable-next-line(unsafe-typecast)
            int256 d = pm.swap(key, IPoolManagerMin.SwapParams(true, -int256(amount), 4_295_128_740), "");
            pm.settle{value: amount}();
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 out = uint256(int256(int128(d)));
            pm.take(key.currency1, address(this), out);
            tokens = out;
        } else {
            // forge-lint: disable-next-line(unsafe-typecast)
            int256 d = pm.swap(key, IPoolManagerMin.SwapParams(false, -int256(amount), 0), "");
            MockBurnToken t = pm.token();
            // forge-lint: disable-next-line(erc20-unchecked-transfer)
            t.transfer(address(pm), amount);
            pm.settleToken(amount);
            // forge-lint: disable-next-line(unsafe-typecast)
            pm.take(address(0), address(this), uint256(d >> 128));
            tokens = 0;
        }
        return "";
    }

    receive() external payable {}
}

/// W6 (C3; core.md §7.2, I46, I48, T10): V4BurnPrice's stateless four-reading floor, V4Burner's swap under the 15 bp
/// sqrtP cap from the higher of the proven fresh price (min of grid k and k - 1) and the live sqrtP (C3a C1), and both
/// behind the real BurnVault's windows. The pool is a Montra launch's shape (native HYPE, the dynamic-fee flag, tick
/// spacing 200, a hook whose buy fee V4Burner reads at deployment); the PoolManager is a one-pool model with a
/// hook-style skim standing in for that fee, banded liquidity and extsload of its slot0. test/fork/ElysiumBurn.t.sol
/// runs the burn against a live Montra pool.
contract V4BurnTest is Test {
    uint256 internal constant Q96 = 1 << 96;
    uint256 internal constant T0 = 1_800_000_000; // a window start (T0 % 600 == 0)
    address internal constant PM_ADDR = address(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// 1 ETH = 1e6 tokens: sqrtP = 1000 · 2^96
    uint160 internal constant SP = uint160(1000 * (1 << 96));
    /// The BurnVault's GRID_FEE: the launch proof fee.
    uint256 internal constant GRID_FEE = 1.6e14;
    /// A Montra launch's fee field: the dynamic-fee flag (the hook sets each swap's fee itself).
    uint24 internal constant DYNAMIC_FEE = 0x800000;
    /// The house pool's buy fee: 2% (20,000 pips), so a 200 bp skim.
    uint256 internal constant RATE_PIPS = 20_000;

    V4StateRoots internal roots;
    address internal oracle;
    PoolKey internal key;
    MockBurnToken internal sag;
    V4BurnPrice internal price;
    MontraHookMock internal hook;

    function setUp() public {
        vm.warp(T0 - 3 * 600 - 300);
        sag = new MockBurnToken();
        roots = new V4StateRoots(PM_ADDR);
        hook = new MontraHookMock();
        key = PoolKey(address(0), address(sag), DYNAMIC_FEE, 200, address(hook));
        oracle = roots.deployPoolOracle(key);
        price = new V4BurnPrice(oracle);
        hook.setPool(key, RATE_PIPS, 0);
    }

    /// Posts grid(j) at sqrtP `sp` in its own window (j·600 - 1, posted at j·600 + 1).
    function _grid(uint256 j, uint160 sp) internal {
        _gridBy(j, sp, address(this));
    }

    /// Posts grid(j) at sqrtP `sp`, recorded as `poster`'s.
    function _gridBy(uint256 j, uint160 sp, address poster) internal {
        uint256 t = j * 600 - 1;
        if (block.timestamp < t + 2) vm.warp(t + 2);
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, uint32(t), 0, sp, poster);
    }

    /// The four readings window k needs, then the clock at k's opening second.
    function _fourGrid(uint160 s0, uint160 s1, uint160 s2, uint160 s3) internal {
        uint256 k = T0 / 600;
        _grid(k - 3, s3);
        _grid(k - 2, s2);
        _grid(k - 1, s1);
        _grid(k, s0);
        vm.warp(T0 + 2);
    }

    // ───────────────────────────── V4BurnPrice ─────────────────────────────

    function test_gridAndToken() public view {
        assertEq(price.grid(T0 / 600), T0 - 1);
        assertEq(price.token(), address(sag));
        assertEq(price.oracle(), oracle);
        assertEq(price.tokensAt(1 ether, SP), 1e6 * 1 ether);
    }

    /// I46, the four-reading start-up: every one of the four grid readings is needed; any missing one is Stale.
    function test_fourReadingsNeeded() public {
        uint256 k = T0 / 600;
        uint256[4] memory taus = [k * 600 - 1, (k - 1) * 600 - 1, (k - 2) * 600 - 1, (k - 3) * 600 - 1];
        for (uint256 missing; missing < 4; ++missing) {
            // forge-lint: disable-next-line(unsafe-typecast)
            address o = roots.deployPoolOracle(PoolKey(address(0), address(sag), uint24(missing + 1), 200, address(0)));
            V4BurnPrice p = new V4BurnPrice(o);
            vm.warp(T0 - 3 * 600 - 300);
            for (uint256 j; j < 4; ++j) {
                uint256 t = taus[3 - j];
                vm.warp(t + 2);
                // forge-lint: disable-next-line(unsafe-typecast)
                if (3 - j != missing) V4Kit.inject(o, uint32(t), 0, SP, address(this));
            }
            vm.warp(T0 + 2);
            vm.expectRevert(abi.encodeWithSelector(IV4BurnPrice.Stale.selector, taus[missing]));
            p.tokensFor(1 ether);
        }
    }

    /// I46: tokensFor = max(min(t(k), t(k-1)), t(median(k-1, k-2, k-3)) · 90%), with outliers.
    function test_floorFormula() public {
        uint160 a = SP;
        uint160 lo = uint160(uint256(SP) * 9 / 10);
        uint160 hi = uint160(uint256(SP) * 12 / 10);
        _fourGrid(hi, a, lo, hi); // fresh hi; anchors a, lo, hi: median a
        uint256 tFresh = _min(price.tokensAt(1 ether, hi), price.tokensAt(1 ether, a));
        uint256 tAnc = price.tokensAt(1 ether, a) * 9 / 10;
        assertEq(price.tokensFor(1 ether), tFresh > tAnc ? tFresh : tAnc);
        // C3a C1: the limit's proven term is the fresh term's pair, min(grid k, grid k - 1)
        assertEq(price.freshSqrtP(), a);
        _grid(T0 / 600 + 1, lo); // window k + 1: grid k + 1 = lo, grid k = hi
        vm.warp(T0 + 600 + 2);
        assertEq(price.freshSqrtP(), lo);
    }

    /// The veto is gone: a held sell push across grid(k) alone (a cheap token, so many tokens per ETH at grid k)
    /// cannot raise the floor above grid(k - 1)'s quote.
    function test_heldSellPushAtTheFreshSecondCannotVeto() public {
        uint160 pushed = uint160(uint256(SP) * 2); // tokens per ETH x4
        _fourGrid(pushed, SP, SP, SP);
        assertEq(price.tokensFor(1 ether), price.tokensAt(1 ether, SP), "the earlier reading bounds the fresh term");
    }

    /// Loosening the floor past the 10% slack needs held buy pushes across two of the three anchor seconds: one
    /// pushed anchor leaves the median alone.
    function test_oneAnchorPushCannotLoosen() public {
        uint160 cheap = uint160(uint256(SP) / 2); // a held buy push: few tokens per ETH
        _fourGrid(cheap, SP, cheap, SP);
        // fresh term min(t(cheap), t(SP)) = t(cheap); anchor median(SP, cheap, SP) = SP, less 10%
        assertEq(price.tokensFor(1 ether), price.tokensAt(1 ether, SP) * 9 / 10);
    }

    /// gridReadings names exactly the four seconds tokensFor reads, grid(k - i) at index i, with each one's poster;
    /// a missing reading has no poster and never reverts (tokensFor is the one that reverts Stale).
    function test_gridReadingsNamesTheFourSecondsAndTheirPosters() public {
        uint256 k = T0 / 600;
        address[4] memory who = [makeAddr("p0"), makeAddr("p1"), makeAddr("p2"), makeAddr("p3")];
        _gridBy(k - 3, SP, who[3]);
        _gridBy(k - 2, SP, who[2]);
        _gridBy(k, SP, who[0]); // grid(k - 1) missing
        vm.warp(T0 + 2);
        (uint256[4] memory taus, address[4] memory posters) = price.gridReadings();
        for (uint256 i; i < 4; ++i) {
            assertEq(taus[i], (k - i) * 600 - 1);
            assertEq(posters[i], i == 1 ? address(0) : who[i]);
        }
        vm.expectRevert(abi.encodeWithSelector(IV4BurnPrice.Stale.selector, (k - 1) * 600 - 1));
        price.tokensFor(1 ether);
    }

    /// The burn pays for its own price: each of the four grid readings earns its poster GRID_FEE from the vault, once;
    /// the next window's burn pays only its new reading; the poster claims.
    function test_burnPaysEachGridReadingOnce() public {
        address keeper = makeAddr("keeper");
        address other = makeAddr("other");
        uint256 k = T0 / 600;
        _gridBy(k - 3, SP, keeper);
        _gridBy(k - 2, SP, keeper);
        _gridBy(k - 1, SP, keeper);
        _gridBy(k, SP, keeper);
        vm.warp(T0 + 2);
        Stack memory s = _stack(1e22, 0.01 ether, 1 ether);
        (uint256 spent,) = s.vault.buyAndBurn();
        assertEq(spent, 0.01 ether);
        assertEq(s.vault.owed(keeper), 4 * GRID_FEE);
        assertEq(address(s.vault).balance, 1 ether - spent);
        assertGe(address(s.vault).balance, s.vault.totalOwed());
        // window k + 1: one new reading (at the price the burn left), by another poster; the three anchors were paid
        _gridBy(k + 1, s.pm.sqrtP(), other);
        vm.warp(T0 + 600 + 2);
        s.vault.buyAndBurn();
        assertEq(s.vault.owed(other), GRID_FEE);
        assertEq(s.vault.owed(keeper), 4 * GRID_FEE);
        assertEq(s.vault.totalOwed(), 5 * GRID_FEE);
        vm.prank(keeper);
        s.vault.claim(keeper);
        assertEq(keeper.balance, 4 * GRID_FEE);
        assertEq(s.vault.totalOwed(), GRID_FEE);
    }

    function test_nonEthPoolRefused() public {
        address o = roots.deployPoolOracle(PoolKey(address(0x1), address(sag), 0, 200, address(0)));
        vm.expectRevert(IV4BurnPrice.NotEthPool.selector);
        new V4BurnPrice(o);
    }

    // ───────────────────────────── V4Burner ─────────────────────────────

    struct Stack {
        PoolManagerMock pm;
        V4Burner burner;
        BurnVault vault;
    }

    /// The pool at SP with liquidity L (ETH depth about L / 1000), the burner and a BurnVault wired as the timelock
    /// would, funded with `fund`.
    function _stack(uint128 L, uint256 maxSpend, uint256 fund) internal returns (Stack memory s) {
        s.pm = new PoolManagerMock(sag, SP, L);
        s.pm.setSkimBps(200);
        // the burner must read the pool's own slot0 word: keccak256(poolId, 6)
        s.pm.setSlot0Slot(keccak256(abi.encode(V4Kit.idOf(key), uint256(6))));
        s.vault = new BurnVault(address(this), 1_500, 0.1 ether, GRID_FEE, address(this));
        s.burner = new V4Burner(address(s.vault), address(s.pm), address(price));
        s.vault.setToken(address(sag));
        s.vault.setPriceSource(address(price));
        s.vault.setBurner(address(s.burner));
        s.vault.setMaxSpend(maxSpend);
        vm.deal(address(this), fund);
        s.vault.deposit{value: fund}();
    }

    function test_burnerReadsTheSkimAndFormsMinOut() public {
        _fourGrid(SP, SP, SP, SP);
        Stack memory s = _stack(1e22, 0.01 ether, 1 ether);
        assertEq(s.burner.skimBps(), 200, "Montra's currentBuyFeeRate: 20,000 pips is 200 bps");
        assertEq(s.burner.minOut(1 ether), price.tokensFor(1 ether) * (10_000 - 200 - 300) / 10_000);
        assertEq(s.burner.priceLimit(), uint160(uint256(SP) * 9_985 / 10_000));
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.OnlyVault.selector, address(this)));
        s.burner.burn(0);
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.OnlyPoolManager.selector, address(this)));
        s.burner.unlockCallback("");
    }

    /// The skim is the hook's buy fee in pips divided by 100, rounded up (never under the fee the hook keeps), and is
    /// read once, at deployment: a later change of the hook's rate leaves the burner as built.
    function test_theSkimIsTheBuyFeeInBpsRoundedUp() public {
        uint256[6] memory pips = [uint256(0), 1, 99, 100, 12_345, 100_000];
        uint256[6] memory bps = [uint256(0), 1, 1, 1, 124, 1_000];
        bytes32 id = V4Kit.idOf(key);
        for (uint256 i; i < pips.length; ++i) {
            hook.setRate(id, pips[i]);
            assertEq(new V4Burner(address(this), PM_ADDR, address(price)).skimBps(), bps[i]);
        }
        V4Burner b = new V4Burner(address(this), PM_ADDR, address(price));
        hook.setRate(id, 30_000);
        assertEq(b.skimBps(), 1_000, "fixed at deployment");
        // a pool with no hook skims nothing
        address plain = roots.deployPoolOracle(PoolKey(address(0), address(sag), 3_000, 60, address(0)));
        assertEq(new V4Burner(address(this), PM_ADDR, address(new V4BurnPrice(plain))).skimBps(), 0);
    }

    /// Montra's anti-snipe window: while the pool's early-buy surcharge runs, the rate would carry it, so the burner
    /// refuses to deploy until it ends (EarlyBuyWindow); from that second on it deploys at the base rate.
    function test_theBuyFeeIsReadOnlyAfterTheEarlyBuyWindow() public {
        bytes32 id = V4Kit.idOf(key);
        uint256 until = block.timestamp + 1_800;
        hook.setEarlyBuyFeeUntil(id, until);
        hook.setRate(id, 250_000); // the surcharge on top of the base fee
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.EarlyBuyWindow.selector, until));
        new V4Burner(address(this), PM_ADDR, address(price));
        vm.warp(until - 1);
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.EarlyBuyWindow.selector, until));
        new V4Burner(address(this), PM_ADDR, address(price));
        vm.warp(until);
        hook.setRate(id, RATE_PIPS);
        assertEq(new V4Burner(address(this), PM_ADDR, address(price)).skimBps(), 200);
    }

    /// Anything the hook answers that is not Montra's shape fails closed (BuyFeeUnreadable): a revert, a short config, a
    /// dirty word, a long rate, a starved read, a pool the hook does not know, a pool not quoted in native HYPE, a rate
    /// of 100% or more; a rate whose skim leaves no floor (skim + ALLOW_BPS >= 100%) is NotEthPool.
    function test_aHookThatIsNotMontrasFailsClosed() public {
        bytes32 id = V4Kit.idOf(key);
        bytes memory unreadable = abi.encodeWithSelector(IV4Burner.BuyFeeUnreadable.selector, address(hook));
        for (uint256 f = 1; f <= 5; ++f) {
            hook.setFault(f);
            vm.expectRevert(unreadable);
            new V4Burner(address(this), PM_ADDR, address(price));
        }
        hook.setFault(0);
        hook.setExists(id, false);
        vm.expectRevert(unreadable);
        new V4Burner(address(this), PM_ADDR, address(price));
        hook.setExists(id, true);
        hook.setQuoteIsCurrency0(id, false);
        vm.expectRevert(unreadable);
        new V4Burner(address(this), PM_ADDR, address(price));
        hook.setQuoteIsCurrency0(id, true);
        hook.setRate(id, 1e6);
        vm.expectRevert(unreadable);
        new V4Burner(address(this), PM_ADDR, address(price));
        hook.setRate(id, 969_901); // 9,700 bps rounded up + ALLOW_BPS: no floor left
        vm.expectRevert(IV4Burner.NotEthPool.selector);
        new V4Burner(address(this), PM_ADDR, address(price));
        hook.setRate(id, 969_900);
        assertEq(new V4Burner(address(this), PM_ADDR, address(price)).skimBps(), 9_699);
        // an account with no code at the hook's place answers nothing
        address o = roots.deployPoolOracle(PoolKey(address(0), address(sag), DYNAMIC_FEE, 200, makeAddr("no hook")));
        address p = address(new V4BurnPrice(o));
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.BuyFeeUnreadable.selector, makeAddr("no hook")));
        new V4Burner(address(this), PM_ADDR, p);
    }

    /// A burn inside a window spends exactly its ETH, takes the whole output to DEAD (at least max(floor, minOut)),
    /// moves sqrtP no more than 15 bps, and the hook's skim is taken; outside a window NotInWindow; again, Cooldown.
    function test_burnInsideAWindow() public {
        _fourGrid(SP, SP, SP, SP);
        Stack memory s = _stack(1e22, 0.01 ether, 1 ether); // depth ~ 10 ETH; spend 0.01 = 0.1%
        (uint256 spent, uint256 burned) = s.vault.buyAndBurn();
        assertEq(spent, 0.01 ether);
        assertEq(sag.balanceOf(DEAD), burned);
        assertGe(burned, s.burner.minOut(spent));
        assertGe(uint256(s.pm.sqrtP()), uint256(SP) * 9_985 / 10_000, "I48: the move cap");
        assertGt(s.pm.skimmed(), 0);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.Cooldown.selector, T0 + 2 + 60));
        s.vault.buyAndBurn();
        vm.warp(T0 + 62);
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NotInWindow.selector, T0 + 600));
        s.vault.buyAndBurn();
    }

    /// I48: a spend that would move sqrtP more than 15 bps hits the limit first and reverts Partial (the whole
    /// buyAndBurn reverts; nothing is spent and the cooldown is untouched).
    function test_burnRevertsPartialWhenTheMoveCapBinds() public {
        _fourGrid(SP, SP, SP, SP);
        Stack memory s = _stack(1e21, 0.01 ether, 1 ether); // depth ~ 1 ETH; spend 1%: about 1% of sqrtP
        vm.expectPartialRevert(IV4Burner.Partial.selector);
        s.vault.buyAndBurn();
        assertEq(s.vault.lastBurnAt(), 0);
        assertEq(address(s.vault).balance, 1 ether);
    }

    /// A price pushed up before the burn (someone bought: sqrtP already below the fresh reading) leaves less room to
    /// the limit, so the burn reverts Partial; a cheaper live price (sqrtP above it) leaves more, so it passes.
    function test_prePushedPriceMakesTheBurnRevert() public {
        _fourGrid(SP, SP, SP, SP);
        Stack memory s = _stack(1e22, 0.01 ether, 1 ether);
        s.pm.setSqrtP(uint160(uint256(SP) * 9_990 / 10_000)); // pushed 10 bps of the 15
        vm.expectPartialRevert(IV4Burner.Partial.selector);
        s.vault.buyAndBurn();
        // pushed past the limit: nothing is swapped at all
        s.pm.setSqrtP(uint160(uint256(SP) * 9_980 / 10_000));
        vm.expectRevert(abi.encodeWithSelector(IV4Burner.Partial.selector, 0, 0.01 ether));
        s.vault.buyAndBurn();
        s.pm.setSqrtP(uint160(uint256(SP) * 10_050 / 10_000)); // cheaper than proven
        (uint256 spent,) = s.vault.buyAndBurn();
        assertEq(spent, 0.01 ether);
    }

    /// The depth trick is moot under the move cap: a deep band right at the price over shallow liquidity past it
    /// would let one tick's depth hide a large move; the cap stops the swap at 15 bps whatever lies beyond, so the
    /// same spend that would cross into the thin range reverts Partial instead of overpaying.
    function test_depthTrickIsMootUnderTheMoveCap() public {
        _fourGrid(SP, SP, SP, SP);
        Stack memory s = _stack(1e22, 0.01 ether, 1 ether);
        // deep for the first 5 bps of sqrtP, then 1,000x thinner
        s.pm.setBand(uint160(uint256(SP) * 9_995 / 10_000), 1e19);
        vm.expectPartialRevert(IV4Burner.Partial.selector);
        s.vault.buyAndBurn();
        // without the limit the same spend would have moved sqrtP far past 15 bps
        PoolManagerMock free = new PoolManagerMock(sag, SP, 1e22);
        free.setBand(uint160(uint256(SP) * 9_995 / 10_000), 1e19);
        Sandwich probe = new Sandwich(free, key);
        vm.deal(address(probe), 1 ether);
        probe.buy(0.01 ether);
        assertLt(uint256(free.sqrtP()), uint256(SP) * 9_985 / 10_000, "the unbounded move");
    }

    /// T10: a sandwich around a burn loses at the move cap. Front-running X pushes sqrtP down by about X / R, which the
    /// burn's 15 bp room must still fit (X / R + s / R <= 0.15%); the sandwich then gains about 2 · X · s / R on its
    /// position and pays the skim on both legs, so it loses whenever s / R <= f: at a 2% pool fee and at a net 0.3%
    /// (a fee recipient's own cost) alike.
    function test_sandwichLosesAtTheMoveCap() public {
        _fourGrid(SP, SP, SP, SP);
        uint256[2] memory skims = [uint256(200), 30];
        for (uint256 i; i < 2; ++i) {
            if (i == 1) {
                // the next window: one new grid reading
                uint256 k = T0 / 600 + 1;
                _grid(k, SP);
                vm.warp(k * 600 + 2);
            }
            Stack memory s = _stack(1e22, 0.01 ether, 1 ether); // R about 10 ETH; s = 0.01 ETH: s / R = 0.1%
            s.pm.setSkimBps(skims[i]);
            Sandwich w = new Sandwich(s.pm, key);
            uint256 x = 0.004 ether; // X / R = 0.04%: the burn still fits under the cap
            vm.deal(address(w), x);
            w.buy(x);
            (uint256 spent,) = s.vault.buyAndBurn();
            assertEq(spent, 0.01 ether);
            w.sellAll();
            assertLt(address(w).balance, x, "the sandwich loses");
        }
    }

    // ───────────────────────────── C3a C1: the review's PoCs, inverted ─────────────────────────────

    /// The review's veto PoC inverted: a sell push of +0.16% sqrtP held across grid(k) alone, the live price honest
    /// at the burn. The limit's proven term is min(grid k, grid k - 1) = the honest price, so the burn runs (before,
    /// the limit sat above the live price and every burn in the window reverted Partial).
    function test_oneHeldSellPushAtGridKNoLongerVetoes() public {
        uint160 pushed = uint160(uint256(SP) * 10_016 / 10_000);
        _fourGrid(pushed, SP, SP, SP);
        Stack memory s = _stack(1e22, 0.01 ether, 1 ether);
        assertEq(price.freshSqrtP(), SP);
        assertEq(s.burner.priceLimit(), uint160(uint256(SP) * 9_985 / 10_000));
        (uint256 spent,) = s.vault.buyAndBurn();
        assertEq(spent, 0.01 ether);
    }

    /// What a veto still takes: sell pushes held across both grid(k) and grid(k - 1). Then the limit is above the
    /// honest live price and every burn in the window reverts Partial(0, spend), costing liveness only.
    function test_aVetoNeedsHeldSellPushesAtBothGridSeconds() public {
        uint160 pushed = uint160(uint256(SP) * 10_016 / 10_000);
        _fourGrid(pushed, pushed, SP, SP);
        Stack memory s = _stack(1e22, 0.01 ether, 1 ether);
        for (uint256 t = T0 + 2; t < T0 + 10; ++t) {
            vm.warp(t);
            vm.expectRevert(abi.encodeWithSelector(IV4Burner.Partial.selector, 0, 0.01 ether));
            s.vault.buyAndBurn();
        }
        assertEq(s.vault.lastBurnAt(), 0);
        assertEq(address(s.vault).balance, 1 ether);
    }

    /// The review's loosening PoC inverted: a buy push of -1.5% sqrtP held across grid(k) lowers the proven term,
    /// but the live term holds the limit 15 bps under where the pool stands. A spend above the depth rule (about 1% of
    /// a 1 ETH depth) now reverts Partial instead of moving sqrtP about 1%; a spend that fits moves it at most 15 bps.
    function test_oneHeldBuyPushAtGridKCannotLoosenTheMove() public {
        uint160 pushed = uint160(uint256(SP) * 9_850 / 10_000);
        _fourGrid(pushed, SP, SP, SP);
        Stack memory s = _stack(1e21, 0.01 ether, 1 ether);
        assertEq(s.burner.priceLimit(), uint160(uint256(SP) * 9_985 / 10_000), "the live term binds");
        vm.expectPartialRevert(IV4Burner.Partial.selector);
        s.vault.buyAndBurn();
        assertEq(s.pm.sqrtP(), SP);
        s.vault.setMaxSpend(0.001 ether); // about 0.1% of the depth
        (uint256 spent,) = s.vault.buyAndBurn();
        assertEq(spent, 0.001 ether);
        assertGe(uint256(s.pm.sqrtP()), uint256(SP) * 9_985 / 10_000, "I48: at most 15 bps from the live price");
    }

    /// A live price above the proven one (the token cheaper now: someone sold) no longer widens the burn's room: the
    /// move is bounded from the live price, so a spend that would move 0.5% reverts Partial although it would have
    /// stayed above the proven price's old limit.
    function test_aCheaperLivePriceBoundsTheMoveFromTheLivePrice() public {
        _fourGrid(SP, SP, SP, SP);
        Stack memory s = _stack(2e21, 0.01 ether, 1 ether); // depth about 2 ETH: 0.01 ETH moves about 0.5%
        uint160 live = uint160(uint256(SP) * 10_100 / 10_000);
        s.pm.setSqrtP(live);
        assertEq(s.burner.priceLimit(), uint160(uint256(live) * 9_985 / 10_000));
        vm.expectPartialRevert(IV4Burner.Partial.selector);
        s.vault.buyAndBurn();
    }

    /// I48 exactly, over proven and live prices and spends: a burn either reverts Partial (nothing spent) or ends with
    /// sqrtP at least 15 bps under the higher of the live price before it and min(grid k, grid k - 1). VF2-4: three runs
    /// in four draw every price within ±0.2% of SP (the wide ±2% band alone almost never let a burn through), and a
    /// burn must succeed whenever its move clears the limit: always when the spend is at most 0.1% of the ETH depth at
    /// the live price and the live price is at or above the proven one, and also when the proven price binds (live just
    /// below it) and the move fits in the room left.
    function testFuzz_I48TheMoveIsBoundedFromLiveAndProven(
        uint16 p0,
        uint16 p1,
        uint16 pl,
        uint64 spend,
        uint8 depth,
        uint8 band
    ) public {
        // each price within ±2% (band % 4 == 0) or ±0.2% of SP; depth 0.5 to 128 ETH; spend 0.0001 to 0.1 ETH
        uint256 span = band % 4 == 0 ? 401 : 41;
        uint256 lo = 10_000 - (span - 1) / 2;
        uint160 s0 = uint160(uint256(SP) * (lo + uint256(p0) % span) / 10_000);
        uint160 s1 = uint160(uint256(SP) * (lo + uint256(p1) % span) / 10_000);
        uint160 live = uint160(uint256(SP) * (lo + uint256(pl) % span) / 10_000);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 L = uint128(uint256(5e20) << (uint256(depth) % 9));
        uint256 m = bound(uint256(spend), 1e14, 0.1 ether);
        _fourGrid(s0, s1, SP, SP);
        Stack memory s = _stack(L, m, 10 ether);
        s.pm.setSqrtP(live);
        uint256 proven = _min(s0, s1);
        uint256 base = live > proven ? live : proven;
        uint256 x0 = uint256(L) * Q96 / live; // the ETH depth at the live price
        // the swap takes sqrtP from live to live·x0/(x0 + m); it clears the limit, with 1 bp to spare, when this holds
        uint256 limit = base * 9_985 / 10_000;
        bool fits = live * x0 * 10_000 >= limit * 10_001 * (x0 + m);
        bool mustPass = (live >= proven && m * 1_000 <= x0) || fits;
        try s.vault.buyAndBurn() returns (uint256 spent, uint256) {
            assertEq(spent, m);
            assertGe(uint256(s.pm.sqrtP()), limit, "I48");
        } catch (bytes memory err) {
            assertFalse(mustPass, "a spend within the room burns");
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(err), IV4Burner.Partial.selector, "only the move cap refuses a burn");
            assertEq(address(s.vault).balance, 10 ether, "a reverted burn spends nothing");
            assertEq(s.pm.sqrtP(), live);
        }
    }

    /// VF2-4: the proven price binds (the live sqrtP 5 bps under min(grid k, grid k - 1): pushed up a little) and a
    /// spend whose move fits in the room left burns, ending at or above proven·(1 - 15 bps).
    function test_I48ProvenBindsAndTheBurnSucceeds() public {
        _fourGrid(SP, SP, SP, SP);
        Stack memory s = _stack(1e22, 0.001 ether, 1 ether); // depth about 10 ETH: 0.001 ETH moves about 1 bp
        uint160 live = uint160(uint256(SP) * 9_995 / 10_000);
        s.pm.setSqrtP(live);
        uint160 limit = uint160(uint256(SP) * 9_985 / 10_000);
        assertEq(s.burner.priceLimit(), limit, "the proven term binds");
        (uint256 spent,) = s.vault.buyAndBurn();
        assertEq(spent, 0.001 ether);
        assertLt(s.pm.sqrtP(), live);
        assertGe(s.pm.sqrtP(), limit, "I48");
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    receive() external payable {}
}
