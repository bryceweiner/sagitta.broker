// The words a visitor, an agent or a crawler can read, pulled out of source files. Two tests read our copy with it
// (src/plain-language.test.ts: no slang; src/own-words.test.ts: no borrowed wording), and
// scripts/copy/fingerprint-reference.ts reads the reference repo the same way, so both sides are cut alike.
//
// A source file's copy is its string and template literals and its JSX text, read from the transpiled JS. Comments,
// module names (`from "wagmi"`) and values under code keys (className, id, …) are code, not copy, so they are
// skipped. A page (Markdown, MDX, Astro, HTML) is all copy, less its import lines and class attributes.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "../../..");

/** Keys whose string values are code, never copy. */
export const CODE_KEYS = new Set(["className", "class", "key", "id", "role", "htmlFor", "type", "rel", "target", "method", "loader", "kind", "s", "tone", "op", "phase"]);
const REGEX_AFTER = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await"]);

/** A literal: its text, the object key it sits under, whether it names a module, and whether it is compared (`x === "…"`). */
export type Lit = { text: string; key: string | null; module: boolean; compared: boolean };

/** Every string and template literal in transpiled JS (JSX text is already a string there), in order. */
export function literals(js: string): Lit[] {
  const out: Lit[] = [];
  let i = 0;
  let last = "";
  const keyBefore = (at: number) => /(?:^|[{,\s])"?([A-Za-z_$][\w$-]*)"?\s*:\s*$/.exec(js.slice(Math.max(0, at - 64), at))?.[1] ?? null;
  const moduleBefore = (at: number) => /(?:\bfrom|\bimport\s*\(|\bimport|\brequire\s*\()\s*$/.test(js.slice(Math.max(0, at - 16), at));
  const quoted = (q: string) => {
    let s = "";
    i++;
    while (i < js.length && js[i] !== q) {
      if (js[i] === "\\") {
        s += js[i + 1] ?? "";
        i += 2;
      } else s += js[i++];
    }
    i++;
    return s;
  };
  const template = (): string => {
    let s = "";
    i++;
    while (i < js.length && js[i] !== "`") {
      if (js[i] === "\\") {
        s += js[i + 1] ?? "";
        i += 2;
      } else if (js[i] === "$" && js[i + 1] === "{") {
        i += 2;
        let depth = 1;
        const start = i;
        while (i < js.length && depth > 0) {
          const c = js[i]!;
          if (c === '"' || c === "'") quoted(c);
          else if (c === "`") template();
          else {
            if (c === "{") depth++;
            else if (c === "}") depth--;
            i++;
          }
        }
        out.push(...literals(js.slice(start, i - 1)));
        s += " ";
      } else s += js[i++];
    }
    i++;
    return s;
  };
  while (i < js.length) {
    const c = js[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const at = i;
      const text = c === "`" ? template() : quoted(c);
      const compared = /[=!]==?\s*$/.test(js.slice(Math.max(0, at - 8), at)) || /^\s*[=!]==?(?!>)/.test(js.slice(i, i + 8));
      out.push({ text, key: keyBefore(at), module: moduleBefore(at), compared });
      last = '"';
    } else if (c === "/" && js[i + 1] === "/") {
      while (i < js.length && js[i] !== "\n") i++;
    } else if (c === "/" && js[i + 1] === "*") {
      i = js.indexOf("*/", i + 2) + 2 || js.length;
    } else if (c === "/" && (last === "" || REGEX_AFTER.has(last) || REGEX_AFTER_WORD.has(last))) {
      i++;
      let cls = false;
      while (i < js.length && (cls || js[i] !== "/")) {
        if (js[i] === "\\") i++;
        else if (js[i] === "[") cls = true;
        else if (js[i] === "]") cls = false;
        i++;
      }
      i++;
      while (/[a-z]/.test(js[i] ?? "")) i++;
      last = "/re/";
    } else if (/\s/.test(c)) i++;
    else if (/[\w$]/.test(c)) {
      const start = i;
      while (i < js.length && /[\w$]/.test(js[i]!)) i++;
      last = js.slice(start, i);
    } else {
      last = c;
      i++;
    }
  }
  return out;
}

export const tsx = new Bun.Transpiler({ loader: "tsx" });
const ts = new Bun.Transpiler({ loader: "ts" });
/** Transpiles a source file to JS; .js and .mjs go through the TS loader, which reads plain JS too. */
export const transpile = (path: string, src: string) => (/\.[jt]sx$/.test(path) ? tsx : ts).transformSync(src);

/** The literals a reader can see: not module names, not values compared in code, not values under code keys. */
export const shown = (lits: Lit[]) => lits.filter((l) => !l.module && !l.compared && !(l.key && CODE_KEYS.has(l.key))).map((l) => l.text);

/** The copy a file can show: literals that aren't code (class names, ids, module names), or a page's whole text. */
export function copyOf(path: string): string[] {
  const src = readFileSync(path, "utf8");
  if (/\.([jt]sx?|mjs)$/.test(path)) return shown(literals(transpile(path, src)));
  if (path.endsWith(".json")) {
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(JSON.parse(src));
    return strings;
  }
  // an Astro component's frontmatter is code: only its shown literals count, never its comments; its template drops
  // style blocks and comments
  const page = (s: string) =>
    s
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
      .replace(/^import .*$/gm, "")
      .replace(/\bclass(Name)?="[^"]*"/g, "");
  if (path.endsWith(".astro")) {
    const fence = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
    const code = fence ? shown(literals(transpile("x.ts", fence[1]!))) : [];
    return [...code, page(src.slice(fence?.[0].length ?? 0).replace(/<style\b[\s\S]*?<\/style>/gi, " "))];
  }
  // pages and HTML: everything but comments, import lines and class attributes is something a reader can see
  return [page(src)];
}

/** The files under `dir` that `keep` accepts, skipping node_modules, build output and dot-directories. */
export function files(dir: string, keep: (p: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p, keep));
    else if (keep(p)) out.push(p);
  }
  return out;
}

export const notTest = (p: string) => !/\.test\.tsx?$/.test(p) && !/\/test\//.test(p);
export const code = (p: string) => /\.(ts|tsx)$/.test(p) && notTest(p);

/** Every file whose words a page, an agent or a crawler can read. Tests, the mock's fixtures and the og preview fixtures never ship. */
export const SHIPPED = [
  ...files(join(ROOT, "app/src"), code),
  join(ROOT, "app/index.html"),
  ...files(join(ROOT, "packages/copy/src"), code),
  ...files(join(ROOT, "packages/api-types/src"), code),
  ...files(join(ROOT, "packages/sdk/src"), code),
  // the box's API: its errors, rules and labels reach agents and every client
  ...files(join(ROOT, "services/box/src"), code),
  join(ROOT, "packages/api-types/openapi.json"),
  // the og preview fixtures feed `bun run preview` and the tests, never a live card
  ...files(join(ROOT, "services/og/src"), (p) => code(p) && !p.endsWith("/fixtures.ts")),
  ...files(join(ROOT, "docs/site/src/content/docs"), (p) => /\.mdx?$/.test(p)),
  ...files(join(ROOT, "docs/site/src/components"), (p) => p.endsWith(".astro")),
  // link previews: the site's Pages Function (each page's head, for every visitor) and each docs page's card and its tags
  ...files(join(ROOT, "app/edge"), code),
  ...files(join(ROOT, "app/functions"), code),
  join(ROOT, "docs/site/src/lib/cards.ts"),
  join(ROOT, "docs/site/src/lib/sidebar.ts"),
  join(ROOT, "docs/site/scripts/doc-cards.ts"),
  // the CLIs: their usage text and progress lines, and the README and NASH.md served beside them
  ...files(join(ROOT, "app/cli"), code),
  ...files(join(ROOT, "app/public/cli"), (p) => p.endsWith(".md")),
  // the landing page the box serves on the site's hosts while COMING_SOON is on (services/box/src/site/landing.ts)
  join(ROOT, "services/box/landing/index.html"),
];

// ---------------------------------------------------------------- pages

/** A page's YAML frontmatter, as raw text, or "" when it has none. */
export function frontmatter(src: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src)?.[1] ?? "";
}

