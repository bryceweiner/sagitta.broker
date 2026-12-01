// A local smoke of the keeper's lanes (not a test file: run it with `bun test/smoke-lanes.ts`). The real KeeperLoop,
// the real market chores on the fake chain (keeper-fake-chain.ts), a dry run, KEEPER_SEND_MS 1 s, and a slow watch
// chore that takes 4 s per run in a lane of its own. It prints when each lane ran what: the execute goes out within
// about a second of a ticket maturing while the slow chore is still reading.

import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { Alerts } from "../src/alerts/alerts";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop, SEND_LANE } from "../src/keeper/loop";
import { MarketDirectory } from "../src/keeper/markets";
import { marketChores } from "../src/keeper/work";
import { createLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/logs";
import { FakeChain, market } from "./keeper-fake-chain";

const D = { ...STAGING_DEPLOYMENT!, multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" as const };
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(2).padStart(6)} s`;
const lines: string[] = [];
const say = (s: string) => {
  const line = `${at()}  ${s}`;
  lines.push(line);
  console.log(line);
};

const db = openDatabase(":memory:");
migrate(db, "box", BOX_MIGRATIONS);
const kv = new Kv(db);
const log = createLogger({
  sink: (line: string) => {
    if (/DRY |chore failed/.test(line)) say(`log: ${line.replace(/^.*?(DRY|chore failed)/, "$1").slice(0, 110)}`);
  },
  journald: false,
});
const chain = new FakeChain([market({ createdAt: 100 })]);
const m = [...chain.markets.values()][0]!;
const directory = new MarketDirectory({ factory: D.core.factory, registry: D.core.registry, fromBlock: 50, indexerDb: null });
const noRpc: BoundRpc = { priority: "keeper", call: () => Promise.reject(new Error("no rpc")), callWithMeta: () => Promise.reject(new Error("no rpc")), getLogs: () => Promise.reject(new Error("no rpc")) };
const registry = new ChoreRegistry()
  .lane({ name: SEND_LANE, loopMs: 1_000 })
  .register(
    ...marketChores({
      deployment: D,
      directory,
      chain: () => chain,
      policy: { keeper: "0x000000000000000000000000000000000000beef", requireProfit: false, marginBps: 0, maxTickets: 64, maxSends: 16, minClaimWei: 0n, minCollectWei: 0n, feedTicketWei: 0n },
    }),
    {
      name: "slow-scan",
      timeoutMs: 10_000,
      async run() {
        say("slow-scan: started (4 s of reading)");
        await Bun.sleep(4_000);
        say("slow-scan: done");
      },
    },
  );
const keeper = new KeeperLoop({ registry, rpc: noRpc, db, kv, log, alerts: new Alerts({ log, telegram: null, label: "smoke" }), dryRun: true, loopMs: 60_000, jitter: 0 });
say(`lanes: ${keeper.status().lanes.map((l) => `${l.name} every ${l.loopMs / 1000} s (${l.chores.join(", ")})`).join("; ")}`);
keeper.start();
await Bun.sleep(1_500);
// a ticket matures while the slow scan is mid-read
m.bounty = 10n ** 15n;
m.work = { ...m.work, executable: true, barrier: 1_000 };
say("ticket matured on the fake chain");
await Bun.sleep(3_500);
await keeper.stop();
const rounds = db.query<{ lane: string; n: number }, []>("SELECT lane, COUNT(*) AS n FROM keeper_rounds GROUP BY lane ORDER BY lane").all();
say(`rounds recorded by lane: ${rounds.map((r) => `${r.lane} ${r.n}`).join(", ")}`);
const matured = lines.findIndex((l) => l.includes("ticket matured"));
const dry = lines.slice(matured).find((l) => l.includes("DRY execute"));
const slowDone = lines.find((l) => l.includes("slow-scan: done"));
say(`execute after maturity: ${dry ? dry.trim().split(" ")[0] : "none"} s; slow scan finished at ${slowDone ? slowDone.trim().split(" ")[0] : "?"} s`);
db.close();
