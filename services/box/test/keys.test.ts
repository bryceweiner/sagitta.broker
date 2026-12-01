// Free API keys (src/api/keys.ts, scripts/api-keys.ts): issue, use, rotate and revoke; challenges that cost no storage
// until used, refused when expired, used, forged, changed, for the other purpose or signed by another address; only
// digests stored, no key in any log; the issuance limits per IP and per address, also under concurrent requests and
// across a restart; ops bans; and the ops script. No network: viem signs locally.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_KEY_PATTERN, KeyChallenge, KeyIssued, KeyRevoked } from "@sagitta/api-types";
import { parseSiweMessage } from "viem/siwe";
import { ApiKeys } from "../src/api/keys";
import { BOX_MIGRATIONS } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { createLogger } from "../src/log";
import { redact, scrub } from "../src/secret";
import { run as opsRun } from "../scripts/api-keys";
import { captureLog, tempDir } from "./fakes";
import { harness, T0, wallet } from "./limits";

describe("the challenge", () => {
  test("names the domain, the chain id, the address, a fresh nonce and a 5-minute expiry", async () => {
    const h = harness();
    const me = wallet();
    const r = await h.call(`/api/keys/challenge?address=${me.address.toLowerCase()}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const c = KeyChallenge.parse(r.body);
    expect(c).toMatchObject({ address: me.address, purpose: "issue", domain: "api.sagitta.broker", chain_id: 4663, expires_at: T0 / 1000 + 300 });
    const m = parseSiweMessage(c.message);
    expect(m).toMatchObject({ domain: "api.sagitta.broker", address: me.address, chainId: 4663, nonce: c.nonce, uri: "https://api.sagitta.broker/api/keys" });
    expect(m.expirationTime?.getTime()).toBe(T0 + 300_000);
    expect(m.statement).toContain("Issue a free Sagitta API key");
    const again = KeyChallenge.parse((await h.call(`/api/keys/challenge?address=${me.address}&purpose=revoke`, { ip: "203.0.113.9" })).body);
    expect(again.nonce).not.toBe(c.nonce);
    expect(parseSiweMessage(again.message).statement).toContain("Revoke");
    expect((await h.call("/api/keys/challenge?address=nope", { ip: "203.0.113.10" })).status).toBe(400);
    expect((await h.call(`/api/keys/challenge?address=${me.address}&purpose=steal`, { ip: "203.0.113.10" })).status).toBe(400);
  });
});

describe("issue, use, rotate, revoke", () => {
  test("a key is issued once, works at once, and is the only one its address has", async () => {
    const h = harness();
    const me = wallet();
    const r = await h.issue(me);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const issued = KeyIssued.parse(r.body);
    expect(issued).toMatchObject({ address: me.address, tier: "key", limit: 3, window_s: 60, rotated: false, created_at: T0 / 1000 });
    expect(API_KEY_PATTERN.test(issued.key)).toBe(true);
    expect(issued.prefix).toBe(issued.key.slice(0, 15));
    // in use: counted against the key, and its last use recorded
    const use = await h.call("/api/markets", { bearer: issued.key, ip: "192.0.2.1" });
    expect(use.status).toBe(200);
    expect(use.headers.get("ratelimit-limit")).toBe("3");
    expect(h.keys.list({ address: me.address })[0]).toMatchObject({ prefix: issued.prefix, last_used_at: T0, revoked: 0, tier: "free" });

    // issuing again rotates: the old key stops, the new one works
    h.advance(1_000);
    const second = KeyIssued.parse((await h.issue(me, "198.51.100.2")).body);
    expect(second.rotated).toBe(true);
    expect(second.key).not.toBe(issued.key);
    expect((await h.call("/api/markets", { bearer: issued.key, ip: "192.0.2.2" })).status).toBe(401);
    expect((await h.call("/api/markets", { bearer: second.key, ip: "192.0.2.2" })).status).toBe(200);
    const rows = h.keys.list({ address: me.address });
    expect(rows.map((k) => [k.prefix, k.revoked, k.revoked_why])).toEqual([
      [second.prefix, 0, null],
      [issued.prefix, 1, "rotated"],
    ]);

    // revoked with a fresh signature: refused from then on; a second revoke finds nothing
    h.advance(1_000);
    const del = await h.call("/api/keys", { method: "DELETE", ip: "198.51.100.3", body: await h.signed(me, "revoke", "198.51.100.3") });
    expect(del.status).toBe(200);
    expect(KeyRevoked.parse(del.body)).toEqual({ address: me.address, revoked: true, prefix: second.prefix });
    const after = await h.call("/api/markets", { bearer: second.key, ip: "192.0.2.3" });
    expect(after.status).toBe(401);
    expect(String(after.body.error)).toContain("revoked");
    h.advance(1_000);
    const none = await h.call("/api/keys", { method: "DELETE", ip: "198.51.100.4", body: await h.signed(me, "revoke", "198.51.100.4") });
    expect(none.status).toBe(404);
    // revoking your own key is no ban: a new one comes at once
    h.advance(1_000);
    expect((await h.issue(me, "198.51.100.5")).status).toBe(200);
  });

  test("only SHA-256 digests are stored: no key in the database file or its WAL", async () => {
    const tmp = tempDir();
    try {
      const h = harness({ dbPath: join(tmp.dir, "box.sqlite") });
      const keys: string[] = [];
      for (let i = 0; i < 3; i++) keys.push((await h.issue(wallet(), `198.51.100.${i + 1}`)).body.key as string);
      const rows = h.db.query<{ hash: string; prefix: string }, []>("SELECT hash, prefix FROM api_keys ORDER BY id").all();
      expect(rows.map((r) => r.hash)).toEqual(keys.map((k) => createHash("sha256").update(k).digest("hex")));
      expect(rows.map((r) => r.prefix)).toEqual(keys.map((k) => k.slice(0, 15)));
      const files = ["box.sqlite", "box.sqlite-wal"].map((f) => join(tmp.dir, f)).filter(existsSync);
      const bytes = Buffer.concat(files.map((f) => readFileSync(f))).toString("latin1");
      for (const k of keys) {
        expect(bytes.includes(k)).toBe(false);
        expect(bytes.includes(k.slice(15))).toBe(false); // the secret part, alone
      }
      h.db.close();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("a challenge is refused", () => {
  test("once it has expired", async () => {
    const h = harness();
    const body = await h.signed(wallet());
    h.advance(300_001);
    const r = await h.call("/api/keys", { body, ip: "203.0.113.20" });
    expect(r.status).toBe(401);
    expect(String(r.body.error)).toContain("expired");
  });

  test("the second time, however it is sent", async () => {
    const h = harness();
    const body = await h.signed(wallet());
    expect((await h.call("/api/keys", { body, ip: "203.0.113.21" })).status).toBe(200);
    const again = await h.call("/api/keys", { body, ip: "203.0.113.22" });
    expect(again.status).toBe(401);
    expect(String(again.body.error)).toContain("used already");
    expect(h.keys.list({}).length).toBe(1);
  });

  test("when another address signed it, or it names another address", async () => {
    const h = harness();
    const me = wallet();
    const thief = wallet();
    const body = await h.signed(me);
    const forged = { ...body, signature: await thief.signMessage({ message: body.message }) };
    const r = await h.call("/api/keys", { body: forged, ip: "203.0.113.23" });
    expect(r.status).toBe(401);
    expect(String(r.body.error)).toContain("not this address's");
    // the thief's own address with my challenge: the challenge was for me
    const mine = await h.signed(me, "issue", "203.0.113.24");
    const claim = await h.call("/api/keys", { body: { ...mine, address: thief.address, signature: await thief.signMessage({ message: mine.message }) }, ip: "203.0.113.25" });
    expect(claim.status).toBe(401);
    expect(String(claim.body.error)).toContain("another address");
    expect(h.keys.list({}).length).toBe(0);
  });

  test("when the message was changed, made up, or was for the other purpose", async () => {
    const h = harness();
    const me = wallet();
    const body = await h.signed(me);
    const changed = body.message.replace("Signing costs nothing", "Signing costs a little");
    const r = await h.call("/api/keys", { body: { ...body, message: changed, signature: await me.signMessage({ message: changed }) }, ip: "203.0.113.26" });
    expect(r.status).toBe(401);
    expect(String(r.body.error)).toContain("not the challenge's");
    const made = "Give me a key\nNonce: abcdefabcdefabcdef";
    expect((await h.call("/api/keys", { body: { address: me.address, message: made, signature: await me.signMessage({ message: made }) }, ip: "203.0.113.27" })).status).toBe(401);
    const revoke = await h.signed(me, "revoke", "203.0.113.28");
    const wrong = await h.call("/api/keys", { body: revoke, ip: "203.0.113.29" });
    expect(wrong.status).toBe(401);
    expect(String(wrong.body.error)).toContain("not to issue one");
  });

  test("a malformed body is a 400", async () => {
    const h = harness();
    expect((await h.call("/api/keys", { body: { address: "0x1" }, ip: "203.0.113.30" })).status).toBe(400);
    const raw = await h.router.handle(new Request("http://box/api/keys", { method: "POST", body: "{not json" }), "203.0.113.31");
    expect(raw.status).toBe(400);
  });
});

describe("challenges cost nothing until they are used", () => {
  test("a flood of challenges writes nothing to the database", async () => {
    const h = harness({ external: 100_000 });
    await h.call(`/api/keys/challenge?address=${wallet().address}`); // the first makes the secret, once
    const changes = () => h.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
    const before = changes();
    for (let i = 0; i < 500; i++) {
      expect((await h.call(`/api/keys/challenge?address=${wallet().address}&purpose=${i % 2 ? "issue" : "revoke"}`, { ip: `198.18.${i >> 8}.${i & 255}` })).status).toBe(200);
    }
    expect(changes()).toBe(before);
    expect(h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM api_key_spent").get()!.n).toBe(0);
  });

  test("a forged nonce or a stretched expiry is refused: the nonce is the API's own HMAC", async () => {
    const h = harness();
    const me = wallet();
    const body = await h.signed(me);
    const nonce = /^Nonce: (\w+)$/m.exec(body.message)![1]!;
    for (const message of [
      body.message.replace(`Nonce: ${nonce}`, `Nonce: ${"ab".repeat(16)}`),
      body.message.replace("Expiration Time: 2026-11-04T12:05:00.000Z", "Expiration Time: 2027-11-04T12:05:00.000Z"),
    ]) {
      const r = await h.call("/api/keys", { body: { ...body, message, signature: await me.signMessage({ message }) }, ip: "203.0.113.35" });
      expect(r.status).toBe(401);
      expect(String(r.body.error)).toContain("not a challenge from this API");
    }
    expect(h.keys.list({}).length).toBe(0);
    // the honest one still works, once
    expect((await h.call("/api/keys", { body, ip: "203.0.113.36" })).status).toBe(200);
  });

  test("a used challenge is kept until it expires, then forgotten; it is refused throughout", async () => {
    const h = harness();
    const body = await h.signed(wallet());
    expect((await h.call("/api/keys", { body, ip: "203.0.113.37" })).status).toBe(200);
    expect(h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM api_key_spent").get()!.n).toBe(1);
    expect(String((await h.call("/api/keys", { body, ip: "203.0.113.38" })).body.error)).toContain("used already");
    h.advance(300_000);
    expect(h.keys.prune()).toBe(1);
    const late = await h.call("/api/keys", { body, ip: "203.0.113.39" });
    expect(late.status).toBe(401);
    expect(String(late.body.error)).toContain("expired");
  });

  test("a restart keeps pending challenges good: the secret is kept in the database, made once", async () => {
    const tmp = tempDir();
    try {
      const dbPath = join(tmp.dir, "box.sqlite");
      const h = harness({ dbPath });
      const me = wallet();
      const body = await h.signed(me);
      // a second process on the same database (the box after a restart) takes it
      const db = openDatabase(dbPath);
      migrate(db, "box", BOX_MIGRATIONS);
      const again = new ApiKeys({ db, chainId: 4663, domain: "api.sagitta.broker", issuePerAddress: 3, issuePerIp: 3, keyLimit: 30, windowMs: 60_000, now: h.now });
      expect(API_KEY_PATTERN.test((await again.issue(body, "203.0.113.40")).key.reveal())).toBe(true);
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM kv WHERE key = 'api_keys.challenge_secret'").get()!.n).toBe(1);
      // another database has another secret: the challenge means nothing there
      const other = openDatabase(":memory:");
      migrate(other, "box", BOX_MIGRATIONS);
      const stranger = new ApiKeys({ db: other, chainId: 4663, domain: "api.sagitta.broker", issuePerAddress: 3, issuePerIp: 3, keyLimit: 30, windowMs: 60_000, now: h.now });
      await expect(stranger.issue(await h.signed(me, "issue", "203.0.113.41"), "203.0.113.41")).rejects.toThrow("not a challenge from this API");
      db.close();
      other.close();
      h.db.close();
    } finally {
      tmp.cleanup();
    }
  });

  test("the secret never reaches a log", async () => {
    const h = harness();
    await h.call(`/api/keys/challenge?address=${wallet().address}`);
    const secret = h.db.query<{ value: string }, []>("SELECT value FROM kv WHERE key = 'api_keys.challenge_secret'").get()!.value;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(scrub(`oops ${secret}`)).not.toContain(secret);
  });
});

describe("issuance limits", () => {
  test("per IP: 3 keys a day, then a 429 with Retry-After; refused attempts do not count", async () => {
    const h = harness({ external: 100 });
    const me = wallet();
    // a bad signature first: refused, and not counted against the IP
    const bad = await h.signed(me, "issue", "203.0.113.40");
    expect((await h.call("/api/keys", { body: { ...bad, signature: await wallet().signMessage({ message: bad.message }) }, ip: "203.0.113.40" })).status).toBe(401);
    for (let i = 0; i < 3; i++) expect((await h.issue(wallet(), "203.0.113.40")).status).toBe(200);
    h.advance(3_600_000);
    const over = await h.issue(wallet(), "203.0.113.40");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe(String(23 * 3600));
    expect(String(over.body.error)).toContain("this IP address");
    // another IP is fine; a day later this one is too
    expect((await h.issue(wallet(), "203.0.113.41")).status).toBe(200);
    h.advance(23 * 3_600_000);
    expect((await h.issue(wallet(), "203.0.113.40")).status).toBe(200);
  });

  test("per IP, under 5 concurrent requests against a cap of 3: exactly 3 keys", async () => {
    const h = harness({ external: 100 });
    const bodies = await Promise.all(Array.from({ length: 5 }, () => h.signed(wallet(), "issue", "203.0.113.45")));
    const out = await Promise.all(bodies.map((body) => h.call("/api/keys", { body, ip: "203.0.113.45" })));
    expect(out.map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429]);
    expect(h.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM api_keys WHERE ip = ?").get("203.0.113.45")!.n).toBe(3);
  });

  test("per IP: counted in the database, so a restart does not reset it; an IPv6 /64 is one caller", async () => {
    const tmp = tempDir();
    try {
      const dbPath = join(tmp.dir, "box.sqlite");
      const h = harness({ dbPath, external: 100 });
      for (let i = 1; i <= 3; i++) expect((await h.issue(wallet(), `2001:db8:5:6::${i}`)).status).toBe(200);
      const db = openDatabase(dbPath);
      const again = new ApiKeys({ db, chainId: 4663, domain: "api.sagitta.broker", issuePerAddress: 3, issuePerIp: 3, keyLimit: 30, windowMs: 60_000, now: h.now });
      await expect(again.issue(await h.signed(wallet(), "issue", "2001:db8:5:6::9"), "2001:db8:5:6::9")).rejects.toThrow("this IP address has had the most keys");
      db.close();
      h.db.close();
    } finally {
      tmp.cleanup();
    }
  });

  test("per address: 3 keys a day (rotations count), then a 429 with Retry-After", async () => {
    const h = harness({ external: 100 });
    const me = wallet();
    for (let i = 0; i < 3; i++) {
      expect((await h.issue(me, `203.0.113.${50 + i}`)).status).toBe(200);
      h.advance(60_000);
    }
    const over = await h.issue(me, "203.0.113.60");
    expect(over.status).toBe(429);
    expect(String(over.body.error)).toContain("this address has had 3 keys");
    expect(Number(over.headers.get("retry-after"))).toBe(86_400 - 180);
    // refused before the challenge was even read: still one active key, and a day later a new one is issued
    expect(h.keys.list({ address: me.address }).filter((k) => !k.revoked)).toHaveLength(1);
    h.advance(86_400_000);
    expect((await h.issue(me, "203.0.113.61")).status).toBe(200);
  });
});

describe("no key in any log", () => {
  test("scrub and redact keep a key's first 15 characters and drop the rest, whatever comes before it", () => {
    const key = "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw";
    for (const f of [scrub, redact]) {
      for (const text of [`auth failed for Bearer ${key} from x`, `authorization=Bearer%20${key}`, `x_${key}`, `key=${key}&n=1`, `"${key}"`, `9${key}`]) {
        const out = f(text);
        expect(out, text).not.toContain(key.slice(15));
        expect(out, text).toContain("sk_sag_Qm9fWx3a[redacted]");
      }
    }
    // a shown prefix alone is left as it is
    expect(scrub("revoked sk_sag_Qm9fWx3a")).toBe("revoked sk_sag_Qm9fWx3a");
  });

  test("a handler that throws with a key in its message logs it scrubbed", async () => {
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: false });
    const key = "sk_sag_Qm9fWx3a5tTq0yNn2JcRk8b1Lh4vDe7Ui6oPzAsXgYw";
    log.warn("odd key", { key });
    expect(cap.lines.join("\n")).not.toContain(key);
  });
});

describe("scripts/api-keys.ts (ops)", () => {
  test("lists and revokes by address or prefix, printing prefixes only", async () => {
    const tmp = tempDir();
    try {
      const dbPath = join(tmp.dir, "box.sqlite");
      const h = harness({ dbPath, external: 100 });
      const a = wallet();
      const b = wallet();
      const ka = (await h.issue(a)).body.key as string;
      const kb = (await h.issue(b, "198.51.100.7")).body.key as string;
      const ops = (argv: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const code = opsRun([...argv, "--db", dbPath], {}, { out: (l) => out.push(l), err: (l) => err.push(l) });
        return { code, out, err, all: [...out, ...err].join("\n") };
      };
      const listed = ops(["list", "--address", a.address]);
      expect(listed.code).toBe(0);
      expect(listed.out).toHaveLength(1);
      expect(listed.out[0]).toContain(ka.slice(0, 15));
      expect(listed.out[0]).toContain(a.address.toLowerCase());
      expect(listed.out[0]).toContain("active");
      expect(ops(["list"]).out).toHaveLength(2);
      const byPrefix = ops(["revoke", "--prefix", kb.slice(0, 15)]);
      expect(byPrefix).toMatchObject({ code: 0, out: [`revoked ${kb.slice(0, 15)}`, `banned ${b.address.toLowerCase()}: no new key until unban`] });
      expect((await h.call("/api/markets", { bearer: kb, ip: "192.0.2.50" })).status).toBe(401);
      expect((await h.call("/api/markets", { bearer: ka, ip: "192.0.2.50" })).status).toBe(200);
      expect(ops(["revoke", "--address", a.address])).toMatchObject({ code: 0, out: [`revoked ${ka.slice(0, 15)}`, `banned ${a.address.toLowerCase()}: no new key until unban`] });
      expect((await h.call("/api/markets", { bearer: ka, ip: "192.0.2.51" })).status).toBe(401);
      expect(ops(["list", "--address", a.address]).out[0]).toContain("revoked");
      expect(ops(["list", "--address", a.address]).out[0]).toContain("address banned");
      // a banned address gets no new key: refused before its signature is even read
      h.advance(1_000);
      const refused = await h.issue(a, "198.51.100.30");
      expect(refused.status).toBe(403);
      expect(String(refused.body.error)).toContain("revoked by the operators");
      // until ops lifts it
      expect(ops(["unban", "--address", a.address])).toMatchObject({ code: 0, out: [`unbanned ${a.address.toLowerCase()}: it may get a key again`] });
      expect(ops(["unban", "--address", a.address]).code).toBe(1);
      h.advance(1_000);
      expect((await h.issue(a, "198.51.100.31")).status).toBe(200);
      // a ban needs no key to revoke
      const c = wallet();
      expect(ops(["revoke", "--address", c.address])).toMatchObject({ code: 0, out: [`banned ${c.address.toLowerCase()}: no new key until unban`] });
      expect((await h.issue(c, "198.51.100.32")).status).toBe(403);
      expect(ops(["revoke", "--prefix", "sk_sag_zzzzzzzz"]).code).toBe(1);
      expect(ops(["unban"]).code).toBe(64);
      // usage: never a whole key, and one selector for a revoke
      expect(ops(["list", "--prefix", ka]).code).toBe(64);
      expect(ops(["revoke"]).code).toBe(64);
      expect(ops(["fly"]).code).toBe(64);
      for (const r of [listed, byPrefix]) for (const k of [ka, kb]) expect(r.all).not.toContain(k);
      h.db.close();
    } finally {
      tmp.cleanup();
    }
  });
});
