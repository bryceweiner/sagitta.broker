// /new — list a market, stocks first (owner, 2026-11-07): the feeds anyone can list a market on
// (MarketFactory.createFeedMarket), the stock tokens' relayed feeds leading, then the crypto feeds; /new?feed=<address>
// opens one ready to sign. Elysium lists no coins (no memecoin markets), so the coin search and the pool listing below
// stay out of sight (COIN_LISTINGS). As they stood: find it (name, ticker or CA), see its
// canonical pool (its coin/WHYPE Uniswap V3 pool, or its Uniswap v4 pool: a launchpad coin's, or one the timelock
// pinned, as V4MarketFactory.canonicalV4 names it), see what it costs to push that pool 1% (the manipulation cost, once a
// market on the pool has measured it), and sign once. A v4 listing posts the pool's price at the newest second as its
// seed: the API fetches that proof, the page builds the listing around it, and it must land within 2 minutes. Every Sagitta market on a coin reads that
// one pool at a fixed 100×, so there are no venue, quote or TWAP-window pickers, curve configs or keypair resume.
// A coin can still carry several markets: its existing ones are listed, and another listing is a sibling with its own pots. Side tokens take CREATE2 salts bound to the lister
// (chain/writes.ts listingSaltsFor, the SDK's readListingSalts), so their addresses are set at listing. The pool's fee
// tier is the pool's own (data/api.ts readPoolInfo).
import { Fragment, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getAddress, isAddress } from "viem";
import { useAccount } from "wagmi";
import { SideFigure, TokenMark } from "../components/Brand";
import { RunnerBadgeChip, runnerPath } from "../components/Runners";
import { SessionChipFor } from "../components/Stock";
import { THIN_MOVE_ETH } from "../components/Oracle";
import { Delta } from "../components/Pulse";
import { CardShare } from "../components/Share";
import { useToasts } from "../components/Toasts";
import { ACTIONS } from "@sagitta/copy";
import { explorerAddress, LEVERAGE, sameAddress } from "../config";
import { client, type Address, type FeedListing, type MarketView, type PoolInfo, type SearchHit } from "../data";
import { usePoll, useSend } from "../hooks";
import { usePrices } from "../hooks/price";
import { ago, hype, hypeNum, lev, price, short, usdShort } from "../lib/format";
import { feedCompany, feedParam, feedSession, marketsOnFeed } from "../lib/feeds";
import { issuerName } from "../lib/stocks";
import { useNow } from "../components/Pulse";
import { currentShare, useQuery } from "../lib/url";


/** Elysium lists no coins (no memecoin markets: docs/decisions.md, "Markets"): /new lists feeds only. */
const COIN_LISTINGS: boolean = false;

