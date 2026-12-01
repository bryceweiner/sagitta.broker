// Simple mode on the mock board (lib/mode.ts): what a new visitor gets, the switch to Pro and back, and a buy through a
// spare wallet in the Simple trade box. Market keys are the mock's deterministic addresses (fakeAddress(`market:<symbol>`)).
import { expect, test } from "@playwright/test";
import { MOCK_HOUSE } from "./fixture/house";

const TSLAX = "0x1A7C7E03879D5B190c19DF4596D215759A765083";
const NVDAX = "0x070137E1Ee46c31103d86E95FD1C1f27Bf3450F3";
const STOCKS = ["TSLA", "NVDA", "SPY"];
/** Elysium's explorer (packages/config ELYSIUM.explorer). */
const EXPLORER = "https://elysium.kinetiq.xyz/explorer";

test("a new visitor lands in Simple: cards and plain words, no terminal", async ({ page }) => {
  await page.goto("/");
  // the rotating headline the Pro board opens with; its first passage names the stocks
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Long or short.");
  await expect(page.getByRole("button", { name: "Simple", exact: true })).toHaveAttribute("aria-pressed", "true");
  const markets = page.getByRole("region", { name: "Markets" });
  // the filter always lists all four, in this order
  await expect(markets.getByRole("tablist", { name: "Kind of market" }).getByRole("tab")).toHaveText(["All", "Stocks", "Crypto", "Memecoins"]);
  const cards = markets.getByRole("article");
  await expect(cards.first()).toBeVisible();
  // stocks lead, one card per stock (its issuers' tokens together) or feed, each with the company, the money split and an
  // Up and a Down
  const first = await cards.first().getAttribute("aria-label");
  expect(STOCKS.map((s) => `${s} market`)).toContain(first);
  const nvda = markets.getByRole("article", { name: "NVDA market" });
  await expect(nvda).toHaveCount(1);
  await expect(nvda).toContainText("NVIDIA");
  await expect(nvda).toContainText(/\d+% on Up/);
  await expect(nvda.getByRole("link", { name: "Up on NVDA" })).toHaveAttribute("href", /\?side=0$/);
  await expect(nvda.getByRole("link", { name: "Down on NVDA" })).toHaveAttribute("href", /\?side=1$/);
  // the two SOL / USD markets are one card
  await expect(markets.getByRole("article", { name: "SOL market" })).toHaveCount(1);
  // none of the terminal: no markets table, no live pill, no pop-up on its own
  await expect(page.getByRole("table", { name: "Markets" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /sagittarii/ })).toHaveCount(0);
  await page.waitForTimeout(3000);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // the exact rules fold away under #math, so the house rules' link lands here too
  await expect(page.locator("details#math")).toHaveCount(1);
});

test("the toggle switches to Pro and back, and the choice sticks", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Pro", exact: true }).click();
  await expect(page.getByRole("table", { name: "Markets" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("table", { name: "Markets" })).toBeVisible();
  await page.getByRole("button", { name: "Simple", exact: true }).click();
  await expect(page.getByRole("region", { name: "Markets" }).getByRole("article").first()).toBeVisible();
  await expect(page.getByRole("table", { name: "Markets" })).toHaveCount(0);
});

test("a ?view= link opens that view", async ({ page }) => {
  await page.goto("/?view=pro");
  await expect(page.getByRole("table", { name: "Markets" })).toBeVisible();
  await page.goto("/?view=simple");
  await expect(page.getByRole("table", { name: "Markets" })).toHaveCount(0);
});

test("the Simple trade box validates, then buys through a spare wallet", async ({ page }) => {
  await page.goto(`/m/${TSLAX}`);
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket.getByRole("heading", { name: "Make your call" })).toBeVisible();
  // the outcomes show before any amount is typed
  await expect(ticket).toContainText("If TSLA goes up 1%");
  await expect(ticket).toContainText("If TSLA goes down 1%");

  const amount = ticket.getByLabel("Amount");
  await amount.fill("abc");
  await expect(ticket.getByRole("alert")).toHaveText(/Enter a number/);
  await amount.fill("0.01");
  await expect(ticket.getByRole("alert")).toHaveText(/smallest order is 0\.05 HYPE/);

  // no wallet yet: Connect offers your own wallet or a spare one, and no API
  await ticket.getByRole("button", { name: "Connect" }).click();
  const card = page.getByRole("dialog", { name: "Get started" });
  await expect(card).toBeVisible();
  await expect(card).not.toContainText("curl");
  await card.getByRole("button", { name: /Try a spare wallet/ }).click();
  // the second step outlives the trade box's Connect (which turns into Buy): the spare wallet's address, to fund it
  await expect(page.getByRole("dialog")).toContainText("Your wallet is set up.");
  await page.getByRole("button", { name: "Open the markets" }).click();
  await expect(page.getByRole("dialog", { name: "Burner wallet" })).toBeVisible();
  await page.keyboard.press("Escape");

  await amount.fill("0.05");
  await expect(ticket.getByRole("alert")).toHaveCount(0);
  await expect(ticket).toContainText("What 0.05 HYPE could become");
  await ticket.getByRole("button", { name: "Down" }).click();
  await expect(ticket.getByRole("button", { name: "Buy Down with 0.05 HYPE" })).toBeVisible();
  await ticket.getByRole("button", { name: "Up" }).click();
  const buy = ticket.getByRole("button", { name: "Buy Up with 0.05 HYPE" });
  await expect(buy).toBeEnabled();
  await buy.click();
  await expect(page.getByRole("status").getByText(/It fills at the next relayed price/).first()).toBeVisible();
  await expect(ticket.getByLabel("Your tickets")).toBeVisible();
});

