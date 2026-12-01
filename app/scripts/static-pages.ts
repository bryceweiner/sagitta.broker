// The pages whose link preview never changes, baked into the build: `bun scripts/static-pages.ts <dir>`, the step after
// `vite build` in `build` and `build:staging`.
//
// Only a market (/m/*) and a wallet (/p/*) need the Pages Function, whose cards follow live state. Every other page the
// router has gets its own copy of the shell here, with its static preview (its own title, line and canonical URL, and
// the site card served from the build, from edge/cards.ts staticMeta), so Cloudflare Pages serves it as a file and no
// Function runs: the Functions free tier (100,000 requests a day, account-wide) is spent on markets and wallets only.
//
// Where each lands follows Pages' route matching: `/trade` serves trade.html, and `/trade/` is redirected to `/trade`.
// The not-found page goes to 404/index.html (`/404` is redirected to `/404/`), never 404.html: a top-level 404.html would
// turn off Pages' single-page fallback, which serves index.html for every path no file matches. `/` is index.html
// itself, which already carries the site's own preview. A path no file matches (a mixed-case /Trade, an unknown page)
// gets index.html, so the site card.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inject, shellConfig, staticMeta } from "../edge/cards";

/** Every route but `/`, `/m/:key` and `/p/:wallet`, with the file Pages serves it from. */
export const STATIC_PAGES: readonly { readonly path: string; readonly file: string }[] = [
  { path: "/trade", file: "trade.html" },
  { path: "/new", file: "new.html" },
  { path: "/me", file: "me.html" },
  { path: "/winners", file: "winners.html" },
  { path: "/arena", file: "arena.html" },
  { path: "/404", file: "404/index.html" },
];

/** The shell with `path`'s static preview in its head. */
export async function staticPage(shell: string, path: string): Promise<string> {
  const { site } = shellConfig(shell);
  if (!site) throw new Error("the shell names no site in its og:url");
  const page = inject(new Response(shell, { headers: { "content-type": "text/html; charset=utf-8" } }), staticMeta(path, site), "static");
  return page.text();
}

/** Writes every static page into a built `dir`, from its index.html. Returns the files written. */
export async function writeStaticPages(dir: string): Promise<string[]> {
  const shell = await readFile(join(dir, "index.html"), "utf8");
  const out: string[] = [];
  for (const p of STATIC_PAGES) {
    const target = join(dir, p.file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, await staticPage(shell, p.path));
    out.push(p.file);
  }
  return out;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: bun scripts/static-pages.ts <build dir>");
    process.exit(64);
  }
  const files = await writeStaticPages(dir);
  console.log(`static-pages: ${files.length} pages with their previews in ${dir}: ${files.join(", ")}`);
}
