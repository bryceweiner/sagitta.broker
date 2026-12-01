// The treasury sweep and the standby top-up (owner, 2026-11-09). New code.
//
// The keeper box's key earns executor bounties and proof fees (each market's owed) and grid fees (the BurnVault's owed).
// The system is not run for profit, but what this key holds beyond what it needs to run belongs in the treasury Safe,
// and the API box's standby key earns almost nothing. So one chore, on the keeper box only (never the standby, never on
// staging unless KEEPER_SWEEP_ENABLED=1, and never while DRY_RUN is on, where it only logs what it would send), runs
// every hour:
// 1. the top-up first: while the API box's keeper (KEEPER_PEER_ADDRESS on this box) holds less than
//    KEEPER_TOPUP_LOW_ETH (0.5 HYPE on this line), it sends it enough to reach KEEPER_TOPUP_TARGET_ETH (1 HYPE), at
//    most once a day, and only while this key keeps at least that target and its own warning line
//    (KEEPER_MIN_BALANCE_ETH) after it;
// 2. then the sweep, at most once a day: when this key's balance and what it can claim come to at least the float
//    (KEEPER_SWEEP_FLOAT_ETH, 2.5 HYPE) plus KEEPER_SWEEP_MIN_ETH (0.25 HYPE, so dust is never swept), it claims its
//    own owed bounties, proof fees and grid fees first (each claim worth twice its gas), waits for their receipts,
//    reads its balance again and sends what is above the float to the treasury: TREASURY_SAFE when set, else the
//    deployment record's governance Safe. The float is the HYPE meant for operations: the runbook sets it to what the
//    owner funds the box with, so a deposit is never swept back. The defaults are config.ts's (docs/params-elysium.md,
//    "Keeper settings"); the variables keep the Robinhood Chain code's _ETH names, and their amounts are HYPE here.
// The destination must have code and be the record's Safe or TREASURY_SAFE; anything else is refused and ops are told.
// Each top-up and sweep posts an "FYI:" with the amounts and an explorer link. The sends are plain HYPE transfers of
// this key's own balance: no contract's pot, escrow, owed or accrued ETH is touched (the claims pay this key what each
// contract already owes it, as the claim chores do).

import { burnVaultAbi, type SagittaDeployment, short, tx as build, txContext } from "@sagitta/sdk";
import { encodeFunctionData, formatEther, type Hex } from "viem";
import { eth, plainError } from "../alerts/format";
import { errorMessage } from "../log";
import type { BoundRpc } from "../rpc/logs";
import type { KeeperChain } from "./chain";
import type { Address, Chore, ChoreContext, Submission } from "./loop";

export const SWEEP_LANE = "treasury";
/** How often the chore looks; the top-up and the sweep each go at most once per SWEEP_EVERY_MS. */
export const SWEEP_CHECK_MS = 60 * 60_000;
export const SWEEP_EVERY_MS = 24 * 60 * 60_000;
/** A claim is made before the sweep once what it pays is at least this many times its gas at the price now. */
export const SWEEP_CLAIM_WORTH = 2n;
/** About what a claim costs as a transaction (Market.claim 29,968 or BurnVault.claim 35,939, plus 21,000 intrinsic gas). */
export const CLAIM_TX_GAS = 60_000n;
/** kv: when the last top-up and sweep went out. */
const KV_TOPUP = "treasury.topup.at";
const KV_SWEEP = "treasury.sweep.at";

/** A claim of the keeper's own owed, ready to send. */
export interface OwnClaim {
  label: string;
  to: Address;
  data: Hex;
  owed: bigint;
}

export interface SweepChain {
  balance(a: Address): Promise<bigint>;
  /** eth_getCode: "0x" for an account with no code. */
  code(a: Address): Promise<Hex>;
  gasPrice(): Promise<bigint>;
  /** eth_estimateGas from `from`; throws when it would revert. */
  estimateGas(from: Address, tx: { to: Address; data: Hex; value: bigint }): Promise<bigint>;
  /** What the keeper is owed and may claim: each market's owed(keeper) and the BurnVault's, those above 0. */
  claims(keeper: Address): Promise<OwnClaim[]>;
}

