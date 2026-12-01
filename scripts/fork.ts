#!/usr/bin/env bun
// Starts anvil forking Robinhood Chain mainnet from RH_RPC_URL (our Nitro node; Alchemy is the failover) at a given
// block or the latest one, with chain id 4663, and prints the fork block.
//
// usage: bun scripts/fork.ts [--block <n>] [--port <port>] [--host <ip>] [-- <extra anvil args>]
//
// Know before you use it:
// - Anvil has no Arbitrum precompiles. ArbSys (0x64) holds the byte 0xfe on the fork, so every call to it fails.
//   Forge tests etch contracts/test/utils/ArbSysMock.sol there; on this node, anvil_setCode can do the same.
// - Anvil does not run Nitro's per-block EIP-2935 system call. The history contract keeps the ring as it was at the fork
//   block and stores nothing for blocks anvil mines.
// - Anvil loads state lazily from RH_RPC_URL at the fork block. Public endpoints keep state only ~64-110 blocks
//   (seconds) back, so a fork of one soon fails to load accounts. Use our node.
// - The URL may carry a key, so it is never printed: anvil's banner shows it as <RH_RPC_URL>.

import { parseArgs } from "node:util";
import { MAINNET } from "@sagitta/config";
import { toHex, type Hex } from "viem";
import { envEndpoint, Rpc } from "./lib/rpc";

const USAGE = `usage: bun scripts/fork.ts [--block <n>] [--port <port>] [--host <ip>] [-- <extra anvil args>]

  --block <n>   fork block (default: the latest block on RH_RPC_URL)
  --port <port> anvil port (default 8545)
  --host <ip>   anvil host (default 127.0.0.1)

Requires RH_RPC_URL: an RPC endpoint for Robinhood Chain mainnet (chain ${MAINNET.id}), ideally our node.`;

const READY_TIMEOUT_MS = 60_000;
const PUBLIC_HOSTS = [new URL(MAINNET.publicRpc).host, new URL(MAINNET.publicNodeRpc).host];

function fail(message: string): never {
  console.error(`fork: ${message}`);
  process.exit(1);
}

function parseOptions() {
  try {
    return parseArgs({
      args: Bun.argv.slice(2),
      options: {
        block: { type: "string" },
        port: { type: "string", default: "8545" },
        host: { type: "string", default: "127.0.0.1" },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    fail(`${(err as Error).message}\n\n${USAGE}`);
  }
}

/** Copies a child stream line by line, replacing every spelling of the secret URL. */
async function relay(stream: ReadableStream<Uint8Array>, write: (text: string) => void, secrets: string[]) {
  const redact = (text: string) => secrets.reduce((out, s) => out.replaceAll(s, "<RH_RPC_URL>"), text);
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) write(`${redact(line)}\n`);
  }
  pending += decoder.decode();
  if (pending) write(redact(pending));
}

/** Polls the local anvil until it answers, then reports its block number. */
async function waitForAnvil(url: string, exited: Promise<number>): Promise<bigint | null> {
  const local = new Rpc({ name: "anvil", url, minIntervalMs: 0 });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let done = false;
  exited.then(() => (done = true));
  while (!done && Date.now() < deadline) {
    try {
      return BigInt(await local.call<Hex>("eth_blockNumber", []));
    } catch {
      await Bun.sleep(250);
    }
  }
  return null;
}

async function main() {
  const { values, positionals } = parseOptions();
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const url = process.env.RH_RPC_URL?.trim();
  if (!url) {
    fail(
      "RH_RPC_URL is not set. Point it at an RPC endpoint for Robinhood Chain mainnet: our Nitro node, or Alchemy as " +
        "the failover (see .env.example).",
    );
  }
  let endpoint: ReturnType<typeof envEndpoint>;
  try {
    endpoint = envEndpoint("RH_RPC_URL", url);
  } catch {
    fail("RH_RPC_URL is not a valid URL.");
  }
  if (values.block !== undefined && !/^\d+$/.test(values.block)) fail(`--block must be a block number, got "${values.block}"`);
  const anvil = Bun.which("anvil");
  if (!anvil) fail("anvil is not on PATH. Install Foundry: https://getfoundry.sh");
  if (PUBLIC_HOSTS.includes(new URL(url).host)) {
    console.warn(
      "fork: RH_RPC_URL is a public endpoint that keeps state only ~64-110 blocks back; the fork will soon fail to load state.",
    );
  }

  const rpc = new Rpc(endpoint);
  const chainId = Number(BigInt(await rpc.call<Hex>("eth_chainId", [])));
  if (chainId !== MAINNET.id) fail(`RH_RPC_URL serves chain ${chainId}, not ${MAINNET.name} (${MAINNET.id}).`);
  const number = values.block !== undefined ? BigInt(values.block) : BigInt(await rpc.call<Hex>("eth_blockNumber", []));
  const block = await rpc.call<{ hash: Hex; timestamp: Hex } | null>("eth_getBlockByNumber", [toHex(number), false]);
  if (block === null) fail(`block ${number} is not on ${endpoint.name}.`);

  const local = `http://${values.host}:${values.port}`;
  console.log(`Forking ${MAINNET.name} (chain ${MAINNET.id}) from ${endpoint.name}`);
  console.log(`  fork block ${number}`);
  console.log(`  hash       ${block.hash}`);
  console.log(`  timestamp  ${BigInt(block.timestamp)} (${new Date(Number(BigInt(block.timestamp)) * 1000).toISOString()})`);
  console.log(`  anvil      ${local}`);

  const child = Bun.spawn(
    [
      anvil,
      "--fork-url",
      url,
      "--fork-block-number",
      number.toString(),
      "--chain-id",
      String(MAINNET.id),
      "--host",
      values.host,
      "--port",
      values.port,
      // Robinhood Chain's runtime cap; the Market is above EIP-170's 24,576 B (contracts/foundry.toml matches)
      "--code-size-limit",
      "98304",
      ...positionals,
    ],
    { stdin: "inherit", stdout: "pipe", stderr: "pipe" },
  );
  const secrets = [...new Set([url, new URL(url).href])].sort((a, b) => b.length - a.length);
  const relays = Promise.all([
    relay(child.stdout, (t) => process.stdout.write(t), secrets),
    relay(child.stderr, (t) => process.stderr.write(t), secrets),
  ]);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));

  const ready = await waitForAnvil(local, child.exited);
  if (ready !== null) {
    console.log(`fork: ready at ${local}, block ${ready} (fork block ${number}), chain id ${MAINNET.id}`);
    if (ready !== number) console.warn(`fork: anvil reports block ${ready}, expected ${number}`);
  }
  const code = await child.exited;
  await relays;
  process.exit(code);
}

await main();
