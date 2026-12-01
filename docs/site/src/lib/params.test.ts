// The numbers the pages print, held to their sources. Every value is in src/lib/params.ts (and the chain facts in
// src/lib/chain.ts, the Chainlink feeds in src/lib/feeds.ts); this file checks them against:
// - @sagitta/sdk, for the constants that do not depend on the chain (always);
// - the Solidity source, whenever the Elysium contracts are in the checkout (src/lib/sources.ts);
// - docs/params-elysium.md, the launch parameters awaiting the owner's sign-off, whenever it is in the checkout;
// - the measured gas snapshots (contracts/snapshots/*.json), whenever they are in the checkout;
// - services/box, for the keeper's and the price signer's numbers, whenever it is in the checkout;
// - packages/config's Elysium modules and the Solana line's Chainlink list, whenever they are in the checkout.
// ELYSIUM_SOURCE_ROOT points every one of these at another checkout.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ALLOW_BPS as SDK_ALLOW_BPS,
  ANCHOR_SLACK_BPS as SDK_ANCHOR_SLACK_BPS,
  BOUNTY_BPS as SDK_BOUNTY_BPS,
  BURN_BPS as SDK_BURN_BPS,
  BURN_COOLDOWN_SECS,
  BURN_OPEN_S,
  BURN_PERIOD_S,
  BURN_WITH_REFERRER_BPS as SDK_BURN_WITH_REFERRER_BPS,
  DEPTH_SPEND_BPS as SDK_DEPTH_SPEND_BPS,
  FEE_BPS as SDK_FEE_BPS,
  FUNDING_BPS as SDK_FUNDING_BPS,
  MAX_LEVERAGE,
  MAX_READINGS as SDK_MAX_READINGS,
  MAX_SPEND_BPS as SDK_MAX_SPEND_BPS,
  MAX_TICKETS as SDK_MAX_TICKETS,
  MAX_WAIT as SDK_MAX_WAIT,
  MOVE_BPS as SDK_MOVE_BPS,
  POKE_TICKETS as SDK_POKE_TICKETS,
  PROOF_WINDOW,
  REFERRER_BPS as SDK_REFERRER_BPS,
} from "@sagitta/sdk";
import * as SDK from "@sagitta/sdk";
import { ELYSIUM as CONFIG_ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM } from "./chain";
import { CHAINLINK_FEEDS, CHAINLINK_SNAPSHOT } from "./feeds";
import * as K from "./params";
import { haveElysiumConfig, haveParamsDoc, haveRelay, SOURCE_ROOT, solidityConstant, solidityLiteral, sourceFile } from "./sources";

describe("the formatters", () => {
  test("print amounts, powers and times as the pages write them", () => {
    expect(K.hype(5n * 10n ** 16n)).toBe("0.05 HYPE");
    expect(K.hype(10n * 10n ** 18n)).toBe("10 HYPE");
    expect(K.hype(1_234n * 10n ** 18n)).toBe("1,234 HYPE");
    expect(K.hypeSci(10n ** 9n)).toBe("10⁻⁹ HYPE");
    expect(K.hypeSci(2n * 10n ** 9n)).toBe("2 × 10⁻⁹ HYPE");
    expect(K.tokenSci(10n ** 12n)).toBe("10⁻⁶ of a token");
    expect(K.sci(24n * 10n ** 13n)).toBe("2.4 × 10¹⁴");
    expect(K.sci(10n ** 9n)).toBe("10⁹");
    expect(K.aboutHype(157_500_000_000_000n)).toBe("about 0.00016 HYPE");
    // rounded half up on the exact amount, where a float would round 0.0001635 down
    expect(K.aboutHype(163_500_000_000_000n, 3)).toBe("about 0.000164 HYPE");
    expect(K.aboutHype(163_499_999_999_999n, 3)).toBe("about 0.000163 HYPE");
    expect(K.aboutHype(42_270_000_000_000_000_000n)).toBe("about 42 HYPE");
    expect(K.pctOf(400n)).toBe("4%");
    expect(K.pctOf(15n)).toBe("0.15%");
    expect(K.duration(60)).toBe("60 seconds");
    expect(K.duration(600)).toBe("10 minutes");
    expect(K.duration(82_800)).toBe("23 hours");
    expect(K.duration(604_800)).toBe("7 days");
    expect(K.slotTime(1_500)).toBe("about 5 minutes");
  });
});

