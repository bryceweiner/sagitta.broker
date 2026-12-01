// The issuer read against the mint walk on recorded windows of finalized mainnet history (docs/elysium-issuer-actions.md,
// "How to prove it before switching", step 1; fixtures/issuer-*.json, recorded 2026-12-01 from public mainnet RPC, each
// address's complete history over its window and every parser checked on the trimmed transactions):
//
//   - FLWS (Backpack): its mint authority (also its multiplier authority) and Backpack's shared permanent delegate, whose
//     history lists every Backpack token's issuance and redemptions: ten issuer mints in bursts, a holder's redemption,
//     and UpdateMultiplier(1, 0) beside each.
//   - JAAAx (xStocks): its mint authority, permanent delegate and multiplier authority, all shared by xStocks' tokens:
//     one transaction carrying two UpdateMultipliers, one applied at once (its effective time already past) and one
//     scheduled ahead.
//
// Both ways must extract the same issuer supply changes and multiplier updates, and give the same verdicts over the rules
// from every anchor to every reading the windows allow (a reading's history begins 16,800 slots before its anchor),
// including a Backpack split injected on top of FLWS's real traffic. The walker then runs over each window in simulated
// time at the cluster's measured pace, both ways, and prints what each spent (calls an hour).

import { describe, expect, test } from "bun:test";
import { SLOTS } from "@sagitta/config/solana";
import { memoryActionBook } from "../src/signer/action-book";
import { BURST_GAP, corporateAction, HISTORY_LOOKBACK, IssuerNotRead, issuerReader, MULTIPLIER_LOOKBACK, supplyAt, type Anchor, type IssuerReader, type KeptIssuerReader, type MintTx, type SupplyLedger, WALKER } from "../src/signer/actions";
import flwsFx from "./fixtures/issuer-flws.json";
import jaaaxFx from "./fixtures/issuer-jaaax.json";
import { amountData, type ChainTx, solanaChain, txOf, updateData } from "./issuer-chain";
import { ticks } from "./issuer";

type Fixture = {
  note: string;
  window: { lo: number; hi: number };
  mints: Record<string, { name: string; owner: string; data: string; supply: string }>;
  lists: Record<string, [string, number, number][]>;
  txs: Record<string, MintTx>;
  times: [number, number][];
};
const FLWS = "FLWSojG1gB5VStYR3Sb4nQFRt43UBYkqih1j2CpVLqgd";
const FLWS_MA = "BtSKef76m1JsUR4QxjduukD7FFLWiWsfQB6uMUeTMyz3";
const BACKPACK = "2cVYpagTt7ZGc3mmTXBa7fAznUtx5DUu6aCq8uVDaf4a";
const JAAAX = "XsEYQJtVa51Ww3y28jV1FwheMgmDj8BpxYiCPThcLWW";
const XSCALED = "S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS";

/** A slot's block time, interpolated between the recorded ones (the ledger's own). */
const timeOf = (fx: Fixture) => (slot: number) => {
  const t = fx.times;
  if (slot <= t[0]![0]) return t[0]![1] - Math.round((t[0]![0] - slot) * (SLOTS.measuredMs / 1000));
  for (let i = 1; i < t.length; i++) {
    const [s1, t1] = t[i]!;
    if (slot <= s1) {
      const [s0, t0] = t[i - 1]!;
      return t0 + Math.floor(((slot - s0) * (t1 - t0)) / Math.max(1, s1 - s0));
    }
  }
  return t.at(-1)![1] + Math.round((slot - t.at(-1)![0]) * (SLOTS.measuredMs / 1000));
};

/** The recorded window as a chain: the recorded lists stand in for the index, a listed transaction not kept did nothing to its mints. */
function replay(fx: Fixture, o: { extra?: { txs: ChainTx[]; on: string[] } } = {}) {
  const lists: Record<string, { signature: string; slot: number; err?: unknown }[]> = {};
  for (const [address, list] of Object.entries(fx.lists)) lists[address] = list.map(([signature, slot, failed]) => ({ signature, slot, ...(failed ? { err: { InstructionError: [0, "Custom"] } } : {}) }));
  const txs: ChainTx[] = Object.entries(fx.txs).map(([signature, tx]) => ({ signature, slot: tx.slot, tx }));
  // a split injected on top: its transactions in each listed address's history that they name
  for (const x of o.extra?.txs ?? []) {
    txs.push(x);
    for (const address of o.extra!.on) lists[address]!.push({ signature: x.signature, slot: x.slot });
  }
  const mints = Object.fromEntries(Object.entries(fx.mints).map(([m, a]) => [m, { owner: a.owner, data: Uint8Array.from(Buffer.from(a.data, "base64")), base: BigInt(a.supply) }]));
  const plain = (_: string, slot: number): MintTx => ({ slot, meta: { err: null, innerInstructions: [], loadedAddresses: null }, transaction: { message: { accountKeys: [], instructions: [] } } });
  return solanaChain({ mints, txs, lists, plain, root: fx.window.lo, time: timeOf(fx) });
}

