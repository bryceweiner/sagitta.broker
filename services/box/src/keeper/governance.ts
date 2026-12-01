// Governance alerts (core.md §2 Deployment step 5, §11.1 chore 6): every operation scheduled on the timelock, every
// cancel, executed operation, role change and delay change, and the Safe's own module, guard, threshold and owner
// changes, told to the ops chat as they land. The timelock's executor is open, so a scheduled operation runs once its
// delay passes whoever sends it: the 72 hours are the window to read it and, if it is wrong, cancel it from the Safe.
//
// Critical (an error alert): an operation that targets the timelock itself (roles, the delay) or anything outside
// Sagitta, a role change, a delay change, any Safe module, guard, threshold or owner change, setFeedOwner, the
// BurnVault's token and burn modules, every SignerSet change (who signs every market's price, and the two keys that
// remove a signer or pause at once), and a scheduled listable setFeed that is not the signer set's own feed for a listed
// source: checked by feed identity (@sagitta/config/feed-identity), the function the box's listings use. The feed's
// address must be the deployment's SignerSet's predictFeed(source, decimals, description) for an entry of the stock list
// or the 13 Chainlink feeds, its owner() that SignerSet, its source(), decimals() and description() the entry's, and the
// setFeed's class and stem the ones the entry fixes. A listing built by hand that passes is a plain warning like any
// other operation. The Registry's setFeed checks only views a contract reports about itself (V2F-09 (ii)), and a
// contract can report anything, so this is where a wrong feed in a later setFeed is caught, with the 72 h to cancel it.
// The launch feeds never pass through here: the deploy checks each (DeployCore._checkFeed) and applies them with the
// rest of the launch setup before it seals the Registry.
//
// On Elysium (a SignerSet known) two Registry calls are critical for this line's reasons. A Registry.setGuardian that
// names anything but the SignerSet, zero included: the SignerSet is the Registry's guardian since the deploy, and the
// sentinel's pauses (the watchdog's, the stock watch's) and the Ledger guardian's instant pause reach Registry.pause only
// through it, so after such a call every one of them reverts. And every addVersion: no factory beyond the record's
// version 1 is expected, and a new factory version is this line's way out of a bug, so the box cannot tell it from a
// wrong one. A setGuardian of the SignerSet itself is a plain warning.
//
// The version-2 setup and batch shapes (safe.ts batch's, the Robinhood Chain line's) are told in words: addVersion of the
// record's V4MarketFactory, setQuote of a pinned quote token, setProofFee within the Registry's bounds and a
// pinQuotePool/pinPool the thin-pool watch prebuilt are plain warnings, and the same calls with anything else (a pin it
// did not prebuild) critical; every BurnVault call is critical (design §7.4), with the switch-on's parts, the burn stop
// (setBurner(0)) and a setMaxSpend against the burn lane's last locked-depth rule named.
//
// Each is told in the alerts' shape (../alerts/format.ts): the call decoded with the box's ABIs (../alerts/names.ts),
// contracts by name, what it changes for users, and the Safe's cancel command for a scheduled one. A critical scheduled
// call pages ("Action needed:"), any other scheduled call is a "Watch:", a cancel or an executed call on a contract the
// record names is an "FYI:" (it was told when it was scheduled), and an executed call on an address outside the record
// is a "Watch:" that says so: right after a redeploy, before the box has the new record, that is expected. The roles and
// the delay the timelock's constructor sets at the deploy are an "FYI:"; any other role or delay change pages.
//
// It also keeps every setFeed the timelock executed (kv "governance.feeds"), which the listings read as Registry state.
// Each log is read once: the cursor is kept in kv ("governance.cursor") and moves only over blocks the serving upstream
// showed. The logs come from the indexer's rows (WatchPlugin: the timelock's and the Safe's events, ../indexed.ts)
// where they cover; the chore scans the chain itself, at a background priority, only where they do not or the indexer
// lags by more than INDEXER_LAG_BLOCKS. Before the mainnet record exists the box can watch the timelock from the
// WATCH_* variables (the launch itself has no setup window to watch: the deploy bootstraps and seals).

import { QUOTE_TOKENS, printable } from "@sagitta/config";
import { listableSetFeedProblems, type RelayedFeedReading } from "@sagitta/config/feed-identity";
import { PROOF_FEE_MAX, PROOF_FEE_MIN, registryAbi, short, timelockAbi } from "@sagitta/sdk";
import { decodeEventLog, decodeFunctionData, decodeFunctionResult, encodeFunctionData, formatEther, getAddress, keccak256, parseAbi, toEventSelector, toHex, zeroAddress, zeroHash, type Abi, type Address, type Hex } from "viem";
import { readRelayedFeed } from "../listings/chain";
import { type AlertText, eth, secs, when } from "../alerts/format";
import { AlertNames } from "../alerts/names";
import type { Kv } from "../db/schema";
import { followPlan, type IndexedLogs } from "../indexed";
import { prebuiltPins } from "./pins";
import type { BoundRpc, RpcLog } from "../rpc/logs";
import { quantity } from "../util";
import type { Chore, ChoreContext } from "./loop";

const SAFE_EVENTS = parseAbi([
  "event EnabledModule(address indexed module)",
  "event DisabledModule(address indexed module)",
  "event ChangedGuard(address indexed guard)",
  "event ChangedModuleGuard(address indexed moduleGuard)",
  "event ChangedThreshold(uint256 threshold)",
  "event AddedOwner(address indexed owner)",
  "event RemovedOwner(address indexed owner)",
  "event ChangedFallbackHandler(address indexed handler)",
]);
const TIMELOCK_EVENTS = ["CallScheduled", "Cancelled", "CallExecuted", "RoleGranted", "RoleRevoked", "MinDelayChange"] as const;
const topic = (abi: Abi, name: string) => toEventSelector(abi.find((x) => x.type === "event" && x.name === name) as never);
export const TIMELOCK_TOPICS: readonly Hex[] = TIMELOCK_EVENTS.map((n) => topic(timelockAbi as Abi, n));
export const SAFE_TOPICS: readonly Hex[] = SAFE_EVENTS.map((e) => toEventSelector(e));

