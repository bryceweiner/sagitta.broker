// Pure checks for scripts/snapshot.ts: no network and no side effects, so scripts/checks.test.ts runs them offline.
// Everything fetched from outside goes through these before the snapshot uses it or writes it out.

import { getAddress } from "viem";
import type { Address } from "../src/rh";
import type { MarketHours } from "../src/rh-chainlink";

/** An untrusted value for a message: JSON-escaped, so no control character reaches the terminal, and cut short. */
export const show = (v: unknown): string => (JSON.stringify(v) ?? String(v)).slice(0, 80);

export const isAddress = (v: unknown): v is Address => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

/** The docs.marketHours values the snapshot understands, and what each means. */
const HOURS: Readonly<Record<string, MarketHours>> = { "us_equities_24/5": "us_equities_24/5", Crypto: "24/7" };

/** The directory labels seen on 2026-11-04. A new label is a problem until someone decides how to class it. */
const KNOWN = {
  assetClass: [undefined, "Equity", "Crypto"],
  assetSubClass: [undefined, "US", "Stablecoin", "Pegged Asset", "Pegged asset", "Crypto"],
  attributeType: ["cex_price", "dex_state_price", "other", "exchange_rate"],
} as const;

/** One directory entry after its checks. */
export type DirFeed = {
  readonly proxy: Address;
  readonly svrProxy: Address | null;
  readonly decimals: number;
  readonly heartbeat: number;
  readonly threshold: number;
  readonly marketHours: MarketHours;
  /** docs.attributeType is "exchange_rate". */
  readonly rate: boolean;
  /** docs.assetSubClass is "Stablecoin". */
  readonly stable: boolean;
  /**
   * One of Chainlink's around-the-clock Robinhood stock feeds ("Robinhood TSLA (24/7)"): listed hidden, with no market
   * hours or asset labels, its base asset crypto-<SYMBOL>.247. It reports at all hours, so its market hours are 24/7.
   */
  readonly alwaysOn: boolean;
};

/** The name and base asset Chainlink gives its around-the-clock stock feeds. */
export const ALWAYS_ON_NAME = /^Robinhood ([A-Z0-9.]{1,12}) \(24\/7\)$/;
const ALWAYS_ON_BASE = /^crypto-([A-Z0-9.]{1,12})\.247$/;

/**
 * Checks Chainlink's directory field by field. An entry with any unexpected field is left out and reported in
 * `problems`, and the snapshot then writes nothing. Entries without a proxy are skipped: there is nothing to read.
 */
export function readDirectory(raw: unknown, problems: string[]): DirFeed[] {
  if (!Array.isArray(raw)) {
    problems.push(`Chainlink directory: expected a list, got ${show(raw)}`);
    return [];
  }
  const out: DirFeed[] = [];
  raw.forEach((x: unknown, i) => {
    const where = `directory[${i}]`;
    if (!x || typeof x !== "object" || Array.isArray(x)) return void problems.push(`${where}: not an object`);
    const f = x as Record<string, unknown>;
    if (f.proxyAddress === null || f.proxyAddress === undefined) return;
    const docs = (f.docs && typeof f.docs === "object" ? f.docs : {}) as Record<string, unknown>;
    const svr = f.secondaryProxyAddress ?? null;
    const bad: string[] = [];
    const want = (ok: boolean, field: string, value: unknown) => void (ok || bad.push(`${field} ${show(value)}`));
    // an around-the-clock stock feed: hidden, named "Robinhood <SYM> (24/7)", base crypto-<SYM>.247, nothing else labelled
    const named = typeof f.name === "string" ? ALWAYS_ON_NAME.exec(f.name) : null;
    const based = typeof docs.baseAssetEntityId === "string" ? ALWAYS_ON_BASE.exec(docs.baseAssetEntityId) : null;
    const alwaysOn = docs.hidden === true && !!named && !!based && named[1] === based[1] && docs.marketHours === undefined;
    want(isAddress(f.proxyAddress), "proxyAddress", f.proxyAddress);
    want(svr === null || isAddress(svr), "secondaryProxyAddress", svr);
    want(Number.isInteger(f.decimals) && (f.decimals as number) >= 0 && (f.decimals as number) <= 36, "decimals", f.decimals);
    want(Number.isSafeInteger(f.heartbeat) && (f.heartbeat as number) > 0, "heartbeat", f.heartbeat);
    want(typeof f.threshold === "number" && Number.isFinite(f.threshold) && f.threshold >= 0 && f.threshold <= 100, "threshold", f.threshold);
    if (alwaysOn) {
      for (const k of ["assetClass", "assetSubClass", "attributeType"] as const) want(docs[k] === undefined, `docs.${k}`, docs[k]);
    } else {
      want(typeof docs.marketHours === "string" && Object.hasOwn(HOURS, docs.marketHours), "docs.marketHours", docs.marketHours);
      for (const k of ["assetClass", "assetSubClass", "attributeType"] as const) want((KNOWN[k] as readonly unknown[]).includes(docs[k]), `docs.${k}`, docs[k]);
    }
    if (bad.length) return void problems.push(`${where} ${show(f.name)}: unexpected ${bad.join(", ")}`);
    out.push({
      proxy: getAddress(f.proxyAddress as string),
      svrProxy: svr === null ? null : getAddress(svr as string),
      decimals: f.decimals as number,
      heartbeat: f.heartbeat as number,
      threshold: f.threshold as number,
      marketHours: alwaysOn ? "24/7" : HOURS[docs.marketHours as string]!,
      rate: docs.attributeType === "exchange_rate",
      stable: docs.assetSubClass === "Stablecoin",
      alwaysOn,
    });
  });
  return out;
}

/**
 * Every well-formed address under `value`, with its path. Any other string that starts like a hex literal (`0x`, `0X`,
 * or after spaces) is reported in `problems` rather than dropped.
 */
export function collectAddresses(value: unknown, path: string, problems: string[], out: [string, Address][] = []): [string, Address][] {
  if (typeof value === "string") {
    if (isAddress(value)) out.push([path, value]);
    else if (/^\s*0x/i.test(value)) problems.push(`${path}: ${show(value)} is not a 20-byte address`);
  } else if (Array.isArray(value)) value.forEach((v, i) => collectAddresses(v, `${path}[${i}]`, problems, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) collectAddresses(v, `${path}.${k}`, problems, out);
  return out;
}

/** A JSON literal. JSON is valid TypeScript and runs no code, so no fetched value can become code in a generated file. */
export function q(v: string | number | boolean | null): string {
  if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`refusing to write the number ${v}`);
  if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw new Error(`refusing to write a ${typeof v}`);
  return JSON.stringify(v);
}

/** One generated table row. The keys must be plain identifiers (they are the snapshot's own); every value goes through q. */
export function row(o: Readonly<Record<string, string | number | boolean | null>>): string {
  const fields = Object.entries(o).map(([k, v]) => {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(k)) throw new Error(`refusing to write the key ${show(k)}`);
    return `${k}: ${q(v)}`;
  });
  return `  { ${fields.join(", ")} },`;
}
