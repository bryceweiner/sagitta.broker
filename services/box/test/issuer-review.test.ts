// The review of the issuer read (2026-12-01): each finding as a regression whose outcome is now that the issuer read
// agrees with the mint walk or falls back to it (probes A to F ported, and the rest). A role handed to another key and
// back between two reads (A, E: every role, and a longer chain); the split rule's supply bracket (B: a reverse split
// never missed; C: a false split never flagged, so the watchdog has nothing to fire on); the multiplier rule reading from
// the coverage start before widening past it (D); unseen issuance reported at once, once, never while a change is being
// followed; a mint that does not read keeping the step due (F); the delegate in force at a burn's slot, both ways; an ask
// taking a mint's follow from the walker; the step's reads after a restart; the trim with and without a walker; and the
// untested corners the review named (a restart in a follow, a lookup-table authority, a node whose ledger starts late).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base58Encode } from "@sagitta/sdk";
import { openDatabase } from "../src/db/sqlite";
import { memoryActionBook, sqliteActionBook, type ActionBook } from "../src/signer/action-book";
import {
  BURST_GAP,
  corporateAction,
  ISSUER_KEEP_SLOTS,
  IssuerNotRead,
  IssuerUncovered,
  issuerReader,
  type IssuerReader,
  loggedStep,
  recheckLogged,
  sqliteSupplyBook,
  supplyBoundsAt,
  type SupplyLedger,
  SupplyUnclear,
  unclearBurst,
  type UnseenIssuance,
  type WalkerOptions,
} from "../src/signer/actions";
import { amountData, type Bal, type ChainTx, type Ix, mintAccount, setAuthorityData, solanaChain, txOf, updateData } from "./issuer-chain";
import { ticks } from "./issuer";

const addr = (n: number) => base58Encode(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : (n * 31 + i * 7) & 0xff)));
const acct = (n: number) => addr(40 + n);
const owner = (n: number) => addr(80 + n);
/** Backpack's freeze authority and permanent delegate (config's STOCK_ISSUERS.backpack): the split rule reads Backpack's mints alone. */
const DEL = "2cVYpagTt7ZGc3mmTXBa7fAznUtx5DUu6aCq8uVDaf4a";
const MINT = addr(1);
const MA = addr(2);
const TEMP = addr(15);
const MB = addr(16);
const MC = addr(17);
const XMINT = addr(8);
const XMA = addr(9);
const XDEL = addr(10);
const XSCALED = addr(11);
const STRANGER = addr(12);
const FAST = { ratePerSec: 1e6, burst: 1e6 } as const;

const mintTo = (mint: string, account: string, authority: string, amount: bigint): Ix => ({ accounts: [mint, account, authority], data: amountData(14, amount) });
const burn = (mint: string, account: string, authority: string, amount: bigint): Ix => ({ accounts: [account, mint, authority], data: amountData(15, amount) });
const setAuthority = (mint: string, type: number, from: string, to: string | null): Ix => ({ accounts: [mint, from], data: setAuthorityData(type, to) });
const updateMultiplier = (mint: string, authority: string, m: number, e = 0): Ix => ({ accounts: [mint, authority], data: updateData(m, e) });
const transfer = (mint: string): Ix => ({ accounts: [acct(90), mint, acct(91), owner(90)], data: amountData(12, 5n) });
const old = (mint: string): ChainTx => ({ signature: `old-${mint.slice(0, 4)}`, slot: 100, tx: txOf(100, [transfer(mint)]) });
const tx = (signature: string, slot: number, ixs: Ix[], o: { extra?: string[]; balances?: Bal[]; loaded?: string[] } = {}): ChainTx => ({ signature, slot, tx: txOf(slot, ixs, o) });

