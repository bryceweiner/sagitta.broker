// The burn lane (design §6.1, §6.3, §7.3; core.md §11.1 chore 4): the four grid readings each window's burn needs, and
// buyAndBurn inside the window: BurnVault's windowed v4 burn.
//
// BurnVault burns at most once per 600 s window, only in its first 10 s (now % 600 < 10) and 60 s after the last burn;
// the V4BurnPrice floor needs the proven readings of grid(k) = k·600 − 1 and the three grid seconds before it. Each burn
// first credits the poster of each of those readings not yet paid the vault's gridFee() (fixed at deploy; owner,
// 2026-11-08), then spends min(5% of the free balance, maxSpend), the free balance being what the vault holds less the
// grid fees it owes (previewSpend); a burn that would spend less than it credits reverts whole (NothingToSpend), its
// credits with it. So:
// - a burn is planned while previewSpend is at least the burn threshold, max(BURN_MIN_ETH, BURN_FEE_MULTIPLE × the
//   grid fee): five fees cover the worst case, a first burn after a pause that credits four (which also leave the
//   free balance, 5% of them off the spend), so a planned burn never reverts NothingToSpend for its own readings;
// - while a burn is planned, the lane posts each grid second as its window opens (the second is over once a block of
//   the window exists; on a quiet chain it sends a no-op first so one does), naming the keeper as the reading's poster,
//   so the burn that uses it credits this box's keeper the grid fee. Posting starts four windows before the first burn
//   it can make and runs continuously while burning every window; with no burn planned it posts nothing, since a
//   reading no burn uses within its four windows is never paid;
// - inside a window whose four grid readings are proven, with the cooldown over and no burn yet in it, it estimates and
//   sends buyAndBurn, in its own transaction. A refused estimate is never sent: Partial, or on a Montra pool its hook's
//   PartialFillRejected (maxSpend above what the locked depth carries inside the 15 bp cap, or the price pushed up
//   before the burn: the window is skipped) warns, Stale (a grid reading missing) is noted, NothingToSpend (the free
//   balance can't cover the readings' fees) is noted.
// - buyAndBurn is priced at the lane's ceiling (PROVER_MAX_FEE_GWEI, 1 gwei on Elysium: twice its 0.5 gwei floor) and
//   never lifted, so while the base fee is above that ceiling no burn can land: the lane then posts no grid second (a
//   reading no burn uses within its four windows is never paid) and tries no burn, and resumes once the base fee is back
//   under it;
// - each buyAndBurn's gas, from its receipt, counts toward the grid's budget and the prover's net, as its grid posts do.
// The standby (KEEPER_ROLE=standby) posts a grid second only if it is still unposted STANDBY_BURN_DELAY_MS (4-6 s) into
// the window, under its own key, and burns only if the window still has no burn then, and says so.
// Grid posts go through the prover's fetch-and-post (prover.ts: proof.ts, postProof, the shared signer) and are logged
// in proof_target as kind "grid", so prove-watch warns when one is missed (burns blocked for 40 minutes). Their gas is
// under the prover's net-spend cap (shared; while it holds, a grid second goes out only if its fee covers its cost) and
// the grid's own budget, both net of the grid fees credited (keeper/spend.ts, prover-fees reads GridFeeCredited). A grid
// second still unposted at tau + 60 s may be lifted like a prover post (keeper/lift.ts), within the same net cap.
//
// burn-claim, every 10 minutes and away from the windows: owed(keeper) claimed to the keeper with claim(keeper), once
// it is worth the claim's ~57k gas as a transaction (CLAIM_WORTH times its cost at the gas price now). Each box claims
// its own key's.
//
// burn-depth, hourly, in a lane of its own, on Elysium's house pool, a Montra launch: the pool the vault's price source
// proves must be the house token's Montra pool (montraPoolKey) and one Montra's hook (MONTRA.hook) knows. Its locked
// HYPE depth, Montra's seed at the higher of the live sqrtP and the proven one (@sagitta/sdk house.ts montraDepth: a live
// value only lowers it), is weighed against the vault's maxSpend: above 0.15% of the depth (capped by the vault's own
// ceiling) it warns and names the setMaxSpend to draft; the depth is kept in kv ("burn.depth") for the governance alert
// on a scheduled setMaxSpend. Before the pool's first buy the price sits at the seed's upper tick with no active
// liquidity, as every Montra pool opens; the first buy, a burn's too, crosses into the seed at once, so the seed's depth
// is weighed there and the note says so. With the price outside the seed no burn fits the cap: it says so, and never
// suggests a maxSpend of 0. It also reads the hook's buy fee on the pool (currentBuyFeeRate) against what the burner
// allows for (its skimBps, read when it was built): a higher fee makes burns fall short of minOut, so it warns.