describe("the chain-independent constants are the SDK's", () => {
  test("fees, leverage, clocks and work budgets", () => {
    expect(K.FEE_BPS).toBe(SDK_FEE_BPS);
    expect(K.BURN_BPS).toBe(SDK_BURN_BPS);
    expect(K.BURN_WITH_REFERRER_BPS).toBe(SDK_BURN_WITH_REFERRER_BPS);
    expect(K.BOUNTY_BPS).toBe(SDK_BOUNTY_BPS);
    expect(K.REFERRER_BPS).toBe(SDK_REFERRER_BPS);
    expect(K.FUNDING_BPS).toBe(SDK_FUNDING_BPS);
    expect(BigInt(K.LEVERAGE)).toBe(MAX_LEVERAGE);
    expect(BigInt(K.MAX_WAIT)).toBe(SDK_MAX_WAIT);
    expect(BigInt(K.POKE_TICKETS)).toBe(SDK_POKE_TICKETS);
    expect(BigInt(K.MAX_TICKETS)).toBe(SDK_MAX_TICKETS);
    expect(BigInt(K.MAX_READINGS)).toBe(SDK_MAX_READINGS);
  });

  test("the burn's timing, caps and floor", () => {
    expect(BigInt(K.BURN_PERIOD)).toBe(BURN_PERIOD_S);
    expect(BigInt(K.BURN_OPEN)).toBe(BURN_OPEN_S);
    expect(BigInt(K.BURN_COOLDOWN)).toBe(BURN_COOLDOWN_SECS);
    expect(K.MAX_SPEND_BPS).toBe(SDK_MAX_SPEND_BPS);
    expect(K.ANCHOR_SLACK_BPS).toBe(SDK_ANCHOR_SLACK_BPS);
    expect(K.MOVE_BPS).toBe(SDK_MOVE_BPS);
    expect(K.ALLOW_BPS).toBe(SDK_ALLOW_BPS);
    expect(K.DEPTH_SPEND_BPS).toBe(SDK_DEPTH_SPEND_BPS);
    expect(K.GRID_POST_WINDOW).toBe(PROOF_WINDOW);
  });

  test("the memecoin values: the pool reading, its lag, the stems, the proof fee, the forfeit and the loss runs", () => {
    expect(BigInt(K.POOL_LAG)).toBe(SDK.POOL_LAG);
    expect(K.POOL_GRID).toBe(SDK.POOL_GRID_S);
    expect(K.POOL_MARKS).toBe(SDK.POOL_MARKS);
    expect([...K.HOUSE_STEMS]).toEqual([...SDK.HOUSE_STEMS]);
    expect(K.PROOF_WINDOW).toBe(PROOF_WINDOW);
    expect(K.DEFAULT_PROOF_FEE).toBe(SDK.PROOF_FEE_DEFAULT);
    expect(K.PROOF_FEE_LO).toBe(SDK.PROOF_FEE_MIN);
    expect(K.PROOF_FEE_HI).toBe(SDK.PROOF_FEE_MAX);
    expect(K.FORFEIT_BPS).toBe(SDK.FORFEIT_BPS);
    expect(K.LOSS_GAP).toBe(SDK.GAP);
    expect(K.IDLE_AGE).toBe(SDK.IDLE_AGE);
    expect(K.SEED_AGE).toBe(SDK.SEED_AGE);
    // the pages' "first multiple of 5 s at or after c + 16" and "first mark at least 6 s after" are the SDK's rule
    for (const c of [0, 1, 4, 5, 9, 1_764_547_201, 1_764_547_204]) {
      const T = SDK.poolTargetOf(c);
      expect(T).toBe(Math.ceil((c + Number(K.P.poolTargetPad)) / K.POOL_GRID) * K.POOL_GRID);
      expect(SDK.poolMarks(T)[0] - c).toBeGreaterThanOrEqual(Number.parseInt(K.P.poolFirstMark, 10));
    }
    expect(K.P.poolHold).toBe("10 seconds");
    expect(K.P.proofFee).toBe("0.00024 HYPE");
    expect(K.P.proofFeeHi).toBe("0.01 HYPE");
    expect(K.P.proofFeeOfMinMint).toBe("0.48%");
    expect(K.P.forfeit).toBe("2%");
    expect(K.P.houseStems).toBe("SAGITTA, HYPE, WHYPE, ETH and WETH");
  });

  test("the floor discount covers Montra's highest buy fee and the burner's allowance", () => {
    expect(K.FLOOR_DISCOUNT_BPS > K.MONTRA_MAX_FEE_BPS + K.ALLOW_BPS).toBe(true);
  });

  test("the Market's constructor bounds hold with the Elysium amounts", () => {
    // MarketCore's constructor checks, as docs/params-elysium.md works them through
    const fee = (K.MIN_MINT_FLOOR * K.FEE_BPS + K.BPS - 1n) / K.BPS;
    expect((K.MIN_MINT_FLOOR - fee) * K.VIRTUAL_SHARES >= 2n * K.MIN_LIVE_SUPPLY * (K.DUST + K.VIRTUAL_ASSETS)).toBe(true);
    expect(100n * (K.DUST + K.VIRTUAL_ASSETS) <= fee).toBe(true);
    expect(K.MIN_MINT_FLOOR <= K.MIN_MINT_LO).toBe(true);
    expect(K.MIN_MINT_LO <= K.DEFAULT_MIN_MINT && K.DEFAULT_MIN_MINT <= K.MIN_MINT_HI).toBe(true);
    expect(K.MIN_REDEEM_LO <= K.DEFAULT_MIN_REDEEM && K.DEFAULT_MIN_REDEEM <= K.MIN_REDEEM_HI).toBe(true);
    expect(K.DEFAULT_EXEC_BOUNTY_CAP <= K.EXEC_BOUNTY_CAP_MAX).toBe(true);
    expect(K.LAUNCH_MAX_SPEND <= K.MAX_SPEND_CEILING).toBe(true);
  });

  test("the launch maxSpend keeps the depth rule on a new Montra pool", () => {
    // at most DEPTH_SPEND_BPS of the HYPE a pool opens with, so the first burns fit the move cap
    expect(K.LAUNCH_MAX_SPEND * K.BPS <= K.DEPTH_SPEND_BPS * K.MONTRA_OPENING_DEPTH).toBe(true);
  });

  test("the keeper's cost is the lone ticket's gas at the floor, and the minimum mint's bounty share covers it", () => {
    expect(K.LONE_TICKET_COST).toBe(K.LONE_TICKET_GAS * K.MIN_BASE_FEE_WEI);
    expect(K.bountyShareOf(K.DEFAULT_MIN_MINT) > K.LONE_TICKET_COST).toBe(true);
    expect(K.MIN_BASE_FEE_WEI).toBe(CONFIG_ELYSIUM.minBaseFeeWei);
  });
});

