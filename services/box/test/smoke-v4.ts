// A local smoke of the v4 lanes (not a test file: run it with `bun test/smoke-v4.ts`). The real KeeperLoop running on
// its own timers, the real prover, alarm and burn chores, on the fake chain (v4-fake-chain.ts) with a signer that
// applies each send at once. Nothing touches a network.
//   1. real time: a ticket committed now is posted within seconds of its target second (tau = commit + 1);
//   2. real time: while freezeDue(), the tickets committed by the due moment are posted, marked as a due freeze;
//   3. a clock 120× fast: the burn lane posts the window's grid second and burns inside the window; the burn credits
//      the keeper the grid fee of each reading it used, prover-fees reads GridFeeCredited off the vault and counts it as
//      income in the net spend at credit time, and burn-claim collects it once worth the gas;
//   4. a clock 60× fast: a target whose proof cannot be fetched is a Watch at tau + 8, pages 30 s before its window
//      closes (tau + 90) and pages the miss when it closes.

import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { Alerts } from "../src/alerts/alerts";
import { clock } from "../src/alerts/format";
import { BURN_LANE, burnChores } from "../src/keeper/burn";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop } from "../src/keeper/loop";
import { PROVE_FETCH_LANE, PROVE_MARKETS_LANE, PROVE_WATCH_LANE, PROVER_LANE, proverChores, proveWatchChore } from "../src/keeper/prover";
import { spendWindow, proverFeesChore } from "../src/keeper/spend";
import { createLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/logs";
import { addr, FakeV4Chain, KEEPER, ROOTS, VAULT, v4Signer } from "./v4-fake-chain";

const D = { ...STAGING_DEPLOYMENT!, multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" as const, stateRoots: ROOTS };
const noRpc: BoundRpc = { priority: "keeper", call: () => Promise.reject(new Error("no rpc")), callWithMeta: () => Promise.reject(new Error("no rpc")), getLogs: () => Promise.reject(new Error("no rpc")) };
const results: string[] = [];
const say = (s: string) => {
  results.push(s);
  console.log(s);
};

/** A box on the fake chain with a clock `speed` times real time; the chain's seconds follow it. */
function box(speed: number, o: { burn?: boolean } = {}) {
  const t0 = Date.now();
  const start = Math.floor(t0 / 1000) * 1000;
  const now = () => start + (Date.now() - t0) * speed;
  const chain = new FakeV4Chain();
  const timer = setInterval(() => {
    const ts = Math.floor(now() / 1000);
    if (ts > chain.ts) chain.tick(ts - chain.ts);
  }, Math.max(5, Math.floor(100 / speed)));
  chain.ts = Math.floor(now() / 1000);
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const alerts: { at: number; level: string; text: string }[] = [];
  const log = createLogger({ sink: () => undefined, journald: false });
  const a = new Alerts({ log, telegram: null, label: "smoke", dedupeMs: 0, now, tap: (x) => void alerts.push({ at: now(), level: x.level, text: x.text }) });
  const markets: `0x${string}`[] = [];
  const { prove, fetch, markets: newMarkets } = proverChores({ deployment: D, markets: () => markets, chain: () => chain, keeper: KEEPER, role: "primary", standbyMs: [4_000, 7_000], order: "exposure", loopMs: 1_000, v4Factory: "0x00000000000000000000000000000000000000f4" });
  const registry = new ChoreRegistry()
    .lane({ name: PROVER_LANE, loopMs: Math.max(5, 1_000 / speed), roundGasCap: 40_000_000n, capWindowMs: 60_000 })
    .lane({ name: PROVE_FETCH_LANE, loopMs: Math.max(5, 250 / speed) })
    .lane({ name: PROVE_WATCH_LANE, loopMs: Math.max(5, 1_000 / speed) })
    .lane({ name: PROVE_MARKETS_LANE, loopMs: Math.max(5, 2_000 / speed) })
    .register(prove, fetch, newMarkets, proveWatchChore({ role: "primary" }));
  if (o.burn) {
    const [burn, , claim] = burnChores({ deployment: D, burnVault: VAULT, chain: () => chain, keeper: KEEPER, role: "primary", standbyMs: [4_000, 6_000], minWei: 3n * 10n ** 15n, gridCapWei: 2n * 10n ** 15n });
    registry.lane({ name: BURN_LANE, loopMs: Math.max(5, 1_000 / speed) }).register(burn!, claim!);
    // the keeper's income, read from the chain's logs as on a box: proof fees, and the vault's grid fees
    registry.lane({ name: "prover-fees", loopMs: Math.max(5, 60_000 / speed) }).register(proverFeesChore({ keeper: KEEPER, markets: () => markets, burnVault: VAULT }));
  }
  const keeper = new KeeperLoop({ registry, rpc: o.burn ? chain.rpc() : noRpc, db, kv, log, alerts: a, dryRun: false, loopMs: 60_000, signer: v4Signer(chain), now, jitter: 0, minLoopMs: 1 });
  const stop = async () => {
    await keeper.stop();
    clearInterval(timer);
    db.close();
  };
  return { chain, db, alerts, markets, keeper, now, stop };
}

const realWait = (ms: number) => Bun.sleep(ms);

// 1 and 2: real time
{
  const b = box(1);
  const m = b.chain.market();
  const f = b.chain.market();
  b.markets.push(m, f);
  b.keeper.start();
  await realWait(1_200);
  // a market listed now, on no market list: seen from the factory's nonce, its first ticket posted
  const fresh = b.chain.listMarket();
  const listedAt = Date.now();
  await realWait(2_200);
  const ft0 = b.chain.commit(fresh);
  const t = b.chain.commit(m);
  const tau = t.commitTime + 1;
  // a due freeze on f: its run fell due at the commit's second; a ticket committed by then
  const due = b.chain.ts;
  const ft = b.chain.commit(f, { commitTime: due });
  b.chain.setState(f, { freezeDue: true, lastLossAt: due });
  const committedAt = Date.now();
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && b.chain.posts.filter((p) => p.tau === tau).length < 1) await realWait(50);
  const post = b.chain.posts.find((p) => p.tau === tau);
  const landedMs = Date.now();
  say(
    post
      ? `1. ticket target: committed at second ${t.commitTime}, target ${tau}; posted at chain second ${post.at} (${post.at - (tau + 1)} s after the target second ended, ${((landedMs - committedAt) / 1000).toFixed(2)} s after the commit, via ${post.via}, ${post.oracles.length} pool(s))`
      : "1. ticket target: NOT POSTED within 8 s",
  );
  await realWait(1_200);
  const row = b.db.query<{ freeze_due: number; outcome: string | null; kind: string }, [string, number]>("SELECT freeze_due, outcome, kind FROM proof_target WHERE oracle = ? AND tau = ?").get(b.chain.markets.get(f)!.cfg.oracle.toLowerCase(), ft.commitTime + 1);
  const freshPost = b.chain.posts.find((p) => p.tau === ft0.commitTime + 1 && p.oracles.includes(b.chain.markets.get(fresh)!.cfg.oracle));
  say(`1b. new market: listed ${((Date.now() - listedAt) / 1000).toFixed(1)} s ago on no market list; its first ticket (target ${ft0.commitTime + 1}) ${freshPost ? `posted at chain second ${freshPost.at}` : "NOT POSTED"}`);
  say(`2. freezeDue: the ticket committed at the due moment ${due} (target ${ft.commitTime + 1}) is ${row ? `logged freeze_due=${row.freeze_due}, outcome ${row.outcome ?? "open"}` : "NOT LOGGED"}; posts so far: ${b.chain.posts.map((p) => `${p.tau}(${p.oracles.length})`).join(", ")}`);
  await b.stop();
}

// 3: the burn, 120× fast
{
  const b = box(120, { burn: true });
  const oracle = addr("0c");
  b.chain.vaultOracle = oracle;
  b.chain.vaultState = { ...b.chain.vaultState, token: addr("70"), priceSource: addr("71"), burner: addr("72"), maxSpend: 6n * 10n ** 15n, previewSpend: 5n * 10n ** 15n, balance: 10n ** 17n };
  const k = Math.floor(b.chain.ts / 600) + 1;
  // the three grid seconds before window k were posted earlier
  for (let i = 1; i <= 3; i++) b.chain.postBy(oracle, (k - i) * 600 - 1, KEEPER);
  b.keeper.start();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && b.chain.burns.length === 0) await realWait(20);
  const grid = b.chain.posts.find((p) => p.tau === k * 600 - 1);
  const burn = b.chain.burns[0];
  say(
    burn && grid
      ? `3. burn: grid(${k}) = ${k * 600 - 1} posted at second ${grid.at} (window opened at ${k * 600}); buyAndBurn at second ${burn.at}, ${burn.at - k * 600} s into the 10 s window`
      : `3. burn: ${grid ? "grid posted" : "NO grid post"}, ${burn ? "burned" : "NO BURN within the window"}`,
  );
  // the credits: income once prover-fees reads them (20 blocks behind the head), then the claim, away from the window
  const fee = b.chain.vaultState.gridFee;
  const income = () => spendWindow(b.db, b.now()).gridFees;
  const until = Date.now() + 10_000;
  while (Date.now() < until && (income() === 0n || b.chain.claims.length === 0)) await realWait(20);
  const w = spendWindow(b.db, b.now());
  const credited = b.chain.credits.filter((c) => c.poster === KEEPER.toLowerCase() && burn && c.at === burn.at);
  const claim = b.chain.claims[0];
  say(
    `3b. grid fees: the burn credited the keeper ${credited.length} × ${fee} wei (grid ${credited.map((c) => c.tau).join(", ")}); prover-fees counted ${w.gridFees} wei as income at credit time: ` +
      `the hour's net ${w.net} wei = gas ${w.gas} − fees ${w.fees}, the grid's net ${w.gridNet} wei = gas ${w.grid} − grid fees ${w.gridFees}; ` +
      (claim ? `claimed ${claim.amount} wei to ${claim.to} at second ${claim.at} (${claim.at % 600} s into its window)` : "NO CLAIM"),
  );
  await b.stop();
}

