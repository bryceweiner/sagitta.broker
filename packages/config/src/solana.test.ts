// The Solana sources the relay reads (src/solana.ts and the two generated tables): every key 32 bytes of base58, the
// issuers told apart by authority alone, the RPC rows named by variables only, Jupiter, and the tables' own invariants.
import { describe, expect, test } from "bun:test";
import { base58Bytes } from "./base58";
import * as ely from "./elysium";
import * as elyTestnet from "./elysium-testnet";
import * as main from "./solana";
import { CHAINLINK, issuerOf, JUPITER, keyedRpcUrl, SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, SOLANA_PROGRAMS, SOLANA_RPC, STOCK_ISSUERS } from "./solana";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Decodes base58 and requires exactly 32 bytes, so a typo (a dropped or swapped character) fails. */
function keyBytes(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error(`${s}: '${c}' is not base58`);
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n & 255n));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

function base58(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const x of b) {
    if (x !== 0) break;
    s = `1${s}`;
  }
  return s;
}

/** Every string in the module that looks like a base58 key. */
function keysIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") {
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) out.push(v);
  } else if (Array.isArray(v)) v.forEach((x) => keysIn(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => keysIn(x, out));
  return out;
}

describe("addresses", () => {
  test("every key the module carries is 32 bytes of base58, and round-trips exactly", () => {
    const keys = keysIn(main);
    expect(keys.length).toBeGreaterThan(1_400);
    for (const k of keys) {
      const b = keyBytes(k);
      expect(b.length, k).toBe(32);
      expect(base58(b), k).toBe(k);
    }
  });

  test("the token programs are the well-known ids", () => {
    expect(SOLANA_PROGRAMS.token).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(SOLANA_PROGRAMS.token2022).toBe("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  });

  test("stock issuers carry their tags and are told apart by authority alone", () => {
    expect(Object.values(STOCK_ISSUERS).map((i) => i.tag)).toEqual([1, 2, 3]);
    expect(issuerOf(STOCK_ISSUERS.xstocks.mintAuthority, null)).toBe("xstocks");
    expect(issuerOf(STOCK_ISSUERS.ondo.mintAuthority, SOLANA_PROGRAMS.token)).toBe("ondo");
    expect(issuerOf(SOLANA_PROGRAMS.token, STOCK_ISSUERS.backpack.freezeAuthority)).toBe("backpack");
    expect(issuerOf(null, null)).toBeNull();
    expect(issuerOf(SOLANA_PROGRAMS.token, SOLANA_PROGRAMS.token)).toBeNull();
  });
});

describe("RPC and Jupiter", () => {
  test("public endpoints over TLS, keyed ones named by their environment variables only, never with a key", () => {
    expect(SOLANA_RPC.public.length).toBeGreaterThan(0);
    for (const u of SOLANA_RPC.public) expect(u).toMatch(/^https:\/\//);
    for (const k of SOLANA_RPC.keyed) {
      expect(k.env).toMatch(/^ELYSIUM_[A-Z0-9_]+$/);
      if (k.key) expect([k.key.env, k.key.endpoint]).toEqual([expect.stringMatching(/^[A-Z][A-Z0-9_]+$/), expect.stringMatching(/^https:\/\/[^?#\s]+\/$/)]);
    }
    expect(SOLANA_RPC.keyed.filter((k) => k.history)).toHaveLength(1);
    expect(JSON.stringify(SOLANA_RPC)).not.toMatch(/api[-_]key=|license/i);
    expect(base58Bytes(SOLANA_RPC.genesisHash)).toBe(32);
  });

  test("a keyed URL: its own variable wins, else the bare key's endpoint, else none; it names its variable", () => {
    const helius = SOLANA_RPC.keyed[0]!;
    expect(keyedRpcUrl(helius, {})).toBeNull();
    expect(keyedRpcUrl(helius, { HELIUS_API_KEY: "a b" })).toEqual({ url: "https://mainnet.helius-rpc.com/?api-key=a%20b", from: "HELIUS_API_KEY" });
    expect(keyedRpcUrl(helius, { HELIUS_API_KEY: "k", ELYSIUM_SOLANA_RPC_URL: "https://x.example/" })).toEqual({ url: "https://x.example/", from: "ELYSIUM_SOLANA_RPC_URL" });
  });

  test("Jupiter: v3 prices, v2 tokens, 50 ids a call, the key in a header", () => {
    expect(JUPITER.price).toBe("https://api.jup.ag/price/v3");
    expect(JUPITER.maxIds).toBe(50);
    expect(JUPITER.keyHeader).toBe("x-api-key");
  });

  test("Elysium's two upstreams each: the provider by its variable, then Kinetiq's public endpoint; tips only on a last chance", () => {
    for (const [rows, env, url] of [
      [ely.ELYSIUM_RPC, "ELYSIUM_RPC_URL", ely.ELYSIUM.publicRpc],
      [elyTestnet.ELYSIUM_TESTNET_RPC, "ELYSIUM_TESTNET_RPC_URL", elyTestnet.ELYSIUM_TESTNET.publicRpc],
    ] as const) {
      expect(rows.map((r) => r.name)).toEqual(["provider", "kinetiq"]);
      expect(rows[0]!.env).toBe(env);
      expect(rows[1]!.url).toBe(url);
    }
    expect(ely.ELYSIUM_TIP.wei).toBe(0n);
    expect(ely.ELYSIUM_TIP.lastChanceWei > 0n && ely.ELYSIUM_TIP.lastChanceWei < ely.ELYSIUM.minBaseFeeWei).toBe(true);
  });
});

describe("the generated tables", () => {
  test("13 Chainlink feeds, each owned by the store, with unique keys and accounts", () => {
    expect(SOL_CHAINLINK_FEEDS).toHaveLength(13);
    expect(new Set(SOL_CHAINLINK_FEEDS.map((f) => f.key)).size).toBe(13);
    expect(new Set(SOL_CHAINLINK_FEEDS.map((f) => f.feed)).size).toBe(13);
    for (const f of SOL_CHAINLINK_FEEDS) {
      expect(f.key).toMatch(/^[A-Z0-9]{1,12}$/);
      expect([6, 8, 18]).toContain(f.decimals);
      expect(f.heartbeat).toBeGreaterThan(0);
      if (f.class === "exchange-rate") expect(f.key.endsWith("XR")).toBe(true);
    }
    expect(SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")?.feed).toBe("CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt");
    expect(CHAINLINK.store).toBe("HEvSKofvBgfaexv23kMabbYqxasxU3mQ4ibBMEmJWHny");
  });

  test("stock tokens: unique mints, each issuer's decimals and suffix, tickers, siblings by ticker", () => {
    expect(SOL_STOCK_TOKENS.length).toBeGreaterThan(1_000);
    expect(new Set(SOL_STOCK_TOKENS.map((s) => s.mint)).size).toBe(SOL_STOCK_TOKENS.length);
    for (const s of SOL_STOCK_TOKENS) {
      const i = STOCK_ISSUERS[s.issuer];
      expect(s.decimals, s.mint).toBe(i.decimals);
      expect(s.symbol.endsWith(i.suffix), s.symbol).toBe(true);
      expect(s.ticker).toMatch(/^[A-Z0-9.-]{1,12}$/);
      expect(s.symbol).toMatch(/^[A-Za-z0-9.-]{1,12}$/);
    }
    for (const issuer of ["xstocks", "ondo", "backpack"] as const) expect(SOL_STOCK_TOKENS.some((s) => s.issuer === issuer)).toBe(true);
    const tsla = SOL_STOCK_TOKENS.filter((s) => s.ticker === "TSLA").map((s) => s.symbol).sort();
    expect(tsla).toEqual(["TSLA", "TSLAon", "TSLAx"]);
    // no stock token is a Chainlink feed account
    const feeds = new Set(SOL_CHAINLINK_FEEDS.map((f) => f.feed));
    expect(SOL_STOCK_TOKENS.some((s) => feeds.has(s.mint))).toBe(false);
  });
});

describe("memecoins: PumpSwap, pump.fun and wrapped SOL", () => {
  test("venues: PumpSwap alone, relayed, numbered as the Solana line's decoders number it; lookups compare exactly", () => {
    expect(Object.keys(main.VENUES)).toEqual(["pumpswap"]);
    expect(main.VENUES.pumpswap).toEqual({ kind: 1, name: "PumpSwap", program: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", path: "relayed" });
    expect(main.venueOf(main.VENUES.pumpswap.program)).toBe("pumpswap");
    expect(main.venueOf(main.VENUES.pumpswap.program.toLowerCase())).toBeNull();
    expect(main.venueOf(SOLANA_PROGRAMS.system)).toBeNull();
  });

  test("pump.fun's program and a graduation pool's seeds; wrapped SOL on legacy SPL Token at 9 decimals", () => {
    expect(Object.keys(main.LAUNCHPADS)).toEqual(["pumpFun"]);
    expect(main.LAUNCHPADS.pumpFun).toEqual({ program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", poolAuthoritySeed: "pool-authority", poolSeed: "pool" });
    expect(main.WSOL).toEqual({ symbol: "SOL", mint: "So11111111111111111111111111111111111111112", decimals: 9, program: SOLANA_PROGRAMS.token });
  });

  test("the coins the Solana line's bootstrap blocked: every Chainlink feed's asset mints (none where no verified mint exists), wrapped SOL first, each once", () => {
    expect(Object.keys(main.FEED_ASSET_MINTS).sort()).toEqual(SOL_CHAINLINK_FEEDS.map((f) => f.key).sort());
    for (const mints of Object.values(main.FEED_ASSET_MINTS)) for (const m of mints) expect(base58Bytes(m), m).toBe(32);
    expect(main.FEED_ASSET_MINTS.SOL).toEqual([main.WSOL.mint]);
    expect(main.BOOTSTRAP_COIN_BLOCKS[0]).toBe(main.WSOL.mint);
    expect(main.BOOTSTRAP_COIN_BLOCKS).toHaveLength(11);
    expect(new Set(main.BOOTSTRAP_COIN_BLOCKS).size).toBe(main.BOOTSTRAP_COIN_BLOCKS.length);
    // no stock token, and no Chainlink feed account
    expect(main.BOOTSTRAP_COIN_BLOCKS.filter((m) => SOL_STOCK_TOKENS.some((t) => t.mint === m))).toEqual([]);
    expect(main.BOOTSTRAP_COIN_BLOCKS.filter((m) => SOL_CHAINLINK_FEEDS.some((f) => f.feed === m))).toEqual([]);
  });

  test("the same values as the Solana line's packages/config/src/solana.ts (origin/solana-main)", async () => {
    const r = Bun.spawnSync(["git", "show", "origin/solana-main:packages/config/src/solana.ts"], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) return; // a checkout without the Solana line's refs (CI's shallow clone): the literals above stand
    const sol = r.stdout.toString();
    expect(sol).toContain(`pumpswap: { kind: 1, name: "PumpSwap", program: "${main.VENUES.pumpswap.program}", path: "relayed" },`);
    expect(sol).toContain(`pumpFun: { program: "${main.LAUNCHPADS.pumpFun.program}", poolAuthoritySeed: "pool-authority", poolSeed: "pool" },`);
    expect(sol).toContain(`SOL: { symbol: "SOL", mint: "${main.WSOL.mint}", decimals: 9, program: PROGRAMS.token },`);
    for (const [key, mints] of Object.entries(main.FEED_ASSET_MINTS)) {
      if (key === "SOL") continue;
      expect(sol, key).toContain(`  ${key}: [${mints.map((m) => `"${m}"`).join(", ")}],`);
    }
  });
});

describe("base58 byte counts", () => {
  test("a key is 32 bytes: leading 1s are zero bytes, and a string of the right characters can still be 33", () => {
    expect(base58Bytes("11111111111111111111111111111111")).toBe(32);
    expect(base58Bytes(CHAINLINK.store)).toBe(32);
    expect(base58Bytes("0OIl")).toBeNull();
    for (let n = 0; n <= 64; n += 8) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      expect(base58Bytes(base58(bytes))).toBe(n);
    }
  });
});
