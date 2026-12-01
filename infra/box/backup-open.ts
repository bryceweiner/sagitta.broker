// Opens a sealed nightly snapshot (box-<stamp>.sqlite.gz.sgbk, services/box/src/backup/seal.ts) on the Mac, with the
// private key backup-key.ts wrote:
//
//   bun infra/box/backup-open.ts <file.sgbk> [--key <pem>] [--out <file.sqlite>]
//
// Every chunk's tag is checked: a copy that was changed in the bucket, or cut off, does not open, and nothing is left
// behind. It then gunzips the copy and runs SQLite's integrity_check on it before saying it is good. The key defaults to
// ~/.sagitta/backup-key.pem; the output to the file's name without .gz.sgbk. Restore it as infra/box/README.md says.

import { Database } from "bun:sqlite";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { openFile } from "../../services/box/src/backup/seal";

const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), options: { key: { type: "string" }, out: { type: "string" } }, allowPositionals: true });
const src = positionals[0];
if (!src || !src.endsWith(".sgbk")) {
  console.error("usage: bun infra/box/backup-open.ts <file.sgbk> [--key <pem>] [--out <file.sqlite>]");
  process.exit(64);
}
const pem = readFileSync(values.key ?? join(homedir(), ".sagitta", "backup-key.pem"), "utf8");
const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
const out = values.out ?? src.replace(/\.gz\.sgbk$/, "").replace(/\.sgbk$/, "");
const gz = `${out}.gz.tmp`;
try {
  await openFile(src, gz, new Uint8Array(der));
  writeFileSync(out, gunzipSync(readFileSync(gz)), { mode: 0o600 });
} catch (err) {
  rmSync(out, { force: true });
  console.error(`${src} does not open: ${(err as Error).message}`);
  process.exit(1);
} finally {
  rmSync(gz, { force: true });
}
const db = new Database(out, { readonly: true });
const check = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
db.close();
if (check?.integrity_check !== "ok") {
  console.error(`${out}: integrity_check says ${String(check?.integrity_check).slice(0, 200)}: do not restore it`);
  process.exit(1);
}
console.log(`${out}: opened, every chunk's tag good, integrity_check ok`);
