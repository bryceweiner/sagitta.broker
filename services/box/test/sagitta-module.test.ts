// The indexer's upstreams on the box's routing: one per box upstream, pinned to it, with the box's errors read the way
// the engine classifies them (a range failure halves the chunk; a chain answer keeps its code).

import { describe, expect, test } from "bun:test";
import { type AuditReport, Indexer, isRangeError, openDb, RpcError as IndexerRpcError, silentLogger } from "@sagitta/indexer";
import type { BoxConfig } from "../src/config";
import type { RpcClient } from "../src/rpc/client";
import { RpcError, UpstreamsFailed } from "../src/rpc/errors";
import { LIMITS } from "../src/rpc/upstreams";
import { Secret } from "../src/secret";
import { apiDeployment, auditAlert, indexerHealth, indexerUpstreams, INDEXER_TICK_STALE_MS, sagittaModules } from "../src/sagitta/module";
import { FakeChain, FakeUpstream } from "../../indexer/test/fake-chain";

const spec = (name: string, l: (typeof LIMITS)[keyof typeof LIMITS]) => ({ name, url: new Secret("https://example.invalid"), ...l });

describe("the indexer module", () => {
  test("one pinned upstream per box upstream, with its log limits", async () => {
    const seen: unknown[] = [];
    const rpc = { call: async (method: string, params: unknown[], o: unknown) => (seen.push([method, params, o]), "0x10") } as unknown as RpcClient;
    const ups = indexerUpstreams(rpc, { upstreams: [spec("orbitflare", LIMITS.orbitflare), spec("publicnode", LIMITS.publicnode)] } as Pick<BoxConfig, "upstreams">);
    expect(ups.map((u) => [u.name, u.maxLogRange, u.maxLogAddresses])).toEqual([
      ["orbitflare", 150, undefined],
      ["publicnode", 90, 10],
    ]);
    expect(await ups[1]!.request("eth_blockNumber", [])).toBe("0x10");
    expect(seen).toEqual([["eth_blockNumber", [], { priority: "indexer", only: "publicnode" }]]);
    // Pinax, the prover's deep archive, is never the indexer's: its free quota is spent on late proofs only
    const withPinax = indexerUpstreams(rpc, { upstreams: [spec("orbitflare", LIMITS.orbitflare), { ...spec("pinax", LIMITS.pinax), reserved: true }] } as Pick<BoxConfig, "upstreams">);
    expect(withPinax.map((u) => u.name)).toEqual(["orbitflare"]);
  });

  test("health: lag, the last tick and its age, the audit; a tick older than two minutes is stale", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(100);
    let t = 1_000_000;
    const ix = new Indexer({ db: openDb(), upstreams: [new FakeUpstream(chain, { name: "a" }), new FakeUpstream(chain, { name: "b" })], log: silentLogger, now: () => t, audit: {} });
    ix.use({ name: "p", sources: () => [{ id: "s", addresses: ["0x00000000000000000000000000000000000000b0"], topic0: [`0x${"11".repeat(32)}`], startBlock: 1_001, handle: () => undefined }] });
    expect(indexerHealth(ix, t).state).toBe("starting");
    await ix.syncToHead();
    const h = indexerHealth(ix, t);
    expect(h).toMatchObject({ state: "ok", caught_up: true, lag_blocks: 0, last_tick_age_s: 0, filter_addresses: 1 });
    expect(h.audit).not.toBeNull();
    expect(indexerHealth(ix, t + INDEXER_TICK_STALE_MS + 1).state).toBe("stale");
  });

  test("the audit's alerts: a rollback warns, a range given up on pages, a match or a skip says nothing", () => {
    const base: AuditReport = { at: 1, from: 100, to: 200, upstream: "official", servedBy: ["orbitflare"], stored: 3, found: 4, missing: [{ block: 150, logIndex: 2 }], extra: [], missingCount: 1, extraCount: 0, action: "rollback", tries: 1 };
    const rollback = auditAlert(base)!;
    expect(rollback.level).toBe("warn");
    expect(rollback.alert.headline).toBe("the indexer found a gap in its logs and is reading blocks 100-200 again");
    expect(rollback.alert.what).toContain("1 log(s) official has and the store lacks (first at block 150, index 2). It rolled back to block 99");
    expect(rollback.alert.todo).toBe("No action needed unless it repeats.");
    const gaveUp = auditAlert({ ...base, action: "gave-up", tries: 3 })!;
    expect(gaveUp.level).toBe("error");
    expect(gaveUp.alert.users).toContain("nothing on chain is affected");
    expect(auditAlert({ ...base, action: "match", missing: [], missingCount: 0 })).toBeNull();
    expect(auditAlert({ ...base, action: "skipped" })).toBeNull();
  });

  test("errors: a chain answer keeps its code, a log range fault reads as a range error", async () => {
    const fail = (err: Error) => ({ call: async () => Promise.reject(err) }) as unknown as RpcClient;
    const [answer] = indexerUpstreams(fail(new RpcError({ code: 3, message: "execution reverted", data: "0x12" }, "official")), { upstreams: [spec("official", LIMITS.official)] } as never);
    const e1 = await answer!.request("eth_call", []).catch((e) => e);
    expect(e1).toBeInstanceOf(IndexerRpcError);
    expect(e1).toMatchObject({ code: 3, data: "0x12" });
    const [range] = indexerUpstreams(fail(new UpstreamsFailed("eth_getLogs", [{ upstream: "official", kind: "rpc", code: -32000, detail: "query returned more than 10000 results" }])), { upstreams: [spec("official", LIMITS.official)] } as never);
    expect(isRangeError(await range!.request("eth_getLogs", [{}]).catch((e) => e))).toBe(true);
    const [busy] = indexerUpstreams(fail(new UpstreamsFailed("eth_blockNumber", [{ upstream: "official", kind: "busy", detail: "queue full" }])), { upstreams: [spec("official", LIMITS.official)] } as never);
    expect(isRangeError(await busy!.request("eth_blockNumber", []).catch((e) => e))).toBe(false);
  });

  test("modules: the indexer, then the API, then the share cards on its snapshot; no deployment means no store and empty answers", () => {
    expect(sagittaModules().map((m) => m.name)).toEqual(["indexer", "api", "og"]);
    expect(apiDeployment({ deployment: null })).toBeNull();
  });
});
