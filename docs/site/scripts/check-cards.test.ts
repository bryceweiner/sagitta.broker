// The docs half of the share-card crawl (the app's routes are in app/edge/crawl.test.ts): the site built for real into
// a temporary directory, each page's card drawn (scripts/doc-cards.ts), then every page read exactly as a crawler gets
// it and checked (scripts/check-cards.ts): its tags, and its own card, a 1200 × 630 PNG under 5 MB. Then the checker on
// hand-made pages, so a wrong tag or picture fails it. Offline: Astro builds from local files only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderCard } from "@sagitta/og";
import { cardHead, cardPath, pageId } from "../src/lib/cards";
import { SIDEBAR, sectionOf } from "../src/lib/sidebar";
import { SITE_URL } from "../src/lib/site";
import { checkCards } from "./check-cards";
import { cardFor, drawCards } from "./doc-cards";

const SITE = join(import.meta.dir, "..");
const CONTENT = join(SITE, "src/content/docs");

/** Every page the content collection holds, by entry id ("trading/fees", "index", "404"). */
async function contentIds(): Promise<string[]> {
  const entries = await readdir(CONTENT, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && /\.mdx?$/.test(e.name))
    .map((e) => join(e.parentPath, e.name).slice(CONTENT.length + 1).replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "$1index").replace(/\/index$/, ""))
    .sort();
}

