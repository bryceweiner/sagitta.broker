import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  keccak256,
  recoverAddress,
  size,
  slice,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { launchSpecOf, stockEntry } from "@sagitta/config/feed-identity";
import { SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { ANVIL_MNEMONIC, chainFlag, isElysium, rpcFor } from "./lib/chain";
import { elysiumRecordPath, parseCore, readGoverned, readSaltFile, saltFilePath, writeSaltFile } from "./lib/files";
import {
  builderCalls,
  castSign,
  castSignArgs,
  diffCalls,
  encodeMultiSend,
  freshSalt,
  ledgerBusy,
  MULTISEND_ABI,
  normalizeSignature,
  Operation,
  safeTx,
  safeTxHash,
  typedDataJson,
} from "./lib/safe";

const SAFE = getAddress("0x1111111111111111111111111111111111111111");
const TIMELOCK = getAddress("0x2222222222222222222222222222222222222222");
const DATA = "0x01ffc9a7deadbeef" as Hex;

/** Safe 1.4.1's own getTransactionHash, by hand: keccak256(0x19 0x01 ‖ domainSeparator ‖ safeTxStructHash). */
function manualHash(chainId: number, safe: Address, tx: ReturnType<typeof safeTx>): Hex {
  const domainTypehash = keccak256(toBytes("EIP712Domain(uint256 chainId,address verifyingContract)"));
  const domain = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }, { type: "address" }], [domainTypehash, BigInt(chainId), safe]));
  const typehash = keccak256(
    toBytes("SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)"),
  );
  const struct = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint8" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [typehash, tx.to, tx.value, keccak256(tx.data), tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce],
    ),
  );
  return keccak256(concat(["0x1901", domain, struct]));
}

test("the SafeTx hash is Safe 1.4.1's", () => {
  const tx = safeTx(TIMELOCK, DATA, Operation.Call, 7n);
  expect(safeTxHash(46630, SAFE, tx)).toBe(manualHash(46630, SAFE, tx));
  const batch = safeTx(TIMELOCK, DATA, Operation.DelegateCall, 0n);
  expect(safeTxHash(46630, SAFE, batch)).toBe(manualHash(46630, SAFE, batch));
  expect(safeTxHash(4663, SAFE, tx)).not.toBe(safeTxHash(46630, SAFE, tx));
});

test("the typed-data file hashes to the same SafeTx hash", () => {
  const tx = safeTx(TIMELOCK, DATA, Operation.Call, 3n);
  const doc = JSON.parse(typedDataJson(46630, SAFE, tx));
  expect(doc.primaryType).toBe("SafeTx");
  expect(doc.types.EIP712Domain.map((f: { name: string }) => f.name)).toEqual(["chainId", "verifyingContract"]);
  const m = doc.message;
  const again = hashTypedData({
    domain: doc.domain,
    types: { SafeTx: doc.types.SafeTx },
    primaryType: "SafeTx",
    message: { ...m, value: BigInt(m.value), safeTxGas: BigInt(m.safeTxGas), baseGas: BigInt(m.baseGas), gasPrice: BigInt(m.gasPrice), nonce: BigInt(m.nonce) },
  });
  expect(again).toBe(safeTxHash(46630, SAFE, tx));
});

test("MultiSendCallOnly packs each call as operation ‖ to ‖ value ‖ length ‖ data", () => {
  const calls = [
    { to: TIMELOCK, data: DATA },
    { to: SAFE, data: "0xabcdef01" as Hex },
  ];
  const { args } = decodeFunctionData({ abi: MULTISEND_ABI, data: encodeMultiSend(calls) });
  const packed = args[0];
  let off = 0;
  for (const c of calls) {
    expect(slice(packed, off, off + 1)).toBe("0x00");
    expect(getAddress(slice(packed, off + 1, off + 21))).toBe(c.to);
    expect(BigInt(slice(packed, off + 21, off + 53))).toBe(0n);
    const len = Number(BigInt(slice(packed, off + 53, off + 85)));
    expect(len).toBe(size(c.data));
    expect(slice(packed, off + 85, off + 85 + len)).toBe(c.data);
    off += 85 + len;
  }
  expect(off).toBe(size(packed));
});

