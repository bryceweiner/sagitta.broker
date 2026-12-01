// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm, console} from "forge-std/Test.sol";
import {BurnVault} from "../../src/core/BurnVault.sol";
import {IBurnVault, IBurnPrice} from "../../src/interfaces/IBurnVault.sol";
import {SagittaTimelock} from "../../src/gov/SagittaTimelock.sol";
import {MockBurnToken, MockPriceSource, MockBurner} from "../mocks/BurnVaultMocks.sol";

/// Drives a configured BurnVault with deposits and plain sends from many accounts, forced ETH, time, permissionless
/// buyAndBurn calls, the timelock switching burners, price sources and maxSpend (wrong-token modules included), modules
/// that misbehave (short fills, a burner minOut above the floor, refunds, re-entry, failing quotes, self-dealing),
/// outsiders calling every setter, and grid readings (owner, 2026-11-08): price sources reporting fuzzed grid seconds
/// (due, stale, future, not grid seconds) posted by actors, by accounts the vault never pays or by nobody, and posters
/// claiming, and anyone returning an account's credit to the burn once CREDIT_EXPIRY has passed (expire). Every handler
/// call catches the reverts it expects.
contract BurnVaultHandler is Test {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant DISCOUNT = 1_500;
    uint256 internal constant GRID_FEE = 1.6e14;
    address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;

    BurnVault internal vault;
    address internal timelock;
    MockBurnToken internal sag;
    MockPriceSource[] internal sources;
    MockBurner[] internal burners;
    MockBurner internal wrongBurner;
    MockPriceSource internal wrongSource;
    address[] internal actors;
    /// Who a grid reading may name as its poster: the actors, accounts the vault never pays, and nobody.
    address[] internal posters;

    // ghosts
    uint256 public ghostDeposited; // deposit() and receive(), burner refunds included
    uint256 public ghostForced; // ETH that arrived without a call
    uint256 public ghostSpent;
    uint256 public ghostBurned;
    uint256 public ghostLastBurnAt;
    uint256 public ghostCredited; // every GridFeeCredited amount
    uint256 public ghostClaimed; // every claim's amount
    uint256 public ghostExpired; // every expire's amount
    mapping(uint256 tau => uint256) public creditsOf; // GridFeeCredited per grid second

    // violations (each must stay 0)
    uint256 public badSpend; // a spend other than min(5% of the balance, maxSpend), or zero
    uint256 public badCooldown; // two burns less than 60 s apart, or in one window, or a burn outside a window
    uint256 public windowRefusals;
    uint256 public badDeadGain; // DEAD gained less than max(floor, burner minOut), or a zero floor passed
    uint256 public badOutflow; // the balance fell other than by a spend, net of the burner's refund
    uint256 public badSetter; // an outsider's setter call succeeded, a wrong-token module bound, or maxSpend > ceiling
    uint256 public badTokenChange; // the token moved after it was set
    uint256 public badGridCredit; // a second credited twice, a fee other than GRID_FEE, a never-paid poster credited,
    // a second outside the burn window's four, or a credit no event reported
    uint256 public badClaim; // a claim that paid other than the caller's whole credit, to anyone but `to`
    uint256 public badExpire; // an expire before CREDIT_EXPIRY, of other than the whole credit, or that moved ETH

    // progress (logged by afterInvariant; test_handlerReachesEveryOutcome checks each can happen)
    uint256 public burns;
    uint256 public refusedBurns;
    uint256 public cooldownRefusals;
    uint256 public shortRefusals;
    uint256 public gridCredits;
    uint256 public claims;
    uint256 public expiries;

    constructor(BurnVault vault_, address timelock_, MockBurnToken sag_) {
        vault = vault_;
        timelock = timelock_;
        sag = sag_;
        for (uint256 i; i < 3; ++i) {
            sources.push(new MockPriceSource(address(sag_), 1_000e18));
            burners.push(new MockBurner(vault_, sag_, 1_000e18));
            actors.push(makeAddr(string.concat("actor", vm.toString(i))));
        }
        actors.push(address(vault_.timelock())); // the timelock deposits and burns like anyone
        MockBurnToken other = new MockBurnToken();
        wrongBurner = new MockBurner(vault_, other, 1_000e18);
        wrongSource = new MockPriceSource(address(other), 1_000e18);
        for (uint256 i; i < actors.length; ++i) {
            posters.push(actors[i]);
        }
        posters.push(address(0));
        posters.push(address(vault_));
        posters.push(address(sag_));
        posters.push(address(sources[0]));
        posters.push(address(burners[0]));
        posters.push(DEAD);
        posters.push(MULTICALL3);
    }

    function posterCount() external view returns (uint256) {
        return posters.length;
    }

    function posterAt(uint256 i) external view returns (address) {
        return posters[i];
    }

    function source0() external view returns (address) {
        return address(sources[0]);
    }

    function burner0() external view returns (address) {
        return address(burners[0]);
    }

    // ───────────────────────────── ETH in ─────────────────────────────

    function deposit(uint256 actorSeed, uint256 amount) public {
        amount = bound(amount, 0, 50 ether);
        address a = actors[actorSeed % actors.length];
        vm.deal(a, amount);
        uint256 before = address(vault).balance;
        vm.prank(a);
        vault.deposit{value: amount}();
        ghostDeposited += amount;
        if (address(vault).balance != before + amount) ++badOutflow;
    }

    function send(uint256 actorSeed, uint256 amount) external {
        amount = bound(amount, 0, 50 ether);
        address a = actors[actorSeed % actors.length];
        vm.deal(a, amount);
        uint256 before = address(vault).balance;
        vm.prank(a);
        (bool ok,) = address(vault).call{value: amount}("");
        require(ok, "receive refused");
        ghostDeposited += amount;
        if (address(vault).balance != before + amount) ++badOutflow;
    }

    function force(uint256 amount) external {
        amount = bound(amount, 0, 10 ether);
        vm.deal(address(vault), address(vault).balance + amount);
        ghostForced += amount;
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 900));
    }

    // ───────────────────────────── the burn ─────────────────────────────

    /// The state a buyAndBurn starts from, read before the call.
    struct Pre {
        uint256 balance;
        uint256 maxSpend;
        uint256 expected;
        address burner;
        uint256 dead;
        uint256 last;
        uint256 owed;
    }

    /// Waits for the next burn window the cooldown allows (or one second short of it) first, so runs reach burns
    /// as well as refusals (C3: burns run only while now % 600 < 10).
    /// Half the time the price source then reports this window's four grid seconds, as V4BurnPrice would, by a poster
    /// from `posters`.
    function burnAfterCooldown(uint256 callerSeed, bool oneSecondEarly) external {
        uint256 readyAt = vault.nextBurnWindow();
        if (oneSecondEarly) --readyAt;
        if (readyAt > block.timestamp) vm.warp(readyAt);
        if (callerSeed % 4 < 2) {
            MockPriceSource(vault.priceSource())
                .setGridWindow(block.timestamp / 600, posters[(callerSeed >> 8) % posters.length]);
        }
        buyAndBurn(callerSeed);
    }

    function buyAndBurn(uint256 callerSeed) public {
        address caller = callerSeed % 2 == 0 ? actors[callerSeed % actors.length] : _anyone(callerSeed);
        Pre memory p;
        p.balance = address(vault).balance;
        p.maxSpend = vault.maxSpend();
        p.expected = p.balance * 500 / 10_000;
        if (p.expected > p.maxSpend) p.expected = p.maxSpend;
        p.burner = vault.burner();
        p.dead = sag.balanceOf(DEAD);
        p.last = vault.lastBurnAt();
        p.owed = vault.totalOwed();
        vm.recordLogs();
        vm.prank(caller);
        try vault.buyAndBurn() returns (uint256 spent, uint256 burned) {
            // a burn never pays more for its readings than it spends
            if (_onCredits(p) > spent) ++badGridCredit;
            // the spend is sized from the free balance after this burn's credits
            p.expected = (p.balance - vault.totalOwed()) * 500 / 10_000;
            if (p.expected > p.maxSpend) p.expected = p.maxSpend;
            _onBurn(p, spent, burned);
        } catch (bytes memory err) {
            _onRefusal(p, err);
        }
    }

    /// Every GridFeeCredited of the burn: GRID_FEE, to a poster the vault pays, for a grid second of this window or the
    /// three before it, never twice; together exactly the rise of totalOwed.
    function _onCredits(Pre memory p) internal returns (uint256 sum) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 k = block.timestamp / 600;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(vault) || logs[i].topics[0] != IBurnVault.GridFeeCredited.selector) {
                continue;
            }
            uint256 tau = uint256(logs[i].topics[1]);
            address poster = address(uint160(uint256(logs[i].topics[2])));
            uint256 amount = abi.decode(logs[i].data, (uint256));
            ++gridCredits;
            sum += amount;
            if (++creditsOf[tau] > 1 || amount != GRID_FEE || !_paidPoster(poster)) ++badGridCredit;
            if ((tau + 1) % 600 != 0 || (tau + 1) / 600 > k || (tau + 1) / 600 + 4 <= k) ++badGridCredit;
            if (!vault.gridPaid(tau)) ++badGridCredit;
        }
        if (vault.totalOwed() != p.owed + sum) ++badGridCredit;
        ghostCredited += sum;
    }

    function _paidPoster(address a) internal view returns (bool) {
        return a != address(0) && a != address(vault) && a != timelock && a != address(sag) && a != DEAD
            && a != MULTICALL3 && a != vault.priceSource() && a != vault.burner();
    }

    function _onBurn(Pre memory p, uint256 spent, uint256 burned) internal {
        ++burns;
        if (spent != p.expected || spent == 0 || spent * 10_000 > p.balance * 500 || spent > p.maxSpend) ++badSpend;
        if (ghostLastBurnAt != 0 && block.timestamp < ghostLastBurnAt + 60) ++badCooldown;
        // I48: inside a window, and at most one burn per window
        if (block.timestamp % 600 >= 10 || (ghostLastBurnAt != 0 && block.timestamp / 600 == ghostLastBurnAt / 600)) {
            ++badCooldown;
        }
        ghostLastBurnAt = block.timestamp;

        uint256 floorOut = IBurnPrice(vault.priceSource()).tokensFor(spent) * (10_000 - DISCOUNT) / 10_000;
        uint256 theirs = MockBurner(payable(p.burner)).minOutReply();
        uint256 minOut = floorOut > theirs ? floorOut : theirs;
        uint256 gain = sag.balanceOf(DEAD) - p.dead;
        if (floorOut == 0 || gain < minOut || burned != gain) ++badDeadGain;

        uint256 refund = spent * MockBurner(payable(p.burner)).refundBps() / 10_000;
        if (p.balance + refund - address(vault).balance != spent) ++badOutflow;
        ghostDeposited += refund;
        ghostSpent += spent;
        ghostBurned += burned;
    }

    function _onRefusal(Pre memory p, bytes memory err) internal {
        ++refusedBurns;
        // casting to 'bytes4' is safe because it keeps exactly the revert selector
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes4 sel = bytes4(err);
        if (sel == IBurnVault.Cooldown.selector) ++cooldownRefusals;
        if (sel == IBurnVault.NotInWindow.selector) ++windowRefusals;
        if (sel == IBurnVault.BurnShort.selector) ++shortRefusals;
        if (address(vault).balance != p.balance || vault.lastBurnAt() != p.last) ++badOutflow;
        if (sag.balanceOf(DEAD) != p.dead) ++badDeadGain;
        if (vault.totalOwed() != p.owed) ++badGridCredit; // a refused burn credits nothing
        vm.getRecordedLogs();
    }

    // ───────────────────────────── grid readings and claims ─────────────────────────────

    /// One price source's report: slot `slot` names a second near the current window (due, stale, future, or not a
    /// grid second) posted by anyone in `posters`, a dirty word, or nobody.
    function tuneGrid(uint256 seed, uint8 slot, uint8 where, uint256 posterSeed) external {
        MockPriceSource s = sources[seed % sources.length];
        uint256 k = block.timestamp / 600;
        uint256 w = where % 9;
        uint256 tau = w < 7 ? (k + 1 - w) * 600 - 1 : w == 7 ? k * 600 - 2 : 0; // k + 1 … k - 5, a non-grid second, 0
        uint256 word = uint160(posters[posterSeed % posters.length]);
        if (posterSeed % 17 == 0) word |= uint256(1) << 200; // a dirty poster word
        s.setGridReading(slot % 4, tau, word);
    }

    /// The four grid seconds a V4BurnPrice would report in this window, all by one poster.
    function gridWindow(uint256 seed, uint256 posterSeed) external {
        sources[seed % sources.length].setGridWindow(block.timestamp / 600, posters[posterSeed % posters.length]);
    }

    function tuneGridMode(uint256 seed, uint256 v) external {
        uint256 m = v % 8;
        // mostly Normal; the failure modes but the gas guzzler otherwise
        sources[seed % sources.length].setGridMode(m < 5 ? MockPriceSource.Mode.Normal : MockPriceSource.Mode(m - 4));
    }

    function claim(uint256 posterSeed, uint256 toSeed) external {
        address a = posters[posterSeed % posters.length];
        address to = actors[toSeed % actors.length];
        uint256 owed = vault.owed(a);
        uint256 before = to.balance;
        uint256 vaultBefore = address(vault).balance;
        vm.prank(a);
        try vault.claim(to) returns (uint256 amount) {
            ++claims;
            ghostClaimed += amount;
            if (amount != owed || amount == 0 || vault.owed(a) != 0) ++badClaim;
            if (to.balance != before + amount || address(vault).balance != vaultBefore - amount) ++badClaim;
        } catch (bytes memory err) {
            // casting to 'bytes4' is safe because it keeps exactly the revert selector
            // forge-lint: disable-next-line(unsafe-typecast)
            if (owed != 0 || bytes4(err) != IBurnVault.NothingOwed.selector) ++badClaim;
            if (address(vault).balance != vaultBefore) ++badClaim;
        }
    }

    /// Anyone returns a poster's credit to the burn. Half the time it first waits for the credit's expiry (or one
    /// second short of it), so runs reach expiries as well as refusals.
    function expire(uint256 posterSeed, uint256 callerSeed, bool waitForIt, bool oneSecondEarly) external {
        address a = posters[posterSeed % posters.length];
        uint256 due = vault.creditExpiresAt(a);
        if (waitForIt && due != 0) {
            if (oneSecondEarly) --due;
            if (due > block.timestamp) vm.warp(due);
        }
        uint256 owed = vault.owed(a);
        uint256 expiresAt = vault.creditExpiresAt(a);
        uint256 vaultBefore = address(vault).balance;
        vm.prank(actors[callerSeed % actors.length]);
        try vault.expire(a) returns (uint256 amount) {
            ++expiries;
            ghostExpired += amount;
            if (amount != owed || amount == 0 || vault.owed(a) != 0 || block.timestamp < expiresAt) ++badExpire;
        } catch (bytes memory err) {
            // casting to 'bytes4' is safe because it keeps exactly the revert selector
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes4 sel = bytes4(err);
            if (owed == 0
                    ? sel != IBurnVault.NothingOwed.selector
                    : (sel != IBurnVault.CreditNotExpired.selector || block.timestamp >= expiresAt)) {
                ++badExpire;
            }
        }
        if (address(vault).balance != vaultBefore) ++badExpire;
    }

    // ───────────────────────────── the timelock ─────────────────────────────

    function setBurner(uint256 seed) external {
        uint256 i = seed % (burners.length + 2);
        address b = i < burners.length ? address(burners[i]) : i == burners.length ? address(0) : address(wrongBurner);
        vm.prank(timelock);
        try vault.setBurner(b) {
            if (b == address(wrongBurner)) ++badSetter;
        } catch {
            if (b != address(wrongBurner)) ++badSetter;
        }
    }

    function setPriceSource(uint256 seed) external {
        uint256 i = seed % (sources.length + 1);
        address s = i < sources.length ? address(sources[i]) : address(wrongSource);
        vm.prank(timelock);
        try vault.setPriceSource(s) {
            if (s == address(wrongSource)) ++badSetter;
        } catch {
            if (s != address(wrongSource)) ++badSetter;
        }
    }

    function setMaxSpend(uint256 amount) external {
        uint256 ceiling = vault.maxSpendCeiling();
        amount = bound(amount, 0, 2 * ceiling);
        vm.prank(timelock);
        try vault.setMaxSpend(amount) {
            if (amount > ceiling) ++badSetter;
        } catch {
            if (amount <= ceiling) ++badSetter;
        }
    }

    function setTokenAgain(address t) external {
        address before = vault.token();
        vm.prank(timelock);
        try vault.setToken(t) {
            ++badTokenChange;
        } catch {}
        if (vault.token() != before) ++badTokenChange;
    }

    // ───────────────────────────── outsiders ─────────────────────────────

    function outsiderSetter(uint256 actorSeed, uint8 which, address a, uint256 x) external {
        address caller = actorSeed % 2 == 0 ? actors[actorSeed % (actors.length - 1)] : _anyone(actorSeed);
        if (caller == timelock) return;
        uint256 w = which % 4;
        bytes memory data = w == 0
            ? abi.encodeCall(IBurnVault.setToken, (a))
            : w == 1
                ? abi.encodeCall(IBurnVault.setPriceSource, (a))
                : w == 2 ? abi.encodeCall(IBurnVault.setBurner, (a)) : abi.encodeCall(IBurnVault.setMaxSpend, (x));
        vm.prank(caller);
        (bool ok,) = address(vault).call(data);
        if (ok) ++badSetter;
    }

    // ───────────────────────────── module behaviour ─────────────────────────────

    /// Knobs: the fill rate (a short fill below the floor included), a burner minOut above the floor, refunds,
    /// re-entry, delivering exactly minOut from thin air (self-dealing), a burner that reverts.
    function tuneBurner(uint256 seed, uint8 knob, uint256 v) external {
        MockBurner b = burners[seed % burners.length];
        uint256 k = knob % 6;
        if (k == 0) b.setTokensPerEth(bound(v, 0, 2_000e18));
        else if (k == 1) b.setMinOutReply(bound(v, 0, 200e18));
        else if (k == 2) b.setRefundBps(bound(v, 0, 10_000));
        else if (k == 3) b.setReenter(MockBurner.Reenter(v % 3));
        else if (k == 4) b.setDeliverExactlyMinOut(v % 2 == 0);
        else b.setBurnReverts(v % 4 == 0);
    }

    /// Any account at all, from a fuzzed seed.
    function _anyone(uint256 seed) internal pure returns (address) {
        // casting to 'uint160' is safe because any 160 bits of the seed make a valid (random) address
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(seed));
    }

    /// Restores one honest burner and price source and names them, with the ceiling as maxSpend, so runs alternate
    /// between misbehaving modules and burns that go through.
    function heal(uint256 seed) external {
        MockBurner b = burners[seed % burners.length];
        MockPriceSource s = sources[seed % sources.length];
        b.setTokensPerEth(1_000e18);
        b.setMinOutReply(0);
        b.setRefundBps(0);
        b.setReenter(MockBurner.Reenter.None);
        b.setDeliverExactlyMinOut(false);
        b.setBurnReverts(false);
        s.setTokensPerEth(1_000e18);
        s.setMode(MockPriceSource.Mode.Normal);
        vm.startPrank(timelock);
        vault.setBurner(address(b));
        vault.setPriceSource(address(s));
        vault.setMaxSpend(vault.maxSpendCeiling());
        vm.stopPrank();
    }

    /// Knobs: the quote rate, and every reply mode but the gas guzzler (unit-tested; slow here).
    function tuneSource(uint256 seed, uint8 knob, uint256 v) external {
        MockPriceSource s = sources[seed % sources.length];
        if (knob % 2 == 0) {
            s.setTokensPerEth(bound(v, 0, 2_000e18));
            s.setMode(MockPriceSource.Mode.Normal);
        } else {
            uint256 m = v % 5;
            if (m == 4) s.setFixedReply(bound(v, 0, 5));
            else s.setMode(MockPriceSource.Mode(m)); // Normal, Revert, Short, Long
        }
    }
}

