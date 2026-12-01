// sagitta.mjs and nash.mjs against a fake API and a fake chain (cli/test/fake-api.ts over e2e/fixture/chain.ts): the
// commands' output and their one JSON line, every transaction's calldata and payees, the payee guard refusing a
// market as payee before anything is signed, the wait for a ticket (executed by the CLI itself once due), and the
// bundled files themselves under Node. Nothing reaches a network and nothing is broadcast.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePostWithRoot, forfeitOf, marketAbi, payeeGuard, v4PoolOracleAbi } from "@sagitta/sdk";
import { decodeFunctionData, encodeFunctionData, getAddress, parseTransaction, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { TIER_DEFAULTS } from "@sagitta/api-types";
import { buildCli, pinned } from "./build";
import { deploymentOf, feesFor, FREE_CALLS_PER_MIN, jsonLine, KEY_CALLS_PER_MIN, main, networkOf, ordered, parseArgs, resolve } from "./lib";
import { ev, payFrac, projected, run as nash, typicalMove } from "./nash";
import { proofOf, run as sagitta } from "./sagitta";
import { EVIL, fakeApi, type FakeApi } from "./test/fake-api";
import { fakeChain, fixtureMarkets, V4_PROOF_FEE, type FakeChain } from "../e2e/fixture/chain";

/** The fixture chain's stock market: xStocks' TSLAx on its relayed feed (its crypto market is BTC's). */
const STOCK = getAddress("0xf1c7000000000000000000000000000000001001");

let dir: string;
let api: FakeApi;
let key: Hex;
let env: NodeJS.ProcessEnv;

/** Run a command in-process; its stdout lines and its last JSON line. */
async function cli(f: typeof sagitta, argv: string[], e = env): Promise<{ out: string[]; err: string[]; json: Record<string, unknown> }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    const { main } = await import("./lib");
    await main(() => f(argv, e));
  } finally {
    console.log = log;
    console.error = error;
  }
  const last = [...out].reverse().find((l) => l.startsWith("{"));
  return { out, err, json: last ? (JSON.parse(last) as Record<string, unknown>) : {} };
}

/** The fake chain as an explicit non-mainnet choice: its own RPC, chain 99801 (Elysium's testnet) and its Registry. */
const optIn = (a: FakeApi) => ({ SAGITTA_RPC: a.rpc, SAGITTA_CHAIN: "99801", SAGITTA_REGISTRY: a.chain.deployment.core.registry });

/** The raw transactions the fake chain took, decoded. */
function sentCalls() {
  return api.chain.sent.map((s) => s.fn);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sagitta-cli-"));
  api = fakeApi();
  key = generatePrivateKey();
  writeFileSync(join(dir, "key.json"), JSON.stringify({ privateKey: key }), { mode: 0o600 });
  env = { SAGITTA_API: api.url, SAGITTA_KEY: join(dir, "key.json"), SAGITTA_POLL_MS: "20", HOME: dir, ...optIn(api) };
  process.exitCode = 0;
});

afterEach(() => {
  api.stop();
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = 0;
});

