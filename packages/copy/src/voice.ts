// Sagitta's own words (owner, 2026-11-07), with archer accents used sparingly: traders are
// sagittarii, headings are set in Roman capitals, race places are Roman numerals. Renamed labels: the chores panel is
// "Upkeep", its poke button "Settle up" and its tip "Top up the pots".
// Everything is plain strings and pure functions, for the web app and the Expo app.
// Elysium: pots, fees and payouts are HYPE. Every market is priced by relayed rounds, a stock token's own market (its
// Jupiter price) or a copied Chainlink round, signed by Sagitta's price signers, and a market's readings badge says how
// its prices are made (READING). The pool, proof and quote copy stays for those market kinds, which no market here uses.
import { clock, hype, usd } from "./format";

export type Side = "UP" | "DOWN";

/** The name as words. Hosts and social handles are not copy: they live in config. */
export const BRAND = {
  name: "Sagitta",
  wordmark: "SAGITTA",
  suffix: ".broker",
  pitch: "Call the move. 100× either way.",
} as const;

/** Roman's archers. One is a sagittarius; several are sagittarii. */
export const traders = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "sagittarius" : "sagittarii"}`;

/** Headings in Roman capitals (Cinzel is all capitals already; native and card renderers need the letters). */
export const caps = (s: string) => s.toLocaleUpperCase("en-US");

/** 1 -> I, 4 -> IV, 2026 -> MMXXVI. Race places and the podium. */
export function roman(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 3999) return String(n);
  const table: [number, string][] = [
    [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"],
    [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
  ];
  let out = "";
  let rest = n;
  for (const [v, s] of table) {
    while (rest >= v) {
      out += s;
      rest -= v;
    }
  }
  return out;
}

/** Section names: the rail, the top tabs and page headings (show them through caps() where the type isn't Cinzel). */
export const NAV = {
  markets: "Markets",
  trade: "Trade",
  newMarket: "New market",
  portfolio: "Portfolio",
  movers: "Movers",
  leaderboard: "Leaderboard",
  docs: "Docs",
  newButton: "+ New market",
  newButtonTitle: "List a market on a stock token or a crypto feed",
} as const;

/** The masthead pills. */
export const PILLS = {
  live: (n: number) => `LIVE · ${traders(n)} · 24h`,
  liveTitle: "wallets with a trade in the past day",
  race: (prizeHype: number, secsLeft: number) => `${prizeHype} HYPE race · ${clock(secsLeft)}`,
  /** The race pill runs hot in its last hour. */
  hot: (secsLeft: number) => secsLeft < 3600,
} as const;

export const NOT_FOUND = {
  title: "No such page.",
  body: "That address doesn't lead anywhere on Sagitta.",
  back: "Back to markets",
} as const;

/** The agent-facing endpoints (on api.sagitta.broker), and the social labels. The site's footer no longer lists the
 *  endpoints (owner, 2026-11-07); the docs' API page does. */
export const FOOTER = {
  endpoints: ["/api", "/api/winners", "/api/feed", "/api/markets", "/api/readings", "/api/leaders", "/api/price", "/api/meta"],
  /** Pass the handles from config. */
  telegram: (handle: string) => `Telegram · ${handle}`,
  x: (handle: string) => `X · ${handle}`,
} as const;

/** The ticket on a market page. */
export const TICKET = {
  long: "Long · UP",
  short: "Short · DOWN",
  buy: "Buy",
  exit: "Exit",
  pending: "Pending",
  fills: "fills at the next reading",
  matured: "ready: anyone can execute it",
  execute: "Execute",
  refunded: "refunded: its reading was lost",
  /** Who gets what a ticket pays, and where a whole refund goes: explicit on every commit. */
  recipient: "Shares or HYPE to",
  refundTo: "Refunds to",
  you: "you",
  owedHint: "Bounties, referral fees and pushes that didn't land wait here. Each board pays its own.",
  noCancel: "No cancel. It fills at the next reading or refunds.",
  fee: "4% in, 4% out",
  side: (side: Side) => (side === "UP" ? "▲ UP" : "▼ DOWN"),
} as const;

/** A side's epochs: when its share count would outgrow the NAV's precision, the epoch closes and a fresh token takes over. */
export const EPOCHS = {
  title: "Older epochs",
  hint: "This side rolled to a fresh token. Your old one still counts: convert it into this epoch's shares, or cash it out directly.",
  convert: "Convert",
  worth: (shares: string) => `converts to ${shares} sh`,
  roll: (side: Side, epoch: number) => `${side} rolled to epoch ${epoch}: a fresh token, same pot. Old tokens convert at their epoch's rate.`,
} as const;

