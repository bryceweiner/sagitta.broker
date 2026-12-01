import { expect, test } from "bun:test";

// env.sh exports only the names Elysium staging reads, unquoted, maps staging's keys onto the deploy script's input
// names, and never passes a key, another secret, or a mainnet value under a name the deploy reads.
test("env.sh loads only Elysium staging's names from an env file, mapping staging's keys onto the deploy's inputs", async () => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/sagitta-env-test-${process.pid}`;
  await Bun.write(
    `${dir}/.env`,
    [
      "# comment",
      "ELYSIUM_STAGING_DEPLOYER_ACCOUNT=ely-staging-deployer",
      'ELYSIUM_STAGING_PROPOSER="0x1111111111111111111111111111111111111111"',
      "ELYSIUM_STAGING_PROPOSER_ACCOUNT='ely-staging-proposer'",
      "ELYSIUM_STAGING_GUARDIAN=0x2222222222222222222222222222222222222222",
      "ELYSIUM_STAGING_SENTINEL=0x3333333333333333333333333333333333333333",
      "ELYSIUM_STAGING_SIGNERS=0x4444444444444444444444444444444444444444",
      "ELYSIUM_STAGING_SIGNER_THRESHOLD=1",
      "ELYSIUM_STAGING_TIMELOCK_DELAY=300",
      "ELYSIUM_TESTNET_RPC_URL=https://testnet-rpc.elysium.kinetiq.xyz",
      // mainnet's identities, public addresses: loaded under their own names, for lib/keys.ts to refuse
      "ELYSIUM_DEPLOYER_ADDRESS=0x5555555555555555555555555555555555555555",
      "ELYSIUM_KEEPER_ADDRESS=0x5555555555555555555555555555555555555556",
      "ELYSIUM_KEEPER_BOX_ADDRESS=0x5555555555555555555555555555555555555557",
      "DEPLOYER_ADDRESS=0x5555555555555555555555555555555555555558",
      // mainnet's inputs and secrets: never loaded
      "GUARDIAN=0x9999999999999999999999999999999999999999",
      "ELYSIUM_SENTINEL=0x8888888888888888888888888888888888888888",
      "ELYSIUM_SIGNERS=0x7777777777777777777777777777777777777777",
      "SAFE=0x6666666666666666666666666666666666666666",
      "ELYSIUM_RPC_URL=https://mainnet.invalid/key",
      "KEEPER_PRIVATE_KEY=0xabc",
      "TELEGRAM_BOT_TOKEN=secret",
      "ELYSIUM_TELEGRAM_BOT_TOKEN=secret",
      "NOT_A_LINE",
      "ELYSIUM_STAGING_KEEPER_ADDRESS=",
    ].join("\n"),
  );
  const script = `${import.meta.dir}/env.sh`;
  const p = Bun.spawn(["sh", "-c", `. "${script}" >/dev/null; env`], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SAGITTA_ENV_FILE: `${dir}/.env` },
    stdout: "pipe",
  });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  const got = Object.fromEntries(
    out
      .split("\n")
      .filter((l) => /^(ELYSIUM_|GUARDIAN|SAFE|KEEPER_|TELEGRAM_|DEPLOYER_)/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  expect(got).toEqual({
    ELYSIUM_STAGING_DEPLOYER_ACCOUNT: "ely-staging-deployer",
    ELYSIUM_STAGING_PROPOSER: "0x1111111111111111111111111111111111111111",
    ELYSIUM_STAGING_PROPOSER_ACCOUNT: "ely-staging-proposer",
    GUARDIAN: "0x2222222222222222222222222222222222222222",
    ELYSIUM_SENTINEL: "0x3333333333333333333333333333333333333333",
    ELYSIUM_SIGNERS: "0x4444444444444444444444444444444444444444",
    ELYSIUM_SIGNER_THRESHOLD: "1",
    ELYSIUM_STAGING_TIMELOCK_DELAY: "300",
    ELYSIUM_TESTNET_RPC_URL: "https://testnet-rpc.elysium.kinetiq.xyz",
    ELYSIUM_DEPLOYER_ADDRESS: "0x5555555555555555555555555555555555555555",
    ELYSIUM_KEEPER_ADDRESS: "0x5555555555555555555555555555555555555556",
    ELYSIUM_KEEPER_BOX_ADDRESS: "0x5555555555555555555555555555555555555557",
    DEPLOYER_ADDRESS: "0x5555555555555555555555555555555555555558",
  });
});

test("env.sh gives forge's elysium_testnet alias Kinetiq's public endpoint when .env names no provider, and keeps one it does", async () => {
  const { ELYSIUM_TESTNET } = await import("@sagitta/config/elysium-testnet");
  const dir = `${process.env.TMPDIR ?? "/tmp"}/sagitta-env-rpc-test-${process.pid}`;
  const rpcOf = async (dotenv: string) => {
    await Bun.write(`${dir}/.env`, dotenv);
    const p = Bun.spawn(["sh", "-c", `. "${import.meta.dir}/env.sh" >/dev/null; printf '%s' "$ELYSIUM_TESTNET_RPC_URL"`], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SAGITTA_ENV_FILE: `${dir}/.env` },
      stdout: "pipe",
    });
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    return out;
  };
  expect(await rpcOf("ELYSIUM_TESTNET_RPC_URL=\n")).toBe(ELYSIUM_TESTNET.publicRpc);
  expect(await rpcOf("ELYSIUM_STAGING_TIMELOCK_DELAY=300\n")).toBe(ELYSIUM_TESTNET.publicRpc);
  expect(await rpcOf("ELYSIUM_TESTNET_RPC_URL=https://testnet.provider.example/key\n")).toBe("https://testnet.provider.example/key");
});

test("env.sh loads every mainnet identity lib/keys.ts refuses, so the guard sees each one a documented .env sets", async () => {
  const { MAINNET_IDENTITIES } = await import("./lib/keys");
  const names = /_sg_names='([^']+)'/.exec(await Bun.file(`${import.meta.dir}/env.sh`).text())![1]!.split("|");
  for (const n of MAINNET_IDENTITIES) expect({ n, loaded: names.includes(n) }).toEqual({ n, loaded: true });
  // and the env example lists each of this line's
  const example = await Bun.file(`${import.meta.dir}/../../.env.example`).text();
  for (const n of MAINNET_IDENTITIES.filter((x) => x.startsWith("ELYSIUM_"))) expect({ n, listed: new RegExp(`^${n}=`, "m").test(example) }).toEqual({ n, listed: true });
});