test("signatures come back with v = 27 or 28", () => {
  const rs = `0x${"ab".repeat(64)}`;
  expect(normalizeSignature(`${rs}1b`)).toBe(`${rs}1b` as Hex);
  expect(normalizeSignature(`${rs}00\n`)).toBe(`${rs}1b` as Hex);
  expect(normalizeSignature(`${rs}01`)).toBe(`${rs}1c` as Hex);
  expect(() => normalizeSignature(`${rs}25`)).toThrow(/v is 37/);
  expect(() => normalizeSignature("0x1234")).toThrow(/65-byte/);
});

test("the cast command signs on the Ledger and carries no key", () => {
  const args = castSignArgs({ kind: "ledger", hdPath: "m/44'/60'/0'/0/0" }, "tx.json");
  expect(args).toEqual(["wallet", "sign", "--data", "--from-file", "--ledger", "--mnemonic-derivation-path", "m/44'/60'/0'/0/0", "tx.json"]);
  expect(args.join(" ")).not.toMatch(/private-key|0x[0-9a-f]{64}/i);
  expect(castSignArgs({ kind: "ledger" }, "tx.json")).toEqual(["wallet", "sign", "--data", "--from-file", "--ledger", "tx.json"]);
  expect(castSignArgs({ kind: "fork", mnemonic: ANVIL_MNEMONIC, index: 1 }, "tx.json")).toContain("--mnemonic-index");
});

// CI's local-node job sets ELYSIUM_LOCAL_NODE=1: there a missing cast fails instead of skipping
if (process.env.ELYSIUM_LOCAL_NODE === "1" && !Bun.which("cast")) throw new Error("ELYSIUM_LOCAL_NODE=1, but cast is not on PATH");
// cast reads the same document the Ledger will: sign it with anvil's public development account and recover the owner.
test.skipIf(!Bun.which("cast"))("cast signs the typed-data file to the SafeTx hash", async () => {
  const tx = safeTx(TIMELOCK, DATA, Operation.DelegateCall, 12n);
  const file = `${process.env.TMPDIR ?? "/tmp"}/sagitta-safe-test-${process.pid}.json`;
  await Bun.write(file, typedDataJson(46630, SAFE, tx));
  const p = Bun.spawn(["cast", ...castSignArgs({ kind: "fork", mnemonic: ANVIL_MNEMONIC, index: 1 }, file)], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  const signer = await recoverAddress({ hash: safeTxHash(46630, SAFE, tx), signature: normalizeSignature(out) });
  expect(signer).toBe(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 1 }).address);
});

test("a fresh salt differs for every schedule of the same call", () => {
  const call = "0x2e1a7d4d0000000000000000000000000000000000000000000000000000000000000002" as Hex;
  const a = freshSalt(call, 1_000, new Uint8Array(16));
  expect(a).toMatch(/^0x[0-9a-f]{64}$/);
  expect(freshSalt(call, 1_000, new Uint8Array(16))).toBe(a);
  expect(freshSalt(call, 1_001, new Uint8Array(16))).not.toBe(a);
  expect(freshSalt(call, 1_000, new Uint8Array(16).fill(1))).not.toBe(a);
  expect(freshSalt(call)).not.toBe(freshSalt(call));
  expect(freshSalt(call)).not.toBe(keccak256(call));
});

test("the schedule is checked call for call against Deploy.s.sol's Safe Transaction Builder file", () => {
  const calls = [
    { to: TIMELOCK, data: "0xAbCd01" as Hex },
    { to: TIMELOCK, data: "0x01" as Hex },
  ];
  const doc = { version: "1.0", chainId: "4663", transactions: calls.map((c) => ({ to: c.to.toLowerCase(), value: "0", data: c.data })) };
  const read = builderCalls(doc);
  expect(diffCalls(calls, read)).toBeNull();
  expect(diffCalls(calls, read.slice(1))).toMatch(/2 calls against 1/);
  expect(diffCalls(calls, [read[0]!, { to: SAFE, data: "0x01" }])).toMatch(/call 1: to/);
  expect(diffCalls(calls, [read[0]!, { to: TIMELOCK, data: "0x02" }])).toMatch(/call 1: the calldata differs/);
  expect(() => builderCalls({})).toThrow(/no transactions/);
  expect(() => builderCalls({ transactions: [{ to: TIMELOCK, value: "1", data: "0x" }] })).toThrow(/value/);
});

test("--chain is 46630 unless 4663 is asked for, and nothing else", () => {
  expect(chainFlag(undefined, [46630, 4663])).toBe(46630);
  expect(chainFlag("4663", [46630, 4663])).toBe(4663);
  expect(() => chainFlag("4663")).toThrow(/46630 only/);
  expect(() => chainFlag("1", [46630, 4663])).toThrow(/46630 or 4663/);
  expect(() => chainFlag("46630.5", [46630, 4663])).toThrow();
});

