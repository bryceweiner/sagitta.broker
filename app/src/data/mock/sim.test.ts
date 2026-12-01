import { describe, expect, test } from "bun:test";
import { FeedClass, READING_FLAGS, relayedTime } from "@sagitta/sdk";
import { isOpen } from "../../lib/hours";
import type { Address } from "../types";
import { FAUCET, Sim, STEP, type Action, type MState } from "./sim";
import { fakeAddress } from "./rng";
import { COINS, POOL_MARKETS, symbolOf, UNLISTED_FEEDS } from "./universe";

const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const ANCHOR = ts("2026-11-04T15:20:00Z");
const VISITOR = "0x00000000000000000000000000000000000000aA" as Address;
const OTHER = "0x00000000000000000000000000000000000000bB" as Address;
const CENT = (10n ** 16n).toString();

function totalHype(sim: Sim): bigint {
  let n = sim.burnVault + sim.bountyPool;
  for (const v of sim.eth.values()) n += v;
  for (const v of sim.owed.values()) n += v;
  for (const m of sim.markets) n += m.pots[0] + m.pots[1] + m.escrow;
  return n;
}
/** A market by its own symbol: a stock token's (TSLAx), else its ticker. */
const find = (sim: Sim, symbol: string): MState => sim.markets.find((m) => symbolOf(m.def) === symbol)!;
const mine = (sim: Sim) => sim.ticketsOf(VISITOR)[0]!;
/**
 * The pool mechanics (stored observations, touches, anchors) run on memecoin markets no Elysium board lists, so their
 * tests pass those markets to the Sim.
 */
const poolSim = (anchor: number, actions: Action[] = []) => new Sim(anchor, actions, POOL_MARKETS);

