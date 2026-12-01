// Safe 1.4.1 transactions as the owner's Ledger signs them: the EIP-712 SafeTx (domain: chainId and the Safe), the
// JSON `cast wallet sign --data --from-file` reads, MultiSendCallOnly batches, and the 65-byte signature the Safe's
// execTransaction checks (ECDSA over the SafeTx hash, v = 27 or 28).

import { concat, encodeFunctionData, encodePacked, getAddress, hashTypedData, keccak256, parseAbi, size, toHex, zeroAddress, type Address, type Hex } from "viem";

export const SAFE_ABI = parseAbi([
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 indexed txHash, uint256 payment)",
]);

export const MULTISEND_ABI = parseAbi(["function multiSend(bytes transactions) payable"]);

export const Operation = { Call: 0, DelegateCall: 1 } as const;
export type Operation = (typeof Operation)[keyof typeof Operation];

export type SafeTx = {
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
  readonly operation: Operation;
  readonly safeTxGas: bigint;
  readonly baseGas: bigint;
  readonly gasPrice: bigint;
  readonly gasToken: Address;
  readonly refundReceiver: Address;
  readonly nonce: bigint;
};

export const SAFE_TX_TYPES = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

/** A Safe transaction with no refund: the submitter (the deployer) pays its own gas. */
export function safeTx(to: Address, data: Hex, operation: Operation, nonce: bigint): SafeTx {
  return { to, value: 0n, data, operation, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress, refundReceiver: zeroAddress, nonce };
}

export function safeTxHash(chainId: number, safe: Address, tx: SafeTx): Hex {
  return hashTypedData({ domain: { chainId, verifyingContract: safe }, types: SAFE_TX_TYPES, primaryType: "SafeTx", message: tx });
}

/** The EIP-712 document the Ledger signs (`cast wallet sign --data --from-file`), numbers as decimal strings. */
export function typedDataJson(chainId: number, safe: Address, tx: SafeTx): string {
  return `${JSON.stringify(
    {
      types: {
        EIP712Domain: [
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        ...SAFE_TX_TYPES,
      },
      primaryType: "SafeTx",
      domain: { chainId, verifyingContract: safe },
      message: {
        to: tx.to,
        value: tx.value.toString(),
        data: tx.data,
        operation: tx.operation,
        safeTxGas: tx.safeTxGas.toString(),
        baseGas: tx.baseGas.toString(),
        gasPrice: tx.gasPrice.toString(),
        gasToken: tx.gasToken,
        refundReceiver: tx.refundReceiver,
        nonce: tx.nonce.toString(),
      },
    },
    null,
    2,
  )}\n`;
}

export type Call = { readonly to: Address; readonly data: Hex };

/** MultiSendCallOnly's calldata for plain calls (operation 0 each, no value), as the Safe Transaction Builder batches. */
export function encodeMultiSend(calls: readonly Call[]): Hex {
  const packed = concat(calls.map((c) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, 0n, BigInt(size(c.data)), c.data])));
  return encodeFunctionData({ abi: MULTISEND_ABI, functionName: "multiSend", args: [packed] });
}

/** MultiSendCallOnly's calldata for plain ETH transfers (operation 0 each, empty data): the make-whole refunds. */
export function encodeTransfers(xs: readonly { readonly to: Address; readonly value: bigint }[]): Hex {
  const packed = concat(xs.map((x) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, x.to, x.value, 0n, "0x"])));
  return encodeFunctionData({ abi: MULTISEND_ABI, functionName: "multiSend", args: [packed] });
}

/** A 65-byte r ‖ s ‖ v signature with v as 27 or 28 (some signers report 0 or 1). */
export function normalizeSignature(sig: string): Hex {
  const s = sig.trim();
  if (!/^0x[0-9a-fA-F]{130}$/.test(s)) throw new Error(`not a 65-byte signature: ${s.slice(0, 20)}…`);
  const v = Number.parseInt(s.slice(130), 16);
  if (v === 27 || v === 28) return s as Hex;
  if (v === 0 || v === 1) return `${s.slice(0, 130)}${(v + 27).toString(16)}` as Hex;
  throw new Error(`signature v is ${v}; an EIP-712 owner signature has v = 27 or 28`);
}

export type Signer = { readonly kind: "ledger"; readonly hdPath?: string } | { readonly kind: "fork"; readonly mnemonic: string; readonly index: number };

/** The cast arguments that sign `file` (no key material: the Ledger, or anvil's public development mnemonic). */
export function castSignArgs(signer: Signer, file: string): string[] {
  const head = ["wallet", "sign", "--data", "--from-file"];
  if (signer.kind === "ledger") {
    return [...head, "--ledger", ...(signer.hdPath ? ["--mnemonic-derivation-path", signer.hdPath] : []), file];
  }
  return [...head, "--mnemonic", signer.mnemonic, "--mnemonic-index", String(signer.index), file];
}