describe.skipIf(!haveRelay)("the values are the Elysium contracts'", () => {
  const src = (path: string) => sourceFile(path) ?? "";
  const registry = src("contracts/src/core/Registry.sol");
  const launch = src("contracts/script/LaunchConfig.sol");
  const market = src("contracts/src/core/MarketCore.sol");
  const feedMath = src("contracts/src/core/lib/FeedMath.sol");
  const vault = src("contracts/src/core/BurnVault.sol");
  const burnMath = src("contracts/src/core/lib/BurnMath.sol");
  const timelock = src("contracts/src/gov/SagittaTimelock.sol");
  const feed = src("contracts/src/relay/RelayedFeed.sol");
  const signers = src("contracts/src/relay/SignerSet.sol");

  test("the Registry's bounds and defaults", () => {
    expect(solidityConstant(registry, "MIN_MINT_LO")).toBe(K.MIN_MINT_LO);
    expect(solidityConstant(registry, "MIN_MINT_HI")).toBe(K.MIN_MINT_HI);
    expect(solidityConstant(registry, "MIN_REDEEM_LO")).toBe(K.MIN_REDEEM_LO);
    expect(solidityConstant(registry, "MIN_REDEEM_HI")).toBe(K.MIN_REDEEM_HI);
    expect(solidityConstant(registry, "EXEC_BOUNTY_CAP_MAX")).toBe(K.EXEC_BOUNTY_CAP_MAX);
    expect(solidityConstant(registry, "DEFAULT_MIN_MINT")).toBe(K.DEFAULT_MIN_MINT);
    expect(solidityConstant(registry, "DEFAULT_MIN_REDEEM")).toBe(K.DEFAULT_MIN_REDEEM);
    expect(solidityConstant(registry, "DEFAULT_EXEC_BOUNTY_CAP")).toBe(K.DEFAULT_EXEC_BOUNTY_CAP);
    expect(solidityConstant(registry, "PUSH_STIPEND_MIN")).toBe(BigInt(K.PUSH_STIPEND_MIN));
    expect(solidityConstant(registry, "PUSH_STIPEND_MAX")).toBe(BigInt(K.PUSH_STIPEND_MAX));
    expect(solidityConstant(registry, "DEFAULT_PUSH_STIPEND")).toBe(BigInt(K.PUSH_STIPEND));
  });

  test("the launch values: the Market's constructor, the burn vault's immutables and setup, the timelock and the chain", () => {
    expect(solidityConstant(launch, "MAINNET_CHAIN_ID")).toBe(BigInt(ELYSIUM.id));
    // the vault's bootstrap sets maxSpend at the deploy, once LaunchConfig carries it
    if (/constant MAX_SPEND = /.test(launch)) expect(solidityConstant(launch, "MAX_SPEND")).toBe(K.LAUNCH_MAX_SPEND);
    expect(solidityConstant(launch, "MIN_DELAY")).toBe(BigInt(K.MIN_DELAY));
    expect(solidityConstant(launch, "FLOOR_DISCOUNT_BPS")).toBe(K.FLOOR_DISCOUNT_BPS);
    expect(solidityConstant(launch, "MAX_SPEND_CEILING")).toBe(K.MAX_SPEND_CEILING);
    expect(solidityConstant(launch, "GRID_FEE")).toBe(K.GRID_FEE);
    expect(solidityConstant(launch, "DUST")).toBe(K.DUST);
    expect(solidityConstant(launch, "VIRTUAL_SHARES")).toBe(K.VIRTUAL_SHARES);
    expect(solidityConstant(launch, "VIRTUAL_ASSETS")).toBe(K.VIRTUAL_ASSETS);
    expect(solidityConstant(launch, "MIN_LIVE_SUPPLY")).toBe(K.MIN_LIVE_SUPPLY);
    expect(solidityConstant(launch, "MIN_MINT_FLOOR")).toBe(K.MIN_MINT_FLOOR);
    expect(solidityConstant(launch, "MIN_MINT")).toBe(K.DEFAULT_MIN_MINT);
    expect(solidityConstant(launch, "MIN_REDEEM")).toBe(K.DEFAULT_MIN_REDEEM);
    expect(solidityConstant(launch, "EXEC_BOUNTY_CAP")).toBe(K.DEFAULT_EXEC_BOUNTY_CAP);
    expect(solidityConstant(timelock, "DELAY_FLOOR")).toBe(BigInt(K.MIN_DELAY));
    expect(solidityConstant(timelock, "GRACE")).toBe(BigInt(K.GRACE));
    expect(solidityConstant(timelock, "MAINNET_CHAIN_ID")).toBe(BigInt(ELYSIUM.id));
  });

  test("the market's clocks, the step rule and the burn's", () => {
    expect(solidityConstant(market, "MAX_WAIT")).toBe(BigInt(K.MAX_WAIT));
    expect(solidityConstant(feedMath, "FEED_LAG")).toBe(BigInt(K.FEED_LAG));
    expect(solidityConstant(feedMath, "MAX_STEP_TICK_WAD")).toBe(BigInt(K.STEP_TICKS) * 10n ** 18n);
    expect(solidityConstant(vault, "BURN_PERIOD")).toBe(BigInt(K.BURN_PERIOD));
    expect(solidityConstant(vault, "BURN_OPEN")).toBe(BigInt(K.BURN_OPEN));
    expect(solidityConstant(vault, "COOLDOWN")).toBe(BigInt(K.BURN_COOLDOWN));
    expect(solidityConstant(vault, "GRID_READINGS")).toBe(BigInt(K.GRID_READINGS));
    expect(solidityConstant(vault, "CREDIT_EXPIRY")).toBe(BigInt(K.FEE_EXPIRY));
    expect(solidityConstant(burnMath, "MAX_SPEND_BPS")).toBe(K.MAX_SPEND_BPS);
    const grid = solidityConstant(vault, "MIN_GRID_FEE") <= K.GRID_FEE && K.GRID_FEE <= solidityConstant(vault, "MAX_GRID_FEE");
    expect(grid, "the grid fee is inside the vault's bounds").toBe(true);
  });

  test("the relay", () => {
    expect(solidityConstant(feed, "POST_WINDOW")).toBe(BigInt(K.POST_WINDOW));
    expect(solidityConstant(signers, "MAX_SIGNERS")).toBe(BigInt(K.MAX_SIGNERS));
  });
});