describe("mock simulation", () => {
  test("conserves HYPE to the wei across a simulated day", () => {
    const sim = new Sim(ANCHOR);
    const start = totalHype(sim);
    sim.advanceTo(ANCHOR);
    expect(totalHype(sim)).toBe(start);
    const tslax = find(sim, "TSLAx");
    sim.act({ t: ANCHOR, kind: "commitMint", wallet: VISITOR, market: tslax.key, side: 0, gross: (5n * 10n ** 16n).toString(), referrer: null });
    sim.advanceTo(ANCHOR + 900);
    // the visitor's first action credits the faucet, and nothing else is created or lost
    expect(totalHype(sim)).toBe(start + FAUCET);
  });

  test("conserves HYPE on the pool board too", () => {
    const sim = poolSim(ANCHOR);
    const start = totalHype(sim);
    sim.advanceTo(ANCHOR);
    const pons = find(sim, "KOI");
    sim.act({ t: ANCHOR, kind: "commitMint", wallet: VISITOR, market: pons.key, side: 0, gross: (5n * 10n ** 16n).toString(), referrer: null });
    sim.advanceTo(ANCHOR + 900);
    expect(totalHype(sim)).toBe(start + FAUCET);
  });

  test("keeps every share either in a wallet or in a redeem ticket", () => {
    for (const sim of [new Sim(ANCHOR), poolSim(ANCHOR)]) {
      sim.advanceTo(ANCHOR);
      for (const m of sim.markets) {
        for (const side of [0, 1] as const) {
          let held = 0n;
          for (const h of m.holders.values()) held += h[side];
          for (const t of m.tickets) if (t.op === "redeem" && t.side === side) held += t.shares;
          expect(held).toBe(m.supply[side]);
          expect(m.pots[side] >= 0n).toBe(true);
        }
      }
    }
  });

  test("replays the same day for the same anchor", () => {
    const a = new Sim(ANCHOR);
    const b = new Sim(ANCHOR + 600);
    a.advanceTo(ANCHOR);
    b.advanceTo(ANCHOR);
    expect(a.markets.map((m) => m.pots.join(","))).toEqual(b.markets.map((m) => m.pots.join(",")));
  });

  test("the board lists stock tokens, crypto feeds and a memecoin from each origin, the stocks first", () => {
    const sim = new Sim(ANCHOR);
    expect(sim.markets.every((m) => m.def.oracle.kind === "feed")).toBe(true);
    expect(sim.markets[0]!.def.category).toBe("stock");
    expect(sim.markets.map((m) => m.def.id ?? symbolOf(m.def))).toEqual(["TSLAx", "TSLAon", "NVDAx", "NVDAon", "SPYx", "SOL", "BTC", "SOL#2", "PIP", "MOSS", "KITE"]);
    // the memecoins: one per origin, each relayed on a pool feed in the simulation
    expect(sim.markets.filter((m) => m.def.category === "memecoin").map((m) => m.def.origin)).toEqual(["solana", "robinhood", "elysium"]);
  });

  test("a pool ticket waits for two writes after its commit's second, then fills", () => {
    const sim = poolSim(ANCHOR);
    sim.advanceTo(ANCHOR);
    const tygr = find(sim, "TYGR");
    const t1 = sim.t + 1;
    sim.act({ t: t1, kind: "commitMint", wallet: VISITOR, market: tygr.key, side: 0, gross: CENT, referrer: null });
    expect(mine(sim).state).toBe("pending");
    // a poke before the pool writes again moves nothing: the ticket's reading does not exist yet
    expect(() => sim.act({ t: t1 + 0.5, kind: "poke", wallet: VISITOR, market: tygr.key })).toThrow(/Nothing to do/);
    // a touch is two 1-unit burns a second apart: the pair the ticket needs
    sim.act({ t: t1 + 1, kind: "touch", wallet: VISITOR, market: tygr.key });
    expect(mine(sim).state).toBe("matured");
    sim.act({ t: t1 + 3, kind: "poke", wallet: VISITOR, market: tygr.key });
    const after = mine(sim);
    expect(after.state).toBe("filled");
    expect(BigInt(after.fill!.shares) > 0n).toBe(true);
    expect(after.filledAt! > after.committedAt).toBe(true);
  });

  test("whoever pokes, and whenever, a pool ticket fills at the pair after its commit, not the newest one", () => {
    // rule A (core.md §5.3): the same stored writes give the same fill, poked early or late
    const run = (pokeEarly: boolean) => {
      const sim = poolSim(ANCHOR);
      sim.advanceTo(ANCHOR);
      const tygr = find(sim, "TYGR");
      const t1 = sim.t + 1;
      const s0 = tygr.src.spot;
      sim.act({ t: t1, kind: "commitMint", wallet: VISITOR, market: tygr.key, side: 0, gross: CENT, referrer: null });
      sim.act({ t: t1 + 1, kind: "touch", wallet: VISITOR, market: tygr.key }); // writes t1+1, t1+2 at s0: the ticket's pair
      if (pokeEarly) sim.act({ t: t1 + 3, kind: "poke", wallet: VISITOR, market: tygr.key });
      tygr.src.spot = s0 * 1.05; // a swap after the pair: the pool trades 5% higher
      sim.act({ t: t1 + 4, kind: "touch", wallet: VISITOR, market: tygr.key }); // the newest pair now reads s0 · 1.05
      sim.act({ t: t1 + 6, kind: "poke", wallet: VISITOR, market: tygr.key });
      return { ticket: mine(sim), last: tygr.last, s0, live: sim.live(tygr, 0) && sim.live(tygr, 1), navUp: sim.nav(tygr, 0) };
    };
    const early = run(true);
    const late = run(false);
    expect(early.ticket.state).toBe("filled");
    expect(late.ticket.state).toBe("filled");
    expect(late.ticket.fill).toEqual(early.ticket.fill);
    // the late poke still applied the newer reading, after the fill: the +5% move was paid to UP, not skipped
    expect(late.live).toBe(true);
    expect(late.last).toBeCloseTo(early.s0 * 1.05, 12);
    expect(late.navUp).toBeGreaterThan(late.ticket.fill!.nav);
  });

  test("refunds a ticket whose anchor observation is overwritten, to its refund address", () => {
    const sim = poolSim(ANCHOR);
    sim.advanceTo(ANCHOR);
    const tygr = find(sim, "TYGR");
    const t1 = sim.t + 1;
    sim.act({ t: t1, kind: "commitMint", wallet: VISITOR, market: tygr.key, side: 0, gross: CENT, referrer: null, refundTo: OTHER });
    // 1,026 writes with nobody executing overwrite the 1,024-slot ring past the ticket's anchor
    for (let i = 0; i < 513; i++) sim.act({ t: t1 + 1 + 2 * i, kind: "touch", wallet: VISITOR, market: tygr.key });
    sim.act({ t: t1 + 1100, kind: "poke", wallet: VISITOR, market: tygr.key });
    expect(mine(sim).state).toBe("refunded");
    expect(sim.balance(OTHER)).toBe(FAUCET + 10n ** 16n);
    expect(sim.balance(VISITOR)).toBe(FAUCET - 10n ** 16n);
  });

  test("replays the visitor's logged actions to the same state after a reload", () => {
    const live = poolSim(ANCHOR);
    live.advanceTo(ANCHOR - 600);
    const tygr = find(live, "TYGR").key;
    const log: Action[] = [];
    const act = (a: Action) => {
      live.act(a);
      log.push(a);
    };
    act({ t: live.t + 3.2, kind: "commitMint", wallet: VISITOR, market: tygr, side: 0, gross: CENT, referrer: null });
    live.advanceTo(ANCHOR - 300);
    act({ t: live.t + 1.1, kind: "touch", wallet: VISITOR, market: tygr });
    act({ t: live.t + 4.4, kind: "poke", wallet: VISITOR, market: tygr });
    live.advanceTo(ANCHOR);
    const replayed = poolSim(ANCHOR, log);
    replayed.advanceTo(ANCHOR);
    const summary = (s: Sim) => s.ticketsOf(VISITOR).map((t) => `${t.state}:${t.fill?.shares ?? "-"}`);
    expect(summary(replayed)).toEqual(summary(live));
    expect(summary(live)[0]?.startsWith("filled")).toBe(true);
    expect(replayed.markets.map((m) => m.pots.join(","))).toEqual(live.markets.map((m) => m.pots.join(",")));
    expect(replayed.dropped).toEqual([]);
  });

  test("replays a ticket on a stock token to the same fill after a reload", () => {
    const live = new Sim(ANCHOR);
    live.advanceTo(ANCHOR - 1800);
    const tslax = find(live, "TSLAx").key;
    const a: Action = { t: live.t + 3.2, kind: "commitMint", wallet: VISITOR, market: tslax, side: 0, gross: CENT, referrer: null };
    live.act(a);
    live.advanceTo(ANCHOR);
    const replayed = new Sim(ANCHOR, [a]);
    replayed.advanceTo(ANCHOR);
    const summary = (s: Sim) => s.ticketsOf(VISITOR).map((t) => `${t.state}:${t.fill?.shares ?? "-"}`);
    expect(summary(replayed)).toEqual(summary(live));
    expect(replayed.markets.map((m) => m.pots.join(","))).toEqual(live.markets.map((m) => m.pots.join(",")));
    expect(replayed.dropped).toEqual([]);
  });

  test("a reload shows a move made since the last step at once", () => {
    const live = new Sim(ANCHOR);
    live.advanceTo(ANCHOR);
    const tslax = find(live, "TSLAx").key;
    const a: Action = { t: live.t + 2.5, kind: "commitMint", wallet: VISITOR, market: tslax, side: 1, gross: CENT, referrer: null };
    live.act(a);
    const reloaded = new Sim(live.t + 5, [a]);
    reloaded.advanceTo(live.t + 5);
    expect(reloaded.ticketsOf(VISITOR).length).toBe(1);
    expect(reloaded.balance(VISITOR)).toBe(live.balance(VISITOR));
  });

  test("drops and counts a logged move that no longer fits the board", () => {
    // a cash-out logged under an earlier hour's board, of shares this board never gave the visitor
    const first = new Sim(ANCHOR).markets[0]!.key;
    const sim = new Sim(ANCHOR, [{ t: ANCHOR - 100, kind: "commitRedeem", wallet: VISITOR, market: first, side: 0, shares: (10n ** 18n).toString() }]);
    sim.advanceTo(ANCHOR);
    expect(sim.dropped.length).toBe(1);
  });

  test("a dead side takes no move and no tip", () => {
    const sim = poolSim(ANCHOR);
    sim.advanceTo(ANCHOR);
    sim.act({ t: sim.t + 1, kind: "createMarket", wallet: VISITOR, coin: COINS.find((c) => c.symbol === "FROGE")!.address });
    const froge = find(sim, "FROGE");
    froge.src.spot *= 1.1;
    sim.act({ t: sim.t + 2, kind: "touch", wallet: VISITOR, market: froge.key });
    // both sides are empty: the reading is ready but pays nothing (D-36)
    expect(sim.move(froge)?.amount ?? 0n).toBe(0n);
    expect(() => sim.act({ t: sim.t + 5, kind: "donate", wallet: VISITOR, market: froge.key, side: 0, value: CENT })).toThrow(/no live supply/);
    expect(() => sim.act({ t: sim.t + 5, kind: "donate", wallet: VISITOR, market: froge.key, side: "both", value: CENT })).toThrow(/no live supply/);
  });
});

