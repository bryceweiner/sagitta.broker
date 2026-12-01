// The price signer's process (plan, Hosting: the primary on the keeper box, the standby on the API box, which posts
// only after the primary has not posted in time). It runs as its own user, is the only process that loads the signer key
// ($CREDENTIALS_DIRECTORY/signer.key, a systemd credential: one secp256k1 key as hex), serves the keepers on a unix
// socket (ELYSIUM_SIGNER_SOCKET, default /run/sagitta-ely-signer/signer.sock), recomputes every round it is asked for
// and refuses stale windows and disagreeing clocks (service.ts). Its Jupiter sampler and its Chainlink feed sampler run
// here too, so it signs only what it observed.
//
// Its HYPE/USD sampler (Hyperliquid's public mids, the CoinGecko cross-check) runs here as well.
//
// Memecoin pool rounds (M3, service.ts `pool`): Solana's finalized ledger over the same upstreams (a Pump.fun coin's
// vault histories; the primary's follower keeps each held pool's read as its blocks finalize, at the indexer's
// priority), and Robinhood Chain over its own (ELYSIUM_RH_RPC_URL, then the official endpoint; the archive endpoint
// ELYSIUM_RH_ARCHIVE_RPC_URL for a mark older than those keep), where both signers prove each held Pons pool's marks as
// they close (signer/pool.ts PonsMarks): public endpoints keep only about 64 to 110 blocks of state.
//
// Environment (the box's variables, config.ts): BOX_NETWORK (the Elysium chain it signs for), the Elysium upstreams
// (ELYSIUM_RPC_URL / ELYSIUM_TESTNET_RPC_URL, then Kinetiq's public endpoint), the relay's deployment
// (ELYSIUM_SIGNER_SET, ELYSIUM_REGISTRY, ELYSIUM_FROM_BLOCK), Solana's (HELIUS_API_KEY by name, then the public
// endpoints), JUPITER_API_KEY (this box's key), ELYSIUM_SIGNER_ROLE (primary or standby), ELYSIUM_SIGNER_POSTERS (its own
// box's keeper, required), ELYSIUM_SIGNER_WALK_RPS (the walker's calls a second: unset, 10 on a primary and off on a
// standby; 0 off, otherwise 1 to 20: env.ts), ELYSIUM_SIGNER_KEY_FILE (tests and a local run only),
// ELYSIUM_RH_RPC_URL and ELYSIUM_RH_ARCHIVE_RPC_URL (Robinhood Chain for Pons coins), ELYSIUM_HC_PING_SIGNER, LOG_LEVEL. A
// missing key, deployment or poster, or a walker rate it does not take, stops it with
// exit 78, which systemd does not restart.
//
// Its walker (signer/actions.ts, staging fix 2026-11-30) runs on the primary by default, and on the standby only when a
// rate is set for it (owner, 2026-11-30): it walks every stock mint whose next reading walks its history here
// (service.ts walkTargets, read every 10 minutes from the feeds of markets not yet frozen, and every ask's own mint)
// down to that reading's floor and on to the newest signatures, at its own rate and below the asks in the Solana
// client's queue, so a ticket after a quiet spell or a restart is signed in seconds, not hours. With no walker the
// signer walks a mint's history only inside its asks (the primary's 5-minute timer it replaced is gone).
//
// ELYSIUM_SIGNER_ISSUER_READ (env.ts; docs/elysium-issuer-actions.md) sets how the corporate-action rules read the
// issuers' actions: `mint` (the default) walks each mint's own history as above; `shadow` does too, and the issuer read
// (each mint's authorities' histories and its supply reads, kept in the same sqlite) runs beside it, each stock
// reading's verdict computed both ways and every difference logged, never changing what is signed; `issuer` signs by the
// issuer read, the mint's own history walked only where it cannot vouch. ELYSIUM_SIGNER_MINT_WALK_MINTS lists mints read
// by the mint walk whatever the switch says (the remedy for issuance no tracked authority signed). With the issuer read
// on, every stock feed a market reads has its mint tracked from the walker's listing of them (every 10 minutes), before
// any listing round.

