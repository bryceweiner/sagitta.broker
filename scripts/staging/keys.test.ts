import { expect, test } from "bun:test";
import { mnemonicToAccount } from "viem/accounts";
import { ANVIL_MNEMONIC } from "./lib/chain";
import { decryptKeystore, keystorePath, mainnetIdentity } from "./lib/keys";

const dev = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 3 });
const tmp = `${process.env.TMPDIR ?? "/tmp"}/sagitta-keys-test-${process.pid}`;

test("a launch deployer or keeper address is a mainnet identity, whatever its case", () => {
  const env = { DEPLOYER_ADDRESS: dev.address.toLowerCase(), KEEPER_ADDRESS: "" };
  expect(mainnetIdentity(dev.address, env)).toBe("DEPLOYER_ADDRESS");
  expect(mainnetIdentity(dev.address, { KEEPER_ADDRESS: ` ${dev.address} ` })).toBe("KEEPER_ADDRESS");
  expect(mainnetIdentity(dev.address, { DEPLOYER_ADDRESS: "0x0000000000000000000000000000000000000001" })).toBeNull();
  expect(mainnetIdentity(dev.address, {})).toBeNull();
  expect(mainnetIdentity(dev.address, { DEPLOYER_ADDRESS: "not an address" })).toBeNull();
});

test("the keystore path is Foundry's default folder, or STAGING_KEYSTORE_DIR", () => {
  expect(keystorePath("staging-deployer", { STAGING_KEYSTORE_DIR: "/k" })).toBe("/k/staging-deployer");
  expect(keystorePath("staging-deployer", {})).toMatch(/\/\.foundry\/keystores\/staging-deployer$/);
});

// CI's local-node job sets ELYSIUM_LOCAL_NODE=1: there a missing cast fails instead of skipping
if (process.env.ELYSIUM_LOCAL_NODE === "1" && !Bun.which("cast")) throw new Error("ELYSIUM_LOCAL_NODE=1, but cast is not on PATH");
// The keystore cast writes (`cast wallet import`, scrypt and AES-128-CTR) decrypts to the key it was given, and only
// with its password. The key is anvil's public development key.
test.skipIf(!Bun.which("cast"))("a keystore from cast wallet import decrypts to its key, and only with its password", async () => {
  const key = `0x${Buffer.from(dev.getHdKey().privateKey!).toString("hex")}`;
  const p = Bun.spawn(["cast", "wallet", "import", "k", "--private-key", key, "--unsafe-password", "pw-1", "--keystore-dir", tmp], { stdout: "pipe", stderr: "pipe" });
  expect(await p.exited).toBe(0);
  const json = await Bun.file(`${tmp}/k`).json();
  expect(decryptKeystore(json, "pw-1")).toBe(key as `0x${string}`);
  expect(() => decryptKeystore(json, "pw-2")).toThrow(/wrong password/);
  expect(() => decryptKeystore({ ...json, version: 2 }, "pw-1")).toThrow(/version-3/);
  expect(() => decryptKeystore({ ...json, crypto: { ...json.crypto, kdf: "argon2" } }, "pw-1")).toThrow(/kdf/);
});