export default function NewMarket() {
  const q = useQuery();
  const nav = useNavigate();
  const toasts = useToasts();
  const send = useSend();
  const px = usePrices();
  const { address } = useAccount();
  const [input, setInputRaw] = useState(() => q.get("coin") ?? q.get("q") ?? "");
  const feedProxy = feedParam(q.get("feed"));
  const feeds = usePoll(() => client.feeds(), [], 60_000);
  const pickFeed = (proxy: Address | null) => q.set({ feed: proxy });
  const text = input.trim();
  const coin: Address | null = COIN_LISTINGS && isAddress(text) ? getAddress(text) : null;
  const setInput = (s: string) => {
    setInputRaw(s);
    q.set({ coin: isAddress(s.trim()) ? s.trim() : null, q: isAddress(s.trim()) ? null : s.trim() || null });
  };
  const pool = usePoll(() => (coin ? client.pool(coin) : Promise.resolve(null)), [coin], 15_000);
  const p = coin ? (pool.data ?? null) : null;
  const [busy, setBusy] = useState(false);
  const [listed, setListed] = useState<{ symbol: string; key: Address } | null>(null);
  useEffect(() => setListed(null), [coin]);
  useEffect(() => {
    document.title = "List a market · Sagitta";
  }, []);

  async function list() {
    if (!p || !coin) return;
    setBusy(true);
    const before = new Set(p.markets.map((k) => k.toLowerCase()));
    const hash = await send(`${ACTIONS.list}: $${p.symbol}`, p.venue === "uniswap-v4" ? { kind: "createV4Market", coin } : { kind: "createMarket", coin, fee: Math.round(p.feeBps * 100) });
    setBusy(false);
    if (hash) {
      const after = await client.pool(coin);
      const fresh = after?.markets.find((k) => !before.has(k.toLowerCase()));
      if (fresh) {
        setListed({ symbol: p.symbol, key: fresh });
        pool.refresh();
      }
    }
  }
  const canList = !!address && !!p?.listable && !busy;
  return (
    <>
      <header className="page-head">
        <div>
          <div className="micro">
            <Link to="/">Board</Link> / list
          </div>
          <h1 className="page-title display">List a market.</h1>
          <p className="lede num">A stock token or a crypto feed · one signature</p>
        </div>
        <button
          type="button"
          className="btn small"
          disabled={!p && !feedProxy}
          onClick={() => {
            void navigator.clipboard?.writeText(currentShare(address));
            toasts.push({ s: "ok", title: "Listing copied", body: feedProxy ? "The feed, ready to list. Anyone can finish it." : "Coin and pool. Anyone can finish it." });
          }}
        >
          Copy the listing
        </button>
      </header>
      <FeedPicker feeds={feeds.data ?? null} error={feeds.error} selected={feedProxy} onSelect={pickFeed} initialFind={COIN_LISTINGS ? "" : text} />
      {COIN_LISTINGS && (
      <>
      <h2 className="section-h nm-coin-h" id="coin">
        Or list a memecoin
      </h2>
      <div className="cfg">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void list();
          }}
        >
          <section className="step">
            <div className="step-n num">1</div>
            <div className="field">
              <label htmlFor="ca" className="micro">
                Coin · name, ticker or contract address
              </label>
              <div className="input" data-invalid={!!coin && pool.data === null && !pool.loading}>
                <input id="ca" value={input} onChange={(e) => setInput(e.target.value)} placeholder="a coin's ticker or 0x…" spellCheck={false} autoComplete="off" />
              </div>
              {coin && pool.data === null && !pool.loading && <span className="err">No coin with a pool at that address on this board.</span>}
              <TokenSearch text={text} feeds={feeds.data ?? []} onPick={(a) => setInput(a)} onPickFeed={pickFeed} />
              {p && (
                <div className="asset">
                  <TokenMark ticker={p.symbol} kind="coin" />
                  <b>${p.symbol}</b>
                  <span className="muted">{p.name}</span>
                  <a className="addr" href={explorerAddress(p.coin)} target="_blank" rel="noreferrer">
                    {short(p.coin)} ↗
                  </a>
                </div>
              )}
              <RunnerPicks current={coin} onPick={setInput} onPickFeed={pickFeed} />
            </div>
          </section>

          <section className="step" aria-disabled={!p}>
            <div className="step-n num">2</div>
            <div className="field">
              <span className="micro">{p?.venue === "uniswap-v4" ? "Canonical pool · Uniswap v4, as the v4 factory names it" : "Canonical pool · Uniswap V3, coin/WHYPE"}</span>
              {!p ? (
                <p className="note">Found once the coin is set.</p>
              ) : !p.pool ? (
                <p className="err">{p.reason ?? "No pool to list on."}</p>
              ) : p.v4 ? (
                <V4PoolCard p={p} v4={p.v4} />
              ) : (
                <div className="pool-card">
                  <div className="pool-pair">
                    <span className="chip">{p.launchpad === "launchpad-v1" ? "Launchpad" : "Uniswap V3"}</span>
                    <b>
                      {p.symbol}/WHYPE {p.feeBps / 100}%
                    </b>
                    <a className="addr" href={explorerAddress(p.pool)} target="_blank" rel="noreferrer">
                      {short(p.pool)} ↗
                    </a>
                  </div>
                  <dl className="kv">
                    <div>
                      <dt>Price</dt>
                      <dd className="num">
                        {price(p.priceEth)} HYPE · {usdShort(px.usd(p.priceEth))}
                      </dd>
                    </div>
                    <div>
                      <dt>Read as</dt>
                      <dd>the two newest stored observations, on demand (2-obs)</dd>
                    </div>
                    <div>
                      <dt>Observation slots</dt>
                      <dd className="num">
                        {p.cardinality.toLocaleString("en-US")} · last write {ago(p.lastObsTs)}
                      </dd>
                    </div>
                    <div>
                      <dt>24h volume</dt>
                      <dd className="num">{hype(hypeNum(p.vol24Eth), 1)}</dd>
                    </div>
                  </dl>
                </div>
              )}
            </div>
          </section>

          <section className="step" aria-disabled={!p?.pool}>
            <div className="step-n num">3</div>
            <div className="field">
              <span className="micro">Manipulation cost · the HYPE it takes to move the price</span>
              {p?.pool ? <ManipulationCost p={p} /> : <p className="note">Resolves after the pool.</p>}
            </div>
          </section>

          {p && !p.listable && p.reason && (
            <div className="callout" role="note">
              {p.reason}
            </div>
          )}
          {p && p.markets.length > 0 && !listed && (
            <div className="callout" role="note" aria-label={`Markets already on $${p.symbol}`}>
              {p.markets.length === 1 ? "1 market" : `${p.markets.length} markets`} already on ${p.symbol}:{" "}
              {p.markets.map((k, i) => (
                <Fragment key={k}>
                  {i > 0 && " · "}
                  <Link to={`/m/${k}`} className="addr">
                    {short(k)}
                  </Link>
                </Fragment>
              ))}
              <span className="muted"> · another is a sibling: the same pool and price, with its own pots</span>
            </div>
          )}

          {listed ? (
            <div className="tcard nm-done">
              <div className="nm-done-head">
                <TokenMark ticker={listed.symbol} kind="coin" />
                <b>${listed.symbol}</b>
                <span className="chip ok">live</span>
                <CardShare text={`Just listed $${listed.symbol} on Sagitta · take aim`} path={`/m/${listed.key}`} />
              </div>
              <p className="muted">Both pots are empty. The first commit, UP or DOWN, decides the opening leverage.</p>
              <button type="button" className="btn primary big" onClick={() => nav(`/m/${listed.key}`)}>
                Open market →
              </button>
            </div>
          ) : (
            <button className="btn primary big lfg hard-shadow" type="submit" disabled={!canList} data-loading={busy}>
              {!address ? "Connect to list" : p?.markets.length ? `List another $${p.symbol} market` : `List $${p?.symbol ?? "…"}`}
            </button>
          )}
          <p className="note num">1 transaction · anyone can list · {lev(LEVERAGE)} fixed, uncapped</p>

          <details className="nm-details">
            <summary className="micro">How it works</summary>
            <div className="nm-details-body">
              <p>Every market on a coin reads its canonical pool: its Uniswap V3 pool, or, for a graduated launchpad coin or a pool the timelock pinned, its Uniswap v4 pool. A coin can carry several markets: each is its own contract with its own pots, so a hedge in one is separate from the rest, and a push on the pool moves them all.</p>
              <p>A V3 market prices the coin from that pool's two newest stored observations, read whenever anyone commits or pokes. A v4 market prices it from proofs of the pool's price at the end of past seconds, and each commit there pays a small proof fee to whoever posts the proof. An atomic push leaves no trace; a held push costs the pool's fee each way, and that's part of the game.</p>
              <p>A v4 listing carries its first price: a proof of the pool's price at the newest second, which the site fetches when you list. Sign within 2 minutes; after that, list again and the site fetches a new proof.</p>
              <p>Stock tokens and coins with a feed can't list on a pool: their markets read the feed, and you list them above.</p>
              <p>The UP and DOWN tokens are plain ERC-20s, named "{"<Name>"} 100× UP" and "{"<SYM>"}UP". Their addresses are set when the listing goes through.</p>
            </div>
          </details>
        </form>

        <aside className="col">
          <section className="panel">
            <h2 className="panel-h">The pair</h2>
            <div className="pair-cards">
              {(["UP", "DN"] as const).map((sd, i) => (
                <div className={`pair-card ${i === 0 ? "u" : "d"}`} key={sd}>
                  <SideFigure side={i as 0 | 1} size={44} />
                  <div>
                    <div className={`pair-side ${i === 0 ? "up" : "down"}`}>{i === 0 ? "▲ UP" : "▼ DOWN"}</div>
                    <div className="num">{p ? `${p.symbol}${sd}` : "—"}</div>
                    <div className="muted">{p ? `${p.name} 100× ${i === 0 ? "UP" : "DOWN"}` : "find a coin"}</div>
                    <div className="addr">set at listing</div>
                  </div>
                </div>
              ))}
            </div>
            <div className="stat-grid nm-stats">
              <div className="stat">
                <span className="micro">Leverage</span>
                <b className="value num">{lev(LEVERAGE)}</b>
              </div>
              <div className="stat">
                <span className="micro">Fee in</span>
                <b className="value num">4%</b>
              </div>
              <div className="stat">
                <span className="micro">Fee out</span>
                <b className="value num">4%</b>
              </div>
            </div>
          </section>
        </aside>
      </div>
      </>
      )}
    </>
  );
}