describe("every docs page, built", () => {
  let out = "";
  beforeAll(async () => {
    out = await mkdtemp(join(tmpdir(), "sagitta-docs-cards-"));
    const r = Bun.spawnSync(["bun", "--bun", "astro", "build", "--outDir", out, "--logLevel", "error"], {
      cwd: SITE,
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) throw new Error(`astro build exited ${r.exitCode}: ${r.stderr.toString()}`);
    await drawCards(out);
  }, 120_000);
  afterAll(() => rm(out, { recursive: true, force: true }));

  test("every page has a correct preview and its own card, a 1200 × 630 PNG", async () => {
    const r = await checkCards(out);
    expect(r.issues).toEqual([]);
    const ids = await contentIds();
    // every page of the collection was built and crawled, each with a card of its own
    expect(r.pages).toBe(ids.length);
    expect(r.cards).toBe(ids.length);
  });

  test("a second build draws nothing: every card comes from the cache", async () => {
    const again = await drawCards(out);
    expect(again.drawn).toBe(0);
    expect(again.cached).toBe(again.pages);
  });

  test("each card names its page: the title, and the sidebar group it sits in", async () => {
    const html = await Bun.file(join(out, "trading/fees/index.html")).text();
    expect(cardFor("trading/fees/index.html", html)).toEqual({
      kind: "doc",
      data: { section: "Trading", title: "Fees and referrals", description: "4% in, 4% out, split between the pots, the burn, keeper bounties and referrers." },
    });
    expect(cardFor("index.html", await Bun.file(join(out, "index.html")).text()).data).toMatchObject({ section: null });
  });
});

describe("the card paths and tags", () => {
  test("each page's card path, from its built file and its entry id alike", () => {
    expect(cardPath("trading/fees")).toBe("/og/trading/fees.png");
    expect(cardPath("index")).toBe("/og/index.png");
    expect(cardPath("")).toBe("/og/index.png");
    expect(cardPath("404")).toBe("/og/404.png");
    expect(pageId("trading/fees/index.html")).toBe("trading/fees");
    expect(pageId("index.html")).toBe("index");
    expect(pageId("404.html")).toBe("404");
  });

  test("the tags point at the docs host, absolute, at the card's size", () => {
    const tags = Object.fromEntries(cardHead("markets/chainlink", "Chainlink markets").map((t) => [t.attrs.property ?? t.attrs.name, t.attrs.content]));
    expect(tags).toEqual({
      "og:image": `${SITE_URL}/og/markets/chainlink.png`,
      "og:image:width": "1200",
      "og:image:height": "630",
      "og:image:alt": "Chainlink markets · Sagitta Docs",
      "twitter:image": `${SITE_URL}/og/markets/chainlink.png`,
      "twitter:image:alt": "Chainlink markets · Sagitta Docs",
    });
  });

  test("every sidebar page names its group; pages outside the sidebar name none", async () => {
    const ids = new Set(await contentIds());
    for (const g of SIDEBAR) for (const item of g.items) {
      expect(ids.has(item), item).toBe(true);
      expect(sectionOf(item)).toBe(g.label);
    }
    expect(sectionOf("index")).toBeNull();
    expect(sectionOf("404")).toBeNull();
  });
});

describe("checkCards on hand-made pages", () => {
  let dir = "";
  let png: Uint8Array = new Uint8Array();
  const head = (id: string, o: Record<string, string | null> = {}) => {
    const image = `${SITE_URL}${cardPath(id)}`;
    const tags: Record<string, string | null> = {
      "og:title": "Pots",
      "og:description": "How the pots work.",
      "og:url": `${SITE_URL}/${id}/`,
      "og:image": image,
      "og:image:width": "1200",
      "og:image:height": "630",
      "og:image:alt": "Pots · Sagitta Docs",
      "twitter:card": "summary_large_image",
      "twitter:image": image,
      ...o,
    };
    const meta = Object.entries(tags)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => `<meta ${k.startsWith("twitter:") ? "name" : "property"}="${k}" content="${v}"/>`)
      .join("");
    return `<!doctype html><html><head><title>Pots</title>${meta}</head><body></body></html>`;
  };
  const write = async (files: Record<string, string | Uint8Array>) => {
    for (const [f, body] of Object.entries(files)) {
      await mkdir(dirname(join(dir, f)), { recursive: true });
      await writeFile(join(dir, f), body);
    }
  };
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sagitta-cards-check-"));
    png = await renderCard({ kind: "doc", data: { title: "Pots" } });
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test("a correct page passes; each missing or wrong tag, and each wrong picture, fails", async () => {
    await write({ "trading/pots/index.html": head("trading/pots"), "og/trading/pots.png": png });
    expect((await checkCards(dir)).issues).toEqual([]);
    const cases: [string, Record<string, string | null>, string][] = [
      ["no og:title", { "og:title": null }, "no og:title"],
      ["no og:description", { "og:description": null }, "no og:description"],
      ["no og:url", { "og:url": null }, "no og:url"],
      ["no og:image:alt", { "og:image:alt": null }, "no og:image:alt"],
      ["a small card", { "twitter:card": "summary" }, "twitter:card is summary"],
      ["the wrong size", { "og:image:width": "1024" }, "og:image:width is 1024"],
      ["a relative image", { "og:image": "/og/trading/pots.png", "twitter:image": "/og/trading/pots.png" }, "og:image is not an absolute URL"],
      ["a plain-http image", { "og:image": "http://docs.sagitta.broker/og/trading/pots.png" }, "og:image is not https"],
      ["another host's image", { "og:image": "https://evil.example/x.png", "twitter:image": "https://evil.example/x.png" }, "is not on our hosts"],
      ["another page's card", { "og:image": `${SITE_URL}/og/index.png`, "twitter:image": `${SITE_URL}/og/index.png` }, "not the page's own card"],
    ];
    for (const [name, change, problem] of cases) {
      await rm(join(dir, "trading"), { recursive: true, force: true });
      await write({ "trading/pots/index.html": head("trading/pots", change) });
      const issues = (await checkCards(dir)).issues.map((i) => i.problem);
      expect(issues.some((p) => p.includes(problem)), `${name}: ${issues.join("; ")}`).toBe(true);
    }
    // a card that is missing, or the wrong size
    await write({ "trading/pots/index.html": head("trading/pots") });
    await rm(join(dir, "og/trading/pots.png"));
    expect((await checkCards(dir)).issues.map((i) => i.problem)).toEqual(["its card /og/trading/pots.png is not in the build"]);
    const small = Uint8Array.from(png);
    new DataView(small.buffer).setUint32(16, 600);
    await write({ "og/trading/pots.png": small });
    expect((await checkCards(dir)).issues.map((i) => i.problem)).toEqual(["its card is 600 × 630, not 1200 × 630"]);
    // a tag that appears twice
    await write({ "og/trading/pots.png": png, "trading/pots/index.html": head("trading/pots").replace("</head>", `<meta property="og:image" content="${SITE_URL}/og/x.png"/></head>`) });
    expect((await checkCards(dir)).issues.map((i) => i.problem)).toContain("og:image appears 2 times");
  });
});
