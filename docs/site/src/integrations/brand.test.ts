import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BRAND_FILES, FORBIDDEN_BRAND_FILES, brandDir } from "./brand";

const siteRoot = new URL("../../", import.meta.url);

test("the brand directory is docs/brand", () => {
  expect(fileURLToPath(brandDir(siteRoot))).toMatch(/docs[\\/]brand[\\/]$/);
});

test("every published brand file exists in docs/brand", () => {
  for (const [, from] of BRAND_FILES) expect(existsSync(new URL(from, brandDir(siteRoot))), from).toBe(true);
});

test("published paths are unique and relative", () => {
  const paths = BRAND_FILES.map(([to]) => to);
  expect(new Set(paths).size).toBe(paths.length);
  for (const p of paths) expect(p.startsWith("/") || p.includes(".."), p).toBe(false);
});

test("the stock logo reference is never published", () => {
  expect(FORBIDDEN_BRAND_FILES).toContain("logo-reference.webp");
  for (const [to, from] of BRAND_FILES) {
    for (const f of FORBIDDEN_BRAND_FILES) {
      expect(to.endsWith(f), to).toBe(false);
      expect(from.endsWith(f), from).toBe(false);
    }
  }
});
