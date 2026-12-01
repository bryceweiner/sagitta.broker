// The "30 clean days" check of core.md §7.4, off chain and fast: every launch feed's rounds over the last N days
// (default 30), read in Multicall3 batches, crossing phases as script/DeployCore.sol's _cleanHistory does, checked with
// the SDK's bit-exact FeedMath mirror (feedTickWad, isStep: a move of 1.2214× or more between consecutive valid answers,
// invalid answers passed over). Read-only. script/Deploy.s.sol runs the same check on chain in its preflight, one
// storage read at a time, which over a remote RPC takes hours for the ~40,000 rounds of 30 days; run this first to
// know the answer in a few minutes (docs/runbooks/mainnet.md, section 3.1). On 2026-11-07: 39,334 rounds, all 58 clean.
//
//   RH_RPC_URL=<endpoint> bun scripts/feed-history.ts [--days 30] [--at <launchTime>]
//
// RH_RPC_URL is never printed (default: the official RPC). --at picks the launch set: before the deploy leave it out
// (the set a deploy now would list); after it, pass core.json's launchTime (jq .launchTime contracts/deployments/4663/
// core.json), the very set run() scheduled and recheck() reads, so a 24/7 feed turning eligible meanwhile changes nothing.
//
// Exit 0 when every feed is clean, 1 when any has a step (each is named), 2 on a read failure.

import { INFRA, launchFeedsAt, MAINNET } from "@sagitta/config";
import { feedTickWad, isStep } from "@sagitta/sdk";
import { parseArgs } from "node:util";
import { createPublicClient, http, parseAbi, type Address } from "viem";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { days: { type: "string", default: "30" }, at: { type: "string" } }, strict: true });
const days = Number(values.days);
if (!Number.isInteger(days) || days < 1 || days > 365) {
  console.error("--days is a whole number of days from 1 to 365");
  process.exit(64);
}
const url = process.env.RH_RPC_URL || MAINNET.publicRpc;
const client = createPublicClient({ transport: http(url, { fetchOptions: { headers: { "user-agent": "sagitta-feed-history/1.0" } }, retryCount: 5, timeout: 60_000 }) });
const PROXY = parseAbi([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function getRoundData(uint80) view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)",
  "function phaseAggregators(uint16) view returns (address)",
]);
const AGG = parseAbi(["function decimals() view returns (uint8)"]);
const multicallAddress = INFRA.multicall3 as Address;

type Round = { answer: bigint; updatedAt: bigint } | null;

/** Rounds [from, to] of `phase` through the proxy, in one or more multicalls; null for a round the proxy does not serve. */
async function rounds(proxy: Address, phase: bigint, from: bigint, to: bigint): Promise<Round[]> {
  const ids: bigint[] = [];
  for (let n = to; n >= from; n--) ids.push((phase << 64n) | n);
  const out: Round[] = [];
  for (let i = 0; i < ids.length; i += 150) {
    const res = await client.multicall({
      contracts: ids.slice(i, i + 150).map((id) => ({ address: proxy, abi: PROXY, functionName: "getRoundData" as const, args: [id] as const })),
      allowFailure: true,
      multicallAddress,
    });
    for (const r of res) out.push(r.status === "success" && r.result[3] !== 0n ? { answer: r.result[1], updatedAt: r.result[3] } : null);
  }
  return out;
}

/** The top round of an earlier phase (rounds are contiguous from 1), or 0 when it has none. */
async function phaseTop(proxy: Address, phase: bigint): Promise<bigint> {
  const has = async (n: bigint) => (await rounds(proxy, phase, n, n))[0] !== null;
  if (!(await has(1n))) return 0n;
  let lo = 1n;
  let hi = 2n;
  while (hi < 1n << 64n && (await has(hi))) [lo, hi] = [hi, hi * 2n];
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (await has(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

async function decimalsOf(proxy: Address, phase: bigint): Promise<bigint> {
  const agg = await client.readContract({ address: proxy, abi: PROXY, functionName: "phaseAggregators", args: [Number(phase)] });
  return BigInt(await client.readContract({ address: agg, abi: AGG, functionName: "decimals" }));
}

const at = values.at === undefined ? null : Number(values.at);
if (at !== null && (!Number.isSafeInteger(at) || at < 1_700_000_000 || at > 4_000_000_000)) {
  console.error("--at is core.json's launchTime: unix seconds");
  process.exit(64);
}
const head = await client.getBlock();
const cutoff = head.timestamp - BigInt(days) * 86_400n;
// the launch set: core.json's launchTime once run() wrote it, else the set a deploy now would list (one feed per asset,
// each stock on its 24/7 feed once that one is eligible)
const LAUNCH_FEEDS = launchFeedsAt(at ?? Number(head.timestamp));
console.log(`launch set at ${at === null ? `the chain's head time ${head.timestamp}` : `launchTime ${at}`}: ${LAUNCH_FEEDS.length} feeds`);
let failed = 0;
let total = 0;
try {
  for (const f of LAUNCH_FEEDS) {
    const [id, latest] = await client.readContract({ address: f.proxy, abi: PROXY, functionName: "latestRoundData" });
    let phase = id >> 64n;
    let n = id & ((1n << 64n) - 1n);
    let dec = await decimalsOf(f.proxy, phase);
    let prev = feedTickWad(latest, dec);
    let walked = 0;
    let step: string | null = null;
    // newest first, a window of up to 300 rounds at a time, until a round older than the cutoff
    walk: for (;;) {
      if (n <= 1n) {
        if (phase <= 1n) break;
        phase -= 1n;
        n = (await phaseTop(f.proxy, phase)) + 1n;
        if (n === 1n) continue;
        dec = await decimalsOf(f.proxy, phase);
      }
      const from = n - 1n > 300n ? n - 300n : 1n;
      const got = await rounds(f.proxy, phase, from, n - 1n);
      for (const r of got) {
        n -= 1n;
        if (!r) continue;
        if (r.updatedAt < cutoff) break walk;
        walked++;
        const t = feedTickWad(r.answer, dec);
        if (!t.ok) continue;
        if (prev.ok && isStep(prev.tick - t.tick)) {
          step = `a step at round ${(phase << 64n) | n} (${r.answer} to the next answer)`;
          break walk;
        }
        prev = t;
      }
    }
    total += walked;
    if (step) failed++;
    console.log(`${f.symbol.padEnd(10)} ${String(walked).padStart(5)} rounds  ${step ? `FAILS: ${step}` : "clean"}`);
  }
} catch (err) {
  console.error(`a read failed: ${err instanceof Error ? (err.message.split("\n")[0] ?? "").replaceAll(url, "[endpoint]") : String(err)}`);
  process.exit(2);
}
console.log(`${LAUNCH_FEEDS.length} feeds, ${total} rounds over ${days} days to block ${head.number}: ${failed === 0 ? "every feed clean" : `${failed} with a step`}`);
process.exit(failed === 0 ? 0 : 1);
