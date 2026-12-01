// Solana program error numbers become Solidity custom-error names, so the map is keyed by name. The core names are the
// ones a trader or lister can hit in docs/design/core.md v2 §8.3; governance-only errors (OnlyTimelock, OutOfBounds, …)
// read as "Contract said no: <name>". The wording is ours (owner, 2026-11-07: the tone stays, the wording is ours).
// When ABIs are generated, the sdk passes `selectors` (4-byte selector -> name) so bare revert data maps too, and a
// test can hold this map to the ABI. Dropped (owner, 2026-11-09): DN_ERRORS L53-58 and WAR_ERRORS L59-75, with the
// Park vaults and Stars War.

/** The core contracts: Market, MarketFactory, Registry, BurnVault. */
export const CORE_ERRORS: Readonly<Record<string, string>> = {
  // Market
  MintClosed: "Mints are closed on this board right now. Exits still work.",
  WrongStatus: "This board isn't taking that right now.",
  BelowMinimum: "Under the minimum order. Size up.",
  BadRecipient: "That address can't receive here.",
  ZeroAmount: "Zero isn't an amount.",
  DeadSide: "That side is empty, so there's nothing to tip.",
  InsufficientGas: "Not enough gas came along. Raise the gas limit and tap again.",
  NothingOwed: "Nothing to collect. Yet.",
  NothingStuck: "Nothing is stuck under that ticket.",
  NotRetired: "This board hasn't been sunset, so there's nothing to retire.",
  NoReading: "No price to start from yet: the feed needs a fresh round first. List again once one is posted.",
  // MarketFactory
  VersionNotLive: "This version takes no new listings. The current one does.",
  BadSeed: "A listing sends an exact seed. Build it again.",
  BadCoin: "That coin can't list here.",
  CoinBlocked: "That coin can't list: it has a feed's board of its own, or a protocol buys it on schedule.",
  StockToken: "Stock tokens trade on their own relayed boards, never on a pool.",
  NoPool: "This coin has no pool a market can read.",
  NotCanonical: "That isn't the coin's canonical pool.",
  FeedNotListable: "That feed isn't on the list.",
  SaltTaken: "That salt is taken. Grab a fresh one and list again.",
  SaltDoesNotStartWith: "That salt is bound to another lister. Grab a fresh one.",
  // Registry
  Locked: "There's a board for this coin already. Trade it there.",
  UnknownMarket: "No such board.",
  // BurnVault
  Cooldown: "The burn is on cooldown. It reopens in about a minute.",
  NothingToSpend: "Nothing to burn yet.",
  BurnShort: "The burn came in under its minimum. Try again.",
  NoBurner: "The burn has no burner set yet, so nothing can be burned.",
  NoToken: "The burn has no token yet.",
  NoPrice: "The burn has no price to check against right now. Try again later.",
};

/**
 * TooLate with the proof window's length, which the caller passes in from the SDK's PROOF_WINDOW (humanError's `errors`
 * option): no figure is typed here.
 */
export const tooLate = (windowMin: number) => `Too late: that second's ${windowMin}-minute proof window has closed.`;

