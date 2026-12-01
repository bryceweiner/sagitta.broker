import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import * as mainConfig from "@sagitta/config";
import { INFRA, MAINNET, TOKENS, UNISWAP } from "@sagitta/config";
import * as testnetConfig from "@sagitta/config/testnet";
import { TESTNET, TESTNET_CONTRACTS } from "@sagitta/config/testnet";

// the check reads both entries, as check-shipping.ts does
const config: Readonly<Record<string, unknown>> & typeof mainConfig = { ...mainConfig, ...testnetConfig };
import { PRODUCTION_DIR, STAGING_DIR } from "../src/lib/build-mode";
import { deploymentTable, MAINNET_RECORD } from "../src/lib/deployments";
import {
  ALLOWED,
  checkShipping,
  configTerms,
  DEPLOYMENTS_DIR,
  FORBIDDEN,
  findForbidden,
  hexValues,
  MAINNET_IDS,
  readRecords,
  type Allowed,
  type DeploymentRecord,
} from "./check-shipping";

const terms = (text: string, allowed: readonly Allowed[] = []) => findForbidden("x.html", text, allowed).map((h) => h.term);

describe("findForbidden", () => {
  test("finds every word in any letter case, inside longer words too", () => {
    expect(terms("Robinhood Chain Testnet")).toEqual(["testnet"]);
    expect(terms("a STAGING build")).toEqual(["staging"]);
    expect(terms("mocked feeds, a Mockup")).toEqual(["mock", "mock"]);
    expect(terms("Draft: lands with P1, drafts")).toEqual(["draft", "draft"]);
    expect(terms("Sagitta on Robinhood Chain, chain 4663")).toEqual([]);
  });

  test("finds the testnet chain ID as a number of its own, with or without a thousands separator", () => {
    expect(terms("chain 46630.")).toEqual(["46630"]);
    expect(terms("<code>46630</code>")).toEqual(["46630"]);
    expect(terms('{"id":46630}')).toEqual(["46630"]);
    expect(terms("chain 46,630")).toEqual(["46630"]);
  });

  test("ignores 46630 inside a longer number, a hex string, a hash or an identifier", () => {
    expect(terms("1466301 0xab46630f ec.46630x.js x46630 46630_1 1,046,630")).toEqual([]);
  });

  test("finds the testnet chain ID in hex, in any case and zero-padded, but not inside a longer hex string", () => {
    expect(terms("chainId 0xb626.")).toEqual(["0xb626"]);
    expect(terms('{"chainId":"0xB626"}')).toEqual(["0xb626"]);
    expect(terms("0x000000000000b626")).toEqual(["0xb626"]);
    expect(terms("0xb6261 0x1b626 0xb626f ab0xb626")).toEqual([]);
    expect(terms(`chain 0x${MAINNET.id.toString(16)}`)).toEqual([]);
  });

  test("finds the other words for a test network", () => {
    expect(terms("Practice on the test network first")).toEqual(["test network"]);
    expect(terms("a Test-Net, a test net")).toEqual(["test network", "test network"]);
    expect(terms("gas from the Faucet")).toEqual(["faucet"]);
    expect(terms("bridged from Sepolia")).toEqual(["sepolia"]);
    expect(terms("the latest network fee, a contest net of fees, a fork test")).toEqual([]);
  });

  test("regression: a testnet address, host or hex chain ID on a page is caught (review PoC)", () => {
    // The review's PoC page: before the config-derived terms, findForbidden returned [] for it.
    const page = `<h2>Deployments</h2><table><tr><td>WETH</td><td><a href="https://explorer.chain.robinhood.com/address/${TESTNET_CONTRACTS.weth}">${TESTNET_CONTRACTS.weth}</a></td></tr></table>
  <p>Add the network: chainId 0xb626. Practice on the test network first; gas is test ETH from the faucet.</p>`;
    expect(terms(page)).toEqual(["test network", "faucet", "0xb626", TESTNET_CONTRACTS.weth.toLowerCase(), TESTNET_CONTRACTS.weth.toLowerCase()]);
  });

  test("reports the file, the term and an excerpt around it", () => {
    expect(findForbidden("a/index.html", "before\n  testnet   after")).toEqual([
      { file: "a/index.html", term: "testnet", excerpt: "before testnet after" },
    ]);
  });

  test("an allow-list entry covers only its term, its files and a context that contains the occurrence", () => {
    const entry: Allowed = { term: "mock", file: /^_astro\/lib\.js$/, context: /mockFn/, reason: "test" };
    const used = new Set<Allowed>();
    expect(findForbidden("_astro/lib.js", "x.mockFn()", [entry], used)).toEqual([]);
    expect(used.has(entry)).toBe(true);
    expect(findForbidden("_astro/lib.js", "a mock here", [entry]).map((h) => h.term)).toEqual(["mock"]);
    expect(findForbidden("index.html", "x.mockFn()", [entry]).map((h) => h.term)).toEqual(["mock"]);
    expect(findForbidden("_astro/lib.js", "mockFn draft", [entry]).map((h) => h.term)).toEqual(["draft"]);
  });

  test("a hit on a term built from @sagitta/config names where the term came from", () => {
    const [hit] = findForbidden("contracts/index.html", `WETH ${TESTNET_CONTRACTS.weth}`);
    expect(hit).toMatchObject({ term: TESTNET_CONTRACTS.weth.toLowerCase(), source: "TESTNET_CONTRACTS.weth" });
  });

  test("the shipped allow-list gives a reason for every entry", () => {
    for (const a of ALLOWED) expect(a.reason.length, a.term).toBeGreaterThan(20);
  });
});

