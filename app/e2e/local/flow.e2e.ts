// The whole trade, through the UI, on the local stack (e2e/local/stack.ts: Sagitta deployed afresh on a local Elysium
// testnet, the box on it) with the staging build pointed at that box and node: a burner lists a market on BTC's relayed
// feed on /new, buys UP on it, fills its own ticket from the page once the round it waits for lands (Settle up, which
// applies the round and fills what it matures, or Execute), cashes out, fills again, and collects the bounties those
// fills earned. Each round is signed by the local price signer and posted by the test (e2e/local/relay.ts), observed
// more than 60 s after its ticket's commit, as the market's FEED_LAG asks. Every check reads the node itself. Every host
// but localhost is blocked, so nothing reaches a real network and nothing is broadcast.
//
// Opt-in: `bun run e2e:local` (playwright.local.config.ts). The default test run never starts it.
import { expect, test, type Page } from "@playwright/test";
import { createPublicClient, createTestClient, getAddress, http, parseEther, publicActions, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
// the SDK's generated ABIs themselves (the package's entry pulls in JSON modules Playwright's Node loader refuses)
import { marketAbi, sideTokenAbi } from "../../../packages/sdk/src/abi/index";
import { ANVIL, BOX, STACK_PORT } from "./ports";
import { localChain, postRound } from "./relay";

const BURNER_KEY: Hex = "0x7e577e577e577e577e577e577e577e577e577e577e577e577e577e577e577e57";
const burner = privateKeyToAccount(BURNER_KEY).address;
const chain = localChain(ANVIL);
const pub = createPublicClient({ chain, transport: http(ANVIL), pollingInterval: 250 });
const anvil = createTestClient({ chain, mode: "anvil", transport: http(ANVIL) }).extend(publicActions);

/** The parts of the stack's record (packages/config's ElysiumDeployment) the flow reads. */
type LocalRecord = { readonly feeds: readonly { readonly symbol: string; readonly feed: Address; readonly decimals: number }[] };
/** BTC's relayed feed, which the burner lists a market on, and its answers so far (each round a little higher). */
let btc: { feed: Address; decimals: number };
let price = 96_400n;

/** The burner's UP shares on the market (its epoch-0 token: no side rolls in this flow), and what the market owes it. */
const shares = async (market: Address) => {
  const cfg = (await pub.readContract({ address: market, abi: marketAbi, functionName: "config" })) as { upToken: Address };
  return (await pub.readContract({ address: cfg.upToken, abi: sideTokenAbi, functionName: "balanceOf", args: [burner] })) as bigint;
};
const owed = async (market: Address) => (await pub.readContract({ address: market, abi: marketAbi, functionName: "owed", args: [burner] })) as bigint;
const queue = async (market: Address) => (await pub.readContract({ address: market, abi: marketAbi, functionName: "queue" })) as readonly [bigint, bigint];
const chainNow = async () => Number((await pub.getBlock()).timestamp);

/**
 * The round the newest ticket waits for: once the node's clock is more than 60 s past the commit, a round of BTC a
 * little above the last, signed by the local price signer and posted by the keeper.
 */
async function roundAfter(commitTime: number): Promise<void> {
  await expect.poll(chainNow, { timeout: 120_000, intervals: [2_000] }).toBeGreaterThan(commitTime + 61);
  price += 100n;
  await postRound(ANVIL, btc.feed, price * 10n ** BigInt(btc.decimals));
}

/**
 * The waiting ticket filled from the market page's upkeep (#chores opens the "Inside this market" panel at it): Settle
 * up applies the posted round and fills what it matures, or Execute fills a ticket whose round is already applied.
 */
async function fillFromPage(page: Page, market: Address): Promise<void> {
  await page.goto(`/m/${market}#chores`);
  await connected(page);
  const chores = page.locator("#chores");
  const settle = chores.getByRole("button", { name: "Settle up" });
  const execute = chores.getByRole("button", { name: "Execute" });
  await expect(settle.or(execute).and(page.locator("button:enabled")).first()).toBeVisible({ timeout: 60_000 });
  if (await settle.isEnabled()) await settle.click();
  else await execute.click();
  await expect.poll(async () => (await queue(market)).join(), { timeout: 60_000 }).toMatch(/^(\d+),\1$/);
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ request }) => {
  const record = ((await (await request.get(`http://127.0.0.1:${STACK_PORT}/stack`)).json()) as { record: LocalRecord }).record;
  const f = record.feeds.find((x) => x.symbol === "BTC")!;
  btc = { feed: getAddress(f.feed), decimals: f.decimals };
  await anvil.setBalance({ address: burner, value: parseEther("10") });
});

