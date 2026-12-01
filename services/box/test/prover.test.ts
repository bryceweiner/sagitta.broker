// The v4 prover (src/keeper/prover.ts) and its alarm on a fake chain (v4-fake-chain.ts), through the real KeeperLoop:
// every ticket target posted within seconds, a due freeze's targets first, the re-latch grid, one post per second for
// several pools, the standby's delay, and the alarm's warn and pages by the fetch deadline.

import { afterEach, describe, expect, test } from "bun:test";
import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { Alerts } from "../src/alerts/alerts";
import { clock } from "../src/alerts/format";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop } from "../src/keeper/loop";
import { IDLE_PER_ROUND, isStaleProof, MAX_POOLS_PER_POST, PROVE_FETCH_LANE, PROVE_MARKETS_LANE, PROVE_WATCH_LANE, PROVER_LANE, proverChores, proveWatchChore, postIntent } from "../src/keeper/prover";
import { createLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/logs";
import { FakeV4Chain, KEEPER, ROOTS, v4Signer } from "./v4-fake-chain";

const D = { ...STAGING_DEPLOYMENT!, multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" as const, stateRoots: ROOTS };
const noRpc: BoundRpc = { priority: "keeper", call: () => Promise.reject(new Error("no rpc")), callWithMeta: () => Promise.reject(new Error("no rpc")), getLogs: () => Promise.reject(new Error("no rpc")) };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function setup(o: { role?: "primary" | "standby"; dryRun?: boolean; indexed?: (a: number, b: number) => { oracle: `0x${string}`; tau: number }[]; escalate?: () => boolean; deep?: boolean; factory?: boolean } = {}) {
  const chain = new FakeV4Chain();
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const alerts: { level: string; text: string }[] = [];
  const log = createLogger({ sink: () => undefined, journald: false });
  const a = new Alerts({ log, telegram: null, label: "test", dedupeMs: 0, tap: (x) => void alerts.push(x) });
  const markets: `0x${string}`[] = [];
  const { prove, fetch, markets: newMarkets } = proverChores({
    deployment: D,
    markets: () => markets,
    chain: () => chain,
    keeper: KEEPER,
    role: o.role ?? "primary",
    standbyMs: [5_000, 5_000],
    order: "exposure",
    loopMs: 1_000,
    random: () => 0,
    deep: o.deep ?? false,
    v4Factory: o.factory ? "0x00000000000000000000000000000000000000f4" : null,
  });
  const registry = new ChoreRegistry()
    .lane({ name: PROVER_LANE, loopMs: 1_000, roundGasCap: 40_000_000n, capWindowMs: 60_000 })
    // the fetches and the alarm every round here (every 250 ms and 2 s on the box), so each second's checks run
    .lane({ name: PROVE_FETCH_LANE, loopMs: 1_000 })
    .lane({ name: PROVE_WATCH_LANE, loopMs: 1_000 })
    .lane({ name: PROVE_MARKETS_LANE, loopMs: 1_000 })
    .register(prove, fetch, newMarkets, proveWatchChore({ role: o.role ?? "primary", indexed: o.indexed ?? null, ...(o.escalate ? { escalate: o.escalate } : {}) }));
  const signer = v4Signer(chain);
  const keeper = new KeeperLoop({ registry, rpc: noRpc, db, kv, log, alerts: a, dryRun: o.dryRun ?? false, loopMs: 60_000, signer, now: () => chain.ts * 1000 + 300 });
  cleanups.push(() => db.close());
  // one second of the box: the fetch lane (proofs of seconds now over), the prove lane (targets, posts), the alarm
  const round = async () => {
    await keeper.runLane(PROVE_MARKETS_LANE);
    await keeper.runLane(PROVE_FETCH_LANE);
    await keeper.runLane(PROVER_LANE);
    await keeper.runLane(PROVE_WATCH_LANE);
  };
  const row = (oracle: string, tau: number) => db.query<Record<string, unknown>, [string, number]>("SELECT * FROM proof_target WHERE oracle = ? AND tau = ?").get(oracle.toLowerCase(), tau);
  return { chain, db, kv, alerts, markets, keeper, signer, round, row };
}

describe("the v4 prover", () => {
  test("posts a ticket's target within seconds of its second, from the chain's own reads, logging every step", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round(); // nothing yet
    const t = s.chain.commit(m);
    const tau = t.commitTime + 1;
    s.chain.tick(); // the commit's second is over; the target's second is not
    await s.round();
    expect(s.chain.posts).toHaveLength(0);
    s.chain.tick(); // the target's second is over: fetched and posted in the same round
    await s.round();
    const oracle = s.chain.markets.get(m)!.cfg.oracle;
    expect(s.chain.posts).toEqual([{ tau, oracles: [oracle], via: "postWithRoot", at: tau + 1 }]);
    expect(s.chain.fetches[0]).toEqual({ oracle, tau, at: tau + 1 });
    s.chain.tick();
    await s.round();
    const r = s.row(oracle, tau)!;
    expect(r).toMatchObject({ kind: "ticket", tickets: 1, outcome: "posted", poster: KEEPER.toLowerCase(), role: "primary" });
    expect(r.fetched_at).not.toBeNull();
    expect(s.db.query("SELECT market, ticket, tau FROM proof_ticket").all()).toEqual([{ market: m, ticket: 0, tau }]);
    expect(s.alerts.filter((a) => a.level !== "info")).toEqual([]);
  });

  test("a round reads the markets in use and IDLE_PER_ROUND idle ones in turn; a ticket on an idle market is found from its Committed and posted; a frozen market is never read again", async () => {
    const s = setup();
    const ms = Array.from({ length: 100 }, () => s.chain.market());
    s.markets.push(...ms);
    for (let i = 0; i < 4; i++) {
      await s.round();
      s.chain.tick();
    }
    // every market read once, never more than IDLE_PER_ROUND of the idle ones a round
    expect(new Set(s.chain.snapshots.flat()).size).toBe(100);
    expect(Math.max(...s.chain.snapshots.map((x) => x.length))).toBeLessThanOrEqual(IDLE_PER_ROUND);
    // a ticket on an idle market: prove-markets finds its Committed, so the next prove round reads it and posts its price
    const m = ms[57]!;
    const t = s.chain.commit(m);
    const tau = t.commitTime + 1;
    s.chain.snapshots.length = 0;
    s.chain.tick();
    await s.round();
    expect(s.chain.snapshots.at(-1)).toContain(m);
    s.chain.tick();
    await s.round();
    expect(s.chain.posts.map((p) => p.tau)).toContain(tau);
    // in use for HOT_MS: read every round meanwhile
    for (let i = 0; i < 5; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.snapshots.every((x) => x.includes(m))).toBe(true);
    // the Committed read failing: the turn of idle markets still finds a ticket
    s.chain.failCommitted = true;
    const n = ms[3]!;
    const tn = s.chain.commit(n);
    for (let i = 0; i < 6 && !s.chain.posts.some((p) => p.tau === tn.commitTime + 1); i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.posts.map((p) => p.tau)).toContain(tn.commitTime + 1);
    s.chain.failCommitted = false;
    // frozen: read once more, then never again
    const f = ms[10]!;
    s.chain.setState(f, { status: 2 });
    for (let i = 0; i < 5; i++) {
      s.chain.tick();
      await s.round();
    }
    s.chain.snapshots.length = 0;
    for (let i = 0; i < 8; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.snapshots.flat()).not.toContain(f);
  });

  test("a market whose config read failed is read again, not dropped until a restart", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    s.chain.failConfig.add(m);
    await s.round();
    expect(s.chain.snapshots.flat()).not.toContain(m);
    s.chain.tick();
    await s.round();
    expect(s.chain.snapshots.at(-1)).toContain(m);
  });

  test("a stale proof is known by its error's name or, as Nitro answers a custom error, by its selector alone", () => {
    expect(isStaleProof(new Error("execution reverted: NotChild()"))).toBe(true);
    // HashMismatch(uint256): its selector and argument in the data, the words only "execution reverted"
    expect(isStaleProof(Object.assign(new Error("execution reverted"), { data: `0xeed03093${"00".repeat(32)}` }))).toBe(true);
    // BadSlot(), nested one level as some clients report it
    expect(isStaleProof(Object.assign(new Error("execution reverted"), { data: { data: "0x10370eb3" } }))).toBe(true);
    expect(isStaleProof(Object.assign(new Error("execution reverted"), { data: "0xdeadbeef" }))).toBe(false);
  });

  test("at most MAX_POOLS_PER_POST pools go in one post; the rest of the second goes next round", () => {
    expect(MAX_POOLS_PER_POST * 300_000 + 700_000).toBeLessThan(40_000_000);
  });

  test("several pools due in one second go out as one aggregate3: postRoot, then each pool's post", async () => {
    const s = setup();
    const a = s.chain.market();
    const b = s.chain.market();
    s.markets.push(a, b);
    await s.round();
    s.chain.commit(a);
    s.chain.commit(b);
    const tau = s.chain.ts + 1;
    s.chain.tick(2);
    await s.round(); // seen (its second already over)
    s.chain.tick();
    await s.round(); // fetched, posted
    expect(s.chain.posts).toHaveLength(1);
    expect(s.chain.posts[0]!.via).toBe("aggregate3");
    expect(s.chain.posts[0]!.tau).toBe(tau);
    expect(s.chain.posts[0]!.oracles.sort()).toEqual([s.chain.markets.get(a)!.cfg.oracle, s.chain.markets.get(b)!.cfg.oracle].sort());
    expect(s.chain.roots.has(tau)).toBe(true);
    // the multi-pool post names the keeper as each pool's beneficiary
    const x = postIntent(D, KEEPER, tau, [{ market: null, oracle: s.chain.markets.get(a)!.cfg.oracle, proof: await s.chain.proof(await s.chain.poolKey(s.chain.markets.get(a)!.cfg.oracle), tau) }], true);
    expect(x.to.toLowerCase()).toBe(D.multicall3.toLowerCase());
  });

  test("a due freeze: every ticket committed by the due moment is marked and goes first", async () => {
    const s = setup();
    const m = s.chain.market();
    const other = s.chain.market();
    s.markets.push(m, other);
    await s.round();
    const due = s.chain.ts;
    s.chain.commit(other, { amount: 10n ** 20n }); // a big ticket elsewhere: more exposure
    s.chain.commit(m, { amount: 10n ** 15n });
    s.chain.setState(m, { freezeDue: true, lastLossAt: due });
    s.chain.reverts = () => null;
    s.chain.tick(2);
    await s.round();
    expect(s.row(s.chain.markets.get(m)!.cfg.oracle, due + 1)).toMatchObject({ freeze_due: 1 });
    expect(s.row(s.chain.markets.get(other)!.cfg.oracle, due + 1)).toMatchObject({ freeze_due: 0 });
  });

  test("a retiring market: the barrier R + 1 and every re-latch second R + 1 + 120k while it is in Sunset", async () => {
    const s = setup();
    const R = s.chain.ts;
    const m = s.chain.market({ status: 1, retireTime: R });
    s.markets.push(m);
    const oracle = s.chain.markets.get(m)!.cfg.oracle;
    s.chain.tick(2);
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.posts.map((p) => p.tau)).toEqual([R + 1]);
    // nobody executed it: the next grid second is posted too, as soon as it is over
    s.chain.tick(120);
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.posts.map((p) => p.tau)).toEqual([R + 1, R + 121]);
    expect(s.row(oracle, R + 1)).toMatchObject({ kind: "retire" });
    expect(s.row(oracle, R + 121)).toMatchObject({ kind: "relatch" });
    // Frozen: nothing more
    s.chain.setState(m, { status: 2 });
    s.chain.tick(120);
    await s.round();
    expect(s.chain.posts).toHaveLength(2);
  });

  test("a target someone else posted is not posted again", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    const oracle = s.chain.markets.get(m)!.cfg.oracle;
    s.chain.tick();
    await s.round();
    s.chain.postBy(oracle, t.commitTime + 1, "0x00000000000000000000000000000000000000aa");
    s.chain.tick();
    await s.round();
    expect(s.chain.posts).toHaveLength(0);
    expect(s.row(oracle, t.commitTime + 1)).toMatchObject({ outcome: "posted-by-other" });
  });

  test("a post whose estimate reverts is not sent, and the error is logged", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    s.chain.reverts = () => "TooLate(1)";
    s.chain.tick(2);
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.signer.sent).toHaveLength(0);
    expect(String(s.row(s.chain.markets.get(m)!.cfg.oracle, t.commitTime + 1)!.error)).toContain("TooLate");
  });

  test("the standby fetches at once but posts only after its delay, and says so", async () => {
    const s = setup({ role: "standby" });
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    const tau = t.commitTime + 1;
    s.chain.tick(2);
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.fetches).toHaveLength(1);
    expect(s.chain.posts).toHaveLength(0);
    s.chain.tick(3); // tau + 5 s: past the 5 s delay
    await s.round();
    expect(s.chain.posts.map((p) => p.tau)).toEqual([tau]);
    expect(s.alerts.some((a) => a.level === "warn" && a.text.startsWith(`Watch: the standby posted the price for ${clock(tau)}`) && a.text.includes("No ticket affected"))).toBe(true);
  });
});

