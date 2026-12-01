// infra/box/deploy.sh: Sagitta on Elysium's deploy to the two shared boxes. `deploy.sh stage` runs the packing step alone,
// against a throwaway git repository; the commands that reach a box run against a fake `ssh` that records each call's
// argv and stdin. No box and no network: what crosses ssh is checked (the right file, the right names, no value on a
// command line), and that nothing names another line's units, users, directories or env names.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { privateKeyToAddress } from "viem/accounts";
import { tempDir } from "./fakes";

const INFRA = join(import.meta.dir, "..", "..", "..", "infra", "box");
const DEPLOY = join(INFRA, "deploy.sh");
// no global or system git config: no hooks, signing or templates from the machine running the tests
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const TARGETS = ["ely-production", "ely-staging", "ely-keeper", "ely-signer", "ely-signer-api", "ely-signer-staging", "ely-staging-keeper", "ely-signer-staging-keeper"] as const;

const dirs: ReturnType<typeof tempDir>[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) d.cleanup();
});
function temp(): string {
  const d = tempDir(); // mkdtemp: mode 0700, as deploy.sh's own mktemp -d
  dirs.push(d);
  return d.dir;
}
function run(cmd: string[], cwd: string, env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...ENV, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}
function ok(cmd: string[], cwd: string, env: Record<string, string> = {}): string {
  const r = run(cmd, cwd, env);
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out;
}

/** A repository with the paths a release takes, an executable, and files a release must leave out. Returns its tree. */
function fixture(): { repo: string; tree: string } {
  const repo = temp();
  const files: Record<string, string> = {
    "package.json": '{ "name": "fixture", "private": true }\n',
    "bun.lock": "{}\n",
    "tsconfig.base.json": "{}\n",
    "packages/config/src/index.ts": "export {};\n",
    "services/box/package.json": "{}\n",
    "services/box/src/main.ts": "export {};\n",
    // the box's README, export-ignored as in the repository (.gitattributes): the release still carries it
    "services/box/README.md": "# the box\n",
    ".gitattributes": "services/box/README.md export-ignore\n",
    "infra/box/sagitta-ely-box.service": "[Unit]\n",
    "app/public/c/sagitta.png": "png\n",
    "app/src/not-shipped.ts": "export {};\n",
    "scripts/staging/safe.ts": "export {};\n",
    "docs/not-shipped.md": "not in a release\n",
    ".env": "NOT_SHIPPED=1\n",
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
  copyFileSync(DEPLOY, join(repo, "infra/box/deploy.sh"));
  chmodSync(join(repo, "infra/box/deploy.sh"), 0o755);
  ok(["git", "init", "-q"], repo);
  ok(["git", "add", "-A"], repo);
  return { repo, tree: ok(["git", "write-tree"], repo) };
}

/** Every path under `root` (itself included) with its permission bits; symlinks are skipped. */
function modes(root: string): Map<string, { dir: boolean; mode: number }> {
  const out = new Map<string, { dir: boolean; mode: number }>();
  const walk = (p: string) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    out.set(relative(root, p) || ".", { dir: st.isDirectory(), mode: st.mode & 0o777 });
    if (st.isDirectory()) for (const name of readdirSync(p)) walk(join(p, name));
  };
  walk(root);
  return out;
}

describe("deploy.sh stage", () => {
  test("a release is open to the service user whatever the umask, and holds only what the box runs", () => {
    const { repo, tree } = fixture();
    const stage = temp();
    ok(["bash", "-c", 'umask 077 && exec bash "$0" stage "$1" "$2" ely-keeper', DEPLOY, stage, tree], repo);
    const found = modes(stage);
    expect(found.get(".")).toEqual({ dir: true, mode: 0o755 });
    for (const [path, m] of found) {
      const want = m.dir || path === "infra/box/deploy.sh" ? 0o755 : 0o644;
      expect(`${path} ${m.mode.toString(8)}`).toBe(`${path} ${want.toString(8)}`);
    }
    expect(readFileSync(join(stage, "REVISION"), "utf8").trim()).toBe(ok(["git", "rev-parse", "--short=12", tree], repo));
    expect(existsSync(join(stage, "services/box/src/main.ts"))).toBe(true);
    // every unit's Documentation= names it, though git archive leaves export-ignored files out
    expect(readFileSync(join(stage, "services/box/README.md"), "utf8")).toBe("# the box\n");
    expect(existsSync(join(stage, "app/public/c/sagitta.png"))).toBe(true);
    // no staging tools ride along any more (the feed mirror is gone), and nothing else of the repository
    for (const p of ["app/src", ".env", "docs", "scripts"]) expect(existsSync(join(stage, p)), p).toBe(false);
  });

  test("an ely-production stage takes app/dist as site/ only after check-build; the other targets' stages never do", () => {
    const { repo, tree } = fixture();
    const check = (name: string, code: number) => {
      const f = join(temp(), name);
      writeFileSync(f, `#!/bin/sh\necho "${name}: $1 $2" >&2\nexit ${code}\n`);
      chmodSync(f, 0o755);
      return f;
    };
    const bare = temp();
    const none = run(["bash", DEPLOY, "stage", bare, tree, "ely-production"], repo, { SAGITTA_CHECK_BUILD: check("never", 1) });
    expect(none.code, none.err).toBe(0);
    expect(none.out).toContain("deploy: no app build (app/dist), so this release carries only the landing page");
    mkdirSync(join(repo, "app/dist"), { recursive: true });
    writeFileSync(join(repo, "app/dist/index.html"), "<!doctype html>\n");
    const shipped = run(["bash", DEPLOY, "stage", temp(), tree, "ely-production"], repo, { SAGITTA_CHECK_BUILD: check("check-ok", 0) });
    expect(shipped.code, shipped.err).toBe(0);
    expect(shipped.out).toContain("ships the app build");
    const refused = run(["bash", DEPLOY, "stage", temp(), tree, "ely-production"], repo, { SAGITTA_CHECK_BUILD: check("check-fails", 1) });
    expect(refused.code).toBe(1);
    // once the Elysium mainnet record is deployed, a release without the site is refused (it would take the site down)
    mkdirSync(join(repo, "packages/config/src/deployments"), { recursive: true });
    writeFileSync(join(repo, "packages/config/src/deployments/99901.json"), '{ "chainId": 99901, "status": "deployed" }\n');
    ok(["git", "add", "-A", "packages"], repo);
    const liveTree = ok(["git", "write-tree"], repo);
    const noDist = temp();
    ok(["mv", join(repo, "app/dist"), join(noDist, "dist")], repo);
    const live = run(["bash", DEPLOY, "stage", temp(), liveTree, "ely-production"], repo);
    expect(live.code).toBe(1);
    expect(live.err).toContain("the mainnet record is deployed: build the site from this commit first");
    ok(["mv", join(noDist, "dist"), join(repo, "app/dist")], repo);
    for (const target of TARGETS.filter((t) => t !== "ely-production")) {
      const other = temp();
      const r = run(["bash", DEPLOY, "stage", other, tree, target], repo, { SAGITTA_CHECK_BUILD: check("never", 1) });
      expect(r.code, `${target}: ${r.err}`).toBe(0);
      expect(existsSync(join(other, "site")), target).toBe(false);
    }
  });

  test("refuses a directory that is not empty or an unknown target, and prints the usage", () => {
    const { repo, tree } = fixture();
    const stage = temp();
    writeFileSync(join(stage, "leftover"), "x");
    expect(run(["bash", DEPLOY, "stage", stage, tree], repo).err).toContain("is not empty");
    for (const t of ["production", "staging", "keeper", "sol-production"]) {
      const r = run(["bash", DEPLOY, "stage", temp(), tree, t], repo);
      expect(r.code, t).toBe(64);
      expect(r.err, t).toContain(`unknown target ${t}`);
    }
    const help = run(["bash", DEPLOY, "--help"], repo);
    expect(help.code).toBe(64);
    expect(help.err).toContain("infra/box/deploy.sh stage <dir> [<tree-ish>] [<target>]");
  });
});

