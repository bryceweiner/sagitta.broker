// The numbers the docs print, each named once here and rendered as the pages show it. A page writes `{P.minMint}`,
// never "0.05 HYPE", so a number changes in one place.
//
// Where each comes from:
// - The contracts' constants that do not depend on the chain (the fees, the leverage, the clocks, the step rule, the
//   burn's timing and caps): the same values the SDK mirrors bit for bit. src/lib/params.test.ts holds each to
//   @sagitta/sdk, and to the Solidity source whenever the Elysium contracts are in the checkout.
// - The amounts in HYPE and the relay's rules (the Registry's bounds and defaults, the Market's and the burn vault's
//   constructor values, the post window, the signer set): the Elysium launch parameters in docs/params-elysium.md on
//   the elysium-main line. That table is a proposal awaiting the owner's sign-off, and these values follow it;
//   src/lib/params.test.ts holds them to it, and to the contracts, whenever those files are in the checkout.
// - The price signer and the keeper (services/box on the Solana line, ported to this one): the listing floor, the
//   quick stop, the closure gap and the narrowest split the signers mark.
// - The keeper's cost: docs/params-elysium.md's figures from the measured gas snapshots (contracts/snapshots/*.json),
//   at Elysium's minimum base fee (src/lib/chain.ts). src/lib/params.test.ts holds them to both whenever they are in
//   the checkout.
// - HYPE in US dollars, the site's display price: the HYPE / USD relayed feed's rules (docs/decisions.md, "HYPE/USD").
import { ELYSIUM } from "./chain";

// ───────────── the market (Market, FeeMath, FeedMath, KeepMath) ─────────────

export const BPS = 10_000n;
/** FeeMath.FEE_BPS: 4% in and 4% out. */
export const FEE_BPS = 400n;
/** FeeMath: the split of each fee. */
export const BURN_BPS = 3_000n;
export const BURN_WITH_REFERRER_BPS = 2_000n;
export const BOUNTY_BPS = 1_000n;
export const REFERRER_BPS = 1_000n;
/** FeeMath.FUNDING_BPS: of the pots' share, what goes to the other pot when it is the smaller one. */
export const FUNDING_BPS = 9_000n;
/** The leverage of every market. */
export const LEVERAGE = 100;
/** FeedMath.FEED_LAG (seconds): a ticket fills only at a round observed more than this after its commit. */
export const FEED_LAG = 60;
/** FeedMath.MAX_STEP_TICK_WAD, in ticks: a round flagged STEP whose move is this large or larger applies unpaid. */
export const STEP_TICKS = 2_000;
/** Market.MAX_WAIT (seconds): the silence freeze. */
export const MAX_WAIT = 7 * 86_400;
/** Market: readings per call, tickets per poke and per execute. */
export const MAX_READINGS = 32;
export const POKE_TICKETS = 16;
export const MAX_TICKETS = 64;

// ───────────── amounts, in wei of HYPE (docs/params-elysium.md, proposed) ─────────────

export const WEI_PER_HYPE = 10n ** 18n;
/** Registry: minMint's default and the timelock's bounds; the Market refuses anything below MIN_MINT_FLOOR. */
export const DEFAULT_MIN_MINT = 5n * 10n ** 16n;
export const MIN_MINT_LO = 10n ** 16n;
export const MIN_MINT_HI = 10n ** 18n;
export const MIN_MINT_FLOOR = 10n ** 16n;
/** Registry: minRedeem's default and bounds. */
export const DEFAULT_MIN_REDEEM = 10n ** 14n;
export const MIN_REDEEM_LO = 10n ** 13n;
export const MIN_REDEEM_HI = 10n ** 15n;
/** Registry: the executor bounty cap's default and its bound. */
export const DEFAULT_EXEC_BOUNTY_CAP = 10n ** 15n;
export const EXEC_BOUNTY_CAP_MAX = 3n * 10n ** 16n;
/** Registry: the payout gas stipend's default and bounds (gas, not value). */
export const PUSH_STIPEND = 50_000;
export const PUSH_STIPEND_MIN = 10_000;
export const PUSH_STIPEND_MAX = 200_000;
/** The Market's DUST, virtual assets and virtual shares (wei and base units). */
export const DUST = 10n ** 9n;
export const VIRTUAL_ASSETS = 10n ** 9n;
export const VIRTUAL_SHARES = 10n ** 9n;
/** The Market's MIN_LIVE_SUPPLY (base units of an 18-decimal side token). */
export const MIN_LIVE_SUPPLY = 10n ** 12n;
/** A listing's seed: one DUST in each pot. */
export const SEED = 2n * DUST;

