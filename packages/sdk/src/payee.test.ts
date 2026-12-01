import { describe, expect, test } from "bun:test";
import { getAddress, toFunctionSelector } from "viem";
import { DEPLOYMENT, A, marketModel, roll, world } from "../test/fake-sagitta";
import { MULTICALL3 } from "../test/fake-chain";
import { marketAbi, marketFactoryAbi, relayedFeedAbi } from "./abi";
import { elysiumSagittaDeployment } from "./context";
import { epochSalt } from "./listing";
import {
  EPOCH_LOOKAHEAD,
  PayeeRefused,
  UnknownMarket,
  epochTokenAddress,
  isCallAnswer,
  knownMarketOf,
  payeeGuard,
  payeeGuard as makeGuard,
  sideTokenAddress,
  sideTokenInitCode,
  sideTokenInitCodeHash,
  verifyPayees,
} from "./payee";
import { readMarket } from "./views";

const create2 = (await Bun.file(`${import.meta.dir}/../test/side-token-create2.json`).json()) as {
  vectors: { deployer: string; implementation: string; salt: string; init_code_hash: string; address: string }[];
};

describe("side-token addresses", () => {
  test("the clone init code is SideTokenClones.initCode: Solady's prefix, then the EIP-1167 runtime (55 bytes)", () => {
    const code = sideTokenInitCode(A(0x51de));
    expect((code.length - 2) / 2).toBe(55);
    expect(code.startsWith("0x61002d3d81600a3d39f3363d3d373d3d3d363d73")).toBe(true);
    expect(code.endsWith("5af43d82803e903d91602b57fd5bf3")).toBe(true);
  });

  test("CREATE2 predictions match real SideTokenClones deploys, cross-checked with viem", () => {
    const rows = create2.vectors;
    expect(rows.length).toBeGreaterThan(0);
    for (const v of rows) {
      expect(sideTokenInitCodeHash(v.implementation as `0x${string}`)).toBe(v.init_code_hash as `0x${string}`);
      expect(sideTokenAddress(v.implementation as `0x${string}`, v.salt as `0x${string}`, v.deployer as `0x${string}`)).toBe(getAddress(v.address));
    }
  });

  test("a market's epoch tokens sit at epochSalt(side, n) from the market", () => {
    const m = A(0x1001);
    expect(epochTokenAddress(m, DEPLOYMENT.core.sideImpl, 1, 3)).toBe(sideTokenAddress(DEPLOYMENT.core.sideImpl, epochSalt(1, 3n) as `0x${string}`, m));
    expect(epochTokenAddress(m, DEPLOYMENT.core.sideImpl, 0, 1)).not.toBe(epochTokenAddress(m, DEPLOYMENT.core.sideImpl, 1, 1));
    expect(() => epochTokenAddress(m, DEPLOYMENT.core.sideImpl, 0, 0)).toThrow(RangeError);
  });
});

