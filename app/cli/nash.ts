// nash.mjs: a player for sagitta.broker, written for volume. It keeps nash.mjs's seats, flags and decision lines:
// exits first, then the empty side, then keeper work. What changes with the market:
// - The pay fraction is the exponential keep factor: a losing pot keeps (1+d)^-L of itself on a move d (L = 100), so
//   it pays f = 1 - (1+d)^-L.
// - The commit delay. A buy or sell is a ticket that fills at the first reading after its commit, so the move the
//   market has pending now (`pending` in /api/markets) lands before the ticket fills. Every decision reads the pots as
//   they will be after that move: an entry joins the projected pots, and an exit cannot dodge a move already pending.
//   No spot-vs-TWAP view is kept (that gap is the pending move); the move size per reading comes from
//   the market's own applied readings.
// Dropped: the park seat and its flags (the vaults are cut, owner 2026-11-09), the creator seat and its flags (it needs
// the listing flow), --max-owed (no curves to be owed), and NASH_RPC (SAGITTA_RPC serves both CLIs).
// New here: the API answers 2 calls a minute without an API key, and a pass makes 2 (1 with --no-keeper), the upkeep
// list last so a wait for it never holds up an exit. A --loop closer than that budget allows is refused with the reason
// and the way to a free key. The API only lists the markets: the wallet's HYPE, holdings, waiting tickets and unclaimed
// HYPE, which size every trade, are read on chain (markets the Registry confirms), so a lagging or wrong API can neither
// hide a holding nor double an entry; an entry made in the last few minutes also blocks a second one on that market
// while the chain catches up. --min-push (a pool's depth) and --lost (a v4 ticket's forfeit) apply only to the pool and
// v4 markets Elysium never lists: still read, but the usage text leaves them out, as NASH.md does.

import { FORFEIT_BPS, marketAbi, read, readAccount, readAll, readTickets, tx, type MarketView, type UnsignedTx } from "@sagitta/sdk";
import type { MarketSnapshot } from "@sagitta/api-types";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAddress, parseEther, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { api, connect, ctxOf, die, emit, envOf, fmt, FREE_CALLS_PER_MIN, guarded, KEY_CALLS_PER_MIN, keySource, loadKey, num, parseArgs, proofFeeNow, send, sleep, stateDir, views, type Args, type Chain, type Env } from "./lib";

export const USAGE = `nash.mjs: an automated Sagitta player that favours volume. It shares sagitta.mjs's key, RPC and checks.

Usage
  node nash.mjs                       a single pass that only reports what it would trade, with its reasons
  node nash.mjs --live                a single pass that trades
  node nash.mjs --loop 300 --live     a pass every 300 seconds, until interrupted

Each pass runs three jobs in order: exits, then the smaller pot, then upkeep (executing due tickets, applying
readings that are ready, collecting unclaimed HYPE).

Options (amounts in HYPE, times in minutes)
  --bank 2.5          most HYPE this script keeps at risk
  --clip 0.1          size of one entry
  --max-pos 0.4       most HYPE in a single side of a market
  --ratio 2           pot gap needed to enter
  --target 1.5        gap to leave after entering (strict)
  --min-opp 0.0025    smallest opposing pot worth taking on
  --edge 0.05         lowest EV per HYPE (strict)
  --hold-min 25       rotation exit after this many minutes
  --hold-max 720      forced exit after this many minutes
  --take 0.5          profit exit, as a fraction of cost
  --stop 0.6          loss exit, as a fraction of cost
  --keeper-max 8      upkeep transactions per pass
  --no-keeper         skip upkeep
  --adopt             also manage holdings opened elsewhere
  --no-volume         strict sizing and the --edge floor
  --move 0.002        floor for the expected move per reading
  --loop 0            seconds between passes; 0 runs once

API calls: 2 a pass (1 with --no-keeper); the wallet's balance, holdings and tickets are read on chain. Without an API key
the API answers ${FREE_CALLS_PER_MIN} a minute, so a --loop under 60 seconds (30 with --no-keeper) needs a free key:
node sagitta.mjs key, with the same wallet.

Settings
  NASH_KEY            key file or key (falls back to SAGITTA_KEY, then ~/.sagitta/key.json)
  NASH_API            API base (falls back to SAGITTA_API, then https://api.sagitta.broker)
  SAGITTA_API_KEY     an API key or a file holding one (~/.sagitta/api-key, where sagitta.mjs key writes it)
  SAGITTA_RPC, SAGITTA_CHAIN, SAGITTA_REGISTRY, SAGITTA_MAX_GWEI: as for sagitta.mjs

Output: the reasoning on stderr (and in nash.log beside the key), one JSON object per pass on stdout.`;