/** Readers with bounds wide enough to walk a window in one ask (the replay compares answers, not pace). */
const WIDE = { fetchBudget: 100_000, pages: 1_000, timeMs: 1e12 };
const mintSide = (rpc: ReturnType<ReturnType<typeof replay>["node"]>) => issuerReader(rpc, { walk: WIDE });
const issuerSide = (rpc: ReturnType<ReturnType<typeof replay>["node"]>) => issuerReader(rpc, { walk: WIDE, actions: memoryActionBook(), read: "issuer" });
const issuerChanges = (l: SupplyLedger) => l.changes.filter((c) => c.issuer !== 0n && c.slot > l.since).map((c) => ({ slot: c.slot, signature: c.signature, issuer: c.issuer, accounts: c.accounts ?? [] }));
const updates = (l: SupplyLedger) => (l.multipliers ?? []).map((u) => ({ slot: u.slot, signature: u.signature, index: u.index ?? 0, multiplier: u.multiplier, effectiveAt: u.effectiveAt }));
/**
 * A verdict as both ways must agree on it: the action, or the refusal and what it names; a refusal for now (a read not
 * finished: IssuerNotRead and its kinds) by its kind alone, since the two ways read different ranges to reach it.
 */
const verdict = async (reader: IssuerReader, mint: string, reading: Anchor, anchors: Anchor[], signing: boolean) => {
  try {
    return { action: await corporateAction(reader, mint, reading, anchors, { signing }) };
  } catch (err) {
    if (err instanceof IssuerNotRead) return { refused: "IssuerNotRead" };
    return { refused: (err as Error).name, why: (err as Error).message, burst: (err as { burst?: unknown }).burst ?? null };
  }
};

/** Moves the chain through the window in `step`-slot strides, the issuer read reading the mint at each (as the walker's steps and the asks do). */
async function readThrough(chain: ReturnType<typeof replay>, view: IssuerReader, mint: string, fx: Fixture, step: number, to = fx.window.hi) {
  for (let s = fx.window.lo; s < to; s += step) {
    chain.state.root = s;
    await view.ledger(mint, BigInt(fx.window.lo), { upTo: BigInt(s) });
  }
  chain.state.root = to;
}

