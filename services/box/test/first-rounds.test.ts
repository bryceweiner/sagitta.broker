// scripts/first-rounds.ts, the poster of the launch feeds' first rounds between the deploy's two passes: what each feed is
// asked as, core.json read field by field, every feed asked until it holds a round or the deadline passes, a dry run that
// sends nothing. relay-fill-anvil.test.ts runs it against the real deploy on a local node.

import { describe, expect, test } from "bun:test";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { HYPE_USD, sourceOf } from "@sagitta/sdk";
import { type Address, getAddress, type Hex } from "viem";
import { DEFAULT_HOURS, firstRounds, kindOf, type LaunchFeed, readCore } from "../scripts/first-rounds";
import type { FeedFacts } from "../src/signer/chain";
import type { SignerApi } from "../src/signer/client";
import type { RoundJson, SignResponse } from "../src/signer/protocol";

const STOCK = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks")!;
const SOL = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;
const POSTER = "0x00000000000000000000000000000000000000aa" as Address;
const feed = (n: number) => getAddress(`0x000000000000000000000000000000000000f${n.toString(16).padStart(3, "0")}`);
const FEEDS: LaunchFeed[] = [
  { feed: feed(1), symbol: STOCK.ticker, description: `${STOCK.symbol} / USD`, source: sourceOf(STOCK.mint) },
  { feed: feed(2), symbol: SOL.key, description: SOL.name, source: sourceOf(SOL.feed) },
  { feed: feed(3), symbol: "HYPE", description: HYPE_USD.description, source: HYPE_USD.source },
];

