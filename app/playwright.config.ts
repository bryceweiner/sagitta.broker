// Playwright, two projects:
// - mock: the mock board's dev build (`--mode mock`, dist-mock/), with no project ID, so no AppKit and no network wallet;
//   plus the screenshot run (`bun run screenshots`) that writes app/docs/screenshots/. Its $SAGITTA is the launch
//   deploy's, whatever the record holds: an address and no market (SAGITTA_MOCK_HOUSE, scripts/build-mode.ts).
// - live: the staging bundle (Elysium's testnet, chain 99801) built against the local fixture (e2e/fixture/server.ts:
//   api-types-checked answers as a box on 99801 gives them, a stock token's market and a crypto feed's with their
//   readings, and a fake chain at /chain standing in for the network's public endpoints, answering at the staging
//   record's addresses), into dist-e2e/. Its tests block every host but localhost, so nothing reaches a real network and
//   nothing is broadcast.
//   `vite preview` sends the build's own `_headers` (its Content-Security-Policy, frame-ancestors 'none') on every
//   response, as Cloudflare Pages does, so every live test runs under the policy; csp.e2e.ts checks it reports nothing.
//   The staging build needs the testnet record (packages/config/src/deployments/99801.json) to say deployed, which the
//   staging deploy writes; until then the live project and its two servers are left out, and the mock project runs alone.
import { readFileSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";
import { MOCK_HOUSE } from "./e2e/fixture/house";
import { STAGING_RECORD_PATH } from "./scripts/build-mode";

/** Whether the staging build can be made: the testnet record says deployed. */
const STAGING_READY = (JSON.parse(readFileSync(new URL(`../${STAGING_RECORD_PATH}`, import.meta.url), "utf8")) as { status?: string }).status === "deployed";

const MOCK_PORT = 4173;
const LIVE_PORT = 4174;
const FIXTURE_PORT = 8799;
const vite = "./node_modules/.bin/vite";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.e2e\.ts/,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    trace: "off",
    viewport: { width: 1440, height: 1000 },
  },
  grepInvert: process.env.SHOTS ? undefined : /@shots/,
  webServer: [
    {
      command: `${vite} build --mode mock --outDir dist-mock --emptyOutDir && ${vite} preview --mode mock --outDir dist-mock --port ${MOCK_PORT} --strictPort`,
      url: `http://localhost:${MOCK_PORT}`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { REOWN_PROJECT_ID: "", SAGITTA_MOCK_HOUSE: MOCK_HOUSE },
    },
    ...(STAGING_READY ? live() : []),
  ],
  projects: [
    { name: "mock", testMatch: /(smoke|simple)\.e2e\.ts/, use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${MOCK_PORT}`, viewport: { width: 1440, height: 1000 } } },
    ...(STAGING_READY ? [{ name: "live", testMatch: /(live|csp)\.e2e\.ts/, use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${LIVE_PORT}`, viewport: { width: 1440, height: 1000 } } }] : []),
  ],
});

/** The live project's servers: the fixture API and chain, and the staging bundle built against them. */
function live(): { command: string; url: string; reuseExistingServer: boolean; timeout: number; env: Record<string, string> }[] {
  return [
    {
      command: `bun e2e/fixture/server.ts`,
      url: `http://127.0.0.1:${FIXTURE_PORT}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { FIXTURE_PORT: String(FIXTURE_PORT) },
    },
    {
      command: `${vite} build --mode staging --outDir dist-e2e --emptyOutDir && ${vite} preview --mode staging --outDir dist-e2e --port ${LIVE_PORT} --strictPort`,
      url: `http://localhost:${LIVE_PORT}`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: { REOWN_PROJECT_ID: "", SAGITTA_API: `http://127.0.0.1:${FIXTURE_PORT}`, SAGITTA_CHAIN_RPC: `http://127.0.0.1:${FIXTURE_PORT}/chain` },
    },
  ];
}