/** What both ways must agree on: the issuer changes in (since, slot] and the multiplier updates. */
const issuerChanges = (l: SupplyLedger) => l.changes.filter((c) => c.issuer !== 0n && c.slot > l.since).map((c) => ({ slot: c.slot, signature: c.signature, issuer: c.issuer }));
const updates = (l: SupplyLedger) => (l.multipliers ?? []).map((u) => ({ slot: u.slot, signature: u.signature, index: u.index ?? 0, multiplier: u.multiplier, effectiveAt: u.effectiveAt }));
const verdict = async (p: Promise<unknown>) => p.then((v) => ({ v }), (e: unknown) => ({ threw: (e as Error).name, message: (e as Error).message }));
/** The issuer read signing (falling back where it cannot vouch) and its view alone, over one node. */
const issuerSide = (rpc: ReturnType<ReturnType<typeof solanaChain>["node"]>, o: { actions?: ActionBook; walker?: WalkerOptions; now?: () => number; onUnseen?: (g: UnseenIssuance) => void; mintWalk?: string[] } = {}) => {
  const reader = issuerReader(rpc, { actions: o.actions ?? memoryActionBook(), read: "issuer", ...(o.walker ? { walker: o.walker } : {}), ...(o.now ? { now: o.now } : {}), ...(o.onUnseen ? { onUnseen: o.onUnseen } : {}), ...(o.mintWalk ? { mintWalk: o.mintWalk } : {}) });
  return { reader, view: reader.issuerView()! as IssuerReader };
};
/** An xStocks-like mint (its three authorities apart), each role's holder as of a root. */
const xstock = (holders: (root: number) => { mint?: string; delegate?: string; scaled?: string; multiplier?: number }) => ({
  data: (root: number) => {
    const h = holders(root);
    return mintAccount({ mintAuthority: h.mint ?? XMA, freezeAuthority: XDEL, delegate: h.delegate ?? XDEL, scaled: { authority: h.scaled ?? XSCALED, multiplier: h.multiplier ?? 1 } });
  },
  base: 10_000_000n,
});
/** A Backpack-like mint: four holders of 1,000,000 each, and `extra` held by a fifth account. */
const backpack = (o: { extra?: bigint; mintAuthority?: (root: number) => string; delegate?: (root: number) => string } = {}) => ({
  data: (root: number) => mintAccount({ mintAuthority: o.mintAuthority?.(root) ?? MA, freezeAuthority: DEL, delegate: o.delegate?.(root) ?? DEL, scaled: { authority: MA, multiplier: 1 } }),
  base: 4_000_000n + (o.extra ?? 0n),
});
/** Four holders' balances scaled by n/m in four transactions from slot `from`: MintTo by `ma`, or Burn by `burnBy`. */
const adjust = (n: bigint, m: bigint, o: { ma?: string; burnBy?: string; from?: number; tag?: string } = {}): ChainTx[] =>
  [1, 2, 3, 4].map((h, i) => {
    const slot = (o.from ?? 21_000) + i * 100;
    const pre = 1_000_000n;
    const post = (pre * n) / m;
    const ix = o.burnBy ? burn(MINT, acct(h), o.burnBy, pre - post) : mintTo(MINT, acct(h), o.ma ?? MA, post - pre);
    return tx(`${o.tag ?? "adj"}${h}`, slot, [ix, updateMultiplier(MINT, MA, 1)], { extra: [DEL], balances: [{ account: acct(h), owner: owner(h), mint: MINT, pre, post }] });
  });

