// The app builds, built for real into temporary directories: the staging build carries every staging marker, the
// production build carries none and no mock board, and the mock board's dev build carries all of its own markers and
// passes neither check. Plus the checker itself on hand-made directories. The staging build needs the Elysium testnet's
// record (99801.json) deployed: until the staging deploy writes it, the tests that build staging wait for it.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getAddress } from "viem";
import { scanDir } from "../../packages/config/scripts/no-testnet";
import { OTHER_WORDS as COPY_OTHER_WORDS } from "@sagitta/copy";
import { parseElysiumDeployment } from "@sagitta/config/deployments";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET, elysiumTestnetMarkers } from "@sagitta/config/elysium-testnet";
import {
  APPKIT_ORIGINS,
  contentSecurityPolicy,
  cspMeta,
  headersFile,
  MAINNET_RECORD_PATH,
  mainnetRecordProblems,
  MOCK_HOUSE_ENV,
  MOCK_MARKERS,
  mockHouseRecord,
  NETWORK_RPCS,
  PENDING_MAINNET_ENV,
  PREVIEW_META,
  PRODUCTION_API,
  ROBOTS_TXT,
  SECURITY_HEADERS,
  STAGING_API,
  STAGING_RECORD_PATH,
  STAGING_REDIRECTS,
  TURNSTILE_ORIGIN,
  TURNSTILE_SCRIPT,
  TURNSTILE_SITE_KEYS,
  TURNSTILE_TEST_SITE_KEY,
} from "./build-mode";
import {
  cardProblems,
  chainProblems,
  checkBuild,
  forbiddenWords,
  headersForAll,
  mockMarkers,
  OTHER_LINE_MARKERS,
  OTHER_WORDS,
  otherLineProblems,
  otherWordProblems,
  PREVIEW_REFUSAL,
  PUBLIC_RPCS,
  recordProblems,
  relays,
  securityProblems,
  stagingMarkers,
  turnstileProblems,
} from "./check-build";

/** What a deployed build's scripts carry for Turnstile, for the hand-made builds below. */
const TURNSTILE_JS = `const ts="${TURNSTILE_SCRIPT}";const sk="${TURNSTILE_SITE_KEYS.production}";`;
/** What a deployed build's scripts carry for its chain reads: its network's public endpoints. */
const PROD_RPCS = `const rpcs=["${ELYSIUM.publicRpc}"];`;
const STAGING_RPCS = `const rpcs=["${ELYSIUM_TESTNET.publicRpc}"];`;
/** Each deployed build's own policy, and its _headers. */
const POLICY = {
  production: contentSecurityPolicy({ api: PRODUCTION_API, rpcs: NETWORK_RPCS.production }),
  staging: contentSecurityPolicy({ api: STAGING_API, rpcs: NETWORK_RPCS.staging }),
};
const HEADERS = { production: headersFile(POLICY.production, { noindex: false }), staging: headersFile(POLICY.staging, { noindex: true }) };
/** Whether the committed mainnet record can ship: until the launch deploy writes it, a production build is a preview. */
const RECORD_READY = mainnetRecordProblems(JSON.parse(readFileSync(join(import.meta.dir, "../..", MAINNET_RECORD_PATH), "utf8"))).length === 0;
/** What checkBuild says of a real production build: nothing once the record is complete, else that it is a preview. */
const PROD_PROBLEMS = RECORD_READY ? [] : [PREVIEW_REFUSAL];
/** Whether the committed staging record is deployed: a staging build refuses a pending one (vite.config.ts). */
const STAGING_READY = (JSON.parse(readFileSync(join(import.meta.dir, "../..", STAGING_RECORD_PATH), "utf8")) as { status?: string }).status === "deployed";

const APP = join(import.meta.dir, "..");
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "sagitta-app-build-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * `vite build` in `mode` into a fresh directory. AppKit off and no data, API or chain override, so the build is
 * hermetic. A production build from an incomplete mainnet record takes the preview override unless `pending` says not.
 */
