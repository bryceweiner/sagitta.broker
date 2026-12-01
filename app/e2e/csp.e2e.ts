// The site's security headers, enforced on the live data path: the staging bundle built against the local fixture
// (dist-e2e/), whose `_headers` the build wrote with its own Content-Security-Policy (scripts/build-mode.ts
// contentSecurityPolicy: the fixture's API and chain origin, Turnstile, Reown AppKit's hosts, frame-ancestors 'none').
// `vite preview` sends that file's rule for every path on every response, as Cloudflare Pages does (vite.config.ts
// pagesHeaders), so the whole live project runs under the policy; this file records every violation the browser
// reports (securitypolicyviolation events and console errors) while it visits the board, both market pages (a stock
// token's and a crypto feed's, each with its readings ledger), /new with a feed ready to list, a wallet's portfolio and
// a burner, shows the policy is in force with a control, and frames the site from another origin to see it refused.
// Every host but localhost is blocked, as in live.e2e.ts, with the same stand-in for Turnstile's script.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { READING } from "@sagitta/copy";

const SITE = "http://localhost:4174";
const FIXTURE = "http://127.0.0.1:8799";
const WALLET = "0x00000000000000000000000000000000000b0b01";
const TURNSTILE = "https://challenges.cloudflare.com/**";
const FAKE_TURNSTILE = `(() => {
  const onload = new URL(document.currentScript.src).searchParams.get("onload");
  const widgets = {};
  let n = 0;
  window.turnstile = {
    render(el, o) { const id = "w" + ++n; widgets[id] = o; return id; },
    execute(id) { setTimeout(() => widgets[id].callback("XXXX.DUMMY.TOKEN.XXXX"), 20); },
    reset() {},
  };
  if (onload) window[onload]();
})();`;

type Named = { market: string; symbol: string; ticker: string; row: string };
type Names = { stock: Named; crypto: Named; listable: { feed: string; symbol: string } };
/** The fixture's markets and the feed /new lists a first market on (e2e/fixture/server.ts). */
const names = async (page: Page) => (await (await page.request.get(`${FIXTURE}/api/fixture/names`)).json()) as Names;

/** The built `_headers`' rule for every path (`/*`), by header name. Read once the web servers have built dist-e2e/. */
function siteHeaders(): Record<string, string> {
  const lines = readFileSync(fileURLToPath(new URL("../dist-e2e/_headers", import.meta.url)), "utf8").split("\n");
  const at = lines.findIndex((l) => l.trim() === "/*");
  expect(at, "dist-e2e/_headers has a rule for every path").toBeGreaterThanOrEqual(0);
  const out: Record<string, string> = {};
  for (const l of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(l)) break;
    const i = l.indexOf(":");
    out[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  return out;
}

/** What the browser reported: policy violations (events and console) and any other console or page error. */
type Seen = { events: string[]; console: string[]; errors: string[] };

/** Blocks every host but localhost, serves the Turnstile stand-in, and records what the browser reports. */
async function watch(page: Page): Promise<Seen> {
  const seen: Seen = { events: [], console: [], errors: [] };
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === "localhost" || host === "127.0.0.1" ? route.continue() : route.abort();
  });
  // registered later, so it wins for Turnstile's host
  await page.route(TURNSTILE, (route) => route.fulfill({ contentType: "text/javascript", body: FAKE_TURNSTILE }));
  await page.addInitScript(() => {
    localStorage.setItem("onboarded", "1");
    localStorage.setItem("view", "pro");
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => w.__csp.push(`${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} at ${e.sourceFile}:${e.lineNumber}`));
  });
  page.on("console", (m) => {
    if (/content security policy|refused to (load|connect|execute|apply|frame|create)/i.test(m.text())) seen.console.push(m.text());
    else if (m.type() === "error") seen.errors.push(m.text());
  });
  page.on("pageerror", (e) => seen.errors.push(`page error: ${e.message}`));
  return seen;
}

/**
 * The violations the current page has seen since it loaded, added to `seen`. None is allowed: Zod runs jitless
 * (src/jitless.ts), so it never probes eval, which the policy would refuse and the browser would report.
 */
async function collect(page: Page, seen: Seen): Promise<void> {
  const events = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
  seen.events.push(...events);
}