describe("mock siblings: several markets on one feed or one coin", () => {
  const byId = (sim: Sim, id: string): MState => sim.markets.find((m) => (m.def.id ?? symbolOf(m.def)) === id)!;

  test("the board carries a second market on SOL / USD, and the pool board one on KOI, each its own contract on the same source", () => {
    for (const [sim, a, b] of [
      [new Sim(ANCHOR), "SOL", "SOL#2"],
      [poolSim(ANCHOR), "KOI", "KOI#2"],
    ] as const) {
      sim.advanceTo(ANCHOR);
      const first = byId(sim, a);
      const sib = byId(sim, b);
      expect(sib.key).not.toBe(first.key);
      expect(sib.tokens[0]).not.toBe(first.tokens[0]);
      expect(sib.src).toBe(first.src);
      expect(sib.pool ?? sib.feed).toBe(first.pool ?? first.feed);
      expect(sim.latest(sib)).toEqual(sim.latest(first));
      expect(sib.pots.join()).not.toBe(first.pots.join());
    }
  });

  test("one ticker, two issuers: TSLAx and TSLAon are separate markets on separate feeds", () => {
    const sim = new Sim(ANCHOR);
    sim.advanceTo(ANCHOR);
    const x = byId(sim, "TSLAx");
    const on = byId(sim, "TSLAon");
    expect(x.def.ticker).toBe("TSLA");
    expect(on.def.ticker).toBe("TSLA");
    expect(x.feed).not.toBe(on.feed);
    expect(x.src).not.toBe(on.src);
    expect(x.def.oracle).toMatchObject({ hours: "24/7" });
    expect(on.def.oracle).toMatchObject({ hours: "24/5" });
  });

  test("a touch on the coin's pool writes the pair every market on the coin reads; each fills on its own pots", () => {
    const sim = poolSim(ANCHOR);
    sim.advanceTo(ANCHOR);
    const pons = byId(sim, "KOI");
    const sib = byId(sim, "KOI#2");
    const t1 = sim.t + 1;
    const koiBefore = { pots: [...pons.pots] as [bigint, bigint], escrow: pons.escrow };
    sim.act({ t: t1, kind: "commitMint", wallet: VISITOR, market: sib.key, side: 0, gross: CENT, referrer: null });
    // the commit escrows on its own market only
    expect(sib.escrow >= 10n ** 16n).toBe(true);
    expect(pons.escrow).toBe(koiBefore.escrow);
    sim.act({ t: t1 + 1, kind: "touch", wallet: VISITOR, market: pons.key }); // the touch goes through the other market
    expect(sim.latest(sib)).toEqual(sim.latest(pons));
    expect(mine(sim).state).toBe("matured");
    sim.act({ t: t1 + 3, kind: "execute", wallet: VISITOR, market: sib.key });
    expect(mine(sim).state).toBe("filled");
    expect(mine(sim).market).toBe(sib.key);
    // the visitor's UP shares are in the sibling, not in the first KOI market
    expect(sib.holders.get(VISITOR)?.[0] ?? 0n).toBeGreaterThan(0n);
    expect(pons.holders.get(VISITOR)).toBeUndefined();
    // and the fill moved the sibling's pots, never the first market's
    expect(pons.pots).toEqual(koiBefore.pots);
  });

  test("feed siblings apply the same rounds, each from its own queue", () => {
    const sim = new Sim(ANCHOR);
    sim.advanceTo(ANCHOR);
    const sol = byId(sim, "SOL");
    const sib = byId(sim, "SOL#2");
    expect(sol.src.round).toBe(sib.src.round);
    // the keeper pokes every market on the same steps, so both have applied the feed's rounds to the same point
    expect(sib.lastObs).toBe(sol.lastObs);
    expect(sib.last).toBe(sol.last);
    expect(sib.rounds).not.toBe(sol.rounds);
  });

  test("listing a listed coin again adds a sibling on the same pool, with empty pots", () => {
    const sim = poolSim(ANCHOR);
    sim.advanceTo(ANCHOR);
    const pons = byId(sim, "KOI");
    const n = sim.markets.length;
    const note = sim.act({ t: sim.t + 1, kind: "createMarket", wallet: VISITOR, coin: pons.def.asset! });
    expect(note).toMatch(/Another \$KOI market/);
    expect(sim.markets.length).toBe(n + 1);
    const fresh = sim.markets.at(-1)!;
    expect(fresh.def.id).toBe("KOI#3");
    expect(fresh.src).toBe(pons.src);
    expect(fresh.pots).toEqual([0n, 0n]);
    expect(sim.marketsOn(pons.def.asset!).map((m) => m.key)).toEqual([pons.key, byId(sim, "KOI#2").key, fresh.key]);
    // a listing still conserves HYPE: the new market starts empty
    const start = totalHype(sim);
    sim.advanceTo(ANCHOR + 600);
    expect(totalHype(sim)).toBe(start);
  });
});

