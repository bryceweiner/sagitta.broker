// Invariants of .github/workflows/ci.yml that hold the CI design together. actionlint (the ci-lint job)
// checks the syntax and expressions; this checks the choices: triggers, pins, path filters, runners,
// and versions that must agree with the rest of the repo.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TOP = join(import.meta.dir, "..", "..");
const read = (file: string) => readFileSync(join(TOP, file), "utf8");

interface Step {
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
}
interface Job {
  "runs-on": string;
  needs?: string | string[];
  if?: string;
  "timeout-minutes"?: number;
  outputs?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, { branches?: string[] } | null>;
  concurrency: { group: string; "cancel-in-progress": boolean | string };
  permissions: Record<string, string>;
  env: Record<string, string>;
  jobs: Record<string, Job>;
}

const raw = read(".github/workflows/ci.yml");
const workflow = Bun.YAML.parse(raw) as Workflow;
const jobs = Object.entries(workflow.jobs);

/** The areas changes.sh prints, from its AREAS line. */
const areas = (/^AREAS="([^"]+)"$/m.exec(read(".github/scripts/changes.sh"))?.[1] ?? "").split(" ");

describe("ci.yml", () => {
  test("runs on pull requests and on pushes to main only", () => {
    expect(workflow.on).toEqual({ pull_request: null, push: { branches: ["main"] } });
  });

  // changes.sh diffs a push against github.event.before only. If a later push cancelled a push's run, or replaced it
  // while it was pending (GitHub does that within one group even without cancel-in-progress), that push's areas would
  // never be checked on main. A pull request's run diffs the whole pull request, so cancelling an older one is safe.
  test("a newer push cancels a pull request's run, but every push to main runs in a group of its own", () => {
    expect(workflow.concurrency).toEqual({
      group: "ci-${{ github.event.pull_request.number || github.sha }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
  });

  test("the token can only read", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    for (const [, job] of jobs) expect(job).not.toHaveProperty("permissions");
  });

  test("every action is pinned to a full commit sha, with its version in a comment", () => {
    const uses = [...raw.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)];
    expect(uses.length).toBeGreaterThan(0);
    for (const [, ref, rest] of uses) {
      expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      expect(rest).toMatch(/^\s+# v\d+\.\d+\.\d+$/);
    }
  });

  test("the same action is pinned to the same sha everywhere", () => {
    const pins = new Map<string, Set<string>>();
    for (const [, action, sha] of raw.matchAll(/uses:\s*([\w.-]+\/[\w.-]+)@([0-9a-f]{40})/g))
      pins.set(action!, (pins.get(action!) ?? new Set()).add(sha!));
    for (const [action, shas] of pins) expect({ action, shas: shas.size }).toEqual({ action, shas: 1 });
  });

  test("checkouts never keep the token in .git/config", () => {
    for (const [, job] of jobs)
      for (const step of job.steps.filter((s) => s.uses?.startsWith("actions/checkout@")))
        expect(step.with?.["persist-credentials"]).toBe(false);
  });

  test("the changes job exposes exactly the areas changes.sh prints", () => {
    expect(areas.length).toBeGreaterThan(0);
    const outputs = workflow.jobs.changes?.outputs ?? {};
    expect(Object.keys(outputs).sort()).toEqual([...areas].sort());
    for (const [name, value] of Object.entries(outputs)) expect(value).toBe(`\${{ steps.areas.outputs.${name} }}`);
  });

  test("every other job waits for changes and runs only for areas it knows", () => {
    const used = new Set<string>();
    for (const [name, job] of jobs) {
      if (name === "changes") continue;
      expect({ name, needs: job.needs }).toEqual({ name, needs: "changes" });
      expect(job.if ?? "").toMatch(/needs\.changes\.outputs\.\w+ == 'true'/);
      for (const [, area] of JSON.stringify(job).matchAll(/needs\.changes\.outputs\.(\w+)/g)) {
        expect(areas).toContain(area!);
        used.add(area!);
      }
    }
    expect([...used].sort()).toEqual([...areas].sort());
  });

  test("every job has a timeout, within ubuntu-slim's 15-minute cap where it runs there", () => {
    for (const [name, job] of jobs) {
      const limit = job["runs-on"] === "ubuntu-slim" ? 15 : 30;
      expect({ name, ok: (job["timeout-minutes"] ?? Infinity) <= limit }).toEqual({ name, ok: true });
    }
  });

  test("light jobs run on ubuntu-slim; only the contracts job needs ubuntu-latest", () => {
    const runners = Object.fromEntries(jobs.map(([name, job]) => [name, job["runs-on"]]));
    expect(Object.entries(runners).filter(([, r]) => r !== "ubuntu-slim")).toEqual([["contracts", "ubuntu-latest"]]);
  });

  test("the pinned versions agree with the repo", () => {
    const solc = /^solc_version\s*=\s*"([^"]+)"/m.exec(read("contracts/foundry.toml"))?.[1];
    expect(workflow.env.SOLC_VERSION).toBe(solc!);
    const root = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
    expect(workflow.env.BUN_VERSION).toBe(root.devDependencies["@types/bun"]!);
    expect(workflow.env.FOUNDRY_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(workflow.env.SLITHER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("the contracts job uses the ci profile, sizes only src/, and lints last", () => {
    const job = workflow.jobs.contracts as Job & { env?: Record<string, string> };
    expect(job.env?.FOUNDRY_PROFILE).toBe("ci");
    expect(job.steps.map((s) => s.run).slice(-7)).toEqual([
      "forge fmt --check",
      "bash ../.github/scripts/sizes.sh", // Elysium's caps and the facets' 1 KB margin (sizes.test.ts)
      "bun ../packages/sdk/scripts/gen-abis.ts --check", // the SDK's committed ABIs, from the out/ sizes.sh built
      "bash ../.github/scripts/layouts.sh", // the Market's facets and its monolith share one layout (layouts.test.ts)
      "bash ../.github/scripts/warnings.sh", // solc warnings in our code, past solady's 256 (warnings.test.ts)
      "forge test -vvv",
      "forge lint -D warnings", // last: an earlier lint can make forge test skip suites (contracts/test/README.md)
    ]);
    const toml = read("contracts/foundry.toml");
    expect(toml).toMatch(/\[profile\.ci\.fuzz\]\nruns = 1_000\n/);
    // Without this, -D warnings fails on solc warnings inside solady.
    expect(toml).toMatch(/\[profile\.ci\]\nignored_warnings_from = \["dependencies"\]\n/);
    // ...and on solc's "more than 256 warnings" (4591), which has no source file; the defaults stay.
    expect(toml).toMatch(
      /^ignored_error_codes = \["license", "code-size", "init-code-size", "transient-storage", "too-many-warnings"\]$/m,
    );
  });

  test("the contracts job checks the SDK's ABIs with the pinned Bun, after the build", () => {
    const steps = workflow.jobs.contracts!.steps;
    const bun = steps.findIndex((s) => s.uses?.startsWith("oven-sh/setup-bun@"));
    const check = steps.findIndex((s) => s.run === "bun ../packages/sdk/scripts/gen-abis.ts --check");
    const sizes = steps.findIndex((s) => s.run === "bash ../.github/scripts/sizes.sh");
    expect(bun).toBeGreaterThan(-1);
    expect(steps[bun]!.with?.["bun-version"]).toBe("${{ env.BUN_VERSION }}");
    expect(check).toBeGreaterThan(sizes);
    expect(sizes).toBeGreaterThan(bun);
    // the script runs without `bun install`: it imports Node built-ins only
    const script = read("packages/sdk/scripts/gen-abis.ts");
    expect([...script.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]).every((m) => m!.startsWith("node:"))).toBe(true);
  });

  // The Market's split (docs/decisions.md): its facets share each clone's storage, so their layouts must agree with
  // MarketCore's and the unsplit monolith's, and the router must have none; forge inspect reads them from artifacts.
  test("the layout step compares MarketCore, the four facets and the monolith, and the router declares none", () => {
    const script = read(".github/scripts/layouts.sh");
    expect(script).toMatch(/^SAME=\(MarketCore MarketExec MarketCommit MarketSettle MarketMisc MarketMonolith\)$/m);
    expect(script).toMatch(/^EMPTY=\(Market\)$/m);
    expect(script).toMatch(/^set -euo pipefail$/m);
    const steps = workflow.jobs.contracts!.steps.map((s) => s.run);
    expect(steps.indexOf("bash ../.github/scripts/layouts.sh")).toBeGreaterThan(steps.indexOf("bash ../.github/scripts/sizes.sh"));
    // every artifact carries its layout, or forge inspect fails on a cached one
    expect(read("contracts/foundry.toml")).toMatch(/^extra_output = \["storageLayout"\]$/m);
  });

  test("the size step holds src/ to Elysium's caps, EIP-170's and EIP-3860's, and the facets to a 1 KB margin", () => {
    const script = read(".github/scripts/sizes.sh");
    expect(script).toMatch(/^RUNTIME_CAP=24576$/m);
    expect(script).toMatch(/^INITCODE_CAP=49152$/m);
    expect(script).toMatch(/^FACET_SPARE=1024$/m);
    expect(script).toMatch(/^FACETS=\(MarketExec MarketCommit MarketSettle MarketMisc\)$/m);
    expect(script).toContain("SKIP=(--skip './test/**' './script/**')");
    expect(script).toMatch(/^set -euo pipefail$/m);
    // the contracts job runs from contracts/, so the script is one level up
    expect(workflow.jobs.contracts?.steps.some((s) => s.run === "bash ../.github/scripts/sizes.sh")).toBe(true);
    // and foundry.toml's code size limit stays above the caps, for test harnesses and mocks only
    expect(read("contracts/foundry.toml")).toMatch(/^code_size_limit = 98_304$/m);
  });
});
