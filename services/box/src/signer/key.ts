// The relay's secp256k1 keys: the price signer's (signer.key) and the sentinel's (sentinel.key), in place of the Solana
// line's Ed25519 PEMs (keeper/keys.ts there). Each is a file holding one 32-byte private key as hex (a leading 0x
// optional), made on its box, root 0600 (/etc/sagitta-ely-signer/signer.key for the signer), handed to its own unit as a systemd
// credential ($CREDENTIALS_DIRECTORY/<name>.key) and never printed: only the address derived from it is.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "viem";
import { type PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";

export class KeyFileError extends Error {
  constructor(what: string) {
    super(what);
    this.name = "KeyFileError";
  }
}

/** The account of a key file's text. Throws KeyFileError naming no byte of it. */
export function accountOfKeyText(text: string): PrivateKeyAccount {
  const raw = text.trim();
  const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new KeyFileError("not a 32-byte hex private key");
  try {
    return privateKeyToAccount(hex as Hex);
  } catch {
    throw new KeyFileError("not a valid secp256k1 private key");
  }
}

/**
 * Where a unit's key is: the explicit path, else the systemd credential `<name>.key` under $CREDENTIALS_DIRECTORY, else
 * null (no key: the process runs without it, a dry run).
 */
export function keyPath(env: Readonly<Record<string, string | undefined>>, name: string, explicit?: string): string | null {
  if (explicit?.trim()) return explicit.trim();
  const dir = env.CREDENTIALS_DIRECTORY?.trim();
  return dir ? join(dir, `${name}.key`) : null;
}

/** Loads the account at `path`; a missing or malformed file is a KeyFileError naming the path, never the contents. */
export function loadAccount(path: string): PrivateKeyAccount {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new KeyFileError(`cannot read the key file ${path}`);
  }
  try {
    return accountOfKeyText(text);
  } catch (err) {
    throw new KeyFileError(`${path}: ${err instanceof KeyFileError ? err.message : "unreadable key"}`);
  }
}
