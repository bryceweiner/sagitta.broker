// origins.ts: the memecoin origins and the pool feed's naming, against Registry.listPoolFeed's rules (the source words
// contracts/test/unit/PoolFeeds.t.sol pins from cast, viem's own ABI encoding, the description's stem rule); and rh.ts's
// upstreams for the signer's Robinhood Chain reads.
import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import { base58Encode } from "./base58";
import * as ely from "./elysium";
import {
  isOriginKey,
  isRelayedOrigin,
  ORIGIN_KEYS,
  originOfId,
  ORIGINS,
  POOL_FEED_DECIMALS,
  POOL_SOURCE_TAG,
  poolDescription,
  poolOfWord,
  poolSource,
  poolStemOf,
  poolWordOf,
  RELAYED_ORIGIN_KEYS,
} from "./origins";
import { ELYSIUM_RH_ARCHIVE_RPC, ELYSIUM_RH_RPC, MAINNET } from "./rh";
import { SOLANA_RPC } from "./solana";

const root = `${import.meta.dir}/../../..`;
const registry = await Bun.file(`${root}/contracts/src/core/Registry.sol`).text();

/** A PumpSwap pool account's 32 bytes as PoolFeeds.t.sol writes it: bytes32(uint256(0xB0E5)). */
const PUMP_POOL = `0x${"0".repeat(60)}b0e5` as const;

describe("the origins", () => {
  test("three, by CAIP-2 id: Solana mainnet by its genesis hash, Robinhood Chain and Elysium by eip155 and their ids", () => {
    expect(ORIGIN_KEYS).toEqual(["solana", "robinhood", "elysium"]);
    expect(RELAYED_ORIGIN_KEYS).toEqual(["solana", "robinhood"]);
    expect<string>(ORIGINS.solana.caip2).toBe(`solana:${SOLANA_RPC.genesisHash.slice(0, 32)}`);
    expect<string>(ORIGINS.robinhood.caip2).toBe(`eip155:${MAINNET.id}`);
    expect<string>(ORIGINS.elysium.caip2).toBe(`eip155:${ely.ELYSIUM.id}`);
    expect(ORIGIN_KEYS.map((k) => ORIGINS[k].name)).toEqual(["Solana", "Robinhood Chain", "Elysium"]);
    expect(ORIGIN_KEYS.map((k) => ORIGINS[k].quote)).toEqual(["SOL", "ETH", "HYPE"]);
    expect(ORIGIN_KEYS.map((k) => ORIGINS[k].path)).toEqual(["relayed", "relayed", "proven"]);
    for (const k of ORIGIN_KEYS) expect(ORIGINS[k].key).toBe(k);
    expect(isOriginKey("elysium") && !isOriginKey("Solana") && !isOriginKey(1)).toBe(true);
    expect(isRelayedOrigin("robinhood") && !isRelayedOrigin("elysium")).toBe(true);
  });

  test("each id is keccak256 of its CAIP-2 id, the Registry's two constants and cast's words", () => {
    for (const k of ORIGIN_KEYS) expect<string>(ORIGINS[k].id, k).toBe(keccak256(toHex(ORIGINS[k].caip2)));
    expect(ORIGINS.solana.id).toBe("0xac34a2a57879dd323ecc7d6ac5bde5aa2b94a61ed44d88a13859b549ff6d580d");
    expect(ORIGINS.robinhood.id).toBe("0x4c583a970094e332eaa480a6f7478093ea9b680af9ffceecda5867d8bb2afb4a");
    expect(registry).toContain(`ORIGIN_SOLANA = keccak256("${ORIGINS.solana.caip2}");`);
    expect(registry).toContain(`ORIGIN_ROBINHOOD = keccak256("${ORIGINS.robinhood.caip2}");`);
    expect(originOfId(ORIGINS.robinhood.id.toUpperCase().replace("0X", "0x"))).toBe("robinhood");
    expect(originOfId(`0x${"00".repeat(32)}`)).toBeNull();
  });
});

