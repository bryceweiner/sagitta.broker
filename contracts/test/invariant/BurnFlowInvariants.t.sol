// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {BurnVault} from "../../src/core/BurnVault.sol";
import {IBurnVault, IV4BurnPrice, IV4Burner} from "../../src/interfaces/IBurnVault.sol";
import {PoolKey} from "../../src/interfaces/IV4.sol";
import {V4BurnPrice} from "../../src/v4/V4BurnPrice.sol";
import {V4Burner} from "../../src/v4/V4Burner.sol";
import {MockBurnToken} from "../mocks/BurnVaultMocks.sol";
import {MontraHookMock} from "../mocks/MontraMocks.sol";
import {PoolManagerMock} from "../mocks/PoolManagerMock.sol";
import {V4Kit} from "../utils/V4Kit.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {V4Handler} from "./V4Invariants.t.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {deployMarket} from "../utils/MarketImpl.sol";

/// The burn side of the pipeline (C9): collectFees from the markets, deposits, the four grid readings of the house
/// token's v4 pool posted at their grid seconds by fuzzed posters (some withheld, some off the pool's price), burns in
/// their windows through the real BurnVault, V4BurnPrice and V4Burner on a PoolManager model, grid-fee claims, and
/// other traders moving the pool. Every burn either succeeds or reverts with one of the route's own refusals.
contract BurnFlowHandler is Test {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant PERIOD = 600;

    BurnVault internal vault;
    V4Burner internal burner;
    PoolManagerMock internal pm;
    address internal sagOracle;
    IMarketApi[2] internal markets;
    address[] internal posters;

    // ghosts
    uint256 public collected; // collectFees called here
    uint256 public deposited; // plain deposits
    uint256 public spent; // every successful burn's spend
    uint256 public credited; // every GridFeeCredited
    uint256 public claimed; // every grid-fee claim

    // violations (each must stay 0)
    uint256 public badCollect; // a collectFees that moved other than its amount from the market to the vault
    uint256 public badCredit; // a burn that credited more than it spent, or a totalOwed other than its credits
    uint256 public badFlow; // a burn's ETH reached anywhere but the pool, or a refused burn moved ETH or credits
    uint256 public badClaim;

    // progress
    uint256 public burns;
    uint256 public refusedBurns;
    uint256 public gridPosts;
    uint256 public claims;

    constructor(
        BurnVault vault_,
        V4Burner burner_,
        PoolManagerMock pm_,
        address sagOracle_,
        IMarketApi[2] memory markets_,
        address[] memory posters_
    ) {
        vault = vault_;
        burner = burner_;
        pm = pm_;
        sagOracle = sagOracle_;
        markets = markets_;
        posters = posters_;
    }

    function posterCount() external view returns (uint256) {
        return posters.length;
    }

    function posterAt(uint256 i) external view returns (address) {
        return posters[i];
    }

    // ───────────────────────────── ETH in ─────────────────────────────

    /// Anyone's collectFees: exactly its amount leaves the market and reaches the vault.
    function collect(uint256 seed) external {
        IMarketApi m = markets[seed % 2];
        uint256 mb = address(m).balance;
        uint256 vb = address(vault).balance;
        vm.prank(address(uint160(uint256(keccak256(abi.encode(seed))))));
        uint256 amount = m.collectFees();
        collected += amount;
        if (address(m).balance != mb - amount || address(vault).balance != vb + amount) ++badCollect;
    }

    /// A house deposit, so burns have something to spend beyond the markets' fees.
    function deposit(uint256 seed, uint256 amount) external {
        amount = bound(amount, 0, 3 ether);
        address who = address(uint160(uint256(keccak256(abi.encode("depositor", seed % 3)))));
        vm.deal(who, amount);
        vm.prank(who);
        vault.deposit{value: amount}();
        deposited += amount;
    }

    // ───────────────────────────── grid readings and burns ─────────────────────────────

    /// The four grid seconds a burn four windows on needs, each posted inside its own proof window by a fuzzed poster
    /// at the pool's price (one in five off it by up to ±2%, one in eight withheld), then, with `andBurn`, a burn in
    /// that window's opening seconds.
    function grids(uint256 seed, bool andBurn) external {
        uint256 k = block.timestamp / PERIOD + 4;
        for (uint256 j = k - 3; j <= k; ++j) {
            uint256 tau = j * PERIOD - 1;
            if (block.timestamp <= tau) vm.warp(tau + 1);
            seed = uint256(keccak256(abi.encode(seed, j)));
            if (seed % 8 == 0) continue;
            uint256 sp = pm.sqrtP();
            if (seed % 5 == 0) sp = sp * (9_800 + (seed >> 16) % 401) / 10_000;
            // forge-lint: disable-next-line(unsafe-typecast)
            V4Kit.inject(sagOracle, uint32(tau), 0, uint160(sp), posters[(seed >> 8) % posters.length]);
            ++gridPosts;
        }
        if (andBurn) {
            vm.warp(k * PERIOD + 1 + (seed >> 40) % 8);
            _burn();
        }
    }

    /// A burn at the next window the cooldown allows (when it opens within 20 minutes), else right now.
    function burn(uint256 seed) external {
        uint256 opens = vault.nextBurnWindow();
        if (opens > block.timestamp && opens < block.timestamp + 1200) vm.warp(opens + seed % 9);
        _burn();
    }

    /// buyAndBurn, checked: its credits never exceed its spend, its ETH leaves the vault only into the pool (the burner
    /// keeps none) and its credits are exactly totalOwed's rise; a refusal is one of the route's own and moves nothing.
    function _burn() internal {
        uint256 owed0 = vault.totalOwed();
        uint256 vb = address(vault).balance;
        uint256 pb = address(pm).balance;
        vm.recordLogs();
        try vault.buyAndBurn() returns (uint256 s, uint256) {
            Vm.Log[] memory logs = vm.getRecordedLogs();
            uint256 cr;
            for (uint256 i; i < logs.length; ++i) {
                if (logs[i].emitter == address(vault) && logs[i].topics[0] == IBurnVault.GridFeeCredited.selector) {
                    cr += abi.decode(logs[i].data, (uint256));
                }
            }
            ++burns;
            spent += s;
            credited += cr;
            if (cr > s || vault.totalOwed() != owed0 + cr) ++badCredit;
            if (address(vault).balance != vb - s || address(pm).balance != pb + s || address(burner).balance != 0) {
                ++badFlow;
            }
        } catch (bytes memory err) {
            vm.getRecordedLogs();
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes4 sel = bytes4(err);
            require(
                sel == IBurnVault.NoPrice.selector || sel == IBurnVault.NothingToSpend.selector
                    || sel == IBurnVault.Cooldown.selector || sel == IBurnVault.NotInWindow.selector
                    || sel == IBurnVault.BurnShort.selector || sel == IV4Burner.Partial.selector
                    || sel == IV4Burner.Short.selector || sel == IV4BurnPrice.Stale.selector,
                "a burn refused otherwise"
            );
            ++refusedBurns;
            if (vault.totalOwed() != owed0 || address(vault).balance != vb || address(pm).balance != pb) ++badFlow;
        }
    }

    /// A poster claims its grid fees to itself: exactly its credit.
    function claimGrid(uint256 seed) external {
        address a = posters[seed % posters.length];
        uint256 owed = vault.owed(a);
        if (owed == 0) return;
        uint256 before = a.balance;
        vm.prank(a);
        uint256 amount = vault.claim(a);
        claimed += amount;
        ++claims;
        if (amount != owed || a.balance != before + amount || vault.owed(a) != 0) ++badClaim;
    }

    /// Other traders move the pool by up to ±1% of sqrtP (no ETH moves in the model).
    function push(int256 bps) external {
        uint256 sp = pm.sqrtP();
        int256 b = bound(bps, -100, 100);
        // forge-lint: disable-next-line(unsafe-typecast)
        pm.setSqrtP(uint160(b >= 0 ? sp * (10_000 + uint256(b)) / 10_000 : sp * (10_000 - uint256(-b)) / 10_000));
    }
}