test("core.json on chain 4663 gives the Safe, the timelock and the Registry", () => {
  const core = { chainId: "4663", safe: SAFE, timelock: TIMELOCK, registry: SAFE.toLowerCase(), deployer: TIMELOCK };
  expect(parseCore(core, 4663)).toEqual({ safe: SAFE, timelock: TIMELOCK, registry: SAFE });
  expect(() => parseCore(core, 46630)).toThrow(/chain 4663, not 46630/);
  expect(() => parseCore({ ...core, timelock: `0x${"0".repeat(40)}` }, 4663)).toThrow(/timelock/);
  expect(() => parseCore({ ...core, safe: undefined }, 4663)).toThrow(/safe/);
});

// What cast printed on the Mac when a second process tried the Ledger during a pending signature, and hidapi's other
// wordings of the same thing; then errors that are not a busy device. The first two are word for word what the 46630
// deploy's two collisions printed (safe.ts's sign, then a `cast wallet address --ledger` check).
const BUSY = [
  "Error: Could not connect to Ledger device. Make sure it's connected and unlocked, with no other desktop wallet apps open. Context: - received an unexpected empty response",
  "Error opening device. hidapi error: hid_error is not implemented yet. Hint: This usually means that the device is already in use by another transport instance.",
  "Error: hid_open_path: failed to open IOHIDDevice from mach entry: (0xE00002C5) (iokit/common) exclusive access and device already open",
  "Error: LedgerError(NativeTransportError(Hid(HidApiError { message: \"Failed opening hid device\" })))",
  "Error: could not open HID device",
  "Error: LIBUSB_ERROR_BUSY",
];
const NOT_BUSY = [
  "Error: Ledger device: Condition of use not satisfied (denied by the user?) (0x6985)",
  "Error: Ledger device not available: no device found",
  "Error: APDU error: 0x6511 (the Ethereum app is not open)",
];

test("a Ledger held by another process is told apart from a rejection, a locked device or a closed app", () => {
  for (const e of BUSY) expect(ledgerBusy(e), e).toBe(true);
  for (const e of NOT_BUSY) expect(ledgerBusy(e), e).toBe(false);
});

test("castSign waits for a busy Ledger and tries again, saying why; anything else fails at once", async () => {
  const sig = `0x${"ab".repeat(64)}1b`;
  const said: string[] = [];
  const slept: number[] = [];
  const replies = (rs: { code: number; stdout?: string; stderr?: string }[]) => {
    let i = 0;
    return async () => ({ stdout: "", stderr: "", ...rs[i++]! });
  };
  const o = { say: (l: string) => said.push(l), sleep: async (ms: number) => void slept.push(ms), waitMs: 2000 };
  const ledger = { kind: "ledger" } as const;
  await expect(castSign(ledger, "tx.json", { ...o, run: replies([{ code: 1, stderr: BUSY[0] }, { code: 1, stderr: BUSY[1] }, { code: 0, stdout: `${sig}\n` }]) })).resolves.toBe(sig as Hex);
  expect(slept).toEqual([2000, 2000]);
  expect(said).toHaveLength(2);
  expect(said[0]).toContain("in use by another process");
  expect(said[0]).toContain("Ledger Wallet");
  expect(said[0]).toContain("attempt 2 of 5");
  said.length = 0;
  await expect(castSign(ledger, "tx.json", { ...o, attempts: 3, run: replies([1, 2, 3].map(() => ({ code: 1, stderr: BUSY[0] }))) })).rejects.toThrow(/stayed in use by another process for 3 tries/);
  expect(said.filter((l) => l.includes("trying again"))).toHaveLength(2);
  slept.length = 0;
  await expect(castSign(ledger, "tx.json", { ...o, run: replies([{ code: 1, stderr: NOT_BUSY[0] }]) })).rejects.toThrow(/cast wallet sign failed/);
  expect(slept).toEqual([]);
  // the anvil signer is never retried
  await expect(castSign({ kind: "fork", mnemonic: ANVIL_MNEMONIC, index: 1 }, "tx.json", { ...o, run: replies([{ code: 1, stderr: BUSY[0] }]) })).rejects.toThrow(/cast wallet sign failed/);
  expect(slept).toEqual([]);
});

