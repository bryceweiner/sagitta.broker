// Own words (owner, 2026-11-07): "keep the tone but not use the same verbiage as [the old site]. I don't want the site
// to come across like a direct clone." Everything a visitor, an agent or a crawler reads is held against the reference
// text: the app, the copy package, the og cards, the API's descriptions and openapi.json, the docs site, index.html,
// the CLIs' usage text and their README and NASH.md. No five words in a row may match the reference text, and none of its
// distinctive short labels (one to four words, chosen by hand: a slogan, a button, a running joke) may appear at all.
//
// The repo holds the reference text only as fingerprints, in packages/copy/fixtures (12 hex digits of SHA-256 per
// phrase, no text), so CI needs no copy of the reference. Both sides are cut the same way, by ../scan/text.ts.
//
// When it fails: rewrite our phrase in Sagitta's own words, and restructure the sentence rather than swap a word. The
// allow-list is for a generic phrase that happens to match, each entry exact, short and justified.
//
// Regenerate the fingerprints (needs a checkout of the reference, at 8ec409c):
//   bun scripts/copy/fingerprint-reference.ts /path/to/its/checkout
// Add a distinctive label: the same command with --label "<phrase>" (repeatable) or --labels <file>, one phrase per
// line. Labels already in the file are kept. See packages/copy/README.md.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fingerprint, grams, isProse, LABEL_MAX, pageText, proseOf, ROOT, SHINGLE, SHIPPED, words, wordy } from "../scan/text";

const FIXTURES = join(import.meta.dir, "../fixtures");
/**
 * Whether the fingerprints are in this checkout. `.gitattributes` export-ignores packages/copy/fixtures, so the public
 * repository's tree (git archive's) has none, and the scan is skipped there. This repository's own checkout, which
 * CLAUDE.md marks (the public tree leaves it out too), must have them: the last test fails without them.
 */
const HAVE_FIXTURES = ["reference-shingles.txt", "reference-labels.txt"].every((name) => existsSync(join(FIXTURES, name)));
const lines = (name: string) =>
  readFileSync(join(FIXTURES, name), "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"));
const SHINGLES = new Set(HAVE_FIXTURES ? lines("reference-shingles.txt") : []);
const LABELS = new Set(HAVE_FIXTURES ? lines("reference-labels.txt") : []);

/**
 * A phrase of ours that matches, with its reason: a generic phrase that happens to, or a line on its way out. `file` is
 * a path under the repository root and `phrase` the matched words exactly as the failure prints them (lowercase,
 * single-spaced). The last test fails once an entry matches nothing, so a stale one can't linger.
 */
const ALLOWED: readonly { file: RegExp; phrase: string; why: string }[] = [];

type Hit = { phrase: string; at: number };

/** Our runs of five that match a fingerprint, joined into the longest phrases they make. */
function borrowedRuns(text: string, prints: ReadonlySet<string>): Hit[] {
  const ws = words(text);
  const out: Hit[] = [];
  let start = -1;
  let end = -1;
  ws.forEach((_, i) => {
    if (i + SHINGLE > ws.length) return;
    const g = ws.slice(i, i + SHINGLE).join(" ");
    if (!wordy(g) || !prints.has(fingerprint(g))) return;
    if (start >= 0 && i <= end) end = i + SHINGLE;
    else {
      if (start >= 0) out.push({ phrase: ws.slice(start, end).join(" "), at: start });
      start = i;
      end = i + SHINGLE;
    }
  });
  if (start >= 0) out.push({ phrase: ws.slice(start, end).join(" "), at: start });
  return out;
}

/** Our runs of one to four words that are a label's fingerprint. */
function borrowedLabels(text: string, prints: ReadonlySet<string>): Hit[] {
  const ws = words(text);
  const out: Hit[] = [];
  for (let n = 1; n <= LABEL_MAX; n++) grams(ws, n).forEach((g, at) => prints.has(fingerprint(g)) && out.push({ phrase: g, at }));
  return out;
}

const allowed = (file: string, phrase: string) => ALLOWED.some((a) => a.file.test(file) && a.phrase === phrase);

function scan(find: (text: string) => Hit[]): string[] {
  const hits = new Set<string>();
  for (const path of SHIPPED) {
    const file = relative(ROOT, path);
    for (const text of proseOf(path))
      for (const h of find(text)) if (!allowed(file, h.phrase)) hits.add(`${file}: "${h.phrase}"`);
  }
  return [...hits].sort();
}

