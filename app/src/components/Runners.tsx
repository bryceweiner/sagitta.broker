// Runners: what's moving on the chain right now (/api/runners, GeckoTerminal and DexScreener behind the API), one card
// each, badged as what it is: a tokenized stock, a launchpad coin, or a major with a feed (owner, 2026-11-07). Stocks
// lead the strip, then the API's order, and the chips above filter by badge. Each card has one door: its market when it
// has one, else /new already filled in to list it, else a line on what it still lacks. On Elysium the strip shows the
// board's memecoins from all three origins (lib/runners.ts boardRunners), each card with its origin badge.
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { client, type Runner, type RunnerBadge } from "../data";
import { usePoll } from "../hooks";
import { hype, lev } from "../lib/format";
import { isRunnerBadge, RUNNER_BADGES, runnerOrder, runnerPath } from "../lib/runners";
import { companyOf } from "../lib/stocks";
import { TokenMark } from "./Brand";
import { OriginChip } from "./Origin";
import { Delta } from "./Pulse";
import { Tweet } from "./Share";

export { isRunnerBadge, RUNNER_BADGES, runnerOrder, runnerPath };

const MAX = 12;
const mcap = (n: number | null) => (n !== null && n > 0 ? `$${n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: n >= 1e5 ? 1 : 0 })}` : "—");
const levOf = (x: number | null) => lev(x === null ? NaN : x);

/** The badges in strip order, stocks first, with their chip names. */
export const BADGE_LABEL: Record<RunnerBadge, string> = { stock: "Stock", launchpad: "Coin", major: "Major" };
const BADGE_PLURAL: Record<RunnerBadge, string> = { stock: "Stocks", launchpad: "Coins", major: "Majors" };
const BADGE_TITLE: Record<RunnerBadge, string> = {
  stock: "A tokenized stock, priced from its own market",
  launchpad: "A launchpad coin, priced by its own pool",
  major: "A major coin with its own feed",
};

/** Stocks first, then the API's order. */
/** A stock's ticker reads plain (TSLA), as a brokerage shows it; a coin's as a cashtag. */
const tickerOf = (r: Pick<Runner, "badge" | "symbol">) => (r.badge === "stock" ? r.symbol : `$${r.symbol}`);

export function Runners() {
  const { data } = usePoll(() => client.runners(), [], 30_000);
  const [badge, setBadge] = useState<RunnerBadge | null>(null);
  const all = useMemo(() => runnerOrder(data ?? []), [data]);
  if (!data || data.length === 0) return null;
  const counts = Object.fromEntries(RUNNER_BADGES.map((b) => [b, all.filter((r) => r.badge === b).length])) as Record<RunnerBadge, number>;
  const cards = (badge ? all.filter((r) => r.badge === badge) : all).slice(0, MAX);
  const trading = cards.filter((r) => r.market).length;
  const ready = cards.filter((r) => !r.market && runnerPath(r)).length;
  return (
    <section className="runners" aria-label="Runners">
      <div className="runners-top">
        <h2 className="micro runners-head">
          <span className="live-dot" aria-hidden />
          Runners · the day's biggest swings
        </h2>
        <span className="seg" role="group" aria-label="What it is">
          <button type="button" aria-pressed={badge === null} onClick={() => setBadge(null)}>
            All <span className="num">{all.length}</span>
          </button>
          {RUNNER_BADGES.map((b) => (
            <button key={b} type="button" aria-pressed={badge === b} onClick={() => setBadge(b)} title={BADGE_TITLE[b]}>
              {BADGE_PLURAL[b]} <span className="num">{counts[b]}</span>
            </button>
          ))}
        </span>
        <span className="micro right num">
          {trading ? `${trading} with a market` : ""}
          {trading && ready ? " · " : ""}
          {ready ? (
            <Link to="/new" className="runners-cta">
              {ready} ready to list →
            </Link>
          ) : null}
        </span>
      </div>
      {cards.length ? (
        <div className="runners-strip">
          {cards.map((r) => (
            <RunnerCard key={`${r.badge}:${r.address}`} r={r} />
          ))}
        </div>
      ) : (
        <p className="micro cat-empty">No {badge ? BADGE_PLURAL[badge].toLowerCase() : "runners"} moving right now.</p>
      )}
    </section>
  );
}

/** A stock's, a launchpad coin's or a major's badge: the stock one in the board's stock accent. */
export function RunnerBadgeChip({ badge }: { badge: RunnerBadge }) {
  return (
    <span className={`chip ${badge}`} title={BADGE_TITLE[badge]}>
      {BADGE_LABEL[badge]}
    </span>
  );
}

export function RunnerCard({ r }: { r: Runner }) {
  const chg = r.chg24 ?? 0;
  const path = runnerPath(r);
  const tick = tickerOf(r);
  const own = r.badge === "stock" ? companyOf(r.name) : null;
  const company = own && own.toUpperCase() !== r.symbol.toUpperCase() ? own : null;
  const text = `${tick} moved ${chg >= 0 ? "+" : ""}${chg.toFixed(1)}% in 24h. ${r.market ? "Long or short it at 100× on Sagitta." : "List it on Sagitta and take a side at 100×."}`;
  return (
    <article className={`runner ${r.badge} ${r.market ? "live" : path ? "ready" : "wait"}`}>
      <div className="runner-head">
        <TokenMark ticker={r.symbol} kind={r.badge === "stock" ? "stock" : r.badge === "major" ? "feed" : "coin"} size={24} />
        <span className="runner-sym" title={r.name}>
          {tick}
        </span>
        <RunnerBadgeChip badge={r.badge} />
        <OriginChip origin={r.origin} />
        <Tweet text={text} path={path ?? "/"} />
      </div>
      {company && <span className="stock-name runner-co">{company}</span>}
      <div className="runner-nums num">
        <Delta x={chg / 100} dp={1} />
        <span className="muted">{!r.market && r.listable && r.listable.depthEth > 0 ? `${hype(r.listable.depthEth, 1)} deep` : `mc ${mcap(r.mc)}`}</span>
      </div>
      {r.market ? (
        <Link className="runner-act up" to={path!}>
          Go long · {levOf(r.market.levUp)}
        </Link>
      ) : path ? (
        <Link className="runner-act list" to={path}>
          List {tick}
          {r.listable && r.listable.depthEth > 0 && r.listable.depthEth < 5 ? " · thin pool" : ""}
        </Link>
      ) : (
        <span className="runner-act off">{r.badge === "launchpad" ? "No pool to list on" : "No price feed for it on this chain"}</span>
      )}
    </article>
  );
}