import { join } from "node:path";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { Alerts } from "../alerts/alerts";
import { Healthchecks } from "../alerts/healthchecks";
import { TelegramSender } from "../alerts/telegram";
import { ConfigError, loadConfig } from "../config";
import { openDatabase } from "../db/sqlite";
import { createLogger, errorMessage } from "../log";
import { RpcClient } from "../rpc/client";
import { isSolanaUpstreamFault } from "../rpc/errors";
import { bindRpc as bindEvm } from "../rpc/logs";
import { bindRpc as bindSolana } from "../rpc/solana";
import { elysium, elysiumTestnet } from "../rpc/viem";
import { sqliteActionBook } from "./action-book";
import { issuerReader, sqliteSupplyBook, sqliteTimeBook } from "./actions";
import { liveElysiumReads, RegistryMarkets } from "./chain";
import { FeedSampler, sqliteRoundStore } from "./chainlink";
import { ClockGate, elysiumTipTime, robinhoodTipTime, solanaTipTime } from "./clock";
import { PONS_FOLLOW, PonsMarks, PumpFollower } from "./pool";
import { FOLLOW, LedgerReader } from "./pumpswap";
import { type IssuerRead, signerIssuerRead, signerMintWalkMints, signerPosters, signerRole, signerWalkRps } from "./env";
import { CoinGeckoCheck, HypeSampler } from "./hyperliquid";
import { sqliteSampleStore, StockSampler } from "./jupiter";
import { KeyFileError, keyPath, loadAccount } from "./key";
import { serveSigner, signerHandler } from "./server";
import { AuditLog, PoolAudit, type ShadowReport, SignerService } from "./service";

const EX_CONFIG = 78;

const env: Record<string, string | undefined> = { ...process.env };
const log = createLogger({ level: (env.LOG_LEVEL as "info" | undefined) ?? "info" }).child("signer");

function fail(why: string): never {
  log.error(why);
  process.exit(EX_CONFIG);
}

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(env);
} catch (err) {
  fail(err instanceof ConfigError ? err.message : errorMessage(err));
}
const ely = config.elysium;
if (!ely.deployment) fail("no Elysium deployment to sign for: set ELYSIUM_SIGNER_SET, ELYSIUM_REGISTRY and ELYSIUM_FROM_BLOCK from the deploy's core.json");
if (!ely.upstreams.length) fail("no Elysium upstream");
const role = signerRole(env);
let posters: readonly `0x${string}`[];
let walkRps: number;
let issuerRead: IssuerRead;
let mintWalk: readonly string[];
try {
  posters = signerPosters(env.ELYSIUM_SIGNER_POSTERS);
  walkRps = signerWalkRps(env);
  issuerRead = signerIssuerRead(env);
  mintWalk = signerMintWalkMints(env);
} catch (err) {
  fail(errorMessage(err));
}
const path = keyPath(env, "signer", env.ELYSIUM_SIGNER_KEY_FILE);
if (!path) fail("no signer key: $CREDENTIALS_DIRECTORY/signer.key is missing (the unit's LoadCredential: infra/box/sagitta-ely-signer.service)");
let key: ReturnType<typeof loadAccount>;
try {
  key = loadAccount(path);
} catch (err) {
  fail(err instanceof KeyFileError ? err.message : "the signer key does not load");
}

