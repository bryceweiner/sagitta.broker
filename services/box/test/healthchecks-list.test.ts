// src/alerts/checks.ts, the one list of Healthchecks checks, held to the box's ping calls and config, and
// scripts/healthchecks.ts, which prints it. No network.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dotenvPings, envFileValues, linePinged, PING_TARGETS, run, variableState } from "../scripts/healthchecks";
import { duration, HEALTHCHECKS } from "../src/alerts/checks";
import { ELYSIUM_CHECKS, loadConfig } from "../src/config";

const SRC = join(import.meta.dir, "..", "src");
const tmp = mkdtempSync(join(tmpdir(), "sagitta-hc-list-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Checks listed before the code that pings them lands (none now: every listed check is pinged). */
const NOT_PINGED_YET = new Set<string>();

/** Every check name passed as a literal to `.ping(` / `?.ping(` anywhere under src. */
function pingedNames(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const rel of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!rel.endsWith(".ts")) continue;
    const text = readFileSync(join(SRC, rel), "utf8");
    for (const m of text.matchAll(/\??\.ping\(\s*["'`]([A-Za-z0-9_-]+)["'`]/g)) found.set(m[1]!, [...(found.get(m[1]!) ?? []), rel]);
  }
  return found;
}

const uuid = (i: number) => `0000000${i}-1111-4222-8333-444455556666`;

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => void out.push(l), err: (l: string) => void err.push(l) }, out, err, all: () => [...out, ...err].join("\n") };
}

describe("the Healthchecks list", () => {
  test("names are unique, each variable is HC_PING_<NAME> (ELYSIUM_HC_PING_<NAME> for this line's own), and the period and grace are whole minutes", () => {
    const names = HEALTHCHECKS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["keeper", "indexer", "backup", "listings"]));
    for (const c of HEALTHCHECKS) {
      expect(c.name).toMatch(/^[a-z0-9_]+$/);
      expect(c.env as string).toBe(`${ELYSIUM_CHECKS.includes(c.name.toUpperCase()) ? "ELYSIUM_" : ""}HC_PING_${c.name.toUpperCase()}`);
      expect(c.period % 60).toBe(0);
      expect(c.grace % 60).toBe(0);
      expect(c.period).toBeGreaterThan(0);
      expect(c.grace).toBeGreaterThan(0);
      expect(c.pinger.length).toBeGreaterThan(0);
    }
  });

  test("every check the box pings is listed, and every listed check is pinged (listings once its chores land)", () => {
    const pinged = pingedNames();
    // the three that ping today, where they are
    expect(pinged.get("keeper")).toContain(join("keeper", "loop.ts"));
    expect(pinged.get("indexer")).toContain(join("sagitta", "module.ts"));
    expect(pinged.get("backup")).toContain(join("backup", "snapshot.ts"));
    const listed = new Set(HEALTHCHECKS.map((c) => c.name));
    for (const name of pinged.keys()) expect({ name, listed: listed.has(name) }).toEqual({ name, listed: true });
    for (const name of listed) if (!NOT_PINGED_YET.has(name)) expect({ name, pinged: pinged.has(name) }).toEqual({ name, pinged: true });
  });

  test("the box reads each variable as its check's name", () => {
    const env = Object.fromEntries(HEALTHCHECKS.map((c, i) => [c.env, uuid(i)]));
    const config = loadConfig(env);
    expect([...config.healthchecks.keys()].sort()).toEqual(HEALTHCHECKS.map((c) => c.name).sort());
    // the Solana line's plain HC_PING_SIGNER is never this line's signer check, and is named as such
    const plain = loadConfig({ HC_PING_SIGNER: uuid(9) });
    expect(plain.healthchecks.has("signer")).toBe(false);
    expect(plain.warnings).toContain("HC_PING_SIGNER: the Solana line's name; this line's signer pings ELYSIUM_HC_PING_SIGNER");
    expect(loadConfig({ ELYSIUM_HC_PING_SIGNER: uuid(9) }).healthchecks.has("signer")).toBe(true);
    // ELYSIUM_HC_PING_<NAME> is read only for this line's own checks
    expect(loadConfig({ ELYSIUM_HC_PING_KEEPER: uuid(9) }).healthchecks.has("keeper")).toBe(false);
  });

  test("durations read as healthchecks.io shows them", () => {
    expect(duration(300)).toBe("5 minutes");
    expect(duration(60)).toBe("1 minute");
    expect(duration(7200)).toBe("2 hours");
    expect(duration(86_400)).toBe("1 day");
    expect(duration(90)).toBe("90 seconds");
  });
});

