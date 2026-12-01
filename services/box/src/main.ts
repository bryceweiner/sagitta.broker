// The box process: the API, the keeper and the nightly backup in one Bun process, listening on
// loopback behind the Cloudflare Tunnel. The indexer and OG cards join as modules (modules.ts). systemd runs it as
// the sagitta-ely user with /etc/sagitta-ely/box.env: see infra/box/sagitta-ely-box.service. On the keeper box (BOX_ROLE=keeper,
// infra/box/sagitta-ely-keeper.service) it runs the keeper alone, with no module and only /health on loopback.
// With COMING_SOON on, the public surface is closed (site/front.ts): the landing page on the site's hosts, 401 everywhere
// else. Behind it the box runs as usual once it has a deployment record or the setup's WATCH_* contracts; before that,
// the process is the closed front alone (site/closed.ts), with nothing behind it.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { plainError } from "./alerts/format";
import { type Box, createBox, startAlert } from "./app";
import { type BoxConfig, closedOnly, ConfigError, loadConfig, safeguardTodo, siteHostsServed } from "./config";
import { MigrationError } from "./db/sqlite";
import { createLogger, errorMessage } from "./log";
import { MODULES } from "./modules";
import { Secret } from "./secret";
import { accountOfKeyText, keyPath } from "./signer/key";
import { createClosedBox } from "./site/closed";

/**
 * EX_CONFIG: systemd's RestartPreventExitStatus=78 keeps a bad configuration, or a database this code cannot use
 * (newer than the code after a rollback, or an edited migration), from restart-looping.
 */
const EX_CONFIG = 78;
const START_ALERT_EVERY_MS = 10 * 60_000;

function revisionFile(): string | undefined {
  // deploy.sh writes REVISION at the release root: <release>/REVISION, three levels above src/
  try {
    return readFileSync(join(import.meta.dir, "..", "..", "..", "REVISION"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

const env: Record<string, string | undefined> = { ...process.env };
env.BOX_REVISION ??= revisionFile();

let config: BoxConfig;
try {
  config = loadConfig(env);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(EX_CONFIG);
  }
  throw err;
}

const log = createLogger({ level: config.logLevel });
for (const w of config.warnings) log.warn(`config: ${w}`);
for (const g of config.gaps) log.error(`config: ${g}`);

if (closedOnly(config)) {
  // the closed front alone: no record or setup yet, so nothing to migrate, alert, back up or sign with
  const closed = createClosedBox(config, { log });
  log.info("box up", { listen: closed.url.replace(/^http:\/\//, ""), network: config.network, mode: "COMING_SOON", revision: config.revision, site: siteHostsServed(config).join(",") || "none" });
  let closing = false;
  const close = async (reason: string) => {
    if (closing) return;
    closing = true;
    log.info("shutting down", { reason });
    await closed.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void close("SIGTERM"));
  process.on("SIGINT", () => void close("SIGINT"));
} else {
  await runLive();
}

/**
 * The sentinel's key (docs/decisions.md, "Signers"): the keeper box's systemd credential sentinel.key, or
 * ELYSIUM_SENTINEL_KEY_FILE, one secp256k1 key as hex. None: the watchdog's fires page instead of sending.
 */
function sentinelKey(): Secret | null {
  const path = keyPath(env, "sentinel", env.ELYSIUM_SENTINEL_KEY_FILE);
  if (!path || !existsSync(path)) return null;
  try {
    const text = readFileSync(path, "utf8").trim();
    accountOfKeyText(text);
    return new Secret(text.startsWith("0x") ? text : `0x${text}`);
  } catch (err) {
    log.error("the sentinel key does not load: the watchdog's fires page instead", { err: errorMessage(err) });
    return null;
  }
}

async function runLive(): Promise<void> {
  let box: Box;
  try {
    box = await createBox(config, { log, modules: config.role === "keeper" ? [] : MODULES, sentinelKey: sentinelKey() });
  } catch (err) {
    if (err instanceof MigrationError) {
      log.error(`database: ${err.message}; rolling back past a migration needs a snapshot from before it (infra/box/README.md)`);
      process.exit(EX_CONFIG);
    }
    throw err;
  }
  log.info("box up", {
    listen: box.url.replace(/^http:\/\//, ""),
    network: config.network,
    mode: config.comingSoon ? "COMING_SOON" : "live",
    role: `${config.role}/${config.keeper.role}`,
    revision: config.revision,
    upstreams: config.upstreams.map((u) => u.name).join(","),
    keeper: config.keeper.enabled ? (config.keeper.dryRun ? "dry-run" : "live") : "off",
    telegram: config.telegram ? "on" : "off",
    backups: config.r2 ? "on" : "off",
  });

  // one "started" alert per 10 minutes at most, so a crash loop shows up without flooding the chat
  const lastStart = Number(box.deps.kv.get("alert.start.at") ?? 0);
  // a new deployment record since the last start (a redeploy): said, since the indexer then rebuilds its history
  const registry = config.deployment?.core.registry ?? null;
  const lastRegistry = box.deps.kv.get("alert.start.registry") ?? null;
  if (registry) box.deps.kv.set("alert.start.registry", registry);
  const newRecord = !!registry && !!lastRegistry && lastRegistry.toLowerCase() !== registry.toLowerCase();
  if (Date.now() - lastStart >= START_ALERT_EVERY_MS || newRecord) {
    box.deps.kv.set("alert.start.at", String(Date.now()));
    box.deps.alerts.info(startAlert(config, newRecord ? lastRegistry : null));
  }
  // mainnet without backups or Healthchecks: said at every start, since nothing outside the box would notice
  for (const g of config.gaps) {
    box.deps.alerts.warn({
      headline: "this mainnet box runs without a safeguard",
      what: `Missing: ${g}.`,
      users: "Nothing changes for users now, but a failure would go unnoticed or unrecoverable.",
      todo: safeguardTodo(config),
    });
  }

  let stopping = false;
  async function shutdown(reason: string, code: number) {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { reason });
    const force = setTimeout(() => process.exit(code || 1), 25_000);
    try {
      await box.stop();
    } catch (err) {
      log.error("shutdown failed", { err: errorMessage(err) });
    }
    clearTimeout(force);
    process.exit(code);
  }

  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("uncaughtException", (err) => {
    log.error("uncaught exception", { err: errorMessage(err) });
    box.deps.alerts.error({
      headline: "the box crashed and is restarting",
      what: `An unexpected error stopped it (${plainError(errorMessage(err))}); systemd starts it again.`,
      users: "While it restarts (seconds), prices are not posted from this box; the other box covers.",
      todo: "If it keeps crashing (a start line every few minutes), read the box's log.",
      detail: errorMessage(err),
    });
    void shutdown("uncaught exception", 1);
  });
  process.on("unhandledRejection", (reason) => {
    log.error("unhandled rejection", { err: errorMessage(reason) });
  });
}
