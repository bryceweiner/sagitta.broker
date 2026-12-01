// Matter of fact (owner, 2026-11-07): "Remove all references regarding [the old site] from the docs. These are meant
// for
// the public! This should be very matter-of-fact and not have metacommentary included!" Public text describes how
// Sagitta works, not where it came from or how it was built. The test reads the same files as plain-language.test.ts
// (../scan/text.ts: the app's UI strings in app/src, the CLIs, this package, the SDK, the API's public text (the
// api-types descriptions, openapi.json and the box's error messages and labels), the og cards, the docs site's pages
// and components, and index.html) and fails on:
//   - the banned name, in any case (the multiplier "100×", with the × sign, is ours and passes);
//   - "ported";
//   - a milestone code (P0–P9 with P2.6 or P3b, C1–C9 with C3a, W1–W16);
//   - "lands with" or "lands at" (a release banner);
//   - "the owner" (how a decision was made);
//   - a launch aside: "at launch", "after launch", "once Sagitta is";
//   - a roadmap word: "soon" (but "as soon as" is plain timing), "coming", "upcoming", "coming soon";
//   - "for now" (a stopgap aside; owner, 2026-11-09);
//   - "not live yet", on every surface: every public surface describes only what exists (owner, 2026-11-07: "The docs
//     should assume all features are live"; 2026-11-09: with the cut features gone, nothing says it any more);
//   - a "soon" badge, anywhere: a page's sidebar badge or a <Badge>, or a string "soon" in shipped code or in the
//     docs site's own code (its route middleware and libs);
//   - `lands:` or `pending:` in a docs page's frontmatter (the old release banner).
// Code comments, module names and values under code keys are not public text (scan/text.ts skips them); neither are
// the repository's internal docs (docs/*.md, docs/design), which this test never reads.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { code, copyOf, files, frontmatter, literals, notTest, passages, ROOT, SHIPPED, shown, tsx, type Passage } from "../scan/text";

/** The banned name, built from parts so this file does not carry it. */
const NAME = ["10", "0x"].join("");

const RULES: readonly [what: string, re: RegExp][] = [
  ["the banned name", new RegExp(NAME, "i")],
  ["ported", /\bported\b/i],
  ["a milestone code", /\b(?:P[0-9](?:\.[0-9]+)?[a-e]?|C[1-9][a-e]?|W(?:1[0-6]|[1-9])[a-e]?)\b/],
  ["a release banner", /\blands (?:with|at)\b/i],
  ["the owner", /\bthe owner\b/i],
  ["a roadmap aside", /\blater extension\b|\bbuilt and tested\b|\bdescribes it as built\b/i],
  ["a launch aside", /\bat launch\b|\bafter launch\b|\bonce Sagitta is\b/i],
  ["a roadmap word", /\bcoming soon\b|(?<!\bas\s+)\bsoon\b|\b(?:up)?coming\b/i],
  ["not live yet", /\bnot live yet\b/i],
  ["a stopgap aside", /\bfor now\b/i],
  ["an internal component name", /\bsampler\b/i],
];

/** Public text that matches a rule and is still a plain fact, each with its reason. Exact, so nothing else rides on it. */
const ALLOWED: readonly { file: RegExp; text: string; why: string }[] = [];

/**
 * The owner's own wording, on one page (owner, 2026-11-09: "Create a 'Coming Soon' landing page which can be toggled.
 * Make sure the landing page says 'Perps, 24/7. Zero liquidations.'"): the landing page's label overrides the roadmap
 * word rule there, and only there. Exactly this phrase on exactly this file is set aside before the rules read it; every
 * other word on the page, and every rule, still applies.
 */
const OWNER_WORDING = { file: "services/box/landing/index.html", phrase: "Coming soon" } as const;
const exempt = (file: string, text: string) => (file === OWNER_WORDING.file ? text.replaceAll(OWNER_WORDING.phrase, " ") : text);

const NOT_LIVE = /\bnot live yet\b/i;

/** The docs site's shipped files: its pages, components, cards and sidebar. */
const DOCS = SHIPPED.filter((p) => relative(ROOT, p).startsWith("docs/site/"));
/** The docs pages, by path under the repository root. */
const PAGES = DOCS.filter((p) => /\.mdx?$/.test(p));
/** Code whose strings could set a badge: everything shipped, plus the docs site's route middleware and libs. */
const BADGE_CODE = [...new Set([...SHIPPED.filter(code), ...files(join(ROOT, "docs/site/src"), (p) => /\.(ts|astro)$/.test(p) && notTest(p))])];

/** Where a passage of `file` says "not live yet", or null when it doesn't. */
function notLiveBreach(file: string, p: Passage): string | null {
  if (!NOT_LIVE.test(p.text)) return null;
  return `${file} § ${p.section || "(top)"}: "${p.text.slice(0, 120)}"`;
}

