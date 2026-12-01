// / — the board as a trading terminal: the rotating hero, a strip for the lead market and the live totals, then live
// traders | the hero chart | a ticket that opens the market and a box to list a new one, then every market in one
// ranked table (volume · newest · oldest · disparity, in ?sort=) in sections, stocks first, then crypto and the rest
// (owner, 2026-11-07), with siblings on the same stock ticker, token or feed grouped together, never hidden, then the
// runners strip (the board's memecoins from all three origins, each with its origin badge), the math and the house coin.
// Listing a coin from the site comes after launch, so the board offers no coin listing yet.
// Polled from /api/markets, /api/feed, /api/winners and /api/leaders.
import { Fragment, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { slugTag } from "@sagitta/sdk";
import { CatEmpty, CatFilter, useCatRows } from "../components/CatFilter";
import { Hero } from "../components/Hero";
import { fillsAt, OracleChip, ReadingBadge } from "../components/Oracle";
import { PinButton } from "../components/PinButton";
import { Delta, Flash, Rolling, Sparkline, useNow } from "../components/Pulse";
import { CardShare, marketShare, useRefWallet } from "../components/Share";
import { markKind, SideWord, TokenMark } from "../components/Brand";
import { SessionChip, StockBadge, StockName, TokenTag } from "../components/Stock";
import { OriginBadge } from "../components/Origin";
import { Runners } from "../components/Runners";
import { BowPots } from "../components/BowPots";
import { eventRow, HouseRules, MarketBar, Mark, moveOver, SortChips, TermChart, TraderList, type TRow } from "../components/Terminal";
import { CoinStrip } from "../components/CoinStrip";
import { DOCS_URL, FEE_SPLIT, HOUSE } from "../config";
import { client, SIDE, type Badge, type BurnStats, type Category, type Ev, type MarketStat, type MarketView, type Win } from "../data";
import { usePoll } from "../hooks";
import { usePrices } from "../hooks/price";
import { age, ago, hype, hypeNum, hypeWei, lev, quoteLabel, short, usdShort } from "../lib/format";
import { CAT_LABEL } from "../lib/category";
import { disparity, disparityLabel, houseTokenMarket, isHouse, leadMarket, oracleTag, pots, relation, siblingGroups, siblingTag, sortMarkets, thinSide, useSort, type Group } from "../lib/order";
import { tickerFor, tickerOf } from "../lib/stocks";
import { usePins } from "../lib/pins";
import { payShare } from "../lib/quote";

type Kind = "all" | Badge;
/** How a market is priced, by the badge it carries; only the badges some market on the board carries are offered. */
const KINDS: { id: Kind; label: string }[] = [
  { id: "all", label: "Every market" },
  { id: "relayed", label: "Relayed price" },
  { id: "history", label: "Pool history" },
  { id: "chainlink", label: "Chainlink" },
];
const HOUR = 3600;
const DAY = 86400;

/** Moves per market in the last hour, from the global feed. */
function movesByMarket(evs: Ev[] | undefined, now: number): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of evs ?? []) if (e.ts >= now - HOUR && (e.kind === "mint" || e.kind === "redeem")) m.set(e.market, (m.get(e.market) ?? 0) + 1);
  return m;
}

// ---- hero fallback: when the house chart is flat, show whichever live market moved most over its loaded window ----
function seriesMove(v: MarketView): number {
  const ps = v.oracle.series;
  return ps.length >= 2 ? ps[ps.length - 1]!.price / ps[0]!.price - 1 : 0;
}
function flatSeries(v: MarketView): boolean {
  const ps = v.oracle.series.map((p) => p.price);
  return ps.length < 8 || Math.max(...ps) / Math.min(...ps) - 1 < 0.002;
}
function biggestMover(all: MarketView[], not: MarketView | undefined): { v: MarketView; move: number } | null {
  let best: { v: MarketView; move: number } | null = null;
  for (const v of all) {
    if (v === not) continue;
    const move = seriesMove(v);
    if (!best || Math.abs(move) > Math.abs(best.move)) best = { v, move };
  }
  return best && Math.abs(best.move) > 0 ? best : null;
}