describe("the issuer read against the mint walk on recorded mainnet windows", () => {
  test("FLWS (Backpack): the same issuer supply changes and multiplier updates over the whole window, from the authorities' histories alone", async () => {
    const fx = flwsFx as unknown as Fixture;
    const chain = replay(fx);
    const old = mintSide(chain.node("mint"));
    const fresh = issuerSide(chain.node("issuer"));
    const view = fresh.issuerView()!;
    await readThrough(chain, view, FLWS, fx, 2_000);
    const { lo, hi } = fx.window;
    const a = await old.ledger(FLWS, BigInt(lo), { upTo: BigInt(hi) });
    const b = await view.ledger(FLWS, BigInt(lo), { upTo: BigInt(hi) });
    expect(issuerChanges(b)).toEqual(issuerChanges(a));
    expect(updates(b)).toEqual(updates(a));
    // ten issuer mints in four bursts, each beside UpdateMultiplier(1, 0), and a holder's redemption that is no issuer change
    expect(issuerChanges(a)).toHaveLength(10);
    expect(updates(a)).toHaveLength(11);
    expect(a.changes.filter((c) => c.issuer === 0n)).toHaveLength(1);
    // the supply both ways at every slot a change landed, and between (the redemption is in the authorities' history)
    for (const s of [lo + 1, 475_870_763, 475_871_679, 475_871_680, 475_880_000, 475_888_300, hi]) expect(supplyAt(b, BigInt(s))).toBe(supplyAt(a, BigInt(s)));
    // the issuer read never listed the mint's own history, and fetched only the authorities' transactions (each once)
    expect(chain.count("getSignaturesForAddress", "issuer", FLWS)).toBe(0);
    const fetched = chain.calls.filter((c) => c.who === "issuer" && c.method === "getTransaction").map((c) => c.params[0]);
    expect(new Set(fetched).size).toBe(fetched.length);
    console.log(`FLWS window (${hi - lo} slots, ${fx.times.at(-1)![1] - fx.times[0]![1]} s): the mint walk fetched ${chain.count("getTransaction", "mint")} transactions, the issuer read ${fetched.length} (the shared delegate lists every Backpack token's issuance and redemptions)`);
  });

  test("FLWS (Backpack): the same verdicts from every anchor to every reading the window allows, signing and checking, with a 2:1 split injected on top of its real traffic", async () => {
    const fx = flwsFx as unknown as Fixture;
    const { lo, hi } = fx.window;
    // four holders of 99% of the supply scaled 2:1 by FLWS's mint authority through Backpack's program (its delegate named)
    const base = BigInt(fx.mints[FLWS]!.supply);
    const holders = [0, 1, 2, 3].map((i) => ({ account: `Fh0${i}`.padEnd(44, "1"), owner: `Fw0${i}`.padEnd(44, "1"), pre: (base * 99n) / 400n }));
    const split: ChainTx[] = holders.map((h, i) => {
      const slot = 475_887_000 + i * 100;
      return {
        signature: `injected-split-${i}`,
        slot,
        tx: txOf(slot, [{ accounts: [FLWS, h.account, FLWS_MA], data: amountData(14, h.pre) }, { accounts: [FLWS, FLWS_MA], data: updateData(1, 0) }], { extra: [BACKPACK], balances: [{ account: h.account, owner: h.owner, mint: FLWS, pre: h.pre, post: h.pre * 2n }] }),
      };
    });
    const chain = replay(fx, { extra: { txs: split, on: [FLWS, FLWS_MA, BACKPACK] } });
    const old = mintSide(chain.node("mint"));
    const fresh = issuerSide(chain.node("issuer"));
    await readThrough(chain, fresh.issuerView()!, FLWS, fx, 1_000);
    const first = lo + Number(HISTORY_LOOKBACK);
    const compared: Record<string, number> = {};
    const check = async (root: number, anchors: number[], readings: number[]) => {
      chain.state.root = root;
      for (const a of anchors) {
        for (const r of readings) {
          if (r <= a) continue;
          for (const signing of [true, false]) {
            const anchor: Anchor = { slot: BigInt(a), tickWad: 0n, multiplier: 1 };
            const reading: Anchor = { slot: BigInt(r), tickWad: ticks(-6_931) };
            const x = await verdict(old, FLWS, reading, [anchor], signing);
            const y = await verdict(fresh, FLWS, reading, [anchor], signing);
            expect(y).toEqual(x);
            const k = x.action ? x.action.kind : (x.refused ?? "none");
            compared[k] = (compared[k] ?? 0) + 1;
          }
        }
      }
    };
    // inside the injected adjustment and after it, at the window's top
    await check(hi, [first, first + 100, 475_886_900, 475_887_050, 475_887_250, 475_888_000, 475_888_310], [475_887_120, 475_887_250, 475_887_400, 475_888_300, 475_888_330, 475_889_000, hi - 10]);
    // and once the adjustment has been quiet for BURST_GAP slots (a quiet stretch past the recorded top)
    await check(475_887_300 + Number(BURST_GAP) + 10, [first, 475_887_150, 475_888_000], [475_889_500, 475_890_100]);
    console.log(`FLWS verdicts compared both ways: ${JSON.stringify(compared)}`);
    expect(compared.split).toBeGreaterThan(0);
    expect(compared.AdjustmentUnderWay).toBeGreaterThan(0);
    expect(compared.none).toBeGreaterThan(0);
    // the issuer read answered them all from the authorities alone
    expect(chain.count("getSignaturesForAddress", "issuer", FLWS)).toBe(0);
  });

  test("JAAAx (xStocks): the same multiplier updates (two in one transaction, one applied at once and one scheduled) and the same verdicts from unlogged anchors", async () => {
    const fx = jaaaxFx as unknown as Fixture;
    const { lo, hi } = fx.window;
    const chain = replay(fx);
    const old = mintSide(chain.node("mint"));
    const fresh = issuerSide(chain.node("issuer"));
    const view = fresh.issuerView()!;
    await readThrough(chain, view, JAAAX, fx, 2_500);
    const a = await old.ledger(JAAAX, BigInt(lo), { upTo: BigInt(hi) });
    const b = await view.ledger(JAAAX, BigInt(lo), { upTo: BigInt(hi) });
    expect(updates(b)).toEqual(updates(a));
    expect(issuerChanges(b)).toEqual(issuerChanges(a));
    expect(updates(a).map((u) => [u.index, u.multiplier, u.effectiveAt])).toEqual([
      [0, 1.0168891167098852, 1_793_332_800],
      [1, 1.0198276133064919, 1_796_031_000],
    ]);
    // the multiplier rule from unlogged anchors (the standby's: a round the other box signed) to readings after them
    const first = lo + Number(MULTIPLIER_LOOKBACK);
    const compared: Record<string, number> = {};
    const compare = async (anchors: number[], readings: number[]) => {
      for (const anchor of anchors) {
        for (const r of readings) {
          if (r <= anchor) continue;
          const x = await verdict(old, JAAAX, { slot: BigInt(r), tickWad: 0n }, [{ slot: BigInt(anchor), tickWad: 0n }], true);
          const y = await verdict(fresh, JAAAX, { slot: BigInt(r), tickWad: 0n }, [{ slot: BigInt(anchor), tickWad: 0n }], true);
          expect(y).toEqual(x);
          const k = x.action ? x.action.kind : (x.refused ?? "none");
          compared[k] = (compared[k] ?? 0) + 1;
        }
      }
    };
    // anchors at or after the update: the extension's schedule stood since, so no step either way, from the authorities alone
    await compare([475_636_850, 475_637_000, 475_638_500], [475_636_851, 475_638_000, 475_639_000, hi - 5]);
    expect(chain.count("getSignaturesForAddress", "issuer", JAAAX)).toBe(0);
    expect(chain.count("getSignaturesForAddress", "issuer", XSCALED)).toBeGreaterThan(0);
    expect(compared).toEqual({ none: 9 });
    // anchors before it: the multiplier in force there is fixed by an update before the window (xStocks' previous one, a
    // month back), which the rule reads further back for. The issuer read began reading at the window's foot, so it
    // cannot vouch for that and the mint walk serves it, which these windows end short of: both ways refuse for now alike
    await compare([first, first + 1_000, 475_636_000, 475_636_849], [475_636_851, 475_638_000, hi - 5]);
    expect(compared).toEqual({ none: 9, IssuerNotRead: 12 });
    expect(chain.count("getSignaturesForAddress", "issuer", JAAAX)).toBe(12);
    console.log(`JAAAx verdicts compared both ways: ${JSON.stringify(compared)}`);
  });
});