describe("a role handed to another key and back between two reads (HIGH 1: probes A and E)", () => {
  // for each role: the original holder hands it to TEMP at 20,100 (signing the SetAuthority), TEMP acts at 20,300, and
  // hands it back at 20,700; the reads are at 1,000, 20,000 and 22,000
  const cases = [
    { role: "the mint authority", type: 0, holders: (r: number) => ({ mint: r >= 20_100 && r < 20_700 ? TEMP : XMA }), from: XMA, act: tx("act", 20_300, [mintTo(XMINT, acct(9), TEMP, 4_000n)]), back: XMA },
    {
      role: "the permanent delegate",
      type: 8,
      holders: (r: number) => ({ delegate: r >= 20_100 && r < 20_700 ? TEMP : XDEL }),
      from: XDEL,
      act: tx("act", 20_300, [burn(XMINT, acct(3), TEMP, 2_500n)], { balances: [{ account: acct(3), owner: owner(3), mint: XMINT, pre: 9_000n, post: 6_500n }] }),
      back: XDEL,
    },
    { role: "the multiplier authority", type: 15, holders: (r: number) => ({ scaled: r >= 20_100 && r < 20_700 ? TEMP : XSCALED, multiplier: r >= 20_300 ? 2 : 1 }), from: XSCALED, act: tx("act", 20_300, [updateMultiplier(XMINT, TEMP, 2)]), back: XSCALED },
  ] as const;
  for (const c of cases) {
    test(`${c.role}: the key in between is walked and what it did is read, as the mint walk reads it`, async () => {
      const chain = solanaChain({ mints: { [XMINT]: xstock(c.holders) }, txs: [old(XMINT), tx("u0", 10_000, [updateMultiplier(XMINT, XSCALED, 1)])], root: 1_000 });
      const mintWalk = issuerReader(chain.node("mint"));
      const { view } = issuerSide(chain.node("issuer"));
      await view.ledger(XMINT, 1_000n);
      chain.state.root = 20_000;
      await view.ledger(XMINT, 1_000n, { upTo: 20_000n });
      chain.state.txs.push(tx("s1", 20_100, [setAuthority(XMINT, c.type, c.from, TEMP)]), c.act, tx("s2", 20_700, [setAuthority(XMINT, c.type, TEMP, c.back)]), tx("own", 20_800, [burn(XMINT, acct(31), owner(31), 5_000n)]));
      chain.state.root = 22_000;
      const a = await mintWalk.ledger(XMINT, 1_000n, { upTo: 22_000n });
      const b = await view.ledger(XMINT, 1_000n, { upTo: 22_000n });
      expect(issuerChanges(b)).toEqual(issuerChanges(a));
      expect(updates(b)).toEqual(updates(a));
      expect(chain.count("getSignaturesForAddress", "issuer", TEMP)).toBeGreaterThan(0);
      // the multiplier rule from an unlogged anchor before the change: a step either way (probe A)
      const reading = { slot: 21_900n, tickWad: 0n };
      const unlogged = [{ slot: 20_000n, tickWad: 0n }];
      expect(await verdict(corporateAction(view, XMINT, reading, unlogged, { signing: true }))).toEqual(await verdict(corporateAction(mintWalk, XMINT, reading, unlogged, { signing: true })));
    });
  }

  test("a chain A to C to B to C between two reads is followed link by link, each key walked over its own span", async () => {
    const holder = (r: number) => (r >= 20_500 ? MC : r >= 20_300 ? MB : r >= 20_100 ? MC : MA);
    const chain = solanaChain({ mints: { [MINT]: backpack({ mintAuthority: holder }) }, txs: [old(MINT)], root: 1_000 });
    const mintWalk = issuerReader(chain.node("mint"));
    const { view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    chain.state.root = 20_000;
    await view.ledger(MINT, 1_000n, { upTo: 20_000n });
    chain.state.txs.push(
      tx("s1", 20_100, [setAuthority(MINT, 0, MA, MC)]),
      tx("m1", 20_200, [mintTo(MINT, acct(7), MC, 100n)]),
      tx("s2", 20_300, [setAuthority(MINT, 0, MC, MB)]),
      tx("m2", 20_400, [mintTo(MINT, acct(7), MB, 200n)]),
      tx("s3", 20_500, [setAuthority(MINT, 0, MB, MC)]),
      tx("m3", 20_600, [mintTo(MINT, acct(7), MC, 400n)]),
    );
    chain.state.root = 22_000;
    const b = await view.ledger(MINT, 1_000n, { upTo: 22_000n });
    expect(issuerChanges(b)).toEqual(issuerChanges(await mintWalk.ledger(MINT, 1_000n, { upTo: 22_000n })));
    expect(issuerChanges(b).map((c) => c.signature)).toEqual(["m1", "m2", "m3"]);
  });

  test("a SetAuthority on a tracked role that the spans do not show as a change followed is never vouched for: the signing reader falls back", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 1_000 });
    const { reader, view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    // a change by a key that never held the role, in a transaction the delegate's history lists (the chain refuses such a
    // change; a stand-in for a change the issuer read missed)
    chain.state.txs.push(tx("odd", 1_500, [setAuthority(MINT, 0, STRANGER, MC)], { extra: [DEL] }), tx("m1", 1_600, [mintTo(MINT, acct(7), MA, 5n), updateMultiplier(MINT, MA, 1)], { extra: [DEL] }));
    chain.state.root = 2_000;
    const err = await verdict(view.ledger(MINT, 1_000n, { upTo: 2_000n }));
    expect(err).toMatchObject({ threw: "IssuerUncovered" });
    expect((err as { message: string }).message).toContain("is not a change it followed");
    expect(issuerChanges(await reader.ledger(MINT, 1_000n, { upTo: 2_000n })).map((c) => c.signature)).toEqual(["m1"]);
    expect(chain.count("getSignaturesForAddress", "issuer", MINT)).toBeGreaterThan(0);
  });
});