describe("mock feeds", () => {
  test("publish no rounds for an Ondo token over the weekend gap; an xStocks token keeps trading", () => {
    // Saturday 12:00 in New York: the 24/5 tokens are closed
    const sat = ts("2026-11-07T17:00:00Z");
    expect(isOpen("24/5", sat)).toBe(false);
    expect(isOpen("24/7", sat)).toBe(true);
    const sim = new Sim(sat);
    sim.advanceTo(sat);
    const on = find(sim, "TSLAon");
    expect(isOpen("24/5", on.src.round.obs)).toBe(true);
    const lastRound = on.src.round.obs;
    sim.advanceTo(sat + 30 * STEP);
    expect(on.src.round.obs).toBe(lastRound);
    expect(sim.gapNext(on)).toBe(true);
    // TSLAx trades around the clock: its feed moved on through the weekend
    const x = find(sim, "TSLAx");
    expect(x.src.round.obs).toBeGreaterThan(lastRound);
    expect(sim.gapNext(x)).toBe(false);
  });

  test("the round that ends a closure pays the gap but fills nothing; the ticket fills at the round after", () => {
    // Sunday 19:30 in New York, half an hour before the 24/5 tokens reopen
    const sun = ts("2026-11-09T00:30:00Z");
    const reopen = ts("2026-11-09T01:00:00Z");
    const sim = new Sim(sun);
    sim.advanceTo(sun);
    const on = find(sim, "TSLAon");
    sim.act({ t: sim.t + 1, kind: "commitMint", wallet: VISITOR, market: on.key, side: 0, gross: CENT, referrer: null });
    sim.advanceTo(reopen + 120);
    // the reopening round, 52 h after Friday's print, was applied and paid the gap, but its maturity time stayed Friday's
    expect(on.lastObs).toBeGreaterThanOrEqual(reopen);
    expect(on.lastTime).toBeLessThan(reopen - 23 * 3600);
    expect(mine(sim).state).toBe("pending");
    expect(sim.gapNext(on)).toBe(false);
    let t = reopen + 120;
    while (mine(sim).state === "pending" && t < reopen + 30 * 3600) sim.advanceTo((t += 600));
    expect(mine(sim).state).toBe("filled");
    expect(on.lastTime).toBeGreaterThan(reopen);
  });

  test("the flags rule, as the chain applies it: the reopening round carries CLOSURE; silence alone closes nothing", async () => {
    const sun = ts("2026-11-09T00:30:00Z");
    const reopen = ts("2026-11-09T01:00:00Z");
    const sim = new Sim(sun);
    sim.advanceTo(sun);
    const on = find(sim, "TSLAon");
    const friday = on.src.round.obs;
    // the signer flags the Ondo token's first round after the weekend: over 23 h after its last round
    let t = reopen;
    while (on.src.round.obs === friday && t < reopen + 6 * 3600) sim.advanceTo((t += STEP));
    expect(on.src.round.obs - friday).toBeGreaterThan(23 * 3600);
    expect(on.src.round.flags & READING_FLAGS.CLOSURE).toBe(READING_FLAGS.CLOSURE);
    // applied, it took the market's last time (Friday's maturity, at most), and the ledger shows the flag
    while (on.closedAt.size === 0 && t < reopen + 6 * 3600) sim.advanceTo((t += STEP));
    expect(on.closedAt.size).toBe(1);
    expect(on.lastTime).toBeLessThanOrEqual(friday);
    // the token's next round is plain: it matures at its observation less FEED_LAG
    const flagged = on.src.round.id;
    while (on.src.round.id === flagged && t < reopen + 12 * 3600) sim.advanceTo((t += STEP));
    expect(on.src.round.flags).toBe(0);
    // xStocks' token trades around the clock: none of its rounds is ever flagged, however quiet
    const x = find(sim, "TSLAx");
    expect(x.closedAt.size).toBe(0);
    expect(x.src.round.flags).toBe(0);
    expect(relayedTime(BigInt(reopen), BigInt(reopen - 52 * 3600), 0, FeedClass.Equity24x5)).toBe(BigInt(reopen - 60));
    expect(relayedTime(BigInt(reopen), BigInt(reopen - 52 * 3600), READING_FLAGS.CLOSURE, FeedClass.Equity24x5)).toBe(BigInt(reopen - 52 * 3600));
  });
});

