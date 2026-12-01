// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {IBurnVault, IBurnPrice, IBurner} from "../../src/interfaces/IBurnVault.sol";
import {IV4MarketFactory} from "../../src/interfaces/IV4MarketFactory.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {
    IUniswapV3PoolOracle,
    IUniswapV3FactoryMin,
    IChainlinkProxy,
    IStock,
    IStockFactory,
    ILaunchedCoin
} from "../../src/interfaces/IExternal.sol";

/// Pins the interface facts that docs/design/core.md v2 relies on: the exact function sets (so no cap, tier, depth,
/// quote-kind, activation or fallback entry point survives the pivot), the reply sizes behind the Market's
/// copy-bounded reads, the enum values the indexer maps by number, the event topics, and the third-party selectors
/// verified on chain 4663.
contract InterfaceShapesTest is Test {
    /// The outer frame reads settleTicket's reply with a 96-byte copy bound; it quarantines only a revert, and a
    /// success of any other length reverts the call (a bug).
    function test_settleOutAbiIsThreeWords() public pure {
        IMarket.SettleOut memory o;
        assertEq(abi.encode(o).length, 3 * 32);
    }

    /// Enum values are numbered from these orders (the indexer maps them by number; v2 restarts every order).
    function test_enumValuesPinned() public pure {
        assertEq(uint8(IMarket.Side.Up), 0);
        assertEq(uint8(IMarket.Side.Down), 1);
        assertEq(uint8(IMarket.Kind.Mint), 0);
        assertEq(uint8(IMarket.Kind.Redeem), 1);
        // a Pool market's clone args carry kind 0 and feedClass 0
        assertEq(uint8(IMarket.MarketKind.Pool), 0);
        assertEq(uint8(IMarket.MarketKind.Feed), 1);
        // C3: append-only
        assertEq(uint8(IMarket.MarketKind.V4), 2);
        assertEq(uint8(type(IMarket.MarketKind).max), 2);
        assertEq(uint8(IMarket.FeedClass.Crypto), 0);
        assertEq(uint8(IMarket.FeedClass.Equity24x5), 1);
        // the memecoins plan: append-only, a relayed pool reading that matures at POOL_LAG
        assertEq(uint8(IMarket.FeedClass.Pool), 2);
        assertEq(uint8(type(IMarket.FeedClass).max), 2);
        // no Warming: markets start Active at seed, and Frozen is terminal
        assertEq(uint8(IMarket.Status.Active), 0);
        assertEq(uint8(IMarket.Status.Sunset), 1);
        assertEq(uint8(IMarket.Status.Frozen), 2);
        assertEq(uint8(type(IMarket.Status).max), 2);
        assertEq(uint8(IMarket.FreezeReason.Retired), 0);
        assertEq(uint8(IMarket.FreezeReason.Silent), 1);
        assertEq(uint8(type(IMarket.FreezeReason).max), 1);
        // 0 means only "the market froze before the mint matured": no pause or sunset refunds a queued mint
        assertEq(uint8(IMarket.RefundReason.Unmatured), 0);
        assertEq(uint8(IMarket.RefundReason.ZeroShares), 1);
        assertEq(uint8(IMarket.RefundReason.SupplyCap), 2);
        assertEq(uint8(IMarket.RefundReason.BelowLive), 3);
        assertEq(uint8(IMarket.RefundReason.ReadingLost), 4);
        assertEq(uint8(type(IMarket.RefundReason).max), 4);
        assertEq(uint8(IMarket.CreditReason.Executor), 0);
        assertEq(uint8(IMarket.CreditReason.Quarantined), 3);
        assertEq(uint8(IMarket.CreditReason.Prover), 4);
        assertEq(uint8(IMarket.CreditReason.ProofFeeRefund), 5);
        assertEq(uint8(type(IMarket.CreditReason).max), 5);
        assertEq(uint8(IMarket.SettleMode.Normal), 0);
        assertEq(uint8(IMarket.SettleMode.Forced), 1);
        assertEq(uint8(IMarket.SettleMode.Lost), 2);
        assertEq(uint8(IMarket.SettleMode.ForcedLost), 3);
        assertEq(uint8(type(IMarket.SettleMode).max), 3);
        assertEq(uint8(IMarket.SkipReason.Older), 0);
        assertEq(uint8(IMarket.SkipReason.Invalid), 1);
        // a held print is skipped; a Feed step of 1.2214x or more (2,000e18 ticks) is not a skip: it applies unpaid
        assertEq(uint8(IMarket.SkipReason.Held), 2);
        assertEq(uint8(IMarket.SkipReason.EmptyPhases), 3);
        assertEq(uint8(type(IMarket.SkipReason).max), 3);
        assertEq(uint8(IRegistry.Scope.Global), 0);
        assertEq(uint8(IRegistry.Scope.Version), 1);
        assertEq(uint8(IRegistry.Scope.Market), 2);
        // the memecoins plan (the M1 review): every market on one feed
        assertEq(uint8(IRegistry.Scope.Feed), 3);
        assertEq(uint8(type(IRegistry.Scope).max), 3);
    }

    /// The interface id is the XOR of every function selector, so this pins each function set exactly: adding a
    /// function (a cap, tier, depth or fallback view, activate, a quote-kind setter) changes the id, and removing one
    /// fails to compile.
    function test_marketFunctionSetIsExact() public pure {
        bytes4 x = IMarketApi.seed.selector ^ IMarketApi.retire.selector ^ IMarketApi.commitMint.selector
            ^ IMarketApi.commitRedeem.selector ^ IMarketApi.poke.selector ^ IMarketApi.execute.selector
            ^ IMarketApi.settleTicket.selector ^ IMarketApi.donate.selector ^ IMarketApi.reclaim.selector
            ^ IMarketApi.claim.selector ^ IMarketApi.claimFor.selector ^ IMarketApi.collectFees.selector
            ^ IMarketApi.pots.selector ^ IMarketApi.nav.selector ^ IMarketApi.isLive.selector
            ^ IMarketApi.leverage.selector ^ IMarketApi.previewMint.selector ^ IMarketApi.previewRedeem.selector
            ^ IMarketApi.ticket.selector ^ IMarketApi.tickets.selector ^ IMarketApi.matured.selector
            ^ IMarketApi.stuckReturn.selector ^ IMarketApi.status.selector ^ IMarketApi.queue.selector
            ^ IMarketApi.config.selector ^ IMarketApi.params.selector ^ IMarketApi.state.selector
            ^ IMarketApi.owed.selector ^ IMarketApi.referrerOf.selector ^ IMarketApi.accountSnapshot.selector
            ^ IMarketApi.liabilities.selector ^ IMarketApi.needsWork.selector;
        // fix round 4 (epochs, core.md §5.12): the old-epoch redeem, convert and the epoch views
        x = x ^ IMarketApi.commitRedeemEpoch.selector ^ IMarketApi.convert.selector ^ IMarketApi.epoch.selector
            ^ IMarketApi.epochInfo.selector ^ IMarketApi.previewConvert.selector;
        // C3a (B1's view): a V4 loss-run freeze is due
        x = x ^ IMarketApi.freezeDue.selector;
        assertEq(x, type(IMarketApi).interfaceId);
    }

    function test_registryFunctionSetIsExact() public pure {
        bytes4 x = IRegistry.mintGate.selector ^ IRegistry.isRetired.selector ^ IRegistry.registerMarket.selector
            ^ IRegistry.pause.selector ^ IRegistry.unpause.selector ^ IRegistry.addVersion.selector
            ^ IRegistry.sunsetVersion.selector ^ IRegistry.sunsetMarket.selector ^ IRegistry.setMinMint.selector
            ^ IRegistry.setRedeemParams.selector ^ IRegistry.setFeed.selector ^ IRegistry.blockCoin.selector
            ^ IRegistry.pinPool.selector ^ IRegistry.setGuardian.selector ^ IRegistry.setFeedOwner.selector
            ^ IRegistry.feedOwner.selector ^ IRegistry.timelock.selector ^ IRegistry.guardian.selector
            ^ IRegistry.weth.selector ^ IRegistry.burnVault.selector ^ IRegistry.versionCount.selector
            ^ IRegistry.version.selector ^ IRegistry.versionOfFactory.selector ^ IRegistry.isLiveFactory.selector
            ^ IRegistry.isMarket.selector ^ IRegistry.record.selector ^ IRegistry.listingNonce.selector
            ^ IRegistry.feed.selector ^ IRegistry.coinBlocked.selector ^ IRegistry.pinnedPool.selector
            ^ IRegistry.minMint.selector ^ IRegistry.redeemParams.selector ^ IRegistry.paused.selector
            ^ IRegistry.coinPool.selector;
        // C3: the V4 proof fee
        x = x ^ IRegistry.setProofFee.selector ^ IRegistry.proofFee.selector;
        // C3: quote markets
        x = x ^ IRegistry.setQuote.selector ^ IRegistry.pinQuotePool.selector ^ IRegistry.quoteListable.selector
            ^ IRegistry.listed.selector ^ IRegistry.pinnedPoolFor.selector ^ IRegistry.coinPoolFor.selector;
        // the launch bootstrap (owner, 2026-11-10)
        x = x ^ IRegistry.bootstrap.selector ^ IRegistry.seal.selector ^ IRegistry.isSealed.selector
            ^ IRegistry.bootstrapper.selector;
        // the memecoins plan: a pool feed listed by anyone, signer-attested, one per pool (poolFeedOf)
        x = x ^ IRegistry.listPoolFeed.selector ^ IRegistry.poolFeedOf.selector;
        assertEq(x, type(IRegistry).interfaceId);
        assertEq(IRegistry.listPoolFeed.selector, bytes4(keccak256("listPoolFeed(address,bytes32,bytes32,string)")));
    }

    function test_factoryAndBurnVaultFunctionSetsAreExact() public pure {
        // C3: the shared factory surface moved to IFactoryBase; an interface id leaves inherited functions out
        bytes4 base = IFactoryBase.isStockToken.selector ^ IFactoryBase.predictSideToken.selector
            ^ IFactoryBase.sideTokenInitCodeHash.selector ^ IFactoryBase.seedWei.selector
            ^ IFactoryBase.version.selector ^ IFactoryBase.registry.selector ^ IFactoryBase.marketImpl.selector
            ^ IFactoryBase.sideImpl.selector ^ IFactoryBase.weth.selector ^ IFactoryBase.stockFactory.selector;
        // P1 follow-up: the markets the factory created, read by SideToken.initialize for an epoch token
        base = base ^ IFactoryBase.isMarket.selector;
        assertEq(base, type(IFactoryBase).interfaceId);
        bytes4 f = IMarketFactory.createPoolMarket.selector ^ IMarketFactory.createFeedMarket.selector
            ^ IMarketFactory.canonicalPool.selector ^ IMarketFactory.minCardinality.selector
            ^ IMarketFactory.v3Factory.selector;
        f = f ^ IMarketFactory.createQuoteMarket.selector ^ IMarketFactory.canonicalQuotePool.selector;
        // the memecoins plan: a market on a pool feed, listing the feed first
        f = f ^ IMarketFactory.createPoolFeedMarket.selector;
        assertEq(f, type(IMarketFactory).interfaceId);
        assertEq(
            IMarketFactory.createPoolFeedMarket.selector,
            bytes4(keccak256("createPoolFeedMarket(address,bytes32,bytes32,string,bytes32,bytes32)"))
        );
        bytes4 v4 = IV4MarketFactory.createV4Market.selector ^ IV4MarketFactory.canonicalV4.selector
            ^ IV4MarketFactory.roots.selector;
        assertEq(v4, type(IV4MarketFactory).interfaceId);
        bytes4 b = IBurnVault.deposit.selector ^ IBurnVault.buyAndBurn.selector ^ IBurnVault.previewSpend.selector
            ^ IBurnVault.setToken.selector ^ IBurnVault.setPriceSource.selector ^ IBurnVault.setBurner.selector
            ^ IBurnVault.setMaxSpend.selector ^ IBurnVault.timelock.selector ^ IBurnVault.token.selector
            ^ IBurnVault.priceSource.selector ^ IBurnVault.burner.selector ^ IBurnVault.maxSpend.selector
            ^ IBurnVault.maxSpendCeiling.selector ^ IBurnVault.floorDiscountBps.selector
            ^ IBurnVault.lastBurnAt.selector ^ IBurnVault.totals.selector;
        // C3: burn windows
        b = b ^ IBurnVault.nextBurnWindow.selector;
        // grid fees (owner, 2026-11-08): the burn pays its own grid readings
        b = b ^ IBurnVault.claim.selector ^ IBurnVault.gridFee.selector ^ IBurnVault.owed.selector
            ^ IBurnVault.totalOwed.selector ^ IBurnVault.gridPaid.selector;
        // unclaimed grid fees return to the burn after CREDIT_EXPIRY
        b = b ^ IBurnVault.expire.selector ^ IBurnVault.creditExpiresAt.selector;
        // the launch setup (owner, 2026-11-28: burns start at launch)
        b = b ^ IBurnVault.bootstrap.selector ^ IBurnVault.seal.selector ^ IBurnVault.isSealed.selector
            ^ IBurnVault.bootstrapper.selector;
        assertEq(b, type(IBurnVault).interfaceId);
        assertEq(IBurnVault.bootstrap.selector, bytes4(keccak256("bootstrap(address,address,address,uint256)")));
        bytes4 bp = IBurnPrice.token.selector ^ IBurnPrice.tokensFor.selector ^ IBurnPrice.gridReadings.selector;
        assertEq(bp, type(IBurnPrice).interfaceId);
        assertEq(IBurnPrice.gridReadings.selector, bytes4(keccak256("gridReadings()")));
        assertEq(IBurnVault.claim.selector, bytes4(keccak256("claim(address)")));
        assertEq(IBurnVault.expire.selector, bytes4(keccak256("expire(address)")));
    }

    /// Integrations and the SDK build these calls; refundTo is the fourth argument of both commits, and poke() is
    /// execute(16, address(0)), so a rejected caller forfeits the bounty instead of reverting (D-43).
    function test_commitAndAdvanceSelectors() public pure {
        assertEq(IMarketApi.commitMint.selector, bytes4(keccak256("commitMint(uint8,address,address,address)")));
        assertEq(IMarketApi.commitRedeem.selector, bytes4(keccak256("commitRedeem(uint8,uint256,address,address)")));
        assertEq(IMarketApi.donate.selector, bytes4(keccak256("donate(uint8)")));
        assertEq(IMarketApi.poke.selector, bytes4(keccak256("poke()")));
        assertEq(IMarketApi.execute.selector, bytes4(keccak256("execute(uint256,address)")));
        // SettleTerms carries no gate flag: executions never read the Registry
        assertEq(IMarketApi.settleTicket.selector, bytes4(keccak256("settleTicket(uint256,(uint8,address,bool))")));
        assertEq(IMarketApi.reclaim.selector, bytes4(keccak256("reclaim(uint256)")));
        assertEq(IMarketApi.collectFees.selector, bytes4(keccak256("collectFees()")));
        assertEq(ISideToken.burn.selector, bytes4(keccak256("burn(uint256)")));
    }

    /// Compile-time pins: each assignment type-checks only while the function keeps exactly this signature. The
    /// Market reads mintGate with a 64-byte copy bound, getRoundData with a 160-byte one, and the pool's slot0 and
    /// observations as plain staticcalls; keepers read status().
    function test_returnShapesPinned() public pure {
        function() external view returns (IMarket.Status) statusFn = IMarketApi(address(0)).status;
        assertEq(statusFn.selector, bytes4(keccak256("status()")));
        function() external pure returns (uint16) leverageFn = IMarketApi(address(0)).leverage;
        assertEq(leverageFn.selector, bytes4(keccak256("leverage()")));
        function(address) external view returns (bool, uint256) gateFn = IRegistry(address(0)).mintGate;
        assertEq(gateFn.selector, bytes4(keccak256("mintGate(address)")));
        function(uint80) external view returns (uint80, int256, uint256, uint256, uint80) roundFn =
        IChainlinkProxy(address(0)).getRoundData;
        assertEq(roundFn.selector, bytes4(0x9a6fc8f5));
        function(uint256) external view returns (uint32, int56, uint160, bool) obsFn =
        IUniswapV3PoolOracle(address(0)).observations;
        assertEq(obsFn.selector, bytes4(0x252c09d7));
        function() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) slot0Fn =
        IUniswapV3PoolOracle(address(0)).slot0;
        assertEq(slot0Fn.selector, bytes4(0x3850c7bd));
        // P1 follow-up: a stuck redeem's epoch, so a reclaim's tokens are known (the selector is unchanged)
        function(uint256) external view returns (address, IMarket.Side, uint256, uint256) stuckFn =
        IMarketApi(address(0)).stuckReturn;
        assertEq(stuckFn.selector, bytes4(keccak256("stuckReturn(uint256)")));
        function(address) external view returns (bool) createdFn = IMarketFactory(address(0)).isMarket;
        assertEq(createdFn.selector, bytes4(keccak256("isMarket(address)")));
    }

    /// The indexer folds these topics. Rebalanced carries the reading's maturity time, its data time and the
    /// Chainlink round (0 for Pool); Frozen carries why the market froze.
    function test_eventTopicsPinned() public pure {
        assertEq(
            IMarket.Rebalanced.selector,
            keccak256("Rebalanced(uint40,uint40,uint80,int256,int256,bool,uint256,uint256,uint256)")
        );
        assertEq(IMarket.ReadingSkipped.selector, keccak256("ReadingSkipped(uint80,uint8)"));
        assertEq(IMarket.Seeded.selector, keccak256("Seeded(uint256,int256,uint40,uint40)"));
        assertEq(
            IMarket.Committed.selector,
            keccak256(
                "Committed(uint256,address,address,(uint8,uint8,uint256,uint256,uint40,uint16,address,address,uint32,uint256))"
            )
        );
        assertEq(IMarket.Refunded.selector, keccak256("Refunded(uint256,address,uint256,uint8)"));
        assertEq(IMarket.Donated.selector, keccak256("Donated(address,uint8,uint256,uint256,uint256)"));
        assertEq(IMarket.Retired.selector, keccak256("Retired(uint40)"));
        assertEq(IMarket.Relatched.selector, keccak256("Relatched(uint40,uint16)"));
        assertEq(IMarket.Frozen.selector, keccak256("Frozen(uint8,uint256,uint256)"));
        assertEq(IMarket.FeesCollected.selector, keccak256("FeesCollected(uint256)"));
        assertEq(IMarket.ReferrerBound.selector, keccak256("ReferrerBound(address,address)"));
        assertEq(IMarket.Reclaimed.selector, keccak256("Reclaimed(uint256,address,uint8,uint256)"));
        // fix round 4 (epochs): the roll (side, epoch, token, ratio claim / rest), a conversion, and Executed's epoch
        assertEq(IMarket.EpochRolled.selector, keccak256("EpochRolled(uint8,uint32,address,uint256,uint256)"));
        assertEq(IMarket.Converted.selector, keccak256("Converted(address,uint8,uint32,uint32,uint256,uint256)"));
        assertEq(
            IMarket.Executed.selector,
            keccak256(
                "Executed(uint256,address,address,(uint8,uint8,bool,uint256,uint256,uint256,uint256,uint256,uint40,uint256,uint256,uint32))"
            )
        );
        assertEq(
            IMarketApi.commitRedeemEpoch.selector,
            bytes4(keccak256("commitRedeemEpoch(uint8,uint256,uint256,address,address)"))
        );
        assertEq(IMarketApi.convert.selector, bytes4(keccak256("convert(uint8,uint256,uint256)")));
        assertEq(IMarket.BadEpoch.selector, bytes4(keccak256("BadEpoch(uint256)")));
        // C3: the V4 proof fee and the forfeit
        assertEq(IMarket.ProofFeesPaid.selector, keccak256("ProofFeesPaid(uint40,address,uint256,uint256)"));
        assertEq(IMarket.Forfeited.selector, keccak256("Forfeited(uint256,uint256,uint256,uint256)"));
        assertEq(IMarket.BadProofFee.selector, bytes4(keccak256("BadProofFee(uint256,uint256)")));
        assertEq(IMarket.OracleCallFailed.selector, bytes4(keccak256("OracleCallFailed()")));
        assertEq(IRegistry.ProofFeeSet.selector, keccak256("ProofFeeSet(uint256)"));
        assertEq(IBurnVault.NotInWindow.selector, bytes4(keccak256("NotInWindow(uint256)")));
        assertEq(IBurnVault.NothingOwed.selector, bytes4(keccak256("NothingOwed(address)")));
        assertEq(IBurnVault.BadRecipient.selector, bytes4(keccak256("BadRecipient(address)")));
    }

    /// Listing keys are coins (Pool) or feed ids (Feed) and key only a nonce: no lock, so any number of markets list
    /// on one key. Feeds are allowlisted with their class; blocking a coin is one-way; a successor waits for its
    /// predecessor's versions to sunset.
    function test_registryShapesPinned() public pure {
        assertEq(IRegistry.setFeed.selector, bytes4(keccak256("setFeed(bytes32,(address,uint8,bool,bytes12))")));
        assertEq(IRegistry.FeedSet.selector, keccak256("FeedSet(bytes32,address,uint8,bool,bytes12)"));
        assertEq(IRegistry.blockCoin.selector, bytes4(keccak256("blockCoin(address)")));
        assertEq(IRegistry.CoinBlocked.selector, keccak256("CoinBlocked(address)"));
        assertEq(IRegistry.pinPool.selector, bytes4(keccak256("pinPool(address,address)")));
        assertEq(IRegistry.listingNonce.selector, bytes4(keccak256("listingNonce(bytes32)")));
        assertEq(IRegistry.PredecessorLive.selector, bytes4(keccak256("PredecessorLive(address)")));
        assertEq(IRegistry.BadFeed.selector, bytes4(keccak256("BadFeed(bytes32)")));
        assertEq(
            IRegistry.registerMarket.selector,
            bytes4(
                keccak256(
                    "registerMarket((address,uint8,bytes32,address,address,bytes32,address,address,address,address,address))"
                )
            )
        );
        assertEq(
            IRegistry.MarketRegistered.selector,
            keccak256(
                "MarketRegistered(address,uint16,bytes32,((address,uint8,bytes32,address,address,bytes32,address,address,address,address,address),uint16,uint40,bool,bool))"
            )
        );
    }

    function test_factoryShapesPinned() public pure {
        assertEq(
            IMarketFactory.createPoolMarket.selector,
            bytes4(keccak256("createPoolMarket(address,uint24,bytes32,bytes32)"))
        );
        assertEq(
            IMarketFactory.createFeedMarket.selector, bytes4(keccak256("createFeedMarket(bytes32,bytes32,bytes32)"))
        );
        assertEq(IMarketFactory.canonicalPool.selector, bytes4(keccak256("canonicalPool(address,uint24)")));
        assertEq(IFactoryBase.NotCanonical.selector, bytes4(keccak256("NotCanonical(address)")));
        assertEq(IFactoryBase.StockToken.selector, bytes4(keccak256("StockToken(address)")));
        assertEq(IFactoryBase.InsufficientGas.selector, bytes4(keccak256("InsufficientGas(uint256,uint256)")));
        // P1 follow-up: registerMarket's side-token probe fails closed when starved
        assertEq(IRegistry.InsufficientGas.selector, bytes4(keccak256("InsufficientGas(uint256,uint256)")));
        assertEq(IMarket.NoReading.selector, bytes4(keccak256("NoReading()")));
        assertEq(
            IBurnVault.BoughtAndBurned.selector,
            keccak256("BoughtAndBurned(address,address,uint256,uint256,uint256,uint256)")
        );
        assertEq(IBurnVault.GridFeeCredited.selector, keccak256("GridFeeCredited(uint256,address,uint256)"));
        // the same signature as the Market's Claimed, so one decoder reads both
        assertEq(IBurnVault.Claimed.selector, IMarket.Claimed.selector);
    }

    /// Third-party selectors, the first two verified by eth_call on chain 4663 (NVDA answers uid(); PONS answers
    /// liquidityPool() with its 1% WETH pool).
    function test_externalSelectorsMatchChain() public pure {
        assertEq(IStock.uid.selector, bytes4(0xf514ce36));
        assertEq(ILaunchedCoin.liquidityPool.selector, bytes4(0x665a11ca));
        assertEq(IStockFactory.tokenAddress.selector, bytes4(0x97bb3ce9));
        assertEq(IChainlinkProxy.latestRoundData.selector, bytes4(0xfeaf968c));
        assertEq(IChainlinkProxy.phaseId.selector, bytes4(0x58303b10));
        assertEq(IChainlinkProxy.phaseAggregators.selector, bytes4(0xc1597304));
        assertEq(IChainlinkProxy.decimals.selector, bytes4(0x313ce567));
        assertEq(IUniswapV3PoolOracle.increaseObservationCardinalityNext.selector, bytes4(0x32148f67));
        assertEq(IUniswapV3FactoryMin.getPool.selector, bytes4(0x1698ee82));
    }

    /// View struct sizes the indexer and SDK decode. State ends with retireAnchor (word 18), then the two epochs (fix
    /// round 4) and lastLossAt (C3: 21 words); Ticket carries the commit's anchor as word 5 and ends with its epoch and
    /// feePaid (C3: 10 words); Work is 7 words; MintPreview 12, EpochInfo 3 and Config 14 (C3: proofFee, quote).
    function test_viewStructShapes() public pure {
        IMarket.State memory s;
        s.retireAnchor = 7;
        s.downEpoch = 3;
        s.lastLossAt = 11;
        bytes memory enc = abi.encode(s);
        assertEq(enc.length, 21 * 32);
        uint256 lossAt;
        assembly {
            lossAt := mload(add(enc, 672))
        }
        assertEq(lossAt, 11);
        uint256 last;
        uint256 downEpoch;
        assembly {
            last := mload(add(enc, 576))
            downEpoch := mload(add(enc, 640))
        }
        assertEq(last, 7);
        assertEq(downEpoch, 3);
        IMarket.MintPreview memory mp;
        assertEq(abi.encode(mp).length, 12 * 32);
        IMarket.EpochInfo memory ei;
        assertEq(abi.encode(ei).length, 3 * 32);
        IMarket.Ticket memory t;
        t.anchor = 9;
        enc = abi.encode(t);
        assertEq(enc.length, 10 * 32);
        uint256 word5;
        assembly {
            word5 := mload(add(enc, 192))
        }
        assertEq(word5, 9);
        IMarket.Work memory w;
        assertEq(abi.encode(w).length, 7 * 32);
        IMarket.Config memory c;
        assertEq(abi.encode(c).length, 14 * 32);
    }

    /// Every interface is well formed and distinct.
    function test_interfaceIdsAreDistinct() public pure {
        bytes4[13] memory ids = [
            type(IMarketApi).interfaceId,
            type(IRegistry).interfaceId,
            type(IMarketFactory).interfaceId,
            type(ISideToken).interfaceId,
            type(IBurnVault).interfaceId,
            type(IBurnPrice).interfaceId,
            type(IBurner).interfaceId,
            type(IUniswapV3PoolOracle).interfaceId,
            type(IUniswapV3FactoryMin).interfaceId,
            type(IChainlinkProxy).interfaceId,
            type(IStock).interfaceId,
            type(IStockFactory).interfaceId,
            type(ILaunchedCoin).interfaceId
        ];
        for (uint256 i; i < ids.length; ++i) {
            assertTrue(ids[i] != bytes4(0));
            for (uint256 j = i + 1; j < ids.length; ++j) {
                assertTrue(ids[i] != ids[j]);
            }
        }
    }
}