import { type PoolKey } from "@sagitta/config";
import { MONTRA } from "@sagitta/config/elysium";
import {
  BURN_OPEN_S,
  BURN_PERIOD_S,
  burnGrid,
  burnVaultAbi,
  buyFeeBps,
  decodeV4Slot0,
  depthSqrtP,
  HOUSE_ABI,
  MONTRA_HOOK_ABI,
  montraDepth,
  montraPoolKey,
  montraSpendRule,
  montraSpendSuggestion,
  poolId,
  v4BurnerAbi,
  v4Slots,
  v4StateRootsAbi,
  type SagittaDeployment,
} from "@sagitta/sdk";
import { encodeFunctionData, formatEther, type Address, type Hex } from "viem";
import type { DelayRange } from "../config";
import { type AlertText, clock, eth, plainError } from "../alerts/format";
import { errorMessage } from "../log";
import type { Chore, ChoreContext } from "./loop";
import type { FeeLift } from "./lift";
import { applyReadings, countCost, fetchAndPost, type PostSpend, ProverState, saveLog, sendNoop } from "./prover";
import { SpendCap } from "./spend";
import type { ProverChain, VaultState } from "./v4chain";

export const BURN_LANE = "burn";
/**
 * A burn is planned only while the next spend is at least this many grid fees: the most one burn credits is four, and
 * those leave the free balance first (5% of them off the spend), so five keeps spend ≥ credits in every case.
 */
export const BURN_FEE_MULTIPLE = 5n;
/** A claim is sent once owed(keeper) is at least this many times its cost at the gas price now. */
export const CLAIM_WORTH = 20n;
/**
 * About what claim(keeper) costs as a transaction, the least its cost is weighed at: BurnVault.claim's 35,939 gas (a
 * cold owed slot cleared, totalOwed lowered, one ETH send; contracts/snapshots/BurnVault.json) plus the 21,000 every
 * transaction pays.
 */
export const CLAIM_GAS = 57_000n;
/** How often burn-claim looks. */
export const CLAIM_EVERY_MS = 600_000;
const PERIOD = Number(BURN_PERIOD_S);
const OPEN = Number(BURN_OPEN_S);
/** A grid second is posted within this many seconds of its window opening (its proof window is 120 s). */
const GRID_POST_S = 110;
/** The vault's state serves this long between reads outside the windows. */
const VAULT_TTL_MS = 60_000;
/** A no-op is sent when no block of the window exists this many seconds into it (blocks come only with transactions). */
const QUIET_AFTER_S = 2;
/** The base fee serves this long between reads while the lane has a grid second or a burn to weigh. */
const BASE_FEE_TTL_MS = 5_000;
/**
 * The lane's ceiling when none is given: PROVER_MAX_FEE_GWEI's Elysium default, 1 gwei (docs/params-elysium.md), since
 * Robinhood Chain's 0.5 gwei equals Elysium's base-fee floor and no grid post or burn would ever clear it.
 */
export const DEFAULT_MAX_FEE = 1_000_000_000n;
/** Montra's hook refuses a buy that would cross its price limit: PartialFillRejected(), inside v4's WrappedError. */
const PARTIAL_FILL_REJECTED = "a1b44d46";