/** A v4 listing's pool: the pair, the venue, its fee, id and hook, how a market reads it, and the seed it posts. */
function V4PoolCard({ p, v4 }: { p: PoolInfo; v4: NonNullable<PoolInfo["v4"]> }) {
  return (
    <div className="pool-card">
      <div className="pool-pair">
        <span className="chip">{p.launchpad === "launchpad-v2" ? "Launchpad" : "Uniswap v4"}</span>
        <b>
          {p.symbol}/{v4.quote} {p.feeBps / 100}%
        </b>
        <span className="addr">pool {short(v4.poolId)}</span>
      </div>
      <dl className="kv">
        <div>
          <dt>Read as</dt>
          <dd>proven prices: the pool's price at the end of a past second, posted with a proof anyone can supply</dd>
        </div>
        <div>
          <dt>Chosen by</dt>
          <dd>{v4.designated ? "a timelock pin, or the coin's earlier markets" : "the coin's launch record: the pool it graduated into"}</dd>
        </div>
        {!/^0x0{40}$/i.test(v4.hooks) && (
          <div>
            <dt>Hook</dt>
            <dd>
              <a className="addr" href={explorerAddress(v4.hooks)} target="_blank" rel="noreferrer">
                {short(v4.hooks)} ↗
              </a>
            </dd>
          </div>
        )}
        <div>
          <dt>Price oracle</dt>
          <dd>
            <a className="addr" href={explorerAddress(p.pool!)} target="_blank" rel="noreferrer">
              {short(p.pool!)} ↗
            </a>
            {p.markets.length === 0 ? " · deployed by this listing" : ""}
          </dd>
        </div>
        <div>
          <dt>First price</dt>
          <dd>the pool's price at the newest second, fetched when you list; sign within 2 minutes</dd>
        </div>
      </dl>
    </div>
  );
}

