// The $SAGITTA switch-on's Safe batch (core.md §7.2, the v4 design's §6.5): one timelock operation on the BurnVault,
// scheduleBatch([setToken (when the vault has no token yet), setPriceSource, setBurner, setMaxSpend]) under the salt
// lib/batch.ts checks, in the Safe Transaction Builder format `safe.ts batch` signs. scripts/sagitta-switch-on.ts writes
// it; scripts/staging/lib/batch.ts verifies every call on chain before the Ledger is asked.
//
// The salt is opSalt("sagitta.burn.switchOn", payloads, bump): the bump is the first, from 0, whose operation the
// timelock has not done (switchOnSalt), so the same switch-on run again after an earlier one executed gets a fresh salt.

import { houseStage, parseHouseToken } from "@sagitta/config";
import { encodeFunctionData, getAddress, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { BURN_VAULT_CALLS, OP_TAGS, opSalt, opSaltFor, SCHEDULE_ABI, type BatchReads, type OpState } from "../staging/lib/batch";
import { eth } from "./house";

/**
 * The switch-on's look at the record on disk before it sends anything: it accepts no record, a record without a token,
 * and one that holds this same token (the token-only step's, or an earlier switch-on's, whose market it keeps); it
 * refuses one that holds another token. Throws (with why) on that, or on a malformed record. (Robinhood Chain's
 * switch-on; on Elysium the deploy's launch setup starts the burn, and lib/token-launch.ts checks the coin's pool.)
 */
export function switchOnPrior(prev: unknown, ca: Address): { readonly note: string; readonly market?: Address } {
  const token = getAddress(ca);
  if (prev === null || prev === undefined) return { note: "no sagitta.json yet" };
  const was = parseHouseToken(prev);
  if (was.token === null) return { note: "sagitta.json holds no token yet" };
  if (getAddress(was.token) !== token) throw new Error(`sagitta.json already holds another token, ${getAddress(was.token)}: the switch-on of ${token} would overwrite it. Check the CA; if the record is wrong, fix it on a branch first`);
  if (houseStage(was) === "token") return { note: "sagitta.json holds this token alone (the launch-day step): the switch-on adds its modules" };
  return { note: "sagitta.json holds this token from an earlier switch-on: the new record replaces its modules", ...(was.market ? { market: getAddress(was.market) } : {}) };
}

export type SwitchOn = {
  /** Omitted when the BurnVault already holds this token (setToken is one-way). */
  readonly token?: Address;
  readonly priceSource: Address;
  readonly burner: Address;
  readonly maxSpend: bigint;
};

/** The BurnVault calls, in the order the batch runs them. */
export function switchOnPayloads(s: SwitchOn): Hex[] {
  const call = (functionName: "setToken" | "setPriceSource" | "setBurner" | "setMaxSpend", arg: Address | bigint) =>
    encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName, args: [arg] } as never) as Hex;
  return [
    ...(s.token ? [call("setToken", getAddress(s.token))] : []),
    call("setPriceSource", getAddress(s.priceSource)),
    call("setBurner", getAddress(s.burner)),
    call("setMaxSpend", s.maxSpend),
  ];
}

/** The salt's bump the writer takes, with the operation's id and state: the first bump the timelock has not done. */
export function switchOnSalt(burnVault: Address, payloads: readonly Hex[], opState: BatchReads["opState"]): Promise<{ salt: Hex; bump: number; id: Hex; state: OpState }> {
  return opSaltFor(OP_TAGS.switchOn, { batch: true, target: getAddress(burnVault), payloads }, opState);
}

/** The timelock's scheduleBatch call for them, under the salt at `bump` (switchOnSalt's). */
export function switchOnSchedule(burnVault: Address, payloads: readonly Hex[], delay: bigint, bump = 0): Hex {
  return encodeFunctionData({
    abi: SCHEDULE_ABI,
    functionName: "scheduleBatch",
    args: [payloads.map(() => getAddress(burnVault)), payloads.map(() => 0n), [...payloads], zeroHash, opSalt(OP_TAGS.switchOn, payloads, bump), delay],
  });
}

