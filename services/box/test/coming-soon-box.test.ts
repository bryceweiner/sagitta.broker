// COMING_SOON closes only the public surface, never the box's internals (follow-up, 2026-11-09): with a complete record, or the
// setup's WATCH_* contracts, the whole box runs behind the closed front. The keeper's chores run and its alerts reach
// Telegram, the database is open, while every API-host request still gets 401 "Unauthorized", the site's hosts get the
// landing page, and only the box's own loopback /health answers, with the mode and the usual checks. The record here is
// a complete fixture: the staging deployment record, held on a mainnet config. Nothing leaves 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Box, createBox } from "../src/app";
import { closedOnly, loadConfig } from "../src/config";
import { silentLogger } from "../src/log";
import type { BoxModule } from "../src/module";
import { LANDING_CSP, LANDING_DIR } from "../src/site/landing";
import { elysiumRecord } from "./elysium-record";
import { eventually, FAKE, type FakeRpc, fakeRpc, type FakeTelegram, fakeTelegram, type RpcHandler, defaultHandler, tempDir } from "./fakes";

const PAGE = readFileSync(join(LANDING_DIR, "index.html"), "utf8");
const EDGE = { "cf-connecting-ip": "198.51.100.7", "cf-ray": "8f00000000000000-AMS" };
/** No log on the fake chain: the governance watch reads an empty history. */
const quiet: RpcHandler = (method, params, req) => (method === "eth_getLogs" ? { result: [] } : defaultHandler(method, params, req));

/** Only 127.0.0.1 may be reached: any other URL fails the call (and so the test). */
const localOnly = async (url: string, init: RequestInit) => {
  if (!new URL(url).hostname.startsWith("127.")) throw new Error(`no network in this test: ${new URL(url).hostname}`);
  return fetch(url, init);
};

const ran: string[] = [];
/** A module chore that runs in the keeper's loop and raises an alert, as the box's own chores do. */
const probe: BoxModule = {
  name: "probe",
  chores: (deps) => [
    {
      name: "probe-chore",
      run: async () => {
        ran.push("probe-chore");
        if (ran.length === 1) deps.alerts.warn({ headline: "probe chore ran behind the closed front" });
      },
    },
  ],
};

