// Corporate actions in the issuers' data (signer/actions.ts): the mint parser on three real issuer mints read from
// mainnet (fixtures/stock-mints.json), the split ratios, the supply change a transaction makes (and the holders' balances
// the issuer's part touched), both rules from every anchor and their edges (a split charged to the first reading after
// it, whenever it is read; Backpack only; the issuer's own changes only; holders scaled pro rata, whatever the price did;
// bursts measured whole; the newest crossing anchor named; a multiplier change only when it is a step's size), the
// signer's wait inside an adjustment, finality before the walk, the watchdog's check of logged evidence (a node behind is
// a wait; uncertain block times page), the block-time books, and the reader over an RPC (block times from a node that
// holds the slot, a slot with no block, a node that has not confirmed the slot yet, the mint's finalized history walked
// once and kept: past any cache, past one
// ask's pages, forward only, a fresh stretch above a stale one, the timer that keeps it current, across a restart, two
// asks at once, a slot listed in another order, the mint's creation, the time budget).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SLOTS, SOLANA_PROGRAMS } from "@sagitta/config/solana";
import { base58Encode } from "@sagitta/sdk";
import { openDatabase } from "../src/db/sqlite";
import type { BoundRpc } from "../src/rpc/solana";
import {
  AdjustmentUnderWay,
  anchorsBefore,
  BURST_GAP,
  BURST_WAIT_MAX,
  burstAround,
  burstsOf,
  corporateAction,
  HISTORY_LOOKBACK,
  IssuerNotFinal,
  IssuerNotRead,
  issuerKeyOf,
  issuerReader,
  issuerStateOf,
  KEEP_CURRENT_MS,
  loggedMultiplier,
  loggedStep,
  memorySupplyBook,
  memoryTimeBook,
  MINT_HISTORY,
  MULTIPLIER_LOOKBACK,
  multiplierFromHistory,
  multiplierStep,
  multiplierUpdatesOf,
  MultiplierUnknown,
  NEXT_BLOCK_MAX,
  NoBlock,
  rateMeter,
  recheckLogged,
  SlotNotConfirmed,
  splitAcross,
  splitMove,
  splitRatio,
  sqliteSupplyBook,
  sqliteTimeBook,
  supplyAt,
  supplyChangeOf,
  uncoverableWhy,
  WalkStopped,
  type MintTx,
  type ScaledUi,
} from "../src/signer/actions";
import fixture from "./fixtures/stock-mints.json";
import stockTxs from "./fixtures/stock-txs.json";
import { adjust, BACKPACK, change, fakeIssuer, split, ticks, timeOf, update } from "./issuer";

const TOKEN_2022_PROGRAM: string = SOLANA_PROGRAMS.token2022;
const getBase58Decoder = () => ({ decode: base58Encode });
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
/** A sqlite file of its own, removed after the test (the signer's database stands in). */
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "sagitta-actions-"));
  const db = openDatabase(join(dir, "signer.sqlite"));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
};

const AAPLX = "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp";
const SPYON = "k18WJUULWheRkSpSquYGdNNmtuE2Vbw1hpuUi92ondo";
const BA = "BArimz1PcKZr8PcPh3tcZ2dg4S7FJLk3cw6R5F8GsHKg";
const mintOf = (m: string) => {
  const a = (fixture.accounts as Record<string, { owner: string; data: string }>)[m]!;
  return { owner: a.owner, data: Uint8Array.from(Buffer.from(a.data, "base64")) };
};
/** A mint's account with its ScaledUiAmount schedule set as given (the extension's fields rewritten in place). */
const withSchedule = (data: Uint8Array, s: ScaledUi): Uint8Array => {
  const d = Uint8Array.from(data);
  const v = new DataView(d.buffer);
  for (let at = 166; at + 4 <= d.length; ) {
    const type = v.getUint16(at, true);
    const len = v.getUint16(at + 2, true);
    if (type === 0) break;
    if (type === 25) {
      const x = at + 4 + 32;
      v.setFloat64(x, s.multiplier, true);
      v.setBigInt64(x + 8, BigInt(s.effectiveAt), true);
      v.setFloat64(x + 16, s.newMultiplier, true);
      return d;
    }
    at += 4 + len;
  }
  throw new Error("no ScaledUiAmount extension");
};
const label = (before: bigint, after: bigint) => splitRatio(before, after)?.label ?? null;
/** A 2:1 split folded into the multiplier (xStocks' way): a step's size. */
const twoForOne = (effectiveAt: number): ScaledUi => ({ multiplier: 1.0026642, newMultiplier: 2.0053284, effectiveAt });
/** A dividend's update (AAPLx's, read on mainnet): about 6 ticks. */
const dividend = (effectiveAt: number): ScaledUi => ({ multiplier: 1.0026642, newMultiplier: 1.003269, effectiveAt });

describe("the issuer's mint, read as the chain holds it", () => {
  test("xStocks schedules a change ahead: AAPLx keeps its old multiplier beside the new one and when it takes effect", () => {
    const { owner, data } = mintOf(AAPLX);
    expect(issuerStateOf(owner, data)).toEqual({
      supply: 15_376_064_892_680n,
      scaled: { multiplier: 1.0032690125398187, newMultiplier: 1.0038023030588032, effectiveAt: 1_794_447_000 },
      mintAuthority: "7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj",
      freezeAuthority: "JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs",
      permanentDelegate: "5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq",
      // the issuer read's third authority (xStocks' shared multiplier key), and every extension it carries
      scaledAuthority: "S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS",
      extensions: [18, 12, 6, 25, 26, 4, 14, 19],
    });
  });

  test("Ondo applies one at once: SPYon's two multipliers are equal, the effective time is the update's; no permanent delegate", () => {
    const { owner, data } = mintOf(SPYON);
    expect(issuerStateOf(owner, data)).toMatchObject({ supply: 1_515_193_470_794n, scaled: { multiplier: 1.0094730727840426, newMultiplier: 1.0094730727840426, effectiveAt: 1_792_155_555 }, permanentDelegate: null });
  });

  test("Backpack carries the extension unused, and its freeze authority is its permanent delegate", () => {
    const { owner, data } = mintOf(BA);
    const s = issuerStateOf(owner, data);
    // its multiplier authority is its own mint-authority PDA
    expect(s).toEqual({
      supply: 909_175_443n,
      scaled: { multiplier: 1, newMultiplier: 1, effectiveAt: 0 },
      mintAuthority: "2cvL5ctqB4sgDwHW3zYR1wbULu7KeV7UJ9xHcHrTyDyx",
      freezeAuthority: BACKPACK,
      permanentDelegate: BACKPACK,
      scaledAuthority: "2cvL5ctqB4sgDwHW3zYR1wbULu7KeV7UJ9xHcHrTyDyx",
      extensions: [18, 12, 6, 26, 4, 14, 25, 19],
    });
    // the issuer read covers every issuer's mints: none carries an extension that moves tokens out of the supply's view
    for (const m of [AAPLX, SPYON, BA]) expect(uncoverableWhy(issuerStateOf(mintOf(m).owner, mintOf(m).data))).toBeNull();
    expect(uncoverableWhy({ extensions: [12, 24, 25] })).toContain("extension 24 could move tokens");
    // the issuer by config's snapshot, or by the mint's own authorities for one minted since
    expect([issuerKeyOf(BA, s), issuerKeyOf(AAPLX, s), issuerKeyOf("NewBackpackMint1111111111111111111111111111", s), issuerKeyOf("Unknown11111111111111111111111111111111111", { mintAuthority: null, freezeAuthority: null })]).toEqual(["backpack", "xstocks", "backpack", null]);
  });

  test("a legacy mint has no extensions; a non-mint is refused", () => {
    const legacy = new Uint8Array(82);
    new DataView(legacy.buffer).setBigUint64(36, 77n, true);
    expect(issuerStateOf("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", legacy)).toEqual({ supply: 77n, scaled: null, mintAuthority: null, freezeAuthority: null, permanentDelegate: null, scaledAuthority: null, extensions: [] });
    expect(() => issuerStateOf("11111111111111111111111111111111", legacy)).toThrow(/not a mint/);
    const { owner, data } = mintOf(BA);
    const notMint = Uint8Array.from(data);
    notMint[165] = 2;
    expect(() => issuerStateOf(owner, notMint)).toThrow(/account type/);
    expect(() => issuerStateOf(owner, data.slice(0, 200))).toThrow(/runs past/);
  });
});

describe("the split ratios (proposed: coprime n:m to 10, whole splits to 100:1 either way, within 3%)", () => {
  test("whole splits, reverse splits and the small ratios; the closest one named", () => {
    expect([label(1_000_000n, 4_000_000n), label(1_000_000n, 2_000_000n), label(1_000_000n, 1_500_000n), label(3_000_000n, 2_000_000n), label(1_000_000n, 100_000n)]).toEqual(["4:1", "2:1", "3:2", "2:3", "1:10"]);
    // the recent large splits and deep reverse splits (S11d review, finding 7): ORLY 15:1, GOOGL 20:1, CMG 50:1
    expect([label(1_000_000n, 15_000_000n), label(1_000_000n, 20_000_000n), label(1_000_000n, 50_000_000n), label(1_000_000n, 100_000_000n)]).toEqual(["15:1", "20:1", "50:1", "100:1"]);
    expect([label(15_000_000n, 1_000_000n), label(50_000_000n, 1_000_000n), label(30_000_000n, 1_000_000n)]).toEqual(["1:15", "1:50", "1:30"]);
    // within 3% (issuance during the adjustment), not past it
    expect(label(1_000_000n, 4_116_000n)).toBe("4:1");
    expect(label(1_000_000n, 4_130_000n)).toBeNull();
    expect(label(1_000_000n, 15_400_000n)).toBe("15:1");
    // ordinary issuance, or nothing at all: between 2:3 and 3:2 is never a split
    for (const after of [1_000_000n, 1_200_000n, 1_330_000n, 800_000n, 0n]) expect(label(1_000_000n, after), String(after)).toBeNull();
    expect(splitRatio(0n, 1n)).toBeNull();
    // the move each makes in the raw-unit price
    expect(Math.round(splitMove(splitRatio(1n, 2n)!))).toBe(-6_932);
    expect(Math.round(splitMove(splitRatio(1n, 4n)!))).toBe(-13_864);
    expect(Math.round(splitMove(splitRatio(10n, 1n)!))).toBe(23_027);
  });
});

/** A token-program instruction's data: its tag and a u64 amount (and decimals for the Checked forms). */
const tokenData = (tag: number, amount: bigint) => {
  const d = new Uint8Array(tag === 14 || tag === 15 ? 10 : 9);
  d[0] = tag;
  new DataView(d.buffer).setBigUint64(1, amount, true);
  return getBase58Decoder().decode(d);
};
/** A token balance as getTransaction's meta lists it. */
const balance = (accountIndex: number, amount: bigint, owner: string, mint = BA) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: amount.toString() } });

describe("the supply change a transaction makes", () => {
  const HOLDER = "Ho1der1111111111111111111111111111111111111";
  const AUTH = "2cvL5ctqB4sgDwHW3zYR1wbULu7KeV7UJ9xHcHrTyDyx";
  const OTHER = "AAPLxOther111111111111111111111111111111111";
  const ACCT = "TokenAcct111111111111111111111111111111111";
  const tx = (o: { err?: unknown; top: { program: number; accounts: number[]; data: string }[]; inner?: { program: number; accounts: number[]; data: string }[]; loaded?: string[]; pre?: ReturnType<typeof balance>[]; post?: ReturnType<typeof balance>[] }): MintTx => ({
    slot: 10,
    meta: {
      err: o.err ?? null,
      innerInstructions: o.inner ? [{ index: 0, instructions: o.inner.map((i) => ({ programIdIndex: i.program, accounts: i.accounts, data: i.data })) }] : [],
      loadedAddresses: { writable: o.loaded ?? [], readonly: [] },
      preTokenBalances: o.pre ?? [],
      postTokenBalances: o.post ?? [],
    },
    // keys: 0 the fee payer, 1 Token-2022, 2 the mint, 3 a token account, 4 the mint authority, 5 the permanent delegate, 6 a holder, 7 another mint
    transaction: { message: { accountKeys: ["Payer11111111111111111111111111111111111111", TOKEN_2022_PROGRAM, BA, ACCT, AUTH, BACKPACK, HOLDER, OTHER], instructions: o.top.map((i) => ({ programIdIndex: i.program, accounts: i.accounts, data: i.data })) } },
  });

  test("mints count for the issuer; burns by the permanent delegate count for it, a holder's own burn never does", () => {
    expect(supplyChangeOf(tx({ top: [{ program: 1, accounts: [2, 3, 4], data: tokenData(7, 3_000n) }] }), BA, BACKPACK)).toMatchObject({ net: 3_000n, issuer: 3_000n });
    expect(supplyChangeOf(tx({ top: [{ program: 1, accounts: [3, 2, 5], data: tokenData(15, 750n) }] }), BA, BACKPACK)).toMatchObject({ net: -750n, issuer: -750n });
    expect(supplyChangeOf(tx({ top: [{ program: 1, accounts: [3, 2, 6], data: tokenData(8, 999n) }] }), BA, BACKPACK)).toEqual({ net: -999n, issuer: 0n, accounts: [] });
    // a CPI's MintToChecked on a mint loaded from a lookup table (key 8), beside another mint's mint and a transfer
    const cpi = tx({
      top: [{ program: 1, accounts: [7, 3, 4], data: tokenData(7, 5n) }],
      inner: [
        { program: 1, accounts: [8, 3, 4], data: tokenData(14, 40n) },
        { program: 1, accounts: [3, 8, 3, 6], data: tokenData(12, 10n) },
      ],
      loaded: [BA],
    });
    expect(supplyChangeOf(cpi, BA, BACKPACK)).toMatchObject({ net: 40n, issuer: 40n });
    // a failed transaction changed nothing
    expect(supplyChangeOf(tx({ err: { InstructionError: [0, "Custom"] }, top: [{ program: 1, accounts: [2, 3, 4], data: tokenData(7, 3_000n) }] }), BA, BACKPACK)).toEqual({ net: 0n, issuer: 0n, accounts: [] });
  });

  test("the issuer's part names the token accounts it touched, with their balances either side from the transaction's own token balances (S11d review 3, finding 3)", () => {
    // a mint into a holder's account that held 1,000 (owner from the balances); another mint's balance at the same index is not this mint's
    const mint = tx({ top: [{ program: 1, accounts: [2, 3, 4], data: tokenData(7, 1_000n) }], pre: [balance(3, 1_000n, HOLDER), balance(3, 9n, HOLDER, OTHER)], post: [balance(3, 2_000n, HOLDER)] });
    expect(supplyChangeOf(mint, BA, BACKPACK).accounts).toEqual([{ account: ACCT, owner: HOLDER, pre: 1_000n, post: 2_000n }]);
    // a mint that creates the account: nothing before it
    const fresh = tx({ top: [{ program: 1, accounts: [2, 3, 4], data: tokenData(7, 500n) }], post: [balance(3, 500n, HOLDER)] });
    expect(supplyChangeOf(fresh, BA, BACKPACK).accounts).toEqual([{ account: ACCT, owner: HOLDER, pre: 0n, post: 500n }]);
    // the permanent delegate's burn (a reverse split's way) names the account it burned from
    const burn = tx({ top: [{ program: 1, accounts: [3, 2, 5], data: tokenData(15, 750n) }], pre: [balance(3, 1_000n, HOLDER)], post: [balance(3, 250n, HOLDER)] });
    expect(supplyChangeOf(burn, BA, BACKPACK).accounts).toEqual([{ account: ACCT, owner: HOLDER, pre: 1_000n, post: 250n }]);
  });
});

