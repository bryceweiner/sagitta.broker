// Plain language, everywhere a visitor or a crawler reads us (owner, 2026-11-07): no degen slang in shipped copy. The
// test reads every string a page can show (../scan/text.ts, shared with own-words.test.ts): the string and template
// literals and JSX text of app/src, the CLIs, packages/copy, packages/api-types (the API's descriptions, and
// openapi.json whole), services/og (cards and link previews), the docs site's pages and components, app/index.html and
// the CLIs' README and NASH.md. Comments, module names (`from "wagmi"`) and class names are code, not copy, so they are
// skipped; tests, the mock's test fixtures and the og preview fixtures are not shipped.
import { describe, expect, test } from "bun:test";
import { relative } from "node:path";
import { CODE_KEYS, copyOf, literals, ROOT, SHIPPED, tsx } from "../scan/text";

/** The terms, as whole words, any case. "print" (a price print) is a market word; "printing" is the slang. */
const BANNED: readonly [term: string, re: RegExp][] = [
  ["stonk", /\bstonks?\b/i],
  ["ape", /\bap(?:e|es|ed|ing)\b/i],
  ["degen", /\bdegens?\b/i],
  ["moon", /\bmoon(?:s|ing|ed)?\b/i],
  ["rekt", /\brekt\b/i],
  ["ngmi", /\bngmi\b/i],
  ["wagmi", /\bwagmi\b/i],
  ["gm", /\bgm\b/i],
  ["lfg", /\blfg\b/i],
  ["send it", /\bsend it\b/i],
  ["printing", /\bprinting\b/i],
  ["bag", /\bbag(?:s|holders?)?\b/i],
  ["rug", /\brug(?:s|ged|pull)?\b/i],
  ["hodl", /\bhodl\w*/i],
  ["wen", /\bwen\b/i],
  ["ser", /\bser\b/i],
  ["fren", /\bfrens?\b/i],
  ["jeet", /\bjeets?\b/i],
  ["cooking", /\bcook(?:ing|ed)\b/i],
];

/**
 * The few places a banned word is not slang, each with its reason. `file` is a path under the repository root, `text`
 * the whole string that holds the word (an exact match, so nothing else in the file rides on the entry). Empty since the
 * E6 fix round 4: the one entry, "stonk" in openapi.json, was the old category name the `cat` query of the coin search
 * and runners still accepts on input, and those routes are hidden from Elysium's document (docs/decisions.md, "Hidden
 * routes").
 */
const ALLOWED: readonly { file: RegExp; term: string; text: string; why: string }[] = [];

describe("plain language", () => {
  test("the scan reads the copy it should", () => {
    const rel = SHIPPED.map((p) => relative(ROOT, p));
    for (const must of ["app/src/pages/Board.tsx", "packages/copy/src/send.ts", "services/og/src/meta.ts", "docs/site/src/content/docs/glossary.mdx", "packages/api-types/openapi.json"])
      expect(rel).toContain(must);
    // JSX text and template text come through; class names and module names don't
    const lits = literals(tsx.transformSync('import { useAccount } from "wagmi";\nexport const X = () => <p className="bag-grid">Hello `${"a"}` there</p>;\nconst t = `Buy ${side} now`;'));
    const shown = lits.filter((l) => !l.module && !(l.key && CODE_KEYS.has(l.key))).map((l) => l.text);
    expect(shown.join("|")).toContain("Hello");
    expect(shown.join("|")).toContain("Buy   now");
    expect(shown.join("|")).not.toContain("bag-grid");
    expect(shown).not.toContain("wagmi");
    // and the old lines would fail it
    const old = literals(tsx.transformSync('export const Y = () => <button title={`Aped ${s}`}>Start aping · LFG</button>;\nconst t = { body: "Nothing here. Not even a rug." };')).map((l) => l.text);
    const caught = new Set(old.flatMap((t) => BANNED.filter(([, re]) => re.test(t)).map(([term]) => term)));
    expect([...caught].sort()).toEqual(["ape", "lfg", "rug"]);
  });

  test("no degen slang in shipped copy", () => {
    const hits: string[] = [];
    for (const path of SHIPPED) {
      const file = relative(ROOT, path);
      for (const text of copyOf(path))
        for (const [term, re] of BANNED) {
          if (!re.test(text)) continue;
          if (ALLOWED.some((a) => a.term === term && a.file.test(file) && text === a.text)) continue;
          hits.push(`${file}: "${term}" in ${JSON.stringify(text.length > 140 ? `${text.slice(0, 140)}…` : text)}`);
        }
    }
    expect(hits).toEqual([]);
  });

  test("the allow-list is short, justified and still needed", () => {
    expect(ALLOWED.length).toBeLessThanOrEqual(3);
    for (const a of ALLOWED) {
      expect(a.why.length).toBeGreaterThan(20);
      const used = SHIPPED.some((p) => a.file.test(relative(ROOT, p)) && copyOf(p).some((t) => t === a.text));
      expect(used, `${a.term} in ${a.file}`).toBe(true);
    }
  });
});