test.beforeEach(async ({ page }) => {
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === "localhost" || host === "127.0.0.1" ? route.continue() : route.abort();
  });
  await page.addInitScript((key) => {
    localStorage.setItem("onboarded", "1");
    localStorage.setItem("view", "pro");
    localStorage.setItem("burner:v1", key);
    localStorage.setItem("burner:connected", "1");
  }, BURNER_KEY);
});

async function connected(page: Page) {
  // the stored burner reconnects on load; if this build asks first, take the burner
  const offer = page.getByRole("button", { name: /try a burner/i }).first();
  if (await offer.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await offer.click();
    await page.keyboard.press("Escape");
  }
}

let market: Address;

test("list: a burner lists a market on BTC's relayed feed on /new in one transaction, and the box indexes it", async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto(`/new?feed=${btc.feed}`);
  await connected(page);
  const list = page.getByRole("button", { name: "List $BTC", exact: true });
  await expect(list).toBeEnabled({ timeout: 60_000 });
  await list.click();
  // the factory's MarketCreated, as the box indexes it (its confirmations at a block a second) and its board shows it
  const listed = async () => {
    const r = (await (await fetch(`${BOX}/api/markets`)).json()) as { markets?: { market: Address; feed?: { proxy?: string } | null }[] };
    return r.markets?.find((m) => m.feed?.proxy?.toLowerCase() === btc.feed.toLowerCase())?.market ?? null;
  };
  await expect.poll(listed, { timeout: 180_000, intervals: [3_000] }).not.toBeNull();
  market = getAddress((await listed())!);
});

test("mint: buy UP through the ticket, then fill it from the page once the round it waits for is posted", async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto(`/m/${market}`);
  await connected(page);
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket).toBeVisible({ timeout: 60_000 });
  await ticket.getByLabel("You're committing").fill("0.05");
  await ticket.getByRole("button", { name: /Commit.*UP/ }).click();
  await expect.poll(async () => (await queue(market))[1], { timeout: 60_000 }).toBeGreaterThan(0n);
  await roundAfter(await chainNow());
  await fillFromPage(page, market);
  await expect.poll(() => shares(market), { timeout: 60_000 }).toBeGreaterThan(0n);
});

test("redeem: cash out every UP share, filled the same way", async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto(`/m/${market}`);
  await connected(page);
  const ticket = page.getByRole("region", { name: "Take position" });
  await expect(ticket).toBeVisible({ timeout: 60_000 });
  await ticket.getByRole("tab", { name: "Cash out" }).click();
  await ticket.getByRole("button", { name: "Max" }).click();
  const before = await pub.getBalance({ address: burner });
  await ticket.getByRole("button", { name: /Cash out.*UP/ }).click();
  await expect.poll(() => shares(market), { timeout: 60_000 }).toBe(0n);
  await roundAfter(await chainNow());
  await fillFromPage(page, market);
  // paid out: the burner holds more than before the cash-out, gas and all
  await expect.poll(async () => (await pub.getBalance({ address: burner })) > before, { timeout: 60_000 }).toBe(true);
});

test("claim: collect the bounties the two fills earned", async ({ page }) => {
  test.setTimeout(180_000);
  expect(await owed(market)).toBeGreaterThan(0n);
  await page.goto(`/m/${market}`);
  await connected(page);
  const tickets = page.getByRole("region", { name: "Take position" });
  await expect(tickets.getByText("Owed to you here")).toBeVisible({ timeout: 60_000 });
  await tickets.getByRole("button", { name: "Collect" }).click();
  await expect.poll(() => owed(market), { timeout: 60_000 }).toBe(0n);
});