describe.skipIf(!haveParamsDoc)("the HYPE values are docs/params-elysium.md's", () => {
  const doc = sourceFile("docs/params-elysium.md") ?? "";
  /** The table row whose first cell starts with `label`, as its cells. */
  const row = (label: string): string[] => {
    const line = doc.split("\n").find((l) => l.startsWith(`| ${label}`));
    if (!line) throw new Error(`docs/params-elysium.md has no row "${label}"`);
    return line.slice(1, -1).split(" | ").map((c) => c.trim());
  };
  /** The bold value of a row's Elysium column: `**5e16** (0.05 HYPE)` → 5e16, `**10 HYPE**` → 10e18. */
  const value = (label: string): bigint => {
    const bold = /\*\*([^*]+)\*\*/.exec(row(label)[2]!)?.[1] ?? "";
    const hypeAmount = /^([\d.]+) HYPE$/.exec(bold);
    return hypeAmount ? solidityLiteral(`${hypeAmount[1]!} ether`) : solidityLiteral(bold);
  };
  /** A row's bold bounds: `**[1e16, 1e18]**` → [1e16, 1e18]. */
  const bounds = (label: string): bigint[] => {
    const bold = /\*\*\[([^\]]+)\]\*\*/.exec(row(label)[2]!)?.[1] ?? "";
    return bold.split(",").map((x) => solidityLiteral(x.trim()));
  };

  test("the Registry's defaults and bounds", () => {
    expect(value("minMint (default)")).toBe(K.DEFAULT_MIN_MINT);
    expect(bounds("minMint bounds")).toEqual([K.MIN_MINT_LO, K.MIN_MINT_HI]);
    expect(value("`MIN_MINT_FLOOR`")).toBe(K.MIN_MINT_FLOOR);
    expect(value("minRedeem (default)")).toBe(K.DEFAULT_MIN_REDEEM);
    expect(bounds("minRedeem bounds")).toEqual([K.MIN_REDEEM_LO, K.MIN_REDEEM_HI]);
    expect(value("execBountyCap (default)")).toBe(K.DEFAULT_EXEC_BOUNTY_CAP);
    expect(value("`EXEC_BOUNTY_CAP_MAX`")).toBe(K.EXEC_BOUNTY_CAP_MAX);
  });

  test("the burn vault's values", () => {
    expect(value("`GRID_FEE`")).toBe(K.GRID_FEE);
    expect(value("`MAX_SPEND_CEILING`")).toBe(K.MAX_SPEND_CEILING);
    expect(value("maxSpend (set in the launch setup)")).toBe(K.LAUNCH_MAX_SPEND);
    expect(row("`FLOOR_DISCOUNT_BPS`")[1]).toBe("1,500");
  });

  test("the relay's and the stock list's", () => {
    expect(row("Relayed post window")[2]).toBe(`**${K.POST_WINDOW} s**`);
    expect(row("Signer clock gate")[2]).toBe(`**${K.CLOCK_GATE_S} s**`);
    expect(row("Signers")[2]).toBe(`**threshold ${K.INITIAL_THRESHOLD}, ${K.inWords(K.SIGNER_KEYS)} keys**`);
    expect(row("Stock listing floor")[2]).toContain(`${K.grouped(K.LISTING_FLOOR_SLOTS)} slots behind, ≥ $${K.grouped(K.LISTING_FLOOR_USD)} liquidity`);
  });

  test("the keeper's cost", () => {
    // the doc's figure "by the figures above", to the thousand
    const lone = Number(/^[≈ ]*([\d,]+)/.exec(row("**A lone ticket on a quiet market**")[1]!)![1]!.replace(/,/g, ""));
    expect(BigInt(Math.round(lone / 1000) * 1000)).toBe(K.LONE_TICKET_GAS);
    // the page prints a listing to two significant figures of the doc's measured gas
    expect(twoFigures(Number(row("A listing (`createFeedMarket`)")[1]!.replace(/,/g, "")))).toBe(K.LISTING_GAS);
    expect(doc).toContain(`the base fee sat at its ${ELYSIUM.minBaseFeeGwei} gwei floor`);
  });

  test("the minimum mint's spare, as the doc states it", () => {
    expect(row("minMint (default)")[3]).toContain(`with ${K.P.minMintSpare} to spare`);
  });
});