describe("the offline guard", () => {
  const g = payeeGuard(DEPLOYMENT);
  const me = A(0xa1);

  test("refuses the zero address, every core contract, WHYPE and Multicall3", () => {
    const core = Object.values(DEPLOYMENT.core).filter((v): v is `0x${string}` => typeof v === "string");
    for (const a of [A(0), ...core, DEPLOYMENT.weth, MULTICALL3]) {
      expect(g.why(a), a).not.toBeNull();
      expect(() => g.check({ role: "recipient", address: a })).toThrow(PayeeRefused);
    }
    expect(g.why(DEPLOYMENT.core.registry)).toBe("Sagitta's Registry");
    expect(g.why(DEPLOYMENT.weth.toLowerCase() as `0x${string}`)).toMatch(/^WHYPE/);
  });

  test("allows an ordinary account", () => {
    expect(g.why(me)).toBeNull();
    expect(() => g.check({ role: "refundTo", address: me })).not.toThrow();
  });

  test("refuses the implementation's four facets when the record names them, as the Market does (its split)", () => {
    const facets = [A(0xfa1), A(0xfa2), A(0xfa3), A(0xfa4)];
    const split = payeeGuard({ ...DEPLOYMENT, core: { ...DEPLOYMENT.core, marketFacets: facets } });
    for (const f of facets) {
      expect(split.why(f)).toBe("a facet of the Market implementation");
      expect(() => split.check({ role: "beneficiary", address: f })).toThrow(PayeeRefused);
    }
    // a record without them leaves them to the Market, which refuses them on chain
    expect(g.why(facets[0]!)).toBeNull();
  });

  test("Elysium's record: the four facets, the SignerSet and every relayed feed it lists (none has a receive())", () => {
    const record = {
      chainId: 99_901,
      weth: DEPLOYMENT.weth,
      core: { ...DEPLOYMENT.core, signerSet: A(0x5e75), marketFacets: [A(0xfa1), A(0xfa2), A(0xfa3), A(0xfa4)], hypeUsd: A(0x4e5d) },
      feeds: [{ feed: A(0xf001) }, { feed: A(0xf002) }],
    };
    const d = elysiumSagittaDeployment(record, MULTICALL3);
    expect(d.relay).toEqual({ signerSet: A(0x5e75), feeds: [A(0x4e5d), A(0xf001), A(0xf002)] });
    // no V4MarketFactory on Elysium: no v4 listing is built or verified
    expect(d.v4).toBeUndefined();
    const ge = payeeGuard(d);
    expect(ge.why(A(0x5e75))).toBe("Sagitta's SignerSet");
    for (const f of [A(0x4e5d), A(0xf001), A(0xf002)]) {
      expect(ge.why(f)).toBe("a relayed price feed of Sagitta's SignerSet");
      expect(() => ge.check({ role: "referrer", address: f })).toThrow(PayeeRefused);
    }
    for (const f of record.core.marketFacets) expect(ge.why(f)).toBe("a facet of the Market implementation");
    expect(ge.why(MULTICALL3)).toBe("Multicall3");
    expect(ge.why(me)).toBeNull();
    // no V4StateRoots and no burn block: no burn contracts
    expect(d.burn).toBeUndefined();
  });

  test("Elysium's burn: V4StateRoots and the launch setup's pool oracle, price source and burner (none has a receive())", () => {
    const record = {
      chainId: 99_901,
      weth: DEPLOYMENT.weth,
      core: { ...DEPLOYMENT.core, signerSet: A(0x5e75), marketFacets: [A(0xfa1), A(0xfa2), A(0xfa3), A(0xfa4)], hypeUsd: A(0x4e5d), v4StateRoots: A(0x4057) },
      feeds: [{ feed: A(0xf001) }],
      burn: { oracle: A(0xb0a1), priceSource: A(0xb0b2), burner: A(0xb0c3) },
    };
    const d = elysiumSagittaDeployment(record, MULTICALL3);
    expect(d.burn).toEqual({ stateRoots: A(0x4057), oracle: A(0xb0a1), priceSource: A(0xb0b2), burner: A(0xb0c3) });
    const g = payeeGuard(d);
    expect(g.why(A(0x4057))).toBe("Sagitta's V4StateRoots");
    expect(g.why(A(0xb0a1))).toBe("the burn's pool oracle (V4PoolOracle)");
    expect(g.why(A(0xb0b2))).toBe("the burn's price source (V4BurnPrice)");
    expect(g.why(A(0xb0c3))).toBe("the burn's burner (V4Burner)");
    expect(() => g.check({ role: "recipient", address: A(0xb0c3) })).toThrow(PayeeRefused);
    // V4StateRoots with no burn block (a vault sealed with no setup): V4StateRoots alone
    const noBurn = elysiumSagittaDeployment({ ...record, burn: null }, MULTICALL3);
    expect(noBurn.burn).toEqual({ stateRoots: A(0x4057), oracle: null, priceSource: null, burner: null });
    expect(payeeGuard(noBurn).why(A(0xb0c3))).toBeNull();
  });

  test("the error names the argument, the address and what it is", () => {
    try {
      g.check({ role: "refundTo", address: DEPLOYMENT.core.burnVault });
      throw new Error("not refused");
    } catch (e) {
      expect(e).toBeInstanceOf(PayeeRefused);
      const r = e as PayeeRefused;
      expect(r.payee.role).toBe("refundTo");
      expect(r.why).toBe("Sagitta's BurnVault");
      expect(r.message).toContain(DEPLOYMENT.core.burnVault);
    }
  });

  test("the transaction's own market and its epoch tokens up to the lookahead", () => {
    const m = A(0x1001);
    expect(g.why(m)).toBeNull();
    expect(g.why(m, m)).toBe("this market");
    for (const s of [0, 1] as const) {
      for (let n = 1; n <= EPOCH_LOOKAHEAD; n++) expect(g.why(epochTokenAddress(m, DEPLOYMENT.core.sideImpl, s, n), m)).toMatch(new RegExp(`epoch-${n} (UP|DOWN) token`));
      expect(g.why(epochTokenAddress(m, DEPLOYMENT.core.sideImpl, s, EPOCH_LOOKAHEAD + 1), m)).toBeNull();
    }
  });

  test("known markets: the market, its tokens, its source and coin, and epochs past the known one", () => {
    const k = { market: A(0x1002), tokens: [A(0x4002), A(0x5002)], source: A(0x2002), coin: A(0x3002), epochs: [3, 0] as const };
    const gk = g.with([k]);
    expect(gk.why(k.market)).toBe("a Sagitta market");
    expect(gk.why(k.tokens[1]!)).toMatch(/side token of market/);
    expect(gk.why(k.source)).toMatch(/price source/);
    expect(gk.why(k.coin)).toMatch(/coin of market/);
    expect(gk.why(epochTokenAddress(k.market, DEPLOYMENT.core.sideImpl, 0, 3 + EPOCH_LOOKAHEAD))).toMatch(/epoch-11 UP/);
    expect(gk.why(epochTokenAddress(k.market, DEPLOYMENT.core.sideImpl, 0, 4 + EPOCH_LOOKAHEAD))).toBeNull();
    expect(gk.why(epochTokenAddress(k.market, DEPLOYMENT.core.sideImpl, 1, EPOCH_LOOKAHEAD + 1))).toBeNull();
    // another version's implementation
    const other = A(0xc7);
    const gv = g.with([{ market: k.market, sideImpl: other }]);
    expect(gv.why(epochTokenAddress(k.market, other, 1, 1))).toMatch(/epoch-1 DOWN/);
    // the original guard is unchanged
    expect(g.why(k.market)).toBeNull();
  });

  test("the transaction's own market, when known, uses its own implementation and epochs", () => {
    const m = A(0x1003);
    const impl = A(0xc8);
    const gk = g.with([{ market: m, sideImpl: impl, epochs: [5, 0] }]);
    // the own set predicts from the market's implementation, past its known epoch
    expect(gk.why(epochTokenAddress(m, impl, 0, 5 + EPOCH_LOOKAHEAD), m)).toMatch(/epoch-13 UP/);
    expect(gk.why(epochTokenAddress(m, impl, 1, 1), m)).toMatch(/epoch-1 DOWN/);
    // an unknown market falls back to the deployment's implementation
    expect(g.why(epochTokenAddress(A(0x1004), DEPLOYMENT.core.sideImpl, 0, 1), A(0x1004))).toMatch(/epoch-1 UP/);
  });

  test("a MarketView converts to a KnownMarket", async () => {
    const w = world();
    const m = w.addMarket(marketModel(1));
    roll(m, 0, 10n, 5n);
    w.deployTokens(m);
    const k = knownMarketOf(await readMarket(w.chain.client, m.address));
    expect(k.epochs).toEqual([1, 0]);
    expect(k.sideImpl).toBe(DEPLOYMENT.core.sideImpl);
    const gk = g.with([k]);
    for (const t of [m.epochs[0][0]!.token, m.epochs[0][1]!.token, m.epochs[1][0]!.token, m.source, m.coin]) expect(gk.why(t), t).not.toBeNull();
  });

  test("a market another factory version listed: its view's sideImpl predicts its epoch tokens", async () => {
    const w = world();
    const other = { factory: A(0xf5), sideImpl: A(0xf6) };
    w.chain.set(other.factory, { abi: marketFactoryAbi, fns: { sideImpl: () => other.sideImpl } });
    const m = w.addMarket({ ...marketModel(7), ...other });
    const k = knownMarketOf(await readMarket(w.chain.client, m.address, {}, DEPLOYMENT));
    expect(k.sideImpl).toBe(other.sideImpl);
    const gk = g.with([k]);
    expect(gk.why(epochTokenAddress(m.address, other.sideImpl, 0, 2))).toMatch(/epoch-2 UP/);
    // the deployment's implementation would have predicted addresses the market never deploys
    expect(gk.why(epochTokenAddress(m.address, DEPLOYMENT.core.sideImpl, 0, 2))).toBeNull();
  });

  test("extra refusals and the lookahead are options", () => {
    const gx = payeeGuard(DEPLOYMENT, { refuse: [{ address: A(0xdead), why: "the keeper's vault" }], lookahead: 0 });
    expect(gx.why(A(0xdead))).toBe("the keeper's vault");
    expect(gx.why(epochTokenAddress(A(0x1001), DEPLOYMENT.core.sideImpl, 0, 1), A(0x1001))).toBeNull();
  });

  test("a deployment without Multicall3 leaves it to the Market", () => {
    const { multicall3: _, ...bare } = DEPLOYMENT;
    expect(payeeGuard(bare).why(MULTICALL3)).toBeNull();
  });

  test("a malformed payee address throws", () => {
    expect(() => g.why("0x1234" as `0x${string}`)).toThrow(TypeError);
  });
});