/** A crypto feed's market: a Chainlink feed's rounds, copied and relayed around the clock. */
export const FEED = {
  hours: "Feed updates 24/7",
  waits: "Tickets fill at the first relayed round observed more than 60 s after their commit.",
} as const;

/** A stock-token market: priced from the token's own market, per raw unit, by signed Jupiter prices. */
export const STOCK = {
  pricedBy: "Priced from the token's own market: Jupiter's price at a stated Solana block, signed by the price signers and posted on chain.",
  rawUnit: "Priced per raw unit, so a split or a dividend multiplier doesn't move this market on its own.",
  session: { open: "The stock's market is open.", closed: "The stock's market is closed.", weekend: "The stock's market is closed for the weekend." },
  sessionHint: "The token trades on chain around the clock. This shows its stock's own session.",
  issuer: { xstocks: "xStocks", ondo: "Ondo Global Markets", backpack: "Backpack" },
} as const;

/** A memecoin market's depth, shown as what a push costs. */
export const PUSH = {
  label: "Push cost",
  cost: (hypeToMove: number | null) =>
    hypeToMove === null ? "Push cost: still measuring." : `It takes ${hype(hypeToMove)} to move this pool 1%. Pushing it is part of the game.`,
  hint: "The HYPE it takes to move the coin's own pool 1%. Thin pools are cheap to push.",
} as const;

/**
 * How a market's readings are made, and where its next one stands. Times come in as arguments, from the API, so no
 * figure is typed here.
 */
export const READING = {
  badge: { history: "Pool history", relayed: "Relayed price", chainlink: "Chainlink" },
  badgeHint: {
    history: "Read by the market from the pool's own stored observations. Nobody signs it.",
    relayed: "Signed by Sagitta's price signers and posted on chain. Each one is listed with its signers and its transaction.",
    chainlink: "A Chainlink round, read on chain.",
  },
  title: "Readings",
  nextTarget: "Next target",
  newest: "Newest reading",
  status: "Status",
  idle: "No ticket is waiting on a price right now.",
  running: "That moment hasn't come yet.",
  waiting: "Waiting for its reading.",
  posted: "Reading posted.",
  ledger: "All readings",
  ledgerHint: "Every relayed reading: when it was observed, its price as signed, its signers and the transaction that posted it.",
} as const;

/**
 * Price proofs on a v4 market: a ticket fills at the pool's proven price of the second after its commit, and anyone may
 * post that proof within the proof window for the ticket's proof fee. The numbers come in as arguments, from the SDK's
 * constants, so no figure is typed here.
 */
export const PROOF = {
  fee: "Proof fee",
  feeHint: "It pays whoever posts the price proof that fills the ticket. It isn't part of the 4% fees.",
  onMint: "added to the mint",
  onCashOut: "sent with the cash-out",
  frozen: "none while the market is frozen",
  share: (pctText: string) => `${pctText} of the trade`,
  total: "Sent in all",
  ifLost: "If its price goes unproven",
  ifLostValue: (hypeText: string) => `${hypeText} to the burn, the rest back`,
  /** The order summary's line. */
  line: (windowMin: number, forfeitPct: number) =>
    `If no proof of the second after you commit lands within ${windowMin} minutes while a later one does, the ticket comes back less its proof fee and ${forfeitPct}%. Sagitta's prover posts the proof; if it's late, Post price proof lets your wallet post it.`,
  fillsAt: "the proven price of the second after it",
  title: "Price proof",
  nextTarget: "Next second",
  fetchBy: "Fetch by",
  postBy: "Post by",
  status: "Status",
  newest: "Newest proven",
  feeEach: (hypeText: string) => `${hypeText} per ticket, to whoever posts its proof`,
  idle: "No ticket is waiting on a price right now.",
  running: "That second is still running.",
  waiting: "Waiting for its proof.",
  posted: "Proof posted.",
  closed: "Its proof window closed unproven. Once a later price is proven, the tickets waiting on it come back less the forfeit.",
  button: "Post price proof",
  buttonHint: (hypeText: string) =>
    `Sagitta's prover posts this. If it's late, your wallet can: the proof comes from the site, and you pay the gas. Each ticket the price fills pays its poster ${hypeText}.`,
  lossRun: (gapH: number, maxD: number) =>
    `A ticket's price went unproven here, which opened a run of misses. While the run is open, the market applies only the prices tickets fill at, nothing in between. Misses less than ${gapH} hours apart join one run, and a run that lasts ${maxD} days freezes the market.`,
  lossRunSince: "Run of misses since",
  lastMiss: "Latest miss",
  freezeDue: (maxD: number) =>
    `This market is freezing: a run of unproven prices reached ${maxD} days. Every ticket placed before that settles on its own price first, then the market freezes. After that, new mints come back with their proof fee, and cash-outs settle at the frozen value with their proof fee returned.`,
  freezeDueShort: "Freezing: every earlier ticket settles first",
  anyone: "Anyone can post a proof and earn the proof fee: Sagitta's prover does, keepers do, and so can you.",
} as const;