/** A whole number to two significant figures: 756,929 → 760,000. */
function twoFigures(n: number): number {
  const scale = 10 ** (String(Math.round(n)).length - 2);
  return Math.round(n / scale) * scale;
}

describe.skipIf(sourceFile("contracts/snapshots/Relay.json") === null)("the keeper's cost is the measured snapshots'", () => {
  /** A measured gas figure from contracts/snapshots/<file>.json. */
  const snap = (file: string, key: string): bigint => {
    const value = (JSON.parse(sourceFile(`contracts/snapshots/${file}.json`) ?? "{}") as Record<string, string>)[key];
    if (value === undefined) throw new Error(`contracts/snapshots/${file}.json has no ${key}`);
    return BigInt(value);
  };

  test("a lone ticket: the post as a transaction, and the execute's cold execution gas as one", () => {
    // post_oneSignature runs isolated, so its figure is the transaction's; feed_execute_oneRoundOneMint is the
    // execution a meter saw, to which a transaction adds its intrinsic and calldata gas
    const total = snap("Relay", "post_oneSignature") + snap("Market", "feed_execute_oneRoundOneMint") + K.EXECUTE_TX_EXTRA_GAS;
    expect(((total + 500n) / 1000n) * 1000n).toBe(K.LONE_TICKET_GAS);
  });

  test("a listing, and the grid fee against a solitary grid post at the floor", () => {
    expect(twoFigures(Number(snap("Core", "createFeedMarket")))).toBe(K.LISTING_GAS);
    // the vault's rule: 1.05 × the base fee × a solitary grid post, rounded up to a whole 1e13
    const rule = (snap("V4", "postWithRoot_solitary_tx") * K.MIN_BASE_FEE_WEI * 105n) / 100n;
    expect(K.GRID_FEE).toBe(((rule + 10n ** 13n - 1n) / 10n ** 13n) * 10n ** 13n);
  });
});

