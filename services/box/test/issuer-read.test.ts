// The issuer read (signer/actions.ts, docs/elysium-issuer-actions.md) on a stand-in chain (issuer-chain.ts) whose
// signature lists come from the keys each transaction names: its parsers (SetAuthority, each mint's facts, the supply
// change re-expressed over them), its book in memory and in sqlite (and its trim), its coverage (from the first supply
// read; a range before it served by the mint walk), its ledger against the mint walk's (the same issuer changes and
// multiplier updates, the supply bracketed by reads), unseen issuance refused, authority changes followed through their
// SetAuthority (and a chain it cannot follow breaking coverage across it), a shared authority walked once for every mint
// it serves (and a mint that joins later), the walker's step (one read of every mint, one listing per authority, reads
// that never go back, an ask stopping an authority's slice, pages at the stretch's own top), the mint walk kept only for
// mints the issuer read cannot vouch for yet, and the split and multiplier rules reading the same verdicts both ways.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SLOTS } from "@sagitta/config/solana";
import { base58Encode } from "@sagitta/sdk";
import { openDatabase } from "../src/db/sqlite";
import { memoryActionBook, sqliteActionBook, type ActionBook } from "../src/signer/action-book";
import {
  AdjustmentUnderWay,
  authorityChangesOf,
  BURST_GAP,
  changeOfMoves,
  corporateAction,
  IssuerUncovered,
  MULTIPLIER_LOOKBACK,
  MULTIPLIER_WIDEN,
  ISSUER_KEEP_SLOTS,
  ISSUER_UNTRACKED_SLOTS,
  issuerReader,
  type WalkerOptions,
  mintFactsOf,
  mintsTouched,
  movesOf,
  supplyAt,
  supplyChangeOf,
  UnseenIssuance,
  type MintTx,
  type SupplyLedger,
} from "../src/signer/actions";
import stockTxs from "./fixtures/stock-txs.json";
import { amountData, type Bal, type ChainTx, type Ix, mintAccount, setAuthorityData, solanaChain, txOf, updateData } from "./issuer-chain";
import { ticks } from "./issuer";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "sagitta-issuer-read-"));
  const db = openDatabase(join(dir, "signer.sqlite"));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
};

/** A valid 32-byte address, distinct for each n. */
const addr = (n: number) => base58Encode(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : (n * 31 + i * 7) & 0xff)));
const MINT = addr(1);
const MA = addr(2);
/** Backpack's freeze authority and permanent delegate (config's STOCK_ISSUERS.backpack): the split rule reads Backpack's mints alone. */
const DEL = "2cVYpagTt7ZGc3mmTXBa7fAznUtx5DUu6aCq8uVDaf4a";
const MB = addr(4);
const MC = addr(5);
const TWIN = addr(6);
const TWIN_MA = addr(7);
const XMINT = addr(8);
const XMA = addr(9);
const XDEL = addr(10);
const XSCALED = addr(11);
const STRANGER = addr(12);
const acct = (n: number) => addr(40 + n);
const owner = (n: number) => addr(80 + n);

/** A Backpack-like mint: its own mint authority (also its multiplier authority) and the issuer's shared delegate. */
const backpack = (o: { mintAuthority?: string | ((root: number) => string | null); supply?: bigint } = {}) => ({
  data: (root: number) => {
    const ma = typeof o.mintAuthority === "function" ? o.mintAuthority(root) : (o.mintAuthority ?? MA);
    return mintAccount({ mintAuthority: ma, freezeAuthority: DEL, delegate: DEL, scaled: { authority: ma, multiplier: 1 } });
  },
  base: o.supply ?? 1_000_000_000n,
});

const mintTo = (mint: string, account: string, authority: string, amount: bigint): Ix => ({ accounts: [mint, account, authority], data: amountData(14, amount) });
const burn = (mint: string, account: string, authority: string, amount: bigint): Ix => ({ accounts: [account, mint, authority], data: amountData(15, amount) });
const transfer = (mint: string): Ix => ({ accounts: [acct(90), mint, acct(91), owner(90)], data: amountData(12, 5n) });
const setAuthority = (mint: string, type: number, from: string, to: string | null): Ix => ({ accounts: [mint, from], data: setAuthorityData(type, to) });
const updateMultiplier = (mint: string, authority: string, m: number, e = 0): Ix => ({ accounts: [mint, authority], data: updateData(m, e) });

/** Backpack's issuance through its program: a MintTo by the mint authority beside UpdateMultiplier(1, 0), its delegate named. */
const issue = (signature: string, slot: number, amount: bigint, o: { mint?: string; authority?: string; to?: number; pre?: bigint } = {}): ChainTx => {
  const mint = o.mint ?? MINT;
  const authority = o.authority ?? MA;
  const to = o.to ?? 1;
  const pre = o.pre ?? 0n;
  return { signature, slot, tx: txOf(slot, [mintTo(mint, acct(to), authority, amount), updateMultiplier(mint, authority, 1)], { extra: [DEL], balances: [{ account: acct(to), owner: owner(to), mint, pre, post: pre + amount }] }) };
};
/** A holder's redemption through Backpack's program: the holder burns, its delegate named, UpdateMultiplier(1, 0) beside it. */
const redeem = (signature: string, slot: number, amount: bigint, o: { mint?: string; authority?: string; from?: number } = {}): ChainTx => {
  const mint = o.mint ?? MINT;
  const from = o.from ?? 30;
  return { signature, slot, tx: txOf(slot, [burn(mint, acct(from), owner(from), amount), updateMultiplier(mint, o.authority ?? MA, 1)], { extra: [DEL], balances: [{ account: acct(from), owner: owner(from), mint, pre: amount * 2n, post: amount }] }) };
};
/** A trade: a transfer naming the mint and no authority (most of a busy mint's history). */
const trade = (signature: string, slot: number, mint = MINT): ChainTx => ({ signature, slot, tx: txOf(slot, [transfer(mint)]) });
/** A holder burning its own tokens outside the issuer's program: in the mint's history, in no authority's. */
const ownBurn = (signature: string, slot: number, amount: bigint, mint = MINT): ChainTx => ({ signature, slot, tx: txOf(slot, [burn(mint, acct(31), owner(31), amount)]) });