const KV_CURSOR = "governance.cursor";
const KV_FEEDS = "governance.feeds";
/** The operations scheduled and not yet executed or cancelled, by id (openOperations). */
export const KV_OPEN = "governance.open";
/** A ready operation not executed this long after it became ready is told (once), and again this long before it expires. */
export const READY_TELL_MS = 24 * 60 * 60_000;

/**
 * An operation on the timelock not yet executed or cancelled: what it calls, and what the chain last said of it (ms;
 * expiresAt: SagittaTimelock.expiresAt, after which it can only be cancelled). `told`: the phases already told.
 */
export type OpenOperation = { label: string; scheduledAt: number | null; readyAt: number | null; expiresAt: number | null; told: string[] };

/** The operations scheduled on the timelock and still open, as the governance chore last checked them. */
export function openOperations(kv: Pick<Kv, "getJson">): Record<string, OpenOperation> {
  return kv.getJson<Record<string, OpenOperation>>(KV_OPEN) ?? {};
}

/** Notes CallScheduled (open) and CallExecuted or Cancelled (closed) in `open`. */
function noteOpen(o: Pick<GovernanceOptions, "timelock">, l: RpcLog, open: Record<string, OpenOperation>, label: (target: Address, data: Hex) => string): void {
  if (getAddress(l.address) !== getAddress(o.timelock)) return;
  const t0 = l.topics[0];
  if (t0 !== TIMELOCK_TOPICS[0] && t0 !== TIMELOCK_TOPICS[1] && t0 !== TIMELOCK_TOPICS[2]) return;
  try {
    const ev = decodeEventLog({ abi: timelockAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as unknown as { eventName: string; args: { id: Hex; target?: Address; data?: Hex } };
    const id = ev.args.id.toLowerCase();
    if (ev.eventName !== "CallScheduled") {
      delete open[id];
      return;
    }
    const ts = quantity((l as { blockTimestamp?: string }).blockTimestamp);
    const call = label(ev.args.target!, ev.args.data!);
    const was = open[id];
    open[id] = was ? { ...was, label: `${was.label}; ${call}` } : { label: call, scheduledAt: ts ? ts * 1000 : null, readyAt: null, expiresAt: null, told: [] };
  } catch {
    // not a log this reads
  }
}
const SAFE_HEAD_LAG = 20;

export interface GovernanceOptions {
  readonly timelock: Address;
  readonly safe: Address;
  readonly registry: Address;
  readonly burnVault: Address;
  /** Where the first scan starts (the record's start block); null: at the head on the first run. */
  readonly fromBlock: number | null;
  /**
   * The deployment's SignerSet (feed identity's anchor): a scheduled listable setFeed passes only when it names its own
   * feed for a listed source, and its own calls are told as SignerSet changes. Null: none known, so every listable
   * setFeed is critical.
   */
  readonly signerSet?: Address | null;
  /** Most blocks one run reads. Default 200,000. */
  readonly maxBlocks?: number;
  /** Blocks per log read; the cursor is saved after each. Default 5,000 (a few upstream log spans). */
  readonly chunkBlocks?: number;
  /** How long one run keeps reading before it stops and saves its place. Default 30 s, half the chore's timeout. */
  readonly budgetMs?: number;
  /** The timelock's and the Safe's events as the indexer stores them (one source); null: scan the chain. */
  readonly indexed?: IndexedLogs | null;
  /** The indexer may trail the safe head by this much before the chore scans for itself. Default INDEXER_LAG_BLOCKS. */
  readonly lagBlocks?: number;
  /** The deployment record's V4MarketFactory: an addVersion of any other factory is critical. */
  readonly v4Factory?: Address | null;
  /** The chain, for the cancel command the alerts print. Default 4663. */
  readonly chainId?: number;
}

/** The governance chore's watched events, for the indexer's WatchPlugin: the timelock's and the Safe's. */
export const GOVERNANCE_TOPICS: readonly Hex[] = [...TIMELOCK_TOPICS, ...SAFE_TOPICS];

/** A relayed feed's views, read when a setFeed of it is scheduled (feed-identity.ts RelayedFeedReading). */
export type ProxyIdentity = RelayedFeedReading;

export interface FeedContext {
  /** The deployment's SignerSet (feed identity's anchor); null when none is known. */
  readonly signerSet: Address | null;
  /** What each feed reports now (lower-case address). */
  readonly facts: ReadonlyMap<string, ProxyIdentity>;
  /** The burn lane's last locked-depth rule for maxSpend (kv "burn.depth"), wei; null before one. */
  readonly burnRule?: bigint | null;
  /** The pins the thin-pool watch prebuilt (kv "squat.pins": `${coin}:${quote}:${pool}`, lower case). */
  readonly pins?: ReadonlySet<string>;
}

/**
 * Why a listable setFeed of `feed` with this class and stem is not the signer set's own feed for a listed source, or
 * null when it is: feed identity's listableSetFeedProblems, the very check the box's listings make.
 */
export function feedDoubt(feed: Address, feedClass: number, stem: string, f: FeedContext): string | null {
  if (!f.signerSet) return "this box knows no signer set to check it against (no Elysium deployment)";
  const facts = f.facts.get(feed.toLowerCase());
  if (!facts) return "its feed could not be read";
  const { problems } = listableSetFeedProblems(feed, feedClass, stem, facts, { signerSet: f.signerSet });
  return problems.length ? problems.join("; ") : null;
}

/** A scheduled or executed call, decoded: the call in words, the checks' notes, and whether it is critical. */
export interface CallWords {
  /** "Registry.setFeed for TSLA (feed 0x…, equity24x5 class, listable)". */
  readonly text: string;
  /** The checks' findings and what the call does, in sentences ("" when there is nothing to add). */
  readonly note: string;
  /** What it changes for users once it runs. */
  readonly effect: string;
  readonly critical: boolean;
  /** Whether the target is a contract this box's record (or WATCH_* list) names. */
  readonly inRecord: boolean;
  /** The decoded function's name, or null. */
  readonly fn: string | null;
}

const namesFor = (o: Pick<GovernanceOptions, "timelock" | "registry" | "burnVault" | "signerSet"> & { safe?: Address }) =>
  new AlertNames({ network: "mainnet", watch: { timelock: o.timelock, registry: o.registry, burnVault: o.burnVault, safe: o.safe ?? zeroAddress }, signerSet: o.signerSet ?? null });

/** What a scheduled call does, in words, and whether it is critical. */
export function describeCall(
  o: Pick<GovernanceOptions, "timelock" | "registry" | "burnVault" | "v4Factory" | "signerSet">,
  target: Address,
  data: Hex,
  feeds: FeedContext,
  names: AlertNames = namesFor(o),
): CallWords {
  const t = getAddress(target);
  const known: [Address, string][] = [
    [getAddress(o.registry), "Registry"],
    [getAddress(o.burnVault), "BurnVault"],
    [getAddress(o.timelock), "timelock"],
    ...(o.signerSet ? ([[getAddress(o.signerSet), "SignerSet"]] as [Address, string][]) : []),
  ];
  const hit = known.find(([a]) => a === t);
  const call = names.decodeCall(t, data);
  if (!hit) {
    // outside the contracts governance runs: critical when scheduled (72 h to cancel it)
    const inRecord = names.inRecord(t);
    const what = call.abi ? `${call.text}, a ${call.abi} call,` : call.text;
    return {
      text: `${what} on ${names.contract(t)}`,
      note: inRecord ? `${names.known(t)} is not one of the contracts the timelock governs (Registry, BurnVault, the timelock itself).` : "That address is not in this box's deployment record.",
      effect: "Nothing the box knows of changes for users.",
      critical: true,
      inRecord,
      fn: call.fn,
    };
  }
  const [, name] = hit;
  if (!call.fn || call.abi !== name) {
    return { text: `${call.text} on the ${name}`, note: `It does not decode as a ${name} function.`, effect: "Unknown: the call does not decode.", critical: true, inRecord: true, fn: null };
  }
  const fn = call.fn;
  const args = call.args;
  let critical = name === "timelock";
  const notes: string[] = [];
  if (fn === "setFeed") {
    const f = args[1] as { proxy: Address; listable: boolean; feedClass: number; symbol: Hex } | undefined;
    const doubt = f?.listable ? feedDoubt(f.proxy, Number(f.feedClass), stemText(f.symbol), feeds) : null;
    if (doubt) {
      critical = true;
      notes.push(`It is not the signer set's own feed for a listed source: ${printable(doubt, 600)}. Cancel it from the Safe unless you know why.`);
    }
  }
  if (name === "SignerSet") {
    // every scheduled SignerSet change is critical: it decides who signs every market's price, or who brakes at once
    critical = true;
    notes.push(signerSetWords(fn, args));
  }
  if (fn === "setFeedOwner" || fn === "setToken" || fn === "setPriceSource" || fn === "setBurner") critical = true;
  if (name === "Registry" && fn === "setGuardian" && o.signerSet) {
    // on Elysium the Registry's guardian is the SignerSet: every instant pause, the sentinel's and the Ledger's, goes
    // through it, so naming anyone else (or no one) cuts both
    const g = guardianWords(args[0], o.signerSet);
    notes.push(g.note);
    critical ||= g.critical;
  }
  if (name === "Registry") {
    const v = versionTwo(fn, args, o, feeds);
    if (v) {
      notes.push(v.note);
      critical ||= v.critical;
    }
  }
  if (name === "BurnVault") {
    // every scheduled BurnVault operation is critical (design §7.4), told in words
    critical = true;
    const w = burnWords(fn, args, feeds);
    if (w) notes.push(w);
  }
  if (name === "timelock") notes.push("It changes the timelock itself (its roles or its delay).");
  const text = `${name === "timelock" ? "the timelock's own" : name}${name === "timelock" ? " " : "."}${call.text}`;
  return { text, note: notes.join(" "), effect: effectOf(name, fn, args, o.signerSet ?? null), critical, inRecord: true, fn };
}

/**
 * A Registry.setGuardian on Elysium in words, against the deployment's SignerSet: the Registry's guardian since the
 * deploy, which forwards the sentinel's and the Ledger guardian's pauses (SignerSet.pause calls Registry.pause, which
 * takes only its guardian and the timelock). Any other guardian, zero included, is critical.
 */
function guardianWords(arg: unknown, signerSet: Address): { note: string; critical: boolean } {
  if (sameAddr(arg, signerSet)) {
    return { note: `It names the SignerSet ${short(signerSet)}, the Registry's guardian since the deploy: the sentinel's and the Ledger guardian's instant pauses reach the Registry through it.`, critical: false };
  }
  const to = sameAddr(arg, zeroAddress) ? "leaves the Registry with no guardian" : `gives it to ${String(arg)}`;
  return {
    note: `It takes the Registry's guardian role from the SignerSet ${short(signerSet)} and ${to}. The sentinel's pauses (the watchdog's, the stock watch's) and the Ledger guardian's instant pause reach the Registry only through the SignerSet as its guardian, so once it runs every one of them reverts; a signer removal still works. Cancel it from the Safe unless you know why.`,
    critical: true,
  };
}

/** A SignerSet call in words: what it changes about who signs the prices, or who can brake at once. */
function signerSetWords(fn: string, args: readonly unknown[]): string {
  switch (fn) {
    case "addSigner":
      return `It adds ${String(args[0])} as a price signer: its signatures count toward every market's rounds.`;
    case "removeSigner":
      return `It removes ${String(args[0])} as a price signer.`;
    case "setThreshold":
      return `It sets the signatures each round needs to ${String(args[0])}.`;
    case "setGuardian":
      return `It makes ${String(args[0])} the guardian, which can remove a signer and pause mints at once.`;
    case "setSentinel":
      return `It makes ${String(args[0])} the sentinel, the hot key the watchdog fires to remove a signer and pause mints.`;
  }
  return "It changes the signer set.";
}

/**
 * What a governed call changes for users once it runs, in a sentence. `signerSet`: the deployment's SignerSet on
 * Elysium (the Registry's guardian and feed owner there), null on the Robinhood Chain line.
 */
function effectOf(contract: string, fn: string, args: readonly unknown[], signerSet: Address | null = null): string {
  if (contract === "BurnVault") return "It changes how the platform's fees are burned; no pot, ticket or user fee changes.";
  if (contract === "SignerSet") return "Once it runs, who signs the markets' prices (or who can brake at once) changes; no pot, ticket or fee changes.";
  switch (fn) {
    case "setFeed":
      return (args[1] as { listable?: boolean } | undefined)?.listable
        ? "Once it runs, markets can be listed on this feed."
        : "Once it runs, the feed's markets stop minting and can be retired; holders keep their exits.";
    case "addVersion":
      return signerSet
        ? "Once it runs, markets can be listed through that factory on any listable feed; markets already listed keep their own code."
        : "Once it runs, coins can be listed on that factory.";
    case "sunsetMarket":
    case "sunsetVersion":
      return "Once it runs, the market(s) stop minting and freeze at their next reading; holders keep their exits.";
    case "pause":
      return "Once it runs, new tickets on what it pauses are refused until an unpause; open positions keep their exits.";
    case "unpause":
      return "Once it runs, what it names takes new tickets again.";
    case "blockCoin":
      return "Once it runs, that coin can no longer be listed; its markets stop minting.";
    case "setMinMint":
    case "setRedeemParams":
      return "Once it runs, the smallest mint or redeem and the keeper's bounty cap change for new tickets.";
    case "setProofFee":
      return "Once it runs, v4 markets listed after it charge this proof fee; existing markets keep theirs.";
    case "setGuardian":
      if (!signerSet) return "Once it runs, a new guardian can pause markets.";
      if (sameAddr(args[0], signerSet)) return "Once it runs, the sentinel and the Ledger guardian can pause new mints at once, through the SignerSet.";
      return sameAddr(args[0], zeroAddress)
        ? "Once it runs, neither the sentinel nor the Ledger guardian can pause new mints: only the timelock can, after its delay; open positions keep their exits."
        : `Once it runs, neither the sentinel nor the Ledger guardian can pause new mints: only ${String(args[0])} and the timelock can; open positions keep their exits.`;
    case "setFeedOwner":
      if (!signerSet) return "Once it runs, the Registry accepts feeds owned by a new Chainlink owner.";
      return sameAddr(args[0], signerSet)
        ? "Once it runs, the Registry still lists only feeds the SignerSet owns: nothing changes for users."
        : "Once it runs, the Registry lists a feed only if that address owns it, not the SignerSet, which owns every relayed feed: new listings and relistings revert; feeds already set, their markets and delistings are untouched.";
    case "setQuote":
    case "pinPool":
    case "pinQuotePool":
      return "Once it runs, which markets can mint changes (see above).";
  }
  return "Users see no change until it runs.";
}

const sameAddr = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * The version-2 setup and batch shapes on the Registry (safe.ts batch's), in words, and what makes one critical. On
 * Elysium (a SignerSet known, no V4MarketFactory in the record) an addVersion is a factory the record does not name.
 */
function versionTwo(fn: string, args: readonly unknown[], o: Pick<GovernanceOptions, "v4Factory" | "signerSet">, f: FeedContext): { note: string; critical: boolean } | null {
  switch (fn) {
    case "addVersion":
      if (sameAddr(args[0], o.v4Factory)) return { note: "It is the deployment record's V4MarketFactory: v4 listings on proven readings.", critical: false };
      if (o.signerSet && !o.v4Factory) {
        return {
          note: "It adds a market factory the deployment record does not name. A new factory version is how a bug in the markets is left behind (the old version's mints are paused and its pots stay redeemable), so check it is the MarketFactory deployed for that, built from this release, and cancel it from the Safe unless you know why.",
          critical: true,
        };
      }
      return { note: `It is NOT the deployment record's V4MarketFactory${o.v4Factory ? ` (${short(o.v4Factory)})` : ""}: cancel it from the Safe unless you know why.`, critical: true };
    case "setQuote": {
      const q = Object.entries(QUOTE_TOKENS).find(([, a]) => sameAddr(a, args[0]));
      if (!q) return { note: "It is not a pinned quote token: cancel it from the Safe unless you know why.", critical: true };
      return { note: args[1] ? `It makes ${q[0]} listable: coins may list markets priced in it.` : `It delists ${q[0]}: every market priced in it stops minting and becomes retirable.`, critical: false };
    }
    case "setProofFee": {
      const x = BigInt(args[0] as bigint);
      if (x < PROOF_FEE_MIN || x > PROOF_FEE_MAX) return { note: `It is outside the bounds [${PROOF_FEE_MIN}, ${PROOF_FEE_MAX}]: it would revert.`, critical: true };
      return { note: `${eth(x)} a commit on v4 markets listed after it; markets already listed keep theirs.`, critical: false };
    }
    case "pinQuotePool":
    case "pinPool": {
      const [coin, quote, pool] = fn === "pinPool" ? [args[0], zeroAddress, args[1]] : args;
      const mine = f.pins?.has(`${String(coin)}:${String(quote)}:${String(pool)}`.toLowerCase());
      // a pin moves a route's every market: one the thin-pool watch did not prebuild (and still stands by) is critical
      return mine
        ? { note: "The route's markets on any other pool stop minting and become retirable; the box's thin-pool watch prebuilt this pin.", critical: false }
        : { note: "It is NOT a pin the box's thin-pool watch prebuilt: the route's markets on any other pool stop minting. Check the pool's depth and cancel it from the Safe unless you know why.", critical: true };
    }
  }
  return null;
}

/**
 * A BurnVault call in words: a burn module change (the Robinhood Chain line's switch-on, or on Elysium a new price
 * source or burner after the launch setup), the burn stop, and setMaxSpend against the locked-depth rule.
 */
function burnWords(fn: string, args: readonly unknown[], f: FeedContext): string {
  switch (fn) {
    case "setToken":
      return "The token the vault buys and burns (set once: on Elysium the launch setup set it, so this reverts there).";
    case "setPriceSource":
      return "A burn module: the price source that floors every burn (the switch-on, or a new burner batch).";
    case "setBurner":
      return sameAddr(args[0], zeroAddress)
        ? "The burn stop: every buyAndBurn reverts NoBurner; the vault keeps its HYPE, token, price source and maxSpend."
        : "A burn module: the burner that swaps and burns (the switch-on, or a new burner batch, as for a new pool fee).";
    case "setMaxSpend": {
      const m = BigInt(args[0] as bigint);
      if (f.burnRule === undefined || f.burnRule === null) return `${formatEther(m)} HYPE; the box has no locked-depth reading yet to check it against.`;
      return m > f.burnRule
        ? `${formatEther(m)} HYPE, ABOVE the locked-depth rule of ${formatEther(f.burnRule)} HYPE: burns at it are refused at the 15 bp cap; cancel it unless the depth grew.`
        : `${formatEther(m)} HYPE, within the locked-depth rule of ${formatEther(f.burnRule)} HYPE.`;
    }
  }
  return "";
}

/** A Registry bytes12 symbol as printable text. */
function stemText(symbol: Hex): string {
  const hex = symbol.slice(2);
  let s = "";
  for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  return printable(s.replace(/\0+$/, ""), 24);
}

/** The setFeed calls the timelock executed, by feed id: proxy, stem and whether it is listable. */
export function governanceFeeds(kv: Pick<Kv, "getJson">): Record<string, { proxy: Address; symbol: string; listable: boolean }> {
  return kv.getJson<Record<string, { proxy: Address; symbol: string; listable: boolean }>>(KV_FEEDS) ?? {};
}

/** The listable setFeed proxies a set of logs schedules. */
function scheduledFeedProxies(o: Pick<GovernanceOptions, "registry">, logs: readonly RpcLog[]): Address[] {
  const out = new Set<Address>();
  for (const l of logs) {
    if (l.topics[0] !== TIMELOCK_TOPICS[0]) continue;
    try {
      const ev = decodeEventLog({ abi: timelockAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as unknown as { args: { target: Address; data: Hex } };
      if (getAddress(ev.args.target) !== getAddress(o.registry)) continue;
      const call = decodeFunctionData({ abi: registryAbi, data: ev.args.data });
      if (call.functionName === "setFeed") {
        const f = call.args[1] as { proxy: Address; listable: boolean };
        if (f.listable) out.add(getAddress(f.proxy));
      }
    } catch {
      // not a call this reads
    }
  }
  return [...out];
}

/** The governance chore: reads the timelock's and the Safe's logs from its cursor and alerts on each. */
export function governanceChore(o: GovernanceOptions): Chore {
  const timelock = getAddress(o.timelock);
  const safe = getAddress(o.safe);
  const signerSet = o.signerSet ? getAddress(o.signerSet) : null;
  /** Alerts on each log of one chunk, in order, and records executed setFeeds; the number of alerts sent. */
  async function tell(ctx: ChoreContext, logs: readonly RpcLog[]): Promise<number> {
    // what every feed a scheduled listable setFeed names reports now, as feed identity reads it
    const proxies = scheduledFeedProxies(o, logs);
    const facts = new Map<string, ProxyIdentity>();
    if (signerSet) for (const p of proxies) facts.set(p.toLowerCase(), await readRelayedFeed(ctx.rpc, p, signerSet, ctx.signal));
    const depth = ctx.kv.getJson<{ rule: string }>("burn.depth");
    const feeds: FeedContext = { signerSet, facts, burnRule: depth ? BigInt(depth.rule) : null, pins: prebuiltPins(ctx.kv) };
    let told = 0;
    const executed = governanceFeeds(ctx.kv);
    const open = openOperations(ctx.kv);
    const names = ctx.alerts.names;
    const label = (target: Address, data: Hex) => describeCall(o, target, data, feeds, names).fn ?? `a call to ${names.contract(target)}`;
    for (const l of logs) {
      const line = describeLog({ ...o, chainId: o.chainId ?? 4663 }, l, feeds, names);
      noteExecutedFeed(o, l, executed);
      noteOpen(o, l, open, label);
      if (!line) continue;
      told++;
      const tx = names.explorer.tx(l.transactionHash);
      const block = quantity(l.blockNumber);
      const links = [...(line.alert.links ?? []), tx ? `tx ${tx}` : block !== null ? `block ${names.explorer.block(block)}` : null];
      ctx.alerts[line.level]({ ...line.alert, links });
    }
    ctx.kv.setJson(KV_FEEDS, executed);
    ctx.kv.setJson(KV_OPEN, open);
    return told;
  }
  /**
   * Each open operation's times from the timelock (getTimestamp, expiresAt), and a "Watch:" once for one ready a day
   * and not executed, once more a day before it expires, and once when it has expired: since anyone can execute a ready
   * operation (an early unpause with an exploit, say), an operation not meant to run is cancelled, never left ready.
   */
  async function checkOpen(ctx: ChoreContext): Promise<number> {
    const open = openOperations(ctx.kv);
    const ids = Object.keys(open);
    if (ids.length === 0) return 0;
    const chain = o.chainId ?? 4663;
    const call = async <T>(fn: "getTimestamp" | "expiresAt", id: string): Promise<T> => {
      const data = encodeFunctionData({ abi: timelockAbi, functionName: fn, args: [id as Hex] });
      const raw = await ctx.rpc.call<Hex>("eth_call", [{ to: timelock, data }, "latest"], { signal: ctx.signal });
      return decodeFunctionResult({ abi: timelockAbi, functionName: fn, data: raw }) as T;
    };
    const now = ctx.now();
    for (const id of ids) {
      const op = open[id]!;
      let at: bigint;
      try {
        at = await call<bigint>("getTimestamp", id);
      } catch {
        continue;
      }
      // 0: cancelled (or never scheduled here); 1: done
      if (at === 0n || at === 1n) {
        delete open[id];
        continue;
      }
      op.readyAt = Number(at) * 1000;
      try {
        op.expiresAt = Number(await call<bigint>("expiresAt", id)) * 1000 || null;
      } catch {
        // a timelock without the ready window (an older deployment)
        op.expiresAt = null;
      }
      const cancel = `cd contracts && bun ../scripts/staging/safe.ts cancel --chain ${chain} --id ${id}`;
      const tell = (phase: string, a: AlertText) => {
        if (op.told.includes(phase)) return;
        op.told.push(phase);
        ctx.alerts.warn({ ...a, links: [`operation ${id}`] });
      };
      if (op.expiresAt !== null && now > op.expiresAt) {
        tell("expired", {
          headline: `a timelock operation expired unexecuted: ${op.label}`,
          what: `It was ready from ${when(op.readyAt)} and was never executed; past ${when(op.expiresAt)} it can no longer run.`,
          users: "Nothing changes for users.",
          todo: `Cancel it to clear it from the timelock: ${cancel}. To make the change after all, schedule it again.`,
        });
      } else if (op.expiresAt !== null && now > op.expiresAt - READY_TELL_MS) {
        tell("expiring", {
          headline: `a ready timelock operation expires within a day: ${op.label}`,
          what: `It has been ready since ${when(op.readyAt)}; anyone can execute it until ${when(op.expiresAt)}.`,
          users: "It changes nothing until someone executes it.",
          todo: `Execute it if it is still wanted; otherwise cancel it: ${cancel}`,
        });
      } else if (now > op.readyAt + READY_TELL_MS) {
        tell("ready", {
          headline: `a timelock operation has been ready for a day and not executed: ${op.label}`,
          what: `It became ready at ${when(op.readyAt)}. Anyone can execute it${op.expiresAt !== null ? ` until ${when(op.expiresAt)}` : ""}, at any moment, together with anything else in one transaction.`,
          users: "It changes nothing until someone executes it.",
          todo: `Execute it if it is still wanted; otherwise cancel it now: ${cancel}`,
        });
      }
    }
    ctx.kv.setJson(KV_OPEN, open);
    return Object.keys(open).length;
  }
  return {
    name: "governance",
    everyMs: 60_000,
    timeoutMs: 60_000,
    async run(ctx) {
      const { result, via } = await ctx.rpc.callWithMeta<string>("eth_blockNumber", [], { signal: ctx.signal });
      const head = quantity(result);
      if (head === null) throw new Error("eth_blockNumber returned no block number");
      const safeHead = head - SAFE_HEAD_LAG;
      const saved = ctx.kv.getJson<{ cursor: number }>(KV_CURSOR);
      const start = saved?.cursor ?? (o.fromBlock !== null ? o.fromBlock - 1 : safeHead);
      if (start >= safeHead) {
        if (!saved) ctx.kv.setJson(KV_CURSOR, { cursor: start });
        const openNow = await checkOpen(ctx);
        return { note: `governance: up to date at ${start}, ${openNow} operation(s) open` };
      }
      // A long catch-up (a fresh box, or a box that was down) is read in chunks within a time budget, the cursor saved
      // after each chunk, so one run never outlasts the chore's timeout and every run makes progress. On a slow
      // upstream (testnet: 1,000-block log spans at a few calls a second; mainnet's OrbitFlare: 150-block spans), one
      // 200,000-block read was hundreds of calls and timed out every round with nothing saved. The indexer's rows come
      // first, where they cover; the chain is scanned (at a background priority) only past them.
      const plan = followPlan(o.indexed?.cursor() ?? null, start, safeHead, o.lagBlocks);
      const chunk = Math.max(1, o.chunkBlocks ?? 5_000);
      const deadline = ctx.now() + (o.budgetMs ?? 30_000);
      let cursor = start;
      let told = 0;
      let via_ = "chain";
      const step = async (to: number, read: (from: number, to: number) => Promise<RpcLog[]>): Promise<boolean> => {
        while (cursor < to) {
          const end = Math.min(to, cursor + chunk);
          told += await tell(ctx, (await read(cursor + 1, end)).filter((x) => !x.removed));
          cursor = end;
          ctx.kv.setJson(KV_CURSOR, { cursor });
          if (ctx.now() >= deadline) return false;
        }
        return true;
      };
      let more = true;
      if (plan.rowsTo !== null) {
        via_ = "indexer";
        more = await step(plan.rowsTo, async (a, b) => o.indexed!.logs(a, b));
      }
      if (more && plan.scan) {
        if (plan.rowsTo !== null) via_ = "indexer+chain";
        const limit = Math.min(safeHead, cursor + (o.maxBlocks ?? 200_000));
        more = await step(limit, (a, b) => ctx.bulkRpc.getLogs({ fromBlock: a, toBlock: b, address: [timelock, safe] }, { signal: ctx.signal, only: via }));
      }
      // behind and still reading: soon again. Caught up with an indexer that keeps up: at the usual cadence
      const target = plan.scan ? safeHead : (plan.rowsTo ?? cursor);
      const openNow = await checkOpen(ctx);
      return { note: `governance: ${via_ === "chain" ? "scanned" : `read (${via_})`} to ${cursor}, ${told} event(s), ${openNow} operation(s) open`, ...(cursor < target || !more ? { nextInMs: 5_000 } : {}) };
    },
  };
}

/** A CallExecuted of Registry.setFeed, recorded by feed id. */
function noteExecutedFeed(o: Pick<GovernanceOptions, "timelock" | "registry">, l: RpcLog, into: Record<string, { proxy: Address; symbol: string; listable: boolean }>): void {
  if (getAddress(l.address) !== getAddress(o.timelock) || l.topics[0] !== TIMELOCK_TOPICS[2]) return;
  try {
    const ev = decodeEventLog({ abi: timelockAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as unknown as { args: { target: Address; data: Hex } };
    if (getAddress(ev.args.target) !== getAddress(o.registry)) return;
    const call = decodeFunctionData({ abi: registryAbi, data: ev.args.data });
    if (call.functionName !== "setFeed") return;
    const [id, f] = call.args as readonly [Hex, { proxy: Address; listable: boolean; symbol: Hex }];
    const symbol = Buffer.from(f.symbol.slice(2), "hex").toString("ascii").replace(/\0+$/, "");
    into[id.toLowerCase()] = { proxy: getAddress(f.proxy), symbol, listable: f.listable };
  } catch {
    // not a call this reads
  }
}

/** The timelock's roles by their hash. */
const ROLE_NAMES: Record<string, string> = {
  [zeroHash]: "admin",
  [keccak256(toHex("PROPOSER_ROLE"))]: "proposer",
  [keccak256(toHex("EXECUTOR_ROLE"))]: "executor",
  [keccak256(toHex("CANCELLER_ROLE"))]: "canceller",
};
const ROLE_POWER: Record<string, string> = {
  admin: "manage every role",
  proposer: "schedule operations",
  executor: "execute ready operations",
  canceller: "cancel pending operations",
};
/**
 * The grants the timelock's constructor makes at the deploy: admin to itself, proposer and canceller to the governance
 * Safe, and executor to anyone (address 0, the open executor). Re-granting a role an account holds emits nothing, so
 * one of these later means a revoke came first, and that revoke was told as critical. Any other grant stays critical.
 */
function grantedAtDeploy(role: string, account: Address, timelock: Address, safe: Address | undefined): boolean {
  if (role === "admin") return account === timelock;
  if (role === "executor") return account === zeroAddress;
  if (role === "proposer" || role === "canceller") return safe !== undefined && safe !== zeroAddress && account === getAddress(safe);
  return false;
}
/** The Safe's events in words. */
const SAFE_WORDS: Record<string, (a: Record<string, unknown>, n: AlertNames) => string> = {
  EnabledModule: (a, n) => `a module was enabled: ${n.contract(String(a.module))}`,
  DisabledModule: (a, n) => `a module was disabled: ${n.contract(String(a.module))}`,
  ChangedGuard: (a, n) => `its guard changed to ${n.contract(String(a.guard))}`,
  ChangedModuleGuard: (a, n) => `its module guard changed to ${n.contract(String(a.moduleGuard))}`,
  ChangedThreshold: (a) => `its signing threshold changed to ${String(a.threshold)}`,
  AddedOwner: (a, n) => `an owner was added: ${n.contract(String(a.owner))}`,
  RemovedOwner: (a, n) => `an owner was removed: ${n.contract(String(a.owner))}`,
  ChangedFallbackHandler: (a, n) => `its fallback handler changed to ${n.contract(String(a.handler))}`,
};

/** One governance log as an alert: its level, the alert's lines, and its plain text (headline and lines, for tests). */
export interface LogWords {
  readonly level: "info" | "warn" | "error";
  readonly critical: boolean;
  readonly alert: AlertText;
  readonly text: string;
}

const words = (level: LogWords["level"], alert: AlertText): LogWords => ({
  level,
  critical: level === "error",
  alert,
  text: [alert.headline, alert.what, alert.users, alert.todo, alert.detail].filter(Boolean).join(" "),
});

/** One log in words, or null when it is not one the chore tells. */
export function describeLog(
  o: Pick<GovernanceOptions, "timelock" | "safe" | "registry" | "burnVault" | "v4Factory" | "signerSet"> & { chainId?: number },
  l: RpcLog,
  feeds: FeedContext,
  names: AlertNames = namesFor(o),
): LogWords | null {
  const emitter = getAddress(l.address as Address);
  const topics = l.topics as [Hex, ...Hex[]];
  const chain = o.chainId ?? 4663;
  const cancel = (id: string) => `cd contracts && bun ../scripts/staging/safe.ts cancel --chain ${chain} --id ${id}`;
  const blockTs = quantity((l as { blockTimestamp?: string }).blockTimestamp);
  if (emitter === getAddress(o.timelock)) {
    if (!TIMELOCK_TOPICS.includes(topics[0])) return null;
    let ev: { eventName: string; args: Record<string, unknown> };
    try {
      ev = decodeEventLog({ abi: timelockAbi, data: l.data as Hex, topics }) as never;
    } catch {
      return null;
    }
    const a = ev.args;
    const op = String(a.id);
    switch (ev.eventName) {
      case "CallScheduled": {
        const c = describeCall(o, a.target as Address, a.data as Hex, feeds, names);
        const delay = Number(a.delay as bigint);
        const ready = blockTs !== null ? ` (${when((blockTs + delay) * 1000)})` : "";
        const runs = `Anyone can execute it after ${secs(delay)}${ready}; the Safe can cancel it until then.`;
        if (c.critical) {
          return words("error", {
            headline: c.inRecord ? `check a scheduled timelock operation: ${c.fn ?? "an unknown call"}` : "a timelock operation targets an address outside this box's record",
            what: `The timelock scheduled ${c.text}. ${c.note} ${runs}`.replace(/\s+/g, " "),
            users: c.effect,
            todo: `Cancel it from the Safe unless you know why it was scheduled: ${cancel(op)}`,
            links: [`operation ${op}`],
          });
        }
        return words("warn", {
          headline: `the timelock scheduled ${c.fn ?? "a call"}`,
          what: `It scheduled ${c.text}. ${c.note} ${runs}`.replace(/\s+/g, " "),
          users: c.effect,
          todo: `No action needed if you expected it; otherwise cancel it: ${cancel(op)}`,
          links: [`operation ${op}`],
        });
      }
      case "Cancelled":
        return words("info", { headline: "the Safe cancelled a timelock operation", what: `Operation ${short(op)} will not run.`, users: "Nothing changes for users.", todo: "No action needed.", links: [`operation ${op}`] });
      case "CallExecuted": {
        const c = describeCall(o, a.target as Address, a.data as Hex, feeds, names);
        if (!c.inRecord) {
          return words("warn", {
            headline: "the timelock ran a call on an address this box doesn't know",
            what: `It ran ${c.text}. That address is not in this box's deployment record.`,
            users: "The markets in this box's record are not touched.",
            todo: "Expected right after a redeploy, before this box has the new record: no action needed then. Otherwise open the transaction and check who scheduled the call (72 h earlier) and what that contract is.",
            links: [`operation ${op}`],
          });
        }
        return words("info", {
          headline: `the timelock ran ${c.fn ?? "a call"}`,
          what: `It ran ${c.text}, scheduled 72 h or more ago.`,
          users: c.effect.replace(/^Once it runs, /, "From now, ").replace("Users see no change until it runs.", "It is in effect now."),
          todo: "No action needed.",
          links: [`operation ${op}`],
        });
      }
      case "RoleGranted":
      case "RoleRevoked": {
        const granted = ev.eventName === "RoleGranted";
        const role = ROLE_NAMES[String(a.role).toLowerCase()] ?? `role ${short(String(a.role))}`;
        if (granted && grantedAtDeploy(role, getAddress(String(a.account)), getAddress(o.timelock), o.safe)) {
          return words("info", {
            headline: `the timelock granted the ${role} role to ${names.contract(String(a.account))}, as deployed`,
            what: `${names.contract(String(a.account))} can now ${ROLE_POWER[role]} on the timelock. The timelock's constructor grants this at the deploy.`,
            users: "The timelock governs every Sagitta contract: its roles decide who can change them.",
            todo: "No action needed.",
          });
        }
        return words("error", {
          headline: `the timelock ${granted ? "granted" : "revoked"} the ${role} role ${granted ? "to" : "from"} ${names.contract(String(a.account))}`,
          what: `${names.contract(String(a.account))} ${granted ? "can now" : "can no longer"} ${ROLE_POWER[role] ?? "act with that role"} on the timelock.`,
          users: "The timelock governs every Sagitta contract: its roles decide who can change them.",
          todo: "Expected at the deploy (the timelock's constructor grants four roles) or for a change you scheduled. Otherwise check the transaction now.",
        });
      }
      case "MinDelayChange":
        // Only the constructor starts from 0: every later delay change has the old delay above the chain's floor.
        if (BigInt(String(a.oldDuration)) === 0n) {
          return words("info", {
            headline: `the timelock's delay was set to ${secs(Number(a.newDuration))} at the deploy`,
            what: `Operations can run ${secs(Number(a.newDuration))} after they are scheduled.`,
            users: "That is how long anyone has to see and cancel a change before it runs.",
            todo: "No action needed.",
          });
        }
        return words("error", {
          headline: `the timelock's delay changed from ${secs(Number(a.oldDuration))} to ${secs(Number(a.newDuration))}`,
          what: `Operations scheduled from now can run ${secs(Number(a.newDuration))} after they are scheduled.`,
          users: "That is how long anyone has to see and cancel a change before it runs.",
          todo: "Expected only if you scheduled updateDelay yourself. Otherwise check the transaction now.",
        });
    }
    return null;
  }
  if (emitter === getAddress(o.safe)) {
    if (!SAFE_TOPICS.includes(topics[0])) return null;
    try {
      const ev = decodeEventLog({ abi: SAFE_EVENTS, data: l.data as Hex, topics }) as unknown as { eventName: string; args: Record<string, unknown> };
      const said = SAFE_WORDS[ev.eventName]?.(ev.args ?? {}, names) ?? ev.eventName;
      return words("error", {
        headline: `the governance Safe changed: ${said}`,
        what: `The Safe signs every timelock operation, so this changes who can govern Sagitta.`,
        users: "No pot, ticket or fee changes by itself.",
        todo: "Expected only if you made this change. Otherwise check the transaction now.",
        detail: `${ev.eventName}(${Object.entries(ev.args ?? {}).map(([k, v]) => `${k} ${String(v)}`).join(", ")})`,
      });
    } catch {
      return null;
    }
  }
  return null;
}
