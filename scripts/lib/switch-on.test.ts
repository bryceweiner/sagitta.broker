// lib/switch-on.ts writes what lib/batch.ts accepts: the switch-on batch round trip, on fakes; and the switch-on's look
// at the house record (switchOnPrior, moved here from lib/token-launch.ts).
import { describe, expect, test } from "bun:test";
import { decodeFunctionData, getAddress, keccak256, type Hex } from "viem";
import { BURN_VAULT_CALLS, OP_TAGS, opSalt, SCHEDULE_ABI, type OpRef, type OpState } from "../staging/lib/batch";
import { burnStopBatchJson, burnStopPayload, burnStopSalt, maxSpendBatchJson, maxSpendPayload, maxSpendSalt, switchOnBatchJson, switchOnPayloads, switchOnPrior, switchOnSalt } from "./switch-on";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

describe("the switch-on's look at the record", () => {
  const COIN = getAddress("0xd334148690231d33e39245fd7011e5fd38a02ca1");
  const OTHER = A(0xbeef);
  const FULL = { token: COIN, symbol: "SAGITTA", stack: "A", poolId: `0x${"ab".repeat(32)}`, oracle: A(2), burnPrice: A(3), burner: A(4), market: A(5), maxSpend: "6000000000000000" };

  test("accepts no record, no token, and this same token (alone, or from an earlier switch-on, whose market it keeps)", () => {
    expect(switchOnPrior(null, COIN)).toEqual({ note: "no sagitta.json yet" });
    expect(switchOnPrior({ token: null }, COIN).market).toBeUndefined();
    expect(switchOnPrior({ token: COIN }, COIN).note).toMatch(/alone \(the launch-day step\): the switch-on adds its modules/);
    expect(switchOnPrior({ token: COIN.toLowerCase() }, COIN).market).toBeUndefined();
    expect(switchOnPrior(FULL, COIN)).toMatchObject({ market: A(5) });
    const { market: _m, ...unlisted } = FULL;
    expect(switchOnPrior(unlisted, COIN).market).toBeUndefined();
  });

  test("refuses a record that holds another token", () => {
    expect(() => switchOnPrior({ token: OTHER }, COIN)).toThrow(/already holds another token, 0x000000000000000000000000000000000000bEEF/);
    expect(() => switchOnPrior({ ...FULL, token: OTHER }, COIN)).toThrow(/another token/);
  });
});

test("the payloads: setToken only while the vault has none, then the price source, the burner and maxSpend", () => {
  const names = (ps: Hex[]) => ps.map((p) => decodeFunctionData({ abi: BURN_VAULT_CALLS, data: p }).functionName);
  expect(names(switchOnPayloads({ token: A(1), priceSource: A(2), burner: A(3), maxSpend: 5n }))).toEqual(["setToken", "setPriceSource", "setBurner", "setMaxSpend"]);
  expect(names(switchOnPayloads({ priceSource: A(2), burner: A(3), maxSpend: 5n }))).toEqual(["setPriceSource", "setBurner", "setMaxSpend"]);
});

test("the Safe file: one scheduleBatch to the timelock on the BurnVault, under the switch-on salt, dated", () => {
  const s = { token: A(1), priceSource: A(2), burner: A(3), maxSpend: 6_000_000_000_000_000n };
  const doc = JSON.parse(switchOnBatchJson({ chainId: 4663, timelock: A(9), burnVault: A(8), delay: 259_200n, s, symbol: "GHOSTDEX", createdAt: 1_800_000_000_000 }));
  expect(doc).toMatchObject({ chainId: "4663", createdAt: 1_800_000_000_000 });
  expect(doc.meta.name).toContain("GHOSTDEX");
  expect(doc.transactions).toHaveLength(1);
  expect(doc.transactions[0]).toMatchObject({ to: A(9), value: "0" });
  const call = decodeFunctionData({ abi: SCHEDULE_ABI, data: doc.transactions[0].data });
  expect(call.functionName).toBe("scheduleBatch");
  const [targets, values, payloads, predecessor, salt, delay] = call.args as readonly [readonly string[], readonly bigint[], readonly Hex[], Hex, Hex, bigint];
  expect(targets).toEqual([A(8), A(8), A(8), A(8)]);
  expect(values).toEqual([0n, 0n, 0n, 0n]);
  expect(payloads).toEqual(switchOnPayloads(s));
  expect(predecessor).toBe(`0x${"0".repeat(64)}`);
  expect(salt).toBe(opSalt(OP_TAGS.switchOn, payloads));
  expect(delay).toBe(259_200n);
});