/**
 * What hidapi (through cast) reports when another process holds the Ledger: macOS opens HID devices exclusively, so
 * while one process waits on a signature, or Ledger Wallet (formerly Ledger Live) runs, every other open fails. The
 * two wordings seen on the Mac during the 46630 deploy are here word for word (safe.test.ts): cast's "Could not
 * connect to Ledger device … received an unexpected empty response", and `cast wallet address --ledger`'s "Error
 * opening device … already in use by another transport instance". cast prints the first for a locked device too, so
 * a locked device is retried as well: that costs the retries' 20 s and signs nothing. A rejection on the device
 * (0x6985), no device at all, or a closed app is not this, and is never retried.
 */
export const LEDGER_BUSY =
  /exclusive access|already open|0xe00002c5|hid_open_path|failed opening hid device|could not open (?:the )?hid device|libusb_error_busy|resource busy|device (?:is )?(?:already )?(?:busy|in use)|already in use by another transport|error opening device|could not connect to ledger device|unexpected empty response/i;

export function ledgerBusy(stderr: string): boolean {
  return LEDGER_BUSY.test(stderr);
}

export type CastResult = { readonly code: number; readonly stdout: string; readonly stderr: string };
export type CastSignOptions = {
  /** How many times to try while the device is busy. */
  readonly attempts?: number;
  readonly waitMs?: number;
  /** Runs `cast <args>`; tests swap it. */
  readonly run?: (args: string[]) => Promise<CastResult>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly say?: (line: string) => void;
};

async function runCast(args: string[]): Promise<CastResult> {
  const p = Bun.spawn(["cast", ...args], { stdout: "pipe", stderr: "pipe", stdin: "inherit" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
}

/**
 * Signs the typed-data file with cast; the Ledger prompts on its screen. While another process holds the device it
 * waits and tries again (5 times, 5 s apart by default), saying why; nothing was signed by a try that could not open it.
 */
export async function castSign(signer: Signer, file: string, o: CastSignOptions = {}): Promise<Hex> {
  const attempts = o.attempts ?? 5;
  const waitMs = o.waitMs ?? 5_000;
  const run = o.run ?? runCast;
  const sleep = o.sleep ?? Bun.sleep;
  const say = o.say ?? ((line: string) => console.error(line));
  for (let i = 1; ; i++) {
    const r = await run(castSignArgs(signer, file));
    if (r.code === 0) return normalizeSignature(r.stdout);
    if (signer.kind === "ledger" && ledgerBusy(r.stderr) && i < attempts) {
      say(
        `  The Ledger is in use by another process: a signature pending in another terminal, Ledger Wallet (quit it fully), or a` +
          ` \`cast wallet address --ledger\` check. Close it (and unlock the Ledger if it is locked); trying again in ${waitMs / 1000} s` +
          ` (attempt ${i + 1} of ${attempts}).`,
      );
      await sleep(waitMs);
      continue;
    }
    if (r.stderr.trim()) say(r.stderr.trim());
    if (signer.kind === "ledger" && ledgerBusy(r.stderr)) {
      throw new Error(
        `the Ledger stayed in use by another process for ${attempts} tries (or stayed locked): quit Ledger Wallet and any other cast or safe.ts, unlock it, then run again`,
      );
    }
    throw new Error("cast wallet sign failed (is the Ledger unlocked, with the Ethereum app open?)");
  }
}

/**
 * A fresh timelock salt for a one-off call (`safe.ts op`): keccak256(call ‖ time ‖ 16 random bytes). OpenZeppelin's
 * TimelockController never reschedules an operation id it has executed, so the same call with the same salt can run
 * only once; a second unpause of the same market needs a new salt, and `op execute` needs the one `op schedule` printed.
 */
export function freshSalt(call: Hex, nowMs: number = Date.now(), random: Uint8Array = crypto.getRandomValues(new Uint8Array(16))): Hex {
  return keccak256(concat([call, toHex(BigInt(nowMs), { size: 8 }), toHex(random)]));
}

/** The calls of a Safe Transaction Builder file, as `Call`s. */
export function builderCalls(doc: unknown): Call[] {
  const txs = (doc as { transactions?: unknown }).transactions;
  if (!Array.isArray(txs)) throw new Error("not a Safe Transaction Builder file: no transactions[]");
  return txs.map((t, i) => {
    const o = t as { to?: unknown; value?: unknown; data?: unknown };
    if (typeof o.to !== "string" || typeof o.data !== "string") throw new Error(`transactions[${i}]: no to or data`);
    if (o.value !== undefined && String(o.value) !== "0") throw new Error(`transactions[${i}]: carries value`);
    return { to: getAddress(o.to), data: o.data.toLowerCase() as Hex };
  });
}

/** The first difference between two call lists, or null when they are the same calls in the same order. */
export function diffCalls(a: readonly Call[], b: readonly Call[]): string | null {
  if (a.length !== b.length) return `${a.length} calls against ${b.length}`;
  for (let i = 0; i < a.length; i++) {
    if (getAddress(a[i]!.to) !== getAddress(b[i]!.to)) return `call ${i}: to ${a[i]!.to} against ${b[i]!.to}`;
    if (a[i]!.data.toLowerCase() !== b[i]!.data.toLowerCase()) return `call ${i}: the calldata differs`;
  }
  return null;
}