describe("deploy.sh check-unit and the names it may touch", () => {
  test("only a sagitta-ely unit passes; the Robinhood Chain and Solana lines' units never do", () => {
    const { repo } = fixture();
    for (const u of ["sagitta-ely-box", "sagitta-ely-keeper.service", "sagitta-ely-signer", "sagitta-ely-signer-staging.service"]) expect(run(["bash", DEPLOY, "check-unit", u], repo).code, u).toBe(0);
    for (const u of ["sagitta-box", "sagitta-keeper", "sagitta-box-staging", "sagitta-sol-box", "sagitta-sol-signer", "cloudflared", "sagitta-elysium"]) expect(run(["bash", DEPLOY, "check-unit", u], repo).code, u).toBe(1);
  });

  test("the tunnel is refused, and nothing reaches a box", () => {
    const { repo } = fixture();
    const r = run(["bash", DEPLOY, "tunnel"], repo);
    expect(r.code).toBe(1);
    expect(r.err).toContain("the public hosts move to the Elysium units at launch, with the owner");
  });
});

// The commands that reach a box, run against a fake `ssh` first on PATH that records each call's argv and stdin.
describe("deploy.sh against a recording ssh", () => {
  const DOTENV = [
    "DIGITAL_OCEAN_IP=203.0.113.7",
    "KEEPER_BOX_HOST=sagitta-keeper.tail0000.ts.net",
    // the Solana line's plain names: never sent to an Elysium box
    "TELEGRAM_BOT_TOKEN=123456:solana-bot-token-xxxxxxxxxxxxxxxxxxxxx",
    "HC_PING_KEEPER=11111111-1111-1111-1111-111111111111",
    "KEEPER_ADDRESS=0x00000000000000000000000000000000000000aa",
    "R2_ACCESS_KEY_ID=solana-r2-key-id",
    "KEEPER_MIN_BALANCE_ETH=0.01",
    // this line's own
    "ELYSIUM_TELEGRAM_BOT_TOKEN=654321:elysium-bot-token-xxxxxxxxxxxxxxxxxxxx",
    "ELYSIUM_TELEGRAM_OPS_CHAT_ID=-1002",
    "ELYSIUM_HC_PING_KEEPER=22222222-2222-2222-2222-222222222222",
    "ELYSIUM_KEEPER_MIN_BALANCE_ETH=0.25",
    "ELYSIUM_KEEPER_ADDRESS=0x00000000000000000000000000000000000000e1",
    "ELYSIUM_KEEPER_BOX_ADDRESS=0x00000000000000000000000000000000000000e2",
    "ELYSIUM_STAGING_KEEPER_ADDRESS=0x00000000000000000000000000000000000000e3",
    "ELYSIUM_STAGING_KEEPER_BOX_ADDRESS=0x00000000000000000000000000000000000000e4",
    "ELYSIUM_STAGING_KEEPER_BOX_HC_PING_KEEPER=88888888-8888-8888-8888-888888888888",
    "ELYSIUM_STAGING_KEEPER_BOX_HC_PING_SIGNER=99999999-9999-9999-9999-999999999999",
    "ELYSIUM_KEEPER_BOX_HC_PING_KEEPER=33333333-3333-3333-3333-333333333333",
    "ELYSIUM_KEEPER_BOX_RPC_URL=https://keeper-box.provider.example/key-of-the-keeper-box",
    "ELYSIUM_RPC_URL=https://api-box.provider.example/key-of-the-api-box",
    "ELYSIUM_TESTNET_RPC_URL=https://testnet.provider.example/key",
    "ELYSIUM_SIGNER_SET=0x00000000000000000000000000000000000000f1",
    "ELYSIUM_STAGING_SIGNER_SET=0x00000000000000000000000000000000000000f2",
    "ELYSIUM_STAGING_TELEGRAM_BOT_TOKEN=999999:staging-bot-token-xxxxxxxxxxxxxxxxxx",
    "ELYSIUM_STAGING_HC_PING_KEEPER=44444444-4444-4444-4444-444444444444",
    "ELYSIUM_SIGNER_HC_PING_SIGNER=55555555-5555-5555-5555-555555555555",
    "ELYSIUM_SIGNER_API_HC_PING_SIGNER=66666666-6666-6666-6666-666666666666",
    "ELYSIUM_STAGING_SIGNER_HC_PING_SIGNER=77777777-7777-7777-7777-777777777777",
    "ELYSIUM_SIGNER_WALK_RPS=12",
    "ELYSIUM_SIGNER_API_WALK_RPS=4",
    "ELYSIUM_STAGING_SIGNER_WALK_RPS=2",
    "ELYSIUM_STAGING_KEEPER_BOX_SIGNER_WALK_RPS=3",
    "ELYSIUM_SIGNER_ISSUER_READ=shadow",
    "ELYSIUM_SIGNER_API_ISSUER_READ=mint",
    "ELYSIUM_STAGING_SIGNER_ISSUER_READ=issuer",
    "ELYSIUM_SIGNER_MINT_WALK_MINTS=SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb",
    "ELYSIUM_SIGNER_API_MINT_WALK_MINTS=TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo",
    "ELYSIUM_STAGING_KEEPER_BOX_SIGNER_MINT_WALK_MINTS=SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb,TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo",
    "JUPITER_API_KEY=shared-jupiter-key",
    "HELIUS_API_KEY=shared-helius-key",
    "ELYSIUM_RH_RPC_URL=https://rh.provider.example/key-of-robinhood-chain",
    "ELYSIUM_RH_ARCHIVE_RPC_URL=https://rh-archive.provider.example/archive-key",
    "ELYSIUM_RH_RPC_API_KEY=rh-header-key-of-the-provider",
    "KEEPER_PRIVATE_KEY=0xmust-never-leave-the-mac-or-reach-a-box",
    "CLOUDFLARE_API_TOKEN=api-token-stays-on-the-mac",
    "",
  ].join("\n");
  const VALUES = ["solana-bot-token", "elysium-bot-token", "staging-bot-token", "key-of-the-keeper-box", "key-of-the-api-box", "shared-jupiter-key", "must-never-leave", "api-token-stays", "rh-header-key-of-the-provider"];

  function setup(env = DOTENV) {
    const repo = temp();
    mkdirSync(join(repo, "infra/box"), { recursive: true });
    ok(["git", "init", "-q"], repo);
    const bin = temp();
    const calls = temp();
    writeFileSync(join(bin, "ssh"), `#!/usr/bin/env bash\nn=$(ls "${calls}" | wc -l | tr -d ' ')\nprintf '%s\\n' "$@" > "${calls}/$n.argv"\ncat > "${calls}/$n.stdin"\nexit "\${FAKE_SSH_EXIT:-0}"\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    const envFile = join(repo, "stand-in.env");
    writeFileSync(envFile, env);
    const go = (args: string[], extra: Record<string, string> = {}) => {
      const r = Bun.spawnSync(["bash", DEPLOY, ...args], { cwd: repo, env: { ...ENV, HOME: process.env.HOME ?? "/tmp", PATH: `${bin}:${process.env.PATH}`, SAGITTA_ENV_FILE: envFile, ...extra }, stdout: "pipe", stderr: "pipe" });
      const recorded = readdirSync(calls)
        .filter((f) => f.endsWith(".argv"))
        .sort((a, b) => Number.parseInt(a) - Number.parseInt(b))
        .map((f) => ({ argv: readFileSync(join(calls, f), "utf8"), stdin: readFileSync(join(calls, f.replace(".argv", ".stdin")), "utf8") }));
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), calls: recorded };
    };
    return { go, repo };
  }
  const sent = (r: { calls: { stdin: string }[] }) => Object.fromEntries(r.calls[0]!.stdin.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

  test("env ely-production: the box's names from ELYSIUM_<NAME>, its own settings as they are, the standby beside a keeper box", () => {
    const r = setup().go(["env", "ely-production"]);
    expect(r.code, r.err).toBe(0);
    const s = sent(r);
    expect(s.TELEGRAM_BOT_TOKEN).toBe("654321:elysium-bot-token-xxxxxxxxxxxxxxxxxxxx");
    expect(s.HC_PING_KEEPER).toBe("22222222-2222-2222-2222-222222222222");
    expect(s.KEEPER_MIN_BALANCE_ETH).toBe("0.25");
    expect(s.KEEPER_ADDRESS).toBe("0x00000000000000000000000000000000000000e1");
    expect(s.ELYSIUM_RPC_URL).toContain("key-of-the-api-box");
    expect(s.JUPITER_API_KEY).toBe("shared-jupiter-key");
    expect(s.HELIUS_API_KEY).toBe("shared-helius-key");
    expect(s.ELYSIUM_SIGNER_SET).toBe("0x00000000000000000000000000000000000000f1");
    expect([s.BOX_NETWORK, s.BOX_PORT, s.ELYSIUM_SIGNER_SOCKET, s.KEEPER_ROLE, s.KEEPER_PEER_ADDRESS]).toEqual(["mainnet", "8793", "/run/sagitta-ely-signer/signer.sock", "standby", "0x00000000000000000000000000000000000000e2"]);
    // this line's own backup prefix, never the Robinhood Chain box's box/; .env's ELYSIUM_R2_PREFIX, written after it, wins
    expect(s.R2_PREFIX).toBe("ely-box/");
    expect(sent(setup(`${DOTENV}ELYSIUM_R2_PREFIX=elsewhere/\n`).go(["env", "ely-production"])).R2_PREFIX).toBe("elsewhere/");
    // never the Solana line's plain values, a key, a Mac-only token, staging's or the keeper box's
    const text = r.calls[0]!.stdin;
    for (const v of ["solana-bot-token", "solana-r2-key-id", "0.01\n", "must-never-leave", "api-token-stays", "staging-bot-token", "key-of-the-keeper-box"]) expect(text, v).not.toContain(v);
    expect(r.calls[0]!.argv).toContain("/etc/sagitta-ely/box.env.next");
    for (const v of VALUES) {
      expect(r.calls[0]!.argv).not.toContain(v);
      expect(r.out + r.err).not.toContain(v);
    }
  });

  test("env ely-keeper: the keeper subset, its own provider key, checks and backups, the API box's keeper as its peer", () => {
    const r = setup().go(["env", "ely-keeper"]);
    expect(r.code, r.err).toBe(0);
    const s = sent(r);
    expect(s.HC_PING_KEEPER).toBe("33333333-3333-3333-3333-333333333333");
    expect(s.ELYSIUM_RPC_URL).toContain("key-of-the-keeper-box");
    expect([s.KEEPER_PEER_ADDRESS, s.BOX_ROLE, s.KEEPER_ROLE, s.BOX_PORT, s.R2_PREFIX, s.BOX_TRUST_CLOUDFLARE]).toEqual(["0x00000000000000000000000000000000000000e1", "keeper", "primary", "8795", "ely-keeper/", "0"]);
    expect(s.KEEPER_ADDRESS).toBeUndefined();
    expect(s.SITE_HOSTS).toBeUndefined();
    expect(r.calls[0]!.argv).toContain("/etc/sagitta-ely-keeper/box.env.next");
    // over Tailscale: the keeper box's host
    expect(r.calls[0]!.argv).toContain("deploy@sagitta-keeper.tail0000.ts.net");
  });

  test("the keeper box and its signer read Elysium through their own key, else the API box's: never the public endpoint alone while a key is in .env", () => {
    // the owner's one key, as owner checklist item 7 asks for it: ELYSIUM_RPC_URL only
    const one = DOTENV.replace(/^ELYSIUM_KEEPER_BOX_RPC_URL=.*\n/m, "");
    for (const target of ["ely-keeper", "ely-signer"]) {
      const r = setup(one).go(["env", target]);
      expect(r.code, r.err).toBe(0);
      expect(sent(r).ELYSIUM_RPC_URL, target).toContain("key-of-the-api-box");
      expect(r.err, target).toContain("no ELYSIUM_KEEPER_BOX_RPC_URL: the keeper box reads Elysium through ELYSIUM_RPC_URL, the API box's provider key, so the two boxes share its limits");
      expect(r.out + r.err, target).not.toContain("key-of-the-api-box");
    }
    // its own key: no note, and the API box's is never sent to it
    const own = setup().go(["env", "ely-keeper"]);
    expect(own.err).not.toContain("ELYSIUM_KEEPER_BOX_RPC_URL");
    expect(own.calls[0]!.stdin).not.toContain("key-of-the-api-box");
    // no key at all: said, for each box
    const none = one.replace(/^ELYSIUM_RPC_URL=.*\n/m, "");
    const keeper = setup(none).go(["env", "ely-keeper"]);
    expect(keeper.code, keeper.err).toBe(0);
    expect(sent(keeper).ELYSIUM_RPC_URL).toBeUndefined();
    expect(keeper.err).toContain("no Elysium provider key (ELYSIUM_KEEPER_BOX_RPC_URL or ELYSIUM_RPC_URL): the keeper box reads Elysium from Kinetiq's public endpoint alone");
    expect(setup(none).go(["env", "ely-production"]).err).toContain("no ELYSIUM_RPC_URL: the API box reads Elysium from Kinetiq's public endpoint alone");
    expect(setup().go(["env", "ely-production"]).err).not.toContain("public endpoint alone");
  });

  test("env ely-staging: every value from ELYSIUM_STAGING_<NAME>, the testnet's endpoint, its own relay deployment and socket", () => {
    const r = setup().go(["env", "ely-staging"]);
    expect(r.code, r.err).toBe(0);
    const s = sent(r);
    expect(s.TELEGRAM_BOT_TOKEN).toBe("999999:staging-bot-token-xxxxxxxxxxxxxxxxxx");
    expect(s.HC_PING_KEEPER).toBe("44444444-4444-4444-4444-444444444444");
    expect(s.ELYSIUM_SIGNER_SET).toBe("0x00000000000000000000000000000000000000f2");
    expect(s.ELYSIUM_TESTNET_RPC_URL).toContain("testnet.provider.example");
    expect([s.BOX_NETWORK, s.BOX_PORT, s.KEEPER_ENABLED, s.DRY_RUN, s.ELYSIUM_SIGNER_SOCKET]).toEqual(["testnet", "8794", "1", "1", "/run/sagitta-ely-signer-staging/signer.sock"]);
    // under this line's prefix (its network, testnet, sets it apart from mainnet's)
    expect(s.R2_PREFIX).toBe("ely-box/");
    expect(s.ELYSIUM_RPC_URL).toBeUndefined();
    expect(s.KEEPER_MIN_BALANCE_ETH).toBeUndefined();
    expect(r.calls[0]!.argv).toContain("/etc/sagitta-ely-staging/box.env.next");
    // beside staging's keeper box it is the standby, that box's keeper its peer; alone, the primary with no peer
    expect([s.KEEPER_ROLE, s.KEEPER_PEER_ADDRESS]).toEqual(["standby", "0x00000000000000000000000000000000000000e4"]);
    const alone = sent(setup(DOTENV.replace(/^ELYSIUM_STAGING_KEEPER_BOX_ADDRESS=.*\n/m, "")).go(["env", "ely-staging"]));
    expect([alone.KEEPER_ROLE, alone.KEEPER_PEER_ADDRESS]).toEqual(["primary", undefined]);
    const live = setup(`${DOTENV}ELYSIUM_STAGING_DRY_RUN=0\n`).go(["env", "ely-staging"]);
    expect(sent(live).DRY_RUN).toBe("0");
    expect(setup(`${DOTENV}ELYSIUM_STAGING_DRY_RUN=yes\n`).go(["env", "ely-staging"]).code).toBe(1);
    // staging's site sessions: its own Turnstile secret, from the name .env.example lists, never mainnet's
    expect(s.TURNSTILE_SECRET_KEY).toBeUndefined();
    const widgets = `${DOTENV}ELYSIUM_TURNSTILE_SECRET_KEY=0x4AAAAAAA-production-widget\n`;
    expect(sent(setup(widgets).go(["env", "ely-staging"])).TURNSTILE_SECRET_KEY).toBeUndefined();
    expect(sent(setup(`${widgets}ELYSIUM_STAGING_TURNSTILE_SECRET_KEY=0x4AAAAAAA-staging-widget\n`).go(["env", "ely-staging"])).TURNSTILE_SECRET_KEY).toBe("0x4AAAAAAA-staging-widget");
    expect(readFileSync(join(INFRA, "..", "..", ".env.example"), "utf8")).toMatch(/^ELYSIUM_STAGING_TURNSTILE_SECRET_KEY=$/m);
  });

  test("env ely-staging-keeper: staging's values without the API's, its own checks, the testnet's endpoint, the API box staging's keeper as its peer", () => {
    const r = setup().go(["env", "ely-staging-keeper"]);
    expect(r.code, r.err).toBe(0);
    const s = sent(r);
    expect(s.TELEGRAM_BOT_TOKEN).toBe("999999:staging-bot-token-xxxxxxxxxxxxxxxxxx");
    // its own check, never the API box staging's
    expect(s.HC_PING_KEEPER).toBe("88888888-8888-8888-8888-888888888888");
    expect(s.ELYSIUM_SIGNER_SET).toBe("0x00000000000000000000000000000000000000f2");
    expect(s.ELYSIUM_TESTNET_RPC_URL).toContain("testnet.provider.example");
    expect([s.KEEPER_PEER_ADDRESS, s.BOX_NETWORK, s.BOX_ROLE, s.KEEPER_ROLE, s.BOX_PORT, s.BOX_TRUST_CLOUDFLARE, s.R2_PREFIX, s.DRY_RUN, s.ELYSIUM_SIGNER_SOCKET]).toEqual([
      "0x00000000000000000000000000000000000000e3",
      "testnet",
      "keeper",
      "primary",
      "8796",
      "0",
      "ely-keeper/",
      "1",
      "/run/sagitta-ely-signer-staging/signer.sock",
    ]);
    for (const n of ["ELYSIUM_RPC_URL", "SITE_HOSTS", "LISTINGS_ENABLED", "KEEPER_ADDRESS", "HC_PING_INDEXER"]) expect(s[n], n).toBeUndefined();
    for (const v of ["elysium-bot-token", "solana-bot-token", "key-of-the-keeper-box", "key-of-the-api-box"]) expect(r.calls[0]!.stdin, v).not.toContain(v);
    expect(r.calls[0]!.argv).toContain("/etc/sagitta-ely-staging-keeper/box.env.next");
    // over Tailscale: the keeper box's host
    expect(r.calls[0]!.argv).toContain("deploy@sagitta-keeper.tail0000.ts.net");
  });

  test("env: Robinhood Chain as a memecoin origin, its endpoint, archive and header key as they are, to every signer and box target, staging's too", () => {
    for (const target of ["ely-production", "ely-keeper", "ely-staging", "ely-staging-keeper", "ely-signer", "ely-signer-api", "ely-signer-staging", "ely-signer-staging-keeper"]) {
      const r = setup().go(["env", target]);
      expect(r.code, `${target}: ${r.err}`).toBe(0);
      const s = sent(r);
      expect(s.ELYSIUM_RH_RPC_URL, target).toBe("https://rh.provider.example/key-of-robinhood-chain");
      expect(s.ELYSIUM_RH_ARCHIVE_RPC_URL, target).toBe("https://rh-archive.provider.example/archive-key");
      // the provider's header key goes wherever its endpoint goes, only on stdin: never in argv or the output
      expect(s.ELYSIUM_RH_RPC_API_KEY, target).toBe("rh-header-key-of-the-provider");
      expect(r.calls[0]!.argv + r.out + r.err, target).not.toContain("rh-header-key-of-the-provider");
      // the Robinhood Chain line's own names never reach this line's units
      expect(s.RH_PUBLIC_RPC_URL, target).toBeUndefined();
    }
    // unset in .env: no line at all (the box falls back to the official endpoint, and has no archive)
    const bare = DOTENV.split("\n").filter((l) => !l.startsWith("ELYSIUM_RH_")).join("\n");
    for (const target of ["ely-keeper", "ely-signer", "ely-staging"]) {
      const s = sent(setup(bare).go(["env", target]));
      expect([s.ELYSIUM_RH_RPC_URL, s.ELYSIUM_RH_ARCHIVE_RPC_URL, s.ELYSIUM_RH_RPC_API_KEY], target).toEqual([undefined, undefined, undefined]);
    }
  }, 60_000);

  test("env for each signer: its own box's keeper as its only poster, its role, its own check and socket; refused without the poster", () => {
    const want = {
      "ely-signer": { posters: "0x00000000000000000000000000000000000000e2", role: "primary", check: "5555", walk: "12", read: "shadow", mints: "SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb", rpc: "key-of-the-keeper-box", net: "mainnet", socket: "/run/sagitta-ely-signer/signer.sock", file: "/etc/sagitta-ely-signer/signer.env.next", host: "sagitta-keeper.tail0000.ts.net" },
      "ely-signer-api": { posters: "0x00000000000000000000000000000000000000e1", role: "standby", check: "6666", walk: "4", read: "mint", mints: "TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo", rpc: "key-of-the-api-box", net: "mainnet", socket: "/run/sagitta-ely-signer/signer.sock", file: "/etc/sagitta-ely-signer/signer.env.next", host: "203.0.113.7" },
      // the standby beside staging's keeper box (ELYSIUM_STAGING_KEEPER_BOX_ADDRESS is set); alone it is the primary (below)
      "ely-signer-staging": { posters: "0x00000000000000000000000000000000000000e3", role: "standby", check: "7777", walk: "2", read: "issuer", mints: undefined, rpc: null, net: "testnet", socket: "/run/sagitta-ely-signer-staging/signer.sock", file: "/etc/sagitta-ely-signer-staging/signer.env.next", host: "203.0.113.7" },
      "ely-signer-staging-keeper": { posters: "0x00000000000000000000000000000000000000e4", role: "primary", check: "9999", walk: "3", read: undefined, mints: "SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb,TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo", rpc: null, net: "testnet", socket: "/run/sagitta-ely-signer-staging/signer.sock", file: "/etc/sagitta-ely-signer-staging/signer.env.next", host: "sagitta-keeper.tail0000.ts.net" },
    } as const;
    for (const [target, w] of Object.entries(want)) {
      const r = setup().go(["env", target]);
      expect(r.code, `${target}: ${r.err}`).toBe(0);
      const s = sent(r);
      expect([s.ELYSIUM_SIGNER_POSTERS, s.ELYSIUM_SIGNER_ROLE, s.BOX_NETWORK, s.ELYSIUM_SIGNER_SOCKET], target).toEqual([w.posters, w.role, w.net, w.socket]);
      expect(s.ELYSIUM_HC_PING_SIGNER?.startsWith(w.check), target).toBe(true);
      // its own walker's rate, from its own name: never another box's
      expect(s.ELYSIUM_SIGNER_WALK_RPS, target).toBe(w.walk);
      // its own read of the issuers' actions, from its own name (unset: the mint walk, its default)
      expect(s.ELYSIUM_SIGNER_ISSUER_READ, target).toBe(w.read);
      // and the mints it reads by the mint walk whatever that says, from its own name
      expect(s.ELYSIUM_SIGNER_MINT_WALK_MINTS, target).toBe(w.mints);
      if (w.rpc) expect(s.ELYSIUM_RPC_URL, target).toContain(w.rpc);
      else expect(s.ELYSIUM_TESTNET_RPC_URL, target).toContain("testnet.provider.example");
      expect(s.JUPITER_API_KEY, target).toBe("shared-jupiter-key");
      // the paid Helius key: the mainnet signers only, never staging's (owner, 2026-11-30)
      expect(s.HELIUS_API_KEY, target).toBe(w.net === "mainnet" ? "shared-helius-key" : undefined);
      expect(s.KEEPER_PRIVATE_KEY, target).toBeUndefined();
      expect(r.calls[0]!.argv, target).toContain(w.file);
      expect(r.calls[0]!.argv, target).toContain(`deploy@${w.host}`);
    }
    const alone = sent(setup(DOTENV.replace(/^ELYSIUM_STAGING_KEEPER_BOX_ADDRESS=.*\n/m, "")).go(["env", "ely-signer-staging"]));
    expect(alone.ELYSIUM_SIGNER_ROLE).toBe("primary");
    // staging's boxes and signers read Solana without the paid key, or with a Helius key of staging's own when one is set
    for (const target of ["ely-staging", "ely-staging-keeper", "ely-signer-staging", "ely-signer-staging-keeper"]) {
      expect(sent(setup().go(["env", target])).HELIUS_API_KEY, target).toBeUndefined();
      expect(sent(setup(`${DOTENV}ELYSIUM_STAGING_HELIUS_API_KEY=staging-helius-key\n`).go(["env", target])).HELIUS_API_KEY, target).toBe("staging-helius-key");
    }
    const bare = DOTENV.split("\n").filter((l) => !/^ELYSIUM_(KEEPER_ADDRESS|KEEPER_BOX_ADDRESS|STAGING_KEEPER_ADDRESS|STAGING_KEEPER_BOX_ADDRESS)=/.test(l)).join("\n");
    for (const target of ["ely-signer", "ely-signer-api", "ely-signer-staging", "ely-keeper", "ely-signer-staging-keeper", "ely-staging-keeper"]) {
      const r = setup(bare).go(["env", target]);
      expect(r.code, target).toBe(1);
      expect(r.calls, target).toHaveLength(0);
    }
  }, 60_000);

  test("keys: the keeper keys as KEEPER_PRIVATE_KEY lines, the signer's and the sentinel's as hex, made on the box, never printed", () => {
    for (const [target, want] of [
      ["ely-production", ["genkey /etc/sagitta-ely/keeper.env KEEPER_PRIVATE_KEY"]],
      ["ely-staging", ["genkey /etc/sagitta-ely-staging/keeper.env KEEPER_PRIVATE_KEY"]],
      ["ely-keeper", ["genkey /etc/sagitta-ely-keeper/keeper.env KEEPER_PRIVATE_KEY", "genhex /etc/sagitta-ely-keeper/sentinel.key"]],
      ["ely-signer", ["genhex /etc/sagitta-ely-signer/signer.key"]],
      ["ely-signer-api", ["genhex /etc/sagitta-ely-signer/signer.key"]],
      ["ely-signer-staging", ["genhex /etc/sagitta-ely-signer-staging/signer.key"]],
      ["ely-staging-keeper", ["genkey /etc/sagitta-ely-staging-keeper/keeper.env KEEPER_PRIVATE_KEY", "genhex /etc/sagitta-ely-staging-keeper/sentinel.key"]],
      ["ely-signer-staging-keeper", ["genhex /etc/sagitta-ely-signer-staging/signer.key"]],
    ] as const) {
      const r = setup().go(["keys", target]);
      expect(r.code, `${target}: ${r.err}`).toBe(0);
      const script = r.calls[0]!.stdin;
      for (const line of want) expect(script, target).toContain(line);
      expect(script, target).toContain("openssl rand -hex 32");
      expect(script, target).toContain("chmod 0600");
      // the addresses are derived in the current release, else the one the target's first deploy installed before it
      // stopped at this missing key (keysrelease): keys never waits for a deploy that waits for keys
      expect(script, target).toContain('cd "$rel/services/box"');
      expect(script, target).toMatch(/^rel=\$\(keysrelease \/opt\/sagitta-ely[a-z-]*\) \|\|/m);
      expect(script, target).not.toContain("current/services/box/node_modules/viem ] || {");
    }
  }, 60_000);

  test("keysrelease: the current release, else the newest release with its dependencies installed, else none", () => {
    const script = readFileSync(DEPLOY, "utf8");
    const fn = /^keysrelease\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)![0];
    const base = temp();
    const lookup = () => run(["bash", "-c", `${fn}\nkeysrelease "$1"`, "keysrelease", base], base);
    const release = (rev: string, installed: boolean, mtime: number) => {
      const dir = join(base, "releases", rev);
      mkdirSync(join(dir, "services", "box", installed ? "node_modules/viem" : "src"), { recursive: true });
      utimesSync(dir, mtime, mtime);
      return dir;
    };
    // no release yet (a target never deployed): none, so keys says to run the deploy first
    expect(lookup().code).toBe(1);
    // a first deploy that stopped at a missing key: its release is installed though `current` never switched
    const first = release("aaaaaaaaaaaa", true, 1_000);
    expect(lookup()).toEqual({ code: 0, out: first, err: "" });
    // a newer release whose install did not get as far is passed over; a newer installed one is taken
    release("bbbbbbbbbbbb", false, 2_000);
    expect(lookup().out).toBe(first);
    const second = release("cccccccccccc", true, 3_000);
    expect(lookup().out).toBe(second);
    // once a deploy has switched `current`, the current release
    symlinkSync("releases/aaaaaaaaaaaa", join(base, "current"));
    expect(lookup().out).toBe(join(base, "current"));
  });

  test("a first deploy installs its release before it checks the env file and the keys, and switches current only after them", () => {
    const { go, repo } = setup();
    for (const [path, body] of Object.entries({ "package.json": "{}\n", "bun.lock": "{}\n", "tsconfig.base.json": "{}\n", "packages/config/x.ts": "\n", "services/box/src/main.ts": "\n", "infra/box/x.service": "\n" })) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), body);
    }
    ok(["git", "add", "-A"], repo);
    ok(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"], repo);
    for (const [target, key] of [
      ["ely-keeper", "sudo test -f /etc/sagitta-ely-keeper/sentinel.key"],
      ["ely-signer", "sudo test -f /etc/sagitta-ely-signer/signer.key"],
      ["ely-signer-staging-keeper", "sudo test -f /etc/sagitta-ely-signer-staging/signer.key"],
    ] as const) {
      const r = go(["--dry-run", target], { DEPLOY_UNMERGED: "1" });
      expect(r.code, `${target}: ${r.err}`).toBe(0);
      const at = (s: string) => {
        const i = r.out.indexOf(s);
        expect(i, `${target}: ${s}`).toBeGreaterThan(-1);
        return i;
      };
      const install = at("bun install --production");
      const env = at("sudo test -f /etc/");
      const keyCheck = at(key);
      const swap = at("mv -T ");
      expect(install < env && env < keyCheck && keyCheck < swap, target).toBe(true);
      // a signer's environment is checked as a signer's, a box's as a box's
      const signer = target !== "ely-keeper";
      expect(r.out.includes("src/cli.ts check-config --signer)"), target).toBe(signer);
      expect(r.out.includes("src/cli.ts check-config)"), target).toBe(!signer);
    }
  }, 60_000);

  test("keys: the address snippet reads both key formats and gives the key's address", async () => {
    const script = readFileSync(DEPLOY, "utf8");
    const snippet = /bun -e '\n([\s\S]*?)'\n\}/.exec(script)![1]!;
    const key = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    for (const line of [`KEEPER_PRIVATE_KEY=${key}`, key, key.slice(2)]) {
      const p = Bun.spawn(["bun", "-e", snippet], { cwd: join(import.meta.dir, ".."), stdin: new Response(`${line}\n`), stdout: "pipe", stderr: "pipe" });
      expect((await new Response(p.stdout).text()).trim(), line.slice(0, 20)).toBe(privateKeyToAddress(key));
      expect(await p.exited).toBe(0);
    }
    const bad = Bun.spawn(["bun", "-e", snippet], { cwd: join(import.meta.dir, ".."), stdin: new Response("not a key\n"), stdout: "pipe", stderr: "pipe" });
    expect(await bad.exited).toBe(1);
  });

  test("--dry-run reaches no box: scripts shown, secrets only as a byte count", () => {
    const { go } = setup();
    for (const args of [["env", "ely-production", "--dry-run"], ["--dry-run", "keys", "ely-signer"], ["coming-soon", "status", "--dry-run"], ["listings", "pull", "keeper", "x.safe.json", "a".repeat(64), "--dry-run"]]) {
      const r = go(args);
      expect(r.code, `${args.join(" ")}: ${r.err}`).toBe(0);
      expect(r.calls, args.join(" ")).toHaveLength(0);
      for (const v of VALUES) expect(r.out + r.err, `${args.join(" ")} ${v}`).not.toContain(v);
    }
    expect(go(["env", "ely-production", "--dry-run"]).out).toMatch(/with \d+ bytes on stdin \(not shown\)/);
    expect(go(["listings", "pull", "keeper", "x.safe.json", "a".repeat(64), "--dry-run"]).out).toContain("/var/lib/sagitta-ely-keeper/listings/x.safe.json");
    expect(go(["listings", "pull", "x.safe.json", "a".repeat(64), "--dry-run"]).out).toContain("/var/lib/sagitta-ely/listings/x.safe.json");
  });

  test("listings pull reads the state directory of the box target the alert names, staging's included", () => {
    const { go } = setup();
    for (const [target, dir] of [
      ["ely-production", "/var/lib/sagitta-ely/"],
      ["ely-keeper", "/var/lib/sagitta-ely-keeper/"],
      ["ely-staging", "/var/lib/sagitta-ely-staging/"],
      ["ely-staging-keeper", "/var/lib/sagitta-ely-staging-keeper/"],
    ] as const) {
      const r = go(["listings", "pull", target, "x.safe.json", "a".repeat(64), "--dry-run"]);
      expect(r.code, `${target}: ${r.err}`).toBe(0);
      expect(r.out, target).toContain(`sudo cat ${dir}listings/x.safe.json`);
    }
    // a signer keeps no listings: not a target listings pull takes, so its name is read as the file and refused
    expect(go(["listings", "pull", "ely-signer", "x.safe.json", "a".repeat(64), "--dry-run"]).code).toBe(64);
    // a pulled file: the signing hint names the target's chain (the stand-in ssh answers an empty file, whose sha256 this is)
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const staging = go(["listings", "pull", "ely-staging-keeper", "s.safe.json", empty]);
    expect(staging.code, staging.err).toBe(0);
    expect(staging.out).toContain("safe.ts batch --chain 99801 --file");
    expect(staging.out).toContain(". ../scripts/staging/env.sh");
    const mainnet = go(["listings", "pull", "m.safe.json", empty]);
    expect(mainnet.out).toContain("safe.ts batch --chain 99901 --file");
  });

  test("an argument a command does not take, or no target at all, stops the run before anything reaches a box", () => {
    const { go } = setup();
    for (const args of [["env"], ["env", "production"], ["keys", "staging"], ["env", "ely-production", "extra"], ["coming-soon", "maybe"], ["rollback", "ely-keeper", "not-a-rev"]]) {
      const r = go(args);
      expect(r.code, args.join(" ")).toBe(64);
      expect(r.calls, args.join(" ")).toHaveLength(0);
    }
  });

  test("nothing a target sends names another line's units, users, directories or ports", () => {
    for (const target of TARGETS) {
      for (const cmd of [["env", target], ["keys", target]]) {
        const r = setup().go(cmd);
        expect(r.code, `${cmd.join(" ")}: ${r.err}`).toBe(0);
        const text = r.calls.map((c) => `${c.argv}\n${c.stdin}`).join("\n");
        for (const other of ["/etc/sagitta/", "/opt/sagitta/", "/var/lib/sagitta/", "sagitta-sol", "sagitta-box.service", "sagitta-keeper.service", "8787", "8788", "8790", "8791", "8792"]) expect(text, `${cmd.join(" ")}: ${other}`).not.toContain(other);
      }
    }
  }, 60_000);

  test("coming-soon rewrites only ely-production's COMING_SOON line, restarts it and waits on its port", () => {
    const r = setup().go(["coming-soon", "on"]);
    expect(r.code, r.err).toBe(0);
    expect(r.calls[0]!.stdin).toContain("/etc/sagitta-ely/box.env");
    expect(r.calls[0]!.stdin).toContain("echo COMING_SOON=1");
    expect(r.calls[0]!.stdin).toContain("sudo systemctl restart sagitta-ely-box");
    expect(r.calls[1]!.stdin).toContain("http://127.0.0.1:8793/health");
  });
});

describe("the units", () => {
  const units = readdirSync(INFRA).filter((f) => f.endsWith(".service"));
  const read = (u: string) => readFileSync(join(INFRA, u), "utf8");
  test("every target's unit exists, and only Elysium units are left in infra/box", () => {
    expect(units.sort()).toEqual(["sagitta-ely-box-staging.service", "sagitta-ely-box.service", "sagitta-ely-keeper.service", "sagitta-ely-signer-staging.service", "sagitta-ely-signer.service", "sagitta-ely-staging-keeper.service"]);
  });

  test("each unit runs as its own user, from its own directories, on its own port", () => {
    const want: Record<string, { user: string; port: string | null }> = {
      "sagitta-ely-box.service": { user: "sagitta-ely", port: "8793" },
      "sagitta-ely-box-staging.service": { user: "sagitta-ely-staging", port: "8794" },
      "sagitta-ely-keeper.service": { user: "sagitta-ely-keeper", port: "8795" },
      "sagitta-ely-signer.service": { user: "sagitta-ely-signer", port: null },
      "sagitta-ely-signer-staging.service": { user: "sagitta-ely-signer-staging", port: null },
      "sagitta-ely-staging-keeper.service": { user: "sagitta-ely-staging-keeper", port: "8796" },
    };
    for (const [u, w] of Object.entries(want)) {
      const t = read(u);
      expect(t, u).toContain(`User=${w.user}\nGroup=${w.user}\n`);
      expect(t, u).toContain(`WorkingDirectory=/opt/${w.user}/current/services/box`);
      expect(t, u).toContain(`StateDirectory=${w.user}\n`);
      expect(t, u).toMatch(new RegExp(`EnvironmentFile=/etc/${w.user}/(box|signer)\\.env`));
      if (w.port) expect(t, u).toContain(`Environment=BOX_PORT=${w.port}`);
      for (const other of ["/etc/sagitta/", "/opt/sagitta/", "sagitta-sol"]) expect(t, `${u}: ${other}`).not.toContain(other);
    }
  });

  test("the keys load as credentials, and each box's keeper joins its own signer's socket group", () => {
    expect(read("sagitta-ely-signer.service")).toContain("LoadCredential=signer.key:/etc/sagitta-ely-signer/signer.key");
    expect(read("sagitta-ely-signer-staging.service")).toContain("LoadCredential=signer.key:/etc/sagitta-ely-signer-staging/signer.key");
    expect(read("sagitta-ely-keeper.service")).toContain("LoadCredential=sentinel.key:/etc/sagitta-ely-keeper/sentinel.key");
    // staging's keeper box holds the staging sentinel, so the watchdog's fires send on staging as on mainnet
    expect(read("sagitta-ely-staging-keeper.service")).toContain("LoadCredential=sentinel.key:/etc/sagitta-ely-staging-keeper/sentinel.key");
    expect(read("sagitta-ely-staging-keeper.service")).toContain("SupplementaryGroups=sagitta-ely-signer-staging\n");
    for (const v of ["Environment=BOX_ROLE=keeper", "Environment=KEEPER_ROLE=primary", "Environment=BOX_TRUST_CLOUDFLARE=0"]) expect(read("sagitta-ely-staging-keeper.service")).toContain(v);
    for (const u of ["sagitta-ely-signer.service", "sagitta-ely-signer-staging.service"]) {
      expect(read(u)).toContain("RuntimeDirectoryMode=0750");
      expect(read(u)).toContain("ExecStart=/usr/local/bin/bun --smol src/signer/main.ts");
    }
    expect(read("sagitta-ely-box.service")).toContain("SupplementaryGroups=sagitta-ely-signer\n");
    expect(read("sagitta-ely-keeper.service")).toContain("SupplementaryGroups=sagitta-ely-signer\n");
    expect(read("sagitta-ely-box-staging.service")).toContain("SupplementaryGroups=sagitta-ely-signer-staging\n");
    // the boxes' keeper keys stay EnvironmentFiles (the box reads KEEPER_PRIVATE_KEY), never a credential of the signer
    for (const u of ["sagitta-ely-box.service", "sagitta-ely-box-staging.service", "sagitta-ely-keeper.service", "sagitta-ely-staging-keeper.service"]) expect(read(u)).not.toContain("signer.key");
  });
});