/** One passage of copy: a paragraph, a list item or a table row, with the heading it sits under ("" before any). */
export type Passage = { section: string; text: string };

/**
 * A text cut into passages, so a rule can judge each one with its neighbours left out. A blank line ends a passage;
 * a Markdown heading ends one and names the section of those after it; a list item and a table row each start their
 * own. Fenced code is one passage, and a `#` comment inside it is not a heading. Whitespace is collapsed. A string
 * literal from code, with no line breaks, is one passage.
 */
export function passages(text: string): Passage[] {
  const out: Passage[] = [];
  let section = "";
  let lines: string[] = [];
  let fence = false;
  const flush = () => {
    const t = lines.join(" ").replace(/\s+/g, " ").trim();
    if (t) out.push({ section, text: t });
    lines = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      if (!fence) flush();
      fence = !fence;
      lines.push(line);
      if (!fence) flush();
      continue;
    }
    if (fence) {
      lines.push(line);
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      section = heading[1]!;
    } else if (!line.trim()) flush();
    else {
      if (/^\s*(?:[-*+]|\d+\.)\s|^\s*\|/.test(line)) flush();
      lines.push(line);
    }
  }
  flush();
  return out;
}

// ---------------------------------------------------------------- prose

/** Markup, CSS, cache headers, data URIs and SQL: a literal with any of these is code, whatever else it holds. */
const CODE_LIKE = /[={}]|<\/?[A-Za-z][^<>]*>|\bdata:|\bxmlns\b|\bmax-age\b|\b(?:CREATE (?:TABLE|INDEX)|INSERT INTO|DELETE FROM|SELECT [\w*, ]+ FROM)\b/;
/** The attributes of a page's tags whose values a reader sees: titles, link previews, alt text, labels. */
const SHOWN_ATTR = /\b(?:content|title|alt|aria-label|placeholder|description|label)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/**
 * The prose in a file: what own-words.test.ts compares. Code files give their shown literals, less the ones that
 * are markup, CSS, headers, SQL or path data (letters under 60% of the non-space characters, or any of `= { }`, a
 * tag, `data:`, `xmlns`, `max-age`, a SQL statement). Pages give their text less script and style blocks, tags
 * (keeping the attribute values a reader sees) and URLs. Both sides of the comparison are cut by this one function.
 */
