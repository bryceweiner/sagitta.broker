// The relayed-price disclosure, page by page: every page that describes relayed prices says who signs them and links
// the readings' public record (`GET /api/readings`), the trust is stated as rules, and each checklist item's page states
// its key facts with every number rendered from src/lib/params.ts. A page is checked as a reader sees it (./pages.ts).
// Where the code of record is in the checkout (the relay contracts, the feed reader, the launch parameters), the facts
// are held to it as well (src/lib/sources.ts).
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CHAINLINK_FEEDS } from "../lib/feeds";
import { P } from "../lib/params";
import { SIDEBAR } from "../lib/sidebar";
import { haveRelay, solidityConstant, sourceFile } from "../lib/sources";
import { docsDir, files, raw, rendered, sentences } from "./pages";

/** Whether a page describes relayed prices: it names a relayed price or a relayed reading. */
const describesRelayed = (file: string) => /relayed (?:prices?|readings?)/.test(rendered(file));

/** Whether a page links the readings' public record: the API page's Readings section, or the API page itself. */
const linksReadings = (file: string) => (file === "api.mdx" ? /^## Readings$/m.test(raw(file)) : /\]\(\/api\/#readings\)/.test(raw(file)));

describe("every page that describes relayed prices says who signs and links /api/readings", () => {
  const relayed = files.filter(describesRelayed);

  test("the pages that must describe relayed prices do", () => {
    for (const file of [
      "oracles/relayed-prices.mdx",
      "oracles/index.mdx",
      "markets/stock-tokens.mdx",
      "markets/index.mdx",
      "oracles/chainlink-rounds.mdx",
      "trading/delayed-nav.mdx",
      "start/how-it-works.mdx",
      "start/index.mdx",
      "start/elysium.mdx",
      "security.mdx",
      "api.mdx",
      "glossary.mdx",
    ])
      expect(relayed, file).toContain(file);
  });

  for (const file of relayed) {
    test(`${file} says who signs and links the readings`, () => {
      expect(rendered(file), `${file} names the price signers`).toMatch(/price signers?/);
      expect(linksReadings(file), `${file} links GET /api/readings (/api/#readings)`).toBe(true);
      expect(raw(file), `${file} names the endpoint`).toContain("/api/readings");
    });
  }

  test("the API page documents GET /api/readings and what each round carries", () => {
    const api = rendered("api.mdx");
    for (const fact of ["get /api/readings?market=", "the answer exactly as signed", "its reference (ref): the jupiter slot of a stock reading, or the chainlink round id of a copied round", "its signed flags", "the account that posted it, the price signers whose signatures the post carried, and the transaction that posted it"]) {
      expect(api, fact).toContain(fact);
    }
  });

  // The field names the API and Agents pages print, held to packages/api-types whenever its readings schema (the
  // relayed ledger's) is in the checkout, or in the one ELYSIUM_SOURCE_ROOT names.
  test.skipIf(sourceFile("packages/api-types/src/readings.ts") === null)("every API field the pages name is one packages/api-types defines", () => {
    const types = ["arena", "market", "portfolio", "readings", "reads", "feed", "winners", "leaders", "tx", "tokens", "misc", "keys", "primitives"]
      .map((m) => sourceFile(`packages/api-types/src/${m}.ts`) ?? "")
      .join("\n");
    const keys = new Set([...types.matchAll(/^\s+([a-z_][A-Za-z0-9_]*)\??:/gm)].map((m) => m[1]!));
    const named = new Set<string>();
    for (const file of ["api.mdx", "agents.mdx"]) {
      for (const [, name] of raw(file).matchAll(/`([a-z][a-z0-9_]*_(?:hype|usd)|hype|hypeUsd)`/g)) named.add(name!);
    }
    for (const name of ["round", "answer", "price", "observed_at", "ref", "flags", "poster", "signers", "tx", "log_index", "block", "posted_at", "feed", "path", "source", "decimals", "readings", "owed", "issuer", "ticker", "session", "badge"]) named.add(name);
    expect([...named].filter((n) => !keys.has(n)).sort(), "fields the pages name that api-types doesn't define").toEqual([]);
  });
});

interface Item {
  readonly id: string;
  readonly page: string;
  readonly facts: readonly string[];
}

// ───────────── the checklist ─────────────

const ITEMS: readonly Item[] = [
  // A. Who signs, and the bounds of that trust (stated as rules)
  { id: "A1", page: "oracles/relayed-prices.mdx", facts: ["keys on the signer list in sagitta's signer set", `up to ${P.maxSigners} keys`, `now ${P.threshold}`, "only the 72-hour timelock adds a signer or changes the threshold"] },
  { id: "A2", page: "oracles/relayed-prices.mdx", facts: ["each round needs signatures from as many listed keys as the threshold says", `now ${P.threshold}, so one key's signature is enough for a round`] },
  { id: "A3", page: "oracles/relayed-prices.mdx", facts: ["can each remove a signer at once", "only the timelock adds one back", "a key whose only powers are to remove a price signer and pause new mints"] },
  {
    id: "A4",
    page: "oracles/relayed-prices.mdx",
    facts: ["names the chain, the relayed feed it is for and the account that will post it", "its answer, its observation time, its reference and its flags", "good for that feed, that chain and that poster only"],
  },
  {
    id: "A5",
    page: "oracles/relayed-prices.mdx",
    facts: ["the price a signer signs decides each reading's move, and so how hype moves between the pots", "a signer can't take hype out of a market, change a ticket or rewrite a stored round"],
  },
  {
    id: "A6",
    page: "security.mdx",
    facts: [
      "trust in relayed prices",
      "only keys on the signer set's list sign rounds",
      `the threshold is now ${P.threshold}, so one key's signature is enough for a round`,
      "the price it signs decides each reading's move, and so how hype moves between the pots",
      `each freezes once its oldest waiting ticket, or its retirement, has had no reading for ${P.maxWait}`,
      `a market with nothing waiting freezes ${P.maxWait} after the first commit made during the silence`,
    ],
  },
  // B. The rules every relayed feed enforces
  { id: "B1", page: "oracles/relayed-prices.mdx", facts: [`lands within ${P.postWindow} of its observation`, "was observed after the feed's newest round", "was observed no later than the moment it lands"] },
  { id: "B2", page: "oracles/relayed-prices.mdx", facts: ["each round gets the next id and is kept for good", "nothing can change or remove it"] },
  { id: "B3", page: "oracles/relayed-prices.mdx", facts: ["a round observed before the feed's newest one is refused", "a feed has no admin and no upgrade path", "a feed prices markets only once the timelock lists it"] },
  // C. Stock readings
  {
    id: "C1",
    page: "oracles/relayed-prices.mdx",
    facts: ["usdpriceprescaled", "the answer is that price times 1018, rounded down, with 18 decimals, and the reference is the slot", "keeps a record of jupiter's answer with each reading it signs"],
  },
  { id: "C2", page: "markets/stock-tokens.mdx", facts: [`at the first reading observed more than ${P.feedLag} after the commit`, `a round lands within ${P.postWindow} of its observation`] },
  { id: "C3", page: "markets/stock-tokens.mdx", facts: [`at most ${P.listingFloorSlots} (${P.listingFloorTime}) behind solana's newest`, `at least ${P.listingFloorUsd} of liquidity`.toLowerCase()] },
  { id: "C4", page: "markets/stock-tokens.mdx", facts: [`every ${P.stockWatch}`, `${P.stockStrikes} failed samples in a row pause new mints`, "redemptions, waiting tickets and payouts are never affected"] },
  { id: "C5", page: "markets/stock-tokens.mdx", facts: ["the feed the signer set deploys for that token's mint, and no other"] },
  // D. The flags
  { id: "D1", page: "markets/weekends.mdx", facts: ["pays its move but fills no waiting ticket", `more than ${P.closureGap} after the token's previous price`, "their readings never carry the mark"] },
  {
    id: "D2",
    page: "oracles/splits-and-dividends.mdx",
    facts: [
      `a move of ${P.stepTicks} ticks or more`,
      "an unmarked reading always pays its whole move",
      `a split of ${P.splitMin} or more, or a reverse split as large, applied by scaling in proportion the balances that hold most of the token's supply`,
      "a narrower split, such as 5:4, or a change of balances that leaves most of the supply as it was, is not marked, and its reading pays its whole move",
    ],
  },
  // the relay applies the Chainlink rounds' Held and step rules when it copies them (docs/decisions.md, "Flags")
  {
    id: "D3",
    page: "oracles/chainlink-rounds.mdx",
    facts: [
      "a repeated price is never copied",
      "the signers copy a round only when its answer differs from the last copy's",
      // the signer flags STEP only on a copy whose move is its own (services/box/src/signer/service.ts, `skipped`)
      "the signers flag a copied round as a step when its move is its own: they saw every chainlink round since the last copy, and none of the rounds they left out moved the price",
      `on a flagged round a move of ${P.stepTicks} ticks or more`,
      "a smaller move pays in full",
      "a copy that carries the moves of rounds left out, or follows a round the signers missed, is not flagged and pays its whole move",
      "only a round the price signers flag moves that far unpaid",
    ],
  },
  // the Pots page's step rule says the same as D3 (docs fix round 4: it gave the copy's step by its size)
  {
    id: "D4",
    page: "trading/pots.mdx",
    facts: [
      `a move of ${P.stepTicks} ticks (a factor of ${P.stepFactor}) or more pays nothing`,
      "a copied chainlink round whose move is its own: they saw every chainlink round since the last copy, and none they left out moved the price",
      "a copy that carries the moves of rounds left out is not flagged and pays its whole move, however large",
    ],
  },
  // E. Copied Chainlink rounds
  {
    id: "E1",
    page: "oracles/chainlink-rounds.mdx",
    facts: ["chainlink's answer, with the feed's own decimals", "the time chainlink observed the price", "chainlink's round id, as the round's reference", `a copy must land within ${P.postWindow} of chainlink's observation`],
  },
  { id: "E2", page: "oracles/chainlink-rounds.mdx", facts: ["rounds chainlink published while nothing waited are never copied", "their copies never carry the closure mark"] },
  // F. Checks and the brake
  {
    id: "F1",
    page: "oracles/relayed-prices.mdx",
    facts: [
      "it compares a stock reading with the record of jupiter's answer kept when the reading was signed or, failing that, with its own sample of jupiter at the same slot",
      "it compares a copied round with the chainlink round on solana its reference names",
      "a round the watchdog has nothing to compare with, or can't read, goes to sagitta's operators, who check it by hand",
      "removes the keys that signed the round and pauses new mints on every market",
      "only the timelock adds a signer back or lifts the pause",
      `disagree by more than ${P.clockGate}`,
    ],
  },
  {
    id: "F2",
    page: "oracles/relayed-prices.mdx",
    facts: [
      `still has no reading ${P.maxWait} after its commit`,
      `each market freezes once its oldest waiting ticket, or its retirement, has waited ${P.maxWait} with no reading`,
      `a market with nothing waiting when signing stops holds still, and freezes ${P.maxWait} after the first commit made during the silence`,
    ],
  },
  // G. Fees
  { id: "G1", page: "trading/fees.mdx", facts: ["the bounties also pay for the price rounds the tickets wait on: there is no separate reading fee"] },
  { id: "G2", page: "keepers.mdx", facts: [`about ${P.loneTicketGas} gas, ${P.loneTicketCost} at elysium's ${P.minBaseFee} minimum base fee`, `the bounty share of a mint at the ${P.minMint} minimum is ${P.minMintBounty}`] },
  // H. Elysium itself: the chain, its coin, Montra and the Market's split
  {
    id: "H1",
    page: "start/elysium.mdx",
    facts: [
      `its chain id is ${P.chainId} and its native coin is hype`,
      "elysium has no price oracle of its own",
      "$sagitta, the house token, launches on montra",
      "one uniswap v4 pool against native hype, run through montra's hook",
      "its code is split, unchanged, into a fixed router and four fixed facets",
      "there is no upgrade path and no admin, and nothing can point a market at other code",
    ],
  },
  { id: "H2", page: "parameters.mdx", facts: ["a key set at deployment and replaced only through the timelock", `| post window | ${P.postWindow}`] },
  // I. HYPE in US dollars: a relayed feed for display only (docs/decisions.md, "HYPE/USD")
  {
    id: "I1",
    page: "oracles/relayed-prices.mdx",
    facts: [
      "it is a display price only. the registry doesn't list it, no market reads it, and nothing it says moves hype between pots",
      "deployed by the signer set",
      "hyperliquid's free public api",
      `that mid with ${P.hypeUsdDecimals} decimals, rounded down`,
      `differs from the mid by more than ${P.hypeUsdCrossCheck}`,
      `once the mid has moved ${P.hypeUsdDeviation} from the last posted price, or ${P.hypeUsdHeartbeat} after the last round's observation`,
      `the high and low, widened by ${P.hypeUsdCandleSlack}, of a hyperliquid one-minute candle its mid can come from`,
      `one that overlaps the span from ${P.clockGate} before its observation time to ${P.hypeUsdWindowAfter} after it`,
      `the signer keeps no mid whose answer took longer than ${P.hypeUsdFetchMax}`,
      "across a minute's end two candles overlap it, and the round may lie in either",
      `checked once more ${P.hypeUsdRecheck} later`,
      "it removes the keys that signed it and pauses new mints on every market",
      `no price once that round is more than ${P.hypeUsdStale} old`,
    ],
  },
  { id: "I2", page: "api.mdx", facts: ["{ hypeusd, at }", "the hype / usd relayed feed", `more than ${P.hypeUsdStale} old`, "no market reads it"] },
  {
    id: "I3",
    page: "parameters.mdx",
    facts: [`| when a round posts | once the mid has moved ${P.hypeUsdDeviation}`, `widened by ${P.hypeUsdCandleSlack}`, `from ${P.clockGate} before the round's observation to ${P.hypeUsdWindowAfter} after it`],
  },
  // J. Where the numbers come from: a stock's price per token divides each signed price by the multiplier the box reads
  // from the token's mint on Solana (services/box/src/sagitta/relayed.ts), the one input that is not Elysium's
  {
    id: "J1",
    page: "data.mdx",
    facts: [
      "every number on sagitta.broker comes from elysium but one: a stock token's multiplier, which the site reads from the token's mint on solana",
      "each signed price per base unit divided by the token's multiplier in force now",
      "the market itself reads only the signed rounds",
    ],
  },
  // K. Memecoins (docs/decisions.md, "Elysium memecoins"; docs/params-elysium.md, "Memecoins")
  {
    id: "K1",
    page: "oracles/pool-readings.mdx",
    facts: [
      `${P.poolMarks} marks, t − 10, t − 5 and t seconds`,
      "each mark is the pool's price after the last final transaction at or before it, never the pool's live state",
      "the answer is the marks' geometric mean",
      "it carries no flags, so every move pays in full",
      `the first round observed more than ${P.poolLag} after its commit`,
      `blocks at least ${P.rhDepth} below robinhood chain's head, each round checked again once the chain marks them finalized`,
      `takes up pool rounds on a ${P.poolWatchdogAdj} cycle`,
      `only a push held for ${P.poolHold}, across all three marks, moves the whole reading`,
    ],
  },
  {
    id: "K2",
    page: "markets/memecoins.mdx",
    facts: [
      "a price is in the coin's own quote: sol, eth or hype",
      "only memecoin markets carry one",
      "they sign it only for the coin's canonical pool, under a stem that names the coin",
      `and ${P.houseStems}`.toLowerCase(),
      "five from each launchpad",
      "has a montra market of its own from launch day",
      "there is no liquidity floor",
    ],
  },
  { id: "K3", page: "oracles/price-proofs.mdx", facts: ["end of second c + 1", `within ${P.proofWindow} of its second`, `${P.forfeit} of its principal`] },
  { id: "K4", page: "trading/fees.mdx", facts: [`the default is ${P.proofFee}`.toLowerCase(), `between ${P.proofFeeLo} and ${P.proofFeeHi}`.toLowerCase()] },
  { id: "K5", page: "trading/refunds.mdx", facts: [`its proof fee and ${P.forfeit} of its principal`,"sagitta's own prover had the price due and didn't post it within the proof window"] },
];

describe("the relayed-price checklist", () => {
  test("every item's page exists and is in the sidebar", () => {
    const listed = new Set(SIDEBAR.flatMap((g) => g.items));
    for (const { id, page } of ITEMS) {
      expect(existsSync(join(docsDir, page)), `${id}: ${page}`).toBe(true);
      expect(listed.has(page.replace(/\.mdx?$/, "").replace(/\/index$/, "")), `${id}: ${page} in the sidebar`).toBe(true);
    }
  });

  for (const { id, page, facts } of ITEMS) {
    test(`${id} (${page})`, () => {
      const text = rendered(page);
      for (const fact of facts) expect(text, `${id}: "${fact}"`).toContain(fact.toLowerCase());
    });
  }
});

// What the pages say the signers and the watchdog do, held to the rules of record. The signer pages state the rules
// of signing (who may sign, how many signatures a round needs, how a signer is removed), never where the keys are kept.
// Each pattern is a shape an earlier draft took.
/** Where a signing key is kept: a server, a box, which key posts when, or a price signer beside the keeper. */
const KEY_PLACES =
  /two servers|each of sagitta's (?:two )?servers|on sagitta's (?:keeper |api )?servers?|keeper(?:'s)? (?:server|machine|box)|servers? of its own|the api's server|servers do hold keys|price signer on the same server|its (?:own )?price signer|(?:the )?second (?:key |signer )?posts only when/;
const SIGNER_MOVES_NO_HYPE = /can(?:'t|not) move hype/;
const WATCHDOG_EVERY = /any (?:reading|round) that doesn't (?:recompute|match)|check(?:s|ing)?(?: of)? every (?:posted |relayed |stock |copied )*(?:reading|round|flag|mark|one)/;
/** A sentence about the watchdog's work (the keeper's list calls it "watches:"). */
const WATCHDOG_SENTENCE = /watchdog|sentinel|\bwatches:/;
/** In such a sentence, "every" claims a check of every round (every market and every exit aside). */
const WATCHDOG_SENTENCE_EVERY = /\bevery\b(?! (?:market|exit))/;
/** A relayed round said to recompute from the chain: a stock reading is Jupiter's answer for its slot. */
const RECOMPUTE_ANY = /recompute it from the (?:chain|ledger)|a relayed (?:reading|round) can be recomputed/;
/** The sentinel said to be set through the timelock: the signer set's constructor sets it, and only the timelock replaces it. */
const SENTINEL_BY_TIMELOCK = /\bset through the timelock/;
/** A signer said to choose which round fills a ticket: it chooses what it signs, and the feed's rules decide the rest. */
const SIGNER_CHOOSES = /can(?:'t|not) [^.]*?\bchoose (?:which round|a ticket's (?:target|round))/;

describe("the signers and the watchdog, as the rules of record state them", () => {
  test("no page says where the signing keys are kept: the signer pages state the rules only", () => {
    for (const file of files) expect(rendered(file), file).not.toMatch(KEY_PLACES);
  });

  test("no page says a price signer can't move HYPE: the price it signs decides how HYPE moves between the pots", () => {
    for (const file of files) expect(rendered(file), file).not.toMatch(SIGNER_MOVES_NO_HYPE);
  });

  test("no page says a signer can't choose the round a ticket fills at: it decides when a price is observed", () => {
    for (const file of files) expect(rendered(file), file).not.toMatch(SIGNER_CHOOSES);
  });

  test("no page says the watchdog checks every round: one it can't check goes to the operators", () => {
    for (const file of files) {
      const text = rendered(file);
      expect(text, file).not.toMatch(WATCHDOG_EVERY);
      for (const s of sentences(text).filter((x) => WATCHDOG_SENTENCE.test(x))) expect(s, file).not.toMatch(WATCHDOG_SENTENCE_EVERY);
    }
  });

  test("no page says a relayed round recomputes from the chain", () => {
    for (const file of files) expect(rendered(file), file).not.toMatch(RECOMPUTE_ANY);
  });

  test("the sentinel is set at deployment and replaced only through the timelock", () => {
    for (const file of ["glossary.mdx", "parameters.mdx"]) expect(rendered(file), file).toContain("a key set at deployment and replaced only through the timelock");
    for (const file of files) for (const s of sentences(rendered(file)).filter((x) => /\bsentinel\b/.test(x))) expect(s, file).not.toMatch(SENTINEL_BY_TIMELOCK);
  });

  test("the guards catch what earlier drafts said", () => {
    const lower = (s: string) => s.toLowerCase();
    const flagged = (s: string) => WATCHDOG_EVERY.test(lower(s)) || sentences(lower(s)).some((x) => WATCHDOG_SENTENCE.test(x) && WATCHDOG_SENTENCE_EVERY.test(x));
    for (const s of [
      "The list holds two keys, one on each of Sagitta's two servers.",
      "The first posts every reading; the second posts only when the first is late.",
      "posts relayed readings through the price signer on the same server",
      "Sagitta runs a keeper of its own on a server of its own, with a standby on the API's server that takes a job only once it has been due a while longer.",
      "Each night the API's databases and the keeper machine's are copied, compressed and stored in Cloudflare R2.",
    ])
      expect(lower(s), s).toMatch(KEY_PLACES);
    for (const s of [
      "Each round needs signatures from as many listed keys as the threshold says, now 1.",
      "Sagitta runs a keeper of its own, with a standby that takes a job only once it has been due a while longer.",
      "Each night the API's databases and the keeper's are copied, compressed and stored in Cloudflare R2.",
    ])
      expect(lower(s), s).not.toMatch(KEY_PLACES);
    expect(lower("A price signer can't move HYPE, change a ticket or rewrite a round.")).toMatch(SIGNER_MOVES_NO_HYPE);
    expect(lower("A signer can't take HYPE out of a market, change a ticket, choose which round fills a ticket or rewrite a stored round.")).toMatch(SIGNER_CHOOSES);
    expect(flagged("7. watches: checks every posted round against Jupiter and fires the sentinel on a mismatch")).toBe(true);
    expect(flagged("Sagitta's watchdog checks every flag a stock reading carries.")).toBe(true);
    expect(flagged("the watchdog fires it on any round that doesn't match")).toBe(true);
    expect(flagged("On any mismatch the sentinel removes the keys and pauses new mints on every market, with every exit open.")).toBe(false);
    expect(lower("A relayed round can be recomputed from the ledger by its rule.")).toMatch(RECOMPUTE_ANY);
    expect(lower("Sentinel. A key, set through the timelock, with exactly two powers")).toMatch(SENTINEL_BY_TIMELOCK);
    expect(lower("Sentinel. A key set at deployment and replaced only through the timelock")).not.toMatch(SENTINEL_BY_TIMELOCK);
  });
});

describe.skipIf(!haveRelay)("the relay, as its contracts do it", () => {
  const feed = sourceFile("contracts/src/relay/RelayedFeed.sol") ?? "";
  const signers = sourceFile("contracts/src/relay/SignerSet.sol") ?? "";
  const reader = sourceFile("contracts/src/core/lib/FeedReading.sol") ?? "";

  test("the post window, the signer cap and the flag bits are the pages' numbers", () => {
    expect(String(solidityConstant(feed, "POST_WINDOW"))).toBe(P.postWindow.split(" ")[0]!);
    expect(String(solidityConstant(signers, "MAX_SIGNERS"))).toBe(P.maxSigners);
    expect(String(solidityConstant(reader, "CLOSURE"))).toBe(P.closureFlag);
    expect(String(solidityConstant(reader, "STEP"))).toBe(P.stepFlag);
  });

  test("a feed refuses an older, a future and a late observation, and checks the signer set's signatures", () => {
    for (const rule of ["if (observedAt <= last) revert NotNewer", "if (observedAt > block.timestamp) revert FutureObservation", "if (block.timestamp > uint256(observedAt) + POST_WINDOW) revert PostWindowClosed", "ISignerSet(owner).verify("]) {
      expect(feed, rule).toContain(rule);
    }
    // what a signature covers: the poster with the round, on the feed's own domain
    expect(feed).toContain('keccak256("Post(int256 answer,uint32 observedAt,uint56 ref,uint8 flags,address poster)")');
    expect(feed).toContain('return ("Sagitta RelayedFeed", "1");');
  });

  test("only the timelock adds signers and sets the threshold; the guardian and the sentinel remove and pause", () => {
    expect(/function addSigner[\s\S]{0,120}?msg\.sender != timelock/.test(signers), "addSigner is the timelock's").toBe(true);
    expect(/function setThreshold[\s\S]{0,120}?msg\.sender != timelock/.test(signers), "setThreshold is the timelock's").toBe(true);
    expect(/function setSentinel[\s\S]{0,120}?msg\.sender != timelock/.test(signers), "setSentinel is the timelock's").toBe(true);
    expect(/function removeSigner[\s\S]{0,200}?msg\.sender != timelock && msg\.sender != guardian && msg\.sender != sentinel/.test(signers), "removeSigner: timelock, guardian or sentinel").toBe(true);
    expect(/function pause[\s\S]{0,200}?msg\.sender != guardian && msg\.sender != sentinel/.test(signers), "pause: guardian or sentinel").toBe(true);
  });

  test("a closure round matures nothing new, and a repeated price is a reading", () => {
    expect(reader).toContain("if (r.flags & CLOSURE != 0) r.time = lastTime;");
    expect(reader).not.toContain("SkipReason.Held)");
  });
});

/** A copied round's step said to come from the size of its move: the signers flag a copy when its move is its own. */
const COPY_STEP_BY_SIZE = /cop(?:y|ied)(?: chainlink)? round that moves/;
/**
 * Every Chainlink feed on Solana said to list, or Chainlink said to have no stock feeds there: its equity feeds (a
 * stock's, on an exchange's hours) are left out of the snapshot (packages/config/scripts/sol-checks.ts), so only its
 * crypto feeds list.
 */
const EVERY_CHAINLINK_FEED =
  /every (?:other )?asset with a chainlink (?:push )?feed|every (?:chainlink )?(?:push )?feed (?:chainlink publishes )?on solana|every push feed chainlink publishes|chainlink publishes [^ ]+ (?:push )?feeds on solana|chainlink has no stock feeds|each chainlink feed on solana/;

describe("the step rule and the feed list, as the signers and the snapshot do them", () => {
  test("no page flags a copied round as a step by the size of its move", () => {
    for (const file of files) expect(rendered(file), file).not.toMatch(COPY_STEP_BY_SIZE);
  });

  test("no page says every Chainlink feed on Solana lists: only its crypto feeds do", () => {
    for (const file of files) expect(rendered(file), file).not.toMatch(EVERY_CHAINLINK_FEED);
  });

  test("the guards catch what earlier drafts said", () => {
    const lower = (x: string) => x.toLowerCase();
    expect(lower("They flag a stock split, and a copied Chainlink round that moves that far.")).toMatch(COPY_STEP_BY_SIZE);
    for (const s of [
      "Every asset with a Chainlink push feed on Solana gets markets",
      "Chainlink publishes {chainlink_feeds.length} feeds on Solana, and every one lists",
      "Chainlink publishes {CHAINLINK_FEEDS.length} push feeds on Solana, and each has a relayed feed",
      "Every push feed Chainlink publishes on Solana, 13",
      "Every Chainlink feed on Solana. 13 feeds in all",
      "Chainlink has no stock feeds on Solana",
      "Each Chainlink feed on Solana has a relayed feed of its own",
    ])
      expect(lower(s), s).toMatch(EVERY_CHAINLINK_FEED);
    for (const s of ["Every crypto asset with a Chainlink push feed on Solana", "Chainlink publishes 13 crypto push feeds on Solana", "Every Chainlink crypto feed on Solana", "A market priced from one of Chainlink's push feeds on Solana"])
      expect(lower(s), s).not.toMatch(EVERY_CHAINLINK_FEED);
  });
});

describe("pages and values", () => {
  test("every {P.key} a page writes is a value params.ts renders", () => {
    for (const file of files) expect(() => rendered(file), file).not.toThrow();
  });

  test("every page that writes {P.…} imports it", () => {
    for (const file of files) if (raw(file).includes("{P.")) expect(raw(file), file).toMatch(/^import \{ P \} from "[./]+\/lib\/params";$/m);
  });

  test("the dropped pages are gone, and no page links them", () => {
    // markets/uniswap-v4 is markets/montra now, and oracles/two-observations oracles/pool-readings (their redirects)
    for (const gone of ["markets/uniswap-v4.mdx", "markets/quote-markets.mdx", "oracles/two-observations.mdx", "start/robinhood-chain.mdx"]) {
      expect(existsSync(join(docsDir, gone)), gone).toBe(false);
      const path = `/${gone.replace(/\.mdx$/, "")}/`;
      for (const file of files) expect(raw(file), `${file} links ${path}`).not.toContain(`](${path}`);
    }
  });

  test("no page says a feature isn't live", () => {
    for (const file of files) expect(rendered(file), file).not.toMatch(/not live yet|coming soon/);
  });

  test("no roadmap talk, and none of the review codes the contracts' comments use", () => {
    const WORDS: [string, RegExp][] = [
      ["soon", /(?<!as )\bsoon\b(?! as)/],
      ["coming", /\b(is|are) coming\b|\bcoming (soon|later|next)\b|\bupcoming\b/],
      ["a milestone code", /\b(c[1-9][ab]?|v4-\d+|d-\d+|i\d{2}|vf\d-\d+|p\d\.\d+[a-z]?|b[1-4])\b/],
    ];
    const bad: string[] = [];
    for (const f of files) for (const [what, re] of WORDS) {
      const m = rendered(f).match(re);
      if (m) bad.push(`${f}: ${what} ("${m[0]}")`);
    }
    expect(bad).toEqual([]);
  });

  test("no page names the cut endpoints, or the Arena page and its agent standings", () => {
    // owner, 2026-11-09: Park, Swap, companions, Stars War, NGU and the vanity grinder are cut. The API keys, the trading
    // API (/api/arena) and the command-line clients are public and documented on the Agents page; only the Arena page,
    // the agents' leaderboard, stays out of the menus and the docs
    const GONE = /\/api\/(dnfeed|dnzap|swap|legs|companions|war|warbot|ngu-\w+)\b|limits-and-keys|0x5a9177a/i;
    // the page's name, as a name (case-sensitive: the endpoint /api/arena is lowercase), its path, and its standings
    const ARENA_PAGE = [
      /\bArena\b/,
      /(?<!\/api)\/arena\b|\bagents?['’]? (standings|leaderboard|board|ranking)s?\b|\b(standings|ranking) of the (registered )?agents\b|\bregistered agents\b/i,
    ];
    const caught = (text: string) => [GONE, ...ARENA_PAGE].map((re) => text.match(re)?.[0]).find((m) => m !== undefined) ?? null;
    for (const f of files) expect(caught(raw(f)), f).toBeNull();
    for (const bad of ["the Arena", "sagitta.broker/arena", "the agent leaderboard", "standings of the registered agents", "/api/swap"]) {
      expect(caught(bad), bad).not.toBeNull();
    }
    for (const ok of ["`GET /api/arena?keeper=1`", "a free API key", "/cli/sagitta.mjs", "[Agents](/agents/)", "the leaderboards"]) {
      expect(caught(ok), ok).toBeNull();
    }
  });

  test("the Agents page documents API keys, the trading API and both command-line clients", () => {
    const agents = raw("agents.mdx");
    for (const must of ["## API keys", "## The trading API", "## sagitta.mjs", "## nash.mjs", "/api/keys/challenge", "DELETE /api/keys", "X-Api-Key", "Authorization: Bearer", "POST /api/arena", "https://sagitta.broker/cli/sagitta.mjs", "https://sagitta.broker/cli/nash.mjs", "sk_sag_"]) {
      expect(agents, must).toContain(must);
    }
    for (const kind of ["buy", "sell", "execute", "poke", "claim", "retire"]) expect(agents, kind).toContain(`| \`${kind}\` |`);
    expect(raw("api.mdx")).toContain("/agents/#api-keys");
  });

  test("the Chainlink pages count the feeds from the list", () => {
    expect(CHAINLINK_FEEDS.length).toBe(13);
    for (const file of ["markets/chainlink.mdx", "oracles/chainlink-rounds.mdx"]) expect(raw(file), file).toContain("{CHAINLINK_FEEDS.length}");
  });

  test("the values render as the pages need them", () => {
    expect(P.chainId).toBe("99901");
    expect(P.minMint).toBe("0.05 HYPE");
    expect(P.minMintLo).toBe("0.01 HYPE");
    expect(P.minMintHi).toBe("1 HYPE");
    expect(P.minRedeem).toBe("0.0001 HYPE");
    expect(P.bountyCap).toBe("0.001 HYPE");
    expect(P.bountyCapMax).toBe("0.03 HYPE");
    expect(P.dust).toBe("10⁻⁹ HYPE");
    expect(P.seed).toBe("2 × 10⁻⁹ HYPE");
    expect(P.seedWei).toBe("2 × 10⁹ wei");
    expect(P.minLive).toBe("10⁻⁶ of a token");
    expect(P.gridFee).toBe("0.00024 HYPE");
    expect(P.burnCeiling).toBe("10 HYPE");
    expect(P.launchMaxSpend).toBe("0.05 HYPE");
    expect(P.launchMaxSpendShare).toBe("0.12%");
    expect(P.hypeUsdDeviation).toBe("0.5%");
    expect(P.hypeUsdHeartbeat).toBe("1 hour");
    expect(P.hypeUsdStale).toBe("2 hours");
    expect(P.postWindow).toBe("60 seconds");
    expect(P.feedLag).toBe("60 seconds");
    expect(P.maxWait).toBe("7 days");
    expect(P.closureGap).toBe("23 hours");
    expect(P.listingFloorSlots).toBe("1,500 slots");
    expect(P.listingFloorTime).toBe("about 5 minutes");
    expect(P.listingFloorUsd).toBe("$10,000");
    expect(P.stepFactor).toBe("1.2214");
    expect(P.movePct).toBe("0.30%");
    expect(P.loneTicketGas).toBe("329,000");
    expect(P.loneTicketCost).toBe("about 0.000165 HYPE");
    expect(P.minMintBounty).toBe("0.0002 HYPE");
    expect(P.minMintSpare).toBe("22%");
    expect(P.exExecutor).toBe("0.001 HYPE");
    expect(P.exBountyRest).toBe("0.003 HYPE");
    expect(P.floorRoom).toBe("13%");
    // the Security page says one key's signature is enough for a round
    expect(P.threshold).toBe("1");
  });
});