export interface SweepOptions {
  keeper: Address;
  /** The API box's keeper (KEEPER_PEER_ADDRESS on the keeper box); null: no top-up. */
  peer: Address | null;
  /** Where the sweep goes: TREASURY_SAFE, else the record's governance Safe; null: no destination (no sweep). */
  treasury: Address | null;
  /** The only addresses a sweep may go to: the record's Safe and TREASURY_SAFE. */
  allowed: readonly Address[];
  floatWei: bigint;
  minWei: bigint;
  topUpLowWei: bigint;
  topUpTargetWei: bigint;
  /** This key's own warning line (KEEPER_MIN_BALANCE_ETH): a top-up never takes it below that and the target. */
  keepWei: bigint;
  chain: (ctx: ChoreContext) => SweepChain;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** Why a sweep destination is refused, or null when it is the treasury Safe: one of the allowed addresses, with code. */
export function destinationProblem(to: Address | null, allowed: readonly Address[], code: Hex | null): string | null {
  if (!to) return "there is no treasury Safe to sweep to (no deployment record and no TREASURY_SAFE)";
  if (!allowed.some((a) => same(a, to))) return `${to} is neither the record's Safe nor TREASURY_SAFE`;
  if (code === null || code === "0x" || code.length <= 2) return `${to} has no code, so it is not a Safe`;
  return null;
}

/** The treasury chore: the standby's top-up, then the daily sweep. */
export function sweepChore(o: SweepOptions): Chore {
  // a dry run logs each action at most once a day too (in memory)
  const dryAt = new Map<string, number>();
  const told = new Map<string, number>();
  const once = (ctx: ChoreContext, key: string, everyMs: number, f: () => void) => {
    if (ctx.now() - (told.get(key) ?? -Infinity) < everyMs) return;
    told.set(key, ctx.now());
    f();
  };
  const due = (ctx: ChoreContext, key: string) => ctx.now() - Number(ctx.kv.get(key) ?? 0) >= SWEEP_EVERY_MS;
  const dryDue = (ctx: ChoreContext, key: string) => ctx.now() - (dryAt.get(key) ?? -Infinity) >= SWEEP_EVERY_MS;
  const links = (ctx: ChoreContext, hash: Hex | null, to: Address) => [
    hash && ctx.alerts.names.explorer.tx(hash) ? `tx ${ctx.alerts.names.explorer.tx(hash)}` : null,
    ctx.alerts.names.explorer.address(to) ? `to ${ctx.alerts.names.explorer.address(to)}` : null,
  ];
  /** Sends a plain transfer of this key's ETH: its hash and submission once broadcast, or why it was refused. */
  const transfer = async (ctx: ChoreContext, chain: SweepChain, label: string, to: Address, value: bigint): Promise<{ hash: Hex; sub: Submission } | { refused: string }> => {
    let gas: bigint;
    try {
      gas = ((await chain.estimateGas(o.keeper, { to, data: "0x", value })) * 125n) / 100n;
    } catch (err) {
      return { refused: `estimate: ${errorMessage(err).slice(0, 200)}` };
    }
    const sub = await ctx.submit({ label, to, data: "0x", value, gas });
    const f = sub.first;
    if (f.status === "submitted" || f.status === "sent") return { hash: f.hash, sub };
    return { refused: "reason" in f ? f.reason : f.status };
  };

  return {
    name: "treasury",
    lane: SWEEP_LANE,
    sends: true,
    everyMs: SWEEP_CHECK_MS,
    timeoutMs: 180_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      const notes: string[] = [];
      let bal = await chain.balance(o.keeper);

      // 1. the top-up: the standby first
      if (o.peer) {
        const peerBal = await chain.balance(o.peer);
        if (peerBal >= o.topUpLowWei) notes.push(`the API box's keeper holds ${formatEther(peerBal)} HYPE: no top-up`);
        else {
          const amount = o.topUpTargetWei - peerBal;
          const keep = max(o.keepWei, o.topUpTargetWei);
          const label = `top up the API box's keeper ${short(o.peer)} with ${formatEther(amount)} HYPE (it holds ${formatEther(peerBal)})`;
          if (bal - amount < keep) notes.push(`no top-up: this key holds ${formatEther(bal)} HYPE and keeps at least ${formatEther(keep)}`);
          else if (ctx.dryRun) {
            if (dryDue(ctx, "topup")) {
              dryAt.set("topup", ctx.now());
              ctx.log.info(`dry run: would ${label}`);
            }
            notes.push(`dry run: would top up ${formatEther(amount)} HYPE`);
            bal -= amount; // as if sent, for the sweep's estimate below
          } else if (!due(ctx, KV_TOPUP)) notes.push("a top-up already went out today");
          else {
            const t = await transfer(ctx, chain, label, o.peer, amount);
            if ("refused" in t) {
              notes.push(`top-up refused: ${t.refused}`);
              once(ctx, "topup.refused", 6 * 3_600_000, () =>
                ctx.alerts.warn({
                  headline: "the keeper box could not top up the API box's keeper",
                  what: `It tried to send ${eth(amount)} to the standby's key, which holds ${eth(peerBal)}: ${plainError(t.refused)}. It tries again within the hour.`,
                  users: "No user is affected yet: the standby only acts when the keeper box is late.",
                  todo: "Check the keeper box's balance; top the API box's keeper up by hand if this repeats.",
                  detail: t.refused,
                }),
              );
            } else {
              ctx.kv.set(KV_TOPUP, String(ctx.now()));
              // its receipt first, so the sweep below measures the balance after it
              const d = await t.sub.done;
              if (d.status === "rejected") {
                ctx.kv.set(KV_TOPUP, "0"); // tried again within the hour
                notes.push(`top-up failed: ${d.reason.slice(0, 80)}`);
              } else {
                notes.push(`topped up ${formatEther(amount)} HYPE`);
                ctx.alerts.info({
                  headline: `the keeper box topped up the API box's keeper with ${eth(amount)}`,
                  what: `The standby's key held ${eth(peerBal)}, below ${eth(o.topUpLowWei)} (KEEPER_TOPUP_LOW_ETH), so the keeper box sent it ${eth(amount)} to bring it to ${eth(o.topUpTargetWei)}.`,
                  users: "No user is affected: it moves the keepers' own gas money.",
                  todo: "No action needed.",
                  links: links(ctx, t.hash, o.peer!),
                });
              }
              bal = await chain.balance(o.keeper);
            }
          }
        }
      }

      // 2. the sweep: at most once a day, its destination checked first
      const dryRun = ctx.dryRun;
      if (!dryRun && !due(ctx, KV_SWEEP)) return { note: [...notes, "the sweep already went out today"].join("; ") };
      if (dryRun && !dryDue(ctx, "sweep")) return { note: [...notes, "dry run: the sweep was logged today"].join("; ") };
      const code = o.treasury ? await chain.code(o.treasury).catch(() => null) : null;
      const problem = destinationProblem(o.treasury, o.allowed, code);
      if (problem) {
        once(ctx, "sweep.destination", 24 * 3_600_000, () =>
          ctx.alerts.warn({
            headline: "the keeper box will not sweep to the treasury: the destination is refused",
            what: `${problem[0]!.toUpperCase()}${problem.slice(1)}. A sweep goes only to the deployment record's Safe or TREASURY_SAFE, and only to an address with code.`,
            users: "No user is affected: the keeper's earnings stay on its key.",
            todo: "Set ELYSIUM_TREASURY_SAFE in the Mac's .env to the treasury Safe (or unset it to use the record's Safe), then infra/box/deploy.sh env ely-keeper and deploy.sh ely-keeper (the box reads it as TREASURY_SAFE).",
          }),
        );
        return { note: [...notes, `no sweep: ${problem}`].join("; ") };
      }
      const to = o.treasury!;
      const price = await chain.gasPrice();
      const claims = (await chain.claims(o.keeper)).filter((c) => c.owed >= SWEEP_CLAIM_WORTH * CLAIM_TX_GAS * price);
      const claimable = claims.reduce((t, c) => t + c.owed, 0n);
      if (bal + claimable < o.floatWei + o.minWei) {
        return { note: [...notes, `no sweep: ${formatEther(bal)} HYPE held and ${formatEther(claimable)} HYPE to claim, under the float ${formatEther(o.floatWei)} plus the minimum ${formatEther(o.minWei)}`].join("; ") };
      }
      if (dryRun) {
        dryAt.set("sweep", ctx.now());
        const amount = bal + claimable - o.floatWei;
        ctx.log.info(`dry run: would claim ${claims.length} owed balance(s) (${formatEther(claimable)} HYPE), then sweep about ${formatEther(amount)} HYPE (the balance above the float ${formatEther(o.floatWei)}) to the treasury Safe ${to}`);
        return { note: [...notes, `dry run: would sweep about ${formatEther(amount)} HYPE to ${short(to)}`].join("; ") };
      }
      // the keeper's own claims first, their receipts awaited, so the sweep measures what they paid
      const subs: Submission[] = [];
      for (const c of claims) {
        let gas: bigint;
        try {
          gas = ((await chain.estimateGas(o.keeper, { to: c.to, data: c.data, value: 0n })) * 125n) / 100n;
        } catch (err) {
          notes.push(`${c.label} refused: ${errorMessage(err).slice(0, 80)}`);
          continue;
        }
        subs.push(await ctx.submit({ label: c.label, to: c.to, data: c.data, value: 0n, gas }));
      }
      const claimed = (await Promise.all(subs.map((s) => s.done))).filter((d) => d.status === "sent").length;
      if (subs.length) notes.push(`${claimed} of ${subs.length} claim(s) made`);
      bal = await chain.balance(o.keeper);
      const amount = bal - o.floatWei;
      if (amount < o.minWei) return { note: [...notes, `no sweep: ${formatEther(bal)} HYPE held, under the float ${formatEther(o.floatWei)} plus the minimum ${formatEther(o.minWei)}`].join("; ") };
      const t = await transfer(ctx, chain, `sweep ${formatEther(amount)} HYPE to the treasury Safe ${short(to)}`, to, amount);
      if ("refused" in t) {
        once(ctx, "sweep.refused", 6 * 3_600_000, () =>
          ctx.alerts.warn({
            headline: "the keeper box's sweep to the treasury was refused",
            what: `It tried to send ${eth(amount)} to the treasury Safe: ${plainError(t.refused)}. It tries again within the hour.`,
            users: "No user is affected: the keeper's earnings stay on its key.",
            todo: "No action needed unless it repeats; then read the detail line.",
            detail: t.refused,
          }),
        );
        return { note: [...notes, `sweep refused: ${t.refused}`].join("; ") };
      }
      ctx.kv.set(KV_SWEEP, String(ctx.now()));
      const hash = t.hash;
      void t.sub.done.then((d) => {
        if (d.status === "rejected") {
          ctx.kv.set(KV_SWEEP, "0"); // tried again within the hour
          ctx.alerts.warn({
            headline: "the keeper box's sweep to the treasury failed",
            what: `Its transfer of ${eth(amount)} to the treasury Safe did not go through: ${plainError(d.reason)}. It tries again within the hour.`,
            users: "No user is affected: the keeper's earnings stay on its key.",
            todo: "No action needed unless it repeats.",
            links: links(ctx, hash, to),
            detail: d.reason,
          });
          return;
        }
        ctx.alerts.info({
          headline: `the keeper box swept ${eth(amount)} to the treasury`,
          what: `After claiming its fees it held ${eth(bal)}, above its float of ${eth(o.floatWei)} (KEEPER_SWEEP_FLOAT_ETH), so it sent the rest to the treasury Safe ${to}.`,
          users: "No user is affected: these are the keeper's own earnings.",
          todo: "No action needed.",
          links: links(ctx, hash, to),
        });
      });
      return { note: [...notes, `swept ${formatEther(amount)} HYPE to ${short(to)}`].join("; ") };
    },
  };
}

