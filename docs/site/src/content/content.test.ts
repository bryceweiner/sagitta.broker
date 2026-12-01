// Guards on the docs pages that the build alone would not catch.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { ELYSIUM } from "../lib/chain";
import { DEPLOYMENT_ROWS, deployment, deploymentRows, deploymentTable, MAINNET_RECORD } from "../lib/deployments";
import { SOURCE_ROOT, sourceFile } from "../lib/sources";

const docsDir = join(import.meta.dir, "docs");
const pages = readdirSync(docsDir, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".md") || f.endsWith(".mdx"))
  .map((f) => ({ file: relative(docsDir, join(docsDir, f)), text: readFileSync(join(docsDir, f), "utf8") }));

/** The YAML frontmatter of a page, as raw text. */
const frontmatter = (text: string) => /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";

/** What a page ships in production: staging-only blocks and component import lines dropped. */
const shipped = (text: string) =>
  text.replace(/^import \w+ from "[^"]+\.astro";$/gm, "").replace(/<StagingOnly>[\s\S]*?<\/StagingOnly>/g, "");

test("there are pages to check", () => {
  expect(pages.length).toBeGreaterThan(20);
});

describe("every page", () => {
  for (const { file, text } of pages) {
    test(`${file} has a title and a description`, () => {
      const fm = frontmatter(text);
      expect(fm, file).toMatch(/^title: \S/m);
      if (!file.startsWith("404")) expect(fm, file).toMatch(/^description: \S/m);
    });

    test(`${file} never uses Starlight's draft flag, which drops a page from builds`, () => {
      expect(frontmatter(text), file).not.toMatch(/^draft:/m);
    });

    test(`${file} names no testnet, staging build, mock or draft outside <StagingOnly>`, () => {
      // The production build may ship none of these (scripts/check-shipping.ts checks the built site). Staging-only
      // content goes inside <StagingOnly>, which production never renders; this catches a slip before a build does.
      // A component's import line names a file, not shipped text.
      expect(shipped(text), file).not.toMatch(/testnet|staging|mock|draft|faucet|(?<!\w)99,?801(?!\w)/i);
    });

    test(`${file} avoids Starlight components that load a native module at render time`, () => {
      // Steps, Tabs, TabItem and FileTree load satteri's native binding, which can't be bundled (astro.config.ts).
      expect(text, file).not.toMatch(/import\s*\{[^}]*\b(Steps|Tabs|TabItem|FileTree)\b[^}]*\}\s*from\s*["']@astrojs\/starlight\/components["']/);
    });

    test(`${file} states fill timing one way`, () => {
      // When a ticket fills is defined once, in the glossary's "First reading after a commit" (#first-reading).
      // "The next reading" is how two rules crept in, so it is never used; every page that says "first reading
      // after" links the definition.
      expect(text, file).not.toMatch(/\bnext (price )?reading\b/i);
      if (file !== "glossary.mdx" && /first (price )?reading after/i.test(text)) {
        expect(text, file).toContain("](/glossary/#first-reading)");
      }
    });

    test(`${file} links pages with a trailing slash`, () => {
      // Root-relative Markdown links to pages: [text](/path) must be [text](/path/) (trailingSlash: "always").
      const bad = [...text.matchAll(/\]\((\/[^)#\s]*)(#[^)\s]*)?\)/g)]
        .map((m) => m[1]!)
        .filter((path) => !path.endsWith("/") && !/\.[a-z0-9]+$/i.test(path));
      expect(bad, file).toEqual([]);
    });
  }
});

// The pages describe Sagitta on Elysium, settled in HYPE, and nothing from the build this line was cut from may come
// back: its chain as Sagitta's home, its unit, its chain ID, its V3 pool readings, quote markets and proof routes.
// Memecoin markets are back (docs/decisions.md, "Elysium memecoins"): Robinhood Chain is a memecoin origin, Pons its
// launchpad, ETH a Pons coin's quote (never an amount) and Montra coins have price proofs. Each pattern is matched against
// the whole page, code samples included, and against the components and libraries that print text into the pages.
const OLD_WORDS: readonly [what: string, pattern: RegExp][] = [
  ["the old chain", /Robinhood(?! Chain)|(?:Sagitta|settles?|settled|deployed|runs) on Robinhood Chain/i],
  ["its chain ID", /(?<![\w,.])4,?663(?![\w,])/],
  ["ETH as an amount", /\d\s*W?ETH\b/],
  ["ETH as the settlement coin", /settle[sd]?(?: \w+)? in (?:native )?ETH\b/i],
  ["ether", /\bether\b/i],
  ["its explorer", /blockscout/i],
  ["its RPC fallback", /publicnode/i],
  ["its proof routes", /proofs-due|\/api\/prove\b/i],
  ["its V3 readings and quote markets", /two-observation|quote market/i],
  ["a milestone code", /\bE(?:[0-9]|10)\b|\bS\d{1,2}[ab]?\b|\bM[0-8]\b/],
];

describe("nothing from the build this line was cut from", () => {
  // src/lib/sources.ts is left out: only the tests import it, and it reads Solidity's own units (`ether`).
  const extra = ["../components", "../lib"].flatMap((dir) =>
    readdirSync(join(import.meta.dir, dir))
      .filter((f) => (f.endsWith(".astro") || f.endsWith(".ts")) && !f.endsWith(".test.ts") && f !== "sources.ts")
      .map((f) => ({ file: `${dir.slice(3)}/${f}`, text: readFileSync(join(import.meta.dir, dir, f), "utf8") })),
  );
  const config = { file: "astro.config.ts", text: readFileSync(join(import.meta.dir, "..", "..", "astro.config.ts"), "utf8") };
  for (const { file, text } of [...pages, ...extra, config]) {
    test(file, () => {
      expect(OLD_WORDS.filter(([, p]) => p.test(text)).map(([what]) => what), file).toEqual([]);
    });
  }

  test("the guard catches what it should, and lets the pages' own words through", () => {
    const hit = (s: string) => OLD_WORDS.filter(([, p]) => p.test(s)).map(([what]) => what);
    expect(hit("settled in native ETH")).toEqual(["ETH as the settlement coin"]);
    expect(hit("Sagitta on Robinhood Chain, chain 4663")).toEqual(["the old chain", "its chain ID"]);
    expect(hit("Robinhood's stock tokens")).toEqual(["the old chain"]);
    expect(hit("a 0.001 ETH mint, 2 WETH")).toEqual(["ETH as an amount"]);
    expect(hit("GET /api/proofs-due, then POST /api/prove")).toEqual(["its proof routes"]);
    expect(hit("the two-observation reading of a quote market")).toEqual(["its V3 readings and quote markets"]);
    expect(hit("lands with E8")).toEqual(["a milestone code"]);
    expect(hit("lands with M7")).toEqual(["a milestone code"]);
    // what Elysium's pages say
    expect(hit("settled in HYPE, WHYPE never a payee, navE36, ETHTransferFailed, a $SAGITTA burn on Montra, 1.6e14, 0.5 gwei, chain 99901")).toEqual([]);
    // and its memecoin pages
    expect(hit("Pons V2 coins on Robinhood Chain, quoted in ETH: a memecoin's price proofs, proof fee, make-whole, held pushes and manipulation cost")).toEqual([]);
    expect(hit("SOL, ETH or HYPE; the native-ETH pool; reserved: SAGITTA, HYPE, WHYPE, ETH and WETH; wrapped ETH")).toEqual([]);
  });
});

describe("claims corrected against the contracts", () => {
  // Each was found wrong in review (2026-11-06) and fixed on every page; none may come back. `why` is what the code does.
  const CORRECTED: readonly { pattern: RegExp; why: string }[] = [
    { pattern: /2<sup>127<\/sup>(?! base units)/, why: "SettleMath.MAX_SUPPLY is 2^127 base units, about 1.7 × 10^20 tokens" },
    {
      pattern: /new version stops mints|old version's mints stop|when a version is replaced, its mints stop|old\s+version stops taking mints/i,
      why: "Registry.addVersion leaves every older version live; only sunsetVersion (or a pause) closes its gate",
    },
    {
      pattern: /contract that can't be paid/i,
      why: "Market._badAccount is a fixed list; any other contract is credited to owed and claims with claim(to)",
    },
    { pattern: /fee on every later mint/i, why: "commitMint pays the referrer it binds on that same mint (Market.commitMint)" },
    {
      pattern: /Filled at that reading: every mint|mints still waiting are refunded\. See/i,
      why: "a ticket committed before retire() fills at its own reading (Market._barrier); only a Silent freeze refunds",
    },
    {
      pattern: /repeated price (?:is skipped|fills no|carries no new price)|held value carries no new price/i,
      why: "FeedReading no longer skips a held round: a repeated relayed price is a reading (docs/decisions.md, Flags)",
    },
    {
      pattern: /more than 23 hours after the one before it[^.]*fills no/i,
      why: "a closure comes from the signed CLOSURE flag, never from 23 hours of silence on chain (FeedReading.next)",
    },
  ];
  for (const { pattern, why } of CORRECTED) {
    test(`no page claims ${pattern}`, () => {
      expect(pages.filter((p) => pattern.test(p.text)).map((p) => p.file), why).toEqual([]);
    });
  }

  test("the Chainlink page lists the requester gate and the feed owner among setFeed's checks", () => {
    const text = pages.find((p) => p.file === "markets/chainlink.mdx")!.text;
    for (const check of ["requester access controller", "setFeedOwner", "proposed aggregator", "18 decimals", "2<sup>16</sup>"]) {
      expect(text, check).toContain(check);
    }
  });

  test("the timelock's powers include the feed owner on Parameters and Security", () => {
    for (const file of ["parameters.mdx", "security.mdx"]) {
      expect(pages.find((p) => p.file === file)!.text, file).toContain("feed owner every new feed must have");
    }
  });
});

test("public pages carry no port header: their provenance is in docs/port-map.md", () => {
  // Owner, 2026-11-07: the docs are for the public, so they name no reference project, not even in a frontmatter comment.
  for (const { file, text } of pages) expect(text, file).not.toMatch(/^\s*#\s*port of /im);
});

// Owner, 2026-11-09: text that describes ways to hurt other users "is informing bad actors how to hurt people outside
// of the intent of the platform". Pages and notes state rules, outcomes and the reason for each rule; they never walk
// through an attack. These phrases are the shapes such walkthroughs took.
const RECIPES: readonly RegExp[] = [
  /only (?:one )?(?:party )?(?:is )?posting/i,
  /choose which (?:prices?|of the remaining)/i,
  /withh[oe]ld/i,
  /pushed up beforehand/i,
  /tip which pot/i,
  /made for the purpose/i,
  /disclosed, not prevented/i,
];

test("public pages explain rules, never how to abuse them", () => {
  for (const { file, text } of pages) {
    for (const r of [...RECIPES, /\bden(?:y|ied|ying|ial)\b/i]) expect(text, `${file}: ${r}`).not.toMatch(r);
  }
});

const repo = join(import.meta.dir, "..", "..", "..", "..");

describe("the repository's notes explain rules, never how to abuse them", () => {
  // The repository goes public at launch, so its design notes, runbooks and READMEs keep the pages' rule (owner,
  // 2026-11-09). Inline code is left out: a test, suite or handler name (`test_soleWithholder…`, `attack/`) is an id.
  // "Deny" stays allowed here (`--deny warnings`, `X-Frame-Options: DENY`); "attack" too, for the attack suites.
  const NOTE_RECIPES: readonly RegExp[] = [
    ...RECIPES,
    /\battackers?\b/i,
    /\bgrief/i,
    /\bvictims?\b/i,
    /\bsacrificial\b/i,
    /\bPoCs?\b/,
    /\b(?:sole|lone) (?:poster|withholder|actor|prover|executor|keeper)s?\b/i,
    /targeted denial/i,
    /\bden(?:y|ies|ied|ying|ial)\b[^.\n]{0,20}\bexits?\b/i,
    /\bsandwich/i,
    /\bfront-?run/i,
    /kill switch/i,
  ];
  const SKIP = new Set(["node_modules", "dependencies", "dist", "dist-staging", "out", "cache", "broadcast", "data"]);
  const markdown = (dir: string): string[] =>
    readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return SKIP.has(e.name) || path === join("docs", "site") ? [] : markdown(path);
      return e.isFile() && e.name.endsWith(".md") ? [path] : [];
    });
  // The public repository's tree is git archive's, and .gitattributes export-ignores CLAUDE.md, the design notes,
  // decisions and runbooks and most READMEs: there each note is checked where the tree has it. This repository's own
  // checkout, which CLAUDE.md marks, reads every one, and the notes below must be found in it.
  const here = existsSync(join(repo, "CLAUDE.md"));
  const notes = ["docs", "contracts", "services", "packages", "infra", "scripts", "app", ".github"]
    .flatMap(markdown)
    .concat(["README.md", "CLAUDE.md", "docs/site/README.md"])
    .filter((file) => here || existsSync(join(repo, file)))
    .map((file) => ({ file, text: readFileSync(join(repo, file), "utf8") }));

  test.skipIf(!here)("the notes are found", () => {
    for (const file of ["docs/design/core.md", "docs/design/impl-notes.md", "docs/decisions.md", "contracts/test/README.md", "docs/site/README.md"]) {
      expect(notes.map((n) => n.file)).toContain(file);
    }
  });

  for (const { file, text } of notes) {
    test(`${file} walks through no way to hurt users or the system`, () => {
      const prose = text.replace(/`[^`\n]*`/g, "``");
      expect(NOTE_RECIPES.filter((r) => r.test(prose)).map(String), file).toEqual([]);
    });
  }
});

describe("the mainnet deployment", () => {
  const recordPath = join(repo, MAINNET_RECORD);
  const record: unknown = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : undefined;

  test("the docs read Elysium's record, never another chain's", () => {
    expect(MAINNET_RECORD).toBe(`packages/config/src/deployments/${ELYSIUM.id}.json`);
    expect(ELYSIUM.id).toBe(99_901);
  });

  test("the mainnet record, if there is one, is pending or a full deployment on Elysium", () => {
    // deploymentRows throws on a malformed record, which would also fail the build
    const rows = deploymentRows(record);
    if (rows) expect(rows.map((r) => r.name)).toEqual(DEPLOYMENT_ROWS.map(([name]) => name));
  });

  /** A deployed record in the shape packages/config/scripts/elysium-record.ts writes (docs/decisions.md, "Elysium records"). */
  const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  const W = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  const full = {
    chainId: ELYSIUM.id,
    status: "deployed",
    startBlock: 12_345_678,
    timelockDelay: 259_200,
    weth: A(99),
    core: {
      timelock: A(12),
      burnVault: A(10),
      registry: A(1),
      signerSet: A(8),
      marketImpl: A(3),
      marketFacets: [A(4), A(5), A(6), A(7)],
      factory: A(2),
      // the factory's side-token implementation: packages/config's record carries it (one field beyond shared decision 2)
      sideImpl: A(22),
      v4StateRoots: A(11),
      // version 2 (Montra coins) on V4StateRoots: packages/config's record carries it; the table's row comes with the
      // memecoin pages
      v4Factory: A(23),
      hypeUsd: A(9),
    },
    feeds: [
      { symbol: "BTC", source: W(1), feed: A(31), decimals: 8, description: "BTC / USD", feedClass: "Crypto" },
      { symbol: "TSLA", source: W(2), feed: A(32), decimals: 18, description: "TSLAx / USD", feedClass: "Equity24x5" },
      // stock tokens of different issuers share a stem; only the source is unique
      { symbol: "TSLA", source: W(3), feed: A(33), decimals: 18, description: "TSLAon / USD", feedClass: "Equity24x5" },
    ],
    burn: { token: A(13), poolId: W(77), oracle: A(14), priceSource: A(15), burner: A(16), skimBps: 300, maxSpend: "50000000000000000" },
    governance: { safe: A(17), guardian: A(18), sentinel: A(19), signers: [A(20), A(21)], threshold: 1 },
  };
  // the table's order: the core (the SideToken implementation after the Market's facets), the burn, governance
  const order = [1, 2, 3, 4, 5, 6, 7, 22, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map(A);

  test("a deployed record gives every address, the price signers and the launch feeds", () => {
    expect(deploymentRows(full)?.map((r): string => r.address)).toEqual(order);
    expect(deploymentTable(full).map((r): string | null => r.address)).toEqual(order);
    const d = deployment(full)!;
    expect(d.signers as string[]).toEqual([A(20), A(21)]);
    expect(d.threshold).toBe(1);
    expect(d.poolId as string | null).toBe(W(77));
    expect(d.feeds.map((f) => [f.symbol, f.feed, f.feedClass])).toEqual([
      ["BTC", A(31), "Crypto"],
      ["TSLA", A(32), "Equity24x5"],
      ["TSLA", A(33), "Equity24x5"],
    ]);
  });

  test("a pending or absent record never throws: every contract, with no address", () => {
    // a pending record is read no further than its chain and status, whatever else it carries
    const pending = [undefined, { chainId: ELYSIUM.id, status: "pending" }, { ...full, status: "pending", core: null, feeds: "later", burn: 7 }];
    for (const raw of pending) {
      expect(deploymentRows(raw)).toBeNull();
      expect(deployment(raw)).toBeNull();
      const table = deploymentTable(raw);
      expect(table.map((r) => r.name)).toEqual(DEPLOYMENT_ROWS.map(([name]) => name));
      expect(table.map((r) => r.role)).toEqual(DEPLOYMENT_ROWS.map(([, , role]) => role));
      expect(table.every((r) => r.address === null)).toBe(true);
    }
  });

  test("a malformed deployed record, or another chain's, fails the build", () => {
    expect(() => deploymentRows({ chainId: 4_663, status: "pending" })).toThrow(/chainId is not 99901/);
    expect(() => deploymentTable({ chainId: 99_801, status: "pending" })).toThrow(/chainId is not 99901/);
    expect(() => deploymentRows({ ...full, status: "live" })).toThrow(/status/);
    expect(() => deploymentRows({ ...full, core: { ...full.core, registry: A(0) } })).toThrow(/core.registry/);
    expect(() => deploymentRows({ ...full, core: { ...full.core, marketFacets: [A(4), A(5), A(6)] } })).toThrow(/core.marketFacets/);
    const { signerSet: _s, ...noSigners } = full.core;
    expect(() => deploymentRows({ ...full, core: noSigners })).toThrow(/core.signerSet/);
    const { hypeUsd: _h, ...noHypeUsd } = full.core;
    expect(() => deploymentRows({ ...full, core: noHypeUsd })).toThrow(/core.hypeUsd/);
    const { sideImpl: _si, ...noSideImpl } = full.core;
    expect(() => deploymentRows({ ...full, core: noSideImpl })).toThrow(/core.sideImpl/);
    expect(() => deploymentRows({ ...full, burn: null })).toThrow(/burn is missing/);
    expect(() => deploymentRows({ ...full, burn: { ...full.burn, burner: "0x1" } })).toThrow(/burn.burner/);
    expect(() => deploymentRows({ ...full, burn: { ...full.burn, poolId: A(1) } })).toThrow(/burn.poolId/);
    expect(() => deploymentRows({ ...full, governance: { ...full.governance, sentinel: A(0) } })).toThrow(/governance.sentinel/);
    expect(() => deploymentRows({ ...full, governance: { ...full.governance, signers: [] } })).toThrow(/governance.signers/);
    expect(() => deploymentRows({ ...full, governance: { ...full.governance, threshold: 3 } })).toThrow(/governance.threshold/);
    const twice = [...full.feeds, { ...full.feeds[0]!, symbol: "WBTC" }];
    expect(() => deploymentRows({ ...full, feeds: twice })).toThrow(/feeds\[3\].source appears twice/);
    expect(() => deploymentRows({ ...full, feeds: [{ ...full.feeds[0]!, feedClass: "Stock" }] })).toThrow(/feeds\[0\].feedClass/);
    expect(() => deploymentRows({ ...full, feeds: [{ ...full.feeds[0]!, decimals: 19 }] })).toThrow(/feeds\[0\].decimals/);
  });

  test("off mainnet a burn-less record is whole, its burn rows without an address", () => {
    const testnet = { ...full, chainId: 99_801, burn: null };
    const table = deploymentTable(testnet, 99_801);
    for (const r of table) expect(r.address === null, r.name).toBe(DEPLOYMENT_ROWS.find(([n]) => n === r.name)![1][0] === "burn");
    expect(deployment(testnet, 99_801)?.poolId).toBeNull();
  });

  test.skipIf(!/marketFacets/.test(sourceFile("packages/config/src/deployments/types.ts") ?? ""))(
    "the docs read a record as packages/config's own parser does, whenever it is in the checkout",
    async () => {
      const types = (await import(join(SOURCE_ROOT, "packages/config/src/deployments/types.ts"))) as {
        parseElysiumDeployment?: (raw: unknown, chainId: number) => unknown;
      };
      expect(typeof types.parseElysiumDeployment).toBe("function");
      const parsed = types.parseElysiumDeployment!(full, ELYSIUM.id) as Record<string, Record<string, unknown>>;
      // every address the page shows is the one packages/config hands its clients
      for (const [name, [group, key, index]] of DEPLOYMENT_ROWS.map(([n, p]) => [n, p] as const)) {
        const value = (parsed[group] as Record<string, unknown>)[key];
        const want = index === undefined ? value : (value as unknown[])[index];
        expect(String(want).toLowerCase(), name).toBe(deploymentTable(full).find((r) => r.name === name)!.address!.toLowerCase());
      }
      expect(types.parseElysiumDeployment!({ chainId: ELYSIUM.id, status: "pending" }, ELYSIUM.id)).toBeNull();
    },
  );

  test("the Deployments component reads MAINNET_RECORD, and the Contracts page renders it, the testnet only in staging", () => {
    const component = readFileSync(join(import.meta.dir, "..", "components", "Deployments.astro"), "utf8");
    const glob = /import\.meta\.glob\("([^"]+)"/.exec(component)?.[1];
    expect(glob, "Deployments.astro has no import.meta.glob").toBeDefined();
    expect(resolve(join(import.meta.dir, "..", "components"), glob!)).toBe(recordPath);
    const contracts = pages.find((p) => p.file === "contracts.mdx")!.text;
    expect(contracts).toMatch(/^## Deployments\n\n<Deployments \/>$/m);
    expect(contracts).toMatch(/<StagingOnly>\s*<TestnetContracts \/>\s*<\/StagingOnly>/);
  });

  test("the chain contract tables import packages/config's Elysium modules, the testnet's only where staging renders it", () => {
    const component = (name: string) => readFileSync(join(import.meta.dir, "..", "components", name), "utf8");
    expect(component("ChainContracts.astro")).toContain('from "@sagitta/config/elysium";');
    expect(component("TestnetContracts.astro")).toContain('from "@sagitta/config/elysium-testnet";');
    // every other shipped source of the site stays off the testnet module (packages/config's deployments test lists
    // ChainTable.astro and TestnetContracts.astro as its staging-only sources)
    const sources = ["../components", "../lib", "../content/docs"].flatMap((dir) =>
      readdirSync(join(import.meta.dir, dir), { recursive: true, encoding: "utf8" })
        .filter((f) => /\.(astro|ts|mdx?)$/.test(f) && !f.endsWith(".test.ts"))
        .map((f) => join(dir, f)),
    );
    const importers = sources.filter((f) => /["']@sagitta\/config\/elysium-testnet["']/.test(readFileSync(join(import.meta.dir, f), "utf8")));
    expect(importers.map((f) => f.replace(/^\.\.\/components\//, "")).sort()).toEqual(["ChainTable.astro", "TestnetContracts.astro"]);
  });
});
