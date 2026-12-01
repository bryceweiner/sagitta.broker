// Governance alerts (src/keeper/governance.ts): each timelock and Safe event in words, the critical ones as errors, and
// the cursor that reads each log once. Logs are built with viem's encoders; nothing calls out. A scheduled listable
// setFeed is checked by feed identity: the deployment's SignerSet's own feed for a listed source, with its class and stem.

import { describe, expect, test } from "bun:test";
import { stockEntry, type RelayedFeedReading } from "@sagitta/config/feed-identity";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { registryAbi, relayedFeedAbi, short, signerSetAbi, timelockAbi } from "@sagitta/sdk";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, getAddress, keccak256, padHex, parseAbi, toHex, type Address, type Hex } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { formatAlert } from "../src/alerts/format";
import { AlertNames } from "../src/alerts/names";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { describeCall, describeLog, governanceChore, governanceFeeds, openOperations, type FeedContext, type ProxyIdentity } from "../src/keeper/governance";
import type { ChoreContext } from "../src/keeper/loop";
import { createLogger } from "../src/log";
import { UpstreamsFailed } from "../src/rpc/errors";
import type { BoundRpc, RpcLog } from "../src/rpc/logs";
import { captureLog } from "./fakes";

const O = {
  timelock: getAddress("0x00000000000000000000000000000000000000a1"),
  safe: getAddress("0x00000000000000000000000000000000000000a2"),
  registry: getAddress("0x00000000000000000000000000000000000000a3"),
  burnVault: getAddress("0x00000000000000000000000000000000000000a4"),
};
const ZERO32 = padHex("0x", { size: 32 });

function scheduled(target: Address, data: Hex, block = 10): RpcLog {
  const topics = encodeEventTopics({ abi: timelockAbi, eventName: "CallScheduled", args: { id: padHex("0x01", { size: 32 }), index: 0n } }) as Hex[];
  const body = encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }, { type: "bytes32" }, { type: "uint256" }], [target, 0n, data, ZERO32, 259_200n]);
  return { address: O.timelock, topics, data: body, blockNumber: `0x${block.toString(16)}`, blockHash: ZERO32, logIndex: "0x0", transactionHash: ZERO32, transactionIndex: "0x0" };
}
const stem = (t: string) => padHex(toHex(t), { size: 12, dir: "right" });
/** The deployment's SignerSet, and xStocks' TSLAx relayed by its feed at FEED (stem TSLA, Equity24x5). */
const SET = getAddress("0x00000000000000000000000000000000005e7005");
const FEED = getAddress("0x0000000000000000000000000000000000fee0d1");
const TSLAX = stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!);
const feed = (proxy: Address, cls = 1, symbol = "TSLA") =>
  encodeFunctionData({ abi: registryAbi, functionName: "setFeed", args: [padHex(proxy, { size: 32 }), { proxy, feedClass: cls, listable: true, symbol: stem(symbol) }] });
const WITH_SET = { ...O, signerSet: SET };
/** Feed context: `facts` per feed, checked against the deployment's SignerSet (SET unless given). */
function ctx(facts: Record<string, ProxyIdentity>, signerSet: Address | null = SET): FeedContext {
  return { signerSet, facts: new Map(Object.entries(facts).map(([k, v]) => [k.toLowerCase(), v])) };
}
/** What the signer set's own TSLAx feed reports. */
const genuine = (o: Partial<RelayedFeedReading> = {}): ProxyIdentity => ({ code: true, owner: SET, source: TSLAX.source, decimals: 18, description: "TSLAx / USD", predicted: FEED, ...o });

