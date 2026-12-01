// How far behind each origin chain's final data runs, for the memecoin markets' fill lag (docs/params-elysium.md,
// "Memecoins"): a relayed pool round at time T can be signed only once every mark it averages is final on its origin
// chain. Sampled over time, read-only, from public endpoints:
// - Solana: the confirmed and finalized tips (getSlot) and their block times (getBlockTime), against this machine's
//   clock. The public endpoint balances calls across nodes, so each tip is compared with the clock, never with a tip
//   another node answered.
// - Robinhood Chain: the `latest` (the sequencer's head, soft-confirmed), `safe` (in a batch posted to the parent chain)
//   and `finalized` (that batch's parent block final) blocks, each block's timestamp and parent-chain height.
// - Elysium: its head's timestamp against the clock (a round posts only once Elysium's clock reaches its observation
//   time) and its own `safe` and `finalized` tags.

import { ELYSIUM } from "@sagitta/config/elysium";
import type { Hex } from "viem";
import { OFFICIAL, Rpc, type Endpoint } from "../lib/rpc";

export const SOLANA_PUBLIC: Endpoint = { name: "solana public", url: "https://api.mainnet-beta.solana.com", minIntervalMs: 250 };
export const ELYSIUM_PUBLIC: Endpoint = { name: "kinetiq public", url: ELYSIUM.publicRpc, minIntervalMs: 100 };

type Block = { number: Hex; timestamp: Hex; l1BlockNumber?: Hex };

export interface FinalitySample {
  /** This machine's clock when the sample started, unix milliseconds. */
  readonly at: number;
  readonly solana: { readonly confirmed: { slot: number; blockTime: number; lagS: number }; readonly finalized: { slot: number; blockTime: number; lagS: number } } | null;
  readonly rh: { readonly latest: Tag; readonly safe: Tag; readonly finalized: Tag } | null;
  readonly elysium: { readonly latest: Tag; readonly safe: Tag; readonly finalized: Tag } | null;
}

/** A tagged block: its number, timestamp, parent-chain height and its timestamp's distance behind the clock when read. */
export interface Tag {
  readonly number: number;
  readonly timestamp: number;
  readonly l1: number | null;
  readonly lagS: number;
}

const solana = new Rpc(SOLANA_PUBLIC);
const rh = new Rpc(OFFICIAL);
const ely = new Rpc(ELYSIUM_PUBLIC);

async function solanaTip(commitment: "confirmed" | "finalized") {
  const slot = await solana.call<number>("getSlot", [{ commitment }]);
  const read = Date.now();
  const blockTime = await solana.call<number>("getBlockTime", [slot]);
  return { slot, blockTime, lagS: read / 1000 - blockTime };
}

async function tag(rpc: Rpc, t: "latest" | "safe" | "finalized"): Promise<Tag> {
  const b = await rpc.call<Block>("eth_getBlockByNumber", [t, false]);
  const read = Date.now();
  const timestamp = Number(BigInt(b.timestamp));
  return { number: Number(BigInt(b.number)), timestamp, l1: b.l1BlockNumber ? Number(BigInt(b.l1BlockNumber)) : null, lagS: read / 1000 - timestamp };
}

const settle = async <T>(p: Promise<T>): Promise<T | null> => p.catch((err: unknown) => (console.warn(`  ${(err as Error).message}`), null));

/** One sample of all three chains. A chain whose read fails reads null in it. */
export async function sampleFinality(): Promise<FinalitySample> {
  const at = Date.now();
  const [s, r, e] = await Promise.all([
    settle((async () => ({ confirmed: await solanaTip("confirmed"), finalized: await solanaTip("finalized") }))()),
    settle((async () => ({ latest: await tag(rh, "latest"), safe: await tag(rh, "safe"), finalized: await tag(rh, "finalized") }))()),
    settle((async () => ({ latest: await tag(ely, "latest"), safe: await tag(ely, "safe"), finalized: await tag(ely, "finalized") }))()),
  ]);
  return { at, solana: s, rh: r, elysium: e };
}

