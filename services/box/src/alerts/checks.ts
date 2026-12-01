// The Healthchecks.io checks the box pings: one check per variable the box reads, HC_PING_<NAME> (ELYSIUM_HC_PING_SIGNER
// for the price signer's, this line's own; src/config.ts reads them, and the name is the variable's suffix in lower
// case). Each box has its own: infra/box/deploy.sh env writes them from the Mac's .env under this line's names
// (ELYSIUM_HC_PING_<NAME> for the API box, ELYSIUM_KEEPER_BOX_HC_PING_<NAME> for the keeper box,
// ELYSIUM_STAGING_HC_PING_<NAME> for staging, and each signer's own), never the Solana line's plain names. There is no
// outside probe: each check's missed ping is the alert. scripts/healthchecks.ts prints this list, with every box's .env
// variable and deploy.sh target, for whoever sets the checks up, and test/healthchecks-list.test.ts holds it to the ping
// calls in src and to deploy.sh.
//
// Healthchecks alerts when no ping has come for period + grace, and at once on a /fail ping.

export interface HealthcheckSpec {
  /** The check's name, as passed to Healthchecks.ping. */
  name: string;
  /** The variable that holds its ping URL or check UUID. */
  env: `HC_PING_${string}` | `ELYSIUM_HC_PING_${string}`;
  /** The period to set on the check, in seconds: how often a ping is expected. */
  period: number;
  /** The grace to set on the check, in seconds: how late a ping may be before the alert. */
  grace: number;
  /** What pings it, and when. */
  pinger: string;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const HEALTHCHECKS: readonly HealthcheckSpec[] = [
  {
    name: "keeper",
    env: "HC_PING_KEEPER",
    period: 5 * MINUTE,
    grace: 5 * MINUTE,
    pinger: "the keeper loop (src/keeper/loop.ts): after each good round (every KEEPER_LOOP_MS, 60 s by default), at most once a minute; /fail after three failed rounds in a row",
  },
  {
    name: "indexer",
    env: "HC_PING_INDEXER",
    period: 5 * MINUTE,
    grace: 10 * MINUTE,
    pinger: "the indexer module (src/sagitta/module.ts): once a minute while it is caught up with no error, and only for a tick since the last look (a loop stuck in a tick stops the pings)",
  },
  {
    name: "backup",
    env: "HC_PING_BACKUP",
    period: DAY,
    grace: 2 * HOUR,
    pinger: "the nightly backup (src/backup/snapshot.ts): after each upload to R2 at BACKUP_AT_UTC (03:00 by default), box.sqlite and, on the API box, indexer.sqlite; /fail when a backup fails. Each box has its own check (the keeper box's from ELYSIUM_KEEPER_BOX_HC_PING_BACKUP in .env)",
  },
  {
    name: "prover",
    env: "HC_PING_PROVER",
    period: MINUTE,
    grace: 2 * MINUTE,
    pinger:
      "the v4 prover's alarm (src/keeper/prover.ts, prove-watch every 2 s): at most once a minute while the prover finishes a round every few seconds and nothing pages; /fail on a target 30 s from its window's close with no reading, or missed. Each box has its own check (the keeper box's and the API box's standby)",
  },
  {
    name: "listings",
    env: "HC_PING_LISTINGS",
    period: DAY,
    grace: 2 * HOUR,
    pinger: "the automatic stock listings: one ping per daily directory poll",
  },
  {
    name: "signer",
    env: "ELYSIUM_HC_PING_SIGNER",
    period: 5 * MINUTE,
    grace: 5 * MINUTE,
    pinger:
      "the price signer (src/signer/main.ts): once a minute while its clock gate passes (the Solana tip, Elysium's tip and the box's clock within 3 s); /fail while it refuses. Each box's signer has its own check (the keeper box's primary and the API box's standby)",
  },
];

/** "5 minutes", "2 hours", "1 day": a duration as healthchecks.io's period and grace pickers show it. */
export function duration(seconds: number): string {
  for (const [unit, size] of [["day", DAY], ["hour", HOUR], ["minute", MINUTE]] as const) {
    if (seconds >= size && seconds % size === 0) {
      const n = seconds / size;
      return `${n} ${unit}${n === 1 ? "" : "s"}`;
    }
  }
  return `${seconds} seconds`;
}