describe("the chain half", () => {
  const me = A(0xa1);

  const { multicall3: _, ...bare } = DEPLOYMENT;
  for (const mc of [true, false]) {
    // without Multicall3 in the deployment (or the chain), each read is its own call
    const payeeGuard = (d: typeof DEPLOYMENT) => makeGuard(mc ? d : bare);
    describe(mc ? "through Multicall3" : "one call each", () => {
      test("allows an account and a contract that names no market", async () => {
        const w = world({ multicall3: mc });
        const m = w.addMarket(marketModel(1));
        w.fakeToken(A(0x9999), A(0x7777));
        await verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: me }, { role: "refundTo", address: A(0x9999) }], { market: m.address });
      });

      test("refuses another market the Registry knows", async () => {
        const w = world({ multicall3: mc });
        const [a, b] = [w.addMarket(marketModel(1)), w.addMarket(marketModel(2))];
        await expect(verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: b.address }], { market: a.address })).rejects.toThrow(/Registry.isMarket/);
      });

      test("refuses a market only the factory knows", async () => {
        const w = world({ multicall3: mc });
        const a = w.addMarket(marketModel(1));
        w.factoryMarkets.add(A(0x1234).toLowerCase());
        await expect(verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "to", address: A(0x1234) }], { market: a.address })).rejects.toThrow(/MarketFactory.isMarket/);
      });

      test("refuses another market's side token of any epoch, through market()", async () => {
        const w = world({ multicall3: mc });
        const a = w.addMarket(marketModel(1));
        const b = w.addMarket(marketModel(2));
        const later = roll(b, 1, 10n, 5n);
        roll(b, 1, 5n, 2n);
        w.deployTokens(b);
        for (const t of [b.epochs[0][0]!.token, later, b.epochs[1][2]!.token]) {
          const p = verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "refundTo", address: t }], { market: a.address });
          await expect(p).rejects.toBeInstanceOf(PayeeRefused);
          await expect(p).rejects.toThrow(/side token of market/);
        }
      });

      test("allows a token whose market() names something that is not a market", async () => {
        const w = world({ multicall3: mc });
        const a = w.addMarket(marketModel(1));
        w.fakeToken(A(0x9998), me);
        await verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: A(0x9998) }], { market: a.address });
      });

      test("the target must be a market the Registry knows", async () => {
        const w = world({ multicall3: mc });
        await expect(verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: me }], { market: A(0x1001) })).rejects.toBeInstanceOf(UnknownMarket);
      });

      test("fails closed when the Registry does not answer", async () => {
        const w = world({ multicall3: mc, registryAnswers: false });
        await expect(verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: me }])).rejects.toThrow(/did not answer/);
      });

      test("allows a contract with no market() getter, however the node reports its revert", async () => {
        for (const reverts of ["code3", "geth"] as const) {
          const w = world({ multicall3: mc, reverts });
          const a = w.addMarket(marketModel(1));
          // a contract that reverts on market() (no such function), as a multisig would
          w.chain.set(A(0x9997), { abi: marketAbi, fns: {} });
          await verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: A(0x9997) }], { market: a.address });
        }
      });

      test("fails closed when another market's token does not answer market() (a rate limit, not a revert)", async () => {
        const w = world({ multicall3: mc });
        const a = w.addMarket(marketModel(1));
        const b = w.addMarket(marketModel(2));
        const tokenB = b.epochs[0][0]!.token;
        const market = toFunctionSelector("market()");
        // only the token's own call fails without Multicall3; through it, the whole batch does
        w.chain.fault((c) => (c.to.toLowerCase() === tokenB.toLowerCase() && c.data.startsWith(market)) || (mc && c.to.toLowerCase() === MULTICALL3) ? Object.assign(new Error("rate limited"), { code: -32005 }) : null);
        const p = verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: tokenB }], { market: a.address });
        await expect(p).rejects.toThrow(/did not answer/);
        await expect(p).rejects.not.toBeInstanceOf(PayeeRefused);
      });

      test("the offline guard runs first, with no call", async () => {
        const w = world({ multicall3: mc });
        await expect(verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [{ role: "recipient", address: DEPLOYMENT.weth }])).rejects.toBeInstanceOf(PayeeRefused);
        expect(w.chain.ethCalls()).toBe(0);
      });
    });
  }

  test("isCallAnswer: a revert or an empty reply is an answer; a transport error or a failed batch is not", () => {
    const fail = (name: string, cause?: unknown, fn = "market") => Object.assign(new Error(name), { name: "ContractFunctionExecutionError", functionName: fn, cause: { name, cause } });
    expect(isCallAnswer(fail("ContractFunctionZeroDataError"), "market")).toBe(true);
    expect(isCallAnswer(fail("ContractFunctionRevertedError", { name: "RawContractError" }), "market")).toBe(true);
    expect(isCallAnswer(fail("CallExecutionError", { name: "ExecutionRevertedError" }), "market")).toBe(true);
    expect(isCallAnswer(fail("AbiDecodingDataSizeTooSmallError"), "market")).toBe(true);
    // viem names an RPC's -32603 a revert; without the node's own revert under it, it is not one
    expect(isCallAnswer(fail("ContractFunctionRevertedError", { name: "CallExecutionError", cause: { name: "InternalRpcError" } }), "market")).toBe(false);
    expect(isCallAnswer(fail("CallExecutionError", { name: "HttpRequestError" }), "market")).toBe(false);
    // a whole aggregate3 that failed, even with a revert inside it
    expect(isCallAnswer(fail("ContractFunctionRevertedError", { name: "RawContractError" }, "aggregate3"), "market")).toBe(false);
    expect(isCallAnswer(new Error("boom"), "market")).toBe(false);
    expect(isCallAnswer(undefined, "market")).toBe(false);
  });

  describe("Elysium: a relayed feed the record does not list (its owner() is the SignerSet)", () => {
    const SET = A(0x5e75);
    const elysium = { ...DEPLOYMENT, relay: { signerSet: SET, feeds: [A(0x4e5d)] } };
    for (const mc of [true, false]) {
      const d = mc ? elysium : (({ multicall3: _, ...bare }) => bare)(elysium);
      test(mc ? "through Multicall3" : "one call each", async () => {
        const w = world({ multicall3: mc });
        const a = w.addMarket(marketModel(1));
        // a feed listed after the record was written, owned by the SignerSet, and a contract owned by someone else
        w.chain.set(A(0xf00d), { abi: relayedFeedAbi, fns: { owner: () => SET } });
        w.chain.set(A(0xf00e), { abi: relayedFeedAbi, fns: { owner: () => me } });
        const p = verifyPayees(w.chain.client, makeGuard(d), [{ role: "beneficiary", address: A(0xf00d) }], { market: a.address });
        await expect(p).rejects.toBeInstanceOf(PayeeRefused);
        await expect(p).rejects.toThrow(/relayed price feed of Sagitta's SignerSet \(its owner\(\)\)/);
        await verifyPayees(w.chain.client, makeGuard(d), [{ role: "recipient", address: A(0xf00e) }, { role: "refundTo", address: me }], { market: a.address });
        // a reverting owner() (no such function) is not a feed; one that does not answer fails closed
        w.chain.set(A(0x9997), { abi: marketAbi, fns: {} });
        await verifyPayees(w.chain.client, makeGuard(d), [{ role: "recipient", address: A(0x9997) }], { market: a.address });
        const owner = toFunctionSelector("owner()");
        w.chain.fault((c) => (c.to.toLowerCase() === A(0xf00e).toLowerCase() && c.data.startsWith(owner)) || (mc && c.to.toLowerCase() === MULTICALL3) ? Object.assign(new Error("rate limited"), { code: -32005 }) : null);
        await expect(verifyPayees(w.chain.client, makeGuard(d), [{ role: "recipient", address: A(0xf00e) }], { market: a.address })).rejects.toThrow(/did not answer/);
      });
    }
  });

  test("two batched calls at most, one per payee set", async () => {
    const w = world();
    const a = w.addMarket(marketModel(1));
    const b = w.addMarket(marketModel(2));
    w.fakeToken(A(0x9998), me);
    await verifyPayees(w.chain.client, payeeGuard(DEPLOYMENT), [
      { role: "recipient", address: me },
      { role: "refundTo", address: me },
      { role: "referrer", address: A(0x9998) },
    ], { market: a.address });
    expect(w.chain.ethCalls()).toBe(2);
    expect(b).toBeDefined();
  });
});