// ───────────── the relay (RelayedFeed, SignerSet, FeedReading) ─────────────

/** RelayedFeed.POST_WINDOW (seconds): a round lands at most this long after its observation. */
export const POST_WINDOW = 60;
/** SignerSet.MAX_SIGNERS. */
export const MAX_SIGNERS = 16;
/** The threshold at launch: one signature is enough for a round. */
export const INITIAL_THRESHOLD = 1;
/** The signer keys at launch. */
export const SIGNER_KEYS = 2;
/** FeedReading's flag bits, as a round's fifth reply word carries them. */
export const CLOSURE_FLAG = 1;
export const STEP_FLAG = 2;
/** The signer refuses while the Solana tip, Elysium's tip and its own clock disagree by more than this (seconds). */
export const CLOCK_GATE_S = 3;
/** The signers mark an Ondo token's reading CLOSURE when it comes more than this long after the previous one (s). */
export const CLOSURE_GAP_S = 23 * 3_600;
/**
 * The narrowest split the price signers mark STEP when an issuer applies it by adjusting balances, n:m either way (a
 * reverse split of m:n too). A narrower ratio reads to the signer as ordinary issuance.
 */
export const SPLIT_MIN_N = 3;
export const SPLIT_MIN_M = 2;

// ───────────── memecoins (docs/params-elysium.md, "Memecoins"; docs/decisions.md, "Elysium memecoins") ─────────────

/** FeedMath.POOL_LAG (seconds): a memecoin pool feed's round fills only tickets committed more than this before it. */
export const POOL_LAG = 15;
/** The marks' grid (seconds): a pool round's time and each of its marks are multiples of it (the SDK's POOL_GRID_S). */
export const POOL_GRID = 5;
/** Marks per pool round: T − 10, T − 5 and T (the SDK's POOL_MARKS). */
export const POOL_MARKS = 3;
/** The pool watchdog checks pool rounds on this cycle (seconds). */
export const POOL_WATCHDOG = 5;
/** A Robinhood Chain mark is signed once its block pair is at least this far below the chain's head (seconds). */
export const RH_DEPTH = 2;
/** A relayed coin's pool must be at least this old at its feed's first round (seconds). */
export const POOL_MIN_AGE = 60;
/** Fill times, end to end, with the 15 s lag (seconds; docs/params-elysium.md, "Fill time, end to end"). */
export const PUMP_FILL = 22;
export const PONS_FILL = 24;
/** A relayed coin's stem: its symbol's ASCII letters and digits, cut to this many (the Registry's stem rule). */
export const STEM_MAX = 12;
/** The house stems no relayed coin takes (packages/sdk names.ts HOUSE_STEMS). */
export const HOUSE_STEMS = ["SAGITTA", "HYPE", "WHYPE", "ETH", "WETH"] as const;
/** V4PoolOracle's proof window (seconds): a second's price is proven at most this long after it (PROOF_WINDOW). */
export const PROOF_WINDOW = 120;
/** Registry: the proof fee's default and bounds, in wei of HYPE (Montra's markets). */
export const DEFAULT_PROOF_FEE = 24n * 10n ** 13n;
export const PROOF_FEE_LO = 24n * 10n ** 13n;
export const PROOF_FEE_HI = 10n ** 16n;
/** Market.FORFEIT_BPS: a lost ticket gives this share of its principal to the burn, besides its proof fee. */
export const FORFEIT_BPS = 200n;
/** Market.GAP (seconds): a loss more than this after the previous one starts a new loss run. */
export const LOSS_GAP = 21_600;
/** V4Reading.IDLE_AGE (seconds): with no ticket waiting, a call applies a proven price at most this old. */
export const IDLE_AGE = 2;
/** V4Reading.SEED_AGE (seconds): a listing's first proven price may be this old. */
export const SEED_AGE = 120;