describe("the split rule's supply bracket (HIGH 2: probes B and C)", () => {
  /** A Backpack-like chain read at 1,000 and 20,500, then a holder's own burn of `own` at 20,800 and `txs`, read at `root`. */
  const setup = async (own: bigint, txs: ChainTx[], root: number) => {
    const chain = solanaChain({ mints: { [MINT]: backpack({ extra: own }) }, txs: [old(MINT)], root: 1_000 });
    const mintWalk = issuerReader(chain.node("mint"));
    const side = issuerSide(chain.node("issuer"));
    await side.view.ledger(MINT, 1_000n);
    chain.state.root = 20_500;
    await side.view.ledger(MINT, 1_000n, { upTo: 20_500n });
    chain.state.txs.push(tx("own", 20_800, [burn(MINT, acct(31), owner(31), own)]), ...txs);
    chain.state.root = root;
    return { chain, mintWalk, ...side };
  };
  const anchors = [{ slot: 20_000n, tickWad: 0n, multiplier: 1 }];

  for (const [pct, own, decides] of [
    ["0.3%", 12_000n, "the bracket"],
    ["1%", 40_000n, "the exact supply"],
  ] as const) {
    test(`a 1:10 reverse split by the delegate right after a holder's own burn of ${pct}: flagged both ways, decided on ${decides}`, async () => {
      const root = 21_300 + Number(BURST_GAP) + 500;
      const { chain, mintWalk, reader, view } = await setup(own, adjust(1n, 10n, { burnBy: DEL }), root);
      const reading = { slot: BigInt(root - 100), tickWad: ticks(23_026) };
      const a = await corporateAction(mintWalk, MINT, reading, anchors, { signing: true });
      const b = await corporateAction(reader, MINT, reading, anchors, { signing: true });
      expect([a?.kind, a?.anchor, b?.kind, b?.anchor]).toEqual(["split", 20_000n, "split", 20_000n]);
      expect(b!.evidence).toContain(";ratio=1:10;");
      const exactAsked = chain.count("getSignaturesForAddress", "issuer", MINT) > 0;
      expect(exactAsked).toBe(decides === "the exact supply");
      // the issuer read alone cannot decide it where the bracket straddles the rule: not compared, never a wrong answer
      if (decides === "the exact supply") await expect(corporateAction(view, MINT, reading, anchors, { signing: true })).rejects.toThrow(IssuerUncovered);
    });
  }

  test("issuance beside a 2:1 adjustment just past the tolerance after a holder's own burn of 1%: no split either way, so the watchdog has no STEP to fire on", async () => {
    const root = 21_350 + Number(BURST_GAP) + 500;
    const fresh = tx("w1", 21_350, [mintTo(MINT, acct(9), MA, 244_000n), updateMultiplier(MINT, MA, 1)], { extra: [DEL], balances: [{ account: acct(9), owner: owner(9), mint: MINT, pre: 0n, post: 244_000n }] });
    const { mintWalk, reader, view } = await setup(40_000n, [...adjust(2n, 1n), fresh], root);
    const reading = { slot: BigInt(root - 100), tickWad: ticks(-6_931) };
    expect(await corporateAction(mintWalk, MINT, reading, anchors, { signing: true })).toBeNull();
    expect(await corporateAction(reader, MINT, reading, anchors, { signing: true })).toBeNull();
    await expect(corporateAction(view, MINT, reading, anchors, { signing: true })).rejects.toThrow(IssuerUncovered);
    // a STEP the issuer read flagged on a split the bracket allowed would be the watchdog's mismatch: the mint walk's
    // recheck of such evidence finds no split (probe C2), which is why the rule decides it on the exact supply
    const evidence = "a=20000;tick=0;run=21000-21350;supply=4040000>8284000;ratio=2:1;cover=0.990;holders=4;move=-6931";
    expect(await recheckLogged(mintWalk, MINT, reading, loggedStep(`jupiter:h:1:step=split(${evidence}):mult=1:prev=none`)!)).toMatchObject({ why: expect.stringContaining("shows no burst") });
  });

  test("a bracket wider than a reverse split's whole tolerance band is unclear though both its ends say no split; one clear of every edge is not", () => {
    const holders = [1, 2, 3, 4].map((h) => ({ account: acct(h), owner: owner(h), pre: 1_000_000n, post: 100_000n }));
    // a 1:10 split of 4,000,000 (3,600,000 burned) is within 3% only for a supply before it of about 3,986,700 to 4,013,400
    const straddle = { first: 100n, last: 400n, before: 4_040_000n, after: 440_000n, beforeLow: 3_960_000n, accounts: holders };
    expect([unclearBurst(straddle)]).toEqual([true]);
    const clear = { ...straddle, before: 4_005_000n, after: 405_000n, beforeLow: 3_995_000n };
    expect(unclearBurst(clear)).toBe(false);
    expect(unclearBurst({ ...clear, beforeLow: undefined })).toBe(false);
    // the rule refuses to decide the straddle on its own (SupplyUnclear), and the bounds come from the reads either side
    const l: SupplyLedger = { slot: 900n, supply: 0n, since: 0n, changes: [{ slot: 500n, signature: "x", net: -10n, issuer: 0n }], reads: [{ slot: 0n, supply: 1_000n }, { slot: 900n, supply: 980n }] };
    // between the reads: at most the read before plus what was seen since (990), at least the read after less what was
    // seen between (980: a holder burned 10 more out of view); at a read's own slot, exact
    expect(supplyBoundsAt(l, 600n)).toEqual({ low: 980n, high: 990n });
    expect(supplyBoundsAt(l, 900n)).toEqual({ low: 980n, high: 980n });
    expect(new SupplyUnclear(straddle).name).toBe("SupplyUnclear");
  });
});