/// I35 (docs/design/core.md), and "no path moves ETH anywhere but the burn route": the vault's balance is exactly
/// what came in less what buyAndBurn spent and posters claimed; each spend is min(5% of the free balance, maxSpend), at
/// most once per 60 s; DEAD gains at least max(floor, burner minOut) with a nonzero floor; the token never changes; only
/// the timelock sets anything, modules stay bound to the token and maxSpend stays under the ceiling. I52 (grid fees):
/// the balance always covers totalOwed, which is every credit less every claim and the sum of owed; each grid second
/// is credited at most once, GRID_FEE, to a poster the vault pays (never the timelock), and no burn credits more than it
/// spends.
/// forge-config: default.invariant.fail-on-revert = true
contract BurnVaultInvariants is Test {
    uint256 internal constant CEILING = 0.1 ether;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    BurnVault internal vault;
    MockBurnToken internal sag;
    BurnVaultHandler internal handler;
    address internal timelock;

    function setUp() public {
        vm.chainId(99_901);
        vm.warp(1_800_000_000);
        address safe = makeAddr("safe");
        address[] memory accounts = new address[](1);
        accounts[0] = safe;
        timelock = address(new SagittaTimelock(72 hours, accounts, accounts));
        vault = new BurnVault(timelock, 1_500, CEILING, 1.6e14, address(this));
        sag = new MockBurnToken();
        handler = new BurnVaultHandler(vault, timelock, sag);
        vm.startPrank(timelock);
        vault.setToken(address(sag));
        vault.setPriceSource(handler.source0());
        vault.setBurner(handler.burner0());
        vault.setMaxSpend(CEILING);
        vm.stopPrank();
        handler.deposit(0, 5 ether);

        bytes4[] memory selectors = new bytes4[](24);
        selectors[0] = BurnVaultHandler.deposit.selector;
        selectors[1] = BurnVaultHandler.send.selector;
        selectors[2] = BurnVaultHandler.force.selector;
        selectors[3] = BurnVaultHandler.warp.selector;
        selectors[4] = BurnVaultHandler.burnAfterCooldown.selector;
        selectors[5] = BurnVaultHandler.buyAndBurn.selector;
        selectors[6] = BurnVaultHandler.burnAfterCooldown.selector;
        selectors[7] = BurnVaultHandler.burnAfterCooldown.selector;
        selectors[8] = BurnVaultHandler.setBurner.selector;
        selectors[9] = BurnVaultHandler.setPriceSource.selector;
        selectors[10] = BurnVaultHandler.setMaxSpend.selector;
        selectors[11] = BurnVaultHandler.outsiderSetter.selector;
        selectors[12] = BurnVaultHandler.tuneBurner.selector;
        selectors[13] = BurnVaultHandler.tuneSource.selector;
        selectors[14] = BurnVaultHandler.setTokenAgain.selector;
        selectors[15] = BurnVaultHandler.heal.selector;
        selectors[16] = BurnVaultHandler.heal.selector;
        selectors[17] = BurnVaultHandler.tuneGrid.selector;
        selectors[18] = BurnVaultHandler.tuneGrid.selector;
        selectors[19] = BurnVaultHandler.gridWindow.selector;
        selectors[20] = BurnVaultHandler.tuneGridMode.selector;
        selectors[21] = BurnVaultHandler.claim.selector;
        selectors[22] = BurnVaultHandler.claim.selector;
        selectors[23] = BurnVaultHandler.expire.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// The only ETH that leaves is a spend or a claim: balance == deposits (refunds included) + forced ETH − spends −
    /// claims. An expiry moves no ETH.
    function invariant_ethOnlyLeavesThroughSpends() public view {
        assertEq(
            address(vault).balance,
            handler.ghostDeposited() + handler.ghostForced() - handler.ghostSpent() - handler.ghostClaimed()
        );
        assertEq(handler.badOutflow(), 0);
    }

    /// I52: the vault is solvent for what it owes, totalOwed is every credit less every claim and the sum of owed, and
    /// no spend counted a credited fee (the spend check is the handler's badSpend, from the free balance).
    function invariant_solventForGridFees() public view {
        assertGe(address(vault).balance, vault.totalOwed());
        assertEq(vault.totalOwed(), handler.ghostCredited() - handler.ghostClaimed() - handler.ghostExpired());
        uint256 sum;
        for (uint256 i; i < handler.posterCount(); ++i) {
            sum += vault.owed(handler.posterAt(i));
        }
        assertEq(sum, vault.totalOwed());
        assertEq(vault.owed(timelock), 0);
    }

    /// I52: each grid second credited at most once, GRID_FEE, to a poster the vault pays; each claim pays exactly the
    /// caller's credit to `to`.
    function invariant_gridSecondsPaidOnce() public view {
        assertEq(handler.badGridCredit(), 0);
        assertEq(handler.badClaim(), 0);
        assertEq(handler.badExpire(), 0);
    }

    function invariant_totalsMatchGhosts() public view {
        (uint256 deposited, uint256 spent, uint256 burned) = vault.totals();
        assertEq(deposited, handler.ghostDeposited());
        assertEq(spent, handler.ghostSpent());
        assertEq(burned, handler.ghostBurned());
        assertEq(sag.balanceOf(DEAD), burned);
    }

    function invariant_spendIsMinOfFivePercentAndMaxSpend() public view {
        assertEq(handler.badSpend(), 0);
    }

    function invariant_cooldown() public view {
        assertEq(handler.badCooldown(), 0);
        assertEq(vault.lastBurnAt(), handler.ghostLastBurnAt());
    }

    function invariant_deadGainsAtLeastMinOut() public view {
        assertEq(handler.badDeadGain(), 0);
    }

    function invariant_tokenSetOnce() public view {
        assertEq(vault.token(), address(sag));
        assertEq(handler.badTokenChange(), 0);
    }

    function invariant_onlyTimelockConfigures() public view {
        assertEq(handler.badSetter(), 0);
        assertLe(vault.maxSpend(), CEILING);
        address b = vault.burner();
        if (b != address(0)) assertEq(MockBurner(payable(b)).token(), address(sag));
        assertEq(MockPriceSource(vault.priceSource()).token(), address(sag));
    }

    /// Logs each run's progress; `forge test -vvv` prints the last run's.
    function afterInvariant() public view {
        console.log("burns", handler.burns());
        console.log("refused burns", handler.refusedBurns());
        console.log("cooldown refusals", handler.cooldownRefusals());
        console.log("window refusals", handler.windowRefusals());
        console.log("short refusals", handler.shortRefusals());
        console.log("grid credits", handler.gridCredits());
        console.log("claims", handler.claims());
        console.log("expiries", handler.expiries());
    }

    /// One fixed sequence reaches a burn, a cooldown refusal, a short fill and a burn after it, so the handler can
    /// still make progress (a run of 64 calls may burn nothing, so no run asserts a count).
    function test_handlerReachesEveryOutcome() public {
        handler.buyAndBurn(0);
        handler.buyAndBurn(2);
        handler.warp(60);
        handler.buyAndBurn(0); // the cooldown is over, but the window closed (C3)
        handler.warp(540);
        handler.tuneBurner(0, 0, 0); // fill nothing
        handler.buyAndBurn(0);
        handler.tuneBurner(0, 0, 1_000e18);
        handler.tuneBurner(0, 2, 5_000); // refund half
        handler.buyAndBurn(0);
        // the next window: four grid readings by actor 0, a burn that pays them, an anchor reused next window
        handler.warp(600);
        handler.gridWindow(0, 0);
        handler.burnAfterCooldown(0, false);
        handler.warp(600);
        handler.gridWindow(0, 0);
        handler.burnAfterCooldown(0, false);
        handler.claim(0, 1);
        handler.claim(0, 1); // nothing owed now
        // a fresh credit, refused one second before its expiry, then returned to the burn
        handler.warp(600);
        handler.burnAfterCooldown(1 << 8, false); // this window's readings by posters[1] (actor 1)
        handler.expire(1, 0, true, true);
        handler.expire(1, 0, true, false);
        handler.expire(1, 0, false, false); // nothing owed now
        assertEq(handler.burns(), 5);
        assertEq(handler.gridCredits(), 6);
        assertEq(handler.claims(), 1);
        assertEq(handler.expiries(), 1);
        assertEq(handler.cooldownRefusals(), 1);
        assertEq(handler.windowRefusals(), 1);
        assertEq(handler.shortRefusals(), 1);
        invariant_ethOnlyLeavesThroughSpends();
        invariant_totalsMatchGhosts();
        invariant_spendIsMinOfFivePercentAndMaxSpend();
        invariant_cooldown();
        invariant_deadGainsAtLeastMinOut();
        invariant_solventForGridFees();
        invariant_gridSecondsPaidOnce();
    }
}
