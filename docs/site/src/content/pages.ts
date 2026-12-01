// The docs pages as the content tests read them. A page is checked as a reader sees it: each `{P.key}` replaced by its
// value, imports, frontmatter, links, tags and emphasis dropped, each heading ended like a sentence, whitespace
// collapsed, case ignored.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { P } from "../lib/params";

export const docsDir = join(import.meta.dir, "docs");
export const files = readdirSync(docsDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".mdx") || f.endsWith(".md"));
export const raw = (file: string) => readFileSync(join(docsDir, file), "utf8");

/** A page as a reader sees it, lowercased: `{P.key}` rendered, imports, frontmatter, links, tags and emphasis dropped. */
export function rendered(file: string): string {
  return raw(file)
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/^import .*$/gm, "")
    .replace(/^(#{1,6} .*[^.])$/gm, "$1.")
    .replace(/\{P\.(\w+)\}/g, (_, k: string) => {
      if (!(k in P)) throw new Error(`${file}: {P.${k}} is not a value src/lib/params.ts renders`);
      return P[k as keyof typeof P];
    })
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** A rendered page's sentences, each table cell and heading on its own. */
export const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\s\|\s|\s(?=#{1,6} )/);

/** The rows of the Markdown table that follows `heading` on a page, each as its trimmed cells (the header and rule left out). */
export function tableAfter(file: string, heading: string): string[][] {
  const text = raw(file);
  const at = text.indexOf(`\n${heading}\n`);
  if (at < 0) throw new Error(`${file}: no heading "${heading}"`);
  const rows: string[][] = [];
  let started = false;
  for (const line of text.slice(at + heading.length + 2).split("\n")) {
    if (line.startsWith("|")) {
      started = true;
      rows.push(line.slice(1, -1).split(" | ").map((c) => c.trim()));
    } else if (started || line.startsWith("#")) break;
  }
  return rows.slice(2);
}

/** A page's text from `heading` to the next heading of the same or a higher level. */
export function section(file: string, heading: string): string {
  const text = raw(file);
  const at = text.indexOf(`\n${heading}\n`);
  if (at < 0) throw new Error(`${file}: no heading "${heading}"`);
  const level = /^#+/.exec(heading)![0].length;
  const rest = text.slice(at + heading.length + 2);
  const end = rest.search(new RegExp(`\\n#{1,${level}} `));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The names a cell writes in backticks, with anything in parentheses left out: "`market`, `ticket` (its `id`)" → market, ticket. */
export const codeNames = (cell: string) => [...cell.replace(/\([^)]*\)/g, "").matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