/** What it costs to push the pool (core.md §11.3, computed by the API from the pool's thinnest tick profile of the last
 *  24 h, once a market on it measures it): the 1% quote, the push cost, the pot size a push pays above. */
function ManipulationCost({ p }: { p: PoolInfo }) {
  const px = usePrices();
  if (p.move1pctEth === null) {
    return (
      <p className="note">
        {p.markets.length
          ? `Still measuring what it takes to move $${p.symbol}'s pool 1%.`
          : `Measured once a market reads the pool: the HYPE that moves $${p.symbol}'s pool 1% at its thinnest in the last 24 hours. Until then, check the pool's liquidity before you size a position.`}
      </p>
    );
  }
  const depth = hypeNum(p.depthEth);
  const move1 = hypeNum(p.move1pctEth);
  const thin = move1 < THIN_MOVE_ETH;
  const rows: [string, number, string][] = [
    ["1% move", move1, "the swap that moves the pool 1% its cheaper way"],
    ["Push cost", hypeNum(p.pushCostEth), "the fee each way on a 1% push held across an observation"],
    ["Pushable above", hypeNum(p.pushableAboveEth), "a losing pot bigger than this pays whoever holds the other side and pushes"],
  ];
  return (
    <div className="mcost-card">
      <div className="mcost">
        <span className="micro">to move ${p.symbol} 1%</span>
        <b className={`num ${thin ? "warn-ink" : ""}`}>{hype(move1, move1 < 0.1 ? 3 : 2)}</b>
        <span className="sub num">
          {usdShort(px.usd(move1))}
          {depth > 0 ? ` · ${hype(depth, 1)} in range` : ""} · plus the {p.feeBps / 100}% pool fee each way
        </span>
      </div>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Figure</th>
              <th className="num">HYPE</th>
              <th className="num">USD</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, x, hint]) => (
              <tr key={label} title={hint}>
                <td>{label}</td>
                <td className="num">{hype(x, x < 0.01 ? 4 : 3)}</td>
                <td className="num">{usdShort(px.usd(x))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        <span className={`chip ${p.verified ? "ok" : "warn"}`}>{p.verified ? "verified depth" : "unverified depth"}</span> {p.lockedPct}% of the depth sits in
        locked positions. {thin ? "Thin pool: a push costs almost nothing, so expect the price to be leaned on." : "Pushing this pool is part of the game; holding a push costs real HYPE."}
      </p>
    </div>
  );
}

