// The words of the build -> sign -> send flow, and the success line per action. Mints and redeems are tickets that fill
// at the next reading, so their lines say so. Dropped: the Vercel analytics `track` calls (the app decides what to
// measure), and "Sweep" and "Collect from" (curve upkeep, gone with the curves). Added: Execute, List, Retire (the v2
// core has no warm-up to activate and no toucher contract to call), and Convert (a side's epoch rolls, and its old
// tokens move into the current epoch at their epoch's rate). Dropped (owner, 2026-11-09): Park and Unpark.
// The lines are ours (owner, 2026-11-07: keep the tone, not the verbiage). Two labels are renamed: the poke button is
// "Settle up" and the tip button "Top up the pots". The calls behind them (`poke`, `donate`) are unchanged.
import type { Side } from "./voice";

/** What the toast says while a transaction is on its way. */
export const SEND = {
  connect: "Connect a wallet first.",
  preparing: "Preparing the transaction…",
  wallet: "Over to your wallet: sign to send.",
  inFlight: "Sent. Waiting for the sequencer to include it…",
} as const;

/** The labels the app's buttons pass to its send flow; doneCopy() keys on their first words. */
export const ACTIONS = {
  buy: (side: Side) => `Buy ${side}`,
  exit: (side: Side) => `Exit ${side}`,
  cashOut: (side: Side) => `Cash out ${side}`,
  convert: (side: Side, epoch = 0) => `Convert ${side} epoch ${epoch}`,
  collect: "Collect",
  settleUp: "Settle up",
  execute: "Execute",
  tip: "Top up the pots",
  list: "List it",
  retire: "Retire",
  burn: "Burn",
  emptyBurner: "Empty the burner",
  prove: "Post price proof",
} as const;

const DONE: readonly [RegExp, string][] = [
  [/^Buy/, "Arrow loosed. Your shares price at the next reading."],
  [/^(Sell|Exit)/, "Exit booked for the next reading. Live to aim another day."],
  [/^Cash out/, "Cash-out booked: the pot pays you at the next reading."],
  [/^Convert/, "Converted. Same stake, this epoch's shares."],
  [/^(Collect|Claim)/, "Collected. It's in your wallet now."],
  [/^Empty the burner/, "Burner emptied. Its HYPE is on the way to you."],
  [/^Settle up/, "Settled. The losing pot has paid the winner."],
  [/^Execute/, "Executed at NAV. The bounty's yours."],
  [/^Top up/, "Topped up. Deeper pots, bigger swings."],
  [/^Burn/, "Burned. Fewer tokens in circulation now."],
  [/^List/, "Listed. The first commit on the empty side earns the biggest multiple."],
  [/^Retire/, "Retired. It freezes at the next reading, and every holder can still cash out."],
  [/^Post price proof/, "Proof posted. The tickets waiting on that second can fill now."],
];

/** The success line for an action label (the toast's body once the transaction lands). */
export function doneCopy(label: string): string {
  for (const [re, line] of DONE) if (re.test(label)) return line;
  return "Confirmed.";
}

/** A button label's analytics label: its first three words. */
export const shortLabel = (label: string) => label.split(" ").slice(0, 3).join(" ");
