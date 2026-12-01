// Smoke test of the mock board's dev build (`--mode mock`): stock tokens and relayed crypto feeds on Elysium. Market keys
// are the mock's deterministic addresses (src/data/mock/sim.ts: fakeAddress(`market:<symbol>`)).
import { expect, test } from "@playwright/test";

const TSLAX = "0x1A7C7E03879D5B190c19DF4596D215759A765083";
const TSLAON = "0x032991247692DA07755b550451c301Ada05C3E6F";
const SATURDAY = "2026-11-07T17:00:00Z"; // noon in New York: the 24/5 stock tokens are closed

test.beforeEach(async ({ page }) => {
  // skip the first-visit onboarding card, and open the Pro view (new visitors get Simple: simple.e2e.ts); each test gets
  // fresh storage, so the mock log starts empty
  await page.addInitScript(() => {
    localStorage.setItem("onboarded", "1");
    localStorage.setItem("view", "pro");
  });
});

test("the board renders stocks first, then crypto, each market with its reading badge", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const table = page.getByRole("table", { name: "Markets" });
  // the header, a header per section (stocks, crypto) and eight markets, three of them siblings
  await expect(table.getByRole("row")).toHaveCount(11);
  await expect(table.getByRole("row").nth(1)).toContainText("Stocks"); // stocks lead
  // a stock token's row: the Stock badge, its issuer and symbol, and its reading badge
  const tslax = table.getByRole("row", { name: /^TSLAx market/ });
  await expect(tslax).toContainText("Stock");
  await expect(tslax).toContainText("xStocks · TSLAx");
  await expect(tslax).toContainText("Relayed price");
  // a stock's tokens sit together under its ticker: TSLAx and TSLAon side by side, one of them its group's sibling
  const names = await table.getByRole("row").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
  const x = names.findIndex((n) => n.startsWith("TSLAx market"));
  const on = names.findIndex((n) => n.startsWith("TSLAon market"));
  expect(Math.abs(x - on)).toBe(1);
  expect(names.filter((n) => n.endsWith("sibling · same ticker"))).toHaveLength(2); // TSLA's and NVDA's
  // the group's first row names the company
  await expect(table.getByRole("row", { name: /^TSLA(x|on) market$/ })).toContainText("Tesla");
  // a crypto feed is relayed too
  await expect(table.getByRole("row", { name: "BTC market", exact: true })).toContainText("Relayed price");
  await expect(page.getByRole("link", { name: /\d+ sagittarii/ })).toBeVisible();
  await expect(page.getByRole("contentinfo")).toContainText("@sagittabroker");
});

test("the market page renders the chart, the ticket, the oracle and the upkeep calls", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("table", { name: "Markets" }).getByRole("row", { name: /^TSLAx market/ }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${TSLAX}`, "i"));
  await expect(page.getByRole("region", { name: "TSLA oracle chart" })).toBeVisible();
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket).toBeVisible();
  await expect(ticket.getByRole("button", { name: /Long/ })).toBeVisible();
  await expect(ticket.getByRole("button", { name: /Short/ })).toBeVisible();
  // one action button that follows the chosen side
  await expect(ticket.getByRole("button", { name: /^Commit.*UP/ })).toHaveCount(1);
  await expect(ticket.getByRole("button", { name: /^Commit.*DOWN/ })).toHaveCount(0);
  await ticket.getByRole("button", { name: /Short/ }).click();
  await expect(ticket.getByRole("button", { name: /^Commit.*DOWN/ })).toHaveCount(1);
  await expect(ticket.getByRole("button", { name: /^Commit.*UP/ })).toHaveCount(0);
  await ticket.getByRole("button", { name: /Long/ }).click();
  // the pots, oracle and upkeep calls fold away inside the market panel until opened
  await expect(page.getByRole("button", { name: "Settle up", exact: true })).toBeHidden();
  await page.locator("details.under-hood > summary").click();
  // the oracle names the token, its issuer and its relayed price
  await expect(page.locator("#oracle")).toContainText("xStocks · TSLAx");
  await expect(page.locator("#oracle")).toContainText("Relayed price");
  for (const chore of ["Execute", "Settle up", "Top up"]) await expect(page.getByRole("button", { name: chore, exact: true })).toBeVisible();
});

test("a link into a folded panel opens it", async ({ page }) => {
  await page.goto(`/m/${TSLAX}#chores`);
  await expect(page.getByRole("button", { name: "Settle up", exact: true })).toBeVisible();
});

