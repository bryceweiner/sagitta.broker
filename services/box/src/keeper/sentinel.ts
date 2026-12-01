// The sentinel (docs/decisions.md, "Signers"): a hot key on the keeper box, set as the SignerSet's `sentinel` through
// the timelock, with exactly two powers there: remove a price signer (SignerSet.removeSigner) and pause new mints
// (SignerSet.pause, forwarded to the Registry, whose guardian the SignerSet is: everywhere, one market, or since memecoins
// every market on one feed, Scope.Feed, the brake the watchdog uses for a bad pool round in market mode). It cannot
// touch funds, and exits always work under both. Its key (sentinel.key, its own systemd credential) is neither the price
// signer's nor the keeper's: it pays its own few fees from a small float. The watchdog fires it on any round that does
// not recompute. Under DRY_RUN it logs what it would send. Only the timelock unpauses (on the Registry) or adds a signer
// back.
//
// Every fire reports what happened (`Fired`), and callers act on it: `sent` and `in-effect` (the chain already shows it:
// the signer is not active, the scope already paused) mean the brake holds; `dry-run` that it was only logged; `no-key`
// (this box holds no sentinel key: the API box) and `failed` (the send was refused, failed or could not be paid for)
// that it did NOT fire, and the caller pages so the guardian acts from the Ledger, and tries again on its next run.
// Nothing but a dry run is remembered: each live fire reads the chain first, so a signer re-added later is removed again.

import { registryAbi, signerSetAbi } from "@sagitta/sdk";
import { type Address, decodeFunctionResult, encodeFunctionData, type Hex, pad } from "viem";
import type { Alerts } from "../alerts/alerts";
import { type AlertText, eth } from "../alerts/format";
import { errorMessage, type Logger } from "../log";
import type { Chore, ChoreContext, Signer, TxIntent } from "./loop";

/**
 * IRegistry.Scope: Global 0, Version 1, Market 2, Feed 3 (every market on a feed id, those listed while it holds
 * included: the watchdog's brake for a bad pool round when ELYSIUM_WATCHDOG_PAUSE is `market`, since anyone may list
 * another market on a pool feed).
 */
export const SCOPE = { global: 0, market: 2, feed: 3 } as const;
export type PauseScope = keyof typeof SCOPE;

/** A pause's target: zero everywhere, a market as its address in the low 20 bytes, a feed as its feed id. */
export const pauseTarget = (scope: PauseScope, target?: Address | Hex): Hex =>
  scope === "market" && target ? pad(target as Address, { size: 32 }) : scope === "feed" && target ? (pad(target as Hex, { size: 32 }) as Hex) : pad("0x00", { size: 32 });

/** Gas for one sentinel send (removeSigner or pause through the SignerSet, with headroom). */
export const SENTINEL_GAS = 150_000n;

/** What the sentinel reads before a fire (whether its effect already holds); `call` is an eth_call. */
export interface SentinelReads {
  call(to: Address, data: Hex, signal: AbortSignal): Promise<Hex>;
}

export interface SentinelOptions {
  /** The sentinel's own sender (a KeySigner over sentinel.key), or null: no key on this box. */
  readonly sender: Signer | null;
  /** The sentinel's address, or null. */
  readonly address: Address | null;
  readonly signerSet: Address;
  readonly dryRun: boolean;
  readonly log: Logger;
  readonly alerts: Alerts;
  /** Reads the chain before a fire (a removal or pause already in effect is not sent again). Optional in tests. */
  readonly reads?: SentinelReads;
  /** The tip a fire pays (Elysium orders by priority fee: a fire must land). */
  readonly tipWei?: bigint;
}

/** What the sentinel did, or would do in a dry run. */
export type Fired = { status: "sent"; hash: string } | { status: "in-effect" } | { status: "dry-run" } | { status: "no-key" } | { status: "failed"; reason: string };

/** Whether a fire holds the brake (or, in a dry run, would): sent, already in effect, or logged as a dry run. */
export const held = (f: Fired): boolean => f.status === "sent" || f.status === "in-effect" || f.status === "dry-run";

/** A fire in words, for alerts: what happened, and for a fire that did not happen, why. */
export function firedWords(f: Fired): string {
  switch (f.status) {
    case "sent":
      return `sent (${f.hash})`;
    case "in-effect":
      return "already in effect on chain";
    case "dry-run":
      return "logged only (DRY_RUN)";
    case "no-key":
      return "NOT sent: this box holds no sentinel key";
    case "failed":
      return `NOT sent: ${f.reason}`;
  }
}

type What = { scope?: PauseScope; market?: Address | Hex; signer?: Address };

export class Sentinel {
  readonly #o: SentinelOptions;
  /** Dry-run fires already logged, by label (a dry run logs each once per process). */
  readonly #logged = new Set<string>();
  /** Fires in flight, by label: two chores asking at once share one send. */
  readonly #inFlight = new Map<string, Promise<Fired>>();

  constructor(o: SentinelOptions) {
    this.#o = o;
  }