/** v4 markets: the proof fee on a commit, and the price proofs anyone may post (V4PoolOracle, V4StateRoots). */
export const V4_ERRORS: Readonly<Record<string, string>> = {
  BadProofFee: "The proof fee sent didn't match this market's. Reload the page and try again.",
  TooLate: "Too late: that second's proof window has closed.",
  NoRoot: "That second's block proof isn't posted yet. Fetch the proof again and it includes it.",
  NotChild: "The proof didn't match the chain's blocks. Fetch a fresh one and try again.",
  NotLastOfSecond: "The proof used the wrong block for that second. Fetch a fresh one and try again.",
  HashMismatch: "The proof didn't match the chain's blocks. Fetch a fresh one and try again.",
  HashUnavailable: "The chain no longer serves that block's hash, so this proof can't land.",
  BadHeader: "The proof's block header didn't check out. Fetch a fresh one and try again.",
  BadAccount: "The proof didn't check out against the chain's state. Fetch a fresh one and try again.",
  BadSlot: "The proof didn't show the pool's price. Fetch a fresh one and try again.",
  NotInitialized: "That pool has no price yet.",
  // V4MarketFactory and the version 1 factory's launchpad check: listing a coin on its v4 pool
  NotGraduated: "This coin hasn't graduated to its Uniswap v4 pool, so it can't list there.",
  BadStack: "This coin's launch record doesn't match its launch stack, so it can't list on v4.",
  HookNotRegistered: "The launchpad hasn't registered this coin's v4 pool, so it can't list there.",
  BadPin: "The pool pinned for this coin isn't one a v4 market can read.",
  PonsProbeFailed: "The launchpad didn't answer cleanly about this coin, so the listing stops here. A pool pinned for its HYPE route still lists.",
  QuoteNotListable: "This coin's pool is paired with a token that isn't on the quote list, so it can't list.",
  PonsV2Coin: "This coin lists on its Uniswap v4 pool, not on Uniswap V3.",
  WrappedCoin: "That coin wraps another token that can't list, so it can't list either.",
  NotInWindow: "Burns run only in the first seconds of each burn window. Wait for the next one.",
  Stale: "A price the burn needs isn't proven yet.",
};

/**
 * The SDK's payee guard (packages/sdk payee.ts): it refuses, before anything is signed, a payee that could never claim
 * what it is paid. Keyed by the error class's `name`, which is not a contract error.
 */
export const GUARD_ERRORS: Readonly<Record<string, string>> = {
  PayeeRefused: "That address can't be paid here: it's a market or a side token, so it could never collect. Name a wallet address instead.",
  UnknownMarket: "That's not a Sagitta board. Nothing was sent.",
};

/** Every custom error, by name. */
export const ERRORS: Readonly<Record<string, string>> = { ...CORE_ERRORS, ...V4_ERRORS };

/** The words for the failures every wallet and RPC produce, whatever the contract. */
export const WALLET_COPY = {
  rejected: "Declined in the wallet. Nothing sent, nothing spent.",
  broke: "The wallet is short on HYPE for this, gas included.",
  nonce: "Another transaction from this wallet got there first. Try again and it rebuilds.",
  stale: "Gas prices moved while that waited. Try again and it reprices.",
  chain: "Wrong network. Switch the wallet to Elysium.",
  busy: "The chain is busy. Give it a second and tap again.",
  refused: "The RPC turned that away. Give it a minute and tap again.",
  panic: "The contract hit a panic. That's on us: tell us in Telegram.",
} as const;

export interface HumanErrorOptions {
  /** 4-byte selector (0x + 8 hex, any case) -> custom error name, generated from the ABIs. */
  readonly selectors?: Readonly<Record<string, string>>;
  /** Extra or overriding words by error name. */
  readonly errors?: Readonly<Record<string, string>>;
}

type Bag = Record<string, unknown>;
const isBag = (x: unknown): x is Bag => typeof x === "object" && x !== null;

/** The error and its causes, outermost first (viem and wallets nest the useful part). */
function chain(e: unknown): unknown[] {
  const out: unknown[] = [];
  for (let cur: unknown = e, depth = 0; cur !== undefined && cur !== null && depth < 8; depth++) {
    out.push(cur);
    cur = isBag(cur) ? cur.cause : undefined;
  }
  return out;
}

const text = (e: unknown) => {
  if (typeof e === "string") return e;
  if (!isBag(e)) return String(e);
  const parts = [e.shortMessage, e.message, e.details, e.reason].filter((s): s is string => typeof s === "string");
  return parts.join(" ");
};

