// Tests for scripts/hooks: the installer, and the pre-push hook run against fake `bun` and `forge`
// binaries that log each call, in scratch repositories.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { GIT_DIR, git, isolatedEnv, removeScratch, repo, scratch, write } from "./testkit";

afterAll(removeScratch);

const HOOKS = join(import.meta.dir, "..", "..", "scripts", "hooks");
const HOOK_FILES = {
  "scripts/hooks/install.sh": readFileSync(join(HOOKS, "install.sh"), "utf8"),
  "scripts/hooks/pre-push": readFileSync(join(HOOKS, "pre-push"), "utf8"),
};
const ZERO = "0000000000000000000000000000000000000000";

function sh(cwd: string, args: string[], opts: { env?: Record<string, string>; stdin?: string } = {}) {
  const proc = Bun.spawnSync(["sh", ...args], {
    cwd,
    env: isolatedEnv(cwd, opts.env),
    stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const hooksPath = (dir: string) => {
  const proc = Bun.spawnSync(["git", "config", "--get", "core.hooksPath"], { cwd: dir, env: isolatedEnv(dir) });
  return proc.stdout.toString().trim();
};

describe("install.sh", () => {
  test("points core.hooksPath at scripts/hooks, and runs again without complaint", () => {
    const { dir } = repo(HOOK_FILES);
    for (let i = 0; i < 2; i++) {
      const { code, out } = sh(dir, ["scripts/hooks/install.sh"]);
      expect(code).toBe(0);
      expect(out).toContain("hooks: installed pre-push");
    }
    expect(hooksPath(dir)).toBe("scripts/hooks");
  });

  test("leaves another hooks path alone", () => {
    const { dir } = repo(HOOK_FILES);
    git(dir, "config", "core.hooksPath", ".husky");
    const { code, err } = sh(dir, ["scripts/hooks/install.sh"]);
    expect(code).toBe(1);
    expect(err).toContain("core.hooksPath is already '.husky'");
    expect(hooksPath(dir)).toBe(".husky");
  });

  test("names live hooks in .git/hooks that would stop running", () => {
    const { dir } = repo(HOOK_FILES);
    write(dir, ".git/hooks/pre-commit", "#!/bin/sh\n", 0o755);
    const { out } = sh(dir, ["scripts/hooks/install.sh"]);
    expect(out).toContain("hooks/pre-commit stops running once core.hooksPath is set");
    expect(out).not.toContain(".sample");
  });

  test("--uninstall removes only its own setting", () => {
    const { dir } = repo(HOOK_FILES);
    sh(dir, ["scripts/hooks/install.sh"]);
    expect(sh(dir, ["scripts/hooks/install.sh", "--uninstall"]).out).toContain("hooks: uninstalled");
    expect(hooksPath(dir)).toBe("");
    git(dir, "config", "core.hooksPath", ".husky");
    expect(sh(dir, ["scripts/hooks/install.sh", "--uninstall"]).out).toContain("nothing to undo");
    expect(hooksPath(dir)).toBe(".husky");
  });
});

describe("pre-push", () => {
  // One fake executable, linked as bun and forge: macOS vets each new executable on its first run, which costs
  // about a second. It logs each call, with the fuzz settings and FORK it sees, to $LOG, and fails when "$*"
  // equals $FAIL_ON.
  const fake = join(scratch(), "fake-tool");
  write(
    dirname(fake),
    "fake-tool",
    '#!/bin/sh\necho "${0##*/} $* | fuzz=${FOUNDRY_FUZZ_RUNS-unset} invariant=${FOUNDRY_INVARIANT_RUNS-unset} fork=${FORK-unset}" >> "$LOG"\n' +
      '[ "$*" = "${FAIL_ON:-}" ] && exit 1\nexit 0\n',
    0o755,
  );
  const bothTools = scratch();
  const bunOnly = scratch();
  for (const [dir, tools] of [
    [bothTools, ["bun", "forge"]],
    [bunOnly, ["bun"]],
  ] as const)
    for (const tool of tools) symlinkSync(fake, join(dir, tool));

  /** A repo holding the hook and a contracts/ dir; `push` runs the hook with the fake tools first on PATH. */
  function setup(opts: { dependencies?: boolean; forge?: boolean } = {}) {
    const { dir, head } = repo({
      ...HOOK_FILES,
      "contracts/foundry.toml": "[profile.default]\n",
      ...(opts.dependencies === false ? {} : { "contracts/dependencies/.keep": "" }),
    });
    const log = join(scratch(), "calls.log");
    const bin = opts.forge === false ? bunOnly : bothTools;
    // GIT_DIR may also hold a real bun (Homebrew), but never a forge, and the fake tools come first.
    const push = (stdin: string, env: Record<string, string> = {}) =>
      sh(dir, ["scripts/hooks/pre-push", "origin", "git@example.invalid:repo.git"], {
        stdin,
        env: { PATH: `${bin}:${GIT_DIR}:/usr/bin:/bin`, LOG: log, ...env },
      });
    const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    return { dir, head, push, calls };
  }

  test("skips when the pushed commit is not the one checked out", () => {
    const { push, calls } = setup();
    const other = "1".repeat(40);
    const { code, out } = push(`refs/heads/x ${other} refs/heads/x ${ZERO}\n`);
    expect(code).toBe(0);
    expect(out).toContain("the checks are skipped");
    expect(calls()).toEqual([]);
  });

  test("skips a branch deletion", () => {
    const { push, calls } = setup();
    expect(push(`(delete) ${ZERO} refs/heads/old ${"2".repeat(40)}\n`).code).toBe(0);
    expect(calls()).toEqual([]);
  });

  test("runs the fast checks in order, with fuzzing off and FORK unset", () => {
    const { head, push, calls } = setup();
    const { code, out } = push(`refs/heads/main ${head} refs/heads/main ${ZERO}\n`, { FORK: "1" });
    expect(code).toBe(0);
    expect(out).toContain("pre-push: all checks passed.");
    expect(calls()).toEqual([
      "bun install --frozen-lockfile | fuzz=unset invariant=unset fork=1",
      "bun run check:workspaces | fuzz=unset invariant=unset fork=1",
      "bun run typecheck | fuzz=unset invariant=unset fork=1",
      "bun run test | fuzz=unset invariant=unset fork=1",
      "forge test | fuzz=0 invariant=0 fork=unset",
    ]);
  });

  test("keeps fuzz runs the pusher asks for", () => {
    const { head, push, calls } = setup();
    push(`refs/heads/main ${head} refs/heads/main ${ZERO}\n`, { FOUNDRY_FUZZ_RUNS: "64" });
    expect(calls().at(-1)).toBe("forge test | fuzz=64 invariant=0 fork=unset");
  });

  test("installs the Solidity dependencies when they are missing", () => {
    const { head, push, calls } = setup({ dependencies: false });
    push(`refs/heads/main ${head} refs/heads/main ${ZERO}\n`);
    expect(calls().slice(-2)).toEqual(["forge soldeer install | fuzz=unset invariant=unset fork=unset", "forge test | fuzz=0 invariant=0 fork=unset"]);
  });

  test("stops at the first failing check", () => {
    const { head, push, calls } = setup();
    const { code } = push(`refs/heads/main ${head} refs/heads/main ${ZERO}\n`, { FAIL_ON: "run typecheck" });
    expect(code).not.toBe(0);
    expect(calls().map((c) => c.split(" | ")[0])).toEqual(["bun install --frozen-lockfile", "bun run check:workspaces", "bun run typecheck"]);
  });

  test("fails with a hint when forge is missing", () => {
    const { head, push, calls } = setup({ forge: false });
    const { code, err } = push(`refs/heads/main ${head} refs/heads/main ${ZERO}\n`);
    expect(code).toBe(1);
    expect(err).toContain("forge is not installed");
    expect(err).toContain("--no-verify");
    expect(calls()).toEqual([]);
  });
});