describe("a pool feed's source word", () => {
  test("the Registry's tag and decimals", () => {
    expect(registry).toContain(`string internal constant POOL_SOURCE_TAG = "${POOL_SOURCE_TAG}";`);
    expect(registry).toContain(`uint8 internal constant POOL_FEED_DECIMALS = ${POOL_FEED_DECIMALS};`);
  });

  test("keccak256(abi.encode(tag, origin, pool)): the words PoolFeeds.t.sol pins from cast, and viem's encoding", () => {
    expect(poolSource("solana", PUMP_POOL)).toBe("0x0ff4e8bc7be2a272cba254a954f8afe03744c9133e618e379e4636aa72704f85");
    expect(poolSource("robinhood", PUMP_POOL)).toBe("0xe6a00073f1208cdf1750c8783c6cf1c8e1836e6b7882d2edcff48d8b86ed4403");
    for (let i = 0; i < 24; i++) {
      const pool = keccak256(toHex(`pool ${i}`));
      for (const origin of RELAYED_ORIGIN_KEYS) {
        const want = keccak256(encodeAbiParameters([{ type: "string" }, { type: "bytes32" }, { type: "bytes32" }], [POOL_SOURCE_TAG, ORIGINS[origin].id, pool]));
        expect(poolSource(origin, pool)).toBe(want);
        expect(poolSource(origin, pool.toUpperCase().replace("0X", "0x"))).toBe(want);
      }
    }
    expect(() => poolSource("solana", "0x1234")).toThrow(RangeError);
    expect(() => poolSource("elysium" as never, PUMP_POOL)).toThrow(RangeError);
  });

  test("a pool word: a Solana pool account's 32 bytes (canonical base58, or the word as PoolFeedListed reports it), a Robinhood Chain PoolId's hex", () => {
    const account = "HuiPwDtGaYhWGBmcGRw34EzuE4fLKEDBWav3aZBYnz3Y"; // M0's PumpSwap fixture
    const word = poolWordOf("solana", account)!;
    expect(word).toMatch(/^0x[0-9a-f]{64}$/);
    expect(poolOfWord("solana", word)).toBe(account);
    expect(poolWordOf("solana", "11111111111111111111111111111111")).toBe(`0x${"00".repeat(32)}`);
    expect(poolWordOf("solana", "1111")).toBeNull();
    expect(poolWordOf("solana", `1${account}`)).toBeNull();
    expect(poolWordOf("solana", "0OIl")).toBeNull();
    // the event's own form: the 32-byte word, in any case, is the same pool
    expect<string | null>(poolWordOf("solana", word)).toBe(word);
    expect<string | null>(poolWordOf("solana", word.toUpperCase().replace("0X", "0x"))).toBe(word);
    expect<string | null>(poolWordOf("solana", PUMP_POOL)).toBe(PUMP_POOL);
    expect(poolWordOf("solana", "0x1234")).toBeNull();
    expect(poolWordOf("elysium" as never, word)).toBeNull();
    const id = "0xF36D5D7523C198775CF34E08BA854D3E742EED2DE9924369CE3C4683E8B03AD2"; // M0's Pons fixture's PoolId, upper-cased
    expect<string | null>(poolWordOf("robinhood", id)).toBe(id.toLowerCase());
    expect(poolWordOf("robinhood", account)).toBeNull();
    expect(poolWordOf("robinhood", "0x1234")).toBeNull();
    expect(poolOfWord("robinhood", id)).toBe(id.toLowerCase());
    expect(base58Encode(Uint8Array.from(word.slice(2).match(/../g)!.map((h) => Number.parseInt(h, 16))))).toBe(account);
  });
});

describe("a pool feed's description (Registry._poolStem)", () => {
  test("the stem, then the origin's quote: BONK / SOL on Solana, BONK / ETH on Robinhood Chain", () => {
    expect(poolDescription("BONK", "solana")).toBe("BONK / SOL");
    expect(poolDescription("Pepe2", "robinhood")).toBe("Pepe2 / ETH");
    expect(poolDescription("ABCDEFGHIJKL", "solana")).toBe("ABCDEFGHIJKL / SOL");
    for (const bad of ["", "ABCDEFGHIJKLM", "BO NK", "BO-NK", "$BONK", "BÖNK", "BONK\n"]) expect(poolDescription(bad, "solana"), bad).toBeNull();
    expect(poolDescription("BONK", "elysium" as never)).toBeNull();
  });

  test("a description reads back to its stem only in its origin's exact shape", () => {
    expect(poolStemOf("BONK / SOL", "solana")).toBe("BONK");
    expect(poolStemOf("bonk / ETH", "robinhood")).toBe("bonk");
    expect(poolStemOf("A / SOL", "solana")).toBe("A");
    expect(poolStemOf("ABCDEFGHIJKL / SOL", "solana")).toBe("ABCDEFGHIJKL");
    for (const [d, origin] of [
      ["BONK / ETH", "solana"],
      ["BONK / SOL", "robinhood"],
      ["BONK / sol", "solana"],
      ["BONK/SOL", "solana"],
      ["BONK  / SOL", "solana"],
      [" BONK / SOL", "solana"],
      ["BONK / SOL ", "solana"],
      [" / SOL", "solana"],
      ["ABCDEFGHIJKLM / SOL", "solana"],
      ["BO_NK / SOL", "solana"],
      ["BÖNK / SOL", "solana"],
      ["BONK / USD", "solana"],
      ["BONK / SOL", "elysium"],
    ] as const) {
      expect(poolStemOf(d, origin as never), `${d} on ${origin}`).toBeNull();
    }
  });
});

describe("Robinhood Chain for the signer (rh.ts)", () => {
  test("its own keyed endpoint by its variable, then the official endpoint; the archive by its variable alone", () => {
    expect(ELYSIUM_RH_RPC.map((r) => r.name)).toEqual(["provider", "official"]);
    expect(ELYSIUM_RH_RPC[0]).toEqual({ name: "provider", env: "ELYSIUM_RH_RPC_URL" });
    expect(ELYSIUM_RH_RPC[1]).toEqual({ name: "official", url: MAINNET.publicRpc });
    expect(ELYSIUM_RH_ARCHIVE_RPC).toEqual({ name: "archive", env: "ELYSIUM_RH_ARCHIVE_RPC_URL" });
    for (const r of [...ELYSIUM_RH_RPC, ELYSIUM_RH_ARCHIVE_RPC]) {
      if (r.env) expect(r.env).toMatch(/^ELYSIUM_RH_[A-Z_]+_URL$/);
      if (r.url) expect(r.url).toMatch(/^https:\/\/[^?#\s]+$/);
    }
  });
});

test("origins.ts imports base58.ts alone of the package's modules (a top-level read of another's would keep it in every bundle)", async () => {
  const src = await Bun.file(`${import.meta.dir}/origins.ts`).text();
  expect([...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1])).toEqual(["@noble/hashes/sha3", "./base58"]);
});
