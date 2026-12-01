// Free API keys (owner, 2026-11-07).
//
// Identity is a wallet signature, the only one Sagitta has:
// - GET /api/keys/challenge?address=&purpose= returns a Sign-In with Ethereum (EIP-4361) message naming this API's
//   domain, the chain id, the address, a nonce and a 5-minute expiry. Nothing is stored: the nonce is an HMAC of the
//   address, the purpose and the expiry under a secret the box keeps in its database (made once, so a restart keeps
//   pending challenges good), so a flood of challenges writes nothing.
// - POST /api/keys (issue) or DELETE /api/keys (revoke) takes { address, message, signature }. The message must be the
//   one this API would have given that address for that purpose and expiry (the HMAC proves it), unexpired, and the
//   EIP-191 signature must recover to the address (viem). Only then is the nonce stored, until its expiry, so each
//   challenge works once.
// - A key is sk_sag_ plus 32 random bytes in base64url, returned once. Only its SHA-256 digest is stored, with the
//   address, the issuing caller's rate-limit key (its IPv4 address or IPv6 /64), the times it was made and last used,
//   its tier and whether it was revoked. A lookup goes by the part that may be shown (sk_sag_ and 8 characters), then
//   compares digests in constant time.
// - One active key per address: issuing again revokes the old one. Issues per address and per IP per day are counted
//   in the table, and counted again inside the write, so requests racing each other cannot pass the limit.
// - An ops revoke (scripts/api-keys.ts) also bans the address until ops lifts it; revoking your own key does not.
// Raw keys never reach a log: secret.ts scrubs anything shaped like one, and a key held here is a Secret, as is the
// challenge secret.

import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  API_KEY_PATTERN,
  API_KEY_PREFIX,
  API_KEY_SHOWN,
  CHALLENGE_TTL_S,
  KeyChallengeQuery,
  KeySignedRequest,
  type KeyChallenge,
  type KeyIssued,
  type KeyPurpose,
  type KeyRevoked,
} from "@sagitta/api-types";
import { getAddress, type Hex, verifyMessage } from "viem";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";
import { Kv, pruneSpentChallenges } from "../db/schema";
import { Secret } from "../secret";
import { HttpError, json, readText } from "./http";
import { ipKey } from "./ratelimit";
import type { Router } from "./router";

/** A stored key, without its digest or the issuing IP. Times are unix ms. */
export interface KeyRow {
  id: number;
  prefix: string;
  address: string;
  tier: string;
  created_at: number;
  last_used_at: number | null;
  revoked: number;
  revoked_at: number | null;
  revoked_why: string | null;
}

export interface BanRow {
  address: string;
  banned_at: number;
  why: string;
}

export type KeyCheck = { status: "ok"; row: KeyRow } | { status: "revoked" | "unknown" };

const STATEMENTS: Record<KeyPurpose, string> = {
  issue: "Issue a free Sagitta API key for this address. Signing costs nothing and sends no transaction.",
  revoke: "Revoke the Sagitta API key of this address. Signing costs nothing and sends no transaction.",
};

const DAY_MS = 86_400_000;
const TTL_MS = CHALLENGE_TTL_S * 1000;
const TOUCH_EVERY_MS = 60_000;
const PRUNE_EVERY_MS = 10 * 60_000;
/** The kv row holding the challenge secret. */
const SECRET_KEY = "api_keys.challenge_secret";
const COLS = "id, prefix, address, tier, created_at, last_used_at, revoked, revoked_at, revoked_why";

const sha256 = (raw: string) => createHash("sha256").update(raw).digest();

/** Equal texts, compared in constant time: a challenge carries its HMAC nonce, which must not leak a byte at a time. */
function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface ApiKeysOptions {
  db: Database;
  chainId: number;
  /** The host the challenge names (api.sagitta.broker). */
  domain: string;
  /** Keys issued per address per day. */
  issuePerAddress: number;
  /** Keys issued per IP (IPv4, or an IPv6 /64) per day. */
  issuePerIp: number;
  /** The calls per window a key gets, reported when it is issued. */
  keyLimit: number;
  windowMs: number;
  now?: () => number;
}

/** A refusal with a 401 and a reason the caller can act on. */
const refused = (why: string) => new HttpError(401, why);
const notOurs = () => refused("this message is not a challenge from this API: ask GET /api/keys/challenge for one");

export class ApiKeys {
  readonly #o: ApiKeysOptions;
  readonly #now: () => number;
  readonly #touched = new Map<number, number>();
  #secret: Secret | null = null;
  #prunedAt = 0;

