import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { STOCKS } from "@sagitta/config";
import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { registryAbi, short, signerSetAbi, timelockAbi } from "@sagitta/sdk";
import { encodeFunctionData, getAddress, padHex, toHex } from "viem";
import { Alerts, type SentAlert } from "../src/alerts/alerts";
import { clock, count, DETAIL_MAX, eth, Explorer, EXPLORER_LINK, formatAlert, oneLine, plainError, secs, when } from "../src/alerts/format";
import { AlertNames, symbolText } from "../src/alerts/names";
import { startAlert } from "../src/app";
import { Healthchecks } from "../src/alerts/healthchecks";
import { TelegramSender } from "../src/alerts/telegram";
import type { TelegramConfig } from "../src/config";
import { createLogger, silentLogger } from "../src/log";
import { scrub, Secret } from "../src/secret";
import { elysiumBoxDeployment, robinhoodBoxDeployment } from "../src/deployment";
import { ELY, elysiumRecord } from "./elysium-record";
import { captureLog, eventually, FAKE, type FakeHttpLog, fakeHttpLog, fakeTelegram } from "./fakes";

const servers: { stop(): void }[] = [];
const senders: TelegramSender[] = [];
afterEach(() => {
  for (const sender of senders.splice(0)) sender.stop();
  for (const server of servers.splice(0)) server.stop();
});

function tg(o: Partial<ConstructorParameters<typeof TelegramSender>[1]> = {}, chats: TelegramConfig["chats"] = { ops: "-1001", feed: "-1002" }) {
  const fake = fakeTelegram();
  servers.push(fake);
  const cfg: TelegramConfig = { token: new Secret(FAKE.telegramToken), apiBase: fake.url, chats };
  const sender = new TelegramSender(cfg, { log: silentLogger, userAgent: "test", gatherMs: 20, ...o });
  senders.push(sender);
  return { fake, sender };
}

describe("TelegramSender", () => {
  test("a burst goes out as one message to the right chat, with the token only in the URL path", async () => {
    const { fake, sender } = tg();
    for (let i = 1; i <= 5; i++) sender.send("ops", `alert ${i}`);
    await eventually(() => fake.messages.length === 1);
    await Bun.sleep(50);
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]).toMatchObject({ chatId: "-1001", token: FAKE.telegramToken, text: "alert 1\n\nalert 2\n\nalert 3\n\nalert 4\n\nalert 5" });
  });

  test("stays within maxPerWindow per chat in any sliding window", async () => {
    // The window is the sender's, so measure when it dispatches, not when the fake receives: a request slowed in
    // transit arrives bunched with the next one (277 ms apart on CI's 1-vCPU runner, inside a 300 ms window). #pump
    // reads now(), records it as the send and calls fetch with no await between, so `last` is that send's time.
    const dispatched: number[] = [];
    let last = 0;
    const { fake, sender } = tg({
      maxPerWindow: 3,
      windowMs: 300,
      gatherMs: 0,
      maxChars: 12,
      now: () => (last = Date.now()),
      fetch: (url, init) => (dispatched.push(last), fetch(url, init)),
    });
    for (let i = 0; i < 8; i++) sender.send("ops", `message ${i}`); // 9 chars each: one per send
    await eventually(() => fake.messages.length === 8, 3_000);
    expect(dispatched).toHaveLength(8);
    for (let i = 3; i < dispatched.length; i++) expect(dispatched[i]! - dispatched[i - 3]!).toBeGreaterThanOrEqual(300);
    expect(fake.messages.map((m) => m.text)).toEqual(Array.from({ length: 8 }, (_, i) => `message ${i}`));
  });

  test("ops and feed are separate queues; an unset chat is refused", async () => {
    const { fake, sender } = tg({}, { ops: "-1001", feed: null });
    expect(sender.send("feed", "x")).toBe(false);
    sender.send("ops", "y");
    await eventually(() => fake.messages.length === 1);
    expect(fake.messages[0]?.chatId).toBe("-1001");
  });

  test("a 429 pauses the chat for retry_after, then delivers once", async () => {
    const { fake, sender } = tg();
    fake.reply = (n) => (n === 1 ? Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, { status: 429 }) : null);
    const t0 = Date.now();
    sender.send("ops", "throttled");
    await eventually(() => fake.messages.length === 1, 4_000);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000);
    expect(fake.messages.map((m) => m.text)).toEqual(["throttled"]);
  });

  test("a refused message is dropped, logged without the token", async () => {
    const cap = captureLog();
    const fake = fakeTelegram();
    servers.push(fake);
    fake.reply = () => Response.json({ ok: false, description: `Bad Request: chat not found for bot${FAKE.telegramToken}` }, { status: 400 });
    const sender = new TelegramSender(
      { token: new Secret(FAKE.telegramToken), apiBase: fake.url, chats: { ops: "-1001", feed: null } },
      { log: createLogger({ sink: cap.sink, journald: false }), userAgent: "t", gatherMs: 0 },
    );
    senders.push(sender);
    sender.send("ops", "x");
    await eventually(() => cap.lines.length > 0);
    expect(sender.pending()).toBe(0);
    expect(cap.lines.join("\n")).toContain("refused");
    expect(cap.lines.join("\n")).not.toContain(FAKE.telegramToken);
  });

  test("network failures retry with backoff and never log the token", async () => {
    const cap = captureLog();
    const sender = new TelegramSender(
      { token: new Secret(FAKE.telegramToken), apiBase: "http://127.0.0.1:1", chats: { ops: "-1001", feed: null } },
      { log: createLogger({ sink: cap.sink, journald: false, level: "debug" }), userAgent: "t", gatherMs: 0, maxAttempts: 2 },
    );
    senders.push(sender);
    sender.send("ops", "unreachable");
    await eventually(() => cap.lines.some((l) => l.includes("giving up")), 4_000);
    expect(cap.lines.join("\n")).not.toContain(FAKE.telegramToken);
    expect(cap.lines.join("\n")).not.toContain("127.0.0.1:1");
  });

  test("flush delivers what is queued (shutdown)", async () => {
    const { fake, sender } = tg({ gatherMs: 10_000 });
    sender.send("ops", "last words");
    await sender.flush(2_000);
    expect(fake.messages.map((m) => m.text)).toEqual(["last words"]);
  });
});