test("op schedule's salt file: one line under <outputs>/salts/<op id>.txt, read back by --salt-file", async () => {
  const dir = resolve(process.env.TMPDIR ?? "/tmp", `sagitta-salts-${process.pid}`);
  const before = process.env.STAGING_DIR;
  process.env.STAGING_DIR = dir;
  try {
    const id = `0x${"Ab".repeat(32)}` as Hex;
    const salt = `0x${"Cd".repeat(32)}` as Hex;
    const path = await writeSaltFile(46630, id, salt);
    expect(path).toBe(saltFilePath(46630, id));
    expect(path).toBe(`${dir}/46630/salts/0x${"ab".repeat(32)}.txt`);
    expect(await Bun.file(path).text()).toBe(`0x${"cd".repeat(32)}\n`);
    expect(await readSaltFile(path)).toBe(`0x${"cd".repeat(32)}` as Hex);
    await Bun.write(`${dir}/bad.txt`, "salt 0x12\n");
    await expect(readSaltFile(`${dir}/bad.txt`)).rejects.toThrow(/one 32-byte salt/);
    await Bun.write(`${dir}/two.txt`, `${salt}\n${salt}\n`);
    await expect(readSaltFile(`${dir}/two.txt`)).rejects.toThrow(/one 32-byte salt/);
    await expect(readSaltFile(`${dir}/none.txt`)).rejects.toThrow(/no salt file/);
  } finally {
    if (before === undefined) delete process.env.STAGING_DIR;
    else process.env.STAGING_DIR = before;
  }
});

// ───────────── Elysium (--chain 99901 | 99801) ─────────────