// ───────────── the keeper and the price signer (services/box) ─────────────

/** A whole number as TypeScript writes it: `1_500n`, `25_000`, `3`. */
const tsNumber = (s: string) => Number(s.replace(/_/g, "").replace(/n$/, ""));

/**
 * The keeper's and the signer's numbers the pages print, read from their source text (the listing chores, the signer's
 * clock gate and its split rules). Anything else is an error, never a guess.
 */
function boxNumbers(listings: string, clock: string, actions: string) {
  const floor = /export const FLOOR = \{ maxAgeSlots: ([\d_]+n?), minLiquidityUsd: ([\d_]+n?) \}/.exec(listings);
  const fails = /export const WATCH_FAILS = ([\d_]+);/.exec(listings);
  const watch = /name: "stock-watch",[^}]*?everyMs: (\d+) \* 60_000,/.exec(listings);
  const gate = /export const CLOCK_GATE_MS = ([\d_]+);/.exec(clock);
  // SPLITS leaves out every ratio strictly between 2:3 and 3:2, as `!(2 * n < 3 * m && 2 * m < 3 * n)`: the narrowest it marks is 3:2
  const split = /!\((\d+) \* n < (\d+) \* m && \1 \* m < \2 \* n\)/.exec(/export const SPLITS[\s\S]*?\}\)\(\);/.exec(actions)?.[0] ?? "");
  const missing = [!floor && "FLOOR", !fails && "WATCH_FAILS", !watch && "stock-watch", !gate && "CLOCK_GATE_MS", !split && "SPLITS"].filter(Boolean);
  if (missing.length) throw new Error(`services/box: not read (${missing.join(", ")})`);
  return {
    floorSlots: tsNumber(floor![1]!),
    floorUsd: tsNumber(floor![2]!),
    strikes: tsNumber(fails![1]!),
    watchMinutes: tsNumber(watch![1]!),
    clockGateS: tsNumber(gate![1]!) / 1000,
    splitMin: [tsNumber(split![2]!), tsNumber(split![1]!)] as const,
  };
}