export interface BurnOptions {
  deployment: SagittaDeployment & { readonly stateRoots?: Address };
  burnVault: Address;
  chain: (ctx: ChoreContext) => ProverChain;
  keeper: Address;
  role: "primary" | "standby";
  standbyMs: DelayRange;
  /** The least next spend worth a burn (BURN_MIN_ETH); the threshold is the larger of it and BURN_FEE_MULTIPLE grid fees. */
  minWei: bigint;
  /** The house token's market, for the grid post's summary (postProof names a market). */
  houseMarket?: Address | null;
  random?: () => number;
  /** The box has a deep archive (Pinax) for a grid proof past the public reach. */
  deep?: boolean;
  /** The grid posts' hourly budget, net of the grid fees credited to the keeper (BURN_GRID_SPEND_CAP_ETH). None: unbudgeted. */
  gridCapWei?: bigint | null;
  /** The prover's net-spend cap (PROVER_NET_SPEND_CAP_ETH), shared with the prover lane: grid posts are under it too. */
  netCap?: SpendCap | null;
  /** The lane's fee ceiling (PROVER_MAX_FEE_GWEI), for a late receipt's provisional count. */
  maxFeeWei?: bigint;
  /** The last-chance lift (keeper/lift.ts), shared with the prover: a grid second past tau + 60 s may be lifted. */
  lift?: FeeLift | null;
}

/**
 * A refused estimate's words, with its revert data when the node gave only that: Nitro answers a custom error as
 * "execution reverted" with the encoded error in the error's data (keeper/prover.ts isUnestimable reads it the same way).
 */
export function revertText(err: unknown): string {
  const data = (err as { data?: unknown } | null)?.data;
  const hex = typeof data === "string" ? data : typeof (data as { data?: unknown } | null)?.data === "string" ? String((data as { data: string }).data) : "";
  const text = errorMessage(err);
  return /^0x[0-9a-fA-F]+$/.test(hex) && !text.includes(hex) ? `${text} ${hex}` : text;
}

/** A refused estimate in words, from the revert's error name (or, for Montra's hook, its selector in the data). */
export function burnRefusal(why: string): { kind: "partial" | "stale" | "small" | "window" | "other"; text: string } {
  if (/Partial/.test(why) || why.toLowerCase().includes(PARTIAL_FILL_REJECTED)) return { kind: "partial", text: "Partial: the spend would move the price past the 15 bp cap (maxSpend above what the locked depth carries, or the price pushed up before the burn); the window is skipped" };
  if (/Stale/.test(why)) return { kind: "stale", text: "Stale: a grid reading this window needs is missing" };
  if (/NothingToSpend/.test(why)) return { kind: "small", text: "NothingToSpend: the vault's free balance (what it holds less the grid fees it owes) can't cover this burn's grid fees, or its spend would be less than them; the readings wait for a burn worth their fees" };
  if (/NotInWindow|Cooldown|TooSoon/.test(why)) return { kind: "window", text: "outside the window or within the cooldown" };
  return { kind: "other", text: why.slice(0, 200) };
}

const ZERO = "0x0000000000000000000000000000000000000000";
const switchedOn = (v: VaultState) => v.token !== ZERO && v.priceSource !== ZERO && v.burner !== ZERO;

/** The least previewSpend a burn is planned at: BURN_MIN_ETH, or BURN_FEE_MULTIPLE grid fees when that is more. */
export function burnThreshold(v: Pick<VaultState, "gridFee">, minWei: bigint): bigint {
  const fees = BURN_FEE_MULTIPLE * v.gridFee;
  return fees > minWei ? fees : minWei;
}

/**
 * A burn is planned for one of the four windows that can use grid(j) (windows j to j + 3): the next spend is at least
 * the threshold, and the cooldown allows a burn before the last of them closes.
 */
export function burnPlanned(v: Pick<VaultState, "previewSpend" | "gridFee" | "nextBurnWindow">, minWei: bigint, j: number): boolean {
  return v.previewSpend >= burnThreshold(v, minWei) && v.nextBurnWindow < (j + 3) * PERIOD + OPEN;
}

