// The production box's configuration, checked with placeholder values only: the mainnet env validates on Elysium (chain
// 99901, the box's provider endpoint then Kinetiq's), names no value it holds, runs with Elysium's mainnet record (pending
// until the launch deploy), and every variable the env example lists reaches the box through `deploy.sh env`.
// No secret is read: every value below is a placeholder in the right shape.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ELYSIUM_DEPLOYMENT } from "@sagitta/config/deployments/99901";
import { describeConfig, KNOWN_VARIABLES, loadConfig } from "../src/config";
import { elysiumBoxDeployment } from "../src/deployment";

const PLACEHOLDER: Record<string, string> = {
  BOX_NETWORK: "mainnet",
  // the box's provider endpoint: a whole URL, its key in the path
  ELYSIUM_RPC_URL: "https://elysium.provider.example/v2/placeholder-provider-key-000000",
  TELEGRAM_BOT_TOKEN: "100000000:placeholder-bot-token-abcdefghijkl",
  TELEGRAM_OPS_CHAT_ID: "-1000000000001",
  TELEGRAM_FEED_CHAT_ID: "@sagittabroker",
  TURNSTILE_SECRET_KEY: "0x4AAAAAAAplaceholder-turnstile-secret",
  KEEPER_ADDRESS: "0x00000000000000000000000000000000000000aa",
  HC_PING_KEEPER: "00000000-0000-4000-8000-000000000001",
  HC_PING_INDEXER: "00000000-0000-4000-8000-000000000002",
  HC_PING_BACKUP: "00000000-0000-4000-8000-000000000003",
  HC_PING_LISTINGS: "00000000-0000-4000-8000-000000000004",
  // a placeholder no address or hash contains: the box registers it for log scrubbing, process-wide
  CLOUDFLARE_ACCOUNT_ID: "9f3c7a1e5b2d4086c1e7a3b5d9f20486",
  R2_ACCESS_KEY_ID: "placeholder-r2-access-key-id",
  R2_SECRET_ACCESS_KEY: "placeholder-r2-secret-access-key-000000",
  R2_BUCKET: "sagitta-backups",
};
const VALUES = Object.entries(PLACEHOLDER)
  .filter(([k]) => !["BOX_NETWORK", "R2_BUCKET", "TELEGRAM_FEED_CHAT_ID", "KEEPER_ADDRESS"].includes(k))
  .map(([, v]) => v);
const ROOT = join(import.meta.dir, "..", "..", "..");