/// End to end (C9): two V4 markets on a real oracle clone whose BurnVault is the real one, driven by V4Invariants'
/// handler (commits, posts, executes, claims and its collectFees, retire, donations), and the burn side above. ETH is
/// conserved along the route: each market holds exactly its liabilities; the vault's deposits are exactly what the
/// markets' collectFees sent plus the house deposits; its balance is deposits less spends less grid-fee claims; every
/// spend lands in the pool and the burner keeps nothing. The vault's grid-fee credits never exceed its spends (per burn
/// and in total), totalOwed is credits less claims and the sum of owed, and DEAD holds exactly what the burns burned.
/// forge-config: default.invariant.fail-on-revert = true
/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 40
contract BurnFlowInvariants is V4MarketFixture {
    uint256 internal constant GRID_FEE = 1.6e14;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// 1 ETH = 1e6 tokens: sqrtP = 1000 · 2^96
    uint160 internal constant SP = uint160(1000 * (1 << 96));

    BurnVault internal vault;
    V4Burner internal burner;
    V4BurnPrice internal price;
    PoolManagerMock internal pm;
    MockBurnToken internal sag;
    V4Handler internal markets;
    BurnFlowHandler internal burns;
    IMarketApi[2] internal ms;
    address internal honest = makeAddr("honest");

    function setUp() public {
        _deployV4();
        // the markets' BurnVault is the real one (this test is its timelock)
        vault = new BurnVault(address(this), 1_500, 0.1 ether, GRID_FEE, address(this));
        impl = deployMarket(address(registry), address(vault), address(weth), DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        address oracle = _newOracle();
        ms[0] = _listV4(oracle, FEE, 0);
        ms[1] = _listV4(oracle, 2e13, 0);
        _openBothV4(ms[0], 1 ether, 0);
        _openBothV4(ms[1], 1 ether, 0);

        // the house token's native-HYPE v4 pool (a Montra launch: its hook keeps a 2% buy fee), its price source and
        // its burner
        sag = new MockBurnToken();
        MontraHookMock hook = new MontraHookMock();
        PoolKey memory key = PoolKey(address(0), address(sag), 0x800000, 200, address(hook));
        hook.setPool(key, 20_000, 0);
        address sagOracle = roots.deployPoolOracle(key);
        price = new V4BurnPrice(sagOracle);
        pm = new PoolManagerMock(sag, SP, 1e22);
        pm.setSkimBps(200);
        pm.setSlot0Slot(keccak256(abi.encode(V4Kit.idOf(key), uint256(6))));
        burner = new V4Burner(address(vault), address(pm), address(price));
        vault.setToken(address(sag));
        vault.setPriceSource(address(price));
        vault.setBurner(address(burner));
        vault.setMaxSpend(0.01 ether);

        markets = new V4Handler(ms[0], ms[1], oracle, [alice, bob, carol], keeper, honest, registry);
        address[] memory posters = new address[](8);
        (posters[0], posters[1], posters[2], posters[3]) = (alice, honest, keeper, address(0));
        (posters[4], posters[5], posters[6], posters[7]) = (address(vault), address(burner), DEAD, bob);
        burns = new BurnFlowHandler(vault, burner, pm, sagOracle, ms, posters);

        bytes4[] memory a = new bytes4[](12);
        a[0] = V4Handler.mint.selector;
        a[1] = V4Handler.mint.selector;
        a[2] = V4Handler.redeem.selector;
        a[3] = V4Handler.post.selector;
        a[4] = V4Handler.postTargets.selector;
        a[5] = V4Handler.postTargets.selector;
        a[6] = V4Handler.warp.selector;
        a[7] = V4Handler.execute.selector;
        a[8] = V4Handler.poke.selector;
        a[9] = V4Handler.claimAll.selector;
        a[10] = V4Handler.retire.selector;
        a[11] = V4Handler.donate.selector;
        targetContract(address(markets));
        targetSelector(FuzzSelector({addr: address(markets), selectors: a}));
        bytes4[] memory b = new bytes4[](9);
        b[0] = BurnFlowHandler.collect.selector;
        b[1] = BurnFlowHandler.collect.selector;
        b[2] = BurnFlowHandler.deposit.selector;
        b[3] = BurnFlowHandler.grids.selector;
        b[4] = BurnFlowHandler.grids.selector;
        b[5] = BurnFlowHandler.burn.selector;
        b[6] = BurnFlowHandler.claimGrid.selector;
        b[7] = BurnFlowHandler.claimGrid.selector;
        b[8] = BurnFlowHandler.push.selector;
        targetContract(address(burns));
        targetSelector(FuzzSelector({addr: address(burns), selectors: b}));
    }

    /// I1 on each market, exact.
    function invariant_marketsHoldTheirLiabilities() public view {
        for (uint256 i; i < 2; ++i) {
            assertEq(address(ms[i]).balance, ms[i].liabilities());
        }
    }

    /// ETH along the route: what the markets' collectFees sent plus the house deposits is everything the vault was
    /// given; its balance is that less its spends and claims; every spend is in the pool; the burner holds nothing.
    function invariant_ethConservedAlongTheBurnRoute() public view {
        (uint256 dep, uint256 spentTotal,) = vault.totals();
        assertEq(dep, markets.collected() + burns.collected() + burns.deposited(), "deposits are the markets' fees");
        assertEq(spentTotal, burns.spent());
        assertEq(address(vault).balance, dep - spentTotal - burns.claimed(), "the vault keeps the rest");
        assertEq(address(pm).balance, spentTotal, "every spend reached the pool");
        assertEq(address(burner).balance, 0, "the burner keeps nothing");
        assertEq(burns.badCollect(), 0, "collectFees moves exactly its amount to the vault");
        assertEq(burns.badFlow(), 0, "a burn's ETH goes only into the pool");
    }

    /// The vault's credits stay at or below its spend, per burn and in total; totalOwed is credits less claims and
    /// the sum of owed, and the balance covers it.
    function invariant_creditsAtMostSpend() public view {
        (, uint256 spentTotal,) = vault.totals();
        assertLe(burns.credited(), spentTotal, "grid credits at most the spend");
        assertEq(burns.badCredit(), 0, "no burn credits more than it spends");
        assertEq(vault.totalOwed(), burns.credited() - burns.claimed());
        uint256 sum;
        for (uint256 i; i < burns.posterCount(); ++i) {
            sum += vault.owed(burns.posterAt(i));
        }
        assertEq(sum, vault.totalOwed());
        assertGe(address(vault).balance, vault.totalOwed());
        assertEq(burns.badClaim(), 0);
    }

    /// DEAD holds exactly what the burns measured.
    function invariant_burnedReachedDead() public view {
        (,, uint256 burned) = vault.totals();
        assertEq(sag.balanceOf(DEAD), burned);
    }

    /// The market side's own ghosts (V4Invariants'), on markets whose fees reach a real vault.
    function invariant_marketGhosts() public view {
        assertEq(markets.badReserve(), 0, "collectFees reserve");
        assertEq(markets.badForfeit(), 0, "I49 both ways");
        assertEq(markets.badAmount(), 0, "I49 amounts");
        assertEq(markets.badFee(), 0, "proof fees");
        assertEq(markets.badRun(), 0, "C9 runs");
        assertEq(markets.badDonate(), 0, "donations");
    }

    /// Logs each run's progress; `forge test -vvv` prints the last run's.
    function afterInvariant() public view {
        console.log("burns", burns.burns());
        console.log("refused burns", burns.refusedBurns());
        console.log("grid posts", burns.gridPosts());
        console.log("fees collected (wei)", markets.collected() + burns.collected());
        console.log("grid fees credited (wei)", burns.credited());
        console.log("claims", burns.claims());
    }

    /// One fixed sequence through both handlers: fills and a collectFees, a house deposit, the grid readings and a
    /// burn that pays them, a claim, a later window's burn after the pool moved, and a refused burn.
    function test_handlerReachesBurnsThatPayTheirReadings() public {
        markets.mint(0, 0.4 ether);
        markets.mint(1 << 16, 0.3 ether);
        markets.warp(3);
        markets.postTargets(0, 0);
        markets.execute(0, 16);
        markets.claimAll(0);
        burns.collect(0);
        burns.deposit(0, 1 ether);
        // the first seed whose four readings are all posted on the pool's price, so its burn goes through
        for (uint256 seed;; ++seed) {
            uint256 snap = vm.snapshotState();
            burns.grids(seed, true);
            if (burns.burns() > 0) break;
            vm.revertToState(snap);
            assertLt(seed, 40, "some seed burns");
        }
        assertGt(burns.credited(), 0, "it paid its grid readings");
        burns.claimGrid(1); // honest
        burns.push(-20);
        burns.grids(11, true);
        burns.burn(0); // the same window: Cooldown
        assertGt(burns.refusedBurns(), 0);
        assertGt(markets.collected() + burns.collected(), 0, "fees reached the vault");
        invariant_marketsHoldTheirLiabilities();
        invariant_ethConservedAlongTheBurnRoute();
        invariant_creditsAtMostSpend();
        invariant_burnedReachedDead();
        invariant_marketGhosts();
    }
}