/** min, median, p95 and max of a list. */
export function stats(xs: readonly number[]): { n: number; min: number; median: number; p95: number; max: number } | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]!;
  return { n: s.length, min: s[0]!, median: q(0.5), p95: q(0.95), max: s[s.length - 1]! };
}

/** The lags a set of samples shows, in seconds (and blocks where blocks matter). */
export function summarize(samples: readonly FinalitySample[]) {
  const pick = (f: (x: FinalitySample) => number | undefined) => stats(samples.map(f).filter((x): x is number => typeof x === "number" && Number.isFinite(x)));
  return {
    samples: samples.length,
    spanS: samples.length ? Math.round((samples[samples.length - 1]!.at - samples[0]!.at) / 1000) : 0,
    solana: {
      confirmedBehindClockS: pick((x) => x.solana?.confirmed.lagS),
      finalizedBehindClockS: pick((x) => x.solana?.finalized.lagS),
      finalizedBehindConfirmedS: pick((x) => (x.solana ? x.solana.confirmed.blockTime - x.solana.finalized.blockTime : undefined)),
      finalizedBehindConfirmedSlots: pick((x) => (x.solana ? x.solana.confirmed.slot - x.solana.finalized.slot : undefined)),
    },
    rh: {
      headBehindClockS: pick((x) => x.rh?.latest.lagS),
      safeBehindHeadS: pick((x) => (x.rh ? x.rh.latest.timestamp - x.rh.safe.timestamp : undefined)),
      finalizedBehindHeadS: pick((x) => (x.rh ? x.rh.latest.timestamp - x.rh.finalized.timestamp : undefined)),
      safeBehindHeadBlocks: pick((x) => (x.rh ? x.rh.latest.number - x.rh.safe.number : undefined)),
      finalizedBehindHeadBlocks: pick((x) => (x.rh ? x.rh.latest.number - x.rh.finalized.number : undefined)),
      finalizedBehindHeadParentBlocks: pick((x) => (x.rh?.latest.l1 != null && x.rh.finalized.l1 != null ? x.rh.latest.l1 - x.rh.finalized.l1 : undefined)),
    },
    elysium: {
      headBehindClockS: pick((x) => x.elysium?.latest.lagS),
      safeBehindHeadS: pick((x) => (x.elysium ? x.elysium.latest.timestamp - x.elysium.safe.timestamp : undefined)),
      finalizedBehindHeadS: pick((x) => (x.elysium ? x.elysium.latest.timestamp - x.elysium.finalized.timestamp : undefined)),
    },
  };
}

/** Samples every `everyS` seconds for `minutes`, printing each, and returns them. */
export async function sampleOverTime(minutes: number, everyS: number): Promise<FinalitySample[]> {
  const out: FinalitySample[] = [];
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end) {
    const started = Date.now();
    const s = await sampleFinality();
    out.push(s);
    const f = (x: number | undefined) => (x === undefined ? "-" : x.toFixed(1));
    console.log(
      `${new Date(s.at).toISOString()}  solana finalized ${f(s.solana?.finalized.lagS)} s behind the clock (confirmed ${f(s.solana?.confirmed.lagS)})  ` +
        `rh head ${f(s.rh?.latest.lagS)} s, safe ${s.rh ? s.rh.latest.timestamp - s.rh.safe.timestamp : "-"} s and finalized ${s.rh ? s.rh.latest.timestamp - s.rh.finalized.timestamp : "-"} s behind the head  ` +
        `elysium head ${f(s.elysium?.latest.lagS)} s`,
    );
    const wait = everyS * 1000 - (Date.now() - started);
    if (wait > 0 && Date.now() + wait < end) await Bun.sleep(wait);
    else if (Date.now() + wait >= end) break;
  }
  return out;
}
