// Tests for .github/scripts/warnings.sh, the contracts job's solc warning check, run in a scratch contracts/ against a
// fake `forge` that answers the forced build with $BUILD_EXIT and prints $BUILD_LOG. The script must build a copy with
// solady's deprecated memory-safe-assembly comment deleted from dependencies/ (and nowhere else), pass a clean build,
// and fail on a warning, on solc's 256-warning cap (4591) and on a failed build. Fix round 2: on this tree the cap had
// hidden two warnings in script/ and one in test/. Fix round 3: the ci profile ignores 4591 ("too-many-warnings"), so
// the real forge never printed it under CI's profile; the copy's foundry.toml must drop that code, and the fake forge
// prints 4591 only when the profile it builds with does not ignore it, as solc and forge do.

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, removeScratch, scratch, write } from "./testkit";

afterAll(removeScratch);

const SCRIPT = readFileSync(join(import.meta.dir, "warnings.sh"), "utf8");
const DEP = "dependencies/solady-0.1.26/src/utils/X.sol";
const OURS = "src/core/Y.sol";
const MARK = "        /// @solidity memory-safe-assembly\n";
const TOML =
  '[profile.ci]\nignored_warnings_from = ["dependencies"]\n' +
  '# the copy drops "too-many-warnings" from this list (a comment that names the code, kept as it is)\n' +
  'ignored_error_codes = ["license", "code-size", "init-code-size", "transient-storage", "too-many-warnings"]\n';

/** The fake forge logs its arguments, whether the copy's dependency still holds the comment, and our file's. */
const FAKE_FORGE =
  '#!/bin/sh\necho "forge $*" >> "$LOG"\n' +
  `if grep -q "@solidity memory-safe-assembly" ${DEP}; then echo "dep: marked" >> "$LOG"; else echo "dep: stripped" >> "$LOG"; fi\n` +
  `if grep -q "@solidity memory-safe-assembly" ${OURS}; then echo "ours: kept" >> "$LOG"; fi\n` +
  'if grep -v "^ *#" foundry.toml | grep -q \'"too-many-warnings"\'; then echo "toml: ignores 4591" >> "$LOG"; ' +
  'elif [ -n "$CAP" ]; then echo "Warning (4591): There are more than 256 warnings. Ignoring the rest."; fi\n' +
  'printf "%s\\n" "$BUILD_LOG"\nexit "${BUILD_EXIT:-0}"\n';

function run(buildLog: string, buildExit = 0, cap = false) {
  const dir = scratch({
    "contracts/warnings.sh": SCRIPT,
    "contracts/foundry.toml": TOML,
    [`contracts/${DEP}`]: `contract X {\n    function f() internal {\n${MARK}        assembly {}\n    }\n}\n`,
    [`contracts/${OURS}`]: `contract Y {\n${MARK}}\n`,
    "contracts/out/stale.json": "{}",
  });
  write(dir, "bin/forge", FAKE_FORGE, 0o755);
  const log = join(dir, "calls.log");
  const proc = Bun.spawnSync(["bash", "warnings.sh"], {
    cwd: join(dir, "contracts"),
    env: isolatedEnv(dir, {
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
      LOG: log,
      BUILD_LOG: buildLog,
      BUILD_EXIT: String(buildExit),
      CAP: cap ? "1" : "",
    }),
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {}
  const original = readFileSync(join(dir, "contracts", DEP), "utf8");
  const toml = readFileSync(join(dir, "contracts", "foundry.toml"), "utf8");
  return { code: proc.exitCode, out: proc.stdout.toString(), calls, original, toml };
}

describe("warnings.sh", () => {
  test("passes a clean build of a copy whose dependencies lost only the deprecated comment", () => {
    const { code, out, calls, original, toml } = run("Compiler run successful!");
    expect(code).toBe(0);
    expect(out).toContain("no solc warning in src/, test/ or script/");
    // the copy's ci profile no longer ignores 4591 (no "toml: ignores 4591" line)
    expect(calls).toEqual(["forge build --force --deny warnings", "dep: stripped", "ours: kept"]);
    // the working tree itself is untouched
    expect(original).toContain("@solidity memory-safe-assembly");
    expect(toml).toContain('"too-many-warnings"');
  });

  test("drops 4591 from the copy's TOML only, never from a comment that names it, and fails closed otherwise", () => {
    const { code, calls } = run("Compiler run successful!");
    expect(code).toBe(0);
    expect(calls).not.toContain("toml: ignores 4591");
    // a list holding only the code cannot be edited by either pattern: the script stops before building
    const dir = scratch({
      "contracts/warnings.sh": SCRIPT,
      "contracts/foundry.toml": '[profile.ci]\nignored_error_codes = ["too-many-warnings"]\n',
      [`contracts/${DEP}`]: "contract X {}\n",
    });
    write(dir, "bin/forge", FAKE_FORGE, 0o755);
    const proc = Bun.spawnSync(["bash", "warnings.sh"], {
      cwd: join(dir, "contracts"),
      env: isolatedEnv(dir, { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, LOG: join(dir, "calls.log") }),
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stdout.toString()).toContain("could not stop the copy's foundry.toml ignoring 4591");
  });

  test("fails on solc's cap under the ci profile: the copy stops ignoring 4591, so the cap note reaches the log", () => {
    const { code, out, calls } = run("Compiler run successful!", 0, true);
    expect(code).toBe(1);
    expect(out).toContain("more than 256 warnings");
    expect(calls).not.toContain("toml: ignores 4591");
  });

  test("fails on a solc warning in our own code, and prints it", () => {
    const warning = "Warning (2072): Unused local variable.\n  --> src/core/lib/BurnMath.sol:26:9:";
    const { code, out } = run(`${warning}\nError: Compiler run failed`, 1);
    expect(code).toBe(1);
    expect(out).toContain("Warning (2072): Unused local variable.");
    expect(out).toContain("fails the build");
  });

  test("fails when solc still hits its 256-warning cap, even if forge exits 0", () => {
    const { code, out } = run("Warning (4591): There are more than 256 warnings. Ignoring the rest.");
    expect(code).toBe(1);
    expect(out).toContain("more than 256 warnings");
  });

  test("fails on a warning-level lint (the build lints too)", () => {
    const { code, out } = run("warning[unsafe-typecast]: typecasts that can truncate values should be checked", 1);
    expect(code).toBe(1);
    expect(out).toContain("warning[unsafe-typecast]");
  });
});