  get address(): Address | null {
    return this.#o.address;
  }

  #data(kind: "pause" | "remove", what: What): Hex {
    if (kind === "remove") return encodeFunctionData({ abi: signerSetAbi, functionName: "removeSigner", args: [what.signer!] });
    const scope = what.scope ?? "global";
    return encodeFunctionData({ abi: signerSetAbi, functionName: "pause", args: [SCOPE[scope], pauseTarget(scope, what.market)] });
  }

  /** Whether the chain already shows the effect (a read that fails says no: the fire goes ahead and its own check decides). */
  async #inEffect(kind: "pause" | "remove", what: What): Promise<boolean> {
    const reads = this.#o.reads;
    if (!reads) return false;
    const signal = AbortSignal.timeout(15_000);
    try {
      if (kind === "remove") {
        const out = await reads.call(this.#o.signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "isSigner", args: [what.signer!] }), signal);
        return !decodeFunctionResult({ abi: signerSetAbi, functionName: "isSigner", data: out });
      }
      const registry = decodeFunctionResult({ abi: signerSetAbi, functionName: "registry", data: await reads.call(this.#o.signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "registry" }), signal) });
      const scope = what.scope ?? "global";
      const out = await reads.call(registry, encodeFunctionData({ abi: registryAbi, functionName: "paused", args: [SCOPE[scope], pauseTarget(scope, what.market)] }), signal);
      return decodeFunctionResult({ abi: registryAbi, functionName: "paused", data: out });
    } catch {
      return false;
    }
  }

  async #fire(reason: string, label: string, kind: "pause" | "remove", what: What): Promise<Fired> {
    const o = this.#o;
    if (o.dryRun) {
      if (!this.#logged.has(label)) o.log.warn(`DRY sentinel ${label}`, { reason });
      this.#logged.add(label);
      return { status: "dry-run" };
    }
    const running = this.#inFlight.get(label);
    if (running) return running;
    const go = (async (): Promise<Fired> => {
      if (await this.#inEffect(kind, what)) return { status: "in-effect" };
      if (!o.sender || !o.address) {
        o.log.error(`sentinel ${label}: NOT fired, no sentinel key on this box`, { reason });
        return { status: "no-key" };
      }
      const intent: TxIntent = { label: `sentinel ${label}`, to: o.signerSet, data: this.#data(kind, what), gas: SENTINEL_GAS, mustLand: true, ...(o.tipWei ? { tipWei: o.tipWei } : {}) };
      try {
        return { status: "sent", hash: await o.sender.send(intent, AbortSignal.timeout(90_000)) };
      } catch (err) {
        o.log.error(`sentinel ${label}: NOT fired`, { reason, err: errorMessage(err) });
        return { status: "failed", reason: errorMessage(err) };
      }
    })();
    this.#inFlight.set(label, go);
    try {
      return await go;
    } finally {
      this.#inFlight.delete(label);
    }
  }

  /** Removes a price signer at once (only the timelock adds it back). */
  async removeSigner(signer: Address, reason: string): Promise<Fired> {
    return this.#fire(reason, `remove signer ${signer}`, "remove", { signer });
  }

  /** Pauses new mints: everywhere, on one market, or on every market of one feed id (only the timelock unpauses). */
  async pause(scope: PauseScope, reason: string, target?: Address | Hex): Promise<Fired> {
    return this.#fire(reason, scope === "market" ? `pause market ${target}` : scope === "feed" ? `pause feed ${target}` : "pause every market", "pause", { scope, ...(target ? { market: target } : {}) });
  }
}

/** The sentinel's low-float line: a fifth of its 0.05 HYPE funding (docs/owner-checklist.md), about 11 fires at 3 gwei. */
export const SENTINEL_LOW_WEI = 10n ** 16n;
/** How often the keeper box reads the SignerSet's sentinel and the sentinel key's balance. */
export const SENTINEL_WATCH_MS = 10 * 60_000;
/** A problem the sentinel watch found pages again at most this often while it lasts. */
const SENTINEL_ALERT_EVERY_MS = 6 * 60 * 60_000;

/**
 * The keeper box's watch over its own sentinel key, before any fire needs it: the SignerSet must name this key as its
 * sentinel (else every removeSigner and pause it sends reverts, OnlyRemover or OnlyGuardianOrSentinel), the key must
 * hold the float its fires are paid from (SENTINEL_LOW_WEI by default), and the record's Registry must still take the
 * SignerSet's pauses: the SignerSet bound to it (registry()) and named its guardian (guardian()). Every pause the
 * sentinel or the Ledger's guardian sends reaches the Registry as the SignerSet's, Registry.pause takes only its
 * guardian and the timelock, and the timelock may name another guardian, or none (Registry.setGuardian). Each problem
 * pages at most every 6 hours while it lasts, and says once when it is gone. Only a box with a sentinel key runs it.
 */
export function sentinelWatchChore(o: { signerSet: Address; registry: Address; address: Address; minWei?: bigint }): Chore {
  const minWei = o.minWei ?? SENTINEL_LOW_WEI;
  /** Pages `alert` while `bad` holds (at most every 6 h), and `resolved` once when it no longer does. */
  const track = (ctx: ChoreContext, key: string, bad: boolean, alert: AlertText, resolved: Pick<AlertText, "headline" | "users">) => {
    if (bad) {
      if (ctx.now() - Number(ctx.kv.get(`alert.${key}.at`) ?? 0) < SENTINEL_ALERT_EVERY_MS) return;
      ctx.kv.set(`alert.${key}.at`, String(ctx.now()));
      ctx.kv.set(`alert.${key}.on`, "1");
      ctx.alerts.error(alert);
    } else if (ctx.kv.get(`alert.${key}.on`) === "1") {
      ctx.kv.set(`alert.${key}.on`, "0");
      ctx.kv.set(`alert.${key}.at`, "0");
      ctx.alerts.resolved(resolved);
    }
  };
  return {
    name: "sentinel-watch",
    everyMs: SENTINEL_WATCH_MS,
    timeoutMs: 15_000,
    async run(ctx) {
      const call = (to: Address, data: Hex) => ctx.rpc.call<Hex>("eth_call", [{ to, data }, "latest"], { signal: ctx.signal });
      const [word, raw, boundWord, guardianWord] = await Promise.all([
        call(o.signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "sentinel" })),
        ctx.rpc.call<string>("eth_getBalance", [o.address, "latest"], { signal: ctx.signal }),
        call(o.signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "registry" })),
        call(o.registry, encodeFunctionData({ abi: registryAbi, functionName: "guardian" })),
      ]);
      const named = decodeFunctionResult({ abi: signerSetAbi, functionName: "sentinel", data: word });
      const ours = named.toLowerCase() === o.address.toLowerCase();
      const wei = BigInt(raw);
      const bound = decodeFunctionResult({ abi: signerSetAbi, functionName: "registry", data: boundWord });
      const guardian = decodeFunctionResult({ abi: registryAbi, functionName: "guardian", data: guardianWord });
      const boundHere = bound.toLowerCase() === o.registry.toLowerCase();
      const guarded = guardian.toLowerCase() === o.signerSet.toLowerCase();
      track(
        ctx,
        "sentinel-key",
        !ours,
        {
          headline: "this box's sentinel key is not the SignerSet's sentinel",
          what: `The SignerSet ${o.signerSet} names ${named} as its sentinel; this box's sentinel.key is ${o.address}. Every signer removal and pause the watchdog or the stock watch fires would revert.`,
          users: "None until a round does not recompute: then new mints stay open while the guardian acts from the Ledger.",
          todo: `Put the deploy's sentinel key on this box (deploy.sh keys prints its address), or have the timelock name this one: SignerSet.setSentinel(${o.address}).`,
        },
        { headline: "this box's sentinel key is the SignerSet's sentinel again", users: "Its fires hold again." },
      );
      track(
        ctx,
        "sentinel-balance",
        wei < minWei,
        {
          headline: `the sentinel's key is low: ${eth(wei)} left`,
          what: `Its balance is below the ${eth(minWei)} line. It pays its own fires (a signer removal and a pause, each with a ${SENTINEL_GAS.toLocaleString("en-US")}-gas budget); a fire it cannot pay for is not sent.`,
          users: "None until a round does not recompute: then a fire may fail, and new mints stay open while the guardian acts from the Ledger.",
          todo: `Top it up (the funding table in docs/owner-checklist.md gives the sentinel its float): ${o.address}`,
        },
        { headline: `the sentinel's key is topped up: ${eth(wei)}`, users: "Its fires are covered again." },
      );
      track(
        ctx,
        "sentinel-pause",
        !(boundHere && guarded),
        {
          headline: "the Registry does not take the SignerSet's pauses",
          what: `${boundHere ? "" : `The SignerSet ${o.signerSet} is bound to ${bound}, not the record's Registry ${o.registry}. `}${guarded ? "" : `The Registry ${o.registry} names ${guardian} as its guardian, not the SignerSet ${o.signerSet}. `}Every pause the watchdog, the stock watch or the Ledger's guardian sends goes through the SignerSet, so each would revert; a signer removal still works.`,
          users: "None until a round does not recompute or a stock token fails its checks: then new mints stay open until the timelock pauses them.",
          todo: guarded
            ? "Check the deployment record: the SignerSet is bound to its Registry once, at the deploy."
            : `Unless the timelock meant it, have it name the SignerSet again: Registry.setGuardian(${o.signerSet}), scheduled with safe.ts op schedule.`,
        },
        { headline: "the Registry takes the SignerSet's pauses again", users: "The sentinel's and the guardian's pauses hold again." },
      );
      return { note: `${ours ? "the SignerSet's sentinel" : `NOT the SignerSet's sentinel (it names ${named})`}, ${eth(wei)} on its key${boundHere && guarded ? "" : "; the Registry does NOT take the SignerSet's pauses"}` };
    },
  };
}