test("the ticket validates, then commits through a burner", async ({ page }) => {
  await page.goto(`/m/${TSLAX}`);
  const ticket = page.getByRole("region", { name: "Take position" });
  const amount = ticket.getByLabel("You're committing");
  const commitUp = ticket.getByRole("button", { name: /Commit.*UP/ });

  await amount.fill("abc");
  await expect(ticket.getByRole("alert")).toHaveText(/Enter a number/);
  await amount.fill("0.01");
  await expect(ticket.getByRole("alert")).toHaveText(/smallest ticket is 0\.05 HYPE/);
  await amount.fill("0.05");
  await expect(ticket.getByRole("alert")).toHaveCount(0);
  await expect(ticket.getByText("Connect a wallet, or start a burner, to commit.")).toBeVisible();
  await expect(commitUp).toBeDisabled();

  // a burner holds 1 mock HYPE on this board
  await page.getByRole("button", { name: "try a burner" }).click();
  await expect(page.getByRole("dialog", { name: "Burner wallet" })).toBeVisible();
  await page.keyboard.press("Escape");
  await amount.fill("5");
  await expect(ticket.getByRole("alert")).toHaveText(/Not enough HYPE/);
  await amount.fill("0.05");
  await expect(commitUp).toBeEnabled();
  await commitUp.click();

  // delayed NAV: the commit queues and fills at the first relayed price after it
  await expect(page.getByRole("status").getByText(/It fills at the next relayed price/).first()).toBeVisible();
  await expect(ticket.getByLabel("Your tickets")).toBeVisible();

  // Max on Buy keeps a little HYPE back for gas
  await ticket.getByRole("button", { name: "Max" }).click();
  await expect(amount).toHaveValue(/^0\.9[0-9]*$/);
});

test("an absurd amount shows an error, never a blank page", async ({ page }) => {
  const nines = "9".repeat(80);
  await page.goto(`/m/${TSLAX}?amt=${nines}`);
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket.getByRole("alert")).toHaveText(/more HYPE than there is/);
  await expect(page.getByRole("region", { name: "TSLA oracle chart" })).toBeVisible();

  await page.goto(`/m/${TSLAX}?tab=redeem&amt=${nines}`);
  await expect(ticket.getByRole("alert")).toHaveText(/more shares than there are/);

  await page.goto(`/m/${TSLAX}`);
  await ticket.getByLabel("You're committing").fill(nines);
  await expect(ticket.getByRole("alert")).toHaveText(/more HYPE than there is/);
  await expect(ticket.getByRole("button", { name: /Commit.*UP/ })).toBeDisabled();
});