describe("terms from @sagitta/config", () => {
  const shipped = FORBIDDEN.map((f) => f.term);
  const hostOf = (url: string) => new URL(url).host;

  test("every testnet host, the hex chain ID and every testnet-only address are forbidden", () => {
    expect(shipped).toContain(hostOf(TESTNET.publicRpc));
    expect(shipped).toContain(hostOf(TESTNET.explorer));
    expect(shipped).toContain(`0x${TESTNET.id.toString(16)}`);
    expect(shipped).toContain(String(TESTNET.id));
    const mainnet = new Map<string, string>();
    for (const [name, value] of Object.entries(config)) if (!/^(TESTNET|STAGING)/.test(name)) hexValues(value, name, mainnet);
    const testnetOnly = [...hexValues(TESTNET_CONTRACTS, "TESTNET_CONTRACTS").keys()].filter((b) => !mainnet.has(b));
    expect(testnetOnly).toContain(TESTNET_CONTRACTS.weth.slice(2).toLowerCase());
    for (const body of testnetOnly) expect(shipped).toContain(`0x${body}`);
  });

  test("an address testnet shares with mainnet stays allowed: the contracts page links it", () => {
    for (const shared of [TESTNET_CONTRACTS.permit2, TESTNET_CONTRACTS.multicall3, TESTNET_CONTRACTS.uniswapV4.poolManager]) {
      expect(shipped).not.toContain(shared.toLowerCase());
      expect(terms(`<code>${shared}</code>`)).toEqual([]);
    }
    expect(terms(`${TOKENS.weth} ${UNISWAP.v3.factory} ${INFRA.createX}`)).toEqual([]);
  });

  test("every hex value of a non-mainnet deployment record is forbidden, less what mainnet also holds", () => {
    const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
    const registry = "0x1111111111111111111111111111111111111111";
    const feedId = `0x${"ab".repeat(32)}`;
    const records: DeploymentRecord[] = [
      {
        file: "46630.json",
        chainId: 46630,
        raw: {
          chainId: 46630,
          status: "deployed",
          deployer: A(7),
          core: { registry, factory: A(0x22) },
          feeds: [{ feedId, source: config.CHAINLINK.ethUsd }],
        },
      },
      { file: "4663.json", chainId: 4663, raw: { chainId: 4663, status: "deployed", deployer: A(7) } },
    ];
    const t = configTerms({ TESTNET, TESTNET_CONTRACTS, CHAINLINK: config.CHAINLINK }, records);
    const bySource = Object.fromEntries(t.filter((f) => f.source?.startsWith("deployments/")).map((f) => [f.source, f.term]));
    expect(bySource).toEqual({
      "deployments/46630.json.core.registry": registry,
      "deployments/46630.json.core.factory": A(0x22),
      "deployments/46630.json.feeds[0].feedId": feedId,
    });
    // a mainnet address the record repeats (the feed's chain-4663 source, the shared deployer) stays allowed
    const page = `Registry ${registry.toUpperCase().replace("0X", "0x")}, feed ${feedId.slice(2)}, source ${config.CHAINLINK.ethUsd}, deployer ${A(7)}`;
    expect(findForbidden("x.html", page, [], new Set(), t).map((h) => h.source)).toEqual([
      "deployments/46630.json.core.registry",
      "deployments/46630.json.feeds[0].feedId",
    ]);
  });

  test("records are read from packages/config/src/deployments, one <chainId>.json each, and none is fine", async () => {
    expect(DEPLOYMENTS_DIR.replaceAll("\\", "/")).toMatch(/\/packages\/config\/src\/deployments\/$/);
    const dir = await mkdtemp(join(tmpdir(), "deployments-"));
    try {
      expect(readRecords(join(dir, "missing"))).toEqual([]);
      await writeFile(join(dir, "46630.json"), JSON.stringify({ chainId: 46630, status: "pending" }));
      await writeFile(join(dir, "46630.ts"), "export {};");
      await writeFile(join(dir, "types.json"), "{}");
      expect(readRecords(dir)).toEqual([{ file: "46630.json", chainId: 46630, raw: { chainId: 46630, status: "pending" } }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the shipped list reads the records that exist today", () => {
    const fromRecords = configTerms(config, readRecords()).filter((f) => f.source?.startsWith("deployments/"));
    expect(FORBIDDEN.filter((f) => f.source?.startsWith("deployments/"))).toEqual(fromRecords);
  });

  test("Elysium's mainnet record is a mainnet's: the Contracts page renders its addresses, and a testnet record's own are still forbidden", () => {
    const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
    // the record the Deployments table reads
    expect(MAINNET_IDS).toContain(Number(/(\d+)\.json$/.exec(MAINNET_RECORD)?.[1]));
    // the record's shape (packages/config/scripts/elysium-record.ts; docs/decisions.md, "Elysium records")
    const mainnet = {
      chainId: 99_901,
      status: "deployed",
      startBlock: 1,
      timelockDelay: 259_200,
      weth: A(0x100),
      core: {
        registry: A(0x101),
        factory: A(0x102),
        marketImpl: A(0x103),
        marketFacets: [A(0x104), A(0x105), A(0x106), A(0x107)],
        sideImpl: A(0x117),
        hypeUsd: A(0x108),
        signerSet: A(0x109),
        burnVault: A(0x10a),
        timelock: A(0x10b),
        v4StateRoots: A(0x10c),
      },
      feeds: [{ symbol: "TSLA", source: `0x${"ab".repeat(32)}`, feed: A(0x110), decimals: 18, description: "TSLAx / USD", feedClass: "Equity24x5" }],
      burn: { token: A(0x111), poolId: `0x${"cd".repeat(32)}`, oracle: A(0x10d), priceSource: A(0x112), burner: A(0x113), skimBps: 300, maxSpend: "50000000000000000" },
      governance: { safe: A(0x10e), guardian: A(0x10f), sentinel: A(0x114), signers: [A(0x115), A(0x116)], threshold: 1 },
    };
    const records: DeploymentRecord[] = [
      // the testnet's deployment shares an address with mainnet's (a CreateX deployment) and has one of its own
      { file: "99801.json", chainId: 99_801, raw: { chainId: 99_801, status: "deployed", core: { registry: A(0x101), signerSet: A(0x201) } } },
      { file: "99901.json", chainId: 99_901, raw: mainnet },
    ];
    const t = configTerms({ TESTNET, TESTNET_CONTRACTS }, records);
    expect(t.filter((f) => f.source?.startsWith("deployments/")).map((f) => [f.source, f.term])).toEqual([
      ["deployments/99801.json.core.signerSet", A(0x201)],
    ]);
    const page = deploymentTable(mainnet)
      .map((r) => `<tr><td>${r.name}</td><td><code>${r.address}</code></td></tr>`)
      .join("\n");
    expect(findForbidden("contracts/index.html", page, [], new Set(), t)).toEqual([]);
  });
});

describe("checkShipping", () => {
  let dir: string;
  const write = async (path: string, body: string | Uint8Array) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "check-shipping-"));
    await write("index.html", "<p>Robinhood Chain, chain 4663</p>");
    await write("start/index.html", "<p>Robinhood Chain Testnet</p>");
    await write("_astro/a.js", "const x = 1;");
    await write("_astro/b.css", ".draft-panel{}");
    await write("_headers", "/*\n  X-Frame-Options: DENY\n");
    await write("pagefind/fragment/en_1.pf_fragment", gzipSync(new TextEncoder().encode('pagefind_dcd{"content":"staging"}')));
    await write("_astro/font.woff2", new TextEncoder().encode("binary testnet bytes are never read"));
    await write("notes.bin", "?");
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("reads every text file and the gzipped search index, and skips binaries", async () => {
    const r = await checkShipping(dir, []);
    expect(r.read).toEqual({ ".html": 2, ".js": 1, ".css": 1, "": 1, gz: 1 });
    expect(r.skipped).toBe(1);
    expect(r.hits.map((h) => [h.file, h.term])).toEqual([
      ["_astro/b.css", "draft"],
      ["pagefind/fragment/en_1.pf_fragment", "staging"],
      ["start/index.html", "testnet"],
    ]);
  });

  test("fails a file type it does not know", async () => {
    expect((await checkShipping(dir, [])).unknown).toEqual(["notes.bin"]);
  });

  test("reports an allow-list entry that matched nothing", async () => {
    const stale: Allowed = { term: "mock", file: /./, context: /mock/, reason: "an occurrence that is gone" };
    const used: Allowed = { term: "draft", file: /\.css$/, context: /\.draft-panel/, reason: "a class name" };
    const r = await checkShipping(dir, [stale, used]);
    expect(r.unused).toEqual([stale]);
    expect(r.hits.map((h) => h.term)).toEqual(["staging", "testnet"]);
  });
});

describe("wiring", () => {
  const site = join(import.meta.dir, "..");
  const scripts = async () =>
    (JSON.parse(await readFile(join(site, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

  test("the production build draws each page's card, then ends with the link check, the card check, this check and the config's no-testnet guard, over dist", async () => {
    const { build } = await scripts();
    expect(build).toMatch(
      /astro build && bun scripts\/doc-cards\.ts dist && bun scripts\/check-links\.ts dist && bun scripts\/check-cards\.ts dist && bun scripts\/check-shipping\.ts dist && bun \.\.\/\.\.\/packages\/config\/scripts\/no-testnet\.ts dist$/,
    );
    expect(build).not.toContain("--mode");
    expect(build).not.toContain("--outDir");
  });

  test("the staging build is a separate mode that writes elsewhere and never into dist", async () => {
    const s = await scripts();
    expect(s["build:staging"]).toContain(`astro build --mode staging --outDir ${STAGING_DIR} `);
    expect(s["build:staging"]).not.toMatch(new RegExp(`\\s${PRODUCTION_DIR}(\\s|$)`));
    expect(s["dev:staging"]).toContain("astro dev --mode staging");
    for (const [name, cmd] of Object.entries(s)) {
      if (!name.endsWith(":staging")) expect(cmd, name).not.toContain("--mode");
    }
  });

  test("CI and Cloudflare Pages run the production build", async () => {
    const ci = await readFile(join(site, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    const step = /- name: Build docs\/site\/\n([\s\S]*?)(?=\n {6}- |\n\n|\n {2}\S)/.exec(ci)?.[1] ?? "";
    expect(step).toContain("working-directory: docs/site");
    expect(step).toMatch(/\n\s+bun run build\n?/);
    // the site's README, a developer note that .gitattributes export-ignores: the public repository's tree (git
    // archive's) has none, so there it is skipped; this repository's checkout, which CLAUDE.md marks, always reads it
    if (existsSync(join(site, "..", "..", "CLAUDE.md")) || existsSync(join(site, "README.md"))) {
      const readme = await readFile(join(site, "README.md"), "utf8");
      expect(readme).toContain("| Build command | `bun install --frozen-lockfile && bun run build` |");
      expect(readme).toContain("| Build output | `dist` |");
    }
    // the direct upload builds the same, and guards dist again before it uploads
    const deploy = await readFile(join(site, "..", "..", "infra", "pages", "deploy.sh"), "utf8");
    expect(deploy).toContain("ely-docs-release) project=sagitta-ely-docs branch=release dir=docs/site script=build out=docs/site/dist ;;");
    // all four guards (links, cards, shipping, no-testnet), from the checkout running deploy.sh and then from the shipped commit
    expect(deploy).toContain('bun "$from/docs/site/scripts/check-links.ts" dist && bun "$from/docs/site/scripts/check-cards.ts" dist &&');
    expect(deploy).toContain('bun "$from/docs/site/scripts/check-shipping.ts" dist && bun "$from/packages/config/scripts/no-testnet.ts" dist');
    expect(deploy).toContain('if ! { guard "$ROOT" && guard "$stage"; }; then');
  });
});

describe("caching (_headers) and removed pages (_redirects)", () => {
  test("the site's own _headers: pages get a short shared cache, only hashed assets a long one", async () => {
    const { cacheProblems } = await import("./check-shipping");
    const text = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
    expect(cacheProblems(text)).toEqual([]);
    expect(text).toMatch(/s-maxage=300/);
  });

  test("HTML cached for days, a long cache outside /_astro, or one joined with the page value is refused", async () => {
    const { cacheProblems } = await import("./check-shipping");
    expect(cacheProblems("/*\n  Cache-Control: public, s-maxage=604800\n")[0]).toMatch(/cached too long/);
    expect(cacheProblems("/*\n  X-Frame-Options: DENY\n")[0]).toMatch(/must set one Cache-Control/);
    const ok = "/*\n  Cache-Control: public, max-age=0, s-maxage=300\n";
    expect(cacheProblems(`${ok}/fonts/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000\n`)[0]).toMatch(/only the hashed assets/);
    expect(cacheProblems(`${ok}/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n`)[0]).toMatch(/without detaching/);
    // a second block for a path adds to the first, never replaces it: a long page cache hidden in an earlier block is found
    expect(cacheProblems(`/*\n  Cache-Control: public, s-maxage=604800\n/*\n  X-Frame-Options: DENY\n`).join()).toMatch(/cached too long/);
    expect(cacheProblems(`${ok}/*\n  Cache-Control: public, max-age=0, s-maxage=300\n`)[0]).toMatch(/must set one Cache-Control/);
  });

  test("the removed Status page redirects to Start, permanently", () => {
    const text = readFileSync(new URL("../public/_redirects", import.meta.url), "utf8");
    expect(text).toMatch(/^\/start\/status\/ \/start\/ 301$/m);
  });

  test("every page Elysium has no counterpart for redirects, with and without its slash, to a page that exists", () => {
    const text = readFileSync(new URL("../public/_redirects", import.meta.url), "utf8");
    const docs = new URL("../src/content/docs/", import.meta.url);
    // the memecoin pages (markets/memecoins, markets/manipulation-cost, oracles/price-proofs, oracles/held-pushes) are
    // pages again, with no redirect: the test below holds them to it
    const removed = ["start/robinhood-chain", "oracles/two-observations", "markets/uniswap-v4", "markets/quote-markets"];
    for (const page of removed) {
      expect(existsSync(new URL(`${page}.mdx`, docs)), `${page} is gone`).toBe(false);
      const target = new RegExp(`^/${page}/ (/\\S*/) 301$`, "m").exec(text)?.[1];
      expect(target, `${page} redirects`).toBeDefined();
      expect(text, `${page} without its slash`).toMatch(new RegExp(`^/${page} ${target} 301$`, "m"));
      const slug = target!.slice(1, -1);
      const live = existsSync(new URL(`${slug}.mdx`, docs)) || existsSync(new URL(`${slug}/index.mdx`, docs));
      expect(live, `${page} → ${target}`).toBe(true);
    }
  });

  test("the memecoin pages are pages again, never redirected away", () => {
    const text = readFileSync(new URL("../public/_redirects", import.meta.url), "utf8");
    const docs = new URL("../src/content/docs/", import.meta.url);
    for (const page of ["markets/memecoins", "markets/montra", "markets/manipulation-cost", "oracles/pool-readings", "oracles/price-proofs", "oracles/held-pushes"]) {
      expect(existsSync(new URL(`${page}.mdx`, docs)), `${page} is a page`).toBe(true);
      expect(text, `${page} is not redirected`).not.toMatch(new RegExp(`^/${page}/?\\s`, "m"));
    }
  });

  test("the Agents page is a page again, never redirected away (owner, 2026-11-09)", () => {
    const text = readFileSync(new URL("../public/_redirects", import.meta.url), "utf8");
    expect(text).not.toMatch(/^\/agents\/?\s/m);
    expect(existsSync(new URL("../src/content/docs/agents.mdx", import.meta.url))).toBe(true);
  });
});

describe("Elysium's testnet", () => {
  const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

  test("its chain ID is forbidden as a number of its own, in decimal or hex; mainnet's is not", async () => {
    const { elysiumTestnetTerms } = await import("./check-shipping");
    const forbidden = elysiumTestnetTerms(join(tmpdir(), "no-such-config-dir"));
    const hits = (text: string) => findForbidden("x.html", text, [], new Set(), forbidden).map((h) => h.term);
    expect(hits("chain 99801.")).toEqual(["99801"]);
    expect(hits("chain 99,801")).toEqual(["99801"]);
    expect(hits('{"chainId":"0x185D9"}')).toEqual(["0x185d9"]);
    expect(hits("Elysium, chain 99901, 0x1863d, 1998012, x99801")).toEqual([]);
    // the production list carries it
    expect(FORBIDDEN.map((t) => t.term)).toContain("99801");
  });

  test("the testnet module's own values are forbidden once it is in the checkout; values mainnet shares are not", async () => {
    const { elysiumTestnetTerms } = await import("./check-shipping");
    const dir = await mkdtemp(join(tmpdir(), "sagitta-elysium-config-"));
    try {
      await writeFile(join(dir, "elysium.ts"), `export const ELYSIUM_TOKENS = { whype: "${A(0x77)}" } as const;\n`);
      await writeFile(
        join(dir, "elysium-testnet.ts"),
        `export const ELYSIUM_TESTNET_CONTRACTS = { whype: "${A(0x99)}", multicall3: "${INFRA.multicall3}", mainnetWhype: "${A(0x77)}" } as const;\n`,
      );
      const forbidden = elysiumTestnetTerms(dir);
      expect(forbidden.filter((t) => t.term.length === 42).map((t) => t.term)).toEqual([A(0x99)]);
      const hits = (text: string) => findForbidden("x.html", text, [], new Set(), forbidden).map((h) => h.term);
      expect(hits(`WHYPE ${A(0x99).toUpperCase().replace("0X", "0x")}`)).toEqual([A(0x99)]);
      expect(hits(`Multicall3 ${INFRA.multicall3}, WHYPE ${A(0x77)}`)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