describe("an anchor the other box signed: the mint's UpdateMultiplier history (owner, 2026-11-15)", () => {
  const BA_MINT = "BArimz1PcKZr8PcPh3tcZ2dg4S7FJLk3cw6R5F8GsHKg";
  const SPYON = "k18WJUULWheRkSpSquYGdNNmtuE2Vbw1hpuUi92ondo";
  const reading = (slot: bigint) => ({ slot, tickWad: 0n });

  test("a real Backpack transaction's UpdateMultiplier: Token-2022's ScaledUiAmount extension, multiplier 1 at time 0", () => {
    expect(multiplierUpdatesOf(stockTxs.tx as unknown as MintTx, BA_MINT)).toEqual([{ multiplier: 1, effectiveAt: 0 }]);
    expect(multiplierUpdatesOf(stockTxs.tx as unknown as MintTx, SPYON)).toEqual([]);
    // a failed transaction moved nothing
    expect(multiplierUpdatesOf({ ...stockTxs.tx, meta: { ...stockTxs.tx.meta, err: { InstructionError: [0, "Custom"] } } } as unknown as MintTx, BA_MINT)).toEqual([]);
  });

  test("an update applied at once after an unlogged anchor is never missed: measured from the update in force at the anchor", async () => {
    // Ondo applies at once: the extension's two fields equal after a 2:1 change at slot 1,500, the old value gone from it
    const scaled = { multiplier: 2.0, newMultiplier: 2.0, effectiveAt: timeOf(1_500n) };
    const issuer = fakeIssuer({ scaled, multipliers: [update(500n, 1.0), update(1_500n, 2.0)] });
    const a = await corporateAction(issuer, SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }]);
    expect(a).toMatchObject({ kind: "multiplier", anchor: 1_000n });
    expect(a!.evidence).toContain("was=1;now=2;from=hist;");
    expect(a!.evidence).toContain(";u=1500");
    // logged with the anchor's reading here: the log's word, no history read
    const logged = fakeIssuer({ scaled, multipliers: [] });
    expect((await corporateAction(logged, SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n, multiplier: 1.0 }]))!.evidence).toContain("from=log");
    expect(logged.calls.some((c) => c.startsWith("ledger:"))).toBe(false);
    // no update since the anchor: the extension stood throughout, no step
    expect(await corporateAction(fakeIssuer({ scaled, multipliers: [update(500n, 2.0)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).toBeNull();
    // a dividend-sized update since the anchor makes no step
    expect(await corporateAction(fakeIssuer({ scaled: { multiplier: 1.004, newMultiplier: 1.004, effectiveAt: timeOf(1_500n) }, multipliers: [update(500n, 1.0), update(1_500n, 1.004)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).toBeNull();
  });

  test("an update applied at once and then a schedule: the history is read whatever the extension shows now, so the change applied at once is never missed (S11e review, findings 11 and 16)", async () => {
    const week = 7 * 86_400;
    // at slot 1,500 a 2:1 change applied at once; at 1,800 the issuer scheduled its next update for next week, so the
    // extension now shows the schedule (m 2, n 2.02), the change applied at once gone from it
    const scaled = { multiplier: 2.0, newMultiplier: 2.02, effectiveAt: timeOf(1_800n) + week };
    const issuer = fakeIssuer({ scaled, multipliers: [update(500n, 1.0), update(1_500n, 2.0), update(1_800n, 2.02, timeOf(1_800n) + week)] });
    const a = await corporateAction(issuer, SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }]);
    expect(a).toMatchObject({ kind: "multiplier", anchor: 1_000n });
    expect(a!.evidence).toContain("was=1;now=2;from=hist;");
    // the watchdog checks it by the same history
    expect(await recheckLogged(issuer, SPYON, reading(2_000n), loggedStep(`jupiter:h:1:step=multiplier(${a!.evidence}):mult=2:prev=none`)!)).toBe("ok");
    // nothing before the anchor in the history read: refused for now (the box whose log holds the anchor signs it), never
    // signed unflagged
    await expect(corporateAction(fakeIssuer({ scaled, multipliers: [update(1_500n, 2.0), update(1_800n, 2.02, timeOf(1_800n) + week)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).rejects.toBeInstanceOf(MultiplierUnknown);
    // only a schedule since the anchor (a schedule never sets the multiplier): no step, and none refused for want of history
    const pending = { multiplier: 1.0, newMultiplier: 2.02, effectiveAt: timeOf(1_800n) + week };
    expect(await corporateAction(fakeIssuer({ scaled: pending, multipliers: [update(500n, 1.0), update(1_800n, 2.02, timeOf(1_800n) + week)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).toBeNull();
    expect(await corporateAction(fakeIssuer({ scaled: pending, multipliers: [update(1_800n, 2.02, timeOf(1_800n) + week)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).toBeNull();
    // a schedule pending at the anchor leaves in force what the latest update applied at once before it set
    expect(await multiplierFromHistory(fakeIssuer(), [update(300n, 1.5), update(500n, 3.0, timeOf(1_200n))], 1_000n)).toMatchObject({ multiplier: 1.5 });
  });

  test("the history read shows no update fixing the anchor's multiplier: refused for now (MultiplierUnknown), the reading's slot finalized first", async () => {
    const scaled = { multiplier: 2.0, newMultiplier: 2.0, effectiveAt: timeOf(1_500n) };
    await expect(corporateAction(fakeIssuer({ scaled, multipliers: [update(1_500n, 2.0)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).rejects.toBeInstanceOf(MultiplierUnknown);
    // a schedule still pending at the anchor leaves it unknown too
    await expect(corporateAction(fakeIssuer({ scaled, multipliers: [update(500n, 3.0, timeOf(1_200n)), update(1_500n, 2.0)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).rejects.toBeInstanceOf(MultiplierUnknown);
    // one that had come by the anchor fixes it
    expect(await multiplierFromHistory(fakeIssuer(), [update(500n, 3.0, timeOf(900n))], 1_000n)).toMatchObject({ multiplier: 3.0 });
    // the reading's slot not finalized yet: a wait, never a guess
    await expect(corporateAction(fakeIssuer({ scaled, multipliers: [update(500n, 1.0), update(1_500n, 2.0)] }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }], { finalized: 1_900n })).rejects.toBeInstanceOf(IssuerNotFinal);
  });

  test("the watchdog checks a flag measured through the history by the same history", async () => {
    const scaled = { multiplier: 2.0, newMultiplier: 2.0, effectiveAt: timeOf(1_500n) };
    const issuer = fakeIssuer({ scaled, multipliers: [update(500n, 1.0), update(1_500n, 2.0)] });
    const a = await corporateAction(issuer, SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }]);
    const logged = loggedStep(`jupiter:h:1:step=multiplier(${a!.evidence}):mult=2:prev=none`)!;
    expect(await recheckLogged(issuer, SPYON, reading(2_000n), logged)).toBe("ok");
    // a history here with no update between them: a mismatch
    expect(await recheckLogged(fakeIssuer({ scaled, multipliers: [update(500n, 1.0)] }), SPYON, reading(2_000n), logged)).toMatchObject({ why: expect.stringContaining("shows no update between") });
  });

  test("an update applied at once with effective time 0 leaves the extension looking never updated; the history is read all the same, so its step is never missed (S11e review 2, finding 1)", async () => {
    // Token-2022 floors the time to 0 and copies the new multiplier in: m = n = 2, e = 0, as a mint never updated reads
    const zero = { multiplier: 2.0, newMultiplier: 2.0, effectiveAt: 0 };
    const issuer = fakeIssuer({ scaled: zero, multipliers: [update(500n, 1.0, 0), update(1_500n, 2.0, 0)] });
    const a = await corporateAction(issuer, BA_MINT, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }]);
    expect(a).toMatchObject({ kind: "multiplier", anchor: 1_000n, evidence: expect.stringContaining("was=1;now=2;from=hist;") });
    // an update sent with time 0 applied at once whatever its block time says: none is read for it
    expect(issuer.calls.filter((c) => c.startsWith("blockTime"))).toEqual([]);
    // Backpack's updates of 1 at time 0 on both sides: no change, and never refused for want of history
    expect(await corporateAction(fakeIssuer({ scaled: { multiplier: 1, newMultiplier: 1, effectiveAt: 0 }, multipliers: [update(500n, 1, 0), update(1_500n, 1, 0)] }), BA_MINT, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).toBeNull();
  });

  test("where the first read fixes nothing, the history is read further back, at last from the mint's creation, until an update fixes the anchor's multiplier (S11e review 2, findings 1 and 6)", async () => {
    // the update in force at the anchor (100,000) landed at 50,000, more than MULTIPLIER_LOOKBACK before it
    const issuer = fakeIssuer({ scaled: { multiplier: 2.0, newMultiplier: 2.0, effectiveAt: 0 }, multipliers: [update(50_000n, 1.0, 0), update(150_000n, 2.0, 0)], finalized: 300_000n });
    expect(await corporateAction(issuer, BA_MINT, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }])).toMatchObject({ kind: "multiplier", anchor: 100_000n, evidence: expect.stringContaining("was=1;now=2;from=hist;") });
    expect(issuer.calls.filter((c) => c.startsWith("ledger:"))).toEqual([`ledger:${BA_MINT}:${100_000n - MULTIPLIER_LOOKBACK}`, `ledger:${BA_MINT}:${100_000n - 4n * MULTIPLIER_LOOKBACK}`]);
    // a quiet Backpack mint whose last update before the anchor is days back: read from its creation, no change
    const quiet = fakeIssuer({ scaled: { multiplier: 1, newMultiplier: 1, effectiveAt: 0 }, multipliers: [update(10_000n, 1, 0), update(150_000n, 1, 0)], finalized: 300_000n });
    expect(await corporateAction(quiet, BA_MINT, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }])).toBeNull();
    expect(quiet.calls).toContain(`ledger:${BA_MINT}:0`);
    // the watchdog checks such a flag by the same widening read
    const a = await corporateAction(issuer, BA_MINT, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }]);
    expect(await recheckLogged(issuer, BA_MINT, reading(200_000n), loggedStep(`jupiter:h:1:step=multiplier(${a!.evidence}):mult=2:prev=none`)!)).toBe("ok");
  });

  test("two boxes whose anchors cross, a dividend applied at once after both: each measures the other's anchor from the history and signs, neither refuses (S11e review 2, finding 6)", async () => {
    // Ondo's last update (1.0) a day before; the standby signed 40,000, the primary 41,000; the dividend (1.004) at 45,000
    const scaled = { multiplier: 1.004, newMultiplier: 1.004, effectiveAt: timeOf(45_000n) };
    const issuer = () => fakeIssuer({ scaled, multipliers: [update(10_000n, 1.0), update(45_000n, 1.004)], finalized: 60_000n });
    const primary = [{ slot: 41_000n, tickWad: 0n, multiplier: 1.0 }, { slot: 40_000n, tickWad: 0n }];
    const standby = [{ slot: 41_000n, tickWad: 0n }, { slot: 40_000n, tickWad: 0n, multiplier: 1.0 }];
    expect(await corporateAction(issuer(), SPYON, reading(50_000n), primary)).toBeNull();
    expect(await corporateAction(issuer(), SPYON, reading(50_000n), standby)).toBeNull();
    // a split carried in the multiplier the same way is flagged on both
    const split = { multiplier: 2.0, newMultiplier: 2.0, effectiveAt: timeOf(45_000n) };
    const both = () => fakeIssuer({ scaled: split, multipliers: [update(10_000n, 1.0), update(45_000n, 2.0)], finalized: 60_000n });
    expect(await corporateAction(both(), SPYON, reading(50_000n), primary)).toMatchObject({ kind: "multiplier", anchor: 41_000n });
    expect(await corporateAction(both(), SPYON, reading(50_000n), standby)).toMatchObject({ kind: "multiplier", anchor: 41_000n, evidence: expect.stringContaining("from=hist") });
  });

  test("a schedule that had come by the anchor and was replaced since: the history is read back to it, so the step to the stored multiplier back in force is never missed (owner, 2026-11-16)", async () => {
    const week = 7 * 86_400;
    // the mint was created at 1.0 (its Initialize at 10,000); at 50,000 the issuer scheduled 2.0 (a 2:1 split carried in
    // the multiplier) for slot 60,000's time, which had come by the anchor at 100,000 (the other box's reading); at
    // 150,000 it scheduled 2.02 for next week: Token-2022 keeps that newest schedule only, and its stored 1.0 is back in
    // force until it comes, so the reading at 200,000 is measured from 2.0 to 1.0 (before, the stored 1.0 stood in at the
    // anchor too, and the halving paid like a price move)
    const scaled = { multiplier: 1.0, newMultiplier: 2.02, effectiveAt: timeOf(150_000n) + week };
    const multipliers = [update(10_000n, 1.0, 0), update(50_000n, 2.0, timeOf(60_000n)), update(150_000n, 2.02, timeOf(150_000n) + week)];
    const issuer = fakeIssuer({ scaled, multipliers, finalized: 300_000n });
    const a = await corporateAction(issuer, SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }]);
    expect(a).toMatchObject({ kind: "multiplier", anchor: 100_000n });
    expect(a!.evidence).toContain("was=2;now=1;from=hist;");
    expect(a!.evidence).toContain(";u=150000");
    // read back past the first read (from 83,200) to the schedule at 50,000
    expect(issuer.calls.filter((c) => c.startsWith("ledger:"))).toEqual([`ledger:${SPYON}:${100_000n - MULTIPLIER_LOOKBACK}`, `ledger:${SPYON}:${100_000n - 4n * MULTIPLIER_LOOKBACK}`]);
    // the watchdog checks it by the same read
    expect(await recheckLogged(issuer, SPYON, reading(200_000n), loggedStep(`jupiter:h:1:step=multiplier(${a!.evidence}):mult=1:prev=none`)!)).toBe("ok");
    // the same schedule not yet come by the anchor (2.0 for slot 120,000's time): the stored 1.0 was in force there, as at
    // the reading, so no step, and nothing refused
    const late = [update(10_000n, 1.0, 0), update(50_000n, 2.0, timeOf(120_000n)), update(150_000n, 2.02, timeOf(150_000n) + week)];
    expect(await corporateAction(fakeIssuer({ scaled, multipliers: late, finalized: 300_000n }), SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }])).toBeNull();
    // no update at or before the anchor in the mint's whole history: the stored multiplier, which no update ever set, stood there
    expect(await corporateAction(fakeIssuer({ scaled, multipliers: [update(150_000n, 2.02, timeOf(150_000n) + week)], finalized: 300_000n }), SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }])).toBeNull();
  });

  test("a schedule replaced twice: before it came (the last replacement in force at the anchor), and twice since the anchor; the update in force at the anchor is the one read back to (owner, 2026-11-16)", async () => {
    const week = 7 * 86_400;
    // at 50,000 the issuer scheduled 2.0 for slot 70,000's time; at 60,000, before it came, it replaced it with 2.0 for
    // slot 80,000's time, which came before the anchor at 100,000; at 150,000 a third schedule replaced that one, pending
    // at the reading: 1.0 is back in force there
    const once = { multiplier: 1.0, newMultiplier: 2.02, effectiveAt: timeOf(150_000n) + week };
    const beforeAnchor = [update(10_000n, 1.0, 0), update(50_000n, 2.0, timeOf(70_000n)), update(60_000n, 2.0, timeOf(80_000n)), update(150_000n, 2.02, timeOf(150_000n) + week)];
    expect(await corporateAction(fakeIssuer({ scaled: once, multipliers: beforeAnchor, finalized: 300_000n }), SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }])).toMatchObject({ kind: "multiplier", evidence: expect.stringContaining("was=2;now=1;from=hist;") });
    // replaced before it came and never come by the anchor (the second for slot 110,000's time): the stored 1.0 stood there
    const neverCame = [update(10_000n, 1.0, 0), update(50_000n, 2.0, timeOf(70_000n)), update(60_000n, 2.0, timeOf(110_000n)), update(150_000n, 2.02, timeOf(150_000n) + week)];
    expect(await corporateAction(fakeIssuer({ scaled: once, multipliers: neverCame, finalized: 300_000n }), SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }])).toBeNull();
    // the schedule in force at the anchor (2.0 since slot 60,000's time) replaced twice since, at 150,000 and 170,000, the
    // last pending at the reading: measured from 2.0 to the stored 1.0
    const twice = { multiplier: 1.0, newMultiplier: 2.04, effectiveAt: timeOf(170_000n) + week };
    const since = [update(10_000n, 1.0, 0), update(50_000n, 2.0, timeOf(60_000n)), update(150_000n, 2.02, timeOf(150_000n) + week), update(170_000n, 2.04, timeOf(170_000n) + week)];
    const issuer = fakeIssuer({ scaled: twice, multipliers: since, finalized: 300_000n });
    const a = await corporateAction(issuer, SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }]);
    expect(a).toMatchObject({ kind: "multiplier", anchor: 100_000n });
    expect(a!.evidence).toContain("was=2;now=1;from=hist;");
    expect(await recheckLogged(issuer, SPYON, reading(200_000n), loggedStep(`jupiter:h:1:step=multiplier(${a!.evidence}):mult=1:prev=none`)!)).toBe("ok");
  });

  test("the read back stops at its bounds: the reading is refused for now (WalkStopped, an IssuerNotRead) and the next ask goes on from where it stopped", async () => {
    const week = 7 * 86_400;
    const scaled = { multiplier: 1.0, newMultiplier: 2.02, effectiveAt: timeOf(150_000n) + week };
    const issuer = fakeIssuer({ scaled, multipliers: [update(10_000n, 1.0, 0), update(50_000n, 2.0, timeOf(60_000n)), update(150_000n, 2.02, timeOf(150_000n) + week)], finalized: 300_000n });
    const ledger = issuer.ledger.bind(issuer);
    let stops = 1;
    issuer.ledger = async (mint, since, lo) => {
      if (since < 100_000n - MULTIPLIER_LOOKBACK && stops-- > 0) throw new WalkStopped("the mint's history is still being read", mint, 90_000n);
      return ledger(mint, since, lo);
    };
    const err = await corporateAction(issuer, SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WalkStopped);
    expect(err).toBeInstanceOf(IssuerNotRead);
    expect(await corporateAction(issuer, SPYON, reading(200_000n), [{ slot: 100_000n, tickWad: 0n }])).toMatchObject({ kind: "multiplier", evidence: expect.stringContaining("was=2;now=1;from=hist;") });
  });

  test("an update applied at once and a schedule in one transaction: both are kept, in order, so the first's step is never missed (S11e review 2, finding 7)", async () => {
    const week = 7 * 86_400;
    // at 1,500 one transaction applies 2:1 at once, then schedules its next adjustment: the extension shows the schedule
    const scaled = { multiplier: 2.0, newMultiplier: 2.02, effectiveAt: timeOf(1_500n) + week };
    const multipliers = [update(500n, 1.0), update(1_500n, 2.02, timeOf(1_500n) + week, 1), update(1_500n, 2.0, timeOf(1_500n), 0)];
    expect(await corporateAction(fakeIssuer({ scaled, multipliers }), SPYON, reading(2_000n), [{ slot: 1_000n, tickWad: 0n }])).toMatchObject({ kind: "multiplier", anchor: 1_000n, evidence: expect.stringContaining("was=1;now=2;from=hist;") });
    // a reading after that transaction measured from an anchor after it: the update applied at once is in force there
    expect(await multiplierFromHistory(fakeIssuer(), multipliers, 1_800n)).toMatchObject({ multiplier: 2.0 });
  });
});

