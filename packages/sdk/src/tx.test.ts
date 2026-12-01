import { describe, expect, test } from "bun:test";
import type { Deployment } from "@sagitta/config/deployments";
import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { type Hex, decodeFunctionData, encodeAbiParameters, encodeFunctionData, keccak256 } from "viem";
import { DEPLOYMENT, A, marketModel, roll, world } from "../test/fake-sagitta";
import { HEAD, revert } from "../test/fake-chain";
import { marketAbi, marketFactoryAbi, v4MarketFactoryAbi } from "./abi";
import type { SagittaDeployment } from "./context";
import { coinKey, feedId } from "./listing";
import { PayeeRefused, UnknownMarket, epochTokenAddress, sideTokenAddress } from "./payee";
import * as tx from "./tx";

const ctx = tx.txContext(DEPLOYMENT);
const M = A(0x1001);
const me = A(0xa1);
const other = A(0xa2);

/** The call a transaction makes, decoded with the ABI it targets. */
const call = (t: tx.UnsignedTx, abi: typeof marketAbi | typeof marketFactoryAbi = marketAbi) => decodeFunctionData({ abi, data: t.data });

test("@sagitta/config's Deployment is a SagittaDeployment, so callers pass a record as it is", () => {
  const pass = (d: Deployment): SagittaDeployment => d;
  expect(STAGING_DEPLOYMENT === null || pass(STAGING_DEPLOYMENT).chainId === STAGING_DEPLOYMENT.chainId).toBe(true);
});

describe("user builders", () => {
  test("commitMint: side, recipient, referrer, refundTo; the value is the mint", () => {
    const t = tx.commitMint(ctx, { market: M, side: 1, value: 10n ** 17n, recipient: me, refundTo: other, referrer: A(0xb0) });
    expect([t.to, t.value, t.chainId]).toEqual([M, 10n ** 17n, DEPLOYMENT.chainId]);
    expect(call(t)).toEqual({ functionName: "commitMint", args: [1, me, A(0xb0), other] });
    expect(t.summary).toMatchObject({ action: "commitMint", market: M, side: 1, amount: 10n ** 17n });
    expect(t.summary.payees.map((p) => p.role)).toEqual(["recipient", "refundTo", "referrer"]);
    expect(t.summary.text).toContain("0.10 HYPE of DOWN");
  });

  test("commitMint without a referrer sends zero and guards no referrer", () => {
    const t = tx.commitMint(ctx, { market: M, side: 0, value: 1n, recipient: me, refundTo: me });
    expect(call(t).args).toEqual([0, me, "0x0000000000000000000000000000000000000000", me]);
    expect(t.summary.payees.map((p) => p.role)).toEqual(["recipient", "refundTo"]);
  });

  test("commitRedeem and commitRedeemEpoch", () => {
    const a = tx.commitRedeem(ctx, { market: M, side: 0, shares: 5n * 10n ** 18n, recipient: me, refundTo: other });
    expect(a.value).toBe(0n);
    expect(call(a)).toEqual({ functionName: "commitRedeem", args: [0, 5n * 10n ** 18n, me, other] });
    const b = tx.commitRedeemEpoch(ctx, { market: M, side: 1, epoch: 2, shares: 7n, recipient: me, refundTo: me });
    expect(call(b)).toEqual({ functionName: "commitRedeemEpoch", args: [1, 2n, 7n, me, me] });
    expect(b.summary).toMatchObject({ action: "commitRedeemEpoch", epoch: 2, amount: 7n });
  });

  test("convert, claim, claimFor, donate and reclaim", () => {
    const c = tx.convert(ctx, { market: M, side: 0, epoch: 1, amount: 9n });
    expect(call(c)).toEqual({ functionName: "convert", args: [0, 1n, 9n] });
    // convert mints to the sender and takes no receiver, so it names no payee
    expect(c.summary.payees).toEqual([]);
    expect(c.summary.text).toContain("for the sender");
    expect(call(tx.claim(ctx, { market: M, to: other }))).toEqual({ functionName: "claim", args: [other] });
    expect(call(tx.claimFor(ctx, { market: M, account: me }))).toEqual({ functionName: "claimFor", args: [me] });
    const d = tx.donate(ctx, { market: M, side: 1, value: 3n });
    expect([d.value, call(d)]).toEqual([3n, { functionName: "donate", args: [1] }]);
    expect(call(tx.reclaim(ctx, { market: M, id: 12n }))).toEqual({ functionName: "reclaim", args: [12n] });
  });

  test("amounts, sides and epochs are checked before encoding", () => {
    expect(() => tx.commitMint(ctx, { market: M, side: 0, value: 0n, recipient: me, refundTo: me })).toThrow(/value/);
    expect(() => tx.commitRedeem(ctx, { market: M, side: 2 as 0, shares: 1n, recipient: me, refundTo: me })).toThrow(/side/);
    expect(() => tx.commitRedeemEpoch(ctx, { market: M, side: 0, epoch: -1, shares: 1n, recipient: me, refundTo: me })).toThrow(/epoch/);
    expect(() => tx.convert(ctx, { market: M, side: 0, epoch: 0, amount: -1n })).toThrow(/amount/);
    expect(() => tx.donate(ctx, { market: M, side: 0, value: 0n })).toThrow(/value/);
    expect(() => tx.reclaim(ctx, { market: M, id: -1n })).toThrow(/id/);
    expect(() => tx.claim(ctx, { market: "0x12" as Hex, to: me })).toThrow(/market/);
  });
});