/** The issuer read's reader (signing by it, so `ledger` falls back to the mint walk where it cannot vouch) and its view alone. */
const issuerSide = (rpc: ReturnType<ReturnType<typeof solanaChain>["node"]>, o: { actions?: ActionBook; walker?: WalkerOptions; now?: () => number } = {}) => {
  const r = issuerReader(rpc, { actions: o.actions ?? memoryActionBook(), read: "issuer", ...(o.walker ? { walker: o.walker } : {}), ...(o.now ? { now: o.now } : {}) });
  return { reader: r, view: r.issuerView()! };
};
/** The issuer changes of a ledger in (since, slot]: what both ways must agree on. */
const issuerChanges = (l: SupplyLedger) => l.changes.filter((c) => c.issuer !== 0n && c.slot > l.since).map((c) => ({ slot: c.slot, signature: c.signature, issuer: c.issuer, accounts: c.accounts ?? [] }));
const updates = (l: SupplyLedger) => (l.multipliers ?? []).map((u) => ({ slot: u.slot, signature: u.signature, index: u.index ?? 0, multiplier: u.multiplier, effectiveAt: u.effectiveAt }));
const FAST = { ratePerSec: 1e6, burst: 1e6 } as const;

describe("the issuer read's parsers", () => {
  test("SetAuthority on a mint for the tracked roles: the authority it names and the one it sets (none, for a revocation); a token account's own is not the mint's", () => {
    const tx = txOf(10, [setAuthority(MINT, 0, MA, MB), setAuthority(MINT, 8, DEL, null), setAuthority(MINT, 15, MA, MC), setAuthority(MINT, 1, DEL, MB), { accounts: [acct(1), owner(1)], data: setAuthorityData(2, owner(2)) }]);
    expect(authorityChangesOf(tx, MINT)).toEqual([
      { role: "mint", from: MA, to: MB },
      { role: "delegate", from: DEL, to: null },
      { role: "scaled", from: MA, to: MC },
    ]);
    expect(authorityChangesOf(tx, acct(1))).toEqual([]);
  });

  test("a transaction's facts on each mint it touched; the supply change re-expressed over its moves reads every transaction as before", () => {
    // the real Backpack transaction: MintToChecked into a holder beside UpdateMultiplier(1, 0)
    const real = stockTxs.tx as unknown as MintTx;
    const BA = "BArimz1PcKZr8PcPh3tcZ2dg4S7FJLk3cw6R5F8GsHKg";
    expect(mintsTouched(real)).toEqual([BA]);
    const f = mintFactsOf(real, BA, 469_105_114n, stockTxs.signature)!;
    expect(f).toMatchObject({ creates: false, authorities: [], multipliers: [{ multiplier: 1, effectiveAt: 0 }] });
    expect(f.moves).toEqual([{ kind: "mint", amount: 2_997_000n, authority: "2cvL5ctqB4sgDwHW3zYR1wbULu7KeV7UJ9xHcHrTyDyx", index: 4, account: "92A68AykZ62yXuoBSzi6tDGPwzP5oxoHsp5e9egSshQ6", owner: "43DbAvKxhXh1oSxkJSqGosNw3HpBnmsWiak6tB5wpecN", pre: 0n, post: 0n }]);
    expect(changeOfMoves(f.moves, "2cVYpagTt7ZGc3mmTXBa7fAznUtx5DUu6aCq8uVDaf4a")).toEqual(supplyChangeOf(real, BA, "2cVYpagTt7ZGc3mmTXBa7fAznUtx5DUu6aCq8uVDaf4a"));
    // mints and the delegate's burns are the issuer's (each account once, first touched first); a holder's own burn is not
    const mixed = txOf(20, [mintTo(MINT, acct(1), MA, 100n), burn(MINT, acct(2), DEL, 30n), burn(MINT, acct(3), owner(3), 7n), mintTo(MINT, acct(1), MA, 5n)], {
      balances: [
        { account: acct(1), owner: owner(1), mint: MINT, pre: 10n, post: 115n },
        { account: acct(2), owner: owner(2), mint: MINT, pre: 60n, post: 30n },
      ],
    });
    expect(supplyChangeOf(mixed, MINT, DEL)).toEqual({ net: 68n, issuer: 75n, accounts: [{ account: acct(1), owner: owner(1), pre: 10n, post: 115n }, { account: acct(2), owner: owner(2), pre: 60n, post: 30n }] });
    expect(changeOfMoves(movesOf(mixed, MINT), new Set([DEL, MB]))).toEqual(supplyChangeOf(mixed, MINT, DEL));
    expect(changeOfMoves(movesOf(mixed, MINT), null)).toMatchObject({ net: 68n, issuer: 105n });
    // nothing done to a mint: no facts
    expect(mintFactsOf(txOf(30, [transfer(MINT)]), MINT, 30n, "t")).toBeNull();
    expect(mintFactsOf(txOf(30, [setAuthority(MINT, 0, MA, MB)]), MINT, 30n, "s")).toMatchObject({ authorities: [{ role: "mint", from: MA, to: MB }] });
  });
});