describe("the rules, from every anchor", () => {
  const reading = (slot: bigint, tick = 0) => ({ slot, tickWad: ticks(tick) });

  test("the ledger's supply at a slot is the same whenever it is read; a split is charged to the first reading after it", () => {
    const l = { slot: 3_000n, supply: 4_000_000n, since: 1_000n, changes: [split(1_700n, 1_000_000n, 4, 1)] };
    expect([supplyAt(l, 1_500n), supplyAt(l, 1_700n), supplyAt(l, 2_500n)]).toEqual([1_000_000n, 4_000_000n, 4_000_000n]);
    expect(() => supplyAt(l, 900n)).toThrow(RangeError);
    // the reading before the split (its price from before it) crosses nothing; the next one does
    expect(splitAcross(l, reading(1_000n), reading(1_600n, -100))).toBeNull();
    expect(splitAcross(l, reading(1_600n), reading(1_900n, -13_900))).toBe("a=1600;tick=0;run=1700-1700;supply=1000000>4000000;ratio=4:1;cover=1.000;holders=4;move=-13900");
    // a reading past the history read is never judged
    expect(splitAcross(l, reading(1_600n), reading(3_100n, -13_900))).toBeNull();
  });

  test("a split the holders' balances show is flagged whatever the price did beside it: a genuine move, or a pushed pool, never vetoes it (S11d review 3, finding 2)", () => {
    // a quiet ring last read $100; the stock rose 12% to $112, then Backpack's 2:1 adjustment: the reading reads $56, a
    // move of -5,798 ticks, 1,133 off the split's own -6,931 (the old 1,000-tick match refused it, and the whole move paid)
    const l = { slot: 9_000n, supply: 2_000_000n, since: 0n, changes: [split(5_000n, 1_000_000n, 2, 1)] };
    const P = Math.log(100) / Math.log(1.0001);
    const R = Math.log(56) / Math.log(1.0001);
    expect(splitAcross(l, reading(1_000n, P), reading(8_000n, R))).toContain(";ratio=2:1;");
    // a DOWN holder pushes the pool 11% around the sample: $55.50, -5,888 ticks, 1,043 off
    expect(splitAcross(l, reading(1_000n, P), reading(8_000n, Math.log(55.5) / Math.log(1.0001)))).toContain(";ratio=2:1;");
    // a flat price beside it too: the corporate action is in the balances, not the price
    expect(splitAcross(l, reading(1_000n, P), reading(8_000n, P))).toContain(";ratio=2:1;");
  });

  test("issuance a holder causes, sized to a split ratio beside a crash, is no split: it scales no one's balance pro rata (S11d review 3, finding 3)", () => {
    // 40,000 units on chain; earnings move it -35%; a holder withdraws 20,000 (Backpack mints them), exactly 3:2
    const crash = Math.log(0.65) / Math.log(1.0001);
    const withdrawal = { slot: 9_000n, supply: 60_000n, since: 0n, changes: [adjust(5_000n, [["attacker", 0n, 20_000n]])] };
    expect(splitAcross(withdrawal, reading(1_000n), reading(8_000n, crash))).toBeNull();
    // into wallets that already held a quarter of the supply, each scaled 3:2, the rest as new issuance: still short of most of it
    const sybil = { slot: 9_000n, supply: 60_000n, since: 0n, changes: [adjust(5_000n, [["s1", 3_000n, 4_500n], ["s2", 3_000n, 4_500n], ["s3", 4_000n, 6_000n]]), change(5_010n, 15_000n)] };
    expect(burstsOf(sybil, 0n, 9_000n)[0]).toMatchObject({ before: 40_000n, after: 60_000n });
    expect(splitAcross(sybil, reading(1_000n), reading(8_000n, crash))).toBeNull();
    // the same ratio applied to holders of most of the supply, as an issuer's adjustment does: a split
    const real = { slot: 9_000n, supply: 60_000n, since: 0n, changes: [adjust(5_000n, [["a", 10_000n, 15_000n], ["b", 10_000n, 15_000n], ["c", 10_000n, 15_000n], ["d", 10_000n, 15_000n]])] };
    expect(splitAcross(real, reading(1_000n), reading(8_000n, crash))).toContain(";ratio=3:2;cover=1.000;holders=4;");
    // and one owner's accounts never make the holders count, however much they hold
    const one = { slot: 9_000n, supply: 60_000n, since: 0n, changes: [adjust(5_000n, [["a", 20_000n, 30_000n], ["b", 20_000n, 30_000n]], { owner: "whale" })] };
    expect(splitAcross(one, reading(1_000n), reading(8_000n, crash))).toBeNull();
  });

  test("the multiplier rule flags a change large enough to make a step, scheduled ahead or applied at once, from the oldest anchor (a market lagging behind the ring crosses more)", async () => {
    // the ring's reading before at 1,500 alone sees nothing; a holder still at 1,000 crosses the 2:1 change at 1,200
    const x = fakeIssuer({ scaled: twoForOne(timeOf(1_200n)) });
    expect(await corporateAction(x, AAPLX, reading(1_900n), [reading(1_500n)])).toBeNull();
    expect(await corporateAction(x, AAPLX, reading(1_900n), [reading(1_500n), reading(1_000n)])).toEqual({
      kind: "multiplier",
      anchor: 1_000n,
      evidence: `a=1000;was=1.0026642;now=2.0053284;from=ext;ta=${timeOf(1_000n)};tb=${timeOf(1_900n)};m=1.0026642;n=2.0053284;e=${timeOf(1_200n)}`,
    });
    // in force already at the oldest anchor, or not yet at this reading
    for (const at of [timeOf(1_500n), timeOf(1_400n), timeOf(1_900n) + 1]) expect(await corporateAction(fakeIssuer({ scaled: twoForOne(at) }), AAPLX, reading(1_900n), [reading(1_500n)])).toBeNull();
    // never updated (Backpack): no block time asked; no anchor: nothing crossed, nothing read
    const never = fakeIssuer({ scaled: { multiplier: 1, newMultiplier: 1, effectiveAt: 0 } });
    expect(await corporateAction(never, AAPLX, reading(1_900n), [reading(1_500n)])).toBeNull();
    expect(never.calls.filter((c) => c.startsWith("blockTime"))).toEqual([]);
    const none = fakeIssuer({ scaled: twoForOne(timeOf(1_200n)) });
    expect(await corporateAction(none, AAPLX, reading(1_900n), [reading(1_900n), reading(2_000n)])).toBeNull();
    expect(none.calls).toEqual([]);
    // a change not yet in force at this reading needs no older block time
    const later = fakeIssuer({ scaled: twoForOne(timeOf(5_000n)) });
    await corporateAction(later, AAPLX, reading(1_900n), [reading(1_500n)]);
    expect(later.calls.filter((c) => c.startsWith("blockTime"))).toEqual(["blockTime:1900"]);
  });

  test("a dividend's multiplier update never flags, so a large genuine move on its reading pays (S11d review 3, finding 7)", async () => {
    // AAPLx 1.0026642 to 1.003269 between a quiet ring's reading three weeks back and this one, the stock up 25%
    expect(await corporateAction(fakeIssuer({ scaled: dividend(timeOf(1_200n)) }), AAPLX, reading(1_900n, 2_231), [reading(1_000n)])).toBeNull();
    // Ondo's at-once accrual (the two fields equal), against the multiplier the signer logged with the anchor's reading
    const accrual = fakeIssuer({ scaled: { multiplier: 1.0094730727840426, newMultiplier: 1.0094730727840426, effectiveAt: timeOf(1_500n) } });
    expect(await corporateAction(accrual, SPYON, reading(1_900n, 2_231), [{ ...reading(1_000n), multiplier: 1.0081 }])).toBeNull();
    // the step's size is the program's 2,000 ticks (×1.2214)
    expect([multiplierStep(1, 1.22), multiplierStep(1, 1.2215), multiplierStep(1, 1 / 1.2215), multiplierStep(1.0026642, 1.003269), multiplierStep(1, 2)]).toEqual([false, true, true, false, true]);
  });

  test("an update applied at once, sent with time 0 or overwritten since shows against the multiplier the signer logged with the anchor's reading (S11d review 3, finding 7)", async () => {
    // Ondo carries a 2:1 split at once: the extension shows only the new multiplier, the old one gone
    const atOnce = fakeIssuer({ scaled: { multiplier: 2.0189, newMultiplier: 2.0189, effectiveAt: timeOf(1_500n) } });
    expect(await corporateAction(atOnce, SPYON, reading(1_900n), [reading(1_000n)])).toBeNull(); // nothing logged: the extension alone cannot tell
    expect(await corporateAction(atOnce, SPYON, reading(1_900n), [{ ...reading(1_000n), multiplier: 1.00947 }])).toMatchObject({ kind: "multiplier", anchor: 1_000n, evidence: expect.stringContaining("was=1.00947;now=2.0189;from=log;") });
    // sent with time 0 (Backpack's tooling does), or a schedule overwritten by the next one: the values differ all the same
    const zero = fakeIssuer({ scaled: { multiplier: 3, newMultiplier: 3, effectiveAt: 0 } });
    expect(await corporateAction(zero, BA, reading(1_900n), [{ ...reading(1_000n), multiplier: 1 }])).toMatchObject({ kind: "multiplier", anchor: 1_000n });
    // the newest anchor whose logged multiplier differs by a step is named
    expect(await corporateAction(atOnce, SPYON, reading(1_900n), [{ ...reading(1_000n), multiplier: 1.00947 }, { ...reading(1_600n), multiplier: 2.0189 }])).toMatchObject({ anchor: 1_000n });
    // `seen` takes the multiplier in force at the reading, read even with no anchor (logged with every stock reading)
    const seen: { multiplier?: number } = {};
    expect(await corporateAction(fakeIssuer({ scaled: twoForOne(timeOf(1_200n)) }), AAPLX, reading(1_900n), [], { seen })).toBeNull();
    expect(seen.multiplier).toBe(2.0053284);
    expect([loggedMultiplier("jupiter:h:1:mult=2.0053284:prev=none"), loggedMultiplier("jupiter:h:1:prev=none"), loggedMultiplier(":step=multiplier(a=1;was=1;now=2):mult=2:prev=3")]).toEqual([2.0053284, null, 2]);
  });

  test("the split rule: Backpack only, the issuer's own changes only, from each anchor, and the reading's slot finalized", async () => {
    // a 4:1 balance adjustment at 1,700, between the ring's reading before (1,500) and this one (1,900)
    const four = fakeIssuer({ backpack: true, changes: [split(1_700n, 1_000_000n, 4, 1)], finalized: 2_000n });
    expect(await corporateAction(four, BA, reading(1_900n, -13_863), [reading(1_500n)])).toEqual({ kind: "split", anchor: 1_500n, evidence: "a=1500;tick=0;run=1700-1700;supply=1000000>4000000;ratio=4:1;cover=1.000;holders=4;move=-13863" });
    // xStocks and Ondo carry splits in the multiplier: the same supply change on their mint is issuance, never a split
    expect(await corporateAction(fakeIssuer({ changes: [split(1_700n, 1_000_000n, 4, 1)], finalized: 2_000n }), AAPLX, reading(1_900n, -13_863), [reading(1_500n)])).toBeNull();
    // a holder burning two thirds of the supply moves it by 1:3, and is never the issuer's split
    expect(await corporateAction(fakeIssuer({ backpack: true, changes: [change(1_700n, -666_667n, "holder")], finalized: 2_000n }), BA, reading(1_900n, 10_986), [reading(1_500n)])).toBeNull();
    // issuance by the ratio into new accounts beside the split's price move: no holder scaled, no split
    expect(await corporateAction(fakeIssuer({ backpack: true, changes: [change(1_700n, 3_000_000n)], finalized: 2_000n }), BA, reading(1_900n, -13_863), [reading(1_500n)])).toBeNull();
    // a split after this reading's blockId is the next reading's, however late this one is signed (finding 1)
    const late = fakeIssuer({ backpack: true, changes: [split(1_950n, 1_000_000n, 4, 1)], finalized: 2_000n });
    expect(await corporateAction(late, BA, reading(1_900n, -13_863), [reading(1_500n)])).toBeNull();
    expect(await corporateAction(late, BA, reading(2_000n, -13_863), [reading(1_900n)])).not.toBeNull();
    // a market still at 1,000 when a split at 1,200 already lies behind the ring's reading before (2,000): measured from
    // its own anchor, the reading at 2,600 crosses it (finding 8)
    const lag = fakeIssuer({ backpack: true, changes: [split(1_200n, 1_000_000n, 4, 1)], finalized: 3_000n });
    expect(await corporateAction(lag, BA, reading(2_600n, -13_800), [reading(2_000n, -13_850)])).toBeNull();
    expect(await corporateAction(lag, BA, reading(2_600n, -13_800), [reading(2_000n, -13_850), reading(1_000n, 0)])).toMatchObject({ kind: "split", anchor: 1_000n });
    // the reading's slot past the finalized history: read again once it is final
    await expect(corporateAction(fakeIssuer({ backpack: true, finalized: 1_800n }), BA, reading(1_900n), [reading(1_500n)])).rejects.toThrow(IssuerNotFinal);
    // anchors: one per slot, before the reading, oldest first
    expect(anchorsBefore([reading(1_500n, 1), reading(1_000n, 2), reading(1_500n, 3), reading(2_000n, 4)], 1_900n).map((a) => a.slot)).toEqual([1_000n, 1_500n]);
  });

  test("the standby walks a Backpack reading only once its blockId has been finalized for its hold, so the primary walks it first (S11d review 3, finding 8)", async () => {
    const issuer = fakeIssuer({ backpack: true, changes: [split(1_700n, 1_000_000n, 4, 1)], finalized: 2_000n });
    await expect(corporateAction(issuer, BA, reading(1_900n, -13_863), [reading(1_500n)], { finalized: 1_950n, hold: 60n })).rejects.toThrow(/standby signs a Backpack reading once/);
    expect(issuer.calls.filter((c) => c.startsWith("ledger:"))).toEqual([]);
    expect(await corporateAction(issuer, BA, reading(1_900n, -13_863), [reading(1_500n)], { finalized: 1_960n, hold: 60n })).toMatchObject({ kind: "split" });
  });

  test("the watchdog's check of logged evidence: the same rule on what the signer logged, whenever it runs", async () => {
    const x = fakeIssuer({ scaled: twoForOne(timeOf(1_700n)) });
    const flagged = (await corporateAction(x, AAPLX, reading(1_900n), [reading(1_500n)]))!;
    const logged = loggedStep(`jupiter:h:250.5:step=${flagged.kind}(${flagged.evidence}):mult=2.0053284:prev=1800`)!;
    expect(logged).toEqual({ kind: "multiplier", fields: { a: "1500", was: "1.0026642", now: "2.0053284", from: "ext", ta: String(timeOf(1_500n)), tb: String(timeOf(1_900n)), m: "1.0026642", n: "2.0053284", e: String(timeOf(1_700n)) } });
    expect(await recheckLogged(x, AAPLX, reading(1_900n), logged)).toBe("ok");
    // xStocks schedules its next change: what the signer read is gone, so the flag cannot be checked (never a mismatch)
    x.now = { ...x.now, scaled: { multiplier: 2.0053284, newMultiplier: 2.01, effectiveAt: timeOf(90_000n) } };
    expect(await recheckLogged(x, AAPLX, reading(1_900n), logged)).toMatchObject({ unverifiable: expect.stringContaining("the mint's extension has been updated since") });
    // evidence that does not hold by the rule, on the slots' own block times that the signer logged too: a mismatch
    const early = twoForOne(timeOf(1_000n));
    const wrong = loggedStep(`:step=multiplier(a=1500;was=1.0026642;now=2.0053284;from=ext;ta=${timeOf(1_500n)};tb=${timeOf(1_900n)};m=1.0026642;n=2.0053284;e=${timeOf(1_000n)})`)!;
    expect(await recheckLogged(fakeIssuer({ scaled: early }), AAPLX, reading(1_900n), wrong)).toMatchObject({ why: expect.stringContaining("makes no step from slot 1500 to 1900") });
    // the signer's own numbers too small for a step (a dividend flagged): a mismatch whatever the times
    const small = loggedStep(`:step=multiplier(a=1500;was=1.0026642;now=1.003269;from=ext;ta=1;tb=2;m=1.0026642;n=1.003269;e=${timeOf(1_700n)})`)!;
    expect(await recheckLogged(fakeIssuer({ scaled: dividend(timeOf(1_700n)) }), AAPLX, reading(1_900n), small)).toMatchObject({ why: expect.stringContaining("smaller than a step") });
    // a split, rechecked from the mint's finalized history (the logged tick is the record's, not the rule's)
    const four = fakeIssuer({ backpack: true, changes: [split(1_700n, 1_000_000n, 4, 1)], finalized: 2_000n });
    const splitLog = loggedStep(":step=split(a=1500;tick=0;supply=1000000>4000000;ratio=4:1;move=-13863):prev=none")!;
    expect(await recheckLogged(four, BA, reading(1_900n, -13_863), splitLog)).toBe("ok");
    expect(await recheckLogged(four, BA, reading(1_900n, -40), loggedStep(":step=split(a=1500;tick=77;ratio=4:1):prev=none")!)).toBe("ok");
    expect(await recheckLogged(fakeIssuer({ backpack: true, finalized: 2_000n }), BA, reading(1_900n, -13_863), splitLog)).toMatchObject({ why: expect.stringContaining("no burst of the issuer's supply changes") });
    expect(await recheckLogged(fakeIssuer({ backpack: true, changes: [change(1_700n, 3_000_000n)], finalized: 2_000n }), BA, reading(1_900n, -13_863), splitLog)).toMatchObject({ why: expect.stringContaining("scaled holders") });
    expect(await recheckLogged(four, BA, reading(1_900n, -13_863), loggedStep(":step=split(tick=0)")!)).toMatchObject({ why: expect.stringContaining("no anchor") });
    expect(loggedStep("jupiter:h:1:prev=none")).toBeNull();
  });

  test("a multiplier flag the watchdog's own times fail is paged, not fired on, unless those times are certain (S11d review 3, findings 1 and 4)", async () => {
    const e = timeOf(1_700n);
    const log = (o: { ta?: number; tb?: number; a?: string } = {}) => loggedStep(`:step=multiplier(a=${o.a ?? "1500"};was=1.0026642;now=2.0053284;from=ext;ta=${o.ta ?? timeOf(1_500n)};tb=${o.tb ?? timeOf(1_900n)};m=1.0026642;n=2.0053284;e=${e})`)!;
    // the anchor has no block of its own here: its time is the next block's, so a failing answer is not certain
    const skipped = fakeIssuer({ scaled: twoForOne(e) });
    for (let s = 1_500n; s <= 1_800n; s++) skipped.skipped.add(s);
    expect(await recheckLogged(skipped, AAPLX, reading(1_900n), log())).toMatchObject({ unverifiable: expect.stringContaining("not the slot's own") });
    // the slots' own block times here differ from the ones the signer logged: one side's upstream answered wrong, paged
    const late = fakeIssuer({ scaled: twoForOne(timeOf(1_400n)) });
    const lateLog = loggedStep(`:step=multiplier(a=1500;was=1.0026642;now=2.0053284;from=ext;ta=${timeOf(1_300n)};tb=${timeOf(1_900n)};m=1.0026642;n=2.0053284;e=${timeOf(1_400n)})`)!;
    expect(await recheckLogged(late, AAPLX, reading(1_900n), lateLog)).toMatchObject({ unverifiable: expect.stringContaining("the signer logged block times") });
    // the same on agreeing, own block times: a proven mismatch
    const agreeing = loggedStep(`:step=multiplier(a=1500;was=1.0026642;now=2.0053284;from=ext;ta=${timeOf(1_500n)};tb=${timeOf(1_900n)};m=1.0026642;n=2.0053284;e=${timeOf(1_400n)})`)!;
    expect(await recheckLogged(late, AAPLX, reading(1_900n), agreeing)).toMatchObject({ why: expect.any(String) });
    // a multiplier measured from the signer's log: the anchor's entry must hold it, else it is paged; another value is a mismatch
    const atOnce = fakeIssuer({ scaled: { multiplier: 2.0189, newMultiplier: 2.0189, effectiveAt: timeOf(1_500n) } });
    const fromLog = loggedStep(`:step=multiplier(a=1000;was=1.00947;now=2.0189;from=log;ta=;tb=;m=2.0189;n=2.0189;e=${timeOf(1_500n)})`)!;
    expect(await recheckLogged(atOnce, SPYON, reading(1_900n), fromLog, { anchorMultiplier: 1.00947 })).toBe("ok");
    expect(await recheckLogged(atOnce, SPYON, reading(1_900n), fromLog, { anchorMultiplier: null })).toMatchObject({ unverifiable: expect.stringContaining("its log here holds none") });
    expect(await recheckLogged(atOnce, SPYON, reading(1_900n), fromLog, { anchorMultiplier: 2.0189 })).toMatchObject({ why: expect.stringContaining("its log holds 2.0189") });
  });

  test("bursts: an adjustment in several transactions is one burst, measured from the supply before its first change, even one that began before the anchor (S11d review 2, finding 9)", () => {
    // a 2:1 adjustment in two parts, 100 slots apart, around an anchor at 1,900 (the price there still pre-split); an
    // ordinary mint much later is a burst of its own
    const l = {
      slot: 9_000n,
      supply: 2_010_000n,
      since: 0n,
      changes: [adjust(1_850n, [["h0", 50_000n, 100_000n]]), adjust(1_950n, [["h1", 50_000n, 100_000n], ["h2", 450_000n, 900_000n], ["h3", 450_000n, 900_000n]]), change(6_000n, 10_000n)],
    };
    expect(burstsOf(l, 0n, 9_000n)).toMatchObject([
      { first: 1_850n, last: 1_950n, before: 1_000_000n, after: 2_000_000n },
      { first: 6_000n, last: 6_000n, before: 2_000_000n, after: 2_010_000n, accounts: [] },
    ]);
    expect(burstsOf(l, 0n, 9_000n)[0]!.accounts).toHaveLength(4);
    // the reading after the anchor crosses the whole burst: 2:1, not the 1.05 that the supply at the anchor shows
    expect(splitAcross(l, reading(1_900n), reading(8_000n, -6_931))).toBe("a=1900;tick=0;run=1850-1950;supply=1000000>2000000;ratio=2:1;cover=1.000;holders=4;move=-6931");
    // a burst that ended before the anchor is not crossed from it
    expect(splitAcross(l, reading(2_000n), reading(8_000n, -6_931))).toBeNull();
    // changes more than BURST_GAP apart are separate bursts: ordinary issuance spread over weeks never adds up to a split
    // (seven 10% mints, 1.7× in all, beside a price fall that 7:4 would match)
    const spread = Array.from({ length: 7 }, (_, i) => change(10_000n + BigInt(i) * (BURST_GAP + 1n), 100_000n));
    const weeks = { slot: 60_000n, supply: 1_700_000n, since: 0n, changes: spread };
    expect(burstsOf(weeks, 0n, 60_000n)).toHaveLength(7);
    expect(splitAcross(weeks, reading(5_000n), reading(50_000n, Math.round(splitMove(splitRatio(4n, 7n)!))))).toBeNull();
  });

  test("the signer's wait: an adjustment scaling holders that may still be under way around a reading is refused while signing, never a flag (S11d review 2, findings 8 and 9)", async () => {
    // a 2:1 adjustment in four transactions, two before the reading at 5,900 and two after, the price already halved
    const burst = [adjust(5_850n, [["h0", 250_000n, 500_000n]]), adjust(5_880n, [["h1", 250_000n, 500_000n]]), adjust(5_950n, [["h2", 250_000n, 500_000n]]), adjust(6_000n, [["h3", 250_000n, 500_000n]])];
    const issuer = fakeIssuer({ backpack: true, changes: burst, finalized: 6_110n });
    await expect(corporateAction(issuer, BA, reading(5_900n, -6_931), [reading(1_500n)], { signing: true })).rejects.toThrow(AdjustmentUnderWay);
    // the watchdog never waits: through 5,900 the supply moved by 3:2 while each holder scaled 2:1, so no split shows yet
    expect(await corporateAction(issuer, BA, reading(5_900n, -6_931), [reading(1_500n)])).toBeNull();
    // quiet since 6,000, but the finalized history is not yet BURST_GAP past it: still waiting
    issuer.finalized = 7_000n;
    await expect(corporateAction(issuer, BA, reading(6_800n, -6_931), [reading(1_500n)], { signing: true })).rejects.toThrow(AdjustmentUnderWay);
    // past it, the next reading carries the whole ratio
    issuer.finalized = 6_000n + BURST_GAP + 100n;
    expect(await corporateAction(issuer, BA, reading(6_000n + BURST_GAP, -6_931), [reading(1_500n)], { signing: true })).toEqual({ kind: "split", anchor: 1_500n, evidence: "a=1500;tick=0;run=5850-6000;supply=1000000>2000000;ratio=2:1;cover=1.000;holders=4;move=-6931" });
    // issuance of 10% of the supply in a burst around a reading never holds it (the old wait held any burst of 10%)
    const issued = fakeIssuer({ backpack: true, changes: [change(5_890n, 50_000n), change(5_950n, 50_000n)], finalized: 6_110n });
    expect(await corporateAction(issued, BA, reading(5_900n, 300), [reading(1_500n)], { signing: true })).toBeNull();
    expect(burstAround({ slot: 6_110n, supply: 1_100_000n, since: 0n, changes: [change(5_890n, 50_000n), change(5_950n, 50_000n)] }, reading(5_900n, -1_500), [reading(1_500n)])).toBeNull();
    // issuance every 2,000 slots for longer than a day is one long burst, 30% of the supply: never waited on, so steady
    // issuance can never hold a ring (BURST_WAIT_MAX), and no split shows in it
    const steady = Array.from({ length: 300 }, (_, i) => change(100_000n + BigInt(i) * 2_000n, 1_000n));
    const at = 100_000n + 299n * 2_000n;
    expect(at - 100_000n).toBeGreaterThan(BURST_WAIT_MAX);
    expect(await corporateAction(fakeIssuer({ backpack: true, changes: steady, finalized: at + 100n }), BA, reading(at, -1_500), [reading(1_500n)], { signing: true })).toBeNull();
  });

  test("a burst that scales no holder pro rata never holds a reading, even beside a crash; a pro-rata start does (S11d review 3, finding 3)", async () => {
    // a holder keeps a burst of withdrawals going across a -35% earnings move: nothing held, and no split
    const crash = Math.round(Math.log(0.65) / Math.log(1.0001));
    const kept = fakeIssuer({ backpack: true, changes: [change(5_700n, 100_000n), change(5_890n, 20_000n), change(5_950n, 1_000n)], finalized: 6_110n });
    expect(await corporateAction(kept, BA, reading(5_900n, crash), [reading(1_500n)], { signing: true })).toBeNull();
    // a pro-rata start of 1% of the supply (a pool's vault adjusted first) beside that move holds it; beside an ordinary move it does not
    const start = () => fakeIssuer({ backpack: true, changes: [adjust(5_890n, [["vault", 10_000n, 20_000n]]), change(5_950n, 1_000n)], finalized: 6_110n });
    await expect(corporateAction(start(), BA, reading(5_900n, crash), [reading(1_500n)], { signing: true })).rejects.toThrow(/holders of 1% of it scaled by one split ratio so far/);
    expect(await corporateAction(start(), BA, reading(5_900n, 300), [reading(1_500n)], { signing: true })).toBeNull();
    // 10% of the supply scaled by one ratio holds it whatever the price did
    const tenth = fakeIssuer({ backpack: true, changes: [adjust(5_890n, [["a", 50_000n, 100_000n], ["b", 50_000n, 100_000n]]), change(5_950n, 1_000n)], finalized: 6_110n });
    await expect(corporateAction(tenth, BA, reading(5_900n, 300), [reading(1_500n)], { signing: true })).rejects.toThrow(AdjustmentUnderWay);
  });

  test("each rule names the newest anchor from which its action shows: every market at or before it crosses it too", async () => {
    const anchors = [reading(1_000n), reading(1_200n), reading(1_500n, -13_863)];
    const m = await corporateAction(fakeIssuer({ scaled: { multiplier: 1, newMultiplier: 2, effectiveAt: timeOf(1_300n) } }), AAPLX, reading(1_900n), anchors);
    expect(m).toMatchObject({ kind: "multiplier", anchor: 1_200n });
    // a 4:1 adjustment at 1,300: the ring's reading at 1,500 already moved with it; markets at 1,000 and 1,200 did not
    const s = await corporateAction(fakeIssuer({ backpack: true, changes: [split(1_300n, 1_000_000n, 4, 1)], finalized: 2_000n }), BA, reading(1_900n, -13_863), anchors);
    expect(s).toMatchObject({ kind: "split", anchor: 1_200n });
  });

  test("a Backpack reading's finality is checked before the mint's history is walked; a history read that answers for an earlier slot is a wait, never a missing split (S11d review 2, findings 2, 7 and 10)", async () => {
    const issuer = fakeIssuer({ backpack: true, changes: [split(1_700n, 1_000_000n, 4, 1)], finalized: 2_000n });
    await expect(corporateAction(issuer, BA, reading(1_900n, -13_863), [reading(1_500n)], { finalized: 1_800n })).rejects.toThrow(IssuerNotFinal);
    expect(issuer.calls.filter((c) => c.startsWith("ledger:"))).toEqual([]);
    // the watchdog's check of logged evidence on a node whose finalized history is behind the reading (1,850 < 1,900):
    // whether the node honours minContextSlot or answers for its own slot anyway, it asks again
    const splitLog = loggedStep(":step=split(a=1500;tick=0;run=1700-1700;supply=1000000>4000000;ratio=4:1;move=-13863):prev=none")!;
    const behind = fakeIssuer({ backpack: true, changes: [split(1_700n, 1_000_000n, 4, 1)], finalized: 1_850n });
    await expect(recheckLogged(behind, BA, reading(1_900n, -13_863), splitLog)).rejects.toThrow(IssuerNotFinal);
    behind.lagging = true;
    await expect(recheckLogged(behind, BA, reading(1_900n, -13_863), splitLog)).rejects.toThrow(IssuerNotFinal);
    await expect(corporateAction(behind, BA, reading(1_900n, -13_863), [reading(1_500n)])).rejects.toThrow(IssuerNotFinal);
    // once the node's finalized history reaches it, the evidence holds
    behind.finalized = 2_000n;
    expect(await recheckLogged(behind, BA, reading(1_900n, -13_863), splitLog)).toBe("ok");
  });
});

