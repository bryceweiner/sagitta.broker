// The forge scripts' outputs, as the staging tools read them. Paths resolve as forge resolves them, from contracts/:
// STAGING_DIR (default "deployments") holds <dir>/46630/{infra,core,operations}.json, and STAGING_RECORD (default
// ../packages/config/src/deployments/46630.json) is the typed record. For chain 4663 (safe.ts --chain 4663 only),
// DEPLOY_DIR (default "deployments", as script/Deploy.s.sol writes it) holds <dir>/4663/core.json (the launch setup is
// the deploy's bootstrap, so there is no operations.json on mainnet).

import { resolve } from "node:path";
import { parseDeployment, parseElysiumDeployment, type Deployment } from "@sagitta/config/deployments";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { parseSourceHashes, type SourceHashes } from "./build";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { fail, isElysium, STAGING_CHAIN_ID } from "./chain";

export const REPO = new URL("../../../", import.meta.url).pathname;
export const CONTRACTS = `${REPO}contracts/`;

// resolve() rather than string joins: a release on the box has no contracts/ directory, and the OS refuses a path through
// one that is missing (contracts/../packages/...), so every path is normalised before it is opened.
export function stagingDir(): string {
  return resolve(CONTRACTS, process.env.STAGING_DIR ?? "deployments", String(STAGING_CHAIN_ID));
}

/** Where a chain's forge outputs are: STAGING_DIR's for the testnet, DEPLOY_DIR's (Deploy.s.sol's) for 4663. */
export function outputDir(chainId: number): string {
  if (chainId === STAGING_CHAIN_ID) return stagingDir();
  return resolve(CONTRACTS, process.env.DEPLOY_DIR ?? "deployments", String(chainId));
}

export function recordPath(): string {
  return resolve(CONTRACTS, process.env.STAGING_RECORD ?? "../packages/config/src/deployments/46630.json");
}

async function json(path: string): Promise<unknown> {
  const f = Bun.file(path);
  if (!(await f.exists())) fail(`${path} does not exist: run the forge step that writes it first`);
  return f.json();
}

/** operations.json: the staging setup batch and one setFeed operation per feed, with their timelock ids. */
export type Operations = {
  readonly timelock: Address;
  readonly delay: number;
  readonly setupBatch: { readonly id: Hex; readonly salt: Hex; readonly target: Address; readonly payloads: readonly Hex[] };
  readonly feeds: readonly { readonly symbol: string; readonly id: Hex; readonly salt: Hex; readonly payload: Hex }[];
};

export async function readOperations(chainId: number = STAGING_CHAIN_ID): Promise<Operations> {
  return (await json(`${outputDir(chainId)}/operations.json`)) as Operations;
}

/** The governed core a Safe transaction acts on, with version 2's V4StateRoots and V4MarketFactory when deployed. */
export type Governed = {
  readonly safe: Address;
  readonly timelock: Address;
  readonly registry: Address;
  readonly burnVault?: Address;
  readonly factory?: Address;
  readonly stateRoots?: Address;
  readonly v4Factory?: Address;
  /** core.json's solc metadata source hashes of the switch-on modules (C3a verify-f2 VF2-2; lib/build.ts). */
  readonly switchOnSources?: SourceHashes;
  /** Elysium: the record's SignerSet, the anchor of every relayed feed's identity (and the Registry's feed owner). */
  readonly signerSet?: Address;
};

/** core.json as script/Deploy.s.sol writes it (chain 4663): the Safe, the timelock and the Registry, checked. */
export function parseCore(raw: unknown, chainId: number): Governed {
  const o = raw as Record<string, unknown>;
  if (Number(o.chainId) !== chainId) throw new Error(`core.json is chain ${String(o.chainId)}, not ${chainId}`);
  const a = (k: string): Address => {
    const v = o[k];
    if (typeof v !== "string" || !isAddress(v) || /^0x0{40}$/.test(v)) throw new Error(`core.json: ${k} is not an address`);
    return getAddress(v);
  };
  return {
    safe: a("safe"),
    timelock: a("timelock"),
    registry: a("registry"),
    ...(typeof o.burnVault === "string" ? { burnVault: a("burnVault") } : {}),
    ...(typeof o.factory === "string" ? { factory: a("factory") } : {}),
    ...(typeof o.v4Factory === "string" ? { stateRoots: a("stateRoots"), v4Factory: a("v4Factory") } : {}),
    ...(o.switchOnSources !== undefined ? { switchOnSources: parseSourceHashes(o.switchOnSources) } : {}),
  };
}

/**
 * Deploy.s.sol's core.json in DEPLOY_DIR for `chainId`: its switchOnSources (the burn modules' solc source hashes, which
 * lib/build.ts holds contracts/out to), when it exists and names `burnVault`, the record's; nothing otherwise.
 */
async function deploySourceHashes(chainId: number, burnVault: Address): Promise<{ switchOnSources?: SourceHashes }> {
  const path = `${outputDir(chainId)}/core.json`;
  if (!(await Bun.file(path).exists())) return {};
  const raw = (await json(path)) as Record<string, unknown>;
  if (typeof raw.burnVault !== "string" || !isAddress(raw.burnVault) || getAddress(raw.burnVault) !== getAddress(burnVault)) return {};
  return raw.switchOnSources !== undefined ? { switchOnSources: parseSourceHashes(raw.switchOnSources) } : {};
}

/** Elysium's deployment record for `chainId` (packages/config's 99901.json or 99801.json, ELYSIUM_RECORD_FILE over it). */
export function elysiumRecordPath(chainId: number): string {
  return resolve(CONTRACTS, process.env.ELYSIUM_RECORD_FILE ?? `../packages/config/src/deployments/${chainId}.json`);
}

