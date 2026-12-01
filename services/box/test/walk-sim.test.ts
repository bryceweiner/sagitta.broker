// The signer's walker against a busy mint, in simulated time (staging fix, 2026-11-30). Staging's SPCX market waited
// about 2.5 hours for a ticket's round: each ask read about 190 transactions of the mint's history and refused
// (WalkStopped) while the walk went down to the anchor less the lookback, and the 5-minute timer kept no mint the asks
// had not read. Here a Backpack mint (BA's account, read by the split rule) trades at SPCX's measured pace: 0.94
// successful transactions a slot at Solana's measured 214.5 ms slot (about 4.4 a second), and one failed transaction
// for every two (listed, never fetched). Every request is a 50 ms round trip, so an ask reads about 200 transactions in
// its 10 s, as staging's did, and the relay asks every 22 s. The rules run as the signer runs them (corporateAction, the
// real reader and walk); only the chain and the clock are stand-ins. Each scenario runs as the code ran before the fix
// (the asks and the old timer) and with the walker at its default rate, and prints the time from the ticket's first
// ask to its signature, and what the walker spent.

import { describe, expect, test } from "bun:test";
import { SLOTS, SOLANA_PROGRAMS } from "@sagitta/config/solana";
import type { BoundRpc } from "../src/rpc/solana";
import { corporateAction, HISTORY_LOOKBACK, issuerReader, memorySupplyBook, MINT_HISTORY, WALKER, WalkStopped, type KeptIssuerReader, type MintTx, type SupplyBook } from "../src/signer/actions";
import fixture from "./fixtures/stock-mints.json";

const BA = "BArimz1PcKZr8PcPh3tcZ2dg4S7FJLk3cw6R5F8GsHKg";
const BA_ACCOUNT = (fixture.accounts as Record<string, { owner: string; data: string }>)[BA]!;
/** A request's round trip. */
const RTT_MS = 50;
/** The relay asks for a waiting ticket's round this often (staging, 2026-11-30). */
const ASK_EVERY_MS = 22_000;
/** The timer the walker replaces: the primary walked each mint asked for lately every 5 minutes, one ask's bounds each. */
const OLD_TIMER_MS = 5 * 60_000;
/** Slots between the tip and the finalized slot. */
const FINALITY = 32n;
const HOUR = 3_600_000;
/** All the mint's signatures per slot (141 in 100), every third failed: 0.94 successful a slot. */
const SIGS_PER_100_SLOTS = 141;

/** A trade's transfer: a successful transaction naming the mint that moves no supply (most of a busy mint's history). */
const TRADE: MintTx = {
  slot: 0,
  meta: { err: null, innerInstructions: [], loadedAddresses: null },
  transaction: { message: { accountKeys: ["Payer11111111111111111111111111111111111111", SOLANA_PROGRAMS.token2022, BA], instructions: [] } },
};

/**
 * The busy mint's chain on a simulated clock (`clock.t`, ms): its tip moves a slot each 214.5 ms; signature j lands at
 * slot S0 + ⌊j·100/141⌋, failed when j % 3 = 2; every request moves the clock by its round trip (`clock.rtt`).
 */