const BOOL = ["live", "no-keeper", "adopt", "no-volume"];
const DUST = 0.001; // a bag worth less is not worth a transaction
/** minMint's default (docs/params-elysium.md): an entry's floor when the chain's own mint gate was not read. */
const MIN_ENTRY = 0.05;
const RESERVE = 0.05; // HYPE kept for gas
const FEE = 0.04;
const FEE_RT = 2 * FEE;
/** What a v4 ticket whose own price goes unproven gives up besides its proof fee: 2% of its principal (Market.FORFEIT_BPS). */
const FORFEIT = Number(FORFEIT_BPS) / 10_000;

export interface Params {
  bank: number;
  clip: number;
  maxPos: number;
  ratio: number;
  target: number;
  minOpp: number;
  edge: number;
  holdMin: number;
  holdMax: number;
  take: number;
  stop: number;
  keeper: boolean;
  keeperMax: number;
  adopt: boolean;
  volume: boolean;
  minPush: number;
  move: number;
  /** The chance a v4 ticket's own price goes unproven, so it pays the forfeit (the EV's forfeit term). */
  lost: number;
}

const chance = (q: number) => (q >= 0 && q <= 1 ? q : die("--lost is a chance between 0 and 1"));

export function params(a: Args): Params {
  return {
    bank: num(a, "bank", 2.5),
    clip: num(a, "clip", 0.1),
    maxPos: num(a, "max-pos", 0.4),
    ratio: num(a, "ratio", 2),
    target: num(a, "target", 1.5),
    minOpp: num(a, "min-opp", 0.0025),
    edge: num(a, "edge", 0.05),
    holdMin: num(a, "hold-min", 25),
    holdMax: num(a, "hold-max", 720),
    take: num(a, "take", 0.5),
    stop: num(a, "stop", 0.6),
    keeper: !a.flags.has("no-keeper"),
    keeperMax: num(a, "keeper-max", 8),
    adopt: a.flags.has("adopt"),
    volume: !a.flags.has("no-volume"),
    minPush: num(a, "min-push", 13),
    move: num(a, "move", 0.002),
    lost: chance(num(a, "lost", 0.01)),
  };
}

// ───────────── the math ─────────────

/** What a losing pot pays on a move d (fraction): 1 − (1+|d|)^−L, the keep factor's complement. 1% → 63%, 5% → 99%. */
export const payFrac = (d: number, L = 100) => 1 - Math.pow(1 + Math.abs(d), -L);

/** The pots once the pending move lands (it lands before any ticket committed now fills). */
export function projected(m: Pick<MarketSnapshot, "up" | "down" | "pending">): [number, number] {
  const pots: [number, number] = [m.up.pot_hype, m.down.pot_hype];
  if (m.pending && m.pending.amount_hype > 0) {
    const payer = m.pending.pays === "DOWN" ? 1 : 0;
    const pay = Math.min(m.pending.amount_hype, pots[payer]);
    pots[payer] -= pay;
    pots[payer === 1 ? 0 : 1] += pay;
  }
  return pots;
}