describe("reading the keeper's and the signer's numbers", () => {
  const listings = [
    "export const FLOOR = { maxAgeSlots: 1_500n, minLiquidityUsd: 10_000 } as const;",
    "export const WATCH_FAILS = 3;",
    '    name: "stock-watch",\n    everyMs: 10 * 60_000,\n    timeoutMs: 120_000,',
  ].join("\n");
  const clock = "export const CLOCK_GATE_MS = 3_000;";
  const actions = "export const SPLITS: readonly Split[] = (() => {\n  for (...) if (n !== m && gcd(n, m) === 1 && !(2 * n < 3 * m && 2 * m < 3 * n)) add(n, m);\n  return [...out.values()];\n})();";

  test("the floor, the quick stop, the clock gate and the narrowest split", () => {
    expect(boxNumbers(listings, clock, actions)).toEqual({ floorSlots: 1_500, floorUsd: 10_000, strikes: 3, watchMinutes: 10, clockGateS: 3, splitMin: [3, 2] });
  });

  test("what it can't read is an error, never a guess", () => {
    expect(() => boxNumbers("", clock, actions)).toThrow("not read (FLOOR, WATCH_FAILS, stock-watch)");
    expect(() => boxNumbers(listings, "", "export const SPLITS = [];")).toThrow("not read (CLOCK_GATE_MS, SPLITS)");
  });
});

describe.skipIf(!/export const FLOOR = /.test(sourceFile("services/box/src/listings/chores.ts") ?? ""))("the keeper's and the signer's numbers, against services/box", () => {
  // Read only when the box's listings and signer are in the checkout; a changed value then fails here, by design.
  const n = () =>
    boxNumbers(sourceFile("services/box/src/listings/chores.ts") ?? "", sourceFile("services/box/src/signer/clock.ts") ?? "", sourceFile("services/box/src/signer/actions.ts") ?? "");

  test("the listing floor and the quick stop: FLOOR, WATCH_FAILS and the stock-watch chore in listings/chores.ts", () => {
    expect(n().floorSlots, "FLOOR.maxAgeSlots").toBe(K.LISTING_FLOOR_SLOTS);
    expect(n().floorUsd, "FLOOR.minLiquidityUsd").toBe(K.LISTING_FLOOR_USD);
    expect(n().watchMinutes, "stock-watch everyMs").toBe(K.STOCK_WATCH_MINUTES);
    expect(n().strikes, "WATCH_FAILS").toBe(K.STOCK_WATCH_STRIKES);
  });

  test("the signer's clock gate and the narrowest split it marks", () => {
    expect(n().clockGateS, "CLOCK_GATE_MS").toBe(K.CLOCK_GATE_S);
    expect(n().splitMin).toEqual([K.SPLIT_MIN_N, K.SPLIT_MIN_M]);
    expect(K.P.splitMin).toBe(`${K.SPLIT_MIN_N}:${K.SPLIT_MIN_M}`);
  });

  test("the closure gap is the SDK's MAX_SILENCE, which the signer measures an Ondo token's gap against", () => {
    expect(sourceFile("services/box/src/signer/service.ts") ?? "").toContain("MAX_SILENCE");
    expect(sourceFile("packages/sdk/src/math.ts") ?? "").toContain(`export const MAX_SILENCE = ${K.grouped(K.CLOSURE_GAP_S).replace(/,/g, "_")}n;`);
  });
});