/** A "soon" badge in a page: in its frontmatter's sidebar, or as a Starlight <Badge>. */
const badgedSoon = (src: string) =>
  /^\s*(?:badge|text):\s*["']?soon["']?\s*$/im.test(frontmatter(src)) || /<Badge\b[^>]*\btext=["']soon["']/i.test(src);

/** Every rule a text breaks, with the words around each match. */
function breaches(text: string): string[] {
  const out: string[] = [];
  for (const [what, re] of RULES) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(g)) {
      const at = m.index ?? 0;
      out.push(`${what}: "…${text.slice(Math.max(0, at - 40), at + m[0].length + 40).replace(/\s+/g, " ")}…"`);
    }
  }
  return out;
}

describe("matter of fact", () => {
  test("the scan covers the app's UI strings and the API's public text", () => {
    const rel = SHIPPED.map((p) => relative(ROOT, p));
    for (const must of [
      "app/src/pages/Board.tsx",
      "app/src/config.ts",
      "packages/api-types/src/routes.ts",
      "packages/api-types/openapi.json",
      "services/box/src/api/http.ts",
      "services/box/src/api/gate.ts",
    ])
      expect(rel).toContain(must);
  });

  test("the rules catch what they should, and pass the multiplier", () => {
    const flagged = (t: string) => breaches(t).map((b) => b.split(":")[0]);
    expect(flagged("±100× on tokenized stocks")).toEqual([]);
    expect(flagged(`As on ${NAME}.broker, anyone can list.`)).toEqual(["the banned name"]);
    expect(flagged(`the ${NAME.toUpperCase()} rule`)).toEqual(["the banned name"]);
    expect(flagged("Ported from the reference. Supported, reported and exported are fine.")).toEqual(["ported"]);
    expect(flagged("Price proofs (P3b) and the reader (P4) and P2.6")).toEqual(["a milestone code", "a milestone code", "a milestone code"]);
    expect(flagged("Built in C3a, checked in C9, W1 and W16; P0 and P6")).toEqual(Array(6).fill("a milestone code"));
    expect(flagged("EIP-2935 and ERC-20 and P256 stay, and so do W3C, C++, W17 and C10")).toEqual([]);
    expect(flagged("This lands with the core. It lands soon.")).toEqual(["a release banner", "a roadmap word"]);
    expect(flagged("It opens at launch; pools are a later extension. Built and tested.")).toEqual(["a roadmap aside", "a roadmap aside", "a launch aside"]);
    expect(flagged("Live once Sagitta is on mainnet. Planned for after launch. Coming soon.")).toEqual(["a launch aside", "a launch aside", "a roadmap word"]);
    expect(flagged("Soon after the commit. More markets are coming. Upcoming: v5.")).toEqual(["a roadmap word", "a roadmap word", "a roadmap word"]);
    expect(flagged("Once the pool exists it lists. A launch curve. It fills as soon as the next reading lands.")).toEqual([]);
    expect(flagged("posts it as\nsoon as the second ends")).toEqual([]);
    expect(flagged("Swap is Not live yet.")).toEqual(["not live yet"]);
    expect(flagged("Trading is off for now. For now, wait.")).toEqual(["a stopgap aside", "a stopgap aside"]);
    expect(flagged("Once the v4 sampler is live.")).toEqual(["an internal component name"]);
    expect(flagged("Launch day, lands, and testing are plain words.")).toEqual([]);
    expect(flagged("As the owner decided.")).toEqual(["the owner"]);
    // comments are not public text
    const lits = shown(literals(tsx.transformSync('// ported from the reference (P3b)\nexport const X = () => <p>Plain words.</p>;')));
    expect(lits.flatMap(breaches)).toEqual([]);
  });

  test("public text states facts: no banned name, no porting, no milestones, no release banners, no owner, no roadmap", () => {
    const hits: string[] = [];
    for (const path of SHIPPED) {
      const file = relative(ROOT, path);
      for (const text of copyOf(path)) {
        if (ALLOWED.some((a) => a.file.test(file) && a.text === text)) continue;
        for (const b of breaches(exempt(file, text))) hits.push(`${file}: ${b}`);
      }
    }
    expect(hits).toEqual([]);
  });

  test("the owner's wording passes on the landing page, and nowhere else", () => {
    expect(SHIPPED.map((p) => relative(ROOT, p))).toContain(OWNER_WORDING.file);
    const page = copyOf(join(ROOT, OWNER_WORDING.file)).join("\n");
    // still needed: the page says it
    expect(page).toContain(OWNER_WORDING.phrase);
    // read as it stands, the page breaks the roadmap-word rule and no other; set aside, nothing
    expect([...new Set(breaches(page).map((b) => b.split(":")[0]))]).toEqual(["a roadmap word"]);
    expect(breaches(exempt(OWNER_WORDING.file, page))).toEqual([]);
    // the phrase on any other file, or other roadmap words on the page itself, are still caught
    expect(breaches(exempt("app/src/pages/Board.tsx", "Coming soon"))).toHaveLength(1);
    expect(breaches(exempt(OWNER_WORDING.file, "Launching soon. Coming in May. coming soon"))).toHaveLength(3);
  });

  test("the allow-list is short, justified and still needed", () => {
    expect(ALLOWED.length).toBeLessThanOrEqual(2);
    for (const a of ALLOWED) {
      expect(a.why.length).toBeGreaterThan(20);
      expect(SHIPPED.some((p) => a.file.test(relative(ROOT, p)) && copyOf(p).includes(a.text))).toBe(true);
    }
  });
});