test("the salt's bump: 0 while nothing is done, else the first bump the timelock has not done", async () => {
  const s = { priceSource: A(2), burner: A(3), maxSpend: 4_800_000_000_000_000n };
  const payloads = switchOnPayloads(s);
  const timelock = (done: number[]) => async (op: OpRef) => ({
    id: keccak256(op.salt),
    state: (done.some((b) => op.salt === opSalt(OP_TAGS.switchOn, op.payloads, b)) ? "done" : "unset") as OpState,
  });
  expect(await switchOnSalt(A(8), payloads, timelock([]))).toMatchObject({ bump: 0, salt: opSalt(OP_TAGS.switchOn, payloads) });
  expect(await switchOnSalt(A(8), payloads, timelock([0]))).toMatchObject({ bump: 1, salt: opSalt(OP_TAGS.switchOn, payloads, 1) });
  expect(await switchOnSalt(A(8), payloads, timelock([0, 1, 2]))).toMatchObject({ bump: 3 });
  // the file carries the bump it is given (bump 0 when none)
  const saltOf = (bump?: number) => {
    const doc = JSON.parse(switchOnBatchJson({ chainId: 4663, timelock: A(9), burnVault: A(8), delay: 259_200n, s, symbol: "GHOSTDEX", createdAt: 1_800_000_000_000, ...(bump === undefined ? {} : { bump }) }));
    return (decodeFunctionData({ abi: SCHEDULE_ABI, data: doc.transactions[0].data }).args as readonly unknown[])[4];
  };
  expect(saltOf()).toBe(opSalt(OP_TAGS.switchOn, payloads));
  expect(saltOf(1)).toBe(opSalt(OP_TAGS.switchOn, payloads, 1));
});

test("VF2-3, a later maxSpend: one schedule to the timelock on the BurnVault, under the setMaxSpend salt at its bump", async () => {
  const m = 3_000_000_000_000_000n;
  const payload = maxSpendPayload(m);
  expect(decodeFunctionData({ abi: BURN_VAULT_CALLS, data: payload })).toMatchObject({ functionName: "setMaxSpend", args: [m] });
  const timelock = (done: number[]) => async (op: OpRef) => ({
    id: keccak256(op.salt),
    state: (done.some((b) => op.salt === opSalt(OP_TAGS.setMaxSpend, op.payloads, b)) ? "done" : "unset") as OpState,
  });
  expect(await maxSpendSalt(A(8), m, timelock([]))).toMatchObject({ bump: 0, salt: opSalt(OP_TAGS.setMaxSpend, [payload]) });
  expect(await maxSpendSalt(A(8), m, timelock([0]))).toMatchObject({ bump: 1, salt: opSalt(OP_TAGS.setMaxSpend, [payload], 1) });
  const doc = JSON.parse(maxSpendBatchJson({ chainId: 4663, timelock: A(9), burnVault: A(8), delay: 259_200n, maxSpend: m, symbol: "GHOSTDEX", createdAt: 1_800_000_000_000, bump: 1 }));
  expect(doc).toMatchObject({ chainId: "4663", createdAt: 1_800_000_000_000 });
  expect(doc.transactions).toHaveLength(1);
  expect(doc.transactions[0]).toMatchObject({ to: A(9), value: "0" });
  const call = decodeFunctionData({ abi: SCHEDULE_ABI, data: doc.transactions[0].data });
  expect(call.functionName).toBe("schedule");
  expect(call.args).toEqual([A(8), 0n, payload, `0x${"0".repeat(64)}`, opSalt(OP_TAGS.setMaxSpend, [payload], 1), 259_200n]);
});

test("VF3-2, the emergency stop: one schedule of setBurner(0) to the timelock on the BurnVault, under the stop's salt at its bump", async () => {
  const payload = burnStopPayload();
  expect(decodeFunctionData({ abi: BURN_VAULT_CALLS, data: payload })).toMatchObject({ functionName: "setBurner", args: [A(0)] });
  const timelock = (done: number[]) => async (op: OpRef) => ({
    id: keccak256(op.salt),
    state: (done.some((b) => op.salt === opSalt(OP_TAGS.burnStop, op.payloads, b)) ? "done" : "unset") as OpState,
  });
  expect(await burnStopSalt(A(8), timelock([]))).toMatchObject({ bump: 0, salt: opSalt(OP_TAGS.burnStop, [payload]) });
  expect(await burnStopSalt(A(8), timelock([0]))).toMatchObject({ bump: 1, salt: opSalt(OP_TAGS.burnStop, [payload], 1) });
  const doc = JSON.parse(burnStopBatchJson({ chainId: 4663, timelock: A(9), burnVault: A(8), delay: 259_200n, symbol: "GHOSTDEX", createdAt: 1_800_000_000_000, bump: 1 }));
  expect(doc).toMatchObject({ chainId: "4663", createdAt: 1_800_000_000_000 });
  expect(doc.meta.name).toContain("GHOSTDEX");
  expect(doc.transactions).toHaveLength(1);
  expect(doc.transactions[0]).toMatchObject({ to: A(9), value: "0" });
  const call = decodeFunctionData({ abi: SCHEDULE_ABI, data: doc.transactions[0].data });
  expect(call.functionName).toBe("schedule");
  expect(call.args).toEqual([A(8), 0n, payload, `0x${"0".repeat(64)}`, opSalt(OP_TAGS.burnStop, [payload], 1), 259_200n]);
});