describe("the issuer read's book", () => {
  const facts = (slot: bigint, signature: string) => mintFactsOf(txOf(Number(slot), [mintTo(MINT, acct(1), MA, 9n), setAuthority(MINT, 8, DEL, MB), updateMultiplier(MINT, MA, 1.5, 7)], { balances: [{ account: acct(1), owner: owner(1), mint: MINT, pre: 1n, post: 10n }] }), MINT, slot, signature)!;
  for (const [name, make] of [
    ["in memory", () => memoryActionBook()],
    ["in sqlite (kept across a restart)", () => sqliteActionBook(tempDb())],
  ] as const) {
    test(`${name}: facts by mint and slot, reads, tracked mints and authorities' walks; trim forgets what no reading can need`, () => {
      const b = make();
      b.putFacts(MINT, facts(100n, "a"));
      b.putFacts(MINT, facts(300n, "b"));
      b.putFacts(TWIN, facts(150n, "c"));
      b.putFacts(MINT, facts(300n, "b"));
      expect(b.facts(MINT, 0n, 1_000n)).toEqual([facts(100n, "a"), facts(300n, "b")]);
      expect(b.facts(MINT, 100n, 300n).map((f) => f.signature)).toEqual(["b"]);
      for (const s of [50n, 200n, 400n]) b.putRead(MINT, { slot: s, supply: 1_000n + s });
      expect(b.reads(MINT, 200n, 400n).map((r) => r.slot)).toEqual([200n, 400n]);
      expect([b.readAtOrBefore(MINT, 399n), b.readAtOrBefore(MINT, 49n)]).toEqual([{ slot: 200n, supply: 1_200n }, null]);
      const t = { since: 50n, seen: 400n, spans: { mint: [{ address: MA, from: 0n, to: 250n }, { address: MB, from: 250n, to: null }], delegate: [{ address: DEL, from: 0n, to: null }], scaled: [{ address: null, from: 0n, to: null }] }, broken: [{ lo: 60n, hi: 90n, why: "w" }], uncoverable: null };
      b.setTracked(MINT, t);
      expect([b.tracked(MINT), b.trackedMints(), b.tracked(TWIN)]).toEqual([t, [MINT], null]);
      b.setWalks(DEL, { main: { lo: 5n, hi: 9n, resume: "r" }, top: null, born: null });
      b.putWalked(DEL, 5n, "x");
      expect([b.walks(DEL).main, [...b.walked(DEL, 5n)], b.authorities()]).toEqual([{ lo: 5n, hi: 9n, resume: "r" }, ["x"], [DEL]]);
      b.putFetched("a", 100n);
      b.putFetched("b", 300n);
      expect([b.fetched("a"), b.fetched("b"), b.fetched("c")]).toEqual([true, true, false]);
      // the newest read at or before 250 is 200: the mint's coverage begins there, and older fetched marks go; the untracked
      // mint's facts keep to their own, shorter horizon
      b.trim(250n, 100n);
      expect(b.tracked(MINT)).toMatchObject({ since: 200n, broken: [] });
      expect([b.reads(MINT, 0n, 1_000n).map((r) => r.slot), b.facts(MINT, 0n, 1_000n).map((f) => f.signature), b.facts(TWIN, 0n, 1_000n).map((f) => f.signature)]).toEqual([[200n, 400n], ["b"], ["c"]]);
      expect([b.fetched("a"), b.fetched("b")]).toEqual([false, true]);
      b.trim(250n, 200n);
      expect(b.facts(TWIN, 0n, 1_000n)).toEqual([]);
    });
  }
});