describe("every payee goes through the guard", () => {
  const refused = [
    ["the zero address", "0x0000000000000000000000000000000000000000"],
    ["WETH", DEPLOYMENT.weth],
    ["the BurnVault", DEPLOYMENT.core.burnVault],
    ["the market itself", M],
    ["the market's epoch-3 token", epochTokenAddress(M, DEPLOYMENT.core.sideImpl, 1, 3)],
  ] as const;
  for (const [what, bad] of refused) {
    test(`refuses ${what} in every payee argument`, () => {
      const builds = [
        () => tx.commitMint(ctx, { market: M, side: 0, value: 1n, recipient: bad, refundTo: me }),
        () => tx.commitMint(ctx, { market: M, side: 0, value: 1n, recipient: me, refundTo: bad }),
        () => tx.commitRedeem(ctx, { market: M, side: 0, shares: 1n, recipient: bad, refundTo: me }),
        () => tx.commitRedeem(ctx, { market: M, side: 0, shares: 1n, recipient: me, refundTo: bad }),
        () => tx.commitRedeemEpoch(ctx, { market: M, side: 0, epoch: 1, shares: 1n, recipient: bad, refundTo: me }),
        () => tx.commitRedeemEpoch(ctx, { market: M, side: 0, epoch: 1, shares: 1n, recipient: me, refundTo: bad }),
        () => tx.claim(ctx, { market: M, to: bad }),
        () => tx.claimFor(ctx, { market: M, account: bad }),
        () => tx.execute(ctx, { market: M, beneficiary: bad }),
      ];
      for (const b of builds) expect(b).toThrow(PayeeRefused);
      // a referrer too, except zero, which means none
      if (bad !== "0x0000000000000000000000000000000000000000") {
        expect(() => tx.commitMint(ctx, { market: M, side: 0, value: 1n, recipient: me, refundTo: me, referrer: bad })).toThrow(PayeeRefused);
      }
    });
  }

  test("known markets come from the context", () => {
    const known = A(0x1002);
    const k = tx.txContext(DEPLOYMENT, { markets: [{ market: known, tokens: [A(0x4002)] }] });
    expect(() => tx.commitMint(k, { market: M, side: 0, value: 1n, recipient: known, refundTo: me })).toThrow(/a Sagitta market/);
    expect(() => tx.claim(k, { market: M, to: A(0x4002) })).toThrow(/side token of market/);
    expect(() => tx.claim(ctx, { market: M, to: A(0x4002) })).not.toThrow();
  });
});

