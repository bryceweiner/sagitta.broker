// safe.ts op --to signerSet (Elysium): the SignerSet's five timelock calls, each checked against the set as it stands
// before the Ledger signs (lib/batch.ts signerSetProblem), and safe.ts batch pointing a SignerSet call at op.

import { describe, expect, test } from "bun:test";
import { encodeFunctionData, getAddress, zeroAddress, type Address, type Hex } from "viem";
import { checkBatch, MAX_SIGNERS, SCHEDULE_ABI, SIGNER_SET_CALLS, signerSetProblem, type BatchReads, type SignerSetState } from "./lib/batch";

const a = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const PRIMARY = a(0x51);
const STANDBY = a(0x52);
const GUARDIAN = a(0x6a);
const SENTINEL = a(0x5e);
const SAFE = a(0x5afe);
const TIMELOCK = a(0x71);
const NEW = a(0x99);
const ROLE_HOLDER = a(0x77);

/** The launch set: the two boxes' signers, threshold 1, the Ledger as guardian and the keeper box's sentinel. */
function state(o: Partial<SignerSetState> & { active?: readonly Address[] } = {}): SignerSetState {
  const active = o.active ?? [PRIMARY, STANDBY];
  return {
    activeCount: BigInt(active.length),
    threshold: 1n,
    guardian: GUARDIAN,
    sentinel: SENTINEL,
    safe: SAFE,
    timelock: TIMELOCK,
    isSigner: (x) => active.some((y) => y.toLowerCase() === x.toLowerCase()),
    timelockRole: (x) => [SAFE, ROLE_HOLDER].some((y) => y.toLowerCase() === x.toLowerCase()),
    ...o,
  };
}
const call = (functionName: (typeof SIGNER_SET_CALLS)[number]["name"], arg: Address | bigint) => encodeFunctionData({ abi: SIGNER_SET_CALLS, functionName, args: [arg] } as never) as Hex;

describe("safe.ts op --to signerSet: what it schedules (signerSetProblem)", () => {
  test("a signer the sentinel removed goes back; a rotated key is added; the set's limit and the other keys hold", () => {
    // the sentinel removed the primary: it goes back through the timelock
    expect(signerSetProblem(call("addSigner", PRIMARY), state({ active: [STANDBY] }))).toBeNull();
    expect(signerSetProblem(call("addSigner", NEW), state())).toBeNull();
    expect(signerSetProblem(call("addSigner", PRIMARY), state())).toMatch(/already an active signer: addSigner would change nothing/);
    expect(signerSetProblem(call("addSigner", zeroAddress), state())).toMatch(/no key/);
    const full = Array.from({ length: Number(MAX_SIGNERS) }, (_, i) => a(0x1000 + i));
    expect(signerSetProblem(call("addSigner", NEW), state({ active: full }))).toMatch(/already has 16 active signers/);
    for (const [k, who] of [
      [GUARDIAN, "the guardian"],
      [SENTINEL, "the sentinel"],
      [SAFE, "the Safe"],
      [TIMELOCK, "the timelock"],
    ] as const) {
      expect(signerSetProblem(call("addSigner", k), state())).toContain(`is ${who}: a price signer is a key of its own`);
    }
  });

  test("removeSigner of an active key; setThreshold back to 1 within the active signers, never above 1 or the same one", () => {
    expect(signerSetProblem(call("removeSigner", STANDBY), state())).toBeNull();
    expect(signerSetProblem(call("removeSigner", NEW), state())).toMatch(/not an active signer: removeSigner would change nothing/);
    // a round carries one signature: a threshold above 1 would stop every round
    expect(signerSetProblem(call("setThreshold", 2n), state())).toMatch(/carries one signature, so a threshold above 1 would stop every round/);
    expect(signerSetProblem(call("setThreshold", 1n), state({ threshold: 2n }))).toBeNull();
    expect(signerSetProblem(call("setThreshold", 1n), state())).toMatch(/already 1/);
    expect(signerSetProblem(call("setThreshold", 0n), state())).toMatch(/runs from 1 to the active signers, 2 now/);
    expect(signerSetProblem(call("setThreshold", 3n), state())).toMatch(/runs from 1 to the active signers, 2 now/);
  });

  test("a leaked sentinel key is replaced; the guardian and the sentinel stay two keys of their own, never zero", () => {
    expect(signerSetProblem(call("setSentinel", NEW), state())).toBeNull();
    expect(signerSetProblem(call("setGuardian", NEW), state())).toBeNull();
    expect(signerSetProblem(call("setSentinel", zeroAddress), state())).toMatch(/no sentinel to remove a signer and pause mints at once/);
    expect(signerSetProblem(call("setGuardian", zeroAddress), state())).toMatch(/no guardian/);
    expect(signerSetProblem(call("setSentinel", SENTINEL), state())).toMatch(/already the sentinel/);
    expect(signerSetProblem(call("setSentinel", GUARDIAN), state())).toMatch(/is the guardian: the guardian \(the Ledger\) and the sentinel/);
    expect(signerSetProblem(call("setGuardian", SENTINEL), state())).toMatch(/is the sentinel/);
    expect(signerSetProblem(call("setSentinel", PRIMARY), state())).toMatch(/an active price signer/);
    expect(signerSetProblem(call("setGuardian", SAFE), state())).toMatch(/never the Safe or the timelock/);
    expect(signerSetProblem(call("setSentinel", TIMELOCK), state())).toMatch(/never the Safe or the timelock/);
    expect(signerSetProblem(call("setSentinel", ROLE_HOLDER), state())).toMatch(/holds a role on the timelock/);
  });

  test("nothing but the five timelock calls: pause, bindRegistry and deployFeed are refused", () => {
    const other = encodeFunctionData({ abi: [{ type: "function", name: "pause", inputs: [{ type: "uint8" }, { type: "bytes32" }], outputs: [], stateMutability: "nonpayable" }], functionName: "pause", args: [0, `0x${"00".repeat(32)}`] });
    expect(signerSetProblem(other, state())).toMatch(/^the SignerSet's timelock calls are addSigner, removeSigner, setThreshold, setGuardian and setSentinel/);
    expect(signerSetProblem("0x12345678", state())).toMatch(/timelock calls are/);
  });
});

test("safe.ts batch refuses a SignerSet call and points at op --to signerSet", async () => {
  const REGISTRY = a(0xe91);
  const SET = a(0x5e75);
  const payload = call("addSigner", NEW);
  const txs = [{ to: TIMELOCK, value: "0", data: encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "schedule", args: [SET, 0n, payload, `0x${"00".repeat(32)}`, `0x${"01".padStart(64, "0")}`, 259_200n] }) }];
  const now = Date.now();
  const file = { version: "1.0", chainId: "99901", createdAt: now, meta: { name: "a SignerSet call" }, transactions: txs };
  const reads = { minDelay: async () => 259_200n, feedOwner: async () => SET } as unknown as BatchReads;
  await expect(checkBatch(file, { chainId: 99_901, timelock: TIMELOCK, registry: REGISTRY, mode: "schedule", directory: null, nowMs: now, relayed: { signerSet: SET } }, reads)).rejects.toThrow(
    /another contract than the Registry .* \(a SignerSet call goes through `safe.ts op schedule --to signerSet`/,
  );
});