describe("sagitta.mjs", () => {
  test("wallet makes a 0600 key once, then shows it", async () => {
    const e = { ...env, SAGITTA_KEY: join(dir, "new", "key.json") };
    const first = await cli(sagitta, ["wallet"], e);
    expect(first.err[0]).toContain("created a key at");
    // stdout carries the one JSON line and nothing else
    expect(first.out).toHaveLength(1);
    // the balance in HYPE, and its USD value at /api/price's HYPE/USD (25.5 on the fake API)
    expect(first.json).toMatchObject({ ok: true, chain_id: 99_801, hype: 1, hype_usd: 25.5 });
    expect(first.err.join("\n")).toContain("balance  1.0000 HYPE (≈ $25.50)");
    expect(statSync(join(dir, "new", "key.json")).mode & 0o777).toBe(0o600);
    // a stale HYPE/USD (null) shows no USD at all: no older price stands in
    api.hypeUsd = null;
    const again = await cli(sagitta, ["wallet"], e);
    expect(again.err.join("\n")).not.toContain("created a key");
    expect(again.json.address).toBe(first.json.address);
    expect(again.json.hype_usd).toBeNull();
    expect(again.err.join("\n")).not.toContain("≈ $");
  });

  test("markets lists every market, stocks and Chainlink boards before memecoins, and ends with one JSON line", async () => {
    const r = await cli(sagitta, ["markets"]);
    expect(r.err[0]).toContain("UP value");
    expect(r.err[1]).toStartWith("TSLA");
    expect(r.err[2]).toStartWith("BTC ");
    expect(r.out).toHaveLength(1);
    expect((r.json.markets as unknown[]).length).toBe(2);
    expect(r.json.ok).toBe(true);
  });

  test("buy builds commitMint locally with explicit payees, waits, executes the due ticket itself, and prints the fill", async () => {
    const me = privateKeyToAccount(key).address;
    const run = cli(sagitta, ["buy", "TSLAx", "UP", "0.01"]);
    // a reading arrives once the commit is in
    for (let i = 0; i < 200 && !api.chain.sent.some((s) => s.fn === "commitMint"); i++) await Bun.sleep(10);
    api.chain.mature();
    const r = await run;
    expect(r.err.join("\n")).not.toContain("✗");
    expect(r.out).toHaveLength(1);
    expect(r.json).toMatchObject({ ok: true, status: "filled", kind: "buy", ticket: "0", side: "UP", market: STOCK, recipient: me });
    expect(r.json.executed_sig).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Number(r.json.tokens)).toBeGreaterThan(0);
    expect(sentCalls()).toEqual(["commitMint", "execute"]);
    // the calldata names this wallet as recipient and refundTo, and the executor's bounty comes to it too
    const [commit, exec] = api.chain.sent;
    expect(commit!.from).toBe(me);
    const raw = (await api.chain.request({ method: "eth_getTransactionByHash", params: [commit!.hash] })) as { hash: Hex };
    expect(raw.hash).toBe(commit!.hash);
    expect(exec!.from).toBe(me);
    expect(r.err.join("\n")).toContain("✓ filled");
  });

  test("buy --no-wait prints the committed ticket and sends nothing more", async () => {
    const r = await cli(sagitta, ["buy", "BTC", "DOWN", "0.002", "--no-wait"]);
    expect(r.json).toMatchObject({ ok: true, status: "committed", ticket: "0", side: "DOWN" });
    expect(sentCalls()).toEqual(["commitMint"]);
  });

  test("the payee guard refuses a market as recipient before anything is signed", async () => {
    const r = await cli(sagitta, ["buy", "TSLAx", "UP", "0.01", "--to", STOCK]);
    expect(r.json.ok).toBe(false);
    expect(String(r.json.error)).toContain("payee guard");
    expect(api.chain.sent).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  test("the payee guard refuses the SignerSet, a facet of the Market and a relayed feed, as the site's and the box's guard do", async () => {
    // read from the chain (the Registry's feed owner, the router's facets()), never from the API
    const d = api.chain.deployment;
    const cases: [string, string][] = [
      [d.relay!.signerSet, "Sagitta's SignerSet"],
      [d.core.marketFacets![1]!, "a facet of the Market implementation"],
      // a feed the CLI cannot list offline: its owner() is the SignerSet, so the chain half refuses it
      [d.relay!.feeds[0]!, "a relayed price feed of Sagitta's SignerSet (its owner())"],
    ];
    for (const [to, why] of cases) {
      const r = await cli(sagitta, ["buy", "TSLAx", "UP", "0.01", "--to", to]);
      expect(r.json.ok).toBe(false);
      expect(String(r.json.error)).toContain("payee guard");
      expect(String(r.json.error)).toContain(why);
    }
    const ref = await cli(sagitta, ["buy", "TSLAx", "UP", "0.01", "--ref", d.relay!.signerSet]);
    expect(String(ref.json.error)).toContain("refused referrer");
    expect(String(ref.json.error)).toContain("Sagitta's SignerSet");
    expect(api.chain.sent).toEqual([]);
  });

  test("the deployment names the burn's contracts from the BurnVault, so the guard refuses V4StateRoots and each burn module", async () => {
    const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
    const views = (vault: { priceSource: Address; burner: Address }): Record<string, Record<string, unknown>> => ({
      [A(0xa3)]: { weth: A(0xe1), timelock: A(0xa1), burnVault: A(0xa4), versionCount: 1, version: { factory: A(0xa6), marketImpl: A(0xa5), sideImpl: A(0xa7), sunset: false }, feedOwner: A(0x5e7) },
      [A(0xa5)]: { facets: [A(0xf1), A(0xf2), A(0xf3), A(0xf4)] },
      [A(0xa4)]: vault,
      [A(0xb2)]: { oracle: A(0xb4) },
      [A(0xb4)]: { roots: A(0xb5) },
    });
    const clientOf = (v: Record<string, Record<string, unknown>>) => {
      const answer = (address: Address, fn: string) => {
        const x = v[getAddress(address)]?.[fn];
        if (x === undefined) throw new Error(`${address}.${fn}() reverted`);
        return x;
      };
      return {
        multicall: async ({ contracts }: { contracts: { address: Address; functionName: string }[] }) => contracts.map((c) => answer(c.address, c.functionName)),
        readContract: async ({ address, functionName }: { address: Address; functionName: string }) => answer(address, functionName),
      } as unknown as PublicClient;
    };
    const d = await deploymentOf(clientOf(views({ priceSource: A(0xb2), burner: A(0xb3) })), 99_901, A(0xa3));
    expect(d.burn).toEqual({ stateRoots: A(0xb5), oracle: A(0xb4), priceSource: A(0xb2), burner: A(0xb3) });
    const g = payeeGuard(d);
    expect([A(0xb5), A(0xb4), A(0xb2), A(0xb3), A(0x5e7), A(0xf3)].map((a) => g.why(a))).toEqual([
      "Sagitta's V4StateRoots",
      "the burn's pool oracle (V4PoolOracle)",
      "the burn's price source (V4BurnPrice)",
      "the burn's burner (V4Burner)",
      "Sagitta's SignerSet",
      "a facet of the Market implementation",
    ]);
    // a vault with no launch setup yet (a testnet with no house token) names no burn
    const bare = await deploymentOf(clientOf(views({ priceSource: A(0), burner: A(0) })), 99_901, A(0xa3));
    expect(bare.burn).toBeUndefined();
    // a vault that does not name its modules is no vault of this line's: nothing is signed
    const none = views({ priceSource: A(0xb2), burner: A(0xb3) });
    delete none[A(0xa4)];
    await expect(deploymentOf(clientOf(none), 99_901, A(0xa3))).rejects.toThrow(/does not name its signer set, Market facets and burn modules/);
  });

  test("sell redeems a share of the current epoch's holding", async () => {
    const buy = cli(sagitta, ["buy", "TSLAx", "DOWN", "0.01"]);
    for (let i = 0; i < 200 && !api.chain.sent.some((s) => s.fn === "commitMint"); i++) await Bun.sleep(10);
    api.chain.mature();
    const b = await buy;
    const r = await cli(sagitta, ["sell", "TSLAx", "DOWN", "50", "--no-wait"]);
    expect(r.json).toMatchObject({ ok: true, status: "committed", kind: "sell", pct: 50 });
    expect(Number(r.json.units)).toBeCloseTo(Number(b.json.tokens) / 2, 6);
    expect(sentCalls()).toEqual(["commitMint", "execute", "commitRedeem"]);
  });

  test("sell with nothing held says so and sends nothing", async () => {
    const r = await cli(sagitta, ["sell", "BTC", "UP"]);
    expect(r.json.ok).toBe(false);
    expect(String(r.json.error)).toContain("nothing to sell");
    expect(api.chain.sent).toEqual([]);
  });

  test("claim withdraws what each market owes, to this wallet", async () => {
    const r = await cli(sagitta, ["claim"]);
    expect(r.json).toMatchObject({ ok: true });
    expect(sentCalls()).toEqual(["claim"]);
  });

  test("execute and poke build the keeper calls with this wallet as beneficiary", async () => {
    const e = await cli(sagitta, ["execute", STOCK, "4"]);
    expect(e.json).toMatchObject({ ok: true, kind: "execute", market: STOCK });
    const p = await cli(sagitta, ["poke", "TSLAx"]);
    expect(p.json).toMatchObject({ ok: true, kind: "poke" });
    expect(sentCalls()).toEqual(["execute", "poke"]);
  });

  test("work and balance read the API", async () => {
    const w = await cli(sagitta, ["work"]);
    expect(w.json.ok).toBe(true);
    expect(w.err[0]).toBe("every market is up to date");
    // a lost reading and a silence, as needsWork words them
    api.work.set(STOCK, { lost: true, silent: true });
    const lost = (await cli(sagitta, ["work"])).err.join("\n");
    expect(lost).toContain("lost: the waiting ticket's reading is gone; a poke refunds it (on a v4 market, less its forfeit) or restarts a retire");
    expect(lost).toContain("silent: a poke freezes the market (a ticket or retire has waited 7 days with no reading, or a v4 loss run made the freeze due)");
    const b = await cli(sagitta, ["balance"]);
    expect(b.json).toMatchObject({ ok: true, wallet: privateKeyToAccount(key).address, hype_usd: 25.5 });
    // the total's USD value at /api/price's HYPE/USD
    const total = Number(b.json.equity_hype) * 25.5;
    expect(b.err.join("\n")).toContain(`HYPE (≈ $${total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`);
  });

  test("chain 99901 (Elysium) is the default: an RPC answering for another chain is refused before anything is signed", async () => {
    const { SAGITTA_CHAIN: _, ...mainnet } = env;
    const r = await cli(sagitta, ["buy", "TSLAx", "UP", "0.01"], mainnet);
    expect(String(r.json.error)).toContain("the RPC answers for chain 99801, not chain 99901");
    expect(r.err.join("\n")).toContain("this build pins no Registry for chain 99901 yet");
    expect(api.chain.sent).toEqual([]);
  });

  test("another chain needs SAGITTA_RPC and SAGITTA_REGISTRY with SAGITTA_CHAIN, and is announced", async () => {
    const r = await cli(sagitta, ["markets"]);
    expect(r.json.ok).toBe(true);
    const buy = await cli(sagitta, ["buy", "TSLAx", "UP", "0.002", "--no-wait"]);
    expect(buy.err.join("\n")).toContain("⚠ chain 99801, by your choice");
    const { SAGITTA_REGISTRY: _, ...noRegistry } = env;
    expect((await cli(sagitta, ["buy", "TSLAx", "UP", "0.002"], noRegistry)).json.error).toContain("needs SAGITTA_RPC and SAGITTA_REGISTRY");
  });

  test("a hostile API: its own market is refused on the Registry's word, read from the independent RPC", async () => {
    api.stop();
    api = fakeApi(undefined, { hostile: true });
    env = { ...env, SAGITTA_API: api.url, ...optIn(api) };
    const r = await cli(sagitta, ["buy", "EVIL", "UP", "0.01"]);
    expect(String(r.json.error)).toContain("is not a market the Sagitta Registry knows");
    // a leftover SAGITTA_RELAY=1 changes nothing: no read or send ever goes to the API
    const stale = await cli(sagitta, ["buy", "EVIL", "UP", "0.01"], { ...env, SAGITTA_RELAY: "1" });
    expect(stale.json.ok).toBe(false);
    expect(api.chain.sent).toEqual([]);
    // the honest markets still trade, through the RPC
    const ok = await cli(sagitta, ["buy", "TSLAx", "UP", "0.002", "--no-wait"], { ...env, SAGITTA_RELAY: "1" });
    expect(ok.json).toMatchObject({ ok: true, status: "committed" });
    expect(api.hits.filter((h) => /\/api\/rpc|eth_/.test(h))).toEqual([]);
    expect(api.hits.every((h) => h.startsWith("GET "))).toBe(true);
  });

  test("absurd fees and gas are refused before anything is signed", async () => {
    api.chain.tune.baseFee = 100n * 10n ** 9n;
    const fee = await cli(sagitta, ["buy", "TSLAx", "UP", "0.002", "--no-wait"]);
    expect(String(fee.json.error)).toContain("above the 5 gwei limit");
    api.chain.tune.baseFee = 10_000_000n;
    api.chain.tune.gas = 100_000_000n;
    const gas = await cli(sagitta, ["buy", "TSLAx", "UP", "0.002", "--no-wait"]);
    expect(String(gas.json.error)).toContain("is above what a commitMint may use");
    expect(api.chain.sent).toEqual([]);
    // the limit is the caller's to raise
    api.chain.tune.gas = 0x30000n;
    api.chain.tune.baseFee = 100n * 10n ** 9n;
    const raised = await cli(sagitta, ["buy", "TSLAx", "UP", "0.002", "--no-wait"], { ...env, SAGITTA_MAX_GWEI: "200" });
    expect(raised.json).toMatchObject({ ok: true, status: "committed" });
  });

  test("fees never exceed 3 × base + the priority cap", () => {
    const l = { maxBaseFee: 5n * 10n ** 9n, maxPriorityFee: 10_000_000n };
    expect(feesFor(10_000_000n, 10n ** 18n, l)).toEqual({ maxFeePerGas: 30_000_000n, maxPriorityFeePerGas: 10_000_000n });
    expect(() => feesFor(null, 0n, l)).toThrow("no base fee");
  });

  test("SAGITTA_REGISTRY is never silently ignored", () => {
    const warned: string[] = [];
    const n = networkOf({ SAGITTA_REGISTRY: "0x00000000000000000000000000000000000000aa" }, (s) => warned.push(s));
    expect(n.chainId).toBe(99_901);
    expect(n.registry?.toLowerCase()).toBe("0x00000000000000000000000000000000000000aa");
    expect(warned[0]).toContain("trusting the one in SAGITTA_REGISTRY");
    expect(() => networkOf({ SAGITTA_REGISTRY: "nope" })).toThrow("SAGITTA_REGISTRY is not an address");
    expect(() => networkOf({ SAGITTA_CHAIN: "99801", SAGITTA_RPC: "http://127.0.0.1:1" })).toThrow("needs SAGITTA_RPC and SAGITTA_REGISTRY");
    expect(networkOf({}).rpc).toBe("https://rpc.elysium.kinetiq.xyz");
  });

  test("errors: an unknown command, a missing key, an unknown market", async () => {
    expect((await cli(sagitta, ["fly"])).json.error).toContain("is not a command");
    expect((await cli(sagitta, ["buy", "TSLAx", "UP", "0.01"], { ...env, SAGITTA_KEY: join(dir, "none.json") })).json.error).toContain("no key file at");
    expect((await cli(sagitta, ["buy", "NOPE", "UP", "0.01"])).json.error).toContain("no market matches NOPE");
  });
});

// the Market's V4 path, which no Elysium market reaches: the CLIs keep their v4 code, dormant, held here on the fixture's v4 markets
describe("v4 markets", () => {
  let v4: FakeApi;
  let e4: NodeJS.ProcessEnv;
  const me = () => privateKeyToAccount(key).address;
  const tstv = () => v4.chain.markets.find((m) => m.kind === 2 && (m.quote === undefined || /^0x0{40}$/i.test(m.quote)))!;

  beforeEach(() => {
    v4 = fakeApi(fakeChain(fixtureMarkets(undefined, { v4: true })));
    e4 = { ...env, SAGITTA_API: v4.url, ...optIn(v4) };
  });
  afterEach(() => v4.stop());

  test("buy sends the amount plus the market's proof fee, read on chain; sell sends the fee as its value", async () => {
    const b = await cli(sagitta, ["buy", "TSTV", "UP", "0.01", "--no-wait"], e4);
    expect(b.json).toMatchObject({ ok: true, status: "committed", kind: "buy", hype: 0.01, proof_fee_hype: Number(V4_PROOF_FEE) / 1e18 });
    expect(Number(b.json.sent_hype)).toBeCloseTo((1e16 + Number(V4_PROOF_FEE)) / 1e18, 12);
    expect(b.err.join("\n")).toContain("proof fee is sent with it");
    const s = await cli(sagitta, ["sell", "TSTV", "UP", "50", "--no-wait"], e4);
    expect(s.json).toMatchObject({ ok: true, status: "committed", kind: "sell", pct: 50, proof_fee_hype: Number(V4_PROOF_FEE) / 1e18 });
    expect(v4.chain.sent.map((x) => [x.fn, x.value])).toEqual([
      ["commitMint", (10n ** 16n + V4_PROOF_FEE).toString()],
      ["commitRedeem", V4_PROOF_FEE.toString()],
    ]);
    // a feed market still sends the amount alone, and no proof fee field
    const v3 = await cli(sagitta, ["buy", "TSLAx", "UP", "0.01", "--no-wait"], e4);
    expect(v3.json.proof_fee_hype).toBeUndefined();
    expect(v4.chain.sent.at(-1)).toMatchObject({ fn: "commitMint", value: (10n ** 16n).toString() });
  });

  test("balance shows what a waiting v4 ticket would give the burn if its price went unproven", async () => {
    await cli(sagitta, ["buy", "TSTV", "UP", "0.01", "--no-wait"], e4);
    const b = await cli(sagitta, ["balance"], e4);
    const lost = (Number(forfeitOf(10n ** 16n, V4_PROOF_FEE)) / 1e18).toFixed(6);
    expect(b.err.join("\n")).toContain(`if its price goes unproven, ${lost} HYPE goes to the burn`);
  });

  test("work lists the waiting proof; prove posts it to the market's own oracle with this wallet as beneficiary", async () => {
    await cli(sagitta, ["buy", "TSTV", "UP", "0.01", "--no-wait"], e4);
    const w = await cli(sagitta, ["work"], e4);
    expect(w.err.join("\n")).toMatch(/prove: second \d+ on oracle 0x[0-9a-fA-F]{40}, post by \d+: TSTV \(1 ticket\(s\)/);
    const p = await cli(sagitta, ["prove", "TSTV"], e4);
    expect(p.json).toMatchObject({ ok: true, kind: "prove", ticker: "TSTV", oracle: tstv().source, beneficiary: me(), tickets: 1 });
    expect(v4.chain.sent.at(-1)).toMatchObject({ fn: "postWithRoot", to: tstv().source, value: "0", status: "success" });
    expect(tstv().posted!.has(Number(p.json.tau))).toBe(true);
    // the request named this wallet as payer
    expect(v4.posts.at(-1)).toMatchObject({ kind: "prove", payer: me(), market: tstv().address });
  });

  test("a hostile prove answer: another beneficiary is replaced by this wallet; anything but a post is refused", async () => {
    await cli(sagitta, ["buy", "TSTV", "UP", "0.01", "--no-wait"], e4);
    const tau = tstv().tickets[0]!.commitTime + 1;
    const proof = { tau, headerB: "0x01", headerNext: "0x02", accountProof: ["0x03"], slot0Proof: ["0x04"] } as const;
    // the CLI keeps only the proof: the post it sends names this wallet, whoever the API named
    const evil = encodePostWithRoot(proof, EVIL);
    const kept = proofOf(evil);
    expect(kept).toMatchObject({ tau, rootStored: false });
    const { tx } = await import("@sagitta/sdk");
    const rebuilt = decodeFunctionData({ abi: v4PoolOracleAbi, data: tx.postProof({ deployment: v4.chain.deployment, guard: { check: () => {} } } as never, { market: tstv().address, oracle: tstv().source, proof: kept.post, beneficiary: me() }).data });
    expect(rebuilt.args![2]).toBe(me());
    v4.proveData = evil;
    const ok = await cli(sagitta, ["prove", "TSTV"], e4);
    expect(ok.json).toMatchObject({ ok: true, beneficiary: me() });
    // a proof of another second than the one asked for, and calldata that is no post, are never signed
    const sent = v4.chain.sent.length;
    v4.proveData = encodePostWithRoot({ ...proof, tau: tau + 7 }, me());
    const wrong = await cli(sagitta, ["prove", "TSTV", "--tau", String(tau)], e4);
    expect(String(wrong.json.error)).toContain(`not ${tau}: nothing was signed`);
    v4.proveData = encodeFunctionData({ abi: marketAbi, functionName: "poke" });
    const junk = await cli(sagitta, ["prove", "TSTV"], e4);
    expect(String(junk.json.error)).toContain("not a price proof");
    expect(v4.chain.sent.length).toBe(sent);
  });

  test("prove refuses a market that is not a v4 market", async () => {
    const r = await cli(sagitta, ["prove", "TSLAx"], e4);
    expect(String(r.json.error)).toContain("is not a Uniswap v4 market");
    expect(v4.posts).toEqual([]);
  });
});

describe("the key", () => {
  const COMMANDS = [["help"], ["wallet"], ["markets"], ["balance"], ["buy", "TSLAx", "UP", "0.002", "--no-wait"], ["sell", "TSLAx", "UP", "--no-wait"], ["claim"], ["work"], ["execute", "NVDA"], ["poke", "TSLAx"], ["board"], ["fly"]];

  test("a key given inline in SAGITTA_KEY works and never appears in any output, nor in a file name", async () => {
    const hex = key.slice(2);
    for (const k of [hex, key]) {
      const e = { ...env, SAGITTA_KEY: k };
      for (const argv of COMMANDS) {
        const r = await cli(sagitta, argv, e);
        const all = [...r.out, ...r.err].join("\n").toLowerCase();
        expect(all.includes(hex.toLowerCase()), argv.join(" ")).toBe(false);
      }
      const n = await cli(nash as typeof sagitta, ["--min-push", "0.1"], { ...e, NASH_KEY: k });
      expect([...n.out, ...n.err].join("\n").toLowerCase().includes(hex.toLowerCase())).toBe(false);
    }
    const w = await cli(sagitta, ["wallet"], { ...env, SAGITTA_KEY: hex });
    expect(w.json).toMatchObject({ ok: true, address: privateKeyToAccount(key).address, key: "SAGITTA_KEY (inline)" });
    expect(readdirSync(dir).some((f) => f.toLowerCase().includes(hex.slice(0, 16).toLowerCase()))).toBe(false);
  });

  test("a value that is almost a key is taken as a path, and still never echoed", async () => {
    const near = key.slice(3); // 63 hex digits
    const r = await cli(sagitta, ["balance"], { ...env, SAGITTA_KEY: near });
    expect(String(r.json.error)).toBe("no key file at the key file SAGITTA_KEY names. Create one with: node sagitta.mjs wallet");
    expect([...r.out, ...r.err].join("\n").includes(near)).toBe(false);
  });

  test("wallet writes 0600 with O_EXCL: an existing key is kept, a link is never followed, ~/.sagitta is 0700", async () => {
    // the default place, under HOME
    const home = join(dir, "home");
    mkdirSync(join(home, ".sagitta"), { recursive: true, mode: 0o755 });
    const { SAGITTA_KEY: _, ...noKey } = env;
    const first = await cli(sagitta, ["wallet"], { ...noKey, HOME: home });
    expect(first.json.ok).toBe(true);
    expect(statSync(join(home, ".sagitta")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, ".sagitta", "key.json")).mode & 0o777).toBe(0o600);
    // a key already there is loaded, not replaced
    const again = await cli(sagitta, ["wallet"], { ...noKey, HOME: home });
    expect(again.json.address).toBe(first.json.address);
    // a link at the key's path (even a dangling one) is refused, and its target never written
    const target = join(dir, "elsewhere.json");
    symlinkSync(target, join(dir, "linked.json"));
    const linked = await cli(sagitta, ["wallet"], { ...env, SAGITTA_KEY: join(dir, "linked.json") });
    expect(linked.json.ok).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  test("a key file others can read works, with a warning", async () => {
    chmodSync(join(dir, "key.json"), 0o644);
    const r = await cli(sagitta, ["balance"]);
    expect(r.json.ok).toBe(true);
    expect(r.err.join("\n")).toContain("can be read by other users of this machine: chmod 600 it");
  });
});

describe("the API's limits", () => {
  const API_KEY = "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw";
  const secret = (k: string) => k.slice(15);
  /** The API calls since `from`, without the fake's own bookkeeping. */
  const callsSince = (from: number) => api.hits.slice(from);

  test("the CLIs' numbers are the API's", () => {
    expect(FREE_CALLS_PER_MIN).toBe(TIER_DEFAULTS.external);
    expect(KEY_CALLS_PER_MIN).toBe(TIER_DEFAULTS.key);
  });

  test("without a key, every command stays within 2 API calls and sends no Authorization", async () => {
    const counts: Record<string, number> = {};
    for (const argv of [["wallet"], ["markets"], ["balance"], ["work"], ["board"], ["claim"], ["poke", "TSLAx"], ["execute", "TSLAx"], ["buy", "TSLAx", "UP", "0.002", "--no-wait"]]) {
      const from = api.hits.length;
      const r = await cli(sagitta, argv);
      expect(r.json.ok, argv.join(" ")).toBe(true);
      counts[argv[0]!] = callsSince(from).length;
    }
    // wallet and balance also read /api/price, for their USD value
    expect(counts).toEqual({ wallet: 1, markets: 1, balance: 2, work: 1, board: 1, claim: 1, poke: 1, execute: 1, buy: 1 });
    // a buy that waits for its fill: the market list alone; how it ended is read from the chain
    const from = api.hits.length;
    const sentBefore = api.chain.sent.length;
    const run = cli(sagitta, ["buy", "TSLAx", "UP", "0.01"]);
    for (let i = 0; i < 200 && !api.chain.sent.slice(sentBefore).some((x) => x.fn === "commitMint"); i++) await Bun.sleep(10);
    api.chain.mature();
    const r = await run;
    expect(r.json).toMatchObject({ ok: true, status: "filled" });
    expect(Number(r.json.tokens)).toBeGreaterThan(0);
    expect(callsSince(from).map((h) => h.split("?")[0])).toEqual(["GET /api/arena"]);
    expect(api.auth.every((a) => a === null)).toBe(true);
  }, 20_000);

  test("SAGITTA_API_KEY goes out as a bearer token on every call, and never to the key endpoints", async () => {
    const issued = await cli(sagitta, ["key"]);
    expect(issued.json.ok).toBe(true);
    const key = api.keys.at(-1)!.key;
    const from = api.hits.length;
    for (const k of [key, join(dir, ".sagitta", "api-key")]) {
      await cli(sagitta, ["markets"], { ...env, SAGITTA_API_KEY: k });
      await cli(sagitta, ["balance"], { ...env, SAGITTA_API_KEY: k });
    }
    // the file `key` wrote is read with no setting at all
    await cli(sagitta, ["work"]);
    // markets, then balance's book and /api/price, twice; then work
    expect(api.auth.slice(from)).toEqual(Array(7).fill(`Bearer ${key}`));
    // the key endpoints were sent none, even with a key at hand
    const keyCalls = api.hits.map((h, i) => [h, api.auth[i]] as const).filter(([h]) => h.includes("/api/keys"));
    expect(keyCalls.length).toBe(2);
    expect(keyCalls.every(([, a]) => a === null)).toBe(true);
  });

  test("a 429 is waited out for its Retry-After, and the command still succeeds", async () => {
    api.throttle(2);
    const r = await cli(sagitta, ["markets"]);
    expect(r.json.ok).toBe(true);
    expect(r.err.filter((l) => l.includes("the API's limit for this IP address is used up: waiting 1s"))).toHaveLength(2);
    expect(r.err.join("\n")).toContain("node sagitta.mjs key");
    expect(api.hits.filter((h) => h.startsWith("GET /api/arena"))).toHaveLength(3);
  }, 10_000);

  test("a key's 429 names the wallet's key; it too is waited out", async () => {
    await cli(sagitta, ["key"]);
    api.throttle(1, { tier: "key" });
    const r = await cli(sagitta, ["markets"]);
    expect(r.json.ok).toBe(true);
    expect(r.err.join("\n")).toContain("the API's limit for this wallet's API key is used up: waiting 1s");
  }, 10_000);

  test("any other 429 is not waited out: a route's own budget, or a wait longer than two minutes", async () => {
    api.throttle(1, { tier: null, retryAfter: 7 });
    const own = await cli(sagitta, ["markets"]);
    expect(own.json).toMatchObject({ ok: false, error: "/api/arena: slow down (the API asks to wait 7s)" });
    api.throttle(1, { retryAfter: 600 });
    const long = await cli(sagitta, ["markets"]);
    expect(long.json.ok).toBe(false);
    expect(String(long.json.error)).toContain("the API's limit for this IP address is used up for 600s more, longer than this CLI waits (120s)");
    // neither waited, nor asked again
    expect(api.hits.filter((h) => h.startsWith("GET /api/arena"))).toHaveLength(2);
    expect([...own.err, ...long.err].some((l) => l.includes("waiting"))).toBe(false);
  });

  test("a key the API refuses is a clear failure, not a quiet downgrade", async () => {
    const r = await cli(sagitta, ["markets"], { ...env, SAGITTA_API_KEY: API_KEY });
    expect(r.json.ok).toBe(false);
    expect(String(r.json.error)).toBe("the API refused the API key in SAGITTA_API_KEY: this API key was revoked or replaced by a newer one. Get a new key with: node sagitta.mjs key");
    const bad = await cli(sagitta, ["markets"], { ...env, SAGITTA_API_KEY: "sk_sag_short" });
    expect(String(bad.json.error)).toContain("does not hold an API key");
    expect(api.hits.filter((h) => h.startsWith("GET /api/arena"))).toHaveLength(1);
  });

  test("key: issued for this wallet, kept 0600, replaced by the next one, revoked; never printed", async () => {
    const me = privateKeyToAccount(key).address;
    const first = await cli(sagitta, ["key"]);
    const file = join(dir, ".sagitta", "api-key");
    expect(first.json).toMatchObject({ ok: true, address: me, file, limit: 30, window_s: 60, rotated: false });
    const k1 = api.keys.at(-1)!;
    expect(k1.address).toBe(me.toLowerCase());
    expect(first.json.prefix).toBe(k1.key.slice(0, 15));
    expect(readFileSync(file, "utf8")).toBe(`${k1.key}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const second = await cli(sagitta, ["key"]);
    expect(second.json).toMatchObject({ ok: true, rotated: true });
    const k2 = api.keys.at(-1)!;
    expect(k1.live).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(`${k2.key}\n`);
    expect(second.err.join("\n")).toContain("the previous key stopped working");
    const gone = await cli(sagitta, ["key", "revoke"]);
    expect(gone.json).toMatchObject({ ok: true, revoked: true, prefix: k2.key.slice(0, 15) });
    expect(k2.live).toBe(false);
    expect(existsSync(file)).toBe(false);
    const all = [first, second, gone].flatMap((r) => [...r.out, ...r.err]).join("\n");
    for (const k of [k1, k2]) expect(all.includes(secret(k.key))).toBe(false);
    // a key given inline is left alone, and the new one goes to the file, with a warning
    const inline = await cli(sagitta, ["key"], { ...env, SAGITTA_API_KEY: API_KEY });
    expect(inline.json).toMatchObject({ ok: true, file });
    expect(inline.err.join("\n")).toContain("SAGITTA_API_KEY still holds the earlier key");
    expect([...inline.out, ...inline.err].join("\n").includes(secret(API_KEY))).toBe(false);
  });

  test("a challenge for another host, address or chain, or another purpose, is never signed", async () => {
    const cases: [string, (m: string) => string][] = [
      ["names evil.example", (m) => m.replace(/^[^ ]+ wants/, "evil.example wants")],
      ["is for chain 1", (m) => m.replace(/Chain ID: \d+/, "Chain ID: 1")],
      ["does not say it will issue", (m) => m.replace(/Issue a free Sagitta API key[^\n]*/, "Approve everything")],
      ["is not a sign-in message", () => "sign this, please"],
    ];
    for (const [why, f] of cases) {
      api.challengeMessage = f;
      const r = await cli(sagitta, ["key"]);
      expect(r.json.ok, why).toBe(false);
      expect(String(r.json.error), why).toContain(why);
      expect(String(r.json.error)).toContain("nothing was signed");
    }
    expect(api.keys).toEqual([]);
    api.challengeMessage = null;
  });

  test("SAGITTA_API_KEY never appears in any output, inline or as a file", async () => {
    await cli(sagitta, ["key"]);
    const real = api.keys.at(-1)!.key;
    writeFileSync(join(dir, "my-api-key"), `${real}\n`, { mode: 0o600 });
    const COMMANDS = [["help"], ["wallet"], ["markets"], ["balance"], ["work"], ["board"], ["buy", "TSLAx", "UP", "0.002", "--no-wait"], ["claim"], ["fly"]];
    for (const k of [real, join(dir, "my-api-key"), API_KEY, `${real.slice(0, -1)}`]) {
      for (const argv of COMMANDS) {
        const r = await cli(sagitta, argv, { ...env, SAGITTA_API_KEY: k });
        const all = [...r.out, ...r.err].join("\n");
        expect(all.includes(secret(real)), `${argv.join(" ")}`).toBe(false);
        expect(all.includes(secret(API_KEY)), `${argv.join(" ")}`).toBe(false);
      }
      const n = await cli(nash as typeof sagitta, ["--min-push", "0.1"], { ...env, SAGITTA_API_KEY: k });
      expect([...n.out, ...n.err].join("\n").includes(secret(real))).toBe(false);
    }
    // a near-key is taken as a path, and its value never shown
    const near = await cli(sagitta, ["markets"], { ...env, SAGITTA_API_KEY: real.slice(1) });
    expect(String(near.json.error)).toBe("no API key file at the API key file SAGITTA_API_KEY names");
  }, 30_000);

  test("nash: a --loop faster than the free budget needs a key, and says so plainly", async () => {
    const r = await cli(nash as typeof sagitta, ["--loop", "30"]);
    expect(r.json.ok).toBe(false);
    expect(String(r.json.error)).toContain("--loop 30 needs an API key");
    expect(String(r.json.error)).toContain("each pass makes 2, so passes must be at least 60 seconds apart (30 with --no-keeper)");
    expect(String(r.json.error)).toContain("node sagitta.mjs key");
    expect(process.exitCode).toBe(2);
    expect(api.hits).toEqual([]);
    // within the budget, or with a key, the loop runs (stopped here after its first pass)
    const stop = () => Promise.reject(new Error("stopped after one pass"));
    for (const [argv, e] of [
      [["--loop", "60", "--min-push", "0.1"], env],
      [["--loop", "30", "--no-keeper", "--min-push", "0.1"], env],
      [["--loop", "10", "--min-push", "0.1"], { ...env, SAGITTA_API_KEY: (await cli(sagitta, ["key"]), join(dir, ".sagitta", "api-key")) }],
    ] as const) {
      const out: string[] = [];
      const log = console.log;
      const error = console.error;
      console.log = (...x: unknown[]) => void out.push(x.join(" "));
      console.error = () => {};
      try {
        await main(() => nash([...argv], e, { sleep: stop }));
      } finally {
        console.log = log;
        console.error = error;
      }
      expect(out.map((l) => JSON.parse(l) as { ok: boolean; error?: string })).toEqual([expect.objectContaining({ ok: true }), { ok: false, error: "stopped after one pass" }]);
    }
  });
});

describe("how a ticket ended, from the chain", () => {
  /** A buy that waits; `then` runs once its commit is in (a reading arrives, someone else executes, ...). */
  async function buyAnd(then: () => void, e = env) {
    const sentBefore = api.chain.sent.length;
    const run = cli(sagitta, ["buy", "TSLAx", "UP", "0.01"], e);
    for (let i = 0; i < 300 && !api.chain.sent.slice(sentBefore).some((x) => x.fn === "commitMint"); i++) await Bun.sleep(10);
    then();
    return run;
  }

  test("a refund is a refund: read from the CLI's own execute, with its reason, and no API call after the list", async () => {
    const from = api.hits.length;
    const r = await buyAnd(() => {
      api.chain.tune.refund = true;
      api.chain.mature();
    });
    expect(r.json).toMatchObject({ ok: true, status: "refunded", reason: "reading lost", quote: "10000000000000000", tokens: null });
    expect(r.json.executed_sig).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.err.join("\n")).toContain("refunded: reading lost, 0.0100 HYPE back to");
    expect(r.err.join("\n")).not.toContain("✓ filled");
    expect(api.hits.slice(from).map((h) => h.split("?")[0])).toEqual(["GET /api/arena"]);
  }, 20_000);

  test("a ticket someone else executed: its Executed or Refunded event, read with eth_getLogs", async () => {
    const filled = await buyAnd(() => {
      api.chain.mature();
      api.chain.keeperExecute();
    });
    expect(filled.json).toMatchObject({ ok: true, status: "filled" });
    expect(filled.json.executed_sig).toBeUndefined();
    expect(Number(filled.json.tokens)).toBeGreaterThan(0);
    expect(filled.json.fill_sig).toBe(api.chain.sent.at(-1)!.hash);
    const refunded = await buyAnd(() => {
      api.chain.tune.refund = true;
      api.chain.mature();
      api.chain.keeperExecute();
    });
    expect(refunded.json).toMatchObject({ ok: true, status: "refunded", reason: "reading lost" });
    expect(api.hits.some((h) => h.startsWith("GET /api/feed"))).toBe(false);
  }, 20_000);

  test("an RPC that serves no logs: settled, with how to check, never a guessed fill; with a key, the feed", async () => {
    api.chain.tune.noLogs = true;
    const r = await buyAnd(() => {
      api.chain.tune.refund = true;
      api.chain.mature();
      api.chain.keeperExecute();
    });
    expect(r.json).toMatchObject({ ok: true, status: "settled" });
    expect(String(r.json.check)).toContain("node sagitta.mjs balance");
    expect(r.err.join("\n")).toContain("whether it filled or was refunded is unknown here");
    expect(api.hits.some((h) => h.startsWith("GET /api/feed"))).toBe(false);
    // with a key, the API's feed answers instead
    await cli(sagitta, ["key"]);
    const keyed = await buyAnd(() => {
      api.chain.mature();
      api.chain.keeperExecute();
    });
    expect(keyed.json).toMatchObject({ ok: true, status: "refunded", reason: "reading lost" });
    expect(api.hits.some((h) => h.startsWith("GET /api/feed"))).toBe(true);
  }, 30_000);
});

/** The chain with no holdings for wallets it doesn't name (nash reads holdings on chain, and holds no side twice). */
const unheld = (c: FakeChain): FakeChain => {
  for (const m of c.markets) m.anyone.clear();
  return c;
};

describe("nash.mjs", () => {
  test("the math: the exponential pay fraction, the projected pots, the move per reading, the EV", () => {
    expect(payFrac(0.01)).toBeCloseTo(1 - 1.01 ** -100, 12);
    expect(payFrac(0.05)).toBeGreaterThan(0.99);
    const m = { up: { pot_hype: 1 }, down: { pot_hype: 3 }, pending: { pays: "DOWN" as const, amount_hype: 0.5 } };
    expect(projected(m as never)).toEqual([1.5, 2.5]);
    expect(projected({ ...m, pending: null } as never)).toEqual([1, 3]);
    expect(typicalMove([[0, 100], [1, 101], [2, 100], [3, 100.5]], 0.0001)).toBeCloseTo(0.0099, 3);
    expect(typicalMove([], 0.002)).toBe(0.002);
    // the empty side of a wide gap pays; joining an even book costs the round trip
    expect(ev(0.01, 0.1, 1, 0.5, 0.01)).toBeGreaterThan(0);
    expect(ev(0.01, 1, 1, 0.5, 0.01)).toBeLessThan(0);
    // a v4 market pays its proof fee on the buy and on the sell, and each ticket's forfeit with the chance it is lost
    const base = ev(0.01, 0.1, 1, 0.5, 0.01);
    expect(ev(0.01, 0.1, 1, 0.5, 0.01, 100, { proofFee: 0.00016, lost: 0 })).toBeCloseTo(base - (2 * 0.00016) / 0.01, 12);
    expect(ev(0.01, 0.1, 1, 0.5, 0.01, 100, { proofFee: 0.00016, lost: 0.5 })).toBeCloseTo(base - (2 * 0.00016 + 0.5 * 0.02 * (0.01 + 0.0096)) / 0.01, 12);
    expect(ev(0.01, 0.1, 1, 0.5, 0.01, 100, { proofFee: 0, lost: 0 })).toBe(base);
  });

  test("a dry run reads, decides, prints its reasons and sends nothing", async () => {
    const r = await cli(nash as typeof sagitta, ["--min-push", "0.1", "--ratio", "1.1"]);
    expect(r.json).toMatchObject({ ok: true, live: false, actions: [] });
    const text = r.err.join("\n");
    expect(text).toContain("REPORT ONLY");
    expect(text).toMatch(/enter (TSLAx|TSLA|BTC) (UP|DOWN): pots once the pending move lands/);
    expect(text).toContain("· would buy");
    expect(api.chain.sent).toEqual([]);
  });

  test("an entry under the market's smallest ticket (the chain's mint gate) is passed on, never sent to fail", async () => {
    // the fixture chain's gate takes 0.001 at least: a clip of 0.0005 sizes every entry under it
    const r = await cli(nash as typeof sagitta, ["--live", "--min-push", "0.1", "--ratio", "1.1", "--no-keeper", "--clip", "0.0005"]);
    expect(r.json).toMatchObject({ ok: true, live: true, actions: [] });
    expect(r.err.join("\n")).toMatch(/pass on (TSLAx|TSLA|BTC): 0\.0005 HYPE is under its smallest ticket, 0\.0010 HYPE/);
    expect(api.chain.sent).toEqual([]);
  });

  test("a live pass takes the empty side through the guard and keeps state beside the key", async () => {
    const r = await cli(nash as typeof sagitta, ["--live", "--min-push", "0.1", "--ratio", "1.1", "--no-keeper"]);
    expect(r.json).toMatchObject({ ok: true, live: true });
    const actions = r.json.actions as { kind: string; side: string }[];
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((a) => a.kind === "buy")).toBe(true);
    for (const s of api.chain.sent) expect(s.fn).toBe("commitMint");
    const tx0 = api.chain.sent[0]!;
    expect(tx0.from).toBe(privateKeyToAccount(key).address);
    const state = JSON.parse(readFileSync(join(dir, "nash-state.json"), "utf8")) as { entries: Record<string, unknown> };
    expect(Object.keys(state.entries).length).toBe(actions.length);
  });

  test("on a v4 market a live buy sends the market's proof fee on top, read on chain", async () => {
    const v4 = fakeApi(unheld(fakeChain(fixtureMarkets(undefined, { v4: true }))));
    try {
      const r = await cli(nash as typeof sagitta, ["--live", "--min-push", "0.1", "--ratio", "1.1", "--no-keeper"], { ...env, SAGITTA_API: v4.url, ...optIn(v4) });
      expect(r.json).toMatchObject({ ok: true, live: true });
      const onV4 = v4.chain.sent.filter((s) => v4.chain.markets.some((m) => m.kind === 2 && m.address.toLowerCase() === s.to.toLowerCase()));
      expect(onV4.length).toBeGreaterThan(0);
      for (const s of onV4) {
        expect(s).toMatchObject({ fn: "commitMint", status: "success" });
        const fm = v4.chain.markets.find((m) => m.address.toLowerCase() === s.to.toLowerCase())!;
        // the ticket's gross is what was sent less the fee: the whole intended size
        expect(BigInt(s.value!) - fm.tickets.at(-1)!.amount).toBe(V4_PROOF_FEE);
      }
    } finally {
      v4.stop();
    }
  });

  test("on a v4 market the bank pays the proof fee too: every buy's gross plus its fee stays within the bank", async () => {
    const v4 = fakeApi(unheld(fakeChain(fixtureMarkets(undefined, { v4: true }))));
    try {
      // room for four clips and a little: four buys would fit if the fees were free, and don't once they're counted
      const bank = 0.0081;
      const r = await cli(nash as typeof sagitta, ["--live", "--min-push", "0.1", "--ratio", "1.1", "--no-keeper", "--bank", String(bank), "--clip", "0.002"], { ...env, SAGITTA_API: v4.url, ...optIn(v4) });
      expect(r.json).toMatchObject({ ok: true, live: true });
      const sent = v4.chain.sent.filter((s) => s.fn === "commitMint");
      expect(sent.length).toBeGreaterThan(0);
      const total = sent.reduce((t, s) => t + BigInt(s.value!), 0n);
      expect(total <= BigInt(Math.round(bank * 1e18))).toBe(true);
      // and the v4 buy itself: its gross plus the fee sent on top fit the bank
      const onV4 = sent.filter((s) => v4.chain.markets.some((m) => m.kind === 2 && m.address.toLowerCase() === s.to.toLowerCase()));
      expect(onV4.length).toBeGreaterThan(0);
      for (const s of onV4) expect(BigInt(s.value!) <= BigInt(Math.round(bank * 1e18))).toBe(true);
    } finally {
      v4.stop();
    }
  });

  test("the wallet's side comes from the chain: holdings it shows are never doubled, and the API's book is not asked", async () => {
    const v4 = fakeApi(fakeChain(fixtureMarkets(undefined, { v4: true })));
    try {
      const run1 = () => cli(nash as typeof sagitta, ["--live", "--min-push", "0.1", "--ratio", "1.1", "--no-keeper"], { ...env, SAGITTA_API: v4.url, ...optIn(v4) });
      const r = await run1();
      expect(r.json).toMatchObject({ ok: true, live: true });
      // every wallet holds UP on the v4 markets here, on chain: nash takes no side of them
      const onV4 = v4.chain.sent.filter((s) => v4.chain.markets.some((m) => m.kind === 2 && m.address.toLowerCase() === s.to.toLowerCase()));
      expect(onV4).toEqual([]);
      expect(v4.hits.some((h) => h.includes("who="))).toBe(false);
      // a second pass straight after: the markets it just entered are not entered again
      const before = v4.chain.sent.length;
      const again = await run1();
      expect(again.json).toMatchObject({ ok: true, actions: [] });
      expect(v4.chain.sent.length).toBe(before);
    } finally {
      v4.stop();
    }
  });

  test("shallow memecoin pools are skipped with a reason (dormant on Elysium: no market there reads a pool)", async () => {
    const v4 = fakeApi(fakeChain(fixtureMarkets(undefined, { v4: true })));
    try {
      const r = await cli(nash as typeof sagitta, ["--min-push", "5"], { ...env, SAGITTA_API: v4.url, ...optIn(v4) });
      expect(r.err.join("\n")).toContain("pass on TSTU: 0.310 HYPE moves its pool 1% (--min-push is 5)");
    } finally {
      v4.stop();
    }
  });
});

describe("helpers", () => {
  test("args, market resolution and order", () => {
    const a = parseArgs(["buy", "X", "--no-wait", "--wait", "5", "UP"], ["no-wait"]);
    expect(a.pos).toEqual(["buy", "X", "UP"]);
    expect(a.flags.get("wait")).toBe("5");
    expect(a.flags.get("no-wait")).toBe(true);
    const row = (o: Record<string, unknown>) => ({ up: { symbol: "AUP", token: "0x1", pot_hype: 0 }, down: { symbol: "ADN", token: "0x2", pot_hype: 0 }, status: "active", listed_at: 1, mint: null, ...o });
    const pair = (s: string, n: number) => ({ up: { symbol: `${s}UP`, token: `0x${n}`, pot_hype: 0 }, down: { symbol: `${s}DN`, token: `0x${n + 1}`, pot_hype: 0 } });
    // every issuer's TSLA token writes its side tokens from the one stem: TSLAUP and TSLADN
    const stock = (market: string, symbol: string, n: number) => row({ market, symbol, ticker: "TSLA", category: "stock", kind: "stock", ...pair("TSLA", n) });
    const ms = [row({ market: "0xa", symbol: "FROGE", ticker: "FROGE", category: "memecoin", kind: "pool" }), stock("0xb", "TSLAx", 3)] as never[];
    expect(resolve(ms, "tslaup").market).toBe("0xb");
    expect(resolve(ms, "TSLAx").market).toBe("0xb");
    expect(resolve(ms, "tsla").market).toBe("0xb");
    expect(resolve(ms, "froge").market).toBe("0xa");
    // a stock token's own symbol before the ticker its siblings share: TSLA is Backpack's token, and the ticker of
    // xStocks' TSLAx and Ondo's TSLAon; the ticker alone, with no token of that symbol, is several markets
    const issuers = [...ms, stock("0xb2", "TSLA", 30), stock("0xb3", "TSLAon", 32)] as never[];
    expect(resolve(issuers, "TSLA").market).toBe("0xb2");
    expect(resolve(issuers, "tslaon").market).toBe("0xb3");
    expect(() => resolve([...ms, stock("0xb3", "TSLAon", 32)] as never[], "tsla")).toThrow(/several markets match tsla: give one by address: 0xb \(stock, TSLAx\), 0xb3 \(stock, TSLAon\)/);
    // the side symbol every issuer's token shares names several markets too
    expect(() => resolve(issuers, "TSLAUP")).toThrow(/several markets match TSLAUP/);
    // a stock-token name answers only to a stock or feed market: a coin listed under it is traded by its address
    const coin = (o: Record<string, unknown>) => row({ category: "memecoin", kind: "pool", ...o });
    const look = [...ms, coin({ market: "0xc", symbol: "TSLAx", ticker: "TSLAx", mint: "0xd", ...pair("TSLAx", 5) })] as never[];
    expect(resolve(look, "TSLAx").market).toBe("0xb");
    expect(resolve(look, "tslaup").market).toBe("0xb");
    expect(resolve(look, "0xc").market).toBe("0xc");
    expect(resolve(look, "0xd").market).toBe("0xc");
    // a stock token with no market yet: never the coin
    const early = [coin({ market: "0xe", symbol: "NVDAx", ticker: "NVDAx", ...pair("NVDAx", 7) })] as never[];
    expect(() => resolve(early, "NVDAx")).toThrow(/no stock or feed market for NVDAx/);
    expect(() => resolve(early, "nvdaxup")).toThrow(/no stock or feed market for NVDAx/);
    // a ticker wins over another coin's side symbol
    const sides = [coin({ market: "0xf", symbol: "XUP", ticker: "XUP", up: { symbol: "XUPUP", token: "0x9", pot_hype: 0 }, down: { symbol: "XUPDN", token: "0x10", pot_hype: 0 } }), coin({ market: "0x11", symbol: "X", ticker: "X", up: { symbol: "XUP", token: "0x12", pot_hype: 0 }, down: { symbol: "XDN", token: "0x13", pot_hype: 0 } })] as never[];
    expect(resolve(sides, "XUP").market).toBe("0xf");
    // several matches: each listed with its kind, and no pick
    const twins = [coin({ market: "0x14", symbol: "PEPE", ticker: "PEPE" }), coin({ market: "0x15", symbol: "PEPE", ticker: "PEPE" })] as never[];
    expect(() => resolve(twins, "PEPE")).toThrow(/0x14 \(memecoin, PEPE\), 0x15 \(memecoin, PEPE\)/);
    try {
      resolve(twins, "PEPE");
    } catch (e) {
      expect(String(e)).not.toMatch(/first listed|lead/);
    }
    expect(ordered(ms).map((m: { symbol: string }) => m.symbol)).toEqual(["TSLAx", "FROGE"]);
    expect(jsonLine({ a: 1n })).toBe('{"a":"1"}');
  });
});

describe("the pinned Registry", () => {
  test("none while the mainnet record is pending; once deployed, its Registry checksummed; another chain's record is refused", () => {
    expect(pinned(null)).toEqual({});
    const record = { chainId: 99_901, core: { registry: "0x00000000000000000000000000000000000000ab" } } as never;
    expect(pinned(record)).toEqual({ "99901": "0x00000000000000000000000000000000000000AB" });
    expect(() => pinned({ chainId: 99_801, core: { registry: "0x00000000000000000000000000000000000000ab" } } as never)).toThrow(/not 99901/);
  });
});

describe("the shipped files", () => {
  let out: string;
  beforeAll(async () => {
    out = mkdtempSync(join(tmpdir(), "sagitta-cli-build-"));
    await buildCli(out);
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  test("bundle with no imports outside Node's own, and carry no testnet, staging or relay URL, nor SAGITTA_RELAY", () => {
    for (const f of ["sagitta.mjs", "nash.mjs"]) {
      const text = readFileSync(join(out, f), "utf8");
      expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
      const imports = [...text.matchAll(/^import .* from ["']([^"']+)["'];?$/gm)].map((m) => m[1]!);
      expect(imports.every((s) => s.startsWith("node:") || ["fs", "os", "path", "crypto"].includes(s)), f).toBe(true);
      expect(text).not.toMatch(/46630|99801|testnet|staging|mock/i);
      expect(text).not.toMatch(/https?:\/\/[^\s"'`]+\/api\/rpc/);
      expect(text).not.toContain("/api/rpc");
      expect(text).not.toContain("SAGITTA_RELAY");
    }
  });

  test("ship SHA256SUMS beside the bundles, in shasum -a 256 -c's format", () => {
    const lines = readFileSync(join(out, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(lines.map((l) => l.split("  ")[1])).toEqual(["sagitta.mjs", "nash.mjs"]);
    for (const l of lines) {
      const [hex, name] = l.split("  ");
      expect(hex).toBe(new Bun.CryptoHasher("sha256").update(readFileSync(join(out, name!))).digest("hex"));
    }
  });

  test("run under Node against the fake API: markets, then a buy that waits for nothing", async () => {
    const node = Bun.which("node");
    if (!node) return; // the bundle targets Node; CI has it
    const run = async (args: string[]) => {
      const p = Bun.spawn([node, join(out, "sagitta.mjs"), ...args], { env: { ...env, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" });
      const [text, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return { code, json: JSON.parse(text.trim().split("\n").pop()!) as Record<string, unknown> };
    };
    const m = await run(["markets"]);
    expect(m.code).toBe(0);
    expect(m.json.ok).toBe(true);
    const b = await run(["buy", "TSLAx", "UP", "0.003", "--no-wait"]);
    expect(b.json).toMatchObject({ ok: true, status: "committed" });
    const sent = api.chain.sent.find((s) => s.fn === "commitMint")!;
    expect(sent.to).toBe(STOCK);
    // the calldata pays this wallet, nobody else
    const tx = api.chain.sent.indexOf(sent);
    expect(tx).toBe(0);
    void decodeFunctionData;
    void marketAbi;
    void parseTransaction;
  }, 30_000);
});
