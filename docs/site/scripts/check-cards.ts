// The share-card check over a built site: `bun scripts/check-cards.ts dist`, part of `bun run build`.
//
// Every HTML page, read exactly as a crawler gets it, must carry a correct link preview (scripts/cards/check.ts at the
// repository root: og:title, og:description and og:url; og:image and twitter:image, absolute https; twitter:card
// summary_large_image; og:image:width 1200 and og:image:height 630; og:image:alt), and its card must be its own: on the
// docs host, at its page's card path (src/lib/cards.ts), in the build, and a PNG of exactly 1200 × 630 under 5 MB.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { checkHead, pngProblems } from "../../../scripts/cards/check";
import { cardPath, pageId } from "../src/lib/cards";
import { SITE_URL } from "../src/lib/site";

export interface CardIssue {
  page: string;
  problem: string;
}

export interface CardsCheck {
  pages: number;
  cards: number;
  issues: CardIssue[];
}

const DOCS_HOST = new RegExp(`^${new URL(SITE_URL).hostname.replace(/\./g, "\\.")}$`);

/** Checks every page under `dir` (a finished build). */
export async function checkCards(dir: string): Promise<CardsCheck> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const pages = entries
    .filter((e) => e.isFile() && e.name.endsWith(".html"))
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
  const issues: CardIssue[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    const head = await checkHead(await readFile(join(dir, page), "utf8"), DOCS_HOST);
    for (const problem of head.problems) issues.push({ page, problem });
    if (!head.image) continue;
    const want = `${SITE_URL}${cardPath(pageId(page))}`;
    if (head.image !== want) {
      issues.push({ page, problem: `og:image is ${head.image}, not the page's own card ${want}` });
      continue;
    }
    const path = new URL(head.image).pathname;
    seen.add(path);
    const file = Bun.file(join(dir, path));
    if (!(await file.exists())) {
      issues.push({ page, problem: `its card ${path} is not in the build` });
      continue;
    }
    for (const problem of pngProblems(new Uint8Array(await file.arrayBuffer()))) issues.push({ page, problem: `its card ${problem}` });
  }
  return { pages: pages.length, cards: seen.size, issues };
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "dist";
  const r = await checkCards(dir);
  for (const i of r.issues) console.error(`✗ ${i.page}: ${i.problem}`);
  const summary = `${r.pages} pages, ${r.cards} cards, ${r.issues.length} problems`;
  if (r.pages === 0) {
    console.error(`check-cards: no HTML pages in ${dir}; build the site first`);
    process.exit(1);
  }
  if (r.issues.length > 0) {
    console.error(`check-cards: ${summary}`);
    process.exit(1);
  }
  console.log(`check-cards: ${summary}`);
}