/** Type-ahead: anything that isn't an address is searched by name or ticker. Pick one and its address drops in. */
function TokenSearch({ text, feeds, onPick, onPickFeed }: { text: string; feeds: FeedListing[]; onPick: (address: string) => void; onPickFeed: (proxy: Address) => void }) {
  const active = text.length >= 2 && !isAddress(text);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!active) {
      setHits([]);
      return;
    }
    let alive = true;
    setBusy(true);
    const t = setTimeout(async () => {
      try {
        const r = await client.search(text);
        if (alive) setHits(r);
      } catch {
        if (alive) setHits([]);
      } finally {
        if (alive) setBusy(false);
      }
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [text, active]);
  if (!active) return null;
  return (
    <div className="tsearch" role="listbox" aria-label="Matching coins">
      {busy && hits.length === 0 && <span className="micro">searching…</span>}
      {!busy && hits.length === 0 && <span className="micro">no coin named “{text}”</span>}
      {hits.map((h, i) => {
        // a stock or a coin with a feed lists on its feed, not a pool: picking it opens that feed above
        const feed = h.kind === "memecoin" ? null : (feeds.find((f) => (h.kind === "stock" && sameAddress(f.asset, h.address)) || f.ticker.toUpperCase() === h.symbol.toUpperCase()) ?? null);
        return (
        <button key={h.address} type="button" role="option" aria-selected={i === 0} className="tsearch-row" onClick={() => (feed ? onPickFeed(feed.proxy) : onPick(h.address))}>
          <TokenMark ticker={h.symbol} kind={h.kind === "memecoin" ? "coin" : h.kind === "stock" ? "stock" : "feed"} size={22} />
          <b>{h.kind === "stock" ? h.symbol : `$${h.symbol}`}</b>
          <span className="muted tsearch-name">{h.name}</span>
          <span className={`chip ${h.listable || feed ? "ok" : ""} ${h.kind === "stock" ? "stock" : ""}`}>{h.market ? "on the board" : feed ? "lists on its feed" : h.listable ? "listable" : h.kind}</span>
          {h.chg24 !== null && <Delta x={h.chg24 / 100} dp={1} />}
        </button>
        );
      })}
    </div>
  );
}