export function proseOf(path: string): string[] {
  if (/\.([jt]sx?|mjs|json)$/.test(path)) return copyOf(path).filter(isProse).map(noUrls);
  return [pageText(readFileSync(path, "utf8"))];
}

/** Whether a literal reads as words rather than markup, CSS, a header or path data. */
export function isProse(t: string): boolean {
  if (CODE_LIKE.test(t)) return false;
  const solid = t.replace(/\s/g, "");
  return solid.length > 0 && (solid.match(/\p{L}/gu)?.length ?? 0) >= 0.6 * solid.length;
}

const noUrls = (t: string) => t.replace(/\bhttps?:\/\/\S+/g, " ");

/**
 * A page's readable text: no frontmatter comments (a port line is provenance, never rendered), imports, script or style
 * blocks, doctype, tags (bar their shown attributes) or URLs.
 */
export function pageText(src: string): string {
  const front = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(src)?.[0] ?? "";
  return noUrls(
    (front.replace(/^\s*#.*$/gm, " ") + src.slice(front.length))
      .replace(/^import .*$/gm, " ")
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<![^<>]*>/g, " ")
      .replace(/<\/?[A-Za-z][^<>]*>/g, (tag) => ` ${[...tag.matchAll(SHOWN_ATTR)].map((m) => m[1] ?? m[2] ?? "").filter(isProse).join(" · ")} `),
  );
}

// ---------------------------------------------------------------- fingerprints

/** A text's words: lowercase letters and digits only. Apostrophes join ("you're" is "youre"); everything else splits. */
export function words(text: string): string[] {
  return text.toLowerCase().replace(/['’‘]/g, "").match(/[a-z0-9]+/g) ?? [];
}

/** Every run of `n` consecutive words, joined by single spaces. */
export function grams(ws: readonly string[], n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + n <= ws.length; i++) out.push(ws.slice(i, i + n).join(" "));
  return out;
}

/** A five-word shingle counts when at least three of its words hold a letter: a run of numbers is data, not wording. */
export const wordy = (gram: string) => gram.split(" ").filter((w) => /[a-z]/.test(w)).length >= 3;

/** A text's shingles: its five-word runs that are wording. */
export const shingles = (text: string) => grams(words(text), SHINGLE).filter(wordy);

/** The shingle: five words in a row. */
export const SHINGLE = 5;
/** The longest short label. A label of five words or more is a shingle already. */
export const LABEL_MAX = 4;

/** A phrase's fingerprint: the first 12 hex digits (48 bits) of the SHA-256 of its words, joined by single spaces. */
export function fingerprint(phrase: string): string {
  return createHash("sha256").update(words(phrase).join(" ")).digest("hex").slice(0, 12);
}
