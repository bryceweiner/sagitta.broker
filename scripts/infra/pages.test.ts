// infra/pages/deploy.sh, run against a throwaway repository whose builds and guards are stand-ins, with a fake wrangler
// that records how it was called and a fake curl that answers for Cloudflare's API and the staging names. Nothing
// reaches Cloudflare. The real builds and guards are tested where they live
// (app/scripts/check-build.test.ts, docs/site/scripts/*.test.ts, packages/config's deployments test).
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const DEPLOY = join(REPO, "infra/pages/deploy.sh");
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "sagitta-pages-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "tok_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const GIT = ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
const BASE_ENV = { PATH: process.env.PATH ?? "", HOME: tmp, TMPDIR: tmp, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

let n = 0;
function write(root: string, files: Record<string, string>) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
}
function sh(cmd: string[], cwd: string, env: Record<string, string> = BASE_ENV) {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** A build that writes its environment into index.html; a guard that fails when GUARD_FAILS is in the tree. */
const build = (out: string) =>
  `await Bun.write("${out}/index.html", JSON.stringify({ data: process.env.SAGITTA_DATA ?? null, api: process.env.SAGITTA_API ?? null, reown: process.env.REOWN_PROJECT_ID ?? null, marker: await Bun.file("MARK").text() }));\n` +
  `if (await Bun.file("public/_routes.json").exists()) await Bun.write("${out}/_routes.json", Bun.file("public/_routes.json"));\n`;
const GUARD = `import { existsSync } from "node:fs";\nconst root = new URL("${"../".repeat(2)}", import.meta.url).pathname;\nif (existsSync(root + "GUARD_FAILS")) { console.error("guard: failed"); process.exit(1); }\nconsole.log("guard: " + process.argv.slice(2).join(" "));\n`;

/** A fresh repository with stand-in app and docs builds, committed. */
function fixture(extra: Record<string, string> = {}): string {
  const repo = join(tmp, `repo-${n++}`);
  write(repo, {
    "package.json": JSON.stringify({ name: "fx", private: true, workspaces: ["app", "docs/site"] }),
    "app/package.json": JSON.stringify({ name: "fx-app", private: true, scripts: { build: "bun build.ts", "build:staging": "bun build-staging.ts" } }),
    "app/build.ts": build("dist"),
    "app/build-staging.ts": build("dist-staging"),
    "app/MARK": "committed",
    "app/scripts/check-build.ts": GUARD,
    // the Pages Function and its routes, which deploy with the app (wrangler compiles ./functions where it runs)
    "app/functions/_middleware.ts": "export const onRequest = (ctx: { next(): Promise<Response> }) => ctx.next();\n",
    "app/public/_routes.json": JSON.stringify({ version: 1, include: ["/"], exclude: [] }),
    "docs/site/package.json": JSON.stringify({ name: "fx-docs", private: true, scripts: { build: "bun build.ts", "build:staging": "bun build-staging.ts" } }),
    "docs/site/build.ts": build("dist"),
    "docs/site/build-staging.ts": build("dist-staging"),
    "docs/site/MARK": "docs",
    "docs/site/scripts/check-links.ts": GUARD.replace("../../", "../../../"),
    "docs/site/scripts/check-cards.ts": GUARD.replace("../../", "../../../"),
    "docs/site/scripts/check-shipping.ts": GUARD.replace("../../", "../../../"),
    "packages/config/scripts/no-testnet.ts": GUARD.replace("../../", "../../../"),
    ".env.fixture": "",
    ...extra,
  });
  mkdirSync(join(repo, "infra/pages"), { recursive: true });
  copyFileSync(DEPLOY, join(repo, "infra/pages/deploy.sh"));
  chmodSync(join(repo, "infra/pages/deploy.sh"), 0o755);
  copyFileSync(join(REPO, "infra/pages/package.json"), join(repo, "infra/pages/package.json"));
  for (const c of [["git", "init", "-q"], ["bun", "install"], ["git", "add", "-A"], [...GIT, "commit", "-q", "-m", "fixture commit"]]) {
    const r = sh(c, repo);
    if (r.code !== 0) throw new Error(`${c.join(" ")}: ${r.err}`);
  }
  return repo;
}

/** A fake wrangler: records argv, cwd and which Cloudflare names it got, then echoes both values (to test the scrub). */
const FAKE = join(tmp, "fake-wrangler.ts");
writeFileSync(
  FAKE,
  `const rec = { argv: process.argv.slice(2), cwd: process.cwd(), functions: await Bun.file("functions/_middleware.ts").exists(), env: { account: process.env.CLOUDFLARE_ACCOUNT_ID ?? null, token: process.env.CLOUDFLARE_API_TOKEN ?? null, metrics: process.env.WRANGLER_SEND_METRICS ?? null, log: process.env.WRANGLER_LOG_PATH ?? null }, dotenv: await Bun.file(".env").exists(), out: await Bun.file(process.argv[4] + "/index.html").text() };
await Bun.write(process.env.FAKE_RECORD, JSON.stringify(rec));
console.log("uploading as " + rec.env.account + " with " + rec.env.token);
console.error("A request to the Cloudflare API (/accounts/" + rec.env.account + "/pages/projects) failed? no, fine");
const project = rec.argv[rec.argv.indexOf("--project-name") + 1], branch = rec.argv[rec.argv.indexOf("--branch") + 1];
const host = project + "-x1y.pages.dev"; // Cloudflare suffixes a taken name, as it did for the real project
console.log("✨ Deployment complete! Take a peek over at https://0a1b2c3d." + host);
if (branch !== "release") console.log("✨ Deployment alias URL: https://" + branch + "." + host);
`,
);

/**
 * A fake curl: the Cloudflare API (its URL and token from the config on stdin, `-K -`) answers FAKE_PROJECT, by default
 * a project whose production branch is release; any other URL answers `-w`'s "<status> <redirect>" from FAKE_ACCESS
 * by host, by default Access's redirect. Every call is logged to FAKE_CURL_LOG.
 */
const FAKE_CURL = join(tmp, "fake-curl");
writeFileSync(
  FAKE_CURL,
  `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
let url = argv[argv.length - 1], auth = null;
if (argv.includes("-K")) {
  const config = await Bun.stdin.text();
  url = /^url = "([^"]+)"$/m.exec(config)?.[1] ?? "";
  auth = /^header = "Authorization: Bearer ([^"]+)"$/m.exec(config)?.[1] ?? null;
}
appendFileSync(process.env.FAKE_CURL_LOG, JSON.stringify({ argv, url, auth }) + "\\n");
if (url.startsWith("https://api.cloudflare.com/")) {
  const name = url.split("/").pop();
  console.log(process.env.FAKE_PROJECT ?? JSON.stringify({ success: true, result: { name, production_branch: "release", subdomain: name + "-x1y.pages.dev" } }));
} else {
  const answers = JSON.parse(process.env.FAKE_ACCESS ?? "{}");
  process.stdout.write(answers[new URL(url).host] ?? answers["*"] ?? "302 https://sagitta.cloudflareaccess.com/cdn-cgi/access/login/x");
}
`,
);
chmodSync(FAKE_CURL, 0o755);

type Curl = { argv: string[]; url: string; auth: string | null };
type Run = { code: number; out: string; err: string; curl: Curl[]; rec: null | { argv: string[]; cwd: string; functions: boolean; env: Record<string, string | null>; dotenv: boolean; out: string } };
/** Runs deploy.sh with --apply unless the test asks for a dry run (--dry-run) or for no flag at all (`bare`). */
function deploy(repo: string, args: string[], env: Record<string, string> = {}, o: { bare?: boolean } = {}): Run {
  const record = join(tmp, `record-${n++}.json`);
  const curlLog = join(tmp, `curl-${n++}.jsonl`);
  appendFileSync(curlLog, "");
  const flags = o.bare || args.includes("--dry-run") ? args : [...args, "--apply"];
  const r = sh(["bash", "infra/pages/deploy.sh", ...flags], repo, { ...BASE_ENV, WRANGLER: FAKE, CURL: FAKE_CURL, FAKE_CURL_LOG: curlLog, FAKE_RECORD: record, SAGITTA_ENV_FILE: join(repo, ".env.fixture"), ...env });
  const curl = readFileSync(curlLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Curl);
  return { ...r, curl, rec: existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null };
}
const ACCESS = "302 https://sagitta.cloudflareaccess.com/cdn-cgi/access/login/staging.sagitta.broker";
const CF = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN };
const stages = () => readdirSync(tmp).filter((f) => f.startsWith("sagitta-pages."));