describe("scripts/first-rounds.ts", () => {
  test("each feed is asked as what it relays: a stock token's sample, a copied Chainlink round, HYPE's mid", () => {
    expect(FEEDS.map((f) => kindOf(f.source))).toEqual(["stock", "feed", "hype"]);
  });

  test("the default deadline holds six heartbeats of the slowest copied feed: an hour, not Robinhood Chain's day", () => {
    // this line's 13 feeds beat every 180 to 600 s (sol-chainlink.ts, from Chainlink's directory); a launch-day step that
    // cannot get a first round reports it within the hour
    const slowest = Math.max(...SOL_CHAINLINK_FEEDS.map((f) => f.heartbeat));
    expect(slowest).toBeLessThanOrEqual(600);
    expect(DEFAULT_HOURS * 3_600).toBeGreaterThanOrEqual(6 * slowest);
    expect(DEFAULT_HOURS).toBe(1);
  });

  test("core.json: the relay's settings and the feed rows, each checked", () => {
    const core = { chainId: 99_901, startBlock: 12_000_000, signerSet: "0x0000000000000000000000000000000000005e75", registry: "0x0000000000000000000000000000000000000e91", hypeUsd: feed(3), feeds: [{ symbol: "AAPL", source: FEEDS[0]!.source, feed: feed(1), decimals: 18, description: "AAPLx / USD", feedClass: "Equity24x5" }] };
    const r = readCore(JSON.stringify(core));
    expect(r).toMatchObject({ chainId: 99_901, startBlock: 12_000_000, hypeUsd: feed(3), feeds: [{ feed: feed(1), symbol: "AAPL", description: "AAPLx / USD" }] });
    expect(() => readCore(JSON.stringify({ ...core, registry: "nope" }))).toThrow("registry is not an address");
    expect(() => readCore(JSON.stringify({ ...core, feeds: [{ ...core.feeds[0], source: "0x12" }] }))).toThrow("feeds[0]");
    expect(readCore(JSON.stringify({ ...core, hypeUsd: null })).hypeUsd).toBeNull();
  });

  test("asks until every feed holds a round: posts each one signed, leaves one already there, names what still waits", async () => {
    const rounds = new Map<Address, boolean>([[feed(4), true]]);
    const asked: string[] = [];
    let t = 0;
    let solReady = false;
    const reply = (req: { feed: string; poster: string }, round: RoundJson | null, why = "waiting"): SignResponse => ({
      signer: "0x01",
      feed: req.feed,
      chainId: 99_901,
      poster: req.poster,
      round,
      digest: round ? "0x02" : null,
      signature: round ? `0x${"11".repeat(65)}` : null,
      refused: round ? [] : [{ why, cause: "window" }],
    });
    const round = (n: number): RoundJson => ({ answer: String(n), observedAt: 1_000 + n, ref: String(n), flags: 0 });
    const signer = {
      stock: async (r: { feed: string; poster: string; listing?: boolean }) => (asked.push(`stock:${r.listing}`), reply(r, round(1))),
      feed: async (r: { feed: string; poster: string; listing?: boolean }) => (asked.push(`feed:${r.listing}`), reply(r, solReady ? round(2) : null, "the newest round has too little of its window left")),
      hype: async (r: { feed: string; poster: string }) => (asked.push("hype"), reply(r, round(3))),
      hot: async () => {},
    } as unknown as SignerApi;
    const posted: [Address, RoundJson, Hex][] = [];
    const r = await firstRounds({
      feeds: [...FEEDS, { feed: feed(4), symbol: "BTC", description: "BTC / USD", source: sourceOf(SOL_CHAINLINK_FEEDS.find((f) => f.key === "BTC")!.feed) }],
      poster: POSTER,
      signer,
      reads: { feed: async (f) => ({ feed: f, owner: POSTER, source: "0x", decimals: 8, latest: rounds.get(f) ? ({ n: 1n } as FeedFacts["latest"]) : null }) },
      post: async (f, rd, sig) => {
        posted.push([f, rd, sig]);
        rounds.set(f, true);
        return "0xabc";
      },
      log: () => {},
      deadlineMs: 60_000,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        if (t >= 10_000) solReady = true;
      },
    });
    expect(r.posted).toEqual([feed(1), feed(3), feed(2)]);
    expect(r.held).toEqual([feed(4)]);
    expect(r.waiting).toEqual([]);
    expect(posted.map(([f, rd]) => [f, rd.answer])).toEqual([
      [feed(1), "1"],
      [feed(3), "3"],
      [feed(2), "2"],
    ]);
    // listing rounds for the stock and the copied feed; HYPE/USD's cadence makes its first round due
    expect(asked.slice(0, 3)).toEqual(["stock:true", "feed:true", "hype"]);
  });

  test("at the deadline what still waits is named with why; a dry run computes and sends nothing", async () => {
    let t = 0;
    const refuse = async (r: { feed: string; poster: string }) => ({ signer: "0x01", feed: r.feed, chainId: 1, poster: r.poster, round: null, digest: null, signature: null, refused: [{ why: "no Jupiter sample at or past the threshold yet", cause: "window" as const }] });
    const signer = { stock: refuse, feed: refuse, hype: refuse, hot: async () => {} } as unknown as SignerApi;
    const r = await firstRounds({ feeds: [FEEDS[0]!], poster: POSTER, signer, reads: { feed: async (f) => ({ feed: f, owner: POSTER, source: "0x", decimals: 18, latest: null }) }, post: async () => "0x", log: () => {}, deadlineMs: 5_000, now: () => t, sleep: async (ms) => void (t += ms) });
    expect(r.waiting).toEqual([{ feed: FEEDS[0]!, why: "no Jupiter sample at or past the threshold yet" }]);
    const sent: unknown[] = [];
    const dry = {
      stock: async (q: { feed: string; poster: string; dryRun?: boolean }) => ({ signer: "0x01", feed: q.feed, chainId: 1, poster: q.poster, round: { answer: "5", observedAt: 9, ref: "7", flags: 0 }, digest: "0x02", signature: q.dryRun ? null : "0x03", refused: [] }),
      hot: async () => {},
    } as unknown as SignerApi;
    const lines: string[] = [];
    const d = await firstRounds({ feeds: [FEEDS[0]!], poster: POSTER, signer: dry, reads: { feed: async (f) => ({ feed: f, owner: POSTER, source: "0x", decimals: 18, latest: null }) }, post: async (...a) => (sent.push(a), "0x"), log: (l) => lines.push(l), deadlineMs: 5_000, dryRun: true, now: () => 0, sleep: async () => {} });
    expect(sent).toEqual([]);
    expect(d.posted).toEqual([]);
    expect(lines.join("\n")).toContain("would post answer 5 observed at 9 (dry run)");
  });
});
