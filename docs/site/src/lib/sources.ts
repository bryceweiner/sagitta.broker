// Where the docs' cross-checks find the code and records the pages describe: the relay and core contracts
// (`contracts/src`) and their gas snapshots (`contracts/snapshots`), the launch parameters (`docs/params-elysium.md`),
// the chain constants and the deployment record's parser (`packages/config`), the API's types (`packages/api-types`)
// and the keeper's and the price signer's numbers (`services/box`). Each check runs whenever its source is in the
// checkout and is skipped otherwise. ELYSIUM_SOURCE_ROOT names another checkout to read them from, so every check can
// run from a line that doesn't carry that code yet (this docs line carries only elysium-main's first milestone). Only
// the tests import this module.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SOURCE_ROOT = process.env.ELYSIUM_SOURCE_ROOT || join(import.meta.dir, "..", "..", "..", "..");

/** A file of the checkout by its path from the root (`contracts/src/relay/RelayedFeed.sol`), or null when it is not there. */
export function sourceFile(path: string): string | null {
  const p = join(SOURCE_ROOT, path);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

/** Whether the checkout carries the Elysium contracts: the relayed feed and its signer set. */
export const haveRelay = existsSync(join(SOURCE_ROOT, "contracts", "src", "relay", "RelayedFeed.sol"));

/** Whether the checkout carries the Elysium launch parameters. */
export const haveParamsDoc = existsSync(join(SOURCE_ROOT, "docs", "params-elysium.md"));

/** Whether the checkout carries the Elysium chain constants. */
export const haveElysiumConfig = existsSync(join(SOURCE_ROOT, "packages", "config", "src", "elysium.ts"));

/**
 * A Solidity constant's value: `uint256 internal constant NAME = 5e16;`, `... = 10 ether;`, `... = 72 hours;`, a
 * product of literals (`2 * 1e9`), or a hex literal. Throws when the file has no such constant.
 */
export function solidityConstant(source: string, name: string): bigint {
  const m = new RegExp(`constant ${name} = ([^;]+);`).exec(source);
  if (!m) throw new Error(`no constant ${name}`);
  return m[1]!
    .split("*")
    .map((part) => solidityLiteral(part.trim()))
    .reduce((a, b) => a * b, 1n);
}

const UNITS: Readonly<Record<string, bigint>> = {
  ether: 10n ** 18n,
  gwei: 10n ** 9n,
  wei: 1n,
  seconds: 1n,
  minutes: 60n,
  hours: 3_600n,
  days: 86_400n,
};

/** One Solidity number literal with an optional unit: `1.6e14`, `1_500`, `10 ether`, `0.1 ether`, `72 hours`, `0x10`. */
export function solidityLiteral(text: string): bigint {
  const [num, unit] = text.trim().split(/\s+/);
  const scale = unit === undefined ? 1n : UNITS[unit];
  if (scale === undefined) throw new Error(`unknown unit in ${text}`);
  if (/^0x[0-9a-f]+$/i.test(num!)) return BigInt(num!) * scale;
  const [mant, exp = "0"] = num!.replace(/_/g, "").split(/e/i);
  const [whole, frac = ""] = mant!.split(".");
  const n = BigInt(whole + frac) * scale;
  const shift = Number(exp) - frac.length;
  if (shift >= 0) return n * 10n ** BigInt(shift);
  const d = 10n ** BigInt(-shift);
  if (n % d !== 0n) throw new Error(`not a whole number: ${text}`);
  return n / d;
}
