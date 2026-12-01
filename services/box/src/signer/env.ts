// The price signer's environment rules that main.ts applies before it serves (and the tests check without a process),
// and its own check-config summary: deploy.sh runs `check-config --signer` for its signer targets, whose environment is
// a signer's, not a box's.

import { join } from "node:path";
import { pubkeyBytes } from "@sagitta/sdk";
import { type Address, getAddress, isAddress } from "viem";
import { type BoxConfig, upstreamLabel } from "../config";
import { LIMITS } from "../rpc/upstreams";
import { WALKER } from "./actions";

/**
 * ELYSIUM_SIGNER_POSTERS: the posters this signer signs for, comma or space separated. Never empty: a signer that signed
 * for any poster would sign rounds for whoever reaches its socket. The box's signer env file sets it to the box's own keeper address
 * (each signer posts only for its own box's keeper) and refuses without it.
 */
export function signerPosters(raw: string | undefined): readonly Address[] {
  const posters = (raw ?? "").split(/[\s,]+/).filter(Boolean);
  if (!posters.length) throw new Error("ELYSIUM_SIGNER_POSTERS is empty: the signer signs only for its own box's keeper (set it to the box's keeper address in the signer's env file)");
  if (posters.some((p) => !isAddress(p, { strict: false }))) throw new Error("ELYSIUM_SIGNER_POSTERS: each must be a 20-byte hex address");
  return posters.map((p) => getAddress(p));
}

/** The signer's role (ELYSIUM_SIGNER_ROLE): the standby's only when it says so. */
export const signerRole = (env: Record<string, string | undefined>): "primary" | "standby" => (env.ELYSIUM_SIGNER_ROLE === "standby" ? "standby" : "primary");

/** The most the walker may be given: one process's share of the Helius key (LIMITS.helius), which the client holds it to anyway. */
export const WALK_RPS_MAX = LIMITS.helius.ratePerSec;
/** The least a walker that is on may be given (review, 2026-11-30): at 0.1 a second, one token's wait was 10 s. */
export const WALK_RPS_MIN = 1;

/**
 * ELYSIUM_SIGNER_WALK_RPS: the calls a second the signer's walker makes between asks (calls, not attempts: the RPC
 * client may retry a call on the first upstream and then try each fallback), either 0, which turns it off, or from
 * WALK_RPS_MIN to WALK_RPS_MAX. Throws on anything else. Off, the signer walks a mint's history only inside its asks:
 * the 5-minute timer the walker replaced (the primary's: 200 transactions a call, on the mints an ask had read) is gone,
 * so a primary at 0 walks nothing between asks, and a standby walks as it did (it never had the timer). Unset, the
 * primary walks at signer/actions.ts WALKER's rate (10) and the standby not at all (owner, 2026-11-30): the standby would
 * keep every listed stock mint, since its anchors are the primary's rounds, and what a walker spends over a month is set
 * by the mints it keeps (about one Helius call per successful transaction on each), not by this rate, which sets how
 * soon it catches up after a restart or a new listing.
 */
export function signerWalkRps(env: Record<string, string | undefined>): number {
  const raw = env.ELYSIUM_SIGNER_WALK_RPS?.trim();
  if (!raw) return signerRole(env) === "standby" ? 0 : WALKER.ratePerSec;
  const n = Number(raw);
  if (!/^\d+(\.\d+)?$/.test(raw) || !(n === 0 || (n >= WALK_RPS_MIN && n <= WALK_RPS_MAX))) {
    throw new Error(`ELYSIUM_SIGNER_WALK_RPS: the calls a second of the signer's walker, 0 (off) or from ${WALK_RPS_MIN} to ${WALK_RPS_MAX}, not ${JSON.stringify(raw)}`);
  }
  return n;
}

/** How the signer reads the stock issuers' actions (ELYSIUM_SIGNER_ISSUER_READ; docs/elysium-issuer-actions.md). */
export type IssuerRead = "mint" | "shadow" | "issuer";
const ISSUER_READS: readonly IssuerRead[] = ["mint", "shadow", "issuer"];