/** The Safe Transaction Builder file: one transaction, to the timelock, dated (safe.ts signs only a recent one). */
export function switchOnBatchJson(o: { chainId: number; timelock: Address; burnVault: Address; delay: bigint; s: SwitchOn; symbol: string; createdAt: number; bump?: number }): string {
  const payloads = switchOnPayloads(o.s);
  const doc = {
    version: "1.0",
    chainId: String(o.chainId),
    createdAt: o.createdAt,
    meta: {
      name: `Sagitta: switch on the burn of ${o.symbol}`,
      description: `scheduleBatch on the BurnVault: ${o.s.token ? "setToken, " : ""}setPriceSource, setBurner, setMaxSpend(${eth(o.s.maxSpend)}); check and sign with scripts/staging/safe.ts batch`,
    },
    transactions: [{ to: getAddress(o.timelock), value: "0", data: switchOnSchedule(o.burnVault, payloads, o.delay, o.bump ?? 0), contractMethod: null, contractInputsValues: null }],
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Elysium's new burner batch (scripts/sagitta-new-burner.ts): the same scheduleBatch under the same salt rule, without
 * setToken (the launch setup set the token), in HYPE. lib/batch.ts checks it as "a new burner".
 */
export function newBurnerBatchJson(o: { chainId: number; timelock: Address; burnVault: Address; delay: bigint; priceSource: Address; burner: Address; maxSpend: bigint; symbol: string; createdAt: number; bump?: number }): string {
  const payloads = switchOnPayloads({ priceSource: o.priceSource, burner: o.burner, maxSpend: o.maxSpend });
  const doc = {
    version: "1.0",
    chainId: String(o.chainId),
    createdAt: o.createdAt,
    meta: {
      name: `Sagitta: a new burner for ${o.symbol}`,
      description: `scheduleBatch on the BurnVault: setPriceSource ${getAddress(o.priceSource)}, setBurner ${getAddress(o.burner)}, setMaxSpend(${eth(o.maxSpend).replace(/ ETH$/, " HYPE")}); check and sign with scripts/staging/safe.ts batch`,
    },
    transactions: [{ to: getAddress(o.timelock), value: "0", data: switchOnSchedule(o.burnVault, payloads, o.delay, o.bump ?? 0), contractMethod: null, contractInputsValues: null }],
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

// ───────────────────────────── a later maxSpend change (C3a verify-f2 VF2-3) ─────────────────────────────
// One timelock operation on the BurnVault: schedule(setMaxSpend(m)) under opSalt("sagitta.burn.setMaxSpend", [payload],
// bump), which `safe.ts batch` checks against the locked depth (lib/batch.ts). scripts/sagitta-max-spend.ts writes it.

/** BurnVault.setMaxSpend(m). */
export function maxSpendPayload(maxSpend: bigint): Hex {
  return encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: "setMaxSpend", args: [maxSpend] });
}

/** The salt's bump the writer takes, with the operation's id and state: the first bump the timelock has not done. */
export function maxSpendSalt(burnVault: Address, maxSpend: bigint, opState: BatchReads["opState"]): Promise<{ salt: Hex; bump: number; id: Hex; state: OpState }> {
  return opSaltFor(OP_TAGS.setMaxSpend, { batch: false, target: getAddress(burnVault), payloads: [maxSpendPayload(maxSpend)] }, opState);
}

/** The Safe Transaction Builder file: one transaction, to the timelock, dated (safe.ts signs only a recent one). */
export function maxSpendBatchJson(o: { chainId: number; timelock: Address; burnVault: Address; delay: bigint; maxSpend: bigint; symbol: string; createdAt: number; bump?: number; unit?: "ETH" | "HYPE" }): string {
  const payload = maxSpendPayload(o.maxSpend);
  const data = encodeFunctionData({
    abi: SCHEDULE_ABI,
    functionName: "schedule",
    args: [getAddress(o.burnVault), 0n, payload, zeroHash, opSalt(OP_TAGS.setMaxSpend, [payload], o.bump ?? 0), o.delay],
  });
  const doc = {
    version: "1.0",
    chainId: String(o.chainId),
    createdAt: o.createdAt,
    meta: {
      name: `Sagitta: set the burn's maxSpend of ${o.symbol} to ${o.unit === "HYPE" ? eth(o.maxSpend).replace(/ ETH$/, " HYPE") : eth(o.maxSpend)}`,
      description: "schedule on the BurnVault: setMaxSpend; check and sign with scripts/staging/safe.ts batch",
    },
    transactions: [{ to: getAddress(o.timelock), value: "0", data, contractMethod: null, contractInputsValues: null }],
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

// ───────────────────────────── the emergency stop (C3a verify-f3 VF3-2) ─────────────────────────────
// One timelock operation on the BurnVault: schedule(setBurner(0)) under opSalt("sagitta.burn.stop", [payload], bump),
// which `safe.ts batch` checks (lib/batch.ts burnStop); scripts/sagitta-burn-stop.ts writes it. Every buyAndBurn then
// reverts NoBurner until a switch-on batch names a burner again.

/** BurnVault.setBurner(address(0)). */
export function burnStopPayload(): Hex {
  return encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: "setBurner", args: [zeroAddress] });
}

/** The salt's bump the writer takes, with the operation's id and state: the first bump the timelock has not done. */
export function burnStopSalt(burnVault: Address, opState: BatchReads["opState"]): Promise<{ salt: Hex; bump: number; id: Hex; state: OpState }> {
  return opSaltFor(OP_TAGS.burnStop, { batch: false, target: getAddress(burnVault), payloads: [burnStopPayload()] }, opState);
}

/** The Safe Transaction Builder file: one transaction, to the timelock, dated (safe.ts signs only a recent one). */
export function burnStopBatchJson(o: { chainId: number; timelock: Address; burnVault: Address; delay: bigint; symbol: string; createdAt: number; bump?: number }): string {
  const payload = burnStopPayload();
  const data = encodeFunctionData({
    abi: SCHEDULE_ABI,
    functionName: "schedule",
    args: [getAddress(o.burnVault), 0n, payload, zeroHash, opSalt(OP_TAGS.burnStop, [payload], o.bump ?? 0), o.delay],
  });
  const doc = {
    version: "1.0",
    chainId: String(o.chainId),
    createdAt: o.createdAt,
    meta: {
      name: `Sagitta: stop the burn of ${o.symbol}`,
      description: "schedule on the BurnVault: setBurner(0); check and sign with scripts/staging/safe.ts batch",
    },
    transactions: [{ to: getAddress(o.timelock), value: "0", data, contractMethod: null, contractInputsValues: null }],
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}