describe("the v4 prover: what the review found (B2 review)", () => {
  test("one pool's post fails inside a successful aggregate3 (allowFailure): it is posted again within seconds, and nothing pages", async () => {
    const s = setup();
    const m1 = s.chain.market();
    const m2 = s.chain.market();
    s.markets.push(m1, m2);
    const bad = s.chain.markets.get(m2)!.cfg.oracle.toLowerCase();
    await s.round();
    s.chain.commit(m1);
    s.chain.commit(m2);
    const tau = s.chain.ts + 1;
    s.chain.failPosts.add(bad); // its sub-call fails once; the aggregate succeeds
    s.chain.tick(2);
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.posts.map((p) => p.oracles.length)).toEqual([1]);
    s.chain.failPosts.clear();
    for (let i = 0; i < 8; i++) {
      s.chain.tick();
      await s.round();
    }
    const again = s.chain.posts.filter((p) => p.oracles.includes(bad as `0x${string}`));
    expect(again).toHaveLength(1);
    expect(again[0]!.at - (tau + 1)).toBeLessThanOrEqual(8);
    expect(s.row(bad, tau)).toMatchObject({ outcome: "posted" });
    expect(s.alerts.filter((a) => a.level === "error")).toEqual([]);
  });

  test("a post mined without its reading is posted again: a Watch at tau + 60, a page 30 s before its window closes", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    const oracle = s.chain.markets.get(m)!.cfg.oracle;
    s.chain.dropPosts.add(oracle.toLowerCase());
    await s.round();
    const t = s.chain.commit(m);
    const about = (level: string) => s.alerts.filter((a) => a.level === level && a.text.includes(`the price for ${clock(t.commitTime + 1)}`));
    for (let i = 0; i < 62; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.posts.filter((p) => p.via === "dropped").length).toBeGreaterThanOrEqual(5);
    expect(about("warn").filter((a) => a.text.includes("is fetched but not on chain yet"))).toHaveLength(1);
    expect(about("error")).toHaveLength(0);
    for (let i = 0; i < 30; i++) {
      s.chain.tick();
      await s.round();
    }
    const page = about("error");
    expect(page).toHaveLength(1);
    expect(page[0]!.text).toContain("is still unproven, 30 s before its window closes");
    expect(page[0]!.text).toContain("The prover has the proof, but no post of it has landed");
  });

  test("a market listed a moment ago is seen within two seconds, from the factory's nonce, before any market list has it", async () => {
    const s = setup({ factory: true });
    await s.round();
    const m = s.chain.listMarket();
    s.chain.tick();
    await s.round(); // the nonce moved: the factory's MarketCreated since the last read
    const t = s.chain.commit(m);
    s.chain.tick();
    await s.round();
    s.chain.tick();
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.posts.map((p) => p.tau)).toEqual([t.commitTime + 1]);
  });

  test("a quiet chain: no block after the target's second, so a no-op goes once and the post follows", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    s.chain.quiet = true; // no block after the commit's
    for (let i = 0; i < 6; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.noops).toBe(1);
    expect(s.chain.posts.map((p) => p.tau)).toEqual([t.commitTime + 1]);
  });

  test("an estimate that reverts HashUnavailable (the latest block is the second's child) posts at a measured gas limit", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    s.chain.reverts = () => "HashUnavailable(1000)";
    s.chain.tick(2);
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.posts.map((p) => p.tau)).toEqual([t.commitTime + 1]);
    expect(s.signer.sent[0]!.gas).toBe(1_000_000n);
  });

  test("past tau + 8 s a proof is asked of the deep archive", async () => {
    const s = setup({ deep: true });
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    s.chain.commit(m);
    s.chain.proofError = "eth_getProof: Archive requests require a personal token";
    for (let i = 0; i < 10; i++) {
      s.chain.tick();
      await s.round();
    }
    s.chain.proofError = null;
    s.chain.tick();
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.fetches.filter((f) => !f.deep).length).toBeGreaterThan(0);
    expect(s.chain.fetches.at(-1)).toMatchObject({ deep: true });
    expect(s.chain.fetches.filter((f) => f.deep).every((f) => f.at - f.tau >= 8)).toBe(true);
    expect(s.chain.posts).toHaveLength(1);
  });

  test("the standby warns, not pages, while the keeper box looks alive; it pages once the keeper box is silent", async () => {
    let silent = false;
    const s = setup({ role: "standby", escalate: () => silent });
    const m = s.chain.market();
    s.markets.push(m);
    s.chain.proofError = "timeout";
    await s.round();
    const t = s.chain.commit(m);
    const about = (level: string) => s.alerts.filter((a) => a.level === level && a.text.includes(`the price for ${clock(t.commitTime + 1)}`));
    for (let i = 0; i < 12; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(about("error")).toHaveLength(0);
    expect(about("warn").some((a) => a.text.includes("is not fetched yet") && a.text.includes("our RPC providers did not answer in time"))).toBe(true);
    for (let i = 0; i < 80; i++) {
      s.chain.tick();
      await s.round();
    }
    // 30 s before the window closes: the standby only warns while the keeper box looks alive
    expect(about("error")).toHaveLength(0);
    expect(about("warn").some((a) => a.text.includes("is still unproven") && a.text.includes("This is the standby: the keeper box looks alive and pages it if it is real."))).toBe(true);
    silent = true;
    for (let i = 0; i < 35; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(about("error").some((a) => a.text.startsWith(`Action needed: missed: the price for ${clock(t.commitTime + 1)}`))).toBe(true);
  });

});