test("siblings sit under their lead on the board, first in the switcher, and grouped in the all-markets sheet", async ({ page }) => {
  await page.goto("/");
  const table = page.getByRole("table", { name: "Markets" });
  // the second SOL / USD market sits right under the first, labelled, with its own version, age and address tag
  const rows = table.getByRole("row");
  const names = await rows.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  const lead = names.indexOf("SOL market");
  expect(names[lead + 1]).toBe("SOL market, sibling · same feed");
  await expect(table.getByRole("row", { name: "SOL market", exact: true })).toContainText("+1 sibling");
  await expect(table.getByRole("row", { name: "SOL market, sibling · same feed" })).toContainText(/v1 · listed \d+d ago · [0-9a-f]{12}/);

  // /m/sol-usd is the feed's lead market (its first listed): its sibling is the first pill, labelled
  await page.goto("/m/sol-usd");
  await expect(page.getByRole("region", { name: "SOL oracle chart" })).toBeVisible();
  const pills = page.getByRole("navigation", { name: "Switch market" });
  const sib = pills.getByRole("link").first();
  await expect(sib).toContainText(/same feed · \d+d · pots [\d.,]+ HYPE/);
  const sibKey = (await sib.getAttribute("href"))!.replace(/^\/m\//, "").replace(/\?.*$/, "");

  // the sheet groups the two SOL markets: the lead with "+1 sibling", the other marked as its sibling
  await pills.getByRole("button", { name: /All markets/ }).click();
  const sheet = page.getByRole("dialog", { name: "All markets" });
  // it opens under its button with the left edges aligned, kept inside the viewport (owner, 2026-11-09)
  const btn = (await pills.getByRole("button", { name: /All markets/ }).boundingBox())!;
  const box = (await sheet.boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(Math.abs(box.x - Math.max(12, Math.min(btn.x, width - box.width - 12)))).toBeLessThan(2);
  expect(box.y).toBeGreaterThanOrEqual(btn.y + btn.height);
  await expect(sheet.getByRole("link").filter({ hasText: "+1 sibling" }).filter({ hasText: "$SOL" })).toHaveCount(1);
  await expect(sheet.getByRole("link").filter({ hasText: "sibling · same feed" })).toHaveAttribute("href", `/m/${sibKey}`);
  await page.keyboard.press("Escape");

  // the sibling's own link, sol-usd-<its tag>, opens it; its first pill is the lead, whose first pill is the sibling again
  await page.goto(`/m/sol-usd-${sibKey.slice(-12).toLowerCase()}`);
  await expect(page.getByRole("region", { name: "SOL oracle chart" })).toBeVisible();
  const back = page.getByRole("navigation", { name: "Switch market" }).getByRole("link").first();
  await expect(back).toContainText("same feed");
  await back.click();
  await expect(page.getByRole("navigation", { name: "Switch market" }).getByRole("link").first()).toHaveAttribute("href", `/m/${sibKey}`);
});

test("a stock's tokens are siblings by ticker: TSLAx's first pill is Ondo's TSLAon", async ({ page }) => {
  await page.goto(`/m/${TSLAX}`);
  await expect(page.getByRole("region", { name: "TSLA oracle chart" })).toBeVisible();
  const sib = page.getByRole("navigation", { name: "Switch market" }).getByRole("link").first();
  await expect(sib).toHaveAttribute("href", `/m/${TSLAON}`);
  await expect(sib).toContainText("same ticker");
  // the token's own symbol is its link: /m/tslax opens the same market
  await page.goto("/m/tslax");
  await expect(page.getByRole("navigation", { name: "Switch market" }).getByRole("link").first()).toHaveAttribute("href", `/m/${TSLAON}`);
});

test("a 24/5 stock token shows its weekend closure and the gap rule", async ({ page }) => {
  await page.goto(`/m/${TSLAON}?mockAt=${SATURDAY}`);
  // the oracle panel's session line sits inside the market panel, folded until opened
  await page.locator("details.under-hood > summary").click();
  await expect(page.locator("#oracle")).toContainText("Its stock's market is closed · weekend");
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket).toContainText("closed for the weekend");
  // the reopening reading pays the closure's move; a weekend ticket fills at the reading after it
  await expect(ticket).toContainText("pays the whole closure's move but fills nothing new");
  await expect(ticket).toContainText("fills at the reading after that");
});

test("the footer: the docs on the left, X, Telegram, GitHub and the hype switch on the right, then Privacy and Terms", async ({ page }) => {
  await page.goto("/");
  const foot = page.getByRole("contentinfo");
  await expect(foot.getByRole("link", { name: "docs.sagitta.broker" })).toHaveAttribute("href", "https://docs.sagitta.broker");
  // each mark is hidden, so the link's name is its text
  await expect(foot.getByRole("link", { name: "@sagittabroker", exact: true })).toHaveAttribute("href", "https://x.com/sagittabroker");
  await expect(foot.getByRole("link", { name: "t.me/sagittabroker", exact: true })).toHaveAttribute("href", "https://t.me/sagittabroker");
  await expect(foot.getByRole("link", { name: "GitHub", exact: true })).toHaveAttribute("href", "https://github.com/bryceweiner/sagitta.broker");
  await expect(foot.locator("svg.mark")).toHaveCount(3);
  await expect(foot.getByRole("button", { name: "hype toasts on" })).toBeVisible();
  await expect(foot.getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "https://docs.sagitta.broker/privacy/");
  await expect(foot.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://docs.sagitta.broker/terms/");
  await expect(foot).not.toContainText("/api/");
  // wide: one row, the docs flush left and the socials flush right
  const docs = (await foot.locator(".foot-docs").boundingBox())!;
  const social = (await foot.locator(".foot-social").boundingBox())!;
  const box = (await foot.boundingBox())!;
  expect(Math.abs(docs.y - social.y)).toBeLessThan(4);
  expect(docs.x - box.x).toBeLessThan(2);
  expect(box.x + box.width - (social.x + social.width)).toBeLessThan(2);
  // a phone: the footer wraps inside the 16px gutters and never runs wider than the screen
  await page.setViewportSize({ width: 360, height: 780 });
  await foot.scrollIntoViewIfNeeded();
  const width = await page.evaluate(() => document.documentElement.clientWidth);
  expect(await foot.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const el of await foot.locator("a, button").all()) {
    const b = (await el.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(16 - 0.5);
    expect(b.x + b.width).toBeLessThanOrEqual(width - 16 + 0.5);
  }
});

test("screenshots @shots", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("table", { name: "Markets" }).getByRole("row")).toHaveCount(11);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: "docs/screenshots/board.png" });

  await page.goto(`/m/${TSLAX}?amt=0.05`);
  await page.getByRole("button", { name: "try a burner" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Take position" }).getByRole("button", { name: /Commit.*UP/ })).toBeEnabled();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: "docs/screenshots/market-tslax.png" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/m/${TSLAON}?mockAt=${SATURDAY}&amt=0.1`);
  await page.getByRole("region", { name: "Take position" }).scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, -90));
  await page.waitForTimeout(800);
  await page.screenshot({ path: "docs/screenshots/market-tslaon-weekend-mobile.png" });
});