describe("Alerts", () => {
  test("ops alerts carry the network tag and open with their action level; repeats are held back and counted", async () => {
    const { fake, sender } = tg({ gatherMs: 0 });
    let now = 0;
    const alerts = new Alerts({ log: silentLogger, telegram: sender, label: "mainnet", dedupeMs: 1_000, now: () => now });
    const resting = { headline: "an RPC provider is resting", todo: "No action needed." };
    for (let i = 0; i < 5; i++) alerts.warn(resting);
    await eventually(() => fake.messages.length === 1);
    now = 2_000;
    alerts.warn(resting);
    await eventually(() => fake.messages.length === 2);
    expect(fake.messages.map((m) => m.text)).toEqual([
      "[mainnet] Watch: an RPC provider is resting\nNo action needed.",
      "[mainnet] Watch: an RPC provider is resting (and 4 more like it in the last 1 s)\nNo action needed.",
    ]);
  });

  test("each level has its opener: error is Action needed, warn Watch, info FYI, resolved Resolved", async () => {
    const sent: SentAlert[] = [];
    const alerts = new Alerts({ log: silentLogger, telegram: null, label: "testnet", dedupeMs: 0, tap: (a) => void sent.push(a) });
    alerts.error({ headline: "a" });
    alerts.warn({ headline: "b" });
    alerts.info({ headline: "c" });
    alerts.resolved({ headline: "d" });
    expect(sent.map((a) => [a.level, a.kind, a.text])).toEqual([
      ["error", "action", "Action needed: a"],
      ["warn", "watch", "Watch: b"],
      ["info", "fyi", "FYI: c"],
      ["info", "resolved", "Resolved: d"],
    ]);
  });

  test("feed posts go to the public chat; alerts are scrubbed", async () => {
    const { fake, sender } = tg({ gatherMs: 0 });
    const alerts = new Alerts({ log: silentLogger, telegram: sender, label: "testnet" });
    alerts.feed("PONS 100x UP: 0.5 ETH minted");
    alerts.error({ headline: "the upload failed", detail: "failed at https://rpc.example/?api_key=nope" });
    await eventually(() => fake.messages.length === 2);
    const byChat = Object.fromEntries(fake.messages.map((m) => [m.chatId, m.text]));
    expect(byChat["-1002"]).toBe("PONS 100x UP: 0.5 ETH minted");
    expect(byChat["-1001"]).toBe("[testnet] Action needed: the upload failed\nDetail: failed at [url]");
  });

  test("feed posts keep their links and still lose registered secrets; ops alerts keep only explorer links", async () => {
    const { fake, sender } = tg({ gatherMs: 0 });
    const alerts = new Alerts({ log: silentLogger, telegram: sender, label: "mainnet" });
    const hash = `0x${"ab".repeat(32)}`;
    alerts.feed(`PONS UP +12% https://sagitta.broker/m/pons ${FAKE.telegramToken}`);
    alerts.warn({
      headline: "see the links",
      links: [`tx ${alerts.names.explorer.tx(hash)}`, "site https://sagitta.broker/m/pons", `odd https://robinhoodchain.blockscout.com/tx/${hash}?key=1`],
    });
    await eventually(() => fake.messages.length === 2);
    const byChat = Object.fromEntries(fake.messages.map((m) => [m.chatId, m.text]));
    expect(byChat["-1002"]).toBe("PONS UP +12% https://sagitta.broker/m/pons [redacted]");
    // the box's explorer: Elysium's
    expect(byChat["-1001"]).toBe(`[mainnet] Watch: see the links\ntx https://elysium.kinetiq.xyz/explorer/tx/${hash}\nsite [url]\nodd [url]`);
  });

  test("without Telegram, alerts are only logged, on one line", () => {
    const cap = captureLog();
    new Alerts({ log: createLogger({ sink: cap.sink, journald: false }), telegram: null, label: "mainnet" }).warn({ headline: "the disk is low", todo: "Free some space." });
    expect(cap.lines.some((l) => l.includes("alert: Watch: the disk is low | Free some space."))).toBe(true);
  });
});