/** The walker over a window in simulated time at the cluster's measured pace: what it spent, by method. */
async function walkThrough(fx: Fixture, mint: string, way: "mint" | "issuer") {
  const chain = replay(fx);
  const clock = { t: 0 };
  const { lo, hi } = fx.window;
  const node = chain.node("walker", { root: () => Math.min(hi, lo + Math.floor(clock.t / SLOTS.measuredMs)) });
  const reader: KeptIssuerReader = issuerReader(node, {
    now: () => clock.t,
    ...(way === "issuer" ? { actions: memoryActionBook(), read: "issuer" as const } : {}),
    walker: { sleep: async (ms) => void (clock.t += ms) },
  });
  // its next reading's floor at the window's foot: the walk down to it is the window's first slot
  await reader.want(mint, BigInt(lo));
  const end = (hi - lo) * SLOTS.measuredMs;
  while (clock.t < end) {
    const p = await reader.walkPass();
    if (!((p.behind.length > 0 || (p.issuer?.behind.length ?? 0) > 0) && p.progressed)) clock.t += WALKER.idleMs;
  }
  const calls = reader.walkerStats()!.calls;
  const total = Object.values(calls).reduce((s, n) => s + n, 0);
  const hours = (fx.times.at(-1)![1] - fx.times[0]![1]) / 3_600;
  return { calls, total, perHour: total / hours, hours };
}

describe("what the walker spends on each window, both ways (calls an hour, at the cluster's measured pace)", () => {
  test("FLWS and JAAAx: the mint walk against the issuer read", async () => {
    const rows: string[] = [];
    for (const [fx, mint, name] of [
      [flwsFx as unknown as Fixture, FLWS, "FLWS (Backpack)"],
      [jaaaxFx as unknown as Fixture, JAAAX, "JAAAx (xStocks)"],
    ] as const) {
      const m = await walkThrough(fx, mint, "mint");
      const i = await walkThrough(fx, mint, "issuer");
      rows.push(`${name}, ${m.hours.toFixed(2)} h: mint walk ${m.perHour.toFixed(0)} calls/h ${JSON.stringify(m.calls)}; issuer read ${i.perHour.toFixed(0)} calls/h ${JSON.stringify(i.calls)}`);
      expect(i.total).toBeGreaterThan(0);
    }
    console.log(rows.join("\n"));
  }, 120_000);
});
