// The accounts the staging tools sign with. The deployer is a Foundry keystore account (`cast wallet import`), the same
// one forge's `--account` takes: its JSON is decrypted here, in memory, with the password typed at a prompt (or read
// from STAGING_PASSWORD_FILE for a fork rehearsal), and the key is never printed or written. On an anvil fork the
// deployer defaults to anvil's public development account 0. No mainnet identity may sign testnet work from a key
// this tool can read: an account equal to one of MAINNET_IDENTITIES (Elysium's launch deployer and its two keepers,
// ELYSIUM_DEPLOYER_ADDRESS, ELYSIUM_KEEPER_ADDRESS and ELYSIUM_KEEPER_BOX_ADDRESS, and the Robinhood Chain line's
// DEPLOYER_ADDRESS and KEEPER_ADDRESS) is refused, whichever way it was loaded. `. ../scripts/staging/env.sh` loads
// those public addresses from .env, so the guard sees them.

import { createDecipheriv, pbkdf2Sync, scryptSync } from "node:crypto";
import { homedir } from "node:os";
import { concat, getAddress, isAddress, keccak256, toHex, type Account, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { anvilAccount, fail, type Staging } from "./chain";

/** The mainnet identities staging never signs as, from the environment (public addresses only). */
export const MAINNET_IDENTITIES = ["DEPLOYER_ADDRESS", "KEEPER_ADDRESS", "ELYSIUM_DEPLOYER_ADDRESS", "ELYSIUM_KEEPER_ADDRESS", "ELYSIUM_KEEPER_BOX_ADDRESS"] as const;

/** The variable naming `address`, when it is a mainnet identity; null when it is none of them. */
export function mainnetIdentity(address: Address, env: Record<string, string | undefined> = process.env): string | null {
  for (const name of MAINNET_IDENTITIES) {
    const v = env[name]?.trim();
    if (v && isAddress(v) && getAddress(v) === getAddress(address)) return name;
  }
  return null;
}

/** `account`, unless it is a mainnet identity: staging signs with testnet-only keys. */
export function refuseMainnet(account: Account, source: string): Account {
  const name = mainnetIdentity(account.address);
  if (name) fail(`${source} is ${name} (${account.address}): staging signs with testnet-only keys, never a mainnet one`);
  return account;
}

type KeystoreCrypto = {
  cipher: string;
  ciphertext: string;
  cipherparams: { iv: string };
  kdf: string;
  kdfparams: Record<string, unknown>;
  mac: string;
};

/**
 * The private key in a Web3 Secret Storage v3 keystore (what `cast wallet import` and `cast wallet new` write): scrypt or
 * PBKDF2-SHA256, AES-128-CTR, and the MAC keccak256(derivedKey[16..32] ‖ ciphertext) checked before decrypting.
 */
export function decryptKeystore(json: unknown, password: string): Hex {
  const root = json as { crypto?: KeystoreCrypto; Crypto?: KeystoreCrypto; version?: number };
  const c = root.crypto ?? root.Crypto;
  if (!c || root.version !== 3) throw new Error("not a version-3 keystore");
  if (c.cipher !== "aes-128-ctr") throw new Error(`keystore cipher ${c.cipher} is not aes-128-ctr`);
  const p = c.kdfparams;
  const salt = Buffer.from(String(p.salt), "hex");
  const dklen = Number(p.dklen);
  let dk: Buffer;
  if (c.kdf === "scrypt") {
    const n = Number(p.n);
    const r = Number(p.r);
    dk = scryptSync(password, salt, dklen, { N: n, r, p: Number(p.p), maxmem: 256 * n * r + (1 << 20) });
  } else if (c.kdf === "pbkdf2") {
    if (p.prf !== "hmac-sha256") throw new Error(`keystore prf ${String(p.prf)} is not hmac-sha256`);
    dk = pbkdf2Sync(password, salt, Number(p.c), dklen, "sha256");
  } else {
    throw new Error(`keystore kdf ${c.kdf} is neither scrypt nor pbkdf2`);
  }
  const ct = Buffer.from(c.ciphertext, "hex");
  const mac = keccak256(concat([toHex(dk.subarray(16, 32)), toHex(ct)]));
  if (mac.slice(2) !== c.mac.toLowerCase()) throw new Error("wrong password: the keystore's MAC does not match");
  const d = createDecipheriv("aes-128-ctr", dk.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  const key = Buffer.concat([d.update(ct), d.final()]);
  if (key.length !== 32) throw new Error("the keystore does not hold a 32-byte key");
  return toHex(key);
}

/** A line typed with no echo (raw mode), for the keystore password. */
async function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) fail("no terminal to type the keystore password into: run in a terminal, or set STAGING_PASSWORD_FILE");
  process.stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  return await new Promise<string>((resolve) => {
    let out = "";
    const done = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
    };
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          done();
          resolve(out);
          return;
        }
        if (ch === "\u0003") {
          done();
          process.exit(130);
        }
        out = ch === "\u007f" || ch === "\b" ? out.slice(0, -1) : out + ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** The keystore file for `name`: STAGING_KEYSTORE_DIR, else Foundry's default ~/.foundry/keystores. */
export function keystorePath(name: string, env: Record<string, string | undefined> = process.env): string {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) fail(`STAGING_ACCOUNT "${name}" is not a keystore file name`);
  return `${env.STAGING_KEYSTORE_DIR ?? `${homedir()}/.foundry/keystores`}/${name}`;
}

/** A Foundry keystore account by name, decrypted with STAGING_PASSWORD_FILE's password or one typed at a prompt. */
export async function keystoreAccount(name: string): Promise<Account> {
  const path = keystorePath(name);
  const file = Bun.file(path);
  if (!(await file.exists())) fail(`no keystore "${name}" at ${path}: import it with cast wallet import ${name} --interactive`);
  const pwFile = process.env.STAGING_PASSWORD_FILE;
  const password = pwFile ? (await Bun.file(pwFile).text()).replace(/\r?\n$/, "") : await promptHidden(`keystore password for ${name}: `);
  try {
    return privateKeyToAccount(decryptKeystore(await file.json(), password));
  } catch (err) {
    fail(`${name}: ${(err as Error).message}`);
  }
}

/**
 * The staging deployer: STAGING_ACCOUNT's keystore (the name forge's --account takes), decrypted with a prompted
 * password; on an anvil fork with no STAGING_ACCOUNT, development account 0. Refuses a mainnet identity.
 */
export async function deployerAccount(s: Staging): Promise<Account> {
  const name = process.env.STAGING_ACCOUNT?.trim();
  if (!name) {
    if (s.anvil) return anvilAccount(s, 0);
    fail("set STAGING_ACCOUNT to the staging deployer's Foundry keystore account (the name forge's --account takes)");
  }
  return refuseMainnet(await keystoreAccount(name), `STAGING_ACCOUNT ${name}`);
}

/**
 * A transmitter's key from a variable (STAGING_FEED_WRITER_PRIVATE_KEY: the box's testnet writer, whose key lives on
 * the box). Never printed; refused when it is a mainnet identity.
 */
export function envKeyAccount(variable: string): Account {
  const key = process.env[variable];
  if (!key) fail(`${variable} is not set`);
  const hex = (key.startsWith("0x") ? key : `0x${key}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) fail(`${variable} is not a 32-byte hex private key`);
  return refuseMainnet(privateKeyToAccount(hex), variable);
}