test("my positions asks for a wallet in plain words", async ({ page }) => {
  await page.goto("/me");
  await expect(page.getByText("My positions.")).toBeVisible();
  await expect(page.getByText("Your positions show up here once a wallet is connected.")).toBeVisible();
});

test("the masthead search finds a market by its token's symbol, its ticker, its company or its address, in either view", async ({ page }) => {
  for (const view of ["simple", "pro"]) {
    await page.goto(`/?view=${view}`);
    const box = page.getByRole("combobox");
    const list = page.getByRole("listbox", { name: "Markets" });
    // "/" focuses it from anywhere
    await page.locator("body").click({ position: { x: 5, y: 400 } });
    await page.keyboard.press("/");
    await expect(box).toBeFocused();
    // a ticker answers each issuer's token; a company too
    await box.fill("nvd");
    await expect(list.getByRole("option")).toHaveCount(2);
    await expect(list.getByRole("option").first()).toContainText("NVIDIA");
    await box.fill("nvidia");
    await expect(list.getByRole("option")).toHaveCount(2);
    // a token's own symbol answers that token alone
    await box.fill("nvdax");
    await expect(list.getByRole("option")).toHaveCount(1);
    await box.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/m/${NVDAX}`, "i"));
    await expect(box).toHaveValue("");
    // a feed's siblings list together; arrows pick one
    await box.fill("$sol");
    await expect(list.getByRole("option")).toHaveCount(2);
    await box.press("ArrowDown");
    await expect(list.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
    await box.press("Escape");
    await expect(list).toHaveCount(0);
    // a market's own address, and one nothing trades on
    await box.fill(TSLAX);
    await expect(list.getByRole("option")).toHaveCount(1);
    await list.getByRole("option").click();
    await expect(page).toHaveURL(new RegExp(`/m/${TSLAX}`, "i"));
    await box.fill("0x1111111111111111111111111111111111111111");
    await expect(list).toContainText("No market on this address.");
  }
});

test("launch day: $SAGITTA's address and no market yet; the coin strip names it, nothing breaks", async ({ page }) => {
  // the mock board's $SAGITTA is launch day's (e2e/fixture/house.ts): the token alone, still on its curve
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Markets" }).getByRole("article").first()).toBeVisible();
  const coin = page.locator("#coin");
  await expect(coin).toBeVisible();
  await expect(coin).toContainText("The coin · $SAGITTA");
  await expect(coin).toContainText(/Burn vault\s*[0-9.]+ HYPE/);
  // its Montra pool exists from launch, so nothing waits for a graduation: the strip says no burn has run yet
  await expect(coin).toContainText("no burn yet");
  await expect(coin).not.toContainText("graduates");
  await expect(coin).not.toContainText("in every burn so far");
  await expect(coin.getByRole("link", { name: "0x5a61…0001" })).toHaveAttribute("href", `${EXPLORER}/address/${MOCK_HOUSE}`);
  // Pro: the strip closes the board too, and the totals carry the vault
  await page.getByRole("button", { name: "Pro", exact: true }).click();
  const table = page.getByRole("table", { name: "Markets" });
  await expect(table).toBeVisible();
  await expect(page.locator("#coin")).toContainText("$SAGITTA burned");
  await expect(page.getByLabel("Live totals").locator('a[href="#coin"]')).toContainText("HYPE that buys and burns $SAGITTA");
  await expect(table.getByRole("row").filter({ hasText: "SAGITTA" })).toHaveCount(0);
  // a market page carries no burn panel: $SAGITTA's market does not exist yet
  await page.goto(`/m/${TSLAX}`);
  await expect(page.getByRole("region", { name: "Take position" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Buy-and-burn" })).toHaveCount(0);
  expect(errors).toEqual([]);
});
