// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../src/interfaces/IMarket.sol";

/// @notice Elysium's launch configuration (core.md v2 §2 and §12, docs/params-elysium.md) for script/Deploy.s.sol.
/// @dev packages/config/src/elysium.ts is the only source of addresses: each address constant names its elysium.ts key
///      after `elysium:`, and packages/config/src/launch-sol.test.ts checks them. The launch feeds are not here: the
///      deploy reads them, at most MAX_LAUNCH_FEEDS, from a JSON file written off chain from the config lists
///      (Deploy.s.sol, ELYSIUM_LAUNCH_FEEDS).
library LaunchConfig {
    // ───────────────────────────── Elysium mainnet ─────────────────────────────

    address internal constant CREATEX = 0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed; // elysium: ELYSIUM_INFRA.createX
    /// @notice WHYPE, the Registry's and the Market's WETH.
    address internal constant WETH = 0xbA876237B0F021A6c6D852d6c26E107997cC5E81; // elysium: ELYSIUM_TOKENS.whype
    /// @notice No Uniswap V3 and no stock-token factory on Elysium: with both zero, MarketFactory refuses every pool
    ///         listing (NoPool), so version 1 lists Feed markets only (docs/decisions.md, "Markets"), and no coin is a
    ///         stock token for V4MarketFactory (version 2, Montra coins on their v4 pools).
    address internal constant V3_FACTORY = address(0);
    address internal constant STOCK_FACTORY = address(0);
    /// @notice Montra's Uniswap v4 PoolManager, which V4StateRoots proves against (the burn's price source, and every
    ///         Montra coin's V4 market through V4MarketFactory, version 2).
    address internal constant POOL_MANAGER = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1; // elysium: MONTRA.poolManager
    /// @notice Montra's launch hook: $SAGITTA's pool key names it, and V4Burner reads its buy fee there (the same as
    ///         src/core/lib/Montra.sol's HOOK, which V4MarketFactory reads).
    address internal constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC; // elysium: MONTRA.hook
    /// @notice A Montra launch's pool key besides its token and hook: native HYPE as currency0, the dynamic-fee flag
    ///         as its fee and tick spacing 200 (elysium.ts MONTRA_LAUNCH).
    uint24 internal constant MONTRA_FEE = 0x800000;
    int24 internal constant MONTRA_TICK_SPACING = 200;
    /// @notice The singleton the owner's Safe must proxy (Deploy.s.sol's SAFE check, fix round 2).
    address internal constant SAFE_SINGLETON = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762; // elysium: ELYSIUM_INFRA.safe.singletonL2v141

    /// @notice Elysium mainnet.
    uint256 internal constant MAINNET_CHAIN_ID = 99_901;

    // ───────────────────────────── parameters (core.md §12, docs/params-elysium.md) ─────────────────────────────

    uint256 internal constant MIN_DELAY = 72 hours;
    uint256 internal constant FLOOR_DISCOUNT_BPS = 1_500;
    uint256 internal constant MAX_SPEND_CEILING = 10 ether;
    uint256 internal constant DUST = 1e9;
    uint256 internal constant VIRTUAL_SHARES = 1e9;
    uint256 internal constant VIRTUAL_ASSETS = 1e9;
    uint256 internal constant MIN_LIVE_SUPPLY = 1e12;
    uint256 internal constant MIN_MINT_FLOOR = 1e16;
    uint256 internal constant MIN_MINT = 5e16;
    uint96 internal constant MIN_REDEEM = 1e14;
    uint96 internal constant EXEC_BOUNTY_CAP = 1e15;
    uint32 internal constant PUSH_STIPEND = 50_000;
    /// @notice The proof fee the launch setup sets, the Registry's own default: 2.4e14 wei of HYPE, the proof-fee rule at
    ///         Elysium's 0.5 gwei floor (docs/params-elysium.md, "Memecoins"; the Registry's bounds are [2.4e14, 1e16]).
    ///         Each commit on a Montra coin's V4 market pays it to the prover of its maturing reading; a Lost reading's
    ///         ticket forfeits it with 2% of its principal (FORFEIT_BPS).
    uint256 internal constant PROOF_FEE = 2.4e14;
    /// @notice The BurnVault's GRID_FEE (owner, 2026-11-08: "the burn vault pays for its own grid readings"): what each
    ///         grid reading a burn uses pays its poster, once. A grid reading is a solitary post of the house pool, so
    ///         the proof-fee rule sizes it at Elysium's base fee: 1.05 x 0.5 gwei x 445,452 gas = 2.34e14, rounded up to
    ///         a whole 1e13 (docs/params-elysium.md); immutable, in [2e13, 1e15].
    uint256 internal constant GRID_FEE = 2.4e14;
    /// @notice maxSpend the launch setup gives the BurnVault: 0.05 HYPE (docs/params-elysium.md), at most 0.12% of the
    ///         about 42.3 HYPE of seed depth a Montra launch opens with, so a whole spend fits the burner's 15 bp move cap
    ///         on a pool that young; the timelock raises it as the pool's depth grows. A spend is also never more than 5%
    ///         of the vault's free balance.
    uint256 internal constant MAX_SPEND = 0.05 ether;

    // ───────────────────────────── launch feeds ─────────────────────────────

    /// @notice One launch feed: a RelayedFeed the SignerSet deploys for `source` (a Solana stock token's mint, or one of
    ///         the Solana line's Chainlink feed accounts) with these decimals and this description, listed with `cls`
    ///         and the side-token stem `symbol`. Its address is SignerSet.predictFeed(source, decimals, description).
    ///         Stock tokens of different issuers on one ticker share a stem (TSLAx, TSLAon and Backpack's TSLA are all
    ///         TSLA), so a symbol may repeat in the launch list; a source may not (docs/decisions.md, "Deploy").
    struct FeedSpec {
        bytes12 symbol;
        bytes32 source;
        IMarket.FeedClass cls;
        uint8 decimals;
        string description;
    }

    /// @notice The most launch feeds the deploy takes (docs/decisions.md, "Launch list cap"). Pass 2 lists every launch
    ///         feed in one Registry.bootstrap transaction, and Elysium caps a transaction at 32,000,000 gas
    ///         (ArbGasInfo.getGasAccountingParams' maxTxGasLimit, `MAX_TX_GAS`). A launch feed's setFeed costs about
    ///         73,000 gas of that transaction, so 200 take about 15M, under the cap with forge's 130% gas estimate
    ///         (unit/RegistryBootstrap.t.sol measures the bootstrap at this cap). The preflight refuses a longer list
    ///         before anything deploys; stock tokens past it list later through the timelock, as any new token does.
    ///         packages/config/src/elysium.ts ELYSIUM_LAUNCH copies both (launch-sol.test.ts).
    uint256 internal constant MAX_LAUNCH_FEEDS = 200;
    /// @notice Elysium's gas cap on one transaction (ArbGasInfo.getGasAccountingParams() on 99901, 2026-11-29).
    uint256 internal constant MAX_TX_GAS = 32_000_000;

    // ───────────────────────────── HYPE/USD, for display ─────────────────────────────

    /// @notice HYPE/USD (owner, 2026-11-28: "Use a free public source and create our own oracle on-chain to be
    ///         consumed"): a RelayedFeed the SignerSet deploys in the deploy's first pass, whose rounds the relay posts
    ///         from Hyperliquid's public mid price at 8 decimals. It is for display (the box's /api/price, the app,
    ///         share cards and the CLIs): it is never registered in the Registry, so no market lists or settles on it
    ///         (docs/decisions.md, "HYPE/USD").
    bytes32 internal constant HYPE_USD_SOURCE = keccak256("hyperliquid:HYPE/USD");
    uint8 internal constant HYPE_USD_DECIMALS = 8;
    string internal constant HYPE_USD_DESCRIPTION = "HYPE / USD";

    /// @notice HYPE/USD as a feed spec. Its symbol and class are never used: the feed is not registered.
    function hypeUsd() internal pure returns (FeedSpec memory) {
        return FeedSpec({
            symbol: "HYPE",
            source: HYPE_USD_SOURCE,
            cls: IMarket.FeedClass.Crypto,
            decimals: HYPE_USD_DECIMALS,
            description: HYPE_USD_DESCRIPTION
        });
    }
}