/**
 * ELYSIUM_SIGNER_ISSUER_READ: how the corporate-action rules read a stock token's Solana history. `mint` (the default,
 * and unset): each mint's own history, every transaction that touches it, as before. `shadow`: signed by the mint's
 * history as before, and each stock reading's verdict computed again by the issuer read (the issuer's authorities'
 * histories and the mint's supply reads) and every difference logged; it never changes what is signed. `issuer`: signed
 * by the issuer read, the mint's history walked only where it cannot vouch (a reading whose history begins before its
 * first supply read of the mint, an authority change it could not follow, a mint it cannot cover). The owner switches it
 * after a shadow run with no difference. Throws on anything else.
 */
export function signerIssuerRead(env: Record<string, string | undefined>): IssuerRead {
  const raw = env.ELYSIUM_SIGNER_ISSUER_READ?.trim() ?? "";
  if (!raw) return "mint";
  if (!(ISSUER_READS as readonly string[]).includes(raw)) throw new Error(`ELYSIUM_SIGNER_ISSUER_READ: how the signer reads the issuers' actions, mint (the default), shadow or issuer, not ${JSON.stringify(raw)}`);
  return raw as IssuerRead;
}

/**
 * ELYSIUM_SIGNER_MINT_WALK_MINTS: the stock mints this signer reads by the mint walk whatever ELYSIUM_SIGNER_ISSUER_READ
 * says, comma or space separated, each once (owner, 2026-12-01). It is the remedy for issuance no tracked authority
 * signed (UnseenIssuance): once that is understood, listing the mint lets the mint walk see the issuance as the issuer's
 * and the same rules judge it, without moving the whole signer back to `mint`. Empty or unset: none. Throws on an entry
 * that is not a Solana address (32 bytes of base58).
 */
export function signerMintWalkMints(env: Record<string, string | undefined>): readonly string[] {
  const out: string[] = [];
  for (const m of (env.ELYSIUM_SIGNER_MINT_WALK_MINTS ?? "").split(/[\s,]+/).filter(Boolean)) {
    try {
      pubkeyBytes(m);
    } catch {
      throw new Error(`ELYSIUM_SIGNER_MINT_WALK_MINTS: each must be a stock mint's Solana address (32 bytes of base58), not ${JSON.stringify(m)}`);
    }
    if (!out.includes(m)) out.push(m);
  }
  return out;
}

/**
 * What stops the signer at start on this environment, as main.ts checks it (each exits 78, which systemd does not
 * restart): no Elysium deployment to sign for, no Elysium upstream, ELYSIUM_SIGNER_POSTERS empty or not addresses,
 * ELYSIUM_SIGNER_WALK_RPS not a rate the walker takes, ELYSIUM_SIGNER_ISSUER_READ not a way it reads,
 * ELYSIUM_SIGNER_MINT_WALK_MINTS naming something not a Solana address. Its key, a systemd credential the unit loads, is
 * checked apart (deploy.sh tests the file; main.ts loads it).
 */
