import { afterAll, describe, expect, test } from "bun:test";
import { checkRepo, expandWorkspaces, isPinned, isTestFile, type PackageJson, type RepoSnapshot } from "./check-workspaces";
import { removeScratch, scratch } from "./testkit";

afterAll(removeScratch);

const full: PackageJson = { scripts: { typecheck: "tsc -p tsconfig.json", test: "bun test" } };
const noTest: PackageJson = { scripts: { typecheck: "tsc -p tsconfig.json" } };

function snapshot(workspaces: Record<string, PackageJson | null>, files: string[], root: PackageJson = {}): RepoSnapshot {
  return { root, workspaces: new Map(Object.entries(workspaces)), files };
}

/** "file: message" lines, so a failing expectation shows which rule fired. */
const report = (repo: RepoSnapshot) => checkRepo(repo).map((p) => `${p.file}: ${p.message}`);

describe("checkRepo", () => {
  test("a covered, pinned repo has no problems", () => {
    const repo = snapshot(
      { "packages/sdk": { ...full, dependencies: { viem: "2.57.7", "@sagitta/config": "workspace:*" } }, "packages/config": noTest },
      ["packages/sdk/src/math.test.ts", "packages/sdk/src/math.ts", "packages/config/src/rh.ts", "README.md"],
      { devDependencies: { typescript: "7.0.2" } },
    );
    expect(report(repo)).toEqual([]);
  });

  test("a workspace without a typecheck script fails", () => {
    const repo = snapshot({ "services/og": { scripts: { test: "bun test" } } }, []);
    expect(report(repo)).toEqual([
      "services/og/package.json: add a \"typecheck\" script: `bun run typecheck` runs each workspace's own and skips this one.",
    ]);
  });

  test("a workspace with tests but no test script fails, once, with the count", () => {
    const repo = snapshot({ backtest: noTest }, ["backtest/src/replay.test.ts", "backtest/src/pots_spec.ts", "backtest/src/pots.ts"]);
    expect(report(repo)).toEqual([
      'backtest/package.json: add a "test" script (e.g. "bun test"): `bun run test` skips this workspace and its 2 test file(s).',
    ]);
  });

  test("a workspace without tests needs no test script", () => {
    expect(report(snapshot({ "docs/site": noTest }, ["docs/site/astro.config.mjs", "docs/site/src/content/docs/index.mdx"]))).toEqual([]);
  });

  test("a test outside every workspace fails", () => {
    const problems = checkRepo(snapshot({ "packages/sdk": full }, ["services/indexer/src/poll.test.ts", "packages/sdk/src/a.test.ts"]));
    expect(problems.map((p) => p.file)).toEqual(["services/indexer/src/poll.test.ts"]);
    expect(problems[0]?.message).toContain('Add its package to the root package.json "workspaces"');
  });

  test("vendored and node_modules tests are ignored", () => {
    const files = [
      "contracts/dependencies/solady-0.1.26/js/solady.test.js",
      "contracts/lib/forge-std/test/x.test.ts",
      "app/node_modules/zod/index.test.js",
      "node_modules/viem/_test/x.test.ts",
    ];
    expect(report(snapshot({ app: noTest }, files))).toEqual([]);
  });

  test("a nested workspace owns its own tests", () => {
    const repo = snapshot({ docs: full, "docs/brand/tools": noTest }, ["docs/brand/tools/brand.test.ts"]);
    expect(report(repo)).toEqual([
      'docs/brand/tools/package.json: add a "test" script (e.g. "bun test"): `bun run test` skips this workspace and its 1 test file(s).',
    ]);
  });

  test("a listed workspace without a package.json fails", () => {
    expect(report(snapshot({ "services/box": null }, []))).toEqual([
      'services/box/package.json: "services/box" is listed in the root package.json "workspaces" but has no package.json.',
    ]);
  });

  test("unpinned dependencies fail in the root and in workspaces", () => {
    const repo = snapshot(
      { app: { ...full, dependencies: { react: "^18.3.1", viem: "2.57.7" }, devDependencies: { vite: "~6.0.0" } } },
      [],
      { devDependencies: { "@types/bun": "latest", typescript: "7.0.2" } },
    );
    expect(report(repo)).toEqual([
      'package.json: pin devDependencies "@types/bun" to an exact version, not "latest".',
      'app/package.json: pin dependencies "react" to an exact version, not "^18.3.1".',
      'app/package.json: pin devDependencies "vite" to an exact version, not "~6.0.0".',
    ]);
  });
});

describe("isPinned", () => {
  test.each(["1.2.3", "0.0.1", "2.57.7", "1.0.0-rc.1", "1.0.0+build.7", "workspace:*", "npm:viem@2.57.7", "npm:@scope/pkg@1.2.3"])(
    "%p is pinned",
    (spec) => expect(isPinned(spec)).toBe(true),
  );
  test.each(["^1.2.3", "~1.2.3", ">=1.2.3", "1.2", "1.x", "*", "latest", "workspace:^", "npm:viem@^2.0.0", "github:owner/repo", "file:../x", ""])(
    "%p is not pinned",
    (spec) => expect(isPinned(spec)).toBe(false),
  );
});

describe("isTestFile", () => {
  test.each(["a.test.ts", "src/a.test.tsx", "a_test.js", "a.spec.mjs", "lib/a_spec.cts"])("%p is a test", (f) => expect(isTestFile(f)).toBe(true));
  test.each(["a.ts", "test/a.ts", "a.test.json", "a.test.d.ts", "contest.ts", "a.tests.ts", "LiveHarness.t.sol"])("%p is not a test", (f) =>
    expect(isTestFile(f)).toBe(false),
  );
});

describe("expandWorkspaces", () => {
  const top = scratch({
    "packages/sdk/package.json": "{}",
    "packages/config/package.json": "{}",
    "packages/notes/README.md": "",
    "scripts/package.json": "{}",
    ".github/scripts/package.json": "{}",
    "packages/sdk/node_modules/x/package.json": "{}",
  });

  test("globs keep matches with a package.json; plain paths are kept as written", () => {
    expect(expandWorkspaces(top, ["packages/*", "./scripts/", ".github/scripts", "services/box"])).toEqual([
      ".github/scripts",
      "packages/config",
      "packages/sdk",
      "scripts",
      "services/box",
    ]);
  });

  test("negated patterns exclude", () => {
    expect(expandWorkspaces(top, ["packages/*", "!packages/config"])).toEqual(["packages/sdk"]);
  });
});