describe("the multiplier rule's wider reads and the coverage (MEDIUM 3: probe D)", () => {
  test("an unlogged anchor whose in-force update lies inside the issuer read's coverage but past a ×4 widening step is read from the coverage start, as the mint walk reads it", async () => {
    const holders = (r: number) => ({ multiplier: r >= 18_000_500 ? 2 : 1 });
    const chain = solanaChain({ mints: { [XMINT]: xstock(holders) }, txs: [old(XMINT)], root: 2_000_000 });
    const mintWalk = issuerReader(chain.node("mint"), { walk: { fetchBudget: 10_000, pages: 100 } });
    const { view } = issuerSide(chain.node("issuer"));
    await view.ledger(XMINT, 2_000_000n);
    chain.state.txs.push(tx("u1", 5_000_000, [updateMultiplier(XMINT, XSCALED, 1)]), tx("u2", 18_000_500, [updateMultiplier(XMINT, XSCALED, 2)]));
    chain.state.root = 18_002_000;
    const reading = { slot: 18_001_000n, tickWad: 0n };
    const unlogged = [{ slot: 18_000_000n, tickWad: 0n }];
    const b = await verdict(corporateAction(view, XMINT, reading, unlogged, { signing: true }));
    expect(b).toEqual(await verdict(corporateAction(mintWalk, XMINT, reading, unlogged, { signing: true })));
    expect(b).toMatchObject({ v: { kind: "multiplier", anchor: 18_000_000n } });
    // the issuer read never left its coverage for it: the mint's own history was never listed by it
    expect(chain.count("getSignaturesForAddress", "issuer", XMINT)).toBe(0);
  });

  test("the keep reaches past the widening's last step before the whole history", () => {
    expect(ISSUER_KEEP_SLOTS > 17_203_200n).toBe(true);
  });
});

describe("unseen issuance reported at once (MEDIUM 4)", () => {
  test("the walker's step reports each interval's unseen issuance once, as it finds it; never while a change is still being followed; never for a mint read by the mint walk", async () => {
    let fail = false;
    const chain = solanaChain({ mints: { [MINT]: backpack({ mintAuthority: (r) => (r >= 1_150 ? MB : MA) }) }, txs: [old(MINT)], root: 1_000 });
    const node = chain.node("walker", {
      hook: async (method, params) => {
        if (fail && method === "getSignaturesForAddress" && params[0] === MB) throw new Error("getSignaturesForAddress: every upstream failed");
      },
    });
    let t = 0;
    const gaps: UnseenIssuance[] = [];
    const { reader } = issuerSide(node, { walker: FAST, now: () => t, onUnseen: (g) => gaps.push(g) });
    await reader.want(MINT, 1_000n);
    await reader.walkPass();
    // a change to MB, which mints at once; MB's history does not read yet: the step cannot follow the change, and so
    // checks nothing (before the guard, MB's mint looked like issuance no authority signed)
    chain.state.txs.push(tx("s1", 1_100, [setAuthority(MINT, 0, MA, MB), setAuthority(MINT, 15, MA, MB)]), tx("m1", 1_200, [mintTo(MINT, acct(7), MB, 500n)]));
    chain.state.root = 1_400;
    fail = true;
    t += 600_000;
    await reader.walkPass();
    expect(gaps).toEqual([]);
    // MB reads again: the change is followed, MB's mint seen, still nothing unseen
    fail = false;
    t += 600_000;
    await reader.walkPass();
    expect(gaps).toEqual([]);
    // a mint by a key no one tracks: reported at once, and only once
    chain.state.txs.push(tx("u1", 1_500, [mintTo(MINT, acct(5), STRANGER, 4_000n)]));
    chain.state.root = 1_700;
    t += 600_000;
    await reader.walkPass();
    expect(gaps.map((g) => [g.lo, g.hi, g.excess])).toEqual([[1_400n, 1_700n, 4_000n]]);
    chain.state.root = 1_900;
    t += 600_000;
    await reader.walkPass();
    expect(gaps).toHaveLength(1);
    expect(reader.walkerStats()!.issuer!.unseen).toEqual({});
    // a mint read by the mint walk is never reported
    const chain2 = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 1_000 });
    const gaps2: UnseenIssuance[] = [];
    const listed = issuerSide(chain2.node("walker"), { walker: FAST, now: () => t, onUnseen: (g) => gaps2.push(g), mintWalk: [MINT] });
    await listed.reader.want(MINT, 1_000n);
    await listed.reader.walkPass();
    chain2.state.txs.push(tx("u1", 1_500, [mintTo(MINT, acct(5), STRANGER, 4_000n)]));
    chain2.state.root = 1_700;
    t += 600_000;
    await listed.reader.walkPass();
    expect(gaps2).toEqual([]);
  });
});