describe("the alert format", () => {
  test("a headline, then what happened, what it means for users and what to do, then links and one detail line", () => {
    const text = formatAlert("watch", {
      headline: "the price for 11:42:47 UTC is not fetched yet, 9 s in.",
      what: "the prover could not get the block",
      users: "nothing is lost yet",
      todo: "No action needed.",
      links: ["tx https://explorer.testnet.chain.robinhood.com/tx/0x01", null, false, ""],
      detail: `fetch:   UpstreamsFailed\n ${"x".repeat(400)}`,
    });
    const lines = text.split("\n");
    expect(lines.slice(0, 5)).toEqual([
      "Watch: the price for 11:42:47 UTC is not fetched yet, 9 s in",
      "The prover could not get the block.",
      "Nothing is lost yet.",
      "No action needed.",
      "tx https://explorer.testnet.chain.robinhood.com/tx/0x01",
    ]);
    expect(lines[5]!.startsWith("Detail: fetch: UpstreamsFailed x")).toBe(true);
    expect(lines[5]!.length).toBeLessThanOrEqual("Detail: ".length + DETAIL_MAX);
    expect(lines).toHaveLength(6);
    // only what is given
    expect(formatAlert("fyi", { headline: "the box restarted", what: null, users: "", todo: undefined })).toBe("FYI: the box restarted");
    expect(oneLine("a\nb")).toBe("a | b");
  });

  test("a line ending in something to copy (an address, an id, a path) gets no full stop to copy with it", () => {
    const op = `0x${"ab".repeat(32)}`;
    const lines = (todo: string) => formatAlert("action", { headline: "h", todo }).split("\n")[1];
    expect(lines(`Cancel it: cd contracts && bun ../scripts/staging/safe.ts cancel --chain 4663 --id ${op}`)).toEndWith(op);
    expect(lines("Top it up: 0x000000000000000000000000000000000000bEEF")).toEndWith("bEEF");
    expect(lines("Pull it: infra/box/deploy.sh listings pull ../file.safe.json")).toEndWith(".safe.json");
    expect(lines("Restart it with --force")).toEndWith("--force");
    expect(lines("check the log")).toBe("Check the log.");
  });

  test("numbers, times and money in words", () => {
    expect([secs(9), secs(119), secs(180), secs(5_400), secs(7_200), secs(3 * 86_400), secs(6 * 86_400)]).toEqual(["9 s", "119 s", "3 min", "90 min", "2 h", "72 h", "6 days"]);
    expect(clock(1_794_224_567)).toBe("11:42:47 UTC");
    expect(when(Date.UTC(2026, 10, 9, 11, 42, 47))).toBe("2026-11-09 11:42 UTC");
    expect([eth(10n ** 16n), eth(123_456_789_000_000n), eth(2n * 10n ** 18n), eth(0n)]).toEqual(["0.01 HYPE", "0.0001234 HYPE", "2 HYPE", "0 HYPE"]);
    expect([count(1, "ticket"), count(3, "ticket")]).toEqual(["1 ticket", "3 tickets"]);
  });

  test("raw errors in plain words, never the internal names", () => {
    const busy = "fetch: UpstreamsFailed: eth_getBlockByNumber: every upstream failed (testnet busy)";
    expect(plainError(busy)).toBe("our RPC providers turned the request away (they were rate-limiting us)");
    expect(plainError("eth_getProof: missing trie node")).toBe("our RPC providers no longer keep that block's data");
    expect(plainError("eth_call: every upstream failed (orbitflare timeout, official timeout)")).toBe("our RPC providers did not answer in time");
    expect(plainError("execution reverted: WrongStatus()")).toBe("the contract refused the call (it would revert)");
    expect(plainError("insufficient funds for gas * price + value")).toBe("the keeper's account cannot pay for the gas");
    expect(plainError("second 1794224567 is not over yet (the head is at 1794224566)")).toBe("the chain had not moved past that second yet");
    for (const raw of [busy, "missing trie node", "HTTP 503", "nonce too low"]) expect(plainError(raw)).not.toMatch(/UpstreamsFailed|unfetched|shallow|barrier|tau/);
  });

  test("explorer links: only a tx, block or address on the network's explorer; anything else is scrubbed", () => {
    // the box's chain, Elysium: its testnet explorer and its mainnet one
    const x = new Explorer("testnet");
    const hash = `0x${"12".repeat(32)}`;
    expect(x.tx(hash)).toBe(`https://elysium.kinetiq.xyz/testnet-explorer/tx/${hash}`);
    expect(x.block(150_823_678)).toBe("https://elysium.kinetiq.xyz/testnet-explorer/block/150823678");
    expect(x.address("0x08c615eDAb2A0eDc3dB526cbFCbbC1D32FC3AE2F")).toBe("https://elysium.kinetiq.xyz/testnet-explorer/address/0x08c615eDAb2A0eDc3dB526cbFCbbC1D32FC3AE2F");
    expect([x.tx("dry-run"), x.tx(null), x.block(-1), x.address("0x12")]).toEqual([null, null, null, null]);
    expect(new Explorer("mainnet").tx(hash)).toBe(`https://elysium.kinetiq.xyz/explorer/tx/${hash}`);
    // Robinhood Chain's (its tests)
    expect(new Explorer("testnet", "robinhood").tx(hash)).toBe(`https://explorer.testnet.chain.robinhood.com/tx/${hash}`);
    expect(new Explorer("mainnet", "robinhood").tx(hash)).toBe(`https://robinhoodchain.blockscout.com/tx/${hash}`);
    expect(scrub(`a ${x.tx(hash)} b https://rpc.example/?api_key=nope`, { keep: EXPLORER_LINK })).toBe(`a ${x.tx(hash)} b [url]`);
    expect(scrub(`https://elysium.kinetiq.xyz/explorer/tx/${hash}#frag`, { keep: EXPLORER_LINK })).toBe("[url]");
    expect(scrub(`${x.tx(hash)}`)).toBe("[url]");
  });
});