/** The typical move per reading: the median |Δ| of the last 30 applied readings, at least `floor`. */
export function typicalMove(series: readonly (readonly [number, number])[], floor: number): number {
  const xs = series.slice(-31);
  const d: number[] = [];
  for (let i = 1; i < xs.length; i++) if (xs[i - 1]![1] > 0 && xs[i]![1] > 0) d.push(Math.abs(xs[i]![1] / xs[i - 1]![1] - 1));
  if (!d.length) return floor;
  d.sort((a, b) => a - b);
  return Math.max(floor, d[Math.floor(d.length / 2)]!);
}

/** A v4 market's costs on a round trip: its proof fee (HYPE, paid on the buy and again on the sell) and `lost`, the chance a ticket's own price goes unproven. */
export interface V4Costs {
  readonly proofFee: number;
  readonly lost: number;
}

/**
 * EV per HYPE of `s` HYPE into a side with `mine` in its pot against `theirs`, on a move of `d`, won with probability
 * `pWin`: p·f·theirs·share − (1−p)·f·ours − 8%·s, ours being the 96% that lands in the pot. On a v4 market it also pays
 * the proof fee twice (the buy sends it on top, the sell as its value) and, for each of the two tickets with chance
 * `lost`, the forfeit's 2% of its principal (the buy's s, the sell's ours): − 2·fee − lost·2%·(s + ours).
 */
export function ev(s: number, mine: number, theirs: number, pWin: number, d: number, L = 100, v4?: V4Costs): number {
  const sIn = s * (1 - FEE);
  const f = payFrac(d, L);
  const share = sIn / (mine + sIn);
  const v4Cost = v4 ? 2 * v4.proofFee + v4.lost * FORFEIT * (s + sIn) : 0;
  return (pWin * f * theirs * share - (1 - pWin) * f * sIn - FEE_RT * s - v4Cost) / s;
}

// ───────────── state ─────────────

interface Entry {
  ts: number;
  eth: number;
  ticker: string;
  side: "UP" | "DOWN";
  ticket?: string;
}
interface State {
  entries: Record<string, Entry>;
}

const now = () => Math.floor(Date.now() / 1000);
/** An entry this recent blocks another on its market even before the chain shows it (seconds). */
const ENTRY_GRACE_S = 600;

/** The wallet as the chain has it: HYPE, current-epoch holdings (each worth its redeem payout), waiting tickets, owed. */
interface Book {
  eth: number;
  positions: { market: string; side: "UP" | "DOWN"; worth_hype: number }[];
  positions_hype: number;
  pending: { market: string; side: "UP" | "DOWN" }[];
  /** The HYPE in waiting mints (a waiting cash-out holds shares, not HYPE). */
  pending_hype: number;
  owed: Map<Address, bigint>;
  owed_hype: number;
}

/**
 * The book of `me` from the chain, over the markets the Registry confirmed (`vs`): the balance, accountSnapshot on every
 * market in one batch, and the tickets waiting in each market's queue that pay or refund `me`.
 */
export async function chainBook(c: Chain, vs: ReadonlyMap<string, MarketView>, me: Address): Promise<Book> {
  const list = [...vs.values()];
  const [bal, snaps] = await Promise.all([c.client.getBalance({ address: me }), list.length ? readAll(c.client, list.map((v) => read(v.address, marketAbi, "accountSnapshot", [me])), {}, c.deployment) : Promise.resolve([])]);
  const ours = (a: string) => a.toLowerCase() === me.toLowerCase();
  const positions: Book["positions"] = [];
  const owed = new Map<Address, bigint>();
  list.forEach((v, i) => {
    const sn = snaps[i] as { owed: bigint; upPayout: bigint; downPayout: bigint };
    if (sn.owed > 0n) owed.set(v.address, sn.owed);
    if (sn.upPayout > 0n) positions.push({ market: v.address, side: "UP", worth_hype: Number(sn.upPayout) / 1e18 });
    if (sn.downPayout > 0n) positions.push({ market: v.address, side: "DOWN", worth_hype: Number(sn.downPayout) / 1e18 });
  });
  const queued = list.filter((v) => v.tail > v.head);
  const tickets = await Promise.all(queued.map((v) => readTickets(c.client, v.address, { fromId: v.head }, {}, c.deployment)));
  const pending: Book["pending"] = [];
  let pendingEth = 0;
  queued.forEach((v, i) => {
    for (const t of tickets[i]!) {
      if (!ours(t.recipient) && !ours(t.refundTo)) continue;
      pending.push({ market: v.address, side: t.side === 1 ? "DOWN" : "UP" });
      if (t.kind === 0) pendingEth += Number(t.amount) / 1e18;
    }
  });
  const owedWei = [...owed.values()].reduce((x, w) => x + w, 0n);
  return { eth: Number(bal) / 1e18, positions, positions_hype: positions.reduce((x, p) => x + p.worth_hype, 0), pending, pending_hype: pendingEth, owed, owed_hype: Number(owedWei) / 1e18 };
}

