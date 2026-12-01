// Smoke test of the live data path on Elysium: the staging bundle (chain 99801) against the local fixture API
// (e2e/fixture/server.ts) and its fake chain. The board comes from /api/markets alone: a stock token's market and a
// crypto feed's, each priced from a relayed feed; the open market's view and the wallet's holdings come straight from
// the chain endpoint (the fixture's /chain, standing in for the network's public ones), slowly and with nothing of ours
// attached; a burner commits a mint with explicit payees through the SDK's builders, payee guard and VerifiedTx, and the
// ticket waits for the first relayed round after it; an older epoch converts; owed HYPE is collected; a market as payee
// is refused before the wallet sees anything; the stock market's readings ledger lists the posted rounds from
// /api/readings, each with its signers. A burner lists a market on a feed on /new: one createFeedMarket whose salts the
// fake factory checks against the SDK's lister-bound derivation for the feed's listing nonce. The page passes a
// stand-in for Turnstile's script and sends the fixture's site token on every API call; with Turnstile blocked it
// carries on without one and says so quietly. Every host but localhost is blocked, so nothing reaches a real network and
// nothing is broadcast. The fixture names its markets at /api/fixture/names (they follow the staging record).
import { expect, test, type Page } from "@playwright/test";
import { doneCopy, GUARD_ERRORS, READING, TICKET } from "@sagitta/copy";

const FIXTURE = "http://127.0.0.1:8799";

/**
 * A stand-in for Turnstile's script (challenges.cloudflare.com, blocked like every other host): the explicit-rendering
 * API the page uses, whose widget answers each run with Cloudflare's dummy token, and the onload callback the URL names.
 */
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
const TURNSTILE = "https://challenges.cloudflare.com/**";

test.beforeEach(async ({ page }) => {
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === "localhost" || host === "127.0.0.1" ? route.continue() : route.abort();
  });
  // registered later, so it wins for Turnstile's host
  await page.route(TURNSTILE, (route) => route.fulfill({ contentType: "text/javascript", body: FAKE_TURNSTILE }));
  // skip the onboarding card and open the Pro view (new visitors get Simple; simple.e2e.ts covers it on the mock board)
  await page.addInitScript(() => {
    localStorage.setItem("onboarded", "1");
    localStorage.setItem("view", "pro");
  });
});

type Named = { market: string; symbol: string; ticker: string; row: string };
type Names = { stock: Named; crypto: Named; listable: { feed: string; symbol: string } };
/** The fixture's markets (a stock token's and a crypto feed's) and the feed /new lists a first market on. */
const names = async (page: Page) => (await (await page.request.get(`${FIXTURE}/api/fixture/names`)).json()) as Names;

type SiteCounts = { sessions: number; withToken: number; withoutToken: number; otherToken: number };
const siteCounts = async (page: Page) => (await (await page.request.get(`${FIXTURE}/api/fixture/site`)).json()) as SiteCounts;
type Calls = { api: { path: string; at: number }[]; chain: { method: string; at: number }[]; chainWithOurs: string[] };
const fixtureCalls = async (page: Page) => (await (await page.request.get(`${FIXTURE}/api/fixture/calls`)).json()) as Calls;

test("the page passes Turnstile once, gets a site token, and sends it on every API call, never to the chain", async ({ page }) => {
  const { stock } = await names(page);
  const before = await siteCounts(page);
  const chainBefore = await fixtureCalls(page);
  await page.goto(`/m/${stock.market}`);
  await expect(page.getByRole("region", { name: "Take position" })).toBeVisible();
  await expect.poll(async () => (await siteCounts(page)).withToken - before.withToken, { timeout: 15_000 }).toBeGreaterThan(5);
  const after = await siteCounts(page);
  expect(after.sessions - before.sessions).toBe(1);
  expect(after.withoutToken - before.withoutToken).toBe(0);
  expect(after.otherToken - before.otherToken).toBe(0);
  await expect(page.getByText("the site's automatic browser check didn't run")).toHaveCount(0);
  // the chain is read straight from its endpoint, with no header of ours, and the API is never asked for RPC
  const calls = await fixtureCalls(page);
  expect(calls.chain.length).toBeGreaterThan(chainBefore.chain.length);
  expect(calls.chainWithOurs).toEqual([]);
  expect(calls.api.some((c) => c.path === "/api/rpc")).toBe(false);
});

test("a market tab with a wallet stays well inside the public endpoints' per-IP limits", async ({ page }) => {
  test.setTimeout(90_000);
  const { stock } = await names(page);
  await page.goto(`/m/${stock.market}`);
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket).toBeVisible();
  await burner(page);
  await expect(ticket.getByTitle("Your balance")).toContainText("HYPE", { timeout: 20_000 });
  await expectSteadyChainRate(page);
});

