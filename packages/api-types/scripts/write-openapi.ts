// Writes packages/api-types/openapi.json: the document GET /api?spec=1 serves and the docs site renders.
// `bun run --cwd packages/api-types openapi`; `--check` exits 1 when the file on disk is stale (the tests run the same check).
import { buildOpenApi } from "../src/openapi";

const path = new URL("../openapi.json", import.meta.url);
const text = `${JSON.stringify(buildOpenApi(), null, 2)}\n`;

if (process.argv.includes("--check")) {
  const file = Bun.file(path);
  const current = (await file.exists()) ? await file.text() : "";
  if (current !== text) {
    console.error("openapi.json is stale: run `bun run --cwd packages/api-types openapi`");
    process.exit(1);
  }
  console.log("openapi.json is current");
} else {
  await Bun.write(path, text);
  console.log(`wrote ${path.pathname} (${text.length} bytes)`);
}