describe("the production configuration (placeholders only)", () => {
  test("validates: mainnet, every feature on, the keeper and the listings in dry run, the mainnet record", () => {
    const c = loadConfig(PLACEHOLDER);
    expect(c.network).toBe("mainnet");
    expect(c.chain).toBe("elysium");
    expect(c.chainId).toBe(99_901);
    expect(c.upstreams.map((u) => u.name)).toEqual(["provider", "kinetiq"]);
    expect(c.keeper.dryRun).toBe(true);
    expect(c.listings).toMatchObject({ enabled: true, dryRun: true, maxPerBatch: 5, maxOpen: 10 });
    expect([...c.healthchecks.keys()].sort()).toEqual(["backup", "indexer", "keeper", "listings"]);
    expect(c.r2?.bucket).toBe("sagitta-backups");
    expect(c.turnstile).not.toBeNull();
    // Elysium's mainnet record: null while it is pending, the launch record once written; nothing testnet either way
    expect(c.deployment).toEqual(elysiumBoxDeployment(ELYSIUM_DEPLOYMENT));
    expect(c.warnings).toEqual([]);
  });

  test("the mainnet keeper box: no listings and no warning about them, unless its env names LISTINGS_ENABLED", () => {
    // what deploy.sh's keeper_names and keeper_own give the keeper box: no API, site or listings name
    const keeper: Record<string, string> = {
      BOX_NETWORK: "mainnet",
      BOX_ROLE: "keeper",
      ELYSIUM_RPC_URL: PLACEHOLDER.ELYSIUM_RPC_URL!,
      TELEGRAM_BOT_TOKEN: PLACEHOLDER.TELEGRAM_BOT_TOKEN!,
      TELEGRAM_OPS_CHAT_ID: PLACEHOLDER.TELEGRAM_OPS_CHAT_ID!,
      KEEPER_PEER_ADDRESS: "0x00000000000000000000000000000000000000bb",
      HC_PING_KEEPER: PLACEHOLDER.HC_PING_KEEPER!,
      HC_PING_BACKUP: PLACEHOLDER.HC_PING_BACKUP!,
      R2_ACCESS_KEY_ID: PLACEHOLDER.R2_ACCESS_KEY_ID!,
      R2_SECRET_ACCESS_KEY: PLACEHOLDER.R2_SECRET_ACCESS_KEY!,
      R2_BUCKET: PLACEHOLDER.R2_BUCKET!,
      CLOUDFLARE_ACCOUNT_ID: PLACEHOLDER.CLOUDFLARE_ACCOUNT_ID!,
    };
    const c = loadConfig(keeper);
    expect(c.role).toBe("keeper");
    expect(c.listings.enabled).toBe(false);
    expect(c.warnings.filter((w) => w.startsWith("LISTINGS_ENABLED"))).toEqual([]);
    expect(describeConfig(c).find((l) => l.startsWith("listings"))).toBe("listings     off on the keeper box (they run on the API box)");
    // a name the keeper box ignores is still named, but only when it is set
    const set = loadConfig({ ...keeper, LISTINGS_ENABLED: "1" });
    expect(set.listings.enabled).toBe(false);
    expect(set.warnings).toContain("LISTINGS_ENABLED: ignored on the keeper box (BOX_ROLE=keeper): listings run on the API box");
  });

  test("the summary names switches and names, never a value", () => {
    const text = describeConfig(loadConfig(PLACEHOLDER)).join("\n");
    for (const v of VALUES) expect(text).not.toContain(v);
    expect(text).toContain("listings");
    expect(text).toContain("healthchecks backup, indexer, keeper, listings");
  });

  test("check-config, the command deploy.sh runs, exits 0 on it and prints no value; it reads no .env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sagitta-prod-config-"));
    try {
      // an env file in the working directory Bun would load: the command must not read it (deploy passes the env)
      writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=not-a-token\n");
      const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "..", "src", "cli.ts"), "check-config"], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "", HOME: dir, ...PLACEHOLDER, BOX_DATA_DIR: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect({ code, err: err.slice(0, 400) }).toEqual({ code: 0, err: expect.any(String) });
      expect(out).toContain("mainnet (chain 99901)");
      for (const v of VALUES) {
        expect(out).not.toContain(v);
        expect(err).not.toContain(v);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("check-config --signer, what deploy.sh runs for a signer: the signer's summary, never a box's; 78 on what stops the signer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sagitta-signer-config-"));
    // what deploy.sh env ely-signer writes (its check, its keeper as poster, the relay's deployment), as placeholders
    const signer: Record<string, string> = {
      BOX_NETWORK: "mainnet",
      ELYSIUM_RPC_URL: PLACEHOLDER.ELYSIUM_RPC_URL!,
      ELYSIUM_SIGNER_SET: "0x00000000000000000000000000000000000000f1",
      ELYSIUM_REGISTRY: "0x00000000000000000000000000000000000000f2",
      ELYSIUM_FROM_BLOCK: "12000000",
      ELYSIUM_HC_PING_SIGNER: "00000000-0000-4000-8000-000000000009",
      ELYSIUM_SIGNER_POSTERS: "0x00000000000000000000000000000000000000e2",
      ELYSIUM_SIGNER_ROLE: "primary",
      ELYSIUM_SIGNER_SOCKET: "/run/sagitta-ely-signer/signer.sock",
    };
    const run = async (env: Record<string, string>) => {
      const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "..", "src", "cli.ts"), "check-config", "--signer"], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "", HOME: dir, ...env, BOX_DATA_DIR: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, code };
    };
    try {
      const ok = await run(signer);
      expect({ code: ok.code, err: ok.err.slice(0, 400) }).toEqual({ code: 0, err: expect.any(String) });
      // deploy.sh's network check holds, and the summary is a signer's
      expect(ok.out.split("\n")).toContain("network      mainnet (chain 99901)");
      expect(ok.out.toLowerCase()).toContain("price signer, primary: signs only for 0x00000000000000000000000000000000000000e2");
      expect(ok.out).not.toContain("api box");
      expect(ok.out).not.toContain("WARNING");
      expect(ok.out).not.toContain("placeholder-provider-key");
      const bad = await run({ ...signer, ELYSIUM_SIGNER_POSTERS: "" });
      expect(bad.code).toBe(78);
      expect(bad.err).toContain("ELYSIUM_SIGNER_POSTERS is empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("every variable the env example lists is one the box reads, and deploy.sh env sends every one it should", () => {
    const example = readFileSync(join(ROOT, "infra", "box", "box.env.example"), "utf8");
    const names = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]!);
    const known = new Set<string>(KNOWN_VARIABLES);
    for (const n of names) expect(known.has(n) || /^HC_PING_[A-Z0-9_]+$/.test(n), n).toBe(true);
    const deploy = readFileSync(join(dirname(join(ROOT, "infra", "box", "deploy.sh")), "deploy.sh"), "utf8");
    // ely-production's lists: the box's names (from .env's ELYSIUM_<NAME>), its own ELYSIUM_ settings and the shared keys
    const list = (name: string) => new RegExp(`^  ${name}='([^']*)'$`, "m").exec(deploy)![1]!;
    const allow = new RegExp(`^(?:${list("box_names")}|ELYSIUM_RPC_URL|${list("own")}|${list("shared")})$`);
    // the box's placement variables and what deploy.sh writes itself (its role, its peer, the signer's socket)
    const local = new Set(["BOX_NETWORK", "BOX_HOST", "BOX_PORT", "BOX_DATA_DIR", "BOX_TRUST_CLOUDFLARE", "BOX_SITE_DIR", "KEEPER_ROLE", "KEEPER_PEER_ADDRESS", "ELYSIUM_SIGNER_SOCKET"]);
    for (const n of names) if (!local.has(n)) expect(allow.test(n), `${n} is not sent by deploy.sh env`).toBe(true);
    for (const n of ["LISTINGS_ENABLED", "LISTINGS_DRY_RUN", "HC_PING_LISTINGS", "JUPITER_API_KEY", "HELIUS_API_KEY", "ELYSIUM_SOLANA_RPC_URL", "ELYSIUM_RH_RPC_URL", "ELYSIUM_RH_ARCHIVE_RPC_URL", "ELYSIUM_RH_RPC_API_KEY"]) expect(allow.test(n), n).toBe(true);
    // never a Robinhood Chain upstream: this line's box runs on Elysium
    for (const n of ["ORBITFLARE_RH_URL", "RH_PUBLIC_RPC_URL", "RH_TESTNET_RPC_URL", "PINAX_API_KEY"]) expect(allow.test(n), n).toBe(false);
  });
});