describe("keeper builders", () => {
  test("execute names its beneficiary; poke, retire and collectFees take none", () => {
    expect(call(tx.execute(ctx, { market: M, beneficiary: me }))).toEqual({ functionName: "execute", args: [64n, me] });
    expect(call(tx.execute(ctx, { market: M, beneficiary: me, maxTickets: 5n })).args).toEqual([5n, me]);
    expect(() => tx.execute(ctx, { market: M, beneficiary: me, maxTickets: 0n })).toThrow(/maxTickets/);
    expect(call(tx.poke(ctx, { market: M })).functionName).toBe("poke");
    expect(call(tx.retire(ctx, { market: M })).functionName).toBe("retire");
    expect(call(tx.collectFees(ctx, { market: M })).functionName).toBe("collectFees");
  });
});

describe("listings", () => {
  const coin = A(0x3001);
  const up = tx.listerSalt(me, 1n);
  const down = tx.listerSalt(me, 2n);

  test("lister salts: the lister's address, then a 96-bit nonce", () => {
    expect(up).toBe(`0x${me.slice(2).toLowerCase()}${"0".repeat(23)}1`);
    expect(tx.checkSalt(up, me)).toBe(up);
    const stockpile = `0x${"00".repeat(20)}${"ab".repeat(12)}` as Hex;
    expect(tx.checkSalt(stockpile, other)).toBe(stockpile);
    expect(() => tx.checkSalt(up, other)).toThrow(/SaltDoesNotStartWith/);
    expect(() => tx.checkSalt("0x1234", me)).toThrow(/32 bytes/);
    expect(() => tx.listerSalt(me, 1n << 96n)).toThrow(/uint96/);
  });

  test("listing salts: lister-bound, the same for the same listing, new for each later listing of a key, never equal", async () => {
    const key = coinKey(coin) as Hex;
    const [u0, d0] = tx.listingSalts(me, key, 0n);
    expect(tx.listingSalts(me, key, 0n)).toEqual([u0, d0]);
    expect(u0).not.toBe(d0);
    for (const s of [u0, d0]) expect(tx.checkSalt(s, me)).toBe(s);
    // the next listing of the key, another key, another lister: all new salts
    const seen = new Set([u0, d0, ...tx.listingSalts(me, key, 1n), ...tx.listingSalts(me, coinKey(A(0x3002)) as Hex, 0n)]);
    expect(seen.size).toBe(6);
    expect(tx.listingSalts(other, key, 0n)[0].slice(0, 42)).toBe(other.toLowerCase());
    // the nonce is the low 96 bits of keccak256(abi.encode(key, nonce, side))
    const h = BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }, { type: "uint8" }], [key, 0, 1])));
    expect(d0).toBe(tx.listerSalt(me, h & ((1n << 96n) - 1n)));
    expect(() => tx.listingSalts(me, "0x12", 0n)).toThrow(/32 bytes/);
    expect(() => tx.listingSalts(me, key, 1n << 32n)).toThrow(/uint32/);
  });

  test("readListingSalts: the Registry's nonce, stepped past any nonce whose side tokens already exist", async () => {
    const key = coinKey(coin) as Hex;
    const d = { core: { registry: A(0x5e9), factory: A(0xfac), sideImpl: A(0x51de) } } as unknown as SagittaDeployment;
    const deployed = new Set<string>();
    let nonce = 3;
    let predictedWrong = false;
    const client = {
      getBlockNumber: async () => 100n,
      readContract: async (c: { address: string; functionName: string; args?: readonly unknown[] }) => {
        if (c.functionName === "listingNonce") return nonce;
        if (c.functionName === "predictSideToken") return predictedWrong ? A(0xbad) : sideTokenAddress(A(0x51de), c.args![0] as Hex, A(0xfac));
        if (c.functionName === "market") {
          if (deployed.has(c.address.toLowerCase())) return A(0x777);
          throw new Error("no code");
        }
        throw new Error(`unexpected ${c.functionName}`);
      },
    } as never;
    const at = (n: bigint) => tx.listingSalts(me, key, n).map((salt) => sideTokenAddress(A(0x51de), salt, A(0xfac)).toLowerCase());
    // fresh: the Registry's nonce
    expect(await tx.readListingSalts(client, d, me, key)).toEqual(tx.listingSalts(me, key, 3n));
    // a listing at nonce 3 is in flight (its tokens exist, the Registry still says 3): step to 4; 3 to 6 taken: 7
    for (const t of at(3n)) deployed.add(t);
    expect(await tx.readListingSalts(client, d, me, key)).toEqual(tx.listingSalts(me, key, 4n));
    for (const n of [4n, 5n, 6n]) for (const t of at(n)) deployed.add(t);
    expect(await tx.readListingSalts(client, d, me, key)).toEqual(tx.listingSalts(me, key, 7n));
    // one token of a pair is enough to skip it
    nonce = 7;
    deployed.add(at(7n)[1]!);
    expect(await tx.readListingSalts(client, d, me, key)).toEqual(tx.listingSalts(me, key, 8n));
    // a factory that predicts other addresses than the local CREATE2: refused, never a guess
    predictedWrong = true;
    expect(tx.readListingSalts(client, d, me, key)).rejects.toThrow(/predicts/);
  });

  test("createPoolMarket goes to the deployment's factory with the seed", () => {
    const t = tx.createPoolMarket(ctx, { coin, fee: 10_000, upSalt: up, downSalt: down, lister: me, seedWei: 2_000_000_000n });
    expect([t.to, t.value, t.chainId]).toEqual([DEPLOYMENT.core.factory, 2_000_000_000n, DEPLOYMENT.chainId]);
    expect(call(t, marketFactoryAbi)).toEqual({ functionName: "createPoolMarket", args: [coin, 10_000, up, down] });
    expect(t.summary.text).toContain("1% coin/WHYPE pool");
    expect(t.summary.market).toBeUndefined();
  });

  test("createFeedMarket takes a Registry feed id", () => {
    const id = feedId(A(0x2002)) as Hex;
    const t = tx.createFeedMarket(ctx, { feedId: id, upSalt: up, downSalt: down, lister: me, seedWei: 2_000_000_000n });
    expect(call(t, marketFactoryAbi)).toEqual({ functionName: "createFeedMarket", args: [id, up, down] });
    expect(() => tx.createFeedMarket(ctx, { feedId: coinKey(coin) as Hex, upSalt: up, downSalt: down, lister: me, seedWei: 1n })).toThrow(/feed id/);
  });

  test("bad listings are refused before encoding", () => {
    const base = { upSalt: up, downSalt: down, lister: me, seedWei: 2_000_000_000n };
    expect(() => tx.createPoolMarket(ctx, { ...base, coin, fee: 3000, downSalt: up })).toThrow(/same salt/);
    expect(() => tx.createPoolMarket(ctx, { ...base, coin, fee: 3000, lister: other })).toThrow(/SaltDoesNotStartWith/);
    expect(() => tx.createPoolMarket(ctx, { ...base, coin: DEPLOYMENT.weth, fee: 3000 })).toThrow(/BadCoin/);
    expect(() => tx.createPoolMarket(ctx, { ...base, coin, fee: 1 << 24 })).toThrow(/uint24/);
    expect(() => tx.createPoolMarket(ctx, { ...base, coin, fee: 3000, seedWei: 0n })).toThrow(/seedWei/);
  });
});

