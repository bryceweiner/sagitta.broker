import { describe, expect, test } from "bun:test";
import { marketAbi } from "@sagitta/sdk";
import { encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex } from "viem";
import { checkRefunds, type MakeWholeReads } from "./makewhole";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`) as Address;
const MARKET = A(0x1111);
const SAFE = A(0x5afe);
const REFUND = A(0x3333);
const TX = `0x${"ab".repeat(32)}` as Hex;

function logs(o: { id?: bigint; eth?: bigint; to?: Address; from?: Address } = {}) {
  const id = o.id ?? 7n;
  return [
    { address: o.from ?? MARKET, topics: encodeEventTopics({ abi: marketAbi, eventName: "Forfeited", args: { id } }) as Hex[], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [o.eth ?? 2_000n, 0n, 100n]) },
    { address: o.from ?? MARKET, topics: encodeEventTopics({ abi: marketAbi, eventName: "Refunded", args: { id, to: o.to ?? REFUND } }) as Hex[], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }], [98_000n, 0]) },
  ];
}

function reads(o: { logs?: ReturnType<typeof logs>; market?: boolean; kind?: number; status?: "success" | "reverted" } = {}): MakeWholeReads {
  return {
    receipt: async () => ({ status: o.status ?? "success", logs: o.logs ?? logs() }),
    isMarket: async () => o.market ?? true,
    kind: async () => o.kind ?? 2,
  };
}

const file = (f: Partial<{ market: Address; ticket: number; tx: Hex; refundTo: Address; ethToBurn: string }>[] = [{}], treasury = SAFE, chainId = 4663) => ({
  kind: "sagitta-make-whole",
  version: 1,
  chainId,
  treasury,
  forfeits: f.map((x) => ({ market: MARKET, ticket: 7, tx: TX, refundTo: REFUND, ethToBurn: "2000", reason: "the house missed it", ...x })),
});
const base = { chainId: 4663, treasury: SAFE, paid: new Set<string>() };

describe("the make-whole refunds, read again from the chain", () => {
  test("a forfeit the chain confirms becomes one ETH transfer of its whole forfeit to the address it was refunded to", async () => {
    const r = await checkRefunds(file(), { ...base, reads: reads() });
    expect(r.transfers).toEqual([{ to: REFUND, value: 2_000n }]);
    expect(r.total).toBe(2_000n);
    expect(r.keys).toEqual([`${MARKET.toLowerCase()}:7`]);
    expect(r.lines[0]).toContain("the house missed it");
  });

  test("refused: an amount or an address the chain does not show, a forfeit of another ticket or market, a reverted or missing transaction", async () => {
    await expect(checkRefunds(file([{ ethToBurn: "3000" }]), { ...base, reads: reads() })).rejects.toThrow(/the chain's Forfeited says 2000/);
    await expect(checkRefunds(file([{ refundTo: A(0x4444) }]), { ...base, reads: reads() })).rejects.toThrow(/was refunded to/);
    await expect(checkRefunds(file(), { ...base, reads: reads({ logs: logs({ id: 8n }) }) })).rejects.toThrow(/no Forfeited for it/);
    await expect(checkRefunds(file(), { ...base, reads: reads({ logs: logs({ from: A(0x9999) }) }) })).rejects.toThrow(/no Forfeited for it/);
    await expect(checkRefunds(file(), { ...base, reads: reads({ status: "reverted" }) })).rejects.toThrow(/reverted/);
  });

  test("refused: a market the Registry does not know or not a v4 market, another treasury or chain, a forfeit twice or already paid", async () => {
    await expect(checkRefunds(file(), { ...base, reads: reads({ market: false }) })).rejects.toThrow(/not a market the Registry knows/);
    await expect(checkRefunds(file(), { ...base, reads: reads({ kind: 0 }) })).rejects.toThrow(/not a v4 market/);
    await expect(checkRefunds(file([{}], A(0xbad)), { ...base, reads: reads() })).rejects.toThrow(/signs only from the Safe/);
    await expect(checkRefunds(file([{}], SAFE, 46630), { ...base, reads: reads() })).rejects.toThrow(/chain 46630/);
    await expect(checkRefunds(file([{}, {}]), { ...base, reads: reads() })).rejects.toThrow(/listed twice/);
    await expect(checkRefunds(file(), { ...base, paid: new Set([`${MARKET.toLowerCase()}:7`]), reads: reads() })).rejects.toThrow(/already made whole/);
    await expect(checkRefunds({ transactions: [] }, { ...base, reads: reads() })).rejects.toThrow(/not a make-whole forfeits file/);
  });
});