describe("a mint that does not read (LOW 5: probe F)", () => {
  test("a watched mint with no account waits for the step's lag as the others do, and so does one that stops reading", async () => {
    for (const ghost of [false, true]) {
      const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 100_000 });
      let t = 0;
      const { reader } = issuerSide(chain.node("walker"), { walker: FAST, now: () => t });
      reader.track(ghost ? [MINT, addr(77)] : [MINT]);
      let due = 0;
      for (let i = 0; i < 60; i++) {
        t += 5_000;
        chain.state.root += 23;
        if ((await reader.walkPass()).issuer?.due) due++;
      }
      expect([ghost, due, chain.count("getMultipleAccounts")]).toEqual([ghost, 5, 5]);
    }
  });
});

describe("the delegate in force at a burn's slot, both ways (LOW 7)", () => {
  test("a burn by the permanent delegate before it changed is the issuer's both ways, and a reverse split by it before the change is flagged both ways", async () => {
    const D2 = addr(21);
    const chain = solanaChain({ mints: { [MINT]: backpack({ delegate: (r) => (r >= 21_600 ? D2 : DEL) }) }, txs: [old(MINT)], root: 1_000 });
    const mintWalk = issuerReader(chain.node("mint"));
    const { reader, view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    // a 1:2 reverse split by the delegate, then the delegate handed on, then a burn by the new one
    chain.state.txs.push(...adjust(1n, 2n, { burnBy: DEL }), tx("s1", 21_600, [setAuthority(MINT, 8, DEL, D2)], { extra: [DEL] }), tx("b2", 21_700, [burn(MINT, acct(6), D2, 50n)], { balances: [{ account: acct(6), owner: owner(6), mint: MINT, pre: 100n, post: 50n }] }));
    chain.state.root = 30_000;
    const a = await mintWalk.ledger(MINT, 1_000n, { upTo: 30_000n });
    const b = await view.ledger(MINT, 1_000n, { upTo: 30_000n });
    expect(issuerChanges(b)).toEqual(issuerChanges(a));
    expect(issuerChanges(a).map((c) => [c.signature, c.issuer])).toEqual([["adj1", -500_000n], ["adj2", -500_000n], ["adj3", -500_000n], ["adj4", -500_000n], ["b2", -50n]]);
    const reading = { slot: 29_000n, tickWad: ticks(6_931) };
    const anchors = [{ slot: 20_000n, tickWad: 0n, multiplier: 1 }];
    const x = await corporateAction(mintWalk, MINT, reading, anchors, { signing: true });
    expect(await corporateAction(reader, MINT, reading, anchors, { signing: true })).toEqual(x);
    expect(x).toMatchObject({ kind: "split", anchor: 20_000n });
  });
});

describe("an ask and the walker's follow of its mint (LOW 8)", () => {
  test("an ask that comes while the walker's follow walks a new holder stops that slice at once and walks on itself", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack({ mintAuthority: (r) => (r >= 1_100 ? MB : MA) }) }, txs: [old(MINT)], root: 1_000 });
    let entered!: () => void;
    const inside = new Promise<void>((res) => (entered = res));
    let aborted = 0;
    let hold = false;
    const walker = chain.node("walker", {
      hook: (method, params, signal) =>
        hold && method === "getSignaturesForAddress" && params[0] === MB
          ? new Promise<void>((_, reject) => {
              hold = false;
              entered();
              signal?.addEventListener("abort", () => {
                aborted++;
                reject(signal.reason);
              });
            })
          : Promise.resolve(),
    });
    let t = 0;
    const book = memoryActionBook();
    const reader = issuerReader(chain.node("ask"), { actions: book, read: "issuer", now: () => t, walker: { ...FAST, rpc: walker } });
    await reader.want(MINT, 1_000n);
    await reader.walkPass();
    chain.state.txs.push(tx("s1", 1_100, [setAuthority(MINT, 0, MA, MB), setAuthority(MINT, 15, MA, MB)]), tx("m1", 1_200, [mintTo(MINT, acct(7), MB, 500n)]));
    chain.state.root = 1_400;
    hold = true;
    t += 600_000;
    const pass = reader.walkPass();
    await inside;
    // the walker's follow holds MB's first page; the ask stops it rather than waiting on the follow's slice
    const l = await reader.ledger(MINT, 1_000n, { upTo: 1_400n });
    expect([issuerChanges(l).map((c) => c.signature), aborted]).toEqual([["m1"], 1]);
    await pass;
  });
});

