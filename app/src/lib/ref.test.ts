// The stored ?ref=: a referrer the payee guard refuses is never stored, and one already stored is skipped and forgotten,
// so a shared link can never block a mint.
import { beforeEach, describe, expect, test } from "bun:test";
import { payeeGuard } from "@sagitta/sdk";
import { getAddress } from "viem";
import { DEPLOYMENT } from "../../e2e/fixture/chain";
import { captureRef, forgetRef, referrerFor, refusedRef, storedRef } from "./ref";

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
const guard = payeeGuard(DEPLOYMENT);
const ME = getAddress("0xa11ce00000000000000000000000000000000001");
const BOB = getAddress("0xb0b0000000000000000000000000000000000002");

describe("the stored referrer", () => {
  beforeEach(() => store.clear());

  test("a wallet from ?ref= is stored and carried, never by the wallet itself", () => {
    captureRef(`?ref=${BOB.toLowerCase()}`, guard);
    expect(storedRef()).toBe(BOB);
    expect(referrerFor(ME, guard)).toBe(BOB);
    expect(referrerFor(BOB, guard)).toBeNull();
  });

  test("the first stored referrer sticks: a later ?ref= does not replace it", () => {
    captureRef(`?ref=${BOB}`, guard);
    captureRef(`?ref=${ME}`, guard);
    expect(storedRef()).toBe(BOB);
    // one the guard refuses gives way to the next good link
    store.set("ref", DEPLOYMENT.core.registry);
    captureRef(`?ref=${ME}`, guard);
    expect(storedRef()).toBe(ME);
  });

  test("a ?ref= naming a core contract, WHYPE or the zero address is never stored", () => {
    for (const bad of [DEPLOYMENT.core.registry, DEPLOYMENT.core.factory, DEPLOYMENT.core.burnVault, DEPLOYMENT.weth, "0x0000000000000000000000000000000000000000"]) {
      captureRef(`?ref=${bad}`, guard);
      expect(storedRef(), bad).toBeNull();
      expect(refusedRef(getAddress(bad), guard), bad).not.toBeNull();
    }
    // a refused link does not displace a good one already stored
    captureRef(`?ref=${BOB}`, guard);
    captureRef(`?ref=${DEPLOYMENT.core.registry}`, guard);
    expect(storedRef()).toBe(BOB);
  });

  test("a refused referrer stored before the guard knew it is skipped and forgotten", () => {
    store.set("ref", DEPLOYMENT.core.registry);
    expect(referrerFor(ME, guard)).toBeNull();
    expect(storedRef()).toBeNull();
  });

  test("forgetRef drops only the referrer it names", () => {
    store.set("ref", BOB);
    forgetRef(ME);
    expect(storedRef()).toBe(BOB);
    forgetRef(BOB.toLowerCase());
    expect(storedRef()).toBeNull();
  });
});