test("in Simple, a market tab with a wallet stays inside the same limits", async ({ page }) => {
  test.setTimeout(90_000);
  const { stock } = await names(page);
  // added after beforeEach's, so it runs after it: the Simple view, with the first-visit card still to come
  await page.addInitScript(() => {
    localStorage.setItem("view", "simple");
    localStorage.removeItem("onboarded");
  });
  await page.goto(`/m/${stock.market}`);
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket.getByRole("heading", { name: "Make your call" })).toBeVisible();
  await ticket.getByRole("button", { name: "Connect" }).click();
  await page.getByRole("dialog", { name: "Get started" }).getByRole("button", { name: /Try a spare wallet/ }).click();
  await page.getByRole("button", { name: "Open the markets" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByText("You don’t have a position here yet.")).toBeVisible({ timeout: 20_000 });
  await expectSteadyChainRate(page);
});

/** Past the first loads, a steady 40 seconds of the tab's chain reads stays under 1 a second, none with our token. */
async function expectSteadyChainRate(page: Page) {
  await page.waitForTimeout(5_000);
  const from = Date.now();
  await page.waitForTimeout(40_000);
  const calls = await fixtureCalls(page);
  const chain = calls.chain.filter((c) => c.at >= from && c.at < from + 40_000);
  const perSecond = chain.length / 40;
  // a public endpoint allows a visitor's IP a few calls a second: one tab keeps under 1
  expect(perSecond, JSON.stringify(chain.map((c) => c.method))).toBeLessThan(1);
  expect(calls.chainWithOurs).toEqual([]);
}

test("a wallet's portfolio is one API call every 30 s and reads no chain", async ({ page }) => {
  test.setTimeout(120_000);
  const { stock } = await names(page);
  // not the visitor's wallet: /p/:wallet with no wallet connected
  await page.goto("/p/0x00000000000000000000000000000000000b0b01");
  // every account holds epoch-0 UP tokens on the fixture's stock market (e2e/fixture/chain.ts)
  await expect(page.locator("#positions")).toContainText(stock.ticker, { timeout: 15_000 });
  await page.waitForTimeout(3_000);
  const from = Date.now();
  await page.waitForTimeout(60_000);
  const calls = await fixtureCalls(page);
  const inWindow = (at: number) => at >= from && at < from + 60_000;
  const portfolio = calls.api.filter((c) => c.path === "/api/portfolio" && inWindow(c.at)).length;
  const chain = calls.chain.filter((c) => inWindow(c.at));
  expect(portfolio, "GET /api/portfolio calls in a minute").toBeLessThanOrEqual(2);
  expect(chain.map((c) => c.method), "public-RPC calls in a minute").toEqual([]);
});

test("with Turnstile blocked the board still loads, without a token, and a quiet note says why", async ({ page }) => {
  const { stock } = await names(page);
  await page.route(TURNSTILE, (route) => route.abort());
  const before = await siteCounts(page);
  await page.goto("/");
  const table = page.getByRole("table", { name: "Markets" });
  await expect(table.getByRole("row", { name: stock.row, exact: true })).toBeVisible();
  await expect(page.getByRole("note").getByText("the site's automatic browser check didn't run")).toBeVisible();
  const after = await siteCounts(page);
  expect(after.sessions - before.sessions).toBe(0);
  expect(after.withToken - before.withToken).toBe(0);
  expect(after.withoutToken - before.withoutToken).toBeGreaterThan(0);
});

async function burner(page: Page) {
  await page.getByRole("button", { name: "try a burner" }).first().click();
  await expect(page.getByRole("dialog", { name: "Burner wallet" })).toBeVisible();
  await page.keyboard.press("Escape");
}

const sent = async (page: Page) => (await (await page.request.get(`${FIXTURE}/api/fixture/sent`)).json()) as { fn: string; to: string; status: string }[];

test("the board reads the API alone: a stock token's market and a crypto feed's, no chain call, no mock banner", async ({ page }) => {
  const { stock, crypto } = await names(page);
  const before = (await fixtureCalls(page)).chain.length;
  await page.goto("/");
  const table = page.getByRole("table", { name: "Markets" });
  await expect(table.getByRole("row", { name: stock.row, exact: true })).toBeVisible();
  await expect(table.getByRole("row", { name: crypto.row, exact: true })).toBeVisible();
  await expect(page.getByText("mock data")).toHaveCount(0);
  await expect(page.getByText("A simulated board")).toHaveCount(0);
  await page.waitForTimeout(2_000);
  expect((await fixtureCalls(page)).chain.length).toBe(before);
});