// ───────────── the stock list (the keeper's listing chores) ─────────────

/** Solana's slot time at the network's target, in ms: the listing floor is counted in Solana slots. */
export const SOLANA_SLOT_MS = 200;
/** The listing floor: Jupiter's price for a slot at most this many slots behind Solana's tip ... */
export const LISTING_FLOOR_SLOTS = 1_500;
/** ... and at least this much liquidity, in US dollars, at each check in the token's trading hours. */
export const LISTING_FLOOR_USD = 10_000;
/** The quick stop: listed stock tokens are sampled this often (minutes) ... */
export const STOCK_WATCH_MINUTES = 10;
/** ... and this many failed samples in a row pause new mints on the token's markets. */
export const STOCK_WATCH_STRIKES = 3;

// ───────────── HYPE in US dollars (a display price; docs/decisions.md, "HYPE/USD") ─────────────

/** The HYPE / USD relayed feed's decimals: its answer is Hyperliquid's mid for HYPE times 10^8, rounded down. */
export const HYPE_USD_DECIMALS = 8;
/** The relay posts a round once Hyperliquid's mid has moved at least this far from the last posted answer (bps) ... */
export const HYPE_USD_DEVIATION_BPS = 50n;
/** ... or once this long has passed since the last posted round's observation (seconds). */
export const HYPE_USD_HEARTBEAT = 3_600;
/** The signer refuses to sign while CoinGecko's price for HYPE, when it answers, differs by more than this (bps). */
export const HYPE_USD_CROSS_CHECK_BPS = 200n;
/**
 * The watchdog's band: every Hyperliquid one-minute candle the round's mid can come from (from the clock gate before its
 * observation to the fetch limit and the clock gate after it: one candle, or two across a minute's end), each widened
 * by this much (bps) ...
 */
export const HYPE_USD_CANDLE_SLACK_BPS = 100n;
/** ... and a round outside it is checked once more this long after (seconds), before the sentinel fires. */
export const HYPE_USD_RECHECK = 60;
/** GET /api/price answers null once the feed's newest round is older than this (seconds). */
export const HYPE_USD_STALE = 2 * 3_600;
/** The signer keeps no Hyperliquid mid whose answer took longer than this (seconds; the box's HYPE_FETCH_MAX_MS). */
export const HYPE_USD_FETCH_MAX_S = 3;

// ───────────── governance (SagittaTimelock) ─────────────

export const MIN_DELAY = 72 * 3_600;
export const GRACE = 14 * 86_400;

// ───────────── the burn (BurnVault, BurnMath, V4Burner, V4BurnPrice) ─────────────

/** BurnVault: a burn runs only in the first BURN_OPEN seconds of each BURN_PERIOD, at least COOLDOWN apart. */
export const BURN_PERIOD = 600;
export const BURN_OPEN = 10;
export const BURN_COOLDOWN = 60;
/** BurnVault.MAX_SPEND_BPS: the largest share of the free balance one burn spends. */
export const MAX_SPEND_BPS = 500n;
/** BurnVault's MAX_SPEND_CEILING (docs/params-elysium.md): the hard cap on maxSpend. */
export const MAX_SPEND_CEILING = 10n * WEI_PER_HYPE;
/**
 * maxSpend as the vault's bootstrap sets it at the deploy (docs/params-elysium.md; LaunchConfig.MAX_SPEND): about 0.12% of
 * the HYPE a Montra pool opens with in its seed's range; the timelock raises it as the pool fills.
 */
export const LAUNCH_MAX_SPEND = 5n * 10n ** 16n;
/**
 * The HYPE depth of a new Montra pool at its opening price: its seed's, 42.27 HYPE for every launch sampled on
 * 2026-11-28 (docs/params-elysium.md, maxSpend).
 */