describe("the docs describe the live site", () => {
  test("passages cut where a reader's eye does", () => {
    const page = "---\ntitle: T\n---\n\nIntro line one\nline two.\n\n## Hosts\n\n| a | b |\n| c | Not live yet. |\n\n- one\n- two\n  wrapped\n\n```sh\n# a comment, not a heading\nrun\n```\n\nAfter.";
    expect(passages(page)).toEqual([
      { section: "", text: "--- title: T ---" },
      { section: "", text: "Intro line one line two." },
      { section: "Hosts", text: "| a | b |" },
      { section: "Hosts", text: "| c | Not live yet. |" },
      { section: "Hosts", text: "- one" },
      { section: "Hosts", text: "- two wrapped" },
      { section: "Hosts", text: "```sh # a comment, not a heading run ```" },
      { section: "Hosts", text: "After." },
    ]);
    expect(frontmatter(page)).toBe("title: T");
  });

  test("the not-live rule flags every passage that says it, in any case", () => {
    const api = "docs/site/src/content/docs/api.mdx";
    const ok = (file: string, section: string, text: string) => notLiveBreach(file, { section, text }) === null;
    expect(ok(api, "Endpoints", "**Prove** (`/api/prove`). Not live yet.")).toBe(false);
    expect(ok("docs/site/src/content/docs/changelog.mdx", "2026-11-07, anything", "- Markets on v4 pools are NOT LIVE YET.")).toBe(false);
    expect(notLiveBreach("docs/site/src/content/docs/glossary.mdx", { section: "", text: "Not live yet." })).toBe(
      'docs/site/src/content/docs/glossary.mdx § (top): "Not live yet."',
    );
    expect(ok(api, "Endpoints", "Every endpoint is live.")).toBe(true);
    expect(ok(api, "Endpoints", "It goes live at the next reading.")).toBe(true);
  });

  test("the badge check finds a soon badge however a page sets it", () => {
    expect(badgedSoon("---\ntitle: A\nsidebar:\n  badge: soon\n---\n")).toBe(true);
    expect(badgedSoon("---\ntitle: A\nsidebar:\n  badge:\n    text: Soon\n    variant: caution\n---\n")).toBe(true);
    expect(badgedSoon('---\ntitle: A\n---\n\nimport { Badge } from "@astrojs/starlight/components";\n\n<Badge text="soon" />')).toBe(true);
    expect(badgedSoon("---\ntitle: A\nsidebar:\n  badge: new\n---\n\nIt fills soon after the commit.")).toBe(false);
  });

  test('no docs page says "not live yet"', () => {
    expect(PAGES.length).toBeGreaterThan(20);
    const hits: string[] = [];
    for (const path of DOCS) {
      const file = relative(ROOT, path);
      for (const text of copyOf(path)) for (const p of passages(text)) {
        const breach = notLiveBreach(file, p);
        if (breach) hits.push(breach);
      }
    }
    expect(hits).toEqual([]);
  });

  test("no page carries the old release banner's frontmatter (lands, pending)", () => {
    const hits = PAGES.filter((p) => /^(?:lands|pending):/m.test(frontmatter(readFileSync(p, "utf8")))).map((p) => relative(ROOT, p));
    expect(hits).toEqual([]);
  });

  test('nothing sets a "soon" badge', () => {
    const pages = PAGES.filter((p) => badgedSoon(readFileSync(p, "utf8"))).map((p) => relative(ROOT, p));
    expect(pages).toEqual([]);
    expect(BADGE_CODE.some((p) => p.endsWith("docs/site/src/route-data.ts"))).toBe(true);
    const literalsSoon = BADGE_CODE.filter((p) => copyOf(p).some((t) => /^\s*soon\s*$/i.test(t))).map((p) => relative(ROOT, p));
    expect(literalsSoon).toEqual([]);
  });
});
