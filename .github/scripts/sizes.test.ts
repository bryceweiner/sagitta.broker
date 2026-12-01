// Tests for .github/scripts/sizes.sh, the contracts job's size step, run against a fake `forge` that answers the plain
// build with $BUILD_EXIT and the JSON size report with $SIZES (and exits 1, as Foundry 1.5.1 does whenever a contract
// is above EIP-170). The script must pass the chain's caps, fail above them, and fail on a broken build or report; and
// each of the Market's four facets must keep 1,024 B of runtime to spare and be in the report.

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, removeScratch, scratch, write } from "./testkit";

afterAll(removeScratch);

const SCRIPT = readFileSync(join(import.meta.dir, "sizes.sh"), "utf8");
const JQ_DIR = Bun.which("jq")?.replace(/\/jq$/, "") ?? "/usr/bin";

/** The fake forge logs each call to $LOG. */
const FAKE_FORGE =
  '#!/bin/sh\necho "forge $*" >> "$LOG"\n' +
  'case "$*" in\n' +
  '  *--sizes*) printf "%s" "$SIZES"; exit 1 ;;\n' +
  '  *) exit "${BUILD_EXIT:-0}" ;;\n' +
  "esac\n";

function run(sizes: Record<string, { runtime_size: number; init_size: number }> | string, buildExit = 0) {
  const dir = scratch({ "sizes.sh": SCRIPT });
  write(dir, "bin/forge", FAKE_FORGE, 0o755);
  const log = join(dir, "calls.log");
  const proc = Bun.spawnSync(["bash", join(dir, "sizes.sh")], {
    cwd: dir,
    env: isolatedEnv(dir, {
      PATH: `${join(dir, "bin")}:${JQ_DIR}:/usr/bin:/bin`,
      LOG: log,
      SIZES: typeof sizes === "string" ? sizes : JSON.stringify(sizes),
      BUILD_EXIT: String(buildExit),
    }),
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {}
  return { code: proc.exitCode, out: proc.stdout.toString(), calls };
}

const entry = (runtime_size: number, init_size: number) => ({ runtime_size, init_size });

/** The Market's four facets as built (E2 review), each with more than 1,024 B of runtime to spare. */
const FACETS = {
  MarketExec: entry(22_156, 23_431),
  MarketCommit: entry(18_431, 19_755),
  MarketSettle: entry(22_736, 24_029),
  MarketMisc: entry(17_779, 19_061),
};

describe("sizes.sh", () => {
  test("passes the Market's facets under Elysium's caps with their margin, and sizes only src/", () => {
    const { code, out, calls } = run({ ...FACETS, Registry: entry(19_674, 20_694) });
    expect(code).toBe(0);
    expect(out).toContain("MarketSettle: runtime 22736 B (1840 to spare)");
    expect(out).toContain("every src/ contract fits Elysium's caps");
    expect(out).toContain("each Market facet keeps 1024 B of runtime to spare");
    expect(calls).toEqual([
      "forge build --skip ./test/** ./script/**",
      "forge build --sizes --json --skip ./test/** ./script/**",
    ]);
  });

  test("passes a contract exactly at both caps", () => {
    expect(run({ ...FACETS, Edge: entry(24_576, 49_152) }).code).toBe(0);
  });

  test("passes a facet with exactly 1,024 B to spare, and fails one byte less, naming it", () => {
    expect(run({ ...FACETS, MarketSettle: entry(23_552, 24_900) }).code).toBe(0);
    const { code, out } = run({ ...FACETS, MarketExec: entry(23_553, 24_900) });
    expect(code).toBe(1);
    expect(out).toContain(
      "::error file=contracts/src/core/MarketCore.sol::MarketExec has 1023 B of runtime to spare (runtime 23553 B), under the 1024 B each Market facet keeps",
    );
    expect(out).not.toContain("MarketSettle has");
  });

  test("fails when a facet is missing from the report, so a renamed one cannot leave the check", () => {
    const { MarketMisc: _, ...three } = FACETS;
    const { code, out } = run({ ...three, Registry: entry(19_674, 20_694) });
    expect(code).toBe(1);
    expect(out).toContain("::error file=contracts/src/core/MarketCore.sol::MarketMisc is missing from the size report");
  });

  test("fails one byte over the runtime cap, naming the contract", () => {
    const { code, out } = run({ Market: entry(24_577, 30_000), SideToken: entry(3_849, 3_917) });
    expect(code).toBe(1);
    expect(out).toContain("::error file=contracts/foundry.toml::Market (runtime 24577 B, initcode 30000 B) exceeds");
    expect(out).not.toContain("SideToken (");
  });

  test("fails one byte over the initcode cap", () => {
    const { code, out } = run({ Market: entry(20_000, 49_153) });
    expect(code).toBe(1);
    expect(out).toContain("Market (runtime 20000 B, initcode 49153 B) exceeds");
  });

  test("fails when the build fails, before any size report", () => {
    const { code, calls } = run({ Market: entry(1, 1) }, 1);
    expect(code).toBe(1);
    expect(calls).toEqual(["forge build --skip ./test/** ./script/**"]);
  });

  test("fails on a missing, empty or malformed size report", () => {
    for (const bad of ["", "{}", "not json", '{"Market": {"runtime_size": "41764"}}', "[]"]) {
      const { code, out } = run(bad);
      expect({ bad, code }).toEqual({ bad, code: 1 });
      expect(out).toContain("gave no size report");
    }
  });
});
