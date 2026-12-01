// Draws each built page's share card: `bun scripts/doc-cards.ts dist`, the step after `astro build` in `bun run build`.
//
// For every HTML page in the build it reads the page's title and description (its og:title and og:description, as
// Starlight wrote them) and its sidebar group (src/lib/sidebar.ts), and writes services/og's doc card for them to
// /og/<page>.png (src/lib/cards.ts cardPath), where the page's og:image already points. A card is drawn once per content:
// each is kept in node_modules/.cache/doc-cards under the hash of what it shows and of everything that draws it
// (services/og's code, fonts and art, and the brand tokens), so an unchanged page costs a file copy.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { renderCard, type Card } from "@sagitta/og";
import { cardPath, pageId } from "../src/lib/cards";
import { sectionOf } from "../src/lib/sidebar";

const SITE = join(import.meta.dir, "..");
const REPO = join(SITE, "../..");
export const CACHE_DIR = join(SITE, "node_modules/.cache/doc-cards");
/** What draws a card: a change to any file here draws every card afresh. */
const DRAWN_BY = ["services/og/src", "services/og/assets", "services/og/fonts", "packages/tokens/src"];
/** Cards no build has used for this long are dropped from the cache. */
const KEEP_MS = 30 * 86_400_000;

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
}

let version: Promise<string> | null = null;
/** A hash of everything that draws the cards. */
export function rendererVersion(): Promise<string> {
  version ??= (async () => {
    const h = createHash("sha256");
    for (const d of DRAWN_BY) {
      const root = join(REPO, d);
      for (const f of await files(root)) {
        if (f.endsWith(".test.ts")) continue;
        h.update(`${d}/${f}\0`);
        h.update(await readFile(join(root, f)));
      }
    }
    return h.digest("hex");
  })();
  return version;
}

/** The text of a page's meta tag, unescaped. */
function meta(html: string, key: string): string | null {
  const m = new RegExp(`<meta\\s+(?:property|name)="${key}"\\s+content="([^"]*)"`, "i").exec(html);
  return m ? m[1]!.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : null;
}

/** The card a built page gets. */
export function cardFor(file: string, html: string): Card {
  const id = pageId(file);
  const title = meta(html, "og:title") ?? "Sagitta Docs";
  const description = meta(html, "og:description");
  return { kind: "doc", data: { section: sectionOf(id), title, ...(description ? { description } : {}) } };
}

export interface CardsReport {
  pages: number;
  drawn: number;
  cached: number;
}

/** Writes every page's card under `dir`. */
export async function drawCards(dir: string): Promise<CardsReport> {
  const pages = (await files(dir)).filter((f) => f.endsWith(".html"));
  const v = await rendererVersion();
  await mkdir(CACHE_DIR, { recursive: true });
  const report: CardsReport = { pages: pages.length, drawn: 0, cached: 0 };
  const now = new Date();
  for (const file of pages) {
    const card = cardFor(file, await readFile(join(dir, file), "utf8"));
    const key = createHash("sha256").update(v).update(JSON.stringify(card)).digest("hex");
    const cached = join(CACHE_DIR, `${key}.png`);
    const target = join(dir, cardPath(pageId(file)));
    await mkdir(dirname(target), { recursive: true });
    try {
      await copyFile(cached, target);
      await utimes(cached, now, now);
      report.cached++;
    } catch {
      const png = await renderCard(card);
      await writeFile(cached, png);
      await writeFile(target, png);
      report.drawn++;
    }
  }
  for (const f of await readdir(CACHE_DIR)) {
    const p = join(CACHE_DIR, f);
    if (now.getTime() - (await stat(p)).mtimeMs > KEEP_MS) await unlink(p).catch(() => {});
  }
  return report;
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "dist";
  const r = await drawCards(dir);
  if (r.pages === 0) {
    console.error(`doc-cards: no HTML pages in ${dir}; build the site first`);
    process.exit(1);
  }
  console.log(`doc-cards: ${r.pages} pages, ${r.drawn} cards drawn, ${r.cached} from the cache`);
}