describe("the step's reads after a restart, and the trim (LOW 9)", () => {
  const tempDb = () => {
    const dir = mkdtempSync(join(tmpdir(), "sagitta-issuer-review-"));
    const db = openDatabase(join(dir, "signer.sqlite"));
    return { db, done: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
  };

  test("after a restart the walker's first step asks for at least the newest read the book holds", async () => {
    const { db, done } = tempDb();
    try {
      const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 1_000 });
      const before = issuerSide(chain.node("before"), { actions: sqliteActionBook(db) });
      await before.view.ledger(MINT, 1_000n);
      chain.state.root = 3_000;
      await before.view.ledger(MINT, 1_000n, { upTo: 3_000n });
      // the signer restarts: a node behind (2,500) refuses the step's read, which asks for 3,000 at least
      let t = 0;
      const after = issuerReader(chain.node("after", { root: () => 2_500 }), { actions: sqliteActionBook(db), read: "issuer", now: () => t, walker: FAST });
      after.track([MINT]);
      expect((await after.walkPass()).issuer).toMatchObject({ due: true, failed: expect.stringContaining("-32016") });
      expect((chain.calls.find((c) => c.who === "after" && c.method === "getMultipleAccounts")!.params[1] as { minContextSlot?: number }).minContextSlot).toBe(3_000);
    } finally {
      done();
    }
  });

  test("the walker's step trims the book hourly below every kept mint's range by the keep, and without a walker the asks do", async () => {
    const K = Number(ISSUER_KEEP_SLOTS);
    for (const withWalker of [true, false]) {
      const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 1_000 });
      const book = memoryActionBook();
      let t = 0;
      const side = issuerSide(chain.node("issuer"), { actions: book, now: () => t, ...(withWalker ? { walker: FAST } : {}) });
      await side.view.ledger(MINT, 1_000n);
      chain.state.root = 1_500_000;
      await side.view.ledger(MINT, 1_000n, { upTo: 1_500_000n });
      chain.state.root = K + 2_000_000;
      await side.view.ledger(MINT, 1_000n, { upTo: BigInt(K + 2_000_000) });
      // an untracked mint's facts from long ago, and a fresh one's
      book.putFacts(addr(99), { slot: 2_000n, signature: "o", moves: [], multipliers: [{ multiplier: 1, effectiveAt: 0 }], creates: false, authorities: [] });
      await side.reader.want(MINT, BigInt(K + 2_500_000));
      chain.state.root = K + 3_000_000;
      t += 2 * 3_600_000;
      if (withWalker) await side.reader.walkPass();
      else await side.reader.ledger(MINT, BigInt(K + 2_000_000), { upTo: BigInt(K + 3_000_000) });
      // the range's read is at K + 2,000,000, so the cut is 2,000,000: coverage now begins at the read at 1,500,000
      expect([withWalker, book.tracked(MINT)!.since, book.reads(MINT, 0n, 1_499_999n), book.facts(addr(99), 0n, 10n ** 12n)]).toEqual([withWalker, 1_500_000n, [], []]);
    }
  });
});