function busyChain() {
  const S0 = 475_000_000n;
  const T0 = S0 + 600_000n;
  const clock = { t: 0, rtt: RTT_MS, requests: 0, fetches: 0 };
  const tip = () => T0 + BigInt(Math.floor(clock.t / SLOTS.measuredMs));
  const finalized = () => tip() - FINALITY;
  const slotOf = (j: number) => S0 + BigInt(Math.floor((j * 100) / SIGS_PER_100_SLOTS));
  /** Signatures at or below slot s. */
  const upTo = (s: bigint) => (s < S0 ? 0 : Math.floor((Number(s - S0 + 1n) * SIGS_PER_100_SLOTS + 99) / 100));
  const call = async (method: string, params: unknown[] = []): Promise<unknown> => {
    clock.t += clock.rtt;
    clock.requests++;
    switch (method) {
      case "getSlot":
        return Number(finalized());
      case "getAccountInfo":
        return { context: { slot: Number(finalized()) }, value: { data: [BA_ACCOUNT.data, "base64"], owner: BA_ACCOUNT.owner } };
      case "getSignaturesForAddress": {
        const cfg = params[1] as { before?: string; limit: number };
        const top = upTo(finalized()) - 1;
        const start = cfg.before ? Math.min(Number(cfg.before.slice(1)) - 1, top) : top;
        const out: { signature: string; slot: number; err: unknown }[] = [];
        for (let j = start; j >= 0 && j > start - cfg.limit; j--) out.push({ signature: `s${j}`, slot: Number(slotOf(j)), err: j % 3 === 2 ? { InstructionError: [0, "Custom"] } : null });
        return out;
      }
      case "getTransaction":
        clock.fetches++;
        return TRADE;
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const rpc = { priority: "keeper", call, callWithMeta: async (m: string, p: unknown[] = []) => ({ result: await call(m, p), via: "sim" }), has: () => true } as unknown as BoundRpc;
  return { clock, rpc, finalized };
}

type Chain = ReturnType<typeof busyChain>;

/** The mint walked down to `floor` and on to the finalized slot at once (a box that kept up until now). */
async function walkedUntilNow(chain: Chain, book: SupplyBook, floor: bigint) {
  const rtt = chain.clock.rtt;
  chain.clock.rtt = 0;
  await issuerReader(chain.rpc, { book, now: () => chain.clock.t, walk: { fetchBudget: 1e9, pages: 1e9, timeMs: 1e15 } }).ledger(BA, floor);
  chain.clock.rtt = rtt;
}

/** A ticket's ask as the signer makes it: the split rule from the anchor (logged here) to the newest readable sample. */
async function ask(chain: Chain, reader: KeptIssuerReader, anchor: bigint): Promise<boolean> {
  const reading = { slot: chain.finalized() - 10n, tickWad: 0n };
  try {
    expect(await corporateAction(reader, BA, reading, [{ slot: anchor, tickWad: 0n, multiplier: 1 }], { signing: true })).toBeNull();
    return true;
  } catch (err) {
    if (err instanceof WalkStopped) return false;
    throw err;
  }
}

/** Before the fix: the old timer every 5 minutes (when `timer`), from `from` until the ticket's first ask at `ticket`, then the relay's asks every 22 s until one signs. */
async function before(chain: Chain, reader: KeptIssuerReader, anchor: bigint, o: { from: number; ticket: number; timer: boolean }) {
  let nextTimer = o.from + OLD_TIMER_MS;
  const timerUntil = async (until: number) => {
    while (o.timer && nextTimer <= until) {
      chain.clock.t = Math.max(chain.clock.t, nextTimer);
      await reader.keepCurrent();
      nextTimer += OLD_TIMER_MS;
    }
  };
  for (let asks = 1, at = o.ticket; ; asks++, at += ASK_EVERY_MS) {
    await timerUntil(at);
    chain.clock.t = Math.max(chain.clock.t, at);
    if (await ask(chain, reader, anchor)) return { signedAfterMs: chain.clock.t - o.ticket, asks };
  }
}

/** With the walker: its passes from `from` (resting WALKER.idleMs while current), the ticket's asks every 22 s from `ticket`, the passes between them. */
async function after(chain: Chain, reader: KeptIssuerReader, anchor: bigint, o: { from: number; ticket: number }) {
  chain.clock.t = Math.max(chain.clock.t, o.from);
  const passesUntil = async (until: number) => {
    while (chain.clock.t < until) {
      const p = await reader.walkPass();
      if (!(p.behind.length > 0 && p.progressed)) chain.clock.t = Math.min(until, chain.clock.t + WALKER.idleMs);
    }
  };
  await passesUntil(o.ticket);
  const spent = { calls: reader.walkerStats()!.calls, ms: chain.clock.t - o.from };
  for (let asks = 1, at = o.ticket; ; asks++, at += ASK_EVERY_MS) {
    await passesUntil(at);
    if (await ask(chain, reader, anchor)) return { signedAfterMs: chain.clock.t - o.ticket, asks, spent };
  }
}

const walkerReader = (chain: Chain, book: SupplyBook) => issuerReader(chain.rpc, { book, now: () => chain.clock.t, walker: { sleep: async (ms) => void (chain.clock.t += ms) } });
const oldReader = (chain: Chain, book: SupplyBook) => issuerReader(chain.rpc, { book, now: () => chain.clock.t });
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;
const total = (r: Readonly<Record<string, number>>) => Object.values(r).reduce((a, b) => a + b, 0);

describe("the walker against a busy mint (simulated: SPCX's pace, 50 ms a request, an ask every 22 s)", () => {
  test("a ticket after a 3-hour quiet spell: hours of refusals before the fix, signed at its first ask with the walker", async () => {
    const quiet = 3 * HOUR;
    /** The round before the quiet spell, signed now: the mint walked down to its lookback, as that ask left it. */
    const start = async () => {
      const chain = busyChain();
      const book = memorySupplyBook();
      const anchor = chain.finalized() - 10n;
      await walkedUntilNow(chain, book, anchor - HISTORY_LOOKBACK);
      return { chain, book, anchor };
    };
    const a = await start();
    const old = await before(a.chain, oldReader(a.chain, a.book), a.anchor, { from: 0, ticket: quiet, timer: true });
    const b = await start();
    const reader = walkerReader(b.chain, b.book);
    await reader.want(BA, b.anchor - HISTORY_LOOKBACK);
    const now = await after(b.chain, reader, b.anchor, { from: 0, ticket: quiet });
    // what the walker spent keeping up through the quiet spell, against what the mint did
    const seconds = now.spent.ms / 1000;
    const perSecond = total(now.spent.calls) / seconds;
    const successfulPerSecond = (0.94 * 1000) / SLOTS.measuredMs;
    console.log(
      `quiet spell of 3 h: before the fix signed ${minutes(old.signedAfterMs)} after the ticket's first ask (${old.asks} asks); with the walker ${(now.signedAfterMs / 1000).toFixed(1)} s (${now.asks} ask). ` +
        `The walker spent ${perSecond.toFixed(2)} calls a second (${JSON.stringify(now.spent.calls)}) on a mint doing ${successfulPerSecond.toFixed(2)} successful transactions a second: ${(perSecond / successfulPerSecond).toFixed(3)} a transaction`,
    );
    expect(old.signedAfterMs).toBeGreaterThan(HOUR);
    expect(now.asks).toBe(1);
    expect(now.signedAfterMs).toBeLessThan(10_000);
    // about one request per successful transaction, and well under the walker's rate
    expect(perSecond / successfulPerSecond).toBeLessThan(1.15);
    expect(perSecond).toBeLessThan(WALKER.ratePerSec);
  }, 300_000);

  test("staging's case, a listing whose first ticket comes 2 hours later: about 3 hours of refusals before the fix, signed at its first ask with the walker", async () => {
    const ticket = 2 * HOUR;
    const run = async (walker: boolean) => {
      const chain = busyChain();
      const book = memorySupplyBook();
      // the listing round, signed now: nothing of the mint walked yet (a listing reads no history)
      const anchor = chain.finalized() - 10n;
      if (!walker) return before(chain, oldReader(chain, book), anchor, { from: 0, ticket, timer: true });
      const reader = walkerReader(chain, book);
      // the signer registers a Backpack round it signs (service.ts), so the walker starts on the lookback at once
      await reader.want(BA, anchor - HISTORY_LOOKBACK);
      return after(chain, reader, anchor, { from: 0, ticket });
    };
    const old = await run(false);
    const now = await run(true);
    console.log(`listing, first ticket 2 h later: before the fix signed ${minutes(old.signedAfterMs)} after the ticket's first ask (${old.asks} asks); with the walker ${(now.signedAfterMs / 1000).toFixed(1)} s (${now.asks} ask)`);
    expect(old.signedAfterMs).toBeGreaterThan(1.5 * HOUR);
    expect(now.asks).toBe(1);
    expect(now.signedAfterMs).toBeLessThan(10_000);
  }, 300_000);

  test("a signer back after 30 minutes down: the walker goes on from its kept walk at once and the ticket is signed in minutes, sooner than the asks alone", async () => {
    const down = 30 * 60_000;
    const run = async (walker: boolean) => {
      const chain = busyChain();
      const book = memorySupplyBook();
      const anchor = chain.finalized() - 10n;
      await walkedUntilNow(chain, book, anchor - HISTORY_LOOKBACK);
      // the box restarts after `down`: a new reader over the same book, and a ticket waiting as it comes back
      chain.clock.t = down;
      if (!walker) return before(chain, oldReader(chain, book), anchor, { from: down, ticket: down, timer: true });
      const reader = walkerReader(chain, book);
      await reader.want(BA, anchor - HISTORY_LOOKBACK);
      return after(chain, reader, anchor, { from: down, ticket: down });
    };
    const old = await run(false);
    const now = await run(true);
    console.log(`back after 30 min down, a ticket waiting: before the fix signed ${minutes(old.signedAfterMs)} after its first ask (${old.asks} asks); with the walker ${minutes(now.signedAfterMs)} (${now.asks} asks)`);
    expect(now.signedAfterMs).toBeLessThan(old.signedAfterMs);
    expect(now.signedAfterMs).toBeLessThan(30 * 60_000);
  }, 300_000);

  test("the per-ask bounds are the ones staging ran with (the walker leaves them as they were)", () => {
    expect(MINT_HISTORY).toMatchObject({ fetchBudget: 200, pages: 20, timeMs: 10_000 });
  });
});