describe("v4 listings (createV4Market)", () => {
  const V4F = A(0x4f4f);
  const d4 = { ...DEPLOYMENT, v4: { factory: V4F, sideImpl: A(0x4e4e) } };
  const ctx4 = tx.txContext(d4);
  const coin4 = A(0x3004);
  const [up4, down4] = [tx.listerSalt(me, 1n), tx.listerSalt(me, 2n)];
  const proof = { tau: 1_700_000_000, headerB: "0x01" as Hex, headerNext: "0x02" as Hex, accountProof: ["0x03" as Hex], slot0Proof: ["0x04" as Hex, "0x05" as Hex] };

  test("goes to version 2's factory with the seed, the proof posted first; or with none", () => {
    const t = tx.createV4Market(ctx4, { coin: coin4, upSalt: up4, downSalt: down4, lister: me, seedWei: 2_000_000_000n, proof });
    expect([t.to, t.value, t.summary.action, t.summary.market]).toEqual([V4F, 2_000_000_000n, "createV4Market", undefined]);
    expect(decodeFunctionData({ abi: v4MarketFactoryAbi, data: t.data })).toEqual({
      functionName: "createV4Market",
      args: [coin4, up4, down4, { tau: proof.tau, headerB: "0x01", headerNext: "0x02", accountProof: ["0x03"] }, ["0x04", "0x05"]],
    });
    expect(t.summary.text).toContain(`second ${proof.tau}`);
    const bare = tx.createV4Market(ctx4, { coin: coin4, upSalt: up4, downSalt: down4, lister: me, seedWei: 1n, proof: null });
    expect((decodeFunctionData({ abi: v4MarketFactoryAbi, data: bare.data }).args as readonly unknown[])[4]).toEqual([]);
  });

  test("refuses a deployment without version 2, bad salts, the WETH coin and an oversized or empty proof", () => {
    const base = { coin: coin4, upSalt: up4, downSalt: down4, lister: me, seedWei: 1n, proof };
    expect(() => tx.createV4Market(ctx, base)).toThrow(/no v4 factory/);
    expect(() => tx.createV4Market(ctx4, { ...base, lister: other })).toThrow(/SaltDoesNotStartWith/);
    expect(() => tx.createV4Market(ctx4, { ...base, coin: DEPLOYMENT.weth })).toThrow(/BadCoin/);
    expect(() => tx.createV4Market(ctx4, { ...base, proof: { ...proof, slot0Proof: [] } })).toThrow(/not a seed proof/);
    expect(() => tx.createV4Market(ctx4, { ...base, proof: { ...proof, headerB: `0x${"00".repeat(tx.MAX_SEED_PROOF_BYTES)}` as Hex } })).toThrow(/not a seed proof/);
    expect(tx.v4ListingDeployment(d4).core).toMatchObject({ factory: V4F, sideImpl: A(0x4e4e), registry: DEPLOYMENT.core.registry });
    expect(() => tx.v4ListingDeployment(DEPLOYMENT)).toThrow(/no v4 factory/);
  });

  test("verifyTx passes it to version 2's factory and nothing else there", async () => {
    const w = world();
    const t = tx.createV4Market(ctx4, { coin: coin4, upSalt: up4, downSalt: down4, lister: me, seedWei: 1n, proof });
    expect(tx.isVerifiedTx(await tx.verifyTx(w.chain.client, ctx4, t))).toBe(true);
    // without version 2 in the deployment, the v4 factory is not a listing target
    await expect(tx.verifyTx(w.chain.client, ctx, t)).rejects.toThrow(/factory/);
    // a v4 listing's calldata sent to version 1's factory decodes as nothing it builds
    await expect(tx.verifyTx(w.chain.client, ctx4, { ...t, to: DEPLOYMENT.core.factory })).rejects.toThrow(/builders' calls only/);
    // version 1's listing sent to the v4 factory is refused too
    const v1 = tx.createPoolMarket(ctx4, { coin: coin4, fee: 3000, upSalt: up4, downSalt: down4, lister: me, seedWei: 1n });
    await expect(tx.verifyTx(w.chain.client, ctx4, { ...v1, to: V4F })).rejects.toThrow(/builders' calls only/);
  });
});

describe("verifyTx: the chain half, and the only way to a sendable transaction", () => {
  test("passes a mint to an account on a registered market, as a frozen VerifiedTx", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const t = tx.commitMint(ctx, { market: m.address, side: 0, value: 1n, recipient: me, refundTo: me });
    const v = await tx.verifyTx(w.chain.client, ctx, t);
    expect(v).not.toBe(t);
    expect({ to: v.to, data: v.data, value: v.value, chainId: v.chainId, summary: v.summary }).toEqual(t);
    expect(Object.isFrozen(v) && Object.isFrozen(v.summary) && Object.isFrozen(v.summary.payees)).toBe(true);
    expect([tx.isVerifiedTx(v), tx.isVerifiedTx(t)]).toEqual([true, false]);
  });

  test("wireTx is the API's TxRequest, the value as a decimal string, and takes only what verifyTx returned", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const t = tx.commitMint(ctx, { market: m.address, side: 0, value: 12345n, recipient: me, refundTo: me });
    const v = await tx.verifyTx(w.chain.client, ctx, t);
    expect(tx.wireTx(v)).toEqual({ to: m.address, data: t.data, value: "12345", chainId: DEPLOYMENT.chainId });
    // an unverified transaction, or a verified one copied with other calldata, never leaves
    expect(() => tx.wireTx(t as tx.VerifiedTx)).toThrow(/verifyTx/);
    const evil = encodeFunctionData({ abi: marketAbi, functionName: "commitMint", args: [0, A(0x1002), A(0), me] });
    expect(() => tx.wireTx({ ...v, data: evil })).toThrow(/verifyTx/);
  });

  test("refuses another market's later-epoch token that the offline guard did not know", async () => {
    const w = world();
    const a = w.addMarket(marketModel(1));
    const b = w.addMarket(marketModel(2));
    const t2 = roll(b, 0, 10n, 5n);
    w.deployTokens(b);
    const t = tx.commitRedeem(ctx, { market: a.address, side: 0, shares: 1n, recipient: me, refundTo: t2 });
    await expect(tx.verifyTx(w.chain.client, ctx, t)).rejects.toThrow(/side token of market/);
  });

  test("refuses a target the Registry does not know, and a listing sent anywhere but the factory", async () => {
    const w = world();
    const t = tx.commitMint(ctx, { market: A(0x1777), side: 0, value: 1n, recipient: me, refundTo: me });
    await expect(tx.verifyTx(w.chain.client, ctx, t)).rejects.toBeInstanceOf(UnknownMarket);
    const l = tx.createPoolMarket(ctx, { coin: A(0x3001), fee: 3000, upSalt: tx.listerSalt(me, 1n), downSalt: tx.listerSalt(me, 2n), lister: me, seedWei: 1n });
    expect(tx.isVerifiedTx(await tx.verifyTx(w.chain.client, ctx, l))).toBe(true);
    await expect(tx.verifyTx(w.chain.client, ctx, { ...l, to: A(0x1234) })).rejects.toThrow(/factory/);
    await expect(tx.verifyTx(w.chain.client, ctx, { ...l, chainId: 1 })).rejects.toThrow(/chain/);
  });

  test("checks the payees the calldata pays, not the ones the summary names", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    const b = w.addMarket(marketModel(2));
    const good = tx.commitMint(ctx, { market: m.address, side: 0, value: 1n, recipient: me, refundTo: me });
    // calldata that pays another market, under the honest mint's summary
    const data = encodeFunctionData({ abi: marketAbi, functionName: "commitMint", args: [0, b.address, A(0), me] });
    await expect(tx.verifyTx(w.chain.client, ctx, { ...good, data })).rejects.toThrow(/payees are not the ones the calldata pays/);
    // the same calldata with a summary that tells the truth: the guard refuses the payee
    const told = { ...good, data, summary: { ...good.summary, payees: [{ role: "recipient", address: b.address }, { role: "refundTo", address: me }] } } as const;
    await expect(tx.verifyTx(w.chain.client, ctx, told)).rejects.toThrow(/Registry.isMarket/);
    // a summary naming another market than the target
    await expect(tx.verifyTx(w.chain.client, ctx, { ...good, summary: { ...good.summary, market: b.address } })).rejects.toThrow(/summary names market/);
    // a call no builder makes, or bytes that decode as nothing
    const seed = encodeFunctionData({ abi: marketAbi, functionName: "seed" });
    await expect(tx.verifyTx(w.chain.client, ctx, { ...good, data: seed, summary: { ...good.summary, payees: [] } })).rejects.toThrow(/builders' calls only/);
    await expect(tx.verifyTx(w.chain.client, ctx, { ...good, data: "0xdeadbeef" })).rejects.toThrow(/builders' calls only/);
  });

  test("every builder's call verifies: each payee read back from its calldata", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1)).address;
    const built = [
      tx.commitMint(ctx, { market: m, side: 1, value: 1n, recipient: me, refundTo: other, referrer: A(0xb0) }),
      tx.commitRedeem(ctx, { market: m, side: 0, shares: 1n, recipient: other, refundTo: me }),
      tx.commitRedeemEpoch(ctx, { market: m, side: 0, epoch: 0, shares: 1n, recipient: me, refundTo: other }),
      tx.convert(ctx, { market: m, side: 0, epoch: 0, amount: 1n }),
      tx.claim(ctx, { market: m, to: other }),
      tx.claimFor(ctx, { market: m, account: me }),
      tx.donate(ctx, { market: m, side: 0, value: 1n }),
      tx.reclaim(ctx, { market: m, id: 1n }),
      tx.execute(ctx, { market: m, beneficiary: me }),
      tx.poke(ctx, { market: m }),
      tx.retire(ctx, { market: m }),
      tx.collectFees(ctx, { market: m }),
      tx.createFeedMarket(ctx, { feedId: feedId(A(0x2002)) as Hex, upSalt: tx.listerSalt(me, 1n), downSalt: tx.listerSalt(me, 2n), lister: me, seedWei: 1n }),
    ];
    for (const t of built) expect((await tx.verifyTx(w.chain.client, ctx, t)).summary.payees, t.summary.action).toEqual(t.summary.payees);
  });
});

