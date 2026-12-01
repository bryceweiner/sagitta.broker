// Writes css/tokens.css from src/tokens.ts. Run with `bun run build` in packages/tokens.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { toCss } from "../src/css";

const out = fileURLToPath(new URL("../css/tokens.css", import.meta.url));
const css = toCss();
writeFileSync(out, css);
console.log(`wrote ${out} (${css.split("\n").filter((l) => l.trimStart().startsWith("--")).length} properties)`);
