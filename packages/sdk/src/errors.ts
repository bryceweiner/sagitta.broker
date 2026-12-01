// Revert decoding for every Sagitta contract: the selectors @sagitta/copy's humanError takes (`selectors`), and a
// decoder over the generated ABIs.
//
// The ABIs carry every error solc can see. Solady raises a few from assembly, which no ABI lists; EXTRA_ERRORS adds
// the ones a Sagitta call can hit. Platform-free: viem only.

import { type Hex, decodeErrorResult, keccak256, stringToHex } from "viem";
import { sagittaErrorsAbi } from "./abi";

type Param = { readonly type: string; readonly components?: readonly Param[] };

function canonical(p: Param): string {
  if (!p.type.startsWith("tuple")) return p.type;
  return `(${(p.components ?? []).map(canonical).join(",")})${p.type.slice("tuple".length)}`;
}

/**
 * Errors Solady raises from assembly, which no ABI lists:
 * - `SaltDoesNotStartWith()`: LibClone.checkStartsWith, a listing's side-token salt bound to another lister.
 * - `ETHTransferFailed()`: SafeTransferLib.safeTransferETH, so `claim(to)` to an address that refuses ETH.
 * - `Overflow()`: SafeCastLib, a value past its packed width (the Market's tick and epoch, the BurnVault's totals).
 * - `DeploymentFailed()`: LibClone, a market or side-token clone that could not deploy.
 */
export const EXTRA_ERRORS = [
  { type: "error", name: "SaltDoesNotStartWith", inputs: [] },
  { type: "error", name: "ETHTransferFailed", inputs: [] },
  { type: "error", name: "Overflow", inputs: [] },
  { type: "error", name: "DeploymentFailed", inputs: [] },
] as const;

/** `Name(type,...)`, the text an error's selector hashes. */
export function errorSignature(e: { readonly name: string; readonly inputs: readonly Param[] }): string {
  return `${e.name}(${e.inputs.map(canonical).join(",")})`;
}

let cache: Readonly<Record<string, string>> | undefined;

/** Every Sagitta error's 4-byte selector (lowercase 0x + 8 hex) → its name. Pass it to copy's humanError. */
export function errorSelectors(): Readonly<Record<string, string>> {
  if (!cache) {
    const out: Record<string, string> = {};
    for (const e of [...sagittaErrorsAbi, ...EXTRA_ERRORS]) out[keccak256(stringToHex(errorSignature(e))).slice(0, 10)] = e.name;
    cache = Object.freeze(out);
  }
  return cache;
}

/** Decodes revert data from any Sagitta contract: the error's name and arguments, or null when no ABI knows it. */
export function decodeSagittaError(data: Hex): { readonly name: string; readonly args: readonly unknown[] } | null {
  try {
    const r = decodeErrorResult({ abi: [...sagittaErrorsAbi, ...EXTRA_ERRORS], data });
    return { name: r.errorName, args: (r.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

/**
 * The Sagitta error a failed call carries, found anywhere in its cause chain: a viem revert it decoded itself
 * (`data.errorName`), or raw revert data (`raw`, or `data` as hex) decoded here. Null when none names one.
 */
export function revertOf(e: unknown): { readonly name: string; readonly args: readonly unknown[] } | null {
  for (let x: unknown = e, depth = 0; x && typeof x === "object" && depth < 12; x = (x as { cause?: unknown }).cause, depth++) {
    const o = x as { data?: unknown; raw?: unknown };
    if (o.data && typeof o.data === "object" && typeof (o.data as { errorName?: unknown }).errorName === "string") {
      const d = o.data as { errorName: string; args?: readonly unknown[] };
      return { name: d.errorName, args: d.args ?? [] };
    }
    for (const h of [o.raw, o.data]) if (typeof h === "string" && /^0x[0-9a-fA-F]{8,}$/.test(h)) {
      const r = decodeSagittaError(h as Hex);
      if (r) return r;
    }
  }
  return null;
}