test("the arena page is in no menu: reachable by URL, linked from no menu or board", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("table", { name: "Markets" })).toBeVisible();
  // no menu entry, no link anywhere on the board
  await expect(page.locator('a[href^="/arena"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^Arena$/ })).toHaveCount(0);
  await page.goto("/arena");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(/agents/i);
  // the page's own filters link to itself; the menus still have no entry for it
  await expect(page.locator('nav a[href^="/arena"], header a[href^="/arena"]')).toHaveCount(0);
});

test("Markets in the nav moves down to the Markets section", async ({ page }) => {
  const markets = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Markets" });
  const section = page.locator("#markets");
  // at the section: its top at the top of the view, or the page scrolled as far down as it goes (a short board)
  const atSection = () =>
    page.evaluate(() => {
      const top = document.getElementById("markets")?.getBoundingClientRect().top ?? Infinity;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      return { top: Math.round(top), scrolled: window.scrollY, max, ok: Math.abs(top) < 160 || window.scrollY >= max - 2 };
    });
  await page.goto("/m/tslax");
  await markets.click();
  await expect(page).toHaveURL(/\/#markets$/);
  await expect(section).toBeInViewport();
  await expect.poll(async () => (await atSection()).ok, { message: JSON.stringify(await atSection()) }).toBe(true);
  // clicking it again from the board itself scrolls back down to the section
  await page.evaluate(() => window.scrollTo({ top: 0 }));
  await markets.click();
  await expect.poll(async () => (await atSection()).ok).toBe(true);
  expect((await atSection()).scrolled).toBeGreaterThan(0);
});
