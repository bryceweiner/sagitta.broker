// The opt-in end-to-end run on a local stack (`bun run e2e:local`): e2e/local/stack.ts deploys Sagitta afresh on a
// local Elysium testnet (anvil as chain 99801, StagingDeploy's two passes, the local price signer's first rounds), runs
// the box on it and builds the staging-mode site into dist-local/, pointed at that box and node (the local record stands
// in packages/config/src/deployments/99801.json only while the box loads it and the build bundles it); then dist-local/
// is served. The servers start one after another (the stack first, ready once the box's indexer has caught up), never
// alongside the default suite's. e2e/local/flow.e2e.ts drives the UI. Needs anvil and forge on PATH and forge's
// artifacts (`cd contracts && forge build`); nothing here waits for the testnet deploy.
import { defineConfig, devices } from "@playwright/test";

const STACK_PORT = 8797;
const BOX_PORT = 8798;
const ANVIL_PORT = 8546;
const APP_PORT = 4175;
const vite = "./node_modules/.bin/vite";

export default defineConfig({
  testDir: "./e2e/local",
  testMatch: /.*\.e2e\.ts/,
  timeout: 300_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], trace: "retain-on-failure", viewport: { width: 1440, height: 1000 } },
  webServer: [
    {
      command: "bun e2e/local/stack.ts",
      url: `http://127.0.0.1:${STACK_PORT}/ready`,
      reuseExistingServer: false,
      timeout: 15 * 60_000,
      stdout: "pipe",
      env: { LOCAL_STACK_PORT: String(STACK_PORT), LOCAL_BOX_PORT: String(BOX_PORT), LOCAL_ANVIL_PORT: String(ANVIL_PORT) },
      // a SIGTERM first, so the stack stops anvil and the box and clears its data (Playwright's default is SIGKILL)
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    },
    {
      // the stack built the staging-mode site into dist-local/ (the page reads the node straight from anvil, as a
      // deployed build reads the public endpoints); previewed as it is, under its own `_headers`
      command: `${vite} preview --outDir dist-local --port ${APP_PORT} --strictPort`,
      url: `http://localhost:${APP_PORT}`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
  projects: [{ name: "local", use: { baseURL: `http://localhost:${APP_PORT}` } }],
});