describe("governance alerts", () => {
  test("a scheduled setFeed is a warning only when it names the signer set's own feed for a listed source, with its class and stem", () => {
    const ok = ctx({ [FEED]: genuine() });
    expect(describeLog(WITH_SET, scheduled(O.registry, feed(FEED)), ok)).toMatchObject({ critical: false });
    const doubt = (c: FeedContext, re: RegExp, data = feed(FEED)) => {
      const line = describeLog(WITH_SET, scheduled(O.registry, data), c)!;
      expect(line.critical).toBe(true);
      expect(line.text).toMatch(re);
      expect(line.text).toMatch(/not the signer set's own feed for a listed source/);
    };
    doubt(ctx({ [FEED]: genuine({ predicted: getAddress("0x0000000000000000000000000000000000000bad") }) }), /is not the signer set's feed for TSLAx/);
    doubt(ctx({ [FEED]: genuine({ owner: O.safe }) }), /owner\(\) is .* not the deployment's signer set/);
    doubt(ctx({ [FEED]: genuine({ description: "TSLA / USD" }) }), /description\(\) is "TSLA \/ USD", not "TSLAx \/ USD"/);
    doubt(ctx({ [FEED]: genuine({ decimals: 8 }) }), /decimals\(\) is 8/);
    doubt(ctx({ [FEED]: genuine({ code: false }) }), /no contract at/);
    doubt(ctx({ [FEED]: genuine({ source: `0x${"ab".repeat(32)}` }) }), /neither a token of the stock list nor one of the 13 Chainlink feeds/);
    doubt(ok, /TSLAx lists in the Equity24x5 \(1\) class, not Crypto \(0\)/, feed(FEED, 0));
    doubt(ok, /TSLAx lists with the stem TSLA, not TSLAX/, feed(FEED, 1, "TSLAX"));
    doubt(ctx({}), /its feed could not be read/);
    doubt(ctx({ [FEED]: genuine() }, null), /knows no signer set/);
    const line = describeLog(WITH_SET, scheduled(O.registry, feed(FEED)), ok)!;
    expect(line.text).toContain("Anyone can execute it after 72 h");
    expect(line.level).toBe("warn");
    expect(line.alert.headline).toBe("the timelock scheduled setFeed");
  });

  test("every scheduled SignerSet change is critical, told in words; a setFeed switching a feed off needs no identity", () => {
    const none = ctx({});
    const signer = getAddress("0x00000000000000000000000000000000005191e2");
    const call = (functionName: "addSigner" | "removeSigner" | "setGuardian" | "setSentinel", arg: Address) => encodeFunctionData({ abi: signerSetAbi, functionName, args: [arg] });
    const cases: [Hex, RegExp][] = [
      [call("addSigner", signer), /adds 0x00000000000000000000000000000000005191E2 as a price signer/],
      [call("removeSigner", signer), /removes 0x00000000000000000000000000000000005191E2 as a price signer/],
      [encodeFunctionData({ abi: signerSetAbi, functionName: "setThreshold", args: [2n] }), /signatures each round needs to 2/],
      [call("setGuardian", signer), /the guardian, which can remove a signer and pause mints at once/],
      [call("setSentinel", signer), /the sentinel, the hot key the watchdog fires/],
    ];
    for (const [data, re] of cases) {
      const c = describeCall(WITH_SET, SET, data, none);
      expect(c.critical).toBe(true);
      expect(c.text).toStartWith("SignerSet.");
      expect(c.note).toMatch(re);
      expect(c.effect).toContain("who signs the markets' prices");
    }
    // its pause shares the Registry's selector: named by the record, it still reads as the SignerSet's
    const pause = encodeFunctionData({ abi: signerSetAbi, functionName: "pause", args: [2, ZERO32] });
    expect(describeCall(WITH_SET, SET, pause, none, new AlertNames({ network: "mainnet", watch: { ...O }, signerSet: SET }))).toMatchObject({ critical: true, fn: "pause" });
    // without a signer set known, a call to it is outside the governed contracts: critical as well
    expect(describeCall(O, SET, call("addSigner", signer), none).critical).toBe(true);
    // a setFeed that switches a feed off is never checked for identity
    const off = encodeFunctionData({ abi: registryAbi, functionName: "setFeed", args: [padHex(FEED, { size: 32 }), { proxy: FEED, feedClass: 1, listable: false, symbol: stem("TSLA") }] });
    expect(describeCall(WITH_SET, O.registry, off, none)).toMatchObject({ critical: false, fn: "setFeed" });
  });

  test("on Elysium a Registry.setGuardian is critical unless it names the SignerSet; addVersion and setFeedOwner say this line's words", () => {
    const none = ctx({});
    const reg = (functionName: "setGuardian" | "addVersion" | "setFeedOwner", arg: Address) => encodeFunctionData({ abi: registryAbi, functionName, args: [arg] });
    const ZERO = getAddress("0x0000000000000000000000000000000000000000");
    const other = getAddress("0x0000000000000000000000000000000000000bad");
    // the SignerSet itself, the guardian the deploy set: a plain warning
    const back = describeCall(WITH_SET, O.registry, reg("setGuardian", SET), none);
    expect(back).toMatchObject({ critical: false, fn: "setGuardian" });
    expect(back.note).toContain("the Registry's guardian since the deploy");
    expect(back.effect).toBe("Once it runs, the sentinel and the Ledger guardian can pause new mints at once, through the SignerSet.");
    // anyone else, or no one: the sentinel's and the Ledger's instant pauses both revert, so it pages
    for (const [who, words] of [
      [other, `gives it to ${other}`],
      [ZERO, "leaves the Registry with no guardian"],
    ] as const) {
      const c = describeCall(WITH_SET, O.registry, reg("setGuardian", who), none);
      expect(c.critical).toBe(true);
      expect(c.note).toContain(`It takes the Registry's guardian role from the SignerSet ${short(SET)} and ${words}.`);
      expect(c.note).toContain("so once it runs every one of them reverts");
      expect(c.effect).toStartWith("Once it runs, neither the sentinel nor the Ledger guardian can pause new mints");
      const line = describeLog(WITH_SET, scheduled(O.registry, reg("setGuardian", who)), none)!;
      expect(line).toMatchObject({ level: "error", critical: true });
      expect(line.alert.headline).toBe("check a scheduled timelock operation: setGuardian");
      expect(line.alert.todo).toContain("safe.ts cancel --chain");
    }
    // executed: the effect as it stands from then on
    const ranTopics = encodeEventTopics({ abi: timelockAbi, eventName: "CallExecuted", args: { id: padHex("0x01", { size: 32 }), index: 0n } }) as Hex[];
    const ranData = encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], [O.registry, 0n, reg("setGuardian", ZERO)]);
    const ran = describeLog(WITH_SET, { ...scheduled(O.registry, "0x"), topics: ranTopics, data: ranData }, none)!;
    expect(ran.level).toBe("info");
    expect(ran.alert.users).toBe("From now, neither the sentinel nor the Ledger guardian can pause new mints: only the timelock can, after its delay; open positions keep their exits.");
    // off Elysium (no SignerSet: the Robinhood Chain line's tests) the guardian is a key of its own, as before
    expect(describeCall(O, O.registry, reg("setGuardian", other), none)).toMatchObject({ critical: false, effect: "Once it runs, a new guardian can pause markets." });
    // addVersion: a factory the record does not name, with no V4MarketFactory and no coins in its words
    const v = describeCall(WITH_SET, O.registry, reg("addVersion", other), none);
    expect(v.critical).toBe(true);
    expect(v.note).toContain("It adds a market factory the deployment record does not name.");
    expect(v.note).not.toContain("V4MarketFactory");
    expect(v.effect).toBe("Once it runs, markets can be listed through that factory on any listable feed; markets already listed keep their own code.");
    // setFeedOwner: on Elysium the SignerSet owns every relayed feed
    const owner = describeCall(WITH_SET, O.registry, reg("setFeedOwner", other), none);
    expect(owner.critical).toBe(true);
    expect(owner.effect).toContain("not the SignerSet, which owns every relayed feed: new listings and relistings revert");
    expect(owner.effect).not.toContain("Chainlink");
    expect(describeCall(WITH_SET, O.registry, reg("setFeedOwner", SET), none).effect).toBe("Once it runs, the Registry still lists only feeds the SignerSet owns: nothing changes for users.");
    expect(describeCall(O, O.registry, reg("setFeedOwner", other), none).effect).toBe("Once it runs, the Registry accepts feeds owned by a new Chainlink owner.");
  });

  test("an operation on the timelock itself, a call outside Sagitta, setToken and role changes are critical", () => {
    const none = ctx({});
    const grant = encodeFunctionData({ abi: timelockAbi, functionName: "grantRole", args: [ZERO32, O.safe] });
    expect(describeCall(O, O.timelock, grant, none).critical).toBe(true);
    expect(describeCall(O, getAddress("0x00000000000000000000000000000000000000ff"), "0x12345678", none).critical).toBe(true);
    const block = encodeFunctionData({ abi: registryAbi, functionName: "blockCoin", args: [O.safe] });
    expect(describeCall(O, O.registry, block, none)).toMatchObject({ critical: false, text: `Registry.blockCoin(token governance Safe ${short(O.safe)})` });
    const role = encodeEventTopics({ abi: timelockAbi, eventName: "RoleGranted", args: { role: ZERO32, account: O.safe, sender: O.timelock } }) as Hex[];
    const l = { ...scheduled(O.registry, block), topics: role, data: "0x" as Hex };
    expect(describeLog(O, l, none)).toMatchObject({ critical: true });
    const module = encodeEventTopics({ abi: parseAbi(["event EnabledModule(address indexed module)"]), eventName: "EnabledModule", args: { module: O.burnVault } }) as Hex[];
    expect(describeLog(O, { ...l, address: O.safe, topics: module }, none)!.text).toContain("EnabledModule");
  });

  test("the timelock's constructor grants and first delay are an FYI; any other role or delay change pages", () => {
    const none = ctx({});
    const at = (eventName: "RoleGranted" | "RoleRevoked", role: Hex, account: Address) =>
      describeLog(O, { ...scheduled(O.registry, "0x"), topics: encodeEventTopics({ abi: timelockAbi, eventName, args: { role, account, sender: O.timelock } }) as Hex[], data: "0x" as Hex }, none)!;
    const PROPOSER = keccak256(toHex("PROPOSER_ROLE"));
    const EXECUTOR = keccak256(toHex("EXECUTOR_ROLE"));
    const CANCELLER = keccak256(toHex("CANCELLER_ROLE"));
    const ZERO = getAddress("0x0000000000000000000000000000000000000000");
    const other = getAddress("0x00000000000000000000000000000000000000ff");
    // the deploy: admin to the timelock itself, proposer and canceller to the Safe, executor to anyone
    for (const [role, account] of [[ZERO32, O.timelock], [PROPOSER, O.safe], [CANCELLER, O.safe], [EXECUTOR, ZERO]] as const) {
      const line = at("RoleGranted", role, account);
      expect(line).toMatchObject({ level: "info", critical: false });
      expect(formatAlert("fyi", line.alert)).toStartWith("FYI: the timelock granted the ");
      expect(line.text).toContain(", as deployed");
    }
    // anything else pages
    for (const [role, account] of [[ZERO32, O.safe], [PROPOSER, other], [CANCELLER, ZERO], [EXECUTOR, O.safe], [PROPOSER, ZERO]] as const) {
      expect(at("RoleGranted", role, account)).toMatchObject({ level: "error", critical: true });
    }
    expect(at("RoleRevoked", ZERO32, O.timelock)).toMatchObject({ level: "error", critical: true });
    // the delay: 0 to 72 h is the constructor; any later change pages
    const delay = (oldDuration: bigint, newDuration: bigint) =>
      describeLog(O, { ...scheduled(O.registry, "0x"), topics: encodeEventTopics({ abi: timelockAbi, eventName: "MinDelayChange" }) as Hex[], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [oldDuration, newDuration]) }, none)!;
    expect(delay(0n, 259_200n)).toMatchObject({ level: "info", critical: false });
    expect(delay(0n, 259_200n).alert.headline).toBe("the timelock's delay was set to 72 h at the deploy");
    expect(delay(259_200n, 345_600n)).toMatchObject({ level: "error", critical: true });
  });

  test("the staging redeploy: the timelock runs setFeed on a Registry this box's record does not name", () => {
    const fresh = getAddress("0x08c615eDAb2A0eDc3dB526cbFCbbC1D32FC3AE2F");
    const exTopics = encodeEventTopics({ abi: timelockAbi, eventName: "CallExecuted", args: { id: `0x57f4${"0".repeat(55)}aba65` as Hex, index: 0n } }) as Hex[];
    const exData = encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], [fresh, 0n, feed(FEED, 0, "WSTETHXR")]);
    const l = { ...scheduled(fresh, "0x"), topics: exTopics, data: exData, blockNumber: "0x8fd6efe" as Hex, transactionHash: `0x${"9a".repeat(32)}` as Hex };
    const line = describeLog({ ...O, chainId: 46630 }, l, ctx({}), new AlertNames({ network: "testnet", watch: O }))!;
    expect(line.level).toBe("warn");
    expect(formatAlert("watch", line.alert)).toBe(
      [
        "Watch: the timelock ran a call on an address this box doesn't know",
        `It ran setFeed for WSTETHXR (feed ${short(FEED)}, crypto class, listable), a Registry call, on 0x08c6…AE2F. That address is not in this box's deployment record.`,
        "The markets in this box's record are not touched.",
        "Expected right after a redeploy, before this box has the new record: no action needed then. Otherwise open the transaction and check who scheduled the call (72 h earlier) and what that contract is.",
        `operation 0x57f4${"0".repeat(55)}aba65`,
      ].join("\n"),
    );
    // scheduled there, it is a page: 72 h to cancel it
    const sch = describeLog({ ...O, chainId: 46630 }, scheduled(fresh, feed(FEED, 0, "WSTETHXR")), ctx({}), new AlertNames({ network: "testnet", watch: O }))!;
    expect(sch.level).toBe("error");
    expect(sch.alert.headline).toBe("a timelock operation targets an address outside this box's record");
    expect(sch.alert.todo).toContain("safe.ts cancel --chain 46630 --id 0x");
  });

  test("a long catch-up is read in chunks within a time budget, saved after each, and resumed on the next run", async () => {
    const db = openDatabase(":memory:");
    migrate(db, "box", BOX_MIGRATIONS);
    const kv = new Kv(db);
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
    const alerts = new Alerts({ log, telegram: null, label: "mainnet", dedupeMs: 0 });
    const head = 50_000;
    const ranges: [number, number][] = [];
    let clock = 0;
    const rpc: BoundRpc = {
      priority: "keeper",
      call: async () => `0x${head.toString(16)}` as never,
      callWithMeta: async () => ({ result: `0x${head.toString(16)}` as never, via: "fake" }),
      getLogs: async (f) => {
        ranges.push([Number(f.fromBlock), Number(f.toBlock)]);
        clock += 10_000; // each read takes 10 s on a slow upstream
        return [];
      },
    };
    const chore = governanceChore({ ...O, fromBlock: 100, chunkBlocks: 1_000, budgetMs: 25_000 });
    const ctx = { chore: "governance", lane: "governance", dryRun: true, rpc, bulkRpc: rpc, db, kv, log, alerts, signal: new AbortController().signal, roundGasCap: undefined, now: () => clock, send: async () => ({ status: "dry-run" as const }) } as unknown as ChoreContext;
    const first = await chore.run(ctx);
    // three 1,000-block reads (30 s of reading), then it stops past its 25 s budget with its place saved
    expect(ranges).toEqual([[100, 1_099], [1_100, 2_099], [2_100, 3_099]]);
    expect(kv.getJson<{ cursor: number }>("governance.cursor")).toEqual({ cursor: 3_099 });
    expect((first as { nextInMs?: number }).nextInMs).toBe(5_000);
    await chore.run(ctx);
    expect(ranges[3]).toEqual([3_100, 4_099]);
    db.close();
  });

  test("the indexer's rows where they cover: no log read while it keeps up; past them, a scan at the background priority", async () => {
    const db = openDatabase(":memory:");
    migrate(db, "box", BOX_MIGRATIONS);
    const kv = new Kv(db);
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
    const alerts = new Alerts({ log, telegram: null, label: "mainnet", dedupeMs: 0 });
    let head = 10_000;
    const keeperLogs: string[] = [];
    const bulkLogs: [number, number][] = [];
    const call = async (method: string) => (method === "eth_blockNumber" ? (`0x${head.toString(16)}` as never) : ("0x" as never));
    const rpc: BoundRpc = { priority: "keeper", call, callWithMeta: async () => ({ result: `0x${head.toString(16)}` as never, via: "fake" }), getLogs: async () => (keeperLogs.push("keeper"), []) };
    const bulkRpc: BoundRpc = { ...rpc, priority: "indexer", getLogs: async (f) => (bulkLogs.push([Number(f.fromBlock), Number(f.toBlock)]), []) };
    const role = encodeEventTopics({ abi: timelockAbi, eventName: "RoleGranted", args: { role: ZERO32, account: O.safe, sender: O.timelock } }) as Hex[];
    const row = { ...scheduled(O.registry, "0x"), topics: role, data: "0x" as Hex, blockNumber: "0x1f40" as Hex }; // block 8,000
    let indexerAt = 9_500;
    const asked: [number, number][] = [];
    const indexed = {
      cursor: () => ({ block: indexerAt, startBlock: 50 }),
      logs: (a: number, b: number) => (asked.push([a, b]), a <= 8_000 && b >= 8_000 ? [row] : []),
    };
    const chore = governanceChore({ ...O, fromBlock: 100, indexed });
    const ctx = { chore: "governance", lane: "governance", dryRun: true, rpc, bulkRpc, db, kv, log, alerts, signal: new AbortController().signal, roundGasCap: undefined, now: () => 0, send: async () => ({ status: "dry-run" as const }) } as unknown as ChoreContext;
    const r1 = await chore.run(ctx);
    expect(kv.getJson<{ cursor: number }>("governance.cursor")).toEqual({ cursor: 9_500 });
    expect(keeperLogs).toEqual([]);
    expect(bulkLogs).toEqual([]);
    expect(cap.lines.filter((l) => l.includes("alert: Action needed: the timelock granted the admin role"))).toHaveLength(1);
    expect((r1 as { nextInMs?: number }).nextInMs).toBeUndefined();
    // the indexer stalls far behind the head: its rows, then the chain from where they end, never at keeper priority
    head = 30_000;
    indexerAt = 12_000;
    await chore.run(ctx);
    expect(bulkLogs[0]).toEqual([12_001, 17_000]);
    expect(keeperLogs).toEqual([]);
    db.close();
  });

  test("the chore reads each log once from the record's first block, and alerts in order", async () => {
    const db = openDatabase(":memory:");
    migrate(db, "box", BOX_MIGRATIONS);
    const kv = new Kv(db);
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
    const alerts = new Alerts({ log, telegram: null, label: "mainnet", dedupeMs: 0 });
    let head = 1_000;
    const ranges: [number, number][] = [];
    const logs = [scheduled(O.registry, feed(FEED), 120), scheduled(O.timelock, encodeFunctionData({ abi: timelockAbi, functionName: "updateDelay", args: [1n] }), 130)];
    const rpc: BoundRpc = {
      priority: "keeper",
      call: async (method: string, params: readonly unknown[] = []) => {
        if (method === "eth_getCode") return "0x6080" as never;
        if (method === "eth_call") {
          // the signer set's own TSLAx feed: its views, and the set's predictFeed for its entry
          const { data, to } = params[0] as { data: Hex; to: string };
          if (to.toLowerCase() === SET.toLowerCase()) return encodeFunctionResult({ abi: signerSetAbi, functionName: "predictFeed", result: FEED }) as never;
          const fn = decodeFunctionData({ abi: relayedFeedAbi, data }).functionName;
          const result = fn === "owner" ? SET : fn === "source" ? TSLAX.source : fn === "decimals" ? 18 : "TSLAx / USD";
          return encodeFunctionResult({ abi: relayedFeedAbi, functionName: fn as "owner", result: result as never }) as never;
        }
        return `0x${head.toString(16)}` as never;
      },
      callWithMeta: async () => ({ result: `0x${head.toString(16)}` as never, via: "fake" }),
      getLogs: async (f) => {
        ranges.push([Number(f.fromBlock), Number(f.toBlock)]);
        return logs.filter((l) => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock));
      },
    };
    const chore = governanceChore({ ...O, fromBlock: 100, signerSet: SET });
    const ctx = { chore: "governance", lane: "governance", dryRun: true, rpc, bulkRpc: rpc, db, kv, log, alerts, signal: new AbortController().signal, roundGasCap: undefined, now: () => 0, send: async () => ({ status: "dry-run" as const }) } as unknown as ChoreContext;
    await chore.run(ctx);
    expect(ranges).toEqual([[100, 980]]);
    const lines = cap.lines.filter((l) => l.includes("alert: "));
    expect(lines).toHaveLength(2);
    // the setFeed names the signer set's own feed for TSLAx, with its class and stem: a warning, not an error
    expect(lines[0]).toContain("Registry.setFeed");
    expect(lines[0]).not.toMatch(/cancel it from the Safe/i);
    expect(lines[1]).toContain("updateDelay");
    // an executed setFeed is kept as Registry state for the listings
    const exTopics = encodeEventTopics({ abi: timelockAbi, eventName: "CallExecuted", args: { id: padHex("0x02", { size: 32 }), index: 0n } }) as Hex[];
    const exData = encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], [O.registry, 0n, feed(FEED)]);
    logs.push({ ...scheduled(O.registry, feed(FEED), 1_050), topics: exTopics, data: exData });
    head = 1_100;
    await chore.run(ctx);
    expect(Object.values(governanceFeeds(kv))).toEqual([{ proxy: FEED, symbol: "TSLA", listable: true }]);
    expect(ranges.at(-1)).toEqual([981, 1_080]);
    expect(cap.lines.filter((l) => l.includes("alert: "))).toHaveLength(3);
    // the executed setFeed: an FYI on a contract the record names
    expect(cap.lines.at(-1)).toContain("alert: FYI: the timelock ran setFeed | It ran Registry.setFeed for TSLA");
    db.close();
  });

  test("a feed read that fails (no upstream answered) holds its chunk: no alert, the cursor not past it; the next run tells it right", async () => {
    const db = openDatabase(":memory:");
    migrate(db, "box", BOX_MIGRATIONS);
    const kv = new Kv(db);
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
    const alerts = new Alerts({ log, telegram: null, label: "mainnet", dedupeMs: 0 });
    const logs = [scheduled(O.registry, feed(FEED), 120)];
    let down = true;
    const rpc: BoundRpc = {
      priority: "keeper",
      call: async (method: string, params: readonly unknown[] = []) => {
        if (method === "eth_getCode") return "0x6080" as never;
        if (method === "eth_call") {
          const { data, to } = params[0] as { data: Hex; to: string };
          // every upstream down for the signer set's read: a failed read, not the chain's answer
          if (to.toLowerCase() === SET.toLowerCase()) {
            if (down) throw new UpstreamsFailed("eth_call", [{ upstream: "fake", kind: "timeout", detail: "timed out" }]);
            return encodeFunctionResult({ abi: signerSetAbi, functionName: "predictFeed", result: FEED }) as never;
          }
          const fn = decodeFunctionData({ abi: relayedFeedAbi, data }).functionName;
          const result = fn === "owner" ? SET : fn === "source" ? TSLAX.source : fn === "decimals" ? 18 : "TSLAx / USD";
          return encodeFunctionResult({ abi: relayedFeedAbi, functionName: fn as "owner", result: result as never }) as never;
        }
        return "0x3e8" as never;
      },
      callWithMeta: async () => ({ result: "0x3e8" as never, via: "fake" }),
      getLogs: async (f) => logs.filter((l) => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock)),
    };
    const chore = governanceChore({ ...O, fromBlock: 100, signerSet: SET });
    const ctx = { chore: "governance", lane: "governance", dryRun: true, rpc, bulkRpc: rpc, db, kv, log, alerts, signal: new AbortController().signal, roundGasCap: undefined, now: () => 0, send: async () => ({ status: "dry-run" as const }) } as unknown as ChoreContext;
    await expect(chore.run(ctx)).rejects.toBeInstanceOf(UpstreamsFailed);
    expect(cap.lines.filter((l) => l.includes("alert: "))).toEqual([]);
    expect(kv.getJson<{ cursor: number }>("governance.cursor")?.cursor ?? 99).toBeLessThan(120);
    down = false;
    await chore.run(ctx);
    const lines = cap.lines.filter((l) => l.includes("alert: "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Registry.setFeed");
    expect(lines[0]).not.toMatch(/cancel it from the Safe|not the signer set's own/i);
    db.close();
  });

  test("an operation left ready is told after a day, again a day before it expires, and once expired, with its cancel command; a cancelled one is forgotten", async () => {
    const db = openDatabase(":memory:");
    migrate(db, "box", BOX_MIGRATIONS);
    const kv = new Kv(db);
    const told: { level: string; text: string }[] = [];
    const log = createLogger({ sink: () => undefined, journald: false });
    const alerts = new Alerts({ log, telegram: null, label: "mainnet", dedupeMs: 0, tap: (x) => void told.push(x) });
    const head = 1_000;
    const DAY = 86_400;
    const ready = 1_900_000_000;
    let at = BigInt(ready);
    const call = encodeFunctionData({ abi: registryAbi, functionName: "unpause", args: [2, ZERO32] });
    let logs: RpcLog[] = [scheduled(O.registry, call, 500)];
    const rpc: BoundRpc = {
      priority: "keeper",
      call: async (method: string, params: readonly unknown[] = []) => {
        if (method === "eth_blockNumber") return `0x${head.toString(16)}` as never;
        const data = (params[0] as { data: Hex }).data;
        if (data.startsWith(encodeFunctionData({ abi: timelockAbi, functionName: "getTimestamp", args: [ZERO32] }).slice(0, 10))) return encodeFunctionResult({ abi: timelockAbi, functionName: "getTimestamp", result: at }) as never;
        return encodeFunctionResult({ abi: timelockAbi, functionName: "expiresAt", result: at > 1n ? at + BigInt(14 * DAY) : 0n }) as never;
      },
      callWithMeta: async () => ({ result: `0x${head.toString(16)}` as never, via: "fake" }),
      getLogs: async () => {
        const out = logs;
        logs = [];
        return out;
      },
    };
    let clock = (ready + 3_600) * 1000;
    const chore = governanceChore({ ...O, fromBlock: 100 });
    const ctx = { chore: "governance", lane: "governance", dryRun: true, rpc, bulkRpc: rpc, db, kv, log, alerts, signal: new AbortController().signal, roundGasCap: undefined, now: () => clock, send: async () => ({ status: "dry-run" as const }) } as unknown as ChoreContext;
    await chore.run(ctx);
    const ops = Object.values(openOperations(kv));
    expect(ops).toHaveLength(1);
    expect(ops[0]!.readyAt).toBe(ready * 1000);
    const about = () => told.filter((a) => a.text.includes("timelock operation"));
    expect(about()).toHaveLength(0);
    clock = (ready + DAY + 60) * 1000;
    await chore.run(ctx);
    await chore.run(ctx);
    expect(about()).toHaveLength(1);
    expect(about()[0]!.text).toContain("ready for a day and not executed");
    expect(about()[0]!.text).toContain("safe.ts cancel --chain 4663 --id");
    clock = (ready + 13 * DAY + 3_600) * 1000;
    await chore.run(ctx);
    expect(about().at(-1)!.text).toContain("expires within a day");
    clock = (ready + 15 * DAY) * 1000;
    await chore.run(ctx);
    await chore.run(ctx);
    expect(about()).toHaveLength(3);
    expect(about().at(-1)!.text).toContain("expired unexecuted");
    at = 0n; // the Safe cancelled it
    await chore.run(ctx);
    expect(openOperations(kv)).toEqual({});
    db.close();
  });
});