export const MONTRA_OPENING_DEPTH = 4_227n * 10n ** 16n;
/** The runbook keeps maxSpend at or below this share of the pool's HYPE depth (the keeper alerts past it). */
export const DEPTH_SPEND_BPS = 15n;
/** BurnVault's GRID_FEE (docs/params-elysium.md): what each grid reading a burn uses pays its poster, once. */
export const GRID_FEE = 24n * 10n ** 13n;
/** BurnVault's FLOOR_DISCOUNT_BPS: the floor sits this far below the price source's quote. */
export const FLOOR_DISCOUNT_BPS = 1_500n;
/** V4BurnPrice: the anchor is the median of the three earlier grid readings, less this. */
export const ANCHOR_SLACK_BPS = 1_000n;
/** V4Burner: the burn's square-root price may move at most this far. */
export const MOVE_BPS = 15n;
/** V4Burner: its minimum output allows the pool's buy fee plus this much for price impact. */
export const ALLOW_BPS = 300n;
/** A burn's floor reads this many grid readings. */
export const GRID_READINGS = 4;
/** V4PoolOracle's proof window (seconds): a grid reading is posted at most this long after its second. */
export const GRID_POST_WINDOW = 120;
/** BurnVault: a fee left unclaimed this long after the account's latest credit can be returned to the burn. */
export const FEE_EXPIRY = 90 * 86_400;
/** Montra's highest buy fee, in basis points (its tiers run from 1% to 10%). */
export const MONTRA_MAX_FEE_BPS = 1_000n;

// ───────────── the keeper's cost (docs/params-elysium.md; contracts/snapshots/*.json, measured) ─────────────

/**
 * What a transaction adds to an execute's execution gas: the 21,000 intrinsic gas and the calldata of
 * `execute(64, beneficiary)` (68 bytes, EIP-2028: 572 gas).
 */
export const EXECUTE_TX_EXTRA_GAS = 21_000n + 572n;
/**
 * A lone ticket on a quiet market: its round's post as a transaction (snapshots/Relay.json `post_oneSignature`,
 * 74,341) plus its execute (snapshots/Market.json `feed_execute_oneRoundOneMint`, 232,807, cold, with the split's payee
 * read) as a transaction, 328,720 gas, rounded to the thousand (docs/params-elysium.md's figure).
 */
export const LONE_TICKET_GAS = 329_000n;
/** A listing: createFeedMarket (snapshots/Core.json, 757,092 gas), to two significant figures. */
export const LISTING_GAS = 760_000;
/**
 * A round of a backlog walked by an execute: the reading code's own cost, measured on the reference fork (a month of
 * one feed, 641 rounds, 12.4 M gas: about 19,300 a round; docs/design/core.md, keeper chores). A relayed round reads
 * as one slot, so Elysium's flag rule leaves it about the same.
 */
export const BACKLOG_ROUND_GAS = 19_000;
/** The execute whose mint rolls a side to a new epoch: about this much more, once per roll (docs/design/core.md §5). */
export const EPOCH_ROLL_GAS = 260_000;
/** Elysium's minimum base fee, in wei. */
export const MIN_BASE_FEE_WEI = BigInt(Math.round(ELYSIUM.minBaseFeeGwei * 1e9));

// ───────────── formatting ─────────────