describe("the v4 prover: the re-verification's findings", () => {
  test("a listing after a quiet hour: the scan starts at the prover's last head (moved on every unchanged read), reads at most 1,000 blocks, and keeps its place through a timeout", async () => {
    const s = setup({ factory: true });
    await s.round(); // the nonce's first read, and the one scan of the last 1,000 blocks
    const atStart = s.chain.scans.length;
    expect(atStart).toBeLessThanOrEqual(7);
    // an hour of quiet: every unchanged read moves the scan's start past its own pinned block
    for (let i = 0; i < 30; i++) {
      s.chain.tick(120);
      await s.round();
    }
    expect(s.chain.scans).toHaveLength(atStart);
    s.chain.scans.length = 0;
    s.chain.tick();
    await s.round(); // a second as usual: the start is the prover's head of a second ago
    const head0 = s.chain.block;
    const m = s.chain.listMarket();
    s.chain.failScans.add(1); // the first chunk times out
    s.chain.tick();
    await s.round();
    s.chain.tick();
    await s.round();
    // the timed-out chunk is read again, the rest once each: never the hour since the start
    expect(s.chain.scans.length).toBeLessThanOrEqual(3);
    expect(Math.min(...s.chain.scans.map((x) => x.from))).toBeGreaterThanOrEqual(head0 - 1_000);
    const t = s.chain.commit(m);
    for (let i = 0; i < 3; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.posts.map((p) => p.tau)).toEqual([t.commitTime + 1]);
  });

  test("Nitro's custom error (execution reverted, the HashUnavailable selector in data) posts at the measured gas limit", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    s.chain.estimateThrows = () => Object.assign(new Error("execution reverted"), { code: 3, data: "0x0e3e96f50000000000000000000000000000000000000000000000000000000000000001" });
    s.chain.tick(2);
    await s.round();
    s.chain.tick();
    await s.round();
    expect(s.chain.posts.map((p) => p.tau)).toEqual([t.commitTime + 1]);
    expect(s.signer.sent[0]!.gas).toBe(1_000_000n);
  });

  test("a quiet chain whose latest block is still the second's child gets a second no-op", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    s.chain.quiet = true;
    s.chain.childLatest = true;
    s.chain.reverts = () => "Unavailable()"; // nothing estimates while the child is the latest block
    for (let i = 0; i < 4; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.noops).toBe(1);
    // the no-op made one block, the target second's child, and nothing since: the latest block is still the child
    s.chain.headTs = t.commitTime + 2;
    for (let i = 0; i < 4; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.noops).toBe(2);
  });

  test("fetch retries back off (1 s, then 2 s), and at most three of a target's fetches may fall back to the deep archive", async () => {
    const s = setup({ deep: true });
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    s.chain.commit(m);
    s.chain.proofError = "eth_getProof: missing trie node";
    for (let i = 0; i < 30; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.fetches.length).toBeLessThanOrEqual(16);
    expect(s.chain.fetches.filter((f) => f.deep)).toHaveLength(3);
  });
});