  constructor(o: ApiKeysOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  /** The challenge secret: made once, on first use, and kept in the box database. */
  #key(): Buffer {
    if (!this.#secret) {
      const kv = new Kv(this.#o.db);
      // INSERT OR IGNORE, then read: two processes on one database agree on the first secret written
      this.#o.db.query("INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run(SECRET_KEY, randomBytes(32).toString("hex"), this.#now());
      this.#secret = new Secret(kv.get(SECRET_KEY)!);
    }
    return Buffer.from(this.#secret.reveal(), "hex");
  }

  /** The nonce for a challenge: an HMAC of what it is for, so it needs no row until it is used. */
  #nonce(address: string, purpose: KeyPurpose, expires: number): string {
    return createHmac("sha256", this.#key()).update(`${address.toLowerCase()}|${purpose}|${expires}`).digest("hex").slice(0, 32);
  }

  /** The exact message this API gives `address` for `purpose`, expiring at `expires` (unix ms). */
  #message(address: string, purpose: KeyPurpose, expires: number): string {
    return createSiweMessage({
      domain: this.#o.domain,
      address: getAddress(address),
      statement: STATEMENTS[purpose],
      uri: `https://${this.#o.domain}/api/keys`,
      version: "1",
      chainId: this.#o.chainId,
      nonce: this.#nonce(address, purpose, expires),
      issuedAt: new Date(expires - TTL_MS),
      expirationTime: new Date(expires),
    });
  }

  /** A fresh challenge for `address`. Nothing is stored. */
  challenge(address: string, purpose: KeyPurpose): KeyChallenge {
    const expires = this.#now() + TTL_MS;
    const addr = getAddress(address);
    const message = this.#message(addr, purpose, expires);
    return { address: addr, purpose, message, domain: this.#o.domain, chain_id: this.#o.chainId, nonce: this.#nonce(addr, purpose, expires), expires_at: Math.floor(expires / 1000) };
  }

  /**
   * Checks a signed challenge: the message this API would give that address for that purpose (its HMAC), unexpired,
   * signed by the address; then spends it. Throws a 401 naming what failed. Returns the address, lower case.
   */
  async #spend(signed: { address: string; message: string; signature: string }, purpose: KeyPurpose): Promise<string> {
    const now = this.#now();
    this.#maybePrune(now);
    let parsed: ReturnType<typeof parseSiweMessage>;
    try {
      parsed = parseSiweMessage(signed.message);
    } catch {
      throw notOurs();
    }
    const expires = parsed.expirationTime?.getTime();
    if (!parsed.nonce || expires === undefined || !Number.isSafeInteger(expires)) throw notOurs();
    const address = signed.address.toLowerCase();
    if (!sameText(signed.message, this.#message(address, purpose, expires))) {
      if (parsed.address && parsed.address.toLowerCase() !== address) throw refused("this challenge was given for another address");
      const other: KeyPurpose = purpose === "issue" ? "revoke" : "issue";
      if (sameText(signed.message, this.#message(address, other, expires))) throw refused(`this challenge was given to ${other} a key, not to ${purpose} one`);
      const nonce = Buffer.from(this.#nonce(address, purpose, expires));
      const given = Buffer.from(parsed.nonce.padEnd(32, "\0").slice(0, 32));
      if (!timingSafeEqual(nonce, given)) throw notOurs();
      throw refused("the message is not the challenge's: return it exactly as it was given");
    }
    if (expires <= now) throw refused("this challenge expired: ask for a new one and sign it within 5 minutes");
    let ok = false;
    try {
      ok = await verifyMessage({ address: getAddress(address), message: signed.message, signature: signed.signature as Hex });
    } catch {
      ok = false;
    }
    if (!ok) throw refused("the signature is not this address's");
    // spent now, and kept until it expires: a second use finds it
    const spent = this.#o.db.query("INSERT OR IGNORE INTO api_key_spent (nonce, expires_at) VALUES (?, ?)").run(parsed.nonce, expires).changes;
    if (spent === 0) throw refused("this challenge was used already: ask for a new one");
    return address;
  }

  /** A 403 when ops banned the address. */
  #notBanned(address: string): void {
    if (this.banned(address)) throw new HttpError(403, "this address may not have an API key: its key was revoked by the operators");
  }

  /** A 429 when the address or the IP has had its keys for the day (rotations count too). */
  #perDay(address: string, ip: string, now: number): void {
    const q = (col: "address" | "ip", v: string) =>
      this.#o.db.query<{ n: number; first: number | null }, [string, number]>(`SELECT count(*) AS n, min(created_at) AS first FROM api_keys WHERE ${col} = ? AND created_at > ?`).get(v, now - DAY_MS);
    const wait = (first: number | null) => ({ "retry-after": String(Math.max(1, Math.ceil(((first ?? now) + DAY_MS - now) / 1000))) });
    const a = q("address", address);
    if (a && a.n >= this.#o.issuePerAddress) throw new HttpError(429, `this address has had ${a.n} keys in the last 24 hours, the most it may: try again later`, wait(a.first));
    const i = q("ip", ip);
    if (i && i.n >= this.#o.issuePerIp) throw new HttpError(429, "this IP address has had the most keys it may today: try again later", wait(i.first));
  }

  /** Issues (or rotates) the address's key for a caller at `ip`. The key is a Secret: reveal() it only into the response. */
  async issue(signed: KeySignedRequest, ip: string): Promise<{ key: Secret; issued: KeyIssued }> {
    const address = signed.address.toLowerCase();
    const who = ipKey(ip);
    // the cheap refusals first, before a signature is even checked
    this.#notBanned(address);
    this.#perDay(address, who, this.#now());
    await this.#spend(signed, "issue");
    const now = this.#now();
    const raw = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
    const key = new Secret(raw, { register: false });
    const prefix = raw.slice(0, API_KEY_SHOWN);
    let rotated = false;
    this.#o.db.transaction(() => {
      // again, inside the write: requests racing each other cannot pass the limits or a ban made meanwhile
      this.#notBanned(address);
      this.#perDay(address, who, now);
      rotated = this.#o.db.query("UPDATE api_keys SET revoked = 1, revoked_at = ?, revoked_why = 'rotated' WHERE address = ? AND revoked = 0").run(now, address).changes > 0;
      this.#o.db
        .query("INSERT INTO api_keys (prefix, hash, address, ip, tier, created_at) VALUES (?, ?, ?, ?, 'free', ?)")
        .run(prefix, sha256(raw).toString("hex"), address, who, now);
    })();
    return {
      key,
      issued: {
        key: "",
        prefix,
        address: getAddress(address),
        tier: "key",
        limit: this.#o.keyLimit,
        window_s: Math.round(this.#o.windowMs / 1000),
        created_at: Math.floor(now / 1000),
        rotated,
      },
    };
  }

  /** Revokes the address's key, with a fresh "revoke" signature from it. No ban: the owner may get a new key. */
  async revoke(signed: KeySignedRequest): Promise<KeyRevoked> {
    const address = await this.#spend(signed, "revoke");
    const row = this.#o.db
      .query<{ prefix: string }, [number, string]>("UPDATE api_keys SET revoked = 1, revoked_at = ?, revoked_why = 'owner' WHERE address = ? AND revoked = 0 RETURNING prefix")
      .get(this.#now(), address);
    if (!row) throw new HttpError(404, "this address has no key to revoke");
    return { address: getAddress(address), revoked: true, prefix: row.prefix };
  }

  /** The key's row when it is valid; revoked and unknown keys are told apart (the caller holds the key either way). */
  check(raw: string): KeyCheck {
    if (!API_KEY_PATTERN.test(raw)) return { status: "unknown" };
    const digest = sha256(raw);
    const rows = this.#o.db.query<KeyRow & { hash: string }, [string]>(`SELECT ${COLS}, hash FROM api_keys WHERE prefix = ?`).all(raw.slice(0, API_KEY_SHOWN));
    let match: (KeyRow & { hash: string }) | null = null;
    for (const r of rows) {
      const stored = Buffer.from(r.hash, "hex");
      if (stored.length === digest.length && timingSafeEqual(stored, digest) && !match) match = r;
    }
    if (!match) return { status: "unknown" };
    if (match.revoked) return { status: "revoked" };
    const { hash: _, ...row } = match;
    this.#touch(row.id);
    return { status: "ok", row };
  }

  /** Records last use, at most once a minute per key. */
  #touch(id: number) {
    const now = this.#now();
    if (now - (this.#touched.get(id) ?? 0) < TOUCH_EVERY_MS) return;
    if (this.#touched.size > 10_000) this.#touched.clear();
    this.#touched.set(id, now);
    this.#o.db.query("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(now, id);
  }

  /** Ops: the keys of an address or with a shown prefix, newest first (the newest 100 without either). */
  list(by: { address?: string; prefix?: string }): KeyRow[] {
    if (by.address) return this.#o.db.query<KeyRow, [string]>(`SELECT ${COLS} FROM api_keys WHERE address = ? ORDER BY created_at DESC, id DESC`).all(by.address.toLowerCase());
    if (by.prefix) return this.#o.db.query<KeyRow, [string]>(`SELECT ${COLS} FROM api_keys WHERE prefix = ? ORDER BY created_at DESC, id DESC`).all(by.prefix);
    return this.#o.db.query<KeyRow, []>(`SELECT ${COLS} FROM api_keys ORDER BY created_at DESC, id DESC LIMIT 100`).all();
  }

  /**
   * Ops: revokes the active keys of an address, or of the addresses holding keys with a shown prefix, and bans those
   * addresses until `unban`. Returns the keys revoked and the addresses banned.
   */
  revokeBy(by: { address?: string; prefix?: string }, why = "ops"): { revoked: string[]; banned: string[] } {
    const now = this.#now();
    const addresses = by.address
      ? [by.address.toLowerCase()]
      : by.prefix
        ? [...new Set(this.#o.db.query<{ address: string }, [string]>("SELECT address FROM api_keys WHERE prefix = ?").all(by.prefix).map((r) => r.address))]
        : [];
    const revoked: string[] = [];
    this.#o.db.transaction(() => {
      for (const a of addresses) {
        revoked.push(
          ...this.#o.db
            .query<{ prefix: string }, [number, string, string]>("UPDATE api_keys SET revoked = 1, revoked_at = ?, revoked_why = ? WHERE address = ? AND revoked = 0 RETURNING prefix")
            .all(now, why, a)
            .map((r) => r.prefix),
        );
        this.#o.db.query("INSERT OR REPLACE INTO api_key_bans (address, banned_at, why) VALUES (?, ?, ?)").run(a, now, why);
      }
    })();
    return { revoked, banned: addresses };
  }

  /** Ops: lifts a ban. Returns whether there was one. */
  unban(address: string): boolean {
    return this.#o.db.query("DELETE FROM api_key_bans WHERE address = ?").run(address.toLowerCase()).changes > 0;
  }

  banned(address: string): BanRow | null {
    return this.#o.db.query<BanRow, [string]>("SELECT address, banned_at, why FROM api_key_bans WHERE address = ?").get(address.toLowerCase()) ?? null;
  }

  /** Forgets spent challenges that have expired. Returns the number removed. */
  prune(now = this.#now()): number {
    this.#prunedAt = now;
    return pruneSpentChallenges(this.#o.db, now);
  }

  #maybePrune(now: number) {
    if (now - this.#prunedAt >= PRUNE_EVERY_MS) this.prune(now);
  }
}

export interface KeyRoutesOptions {
  keys: ApiKeys;
}

/** Parses a JSON body against KeySignedRequest, or a 400 naming the first problem. */
async function signedBody(req: Request): Promise<KeySignedRequest> {
  let body: unknown;
  try {
    body = JSON.parse(await readText(req, 16 * 1024));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "the body must be JSON: { address, message, signature }");
  }
  const parsed = KeySignedRequest.safeParse(body);
  if (!parsed.success) {
    const i = parsed.error.issues[0]!;
    throw new HttpError(400, `${i.path.join(".") || "body"}: ${i.message}`);
  }
  return parsed.data;
}

/** GET /api/keys/challenge, POST /api/keys and DELETE /api/keys. */
export function keyRoutes(router: Router, o: KeyRoutesOptions): void {
  router.get(
    "/api/keys/challenge",
    (_req, ctx) => {
      const q = KeyChallengeQuery.safeParse(Object.fromEntries(ctx.url.searchParams));
      if (!q.success) throw new HttpError(400, "address must be a 0x address, and purpose issue or revoke");
      return json(o.keys.challenge(q.data.address, q.data.purpose ?? "issue"));
    },
    { description: "A message to sign for a free API key, or to revoke one" },
  );
  router.post(
    "/api/keys",
    async (req, ctx) => {
      const { key, issued } = await o.keys.issue(await signedBody(req), ctx.ip);
      // the one place a raw key leaves the box
      return json({ ...issued, key: key.reveal() } satisfies KeyIssued);
    },
    { description: "Issue (or rotate) a free API key for the address that signed the challenge" },
  );
  router.delete(
    "/api/keys",
    async (req) => json(await o.keys.revoke(await signedBody(req))),
    { description: "Revoke the address's API key, with a fresh signature" },
  );
}
