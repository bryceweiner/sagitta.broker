// The relay on a local node: a SignerSet and a RelayedFeed deployed on anvil from forge's artifacts (contracts/out: run
// `forge build` in contracts/ first), a stock round signed by the signer service from a recorded Jupiter answer over its
// live Elysium reads (the feed's owner, source and rounds, Elysium's clock), posted by the keeper's address, and read
// back from the feed: its Chainlink surface and its stored ref. Two signers on the same recorded answer sign the same
// bytes. Skipped where anvil or the artifacts are missing (nothing here reaches a network but 127.0.0.1). The ticket
// fill on the whole deploy, through the box's relay and execute, is relay-fill-anvil.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOL_STOCK_TOKENS, STOCK_ISSUERS } from "@sagitta/config/solana";
import { packSignatures, postDigest, priceAnswer, relayedFeedAbi, roundIdOf, signerSetAbi, sourceOf } from "@sagitta/sdk";
import type { Subprocess } from "bun";
import { type Abi, type Address, createPublicClient, createWalletClient, defineChain, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { openDatabase } from "../src/db/sqlite";
import { silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import type { BoundRpc as SolanaRpc } from "../src/rpc/solana";
import type { IssuerReader } from "../src/signer/actions";
import { liveElysiumReads } from "../src/signer/chain";
import { FeedSampler } from "../src/signer/chainlink";
import { ClockGate, elysiumTipTime } from "../src/signer/clock";
import { sampleOf, StockSampler } from "../src/signer/jupiter";
import { AuditLog, SignerService } from "../src/signer/service";
import { spec } from "./fakes";

const OUT = join(import.meta.dir, "..", "..", "..", "contracts", "out");
const ARTIFACTS = { set: join(OUT, "SignerSet.sol", "SignerSet.json"), feed: join(OUT, "RelayedFeed.sol", "RelayedFeed.json") };
const available = Bun.which("anvil") !== null && existsSync(ARTIFACTS.set) && existsSync(ARTIFACTS.feed);
// CI's local-node job sets ELYSIUM_LOCAL_NODE=1: there a missing anvil or artifact fails instead of skipping
if (process.env.ELYSIUM_LOCAL_NODE === "1" && !available) throw new Error("ELYSIUM_LOCAL_NODE=1, but anvil or forge's artifacts (contracts/out) are missing");

// anvil's public development accounts: throwaway keys everyone knows
const DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const POSTER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const THIEF_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
const CHAIN_ID = 99_801;
const TOKEN = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks" && t.ticker === "AAPL")!;
/** A minimal contract with code (it returns 42), standing in for the timelock the SignerSet requires to have code. */
const STUB_INIT: Hex = "0x600a600c600039600a6000f3602a60005260206000f3";

const artifact = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };

describe.skipIf(!available)("the relay on a local node", () => {
  let anvil: Subprocess | null = null;
  let url = "";
  const dirs: string[] = [];

  beforeAll(async () => {
    for (let attempt = 0; attempt < 3 && !url; attempt++) {
      const port = 20_000 + Math.floor(Math.random() * 20_000);
      const p = Bun.spawn(["anvil", "--port", String(port), "--chain-id", String(CHAIN_ID), "--block-time", "1", "--silent"], { stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 100; i++) {
        const ok = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }).then(
          (r) => r.ok,
          () => false,
        );
        if (ok) {
          anvil = p;
          url = `http://127.0.0.1:${port}`;
          break;
        }
        if (p.exitCode !== null) break;
        await Bun.sleep(100);
      }
      if (!url) p.kill();
    }
    if (!url) throw new Error("anvil did not start");
  });

  afterAll(() => {
    anvil?.kill();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("a SignerSet and its RelayedFeed from forge's artifacts; a signed round lands and the feed returns it", async () => {
    const chain = defineChain({ id: CHAIN_ID, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
    const pub = createPublicClient({ chain, transport: http(url) });
    const deployer = createWalletClient({ account: privateKeyToAccount(DEPLOYER_KEY), chain, transport: http(url) });
    const poster = createWalletClient({ account: privateKeyToAccount(POSTER_KEY), chain, transport: http(url) });
    const signerKey = privateKeyToAccount(SIGNER_KEY);
    const mined = async (hash: Hex) => {
      const r = await pub.waitForTransactionReceipt({ hash, pollingInterval: 100 });
      expect(r.status).toBe("success");
      return r;
    };

    // the contracts, from forge's artifacts
    const stub = (await mined(await deployer.sendTransaction({ data: STUB_INIT }))).contractAddress!;
    const setArt = artifact(ARTIFACTS.set);
    const set = (await mined(await deployer.deployContract({ abi: setArt.abi, bytecode: setArt.bytecode.object, args: [stub, deployer.account.address, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", [signerKey.address], 1n] }))).contractAddress!;
    const source = sourceOf(TOKEN.mint);
    const description = `${TOKEN.symbol} / USD`;
    const feed = (await pub.readContract({ address: set, abi: signerSetAbi, functionName: "predictFeed", args: [source, 18, description] })) as Address;
    await mined(await deployer.writeContract({ address: set, abi: signerSetAbi, functionName: "deployFeed", args: [source, 18, description] }));
    // the feed's code is the artifact's runtime, owned by the set
    expect(((await pub.getCode({ address: feed })) ?? "0x").length).toBeGreaterThan(2);
    expect(String(await pub.readContract({ address: feed, abi: relayedFeedAbi, functionName: "owner" })).toLowerCase()).toBe(set.toLowerCase());

    // a recorded Jupiter answer for the token, observed two seconds before Elysium's newest block
    const rpc = bindRpc(new RpcClient([spec("anvil", url)], { userAgent: "t", log: silentLogger, probeIntervalMs: 0 }), "keeper");
    const tip = await elysiumTipTime(rpc)();
    const blockId = 470_123_456n;
    const observedAt = tip - 2;
    const recorded = `{"usdPrice":229.13,"blockId":${blockId},"decimals":8,"liquidity":812345.25,"scaledUiConfig":{"multiplier":1.00327,"usdPricePrescaled":228.383221}}`;
    const issuer: IssuerReader = {
      state: async () => ({ supply: 1_000_000n, scaled: null, mintAuthority: STOCK_ISSUERS.xstocks.mintAuthority, freezeAuthority: null, permanentDelegate: null }),
      blockTime: async (slot) => {
        if (slot !== blockId) throw new Error(`no recorded block time for ${slot}`);
        return observedAt;
      },
      ledger: async () => Promise.reject(new Error("not recorded")),
    };
    const signerOf = () => {
      const dir = mkdtempSync(join(tmpdir(), "sagitta-anvil-signer-"));
      dirs.push(dir);
      const db = openDatabase(join(dir, "signer.sqlite"));
      const sampler = new StockSampler({ key: null, tracked: () => [], fetch: async () => new Response("{}") });
      return { db, sampler, service: (s: StockSampler) => new SignerService({ key: signerKey, chainId: CHAIN_ID, signerSet: set, reads: liveElysiumReads({ rpc, chain, markets: null }), sampler: s, feeds: new FeedSampler({ rpc: {} as SolanaRpc, tracked: () => [] }), audit: new AuditLog(db), posters: [poster.account.address], role: "primary", issuer, clock: new ClockGate({ solana: async () => Math.floor(Date.now() / 1000), elysium: elysiumTipTime(rpc) }) }) };
    };
    const sign = async () => {
      const s = signerOf();
      s.sampler.add((await sampleOf(TOKEN.mint, recorded, Date.now()))!);
      const r = await s.service(s.sampler).stock({ kind: "stock", feed, poster: poster.account.address });
      s.db.close();
      return r;
    };
    // two signers on the same recorded answer: the same bytes
    const [a, b] = [await sign(), await sign()];
    expect(a.refused).toEqual([]);
    expect(a.signature).not.toBeNull();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.round).toEqual({ answer: priceAnswer("228.383221")!.toString(), observedAt, ref: blockId.toString(), flags: 0 });

    // the keeper posts it, and the feed returns it
    const round = a.round!;
    const sigs = packSignatures([{ signer: signerKey.address, signature: a.signature as Hex }]);
    const landed = await mined(await poster.writeContract({ address: feed, abi: relayedFeedAbi, functionName: "post", args: [BigInt(round.answer), round.observedAt, BigInt(round.ref), round.flags, sigs] }));
    const [id, answer, startedAt, updatedAt, flags] = (await pub.readContract({ address: feed, abi: relayedFeedAbi, functionName: "latestRoundData" })) as readonly [bigint, bigint, bigint, bigint, bigint];
    expect({ id, answer, startedAt, flags }).toEqual({ id: roundIdOf(1n), answer: BigInt(round.answer), startedAt: BigInt(observedAt), flags: 0n });
    expect(updatedAt).toBe((await pub.getBlock({ blockNumber: landed.blockNumber })).timestamp);
    // the signer's own reads see it, its ref from the round's storage word
    const latest = (await liveElysiumReads({ rpc, chain, markets: null }).feed(feed)).latest;
    expect(latest).toMatchObject({ n: 1n, answer: BigInt(round.answer), observedAt, ref: blockId, flags: 0 });
    // a signature names its poster: a next round signed for the keeper is refused from another funded account (by the
    // signer set's check) and lands from the keeper
    const thief = privateKeyToAccount(THIEF_KEY);
    const next = { answer: BigInt(round.answer) + 1n, observedAt: await elysiumTipTime(rpc)(), ref: BigInt(round.ref) + 1n, flags: 0 };
    const nextSigs = packSignatures([{ signer: signerKey.address, signature: await signerKey.sign({ hash: postDigest({ feed, chainId: CHAIN_ID, ...next, poster: poster.account.address }) }) }]);
    const args = [next.answer, next.observedAt, next.ref, next.flags, nextSigs] as const;
    const withErrors = [...relayedFeedAbi, ...signerSetAbi.filter((x) => x.type === "error")];
    expect(await pub.getBalance({ address: thief.address })).toBeGreaterThan(0n);
    await expect(pub.simulateContract({ account: thief, address: feed, abi: withErrors, functionName: "post", args })).rejects.toThrow(/BadSignatures/);
    await mined(await poster.writeContract({ address: feed, abi: relayedFeedAbi, functionName: "post", args }));
    const [id2, answer2] = (await pub.readContract({ address: feed, abi: relayedFeedAbi, functionName: "latestRoundData" })) as readonly [bigint, bigint, bigint, bigint, bigint];
    expect({ id2, answer2 }).toEqual({ id2: roundIdOf(2n), answer2: next.answer });
  }, 60_000);
});