/** What a lost v4 ticket gave up, and whether Sagitta paid it back under its make-whole policy. */
export const FORFEIT = {
  gaveUp: (hypeText: string) => `gave up ${hypeText}`,
  gaveUpPaidBack: (hypeText: string) => `gave up ${hypeText}, since paid back`,
  feeWithin: (hypeText: string) => `proof fee ${hypeText} included`,
  shares: (sharesText: string) => `${sharesText} sh given`,
  madeWhole: (when: string) => `made whole ${when}`,
  ifLost: (hypeText: string) => `if its price goes unproven: ${hypeText} to the burn`,
  ifLostUnknown: (forfeitPct: number) => `if its price goes unproven: its proof fee and ${forfeitPct}% of its shares to the burn (the amount shows once its older shares are read)`,
  madeWholePaid: (hypeText: string, when: string) => `${hypeText} made whole ${when}`,
} as const;

/** The house token's buy-and-burn panel, on its market page. */
export const BURN_PANEL = {
  title: "Buy-and-burn",
  nextWindow: "Next window",
  windowHint: (openS: number, periodMin: number) => `burns run in the first ${openS} s of every ${periodMin} minutes, at most one per window`,
  vault: "Vault",
  nextSpend: "Next spend",
  burned: "Burned so far",
  move: "Expected move",
  moveLine: (movePct: string, payPct: string, lev: string) => `up to ~${movePct}, which can pay up to ~${payPct} of the DOWN pot at ${lev}`,
  exits: "To fill first",
  exitLine: (leadS: number, at: string) => `commit at least ${leadS} s before a window opens (by ${at}) to fill before its burn`,
  note: (ticker: string) => `Each burn buys $${ticker} and burns it, so its price rises and DOWN pays UP.`,
  openNow: "open now",
} as const;

/** A memecoin priced against a quote token in its own pool. Pots, fees and payouts stay in HYPE. */
export const QUOTE_MARKET = {
  reference: "reference only",
  refHint: (quote: string) =>
    `The price in HYPE at USD prices, for reference only. This market measures the coin against ${quote}, so moves of ${quote} against HYPE don't pay here.`,
  pricedIn: (quote: string) => `Priced in ${quote}`,
  note: (ticker: string, quote: string) =>
    `$${ticker} is priced against ${quote} in its own pool, so this market moves with its ${quote} price. Moves of ${quote} against HYPE don't pay here. Pots, fees and payouts are in HYPE.`,
  costToMove: "Cost to move",
  costHint: (ticker: string, pair: string) => `The HYPE it takes to push $${ticker}'s own ${pair} pool 1%. Only that pool counts.`,
} as const;

/** The upkeep panel: permissionless calls anyone can make. */
export const CHORES = {
  title: "Upkeep",
  summary: "Open to anyone, never required. Keepers run these for the bounties, and so can you.",
  square: "The pots are level.",
  owes: (payer: Side, payee: Side, usdAmount: number | null) => `${payer} owes ${payee} ${usd(usdAmount)}. The next trade settles it.`,
  settleUp: "Settle up",
  quiet: "The pool is quiet: pending tickets fill at its next trade.",
  retire: "Retire",
  retireHint: "This board was sunset. Retiring it starts the freeze; every holder can still cash out.",
  execute: "Execute",
  executeHint: (n: number) => `${n} matured ${n === 1 ? "ticket waits" : "tickets wait"}. Executing pays the bounty.`,
  tip: "Top up the pots: HYPE added to both sides at once.",
  tipButton: "Top up",
  squareShare: (ticker: string) => `$${ticker}: the pots are level. Top them up for bigger swings.`,
} as const;

/** The site-wide hype toggle. */
export const HYPE_TOGGLE = { on: "Hype: on", off: "Hype: off", title: "Live trades and wins as toasts" } as const;