describe("the issuer read on a chain (Backpack-like: its own mint authority, the issuer's shared delegate)", () => {
  /** Trades, issuance, redemptions and a holder's own burn between slots 1,000 and 3,000. */
  const history = (): ChainTx[] => [
    trade("t1", 1_100),
    issue("i1", 1_200, 5_000n),
    trade("t2", 1_300),
    redeem("r1", 1_400, 700n),
    ownBurn("o1", 1_500, 30n),
    issue("i2", 2_000, 9_000n, { to: 2, pre: 50n }),
    trade("t3", 2_500),
    trade("t4", 2_600),
  ];

  test("the first supply read starts its tracking: a range before it is the mint walk's; after it the issuer read answers the mint walk's issuer changes and multiplier updates, from the authorities' histories alone", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [trade("old", 100), trade("t0", 500), issue("i0", 600, 1n)], root: 1_000 });
    const old = issuerReader(chain.node("mint"));
    const { reader, view } = issuerSide(chain.node("issuer"));
    // its first read is at 1,000: it cannot vouch for anything after slot 900
    await expect(view.ledger(MINT, 900n, { upTo: 1_000n })).rejects.toThrow(IssuerUncovered);
    // the signing reader serves that reading from the mint walk, as before
    expect(issuerChanges(await reader.ledger(MINT, 400n, { upTo: 1_000n }))).toEqual(issuerChanges(await old.ledger(MINT, 400n, { upTo: 1_000n })));
    expect(chain.count("getSignaturesForAddress", "issuer", MINT)).toBe(1);
    chain.state.txs.push(...history());
    chain.state.root = 3_000;
    const fromMint = await old.ledger(MINT, 1_000n, { upTo: 3_000n });
    const before = chain.count("getSignaturesForAddress", "issuer", MINT);
    const fromIssuer = await reader.ledger(MINT, 1_000n, { upTo: 3_000n });
    // no fallback: the issuer read walked the mint authority and the delegate, never the mint
    expect(chain.count("getSignaturesForAddress", "issuer", MINT)).toBe(before);
    expect(issuerChanges(fromIssuer)).toEqual(issuerChanges(fromMint));
    expect(issuerChanges(fromIssuer).map((c) => c.signature)).toEqual(["i1", "i2"]);
    expect(updates(fromIssuer)).toEqual(updates(fromMint));
    expect(fromIssuer.reads).toEqual([{ slot: 1_000n, supply: 1_000_000_001n }, { slot: 3_000n, supply: 1_000_013_271n }]);
    // it fetched the authorities' transactions only: issuance and redemptions, no trade and no holder's own burn
    const fetched = chain.calls.filter((c) => c.who === "issuer" && c.method === "getTransaction").map((c) => c.params[0]);
    expect(fetched.filter((s) => s !== "t0" && s !== "i0").sort()).toEqual(["i1", "i2", "r1"]);
  });

  test("the supply at a slot: the newest read before it plus what the authorities' transactions show since; a holder's burn elsewhere leaves it above the truth, never below", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, root: 1_000 });
    const { view } = issuerSide(chain.node("issuer"));
    await expect(view.ledger(MINT, 1_000n)).resolves.toBeDefined();
    chain.state.txs.push(...history());
    chain.state.root = 3_000;
    const l = await view.ledger(MINT, 1_000n, { upTo: 3_000n });
    const exact = (s: number) => chain.supplyAt(MINT, s);
    for (const s of [1_000, 1_250, 1_450]) expect(supplyAt(l, BigInt(s))).toBe(exact(s));
    // the holder's own burn at 1,500 is in no authority's history: above the truth by it, from there on
    for (const s of [1_500, 2_100, 2_999]) expect(supplyAt(l, BigInt(s))).toBe(exact(s) + 30n);
    expect(supplyAt(l, 3_000n)).toBe(exact(3_000));
  });

  test("issuance no tracked authority signed is refused (UnseenIssuance), however the holders' burns that the authorities' transactions show fall beside it; the mint walk saw it as the issuer's", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [trade("old", 100)], root: 1_000 });
    const { reader, view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    // a mint by a key the issuer read does not track (one it lost), beside a larger redemption it does see
    chain.state.root = 20_000;
    await view.ledger(MINT, 1_000n, { upTo: 20_000n });
    chain.state.txs.push(redeem("r1", 20_200, 5_000n), { signature: "u1", slot: 20_300, tx: txOf(20_300, [mintTo(MINT, acct(5), STRANGER, 4_000n)]) });
    chain.state.root = 21_000;
    const err = await view.ledger(MINT, 1_000n, { upTo: 21_000n }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnseenIssuance);
    expect(err).toMatchObject({ lo: 20_000n, hi: 21_000n, excess: 4_000n });
    // the signer refuses the reading (not a read to ask again, not a fallback to the mint walk)
    await expect(corporateAction(reader, MINT, { slot: 20_900n, tickWad: 0n }, [{ slot: 20_100n, tickWad: 0n, multiplier: 1 }], { signing: true })).rejects.toThrow(UnseenIssuance);
    const old = await issuerReader(chain.node("mint")).ledger(MINT, 1_000n, { upTo: 21_000n });
    expect(issuerChanges(old).map((c) => c.signature)).toEqual(["u1"]);
  });

  test("an authority change is followed through the SetAuthority its old holder signed: the old one walked up to it and the new one from it, and on through a second change in the same interval", async () => {
    const mintAuthority = (root: number) => (root >= 1_400 ? MC : root >= 1_200 ? MB : MA);
    const chain = solanaChain({ mints: { [MINT]: backpack({ mintAuthority }) }, txs: [trade("old", 100), issue("i0", 900, 10n)], root: 1_000 });
    const old = issuerReader(chain.node("mint"));
    const { view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    chain.state.txs.push(
      issue("i1", 1_100, 100n),
      { signature: "s1", slot: 1_200, tx: txOf(1_200, [setAuthority(MINT, 0, MA, MB), setAuthority(MINT, 15, MA, MB)]) },
      issue("i2", 1_300, 200n, { authority: MB }),
      { signature: "s2", slot: 1_400, tx: txOf(1_400, [setAuthority(MINT, 0, MB, MC), setAuthority(MINT, 15, MB, MC)]) },
      issue("i3", 1_450, 400n, { authority: MC }),
      issue("i4", 2_700, 800n, { authority: MC }),
    );
    // read first at 1,500 (the mint names MC by then: two changes since the read before), then at 3,000
    chain.state.root = 1_500;
    const at1500 = await view.ledger(MINT, 1_000n, { upTo: 1_500n });
    expect(issuerChanges(at1500).map((c) => c.signature)).toEqual(["i1", "i2", "i3"]);
    chain.state.root = 3_000;
    const l = await view.ledger(MINT, 1_000n, { upTo: 3_000n });
    expect(issuerChanges(l)).toEqual(issuerChanges(await old.ledger(MINT, 1_000n, { upTo: 3_000n })));
    expect(issuerChanges(l).map((c) => c.signature)).toEqual(["i1", "i2", "i3", "i4"]);
  });

  test("a change the histories cannot explain breaks coverage across it (the mint walk serves those readings) and is covered again once a reading's history begins after it", async () => {
    // the mint names MB from slot 1,500 on, and no SetAuthority in MA's history leads there
    const chain = solanaChain({ mints: { [MINT]: backpack({ mintAuthority: (root) => (root >= 1_500 ? MB : MA) }) }, txs: [trade("old", 100)], root: 1_000 });
    const { reader, view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    chain.state.txs.push(issue("i1", 1_600, 70n, { authority: MB }));
    chain.state.root = 2_000;
    const err = await view.ledger(MINT, 1_000n, { upTo: 2_000n }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IssuerUncovered);
    expect(String((err as Error).message)).toContain("could not be followed");
    // the signing reader falls back to the mint walk for it
    expect(issuerChanges(await reader.ledger(MINT, 1_000n, { upTo: 2_000n })).map((c) => c.signature)).toEqual(["i1"]);
    // a reading whose history begins after the gap is the issuer read's again: MB tracked from it
    chain.state.txs.push(issue("i2", 2_500, 90n, { authority: MB }));
    chain.state.root = 3_000;
    expect(issuerChanges(await view.ledger(MINT, 2_000n, { upTo: 3_000n })).map((c) => c.signature)).toEqual(["i2"]);
  });

  test("a revoked mint authority (none) is followed too: nothing more to walk for it", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack({ mintAuthority: (root) => (root >= 1_500 ? null : MA) }) }, root: 1_000 });
    const { view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    chain.state.txs.push(issue("i1", 1_100, 5n), { signature: "s1", slot: 1_200, tx: txOf(1_200, [setAuthority(MINT, 0, MA, null), setAuthority(MINT, 15, MA, null)]) });
    chain.state.root = 2_000;
    expect(issuerChanges(await view.ledger(MINT, 1_000n, { upTo: 2_000n })).map((c) => c.signature)).toEqual(["i1"]);
    chain.state.root = 3_000;
    const pages = chain.count("getSignaturesForAddress", "issuer", MA);
    await view.ledger(MINT, 2_000n, { upTo: 3_000n });
    expect(chain.count("getSignaturesForAddress", "issuer", MA)).toBe(pages);
  });


  test("a shared delegate is walked once for every mint it serves; a mint whose first read comes after the delegate was walked past it reads what the delegate did there without walking it again", async () => {
    const LATE = addr(13);
    const LATE_MA = addr(14);
    const chain = solanaChain({ mints: { [MINT]: backpack(), [TWIN]: backpack({ mintAuthority: TWIN_MA }), [LATE]: backpack({ mintAuthority: LATE_MA }) }, root: 1_000 });
    const book = memoryActionBook();
    let t = 0;
    const { reader } = issuerSide(chain.node("walker"), { actions: book, walker: FAST, now: () => t });
    // floors at the first read: their next readings' histories are the issuer read's alone, so no mint walk beside it
    await reader.want(MINT, 1_000n);
    await reader.want(TWIN, 1_000n);
    expect((await reader.walkPass()).issuer).toMatchObject({ due: true, at: 1_000n, mints: [MINT, TWIN] });
    // a delegate's burn on the third mint, which only the delegate's history lists
    chain.state.txs.push(redeem("r1", 1_100, 10n), redeem("r2", 1_200, 20n, { mint: TWIN, authority: TWIN_MA }), issue("i1", 1_300, 30n), { signature: "d3", slot: 1_060, tx: txOf(1_060, [burn(LATE, acct(7), DEL, 7n)]) });
    chain.state.root = 2_000;
    t += 600_000;
    expect((await reader.walkPass()).issuer).toMatchObject({ due: true, at: 2_000n, behind: [], resting: [] });
    // one read of both mints a step, one listing of the shared delegate a step
    expect([chain.count("getMultipleAccounts"), chain.count("getAccountInfo")]).toEqual([2, 0]);
    expect(chain.count("getSignaturesForAddress", undefined, DEL)).toBe(1);
    // each transaction fetched once, though a mint authority's transactions are in the delegate's history too
    const fetched = chain.calls.filter((c) => c.method === "getTransaction").map((c) => c.params[0] as string);
    expect(Object.fromEntries([...new Set(fetched)].sort().map((s) => [s, fetched.filter((x) => x === s).length]))).toEqual({ d3: 1, i1: 1, r1: 1, r2: 1 });
    // the third mint's first read comes from an ask's node behind, at 1,050; its next reading's history is covered at once
    const ask = issuerSide(chain.node("ask", { root: () => 1_050 }), { actions: book });
    await ask.view.ledger(LATE, 1_050n);
    const later = issuerSide(chain.node("ask2"), { actions: book });
    const l = await later.view.ledger(LATE, 1_050n, { upTo: 2_000n });
    expect(issuerChanges(l)).toEqual([{ slot: 1_060n, signature: "d3", issuer: -7n, accounts: [{ account: acct(7), owner: null, pre: 0n, post: 0n }] }]);
    expect(chain.count("getSignaturesForAddress", "ask2", DEL)).toBe(0);
  });
});