describe("listing on a feed", () => {
  test("a stock token with a market gets a sibling; an allowlisted token with none gets its first", () => {
    const sim = new Sim(ANCHOR);
    sim.advanceTo(ANCHOR);
    const tslax = find(sim, "TSLAx");
    const note = sim.act({ t: sim.t + 1, kind: "createFeedMarket", wallet: VISITOR, feed: tslax.feed! });
    expect(note).toContain("Another TSLAx market");
    const on = sim.marketsOnFeed(tslax.feed!);
    expect(on.length).toBe(2);
    expect(on[1]!.pots).toEqual([0n, 0n]);
    expect(on[1]!.def.category).toBe("stock");
    expect(on[1]!.def.symbol).toBe("TSLAx");
    const amzn = UNLISTED_FEEDS.find((d) => d.symbol === "AMZNx")!;
    expect(sim.act({ t: sim.t + 2, kind: "createFeedMarket", wallet: VISITOR, feed: fakeAddress("feed:AMZNx") })).toBe("AMZNx is live.");
    expect(find(sim, "AMZNx").def).toMatchObject({ category: "stock", ticker: "AMZN", oracle: { kind: "feed", hours: amzn.oracle.kind === "feed" ? amzn.oracle.hours : "" } });
    expect(() => sim.act({ t: sim.t + 3, kind: "createFeedMarket", wallet: VISITOR, feed: fakeAddress("feed:NOPE") })).toThrow(/isn't on this board's list/);
  });
});

describe("the mock board's own lines", () => {
  test("speak HYPE, never another line's unit", async () => {
    const { MOCK_COPY } = await import("./ui");
    expect(MOCK_COPY.burnerBalance("1.0000")).toBe("mock board balance · 1.0000 HYPE");
    for (const line of [MOCK_COPY.sent, MOCK_COPY.burnerBalance("1"), MOCK_COPY.touchAssumes, MOCK_COPY.noCards]) expect(line, line).not.toMatch(/\bW?ETH\b|\bSOL\b/);
  });
});