describe("watching the setup window (WATCH_*)", () => {
  const W = {
    WATCH_TIMELOCK: "0x00000000000000000000000000000000000000a1",
    WATCH_SAFE: "0x00000000000000000000000000000000000000a2",
    WATCH_REGISTRY: "0x00000000000000000000000000000000000000a3",
    WATCH_BURNVAULT: "0x00000000000000000000000000000000000000a4",
    WATCH_FROM_BLOCK: "108325015",
  };
  test("all five give the governance alerts their contracts before the record exists; some, or a bad address, is refused", () => {
    const c = loadConfig({ ...PLACEHOLDER, ...W });
    if (c.deployment === null) {
      expect(c.governanceWatch).toEqual({ timelock: W.WATCH_TIMELOCK as `0x${string}`, safe: W.WATCH_SAFE as `0x${string}`, registry: W.WATCH_REGISTRY as `0x${string}`, burnVault: W.WATCH_BURNVAULT as `0x${string}`, fromBlock: 108_325_015 });
      expect(describeConfig(c).join("\n")).toContain("watching the setup");
    } else expect(c.warnings.some((w) => w.startsWith("WATCH_*"))).toBe(true);
    expect(() => loadConfig({ ...PLACEHOLDER, WATCH_TIMELOCK: W.WATCH_TIMELOCK })).toThrow(/set all five/);
    expect(() => loadConfig({ ...PLACEHOLDER, ...W, WATCH_SAFE: "0x12" })).toThrow(/WATCH_SAFE/);
    expect(loadConfig(PLACEHOLDER).governanceWatch).toBeNull();
  });
});