/** Runs `env` with the other variables safe.ts's Elysium path reads cleared, then restores them all. */
async function withEnv<T>(env: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const names = [...new Set([...Object.keys(env), "ELYSIUM_RPC_URL", "ELYSIUM_TESTNET_RPC_URL", "ELYSIUM_RECORD_FILE", "ELYSIUM_SAFE_ADDRESS", "ELYSIUM_STAGING_PROPOSER", "DEPLOY_DIR"])];
  const before = new Map(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  for (const [n, v] of Object.entries(env)) if (v !== undefined) process.env[n] = v;
  try {
    return await fn();
  } finally {
    for (const [n, v] of before) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
}

test("--chain takes Elysium's 99901 and 99801 where safe.ts lists them, each with its own endpoint", async () => {
  const all = [46630, 4663, 99901, 99801];
  expect(chainFlag("99901", all)).toBe(99901);
  expect(chainFlag("99801", all)).toBe(99801);
  expect(() => chainFlag("99901", [46630, 4663])).toThrow(/46630 or 4663 only/);
  expect([99901, 99801, 4663, 46630].map(isElysium)).toEqual([true, true, false, false]);
  await withEnv({}, () => {
    expect(rpcFor(99901, undefined)).toBe(ELYSIUM.publicRpc);
    expect(rpcFor(99801, undefined)).toBe(ELYSIUM_TESTNET.publicRpc);
  });
  await withEnv({ ELYSIUM_RPC_URL: "http://provider.invalid/m", ELYSIUM_TESTNET_RPC_URL: "http://provider.invalid/t" }, () => {
    expect(rpcFor(99901, undefined)).toBe("http://provider.invalid/m");
    expect(rpcFor(99801, undefined)).toBe("http://provider.invalid/t");
    expect(rpcFor(99901, "http://flag.invalid")).toBe("http://flag.invalid");
  });
});

const E = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
/** A deployed Elysium record (shared decision 2's shape), its one launch feed TSLAx. */
function elysiumRecordJson(chainId: number) {
  const tslax = stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!);
  return {
    chainId,
    status: "deployed",
    startBlock: 7_000,
    timelockDelay: 259_200,
    weth: E(0xe02),
    core: {
      timelock: E(0xe03),
      burnVault: E(0xe04),
      registry: E(0xe06),
      signerSet: E(0xe05),
      marketImpl: E(0xe07),
      marketFacets: [E(0xfa1), E(0xfa2), E(0xfa3), E(0xfa4)],
      factory: E(0xe08),
      sideImpl: E(0xe09),
      v4StateRoots: E(0xe0a),
      v4Factory: E(0xe0c),
      hypeUsd: E(0xe0b),
    },
    feeds: [{ ...launchSpecOf(tslax), feed: E(0xf02) }],
    burn: null,
    governance: { safe: E(0xe0d), guardian: E(0xe0e), sentinel: E(0xe12), signers: [E(0xe13)], threshold: 1 },
  };
}

test("on Elysium the governed core is the record's, its SignerSet included; core.json only while the record is the pending stub", async () => {
  const dir = resolve(process.env.TMPDIR ?? "/tmp", `sagitta-ely-governed-${process.pid}`);
  await Bun.write(`${dir}/99901.json`, JSON.stringify(elysiumRecordJson(99901)));
  await Bun.write(`${dir}/stub.json`, JSON.stringify({ chainId: 99801, status: "pending" }));
  await Bun.write(`${dir}/deploy/99801/core.json`, JSON.stringify({ chainId: "99801", safe: E(0xd0d), timelock: E(0xd03), registry: E(0xd06), signerSet: E(0xd05), stateRoots: E(0xd0a), deployer: E(0xd99) }));
  await withEnv({ ELYSIUM_RECORD_FILE: `${dir}/99901.json`, ELYSIUM_SAFE_ADDRESS: E(0xe0d).toLowerCase() }, async () => {
    expect(elysiumRecordPath(99901)).toBe(`${dir}/99901.json`);
    expect(await readGoverned(99901)).toEqual({ safe: E(0xe0d), timelock: E(0xe03), registry: E(0xe06), burnVault: E(0xe04), factory: E(0xe08), signerSet: E(0xe05), stateRoots: E(0xe0a), v4Factory: E(0xe0c) });
  });
  // the testnet has no Safe 1.4.1: StagingDeploy's proposer holds its roles, and ELYSIUM_STAGING_PROPOSER must name it
  await withEnv({ ELYSIUM_RECORD_FILE: `${dir}/stub.json`, DEPLOY_DIR: `${dir}/deploy`, ELYSIUM_STAGING_PROPOSER: E(0xd0d) }, async () => {
    expect(await readGoverned(99801)).toEqual({ safe: E(0xd0d), timelock: E(0xd03), registry: E(0xd06), signerSet: E(0xd05), stateRoots: E(0xd0a) });
  });
  const staging = (proposer: string | undefined, extra: Record<string, string> = {}) =>
    Bun.spawnSync(["bun", "-e", `const { readGoverned } = await import(${JSON.stringify(resolve(import.meta.dir, "lib/files.ts"))}); await readGoverned(99801);`], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ELYSIUM_RECORD_FILE: `${dir}/stub.json`, DEPLOY_DIR: `${dir}/deploy`, ...(proposer ? { ELYSIUM_STAGING_PROPOSER: proposer } : {}), ...extra },
      cwd: dir,
    });
  expect(staging(E(0xbad)).stderr.toString()).toContain(`ELYSIUM_STAGING_PROPOSER ${E(0xbad)} is not the record's proposer ${E(0xd0d)}`);
  // mainnet's variable never stands in for staging's
  const safeOnly = staging(undefined, { ELYSIUM_SAFE_ADDRESS: E(0xd0d) });
  expect(safeOnly.exitCode).toBe(1);
  expect(safeOnly.stderr.toString()).toContain("ELYSIUM_STAGING_PROPOSER is not set to an address");
  // the committed record is found without ELYSIUM_RECORD_FILE
  await withEnv({}, () => expect(elysiumRecordPath(99801)).toBe(resolve(import.meta.dir, "../../packages/config/src/deployments/99801.json")));
  // the Safe must be the one ELYSIUM_SAFE_ADDRESS names (safe.ts stops before anything is signed)
  const run = (safe: string | undefined) =>
    Bun.spawnSync(["bun", "-e", `const { readGoverned } = await import(${JSON.stringify(resolve(import.meta.dir, "lib/files.ts"))}); await readGoverned(99901);`], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ELYSIUM_RECORD_FILE: `${dir}/99901.json`, ...(safe ? { ELYSIUM_SAFE_ADDRESS: safe } : {}) },
      // a directory of its own, so no env file is loaded into the child
      cwd: dir,
    });
  const wrong = run(E(0xbad));
  expect(wrong.exitCode).toBe(1);
  expect(wrong.stderr.toString()).toContain(`ELYSIUM_SAFE_ADDRESS ${E(0xbad)} is not the record's Safe ${E(0xe0d)}`);
  const unset = run(undefined);
  expect(unset.exitCode).toBe(1);
  expect(unset.stderr.toString()).toContain("ELYSIUM_SAFE_ADDRESS is not set to an address");
});