/** Thousands separators on a whole number: 1234567 → "1,234,567". */
export function grouped(n: bigint | number): string {
  return BigInt(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Wei as HYPE in plain decimals, no trailing zeros: 50000000000000000n → "0.05 HYPE". */
export function hype(wei: bigint): string {
  const whole = wei / WEI_PER_HYPE;
  const frac = (wei % WEI_PER_HYPE).toString().padStart(18, "0").replace(/0+$/, "");
  return `${grouped(whole)}${frac ? `.${frac}` : ""} HYPE`;
}

const SUPER: Readonly<Record<string, string>> = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "-": "⁻" };
const sup = (s: string) => s.replace(/./g, (d) => SUPER[d]!);

/** A whole number in scientific print: 10n ** 9n → "10⁹", 2n * 10n ** 9n → "2 × 10⁹", 24n * 10n ** 13n → "2.4 × 10¹⁴". */
export function sci(x: bigint): string {
  const s = x.toString();
  const digits = s.replace(/0+$/, "");
  const exp = s.length - 1;
  const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return mant === "1" ? `10${sup(String(exp))}` : `${mant} × 10${sup(String(exp))}`;
}

/** Wei as a fraction of a HYPE in powers of ten: 10n ** 9n → "10⁻⁹ HYPE", 2n * 10n ** 9n → "2 × 10⁻⁹ HYPE". */
export function hypeSci(wei: bigint): string {
  const s = wei.toString();
  const digits = s.replace(/0+$/, "");
  const exp = s.length - 1 - 18;
  const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${mant === "1" ? "" : `${mant} × `}10${sup(String(exp))} HYPE`;
}

/** Base units of an 18-decimal token as a fraction of a token: 10n ** 12n → "10⁻⁶ of a token". */
export function tokenSci(units: bigint): string {
  return `10${sup(String(units.toString().length - 1 - 18))} of a token`;
}

/** Basis points as a percentage: 400n → "4%", 15n → "0.15%", 12n → "0.12%". */
export function pctOf(bps: bigint): string {
  const scaled = Number(bps) / 100;
  return `${Number.isInteger(scaled) ? scaled : scaled.toFixed(2).replace(/0+$/, "")}%`;
}

/**
 * Wei as HYPE to `digits` significant figures, rounded half up on the exact amount, prefixed "about":
 * 157500000000000n → "about 0.00016 HYPE", 163500000000000n with 3 digits → "about 0.000164 HYPE".
 */
export function aboutHype(wei: bigint, digits = 2): string {
  const s = wei.toString();
  const drop = s.length - digits;
  const kept = drop > 0 ? (wei + 5n * 10n ** BigInt(drop - 1)) / 10n ** BigInt(drop) : wei;
  const rounded = drop > 0 ? kept * 10n ** BigInt(drop) : wei;
  const whole = rounded / WEI_PER_HYPE;
  const frac = (rounded % WEI_PER_HYPE).toString().padStart(18, "0").replace(/0+$/, "");
  return `about ${grouped(whole)}${frac ? `.${frac}` : ""} HYPE`;
}

/** A fraction as a percentage with `digits` decimals: 0.2214 → "22.1%". */
export function pct(x: number, digits = 1): string {
  return `${(x * 100).toFixed(digits)}%`;
}

/** Seconds in the largest whole unit: 604800 → "7 days", 259200 → "72 hours", 60 → "60 seconds", 600 → "10 minutes". */
export function duration(s: number): string {
  const unit = (n: number, word: string) => `${grouped(n)} ${word}${n === 1 ? "" : "s"}`;
  if (s % 86_400 === 0 && s >= 7 * 86_400) return unit(s / 86_400, "day");
  if (s % 3_600 === 0 && s >= 3_600) return unit(s / 3_600, "hour");
  if (s % 60 === 0 && s >= 600) return unit(s / 60, "minute");
  return unit(s, "second");
}

/** A count of Solana slots as time at the target slot time: 1500 → "about 5 minutes". */
export function slotTime(n: number): string {
  const s = (n * SOLANA_SLOT_MS) / 1000;
  if (s >= 120 && s % 60 === 0) return `about ${grouped(s / 60)} minutes`;
  return `about ${grouped(Math.round(s))} seconds`;
}

const WORDS = ["none", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** A small count in words: 3 → "three". */
export const inWords = (n: number) => WORDS[n] ?? grouped(n);

// ───────────── derived ─────────────

const potsBps = BPS - BURN_BPS - BOUNTY_BPS;
/** The burn's move cap in price terms: a square-root move of MOVE_BPS is about twice that on the price. */
const movePct = (1 / (1 - Number(MOVE_BPS) / 10_000) ** 2 - 1) * 100;
/** What that move pays at 100×: the losing pot keeps (P₀/P₁)^100. */
const movePay = (1 - (1 - Number(MOVE_BPS) / 10_000) ** (2 * LEVERAGE)) * 100;
/** The bounty share of a ticket of `wei`: the fee times the bounties' share. */
export const bountyShareOf = (wei: bigint) => (wei * FEE_BPS * BOUNTY_BPS) / BPS / BPS;
/** A lone ticket's round and execute at the minimum base fee, in wei. */
export const LONE_TICKET_COST = LONE_TICKET_GAS * MIN_BASE_FEE_WEI;
/** How much of the cost the bounty share of a minimum mint leaves over, as a fraction of the cost. */
const minMintSpare = Number((bountyShareOf(DEFAULT_MIN_MINT) * 10_000n) / LONE_TICKET_COST) / 10_000 - 1;

/** The fee's worked example (trading/fees.mdx): a 1 HYPE mint into the bigger side, with and without a referrer. */
const EXAMPLE = WEI_PER_HYPE;
const exampleFee = (EXAMPLE * FEE_BPS) / BPS;
const examplePots = (exampleFee * potsBps) / BPS;
const exampleCross = (examplePots * FUNDING_BPS) / BPS;
const exampleBounty = (exampleFee * BOUNTY_BPS) / BPS;
const exampleExecutor = exampleBounty < DEFAULT_EXEC_BOUNTY_CAP ? exampleBounty : DEFAULT_EXEC_BOUNTY_CAP;

/** Every value a page renders, as it reads on the page. */
export const P = {
  // the chain
  chain: ELYSIUM.name,
  chainId: String(ELYSIUM.id),
  coin: ELYSIUM.coin,
  minBaseFee: `${ELYSIUM.minBaseFeeGwei} gwei`,
  // the market
  leverage: `${LEVERAGE}×`,
  fee: pctOf(FEE_BPS),
  roundTrip: pct((1 - Number(FEE_BPS) / 10_000) ** 2, 2),
  potsShare: pctOf(potsBps),
  burnShare: pctOf(BURN_BPS),
  burnShareReferred: pctOf(BURN_WITH_REFERRER_BPS),
  bountyShare: pctOf(BOUNTY_BPS),
  referrerShare: pctOf(REFERRER_BPS),
  fundingShare: pctOf(FUNDING_BPS),
  fundingKeep: pctOf(BPS - FUNDING_BPS),
  fundingOfFee: pctOf((potsBps * FUNDING_BPS) / BPS),
  dust: hypeSci(DUST),
  seed: hypeSci(SEED),
  seedWei: `${sci(SEED)} wei`,
  virtualAssets: hypeSci(VIRTUAL_ASSETS),
  virtualShares: tokenSci(VIRTUAL_SHARES),
  minLive: tokenSci(MIN_LIVE_SUPPLY),
  // amounts and tunables
  minMint: hype(DEFAULT_MIN_MINT),
  minMintLo: hype(MIN_MINT_LO),
  minMintHi: hype(MIN_MINT_HI),
  minMintFloor: hype(MIN_MINT_FLOOR),
  minRedeem: hype(DEFAULT_MIN_REDEEM),
  minRedeemLo: hype(MIN_REDEEM_LO),
  minRedeemHi: hype(MIN_REDEEM_HI),
  bountyCap: hype(DEFAULT_EXEC_BOUNTY_CAP),
  bountyCapMax: hype(EXEC_BOUNTY_CAP_MAX),
  pushStipend: `${grouped(PUSH_STIPEND)} gas`,
  pushStipendMin: grouped(PUSH_STIPEND_MIN),
  pushStipendMax: grouped(PUSH_STIPEND_MAX),
  // clocks and windows
  maxWait: duration(MAX_WAIT),
  feedLag: duration(FEED_LAG),
  postWindow: duration(POST_WINDOW),
  closureGap: duration(CLOSURE_GAP_S),
  clockGate: duration(CLOCK_GATE_S),
  maxReadings: String(MAX_READINGS),
  pokeTickets: String(POKE_TICKETS),
  maxTickets: String(MAX_TICKETS),
  // the step rule
  stepTicks: grouped(STEP_TICKS),
  stepFactor: (1.0001 ** STEP_TICKS).toFixed(4),
  stepUp: pct(1.0001 ** STEP_TICKS - 1, 1),
  stepDown: pct(1 - 1.0001 ** -STEP_TICKS, 1),
  splitMin: `${SPLIT_MIN_N}:${SPLIT_MIN_M}`,
  // the signers
  maxSigners: String(MAX_SIGNERS),
  threshold: String(INITIAL_THRESHOLD),
  signerKeys: inWords(SIGNER_KEYS),
  closureFlag: String(CLOSURE_FLAG),
  stepFlag: String(STEP_FLAG),
  // memecoins: the pool readings
  poolLag: duration(POOL_LAG),
  poolGrid: duration(POOL_GRID),
  poolMarks: inWords(POOL_MARKS),
  poolWindow: duration(POOL_GRID * POOL_MARKS),
  /** How long a push must stand to move a whole pool reading: from the first mark to the last. */
  poolHold: duration((POOL_MARKS - 1) * POOL_GRID),
  /** A ticket at c rides the round at the first grid time at or after c + this (ceil5(c + 16)). */
  poolTargetPad: String(POOL_LAG + 1),
  /** Its first mark lies at least this long after the commit. */
  poolFirstMark: duration(POOL_LAG + 1 - (POOL_MARKS - 1) * POOL_GRID),
  poolWatchdog: duration(POOL_WATCHDOG),
  poolWatchdogAdj: `${POOL_WATCHDOG}-second`,
  rhDepth: duration(RH_DEPTH),
  poolMinAge: duration(POOL_MIN_AGE),
  pumpFill: `about ${PUMP_FILL} seconds`,
  ponsFill: `about ${PONS_FILL} seconds`,
  montraFill: "about 2 to 3 seconds",
  stemMax: String(STEM_MAX),
  houseStems: `${HOUSE_STEMS.slice(0, -1).join(", ")} and ${HOUSE_STEMS[HOUSE_STEMS.length - 1]}`,
  // memecoins: Montra's price proofs
  proofWindow: duration(PROOF_WINDOW),
  proofFee: hype(DEFAULT_PROOF_FEE),
  proofFeeWei: `${sci(DEFAULT_PROOF_FEE)} wei`,
  proofFeeLo: hype(PROOF_FEE_LO),
  proofFeeHi: hype(PROOF_FEE_HI),
  proofFeeOfMinMint: pctOf((DEFAULT_PROOF_FEE * BPS) / DEFAULT_MIN_MINT),
  forfeit: pctOf(FORFEIT_BPS),
  lossGap: duration(LOSS_GAP),
  /** The fewest losses a loss-run freeze needs: losses at most LOSS_GAP apart across MAX_WAIT. */
  runLosses: String(1 + Math.ceil(MAX_WAIT / LOSS_GAP)),
  idleAge: duration(IDLE_AGE),
  seedAge: duration(SEED_AGE),
  minLiveUnits: sci(MIN_LIVE_SUPPLY),
  virtualSharesUnits: sci(VIRTUAL_SHARES),
  // the stock list
  listingFloorSlots: `${grouped(LISTING_FLOOR_SLOTS)} slots`,
  listingFloorTime: slotTime(LISTING_FLOOR_SLOTS),
  listingFloorUsd: `$${grouped(LISTING_FLOOR_USD)}`,
  stockWatch: `${STOCK_WATCH_MINUTES} minutes`,
  stockStrikes: inWords(STOCK_WATCH_STRIKES),
  // HYPE in US dollars
  hypeUsdDecimals: String(HYPE_USD_DECIMALS),
  hypeUsdDeviation: pctOf(HYPE_USD_DEVIATION_BPS),
  hypeUsdHeartbeat: duration(HYPE_USD_HEARTBEAT),
  hypeUsdCrossCheck: pctOf(HYPE_USD_CROSS_CHECK_BPS),
  hypeUsdCandleSlack: pctOf(HYPE_USD_CANDLE_SLACK_BPS),
  hypeUsdRecheck: duration(HYPE_USD_RECHECK),
  hypeUsdStale: duration(HYPE_USD_STALE),
  hypeUsdFetchMax: duration(HYPE_USD_FETCH_MAX_S),
  /** The end of the span a HYPE / USD round's mid can come from, after its observation: the fetch limit and the clock gate. */
  hypeUsdWindowAfter: duration(HYPE_USD_FETCH_MAX_S + CLOCK_GATE_S),
  // the timelock
  minDelay: duration(MIN_DELAY),
  minDelayAdj: `${MIN_DELAY / 3_600}-hour`,
  grace: duration(GRACE),
  // the burn
  burnPeriod: duration(BURN_PERIOD),
  burnPeriodS: `${grouped(BURN_PERIOD)} seconds`,
  burnOpen: duration(BURN_OPEN),
  burnCooldown: duration(BURN_COOLDOWN),
  burnSpend: pctOf(MAX_SPEND_BPS),
  burnCeiling: hype(MAX_SPEND_CEILING),
  launchMaxSpend: hype(LAUNCH_MAX_SPEND),
  montraOpeningDepth: aboutHype(MONTRA_OPENING_DEPTH),
  launchMaxSpendShare: pctOf((2n * LAUNCH_MAX_SPEND * BPS + MONTRA_OPENING_DEPTH) / (2n * MONTRA_OPENING_DEPTH)),
  burnDepth: pctOf(DEPTH_SPEND_BPS),
  gridFee: hype(GRID_FEE),
  gridFeeWei: `${sci(GRID_FEE)} wei`,
  floorDiscount: pctOf(FLOOR_DISCOUNT_BPS),
  anchorSlack: pctOf(ANCHOR_SLACK_BPS),
  allow: pctOf(ALLOW_BPS),
  moveBps: `${MOVE_BPS} basis points`,
  movePct: `${movePct.toFixed(2)}%`,
  movePay: `${Math.round(movePay)}%`,
  gridReadings: inWords(GRID_READINGS),
  gridPostWindow: duration(GRID_POST_WINDOW),
  gridBlocked: duration(GRID_READINGS * BURN_PERIOD),
  firstBurnAfter: `about ${duration(GRID_READINGS * BURN_PERIOD)}`,
  feeExpiry: duration(FEE_EXPIRY),
  montraMaxFee: pctOf(MONTRA_MAX_FEE_BPS),
  floorRoom: pctOf(MONTRA_MAX_FEE_BPS + ALLOW_BPS),
  // the keeper's cost
  listingGas: `about ${grouped(LISTING_GAS)} gas`,
  loneTicketGas: grouped(LONE_TICKET_GAS),
  // three figures, so the spare below reads the same from the printed cost
  loneTicketCost: aboutHype(LONE_TICKET_COST, 3),
  minMintBounty: hype(bountyShareOf(DEFAULT_MIN_MINT)),
  minMintSpare: pct(minMintSpare, 0),
  backlogRoundGas: `about ${grouped(BACKLOG_ROUND_GAS)} gas`,
  epochRollGas: `about ${grouped(EPOCH_ROLL_GAS)} gas`,
  // the fee's worked example: a 1 HYPE mint
  exMint: hype(EXAMPLE),
  exFee: hype(exampleFee),
  exNet: hype(EXAMPLE - exampleFee),
  exCross: hype(exampleCross),
  exKeep: hype(examplePots - exampleCross),
  exBurn: hype((exampleFee * BURN_BPS) / BPS),
  exBurnReferred: hype((exampleFee * BURN_WITH_REFERRER_BPS) / BPS),
  exExecutor: hype(exampleExecutor),
  exBountyRest: hype(exampleBounty - exampleExecutor),
  exReferrer: hype((exampleFee * REFERRER_BPS) / BPS),
} as const;

export type ParamKey = keyof typeof P;
