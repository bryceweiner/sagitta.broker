import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, isolatedEnv, removeScratch, repo, scratch } from "./testkit";

afterAll(removeScratch);

const SCRIPT = join(import.meta.dir, "changes.sh");
const AREAS = ["contracts", "typescript", "app", "docs", "ci"] as const;
type Area = (typeof AREAS)[number];

const MARKERS = { "app/package.json": "{}\n", "docs/site/package.json": "{}\n" };

/** Runs the script in `cwd` with a minimal environment, so no GITHUB_OUTPUT leaks in from a real Actions run. */
function run(cwd: string, opts: { files?: string[]; env?: Record<string, string>; bash?: string } = {}) {
  const bash = opts.bash ?? "bash";
  const proc = Bun.spawnSync(opts.files ? [bash, SCRIPT, "--files"] : [bash, SCRIPT], {
    cwd,
    env: isolatedEnv(cwd, opts.env),
    stdin: opts.files ? new TextEncoder().encode(opts.files.map((f) => `${f}\n`).join("")) : "ignore",
  });
  const lines = proc.stdout.toString().trim().split("\n").filter(Boolean);
  const areas = AREAS.filter((area) => lines.includes(`${area}=true`));
  return { code: proc.exitCode, lines, stderr: proc.stderr.toString(), areas };
}

describe("classifying paths (--files)", () => {
  const full = scratch(MARKERS);
  const cases: [string[], Area[]][] = [
    [["contracts/src/core/lib/KeepMath.sol"], ["contracts"]],
    [["contracts/foundry.toml"], ["contracts"]],
    [["contracts/test/vectors/math.json"], ["contracts", "typescript"]],
    [["contracts/test/fixtures/proofs/105075108.json"], ["contracts", "typescript"]],
    [["packages/sdk/src/math.ts"], ["typescript", "app", "docs"]],
    // the generated ABIs and their generator: the contracts job checks them against the forge build
    [["packages/sdk/src/abi/market.ts"], ["contracts", "typescript", "app", "docs"]],
    [["packages/sdk/scripts/gen-abis.ts"], ["contracts", "typescript", "app", "docs"]],
    [["packages/sdk/scripts/gen-vectors.ts"], ["typescript", "app", "docs"]],
    [["services/box/src/api.ts"], ["typescript"]],
    // the share cards: the app's Pages Function and both builds' card checks read them
    [["services/og/src/cards/doc.ts"], ["typescript", "app", "docs"]],
    [["scripts/cards/check.ts"], ["typescript", "app", "docs"]],
    [["app/src/App.tsx"], ["typescript", "app"]],
    [["docs/site/astro.config.mjs"], ["typescript", "docs"]],
    [["docs/brand/tools/wordmark.ts"], ["typescript", "docs"]],
    [["docs/brand/mark.svg"], ["typescript", "docs"]], // docs/site's build publishes it
    [["backtest/src/replay.ts"], ["typescript"]],
    [["scripts/lib/mpt.ts"], ["typescript"]],
    [["scripts/hooks/pre-push"], ["typescript", "ci"]],
    [["infra/box/deploy.sh"], ["typescript", "ci"]],
    [["infra/pages/package.json"], ["typescript", "ci"]],
    [["bun.lock"], ["typescript", "app", "docs"]],
    [["tsconfig.base.json"], ["typescript", "app", "docs"]],
    [[".github/workflows/ci.yml"], ["contracts", "typescript", "app", "docs", "ci"]],
    [[".github/scripts/changes.sh"], ["contracts", "typescript", "app", "docs", "ci"]],
    [["docs/decisions.md", "README.md", "CLAUDE.md", "docs/port-map.md", ".gitignore"], []],
    [["docs/site.md", "apps/x.ts", "contracts.md", "packages.json"], []],
    // A path git printed quoted can't be classified, so everything runs: here a non-ASCII path from a plain
    // `git diff --name-only` (core.quotePath=true) and one with a double quote, which git always quotes.
    [['"contracts/test/fixtures/pr\\303\\251c.json"'], [...AREAS]],
    [["README.md", '"docs/a\\"b.md"'], [...AREAS]],
  ];
  test.each(cases)("%p -> %p", (files, want) => {
    const { code, areas, lines } = run(full, { files });
    expect(code).toBe(0);
    expect(lines).toHaveLength(AREAS.length);
    expect(areas).toEqual(want);
  });

  test("no changed files turns nothing on", () => {
    const { code, areas, stderr } = run(full, { files: [] });
    expect(code).toBe(0);
    expect(areas).toEqual([]);
    expect(stderr).toContain("0 changed file(s). Touched: nothing.");
  });

  test("says how many paths git quoted", () => {
    const { stderr } = run(full, { files: ["README.md", '"docs/a\\"b.md"'] });
    expect(stderr).toContain("2 changed file(s). git quoted 1 of them, so every area runs.");
  });

  test("areas whose code does not exist yet stay off, even for a CI change", () => {
    const { areas } = run(scratch(), { files: [".github/workflows/ci.yml", "app/src/App.tsx", "docs/site/astro.config.mjs"] });
    expect(areas).toEqual(["contracts", "typescript", "ci"]);
  });

  test("writes GITHUB_OUTPUT and a step summary", () => {
    const dir = scratch({ "app/package.json": "{}\n" });
    const output = join(dir, "out.txt");
    const summary = join(dir, "summary.md");
    run(dir, { files: ["app/src/main.tsx"], env: { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } });
    expect(readFileSync(output, "utf8")).toBe("contracts=false\ntypescript=true\napp=true\ndocs=false\nci=false\n");
    expect(readFileSync(summary, "utf8")).toContain("| app | true |");
  });
});

