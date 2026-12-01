// How the CLI reads a ticket's end from its events (lib.ts outcomeOf): a refunded buy returns ETH, a refunded sell its
// shares (never read as wei), whatever the reason, Unmatured included (a due loss-run freeze settles a lost redeem
// that way); a v4 ticket whose own price went unproven also carries its forfeit.
import { describe, expect, test } from "bun:test";
import { marketAbi } from "@sagitta/sdk";
import { encodeAbiParameters, encodeEventTopics, getAddress, type Hex } from "viem";
import { outcomeOf } from "./lib";

const MARKET = getAddress("0xf1c7000000000000000000000000000000001004");
const ME = getAddress("0xa11ce00000000000000000000000000000000001");
const TX = `0x${"cd".repeat(32)}` as Hex;
const E = 10n ** 18n;
const FEE = 160_000_000_000_000n;

const unindexed = (name: string) => (marketAbi.find((x) => x.type === "event" && x.name === name) as { inputs: readonly { indexed?: boolean }[] }).inputs.filter((x) => !x.indexed);
const log = (eventName: "Refunded" | "Forfeited", args: Record<string, unknown>, data: readonly unknown[]) => ({
  address: MARKET,
  topics: encodeEventTopics({ abi: marketAbi, eventName, args } as never) as Hex[],
  data: encodeAbiParameters(unindexed(eventName) as never, data as never),
  transactionHash: TX,
});
const refunded = (id: bigint, amount: bigint, reason: number) => log("Refunded", { id, to: ME }, [amount, reason]);
const forfeited = (id: bigint, eth: bigint, shares: bigint, fee: bigint) => log("Forfeited", { id }, [eth, shares, fee]);

describe("outcomeOf: a refund", () => {
  test("a buy's refund is ETH", () => {
    expect(outcomeOf([refunded(7n, 10n ** 16n, 4)], MARKET, 7n, 0)).toEqual({ status: "refunded", quote: "10000000000000000", reason: "reading lost", fillSig: TX });
  });

  test("a sell's refund is its shares, never wei, for a lost reading and for Unmatured alike", () => {
    expect(outcomeOf([refunded(8n, 2n * E, 4)], MARKET, 8n, 1)).toEqual({ status: "refunded", tokens: 2, reason: "reading lost", fillSig: TX });
    expect(outcomeOf([refunded(8n, 3n * E, 0)], MARKET, 8n, 1)).toEqual({ status: "refunded", tokens: 3, reason: "unmatured", fillSig: TX });
  });

  test("a v4 ticket lost to an unproven price carries its forfeit; with no kind given, shares forfeited mark a sell", () => {
    const sell = outcomeOf([forfeited(9n, 4n * 10n ** 14n + FEE, 4n * 10n ** 16n, FEE), refunded(9n, 196n * 10n ** 16n, 0)], MARKET, 9n);
    expect(sell).toEqual({ status: "refunded", tokens: 1.96, reason: "unmatured", forfeit: { hype: (4n * 10n ** 14n + FEE).toString(), proofFee: FEE.toString(), tokens: 0.04 }, fillSig: TX });
    const buy = outcomeOf([forfeited(10n, 2n * 10n ** 14n + FEE, 0n, FEE), refunded(10n, 98n * 10n ** 14n, 4)], MARKET, 10n, 0);
    expect(buy).toEqual({ status: "refunded", quote: (98n * 10n ** 14n).toString(), reason: "reading lost", forfeit: { hype: (2n * 10n ** 14n + FEE).toString(), proofFee: FEE.toString() }, fillSig: TX });
  });

  test("another ticket's events are not this one's", () => {
    expect(outcomeOf([forfeited(1n, FEE, 0n, FEE), refunded(1n, 1n, 4)], MARKET, 2n, 0)).toBeNull();
  });
});