const elyRpc = bindEvm(new RpcClient(ely.upstreams, { userAgent: config.userAgent, log: log.child("elysium-rpc") }), "keeper");
// Solana's upstreams answer no eth_blockNumber: the head probe is off for them
const solClient = new RpcClient(config.solana.upstreams, { userAgent: config.userAgent, log: log.child("solana-rpc"), probeIntervalMs: 0, faults: isSolanaUpstreamFault });
const solRpc = bindSolana(solClient, "keeper");
const db = openDatabase(join(config.dataDir, "signer.sqlite"));
const audit = new AuditLog(db);
// the rotation passes over every stock token once in 5 minutes on the primary, once in 15 on the standby, whose key the
// API's token search shares: the hot set (tokens with open thresholds) is sampled every 2 s on both
const tracked = SOL_STOCK_TOKENS.map((t) => t.mint);
const sampler = new StockSampler({
  key: config.solana.jupiterKey?.reveal() ?? null,
  tracked: () => tracked,
  store: sqliteSampleStore(db),
  rotationEveryMs: role === "standby" ? 15 * 60_000 : 5 * 60_000,
  onError: (err) => log.warn("jupiter sample failed", { err: errorMessage(err) }),
});
const feedAccounts = SOL_CHAINLINK_FEEDS.map((f) => f.feed);
const feeds = new FeedSampler({ rpc: solRpc, tracked: () => feedAccounts, store: sqliteRoundStore(db), onError: (err) => log.warn("chainlink read failed", { err: errorMessage(err) }) });
// the stock step flag's issuer reader: block times and each mint's walked history kept in the signer's sqlite; its
// walker's reads at the client's "indexer" priority, so every ask's, the clock gate's and the feeds' go first, and the
// mints with tickets waiting (the relay's hot set) walked first; with the issuer read on (shadow or issuer), its book in
// the same sqlite and its step in the same walker
// the box's alerts (logged, and to the ops chat when Telegram is configured): the issuer read's unseen issuance pages
// from here as a step finds it, once for each interval
const alerts = new Alerts({ log: log.child("alerts"), telegram: config.telegram ? new TelegramSender(config.telegram, { log: log.child("telegram"), userAgent: config.userAgent }) : null, label: config.network });
const issuer = issuerReader(solRpc, {
  times: sqliteTimeBook(db),
  book: sqliteSupplyBook(db),
  ...(issuerRead !== "mint" ? { actions: sqliteActionBook(db) } : {}),
  ...(issuerRead === "issuer" ? { read: "issuer" as const } : {}),
  mintWalk,
  onUnseen: (gap) =>
    alerts.error({
      headline: `the price signer found issuance on a stock token's mint that none of its issuer's tracked authorities signed`,
      what: `${gap.message}. It refuses every reading across slots ${gap.lo} to ${gap.hi} (cause unseen) until it is understood.`,
      users: "Tickets on the token's markets wait for their round while it refuses; with no round for 7 days the markets freeze, and holders exit at the frozen value.",
      todo: `Look at the mint's MintTo transactions between those slots and who signed them, and at the issuer's notices. Once it is understood, list ${gap.mint} in this signer's ELYSIUM_SIGNER_MINT_WALK_MINTS (its own name in the Mac's .env) and run deploy.sh env and deploy for it, so the mint's own history judges it; a busy token listed there goes back to the per-trade walk, so take it out again once its readings no longer cross the issuance.`,
    }),
  ...(walkRps > 0 ? { walker: { rpc: bindSolana(solClient, "indexer"), ratePerSec: walkRps, hot: () => sampler.hotMints() } } : {}),
});
/** The shadow's tally since the last log line: readings compared, those that agreed, differed, or could not be compared yet. */
const shadowTally = { compared: 0, same: 0, differed: 0, evidence: 0, notCompared: 0, skipped: 0 };
const shadowView = issuerRead === "shadow" ? issuer.issuerView() : null;
const shadow = shadowView
  ? {
      reader: shadowView,
      report: (r: ShadowReport) => {
        if (r.skipped) {
          shadowTally.skipped++;
          return;
        }
        if (r.same === null) {
          shadowTally.notCompared++;
          log.debug("issuer read shadow: not compared", { mint: r.mint, ref: r.ref, signed: r.signed.kind, shadow: r.shadow.kind, why: r.signed.kind === "unread" ? r.signed.why : r.shadow.kind === "unread" ? r.shadow.why : "" });
          return;
        }
        shadowTally.compared++;
        if (!r.same) {
          shadowTally.differed++;
          log.warn("issuer read shadow: the verdicts differ", { mint: r.mint, ref: r.ref, signed: JSON.stringify(r.signed, (_, v) => (typeof v === "bigint" ? v.toString() : v)), shadow: JSON.stringify(r.shadow, (_, v) => (typeof v === "bigint" ? v.toString() : v)) });
        } else if (r.evidence === false) {
          shadowTally.evidence++;
          log.info("issuer read shadow: the same verdict, other evidence", { mint: r.mint, ref: r.ref, signed: r.signed.kind === "step" ? r.signed.action.evidence : "", shadow: r.shadow.kind === "step" ? r.shadow.action.evidence : "" });
        } else shadowTally.same++;
      },
    }
  : null;