describe("the issuer read kept and refused", () => {
  test("its tracking, reads, facts and authorities' walks are kept in the signer's sqlite: a restart reads the next ledger without walking anything again", async () => {
    const db = tempDb();
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [trade("old", 100)], root: 1_000 });
    const first = issuerSide(chain.node("before"), { actions: sqliteActionBook(db) });
    await first.view.ledger(MINT, 1_000n);
    chain.state.txs.push(issue("i1", 1_200, 5n), redeem("r1", 1_400, 3n));
    chain.state.root = 2_000;
    const l = await first.view.ledger(MINT, 1_000n, { upTo: 2_000n });
    // the signer restarts: a new reader over the same sqlite reads the same ledger, listing nothing and fetching nothing
    const again = issuerSide(chain.node("after"), { actions: sqliteActionBook(db) });
    expect(await again.view.ledger(MINT, 1_000n, { upTo: 2_000n })).toEqual(l);
    expect([chain.count("getSignaturesForAddress", "after"), chain.count("getTransaction", "after")]).toEqual([0, 0]);
  });

  test("a mint with an extension that could move tokens out of the supply's view (ConfidentialMintBurn) keeps the mint walk", async () => {
    const data = mintAccount({ mintAuthority: MA, freezeAuthority: DEL, delegate: DEL, scaled: { authority: MA, multiplier: 1 }, extraExtensions: [24] });
    const chain = solanaChain({ mints: { [MINT]: { data, base: 1_000n } }, txs: [trade("old", 100), issue("i0", 500, 7n)], root: 1_000 });
    const { reader, view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n).catch(() => {});
    chain.state.txs.push(issue("i1", 1_500, 9n));
    chain.state.root = 2_000;
    await expect(view.ledger(MINT, 1_000n, { upTo: 2_000n })).rejects.toThrow(/extension 24 could move tokens/);
    expect(issuerChanges(await reader.ledger(MINT, 1_000n, { upTo: 2_000n })).map((c) => c.signature)).toEqual(["i1"]);
    expect(chain.count("getSignaturesForAddress", "issuer", MINT)).toBeGreaterThan(0);
  });
});