export default function Board() {
  const { data, error, loading } = usePoll(() => client.markets(), [], 6_000);
  const feed = usePoll(() => client.feed(), [], 6_000);
  const wins = usePoll(() => client.winners(), [], 20_000);
  const stats = usePoll(() => client.marketStats(24), [], 30_000);
  const now = useNow(5_000);
  const [kind, setKind] = useState<Kind>("all");
  const [pinsOnly, setPinsOnly] = useState(false);
  const [sort, setSort] = useSort();
  const pins = usePins();
  const views = useMemo(() => data?.markets ?? [], [data]);
  const moves = useMemo(() => movesByMarket(feed.data, now), [feed.data, now]);
  // stocks lead: the hero is the biggest open stock market, then any stock, then the house coin. A flat chart hands the
  // slot to the market that moved most, except a stock's: a closed session is worth showing too
  const lead = useMemo(() => leadMarket(views, stats.data) ?? undefined, [views, stats.data]);
  const mover = useMemo(() => (lead && lead.category !== "stock" && flatSeries(lead) ? biggestMover(views, lead) : null), [views, lead]);
  const hero = mover?.v ?? lead;
  const bucket = useMemo(() => views.filter((v) => (!pinsOnly || pins.isPinned(v)) && (kind === "all" || v.oracle.badge === kind)), [views, kind, pinsOnly, pins]);
  const kinds = useMemo(() => KINDS.filter((k) => k.id === "all" || views.some((v) => v.oracle.badge === k.id)), [views]);
  const { cat, setCat, counts, filtered } = useCatRows(bucket, (v) => v.category);
  const statsState = stats.data ? "ok" : stats.loading ? "loading" : "error";
  // the chosen order in sections, stocks first; siblings pulled up under their best-ranked member. Inside a section the
  // house coin's group comes first for everyone, then your pinned groups (the ♥ keeps a market at the top of its
  // section), then the rest
  const sections = useMemo(() => {
    const gs = siblingGroups(sortMarkets(filtered, stats.data, sort).rows);
    const members = (g: Group) => [g.lead, ...g.siblings];
    const house = (g: Group) => members(g).some(isHouse);
    const pinned = (g: Group) => !house(g) && members(g).some((v) => pins.isPinned(v));
    const out: { cat: Category; groups: Group[] }[] = [];
    for (const g of gs) {
      const last = out[out.length - 1];
      if (last && last.cat === g.lead.category) last.groups.push(g);
      else out.push({ cat: g.lead.category, groups: [g] });
    }
    return out.map((x) => ({ ...x, groups: [...x.groups.filter(house), ...x.groups.filter(pinned), ...x.groups.filter((g) => !house(g) && !pinned(g))] }));
  }, [filtered, stats.data, sort, pins]);
  const groups = sections.flatMap((x) => x.groups);
  const pinnedCount = views.filter((v) => pins.isPinned(v)).length;
  const bestLev = useMemo(() => {
    let best: number | null = null;
    for (const v of views) for (const s of v.side) if (Number.isFinite(s.leverage) && s.leverage > 0 && s.leverage < 10_000 && (best === null || s.leverage > best)) best = s.leverage;
    return best;
  }, [views]);
  useEffect(() => {
    document.title = bestLev !== null ? `Sagitta · up to ${lev(bestLev)} on the next move` : "Sagitta · 100× UP or DOWN";
  }, [bestLev]);
  return (
    <>
      <section className="hero-band" aria-label="Sagitta">
        <div className="hero-copy">
          <span className="micro accent">±100× · elysium · settled in hype</span>
          <Hero />
          <p className="lede">
            Tokenized stocks lead the board, with crypto and memecoins (from Solana, Robinhood, and Elysium chains) behind them. Each market
            holds an UP pot and a DOWN pot, and every reading moves the losing pot to the winner. Nothing ever liquidates. Not ever.
          </p>
          <div className="btn-row hard-shadow">
            {hero && (
              <Link className="btn primary" to={`/m/${hero.key}`}>
                Trade {tickerOf(hero)}
              </Link>
            )}
            <Link className="btn" to="/new">
              List a market
            </Link>
            <a className="btn" href="#math">
              By the numbers
            </a>
          </div>
        </div>
        <Totals markets={views} burn={data?.burn ?? null} feed={feed.data} wins={wins.data?.wins} now={now} />
      </section>

      <section className="tstrip" aria-label="Lead market">
        {hero ? (
          <MarketBar v={hero} stat={stats.data?.get(hero.key)} to={`/m/${hero.key}`}>
            {mover && (
              <span className="chip mover-chip" title={`${lead ? tickerOf(lead) : "The lead market"} has a flat chart right now, so the market that moved most holds this spot until it picks up`}>
                biggest mover · {mover.move >= 0 ? "+" : "−"}
                {Math.abs(mover.move * 100).toFixed(2)}%
              </span>
            )}
          </MarketBar>
        ) : (
          <span className="skeleton" style={{ height: 56, flex: 1 }} />
        )}
      </section>

      <section className="tgrid board-tgrid">
        <LiveTraders feed={feed.data} feedLoading={feed.loading} feedError={feed.error} />
        <div className="tcard tchart-card">
          {hero ? <HeroChart v={hero} feed={feed.data} wins={wins.data?.wins} moves={moves.get(hero.key) ?? 0} now={now} /> : <span className="skeleton" style={{ height: 420 }} />}
        </div>
        <div className="tcol">
          {hero ? <HeroTicket v={hero} /> : <span className="skeleton" style={{ height: 320 }} />}
        </div>
      </section>

      {/* listing and the house rules side by side above the markets, not stacked under the ticket (owner, 2026-11-07) */}
      <section className="board-pair" aria-label="List a market and the ground rules">
        <SpawnCard />
        <HouseRules />
      </section>

      <section className="tmarkets" id="markets" aria-label="Every market">
        <header className="tmarkets-head">
          <div>
            <h2 className="section-h">Markets</h2>
            <p className="muted">
              Stocks come first, then crypto. A stock token reads its own market's price, relayed and signed; a crypto market reads a Chainlink feed's
              rounds, relayed the same way. Two markets on one token or feed are siblings, each a separate contract with its own pots, and a stock's tokens
              from different issuers sit together under its ticker. Leverage is 100×, with no cap, and the smaller pot pays the most.
            </p>
          </div>
          <SortChips sort={sort} onChange={setSort} stats={statsState} />
        </header>
        <div className="tmarkets-filters">
          <CatFilter cat={cat} onChange={setCat} counts={counts} />
          <span className="seg" role="group" aria-label="How it's priced">
            {kinds.map((k) => (
              <button key={k.id} type="button" aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>
                {k.label}
              </button>
            ))}
          </span>
          {(pinnedCount > 0 || pinsOnly) && (
            <button type="button" className="chip" aria-pressed={pinsOnly} onClick={() => setPinsOnly((p) => !p)} title="Show pinned markets only">
              ♥ Pinned <span className="num">{pinnedCount}</span>
            </button>
          )}
        </div>
        <div className="mtable" role="table" aria-label="Markets" aria-busy={loading && !data}>
          <div className="mrow mhead" role="row">
            <span role="columnheader">Market</span>
            <span role="columnheader" className="r">
              Mark
            </span>
            <span role="columnheader" className="r">
              1h
            </span>
            <span role="columnheader" className="hide-md">
              Readings
            </span>
            <span role="columnheader">Pots</span>
            <span role="columnheader" className="r">
              UP pays
            </span>
            <span role="columnheader" className="r">
              DOWN pays
            </span>
            <span role="columnheader" className="r hide-sm">
              Disparity
            </span>
            <span role="columnheader" className="r hide-sm">
              24h vol
            </span>
            <span role="columnheader" className="r hide-lg">
              Listed
            </span>
            <span role="columnheader" aria-label="Pin or share" />
          </div>
          {loading && !data && [0, 1, 2, 3].map((i) => <span key={i} className="skeleton mrow-skel" aria-hidden />)}
          {sections.map((x) => (
            <Fragment key={x.cat}>
              <SectionRow cat={x.cat} n={x.groups.reduce((t, g) => t + 1 + g.siblings.length, 0)} />
              {x.groups.map((g) =>
                [g.lead, ...g.siblings].map((v, i) => (
                  <MarketRow
                    key={v.key}
                    v={v}
                    lead={i ? g.lead : null}
                    sibs={i ? 0 : g.siblings.length}
                    stat={stats.data?.get(v.key)}
                    moves={moves.get(v.key) ?? 0}
                    now={now}
                  />
                )),
              )}
            </Fragment>
          ))}
          {data && groups.length === 0 && (
            <div className="mtable-empty">
              {pinsOnly ? <p className="note">No pins yet. A ♡ on any market holds it at the top of its section.</p> : cat ? <CatEmpty cat={cat} /> : <p className="note">No markets match these filters.</p>}
            </div>
          )}
          {error && !data && <p className="err mtable-empty">Couldn't load the board: {error}</p>}
        </div>
        <div className="list-cta">
          <span className="micro">stock tokens and crypto feeds on Sagitta's list · one signature</span>
          <Link className="btn primary" to="/new">
            + New market
          </Link>
        </div>
      </section>

      <Runners />

      <section className="math panel" id="math" aria-label="By the numbers">
        <h2 className="section-h">By the numbers</h2>
        <div className="math-grid">
          <p>
            <b>Every reading</b> · the loser pays <span className="num">1 − 1.0001^(−100·|Δtick|)</span> of its pot. 0.1% ≈ {Math.round(payShare(0.001) * 100)}%, 1% ≈{" "}
            {Math.round(payShare(0.01) * 100)}%, 5% ≈ {Math.round(payShare(0.05) * 100)}%, never 100%.
          </p>
          <p>
            <b>Payout</b> · <span className="num">100 × the other pot ÷ your pot</span>. The emptier your side, the bigger the multiple.
          </p>
          <p>
            <b>Fills</b> · a commit fills at the pot's NAV right after the first relayed reading observed more than 60 s after it: a stock token's price or a
            Chainlink round, signed and posted on chain. Nobody who pokes can pick it. No cancel, no curve, no liquidation.
          </p>
          <p>
            <b>Fees</b> · 4% in, 4% out → {FEE_SPLIT.pots}% pots, {FEE_SPLIT.burn}% burn, {FEE_SPLIT.bounty}% bounties. With a referrer: 60 / 20 / 10 / 10.
          </p>
        </div>
        <p className="math-more">
          <a href={`${DOCS_URL}/trading/pots/`} className="more">
            The pots, step by step, in the docs →
          </a>
        </p>
      </section>

      {HOUSE.address && <CoinStrip id="coin" burn={data?.burn ?? null} house={houseTokenMarket(views)} />}
    </>
  );
}

/** The site's live totals: money on the table, HYPE won today, the last pot-to-pot payout, and the burn vault once the house coin has an address. */
function Totals({ markets, burn, feed, wins, now }: { markets: MarketView[]; burn: BurnStats | null; feed: Ev[] | undefined; wins: Win[] | undefined; now: number }) {
  const px = usePrices();
  const table = markets.reduce((n, v) => n + pots(v), 0n);
  const paid = (feed ?? []).find((e) => e.paid);
  const day = (wins ?? []).filter((w) => w.ts >= now - DAY);
  const won24 = day.reduce((a, w) => a + w.gain_hype, 0);
  const best = day.reduce<Win | null>((b, w) => (!b || w.gain_hype > b.gain_hype ? w : b), null);
  return (
    <div className="totals stat-grid" aria-label="Live totals">
      <div className="stat">
        <span className="micro">In the pots</span>
        <b className="value num">{markets.length ? <Rolling value={hypeNum(table)} format={(n) => hype(n, 2)} /> : "—"}</b>
        <span className="sub num">
          {usdShort(px.weiUsd(table))} · {markets.length} markets
        </span>
      </div>
      <Link className="stat" to="/winners">
        <span className="micro">Paid to winners · 24h</span>
        <b className="value num up">{wins ? <Rolling value={won24} format={(n) => `+${hype(n, 2)}`} /> : "—"}</b>
        <span className="sub num">{wins ? (day.length ? `${day.length} wins · best ${short(best!.wallet)}` : "no wins yet today") : "counting…"}</span>
      </Link>
      <Link className="stat" to={paid ? `/m/${paid.market}` : "/"}>
        <span className="micro">Latest win</span>
        <b className="value num">
          {paid?.paid ? (
            <Flash watch={paid.id}>
              <span className={paid.paid.from === 0 ? "up" : "down"}>{SIDE[paid.paid.from]}</span>→<span className={paid.paid.to === 0 ? "up" : "down"}>{SIDE[paid.paid.to]}</span>{" "}
              {hypeWei(paid.paid.amount, 3)}
            </Flash>
          ) : feed ? (
            "quiet"
          ) : (
            "…"
          )}
        </b>
        <span className="sub num">{paid ? `${tickerFor(paid)} · ${ago(paid.ts)}` : "no payout yet"}</span>
      </Link>
      {HOUSE.address && (
        <a className="stat" href="#coin">
          <span className="micro">Burn vault</span>
          <b className="value num">{burn ? <Rolling value={hypeNum(burn.vaultEth)} format={(n) => hype(n, 3)} /> : "—"}</b>
          <span className="sub num">{burn ? `${usdShort(px.weiUsd(burn.vaultEth))} · HYPE that buys and burns $${HOUSE.symbol}` : "…"}</span>
        </a>
      )}
    </div>
  );
}

type LiveTab = "live" | "positions" | "volume";
/** The left rail: what's happening across the board, the biggest positions, and who moved the most HYPE today. */
function LiveTraders({ feed, feedLoading, feedError }: { feed: Ev[] | undefined; feedLoading: boolean; feedError: string | null }) {
  const [tab, setTab] = useState<LiveTab>("live");
  const holders = usePoll(() => (tab === "positions" ? client.wallets() : Promise.resolve(null)), [tab], 30_000);
  const active = usePoll(() => (tab === "volume" ? client.active(24) : Promise.resolve(null)), [tab], 60_000);
  let rows: TRow[] | undefined;
  let busy = false;
  let err: string | null = null;
  if (tab === "live") {
    rows = feed?.map((e) => eventRow(e, true)).filter((r): r is TRow => !!r).slice(0, 24);
    busy = feedLoading;
    err = feedError;
  } else if (tab === "positions") {
    rows = holders.data?.slice(0, 20).map((w) => ({
      id: w.owner,
      wallet: w.owner,
      title: short(w.owner),
      sub: w.biggest ? (
        <>
          <SideWord side={w.biggest.side} short /> · {tickerFor(w.biggest)}
        </>
      ) : (
        `${w.positions} positions`
      ),
      tone: w.biggest ? (w.biggest.side === 0 ? "up" : "down") : "",
      value: hype(w.valueEth, 3),
      valueSub: `${w.positions} pos`,
      to: `/p/${w.owner}`,
    }));
    busy = holders.loading;
    err = holders.error;
  } else {
    rows = active.data?.map((a) => {
      const vol = hypeNum(BigInt(a.in) + BigInt(a.out));
      const net = hypeNum(a.net);
      return {
        id: a.owner,
        wallet: a.owner,
        title: short(a.owner),
        sub: a.top ? `${a.trades} trades · ${SIDE[a.top.side]} ${tickerFor(a.top)}` : `${a.trades} trades`,
        tone: net > 0 ? "up" : net < 0 ? "down" : "",
        value: hype(vol, 2),
        valueSub: `net ${net >= 0 ? "+" : "−"}${Math.abs(net).toFixed(3)}`,
        to: `/p/${a.owner}`,
      } satisfies TRow;
    });
    busy = active.loading;
    err = active.error;
  }
  return (
    <TraderList<LiveTab>
      tabs={[
        { id: "live", label: "Live" },
        { id: "positions", label: "Biggest positions" },
        { id: "volume", label: "Volume 24h" },
      ]}
      tab={tab}
      onTab={setTab}
      rows={rows}
      loading={busy}
      error={err}
      ranked={tab !== "live"}
      empty={tab === "live" ? "Quiet so far. The first commit on the empty side earns the biggest multiple." : tab === "positions" ? "Nobody holds a position yet." : "No trades in the past day."}
      footer={
        <Link to="/winners" className="more">
          Leaderboard →
        </Link>
      }
    />
  );
}

/** The hero market's chart, its pending move and its share buttons. */
function HeroChart({ v, feed, wins, moves, now }: { v: MarketView; feed: Ev[] | undefined; wins: Win[] | undefined; moves: number; now: number }) {
  const refWallet = useRefWallet();
  const chg = moveOver(v);
  return (
    <>
      <TermChart v={v} events={feed} wins={wins} />
      <div className="tchart-foot">
        <span className="micro">
          {v.pending ? (
            <>
              <b className={v.pending.payer === 0 ? "up" : "down"}>{SIDE[v.pending.payer]}</b> owes <b className="num">{hypeWei(v.pending.amount, 4)}</b> on the next reading
            </>
          ) : (
            "pots level"
          )}
          {" · "}
          {moves ? `${moves} fills · 1h` : `read ${ago(v.oracle.appliedAt, now)}`}
        </span>
        <span className="tchart-share">
          <PinButton v={v} />
          <CardShare
            text={`${tickerOf(v)} ${chg >= 0 ? "+" : ""}${(chg * 100).toFixed(2)}% · UP ${lev(v.side[0].leverage)}, DOWN ${lev(v.side[1].leverage)}. Nothing liquidates.`}
            path={`/m/${v.key}`}
            target={marketShare(v, refWallet)}
          />
        </span>
      </div>
    </>
  );
}

/** The ticket slot on the board: leverage on both sides right now, the bow, and the two doors into the real ticket. */
function HeroTicket({ v }: { v: MarketView }) {
  const thin = thinSide(v);
  return (
    <section className="tcard tticket" aria-label={`Trade ${tickerOf(v)}`}>
      <header>
        <h2 className="card-h">
          {tickerOf(v)} <StockBadge v={v} /> <OriginBadge v={v} />
        </h2>
        <span className="num">
          <Mark v={v} />
        </span>
      </header>
      <BowPots up={BigInt(v.side[0].pot)} down={BigInt(v.side[1].pot)} levUp={v.side[0].leverage} levDown={v.side[1].leverage} />
      <p className="sub">{pots(v) > 0n ? `${disparityLabel(v)} · the lighter side earns 100 × the other pot ÷ its own` : "Both pots are empty. The first commit decides the opening leverage."}</p>
      <div className="big-sides">
        {([0, 1] as const).map((i) => (
          <Link key={i} className={`bigside ${i === 0 ? "up" : "down"} ${thin === i ? "thin" : ""}`} to={`/m/${v.key}?side=${i}`}>
            <SideWord side={i} figure />
            <span className="num">{lev(v.side[i].leverage)}</span>
          </Link>
        ))}
      </div>
      <dl className="est">
        <div>
          <dt>Oracle</dt>
          <dd>{oracleTag(v)}</dd>
        </div>
        <div>
          <dt>Fills</dt>
          <dd>at {fillsAt(v)}</dd>
        </div>
        <div>
          <dt>Settles in</dt>
          <dd>HYPE</dd>
        </div>
      </dl>
    </section>
  );
}

/** The board's listing box: a stock token's symbol, a ticker or a feed's name opens /new's list of feeds. Siblings welcome. */
function SpawnCard() {
  const nav = useNavigate();
  const [ca, setCa] = useState("");
  const go = (e: FormEvent) => {
    e.preventDefault();
    nav(`/new${ca.trim() ? `?q=${encodeURIComponent(ca.trim())}` : ""}#feeds`);
  };
  return (
    <form className="tcard spawn-card" onSubmit={go} aria-label="List a new market">
      <h2 className="card-h">List a market</h2>
      <p className="muted">
        A stock token or a crypto feed on Sagitta's list. Already listed? Yours sits beside it as a sibling, with pots of its own.{" "}
        <Link to="/new#feeds">Browse the stock tokens →</Link>
      </p>
      <div className="spawn-row">
        <div className="input">
          <input value={ca} onChange={(e) => setCa(e.target.value)} placeholder="TSLAx, NVDA or BTC" aria-label="Stock token, ticker or feed" spellCheck={false} autoComplete="off" />
        </div>
        <button className="btn primary" type="submit">
          Find
        </button>
      </div>
    </form>
  );
}

/** What each section of the board holds, in a line under its name. */
const SECTION_NOTE: Record<Category, string> = {
  stock: "Tokenized stocks and ETFs from xStocks, Ondo Global Markets and Backpack, each token priced from its own market. A stock's tokens sit together under its ticker.",
  crypto: "Chainlink crypto feeds, relayed around the clock.",
  memecoin: "Each coin priced from its own pool.",
  stable: "Stablecoin feeds.",
  other: "Exchange-rate feeds.",
};

/** A section's header row: its name, how many markets it holds and what they are. */
function SectionRow({ cat, n }: { cat: Category; n: number }) {
  return (
    <div className={`mrow msection ${cat}`} role="row">
      <span role="rowheader" className="msection-h">
        <b>{CAT_LABEL[cat]}</b> <span className="num muted">{n}</span>
        <span className="micro msection-note">{SECTION_NOTE[cat]}</span>
      </span>
    </div>
  );
}

/**
 * One market as a table row. Siblings render right under their group's lead with how they relate and what tells
 * them apart: version, listing age and address tag, beside their own pots. A stock shows its company and session.
 */
function MarketRow({ v, lead, sibs, stat, moves, now }: { v: MarketView; lead: MarketView | null; sibs: number; stat?: MarketStat; moves: number; now: number }) {
  const nav = useNavigate();
  const pinned = usePins().isPinned(v);
  const refWallet = useRefWallet();
  const chg = moveOver(v);
  const dir = chg > 1e-9 ? "up" : chg < -1e-9 ? "down" : "";
  const hot = moves >= 4;
  const go = () => nav(`/m/${v.key}`);
  const up = BigInt(v.side[0].pot);
  const down = BigInt(v.side[1].pot);
  const total = up + down;
  const upShare = total > 0n ? Number(up) / Number(total) : 0.5;
  const thin = thinSide(v);
  const d = disparity(v);
  return (
    <div
      role="row"
      className={`mrow ${lead ? "sib" : ""} ${sibs ? "has-sibs" : ""} ${hot ? "hot" : ""} ${pinned ? "pinned" : ""} ${v.category === "stock" ? "stock" : ""}`}
      tabIndex={0}
      onClick={go}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), go())}
      aria-label={`${v.kind === "stock" ? v.symbol : v.ticker} market${lead ? `, sibling · ${relation(v, lead)}` : ""}`}
    >
      <span role="cell" className="c-mkt">
        {lead && (
          <span className="sib-mark" aria-hidden>
            ↳
          </span>
        )}
        <TokenMark ticker={v.ticker} kind={markKind(v)} />
        <span className="c-mkt-id">
          <span className="c-mkt-top">
            <b>{tickerOf(v)}</b>
            <span className="muted">/{quoteLabel(v.oracle.quote)}</span>
            <StockBadge v={v} />
            <OriginBadge v={v} />
            {isHouse(v) && !lead && (
              <span className="chip accent" title={`The house coin: the burn vault buys $${HOUSE.symbol} and burns it`}>
                hero
              </span>
            )}
            {hot && <span className="chip hot">hot</span>}
            {lead ? (
              <span className="chip sib-chip">
                <span className="hide-sm">sibling · </span>
                {relation(v, lead)}
              </span>
            ) : (
              sibs > 0 && <span className="chip sib-chip">+{sibs} sibling{sibs > 1 ? "s" : ""}</span>
            )}
          </span>
          {/* every market carries its reading badge; a stock token says which token it is, and siblings on one token or feed
              share their oracle, so its chip shows once, on the group's first row */}
          {v.category === "stock" ? (
            <span className="c-mkt-tag c-mkt-stock">
              {!lead && <StockName v={v} />}
              <TokenTag v={v} />
              <SessionChip v={v} />
              <ReadingBadge badge={v.oracle.badge} />
            </span>
          ) : (
            <span className="c-mkt-tag">
              {!lead && <OracleChip v={v} />}
              <ReadingBadge badge={v.oracle.badge} />
            </span>
          )}
          {(lead || sibs > 0) && (
            <span className="micro c-mkt-sib" title={siblingTag(v, now)}>
              v{v.version} · <span className="hide-sm">listed </span>
              {age(v.createdAt, now)}
              <span className="hide-sm"> ago</span> · {slugTag(v.key)}
            </span>
          )}
        </span>
      </span>
      <span role="cell" className="c-px r num">
        <Flash watch={v.oracle.price} className={dir}>
          <Mark v={v} />
        </Flash>
      </span>
      <span role="cell" className="c-chg r">
        <Delta x={chg} dp={2} />
      </span>
      <span role="cell" className="c-spark hide-md">
        <Sparkline series={v.oracle.series.slice(-160)} base={v.oracle.applied} w={120} h={30} />
      </span>
      <span role="cell" className="c-pots">
        <span className="potbar" aria-hidden>
          {total > 0n ? (
            <>
              <i className="u" style={{ flexGrow: Math.max(upShare, 0.01) }} />
              <i className="d" style={{ flexGrow: Math.max(1 - upShare, 0.01) }} />
            </>
          ) : (
            <i className="n" />
          )}
        </span>
        <span className="potnums num">
          <span className="up">▲ {hype(hypeNum(up), 2)}</span>
          <span className="down">▼ {hype(hypeNum(down), 2)}</span>
        </span>
      </span>
      <span role="cell" className="c-up r">
        <Link to={`/m/${v.key}?side=0`} className={`pay up ${thin === 0 ? "thin" : ""}`} onClick={(e) => e.stopPropagation()}>
          <Flash watch={v.side[0].leverage} as="b" className="num">
            {lev(v.side[0].leverage)}
          </Flash>
        </Link>
      </span>
      <span role="cell" className="c-down r">
        <Link to={`/m/${v.key}?side=1`} className={`pay down ${thin === 1 ? "thin" : ""}`} onClick={(e) => e.stopPropagation()}>
          <Flash watch={v.side[1].leverage} as="b" className="num">
            {lev(v.side[1].leverage)}
          </Flash>
        </Link>
      </span>
      <span role="cell" className={`c-disp r num hide-sm ${d === 0 ? "muted" : ""}`} title="Bigger pot ÷ smaller pot: how far the market leans">
        {disparityLabel(v)}
      </span>
      <span role="cell" className="c-vol r num hide-sm">
        {stat?.vol ? hype(hypeNum(stat.vol), 2) : "—"}
        {stat && stat.trades > 0 && <span className="sub">{stat.trades} fills</span>}
      </span>
      <span role="cell" className="c-age r num hide-lg">
        {age(stat?.born ?? v.createdAt)}
      </span>
      <span role="cell" className="c-act">
        <PinButton v={v} />
        <CardShare
          text={`${tickerOf(v)} ${chg >= 0 ? "+" : ""}${(chg * 100).toFixed(2)}% · UP ${lev(v.side[0].leverage)}, DOWN ${lev(v.side[1].leverage)}. Nothing liquidates.`}
          path={`/m/${v.key}`}
          target={marketShare(v, refWallet)}
        />
      </span>
    </div>
  );
}