describe("scripts/healthchecks.ts", () => {
  test("lists every check a box of this line pings with its box variable, period, grace and pinger, then each box's .env variable and deploy.sh target", () => {
    const r = io();
    expect(run([], r.io)).toBe(0);
    const text = r.out.join("\n");
    expect(linePinged().map((c) => c.name).sort()).toEqual(HEALTHCHECKS.map((c) => c.name).filter((n) => n !== "prover").sort());
    for (const c of linePinged()) {
      const row = r.out.find((l) => l.trimStart().startsWith(`${c.name} `) && l.includes(c.pinger));
      expect(row).toBeDefined();
      for (const cell of [c.env, duration(c.period), duration(c.grace), c.pinger]) expect(row).toContain(cell);
    }
    for (const p of dotenvPings()) expect(r.out.some((l) => l.includes(p.env) && l.includes(p.target.target) && l.trimStart().startsWith(`${p.check.name} `))).toBe(true);
    expect(text).toContain("infra/box/deploy.sh env <target>");
    expect(text).toContain("The plain HC_PING_* names are the Solana line's");
    expect(text).not.toContain("deploy.sh env production");
    expect(text).toContain("one ping per daily directory poll");
    // the v4-market prover never runs on Elysium (no V4MarketFactory), so no box is told to make its check
    expect(dotenvPings().some((p) => p.check.name === "prover")).toBe(false);
    expect(r.out.some((l) => l.trimStart().startsWith("prover "))).toBe(false);
    expect(text).toContain("Not on this line: prover (HC_PING_PROVER), which nothing on an Elysium box pings");
    expect(r.err).toEqual([]);
  });

  test("the .env names are the ones infra/box/deploy.sh writes onto each box, all ELYSIUM_-prefixed", () => {
    const deploy = readFileSync(join(import.meta.dir, "..", "..", "..", "infra", "box", "deploy.sh"), "utf8");
    const list = (name: string) => new RegExp(`^  ${name}='([^']*)'$`, "m").exec(deploy)![1]!.split("|");
    const pings = (names: string[]) => names.filter((n) => /^(?:ELYSIUM_)?HC_PING_/.test(n));
    // each target's ping names, from deploy.sh's lists and its prefixes (lines(): mapped <prefix> "<list>")
    const written = new Map<string, string[]>([
      ["ely-production", pings(list("box_names")).map((n) => `ELYSIUM_${n}`)],
      ["ely-keeper", pings(list("keeper_own")).map((n) => `ELYSIUM_KEEPER_BOX_${n}`)],
      ["ely-staging", pings(list("staging_names")).map((n) => `ELYSIUM_STAGING_${n}`)],
      ["ely-staging-keeper", [...pings(list("staging_keeper_names")).map((n) => `ELYSIUM_STAGING_${n}`), ...pings(list("staging_keeper_own")).map((n) => `ELYSIUM_STAGING_KEEPER_BOX_${n}`)]],
    ]);
    for (const [target, from] of [
      ["ely-signer", "ELYSIUM_SIGNER_HC_PING_SIGNER"],
      ["ely-signer-api", "ELYSIUM_SIGNER_API_HC_PING_SIGNER"],
      ["ely-signer-staging", "ELYSIUM_STAGING_SIGNER_HC_PING_SIGNER"],
      ["ely-signer-staging-keeper", "ELYSIUM_STAGING_KEEPER_BOX_HC_PING_SIGNER"],
    ] as const) {
      expect(deploy).toContain(`renamed ${from} ELYSIUM_HC_PING_SIGNER`);
      written.set(target, [from]);
    }
    // (each box target's arm may first write its backup prefix, which a mapped .env value after it overrides)
    expect(deploy).toMatch(/ely-production\)\n(?:\s+(?:#.*|printf 'R2_PREFIX=[a-z-]+\/\\n')\n)*\s+mapped ELYSIUM_ "\$box_names"/);
    expect(deploy).toMatch(/mapped ELYSIUM_KEEPER_BOX_ "\$keeper_own"/);
    expect(deploy).toMatch(/ely-staging\)\n(?:\s+(?:#.*|printf 'R2_PREFIX=[a-z-]+\/\\n')\n)*\s+mapped ELYSIUM_STAGING_ "\$staging_names"/);
    expect(deploy).toMatch(/ely-staging-keeper\)\n\s+mapped ELYSIUM_STAGING_ "\$staging_keeper_names"/);
    expect(deploy).toMatch(/mapped ELYSIUM_STAGING_KEEPER_BOX_ "\$staging_keeper_own"/);
    for (const t of PING_TARGETS) {
      const mine = dotenvPings().filter((p) => p.target === t).map((p) => p.env).sort();
      expect({ target: t.target, names: mine }).toEqual({ target: t.target, names: [...written.get(t.target)!].sort() });
    }
    for (const p of dotenvPings()) expect(p.env).toStartWith("ELYSIUM_");
  });

  test("--env says set, missing or malformed for each .env variable, never a value; the Solana line's plain names count for nothing", () => {
    const secret = "https://hc-ping.com/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const file = join(tmp, "partial.env");
    writeFileSync(
      file,
      [
        `ELYSIUM_HC_PING_KEEPER="${secret}"`,
        `ELYSIUM_HC_PING_INDEXER=${uuid(1)}`,
        "ELYSIUM_HC_PING_BACKUP=not-a-url-or-uuid-zzzz",
        "ELYSIUM_HC_PING_LISTINGS=",
        `ELYSIUM_HC_PING_PROVER=${uuid(4)}`,
        `ELYSIUM_KEEPER_BOX_HC_PING_KEEPER=${uuid(5)}`,
        `ELYSIUM_KEEPER_BOX_HC_PING_BACKUP=${uuid(6)}`,
        `ELYSIUM_KEEPER_BOX_HC_PING_PROVER=${uuid(7)}`,
        `ELYSIUM_SIGNER_HC_PING_SIGNER=${uuid(8)}`,
        `ELYSIUM_HC_PING_PROBE=${uuid(2)}`,
        `ELYSIUM_STAGING_HC_PING_KEEPER=${uuid(3)}`,
        // the Solana line's own, which no box of this line reads
        `HC_PING_LISTINGS=${uuid(9)}`,
        `HC_PING_SIGNER=${uuid(9)}`,
        "TELEGRAM_BOT_TOKEN=123456:abcdefghijklmnopqrstuvwxyz0123456789",
      ].join("\n"),
    );
    const r = io();
    expect(run(["--env", file], r.io)).toBe(1);
    const line = (name: string) => r.out.find((l) => l.trimStart().startsWith(`${name} `))?.trim();
    expect(line("ELYSIUM_HC_PING_KEEPER")).toEndWith(" set");
    expect(line("ELYSIUM_HC_PING_INDEXER")).toEndWith(" set");
    expect(line("ELYSIUM_HC_PING_BACKUP")).toEndWith(" set, but not a ping URL or a check UUID");
    expect(line("ELYSIUM_HC_PING_LISTINGS")).toEndWith(" missing");
    expect(line("ELYSIUM_SIGNER_API_HC_PING_SIGNER")).toEndWith(" missing");
    const text = r.all();
    expect(text).toContain("ELYSIUM_STAGING_HC_PING_KEEPER set; ELYSIUM_STAGING_KEEPER_BOX_HC_PING_KEEPER missing; ELYSIUM_STAGING_HC_PING_INDEXER missing");
    expect(text).toContain("also in the file, and written onto no box: ELYSIUM_HC_PING_PROVER, ELYSIUM_KEEPER_BOX_HC_PING_PROVER, ELYSIUM_HC_PING_PROBE");
    expect(r.err.join("\n")).toContain("3 of 8 variables missing or malformed: ELYSIUM_HC_PING_BACKUP, ELYSIUM_HC_PING_LISTINGS, ELYSIUM_SIGNER_API_HC_PING_SIGNER");
    for (const value of [secret, uuid(1), uuid(2), uuid(3), uuid(4), uuid(9), "not-a-url-or-uuid-zzzz", "abcdefghijklmnop"]) expect(text).not.toContain(value);
  });

  test("--env with every mainnet .env variable set exits 0, staging's left out; the plain names alone fail; a missing file 78; bad usage 64", () => {
    const file = join(tmp, "full.env");
    writeFileSync(file, `${dotenvPings().filter((p) => !p.target.staging).map((p, i) => `${p.env}=${uuid(i)}`).join("\n")}\n`);
    const r = io();
    expect(run(["--env", file], r.io)).toBe(0);
    expect(r.err).toEqual([]);
    // the Solana line's plain names, every one set, leave this line's boxes with no checks
    const plain = join(tmp, "plain.env");
    writeFileSync(plain, `${HEALTHCHECKS.map((c, i) => `${c.env.replace(/^ELYSIUM_/, "")}=${uuid(i)}`).join("\n")}\n`);
    const p = io();
    expect(run(["--env", plain], p.io)).toBe(1);
    expect(p.err.join("\n")).toContain("8 of 8 variables missing or malformed");
    const gone = io();
    expect(run(["--env", join(tmp, "absent.env")], gone.io)).toBe(78);
    expect(gone.err.join("\n")).toContain("cannot read");
    for (const argv of [["--env"], ["--env", "--x"], ["--verbose"], ["--env", file, "extra"]]) expect(run(argv, io().io)).toBe(64);
  });

  test("env file values: the last line wins, quotes stripped; empty is missing", () => {
    const v = envFileValues(`A=1\nA='2'\nB="x"\r\nC=\n# D=3\n`);
    expect(v.get("A")).toBe("2");
    expect(v.get("B")).toBe("x");
    expect(v.get("C")).toBe("");
    expect(v.has("D")).toBe(false);
    expect(variableState(undefined)).toBe("missing");
    expect(variableState("  ")).toBe("missing");
    expect(variableState(uuid(5))).toBe("set");
    expect(variableState("http://hc-ping.com/x")).toBe("malformed");
  });
});