describe("the corners the review named", () => {
  test("a restart in the middle of a follow goes on from the spans it saved and reads what the mint walk reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sagitta-issuer-review-"));
    const db = openDatabase(join(dir, "signer.sqlite"));
    try {
      const holder = (r: number) => (r >= 1_300 ? MC : r >= 1_100 ? MB : MA);
      const chain = solanaChain({ mints: { [MINT]: backpack({ mintAuthority: holder }) }, txs: [old(MINT)], root: 1_000 });
      const first = issuerReader(chain.node("first"), { actions: sqliteActionBook(db), book: sqliteSupplyBook(db), read: "issuer", walk: { fetchBudget: 1 } });
      await first.issuerView()!.ledger(MINT, 1_000n);
      chain.state.txs.push(
        tx("s1", 1_100, [setAuthority(MINT, 0, MA, MB)]),
        tx("m1", 1_150, [mintTo(MINT, acct(7), MB, 10n)]),
        tx("m2", 1_200, [mintTo(MINT, acct(7), MB, 20n)]),
        tx("s2", 1_300, [setAuthority(MINT, 0, MB, MC)]),
        tx("m3", 1_400, [mintTo(MINT, acct(7), MC, 40n)]),
      );
      chain.state.root = 2_000;
      // one fetch an ask: the follow stops partway (WalkStopped), its spans saved as far as it got
      await expect(first.issuerView()!.ledger(MINT, 1_000n, { upTo: 2_000n })).rejects.toThrow(IssuerNotRead);
      // the signer restarts with the same sqlite and reads on
      const again = issuerReader(chain.node("again"), { actions: sqliteActionBook(db), book: sqliteSupplyBook(db), read: "issuer" });
      const l = await again.issuerView()!.ledger(MINT, 1_000n, { upTo: 2_000n });
      expect(issuerChanges(l)).toEqual(issuerChanges(await issuerReader(chain.node("mint")).ledger(MINT, 1_000n, { upTo: 2_000n })));
      expect(issuerChanges(l).map((c) => c.signature)).toEqual(["m1", "m2", "m3"]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an authority named only through a lookup table's addresses is still in its history, and what it did is read", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 1_000 });
    const { view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    // the mint authority and the delegate loaded from a lookup table, not among the static keys
    chain.state.txs.push(tx("m1", 1_200, [mintTo(MINT, acct(7), MA, 33n)], { loaded: [MA, DEL] }));
    chain.state.root = 2_000;
    const l = await view.ledger(MINT, 1_000n, { upTo: 2_000n });
    expect(issuerChanges(l)).toEqual(issuerChanges(await issuerReader(chain.node("mint")).ledger(MINT, 1_000n, { upTo: 2_000n })));
    expect(issuerChanges(l).map((c) => c.signature)).toEqual(["m1"]);
  });

  test("an authority whose listing ends on a node whose ledger starts after the floor is not its whole history: refused for now, and read where a node holds it all", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 1_000 });
    const book = memoryActionBook();
    const late = issuerSide(chain.node("late", { firstBlock: 5_000 }), { actions: book });
    await late.view.ledger(MINT, 1_000n);
    chain.state.root = 2_000;
    // MA and the delegate list nothing here, and the node holds nothing before slot 5,000: not known to be all
    const err = await verdict(late.view.ledger(MINT, 1_000n, { upTo: 2_000n }));
    expect(err).toMatchObject({ threw: "IssuerNotRead", message: expect.stringContaining("another node may hold more") });
    const archive = issuerSide(chain.node("archive"), { actions: book });
    expect((await archive.view.ledger(MINT, 1_000n, { upTo: 2_000n })).slot).toBe(2_000n);
  });
});

describe("the shadow's reads (LOW 6)", () => {
  test("the issuer read's view reads through the walker's client (below every ask), never the asks'", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [old(MINT)], root: 1_000 });
    const reader = issuerReader(chain.node("ask"), { actions: memoryActionBook(), walker: { ...FAST, rpc: chain.node("walker") } });
    const view = reader.issuerView()!;
    await view.ledger(MINT, 1_000n);
    chain.state.txs.push(tx("m1", 1_200, [mintTo(MINT, acct(7), MA, 5n), updateMultiplier(MINT, MA, 1)], { extra: [DEL] }));
    chain.state.root = 2_000;
    await view.ledger(MINT, 1_000n, { upTo: 2_000n });
    await view.state(MINT);
    expect(chain.calls.filter((c) => c.who === "ask")).toEqual([]);
    expect(chain.count("getTransaction", "walker")).toBe(1);
  });
});