describe("block times and the reader", () => {
  test("the books: in memory and in the signer's sqlite, by slot, whether the slot has its own block", () => {
    const db = tempDb();
    for (const book of [memoryTimeBook(2), sqliteTimeBook(db)]) {
      book.put(10n, 100, true);
      book.put(11n, 104, false);
      expect([book.get(10n), book.get(11n), book.get(12n)]).toEqual([{ time: 100, exact: true }, { time: 104, exact: false }, null]);
    }
    // the signer's survives a restart
    expect(sqliteTimeBook(db).get(11n)).toEqual({ time: 104, exact: false });
  });

  test("the books keep the slots used last, so a quiet ring's old anchor looked up again stays; one kept before the column is read too (S11d review 3, finding 4)", () => {
    const db = tempDb();
    // an older book's table, without the last-use column
    db.exec("CREATE TABLE block_times (slot INTEGER PRIMARY KEY, time INTEGER NOT NULL, exact INTEGER NOT NULL) STRICT");
    db.query("INSERT INTO block_times VALUES (5, 50, 1)").run();
    const book = sqliteTimeBook(db, 3, 1);
    expect(book.get(5n)).toEqual({ time: 50, exact: true });
    // the old anchor (slot 1) is asked for again after newer ones; trimmed to three, the newer slot nobody asked for again goes
    book.put(1n, 10, true);
    book.put(1_000n, 1_000, true);
    book.put(1_001n, 1_001, true);
    expect(book.get(1n)).toEqual({ time: 10, exact: true });
    book.put(1_002n, 1_002, true);
    expect([book.get(1n), book.get(1_000n), book.get(1_001n), book.get(1_002n), book.get(5n)]).toEqual([{ time: 10, exact: true }, null, { time: 1_001, exact: true }, { time: 1_002, exact: true }, null]);
    const memory = memoryTimeBook(2);
    memory.put(1n, 10, true);
    memory.put(2n, 20, true);
    memory.get(1n);
    memory.put(3n, 30, true);
    expect([memory.get(1n), memory.get(2n), memory.get(3n)]).toEqual([{ time: 10, exact: true }, null, { time: 30, exact: true }]);
  });

  test("a supply book walked before the issuer's accounts were kept is walked again, so every change carries them (S11d review 3, finding 3)", () => {
    const db = tempDb();
    db.exec(`CREATE TABLE mint_walks (mint TEXT PRIMARY KEY, walks TEXT NOT NULL) STRICT;
      CREATE TABLE mint_changes (mint TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, net TEXT NOT NULL, issuer TEXT NOT NULL, PRIMARY KEY (mint, signature)) STRICT;`);
    db.query("INSERT INTO mint_walks VALUES (?, ?)").run(BA, JSON.stringify({ main: { lo: "1", hi: "9", resume: null }, top: null, born: null }));
    db.query("INSERT INTO mint_changes VALUES (?, 's', 5, '10', '10')").run(BA);
    const book = sqliteSupplyBook(db);
    expect([book.walks(BA).main, book.changes(BA, 0n, 10n), book.mints()]).toEqual([null, [], []]);
    book.putChange(BA, adjust(5n, [["h", 1n, 2n]]));
    expect(book.changes(BA, 0n, 10n)[0]!.accounts).toEqual([{ account: "acct-h", owner: "owner-h", pre: 1n, post: 2n }]);
  });

  /** One signature the stand-in RPC lists: failed (`err`), or with its transaction (null: a node that does not serve it). */
  type Sig = { signature: string; slot: number; err?: unknown; tx?: MintTx | null };
  /**
   * A stand-in RPC: the mint (BA, read at finalized slot `state.at`, 5,000 by default), its history (newest first, a
   * slot's signatures as `state.order` lists them), blocks and block times on a node that holds every slot and has
   * confirmed past every one asked for. Its state moves between asks, as the chain does.
   */
  function rpcOf(o: { history: Sig[]; skipped?: number[]; failMint?: boolean; at?: number; scaled?: ScaledUi }) {
    const calls: { method: string; params: unknown[] }[] = [];
    const { owner, data: raw } = mintOf(BA);
    const data = o.scaled ? withSchedule(raw, o.scaled) : raw;
    const skipped = new Set(o.skipped ?? []);
    const state = { at: o.at ?? 5_000, history: o.history, order: (list: Sig[]) => list };
    let seen: Sig[] | null = null;
    let sorted: Sig[] = [];
    let byId = new Map<string, Sig>();
    const listed = () => {
      if (seen !== state.history) {
        seen = state.history;
        sorted = [...state.history].sort((a, b) => b.slot - a.slot);
        byId = new Map(state.history.map((h) => [h.signature, h]));
      }
      return state.order(sorted);
    };
    const call = async (method: string, params: unknown[] = []): Promise<unknown> => {
      calls.push({ method, params });
      switch (method) {
        case "getAccountInfo":
          if (o.failMint) throw new Error("every upstream failed");
          return { context: { slot: state.at }, value: params[0] === BA ? { data: [Buffer.from(data).toString("base64"), "base64"], owner } : null };
        case "getBlocks": {
          const [s, e] = params as [number, number];
          const out: number[] = [];
          for (let x = s; x <= e; x++) if (!skipped.has(x)) out.push(x);
          return out;
        }
        case "getBlocksWithLimit": {
          let s = params[0] as number;
          while (skipped.has(s)) s++;
          return [s];
        }
        case "getFirstAvailableBlock":
          return 0;
        case "getSlot":
          return state.at;
        case "getBlockTime":
          return 1_786_000_000 + (params[0] as number);
        case "getSignaturesForAddress": {
          const cfg = params[1] as { before?: string; limit: number };
          const list = listed();
          const from = cfg.before ? list.findIndex((h) => h.signature === cfg.before) + 1 : 0;
          return list.slice(from, from + cfg.limit).map((h) => ({ signature: h.signature, slot: h.slot, err: h.err ?? null }));
        }
        case "getTransaction":
          listed();
          return byId.get(params[0] as string)?.tx ?? null;
        default:
          throw new Error(`unexpected ${method}`);
      }
    };
    const callWithMeta = async (method: string, params: unknown[] = []) => ({ result: await call(method, params), via: "node" });
    const count = (method: string) => calls.filter((c) => c.method === method).length;
    return { rpc: { call, callWithMeta } as unknown as BoundRpc, calls, state, count };
  }

  /**
   * Two upstreams as the box's client meets them, in its order: `pruned` (first in line, like the free tier without an
   * archive: its ledger from slot `first` on and no long-term storage, so agave answers getBlocks with its own range
   * only and getBlocksWithLimit from its own first block, with no error, and refuses getBlockTime below its ledger with
   * BlockCleanedUp, a fault that moves the call on) and `archive` (every slot). A skipped slot faults everywhere for
   * getBlockTime. `getAccountInfo` answers `mint` (AAPLx by default) for the finalized and confirmed reads. With
   * `confirmed`, `pruned` is behind: agave lists blocks only up to its confirmed slot (a range above it answers nothing,
   * with no error) and has no block time above it yet (-32004, a fault).
   */
  function upstreams(o: {
    first: number;
    skipped?: Iterable<number>;
    prunedSays?: boolean;
    mint?: { owner: string; data: Uint8Array };
    history?: { signature: string; slot: number; tx: MintTx }[];
    confirmed?: () => number;
  }) {
    const skipped = new Set(o.skipped ?? []);
    const calls: { method: string; params: unknown[]; via: string }[] = [];
    const mint = o.mint ?? mintOf(AAPLX);
    const history = [...(o.history ?? [])].sort((a, b) => b.slot - a.slot);
    const answer = (via: "pruned" | "archive", method: string, params: unknown[]): { ok: unknown } | { fault: string } => {
      const lowest = via === "pruned" ? o.first : 0;
      const top = via === "pruned" && o.confirmed ? o.confirmed() : Number.MAX_SAFE_INTEGER;
      switch (method) {
        // the mint's history, served by the archive only (a pruned node's ledger lacks the older part)
        case "getSignaturesForAddress": {
          if (via === "pruned" || !o.history) return { fault: "-32601 Method not found" };
          const cfg = params[1] as { before?: string; limit: number };
          const from = cfg.before ? history.findIndex((h) => h.signature === cfg.before) + 1 : 0;
          return { ok: history.slice(from, from + cfg.limit).map((h) => ({ signature: h.signature, slot: h.slot, err: null })) };
        }
        case "getTransaction": {
          if (via === "pruned" || !o.history) return { fault: "-32601 Method not found" };
          return { ok: history.find((h) => h.signature === params[0])?.tx ?? null };
        }
        case "getBlocks": {
          const [s, e] = params as [number, number];
          const out: number[] = [];
          for (let x = Math.max(s, lowest); x <= Math.min(e, top); x++) if (!skipped.has(x)) out.push(x);
          return { ok: out };
        }
        case "getBlocksWithLimit": {
          const [s, n] = params as [number, number];
          const out: number[] = [];
          for (let x = Math.max(s, lowest); out.length < n && x <= top; x++) if (!skipped.has(x)) out.push(x);
          return { ok: out };
        }
        case "getBlockTime": {
          const s = params[0] as number;
          if (s > top) return { fault: `-32004 Block not available for slot ${s}` };
          if (s < lowest) return { fault: `-32001 Block ${s} cleaned up, does not exist on node. First available block: ${lowest}` };
          if (skipped.has(s)) return { fault: `-32007 Slot ${s} was skipped` };
          return { ok: 1_786_000_000 + s };
        }
        case "getFirstAvailableBlock":
          return o.prunedSays === false && via === "pruned" ? { fault: "-32601 Method not found" } : { ok: lowest };
        case "getAccountInfo":
          return { ok: { context: { slot: 100_000 }, value: { data: [Buffer.from(mint.data).toString("base64"), "base64"], owner: mint.owner } } };
        default:
          throw new Error(`unexpected ${method}`);
      }
    };
    const callWithMeta = async (method: string, params: unknown[] = [], co: { only?: string } = {}) => {
      for (const via of co.only ? [co.only as "pruned" | "archive"] : (["pruned", "archive"] as const)) {
        calls.push({ method, params, via });
        const a = answer(via, method, params);
        if ("ok" in a) return { result: a.ok, via };
      }
      throw new Error(`${method}: every upstream failed`);
    };
    const call = async (method: string, params: unknown[] = [], co: { only?: string } = {}) => (await callWithMeta(method, params, co)).result;
    return { rpc: { call, callWithMeta } as unknown as BoundRpc, calls };
  }
  /** A transaction carrying one ScaledUiAmount UpdateMultiplier on `mint` (Token-2022 instruction 43, sub-instruction 1). */
  const updateTx = (mint: string, slot: number, multiplier: number, effectiveAt: number): MintTx => {
    const d = new Uint8Array(18);
    d[0] = 43;
    d[1] = 1;
    new DataView(d.buffer).setFloat64(2, multiplier, true);
    new DataView(d.buffer).setBigInt64(10, BigInt(effectiveAt), true);
    return {
      slot,
      meta: { err: null, innerInstructions: [], loadedAddresses: null },
      transaction: { message: { accountKeys: ["Payer11111111111111111111111111111111111111", TOKEN_2022_PROGRAM, mint, "Auth111111111111111111111111111111111111111"], instructions: [{ programIdIndex: 1, accounts: [2, 3], data: getBase58Decoder().decode(d) }] } },
    };
  };
  /** A successful transaction naming BA that moves no supply and updates no multiplier (a trade's transfer, as most are). */
  const plainTx = (slot: number): MintTx => ({
    slot,
    meta: { err: null, innerInstructions: [], loadedAddresses: null },
    transaction: { message: { accountKeys: ["Payer11111111111111111111111111111111111111", TOKEN_2022_PROGRAM, BA], instructions: [] } },
  });
  /** A transaction minting `amount` of BA by its mint authority (or burning it, by a holder when `holder`). */
  const mintTx = (slot: number, amount: bigint, o: { burn?: boolean; holder?: boolean } = {}): MintTx => ({
    slot,
    meta: { err: null, innerInstructions: [], loadedAddresses: null },
    transaction: {
      message: {
        accountKeys: ["Payer11111111111111111111111111111111111111", TOKEN_2022_PROGRAM, BA, "TokenAcct111111111111111111111111111111111", o.holder ? "Ho1der1111111111111111111111111111111111111" : BACKPACK],
        instructions: [{ programIdIndex: 1, accounts: o.burn ? [3, 2, 4] : [2, 3, 4], data: tokenData(o.burn ? 8 : 7, amount) }],
      },
    },
  });
  /** The issuer's balance adjustment in one transaction: a MintTo into each `[account, owner, before, after]`, with the token balances either side. */
  const adjustTx = (slot: number, holders: [string, string, bigint, bigint][]): MintTx => {
    const keys = ["Payer11111111111111111111111111111111111111", TOKEN_2022_PROGRAM, BA, BACKPACK, ...holders.map((h) => h[0])];
    return {
      slot,
      meta: {
        err: null,
        innerInstructions: [],
        loadedAddresses: null,
        preTokenBalances: holders.map(([, owner, pre], i) => balance(4 + i, pre, owner)),
        postTokenBalances: holders.map(([, owner, , post], i) => balance(4 + i, post, owner)),
      },
      transaction: { message: { accountKeys: keys, instructions: holders.map(([, , pre, post], i) => ({ programIdIndex: 1, accounts: [2, 4 + i, 3], data: tokenData(7, post - pre) })) } },
    };
  };
  /** The mint's creation: InitializeMint2 on BA, after its ScaledUiAmount extension's Initialize when `scaled` names a first multiplier. */
  const createTx = (slot: number, scaled?: number): MintTx => {
    const d = new Uint8Array(35);
    d[0] = 20;
    d[1] = 6;
    const ixs = [{ programIdIndex: 1, accounts: [2], data: getBase58Decoder().decode(d) }];
    if (scaled !== undefined) {
      const init = new Uint8Array(42);
      init[0] = 43;
      init[1] = 0;
      new DataView(init.buffer).setFloat64(34, scaled, true);
      ixs.unshift({ programIdIndex: 1, accounts: [2], data: getBase58Decoder().decode(init) });
    }
    return { slot, meta: { err: null, innerInstructions: [], loadedAddresses: null }, transaction: { message: { accountKeys: ["Payer11111111111111111111111111111111111111", TOKEN_2022_PROGRAM, BA], instructions: ixs } } };
  };
  /** UpdateMultiplier's data: [43, 1, multiplier f64, effective_timestamp i64]. */
  const updateData = (multiplier: number, effectiveAt: number) => {
    const d = new Uint8Array(18);
    d[0] = 43;
    d[1] = 1;
    new DataView(d.buffer).setFloat64(2, multiplier, true);
    new DataView(d.buffer).setBigInt64(10, BigInt(effectiveAt), true);
    return getBase58Decoder().decode(d);
  };
  /** One transaction carrying several UpdateMultipliers on BA: `top` as top-level instructions, `inner` made by the first. */
  const updatesTx = (slot: number, top: [number, number][], inner: [number, number][] = []): MintTx => ({
    slot,
    meta: { err: null, innerInstructions: inner.length ? [{ index: 0, instructions: inner.map(([m, e]) => ({ programIdIndex: 1, accounts: [2, 3], data: updateData(m, e) })) }] : [], loadedAddresses: null },
    transaction: { message: { accountKeys: ["Payer11111111111111111111111111111111111111", TOKEN_2022_PROGRAM, BA, "Auth111111111111111111111111111111111111111"], instructions: top.map(([m, e]) => ({ programIdIndex: 1, accounts: [2, 3], data: updateData(m, e) })) } },
  });

  test("every UpdateMultiplier of a transaction is read, in execution order, and the extension's Initialize as the first multiplier (S11e review 2, findings 1 and 7)", () => {
    const week = 7 * 86_400;
    // at once, then a schedule, in one transaction
    expect(multiplierUpdatesOf(updatesTx(10, [[2.0, 0], [2.02, 1_786_000_010 + week]]), BA)).toEqual([{ multiplier: 2.0, effectiveAt: 0 }, { multiplier: 2.02, effectiveAt: 1_786_000_010 + week }]);
    // a program's CPI made by the first instruction runs before the second top-level one
    expect(multiplierUpdatesOf(updatesTx(10, [[3.0, 0], [4.0, 0]], [[5.0, 0]]), BA).map((u) => u.multiplier)).toEqual([3.0, 5.0, 4.0]);
    // the creation's Initialize sets both multipliers: an update applied at once, time 0
    expect(multiplierUpdatesOf(createTx(5, 1.25), BA)).toEqual([{ multiplier: 1.25, effectiveAt: 0 }]);
    expect(multiplierUpdatesOf(createTx(5), BA)).toEqual([]);
  });

  test("the walk keeps every update of a transaction, and reads back to the mint's creation for an anchor whose multiplier only its Initialize fixes (S11e review 2, findings 1 and 7)", async () => {
    const db = tempDb();
    // created at 2,000 with multiplier 1; a 2:1 change applied at once with time 0 at 60,000; the anchor at 40,000
    const history: Sig[] = [
      { signature: "split", slot: 60_000, tx: updatesTx(60_000, [[2.0, 0]]) },
      ...Array.from({ length: 5 }, (_, i) => ({ signature: `m${i}`, slot: 30_000 - i * 5_000, tx: mintTx(30_000 - i * 5_000, 1n) })),
      { signature: "init", slot: 2_000, tx: createTx(2_000, 1.0) },
    ];
    const chain = rpcOf({ history, at: 100_000, scaled: { multiplier: 2.0, newMultiplier: 2.0, effectiveAt: 0 } });
    const r = issuerReader(chain.rpc, { book: sqliteSupplyBook(db) });
    expect(await corporateAction(r, BA, { slot: 90_000n, tickWad: 0n }, [{ slot: 40_000n, tickWad: 0n }])).toMatchObject({ kind: "multiplier", anchor: 40_000n, evidence: expect.stringContaining("was=1;now=2;from=hist;") });
    // both updates of one transaction are kept, in order, across a restart
    const both: Sig[] = [{ signature: "pair", slot: 4_000, tx: updatesTx(4_000, [[2.0, 0], [2.02, 1_900_000_000]]) }, { signature: "old", slot: 100 }];
    const db2 = tempDb();
    await issuerReader(rpcOf({ history: both }).rpc, { book: sqliteSupplyBook(db2) }).ledger(BA, 1_000n);
    expect(sqliteSupplyBook(db2).updates(BA, 0n, 5_000n)).toEqual([
      { slot: 4_000n, signature: "pair", index: 0, multiplier: 2.0, effectiveAt: 0 },
      { slot: 4_000n, signature: "pair", index: 1, multiplier: 2.02, effectiveAt: 1_900_000_000 },
    ]);
    // the rule reads the first of them: an anchor before the pair, with no update in the hour before it, crosses the
    // 2:1 change applied at once, though the extension shows only the schedule (before, only the schedule was kept, and
    // the reading was signed unflagged)
    const pair: Sig[] = [
      { signature: "pair", slot: 60_000, tx: updatesTx(60_000, [[2.0, 0], [2.02, 1_900_000_000]]) },
      { signature: "one", slot: 10_000, tx: updatesTx(10_000, [[1.0, 0]]) },
      { signature: "init", slot: 2_000, tx: createTx(2_000, 1.0) },
    ];
    const scheduled = rpcOf({ history: pair, at: 100_000, scaled: { multiplier: 2.0, newMultiplier: 2.02, effectiveAt: 1_900_000_000 } });
    expect(await corporateAction(issuerReader(scheduled.rpc), BA, { slot: 90_000n, tickWad: 0n }, [{ slot: 40_000n, tickWad: 0n }])).toMatchObject({ kind: "multiplier", anchor: 40_000n, evidence: expect.stringContaining("was=1;now=2;from=hist;") });
  });

  test("a supply book that kept a transaction's last update only is walked again (S11e review 2, finding 7)", () => {
    const db = tempDb();
    db.exec(`CREATE TABLE mint_walks (mint TEXT PRIMARY KEY, walks TEXT NOT NULL) STRICT;
      CREATE TABLE mint_changes (mint TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, net TEXT NOT NULL, issuer TEXT NOT NULL, accounts TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (mint, signature)) STRICT;
      CREATE TABLE mint_multipliers (mint TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, multiplier REAL NOT NULL, effective INTEGER NOT NULL, PRIMARY KEY (mint, signature)) STRICT;`);
    db.query("INSERT INTO mint_walks VALUES (?, ?)").run(BA, JSON.stringify({ main: { lo: "1", hi: "9", resume: null }, top: null, born: null }));
    db.query("INSERT INTO mint_multipliers VALUES (?, 's', 5, 2.02, 99)").run(BA);
    const book = sqliteSupplyBook(db);
    expect([book.walks(BA).main, book.updates(BA, 0n, 10n)]).toEqual([null, []]);
    book.putUpdate(BA, { slot: 5n, signature: "s", index: 1, multiplier: 2.02, effectiveAt: 99 });
    book.putUpdate(BA, { slot: 5n, signature: "s", index: 0, multiplier: 2.0, effectiveAt: 0 });
    expect(book.updates(BA, 0n, 10n).map((u) => u.multiplier)).toEqual([2.0, 2.02]);
  });
  /** Asks until the walk answers, and how many asks were refused for now first. */
  const until = async (r: ReturnType<typeof issuerReader>, since: bigint, most = 200) => {
    for (let refused = 0; refused < most; refused++) {
      try {
        return { l: await r.ledger(BA, since), refused };
      } catch (err) {
        if (!(err instanceof IssuerNotRead) || !/still being read/.test(err.message)) throw err;
      }
    }
    throw new Error("the walk never answered");
  };

  test("block times: exact (a slot with no block is NoBlock), or the next block's; each kept per slot", async () => {
    const { rpc, calls } = rpcOf({ history: [], skipped: [101] });
    const r = issuerReader(rpc, { times: memoryTimeBook() });
    expect(await r.blockTime(100n, { exact: true })).toBe(1_786_000_100);
    expect(await r.blockTime(100n)).toBe(1_786_000_100);
    await expect(r.blockTime(101n, { exact: true })).rejects.toThrow(NoBlock);
    expect(await r.blockTime(101n)).toBe(1_786_000_102);
    // kept: the next block's time stands for the slot, and the slot is known to have none of its own
    await expect(r.blockTime(101n, { exact: true })).rejects.toThrow(NoBlock);
    expect(calls.filter((c) => c.method === "getBlockTime").map((c) => c.params[0])).toEqual([100, 102]);
  });

  test("block times come from a node that holds the slot: one whose ledger starts after it never stands its own first block in for it (S11d review 3, findings 1 and 4)", async () => {
    // the free tier first in line holds slots from 50,000 on; the archive holds them all
    const { rpc, calls } = upstreams({ first: 50_000, skipped: [1_001, 60_001, ...Array.from({ length: 100 }, (_, i) => 60_100 + i)] });
    const times = memoryTimeBook();
    const r = issuerReader(rpc, { times });
    // an old anchor's own time: the pruned node lists nothing at it and says its ledger starts at 50,000, so the time is
    // read with getBlockTime, which it refuses (a fault) and the archive answers; never slot 50,000's time
    expect(await r.blockTime(1_000n)).toBe(1_786_001_000);
    expect(times.get(1_000n)).toEqual({ time: 1_786_001_000, exact: true });
    expect(calls.filter((c) => c.method === "getBlocksWithLimit")).toEqual([]);
    expect(await r.blockTime(2_000n, { exact: true })).toBe(1_786_002_000);
    // a slot with no block inside the pruned node's ledger: the next block's time, listed by that node
    expect(await r.blockTime(60_001n)).toBe(1_786_060_002);
    expect(calls.filter((c) => c.method === "getBlocksWithLimit").map((c) => c.via)).toEqual(["pruned"]);
    await expect(r.blockTime(60_001n, { exact: true })).rejects.toThrow(NoBlock);
    // a run of skipped slots longer than NEXT_BLOCK_MAX: not taken (nothing listed from it to NEXT_BLOCK_MAX slots on
    // reads as a node that has not confirmed that far), and not kept
    await expect(r.blockTime(60_100n)).rejects.toBeInstanceOf(SlotNotConfirmed);
    await expect(r.blockTime(60_100n, { exact: true })).rejects.toThrow(`to slot ${60_100n + NEXT_BLOCK_MAX}`);
    expect(times.get(60_100n)).toBeNull();
    // an old slot with no block: no node answers its time, so it is not known yet (never NoBlock, never a later block's)
    await expect(r.blockTime(1_001n)).rejects.toThrow(IssuerNotRead);
    await expect(r.blockTime(1_001n, { exact: true })).rejects.toThrow(IssuerNotRead);
    expect(times.get(1_001n)).toBeNull();
    // a node that does not say where its ledger starts leaves an empty answer unknown
    const mute = issuerReader(upstreams({ first: 50_000, prunedSays: false }).rpc);
    await expect(mute.blockTime(1_000n, { exact: true })).rejects.toThrow(/does not say where its ledger starts/);
  });

  test("a node that has not confirmed the slot yet answers getBlocks with nothing: not known yet, never NoBlock (E4 fix round 5)", async () => {
    // the node first in line holds its ledger from 50,000 on but has confirmed only up to 70,000: a slot 10 above that
    // lists nothing, with no error, whether or not it has a block (agave holds getBlocks to its confirmed slot)
    const lag = { confirmed: 70_000 };
    const { rpc, calls } = upstreams({ first: 50_000, skipped: [70_011], confirmed: () => lag.confirmed });
    const times = memoryTimeBook();
    const r = issuerReader(rpc, { times });
    for (const slot of [70_010n, 70_011n]) {
      await expect(r.blockTime(slot, { exact: true })).rejects.toBeInstanceOf(SlotNotConfirmed);
      await expect(r.blockTime(slot)).rejects.toBeInstanceOf(SlotNotConfirmed);
      expect(times.get(slot)).toBeNull();
    }
    // one call lists the slot and the NEXT_BLOCK_MAX after it
    expect(calls.find((c) => c.method === "getBlocks")!.params.slice(0, 2)).toEqual([70_010, 70_010 + Number(NEXT_BLOCK_MAX)]);
    // once it has confirmed past them: the block's own time, and the skipped slot's NoBlock and next block's time
    lag.confirmed = 70_012;
    expect(await r.blockTime(70_010n, { exact: true })).toBe(1_786_070_010);
    await expect(r.blockTime(70_011n, { exact: true })).rejects.toThrow(NoBlock);
    expect(await r.blockTime(70_011n)).toBe(1_786_070_012);
  });

  test("the watchdog's check of an honest multiplier flag whose anchor predates the first upstream's ledger holds (S11d review 3, finding 1)", async () => {
    // AAPLx's 2:1 change takes effect between the ring's last reading (slot 1,000, before the pruned node's ledger) and
    // the reading at 60,500; the signer had the anchor's time kept from signing it, the watchdog has none
    const e = 1_786_000_000 + 30_000;
    const { owner, data } = mintOf(AAPLX);
    const s = twoForOne(e);
    const chain = upstreams({ first: 50_000, mint: { owner, data: withSchedule(data, s) } });
    const watchdog = issuerReader(chain.rpc, { times: memoryTimeBook() });
    const logged = loggedStep(`jupiter:h:250:step=multiplier(a=1000;was=${s.multiplier};now=${s.newMultiplier};from=ext;ta=1786001000;tb=1786060500;m=${s.multiplier};n=${s.newMultiplier};e=${e}):mult=${s.newMultiplier}:prev=none`)!;
    expect(await recheckLogged(watchdog, AAPLX, { slot: 60_500n, tickWad: 0n }, logged)).toBe("ok");
    // and the signer, its book trimmed of the anchor, reads the same crossing; the anchor is not in its log, so it reads
    // the mint's UpdateMultiplier history too (S11e review): the schedule landed after the anchor, and a schedule never
    // sets the multiplier, so the extension's schedule decides
    const signing = upstreams({ first: 50_000, mint: { owner, data: withSchedule(data, s) }, history: [{ signature: "schedule", slot: 20_000, tx: updateTx(AAPLX, 20_000, s.newMultiplier, e) }, { signature: "older", slot: 0, tx: updateTx(AAPLX, 0, s.multiplier, 0) }] });
    expect(await corporateAction(issuerReader(signing.rpc), AAPLX, { slot: 60_500n, tickWad: 0n }, [{ slot: 1_000n, tickWad: 0n }])).toMatchObject({ kind: "multiplier", anchor: 1_000n });
  });

  test("the mint's finalized history: read down to the anchor, newer than the read's slot left out, each transaction read once, the issuer's part kept", async () => {
    const history = [
      { signature: "s6000", slot: 6_000, tx: mintTx(6_000, 1n) }, // after the finalized read: left out
      { signature: "s4000", slot: 4_000, tx: mintTx(4_000, 900_000_000n) },
      { signature: "s3500", slot: 3_500, tx: mintTx(3_500, 1_000n, { burn: true, holder: true }) },
      { signature: "s3200", slot: 3_200, err: { InstructionError: [0, "Custom"] } }, // failed: never fetched
      { signature: "s3000", slot: 3_000, tx: mintTx(3_000, 5n) }, // at the anchor: before it, not read
      { signature: "s1000", slot: 1_000, tx: mintTx(1_000, 5n) },
    ];
    const { rpc, calls } = rpcOf({ history });
    const r = issuerReader(rpc);
    const l = await r.ledger(BA, 3_000n);
    expect(l).toEqual({
      slot: 5_000n,
      supply: 909_175_443n,
      since: 3_000n,
      changes: [
        { slot: 3_500n, signature: "s3500", net: -1_000n, issuer: 0n, accounts: [] },
        { slot: 4_000n, signature: "s4000", net: 900_000_000n, issuer: 900_000_000n, accounts: [{ account: "TokenAcct111111111111111111111111111111111", owner: null, pre: 0n, post: 0n }] },
      ],
      multipliers: [],
    });
    expect(calls.filter((c) => c.method === "getTransaction").map((c) => c.params[0])).toEqual(["s4000", "s3500"]);
    expect((calls.find((c) => c.method === "getSignaturesForAddress")!.params[1] as { minContextSlot: number }).minContextSlot).toBe(5_000);
    // read again: nothing fetched twice, and nothing listed again (the walk already covers it)
    const listings = calls.filter((c) => c.method === "getSignaturesForAddress").length;
    await r.ledger(BA, 3_000n);
    expect(calls.filter((c) => c.method === "getTransaction")).toHaveLength(2);
    expect(calls.filter((c) => c.method === "getSignaturesForAddress")).toHaveLength(listings);
    // a history this node lists that never reaches the anchor is not the whole story
    await expect(issuerReader(rpcOf({ history: history.slice(0, 2) }).rpc).ledger(BA, 3_000n)).rejects.toThrow(/ends at slot 4000, short of slot 3000/);
    // a transaction not served, or a mint that does not read: read again later
    await expect(issuerReader(rpcOf({ history: [{ signature: "x", slot: 4_000, tx: null }, { signature: "y", slot: 10 }] }).rpc).ledger(BA, 3_000n)).rejects.toThrow(IssuerNotRead);
    await expect(issuerReader(rpcOf({ history, failMint: true }).rpc).ledger(BA, 3_000n)).rejects.toThrow(IssuerNotRead);
  });

  test("an adjustment read from the transactions themselves: holders scaled pro rata are a split, a withdrawal sized to the ratio is not, across a restart (S11d review 3, findings 2 and 3)", async () => {
    const db = tempDb();
    // BA reads 909,175,443 at slot 5,000: before slot 3,000 it was 909,175,443 less what came after
    const holders: [string, string, bigint, bigint][] = [
      ["Acct1111111111111111111111111111111111111111", "Own1111111111111111111111111111111111111111", 300_000_000n, 600_000_000n],
      ["Acct2111111111111111111111111111111111111111", "Own2111111111111111111111111111111111111111", 100_000_000n, 200_000_000n],
      ["Acct3111111111111111111111111111111111111111", "Own3111111111111111111111111111111111111111", 54_587_721n, 109_175_442n],
    ];
    const history: Sig[] = [{ signature: "adj", slot: 4_000, tx: adjustTx(4_000, holders) }, { signature: "old", slot: 100 }];
    const r = issuerReader(rpcOf({ history }).rpc, { book: sqliteSupplyBook(db) });
    const l = await r.ledger(BA, 3_000n);
    expect(splitAcross(l, { slot: 3_500n, tickWad: 0n }, { slot: 4_500n, tickWad: ticks(-5_800) })).toContain(";ratio=2:1;cover=1.000;holders=3;");
    // the walk's balances are kept: a restart reads the same split without a fetch
    const again = issuerReader(rpcOf({ history }).rpc, { book: sqliteSupplyBook(db) });
    expect(splitAcross(await again.ledger(BA, 3_000n), { slot: 3_500n, tickWad: 0n }, { slot: 4_500n, tickWad: 0n })).toContain(";ratio=2:1;");
    // the same supply move as one withdrawal into a fresh account: no split
    const withdrawal: Sig[] = [{ signature: "w", slot: 4_000, tx: adjustTx(4_000, [["AcctW111111111111111111111111111111111111111", "OwnW111111111111111111111111111111111111111", 0n, 454_587_721n]]) }, { signature: "old", slot: 100 }];
    expect(splitAcross(await issuerReader(rpcOf({ history: withdrawal }).rpc).ledger(BA, 3_000n), { slot: 3_500n, tickWad: 0n }, { slot: 4_500n, tickWad: ticks(-6_931) })).toBeNull();
  });

  test("the finalized mint is read first, at the slot asked for at least: an answer for an earlier slot waits before any history is listed (S11d review 2, findings 2, 7 and 10)", async () => {
    const { rpc, calls, count } = rpcOf({ history: [{ signature: "s4000", slot: 4_000, tx: mintTx(4_000, 1n) }, { signature: "old", slot: 100 }] });
    const r = issuerReader(rpc);
    await expect(r.ledger(BA, 1_000n, { upTo: 5_100n })).rejects.toThrow(IssuerNotFinal);
    expect((calls[0]!.params[1] as { minContextSlot?: number }).minContextSlot).toBe(5_100);
    expect([count("getSignaturesForAddress"), count("getTransaction")]).toEqual([0, 0]);
    expect((await r.ledger(BA, 1_000n, { upTo: 4_900n })).slot).toBe(5_000n);
  });

  test("a history with more transactions than the old cache held, read across asks, each transaction fetched once and never walked from the top again (S11d review 2, findings 1, 3 and 4)", async () => {
    const n = 20_500;
    const history: Sig[] = Array.from({ length: n }, (_, i) => ({ signature: `t${i}`, slot: 25_000 - Math.floor(i / 2), tx: mintTx(25_000 - Math.floor(i / 2), 1n) }));
    history.push({ signature: "old", slot: 100, tx: mintTx(100, 1n) });
    const { rpc, calls, count } = rpcOf({ history, at: 30_000 });
    const r = issuerReader(rpc, { walk: { fetchBudget: 5_000, pages: 100 } });
    const { l, refused } = await until(r, 1_000n);
    expect(refused).toBe(4);
    expect(l.changes).toHaveLength(n);
    expect(count("getTransaction")).toBe(n);
    expect(new Set(calls.filter((c) => c.method === "getTransaction").map((c) => c.params[0])).size).toBe(n);
    // each ask after the first went on from where the one before stopped, never from the newest again
    const fresh = calls.filter((c) => c.method === "getSignaturesForAddress" && !(c.params[1] as { before?: string }).before);
    expect(fresh).toHaveLength(1);
  });

  test("a history of more signatures than one ask's pages list (and more than the old 50 pages) is read across asks, from where each stopped (finding 4)", async () => {
    // 52,000 failed transactions naming the mint (nothing to fetch) around three mints
    const history: Sig[] = Array.from({ length: 52_000 }, (_, i) => ({ signature: `f${i}`, slot: 60_000 - Math.floor(i / 2), err: { InstructionError: [0, "Custom"] } }));
    history.push({ signature: "m1", slot: 59_000, tx: mintTx(59_000, 1n) }, { signature: "m2", slot: 45_000, tx: mintTx(45_000, 2n) }, { signature: "m3", slot: 34_500, tx: mintTx(34_500, 4n) }, { signature: "old", slot: 100 });
    const { rpc, count } = rpcOf({ history, at: 61_000 });
    const r = issuerReader(rpc);
    const { l, refused } = await until(r, 1_000n);
    expect(refused).toBe(2);
    expect(l.changes.map((c) => c.signature)).toEqual(["m3", "m2", "m1"]);
    expect(count("getSignaturesForAddress")).toBeLessThanOrEqual(3 * MINT_HISTORY.pages);
    expect(count("getTransaction")).toBe(3);
  });

  test("the next ask reads only the signatures since the walk before; a restart over the signer's sqlite reads none again; two asks at once fetch nothing twice", async () => {
    const db = tempDb();
    const history: Sig[] = [...Array.from({ length: 10 }, (_, i) => ({ signature: `s${i}`, slot: 4_000 + i, tx: mintTx(4_000 + i, 1n) })), { signature: "old", slot: 100 }];
    const chain = rpcOf({ history });
    const r = issuerReader(chain.rpc, { book: sqliteSupplyBook(db) });
    expect((await r.ledger(BA, 1_000n)).changes).toHaveLength(10);
    expect(chain.count("getTransaction")).toBe(10);
    // the chain moves on: three new mints, the finalized mint read at 6,000
    chain.state.at = 6_000;
    chain.state.history = [...history, ...[5_500, 5_501, 5_502].map((s) => ({ signature: `n${s}`, slot: s, tx: mintTx(s, 1n) }))];
    const before = { pages: chain.count("getSignaturesForAddress"), fetched: chain.count("getTransaction") };
    expect((await r.ledger(BA, 1_000n)).changes).toHaveLength(13);
    expect([chain.count("getSignaturesForAddress") - before.pages, chain.count("getTransaction") - before.fetched]).toEqual([1, 3]);
    // a restart: the walk is kept in the signer's sqlite, so nothing is listed or fetched again
    const again = rpcOf({ history: chain.state.history, at: 6_000 });
    expect((await issuerReader(again.rpc, { book: sqliteSupplyBook(db) }).ledger(BA, 1_000n)).changes).toHaveLength(13);
    expect([again.count("getSignaturesForAddress"), again.count("getTransaction")]).toEqual([0, 0]);
    // two asks at once for one mint: one walks, the other goes on from where it ended
    const both = rpcOf({ history: chain.state.history, at: 6_000 });
    const shared = issuerReader(both.rpc);
    const [x, y] = await Promise.all([shared.ledger(BA, 1_000n), shared.ledger(BA, 1_000n)]);
    expect([x.changes.length, y.changes.length, both.count("getTransaction")]).toEqual([13, 13, 13]);
  });

  test("an ask whose range lies wholly above a stale walk walks only its own range, never the gap since; a walk stopped at its bounds says how far it read (S11d review 3, finding 10)", async () => {
    const history: Sig[] = [...Array.from({ length: 5 }, (_, i) => ({ signature: `a${i}`, slot: 4_000 + i, tx: mintTx(4_000 + i, 1n) })), { signature: "old", slot: 100 }];
    const chain = rpcOf({ history });
    const r = issuerReader(chain.rpc);
    await r.ledger(BA, 1_000n);
    // months later: 300 transactions since that walk, the ask's range (the anchor less the lookback) only the last ones
    chain.state.at = 90_000;
    const gap = Array.from({ length: 300 }, (_, i) => ({ signature: `g${i}`, slot: 10_000 + i * 200, tx: mintTx(10_000 + i * 200, 1n) }));
    chain.state.history = [...history, ...gap];
    const fetched = chain.count("getTransaction");
    const l = await r.ledger(BA, 69_000n);
    expect(l.changes.map((c) => c.signature)).toEqual(gap.filter((g) => g.slot > 69_000).map((g) => g.signature));
    expect(chain.count("getTransaction") - fetched).toBe(gap.filter((g) => g.slot > 69_000).length);
    // a later ask reaching further back walks on down from there (across asks) and reads the rest whole
    expect((await until(r, 1_000n)).l.changes).toHaveLength(305);
    // a walk that stops at its bounds names the slot it read down to, lower each ask (the watchdog retries while it moves)
    const slow = issuerReader(rpcOf({ history: [...gap, { signature: "old", slot: 100 }], at: 90_000 }).rpc, { walk: { fetchBudget: 10 } });
    const first = await slow.ledger(BA, 1_000n).catch((e: unknown) => e);
    const second = await slow.ledger(BA, 1_000n).catch((e: unknown) => e);
    expect([first, second].every((e) => e instanceof WalkStopped)).toBe(true);
    expect((second as WalkStopped).reached).toBeLessThan((first as WalkStopped).reached);
    expect((first as WalkStopped).reached).toBeLessThan(BigInt(gap.at(-1)!.slot));
  });

  test("the signer's timer keeps each mint asked for lately walked on, so the next ask walks only what came since; a mint not asked for in KEEP_CURRENT_MS is left (S11d review 3, finding 5)", async () => {
    const db = tempDb();
    let clock = 1_000_000;
    const history: Sig[] = [{ signature: "a0", slot: 4_000, tx: mintTx(4_000, 1n) }, { signature: "old", slot: 100 }];
    const chain = rpcOf({ history });
    const r = issuerReader(chain.rpc, { book: sqliteSupplyBook(db), now: () => clock });
    await r.ledger(BA, 1_000n);
    // a quiet week: 400 transactions, walked by the timer as they come (here, at once)
    chain.state.at = 50_000;
    chain.state.history = [...history, ...Array.from({ length: 400 }, (_, i) => ({ signature: `q${i}`, slot: 5_001 + i * 100, tx: mintTx(5_001 + i * 100, 1n) }))];
    clock += 7 * 86_400_000;
    let rounds = 0;
    for (let done = false; !done; rounds++) done = (await r.keepCurrent()).behind.length === 0;
    expect(rounds).toBe(2); // 200 transactions a call
    // the ticket's ask then lists one page and fetches nothing
    const before = { pages: chain.count("getSignaturesForAddress"), fetched: chain.count("getTransaction") };
    expect((await r.ledger(BA, 1_000n)).changes).toHaveLength(401);
    expect([chain.count("getSignaturesForAddress") - before.pages, chain.count("getTransaction") - before.fetched]).toEqual([0, 0]);
    // asked for 30 days ago and no more: the timer leaves it
    clock += KEEP_CURRENT_MS + 1;
    chain.state.at = 60_000;
    chain.state.history = [...chain.state.history, { signature: "late", slot: 55_000, tx: mintTx(55_000, 1n) }];
    expect(await r.keepCurrent()).toEqual({ walked: [], behind: [] });
  });

  test("a walk resumed on a node that lists a slot's signatures in another order misses none of them", async () => {
    const history: Sig[] = [
      { signature: "A", slot: 4_000, tx: mintTx(4_000, 1n) },
      { signature: "B", slot: 4_000, tx: mintTx(4_000, 2n) },
      { signature: "C", slot: 4_000, tx: mintTx(4_000, 4n) },
      { signature: "D", slot: 3_000, tx: mintTx(3_000, 8n) },
      { signature: "old", slot: 100 },
    ];
    const chain = rpcOf({ history });
    const r = issuerReader(chain.rpc, { walk: { fetchBudget: 2 } });
    await expect(r.ledger(BA, 1_000n)).rejects.toThrow(/still being read/);
    // the next node lists slot 4,000 as C, B, A
    const rank: Record<string, number> = { C: 0, B: 1, A: 2 };
    chain.state.order = (list) => [...list].sort((a, b) => b.slot - a.slot || (rank[a.signature] ?? 0) - (rank[b.signature] ?? 0));
    const l = await r.ledger(BA, 1_000n);
    expect(l.changes.reduce((s, c) => s + c.issuer, 0n)).toBe(15n);
    expect(chain.calls.filter((c) => c.method === "getTransaction").map((c) => c.params[0])).toEqual(["A", "B", "C", "D"]);
  });

  test("a history that begins at the mint's creation is whole; an ask stops at its time budget, keeping what it read", async () => {
    const created = rpcOf({ history: [{ signature: "m", slot: 3_000, tx: mintTx(3_000, 7n) }, { signature: "init", slot: 2_000, tx: createTx(2_000) }] });
    expect((await issuerReader(created.rpc).ledger(BA, 1_000n)).changes).toMatchObject([{ slot: 3_000n, signature: "m", net: 7n, issuer: 7n }]);
    // a clock that moves 4 s a reading: two transactions in a 10 s ask, then the next ask goes on
    let t = 0;
    const slow = rpcOf({ history: [...Array.from({ length: 5 }, (_, i) => ({ signature: `s${i}`, slot: 4_000 - i, tx: mintTx(4_000 - i, 1n) })), { signature: "old", slot: 100 }] });
    const r = issuerReader(slow.rpc, { now: () => (t += 4_000) });
    const { l, refused } = await until(r, 1_000n);
    expect([l.changes.length, slow.count("getTransaction")]).toEqual([5, 5]);
    expect(refused).toBeGreaterThan(0);
  });

  describe("the walker (staging fix, 2026-11-30)", () => {
    /** `rpc` as the walker's own binding: each method it is asked, and when by `clock`. */
    const tagged = (rpc: BoundRpc, seen: { method: string; at: number }[], clock: () => number = () => 0): BoundRpc =>
      ({
        priority: "indexer",
        call: async (method: string, params: unknown[] = []) => {
          seen.push({ method, at: clock() });
          return rpc.call(method, params);
        },
        callWithMeta: async (method: string, params: unknown[] = []) => {
          seen.push({ method, at: clock() });
          return rpc.callWithMeta(method, params);
        },
        has: () => true,
      }) as unknown as BoundRpc;
    /** Passes until none ends behind: how many it took. */
    const drain = async (r: ReturnType<typeof issuerReader>, most = 500) => {
      for (let passes = 1; passes <= most; passes++) if (!(await r.walkPass()).behind.length) return passes;
      throw new Error("the walker never caught up");
    };
    /** A meter that never waits, for the tests not about the rate. */
    const FAST = { ratePerSec: 1e6, burst: 1e6 } as const;
    const plain = (n: number, from: number, step = 5, tag = "p"): Sig[] => Array.from({ length: n }, (_, i) => ({ signature: `${tag}${i}`, slot: from + i * step, tx: plainTx(from + i * step) }));

    test("a wanted mint is walked down to its floor and on to the newest between asks, slice by slice through the walker's own reads; the ask after a quiet spell lists nothing and fetches nothing", async () => {
      let t = 0;
      const history: Sig[] = [...plain(120, 4_000), { signature: "old", slot: 100 }];
      const chain = rpcOf({ history });
      const seen: { method: string; at: number }[] = [];
      const r = issuerReader(chain.rpc, { now: () => t, walker: { rpc: tagged(chain.rpc, seen), ...FAST, slice: { fetchBudget: 50 } } });
      await r.want(BA, 1_000n);
      expect(await drain(r)).toBe(3); // 120 transactions, 50 a slice
      // every read went through the walker's binding
      expect([seen.filter((c) => c.method === "getTransaction").length, chain.count("getTransaction"), seen.length]).toEqual([120, 120, chain.calls.length]);
      // with every mint current, a pass makes no request at all
      const calls = chain.calls.length;
      expect(await r.walkPass()).toMatchObject({ walked: [], behind: [], current: [BA] });
      expect(chain.calls.length).toBe(calls);
      // a quiet spell: 4,000 slots at the cluster's pace and 300 transactions, walked as they come (here, by the passes after)
      t += 4_000 * SLOTS.measuredMs;
      chain.state.at = 9_000;
      chain.state.history = [...history, ...plain(300, 5_000, 10, "q")];
      await drain(r);
      const before = { pages: chain.count("getSignaturesForAddress"), fetched: chain.count("getTransaction") };
      // the ticket's ask: its history is walked already
      expect((await r.ledger(BA, 1_000n)).slot).toBe(9_000n);
      expect([chain.count("getSignaturesForAddress") - before.pages, chain.count("getTransaction") - before.fetched]).toEqual([0, 0]);
    });

    test("a walk the walker stopped goes on after a restart from where it stopped, with its wanted floor: no ask needed, nothing fetched twice", async () => {
      const db = tempDb();
      const history: Sig[] = [...plain(90, 4_000), { signature: "old", slot: 100 }];
      const chain = rpcOf({ history });
      const first = issuerReader(chain.rpc, { book: sqliteSupplyBook(db), walker: { ...FAST, slice: { fetchBudget: 40 } } });
      await first.want(BA, 1_000n);
      expect((await first.walkPass()).behind).toEqual([BA]);
      expect(chain.count("getTransaction")).toBe(40);
      // the signer restarts: a new reader over the same sqlite, its mint never asked for or wanted since
      const again = issuerReader(chain.rpc, { book: sqliteSupplyBook(db), walker: { ...FAST, slice: { fetchBudget: 40 } } });
      expect(again.walkerStats()).toMatchObject({ kept: 1 });
      expect(await drain(again)).toBe(2);
      const fetched = chain.calls.filter((c) => c.method === "getTransaction").map((c) => c.params[0]);
      expect([fetched.length, new Set(fetched).size]).toEqual([90, 90]);
      // and its next ask walks nothing
      expect((await again.ledger(BA, 1_000n)).since).toBe(1_000n);
      expect(chain.count("getTransaction")).toBe(90);
    });

    test("while the walk is short of its floor a reading is refused for now, as before (WalkStopped); once the walker has walked it, the rule answers as one whole walk does", async () => {
      // BA reads 909,175,443 at slot 60,000: a 2:1 adjustment of three holders at slot 45,100, between the anchor and the reading
      const holders: [string, string, bigint, bigint][] = [
        ["Acct1111111111111111111111111111111111111111", "Own1111111111111111111111111111111111111111", 300_000_000n, 600_000_000n],
        ["Acct2111111111111111111111111111111111111111", "Own2111111111111111111111111111111111111111", 100_000_000n, 200_000_000n],
        ["Acct3111111111111111111111111111111111111111", "Own3111111111111111111111111111111111111111", 54_587_721n, 109_175_442n],
      ];
      const history: Sig[] = [...plain(150, 30_000, 150), { signature: "adj", slot: 45_100, tx: adjustTx(45_100, holders) }, { signature: "old", slot: 100 }];
      const anchors = [{ slot: 40_000n, tickWad: 0n, multiplier: 1 }];
      const reading = { slot: 50_000n, tickWad: ticks(-6_931) };
      const chain = rpcOf({ history, at: 60_000 });
      const r = issuerReader(chain.rpc, { walk: { fetchBudget: 20 }, walker: { ...FAST, slice: { fetchBudget: 20 } } });
      await r.want(BA, anchors[0]!.slot - HISTORY_LOOKBACK);
      // the ask comes before the walker has walked the mint: refused for now, a read that has not finished
      const early = await corporateAction(r, BA, reading, anchors, { signing: true }).catch((e: unknown) => e);
      expect(early).toBeInstanceOf(WalkStopped);
      expect(early).toBeInstanceOf(IssuerNotRead);
      await drain(r);
      const whole = await corporateAction(issuerReader(rpcOf({ history, at: 60_000 }).rpc, { walk: { fetchBudget: 1_000 } }), BA, reading, anchors, { signing: true });
      // strict equality first: bun's toMatchObject writes its asymmetric matchers over the fields it read
      expect(await corporateAction(r, BA, reading, anchors, { signing: true })).toEqual(whole);
      expect(whole).toMatchObject({ kind: "split", anchor: 40_000n, evidence: expect.stringContaining(";ratio=2:1;cover=1.000;holders=3;") });
      expect(chain.count("getTransaction")).toBe(151);
    });

    test("the walker holds to its own rate: no second of its requests, every one counted, above its rate and its burst", async () => {
      let t = 0;
      const chain = rpcOf({ history: [...plain(200, 4_000, 1), { signature: "old", slot: 100 }] });
      const seen: { method: string; at: number }[] = [];
      const r = issuerReader(chain.rpc, { now: () => t, walker: { rpc: tagged(chain.rpc, seen, () => t), ratePerSec: 10, burst: 5, sleep: async (ms) => void (t += ms) } });
      await r.want(BA, 1_000n);
      await drain(r);
      const stats = r.walkerStats()!;
      expect(stats.calls).toMatchObject({ getTransaction: 200 });
      expect(Object.values(stats.calls).reduce((a, b) => a + b, 0)).toBe(seen.length);
      for (const a of seen) expect(seen.filter((b) => b.at >= a.at && b.at < a.at + 1_000).length).toBeLessThanOrEqual(10 + 5);
      // so it took a tenth of a second a call, less its burst
      expect(t).toBeGreaterThanOrEqual((seen.length - 5) * 100 - 100);
    });

    test("an ask takes its mint from the walker's slice at once: the slice ends after the request under way, and the ask walks on from where it ended", async () => {
      const chain = rpcOf({ history: [...plain(60, 4_000, 1), { signature: "old", slot: 100 }] });
      let entered!: () => void;
      let release!: () => void;
      const inside = new Promise<void>((res) => (entered = res));
      const held = new Promise<void>((res) => (release = res));
      let walkerFetches = 0;
      const walkerRpc = {
        ...chain.rpc,
        call: async (method: string, params: unknown[] = []) => {
          if (method === "getTransaction" && ++walkerFetches === 1) {
            entered();
            await held;
          }
          return chain.rpc.call(method, params);
        },
      } as unknown as BoundRpc;
      const r = issuerReader(chain.rpc, { walker: { rpc: walkerRpc, ratePerSec: 1_000, burst: 1_000, slice: { fetchBudget: 50 } } });
      await r.want(BA, 1_000n);
      const pass = r.walkPass();
      await inside;
      const ask = r.ledger(BA, 1_000n);
      // the ask reads the mint, stops the slice and waits for the mint's lock
      await new Promise((res) => setTimeout(res, 0));
      release();
      const [p, l] = await Promise.all([pass, ask]);
      expect(p.behind).toEqual([BA]);
      expect(walkerFetches).toBe(1);
      expect(l.since).toBe(1_000n);
      // the ask fetched the other 59, none twice
      expect(chain.count("getTransaction")).toBe(60);
    });

    test("a mint unwanted is walked no more between asks (what was walked is kept); an ask for it keeps it again", async () => {
      const chain = rpcOf({ history: [{ signature: "a", slot: 4_000, tx: plainTx(4_000) }, { signature: "old", slot: 100 }] });
      const r = issuerReader(chain.rpc, { walker: FAST });
      await r.want(BA, 1_000n);
      expect((await r.walkPass()).walked).toEqual([BA]);
      await r.unwant(BA);
      chain.state.at = 6_000;
      const calls = chain.calls.length;
      expect(await r.walkPass()).toMatchObject({ walked: [], behind: [], current: [] });
      expect(chain.calls.length).toBe(calls);
      expect(r.walkerStats()).toMatchObject({ kept: 0 });
      await r.ledger(BA, 1_000n);
      expect(r.walkerStats()).toMatchObject({ kept: 1 });
    });

    test("the walker's loop goes on at once while a slice ends behind, rests while every mint is current, and ends when stopped", async () => {
      let t = 0;
      const chain = rpcOf({ history: [...plain(30, 4_000, 1), { signature: "old", slot: 100 }] });
      const stop = new AbortController();
      const rests: number[] = [];
      const sleepFor = async (ms: number) => {
        t += ms;
        if (ms === 5_000 && rests.push(ms) >= 3) stop.abort();
      };
      const r = issuerReader(chain.rpc, { now: () => t, walker: { slice: { fetchBudget: 10 }, idleMs: 5_000, sleep: sleepFor } });
      await r.want(BA, 1_000n);
      await r.runWalker(stop.signal);
      expect(chain.count("getTransaction")).toBe(30);
      // three slices back to back, then a rest after each pass that walked nothing new; no polling between
      expect(rests).toEqual([5_000, 5_000, 5_000]);
      expect(chain.count("getSlot")).toBe(0);
    });

    test("with tickets waiting on a mint (the relay's hot set), the walker walks it first, and the other mints wait while it ends its slice behind", async () => {
      const chain = rpcOf({ history: [...plain(100, 4_000, 1), { signature: "old", slot: 100 }] });
      // a second mint, answered with BA's account and history
      const TWIN = AAPLX;
      const twin = { ...chain.rpc, call: async (method: string, params: unknown[] = []) => chain.rpc.call(method, params[0] === TWIN ? [BA, ...params.slice(1)] : params) } as unknown as BoundRpc;
      const hot = new Set<string>();
      const r = issuerReader(chain.rpc, { walker: { rpc: twin, ...FAST, slice: { fetchBudget: 30 }, hot: () => hot } });
      await r.want(BA, 1_000n);
      await r.want(TWIN, 1_000n);
      // none hot: a slice of each in turn
      expect(await r.walkPass()).toMatchObject({ behind: [BA, TWIN], deferred: [] });
      // TWIN's tickets wait: it alone is walked while it ends behind, then BA goes on
      hot.add(TWIN);
      expect(await r.walkPass()).toMatchObject({ behind: [TWIN], deferred: [BA] });
      expect(await r.walkPass()).toMatchObject({ behind: [TWIN], deferred: [BA] });
      expect(await r.walkPass()).toMatchObject({ walked: [TWIN], behind: [BA], deferred: [] });
    });
  });

  describe("walks carried on from another node, and the walker giving way to asks (review, 2026-11-30)", () => {
    /** A meter that never waits. */
    const QUICK = { ratePerSec: 1e6, burst: 1e6 } as const;
    /** The 2:1 adjustment of three holders (BA reads 909,175,443 after it), as in the split tests above. */
    const HOLDERS: [string, string, bigint, bigint][] = [
      ["Acct1111111111111111111111111111111111111111", "Own1111111111111111111111111111111111111111", 300_000_000n, 600_000_000n],
      ["Acct2111111111111111111111111111111111111111", "Own2111111111111111111111111111111111111111", 100_000_000n, 200_000_000n],
      ["Acct3111111111111111111111111111111111111111", "Own3111111111111111111111111111111111111111", 54_587_721n, 109_175_442n],
    ];
    const plainRun = (n: number, from: number, step: number, tag: string): Sig[] => Array.from({ length: n }, (_, i) => ({ signature: `${tag}${i}`, slot: from + i * step, tx: plainTx(from + i * step) }));
    /**
     * BA's history on nodes that each answer at their own finalized root, as agave does: a read asked at a minimum
     * context slot above the node's root is refused (-32016), a finalized listing begins at the root, and a transaction
     * above it is not served. `hook` runs before each of a node's calls, with the call's signal.
     */
    function nodes(history: Sig[]) {
      const sorted = [...history].sort((a, b) => b.slot - a.slot);
      const { owner, data } = mintOf(BA);
      const calls: { who: string; method: string; params: unknown[] }[] = [];
      const node = (who: string, root: () => number, hook?: (method: string, signal?: AbortSignal) => Promise<void>): BoundRpc => {
        const call = async (method: string, params: unknown[] = [], co: { signal?: AbortSignal } = {}): Promise<unknown> => {
          calls.push({ who, method, params });
          if (hook) await hook(method, co.signal);
          const r = root();
          const cfg = (params[1] ?? {}) as { minContextSlot?: number; before?: string; limit?: number };
          if (cfg.minContextSlot !== undefined && r < cfg.minContextSlot) throw new Error(`-32016 Minimum context slot has not been reached (${r} < ${cfg.minContextSlot})`);
          switch (method) {
            case "getAccountInfo":
              return { context: { slot: r }, value: { data: [Buffer.from(data).toString("base64"), "base64"], owner } };
            case "getSignaturesForAddress": {
              const list = sorted.filter((h) => h.slot <= r);
              let from = 0;
              if (cfg.before) {
                const i = list.findIndex((h) => h.signature === cfg.before);
                if (i < 0) return [];
                from = i + 1;
              }
              return list.slice(from, from + (cfg.limit ?? 1_000)).map((h) => ({ signature: h.signature, slot: h.slot, err: h.err ?? null }));
            }
            case "getTransaction": {
              const h = sorted.find((x) => x.signature === params[0]);
              return h && h.slot <= r ? (h.tx ?? null) : null;
            }
            default:
              throw new Error(`unexpected ${method}`);
          }
        };
        return { priority: "keeper", call, callWithMeta: async (m: string, p: unknown[] = [], co: { signal?: AbortSignal } = {}) => ({ result: await call(m, p, co), via: who }), has: () => true } as unknown as BoundRpc;
      };
      return { node, calls };
    }
    const ANCHOR = 40_000n;
    const SINCE = ANCHOR - HISTORY_LOOKBACK;
    /** The ticket's reading after the adjustment, from the anchor (this signer logged its multiplier). */
    const reading = { slot: 42_900n, tickWad: ticks(-6_931) };
    const anchors = [{ slot: ANCHOR, tickWad: 0n, multiplier: 1 }];
    /** The issuer's 2:1 adjustment at slot 40,055, between a lagging node's root (40,050) and the walk's (40,060). */
    const history = (o: { above?: boolean } = {}): Sig[] => [
      { signature: "old", slot: 100, tx: plainTx(100) },
      ...plainRun(20, 30_000, 500, "p"),
      { signature: "n1", slot: 40_010, tx: plainTx(40_010) },
      { signature: "n2", slot: 40_020, tx: plainTx(40_020) },
      { signature: "adj", slot: 40_055, tx: adjustTx(40_055, HOLDERS) },
      ...(o.above === false ? [] : [{ signature: "n3", slot: 40_058, tx: plainTx(40_058) }, { signature: "n4", slot: 40_060, tx: plainTx(40_060) }]),
      { signature: "n5", slot: 42_000, tx: plainTx(42_000) },
    ];
    const pageSlots = (calls: { who: string; method: string; params: unknown[] }[], who: string) => calls.filter((x) => x.who === who && x.method === "getSignaturesForAddress").map((x) => (x.params[1] as { minContextSlot: number }).minContextSlot);

    test("an ask that would carry the walker's fresh top on from a node behind it refuses for now (its page asks for the top's slot), and the next ask reads the adjustment in between", async () => {
      const c = nodes(history());
      let askRoot = 40_000;
      let walkerRoot = 40_000;
      let entered!: () => void;
      let release!: () => void;
      const inside = new Promise<void>((res) => (entered = res));
      const held = new Promise<void>((res) => (release = res));
      let gate = false;
      const walker = c.node("walker", () => walkerRoot, async (method) => {
        if (gate && method === "getSignaturesForAddress") {
          gate = false;
          entered();
          await held;
        }
      });
      const r = issuerReader(c.node("ask", () => askRoot), { walker: { rpc: walker, ...QUICK } });
      // an ask at finalized 40,000 walks the mint down to its lookback
      await r.ledger(BA, SINCE, { upTo: ANCHOR });
      await r.want(BA, SINCE);
      // the walker reads the mint at 40,060, makes its top there and asks for its first page; an ask whose node stands at
      // 40,050 comes meanwhile and stops it
      walkerRoot = 40_060;
      askRoot = 40_050;
      gate = true;
      const pass = r.walkPass();
      await inside;
      const early = r.ledger(BA, SINCE, { upTo: 40_040n }).catch((e: unknown) => e);
      await new Promise((res) => setTimeout(res, 0));
      release();
      const [p, e] = await Promise.all([pass, early]);
      expect(p.behind).toEqual([BA]);
      // the top claims nothing below 40,060 yet: carried on only from a node at 40,060 or later, so the ask's node refused
      // the page and the ask refuses for now (before the fix it paged at 40,050 and the top claimed 40,050–40,060 read)
      expect(e).toBeInstanceOf(IssuerNotRead);
      expect(String((e as Error).message)).toContain("-32016");
      expect(pageSlots(c.calls, "ask").at(-1)).toBe(40_060);
      // every node at 43,000: the ticket's reading crosses the adjustment, as one whole walk shows
      askRoot = walkerRoot = 43_000;
      expect(await corporateAction(r, BA, reading, anchors, { signing: true })).toMatchObject({ kind: "split", anchor: ANCHOR });
      expect(c.calls.some((x) => x.method === "getTransaction" && x.params[0] === "adj")).toBe(true);
      const whole = await corporateAction(issuerReader(nodes(history()).node("whole", () => 43_000)), BA, reading, anchors, { signing: true });
      expect(await corporateAction(r, BA, reading, anchors, { signing: true })).toEqual(whole);
    });

    test("the walker alone: a top left by a failed first page is never carried on from a node behind it (the walker reads the mint at what its walk reaches), and the next walk reads the adjustment", async () => {
      const c = nodes(history());
      let t = 0;
      let root = 40_000;
      let failPage = false;
      const one = c.node("one", () => root, async (method) => {
        if (failPage && method === "getSignaturesForAddress") {
          failPage = false;
          throw new Error("getSignaturesForAddress: every upstream failed");
        }
      });
      const r = issuerReader(one, { now: () => t, walker: QUICK });
      await r.ledger(BA, SINCE, { upTo: ANCHOR });
      await r.want(BA, SINCE);
      // a slice reads the mint at 40,060 and makes its top there; its first page does not read
      root = 40_060;
      failPage = true;
      expect((await r.walkPass()).failed).toEqual([BA]);
      // after its rest a node behind (40,050) answers: the walker asks for the mint at 40,060 at least, so the node refuses
      // the read and nothing is carried on (before the fix it read the mint at 40,050 and carried the top on from there)
      t += 60_000;
      root = 40_050;
      expect((await r.walkPass()).failed).toEqual([BA]);
      expect(c.calls.filter((x) => x.method === "getAccountInfo").at(-1)!.params[1]).toMatchObject({ commitment: "finalized", minContextSlot: 40_060 });
      root = 43_000;
      expect(await corporateAction(r, BA, reading, anchors, { signing: true })).toMatchObject({ kind: "split", anchor: ANCHOR });
    });

    test("a fresh top whose walk stopped right after its first signature (below its top, nothing above it listed) is never carried on from a node below that signature; the next ask reads it", async () => {
      // nothing between the adjustment and 40,060: a fresh top at 40,060 first lists the adjustment
      const c = nodes(history({ above: false }));
      let root = 40_000;
      const node = c.node("one", () => root);
      const book = memorySupplyBook();
      await issuerReader(node, { book }).ledger(BA, SINCE, { upTo: ANCHOR });
      // an ask with no fetch left makes its top at 40,060, lists the adjustment (the top moves down to it) and stops there
      root = 40_060;
      await expect(issuerReader(node, { book, walk: { fetchBudget: 0 } }).ledger(BA, SINCE, { upTo: 40_060n })).rejects.toThrow(WalkStopped);
      // the next ask's node stands at 40,050, below the adjustment: it may not carry that top on
      root = 40_050;
      const next = issuerReader(node, { book });
      await expect(next.ledger(BA, SINCE, { upTo: 40_040n })).rejects.toThrow(/-32016/);
      root = 43_000;
      expect(await corporateAction(next, BA, reading, anchors, { signing: true })).toMatchObject({ kind: "split", anchor: ANCHOR });
    });

    test("every page of a walk asks for the stretch's own top when that is above the walk's slot (the mint read by a node behind, the pages by one ahead)", async () => {
      const c = nodes(history());
      // the client's fallbacks may serve the mint's read and the pages from different upstreams
      let mintRoot = 40_000;
      let pageRoot = 40_000;
      let current = 40_000;
      const node = c.node("one", () => current, async (method) => {
        current = method === "getAccountInfo" ? mintRoot : pageRoot;
      });
      const book = memorySupplyBook();
      await issuerReader(node, { book }).ledger(BA, SINCE, { upTo: ANCHOR });
      expect(pageSlots(c.calls, "one")).toEqual([40_000]);
      // a fresh top at 40,060 that no page has walked yet
      mintRoot = pageRoot = 40_060;
      await expect(issuerReader(node, { book, walk: { pages: 0 } }).ledger(BA, SINCE, { upTo: 40_060n })).rejects.toThrow(WalkStopped);
      // the next ask's mint read answers at 40,050: its pages carrying the top on ask for 40,060, the top's own slot
      mintRoot = 40_050;
      pageRoot = 43_000;
      expect((await issuerReader(node, { book }).ledger(BA, SINCE, { upTo: 40_040n })).slot).toBe(40_050n);
      expect(pageSlots(c.calls, "one").slice(1)).toEqual([40_060]);
    });

    test("the meter's wait ends at once when its signal aborts, whatever its sleep does, and the aborted call takes no token", async () => {
      let t = 0;
      let asleep!: () => void;
      const sleeping = new Promise<void>((res) => (asleep = res));
      // a sleep that never ends by itself and does not listen to the signal
      const m = rateMeter({
        ratePerSec: 1,
        burst: 1,
        now: () => t,
        sleep: () => {
          asleep();
          return new Promise<void>(() => {});
        },
      });
      await m.take("a");
      const ctl = new AbortController();
      const waiting = m.take("b", ctl.signal);
      await sleeping;
      ctl.abort(new Error("an ask took the mint"));
      // raced with a second, so a wait that the abort did not end fails here rather than hanging the run
      const outcome = await Promise.race([waiting.then(() => "taken", (e: unknown) => e), new Promise((res) => setTimeout(() => res("still waiting"), 1_000))]);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("an ask took the mint");
      expect(m.counts).toEqual({ a: 1 });
      t += 1_000;
      await m.take("c");
      expect(m.counts).toEqual({ a: 1, c: 1 });
    });

    test("an ask that stops the walker's slice does not wait out the slice's token: the slice's wait for its meter ends with it", async () => {
      const c = nodes([...plainRun(50, 4_000, 3, "s"), { signature: "old", slot: 100, tx: plainTx(100) }]);
      let root = 4_000;
      let t = 0;
      let waiting!: () => void;
      const inWait = new Promise<void>((res) => (waiting = res));
      // one token every 10 s, burst 1; the meter's sleeps never end by themselves
      const r = issuerReader(c.node("one", () => root), {
        now: () => t,
        walker: {
          ratePerSec: 0.1,
          burst: 1,
          sleep: () => {
            waiting();
            return new Promise<void>(() => {});
          },
        },
      });
      await r.ledger(BA, 3_000n);
      await r.want(BA, 3_000n);
      root = 5_000;
      const pass = r.walkPass();
      // the walker took its one token for the mint's read and now waits 10 s for the next, holding the mint's lock
      await inWait;
      const l = await r.ledger(BA, 3_000n);
      expect(l.slot).toBe(5_000n);
      expect((await pass).behind).toEqual([BA]);
    });

    test("an ask stopping the walker's slice aborts the slice's call in flight, so the ask never waits behind it", async () => {
      const c = nodes([...plainRun(20, 4_100, 5, "s"), { signature: "old", slot: 100, tx: plainTx(100) }]);
      let root = 4_000;
      let entered!: () => void;
      const inside = new Promise<void>((res) => (entered = res));
      let aborted = 0;
      // the walker's first fetch never answers by itself: it ends only when its call is aborted
      const walker = c.node("walker", () => root, (method, signal) =>
        method === "getTransaction"
          ? new Promise<void>((_, reject) => {
              entered();
              signal?.addEventListener("abort", () => {
                aborted++;
                reject(signal.reason);
              });
            })
          : Promise.resolve(),
      );
      const r = issuerReader(c.node("ask", () => root), { walker: { rpc: walker, ...QUICK } });
      await r.ledger(BA, 1_000n);
      await r.want(BA, 1_000n);
      root = 5_000;
      const pass = r.walkPass();
      await inside;
      const l = await r.ledger(BA, 1_000n);
      expect([l.slot, aborted]).toEqual([5_000n, 1]);
      expect((await pass).behind).toEqual([BA]);
      // the ask read all 20, the walker none
      expect(c.calls.filter((x) => x.method === "getTransaction" && x.who === "ask")).toHaveLength(20);
    });

    test("an ask that comes while the walker's slice waits for the mint's lock behind another ask stops the slice before it starts", async () => {
      const c = nodes([...plainRun(300, 4_000, 3, "s"), { signature: "old", slot: 100, tx: plainTx(100) }]);
      let root = 4_000;
      const order: string[] = [];
      let gate: Promise<void> | null = null;
      const ask = c.node("ask", () => root, async (method) => {
        if (method !== "getTransaction") return;
        order.push("ask");
        if (gate) await gate;
      });
      const walker = c.node("walker", () => root, async (method) => {
        if (method === "getTransaction") order.push("walker");
      });
      let t = 0;
      const r = issuerReader(ask, { now: () => t, walk: { fetchBudget: 1 }, walker: { rpc: walker, ...QUICK, slice: { fetchBudget: 50 } } });
      // the mint walked at 4,000 (its first fetch, then down to its floor by the walker); nothing above yet
      await r.ledger(BA, 3_000n).catch(() => {});
      await r.want(BA, 3_000n);
      while ((await r.walkPass()).behind.length);
      order.length = 0;
      // a thousand slots on, at the cluster's pace
      root = 5_000;
      t += 1_000 * SLOTS.measuredMs;
      // ask 1 holds the mint's lock (its first fetch is held); the walker's slice queues behind it; then ask 2 comes
      let open!: () => void;
      gate = new Promise<void>((res) => (open = res));
      const ask1 = r.ledger(BA, 3_000n).catch((e: unknown) => e);
      await new Promise((res) => setTimeout(res, 0));
      const pass = r.walkPass();
      await new Promise((res) => setTimeout(res, 0));
      const ask2 = r.ledger(BA, 3_000n).catch((e: unknown) => e);
      await new Promise((res) => setTimeout(res, 0));
      gate = null;
      open();
      const [, p] = await Promise.all([ask1, pass, ask2]);
      // the slice never started: no walker fetch came before ask 2's (before the fix it ran its 50 first)
      expect(p).toMatchObject({ behind: [BA], progressed: false });
      expect(order).toEqual(["ask", "ask"]);
    });

    test("a slice that waited for the mint's lock behind an ask gets its whole time once it holds the lock", async () => {
      const c = nodes([...plainRun(30, 4_001, 1, "s"), { signature: "old", slot: 100, tx: plainTx(100) }]);
      let t = 0;
      let root = 3_000;
      let gate: Promise<void> | null = null;
      let open!: () => void;
      // each of the ask's fetches takes a second of the clock, the walker's none
      const ask = c.node("ask", () => root, async (method) => {
        if (method !== "getTransaction") return;
        t += 1_000;
        if (gate) await gate;
      });
      const walker = c.node("walker", () => root);
      const r = issuerReader(ask, { now: () => t, walk: { fetchBudget: 6 }, walker: { rpc: walker, ...QUICK, slice: { fetchBudget: 50, timeMs: 5_000 } } });
      await r.ledger(BA, 1_000n);
      await r.want(BA, 1_000n);
      root = 5_000;
      // an ask takes the lock and is held at its first fetch; the walker's slice then queues behind it
      gate = new Promise<void>((res) => (open = res));
      const asked = r.ledger(BA, 1_000n).catch((e: unknown) => e);
      await new Promise((res) => setTimeout(res, 0));
      const pass = r.walkPass();
      await new Promise((res) => setTimeout(res, 0));
      gate = null;
      open();
      // the ask's six fetches take 6 s, longer than the slice's 5 s: the slice's time starts when it holds the lock
      expect(await asked).toBeInstanceOf(WalkStopped);
      expect((await pass).walked).toEqual([BA]);
      expect(c.calls.filter((x) => x.method === "getTransaction" && x.who === "walker")).toHaveLength(24);
    });
  });
});