describe("names and calls", () => {
  // Robinhood Chain's staging record (its tests), through the box's adapter
  const D = STAGING_DEPLOYMENT!;
  const RH = robinhoodBoxDeployment(D);
  // an address outside every record (the staging redeploy's Registry is in 46630's record now)
  const NEW_REGISTRY = "0x00000000000000000000000000000000000a11ce";

  test("contracts by name with a short address; an address outside the record by its short address alone", () => {
    const n = new AlertNames({ network: "testnet", chain: "robinhood", deployment: RH, keeper: "0x000000000000000000000000000000000000bEEF" });
    expect(n.contract(D.core.registry)).toBe(`Registry ${short(D.core.registry)}`);
    expect(n.contract(D.core.timelock.toLowerCase())).toBe(`timelock ${short(D.core.timelock)}`);
    expect(n.contract(D.core.burnVault)).toBe(`BurnVault ${short(D.core.burnVault)}`);
    expect(n.contract(D.governance.safe)).toBe(`governance Safe ${short(D.governance.safe)}`);
    expect(n.contract("0x000000000000000000000000000000000000beef")).toBe("this box's keeper 0x0000…bEEF");
    expect(n.known(NEW_REGISTRY)).toBeNull();
    expect(n.inRecord(NEW_REGISTRY)).toBe(false);
    expect(n.contract(NEW_REGISTRY)).toBe("0x0000…11cE");
    const coin = D.v4Coins?.[0];
    if (coin) expect(n.oracle(coin.oracle)).toBe(`the ${coin.symbol}/ETH price oracle ${short(coin.oracle)}`);
  });

  test("markets by their ticker or pair, from the indexer's store where the box has one", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE market (address TEXT, kind INTEGER, symbol TEXT, quote TEXT, source TEXT)");
    const pons = `0x0681${"0".repeat(32)}dd19`;
    const oracle = `0x1b0a${"0".repeat(32)}f2cb`;
    const tsla = `0x7e5a${"0".repeat(32)}0001`;
    db.query("INSERT INTO market VALUES (?, 2, 'PONS', '0x0000000000000000000000000000000000000000', ?)").run(pons, oracle);
    db.query("INSERT INTO market VALUES (?, 1, 'TSLA', NULL, ?)").run(tsla, `0x${"f1".repeat(20)}`);
    const n = new AlertNames({ network: "testnet", indexer: () => db });
    expect(n.market(pons.toUpperCase().replace("0X", "0x"))).toBe(`the PONS/ETH market ${short(getAddress(pons))}`);
    expect(n.market(tsla)).toBe(`the TSLA market ${short(getAddress(tsla))}`);
    expect(n.oracle(oracle)).toBe(`the PONS/ETH price oracle ${short(getAddress(oracle))}`);
    expect(n.pairOf(pons)).toBe("PONS/ETH");
    expect(n.market(`0x${"aa".repeat(20)}`)).toBe(`market ${short(getAddress(`0x${"aa".repeat(20)}`))}`);
    expect(new AlertNames({ network: "testnet" }).market(pons)).toBe(`market ${short(getAddress(pons))}`);
    db.close();
  });


  test("calls decoded into their function and arguments: by the target's own ABI, else by any ABI the box knows", () => {
    const n = new AlertNames({ network: "testnet", chain: "robinhood", deployment: RH });
    const proxy = "0x5555555555555555555555555555555555555555";
    const data = encodeFunctionData({ abi: registryAbi, functionName: "setFeed", args: [padHex(proxy, { size: 32 }), { proxy, feedClass: 0, listable: true, symbol: padHex(toHex("WSTETHXR"), { size: 12, dir: "right" }) }] });
    expect(data.slice(0, 10)).toBe("0xf8e9502e");
    // the staging redeploy's call: an unknown address, decoded with the Registry's ABI
    expect(n.decodeCall(NEW_REGISTRY, data)).toMatchObject({ abi: "Registry", fn: "setFeed", text: "setFeed for WSTETHXR (feed 0x5555…5555, crypto class, listable)" });
    // a memecoin's pool feed (class 2), switched off by the timelock
    const pool = encodeFunctionData({ abi: registryAbi, functionName: "setFeed", args: [padHex(proxy, { size: 32 }), { proxy, feedClass: 2, listable: false, symbol: padHex(toHex("BONK"), { size: 12, dir: "right" }) }] });
    expect(n.decodeCall(NEW_REGISTRY, pool).text).toBe("setFeed for BONK (feed 0x5555…5555, memecoin pool class, not listable: switched off)");
    const block = encodeFunctionData({ abi: registryAbi, functionName: "blockCoin", args: [D.core.burnVault] });
    expect(n.decodeCall(D.core.registry, block).text).toBe(`blockCoin(token BurnVault ${short(D.core.burnVault)})`);
    const delay = encodeFunctionData({ abi: timelockAbi, functionName: "updateDelay", args: [259_200n] });
    expect(n.decodeCall(D.core.timelock, delay)).toMatchObject({ abi: "timelock", fn: "updateDelay", text: "updateDelay(newDelay 259200)" });
    expect(n.decodeCall(NEW_REGISTRY, "0x12345678")).toMatchObject({ abi: null, fn: null, text: "an unknown function (selector 0x12345678)" });
    expect(symbolText(padHex(toHex("GLD"), { size: 12, dir: "right" }))).toBe("GLD");
  });

  test("Elysium's record: the SignerSet with its own ABI, the Market's facets, the HYPE/USD feed and each launch feed by name", () => {
    const n = new AlertNames({ network: "testnet", deployment: elysiumBoxDeployment(elysiumRecord(99_801)), keeper: "0x000000000000000000000000000000000000bEEF" });
    expect(n.contract(ELY.registry)).toBe(`Registry ${short(ELY.registry)}`);
    expect(n.known(ELY.signerSet)).toBe("SignerSet");
    expect(n.known(ELY.facets[2])).toBe("Market facet (settlement)");
    expect(n.known(ELY.hypeUsd)).toBe("HYPE/USD display feed");
    expect(n.known(ELY.feeds.TSLAX)).toBe("TSLA relayed feed (TSLAx / USD)");
    expect(n.known(ELY.feeds.TSLAON)).toBe("TSLA relayed feed (TSLAon / USD)");
    expect(n.known(ELY.sentinel)).toBe("sentinel key");
    expect(n.known(ELY.v4StateRoots)).toBe("V4StateRoots");
    expect(n.known("0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1")).toBe("Montra's Uniswap v4 PoolManager");
    // the SignerSet's setGuardian shares the Registry's selector: its own ABI decodes it
    expect(n.decodeCall(ELY.signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: "setGuardian", args: [ELY.guardian] }))).toMatchObject({ abi: "SignerSet", fn: "setGuardian" });
    // Robinhood Chain's own contracts are not named on Elysium
    expect(n.known(STOCKS.factory)).toBeNull();
    expect(new AlertNames({ network: "testnet", chain: "robinhood" }).known(STOCKS.factory)).toBe("Robinhood StockFactory");
  });

  test("the start-up line says what the box runs, and names a new deployment record", () => {
    const c = { revision: "392e29920711abcdef", role: "api" as const, keeper: { enabled: true, role: "primary" as const, dryRun: false }, deployment: D };
    const plain = startAlert(c as never, null);
    expect(formatAlert("fyi", plain)).toBe(
      "FYI: the box restarted on revision 392e29920711\nIt runs as the API box (keeper primary).\nA restart takes seconds; nothing is lost.\nNo action needed after a deploy. Several of these within minutes mean a crash loop: read the box's log.",
    );
    expect(startAlert(c as never, "0xabe0000000000000000000000000000000001234").what).toBe(
      `It runs as the API box (keeper primary) on a new deployment record: Registry 0xabe0…1234 before, ${short(D.core.registry)} now. The indexer rebuilds its history from the new record.`,
    );
  });
});