describe("the owner's settlements (2026-12-01)", () => {
  test("the issuer read keeps a tracked mint's facts about 60 days at the measured slot time, longer than the multiplier rule's widest read before the whole history, and an untracked mint's a day", () => {
    // 60 × 86,400,000 ms / 214.5 ms and 86,400,000 ms / 214.5 ms, rounded up
    expect(SLOTS.measuredMs).toBe(214.5);
    expect([ISSUER_KEEP_SLOTS, ISSUER_UNTRACKED_SLOTS]).toEqual([24_167_833n, 402_798n]);
    // the fifth ×4 widening (16,800 × 4^5 = 17,203,200 slots, about 42.7 days) lies inside it, with about 17 days to spare
    expect(MULTIPLIER_LOOKBACK * MULTIPLIER_WIDEN ** 5n).toBe(17_203_200n);
    expect(ISSUER_KEEP_SLOTS - MULTIPLIER_LOOKBACK * MULTIPLIER_WIDEN ** 5n > BigInt(Math.ceil((14 * 86_400_000) / SLOTS.measuredMs))).toBe(true);
  });

  test("a feed a market reads is tracked before any listing round (its supply read and its authorities walked over the lookback before each read), so its first readings' histories are the issuer read's, never the mint walk's", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [trade("old", 100)], root: 1_000 });
    let t = 0;
    const { reader } = issuerSide(chain.node("walker"), { walker: FAST, now: () => t });
    // the market's feed has no round yet: nothing for the mint walk, and the issuer read tracks the mint
    reader.track([MINT]);
    expect((await reader.walkPass()).issuer).toMatchObject({ due: true, at: 1_000n, mints: [MINT] });
    chain.state.txs.push(trade("t1", 5_000), issue("i1", 12_000, 50n), redeem("r1", 24_000, 5n), trade("t2", 28_500));
    chain.state.root = 30_000;
    t += 600_000;
    const pass = await reader.walkPass();
    expect(pass.issuer).toMatchObject({ due: true, at: 30_000n, behind: [], resting: [] });
    expect([pass.walked, pass.current, reader.walkerStats()!.issuer!.tracking]).toEqual([[], [], 1]);
    // the listing round lands at 29,000; its first ticket's reading reads its history from 29,000 less the lookback
    const listing = 29_000n;
    expect(await corporateAction(reader, MINT, { slot: 29_900n, tickWad: 0n }, [{ slot: listing, tickWad: 0n, multiplier: 1 }], { signing: true })).toBeNull();
    expect(chain.count("getSignaturesForAddress", "walker", MINT)).toBe(0);
    // a mint the issuer read began reading only at its listing round needs the mint walk for that reading
    const late = issuerSide(chain.node("late"));
    await late.view.ledger(MINT, 29_000n, { upTo: 29_000n }).catch(() => {});
    const book = memoryActionBook();
    const fresh = issuerSide(chain.node("fresh"), { actions: book });
    expect(await corporateAction(fresh.reader, MINT, { slot: 29_900n, tickWad: 0n }, [{ slot: listing, tickWad: 0n, multiplier: 1 }], { signing: true })).toBeNull();
    expect(chain.count("getSignaturesForAddress", "fresh", MINT)).toBeGreaterThan(0);
  });

  test("a mint listed in the override (ELYSIUM_SIGNER_MINT_WALK_MINTS) is read by the mint walk whatever the switch says: issuance the issuer read refuses as unseen is the issuer's there, and the walker walks its own history", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [trade("old", 100)], root: 1_000 });
    let t = 0;
    const book = memoryActionBook();
    const listed = issuerReader(chain.node("walker"), { actions: book, read: "issuer", mintWalk: [MINT], walker: FAST, now: () => t });
    const view = listed.issuerView()!;
    await view.ledger(MINT, 1_000n);
    chain.state.root = 20_000;
    await view.ledger(MINT, 1_000n, { upTo: 20_000n });
    chain.state.txs.push({ signature: "u1", slot: 20_300, tx: txOf(20_300, [mintTo(MINT, acct(5), STRANGER, 4_000n)]) });
    chain.state.root = 21_000;
    // the issuer read alone refuses it; the signing reader reads the mint's own history for it
    await expect(view.ledger(MINT, 1_000n, { upTo: 21_000n })).rejects.toThrow(UnseenIssuance);
    const l = await listed.ledger(MINT, 4_200n, { upTo: 21_000n });
    expect(issuerChanges(l).map((c) => c.signature)).toEqual(["u1"]);
    expect(l.reads).toBeUndefined();
    expect(await corporateAction(listed, MINT, { slot: 20_900n, tickWad: 0n }, [{ slot: 20_100n, tickWad: 0n, multiplier: 1 }], { signing: true })).toBeNull();
    // the walker keeps its own history walked on, though its floor lies after the first supply read
    await listed.want(MINT, 5_000n);
    chain.state.txs.push(trade("t9", 21_500));
    chain.state.root = 22_000;
    t += 600_000;
    const listings = chain.count("getSignaturesForAddress", "walker", MINT);
    expect((await listed.walkPass()).walked).toEqual([MINT]);
    expect(chain.count("getSignaturesForAddress", "walker", MINT)).toBeGreaterThan(listings);
  });
});