/** The sweep's chain on the box: plain RPC reads, and the keeper's owed from every market (the market chores' reads) and the BurnVault. */
export function liveSweepChain(o: { rpc: BoundRpc; signal?: AbortSignal; keeperChain: KeeperChain; markets: readonly Address[]; deployment: SagittaDeployment; burnVault: Address | null }): SweepChain {
  const opts = o.signal ? { signal: o.signal } : {};
  const txc = txContext(o.deployment);
  return {
    async balance(a) {
      return BigInt(await o.rpc.call<string>("eth_getBalance", [a, "latest"], opts));
    },
    async code(a) {
      return await o.rpc.call<Hex>("eth_getCode", [a, "latest"], opts);
    },
    async gasPrice() {
      return BigInt(await o.rpc.call<string>("eth_gasPrice", [], opts));
    },
    async estimateGas(from, tx) {
      return BigInt(await o.rpc.call<string>("eth_estimateGas", [{ from, to: tx.to, data: tx.data, value: `0x${tx.value.toString(16)}` }], opts));
    },
    async claims(keeper) {
      const out: OwnClaim[] = [];
      if (o.markets.length) {
        const owed = await o.keeperChain.owed(o.markets, keeper);
        for (const m of o.markets) {
          const w = owed.get(m) ?? 0n;
          if (w > 0n) {
            const t = build.claim(txc, { market: m, to: keeper });
            out.push({ label: `claim ${formatEther(w)} HYPE from ${short(m)} before the sweep`, to: t.to, data: t.data, owed: w });
          }
        }
      }
      if (o.burnVault) {
        const data = encodeFunctionData({ abi: burnVaultAbi, functionName: "owed", args: [keeper] });
        const raw = await o.rpc.call<Hex>("eth_call", [{ to: o.burnVault, data }, "latest"], opts);
        const w = raw && raw !== "0x" ? BigInt(raw) : 0n;
        if (w > 0n) out.push({ label: `claim ${formatEther(w)} HYPE of grid fees from the BurnVault before the sweep`, to: o.burnVault, data: encodeFunctionData({ abi: burnVaultAbi, functionName: "claim", args: [keeper] }), owed: w });
      }
      return out;
    },
  };
}
