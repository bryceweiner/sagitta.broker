// Repo hygiene for the Bun workspaces.
//
// `bun run typecheck` and `bun run test` run each workspace's own script (`bun run --filter '*' <script>`),
// and `--filter` silently skips a workspace that lacks the script. This check turns that gap into a
// failure. It fails when:
//   1. a workspace has no "typecheck" script;
//   2. a workspace holds test files but has no "test" script;
//   3. a test file sits outside every workspace, so no "test" script would ever run it;
//   4. a dependency is not pinned to an exact version.
//
// Run: `bun run check:workspaces`. CI's typescript job and the pre-push hook run it too.

import { Glob } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PackageJson {
  name?: string;
  workspaces?: string[] | { packages?: string[] };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface RepoSnapshot {
  root: PackageJson;
  /** Each workspace directory (repo-relative, no trailing slash) and its package.json, or null when it has none. */
  workspaces: Map<string, PackageJson | null>;
  /** Repo-relative paths of the files git sees: tracked ones, plus untracked ones that are not ignored. */
  files: string[];
}

export interface Problem {
  /** The file to fix, repo-relative. */
  file: string;
  message: string;
}

/** The file names `bun test` picks up: *.test.*, *_test.*, *.spec.* and *_spec.*, with a JS or TS extension. */
const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/** Vendored code. Its tests are never ours to run (Soldeer unpacks solady's `js/solady.test.js`, for one). */
const VENDORED = ["contracts/dependencies/", "contracts/lib/"];

/** A plain semver version: 1.2.3, 1.2.3-rc.1 or 1.2.3+build. */
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/** Whether a dependency spec names one exact version: `1.2.3`, `workspace:*`, or an `npm:` alias of an exact version. */
export function isPinned(spec: string): boolean {
  if (spec === "workspace:*") return true;
  const alias = /^npm:(?:@[^/@]+\/)?[^/@]+@(.+)$/.exec(spec);
  return EXACT.test(alias?.[1] ?? spec);
}

export function isTestFile(path: string): boolean {
  const parts = path.split("/");
  return TEST_FILE.test(parts.at(-1) ?? "") && !parts.includes("node_modules") && !VENDORED.some((v) => path.startsWith(v));
}

export function workspacePatterns(root: PackageJson): string[] {
  const ws = root.workspaces;
  return Array.isArray(ws) ? ws : (ws?.packages ?? []);
}

/**
 * Expands the root's workspace patterns into directories. A glob keeps every match that holds a package.json,
 * as Bun does. A plain path is kept even without one, so that `checkRepo` can report it. `!pattern` excludes.
 */
export function expandWorkspaces(top: string, patterns: string[]): string[] {
  const include = new Set<string>();
  const exclude: Glob[] = [];
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (negated) exclude.push(new Glob(pattern));
    else if (!/[*?[{]/.test(pattern)) include.add(pattern);
    else
      for (const hit of new Glob(`${pattern}/package.json`).scanSync({ cwd: top, dot: true, onlyFiles: true })) {
        const dir = hit.slice(0, -"/package.json".length);
        if (!dir.split("/").includes("node_modules")) include.add(dir);
      }
  }
  return [...include].filter((dir) => !exclude.some((glob) => glob.match(dir))).sort();
}

export function checkRepo(repo: RepoSnapshot): Problem[] {
  const problems: Problem[] = [];

  for (const [dir, pkg] of repo.workspaces) {
    const file = `${dir}/package.json`;
    if (!pkg) problems.push({ file, message: `"${dir}" is listed in the root package.json "workspaces" but has no package.json.` });
    else if (!pkg.scripts?.typecheck)
      problems.push({ file, message: 'add a "typecheck" script: `bun run typecheck` runs each workspace\'s own and skips this one.' });
  }

  // The innermost workspace owns a file, so a nested workspace's tests are its own.
  const dirs = [...repo.workspaces.keys()].sort((a, b) => b.length - a.length);
  const tests = new Map<string, number>();
  for (const file of repo.files) {
    if (!isTestFile(file)) continue;
    const dir = dirs.find((d) => file.startsWith(`${d}/`));
    if (dir === undefined)
      problems.push({
        file,
        message: 'this test is outside every workspace, so `bun run test` never runs it. Add its package to the root package.json "workspaces".',
      });
    else tests.set(dir, (tests.get(dir) ?? 0) + 1);
  }
  for (const [dir, count] of tests) {
    const pkg = repo.workspaces.get(dir);
    if (pkg && !pkg.scripts?.test)
      problems.push({
        file: `${dir}/package.json`,
        message: `add a "test" script (e.g. "bun test"): \`bun run test\` skips this workspace and its ${count} test file(s).`,
      });
  }

  const manifests: [string, PackageJson][] = [["package.json", repo.root]];
  for (const [dir, pkg] of repo.workspaces) if (pkg) manifests.push([`${dir}/package.json`, pkg]);
  for (const [file, pkg] of manifests)
    for (const field of DEPENDENCY_FIELDS)
      for (const [name, spec] of Object.entries(pkg[field] ?? {}))
        if (!isPinned(spec)) problems.push({ file, message: `pin ${field} "${name}" to an exact version, not "${spec}".` });

  return problems;
}

function readJson(path: string): PackageJson {
  return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
}

/** Tracked files plus untracked files that .gitignore lets through, so new files count before they are added. */
function gitFiles(top: string): string[] {
  const out = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: top });
  if (out.exitCode !== 0) throw new Error(`git ls-files failed: ${out.stderr.toString().trim()}`);
  return out.stdout
    .toString()
    .split("\0")
    .filter((file) => file !== "" && existsSync(join(top, file)));
}

export function loadSnapshot(top: string): RepoSnapshot {
  const root = readJson(join(top, "package.json"));
  const workspaces = new Map<string, PackageJson | null>();
  for (const dir of expandWorkspaces(top, workspacePatterns(root))) {
    const file = join(top, dir, "package.json");
    workspaces.set(dir, existsSync(file) ? readJson(file) : null);
  }
  return { root, workspaces, files: gitFiles(top) };
}

/** Escapes a GitHub Actions workflow-command value. */
const escape = (s: string) => s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

if (import.meta.main) {
  const repo = loadSnapshot(join(import.meta.dir, "..", ".."));
  const problems = checkRepo(repo);
  const annotate = process.env.GITHUB_ACTIONS === "true";
  for (const { file, message } of problems)
    console.error(annotate ? `::error file=${escape(file)}::${escape(message)}` : `${file}: ${message}`);
  if (problems.length > 0) {
    console.error(`check:workspaces: ${problems.length} problem(s).`);
    process.exitCode = 1;
  } else {
    const tests = repo.files.filter(isTestFile).length;
    console.log(`check:workspaces: ${repo.workspaces.size} workspaces and ${tests} test files are covered, and every dependency is pinned.`);
  }
}
