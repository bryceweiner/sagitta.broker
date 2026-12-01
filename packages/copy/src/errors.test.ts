import { describe, expect, test } from "bun:test";
import { CORE_ERRORS, ERRORS, V4_ERRORS, WALLET_COPY, humanError } from "./errors";

/** The shape viem throws for a reverted write: an execution error wrapping the decoded revert. */
const viemRevert = (errorName: string, fn = "commitMint") => ({
  name: "ContractFunctionExecutionError",
  shortMessage: `The contract function "${fn}" reverted.`,
  message: `The contract function "${fn}" reverted.\n\nError: ${errorName}()\n\nContract Call:\n  function: ${fn}()`,
  cause: { name: "ContractFunctionRevertedError", shortMessage: `The contract function "${fn}" reverted.`, data: { errorName, args: [] } },
});

describe("wallet and RPC failures", () => {
  test("the user said no", () => {
    expect(humanError({ code: 4001, message: "User rejected the request." })).toBe(WALLET_COPY.rejected);
    expect(humanError({ message: "Request failed", cause: { code: 4001, message: "nope" } })).toBe(WALLET_COPY.rejected);
    expect(humanError({ code: "ACTION_REJECTED", message: "user rejected action" })).toBe(WALLET_COPY.rejected);
    expect(humanError(new Error("Transaction was cancelled"))).toBe("Declined in the wallet. Nothing sent, nothing spent.");
  });
  test("not enough HYPE", () => {
    expect(humanError(new Error("insufficient funds for gas * price + value: have 1 want 2"))).toBe("The wallet is short on HYPE for this, gas included.");
  });
  test("a stale or beaten transaction", () => {
    expect(humanError(new Error("nonce too low: next nonce 7, tx nonce 6"))).toBe(WALLET_COPY.nonce);
    expect(humanError(new Error("replacement transaction underpriced"))).toBe(WALLET_COPY.nonce);
    expect(humanError(new Error("max fee per gas less than block base fee: address 0x…, maxFeePerGas: 1"))).toBe(WALLET_COPY.stale);
  });
  test("the wrong network", () => {
    const e = new Error("The current chain of the wallet (id: 1) does not match the target chain for the transaction (id: 99901 – Elysium).");
    expect(humanError(e)).toBe("Wrong network. Switch the wallet to Elysium.");
  });
  test("a rate-limited RPC endpoint", () => {
    expect(humanError(new Error("HTTP request failed. Status: 429"))).toBe(WALLET_COPY.busy);
  });
  test("a node's or an endpoint's own refusal is not the user's", () => {
    expect(humanError(new Error("Status: 429. Request rejected"))).toBe(WALLET_COPY.busy);
    expect(humanError(new Error("transaction rejected: nonce too low"))).toBe(WALLET_COPY.nonce);
    expect(humanError(new Error("403 Access denied"))).toBe(WALLET_COPY.refused);
    expect(humanError({ message: "HTTP request failed.", details: "Status: 403", cause: { message: "Forbidden" } })).toBe(WALLET_COPY.refused);
    // a nested cause's words, and a revert's reason string, never read as a wallet refusal
    expect(humanError({ message: "RPC Request failed.", cause: { message: "request denied by upstream" } })).not.toBe(WALLET_COPY.rejected);
    expect(humanError(new Error("execution reverted: transfer rejected"))).toBe("execution reverted: transfer rejected");
  });
  test("anything else comes through, trimmed to 160 characters", () => {
    expect(humanError("plain words")).toBe("plain words");
    const long = humanError(new Error("x".repeat(400)));
    expect(long.length).toBe(161);
    expect(long.endsWith("…")).toBe(true);
    expect(humanError(undefined)).toBe("Something went wrong.");
  });
});

