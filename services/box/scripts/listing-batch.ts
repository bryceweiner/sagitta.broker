// Builds a listing batch by hand, in the format the box's automatic listings write (src/listings/batch.ts): for a feed
// ops decided to list after the box held it (not a US equity feed, a second feed for one token, a hidden directory
// entry). One Safe Transaction Builder file of timelock schedule calls: blockCoin of the token when --token is given and
// it is not blocked yet (check it first), then setFeed; with --replaces, a stock's around-the-clock feed listed and its
// listed 24/5 feed switched off as one operation (the "24/7 only" pair). Sign it once, within 7 days, with
// scripts/staging/safe.ts batch, which checks every call again against Chainlink's directory: the stem and class must be
// the ones the directory entry fixes (a 24/5 stock: equity and its symbol; "(24/7)": crypto and <SYM>247; anything else:
// the directory's symbol and class). Pure: it reads nothing from the chain and sends nothing.
//
// On Elysium (--chain 99901 or 99801) a hand listing is a setFeed alone: --feed is the SignerSet's relayed feed of a
// listed source (SignerSet.predictFeed of an entry of the stock list or of the 13 Chainlink feeds), --stem and --class
// the ones feed identity fixes for that entry, and no --token or --replaces (safe.ts refuses blockCoin and the pair
// there; it checks the setFeed by the relayed feed identity against the record's SignerSet).
//
//   bun scripts/listing-batch.ts --chain 4663 --registry <addr> --timelock <addr> --delay 259200 \
//       --feed <Chainlink proxyAddress> --stem <1-12 letters/digits> --class equity|crypto \
//       [--token <stock token> --symbol <its symbol>] [--replaces <the stock's 24/5 proxy> --replaces-stem <its stem>] \
//       --out <file.safe.json>

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { feedId } from "@sagitta/sdk";
import { getAddress, isAddress, type Address } from "viem";
import { blockCoinOp, CRYPTO, EQUITY_24X5, pairOp, safeBatchJson, setFeedOp, stemBytes, type Op } from "../src/listings/batch";

const { values: v } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    chain: { type: "string" },
    registry: { type: "string" },
    timelock: { type: "string" },
    delay: { type: "string" },
    feed: { type: "string" },
    stem: { type: "string" },
    class: { type: "string" },
    token: { type: "string" },
    symbol: { type: "string" },
    replaces: { type: "string" },
    "replaces-stem": { type: "string" },
    out: { type: "string" },
  },
  strict: true,
});
const fail = (m: string): never => {
  console.error(`listing-batch: ${m}`);
  process.exit(64);
};
const address = (name: string, raw: string | undefined): Address => (raw && isAddress(raw) ? getAddress(raw) : fail(`--${name} <address> is required`));
const chainId = Number(v.chain ?? fail("--chain is required"));
const registry = address("registry", v.registry);
const timelock = address("timelock", v.timelock);
const proxy = address("feed", v.feed);
const delay = BigInt(v.delay ?? fail("--delay <seconds> is required (the timelock's getMinDelay())"));
const stem = v.stem ?? fail("--stem is required");
const feedClass = v.class === "equity" ? EQUITY_24X5 : v.class === "crypto" ? CRYPTO : fail("--class is equity or crypto");
const out = v.out ?? fail("--out <file> is required");
const ops: Op[] = [];
if (v.token) ops.push(blockCoinOp(registry, address("token", v.token), v.symbol ?? fail("--symbol goes with --token")));
const feed = { feedId: feedId(proxy), stem, symbol: v.symbol ?? stem, proxy };
if (v.replaces) {
  // the "24/7 only" pair: the 24/5 feed's Registry entry kept as it is (Equity24x5, its stem) but for listable
  if (feedClass !== CRYPTO) fail("--replaces goes with --class crypto: an around-the-clock feed lists in the Crypto class");
  const old = address("replaces", v.replaces);
  const oldStem = v["replaces-stem"] ?? fail("--replaces-stem <the 24/5 feed's stem> goes with --replaces");
  ops.push(pairOp(registry, feed, { feedId: feedId(old), proxy: old, feedClass: EQUITY_24X5, symbol: stemBytes(oldStem), stem: oldStem }));
} else ops.push(setFeedOp(registry, feed, feedClass));
writeFileSync(
  out,
  safeBatchJson(ops, {
    chainId,
    timelock,
    delay,
    createdAt: Date.now(),
    name: `Sagitta: list ${stem}`,
    description: `Schedules ${ops.length} timelock operation(s) (${ops.map((o) => o.kind).join(", ")}) with the ${delay} s delay; after it anyone may execute them.`,
  }),
);
for (const o of ops) console.log(`${o.label}: operation ${o.id}`);
console.log(`wrote ${out}: ${ops.length} schedule call(s) to the timelock ${timelock}`);