// 4: a missed proof, 60× fast
{
  const b = box(60);
  const m = b.chain.market();
  b.markets.push(m);
  b.chain.proofError = "eth_getProof: missing trie node (past the node's reach)";
  b.keeper.start();
  await realWait(100);
  const t = b.chain.commit(m);
  const tau = t.commitTime + 1;
  const deadline = Date.now() + 6_000;
  const at = clock(tau);
  while (Date.now() < deadline && !b.alerts.some((a) => a.text.includes(`missed: the price for ${at}`))) await realWait(20);
  const of = (re: RegExp) => b.alerts.find((a) => re.test(a.text) && a.text.includes(`the price for ${at}`));
  const warn = of(/is not fetched yet, \d+ s in/);
  const page = of(/is still unproven, \d+ s before its window closes/);
  const miss = of(/^Action needed: missed:/);
  const s = (x: { at: number } | undefined) => (x ? `${(x.at / 1000 - tau).toFixed(1)} s` : "never");
  say(`4. missed proof: target ${tau}; watch at tau + ${s(warn)} (${warn?.level ?? "-"}), page at tau + ${s(page)} (${page?.level ?? "-"}), miss paged at tau + ${s(miss)} (${miss?.level ?? "-"})`);
  await b.stop();
}

console.log("\nsmoke results:\n" + results.join("\n"));