describe("contract errors", () => {
  test("viem's decoded revert", () => {
    expect(humanError(viemRevert("MintClosed"))).toBe(CORE_ERRORS.MintClosed!);
    expect(humanError(viemRevert("Locked", "createPoolMarket"))).toBe("There's a board for this coin already. Trade it there.");
  });
  test("a message that only names the error", () => {
    expect(humanError(new Error("execution reverted: custom error 'BelowMinimum(uint256,uint256)'"))).toBe(CORE_ERRORS.BelowMinimum!);
    expect(humanError(new Error("reverted.\n\nError: NothingOwed(address account)"))).toBe("Nothing to collect. Yet.");
  });
  test("bare revert data through the ABI's selectors", () => {
    const selectors = { "0x1F2A2005": "ZeroAmount" };
    expect(humanError({ message: "execution reverted", data: "0x1f2a2005" }, { selectors })).toBe(CORE_ERRORS.ZeroAmount!);
    expect(humanError(new Error("execution reverted with data 0x1f2a2005"), { selectors })).toBe(CORE_ERRORS.ZeroAmount!);
  });
  test("an error the map doesn't know is still named", () => {
    expect(humanError(viemRevert("Frobnicated"))).toBe("Contract said no: Frobnicated");
    expect(humanError(new Error("reverted with custom error 'Frobnicated()'"))).toBe("Contract said no: Frobnicated");
  });
  test("a require() string reads as itself; a panic as a panic", () => {
    const e = { message: "execution reverted: ds-math-sub-underflow", cause: { data: { errorName: "Error", args: ["ds-math-sub-underflow"] } } };
    expect(humanError(e)).toContain("ds-math-sub-underflow");
    expect(humanError({ message: "reverted", cause: { data: { errorName: "Panic", args: [17] } } })).toBe(WALLET_COPY.panic);
  });
  test("callers can add or override words", () => {
    expect(humanError(viemRevert("FeedStale"), { errors: { FeedStale: "The feed is late." } })).toBe("The feed is late.");
    expect(humanError(viemRevert("MintClosed"), { errors: { MintClosed: "Closed." } })).toBe("Closed.");
  });
});

describe("the map", () => {
  test("no name means two things", () => {
    const names = [...Object.keys(CORE_ERRORS), ...Object.keys(V4_ERRORS)];
    expect(new Set(names).size).toBe(names.length);
    expect(Object.keys(ERRORS).length).toBe(names.length);
  });
  test("every entry says something, in HYPE", () => {
    for (const [name, words] of Object.entries(ERRORS)) {
      expect(/^[A-Z][A-Za-z0-9]+$/.test(name), name).toBe(true);
      expect(words.length, name).toBeGreaterThan(8);
      expect(words, name).not.toMatch(/\bSOL\b|lamport|r-fstacc|curve|\bW?ETH\b|\bPons\b|Robinhood/);
    }
  });
  test("the depth tiers and caps are gone with the 2026-11-04 market model, and the warm-up, fallback and toucher with v2", () => {
    for (const gone of ["CapFull", "NoFreshDepth", "BadFee", "NoDepth", "NotEligibleTier"]) expect(ERRORS[gone], gone).toBeUndefined();
    for (const gone of ["WarmingUp", "NotEligible", "NoAnchor", "FallbackActive", "PoolBusy", "OutOfRange", "NotSeeded", "PoolLocked", "UnsupportedVenue"]) {
      expect(ERRORS[gone], gone).toBeUndefined();
    }
  });
  test("every error a trader or lister can hit in core.md v2 §8.3 has words", () => {
    const v2 = [
      "WrongStatus", "MintClosed", "BelowMinimum", "BadRecipient", "ZeroAmount", "DeadSide", "InsufficientGas", "NothingOwed", "NothingStuck", "NotRetired", "NoReading",
      "VersionNotLive", "BadSeed", "BadCoin", "CoinBlocked", "StockToken", "NoPool", "NotCanonical", "FeedNotListable", "SaltTaken", "SaltDoesNotStartWith",
      "Locked", "UnknownMarket", "Cooldown", "BurnShort", "NothingToSpend", "NoBurner", "NoToken", "NoPrice",
    ];
    for (const name of v2) expect(CORE_ERRORS[name], name).toBeDefined();
    expect(Object.keys(CORE_ERRORS).sort()).toEqual([...v2].sort());
  });
});

describe("the SDK's payee guard", () => {
  test("a refused payee or an unknown market reads in words, before any contract error", async () => {
    const { GUARD_ERRORS } = await import("./errors");
    const refused = Object.assign(new Error("refused recipient 0xabc: it is a Sagitta market, so it could never claim what it is paid"), { name: "PayeeRefused" });
    expect(humanError(refused)).toBe(GUARD_ERRORS.PayeeRefused!);
    expect(humanError({ message: "build failed", cause: refused })).toBe(GUARD_ERRORS.PayeeRefused!);
    expect(humanError(Object.assign(new Error("0xabc is not a market the Registry knows"), { name: "UnknownMarket" }))).toBe(GUARD_ERRORS.UnknownMarket!);
    // a plain Error named like nothing in the map is left alone
    expect(humanError(Object.assign(new Error("odd"), { name: "TypeError" }))).toBe("odd");
    for (const line of Object.values(GUARD_ERRORS)) expect(line).not.toMatch(/\bSOL\b|lamport|\bETH\b/i);
  });
});