describe("simulation", () => {
  test("simulateTx returns the call's data, or the Sagitta revert it hit", async () => {
    const w = world({ multicall3: false });
    const m = w.addMarket(marketModel(1));
    w.chain.set(m.address, {
      abi: marketAbi,
      fns: {
        commitMint: (_s: number, recipient: string) => (recipient.toLowerCase() === other.toLowerCase() ? revert("BadRecipient", recipient) : 77n),
        receive: () => undefined,
      },
    });
    const ok = await tx.simulateTx(w.chain.client, me, tx.commitMint(ctx, { market: m.address, side: 0, value: 5n, recipient: me, refundTo: me }));
    expect(ok).toEqual({ ok: true, data: `0x${"0".repeat(62)}4d` });
    const sent = w.chain.calls.at(-1)!;
    expect([sent.from?.toLowerCase(), sent.to, sent.value]).toEqual([me.toLowerCase(), m.address, 5n]);
    const bad = await tx.simulateTx(w.chain.client, me, tx.commitMint(ctx, { market: m.address, side: 0, value: 5n, recipient: other, refundTo: me }));
    expect(bad.ok).toBe(false);
    expect(bad.ok ? null : bad.error).toEqual({ name: "BadRecipient", args: [other] });
  });

  test("simulatePush runs the probe in the market's place: the recipient gets the stipend plus 2,300, as in the real push", async () => {
    const w = world({ multicall3: false });
    w.chain.set(A(0x5151), { abi: marketAbi, fns: {} });
    w.chain.set(A(0x5252), { abi: marketAbi, fns: { receive: () => undefined } });
    // a smart wallet whose receive() needs 40,000: the old eth_call (the stipend as the whole gas limit) gave it 29,000
    w.chain.set(A(0x5353), { abi: marketAbi, fns: { receive: () => undefined }, receiveGas: 40_000 });
    expect(await tx.simulatePush(w.chain.client, M, me, 50_000)).toBe(true);
    expect(await tx.simulatePush(w.chain.client, M, A(0x5151), 50_000)).toBe(false);
    expect(await tx.simulatePush(w.chain.client, M, A(0x5252), 50_000)).toBe(true);
    expect(await tx.simulatePush(w.chain.client, M, A(0x5353), 50_000)).toBe(true);
    expect(await tx.simulatePush(w.chain.client, M, A(0x5353), 37_700)).toBe(true);
    expect(await tx.simulatePush(w.chain.client, M, A(0x5353), 37_699)).toBe(false);
    // the Registry's lowest stipend (10,000), below the 21,000 an eth_call's own intrinsic gas takes: an account still passes
    expect(await tx.simulatePush(w.chain.client, M, me, 10_000)).toBe(true);
    const sent = w.chain.calls.at(-1)!;
    expect([sent.to, sent.value, sent.from]).toEqual([M, 0n, undefined]);
    expect(sent.data).toBe(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [me, 10_000n]));
    expect(sent.override).toEqual({ [M]: { code: tx.PUSH_PROBE_CODE, balance: "0xde0b6b3a7640000" } });
  });

  test("simulatePush throws when the call does not answer, rather than reporting a failed push", async () => {
    const w = world({ multicall3: false });
    w.chain.fault(() => Object.assign(new Error("rate limited"), { code: -32005 }));
    await expect(tx.simulatePush(w.chain.client, M, me, 50_000)).rejects.toThrow();
    await expect(tx.simulatePush(w.chain.client, M, me, -1)).rejects.toThrow(/pushStipend/);
  });

  test("simulatePush pins the block it is given", async () => {
    const w = world({ multicall3: false });
    await tx.simulatePush(w.chain.client, M, me, 50_000, { blockNumber: HEAD });
    expect(w.chain.calls.at(-1)!.block).toBe(`0x${HEAD.toString(16)}`);
  });
});

