import { describe, expect, test } from "bun:test";
import * as copy from "./index";
import { ACTIONS, SEND, doneCopy, shortLabel } from "./send";
import { BURN_PANEL, CHORES, FEED, FOOTER, NOT_FOUND, PILLS, PUSH, READING, STOCK, TICKET, caps, roman, traders } from "./voice";
import { clock, heldStr, hype, lev, price, short, usd } from "./format";
import { OTHER_WORDS } from "./words";

describe("send flow", () => {
  test("narration, with the sequencer in place of validators", () => {
    expect(SEND.connect).toBe("Connect a wallet first.");
    expect(SEND.preparing).toBe("Preparing the transaction…");
    expect(SEND.wallet).toBe("Over to your wallet: sign to send.");
    expect(SEND.inFlight).toBe("Sent. Waiting for the sequencer to include it…");
  });
  test("every action label gets its own success line", () => {
    for (const [name, label] of Object.entries(ACTIONS)) {
      const text = typeof label === "function" ? label("UP") : label;
      expect(doneCopy(text), name).not.toBe("Confirmed.");
    }
    expect(doneCopy("Something new")).toBe("Confirmed.");
  });
  test("tickets fill at the next reading, and the lines say so", () => {
    expect(doneCopy(ACTIONS.buy("DOWN"))).toBe("Arrow loosed. Your shares price at the next reading.");
    expect(doneCopy(ACTIONS.exit("UP"))).toBe("Exit booked for the next reading. Live to aim another day.");
    expect(doneCopy("Sell DOWN")).toBe(doneCopy("Exit DOWN"));
    expect(doneCopy(ACTIONS.cashOut("UP"))).toContain("next reading");
  });
  test("the upkeep and burner lines, in our words", () => {
    expect(ACTIONS.settleUp).toBe("Settle up");
    expect(ACTIONS.tip).toBe("Top up the pots");
    expect(doneCopy(ACTIONS.settleUp)).toBe("Settled. The losing pot has paid the winner.");
    expect(doneCopy(ACTIONS.tip)).toBe("Topped up. Deeper pots, bigger swings.");
    expect(doneCopy(ACTIONS.collect)).toBe("Collected. It's in your wallet now.");
    expect(doneCopy(ACTIONS.emptyBurner)).toBe("Burner emptied. Its HYPE is on the way to you.");
  });
  test("analytics label: the first three words", () => {
    expect(shortLabel("Buy UP on PONS now")).toBe("Buy UP on");
  });
});