/** The burn chore (grid posts and buyAndBurn) and the hourly depth check. */
export function burnChores(o: BurnOptions): Chore[] {
  const state = new ProverState();
  const random = o.random ?? Math.random;
  const gridCap = o.gridCapWei ? new SpendCap("grid", o.gridCapWei) : null;
  const spend: PostSpend | undefined = gridCap || o.netCap ? { cap: gridCap, kind: "grid", net: o.netCap ?? null } : undefined;
  let vault: { at: number; v: VaultState; oracle: Address | null } | null = null;
  let baseFee: { at: number; wei: bigint | null } | null = null;
  const ceiling = o.maxFeeWei ?? DEFAULT_MAX_FEE;
  /** The base fee (eth_gasPrice: Nitro adds no tip), read at most every BASE_FEE_TTL_MS; null when it cannot be read. */
  const readBaseFee = async (ctx: ChoreContext, chain: ProverChain): Promise<bigint | null> => {
    if (baseFee && ctx.now() - baseFee.at < BASE_FEE_TTL_MS) return baseFee.wei;
    let wei: bigint | null = null;
    try {
      wei = await chain.gasPrice();
    } catch (err) {
      ctx.log.debug("burn: the base fee could not be read", { err: errorMessage(err) });
    }
    baseFee = { at: ctx.now(), wei };
    return wei;
  };
  const noops = new Set<number>();
  const burnsTried = new Set<number>();
  const told = new Map<string, number>();
  const once = (ctx: ChoreContext, key: string, level: "warn" | "info" | "error", a: AlertText, everyMs = 6 * 3_600_000) => {
    const last = told.get(key) ?? 0;
    if (ctx.now() - last < everyMs) return;
    told.set(key, ctx.now());
    ctx.alerts[level](a);
  };
  const BURN_USERS = "No pot, ticket or user fee changes: the burn spends only the platform's fees.";

  const burn: Chore = {
    name: "burn",
    lane: BURN_LANE,
    sends: true,
    timeoutMs: 15_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      const wall = ctx.now();
      const nowS = Math.floor(wall / 1000);
      const j = Math.floor(nowS / PERIOD);
      const phase = nowS % PERIOD;
      const grid = Number(burnGrid(BigInt(j)));
      const nearWindow = phase < GRID_POST_S || phase >= PERIOD - 2;
      const openGrid = [...state.targets.values()].some((t) => t.outcome === null);
      if (!vault || wall - vault.at >= VAULT_TTL_MS || (phase < OPEN + 2 && wall - vault.at >= 1_000)) {
        const r = await chain.vault(o.burnVault, o.keeper);
        vault = { at: wall, v: r.vault, oracle: r.oracle };
      }
      const v = vault.v;
      if (!switchedOn(v) || !vault.oracle) return { note: "the vault is not switched on (token, price source, burner)" };
      const threshold = burnThreshold(v, o.minWei);
      const active = burnPlanned(v, o.minWei, j);
      if (!active && !openGrid) return { note: `next spend ${formatEther(v.previewSpend)} HYPE of the free balance, below the burn threshold ${formatEther(threshold)} (BURN_MIN, or ${BURN_FEE_MULTIPLE} grid fees): no burn planned, no grid posts` };
      if (!nearWindow && !openGrid) return { note: `waiting for window ${j + 1} (in ${PERIOD - phase} s)` };
      const oracle = vault.oracle;
      const delayS = o.role === "standby" ? (o.standbyMs[0] + (o.standbyMs[1] - o.standbyMs[0]) * random()) / 1000 : 0;
      // 0. the burn goes out at the lane's ceiling and is never lifted: while the base fee is above it no burn can land,
      // so the lane posts no grid second for one (it would expire unpaid) and tries no burn
      const base = await readBaseFee(ctx, chain);
      const blocked = base !== null && base > ceiling;
      // 1. this window's grid second, while burning is on and its window opened less than GRID_POST_S ago
      // (its fee: the vault's grid fee, credited to the keeper when a burn uses it, which the net cap weighs)
      if (active && phase < GRID_POST_S && !blocked) state.want({ oracle, tau: grid, kind: "grid", market: o.houseMarket ?? null, fee: v.gridFee, now: wall, actAt: o.role === "standby" ? Math.round((j * PERIOD + delayS) * 1000) : 0 });
      const open = [...state.targets.values()].filter((t) => t.outcome === null);
      const snap = await chain.snapshot([], open.map((t) => ({ oracle: t.oracle, tau: t.tau })), [...new Set(open.map((t) => t.tau))]);
      applyReadings(state, snap, o.keeper, wall);
      const notes: string[] = [];
      if (blocked) {
        notes.push(`the base fee ${base} wei is above the burn's ceiling ${ceiling} wei: no grid post, no burn`);
        for (const t of state.targets.values()) if (t.outcome === null && t.postedAt === null) Object.assign(t, { error: `held: the base fee ${base} wei is above the burn's ceiling ${ceiling} wei, so no burn could use it`, dirty: true });
      } else {
        // 2. a quiet chain: no block of the window yet, so the grid second is not over; a no-op makes one
        const want = state.targets.get(`${oracle}:${grid}`);
        if (want && want.outcome === null && snap.clock.ts < j * PERIOD && phase >= QUIET_AFTER_S && !noops.has(j) && wall >= want.actAt) {
          noops.add(j);
          notes.push(`no-op ${await sendNoop(ctx, chain, o.keeper, `a no-op so a block of window ${j} exists (grid second ${grid})`, "grid", o.maxFeeWei)}`);
        }
        // 3. post the grid seconds whose proofs are in hand
        const r = await fetchAndPost(ctx, { chain, deployment: o.deployment, keeper: o.keeper, role: o.role, order: "time", deep: o.deep ?? false, ...(spend ? { spend } : {}), ...(o.maxFeeWei ? { maxFeeWei: o.maxFeeWei } : {}), lift: o.lift ?? null }, state, snap);
        if (r.sent) notes.push(`posted grid ${grid}`);
        if (r.errors.length) notes.push(`errors: ${r.errors.slice(0, 2).join("; ")}`);
      }
      saveLog(ctx.db, state, o.role);
      // 4. the burn: inside the window, its four readings proven, the cooldown over, no burn in it yet
      if (!blocked && active && phase < OPEN && v.lastBurnAt < j * PERIOD && !burnsTried.has(j) && phase >= delayS) {
        const taus = [0, 1, 2, 3].map((i) => Number(burnGrid(BigInt(j - i))));
        const readings = await chain.readingsOf(oracle, taus);
        const missing = taus.filter((t) => readings.get(t)?.status !== 1);
        if (missing.length) notes.push(`burn waits: grid ${missing.join(", ")} not proven`);
        else {
          // read again: another caller may have burned in this window already
          const fresh = await chain.vault(o.burnVault, o.keeper);
          vault = { at: ctx.now(), v: fresh.vault, oracle: fresh.oracle };
          if (fresh.vault.lastBurnAt >= j * PERIOD) notes.push(`window ${j} already burned`);
          else if (fresh.vault.nextBurnWindow > nowS) notes.push(`cooldown: the vault opens at ${fresh.vault.nextBurnWindow}`);
          else if (fresh.vault.previewSpend < burnThreshold(fresh.vault, o.minWei)) notes.push("the next spend fell below the burn threshold");
          else {
            burnsTried.add(j);
            const data = encodeFunctionData({ abi: burnVaultAbi, functionName: "buyAndBurn" }) as Hex;
            try {
              const gas = ((await chain.estimateGas(o.keeper, { to: o.burnVault, data, value: 0n })) * 125n) / 100n;
              const sub = await ctx.submit({ label: `buyAndBurn in window ${j} (${formatEther(fresh.vault.previewSpend)} HYPE)`, to: o.burnVault, data, value: 0n, gas });
              notes.push(`burn ${sub.first.status}`);
              const names = ctx.alerts.names;
              const first = sub.first;
              // the burn's gas is the grid's: in the grid's budget and the net, from its receipt (a reverted one's too)
              const burnHash = first.status === "submitted" || first.status === "sent" ? first.hash : null;
              if (burnHash) void sub.done.then((d) => countCost(ctx, chain, "grid", burnHash, d.status === "sent" ? gas * ceiling : null));
              if (o.role === "standby" && first.status === "submitted") {
                ctx.alerts.warn({
                  headline: `the standby burned in the ${clock(j * PERIOD)} window`,
                  what: `The keeper box had not burned ${phase} s into the window, so this box (the standby) did.`,
                  users: BURN_USERS,
                  todo: "Check the keeper box: its Healthchecks show which part is down or late.",
                  links: [names.explorer.tx(first.hash) ? `tx ${names.explorer.tx(first.hash)}` : null],
                });
              }
              void sub.done.then((d) => {
                if (d.status === "rejected") {
                  ctx.alerts.warn({
                    headline: `the burn in the ${clock(j * PERIOD)} window failed`,
                    what: `${burnRefusal(d.reason).text}.`,
                    users: `${BURN_USERS} The next window tries again.`,
                    todo: "No action needed unless it repeats.",
                    links: [first.status === "submitted" && names.explorer.tx(first.hash) ? `tx ${names.explorer.tx(first.hash)}` : null],
                    detail: d.reason,
                  });
                }
              });
            } catch (err) {
              const why = burnRefusal(revertText(err));
              notes.push(`burn refused: ${why.kind}`);
              if (why.kind === "partial")
                once(ctx, `partial.${Math.floor(j / 6)}`, "warn", {
                  headline: `the burn skips the ${clock(j * PERIOD)} window: it would move the price too far`,
                  what: `${why.text}.`,
                  users: BURN_USERS,
                  todo: "Check maxSpend against the locked depth (the hourly depth check alerts when maxSpend is above it).",
                  detail: errorMessage(err),
                }, 3_600_000);
              else if (why.kind === "small") notes.push(why.text);
              else if (why.kind === "other")
                once(ctx, `other.${j}`, "warn", {
                  headline: `the burn skips the ${clock(j * PERIOD)} window: the vault refuses it`,
                  what: `Its buyAndBurn would revert: ${plainError(why.text)}.`,
                  users: BURN_USERS,
                  todo: "No action needed unless it repeats; then read the detail line.",
                  detail: why.text,
                }, 600_000);
            }
          }
        }
      }
      for (const k of [...burnsTried]) if (k < j - 2) burnsTried.delete(k);
      for (const k of [...noops]) if (k < j - 2) noops.delete(k);
      return { note: [`window ${j}${phase < OPEN ? " open" : ""}`, `next spend ${formatEther(v.previewSpend)} HYPE`, ...(v.owed > 0n ? [`owed ${formatEther(v.owed)} HYPE of grid fees`] : []), ...notes].join(", ") };
    },
  };

  const claim: Chore = {
    name: "burn-claim",
    lane: BURN_LANE,
    sends: true,
    everyMs: CLAIM_EVERY_MS,
    timeoutMs: 30_000,
    async run(ctx) {
      const phase = Math.floor(ctx.now() / 1000) % PERIOD;
      // never beside a window's grid post or burn
      if (phase < GRID_POST_S || phase >= PERIOD - 2) return { note: "near a burn window: later", nextInMs: (GRID_POST_S - Math.min(phase, GRID_POST_S) + 1) * 1000 };
      const chain = o.chain(ctx);
      const { vault: v } = await chain.vault(o.burnVault, o.keeper);
      if (v.owed === 0n) return { note: "the vault owes the keeper no grid fees" };
      const data = encodeFunctionData({ abi: burnVaultAbi, functionName: "claim", args: [o.keeper] }) as Hex;
      let gas: bigint;
      try {
        gas = ((await chain.estimateGas(o.keeper, { to: o.burnVault, data, value: 0n })) * 125n) / 100n;
      } catch (err) {
        const why = errorMessage(err).slice(0, 200);
        once(ctx, "claim.refused", "warn", {
          headline: `the keeper cannot claim its ${eth(v.owed)} of grid fees from the BurnVault`,
          what: `The claim would revert: ${plainError(why)}. It is tried again every 10 minutes.`,
          users: "No user is affected: these are the keeper's own fees for posting burn prices.",
          todo: "No action needed unless it repeats for hours.",
          detail: why,
        });
        return { note: `claim refused: ${why}` };
      }
      const cost = (gas > CLAIM_GAS ? gas : CLAIM_GAS) * (await chain.gasPrice());
      if (v.owed < CLAIM_WORTH * cost) return { note: `owed ${formatEther(v.owed)} HYPE of grid fees: not yet worth a claim (about ${formatEther(cost)} HYPE at the gas price now)` };
      const sub = await ctx.submit({ label: `claim ${formatEther(v.owed)} HYPE of grid fees from the BurnVault`, to: o.burnVault, data, value: 0n, gas });
      const first = sub.first;
      // the claim's gas is the grid's: in the net and the grid's budget, like its posts
      if (first.status === "submitted") void sub.done.then((d) => countCost(ctx, chain, "grid", first.hash, d.status === "sent" ? gas * ceiling : null));
      void sub.done.then((d) => {
        if (d.status === "rejected") {
          ctx.alerts.warn({
            headline: "the keeper's claim of its grid fees failed",
            what: `The claim was refused: ${plainError(d.reason)}. It is tried again later.`,
            users: "No user is affected: these are the keeper's own fees for posting burn prices.",
            todo: "No action needed unless it repeats.",
            detail: d.reason,
          });
        }
      });
      vault = null; // the next burn round reads owed again
      return { note: `claim ${formatEther(v.owed)} HYPE of grid fees: ${first.status}` };
    },
  };

  const depth: Chore = {
    name: "burn-depth",
    everyMs: 3_600_000,
    timeoutMs: 60_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      const { vault: v, oracle } = await chain.vault(o.burnVault);
      if (!switchedOn(v) || !oracle) return { note: "the vault is not switched on" };
      const key: PoolKey = await chain.poolKey(oracle);
      const id = poolId(key);
      // the pool key from Montra's hook: the house token's launch shape, on MONTRA.hook, which knows that very pool
      const read = <T>(address: Address, functionName: string, args: readonly unknown[] = []) => chain.readContract<T>(address, HOUSE_ABI, functionName, args);
      const readMontra = <T>(address: Address, functionName: string, args: readonly unknown[] = []) => chain.readContract<T>(address, MONTRA_HOOK_ABI, functionName, args);
      const settle = async <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
      const known = await settle(readMontra<PoolKey>(MONTRA.hook, "poolKey", [id]));
      if (id !== poolId(montraPoolKey(v.token)) || known === null || poolId(known) !== id) {
        once(ctx, `depth.pool.${id}`, "warn", {
          headline: "the burn's pool is not the house token's Montra launch",
          what: `The vault's price source proves pool ${id}, which is not (native HYPE, ${v.token}) on Montra's hook ${MONTRA.hook}, or the hook does not know it. The depth and fee checks cannot read it.`,
          users: BURN_USERS,
          todo: "Check the vault's price source and burner against the house token's Montra pool.",
        });
        return { note: "the burn's pool is not the house token's Montra launch: no depth check" };
      }
      const stateRoots = o.deployment.stateRoots;
      if (!stateRoots) return { note: "no V4StateRoots in the deployment: no depth check" };
      const pm = await chain.readContract<Address>(stateRoots, v4StateRootsAbi, "poolManager");
      const live = await settle(readMontra<Hex>(pm, "extsload", [v4Slots(id).slot0]).then((w) => decodeV4Slot0(BigInt(w)).sqrtPriceX96));
      const newest = await settle(read<readonly [boolean, number, number, bigint]>(oracle, "newest").then((x) => (x[0] ? x[3] : null)));
      const fresh = await settle(read<bigint>(v.priceSource, "freshSqrtP"));
      // the fee read: the buy fee Montra's hook charges now, against what the burner allowed for when it was built
      const pips = await settle(readMontra<bigint>(MONTRA.hook, "currentBuyFeeRate", [id]));
      const skim = await settle(chain.readContract<bigint>(v.burner, v4BurnerAbi, "skimBps"));
      const notes: string[] = [];
      if (pips !== null && skim !== null) {
        notes.push(`buy fee ${Number(pips) / 1e4}%, burner allows ${Number(skim) / 100}%`);
        if (buyFeeBps(pips) > skim) {
          once(ctx, `fee.${pips}`, "warn", {
            headline: `Montra's buy fee on the house pool (${Number(pips) / 1e4}%) is above what the burner allows for (${Number(skim) / 100}%)`,
            what: "The burner's minimum output was set from the fee when it was built. With a higher fee, burns can fall short of it and revert, so windows are skipped.",
            users: BURN_USERS,
            todo: "If the fee stays up, build a burner for the new fee and name it through the timelock (setBurner).",
          });
        }
      }
      const sp = depthSqrtP({ live, proven: [newest, fresh] });
      if (sp === null) return { note: ["no proven price to value the locked depth at", ...notes].join(", ") };
      const d = await montraDepth(readMontra, pm, key, sp);
      const ceiling = v.ceiling > 0n ? v.ceiling : v.maxSpend;
      const rule = montraSpendRule(d.depthWei, ceiling);
      const suggestion = montraSpendSuggestion(d.depthWei, ceiling);
      ctx.kv.setJson("burn.depth", { at: ctx.now(), depthWei: d.depthWei.toString(), rule: rule.toString(), suggestion: suggestion.toString(), maxSpend: v.maxSpend.toString(), atTop: d.atTop });
      // where the price sits: inside the seed; at its upper tick (a new pool before its first buy, no active liquidity,
      // whose first buy crosses into the seed at once: the seed is weighed); or outside it, where no burn fits the cap
      const where = d.inRange ? "inside its seed position" : d.atTop ? "at the top of its seed position, where every Montra pool opens: no buy has moved the price into it yet, and the first buy, a burn's too, crosses into the seed at once, so the seed's depth is weighed" : "outside its seed position";
      if (d.atTop) notes.push("the price sits at the top of the seed (no buy yet): the seed's depth is weighed");
      if (rule === 0n) {
        once(ctx, `depth.outside.${id}`, "warn", {
          headline: "the house pool's price is outside its seed: no burn fits the 15 bp cap",
          what: `The house token's Montra pool trades ${where}, so a burn meets none of its locked depth. Every burn is refused at the 15 bp cap and skips its window until the price is back in the seed.`,
          users: BURN_USERS,
          todo: "No change is needed while it lasts: each skipped window keeps the vault's HYPE for later. If it lasts, stop burns through the timelock (setBurner(0)).",
        });
        return { note: [`the price is outside the seed: no burn fits the cap (maxSpend ${formatEther(v.maxSpend)} HYPE)`, ...notes].join(", ") };
      }
      if (v.maxSpend > rule) {
        once(ctx, `depth.${rule}`, "warn", {
          headline: `the burn's maxSpend (${eth(v.maxSpend)}) is above what the pool's depth carries`,
          what: `${eth(d.depthWei)} is locked in the house token's Montra pool, which trades ${where}; that depth allows ${eth(rule)} a burn (0.15%). Burns above that are refused at the 15 bp cap and skip their window.`,
          users: BURN_USERS,
          todo: `Lower maxSpend through the timelock (setMaxSpend; ${eth(suggestion)} suggested, 0.12% of the depth).`,
        });
        return { note: [`maxSpend above the depth rule (${formatEther(rule)} HYPE)`, ...notes].join(", ") };
      }
      return { note: [`depth ${formatEther(d.depthWei)} HYPE, rule ${formatEther(rule)} HYPE, maxSpend ${formatEther(v.maxSpend)} HYPE`, ...notes].join(", ") };
    },
  };
  return [burn, depth, claim];
}