describe("infra/pages/deploy.sh", () => {
  const repo = fixture();
  const head = sh(["git", "rev-parse", "HEAD"], repo).out.trim();

  test("ely-staging: builds the commit, guards it, and uploads app/dist-staging with app/functions to sagitta-ely's staging branch", () => {
    const r = deploy(repo, ["ely-staging"], CF);
    expect(r.code, r.err).toBe(0);
    // wrangler runs in app/, so it compiles app/functions (./functions there) and uploads dist-staging beside it
    expect(r.rec!.argv).toEqual(["pages", "deploy", "dist-staging", "--project-name", "sagitta-ely", "--branch", "staging", "--commit-message", "fixture commit", "--commit-dirty=false", "--commit-hash", head]);
    expect(r.rec!.cwd).toEndWith("/app");
    expect(r.rec!.functions).toBe(true);
    // the checkout's guard, then the shipped commit's (both stand-ins print the same line)
    expect(r.out.split("guard: staging app/dist-staging")).toHaveLength(3);
    // the staging build keeps its own defaults: nothing from the caller's shell picks its data source or API
    expect(JSON.parse(r.rec!.out)).toEqual({ data: null, api: null, reown: "", marker: "committed" });
  });

  test("wrangler gets the values through its environment only, from a directory with no .env, and prints neither", () => {
    const r = deploy(repo, ["ely-staging"], { ...CF, SAGITTA_API: "https://elsewhere.example", SAGITTA_DATA: "mock" });
    expect(r.code, r.err).toBe(0);
    expect(r.rec!.env).toMatchObject({ account: ACCOUNT, token: TOKEN, metrics: "false" });
    expect(r.rec!.argv.join(" ")).not.toContain(TOKEN);
    expect(r.rec!.argv.join(" ")).not.toContain(ACCOUNT);
    expect(r.rec!.dotenv).toBe(false);
    expect(r.rec!.cwd).not.toBe(repo);
    // wrangler's log stays in the temporary directory, one level above the app it runs in
    const stage = r.rec!.cwd.replace(/\/app$/, "");
    expect(r.rec!.env.log!.startsWith(stage.replace(/^\/private/, "")) || r.rec!.env.log!.startsWith(stage)).toBe(true);
    expect(JSON.parse(r.rec!.out).api).toBeNull();
    for (const text of [r.out, r.err]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(ACCOUNT);
    }
    expect(r.out).toContain("uploading as [redacted] with [redacted]");
    expect(stages()).toEqual([]); // the build directory and wrangler's log are gone
  });

  test("the values may come from the .env file instead, read for those names only", () => {
    writeFileSync(join(repo, ".env.fixture"), `OTHER=x\nCLOUDFLARE_ACCOUNT_ID="${ACCOUNT}"\nCLOUDFLARE_API_TOKEN=${TOKEN}\nREOWN_PROJECT_ID=abc123\n`);
    const r = deploy(repo, ["ely-staging"]);
    writeFileSync(join(repo, ".env.fixture"), "");
    expect(r.code, r.err).toBe(0);
    expect(r.rec!.env).toMatchObject({ account: ACCOUNT, token: TOKEN });
    expect(JSON.parse(r.rec!.out).reown).toBe("abc123");
  });

  test("a dry run builds and guards, prints the checks and the command, and needs no Cloudflare value or request", () => {
    const r = deploy(repo, ["ely-staging", "--dry-run"]);
    expect(r.code, r.err).toBe(0);
    expect(r.rec).toBeNull();
    expect(r.curl).toEqual([]);
    expect(r.out).toContain("guard: staging app/dist-staging");
    expect(r.out).toContain("would check that sagitta-ely's production branch is release");
    expect(r.out).toContain("would check that https://staging.sagitta.broker/ answers Cloudflare Access without a login");
    expect(r.out).toContain("would check that https://staging.<sagitta-ely's pages.dev host, from the API>/ answers Cloudflare Access without a login");
    expect(r.out).toContain("dry run; would run from the build directory, app: wrangler pages deploy dist-staging --project-name sagitta-ely --branch staging");
  });

  test("ely-staging: the project and both names are checked before the upload, the deployment's own URLs after it", () => {
    const r = deploy(repo, ["ely-staging"], CF);
    expect(r.code, r.err).toBe(0);
    const [api, ...probes] = r.curl;
    expect(api!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/pages/projects/sagitta-ely`);
    expect(api!.auth).toBe(TOKEN);
    for (const c of r.curl) {
      expect(c.argv.join(" ")).not.toContain(TOKEN);
      expect(c.argv.join(" ")).not.toContain(ACCOUNT);
    }
    expect(probes.map((c) => c.url)).toEqual(["https://staging.sagitta.broker/", "https://staging.sagitta-ely-x1y.pages.dev/", "https://0a1b2c3d.sagitta-ely-x1y.pages.dev/", "https://staging.sagitta-ely-x1y.pages.dev/"]);
    // the probes carry no credentials at all
    for (const c of probes) expect(c.auth).toBeNull();
    for (const text of [r.out, r.err]) expect(text).not.toContain(TOKEN);
  });

  test("a staging name that answers without Access stops the upload; 401 and 403 count as Access", () => {
    for (const [answers, uploads] of [
      [{ "staging.sagitta.broker": "200 " }, false],
      [{ "staging.sagitta-ely-x1y.pages.dev": "200 " }, false],
      [{ "staging.sagitta.broker": "302 https://evil.example/cdn-cgi/access/login" }, false],
      [{ "staging.sagitta.broker": "404 " }, false],
      [{ "staging.sagitta.broker": "000 " }, false],
      [{ "staging.sagitta.broker": "401 ", "*": "403 " }, true],
      [{ "*": ACCESS }, true],
    ] as const) {
      const r = deploy(repo, ["ely-staging"], { ...CF, FAKE_ACCESS: JSON.stringify(answers) });
      expect(r.code, JSON.stringify(answers)).toBe(uploads ? 0 : 1);
      expect(r.rec !== null, JSON.stringify(answers)).toBe(uploads);
      if (!uploads) expect(r.err).toContain("is not behind Cloudflare Access");
      if (!uploads) expect(r.err).toContain("nothing was uploaded");
    }
  });

  test("a deployment URL that answers without Access after the upload fails the run and says to delete it", () => {
    const r = deploy(repo, ["ely-staging"], { ...CF, FAKE_ACCESS: JSON.stringify({ "0a1b2c3d.sagitta-ely-x1y.pages.dev": "200 ", "*": ACCESS }) });
    expect(r.code).toBe(1);
    expect(r.rec).not.toBeNull();
    expect(r.err).toContain("https://0a1b2c3d.sagitta-ely-x1y.pages.dev/ answers 200 without a login");
    expect(r.err).toContain("Delete it now");
  });

  test("a project whose production branch is not release, or that Cloudflare does not return, gets nothing", () => {
    const projects = [
      JSON.stringify({ success: true, result: { name: "sagitta-ely", production_branch: "staging", subdomain: "sagitta-ely-x1y.pages.dev" } }),
      JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }),
      JSON.stringify({ success: true, result: { name: "other", production_branch: "release", subdomain: "other-x1y.pages.dev" } }),
      "not json",
      // its pages.dev host is what the Access checks probe, so a missing or foreign one stops everything
      JSON.stringify({ success: true, result: { name: "sagitta-ely", production_branch: "release" } }),
      JSON.stringify({ success: true, result: { name: "sagitta-ely", production_branch: "release", subdomain: "sagitta.example.com" } }),
    ];
    for (const [i, project] of projects.entries()) {
      for (const args of [["ely-staging"], ["ely-docs"]]) {
        const r = deploy(repo, args, { ...CF, FAKE_PROJECT: project });
        expect(r.code, `${i} ${args[0]}`).toBe(1);
        expect(r.rec, `${i} ${args[0]}`).toBeNull();
        expect(r.err).toContain("nothing was uploaded");
      }
    }
    expect(deploy(repo, ["ely-staging"], { ...CF, FAKE_PROJECT: projects[0]! }).err).toContain("production branch is 'staging', not release");
  });

  test("nothing is uploaded without both values", () => {
    const envs: Record<string, string>[] = [{ CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, { CLOUDFLARE_API_TOKEN: TOKEN }, { ...CF, CLOUDFLARE_ACCOUNT_ID: "nope" }];
    for (const env of envs) {
      const r = deploy(repo, ["ely-staging"], env);
      expect(r.code).toBe(1);
      expect(r.rec).toBeNull();
      expect(r.err).toMatch(/CLOUDFLARE_(ACCOUNT_ID|API_TOKEN) is not set/);
    }
  });

  test("the Robinhood Chain line's targets are refused on this line: nothing is built or uploaded, nothing asks Cloudflare", () => {
    for (const args of [["staging"], ["docs", "--owner-approved"], ["app", "--owner-approved"], ["staging", "--dry-run"]]) {
      const r = deploy(repo, args, CF);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err).toContain("is the Robinhood Chain line's");
      expect(r.rec).toBeNull();
      expect(r.curl).toEqual([]);
      expect(r.out).not.toContain("guard:");
    }
  });

  test("ely-docs-release: the docs' production build to the Elysium docs project's release branch, only with --owner-approved", () => {
    const refused = deploy(repo, ["ely-docs-release"], CF);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--owner-approved");
    expect(refused.rec).toBeNull();
    const docs = deploy(repo, ["ely-docs-release", "--owner-approved"], CF);
    expect(docs.code, docs.err).toBe(0);
    expect(docs.rec!.argv.slice(0, 7)).toEqual(["pages", "deploy", "dist", "--project-name", "sagitta-ely-docs", "--branch", "release"]);
    expect(docs.rec!.cwd).toEndWith("/docs/site");
    expect(docs.out.split("guard: dist").length - 1).toBe(8); // links, cards, shipping, no-testnet: the checkout's, then the shipped commit's
    // a production branch: no Access check on a staging alias
    expect(docs.curl.slice(1)).toEqual([]);
  });

  test("dry by default: without --apply nothing is uploaded and nothing asks Cloudflare", () => {
    for (const t of ["ely-staging", "ely-docs"]) {
      const r = deploy(repo, [t], CF, { bare: true });
      expect(r.code, r.err).toBe(0);
      expect(r.rec).toBeNull();
      expect(r.curl).toEqual([]);
      expect(r.out).toContain("nothing was uploaded: run again with --apply to upload");
    }
    // --dry-run beside --apply still only prints
    const both = deploy(repo, ["ely-staging", "--dry-run", "--apply"], CF, { bare: true });
    expect(both.rec).toBeNull();
    expect(both.curl).toEqual([]);
  });

  test("ely-staging: the app's staging build to the Elysium project's staging branch, both staging names behind Access", () => {
    const r = deploy(repo, ["ely-staging"], CF);
    expect(r.code, r.err).toBe(0);
    expect(r.rec!.argv).toEqual(["pages", "deploy", "dist-staging", "--project-name", "sagitta-ely", "--branch", "staging", "--commit-message", "fixture commit", "--commit-dirty=false", "--commit-hash", head]);
    expect(r.rec!.cwd).toEndWith("/app");
    expect(r.rec!.functions).toBe(true);
    expect(r.out.split("guard: staging app/dist-staging")).toHaveLength(3);
    const [api, ...probes] = r.curl;
    expect(api!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/pages/projects/sagitta-ely`);
    expect(probes.map((c) => c.url)).toEqual(["https://staging.sagitta.broker/", "https://staging.sagitta-ely-x1y.pages.dev/", "https://0a1b2c3d.sagitta-ely-x1y.pages.dev/", "https://staging.sagitta-ely-x1y.pages.dev/"]);
    // the Robinhood Chain line's project is never asked about
    expect(r.curl.some((c) => c.url.endsWith("/pages/projects/sagitta"))).toBe(false);
    // a staging name without Access stops it before the upload
    const open = deploy(repo, ["ely-staging"], { ...CF, FAKE_ACCESS: JSON.stringify({ "staging.sagitta.broker": "200 " }) });
    expect(open.code).toBe(1);
    expect(open.rec).toBeNull();
  });

  test("ely-docs: the docs' staging build to the Elysium docs project's staging branch, its pages.dev alias behind Access", () => {
    const r = deploy(repo, ["ely-docs"], CF);
    expect(r.code, r.err).toBe(0);
    expect(r.rec!.argv.slice(0, 7)).toEqual(["pages", "deploy", "dist-staging", "--project-name", "sagitta-ely-docs", "--branch", "staging"]);
    expect(r.rec!.cwd).toEndWith("/docs/site");
    expect(r.out.split("guard: dist-staging").length - 1).toBe(4); // links and cards: the checkout's, then the shipped commit's
    const probes = r.curl.slice(1).map((c) => c.url);
    expect(probes[0]).toBe("https://staging.sagitta-ely-docs-x1y.pages.dev/");
    expect(probes).not.toContain("https://staging.sagitta.broker/");
    const dry = deploy(repo, ["ely-docs", "--dry-run"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("would run from the build directory, docs/site: wrangler pages deploy dist-staging --project-name sagitta-ely-docs --branch staging");
  });

  test("an uncommitted edit is never shipped", () => {
    writeFileSync(join(repo, "app/MARK"), "edited, not committed");
    const r = deploy(repo, ["ely-staging"], CF);
    sh(["git", "checkout", "--", "app/MARK"], repo);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("uncommitted changes are not deployed");
    expect(JSON.parse(r.rec!.out).marker).toBe("committed");
  });

  test("a tree builds only as a dry run; an unknown target or flag is refused", () => {
    const tree = sh(["git", "rev-parse", "HEAD^{tree}"], repo).out.trim();
    expect(deploy(repo, ["ely-staging", "--rev", tree], CF).err).toContain("only a dry run builds one");
    expect(deploy(repo, ["ely-staging", "--rev", tree, "--dry-run"]).code).toBe(0);
    expect(deploy(repo, ["production"], CF).code).toBe(64);
    expect(deploy(repo, ["ely-staging", "--force"], CF).code).toBe(64);
    expect(deploy(repo, ["ely-staging", "--rev", "no-such-rev"], CF).err).toContain("is not a commit or tree");
  });
});

describe("the checkout's guard", () => {
  test("runs too, so an older --rev cannot ship past a guard the checkout has since made stricter", () => {
    const repo = fixture();
    const old = sh(["git", "rev-parse", "HEAD"], repo).out.trim();
    writeFileSync(join(repo, "app/scripts/check-build.ts"), 'console.error("guard: stricter now"); process.exit(1);\n');
    for (const c of [["git", "add", "-A"], [...GIT, "commit", "-q", "-m", "a stricter guard"]]) sh(c, repo);
    const r = deploy(repo, ["ely-staging", "--rev", old], CF);
    expect(r.code).toBe(1);
    expect(r.err).toContain("guard: stricter now");
    expect(r.err).toContain("failed its guard; nothing was uploaded");
    expect(r.rec).toBeNull();
    // a dry run refuses it the same way
    expect(deploy(repo, ["ely-staging", "--rev", old, "--dry-run"]).code).toBe(1);
  });
});

describe("a failing guard", () => {
  test("stops the upload", () => {
    const repo = fixture({ GUARD_FAILS: "1" });
    for (const args of [["ely-staging"], ["ely-docs"]]) {
      const r = deploy(repo, args, CF);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err).toContain("failed its guard; nothing was uploaded");
      expect(r.rec).toBeNull();
    }
  });

  test("a build that writes no index.html is refused", () => {
    const repo = fixture({ "app/build-staging.ts": "console.log('nothing');\n" });
    const r = deploy(repo, ["ely-staging"], CF);
    expect(r.code).toBe(1);
    expect(r.err).toContain("wrote no app/dist-staging/index.html");
    expect(r.rec).toBeNull();
  });

  test("an app without its Pages Function or its _routes.json is refused: its pages would unfurl without their cards", () => {
    for (const [name, files] of [
      ["no Function", { "app/functions/_middleware.ts": null }],
      ["no routes", { "app/public/_routes.json": null }],
    ] as const) {
      const repo = fixture();
      for (const f of Object.keys(files)) sh(["git", "rm", "-q", f], repo);
      sh([...GIT, "commit", "-q", "-m", name], repo);
      const r = deploy(repo, ["ely-staging"], CF);
      expect(r.code, name).toBe(1);
      expect(r.err).toContain("would ship without their link previews");
      expect(r.rec).toBeNull();
    }
  });
});