describe("own words", () => {
  test.skipIf(!HAVE_FIXTURES)("the fixtures hold fingerprints, not text", () => {
    for (const name of ["reference-shingles.txt", "reference-labels.txt"])
      for (const l of lines(name)) expect(/^[0-9a-f]{12}$/.test(l), `${name}: ${l.slice(0, 40)}`).toBe(true);
    expect(SHINGLES.size).toBeGreaterThan(5_000);
    expect(LABELS.size).toBeGreaterThan(50);
  });

  test("the scan reads what it should", () => {
    const rel = SHIPPED.map((p) => relative(ROOT, p));
    for (const must of [
      "app/src/pages/Board.tsx",
      "app/index.html",
      "packages/copy/src/errors.ts",
      "packages/api-types/openapi.json",
      "services/og/src/meta.ts",
      "services/og/src/cards/doc.ts",
      "services/box/src/og/service.ts",
      "app/edge/cards.ts",
      "app/functions/_middleware.ts",
      "docs/site/src/lib/cards.ts",
      "docs/site/src/lib/sidebar.ts",
      "docs/site/src/content/docs/start/how-it-works.mdx",
      "docs/site/src/components/Banner.astro",
    ])
      expect(rel).toContain(must);
    // words, not markup, headers or path data
    expect(isProse("Both pots are even. Nothing to settle.")).toBe(true);
    expect(isProse("public, max-age=60, s-maxage=600")).toBe(false);
    expect(isProse("M12 21s-7.5-4.6-9.6-9.2C1 8.3 3.9 4.5")).toBe(false);
    expect(isProse('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>')).toBe(false);
    const page = pageText('<!doctype html><meta name="description" content="Call it, UP or DOWN." /><style>body{margin:0}</style><p>Hi there</p>');
    expect(words(page)).toEqual(["call", "it", "up", "or", "down", "hi", "there"]);
    // a page's port line is provenance in its frontmatter, never rendered; its title and headings are read
    expect(words(pageText("---\n# port of x @8ec409c (\"Some Section\")\ntitle: Pots\n---\n# Heading\nBody."))).toEqual(["title", "pots", "heading", "body"]);
    // the normalization: case, punctuation and apostrophes don't matter
    expect(fingerprint("You're IN — at the next reading!")).toBe(fingerprint("youre in at the next reading"));
  });

  test("a borrowed phrase would fail it", () => {
    const prints = new Set([fingerprint("the quick brown fox jumps"), fingerprint("brown fox jumps over the")]);
    expect(borrowedRuns("Look: the quick, brown fox jumps over the lazy dog.", prints)).toEqual([{ phrase: "the quick brown fox jumps over the", at: 1 }]);
    expect(borrowedRuns("A quick brown fox leaps over the lazy dog.", prints)).toEqual([]);
    const labels = new Set([fingerprint("lazy dog"), fingerprint("yonder")]);
    expect(borrowedLabels("Over the lazy dog, yonder.", labels).map((h) => h.phrase)).toEqual(["yonder", "lazy dog"]);
  });

  test.skipIf(!HAVE_FIXTURES)("no five words in a row match the reference text", () => {
    expect(scan((t) => borrowedRuns(t, SHINGLES))).toEqual([]);
  });

  test.skipIf(!HAVE_FIXTURES)("none of the reference text's distinctive labels", () => {
    expect(scan((t) => borrowedLabels(t, LABELS))).toEqual([]);
  });

  test.skipIf(!HAVE_FIXTURES)("the allow-list is short, justified and still needed", () => {
    expect(ALLOWED.length).toBeLessThanOrEqual(3);
    for (const a of ALLOWED) {
      expect(a.why.length).toBeGreaterThan(20);
      expect(words(a.phrase).join(" ")).toBe(a.phrase);
      const used = SHIPPED.some(
        (p) =>
          a.file.test(relative(ROOT, p)) &&
          proseOf(p).some((t) => [...borrowedRuns(t, SHINGLES), ...borrowedLabels(t, LABELS)].some((h) => h.phrase === a.phrase)),
      );
      expect(used, `${a.phrase} in ${a.file}`).toBe(true);
    }
  });

  test.skipIf(!existsSync(join(ROOT, "CLAUDE.md")))("this repository's checkout has the fingerprints: only the public tree leaves them out", () => {
    expect(HAVE_FIXTURES).toBe(true);
  });
});