describe("the whole box behind the closed front (a complete record)", () => {
  let box: Box;
  let official: FakeRpc;
  let publicnode: FakeRpc;
  let telegram: FakeTelegram;
  let tmp: ReturnType<typeof tempDir>;

  beforeAll(async () => {
    official = fakeRpc(quiet);
    publicnode = fakeRpc(quiet);
    telegram = fakeTelegram();
    tmp = tempDir();
    const base = loadConfig({
      COMING_SOON: "1",
      BOX_PORT: "0",
      BOX_DATA_DIR: tmp.dir,
      BOX_REVISION: "abc123",
      ELYSIUM_RPC_URL: official.url,
      ELYSIUM_PUBLIC_RPC_URL: publicnode.url,
      TELEGRAM_BOT_TOKEN: FAKE.telegramToken,
      TELEGRAM_OPS_CHAT_ID: "-1001",
      TELEGRAM_API_URL: telegram.url,
      KEEPER_LOOP_MS: "60000",
      LISTINGS_ENABLED: "0",
    }, { elysium: elysiumRecord(99_901) });
    // a deployed record: the box on Elysium mainnet with everything behind the front
    const config = base;
    expect(config.deployment).not.toBeNull();
    expect(closedOnly(config)).toBe(false);
    box = await createBox(config, { log: silentLogger, modules: [probe], fetch: localOnly, schedules: false, rpcOptions: { probeIntervalMs: 0 }, telegramOptions: { gatherMs: 0 } });
  });

  afterAll(async () => {
    await box?.stop();
    for (const s of [official, publicnode, telegram]) s?.stop();
    tmp?.cleanup();
  });

  test("the keeper runs its chores (the record's governance watch among them) and its alerts reach Telegram", async () => {
    await eventually(() => ran.length > 0 && box.keeper.status().rounds > 0, 10_000);
    const chores = box.keeper.status().chores;
    for (const c of ["chain-head", "governance", "probe-chore"]) expect(chores, c).toContain(c);
    await eventually(() => telegram.messages.some((m) => m.text.includes("probe chore ran behind the closed front")), 5_000);
    // the chain was read for the keeper: the box behind the front is the usual one
    expect(official.methods().concat(publicnode.methods())).toContain("eth_blockNumber");
    // its database is open
    expect(existsSync(join(tmp.dir, "box.sqlite"))).toBe(true);
  });

  test("the API host still answers every request 401 Unauthorized", async () => {
    for (const [method, path] of [["GET", "/api/markets"], ["GET", "/health"], ["POST", "/api/session"], ["OPTIONS", "/api/markets"], ["GET", "/api"], ["DELETE", "/api/keys"]] as const) {
      const res = await fetch(`${box.url}${path}`, { method, headers: { host: "api.sagitta.broker", ...EDGE }, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(await res.text()).toBe("Unauthorized");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("the site's hosts get the landing page", async () => {
    for (const host of ["sagitta.broker", "www.sagitta.broker"]) {
      const res = await fetch(`${box.url}/m/pons`, { headers: { host, ...EDGE } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe(LANDING_CSP);
      expect(await res.text()).toBe(PAGE);
    }
  });

  test("the box's own /health reports the mode and the usual checks", async () => {
    const res = await fetch(`${box.url}/health`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    // the two things deploy.sh's health check reads
    expect(raw).toContain('"mode":"coming_soon"');
    expect(raw).toMatch(/"checks":\{[^}]*"keeper":"(starting|ok|stale)"/);
    const body = JSON.parse(raw) as { checks: Record<string, string>; keeper: { chores: string[] } | null; network: string };
    expect(body.network).toBe("mainnet");
    expect(Object.keys(body.checks).sort()).toEqual(["backup", "db", "indexer", "keeper", "prover", "rpc"]);
    expect(body.checks.db).toBe("ok");
    expect(body.keeper?.chores).toContain("governance");
    const head = await fetch(`${box.url}/health`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("main.ts with COMING_SOON and the setup's WATCH_* contracts", () => {
  test("runs the whole box behind the closed front: a database, the keeper, 401 outside, the checks inside", async () => {
    const home = tempDir();
    const data = tempDir();
    const rpc = fakeRpc(quiet);
    try {
      const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "..", "src", "main.ts")], {
        cwd: home.dir,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home.dir,
          COMING_SOON: "1",
          BOX_PORT: "0",
          BOX_DATA_DIR: data.dir,
          ELYSIUM_RPC_URL: rpc.url,
          ELYSIUM_PUBLIC_RPC_URL: rpc.url,
          LISTINGS_ENABLED: "0",
          WATCH_TIMELOCK: "0x00000000000000000000000000000000000000a1",
          WATCH_SAFE: "0x00000000000000000000000000000000000000a2",
          WATCH_REGISTRY: "0x00000000000000000000000000000000000000a3",
          WATCH_BURNVAULT: "0x00000000000000000000000000000000000000a4",
          WATCH_FROM_BLOCK: "4096",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = p.stdout.getReader();
      let out = "";
      const deadline = Date.now() + 30_000;
      while (!/box up .*listen=(\S+)/.test(out) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      const listen = /box up .*listen=(\S+)/.exec(out)?.[1];
      expect(listen, out).toBeDefined();
      expect(out).toMatch(/box up .*mode=COMING_SOON role=api\/primary/);
      expect((await fetch(`http://${listen}/api/markets`, { headers: { host: "api.sagitta.broker", ...EDGE } })).status).toBe(401);
      expect(await (await fetch(`http://${listen}/`, { headers: { host: "sagitta.broker", ...EDGE } })).text()).toBe(PAGE);
      let health: { mode?: string; checks?: Record<string, string> } = {};
      for (let i = 0; i < 50 && health.checks?.keeper !== "ok"; i++) {
        health = (await (await fetch(`http://${listen}/health`)).json()) as typeof health;
        if (health.checks?.keeper !== "ok") await Bun.sleep(200);
      }
      expect(health.mode).toBe("coming_soon");
      expect(health.checks?.keeper).toBe("ok");
      expect(readdirSync(data.dir)).toContain("box.sqlite");
      p.kill("SIGTERM");
      expect(await p.exited).toBe(0);
    } finally {
      rpc.stop();
      home.cleanup();
      data.cleanup();
    }
  }, 60_000);
});
