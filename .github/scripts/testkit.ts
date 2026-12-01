// Test helpers: scratch directories and git that ignores the user's config, so no commit signing,
// hooks or core.hooksPath from the machine running the tests reach the scratch repositories.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const temps: string[] = [];

/** Removes every scratch directory made so far. Each test file calls `afterAll(removeScratch)`. */
export function removeScratch() {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** A fresh scratch directory. Optional files are written into it. */
export function scratch(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "sagitta-ci-"));
  temps.push(dir);
  for (const [file, content] of Object.entries(files)) write(dir, file, content);
  return dir;
}

export function write(dir: string, file: string, content: string, mode?: number) {
  mkdirSync(join(dir, dirname(file)), { recursive: true });
  writeFileSync(join(dir, file), content, mode === undefined ? undefined : { mode });
}

/** The directory of the git this test process runs: macOS's /usr/bin/git is a slow xcrun shim. */
export const GIT_DIR = dirname(Bun.which("git") ?? "/usr/bin/git");

/** A minimal environment: PATH, a scratch HOME, TMPDIR, and git without global or system config. */
export function isolatedEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...extra,
  };
}

export function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: isolatedEnv(cwd),
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

/** Writes the files, commits them all and returns the new commit's sha. */
export function commit(cwd: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) write(cwd, file, content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", Object.keys(files).join(" "));
  return git(cwd, "rev-parse", "HEAD");
}

/** A scratch git repository on branch main with one commit. */
export function repo(files: Record<string, string> = { "README.md": "x\n" }): { dir: string; head: string } {
  const dir = scratch();
  git(dir, "init", "-q", "-b", "main");
  return { dir, head: commit(dir, files) };
}