describe("the walker's issuer step (the review's rules held for authorities)", () => {
  test("every kept mint read at once, at a slot no lower than its last read; every page of an authority asked at its stretch's own top; a node behind refuses and the step rests", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, root: 1_000 });
    let t = 0;
    let behind = false;
    const node = chain.node("walker", { root: () => (behind ? 2_500 : chain.state.root) });
    const { reader } = issuerSide(node, { walker: FAST, now: () => t });
    await reader.want(MINT, 1_000n);
    await reader.walkPass();
    chain.state.txs.push(...[issue("i1", 1_200, 5n), redeem("r1", 1_400, 3n)]);
    chain.state.root = 3_000;
    t += 600_000;
    await reader.walkPass();
    const reads = chain.calls.filter((c) => c.method === "getMultipleAccounts").map((c) => (c.params[1] as { minContextSlot?: number }).minContextSlot);
    expect(reads).toEqual([undefined, 1_000]);
    const pages = chain.calls.filter((c) => c.method === "getSignaturesForAddress" && [MA, DEL].includes(c.params[0] as string)).map((c) => (c.params[1] as { minContextSlot: number }).minContextSlot);
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.every((s) => s >= 3_000)).toBe(true);
    // a node behind the last read refuses the next one: the step fails, rests, and makes no call while it rests
    behind = true;
    t += 600_000;
    expect((await reader.walkPass()).issuer).toMatchObject({ due: true, failed: expect.stringContaining("-32016") });
    const calls = chain.calls.length;
    expect((await reader.walkPass()).issuer).toMatchObject({ due: false });
    expect(chain.calls.length).toBe(calls);
    behind = false;
    t += 600_000;
    expect((await reader.walkPass()).issuer).toMatchObject({ due: true, failed: null, at: 3_000n });
  });

  test("an ask takes an authority from the walker's slice at once: the slice's call in flight is aborted, the ask walks on from where it ended, and the slice counts as behind, never as a failed read", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, root: 1_000 });
    let entered!: () => void;
    const inside = new Promise<void>((res) => (entered = res));
    let aborted = 0;
    let hold = true;
    const walker = chain.node("walker", {
      hook: (method, _params, signal) =>
        method === "getTransaction" && hold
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
    const { reader } = issuerSide(walker, { walker: FAST, now: () => t });
    await reader.want(MINT, 1_000n);
    await reader.walkPass();
    chain.state.txs.push(...Array.from({ length: 12 }, (_, i) => issue(`i${i}`, 1_100 + i * 10, 1n)));
    chain.state.root = 2_000;
    t += 600_000;
    const pass = reader.walkPass();
    await inside;
    // the ask, through the same reader: it stops the slice of each of the mint's authorities and walks on itself
    const l = await reader.ledger(MINT, 1_000n, { upTo: 2_000n });
    expect([l.slot, issuerChanges(l).length, aborted]).toEqual([2_000n, 12, 1]);
    const p = await pass;
    expect(p.issuer!.resting).toEqual([]);
    expect(p.issuer!.behind.length + p.issuer!.walked.length).toBeGreaterThan(0);
  });

  test("with the issuer read signing, the walker walks a mint's own history only while its next reading's floor lies before the mint's first supply read", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack() }, txs: [trade("old", 100), trade("t0", 400), issue("i0", 450, 2n)], root: 1_000 });
    let t = 0;
    const { reader } = issuerSide(chain.node("walker"), { walker: FAST, now: () => t });
    // a floor before any read: its mint is walked as before, beside the issuer read's step
    await reader.want(MINT, 300n);
    const first = await reader.walkPass();
    expect([first.issuer?.at, first.walked]).toEqual([1_000n, [MINT]]);
    expect(chain.count("getSignaturesForAddress", "walker", MINT)).toBeGreaterThan(0);
    // its next floor lies after the first read: the mint's own history is walked no more
    chain.state.txs.push(trade("t1", 1_500), issue("i1", 1_600, 3n));
    chain.state.root = 3_000;
    t += 600_000;
    await reader.want(MINT, 1_200n);
    const listed = chain.count("getSignaturesForAddress", "walker", MINT);
    const later = await reader.walkPass();
    expect([later.walked, later.current, chain.count("getSignaturesForAddress", "walker", MINT)]).toEqual([[], [], listed]);
    expect(issuerChanges(await reader.ledger(MINT, 1_200n, { upTo: 3_000n })).map((c) => c.signature)).toEqual(["i1"]);
  });
});

