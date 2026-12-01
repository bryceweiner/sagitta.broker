// The site rehearsal's browser (scripts/rehearse-site.sh, which starts everything this drives and then runs
// `playwright test -c playwright.site.config.ts`): Chromium on the real hostnames, https://sagitta.broker, www and
// api.sagitta.broker, every one resolved to the local edge stand-in (e2e/site/edge.ts) on 127.0.0.1 and every other name
// to nowhere, so the page can reach nothing but the local box. The stand-in's certificate is self-signed, so the
// browser is told to ignore certificate errors. No web server here: the script runs the stack.
import { defineConfig, devices } from "@playwright/test";

const EDGE_PORT = Number(process.env.SITE_EDGE_PORT ?? 8443);
const edge = `127.0.0.1:${EDGE_PORT}`;

export default defineConfig({
  testDir: "./e2e/site",
  testMatch: /.*\.e2e\.ts/,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: "https://sagitta.broker",
    ignoreHTTPSErrors: true,
    trace: "off",
    viewport: { width: 1440, height: 1000 },
    launchOptions: {
      args: [`--host-resolver-rules=MAP sagitta.broker ${edge}, MAP www.sagitta.broker ${edge}, MAP api.sagitta.broker ${edge}, MAP * ~NOTFOUND`],
    },
  },
});
