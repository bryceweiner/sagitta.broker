// The Healthchecks.io checks the box pings, for whoever sets them up: each check's name, the variable the box reads its
// ping URL from, the period and grace to give it, and what pings it (the list is src/alerts/checks.ts); then, for each
// box that pings it, the variable of the Mac's .env that infra/box/deploy.sh writes onto that box, and the deploy.sh
// target that writes it. With --env it also says which of those .env variables a file sets, never a value. Run it on the
// Mac, from anywhere:
//
//   bun services/box/scripts/healthchecks.ts [--env <file>]
//
// The .env names are this line's own (CLAUDE.md: every variable it adds is ELYSIUM_-prefixed; the plain HC_PING_* names
// feed the Solana line's units and are never sent to this line's boxes): deploy.sh writes ELYSIUM_HC_PING_<NAME> onto the
// API box (ely-production) as HC_PING_<NAME>, ELYSIUM_KEEPER_BOX_HC_PING_<NAME> onto the keeper box (ely-keeper),
// ELYSIUM_STAGING_HC_PING_<NAME> onto staging (ely-staging), ELYSIUM_STAGING_KEEPER_BOX_HC_PING_<NAME> onto staging's
// keeper box (ely-staging-keeper), and each price signer's own variable (ELYSIUM_SIGNER_HC_PING_SIGNER,
// ELYSIUM_SIGNER_API_HC_PING_SIGNER, ELYSIUM_STAGING_SIGNER_HC_PING_SIGNER, ELYSIUM_STAGING_KEEPER_BOX_HC_PING_SIGNER) as
// its ELYSIUM_HC_PING_SIGNER. PING_TARGETS holds that mapping; test/healthchecks-list.test.ts holds it to deploy.sh's own
// lists. A variable is read as deploy.sh reads .env (the file's last line for the name, quotes stripped). It is "set"
// when the box would take it, "malformed" when the box would refuse it (src/config.ts: a ping URL or a check UUID), and
// "missing" when empty or absent. Staging's are shown too, and are optional.
// Exit codes: 0 done (with --env: every mainnet variable set), 1 a variable missing or malformed, 64 bad usage, 78 the
// file cannot be read.

import { existsSync, readFileSync } from "node:fs";
import { duration, HEALTHCHECKS, type HealthcheckSpec } from "../src/alerts/checks";
import { ConfigError, loadConfig } from "../src/config";

const USAGE = "usage: bun services/box/scripts/healthchecks.ts [--env <file>]";

export interface RunIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export type VariableState = "set" | "missing" | "malformed";