describe("voice", () => {
  test("traders are sagittarii", () => {
    expect(traders(1)).toBe("1 sagittarius");
    expect(traders(12)).toBe("12 sagittarii");
    expect(traders(1234)).toBe("1,234 sagittarii");
    expect(PILLS.live(12)).toBe("LIVE · 12 sagittarii · 24h");
  });
  test("the race pill", () => {
    expect(PILLS.race(3.5, 3661)).toBe("3.5 HYPE race · 01:01:01");
    expect(PILLS.hot(3599)).toBe(true);
    expect(PILLS.hot(3600)).toBe(false);
  });
  test("Roman capitals and numerals", () => {
    expect(caps("New market")).toBe("NEW MARKET");
    const cases: [number, string][] = [[1, "I"], [2, "II"], [3, "III"], [4, "IV"], [9, "IX"], [14, "XIV"], [40, "XL"], [90, "XC"], [400, "CD"], [1994, "MCMXCIV"], [2026, "MMXXVI"], [3999, "MMMCMXCIX"]];
    for (const [n, r] of cases) expect(roman(n)).toBe(r);
    for (const n of [0, -1, 4000, 1.5]) expect(roman(n)).toBe(String(n));
  });
  test("the 404 and the footer", () => {
    expect(NOT_FOUND).toEqual({ title: "No such page.", body: "That address doesn't lead anywhere on Sagitta.", back: "Back to markets" });
    expect(FOOTER.endpoints).toContain("/api/winners");
    expect(FOOTER.endpoints).toContain("/api/readings");
    expect(FOOTER.telegram("t.me/example")).toBe("Telegram · t.me/example");
  });
  test("the ticket, the push cost and the upkeep panel", () => {
    expect(TICKET.long).toBe("Long · UP");
    expect(TICKET.side("DOWN")).toBe("▼ DOWN");
    expect(TICKET.recipient).toBe("Shares or HYPE to");
    expect(PUSH.cost(0.86)).toBe("It takes 0.8600 HYPE to move this pool 1%. Pushing it is part of the game.");
    expect(PUSH.cost(null)).toBe("Push cost: still measuring.");
    expect(CHORES.title).toBe("Upkeep");
    expect(CHORES.square).toBe("The pots are level.");
    expect(CHORES.owes("UP", "DOWN", 12.3)).toBe("UP owes DOWN $12.30. The next trade settles it.");
    expect(CHORES.executeHint(1)).toBe("1 matured ticket waits. Executing pays the bounty.");
  });
  test("the readings badge, the stock and the feed copy", () => {
    expect(READING.badge).toEqual({ history: "Pool history", relayed: "Relayed price", chainlink: "Chainlink" });
    expect(READING.badgeHint.relayed).toContain("price signers");
    expect(STOCK.issuer).toEqual({ xstocks: "xStocks", ondo: "Ondo Global Markets", backpack: "Backpack" });
    expect(STOCK.rawUnit).toContain("raw unit");
    expect(FEED.waits).toContain("60 s");
    // the house token's burn on its Montra pool: no other launchpad's fee sweep
    expect(BURN_PANEL.note("SAGITTA")).toBe("Each burn buys $SAGITTA and burns it, so its price rises and DOWN pays UP.");
    expect(Object.keys(BURN_PANEL)).not.toContain("pons");
  });
  test("nothing from the other lines survives: no ETH, SOL, Robinhood Chain or another line's venues", () => {
    const strings: string[] = [];
    const walk = (v: unknown, depth = 0): void => {
      if (depth > 4) return;
      if (typeof v === "string") strings.push(v);
      else if (typeof v === "function" && v.length <= 3) {
        try {
          walk((v as (...a: unknown[]) => unknown)("UP", "DOWN", 1), depth + 1);
        } catch {
          /* a function that wants other arguments */
        }
      } else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
      else if (v && typeof v === "object") Object.values(v).forEach((x) => walk(x, depth + 1));
    };
    walk(copy);
    expect(strings.length).toBeGreaterThan(80);
    for (const s of strings) expect(s, s).not.toMatch(STRAY);
    // and the copy speaks HYPE
    expect(strings.some((s) => /\bHYPE\b/.test(s))).toBe(true);
    // Solana is named only as where a stock token's price comes from
    for (const s of strings.filter((x) => /Solana/.test(x))) expect(s, s).toContain("Jupiter's price");
  });
});

/** The other lines' words (./words.ts OTHER_WORDS, the one list every guard reads). */
const STRAY = OTHER_WORDS;

describe("format (the parts copy prints)", () => {
  test("prices and dollars", () => {
    expect(price(0.000002134)).toBe("0.0₅213400");
    expect(price(201.35)).toBe("201.350000");
    expect(price(2290.41)).toBe("2,290.41");
    expect(usd(1234.5)).toBe("$1,234.50");
    expect(usd(0.004888)).toBe("$0.00488800"); // six significant digits
    expect(usd(0)).toBe("$0");
    expect(usd(null)).toBe("—");
    expect(hype(0.0013329)).toBe("0.0013 HYPE");
  });
  test("leverage", () => {
    expect(lev(null)).toBe("—");
    expect(lev(5.24)).toBe("5.2×");
    expect(lev(117.86)).toBe("118×");
    expect(lev(1234)).toBe("1,234×");
    expect(lev(1e9)).toBe(">10,000×");
  });
  test("addresses, clocks and hold times", () => {
    expect(short("0xa11ce00000000000000000000000000000000001")).toBe("0xa11c…0001");
    expect(short("0x1234")).toBe("0x1234");
    expect(clock(3661)).toBe("01:01:01");
    expect(clock(-5)).toBe("00:00:00");
    expect(heldStr(42)).toBe("42s");
    expect(heldStr(420)).toBe("7m");
    expect(heldStr(12_600)).toBe("3.5h");
  });
});

describe("epochs and the ticket's payees", () => {
  test("convert has its own line, and the epoch words name no token by hand", async () => {
    const { EPOCHS, TICKET } = await import("./voice");
    expect(doneCopy(ACTIONS.convert("UP", 0))).toBe("Converted. Same stake, this epoch's shares.");
    expect(EPOCHS.roll("DOWN", 3)).toBe("DOWN rolled to epoch 3: a fresh token, same pot. Old tokens convert at their epoch's rate.");
    expect(TICKET.refundTo).toBe("Refunds to");
    expect(TICKET.fills).toBe("fills at the next reading");
  });
});
