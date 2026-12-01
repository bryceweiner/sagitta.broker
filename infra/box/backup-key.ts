// The key pair the boxes seal their nightly snapshots to (services/box/src/backup/seal.ts). Run it once on the Mac:
//
//   bun infra/box/backup-key.ts [--out <file>]
//
// It writes the private key (RSA 4096, PKCS#8 PEM) to --out (default ~/.sagitta/backup-key.pem), mode 0600, refusing to
// overwrite one, and prints the public key for this line's .env name, ELYSIUM_BACKUP_PUBLIC_KEY, which
// `infra/box/deploy.sh env ely-production` and `env ely-keeper` send to both boxes as BACKUP_PUBLIC_KEY (staging's boxes
// read ELYSIUM_STAGING_BACKUP_PUBLIC_KEY; the plain BACKUP_PUBLIC_KEY in .env is another line's and never reaches an
// Elysium box). The private key never leaves the Mac: keep a copy with the Ledger's recovery material, since without it
// no sealed snapshot can be opened (infra/box/backup-open.ts opens one).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { out: { type: "string" } } });
const out = values.out ?? join(homedir(), ".sagitta", "backup-key.pem");
if (existsSync(out)) {
  console.error(`${out} exists: a new pair would leave the copies sealed to the old key unopenable. Pass --out <new file> to make another.`);
  process.exit(1);
}
const pair = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 4096, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["wrapKey", "unwrapKey"]);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
writeFileSync(out, pem, { mode: 0o600 });
const pub = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
console.log(`private key: ${out} (0600; keep an offline copy)`);
console.log("add this line to .env, then run infra/box/deploy.sh env ely-production and env ely-keeper, and deploy each:");
console.log(`ELYSIUM_BACKUP_PUBLIC_KEY=${pub}`);