export function signerProblems(c: Pick<BoxConfig, "elysium">, env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  if (!c.elysium.deployment) out.push("no Elysium deployment to sign for: set ELYSIUM_SIGNER_SET, ELYSIUM_REGISTRY and ELYSIUM_FROM_BLOCK from the deploy's core.json");
  if (!c.elysium.upstreams.length) out.push("no Elysium upstream");
  for (const check of [() => signerPosters(env.ELYSIUM_SIGNER_POSTERS), () => signerWalkRps(env), () => signerIssuerRead(env), () => signerMintWalkMints(env)]) {
    try {
      check();
    } catch (err) {
      out.push(err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

/**
 * check-config's summary for a price signer (`check-config --signer`): the signer's own settings with no value that could
 * be secret, and the one safeguard it runs without on mainnet that nothing outside the box would notice, its
 * Healthchecks check. Never a box's lines (the API, the keeper, the backups): a signer runs none of them. Call it once
 * `signerProblems` is empty.
 */
export function describeSigner(c: BoxConfig, env: Record<string, string | undefined>): string[] {
  const pad = (k: string) => k.padEnd(13);
  const role = signerRole(env);
  const posters = signerPosters(env.ELYSIUM_SIGNER_POSTERS);
  const d = c.elysium.deployment!;
  const checked = c.healthchecks.has("signer");
  // the Mac's .env name deploy.sh maps onto this signer's ELYSIUM_HC_PING_SIGNER, the only name the signer's check is
  // read from (config.ts ELYSIUM_CHECKS; the plain HC_PING_SIGNER is the Solana line's) (mainnet: the keeper box's
  // primary, the API box's standby)
  const name = role === "primary" ? "ELYSIUM_SIGNER_HC_PING_SIGNER" : "ELYSIUM_SIGNER_API_HC_PING_SIGNER";
  const gaps = c.network === "mainnet" && !checked ? [`ELYSIUM_HC_PING_SIGNER: unset on mainnet (the Mac's ${name}), so nothing outside the box notices the signer stop`] : [];
  return [
    `${pad("role")}price signer, ${role}: signs only for ${posters.join(", ")} (its box's keeper)`,
    `${pad("network")}${c.network} (chain ${c.chainId})`,
    `${pad("data")}${join(c.dataDir, "signer.sqlite")}`,
    `${pad("revision")}${c.revision}`,
    `${pad("socket")}${env.ELYSIUM_SIGNER_SOCKET?.trim() || c.elysium.signerSocket}`,
    `${pad("elysium")}chain ${c.elysium.chainId} via ${c.elysium.upstreams.map((u) => u.name).join(", ")}; signs for signer set ${d.signerSet}, registry ${d.registry} (every factory version's markets) from block ${d.fromBlock}`,
    `${pad("solana")}${c.solana.upstreams.map((u) => u.name).join(", ")}; Jupiter ${c.solana.jupiterKey ? "keyed" : "keyless"}`,
    `${pad("rh origin")}${c.rhOrigin.upstreams.map(upstreamLabel).join(", ")}${c.rhOrigin.archive ? `; archive ${upstreamLabel(c.rhOrigin.archive)}` : "; no archive (ELYSIUM_RH_ARCHIVE_RPC_URL): a Pons mark is proven only while the endpoints above keep its state"}${c.rhOrigin.upstreams.some((u) => u.name === "rh-provider") ? "" : "; no keyed endpoint (ELYSIUM_RH_RPC_URL): Pons marks are proven on the official endpoint alone"}`,
    `${pad("walker")}${signerWalkRps(env) > 0 ? `the stock mints' histories walked between asks, at most ${signerWalkRps(env)} calls a second` : `off (${env.ELYSIUM_SIGNER_WALK_RPS?.trim() ? "ELYSIUM_SIGNER_WALK_RPS=0" : "the standby's default; ELYSIUM_SIGNER_WALK_RPS sets a rate"}): each reading walks its mint's history inside its ask`}`,
    `${pad("issuer read")}${
      {
        mint: "each stock mint's own history (ELYSIUM_SIGNER_ISSUER_READ unset or mint)",
        shadow: "signs by each mint's own history; the issuers' authorities read beside it and every verdict that differs logged (shadow)",
        issuer: "the issuers' authorities' histories and the mints' supply reads; a mint's own history only where they cannot vouch (issuer)",
      }[signerIssuerRead(env)]
    }`,
    `${pad("mint walk")}${signerMintWalkMints(env).length ? `always for ${signerMintWalkMints(env).join(", ")} (ELYSIUM_SIGNER_MINT_WALK_MINTS), whatever ELYSIUM_SIGNER_ISSUER_READ says` : "no mint listed in ELYSIUM_SIGNER_MINT_WALK_MINTS"}`,
    `${pad("healthchecks")}${checked ? "signer" : "off"}`,
    ...gaps.map((g) => `${pad("WARNING")}${g}`),
    ...c.warnings.map((w) => `${pad("warning")}${w}`),
  ];
}