// Robinhood Chain as a memecoin origin: its own upstreams (config.ts rhOrigin), and the archive apart (asked only for a
// mark older than the others keep)
const rhRpc = bindEvm(new RpcClient(config.rhOrigin.upstreams, { userAgent: config.userAgent, log: log.child("rh-rpc") }), "keeper");
const rhArchive = config.rhOrigin.archive ? bindEvm(new RpcClient([config.rhOrigin.archive], { userAgent: config.userAgent, log: log.child("rh-archive"), probeIntervalMs: 0 }), "keeper") : null;
const pons = new PonsMarks({ rpc: rhRpc, archive: rhArchive });
// a Pump.fun coin's finalized ledger: the requests' reader, and the follower's view of it at the indexer's priority (the
// primary's, as on the Solana line: the standby walks only when it stands in)
const poolReader = new LedgerReader(solRpc);
const pumpFollower = role === "primary" ? new PumpFollower({ reader: poolReader.via(bindSolana(solClient, "indexer")) }) : null;
const clock = new ClockGate({ solana: solanaTipTime(solRpc), elysium: elysiumTipTime(elyRpc), robinhood: robinhoodTipTime(rhRpc) });
// every factory version's markets, from the Registry's MarketRegistered events
const reads = liveElysiumReads({ rpc: elyRpc, chain: config.network === "mainnet" ? elysium : elysiumTestnet, markets: new RegistryMarkets(db, { registry: ely.deployment.registry, fromBlock: ely.deployment.fromBlock }) });
// the HYPE/USD display feed's source: Hyperliquid's HYPE mid every 5 s, CoinGecko read before a round is signed
const hypeSampler = new HypeSampler({ onError: (err) => log.warn("hyperliquid sample failed", { err: errorMessage(err) }) });
const service = new SignerService({
  key,
  chainId: ely.chainId,
  signerSet: ely.deployment.signerSet,
  registry: ely.deployment.registry,
  hype: { sampler: hypeSampler, crossCheck: new CoinGeckoCheck() },
  reads,
  sampler,
  feeds,
  audit,
  posters,
  role,
  issuer,
  shadow,
  clock,
  finalized: async (signal) => BigInt(await solRpc.call<number>("getSlot", [{ commitment: "finalized" }], signal ? { signal } : {})),
  pools: { sources: { solana: poolReader, robinhood: rhRpc, pons }, audit: new PoolAudit(db), follower: pumpFollower },
});
const socket = env.ELYSIUM_SIGNER_SOCKET?.trim() || ely.signerSocket;
const server = serveSigner(socket, signerHandler({ service, sampler, feeds, audit, log }));
const healthchecks = new Healthchecks(config.healthchecks, { log: log.child("healthchecks"), userAgent: config.userAgent });
log.info("signer up", { signer: key.address, role, chain: ely.chainId, socket, posters: posters.length, walkRps, issuerRead, mintWalk: mintWalk.join(" ") });

let stopping = false;
// the memecoin followers: the Pump.fun pools a ticket's round waits on (the primary's), and every held Pons pool's marks
// proven as they close (both signers'), each one tick at a time
let followingPump = false;
const pumpFollowing = pumpFollower
  ? setInterval(async () => {
      if (followingPump || stopping) return;
      followingPump = true;
      try {
        await pumpFollower.tick(AbortSignal.timeout(FOLLOW.everyMs * 4));
      } catch (err) {
        log.warn("following the held Pump.fun pools failed", { err: errorMessage(err) });
      } finally {
        followingPump = false;
      }
    }, FOLLOW.everyMs)
  : null;
