// Stamps a production build with the commit it was built from: <dist>/.revision holds the full commit hash, with
// "-dirty" when app/ or packages/ had uncommitted changes. infra/box/deploy.sh ships app/dist only when the stamp is the
// commit it deploys, exactly (a dotfile: the box never serves it).
//
//   bun scripts/revision.ts <dist>

import { writeFileSync } from "node:fs";
import { join } from "node:path";

const dist = process.argv[2];
if (!dist) {
  console.error("usage: bun scripts/revision.ts <dist>");
  process.exit(64);
}
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: import.meta.dir });
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
};
const head = git("rev-parse", "HEAD");
if (!head.ok || !/^[0-9a-f]{40}$/.test(head.out)) {
  console.error("revision: not in a git checkout; the build is not stamped, and deploy.sh will not ship it");
  process.exit(1);
}
const clean = git("diff", "--quiet", "HEAD", "--", "../../app", "../../packages").ok && git("ls-files", "--others", "--exclude-standard", "--", "../../app/src", "../../packages").out === "";
writeFileSync(join(dist, ".revision"), `${head.out}${clean ? "" : "-dirty"}\n`);
console.log(`revision: ${dist}/.revision = ${head.out}${clean ? "" : "-dirty (uncommitted changes: deploy.sh will not ship this build)"}`);