/** Every NAME=value line of an env file, the last one winning, quotes stripped (deploy.sh's env_value). */
export function envFileValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.replace(/\r$/, ""));
    if (m) values.set(m[1]!, m[2]!.replace(/^["']/, "").replace(/["']$/, ""));
  }
  return values;
}

/** How the box would take a ping value: through its own config loader, so the rule is the box's. */
export function variableState(value: string | undefined): VariableState {
  if (!value?.trim()) return "missing";
  try {
    loadConfig({ HC_PING_CHECK: value });
    return "set";
  } catch (err) {
    if (err instanceof ConfigError) return "malformed";
    throw err;
  }
}

const describe = (s: VariableState) => (s === "malformed" ? "set, but not a ping URL or a check UUID" : s);

/** One infra/box/deploy.sh target that writes ping variables onto a box from the Mac's .env. */
export interface PingTarget {
  /** The target, as `infra/box/deploy.sh env <target>` names it. */
  readonly target: string;
  /** What runs there and pings. */
  readonly box: string;
  /** Staging's (the testnet): optional. */
  readonly staging: boolean;
  /** The checks it pings, by name. */
  readonly checks: readonly string[];
  /** The .env variable a check's ping URL goes in for this target (the box reads it as the check's own variable). */
  readonly variable: (c: HealthcheckSpec) => string;
}

/**
 * Every target that pings, as deploy.sh writes them (its box_names, keeper_own and staging_names, and the signers'
 * renames). No box of this line pings `prover` yet: its only pinger is the v4-market prover (keeper/prover.ts
 * prove-watch), which runs beside Elysium's V4MarketFactory since memecoins M4, but deploy.sh does not carry its check's
 * URL onto a box until that deferral is taken up (docs/decisions.md, "Deferred at M4"), so a check made now would go red
 * and never recover.
 */
export const PING_TARGETS: readonly PingTarget[] = [
  { target: "ely-production", box: "the API box", staging: false, checks: ["keeper", "indexer", "backup", "listings"], variable: (c) => `ELYSIUM_${c.env}` },
  { target: "ely-keeper", box: "the keeper box", staging: false, checks: ["keeper", "backup"], variable: (c) => `ELYSIUM_KEEPER_BOX_${c.env}` },
  { target: "ely-signer", box: "the keeper box's price signer", staging: false, checks: ["signer"], variable: () => "ELYSIUM_SIGNER_HC_PING_SIGNER" },
  { target: "ely-signer-api", box: "the API box's price signer", staging: false, checks: ["signer"], variable: () => "ELYSIUM_SIGNER_API_HC_PING_SIGNER" },
  { target: "ely-staging", box: "staging", staging: true, checks: ["keeper", "indexer", "backup", "listings"], variable: (c) => `ELYSIUM_STAGING_${c.env}` },
  { target: "ely-signer-staging", box: "staging's price signer", staging: true, checks: ["signer"], variable: () => "ELYSIUM_STAGING_SIGNER_HC_PING_SIGNER" },
  { target: "ely-staging-keeper", box: "staging's keeper box", staging: true, checks: ["keeper", "backup"], variable: (c) => `ELYSIUM_STAGING_KEEPER_BOX_${c.env}` },
  { target: "ely-signer-staging-keeper", box: "staging's keeper box's price signer", staging: true, checks: ["signer"], variable: () => "ELYSIUM_STAGING_KEEPER_BOX_HC_PING_SIGNER" },
];

/** The checks some box of this line pings (src/alerts/checks.ts lists the dormant prover's too). */
export const linePinged = (): HealthcheckSpec[] => HEALTHCHECKS.filter((c) => PING_TARGETS.some((t) => t.checks.includes(c.name)));

/** One .env variable: the check it pings, the target that writes it and the box variable it becomes. */
export interface DotenvPing {
  readonly env: string;
  readonly check: HealthcheckSpec;
  readonly target: PingTarget;
}

/** Every .env ping variable, check by check, mainnet's targets before staging's. */
export function dotenvPings(): DotenvPing[] {
  const out: DotenvPing[] = [];
  for (const staging of [false, true])
    for (const c of HEALTHCHECKS) for (const t of PING_TARGETS) if (t.staging === staging && t.checks.includes(c.name)) out.push({ env: t.variable(c), check: c, target: t });
  return out;
}

function table(io: RunIo, rows: string[][]): void {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  for (const r of rows) io.out(`  ${r.map((cell, i) => (i < r.length - 1 ? cell.padEnd(widths[i]!) : cell)).join("  ")}`);
}

export function run(argv: readonly string[], io: RunIo, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): number {
  const at = argv.indexOf("--env");
  const file = at >= 0 ? argv[at + 1] : undefined;
  if (argv.length !== (at >= 0 ? 2 : 0) || (at >= 0 && (!file || file.startsWith("--")))) {
    io.err(USAGE);
    return 64;
  }

  const pings = dotenvPings();
  io.out("Healthchecks.io checks for the box: create one check per row of the second table (each box pings its own), with its check's period and grace (Simple schedule).");
  io.out("");
  table(io, [["check", "box variable", "period", "grace", "pinged by"], ...linePinged().map((c) => [c.name, c.env, duration(c.period), duration(c.grace), c.pinger])]);
  io.out("");
  io.out("Put each check's ping URL (or its UUID) in .env under its variable here; infra/box/deploy.sh env <target> writes it onto that box as the box variable above:");
  io.out("");
  table(io, [["check", ".env variable", "target", "box"], ...pings.map((p) => [p.check.name, p.env, p.target.target, `${p.target.box}${p.target.staging ? " (optional)" : ""}`])]);
  io.out("");
  io.out("The plain HC_PING_* names are the Solana line's: deploy.sh never sends them to this line's boxes.");
  const unused = HEALTHCHECKS.filter((c) => !linePinged().includes(c));
  if (unused.length) io.out(`Not on this line: ${unused.map((c) => `${c.name} (${c.env})`).join(", ")}, which nothing on an Elysium box pings yet (deploy.sh does not carry the v4-market prover's check onto a box).`);
  if (file === undefined) return 0;

  let text: string;
  try {
    if (!existsSync(file)) throw new Error("absent");
    text = readFile(file);
  } catch {
    io.err(`healthchecks: cannot read ${file}`);
    return 78;
  }
  const values = envFileValues(text);
  const pad = Math.max(...pings.map((p) => p.env.length));
  const states = pings.map((p) => ({ ...p, state: variableState(values.get(p.env)) }));
  io.out("");
  io.out(`In ${file} (values not shown):`);
  for (const s of states.filter((x) => !x.target.staging)) io.out(`  ${s.env.padEnd(pad)}  ${describe(s.state)}`);
  io.out(`  staging, optional: ${states.filter((x) => x.target.staging).map((s) => `${s.env} ${describe(s.state)}`).join("; ")}`);
  const known = new Set(pings.map((p) => p.env));
  const others = [...values.keys()].filter((k) => /^ELYSIUM_(?:[A-Z0-9]+_)*HC_PING_[A-Z0-9_]+$/.test(k) && !known.has(k));
  if (others.length) io.out(`  also in the file, and written onto no box: ${others.join(", ")}`);
  const bad = states.filter((s) => !s.target.staging && s.state !== "set");
  if (bad.length) {
    io.err(`healthchecks: ${bad.length} of ${states.filter((s) => !s.target.staging).length} variables missing or malformed: ${bad.map((s) => s.env).join(", ")}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(run(process.argv.slice(2), { out: (l) => console.log(l), err: (l) => console.error(l) }));
}