describe("diffing commits", () => {
  // main: base -> mainline (touches contracts/). pr branches off base and touches packages/ only.
  const { dir, head: base } = repo();
  const mainline = commit(dir, { "contracts/src/A.sol": "a\n" });
  git(dir, "checkout", "-q", "-b", "pr", base);
  const pr = commit(dir, { "packages/sdk/src/a.ts": "a\n" });

  test("a push diffs before..after", () => {
    expect(run(dir, { env: { EVENT: "push", BASE: base, HEAD: mainline } }).areas).toEqual(["contracts"]);
  });

  test("a pull request diffs from the merge base, so newer commits on main do not count", () => {
    expect(run(dir, { env: { EVENT: "pull_request", BASE: mainline, HEAD: pr } }).areas).toEqual(["typescript"]);
  });

  test.each([
    ["a new branch (zero before)", { EVENT: "push", BASE: "0000000000000000000000000000000000000000", HEAD: pr }],
    ["an unknown before commit (force push)", { EVENT: "push", BASE: "1234567890123456789012345678901234567890", HEAD: pr }],
    ["a missing base", { EVENT: "pull_request", HEAD: pr }],
    ["another event", { EVENT: "workflow_dispatch", BASE: base, HEAD: pr }],
  ])("%s runs every area that exists", (_, env) => {
    const { code, areas, stderr } = run(dir, { env });
    expect(code).toBe(0);
    expect(areas).toEqual(["contracts", "typescript", "ci"]);
    expect(stderr).toContain("No usable diff");
  });

  // macOS ships bash 3.2 as /bin/bash, and the header promises it works there. CI's bash is 5.
  test.skipIf(!existsSync("/bin/bash"))("/bin/bash gives the same answers", () => {
    const full = scratch(MARKERS);
    for (const opts of [
      { files: ["packages/sdk/src/math.ts", "contracts/test/vectors/math.json", "scripts/hooks/pre-push", "README.md"] },
      { files: ["README.md", '"docs/a\\"b.md"'] },
      { files: [] },
    ])
      expect(run(full, { ...opts, bash: "/bin/bash" })).toEqual(run(full, opts));
    for (const env of [
      { EVENT: "pull_request", BASE: mainline, HEAD: pr },
      { EVENT: "push", BASE: ZERO_SHA, HEAD: pr },
    ])
      expect(run(dir, { env, bash: "/bin/bash" })).toEqual(run(dir, { env }));
  });
});

describe("diffing paths git would quote", () => {
  // CI's git runs with core.quotePath=true (the default), which C-quotes every non-ASCII path. The repo already
  // has one: the spec PDF.
  const { dir, head: base } = repo();
  const accented = commit(dir, { "contracts/test/fixtures/préc.json": "{}\n" });
  const odd = commit(dir, { 'docs/a"b.md': "x\n" });

  test("a non-ASCII path comes out raw, so it is classified as usual", () => {
    const { areas, stderr } = run(dir, { env: { EVENT: "push", BASE: base, HEAD: accented } });
    expect(areas).toEqual(["contracts", "typescript"]);
    expect(stderr).toContain("1 changed file(s). Touched: contracts typescript.");
  });

  test("a path git still quotes (a double quote here) runs every area that exists", () => {
    const { areas, stderr } = run(dir, { env: { EVENT: "push", BASE: accented, HEAD: odd } });
    expect(areas).toEqual(["contracts", "typescript", "ci"]);
    expect(stderr).toContain("git quoted 1 of them");
  });
});

const ZERO_SHA = "0".repeat(40);