function errorName(links: unknown[], known: Readonly<Record<string, string>>, selectors: Readonly<Record<string, string>>): string | null {
  const bySelector = new Map(Object.entries(selectors).map(([k, v]) => [k.toLowerCase(), v]));
  for (const link of links) {
    if (!isBag(link)) continue;
    // viem: ContractFunctionRevertedError.data = { errorName, args }; some wallets put the name on the error itself.
    // A require() string decodes as Error(string): its reason is already in the message, so read on.
    const data = link.data;
    const named = isBag(data) && typeof data.errorName === "string" ? data.errorName : typeof link.errorName === "string" ? link.errorName : null;
    if (named && named !== "Error") return named;
    // bare revert data: a 4-byte selector, then its arguments
    for (const raw of [data, link.raw, link.signature]) {
      if (typeof raw === "string" && /^0x[0-9a-fA-F]{8}/.test(raw)) {
        const hit = bySelector.get(raw.slice(0, 10).toLowerCase());
        if (hit) return hit;
      }
    }
  }
  // a message that names the error: `Error: MintClosed()` or `reverted with custom error 'MintClosed()'`
  const all = links.map(text).join("\n");
  for (const m of all.matchAll(/\b([A-Z][A-Za-z0-9_]*)\(/g)) if (m[1] && known[m[1]]) return m[1];
  const custom = all.match(/custom error ['"]?([A-Za-z_][A-Za-z0-9_]*)\(/);
  if (custom?.[1]) return custom[1];
  for (const m of all.matchAll(/0x[0-9a-fA-F]{8}\b/g)) {
    const hit = bySelector.get(m[0].toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/** Any wallet, RPC or contract failure, in words a trader reads. */
export function humanError(e: unknown, options: HumanErrorOptions = {}): string {
  const links = chain(e);
  const msg = links.map(text).join(" ").trim() || "Something went wrong.";
  // EIP-1193 4001 or ethers' ACTION_REJECTED, anywhere in the chain: the user said no
  if (links.some((l) => isBag(l) && (l.code === 4001 || l.code === "ACTION_REJECTED"))) return WALLET_COPY.rejected;
  // the SDK's payee guard refused before anything reached the wallet
  const guard = links.find((l): l is Bag => isBag(l) && typeof l.name === "string" && Object.hasOwn(GUARD_ERRORS, l.name));
  if (guard) return GUARD_ERRORS[guard.name as string]!;
  const known = options.errors ? { ...ERRORS, ...options.errors } : ERRORS;
  const name = errorName(links, known, options.selectors ?? {});
  if (name === "Panic" || /\bPanic\(|panic code/i.test(msg)) return WALLET_COPY.panic;
  if (name) return known[name] ?? `Contract said no: ${name}`;
  if (/insufficient funds|exceeds (?:the )?balance|insufficient balance/i.test(msg)) return WALLET_COPY.broke;
  if (/nonce too low|nonce has already been used|already known|replacement transaction underpriced/i.test(msg)) return WALLET_COPY.nonce;
  if (/max fee per gas less than block base fee|fee cap less than block base fee|transaction underpriced/i.test(msg)) return WALLET_COPY.stale;
  if (/does not match the target chain|chain mismatch|wrong network|unrecognized chain/i.test(msg)) return WALLET_COPY.chain;
  if (/\b429\b|too many requests|rate limit/i.test(msg)) return WALLET_COPY.busy;
  if (/(?:status|http)\D{0,3}40[13]\b|\b40[13] (?:forbidden|unauthori[sz]ed|access denied)\b|\bforbidden\b/i.test(msg)) return WALLET_COPY.refused;
  // The wording check, last and on the outermost message only: a cause's "rejected" or
  // "denied" is a node's or an endpoint's, not the user's, and a revert's reason string is the contract's
  const outer = text(links[0]);
  if (/reject|denied|cancel/i.test(outer) && !/revert/i.test(outer)) return WALLET_COPY.rejected;
  return msg.length > 160 ? `${msg.slice(0, 160)}…` : msg;
}
