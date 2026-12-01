// simulatePush's probe (tx.ts PUSH_PROBE_CODE) on a real EVM: a local anvil, started for this file and stopped after.
// Skipped when Foundry's anvil is not on PATH (CI's TypeScript job has none; the fake chain covers the wiring there).
// Nothing is deployed or sent: every check is an eth_call with state overrides.

import { afterAll, describe, expect, test } from "bun:test";
import { type Address, type Hex, createPublicClient, http } from "viem";
import { PUSH_PROBE_CODE, simulatePush } from "./tx";

const ANVIL = Bun.which("anvil");
// CI's local-node job sets ELYSIUM_LOCAL_NODE=1: there a missing anvil fails instead of skipping
if (process.env.ELYSIUM_LOCAL_NODE === "1" && !ANVIL) throw new Error("ELYSIUM_LOCAL_NODE=1, but anvil is not on PATH");

async function startAnvil(): Promise<{ url: string; stop: () => void }> {
  const p = Bun.spawn([ANVIL!, "--port", "0", "--hardfork", "cancun"], { stdout: "pipe", stderr: "pipe" });
  const reader = p.stdout.getReader();
  let text = "";
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
    const m = /Listening on ([\d.]+:\d+)/.exec(text);
    if (m) {
      reader.releaseLock();
      return { url: `http://${m[1]}`, stop: () => p.kill() };
    }
  }
  p.kill();
  throw new Error(`anvil did not start: ${text}`);
}

const node = ANVIL ? await startAnvil() : null;
afterAll(() => node?.stop());

describe.skipIf(!node)("the push probe on anvil", () => {
  const client = createPublicClient({ transport: http(node?.url ?? "http://127.0.0.1:0") });
  const market: Address = "0x0000000000000000000000000000000000001001";

  /** simulatePush with `code` at the recipient (a state override on top of the probe's). */
  const push = (to: Address, stipend: number, code?: Hex) =>
    simulatePush(
      {
        call: (p) => client.call({ ...p, stateOverride: [...(p.stateOverride ?? []), ...(code ? [{ address: to, code }] : [])] }),
      },
      market,
      to,
      stipend,
    );

  test("an account takes the push at every stipend the Registry allows", async () => {
    for (const s of [10_000, 50_000, 200_000]) expect(await push("0x00000000000000000000000000000000000000a1", s), String(s)).toBe(true);
  });

  test("the recipient gets the stipend plus 2,300: two cold SSTOREs (44,212 gas) need a stipend of 41,912", async () => {
    // PUSH1 1 PUSH1 0 SSTORE PUSH1 1 PUSH1 1 SSTORE STOP
    const two = "0x600160005560016001550000" as Hex;
    const to: Address = "0x00000000000000000000000000000000000000b1";
    expect(await push(to, 41_912, two)).toBe(true);
    expect(await push(to, 41_911, two)).toBe(false);
    expect(await push(to, 50_000, two)).toBe(true);
  });

  test("a contract with no way to take ETH, or one that calls back into the market, fails", async () => {
    expect(await push("0x00000000000000000000000000000000000000c1", 200_000, "0x5f5ffd")).toBe(false);
    // CALL(gas, caller, 0, …); revert if it failed: the probe's lock refuses the call back, as the Market's does
    expect(await push("0x00000000000000000000000000000000000000d1", 200_000, "0x5f5f5f5f5f335af115600d57005b5f5ffd")).toBe(false);
  });

  test("the probe's code is what simulatePush overrides the market with", async () => {
    let seen: unknown;
    await simulatePush({ call: (p) => ((seen = p.stateOverride), client.call(p)) }, market, "0x00000000000000000000000000000000000000a1", 50_000);
    expect(seen).toEqual([{ address: market, code: PUSH_PROBE_CODE, balance: 10n ** 18n }]);
  });
});