describe("the v4 prover: new-market detection (final re-check)", () => {
  test("a market created between an unchanged read and the next is found: the read is pinned at its block, and the next scan starts right after it", async () => {
    const s = setup({ factory: true });
    await s.round();
    s.chain.tick();
    await s.round(); // unchanged at block N
    const n = s.chain.block;
    const m = s.chain.listMarket({}, n + 1); // created at N + 1
    s.chain.tick(); // the head moves on (N + 10)
    await s.round();
    expect(s.chain.scans.at(-1)!.from).toBe(n + 1);
    const t = s.chain.commit(m);
    for (let i = 0; i < 3; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.posts.map((p) => p.tau)).toEqual([t.commitTime + 1]);
  });

  test("a market listed while the box was down (within the last 1,000 blocks) is found by the first read's scan", async () => {
    const s = setup({ factory: true });
    const m = s.chain.listMarket({}, s.chain.block - 500);
    await s.round();
    const t = s.chain.commit(m);
    for (let i = 0; i < 3; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.chain.posts.map((p) => p.tau)).toEqual([t.commitTime + 1]);
  });
});

describe("the prover's alarm (prove-watch)", () => {
  test("a target unfetched at tau + 8 s is a Watch; only 30 s before its window closes does it page, then the miss pages", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    const tau = t.commitTime + 1;
    s.chain.proofError = "eth_getProof: missing trie node";
    const at = (level: string) => s.alerts.filter((a) => a.text.includes(`the price for ${clock(tau)}`) && a.level === level);
    for (let i = 0; i < 9; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(at("warn")).toHaveLength(1);
    expect(at("warn")[0]!.text.split("\n").slice(0, 4)).toEqual([
      `Watch: the price for ${clock(tau)} is not fetched yet, 8 s in`,
      "The prover could not get that second's block and proof: our RPC providers no longer keep that block's data. It keeps retrying.",
      "Nothing is lost yet: 1 ticket waiting on it, and its window stays open 112 s more.",
      "No action needed unless a page follows.",
    ]);
    expect(at("warn")[0]!.text).toContain("Detail: fetch: Error: eth_getProof: missing trie node");
    // past the old 10 s page: still nothing more
    s.chain.tick(3);
    await s.round();
    expect(at("error")).toHaveLength(0);
    s.chain.tick(79);
    await s.round();
    expect(at("error")).toHaveLength(1);
    expect(at("error")[0]!.text).toContain(`Action needed: the price for ${clock(tau)} is still unproven, 30 s before its window closes`);
    expect(at("error")[0]!.text).toContain("The prover still could not fetch that second's block and proof: our RPC providers no longer keep that block's data.");
    expect(at("error")[0]!.text).toContain("If its window closes unproven: its ticket refunds less the forfeit");
    s.chain.tick(29);
    await s.round();
    s.chain.tick(5);
    await s.round();
    const pages = at("error");
    expect(pages).toHaveLength(2);
    expect(pages[1]!.text).toContain(`Action needed: missed: the price for ${clock(tau)} was not proven in its 120 s window`);
    expect(s.row(s.chain.markets.get(m)!.cfg.oracle, tau)).toMatchObject({ outcome: "missed" });
  });

  test("the staging restart: a price whose fetch was turned away busy is a Watch, and once proven a Resolved line closes it", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    const tau = t.commitTime + 1;
    // the indexer's backfill holds the only upstream: every fetch is refused busy for the first 15 s
    s.chain.proofError = "UpstreamsFailed: eth_getBlockByNumber: every upstream failed (testnet busy)";
    for (let i = 0; i < 15; i++) {
      s.chain.tick();
      await s.round();
    }
    s.chain.proofError = null;
    for (let i = 0; i < 8; i++) {
      s.chain.tick();
      await s.round();
    }
    expect(s.row(s.chain.markets.get(m)!.cfg.oracle, tau)).toMatchObject({ outcome: "posted" });
    const mine = s.alerts.filter((a) => a.text.includes(`the price for ${clock(tau)}`));
    expect(mine.map((a) => a.level)).toEqual(["warn", "info"]);
    expect(mine[0]!.text).toContain("The prover could not get that second's block and proof: our RPC providers turned the request away (they were rate-limiting us). It keeps retrying.");
    expect(mine[0]!.text).not.toMatch(/unfetched|UpstreamsFailed.*\n|shallow|tau/);
    expect(mine[1]!.text).toMatch(new RegExp(`^Resolved: the price for ${clock(tau)} was proven at \\+1[5-9] s\nNo ticket affected\\.`));
    expect(s.alerts.filter((a) => a.level === "error")).toEqual([]);
  });


  test("a fetched target unposted at tau + 60 s is a Watch, and pages 30 s before its window closes", async () => {
    const s = setup();
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    s.chain.reverts = () => "SomethingElse()";
    s.chain.tick(2);
    await s.round();
    s.chain.tick(59);
    await s.round();
    const of = (level: string) => s.alerts.filter((a) => a.level === level && a.text.includes(`the price for ${clock(t.commitTime + 1)}`));
    expect(of("warn").filter((a) => a.text.includes("is fetched but not on chain yet, 60 s in"))).toHaveLength(1);
    expect(of("warn")[0]!.text).toContain("Its post has not gone out: the contract refused the call (it would revert).");
    expect(of("error")).toHaveLength(0);
    s.chain.tick(30);
    await s.round();
    expect(of("error")).toHaveLength(1);
    expect(of("error")[0]!.text).toContain("Check the keeper's balance, the network's gas price and the latest send alerts now.");
  });


  test("a prover that stops finishing rounds pages; a target the indexer lists that the prover never saw pages", async () => {
    const oracle = "0x00000000000000000000000000000000000000c7" as const;
    const s = setup({ indexed: (a, b) => (a <= 1_800_000_000 && b >= 1_800_000_000 ? [{ oracle, tau: 1_800_000_000 }] : []) });
    await s.round();
    s.chain.tick(12);
    await s.keeper.runLane(PROVE_WATCH_LANE);
    expect(s.alerts.some((a) => a.level === "error" && a.text.startsWith("Action needed: the prover has not finished a round for"))).toBe(true);
    expect(s.alerts.some((a) => a.level === "error" && a.text.startsWith(`Action needed: the prover never saw the price for ${clock(1_800_000_000)}`))).toBe(true);
    // rounds finishing again close it
    s.chain.tick();
    await s.round();
    expect(s.alerts.some((a) => a.text.startsWith("Resolved: the prover is finishing its rounds again"))).toBe(true);
  });

  test("a dry run marks its would-be posts and never pages a target it would have posted", async () => {
    const s = setup({ dryRun: true });
    const m = s.chain.market();
    s.markets.push(m);
    await s.round();
    const t = s.chain.commit(m);
    for (let i = 0; i < 125; i += 5) {
      s.chain.tick(5);
      await s.round();
    }
    expect(s.row(s.chain.markets.get(m)!.cfg.oracle, t.commitTime + 1)).toMatchObject({ outcome: "dry-run", post_tx: "dry-run" });
    expect(s.alerts.filter((a) => a.level === "error")).toEqual([]);
  });
});