/** Runners with no market yet that can list, one tap each: a launchpad coin loads its pool, a stock or a major its feed. */
function RunnerPicks({ current, onPick, onPickFeed }: { current: Address | null; onPick: (address: string) => void; onPickFeed: (proxy: Address) => void }) {
  const { data } = usePoll(() => client.runners(), [], 60_000);
  const picks = useMemo(() => (data ?? []).filter((r) => !r.market && runnerPath(r)).slice(0, 8), [data]);
  if (!picks.length) return null;
  return (
    <div className="picks">
      <span className="micro">Moving today, no market yet</span>
      <div className="picks-row">
        {picks.map((r) => (
          <button
            key={`${r.badge}:${r.address}`}
            type="button"
            className="chip"
            aria-pressed={r.badge === "launchpad" && current?.toLowerCase() === r.address.toLowerCase()}
            onClick={() => (r.badge !== "launchpad" && r.feed ? onPickFeed(r.feed) : onPick(r.address))}
          >
            {r.badge === "stock" ? r.symbol : `$${r.symbol}`} <Delta x={(r.chg24 ?? 0) / 100} dp={0} />
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * The feeds anyone can list a market on, stocks first: each with its ticker, the company behind a stock, where its
 * session stands and the markets already on it. Picking one (or opening /new?feed=<proxy>) shows it ready to list.
 */
export function FeedPicker({ feeds, error, selected, onSelect, initialFind = "" }: { feeds: FeedListing[] | null; error: string | null; selected: Address | null; onSelect: (proxy: Address | null) => void; initialFind?: string }) {
  const board = usePoll(() => client.markets(), [], 15_000);
  const views = board.data?.markets ?? [];
  const now = useNow(30_000);
  const [find, setFind] = useState(initialFind);
  const needle = find.trim().toLowerCase();
  const all = feeds ?? [];
  const chosen = selected ? (all.find((f) => sameAddress(f.proxy, selected)) ?? null) : null;
  const match = (f: FeedListing) => !needle || `${f.ticker} ${f.symbol} ${f.pair} ${feedCompany(f) ?? ""} ${f.issuer ? issuerName(f.issuer) : ""}`.toLowerCase().includes(needle);
  const stocks = all.filter((f) => f.category === "stock" && match(f));
  const others = all.filter((f) => f.category !== "stock" && match(f));
  const row = (f: FeedListing) => <FeedRow key={f.proxy} f={f} on={marketsOnFeed(views, f.proxy)} now={now} picked={!!chosen && sameAddress(chosen.proxy, f.proxy)} onPick={() => onSelect(f.proxy)} />;
  return (
    <section className="panel nm-feeds" id="feeds" aria-label="List a market on a feed">
      <header className="nm-feeds-head">
        <div>
          <h2 className="panel-h">Stocks</h2>
          <p className="muted">
            The stock tokens on Sagitta's list: xStocks, Ondo and Backpack tokens whose prices are fresh and backed by real liquidity, each priced from
            its own market. Pick one to open a market on it. If it already has one, yours is a sibling: the same price, its own pots.
          </p>
        </div>
        <div className="input nm-feeds-find">
          <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="TSLAx, Tesla, NVDA…" aria-label="Find a stock or feed" spellCheck={false} autoComplete="off" />
        </div>
      </header>
      {chosen ? (
        <FeedConfirm f={chosen} on={marketsOnFeed(views, chosen.proxy)} now={now} onClose={() => onSelect(null)} onListed={board.refresh} />
      ) : (
        selected && feeds && <p className="err">That feed isn't on this board's list. Pick one below.</p>
      )}
      {!feeds && !error && <span className="skeleton" style={{ display: "block", height: 120 }} aria-hidden />}
      {error && !feeds && <p className="err">Couldn't load the feeds: {error}</p>}
      {feeds && stocks.length === 0 && <p className="note">{needle ? `No stock token matches “${find.trim()}”.` : "No stock tokens on this board yet."}</p>}
      {stocks.length > 0 && <ul className="nm-feed-grid">{stocks.map(row)}</ul>}
      {others.length > 0 && (
        <details className="nm-details nm-feeds-more" open={!!needle || (!!chosen && chosen.category !== "stock")}>
          <summary className="micro">Crypto and other feeds · {others.length}</summary>
          <ul className="nm-feed-grid">{others.map(row)}</ul>
        </details>
      )}
    </section>
  );
}

/** A stock token by its own symbol (TSLAx), as its market is named; a feed by its cashtag. */
const tickerOfFeed = (f: FeedListing) => (f.category === "stock" ? f.symbol : `$${f.ticker}`);

/** One feed in the picker. */
function FeedRow({ f, on, now, picked, onPick }: { f: FeedListing; on: MarketView[]; now: number; picked: boolean; onPick: () => void }) {
  const company = feedCompany(f);
  return (
    <li>
      <button type="button" className={`nm-feed ${f.category}`} aria-pressed={picked} onClick={onPick} title={f.pair}>
        <TokenMark ticker={f.ticker} kind={f.category === "stock" ? "stock" : "feed"} size={26} />
        <span className="nm-feed-id">
          <b>{tickerOfFeed(f)}</b>
          {company && <span className="stock-name">{company}</span>}
          {f.issuer && <span className="micro token-tag">{issuerName(f.issuer)}</span>}
        </span>
        <SessionChipFor s={feedSession(f, on, now)} />
        <span className="micro nm-feed-n num">{on.length ? `${on.length} market${on.length > 1 ? "s" : ""}` : "no market yet"}</span>
      </button>
    </li>
  );
}

/** The chosen feed, ready to sign: what it is, the markets already on it, and the one button. */
function FeedConfirm({ f, on, now, onClose, onListed }: { f: FeedListing; on: MarketView[]; now: number; onClose: () => void; onListed: () => void }) {
  const send = useSend();
  const { address } = useAccount();
  const [busy, setBusy] = useState(false);
  const [listed, setListed] = useState<{ key: Address | null } | null>(null);
  useEffect(() => setListed(null), [f.proxy]);
  const company = feedCompany(f);
  const tick = tickerOfFeed(f);
  async function list() {
    setBusy(true);
    const before = new Set(on.map((v) => v.key.toLowerCase()));
    const hash = await send(`${ACTIONS.list}: ${tick}`, { kind: "createFeedMarket", feedId: f.feedId });
    setBusy(false);
    if (!hash) return;
    const after = await client.markets().catch(() => null);
    const fresh = after ? marketsOnFeed(after.markets, f.proxy).find((v) => !before.has(v.key.toLowerCase())) : undefined;
    setListed({ key: fresh?.key ?? null });
    onListed();
  }
  return (
    <div className={`tcard nm-feed-pick ${f.category}`} aria-live="polite">
      <div className="nm-done-head">
        <TokenMark ticker={f.ticker} kind={f.category === "stock" ? "stock" : "feed"} />
        <b>{tick}</b>
        {company && <span className="stock-name">{company}</span>}
        {f.category === "stock" ? <RunnerBadgeChip badge="stock" /> : null}
        <SessionChipFor s={feedSession(f, on, now)} />
        <button type="button" className="linkish nm-feed-close" onClick={onClose}>
          Pick another
        </button>
      </div>
      <dl className="kv">
        <div>
          <dt>Feed</dt>
          <dd>
            {f.category === "stock" ? `${f.issuer ? `${issuerName(f.issuer)} · ` : ""}${f.pair} · relayed` : `Chainlink · ${f.pair} · relayed`} ·{" "}
            <a className="addr" href={explorerAddress(f.proxy)} target="_blank" rel="noreferrer">
              {short(f.proxy)} ↗
            </a>
          </dd>
        </div>
        <div>
          <dt>Updates</dt>
          <dd>{f.hours === "24/5" ? "24/5, with its stock's session; closed over the weekend" : "24/7"}</dd>
        </div>
        <div>
          <dt>On the board</dt>
          <dd>
            {on.length === 0
              ? "No market yet. Yours is the first, and its first commit decides the opening leverage."
              : on.map((v, i) => (
                  <Fragment key={v.key}>
                    {i > 0 && " · "}
                    <Link to={`/m/${v.key}`} className="addr">
                      {short(v.key)}
                    </Link>
                  </Fragment>
                ))}
            {on.length > 0 && <span className="muted"> · another is a sibling, with its own pots</span>}
          </dd>
        </div>
      </dl>
      {listed ? (
        <div className="nm-feed-done">
          <span className="chip ok">listed</span>
          {listed.key ? (
            <Link className="btn primary" to={`/m/${listed.key}`}>
              Open the {tick} market →
            </Link>
          ) : (
            <span className="muted">It shows on the board once the next block is read.</span>
          )}
        </div>
      ) : (
        <button className="btn primary big hard-shadow" type="button" disabled={!address || busy} data-loading={busy} onClick={() => void list()}>
          {!address ? "Connect to list" : on.length ? `List another ${tick} market` : `List ${tick}`}
        </button>
      )}
      <p className="note num">1 transaction · anyone can list · {lev(LEVERAGE)} fixed, uncapped</p>
    </div>
  );
}