let provingPons = false;
const ponsProving = setInterval(async () => {
  if (provingPons || stopping) return;
  provingPons = true;
  try {
    await pons.tick(AbortSignal.timeout(PONS_FOLLOW.everyMs * 10));
  } catch (err) {
    log.warn("proving the held Pons pools' marks failed", { err: errorMessage(err) });
  } finally {
    provingPons = false;
  }
}, PONS_FOLLOW.everyMs);
const sampling = setInterval(() => void sampler.tick(), 250);
const reading = setInterval(() => void feeds.tick(), 500);
const hyping = setInterval(() => void hypeSampler.tick(), 1_000);
// the walker, the primary's by default and the standby's only when a rate is set for it (its readings walk from the
// primary's rounds, which its log does not hold, so it would keep every listed stock mint: owner, 2026-11-30): the stock
// mints whose next reading walks their history here, walked between asks
const walkerStop = new AbortController();
const wanting = walkRps > 0 ? setInterval(() => void wantListed(), 10 * 60_000) : null;
const firstWant = walkRps > 0 ? setTimeout(() => void wantListed(), 30_000) : null;
let listing = false;
/** Every stock feed a market reads: its mint wanted where its next reading walks the history here, else unwanted. */
async function wantListed(): Promise<void> {
  if (listing || stopping) return;
  listing = true;
  try {
    const t = await service.walkTargets(walkerStop.signal);
    for (const w of t.want) await issuer.want(w.mint, w.floor);
    for (const m of t.unwant) await issuer.unwant(m);
    // the issuer read tracks every stock feed's mint, round or not (nothing while it is off)
    issuer.track(t.track);
    if (t.unread) log.info("some feeds' mints did not read for the walker", { unread: t.unread, wanted: t.want.length });
  } catch (err) {
    if (!stopping) log.warn("listing the stock mints to walk failed", { err: errorMessage(err) });
  } finally {
    listing = false;
  }
}
if (walkRps > 0) void issuer.runWalker(walkerStop.signal, { onError: (err) => log.warn("the walker's pass failed", { err: errorMessage(err) }) });
// what the walker keeps and spends, every 5 minutes while it keeps any mint, with the issuer read's step and the
// shadow's tally (issuance no tracked authority signed is paged by `onUnseen` as the step finds it)
const walkerLog =
  walkRps > 0 || shadow
    ? setInterval(() => {
        const s = issuer.walkerStats();
        if (s?.kept) {
          // calls, not the RPC client's attempts (a call it retries or sends to a fallback is more than one at the upstreams)
          const calls = Object.entries(s.calls).map(([method, n]) => `${method}=${n}`).join(" ");
          const step = s.issuer ? { issuerMints: s.issuer.mints, issuerTracking: s.issuer.tracking, issuerAuthorities: s.issuer.authorities, issuerRead: s.issuer.read?.toString() ?? "", issuerBehind: s.issuer.behind } : {};
          log.info("mint walker", { kept: s.kept, behind: s.behind, resting: s.failed, callsPerSecond: Math.round((s.lastMinute / 60) * 10) / 10, calls, ...step });
        }
        if (shadow && shadowTally.compared + shadowTally.notCompared + shadowTally.skipped > 0) {
          log.info("issuer read shadow", { ...shadowTally });
          Object.assign(shadowTally, { compared: 0, same: 0, differed: 0, evidence: 0, notCompared: 0, skipped: 0 });
        }
      }, 5 * 60_000)
    : null;
const pinging = setInterval(async () => {
  const ok = await clock.check().then(
    () => true,
    () => false,
  );
  await healthchecks.ping("signer", ok ? "success" : "fail", ok ? "signer up, clocks agree" : "the clock gate refuses");
}, 60_000);

function stop(reason: string) {
  if (stopping) return;
  stopping = true;
  log.info("signer stopping", { reason });
  clearInterval(sampling);
  clearInterval(reading);
  clearInterval(hyping);
  clearInterval(pinging);
  clearInterval(ponsProving);
  if (pumpFollowing) clearInterval(pumpFollowing);
  walkerStop.abort();
  if (wanting) clearInterval(wanting);
  if (firstWant) clearTimeout(firstWant);
  if (walkerLog) clearInterval(walkerLog);
  server.stop();
  db.close();
  process.exit(0);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