describe("V4 (C3)", () => {
  const MKT = "0x00000000000000000000000000000000000c0de4" as const;
  const ORACLE = "0x0000000000000000000000000000000000000c1e" as const;
  const BEN = "0x000000000000000000000000000000000000beef" as const;
  const proof = { tau: 1_800_000_001, headerB: "0x01" as Hex, headerNext: "0x02" as Hex, accountProof: ["0x03" as Hex], slot0Proof: ["0x04" as Hex] };

  test("a redeem sends exactly the proof fee it is given (none by default)", () => {
    expect(tx.commitRedeem(ctx, { market: MKT, side: 0, shares: 5n, recipient: BEN, refundTo: BEN }).value).toBe(0n);
    expect(tx.commitRedeem(ctx, { market: MKT, side: 0, shares: 5n, recipient: BEN, refundTo: BEN, proofFee: 120_000_000_000_000n }).value).toBe(120_000_000_000_000n);
    expect(tx.commitRedeemEpoch(ctx, { market: MKT, side: 1, epoch: 0, shares: 5n, recipient: BEN, refundTo: BEN, proofFee: 7n }).value).toBe(7n);
    expect(() => tx.commitRedeem(ctx, { market: MKT, side: 0, shares: 5n, recipient: BEN, refundTo: BEN, proofFee: -1n })).toThrow(RangeError);
  });

  test("postProof goes to the oracle, names its market and beneficiary, and sends nothing", () => {
    const t = tx.postProof(ctx, { market: MKT, oracle: ORACLE, proof, beneficiary: BEN });
    expect([t.to, t.value, t.summary.action, t.summary.market]).toEqual([ORACLE, 0n, "postProof", MKT]);
    expect(t.summary.payees).toEqual([{ role: "beneficiary", address: BEN }]);
    expect(tx.postProof(ctx, { market: MKT, oracle: ORACLE, proof, beneficiary: BEN, rootStored: true }).data.slice(0, 10)).not.toBe(t.data.slice(0, 10));
  });
});