describe("the rules read the same verdicts both ways", () => {
  /** Four holders of 1,000,000 each: the whole supply. */
  const HOLDERS = [1, 2, 3, 4];
  /** One transaction per holder, `step` slots apart from `from`: the issuer's MintTo (or, with `burnBy`, its delegate's Burn) taking each balance b to b·n/m. */
  const adjustment = (tag: string, from: number, step: number, n: bigint, m: bigint, o: { burnBy?: string; balance?: bigint } = {}): ChainTx[] =>
    HOLDERS.map((h, i) => {
      const slot = from + i * step;
      const pre = o.balance ?? 1_000_000n;
      const post = (pre * n) / m;
      const ix = o.burnBy ? burn(MINT, acct(h), o.burnBy, pre - post) : mintTo(MINT, acct(h), MA, post - pre);
      const bal: Bal = { account: acct(h), owner: owner(h), mint: MINT, pre, post };
      return { signature: `${tag}${h}`, slot, tx: txOf(slot, [ix, updateMultiplier(MINT, MA, 1)], { extra: [DEL], balances: [bal] }) };
    });
  const anchors = [{ slot: 20_000n, tickWad: 0n, multiplier: 1 }];

  for (const [name, txs, ratio] of [
    ["a 2:1 split by the mint authority's MintTo to every holder", () => adjustment("s", 21_000, 100, 2n, 1n), "2:1"],
    ["a 1:2 reverse split by the permanent delegate's Burn from every holder", () => adjustment("r", 21_000, 100, 1n, 2n, { burnBy: DEL }), "1:2"],
  ] as const) {
    test(`${name}: flagged from the same anchor with the same evidence, and inside it the signer waits on the same burst`, async () => {
      const chain = solanaChain({ mints: { [MINT]: backpack({ supply: 4_000_000n }) }, txs: [trade("t0", 900)], root: 1_000 });
      const old = issuerReader(chain.node("mint"));
      const { reader, view } = issuerSide(chain.node("issuer"));
      await view.ledger(MINT, 1_000n);
      chain.state.txs.push(trade("t1", 5_000), redeem("r0", 6_000, 40n, { from: 30 }), ...txs(), trade("t2", 21_150));
      // inside the burst: both ways refuse while signing, on the same burst
      chain.state.root = 21_250;
      const reading = { slot: 21_220n, tickWad: ticks(ratio === "2:1" ? -6_931 : 6_931) };
      const insideOld = await corporateAction(old, MINT, reading, anchors, { signing: true }).catch((e: unknown) => e);
      const insideNew = await corporateAction(reader, MINT, reading, anchors, { signing: true }).catch((e: unknown) => e);
      expect(insideOld).toBeInstanceOf(AdjustmentUnderWay);
      expect(insideNew).toBeInstanceOf(AdjustmentUnderWay);
      expect((insideNew as AdjustmentUnderWay).burst).toEqual((insideOld as AdjustmentUnderWay).burst);
      // after it has been quiet for BURST_GAP slots: the same split from the same anchor, the same evidence
      chain.state.root = 21_300 + Number(BURST_GAP) + 500;
      const after = { slot: BigInt(chain.state.root - 100), tickWad: reading.tickWad };
      const a = await corporateAction(old, MINT, after, anchors, { signing: true });
      const b = await corporateAction(reader, MINT, after, anchors, { signing: true });
      // strict equality first: bun's toMatchObject writes its asymmetric matchers over the fields it read
      expect(b).toEqual(a);
      expect(a).toMatchObject({ kind: "split", anchor: 20_000n, evidence: expect.stringContaining(`;ratio=${ratio};cover=1.000;holders=4;`) });
      // and the issuer read answered it from the authorities alone (no fallback to the mint's history)
      expect(chain.count("getSignaturesForAddress", "issuer", MINT)).toBe(0);
    });
  }

  test("issuance a holder causes beside a split-sized move is no split either way; a reading across nothing is null either way", async () => {
    const chain = solanaChain({ mints: { [MINT]: backpack({ supply: 4_000_000n }) }, txs: [trade("old", 100)], root: 1_000 });
    const old = issuerReader(chain.node("mint"));
    const { reader, view } = issuerSide(chain.node("issuer"));
    await view.ledger(MINT, 1_000n);
    // one withdrawal into a fresh account, the size of a 2:1 split
    chain.state.txs.push(issue("w1", 21_000, 4_000_000n, { to: 9 }));
    chain.state.root = 30_000;
    for (const r of [20_500n, 21_500n, 29_000n]) {
      const reading = { slot: r, tickWad: ticks(-6_931) };
      expect(await corporateAction(reader, MINT, reading, anchors, { signing: true })).toEqual(await corporateAction(old, MINT, reading, anchors, { signing: true }));
    }
    expect(await corporateAction(reader, MINT, { slot: 29_000n, tickWad: 0n }, anchors, { signing: true })).toBeNull();
  });

  test("the multiplier rule reads an unlogged anchor's multiplier from the same UpdateMultiplier history (an xStocks-like mint: its three authorities apart); where that history begins before the first read, the mint walk serves it", async () => {
    const scaled = (root: number) => (root >= 20_500 ? { authority: XSCALED, multiplier: 2, newMultiplier: 2, effectiveAt: 0 } : { authority: XSCALED, multiplier: 1, newMultiplier: 1, effectiveAt: 0 });
    const data = (root: number) => mintAccount({ mintAuthority: XMA, freezeAuthority: XDEL, delegate: XDEL, scaled: scaled(root) });
    const chain = solanaChain({ mints: { [XMINT]: { data, base: 10_000_000n } }, txs: [trade("old", 100, XMINT)], root: 1_000 });
    const old = issuerReader(chain.node("mint"));
    const { reader, view } = issuerSide(chain.node("issuer"));
    await view.ledger(XMINT, 1_000n);
    chain.state.txs.push(
      { signature: "u1", slot: 10_000, tx: txOf(10_000, [updateMultiplier(XMINT, XSCALED, 1)]) },
      trade("t1", 15_000, XMINT),
      { signature: "m1", slot: 18_000, tx: txOf(18_000, [mintTo(XMINT, acct(3), XMA, 500n)]) },
      // a 2:1 split folded into the multiplier, applied at once after the anchor
      { signature: "u2", slot: 20_500, tx: txOf(20_500, [updateMultiplier(XMINT, XSCALED, 2)]) },
    );
    chain.state.root = 25_000;
    const unlogged = [{ slot: 20_000n, tickWad: 0n }];
    const reading = { slot: 24_000n, tickWad: ticks(-6_931) };
    const a = await corporateAction(old, XMINT, reading, unlogged, { signing: true });
    expect(await corporateAction(view, XMINT, reading, unlogged, { signing: true })).toEqual(a);
    expect(a).toMatchObject({ kind: "multiplier", anchor: 20_000n, evidence: expect.stringContaining(";from=hist;") });
    // the issuer read walked the multiplier authority and the others, never the mint
    expect(chain.count("getSignaturesForAddress", "issuer", XMINT)).toBe(0);
    expect(chain.count("getSignaturesForAddress", "issuer", XSCALED)).toBeGreaterThan(0);
    // an anchor whose in-force multiplier only an update before the first read fixes: the view cannot vouch, the signing reader falls back
    const early = [{ slot: 5_000n, tickWad: 0n }];
    const fromOld = await corporateAction(old, XMINT, reading, early, { signing: true }).catch((e: unknown) => e);
    await expect(corporateAction(view, XMINT, reading, early, { signing: true })).rejects.toThrow(IssuerUncovered);
    expect(await corporateAction(reader, XMINT, reading, early, { signing: true }).catch((e: unknown) => e)).toEqual(fromOld);
  });
});