describe("Healthchecks", () => {
  function hc(o: Partial<ConstructorParameters<typeof Healthchecks>[1]> = {}) {
    const fake: FakeHttpLog = fakeHttpLog();
    servers.push(fake);
    const checks = new Map([["keeper", new Secret(`${fake.url}/${FAKE.hcUuid}`)]]);
    return { fake, hc: new Healthchecks(checks, { log: silentLogger, userAgent: "sagitta-box/test", minIntervalMs: 1_000, retryDelayMs: 10, ...o }) };
  }

  test("success, start and fail go to the check URL and its /start and /fail", async () => {
    const { fake, hc: h } = hc({ minIntervalMs: 0 });
    expect(await h.ping("keeper", "start")).toBe(true);
    expect(await h.ping("keeper", "success", "round ok")).toBe(true);
    expect(await h.ping("keeper", "fail", "boom")).toBe(true);
    expect(fake.hits.map((x) => `${x.method} ${x.path} ${x.body}`)).toEqual([
      `POST /${FAKE.hcUuid}/start `,
      `POST /${FAKE.hcUuid} round ok`,
      `POST /${FAKE.hcUuid}/fail boom`,
    ]);
    expect(fake.hits.every((x) => x.userAgent === "sagitta-box/test")).toBe(true);
  });

  test("same-kind pings are throttled; a change of kind goes at once; unknown checks are skipped", async () => {
    const { fake, hc: h } = hc();
    expect(await h.ping("keeper")).toBe(true);
    expect(await h.ping("keeper")).toBe(false);
    expect(await h.ping("keeper", "fail")).toBe(true);
    expect(await h.ping("indexer")).toBe(false);
    expect(fake.hits).toHaveLength(2);
  });

  test("a 5xx is retried once; an unreachable host never throws or logs the URL", async () => {
    const { fake, hc: h } = hc();
    fake.status = 503;
    expect(await h.ping("keeper")).toBe(false);
    expect(fake.hits).toHaveLength(2);

    const cap = captureLog();
    const dead = new Healthchecks(new Map([["keeper", new Secret(`http://127.0.0.1:1/${FAKE.hcUuid}`)]]), {
      log: createLogger({ sink: cap.sink, journald: false, level: "debug" }),
      userAgent: "t",
      retryDelayMs: 1,
    });
    expect(await dead.ping("keeper")).toBe(false);
    expect(cap.lines.join("\n")).not.toContain(FAKE.hcUuid);
  });
});
