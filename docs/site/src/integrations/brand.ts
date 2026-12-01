// Publishes the brand kit from docs/brand at stable URLs (/favicon.svg, /brand/mark.svg, ...), so the
// docs never keep a second copy of any asset. The build copies the allow-listed files into the output;
// the dev server serves the same list straight from docs/brand.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

/**
 * [published path, path under docs/brand]. An explicit list: docs/brand/logo-reference.webp is a stock
 * reference image that must never be shipped, so nothing here globs the directory.
 */
export const BRAND_FILES: readonly (readonly [published: string, source: string])[] = [
  ["favicon.svg", "favicon.svg"],
  ["favicon-16.png", "previews/favicon-16.png"],
  ["favicon-32.png", "previews/favicon-32.png"],
  ["favicon-48.png", "previews/favicon-48.png"],
  ["apple-touch-icon.png", "previews/favicon.png"],
  ["brand/mark.svg", "mark.svg"],
  ["brand/mark-on-indigo.svg", "mark-on-indigo.svg"],
  ["brand/mark-up.svg", "mark-up.svg"],
  ["brand/mark-down.svg", "mark-down.svg"],
  ["brand/glyph.svg", "glyph.svg"],
  ["brand/favicon.svg", "favicon.svg"],
  ["brand/wordmark.svg", "wordmark.svg"],
  ["brand/lockup.svg", "lockup.svg"],
  ["brand/og-background.svg", "og-background.svg"],
  ["brand/mark.png", "previews/mark.png"],
  ["brand/mark-on-indigo.png", "previews/mark-on-indigo.png"],
  ["brand/mark-up.png", "previews/mark-up.png"],
  ["brand/mark-down.png", "previews/mark-down.png"],
  ["brand/lockup.png", "previews/lockup.png"],
  ["brand/og-background-1200.png", "previews/og-background-1200.png"],
];

/** Never published, whatever the list says. */
export const FORBIDDEN_BRAND_FILES = ["logo-reference.webp"];

const TYPES: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png" };

function contentType(path: string): string {
  return TYPES[path.slice(path.lastIndexOf("."))] ?? "application/octet-stream";
}

/** The brand directory: docs/brand, next to this site's root (docs/site). */
export function brandDir(siteRoot: URL): URL {
  return new URL("../brand/", siteRoot);
}

export default function brandAssets(): AstroIntegration {
  let source: URL;
  return {
    name: "sagitta:brand-assets",
    hooks: {
      "astro:config:setup": ({ config, command, updateConfig }) => {
        source = brandDir(config.root);
        for (const [, from] of BRAND_FILES) {
          if (FORBIDDEN_BRAND_FILES.some((f) => from.endsWith(f))) throw new Error(`brand: ${from} must never be published`);
        }
        if (command !== "dev") return;
        const byPath = new Map(BRAND_FILES.map(([to, from]) => [`/${to}`, from]));
        updateConfig({
          vite: {
            plugins: [
              {
                name: "sagitta:brand-assets-dev",
                configureServer(server) {
                  server.middlewares.use(async (req, res, next) => {
                    const from = req.url ? byPath.get(req.url.split("?")[0] ?? "") : undefined;
                    if (!from) return next();
                    res.setHeader("Content-Type", contentType(from));
                    res.end(await readFile(new URL(from, source)));
                  });
                },
              },
            ],
          },
        });
      },
      "astro:build:done": async ({ dir, logger }) => {
        for (const [to, from] of BRAND_FILES) {
          const target = fileURLToPath(new URL(to, dir));
          await mkdir(dirname(target), { recursive: true });
          await copyFile(new URL(from, source), target);
        }
        logger.info(`copied ${BRAND_FILES.length} brand files from docs/brand`);
      },
    },
  };
}