function build(mode: "production" | "staging" | "mock", o: { api?: string; chain?: string; pending?: "allow" | "refuse" } = {}): string {
  const { api, chain } = o;
  const out = join(tmp, `${mode}${api ? "-api" : ""}${chain ? "-chain" : ""}${o.pending ? `-${o.pending}` : ""}`);
  const env: Record<string, string | undefined> = { ...process.env, REOWN_PROJECT_ID: "" };
  delete env.SAGITTA_API;
  delete env.SAGITTA_CHAIN_RPC;
  delete env[PENDING_MAINNET_ENV];
  if (mode === "production" && !RECORD_READY && o.pending !== "refuse") env[PENDING_MAINNET_ENV] = "1";
  // bun test sets NODE_ENV=test, which a spawned vite inherits: React's dev JSX transform then writes each component's
  // absolute source path into the bundle, unlike `bun run build`. Let vite set NODE_ENV from the mode, as it does there.
  delete env.NODE_ENV;
  if (api) env.SAGITTA_API = api;
  if (chain) env.SAGITTA_CHAIN_RPC = chain;
  const args = ["build", "--outDir", out, "--emptyOutDir", "--logLevel", "error", ...(mode === "production" ? [] : ["--mode", mode])];
  const r = Bun.spawnSync([join(APP, "node_modules/.bin/vite"), ...args], { cwd: APP, env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`vite build (${mode}) exited ${r.exitCode}: ${r.stderr.toString()}`);
  // the deployed builds bake each fixed page's preview after vite, as `bun run build` does
  if (mode !== "mock") {
    const s = Bun.spawnSync(["bun", join(APP, "scripts/static-pages.ts"), out], { cwd: APP, stdout: "pipe", stderr: "pipe" });
    if (s.exitCode !== 0) throw new Error(`static-pages (${mode}) exited ${s.exitCode}: ${s.stderr.toString()}`);
  }
  return out;
}

const bundle = async (dir: string) => {
  let all = "";
  for await (const f of new Bun.Glob("assets/*.js").scan({ cwd: dir })) all += await Bun.file(join(dir, f)).text();
  return all;
};

describe("the real builds", () => {
  const prod = build("production");
  // the staging build waits for the testnet's record; until then its tests are skipped and "" stands in
  const staging = STAGING_READY ? build("staging") : "";
  const mock = build("mock");

  test("a staging build refuses to start while the testnet's record is pending", () => {
    if (STAGING_READY) return;
    expect(() => build("staging")).toThrow(new RegExp(`the staging build needs ${STAGING_RECORD_PATH.replace(/\./g, "\\.")} to say deployed`));
  }, 60_000);

  test.skipIf(!STAGING_READY)("the staging build carries every staging marker and passes its check", async () => {
    const markers = await stagingMarkers(staging);
    expect(markers.filter((m) => !m.found).map((m) => m.name)).toEqual([]);
    expect(await checkBuild("staging", staging)).toEqual([]);
    expect(await Bun.file(join(staging, "robots.txt")).text()).toBe(ROBOTS_TXT);
    expect(await Bun.file(join(staging, "_headers")).text()).toBe(HEADERS.staging);
    expect(await Bun.file(join(staging, "_redirects")).text()).toBe(STAGING_REDIRECTS);
    const html = await Bun.file(join(staging, "index.html")).text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(html).not.toContain(PRODUCTION_API);
    const js = await bundle(staging);
    expect(js).toContain(STAGING_API);
    // the testnet's chain id and its staging record reach the bundle (scanDir lists them)
    expect((await scanDir(staging, elysiumTestnetMarkers())).length).toBeGreaterThan(0);
  }, 60_000);

  test("the production build carries none, and is still clean of anything testnet", async () => {
    expect((await stagingMarkers(prod)).filter((m) => m.found).map((m) => m.name)).toEqual([]);
    expect(await checkBuild("production", prod)).toEqual(PROD_PROBLEMS);
    // neither testnet: Elysium's, nor Robinhood Chain's (packages/config's no-testnet guard, which the build runs)
    expect(await scanDir(prod, elysiumTestnetMarkers())).toEqual([]);
    expect(await scanDir(prod)).toEqual([]);
    expect(await Bun.file(join(prod, "robots.txt")).exists()).toBe(false);
    // its _headers carries the policy and its companions, and no noindex
    expect(await Bun.file(join(prod, "_headers")).text()).toBe(HEADERS.production);
    expect(await bundle(prod)).toContain(PRODUCTION_API);
    expect(await bundle(prod)).not.toContain("api-staging");
  }, 60_000);

  test("each build reads the chain from its network's public endpoints, and names no RPC relay", async () => {
    expect([...(await relays(prod)).keys()]).toEqual([]);
    expect(await chainProblems(prod, "production")).toEqual([]);
    const js = await bundle(prod);
    for (const url of PUBLIC_RPCS.production) expect(js).toContain(url);
    if (STAGING_READY) {
      expect([...(await relays(staging)).keys()]).toEqual([]);
      expect(await chainProblems(staging, "staging")).toEqual([]);
      expect(await bundle(staging)).toContain(PUBLIC_RPCS.staging[0]!);
    }
  });

  test("a production build refuses SAGITTA_API and SAGITTA_CHAIN_RPC; a staging build pointed at another API and chain fails the staging check", async () => {
    expect(() => build("production", { api: "http://127.0.0.1:8799" })).toThrow(/unset SAGITTA_API/);
    expect(() => build("production", { chain: "http://127.0.0.1:8799/chain" })).toThrow(/unset SAGITTA_CHAIN_RPC/);
    if (!STAGING_READY) return;
    const e2e = build("staging", { api: "http://127.0.0.1:8799", chain: "http://127.0.0.1:8799/chain" });
    expect([...(await relays(e2e)).keys()]).toEqual([]);
    expect(await bundle(e2e)).toContain("http://127.0.0.1:8799/chain");
    // a test build carries Cloudflare's always-pass test key, which the staging check refuses
    expect(await bundle(e2e)).toContain(TURNSTILE_TEST_SITE_KEY);
    expect(await checkBuild("staging", e2e)).toEqual(expect.arrayContaining([expect.stringContaining("Turnstile test key")]));
    // its policy names the fixture it reads, so it is not a deployable staging build's either
    const csp = headersForAll(await Bun.file(join(e2e, "_headers")).text())!.get("content-security-policy")!;
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:8799 ");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(await securityProblems("staging", e2e)).toEqual(expect.arrayContaining([expect.stringContaining("is not its own")]));
  }, 60_000);

  test("Turnstile: the deployed builds load its script with the real widget's key, never the test key; the mock board carries the test key", async () => {
    expect(await turnstileProblems(prod, "production")).toEqual([]);
    if (STAGING_READY) expect(await turnstileProblems(staging, "staging")).toEqual([]);
    for (const dir of STAGING_READY ? [prod, staging] : [prod]) {
      const js = await bundle(dir);
      expect(js).toContain(TURNSTILE_SITE_KEYS.production);
      expect(js).toContain("challenges.cloudflare.com/turnstile/v0/api.js");
      expect(js).not.toContain(TURNSTILE_TEST_SITE_KEY);
    }
    expect(await bundle(mock)).toContain(TURNSTILE_TEST_SITE_KEY);
    expect(await bundle(mock)).not.toContain(TURNSTILE_SITE_KEYS.production);
    // the policy lets Turnstile's script and its iframe in, in both builds
    for (const mode of ["production", "staging"] as const) {
      const csp = headersForAll(HEADERS[mode])!.get("content-security-policy")!;
      expect(csp).toMatch(new RegExp(`script-src 'self' ${TURNSTILE_ORIGIN}(;| )`));
      expect(csp).toMatch(new RegExp(`frame-src ${TURNSTILE_ORIGIN}(;| )`));
    }
  });

  test.skipIf(!STAGING_READY)("each build fails the other's check", async () => {
    expect((await checkBuild("production", staging)).length).toBeGreaterThan(4);
    expect((await checkBuild("staging", prod)).length).toBeGreaterThan(4);
  });

  test("each build sends its own security headers: its policy with frame-ancestors 'none', in _headers and in every page for the Function", async () => {
    expect(await securityProblems("production", prod)).toEqual([]);
    if (STAGING_READY) expect(await securityProblems("staging", staging)).toEqual([]);
    const built = STAGING_READY ? ([["production", prod], ["staging", staging]] as const) : ([["production", prod]] as const);
    for (const [mode, dir] of built) {
      const all = headersForAll(await Bun.file(join(dir, "_headers")).text())!;
      expect(all.get("content-security-policy")).toBe(POLICY[mode]);
      expect(all.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(all.get("x-frame-options")).toBe("DENY");
      expect(await Bun.file(join(dir, "index.html")).text()).toContain(cspMeta(POLICY[mode]));
      expect(await Bun.file(join(dir, "new.html")).text()).toContain(cspMeta(POLICY[mode]));
    }
    // each names its own API and chain endpoints, never the other's
    expect(POLICY.production).toContain(PRODUCTION_API);
    expect(POLICY.production).not.toContain(STAGING_API);
    for (const url of PUBLIC_RPCS.production) expect(POLICY.production).toContain(new URL(url).origin);
    expect(POLICY.staging).toContain(new URL(ELYSIUM_TESTNET.publicRpc).origin);
    expect(POLICY.staging).not.toContain(new URL(ELYSIUM.publicRpc).origin);
    if (STAGING_READY) expect(await securityProblems("production", staging)).toEqual(expect.arrayContaining([expect.stringContaining("is not its own")]));
    // the mock board ships no headers at all
    expect(await Bun.file(join(mock, "_headers")).exists()).toBe(false);
  });

  test("a production build refuses to start from an incomplete mainnet record unless told it is a preview, which check-build then refuses", async () => {
    if (RECORD_READY) {
      expect(await Bun.file(join(prod, "index.html")).text()).not.toContain(PREVIEW_META);
      return;
    }
    expect(() => build("production", { pending: "refuse" })).toThrow(new RegExp(`needs a complete mainnet record in ${MAINNET_RECORD_PATH.replace(/\./g, "\\.")}: status is "pending".*${PENDING_MAINNET_ENV}=1`));
    // the preview built (prod, above) carries the mark on every page, and only that keeps it from shipping
    expect(await Bun.file(join(prod, "index.html")).text()).toContain(PREVIEW_META);
    expect(await Bun.file(join(prod, "winners.html")).text()).toContain(PREVIEW_META);
    expect(await checkBuild("production", prod)).toEqual([PREVIEW_REFUSAL]);
    expect(await recordProblems(join(import.meta.dir, "../.."))).toEqual([`${MAINNET_RECORD_PATH}: status is "pending": the launch deploy has not written the record yet`]);
  }, 60_000);

  test("each build ships its link preview: its shell names its own API and site, with the site card and _routes.json", async () => {
    expect(await cardProblems("production", prod)).toEqual([]);
    // the shell's and each fixed page's preview names no other line's unit or chain
    expect(await otherWordProblems("the shell", await Bun.file(join(prod, "index.html")).text())).toEqual([]);
    expect(await otherWordProblems("new.html", await Bun.file(join(prod, "new.html")).text())).toEqual([]);
    // each fixed page is a file with its own preview; a market or a wallet is the Function's
    const winners = await Bun.file(join(prod, "winners.html")).text();
    expect(winners).toContain('<meta property="og:url" content="https://sagitta.broker/winners" />');
    expect(winners).toContain("<title>Leaderboard · Sagitta</title>");
    expect(await Bun.file(join(prod, "404.html")).exists()).toBe(false);
    if (!STAGING_READY) return;
    expect(await cardProblems("staging", staging)).toEqual([]);
    expect(await Bun.file(join(staging, "404/index.html")).text()).toContain('<meta property="og:url" content="https://staging.sagitta.broker/404" />');
    const stagingShell = await Bun.file(join(staging, "index.html")).text();
    expect(stagingShell).toContain(`<meta name="sagitta:api" content="${STAGING_API}" />`);
    expect(stagingShell).toContain('<meta property="og:image" content="https://staging.sagitta.broker/og/site.png" />');
    // each fails the other's: the Function would ask the other build's API
    expect(await cardProblems("production", staging)).toEqual(expect.arrayContaining([expect.stringContaining(`names ${STAGING_API} for its previews`)]));
    expect(await cardProblems("staging", prod)).toEqual(expect.arrayContaining([expect.stringContaining(`names ${PRODUCTION_API} for its previews`)]));
  });

  test("the mock board is a dev build only: production and staging bundle none of it, and it passes neither check", async () => {
    expect((await mockMarkers(prod)).filter((m) => m.found)).toEqual([]);
    if (STAGING_READY) expect((await mockMarkers(staging)).filter((m) => m.found)).toEqual([]);
    expect(await forbiddenWords(prod)).toEqual([]);
    expect((await mockMarkers(mock)).filter((m) => !m.found).map((m) => m.name)).toEqual([]);
    expect(await checkBuild("production", mock)).toEqual(expect.arrayContaining([expect.stringContaining("carries the mock board")]));
    expect(await checkBuild("staging", mock)).toEqual(expect.arrayContaining([expect.stringContaining("carries the mock board")]));
    // the live builds read the API; the mock build never names one
    expect(await bundle(prod)).toContain(`${PRODUCTION_API}`);
  }, 60_000);
});

describe("checkBuild on hand-made output", () => {
  const dir = async (name: string, files: Record<string, string>) => {
    const d = join(tmp, name);
    for (const [f, body] of Object.entries(files)) await Bun.write(join(d, f), body);
    return d;
  };

  test("an empty directory is refused in either mode", async () => {
    expect(await checkBuild("production", join(tmp, "nothing"))).toEqual([expect.stringContaining("index.html is missing")]);
    expect(await checkBuild("staging", join(tmp, "nothing"))).toEqual([expect.stringContaining("index.html is missing")]);
  });

  test("a staging build missing any one marker is refused", async () => {
    const full = { "index.html": '<meta name="robots" content="noindex, nofollow" />', "robots.txt": ROBOTS_TXT, _headers: HEADERS.staging, _redirects: STAGING_REDIRECTS, "assets/a.js": `const api="${STAGING_API}";${STAGING_RPCS}const chain=99801;`, "assets/t.js": TURNSTILE_JS };
    expect(await checkBuild("staging", await dir("s-full", full))).toEqual([]);
    for (const drop of ["robots.txt", "_headers", "_redirects"] as const) {
      const { [drop]: _, ...rest } = full;
      expect((await checkBuild("staging", await dir(`s-no-${drop}`, rest))).length, drop).toBeGreaterThan(0);
    }
    expect(await checkBuild("staging", await dir("s-no-meta", { ...full, "index.html": "<title>x</title>" }))).toEqual([expect.stringContaining("robots meta")]);
    // its _headers still names the testnet's endpoint (the policy's connect-src), so only the bundle's reads are missing
    expect(await checkBuild("staging", await dir("s-no-chain", { ...full, "assets/a.js": `const api="${STAGING_API}";` }))).toEqual([expect.stringContaining(`does not read the chain from ${ELYSIUM_TESTNET.publicRpc}`)]);
    expect(await checkBuild("staging", await dir("s-no-chain-at-all", { ...full, _headers: `/*\n  X-Robots-Tag: noindex, nofollow\n`, "assets/a.js": `const api="${STAGING_API}";` }))).toEqual([
      expect.stringContaining("testnet"),
      expect.stringContaining(`does not read the chain from ${ELYSIUM_TESTNET.publicRpc}`),
    ]);
    expect(await checkBuild("staging", await dir("s-prod-api", { ...full, _redirects: `${STAGING_REDIRECTS}/x ${PRODUCTION_API}/api 308\n` }))).toEqual([expect.stringContaining("production API")]);
  });

  test("a production build with any staging marker is refused", async () => {
    const clean = { "index.html": "<title>Sagitta</title>", _redirects: `/api ${PRODUCTION_API}/api 308\n`, "assets/a.js": `const api="${PRODUCTION_API}";${PROD_RPCS}`, "assets/t.js": TURNSTILE_JS };
    expect(await checkBuild("production", await dir("p-clean", clean))).toEqual([]);
    expect(await checkBuild("production", await dir("p-api", { ...clean, "assets/a.js": `fetch("${STAGING_API}/api")` }))).toEqual(expect.arrayContaining([expect.stringContaining("staging API host")]));
    expect(await checkBuild("production", await dir("p-robots", { ...clean, "robots.txt": ROBOTS_TXT }))).toEqual([expect.stringContaining("robots.txt")]);
    expect(await checkBuild("production", await dir("p-meta", { ...clean, "index.html": '<meta name="robots" content="noindex" />' }))).toEqual([expect.stringContaining("robots meta")]);
    expect(await checkBuild("production", await dir("p-chain", { ...clean, "assets/b.js": "chainId:99801" }))).toEqual([expect.stringContaining("testnet")]);
    expect(await checkBuild("production", await dir("p-no-redirects", { ...clean, _redirects: "" }))).toEqual([expect.stringContaining("production API")]);
  });

  test("a deployed build that names an RPC relay, or misses one of its public endpoints or its own API, is refused", async () => {
    const clean = { "index.html": "<title>Sagitta</title>", _redirects: `/api ${PRODUCTION_API}/api 308\n`, "assets/a.js": `const api="${PRODUCTION_API}";${PROD_RPCS}`, "assets/t.js": TURNSTILE_JS };
    expect(await checkBuild("production", await dir("r-clean", clean))).toEqual([]);
    // a relay anywhere, even the API's own: the API serves no RPC
    expect(await checkBuild("production", await dir("r-relay", { ...clean, "assets/b.js": `fetch("${PRODUCTION_API}/api/rpc")` }))).toEqual([`the production build names an RPC relay: ${PRODUCTION_API}/api/rpc (assets/b.js); the API serves none`]);
    expect(await checkBuild("production", await dir("r-other", { ...clean, "assets/b.js": `fetch("http://127.0.0.1:8799/api/rpc")` }))).toEqual([expect.stringContaining("names an RPC relay: http://127.0.0.1:8799/api/rpc")]);
    // its public endpoint missing
    expect(await checkBuild("production", await dir("r-none", { ...clean, "assets/a.js": `const api="${PRODUCTION_API}";` }))).toEqual([`the production build does not read the chain from ${ELYSIUM.publicRpc}`]);
    // no API of its own
    expect(await checkBuild("production", await dir("r-no-api", { ...clean, "assets/a.js": PROD_RPCS }))).toEqual([`the production build does not read ${PRODUCTION_API}`]);
    // a relative path or prose about /api/rpc names no relay
    expect(await checkBuild("production", await dir("r-rel", { ...clean, "assets/c.js": "c(`/api/rpc`);const t=`send it (through /api/rpc or any RPC)`;" }))).toEqual([]);
  });

  test("a deployed build without Turnstile's script or key, or with the test key, is refused", async () => {
    const clean = { "index.html": "<title>Sagitta</title>", _redirects: `/api ${PRODUCTION_API}/api 308\n`, "assets/a.js": `const api="${PRODUCTION_API}";${PROD_RPCS}`, "assets/t.js": TURNSTILE_JS };
    expect(await checkBuild("production", await dir("t-clean", clean))).toEqual([]);
    expect(await checkBuild("production", await dir("t-none", { ...clean, "assets/t.js": "" }))).toEqual([
      "the production build does not load Turnstile's script",
      "the production build lacks its Turnstile site key",
    ]);
    expect(await checkBuild("production", await dir("t-test", { ...clean, "assets/t.js": `${TURNSTILE_JS}const dev="${TURNSTILE_TEST_SITE_KEY}";` }))).toEqual(["the production build carries Cloudflare's Turnstile test key"]);
  });

  test("a production build with mock board text, or the word mock or staging, is refused; third-party contexts on the list pass", async () => {
    const clean = { "index.html": "<title>Sagitta</title>", _redirects: `/api ${PRODUCTION_API}/api 308\n`, "assets/a.js": `const api="${PRODUCTION_API}";${PROD_RPCS}`, "assets/t.js": TURNSTILE_JS };
    for (const m of MOCK_MARKERS) {
      expect(await checkBuild("production", await dir(`p-mock-${m.replace(/\W/g, "")}`, { ...clean, "assets/m.js": `const x=${JSON.stringify(m)};` }))).toEqual(
        expect.arrayContaining([expect.stringContaining(`carries the mock board: ${m}`)]),
      );
    }
    expect(await checkBuild("production", await dir("p-word", { ...clean, "assets/w.js": "const label=`Mock data`;" }))).toEqual([expect.stringContaining("says mock or staging")]);
    expect(await checkBuild("production", await dir("p-word2", { ...clean, "assets/w.js": "const label=`STAGING`;" }))).toEqual([expect.stringContaining("says mock or staging")]);
    expect(await checkBuild("production", await dir("p-third", { ...clean, "assets/w.js": 'const d={"jest-websocket-mock":`^2.4.0`};const q=`mocked-quote-id`;' }))).toEqual([]);
  });
});

describe("the security headers", () => {
  const dir = async (name: string, files: Record<string, string>) => {
    const d = join(tmp, name);
    for (const [f, body] of Object.entries(files)) await Bun.write(join(d, f), body);
    return d;
  };
  const page = (mode: "production" | "staging") => `<html><head>${cspMeta(POLICY[mode])}<title>Sagitta</title></head></html>`;

  test("the policy: scripts from the site and Turnstile only, no inline script or eval, nobody frames the site", () => {
    const csp = POLICY.production;
    expect(csp).toBe(
      [
        "default-src 'self'",
        `script-src 'self' ${TURNSTILE_ORIGIN}`,
        "style-src 'self' 'unsafe-inline'",
        `img-src 'self' data: blob: ${PRODUCTION_API} ${APPKIT_ORIGINS.img.join(" ")}`,
        `font-src 'self' ${APPKIT_ORIGINS.font.join(" ")}`,
        `connect-src 'self' ${PRODUCTION_API} ${NETWORK_RPCS.production.join(" ")} ${APPKIT_ORIGINS.connect.join(" ")}`,
        `frame-src ${TURNSTILE_ORIGIN} ${APPKIT_ORIGINS.frame.join(" ")}`,
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    );
    expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline|\*/);
    // the e2e fixture's chain endpoint is a path on its API: one origin
    expect(contentSecurityPolicy({ api: "http://127.0.0.1:8799", rpcs: ["http://127.0.0.1:8799/chain"] })).toContain("connect-src 'self' http://127.0.0.1:8799 https://rpc.walletconnect.org");
    expect(() => cspMeta(`${csp}; x "y"`)).toThrow(/meta tag/);
  });

  test("the network endpoints the policy names are the ones the builds read", () => {
    expect(NETWORK_RPCS).toEqual({ production: [...PUBLIC_RPCS.production], staging: [...PUBLIC_RPCS.staging] });
  });

  test("_headers: one rule for every path, the policy and its companions, staging's noindex", () => {
    expect(HEADERS.production).toBe(`/*\n  Content-Security-Policy: ${POLICY.production}\n${SECURITY_HEADERS.map(([k, v]) => `  ${k}: ${v}\n`).join("")}`);
    expect(HEADERS.staging).toBe(`${HEADERS.production.replace(POLICY.production, POLICY.staging)}  X-Robots-Tag: noindex, nofollow\n`);
    expect(headersForAll("# nothing\n")).toBeNull();
  });

  test("a deployed build without its headers, or with another build's policy, a framable policy or a missing companion, is refused", async () => {
    const good = { _headers: HEADERS.production, "index.html": page("production") };
    expect(await securityProblems("production", await dir("h-good", good))).toEqual([]);
    expect(await securityProblems("staging", await dir("h-good-s", { _headers: HEADERS.staging, "index.html": page("staging") }))).toEqual([]);
    expect(await securityProblems("production", await dir("h-none", { "index.html": page("production") }))).toEqual(["the production build has no _headers"]);
    expect(await securityProblems("production", await dir("h-noall", { ...good, _headers: "/assets/*\n  X-Frame-Options: DENY\n" }))).toEqual(["the production build's _headers has no rule for every path (/*)"]);
    const framable = HEADERS.production.replace("; frame-ancestors 'none'", "");
    expect(await securityProblems("production", await dir("h-frame", { ...good, _headers: framable }))).toEqual([
      expect.stringContaining("is not its own"),
      expect.stringContaining("frame-ancestors 'none' is missing"),
    ]);
    expect(await securityProblems("production", await dir("h-xfo", { ...good, _headers: HEADERS.production.replace("  X-Frame-Options: DENY\n", "") }))).toEqual(["the production build's _headers lacks X-Frame-Options: DENY"]);
    expect(await securityProblems("production", await dir("h-other", { _headers: HEADERS.staging, "index.html": page("production") }))).toEqual([expect.stringContaining("is not its own")]);
    expect(await securityProblems("staging", await dir("h-noindex", { _headers: headersFile(POLICY.staging, { noindex: false }), "index.html": page("staging") }))).toEqual([
      "the staging build's _headers lacks X-Robots-Tag: noindex, nofollow",
    ]);
    expect(await securityProblems("production", await dir("h-shell", { ...good, "index.html": "<title>Sagitta</title>" }))).toEqual(["the production build's index.html does not carry its policy for the Pages Function"]);
    expect(await securityProblems("production", await dir("h-page", { ...good, "new.html": "<title>List</title>" }))).toEqual(["the production build's new.html does not carry its policy for the Pages Function"]);
    expect(await securityProblems("production", await dir("h-long", { ...good, _headers: `${HEADERS.production}  X-Long: ${"a".repeat(2_000)}\n` }))).toEqual([expect.stringContaining("over 2000 characters")]);
  });

  test("a production build marked as a preview is refused, whatever else it gets right", async () => {
    const clean = { "index.html": "<title>Sagitta</title>", _redirects: `/api ${PRODUCTION_API}/api 308\n`, "assets/a.js": `const api="${PRODUCTION_API}";${PROD_RPCS}`, "assets/t.js": TURNSTILE_JS };
    expect(await checkBuild("production", await dir("pv-clean", clean))).toEqual([]);
    expect(await checkBuild("production", await dir("pv-marked", { ...clean, "index.html": `<head>${PREVIEW_META}<title>Sagitta</title></head>` }))).toEqual([PREVIEW_REFUSAL]);
    expect(PREVIEW_META).not.toMatch(/mock|staging/i);
  });
});

describe("the mainnet record a production build needs", () => {
  const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
  /** The record the launch deploy writes on Elysium (shared decision 2, packages/config parseElysiumDeployment's shape), as JSON. */
  const launch = (): Record<string, any> => ({
    chainId: 99901,
    status: "deployed",
    startBlock: 123_456,
    timelockDelay: 259_200,
    weth: A(2),
    core: {
      timelock: A(4),
      burnVault: A(5),
      registry: A(6),
      signerSet: A(14),
      marketImpl: A(7),
      marketFacets: [A(30), A(31), A(32), A(33)],
      factory: A(8),
      sideImpl: A(9),
      v4StateRoots: A(10),
      v4Factory: A(11),
      hypeUsd: A(15),
    },
    // two issuers' Tesla tokens share the stem TSLA (shared decision 3): only a source is unique
    feeds: [
      { symbol: "BTC", source: `0x${"11".repeat(32)}`, feed: A(20), decimals: 8, description: "BTC / USD", feedClass: "Crypto" },
      { symbol: "TSLA", source: `0x${"22".repeat(32)}`, feed: A(21), decimals: 18, description: "TSLAx / USD", feedClass: "Equity24x5" },
      { symbol: "TSLA", source: `0x${"33".repeat(32)}`, feed: A(22), decimals: 18, description: "TSLAon / USD", feedClass: "Equity24x5" },
    ],
    burn: { token: A(40), poolId: `0x${"44".repeat(32)}`, oracle: A(41), priceSource: A(42), burner: A(43), skimBps: 100, maxSpend: "50000000000000000" },
    governance: { safe: A(12), guardian: A(13), sentinel: A(16), signers: [A(17), A(18)], threshold: 1 },
  });
  const edited = (edit: (o: Record<string, any>) => void) => {
    const o = launch();
    edit(o);
    return o;
  };

  test("the record the launch writes passes, as parseElysiumDeployment loads it", () => {
    expect(mainnetRecordProblems(launch())).toEqual([]);
    expect(parseElysiumDeployment(launch(), 99901)?.core.registry).toBe(A(6));
    // the burn's launch values may be null (a deploy without them), and so may V4StateRoots with the V4MarketFactory on
    // it (no PoolManager)
    for (const o of [edited((o) => (o.burn = null)), edited((o) => ((o.core.v4StateRoots = null), (o.core.v4Factory = null)))]) {
      expect(mainnetRecordProblems(o)).toEqual([]);
      expect(parseElysiumDeployment(o, 99901)).not.toBeNull();
    }
  });

  test("a pending, missing-field or malformed record is refused, wherever parseElysiumDeployment refuses it too", () => {
    expect(mainnetRecordProblems({ chainId: 99901, status: "pending" })).toEqual(['status is "pending": the launch deploy has not written the record yet']);
    expect(mainnetRecordProblems(null)).toEqual(["the record is not a JSON object"]);
    const cases: [string, (o: Record<string, any>) => void, RegExp][] = [
      ["another chain", (o) => (o.chainId = 99801), /chainId is not 99901/],
      ["a bad status", (o) => (o.status = "live"), /status is neither/],
      ["a short address", (o) => (o.core.registry = "0x1234"), /core\.registry is not a nonzero/],
      ["a zero address", (o) => (o.core.factory = `0x${"0".repeat(40)}`), /core\.factory is not a nonzero/],
      ["no signer set", (o) => delete o.core.signerSet, /core\.signerSet/],
      ["no burn vault", (o) => delete o.core.burnVault, /core\.burnVault/],
      ["no HYPE/USD feed", (o) => delete o.core.hypeUsd, /core\.hypeUsd/],
      ["three facets", (o) => o.core.marketFacets.pop(), /core\.marketFacets is not the router's four facets/],
      ["one facet twice", (o) => (o.core.marketFacets[3] = o.core.marketFacets[0]), /core\.marketFacets names one address twice/],
      ["V4StateRoots left out", (o) => delete o.core.v4StateRoots, /core\.v4StateRoots/],
      ["the V4MarketFactory left out", (o) => delete o.core.v4Factory, /core\.v4Factory/],
      ["a V4MarketFactory with no V4StateRoots", (o) => (o.core.v4StateRoots = null), /both set or both null/],
      ["no timelock delay", (o) => delete o.timelockDelay, /record\.timelockDelay/],
      ["no governance safe", (o) => delete o.governance.safe, /governance\.safe/],
      ["no sentinel", (o) => delete o.governance.sentinel, /governance\.sentinel/],
      ["one signer twice", (o) => (o.governance.signers[1] = o.governance.signers[0]), /governance\.signers names one address twice/],
      ["a threshold above the signers", (o) => (o.governance.threshold = 3), /governance\.threshold is not from 1/],
      ["a zero threshold", (o) => (o.governance.threshold = 0), /governance\.threshold is not from 1/],
      ["no feeds", (o) => (o.feeds = []), /feeds is missing or empty/],
      ["a bad feed class", (o) => (o.feeds[0].feedClass = "Equity"), /feeds\[0\]\.feedClass/],
      ["a feed's address left out", (o) => delete o.feeds[1].feed, /feeds\[1\]\.feed is not a nonzero/],
      ["one source twice", (o) => (o.feeds[2].source = o.feeds[1].source), /feeds\[2\]\.source repeats an earlier feed's source/],
      ["a stem that is not letters and digits", (o) => (o.feeds[0].symbol = "BRK.B"), /feeds\[0\]\.symbol is not 1 to 12/],
      ["too many decimals", (o) => (o.feeds[0].decimals = 19), /feeds\[0\]\.decimals is more than 18/],
      ["a burn without its burner", (o) => delete o.burn.burner, /burn\.burner/],
      ["a zero max spend", (o) => (o.burn.maxSpend = "0"), /burn\.maxSpend is not a positive decimal wei amount/],
    ];
    for (const [what, edit, re] of cases) {
      const o = edited(edit);
      expect(mainnetRecordProblems(o).join("; "), what).toMatch(re);
      expect(() => parseElysiumDeployment(o, 99901), what).toThrow();
    }
  });

  test("it also requires what parseElysiumDeployment leaves optional and a launch record always has: the start block", () => {
    for (const [what, edit, re] of [
      ["no start block", (o: Record<string, any>) => delete o.startBlock, /record\.startBlock is not a positive integer/],
      ["a zero start block", (o: Record<string, any>) => (o.startBlock = 0), /record\.startBlock is not a positive integer/],
    ] as const) {
      const o = edited(edit);
      expect(mainnetRecordProblems(o).join("; "), what).toMatch(re);
    }
    // and every problem at once, not just the first
    expect(mainnetRecordProblems(edited((o) => {
      delete o.startBlock;
      delete o.core.registry;
      o.feeds = [];
    }))).toHaveLength(3);
  });

  test("check-build reads the checkout's record: missing, not JSON, pending or complete", async () => {
    const root = async (name: string, body: string | null) => {
      const d = join(tmp, `root-${name}`);
      if (body !== null) await Bun.write(join(d, MAINNET_RECORD_PATH), body);
      return d;
    };
    expect(await recordProblems(await root("missing", null))).toEqual([`${MAINNET_RECORD_PATH} is missing`]);
    expect(await recordProblems(await root("junk", "{"))).toEqual([`${MAINNET_RECORD_PATH} is not JSON`]);
    expect(await recordProblems(await root("pending", '{ "chainId": 99901, "status": "pending" }'))).toEqual([`${MAINNET_RECORD_PATH}: status is "pending": the launch deploy has not written the record yet`]);
    expect(await recordProblems(await root("full", JSON.stringify(launch())))).toEqual([]);
  });
});

describe("the previews name no other line's unit, chain, venue or explorer", () => {
  test("the shell's own line passes; a line naming an amount in ETH or SOL, or Robinhood's stock tokens, is refused", async () => {
    const head = (description: string) => `<head><title>Sagitta</title><meta name="description" content="${description}" /><meta property="og:description" content="${description}" /></head>`;
    expect(await otherWordProblems("s", head("Go long or short at 100× on tokenized stocks and crypto, settled in HYPE on Elysium."))).toEqual([]);
    expect(await otherWordProblems("s", head("Pays 2 ETH on a Robinhood Token."))).toHaveLength(2);
    for (const word of ["0.5 ETH", "WETH", "2 SOL", "lamports", "Robinhood Token", "Blockscout"]) expect(OTHER_WORDS.test(`a ${word} b`), word).toBe(true);
    // the memecoin origins and launchpads, and SOL or ETH as a memecoin's quote, are this line's words now
    for (const word of ["Robinhood Chain", "Pons", "Pump.fun", "Montra", "PIP / SOL", "priced in ETH"]) expect(OTHER_WORDS.test(`a ${word} b`), word).toBe(false);
    // HYPE, Elysium, Solana as a price's source, gas and an address are this line's own words
    for (const word of ["HYPE", "Elysium", "Solana", "gas", "Uniswap v4", "0x5a61770000000000000000000000000000000001"]) expect(OTHER_WORDS.test(`a ${word} b`), word).toBe(false);
    // the list is @sagitta/copy's, the one every guard reads
    expect(OTHER_WORDS).toBe(COPY_OTHER_WORDS);
  });
});

describe("no build carries another line's markers, the preview build included", () => {
  const dir = async (name: string, files: Record<string, string>) => {
    const d = join(tmp, `markers-${name}`);
    for (const [f, body] of Object.entries(files)) await Bun.write(join(d, f), body);
    return d;
  };
  // what the wallet stack ships beside the app (its chains' coins and validators) and a stock token named for its company
  const vendor = "const chains=[{name:`Arbitrum One`,nativeCurrency:{name:`Ether`,symbol:`ETH`}},{nativeCurrency:{name:`Solana`,symbol:`SOL`}}];e.KILN_NATIVE_STAKING_VALIDATORS_EXIT=1;";
  const hood = "{symbol:`HOODx`,ticker:`HOOD`,name:`Robinhood xStock`},{symbol:`HOOD`,name:`Robinhood Markets - Backpack Securities`}";

  test("the wallet stack's words, a company's name and the memecoin origins pass; another line's hosts, tokens, feeds and pools do not", async () => {
    expect(await otherLineProblems(await dir("clean", { "assets/a.js": vendor + hood, "index.html": "<title>Sagitta</title>" }), "production")).toEqual([]);
    const origins = "{name:`Robinhood Chain`,launchpad:`Pons`},{name:`Solana`,launchpad:`Pump.fun`},{venue:`PumpSwap`}";
    expect(await otherLineProblems(await dir("origins", { "assets/a.js": vendor + origins, "index.html": "<title>Sagitta</title>" }), "production")).toEqual([]);
    for (const [name, leak] of [
      ["rh-token", "{symbol:`TSLA`,name:`Tesla • Robinhood Token`}"],
      ["rh-feed", "{key:`AAPL`,description:`Robinhood AAPL / USD`}"],
      ["rh-host", "`https://rpc.mainnet.chain.robinhood.com`"],
      ["launchpads", "`Raydium`,`Meteora`"],
      ["lamports", "`5000 lamports`"],
    ] as const) {
      const problems = await otherLineProblems(await dir(name, { "assets/a.js": vendor + leak, "index.html": "<title>Sagitta</title>" }), "preview");
      expect(problems.length, name).toBeGreaterThan(0);
      expect(problems[0]).toContain("the preview build carries another line's word");
    }
  });

  test("checkBuild runs it in both modes, and the preview build runs it alone (`words`)", async () => {
    const leaky = await dir("leaky", { "index.html": "<title>Sagitta</title>", "assets/a.js": "{name:`Apple • Robinhood Token`}" });
    expect(await checkBuild("production", leaky)).toEqual(expect.arrayContaining([expect.stringContaining('another line\'s word "Robinhood Token"')]));
    expect(await checkBuild("staging", leaky)).toEqual(expect.arrayContaining([expect.stringContaining('another line\'s word "Robinhood Token"')]));
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:preview"]).toContain("bun scripts/check-build.ts words dist");
    // and it runs both testnets' markers (no-testnet's default: Elysium's and Robinhood Chain's)
    expect(pkg.scripts["build:preview"]).toContain("no-testnet.ts dist");
    expect(OTHER_LINE_MARKERS.test("a Robinhood Token b")).toBe(true);
  });
});

describe("the mock board's $SAGITTA stand-in (SAGITTA_MOCK_HOUSE)", () => {
  test("unset: the committed record; an address: the token alone, as on launch day; none: no token; anything else refused", () => {
    expect(MOCK_HOUSE_ENV).toBe("SAGITTA_MOCK_HOUSE");
    expect(mockHouseRecord(undefined)).toBe("");
    expect(mockHouseRecord("  ")).toBe("");
    expect(JSON.parse(mockHouseRecord("0x5a61770000000000000000000000000000000001"))).toEqual({ token: "0x5a61770000000000000000000000000000000001" });
    expect(JSON.parse(mockHouseRecord("none"))).toEqual({ token: null });
    for (const bad of ["0x12", `0x${"0".repeat(40)}`, "sagitta", '{"token":"0x5a61770000000000000000000000000000000001","burner":"0x1"}']) expect(() => mockHouseRecord(bad)).toThrow(/SAGITTA_MOCK_HOUSE must be/);
  });

  test("vite.config.ts defines it for the mock board only, and every other build refuses the variable", () => {
    const vite = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
    expect(vite).toContain("if (!mock && process.env[MOCK_HOUSE_ENV] !== undefined)");
    expect(vite).toContain('const house = mock ? mockHouseRecord(process.env[MOCK_HOUSE_ENV]) : "";');
    expect(vite).toContain("__SAGITTA_HOUSE__: JSON.stringify(house)");
  });
});