test("a stock market's oracle names its relayed price, and its ledger lists the posted rounds with their signers", async ({ page }) => {
  const { stock } = await names(page);
  const before = (await fixtureCalls(page)).api.filter((c) => c.path === "/api/readings").length;
  // #readings opens the market's inside panel at its reading status
  await page.goto(`/m/${stock.market}#readings`);
  const oracle = page.getByRole("region", { name: "Oracle", exact: true });
  await expect(oracle).toBeVisible({ timeout: 15_000 });
  await expect(oracle).toContainText(READING.badge.relayed);
  await expect(oracle).toContainText(stock.symbol);
  await oracle.getByRole("button", { name: new RegExp(READING.ledger) }).click();
  const ledger = oracle.getByRole("table", { name: "Posted readings" });
  await expect(ledger.getByRole("row")).toHaveCount(6, { timeout: 15_000 });
  await expect(ledger).toContainText("8,342");
  const calls = (await fixtureCalls(page)).api.filter((c) => c.path === "/api/readings").length;
  expect(calls).toBeGreaterThan(before);
});

test("a burner commits through the SDK and the payee guard; the ticket waits for the first relayed price after it", async ({ page }) => {
  const { stock } = await names(page);
  await page.goto(`/m/${stock.market}`);
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket).toBeVisible();
  await burner(page);
  await ticket.getByLabel("You're committing").fill("0.05");
  // explicit payees, the wallet by default
  await expect(ticket.locator("summary")).toContainText("Shares to you · Refunds to you");
  await ticket.getByRole("button", { name: /Commit.*UP/ }).click();
  await expect(page.getByRole("status").getByText(doneCopy("Buy UP")).first()).toBeVisible({ timeout: 20_000 });
  await expect(ticket.getByLabel("Your tickets")).toContainText(`${TICKET.fills}: the first relayed price taken more than 60 s after the commit`, { timeout: 15_000 });
  const txs = await sent(page);
  expect(txs.find((t) => t.fn === "commitMint")).toMatchObject({ to: stock.market, status: "success" });
});

test("a burner lists a market on a feed on /new twice: the SDK's lister-bound salts for each listing nonce", async ({ page }) => {
  const { listable } = await names(page);
  const before = (await sent(page)).length;
  // the fake factory reverts FeedNotListable for a feed the Registry doesn't list, and SaltTaken unless both salts are
  // tx.listingSalts(lister, the feed's id, its listing nonce) at addresses with no token yet
  for (let i = 1; i <= 2; i++) {
    await page.goto(`/new?feed=${listable.feed}`);
    if (i === 1) await burner(page);
    const list = page.getByRole("button", { name: `List ${listable.symbol}`, exact: true });
    await expect(list).toBeEnabled({ timeout: 15_000 });
    await list.click();
    await expect
      .poll(async () => (await sent(page)).slice(before).filter((t) => t.fn === "createFeedMarket" && t.status === "success").length, { timeout: 20_000 })
      .toBe(i);
    await expect(page.getByText("listed", { exact: true })).toBeVisible({ timeout: 10_000 });
  }
  const listed = (await sent(page)).slice(before).filter((t) => t.fn === "createFeedMarket");
  expect(listed.map((t) => t.status)).toEqual(["success", "success"]);
});

test("the payee guard refuses a market as recipient before the wallet sees anything", async ({ page }) => {
  const { stock, crypto } = await names(page);
  await page.goto(`/m/${stock.market}`);
  const ticket = page.getByRole("region", { name: "Take position" });
  await burner(page);
  const before = (await sent(page)).length;
  await ticket.getByLabel("You're committing").fill("0.02");
  await ticket.locator("summary").click();
  await ticket.getByLabel("Shares to").fill(crypto.market);
  await ticket.getByRole("button", { name: /Commit.*UP/ }).click();
  await expect(page.getByText(GUARD_ERRORS.PayeeRefused!).first()).toBeVisible({ timeout: 15_000 });
  expect((await sent(page)).length).toBe(before);
});

test("an older epoch converts, owed HYPE is collected, and the feed shows the roll", async ({ page }) => {
  const { stock } = await names(page);
  await page.goto(`/m/${stock.market}`);
  await burner(page);
  // every account holds epoch-0 UP tokens on the fixture's stock market (its UP side rolled once)
  const epochs = page.getByRole("region", { name: "Older epochs" });
  await expect(epochs).toContainText("epoch 0", { timeout: 15_000 });
  await epochs.getByRole("button", { name: "Convert" }).click();
  await expect(page.getByRole("status").getByText(/Converted\. Same stake/).first()).toBeVisible({ timeout: 20_000 });

  const tickets = page.getByRole("region", { name: "Take position" });
  await expect(tickets.getByText("Owed to you here")).toBeVisible();
  await tickets.getByRole("button", { name: "Collect" }).click();
  await expect(page.getByRole("status").getByText(/Collected\. It's in your wallet now\./).first()).toBeVisible({ timeout: 20_000 });

  const fns = (await sent(page)).map((t) => t.fn);
  expect(fns).toEqual(expect.arrayContaining(["convert", "claim"]));

  await page.getByRole("tab", { name: "All trades" }).click();
  await expect(page.getByRole("table").filter({ hasText: "Rolled" })).toContainText("to epoch 1");
});