// ───────────── one pass ─────────────

interface Ctx {
  e: Env;
  env: NodeJS.ProcessEnv;
  live: boolean;
  P: Params;
  account: PrivateKeyAccount;
  state: State;
  say: (s: string) => void;
  chain?: Chain;
}

type Action = Record<string, unknown>;

async function chainOf(x: Ctx): Promise<Chain> {
  x.chain ??= await connect(x.e, x.env);
  return x.chain;
}

export async function pass(x: Ctx): Promise<{ me: Address; hype: number; actions: Action[] }> {
  const { P, say } = x;
  const me = x.account.address;
  // the API lists the markets; the wallet's side of every decision is read on chain, over the markets the Registry confirms
  const snap = await api.markets(x.e);
  const c0 = await chainOf(x);
  const confirmed = await views(c0, snap.markets);
  const markets = snap.markets.filter((m) => confirmed.has(m.market.toLowerCase()));
  const book = await chainBook(c0, confirmed, me);
  const byAddr = new Map(markets.map((m) => [m.market.toLowerCase(), m]));
  const key = (market: string, side: 0 | 1) => `${market.toLowerCase()}:${side}`;
  const held = new Map(book.positions.filter((p) => p.worth_hype >= DUST).map((p) => [key(p.market, p.side === "DOWN" ? 1 : 0), p]));
  const ours = (p: Book["positions"][number]) => P.adopt || !!x.state.entries[key(p.market, p.side === "DOWN" ? 1 : 0)];
  // an entry made moments ago that the chain may not show yet: no second entry on that market
  const recent = (market: string) => ([0, 1] as const).some((sd) => (x.state.entries[key(market, sd)]?.ts ?? 0) > now() - ENTRY_GRACE_S);
  const atRisk = book.positions.filter(ours).reduce((t, p) => t + p.worth_hype, 0) + book.pending_hype;
  let free = Math.max(0, Math.min(book.eth - RESERVE, P.bank - atRisk));
  say(`— ${new Date().toISOString().slice(0, 16)}Z ${me.slice(0, 6)}…${me.slice(-4)} HYPE ${fmt(book.eth, 4)} · positions ${fmt(book.positions_hype, 4)} · pending ${fmt(book.pending_hype, 4)} · free to use ${fmt(free, 4)}${x.live ? "" : " · REPORT ONLY"}`);
  const actions: Action[] = [];
  const pendingOn = new Set(book.pending.map((t) => key(t.market, t.side === "DOWN" ? 1 : 0)));

  const act = async (label: string, build: (c: Chain, ctx: ReturnType<typeof ctxOf>) => UnsignedTx | Promise<UnsignedTx>): Promise<string | null> => {
    if (!x.live) {
      say(`  · would ${label}`);
      return null;
    }
    const c = await chainOf(x);
    const vs = await views(c, markets);
    const ctx = ctxOf(c, vs.values());
    const s = await send(c, x.account, ctx, await build(c, ctx));
    say(`  ✓ ${label}  ${c.explorer(s.hash)}`);
    return s.hash;
  };

  // ---- exits first (frees bank; churn is the volume) ----
  for (const p of book.positions) {
    const m = byAddr.get(p.market.toLowerCase());
    if (!m) continue;
    const side = p.side === "DOWN" ? 1 : 0;
    const k = key(p.market, side);
    const e = x.state.entries[k];
    if (!e && !P.adopt) continue;
    if (pendingOn.has(k)) continue; // a ticket on it is still waiting
    const [up, dn] = projected(m);
    const mine = side ? dn : up;
    const theirs = side ? up : dn;
    const before = side ? m.down.pot_hype : m.up.pot_hype;
    // what the bag is worth once the pending move lands: a sell committed now fills after it
    const worth = before > 0 ? p.worth_hype * (mine / before) : p.worth_hype;
    const age = e ? (now() - e.ts) / 60 : Infinity;
    const basis = e?.eth ?? p.worth_hype;
    const why =
      p.worth_hype < DUST
        ? null
        : mine >= theirs / P.target
          ? `the pots evened out (gap under --target ${P.target})`
          : theirs < P.minOpp
            ? "the opposing pot is nearly empty: little left to win"
            : worth >= basis * (1 + P.take)
              ? `take profit +${fmt((worth / basis - 1) * 100, 0)}%`
              : worth <= basis * (1 - P.stop)
                ? `stop −${fmt((1 - worth / basis) * 100, 0)}%`
                : age >= P.holdMax
                  ? "held past --hold-max"
                  : age >= P.holdMin
                    ? "rotating: --hold-min is up, so re-check where the smaller pot sits"
                    : null;
    if (!why) continue;
    say(`exit ${m.symbol} ${p.side}, worth ≈${fmt(worth)} HYPE once the pending move lands: ${why}`);
    try {
      const sig = await act(`sell ${m.symbol} ${p.side}`, async (c, ctx) => {
        const market = getAddress(m.market);
        const shares = (await readAccount(c.client, market, me, {}, c.deployment)).sides[side].shares;
        if (shares <= 0n) die(`no ${p.side} shares of the current epoch on ${m.symbol}`);
        // a v4 market's sell sends its proof fee as the commit's value
        const fee = await proofFeeNow(c, market);
        return guarded(() => tx.commitRedeem(ctx, { market, side, shares, recipient: me, refundTo: me, ...(fee > 0n ? { proofFee: fee } : {}) }));
      });
      if (x.live) {
        delete x.state.entries[k];
        held.delete(k);
        free += worth * (1 - FEE);
        actions.push({ kind: "sell", market: m.symbol, side: p.side, hype: worth, why, sig });
      }
    } catch (err) {
      say(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---- empty side ----
  type Cand = { m: MarketSnapshot; side: 0 | 1; mine: number; theirs: number; ratio: number; s: number; e: number; d: number; fills: boolean; feeEth: number };
  const cands: Cand[] = [];
  const skipped: string[] = [];
  for (const m of markets) {
    if (!m.mint_open || m.status !== "active") continue;
    if (m.kind === "pool" && !(typeof m.manipulation_cost_hype === "number" && m.manipulation_cost_hype >= P.minPush)) {
      skipped.push(`${m.symbol}: ${m.kind === "pool" && m.manipulation_cost_hype !== null ? `${fmt(m.manipulation_cost_hype, 3)} HYPE moves its pool 1%` : "its pool depth is not measured"} (--min-push is ${P.minPush})`);
      continue;
    }
    const [up, dn] = projected(m);
    if (up + dn === 0) continue;
    const side: 0 | 1 = up <= dn ? 0 : 1;
    const mine = side ? dn : up;
    const theirs = side ? up : dn;
    if (theirs < P.minOpp) continue;
    if (held.has(key(m.market, side)) || held.has(key(m.market, side ? 0 : 1))) continue; // on it already; never both sides
    if (pendingOn.has(key(m.market, side)) || pendingOn.has(key(m.market, side ? 0 : 1))) continue;
    if (recent(m.market)) continue; // entered moments ago: wait for the chain to show it
    const ratio = mine > 0 ? theirs / mine : Infinity;
    if (ratio < P.ratio) continue;
    const d = typicalMove(m.series, P.move);
    const room = Math.max(0, theirs / P.target - mine) / (1 - FEE); // what keeps us the empty side
    // a v4 market's buy sends its proof fee on top: the budget pays for it too (the API's figure here; the chain's at send)
    const feeEth = m.kind === "pool" && m.v4 ? m.v4.proof_fee_hype : 0;
    const budget = Math.max(0, free - feeEth);
    const s = P.volume ? Math.min(P.clip, P.maxPos, budget) : Math.min(P.clip, P.maxPos, room, budget);
    // the market's smallest ticket: the Registry's mint gate, read with the market's view, else minMint's default; an entry
    // below it would only fail its simulation (BelowMinimum)
    const gate = confirmed.get(m.market.toLowerCase())?.gate;
    const minEntry = gate ? Number(gate.minMint) / 1e18 : MIN_ENTRY;
    if (s < minEntry) {
      if (s > 0) skipped.push(`${m.symbol}: ${fmt(s, 4)} HYPE is under its smallest ticket, ${fmt(minEntry, 4)} HYPE`);
      continue;
    }
    const v4 = m.kind === "pool" && m.v4 ? { proofFee: feeEth, lost: P.lost } : undefined;
    cands.push({ m, side, mine, theirs, ratio, s, e: ev(s, mine, theirs, 0.5, d, m.leverage, v4), d, fills: s > room, feeEth });
  }
  cands.sort((a, b) => b.e - a.e);
  for (const c of cands) {
    const sideName = c.side ? "DOWN" : "UP";
    const line = `${c.m.symbol} ${sideName}: pots once the pending move lands ${fmt(c.mine, 5)} vs ${fmt(c.theirs, 5)} (${Number.isFinite(c.ratio) ? `${fmt(c.ratio, 1)}×` : "ours empty"}), typical move ${fmt(c.d * 100, 2)}% a reading, EV ${fmt(c.e * 100, 1)}% per HYPE, size ${fmt(c.s, 4)}${c.fills ? " (closes the gap)" : ""}`;
    if (!P.volume && c.e < P.edge) {
      say(`pass on ${line}: under --edge`);
      continue;
    }
    if (c.s + c.feeEth > free) break;
    say(`enter ${line}`);
    try {
      const value = parseEther(c.s.toFixed(6));
      // a v4 market's buy sends its proof fee on top, and the budget pays for it
      let paid = 0n;
      const sig = await act(`buy ${c.m.symbol} ${sideName} ${fmt(c.s, 4)}`, async (ch, ctx) => {
        const market = getAddress(c.m.market);
        const fee = await proofFeeNow(ch, market);
        paid = fee;
        return guarded(() => tx.commitMint(ctx, { market, side: c.side, value: value + fee, recipient: me, refundTo: me }));
      });
      if (x.live) {
        x.state.entries[key(c.m.market, c.side)] = { ts: now(), eth: c.s, ticker: c.m.symbol, side: sideName };
        free -= c.s + Number(paid) / 1e18;
        actions.push({ kind: "buy", market: c.m.symbol, side: sideName, hype: c.s, ev: c.e, sig });
      }
    } catch (err) {
      say(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const sk of skipped) say(`pass on ${sk}`);
  if (!cands.length) say(`smaller pot: nothing qualifies (open, a gap of ${P.ratio}× or more once the pending move lands, at least ${P.minOpp} HYPE opposite, and no holding there yet)`);

  // ---- keeper ----
  // the pass's third API call, made last: without a key it may wait for the next minute, after the trades
  const work = P.keeper ? await api.keeper(x.e) : null;
  if (work) {
    const jobs: { pri: number; label: string; build: Parameters<typeof act>[1] }[] = [];
    const heldMarket = (mk: string) => held.has(key(mk, 0)) || held.has(key(mk, 1));
    for (const w of work.markets) {
      const pri = heldMarket(w.market) ? 0 : 1;
      const market = getAddress(w.market);
      if (w.execute.matured > 0) jobs.push({ pri, label: `execute ${w.ticker} (${w.execute.matured} ready, bounty ≈${fmt(w.execute.bounty_hype, 6)} HYPE)`, build: (_c, ctx) => guarded(() => tx.execute(ctx, { market, beneficiary: me })) });
      else {
        const m = byAddr.get(w.market.toLowerCase());
        if (m?.pending && m.pending.amount_hype > 0) jobs.push({ pri: pri + 0.5, label: `poke ${w.ticker} (${m.pending.pays} pays ${fmt(m.pending.amount_hype, 6)})`, build: (_c, ctx) => guarded(() => tx.poke(ctx, { market })) });
      }
    }
    if (book.owed_hype > 0.0001) {
      for (const [market, wei] of book.owed) if (wei > 0n) jobs.push({ pri: 0.7, label: `collect ${fmt(Number(wei) / 1e18, 6)} HYPE from ${byAddr.get(market.toLowerCase())?.symbol ?? market}`, build: (_c, ctx) => guarded(() => tx.claim(ctx, { market: getAddress(market), to: me })) });
    }
    jobs.sort((a, b) => a.pri - b.pri);
    let n = 0;
    for (const j of jobs) {
      if (n >= P.keeperMax) break;
      say(`upkeep: ${j.label}`);
      try {
        const sig = await act(j.label, j.build);
        n++;
        if (x.live) actions.push({ kind: "keeper", label: j.label, sig });
      } catch (err) {
        say(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!jobs.length) say("upkeep: every market is up to date");
  }
  say(`= ${actions.length} transaction(s)${x.live ? "" : " (report only)"}`);
  return { me, hype: book.eth, actions };
}

export async function run(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, o: { sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const a = parseArgs(argv, BOOL);
  if (a.pos[0] === "help" || a.flags.has("help")) {
    console.error(USAGE);
    emit({ ok: true, help: true });
    return;
  }
  const key = env.NASH_KEY !== undefined ? keySource(env, "NASH_KEY") : keySource(env);
  const e = envOf({ ...env, SAGITTA_API: env.NASH_API ?? env.SAGITTA_API });
  const stateFile = join(stateDir(key), "nash-state.json");
  const logFile = join(stateDir(key), "nash.log");
  const say = (s: string) => {
    console.error(s);
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${new Date().toISOString()} ${s}\n`);
    } catch {
      // the log is best effort
    }
  };
  const state: State = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as State) : { entries: {} };
  state.entries ??= {};
  const x: Ctx = { e, env, live: a.flags.has("live"), P: params(a), account: loadKey(key), state, say };
  const loop = num(a, "loop", 0);
  const perPass = x.P.keeper ? 2 : 1;
  const apart = Math.ceil((perPass * 60) / FREE_CALLS_PER_MIN);
  if (loop > 0 && loop < apart && !e.apiKey) {
    die(
      `--loop ${loop} needs an API key. Without one the API answers ${FREE_CALLS_PER_MIN} calls a minute from your address, and each pass makes ${perPass}, ` +
        `so passes must be at least ${apart} seconds apart${x.P.keeper ? " (30 with --no-keeper)" : ""}. A free key allows ${KEY_CALLS_PER_MIN} a minute: ` +
        "run `node sagitta.mjs key` once with the same wallet, and nash reads it from ~/.sagitta/api-key (or set SAGITTA_API_KEY)",
      2,
    );
  }
  for (;;) {
    try {
      const out = await pass(x);
      writeFileSync(stateFile, JSON.stringify(state, null, 1));
      emit({ ok: true, live: x.live, ...out });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      say(`✗ this pass stopped: ${msg}`);
      if (!loop) throw err;
    }
    if (!loop) break;
    await (o.sleep ?? sleep)(loop * 1000);
  }
}
