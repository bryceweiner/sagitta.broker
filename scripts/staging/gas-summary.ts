#!/usr/bin/env bun
// The gas of a staging run on Elysium's testnet: every receipt of StagingDeploy's forge broadcasts (both passes; forge
// keeps each run beside run-latest.json) and every transaction the TypeScript tools logged to gas.jsonl (smoke.ts, the
// proposer's and the Safe's transactions of safe.ts). Prints a table, the HYPE at the testnet's 0.1 gwei floor and at
// mainnet's 0.5 gwei, and writes gas-summary.json beside gas.jsonl: the measured side of the funding table
// (docs/owner-checklist.md).
//
// usage: bun scripts/staging/gas-summary.ts <forge broadcast dir> <staging dir>
//        e.g. contracts/broadcast contracts/deployments/99801

import { readdirSync } from "node:fs";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";

type Receipt = { gasUsed: string; transactionHash: string };
type Tx = { contractName?: string | null; function?: string | null; transactionType?: string };
type Run = { transactions: Tx[]; receipts: Receipt[] };

const [broadcast, dir] = Bun.argv.slice(2);
if (!broadcast || !dir) {
  console.error("usage: bun scripts/staging/gas-summary.ts <forge broadcast dir> <staging dir>");
  process.exit(1);
}

const rows: { step: string; gasUsed: number }[] = [];
const scripts: { script: string; transactions: number; gasUsed: number }[] = [];
const seen = new Set<string>();
const runDir = `${broadcast}/StagingDeploy.s.sol/${ELYSIUM_TESTNET.id}`;
let files: string[] = [];
try {
  files = readdirSync(runDir).filter((f) => /^run-\d+\.json$/.test(f)).sort();
} catch {
  // no broadcast yet
}
for (const f of files) {
  const run = (await Bun.file(`${runDir}/${f}`).json()) as Run;
  let sum = 0;
  let n = 0;
  run.receipts.forEach((r, i) => {
    if (seen.has(r.transactionHash)) return;
    seen.add(r.transactionHash);
    const t = run.transactions[i];
    const gas = Number(BigInt(r.gasUsed));
    sum += gas;
    n++;
    rows.push({ step: `StagingDeploy (${f}): ${t?.function ?? (t?.contractName ? `create ${t.contractName}` : (t?.transactionType ?? "tx"))}`, gasUsed: gas });
  });
  if (n) scripts.push({ script: `StagingDeploy.s.sol ${f}`, transactions: n, gasUsed: sum });
}
const log = Bun.file(`${dir}/gas.jsonl`);
if (await log.exists()) {
  for (const line of (await log.text()).trim().split("\n").filter(Boolean)) {
    const r = JSON.parse(line) as { step: string; gasUsed: number };
    rows.push({ step: r.step, gasUsed: r.gasUsed });
  }
}
for (const r of rows) console.log(`${r.step.slice(0, 72).padEnd(72)} ${String(r.gasUsed).padStart(11)}`);
const total = rows.reduce((a, r) => a + r.gasUsed, 0);
for (const s of scripts) console.log(`${s.script}: ${s.transactions} transactions, ${s.gasUsed} gas`);
const hype = (wei: bigint) => (Number(wei) / 1e18).toFixed(6);
const atTestnet = BigInt(total) * ELYSIUM_TESTNET.minBaseFeeWei;
const atMainnet = BigInt(total) * ELYSIUM.minBaseFeeWei;
console.log(`total: ${rows.length} transactions, ${total} gas = ${hype(atTestnet)} HYPE at the testnet's 0.1 gwei floor, ${hype(atMainnet)} HYPE at mainnet's 0.5 gwei`);
await Bun.write(`${dir}/gas-summary.json`, `${JSON.stringify({ scripts, transactions: rows, total, hypeAtTestnetFloor: hype(atTestnet), hypeAtMainnetFloor: hype(atMainnet) }, null, 2)}\n`);

export {};