test("the built headers: the policy for this build, nobody may frame the site, and the companions; preview sends them", async ({ request }) => {
  const h = siteHeaders();
  const csp = h["content-security-policy"] ?? "";
  expect(csp).toMatch(/(?:^|; )frame-ancestors 'none'(?:;|$)/);
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  // the e2e build reads its fixture: the policy names that origin, and scripts only from the site and Turnstile
  expect(csp).toContain(`connect-src 'self' ${FIXTURE} `);
  expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com;");
  expect(csp).not.toMatch(/unsafe-eval/);
  // the shell carries the same policy, which the Pages Function sends on /m/* and /p/*
  const shell = readFileSync(fileURLToPath(new URL("../dist-e2e/index.html", import.meta.url)), "utf8");
  expect(shell).toContain(`<meta name="sagitta:csp" content="${csp}" />`);
  // and every response the preview serves carries the rule, pages and assets alike
  const { stock } = (await (await request.get(`${FIXTURE}/api/fixture/names`)).json()) as Names;
  for (const path of ["/", `/m/${stock.market}`, "/new", "/favicon.svg"]) {
    const res = await request.get(`${SITE}${path}`);
    expect(res.headers()["content-security-policy"], path).toBe(csp);
    expect(res.headers()["x-frame-options"], path).toBe("DENY");
  }
});

test("under the policy, the board, both market pages, /new, a portfolio and a burner run with no violation", async ({ page }) => {
  test.setTimeout(120_000);
  const csp = siteHeaders()["content-security-policy"];
  const seen = await watch(page);
  const { stock, crypto, listable } = await names(page);
  const visit = async (path: string, ready: () => Promise<void>) => {
    const res = await page.goto(path);
    expect(res?.headers()["content-security-policy"], `${path} is served with the policy`).toBe(csp);
    try {
      await ready();
      // let the polls, the chain reads and the lazy chunks land
      await page.waitForTimeout(1_500);
    } finally {
      await collect(page, seen);
      // a page that fails to render under the policy names what it refused
      if (seen.events.length || seen.console.length || seen.errors.length) console.log(`${path}: ${JSON.stringify(seen)}`);
    }
  };
  await visit("/", async () => {
    await expect(page.getByRole("table", { name: "Markets" }).getByRole("row", { name: stock.row, exact: true })).toBeVisible();
  });
  await visit(`/m/${stock.market}#readings`, async () => {
    await expect(page.getByRole("region", { name: "Take position" })).toBeVisible();
    // the readings ledger, from /api/readings
    const oracle = page.getByRole("region", { name: "Oracle", exact: true });
    await oracle.getByRole("button", { name: new RegExp(READING.ledger) }).click();
    await expect(oracle.getByRole("table", { name: "Posted readings" })).toBeVisible();
    // a burner: the wallet path, its connector icon and its chain reads
    await page.getByRole("button", { name: "try a burner" }).first().click();
    await expect(page.getByRole("dialog", { name: "Burner wallet" })).toBeVisible();
    await page.keyboard.press("Escape");
  });
  await visit(`/m/${crypto.market}`, async () => {
    await expect(page.getByRole("region", { name: "Take position" })).toBeVisible();
  });
  await visit(`/new?feed=${listable.feed}`, async () => {
    await expect(page.getByText(listable.symbol).first()).toBeVisible();
  });
  await visit(`/p/${WALLET}`, async () => {
    await expect(page.locator("#positions")).toContainText(stock.ticker, { timeout: 15_000 });
  });
  await visit("/winners", async () => {
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  });
  expect(seen.events, "securitypolicyviolation events").toEqual([]);
  expect(seen.console, "CSP console errors").toEqual([]);
  expect(seen.errors, "console and page errors").toEqual([]);

  // the control: the same policy refuses what it should, so the silence above means something
  await page.evaluate(() => {
    new Image().src = "https://blocked.invalid/x.png";
    void fetch("https://blocked.invalid/x").catch(() => {});
  });
  await expect
    .poll(async () => (await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).map((v) => v.split(" ")[0]))
    .toEqual(expect.arrayContaining(["img-src", "connect-src"]));
});

test("a page that frames the site gets nothing: frame-ancestors 'none'", async ({ page }) => {
  const seen = await watch(page);
  // a page on another origin (127.0.0.1 is not localhost) that frames the site
  await page.goto(`${FIXTURE}/health`);
  await page.setContent(`<iframe id="f" src="${SITE}/" width="800" height="600"></iframe>`);
  await expect.poll(() => seen.console.some((m) => /frame-ancestors/i.test(m)), { timeout: 10_000 }).toBe(true);
  const framed = page.frames().find((f) => f.url().startsWith(SITE));
  if (framed) expect(await framed.locator("#root").count()).toBe(0);
});