/**
 * Elysium's governed core: its deployment record (scripts/elysium-record.ts wrote it from the deploy's core.json),
 * else, while the committed record is still the bare pending stub, Deploy.s.sol's (or StagingDeploy's) core.json in
 * DEPLOY_DIR; the Safe must be ELYSIUM_SAFE_ADDRESS, the owner's own statement of which Safe this is, and on the testnet,
 * which has no Safe 1.4.1, staging's proposer must be ELYSIUM_STAGING_PROPOSER.
 */
async function readElysiumGoverned(chainId: number): Promise<Governed> {
  let g: Governed;
  try {
    const rec = parseElysiumDeployment(await json(elysiumRecordPath(chainId)), chainId);
    if (rec) {
      g = {
        safe: rec.governance.safe,
        timelock: rec.core.timelock,
        registry: rec.core.registry,
        burnVault: rec.core.burnVault,
        factory: rec.core.factory,
        signerSet: rec.core.signerSet,
        ...(rec.core.v4StateRoots ? { stateRoots: rec.core.v4StateRoots } : {}),
        // version 2 (Montra coins' V4 markets), on V4StateRoots
        ...(rec.core.v4Factory ? { v4Factory: rec.core.v4Factory } : {}),
        // the burn modules' source hashes the deploy recorded (the record does not carry them): core.json's, when it
        // is this record's deploy, for a new burner batch's build check (lib/build.ts); without them that check refuses
        ...(await deploySourceHashes(chainId, rec.core.burnVault)),
      };
    } else {
      const raw = (await json(`${outputDir(chainId)}/core.json`)) as Record<string, unknown>;
      const core = parseCore(raw, chainId);
      if (typeof raw.signerSet !== "string" || !isAddress(raw.signerSet)) throw new Error("core.json: signerSet is not an address");
      g = { ...core, signerSet: getAddress(raw.signerSet), ...(typeof raw.stateRoots === "string" && isAddress(raw.stateRoots) ? { stateRoots: getAddress(raw.stateRoots) } : {}) };
    }
  } catch (err) {
    fail((err as Error).message);
  }
  // the testnet has no Safe 1.4.1: staging's proposer (StagingDeploy's ELYSIUM_STAGING_PROPOSER) holds its roles
  const name = chainId === ELYSIUM_TESTNET.id ? "ELYSIUM_STAGING_PROPOSER" : "ELYSIUM_SAFE_ADDRESS";
  const what = chainId === ELYSIUM_TESTNET.id ? "staging's proposer" : "the Safe";
  const env = process.env[name]?.trim();
  if (!env || !isAddress(env)) fail(`${name} is not set to an address: on chain ${chainId} it must name ${what} the record names`);
  if (getAddress(env) !== g.safe) fail(`${name} ${env} is not the record's ${chainId === ELYSIUM_TESTNET.id ? "proposer" : "Safe"} ${g.safe}`);
  return g;
}

/**
 * The Safe, timelock and Registry: the testnet record, Deploy.s.sol's core.json on 4663 (SAFE_ADDRESS must agree), or
 * Elysium's record on 99901 and 99801 (ELYSIUM_SAFE_ADDRESS must agree).
 */
export async function readGoverned(chainId: number): Promise<Governed> {
  if (isElysium(chainId)) return readElysiumGoverned(chainId);
  if (chainId === STAGING_CHAIN_ID) {
    const d = await readRecord();
    return {
      safe: d.governance.safe,
      timelock: d.core.timelock,
      registry: d.core.registry,
      burnVault: d.core.burnVault,
      factory: d.core.factory,
      ...(d.v4 ? { stateRoots: d.v4.stateRoots, v4Factory: d.v4.factory } : {}),
    };
  }
  let g: Governed;
  try {
    g = parseCore(await json(`${outputDir(chainId)}/core.json`), chainId);
  } catch (err) {
    fail((err as Error).message);
  }
  const env = process.env.SAFE_ADDRESS?.trim();
  if (!env || !isAddress(env)) fail("SAFE_ADDRESS is not set to an address: on chain 4663 it must name the Safe core.json names");
  if (getAddress(env) !== g.safe) fail(`SAFE_ADDRESS ${env} is not core.json's Safe ${g.safe}`);
  return g;
}

/** Where `safe.ts op schedule` keeps a one-off operation's salt: <outputs>/salts/<op id>.txt. */
export function saltFilePath(chainId: number, id: Hex): string {
  return `${outputDir(chainId)}/salts/${id.toLowerCase()}.txt`;
}

/** Writes the salt, one line, to its operation's file, and returns the path. Salts are not secret. */
export async function writeSaltFile(chainId: number, id: Hex, salt: Hex): Promise<string> {
  const path = saltFilePath(chainId, id);
  await Bun.write(path, `${salt.toLowerCase()}\n`);
  return path;
}

/** The salt in a file `writeSaltFile` wrote: its one line, 32 bytes of hex. */
export async function readSaltFile(path: string): Promise<Hex> {
  const f = Bun.file(path);
  if (!(await f.exists())) throw new Error(`no salt file at ${path}`);
  const lines = (await f.text()).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1 || !/^0x[0-9a-fA-F]{64}$/.test(lines[0]!)) throw new Error(`${path} does not hold one 32-byte salt`);
  return lines[0] as Hex;
}

/** The deployment record StagingDeploy wrote; fails while it is still pending. */
export async function readRecord(): Promise<Deployment> {
  const d = parseDeployment(await json(recordPath()), STAGING_CHAIN_ID);
  if (!d) fail(`${recordPath()} is pending: run StagingDeploy first`);
  return d;
}