describe.skipIf(!/export const HYPE_FETCH_MAX_MS = /.test(sourceFile("services/box/src/signer/hyperliquid.ts") ?? ""))("the HYPE / USD watchdog's window, against services/box", () => {
  // the span a round's mid can come from: the clock gate before its observation, the fetch limit and the gate after
  test("the signer's fetch limit (HYPE_FETCH_MAX_MS in signer/hyperliquid.ts) and the window the pages print", () => {
    const m = /export const HYPE_FETCH_MAX_MS = ([\d_]+);/.exec(sourceFile("services/box/src/signer/hyperliquid.ts") ?? "");
    expect(tsNumber(m![1]!) / 1000, "HYPE_FETCH_MAX_MS").toBe(K.HYPE_USD_FETCH_MAX_S);
    expect(K.P.hypeUsdWindowAfter).toBe(K.duration(K.HYPE_USD_FETCH_MAX_S + K.CLOCK_GATE_S));
  });
});

describe("the chain facts are packages/config's", () => {
  // src/lib/chain.ts reads @sagitta/config/elysium; these are the values it derives or adds
  test("the floor in gwei, the parent chain and the code-size limit", () => {
    expect(ELYSIUM.minBaseFeeGwei * 1e9).toBe(Number(CONFIG_ELYSIUM.minBaseFeeWei));
    expect(ELYSIUM.coin).toBe("HYPE");
    expect([ELYSIUM.parentChain, ELYSIUM.parentChainId]).toEqual(["HyperEVM", 999]);
    expect(ELYSIUM.maxRuntimeBytes).toBe(24_576);
  });

  test.skipIf(!haveElysiumConfig)("the same values in the checkout ELYSIUM_SOURCE_ROOT names", async () => {
    const main = (await import(join(SOURCE_ROOT, "packages/config/src/elysium.ts"))) as { ELYSIUM: typeof CONFIG_ELYSIUM };
    for (const key of ["id", "name", "publicRpc", "explorer", "blockTime", "parentChainId", "minBaseFeeWei", "maxRuntimeBytes"] as const) {
      expect(main.ELYSIUM[key], key).toEqual(CONFIG_ELYSIUM[key]);
    }
  });
});

describe.skipIf(sourceFile("packages/config/src/sol-chainlink.ts") === null)("the Chainlink feeds are the Solana list's", () => {
  test("every feed, with its decimals and Chainlink's settings, as of the same reading", async () => {
    const mod = (await import(join(SOURCE_ROOT, "packages/config/src/sol-chainlink.ts"))) as {
      SOL_CHAINLINK_FEEDS: readonly { key: string; name: string; decimals: number; class: string; heartbeat: number; deviationPct: number }[];
      SOL_CHAINLINK_SNAPSHOT: { slot: number; at: string };
    };
    const pick = (f: { key: string; name: string; decimals: number; class: string; heartbeat: number; deviationPct: number }) =>
      [f.key, f.name, f.decimals, f.class, f.heartbeat, f.deviationPct] as const;
    expect(CHAINLINK_FEEDS.map(pick)).toEqual(mod.SOL_CHAINLINK_FEEDS.map(pick));
    // the Chainlink markets page prints the date the decimals were read
    expect(mod.SOL_CHAINLINK_SNAPSHOT).toEqual(CHAINLINK_SNAPSHOT);
  });
});
