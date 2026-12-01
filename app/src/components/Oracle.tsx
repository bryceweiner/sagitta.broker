// How each market is priced, in the UI, with the badge every market carries. On Elysium every market reads relayed
// rounds, signed by Sagitta's price signers and posted on chain, each listed with its signers and transaction
// (GET /api/readings):
// - a stock token's market: the token's Jupiter price per raw unit at a stated Solana block (from the Solana line);
// - a crypto feed's market: Chainlink's own rounds on Solana, copied as they are.
// The pool panels stay for the market kinds no Elysium market uses: a coin's canonical V3 pool (its stored observations
// and its depth shown as the manipulation cost, core.md §11.3), or proven prices of past seconds of its v4 pool.
// Everything here reads the market view; the session, the reading status and the cost figures come from the data layer,
// never from the browser.
import { PROOF, QUOTE_MARKET, READING, STOCK } from "@sagitta/copy";
import { ORIGINS } from "@sagitta/config/origins";
import { FEED_LAG, POOL_LAG } from "@sagitta/sdk";
import { useState } from "react";
import { explorerAddress, explorerTx } from "../config";
import { client } from "../data";
import type { Badge, FeedOracle, MarketView, PoolOracle, StockOracle } from "../data/types";
import { usePoll } from "../hooks";
import { usePrices } from "../hooks/price";
import { closureLabel, etLabel, untilLabel, WEEKEND_SILENCE_HOURS } from "../lib/hours";
import { ago, hypeNum, hype, hypeWei, price, quoteLabel, quotePrice, short, usdShort } from "../lib/format";
import { issuerName, sessionOf } from "../lib/stocks";
import { clockAt } from "../lib/v4";
import { OriginChip } from "./Origin";

/** Below this, a 1% push costs less than a round of drinks: the UI says the pool is thin. */
export const THIN_MOVE_ETH = 0.05;

export const isFeed = (o: MarketView["oracle"]): o is MarketView["oracle"] & FeedOracle => o.kind === "feed";
export const isPool = (o: MarketView["oracle"]): o is MarketView["oracle"] & PoolOracle => o.kind === "pool";
export const isStock = (o: MarketView["oracle"]): o is MarketView["oracle"] & StockOracle => o.kind === "stock";
/** A market whose readings Sagitta's signers post: every stock token's and every relayed feed's. */
export const isRelayed = (o: MarketView["oracle"]) => o.badge === "relayed";
/** A pool market whose prices are proven slot0 values of past seconds of a Uniswap v4 pool. */
export const isV4Pool = (o: MarketView["oracle"]): o is MarketView["oracle"] & PoolOracle => o.kind === "pool" && o.venue === "uniswap-v4";
/** The coin's pool pair: COIN/WHYPE (V3), COIN/HYPE (v4), or COIN/USDG and COIN/cbBTC for a quote market. */
export const pairOf = (v: MarketView, o: PoolOracle) => [v.ticker, o.quoteToken ? quoteLabel(o.quote) : o.venue === "uniswap-v4" ? "HYPE" : "WHYPE"].join("/");

/** The badge's words: Relayed price, Pool history, Chainlink. */
export const badgeLabel = (b: Badge) => READING.badge[b];

/** The badge every market carries: how its prices are made, with the rule in its title. */
export function ReadingBadge({ badge }: { badge: Badge }) {
  return (
    <span className={`chip badge-${badge}`} title={READING.badgeHint[badge]}>
      {badgeLabel(badge)}
    </span>
  );
}

/** What a ticket committed now waits for, in a few words (core.md §4.2, §4.3, §11.2). */
export function fillsAt(v: MarketView): string {
  const o = v.oracle;
  if (v.v4) return PROOF.fillsAt;
  if (isPool(o)) return "the pool's next trade";
  // FEED_LAG: a round fills only the tickets committed more than 60 s before it was observed
  const lag = Number(FEED_LAG);
  if (isStock(o)) {
    if (o.session === "closed" || o.session === "weekend") return "the second relayed price after the stock's market reopens";
    return `the first relayed price taken more than ${lag} s after the commit`;
  }
  // a memecoin's pool feed (a Pump.fun or Pons coin): its rounds sit on a 5 s grid and mature at POOL_LAG
  if (v.origin && isFeed(o)) return `the first pool round on the 5 s grid more than ${Number(POOL_LAG)} s after the commit`;
  if (isRelayed(o)) return `the first relayed round observed more than ${lag} s after the commit`;
  const lagged = `the first Chainlink round more than ${lag} s after the commit`;
  if (!isFeed(o) || o.hours === "24/7") return lagged;
  if (!o.session.open) return `the second round after the feed reopens, and more than ${lag} s after the commit`;
  return o.gapNext ? `the round after next, more than ${lag} s after the commit (the next one ends a closure and pays the gap)` : lagged;
}

/** One chip for the board's rows: a stock's session, a feed's hours, a pool's push cost. */
export function OracleChip({ v }: { v: MarketView }) {
  const o = v.oracle;
  if (isStock(o)) {
    const s = sessionOf(o.session);
    return (
      <span className={`chip ${s.state === "open" || s.state === "always" ? "feed" : "warn"}`} title={s.title}>
        {s.text}
      </span>
    );
  }
  if (isPool(o)) {
    if (o.depth.move1pctEth === null) return <span className="chip" title={`Cost to move: the HYPE it takes to move $${v.ticker}'s own pool 1%, still being measured.`}>push cost: measuring</span>;
    const move = hypeNum(o.depth.move1pctEth);
    const thin = move < THIN_MOVE_ETH;
    return (
      <span
        className={`chip ${thin ? "warn" : ""}`}
        title={`Cost to move: the HYPE it takes to move $${v.ticker}'s own pool 1% in its cheaper direction, at its thinnest point in the last 24 hours.${o.depth.lockedPct === null ? "" : o.depth.verified ? " Depth is mostly locked." : " Little of the depth is locked."}`}
      >
        {hype(move, move < 0.1 ? 3 : 2)} moves it 1%
      </span>
    );
  }
  if (!isFeed(o)) return null;
  const s = o.session;
  if (o.hours === "24/7") return <span className="chip feed">{isRelayed(o) ? "relayed · 24/7" : "chainlink · 24/7"}</span>;
  return s.open ? (
    <span className="chip feed" title={s.next ? `Closes ${etLabel(s.next)}` : "Open"}>
      chainlink · 24/5 open
    </span>
  ) : (
    <span className="chip warn" title={s.next ? `Reopens ${etLabel(s.next)}` : "Closed"}>
      closed for {closureLabel(s)}
    </span>
  );
}

/** The market page's oracle panel, for every kind. */
export function OraclePanel({ v, now }: { v: MarketView; now: number }) {
  const o = v.oracle;
  if (isStock(o)) return <StockPanel v={v} o={o} now={now} />;
  if (isFeed(o)) return v.origin ? <PoolFeedPanel v={v} o={o} now={now} /> : isRelayed(o) ? <RelayedFeedPanel v={v} o={o} now={now} /> : <FeedPanel o={o} now={now} />;
  return isV4Pool(o) ? <V4Panel v={v} o={o} now={now} /> : isPool(o) ? <PoolPanel v={v} o={o} now={now} /> : null;
}

/** "in 42s", "12m ago": a time against now. */
const when = (ts: number, now: number) => (ts > now ? `in ${untilLabel(ts - now)}` : ago(ts, now));

/** Where a relayed market's next reading stands: the observation time its queue waits for, the newest round, the ledger. */
export function ReadingStatus({ v, now }: { v: MarketView; now: number }) {
  const r = v.oracle.reading;
  const [open, setOpen] = useState(false);
  if (!r) return null;
  const status = r.nextTarget === null ? READING.idle : r.posted ? READING.posted : r.nextTarget > now ? READING.running : READING.waiting;
  return (
    <div className="reading-status" id="readings">
      <dl className="kv">
        <div>
          <dt>{READING.status}</dt>
          <dd>{status}</dd>
        </div>
        {r.nextTarget !== null && (
          <div>
            <dt>{READING.nextTarget}</dt>
            <dd className="num">
              observed {clockAt(r.nextTarget)} or later · {when(r.nextTarget, now)}
            </dd>
          </div>
        )}
        <div>
          <dt>{READING.newest}</dt>
          <dd className="num">{r.newest === null ? "—" : `${r.round !== null ? `round ${r.round.toLocaleString("en-US")} · ` : ""}observed ${ago(r.newest, now)}`}</dd>
        </div>
      </dl>
      <button type="button" className="linkish" aria-expanded={open} onClick={() => setOpen((x) => !x)} title={READING.ledgerHint}>
        {open ? "Hide" : READING.ledger} ↓
      </button>
      {open && <ReadingsLedger v={v} now={now} />}
    </div>
  );
}

/**
 * A round's flags in words, by its feed's path: CLOSURE (1) is a stock's first reading after a closure (it pays its move
 * and fills nothing new); STEP (2) applies a move of 2,000 ticks or more unpaid, set on a stock reading across a
 * corporate action, and on a copied Chainlink round whose move is its own (the signers saw every round since the last
 * copy, and none they left out moved the price), the ordinary copy.
 */
export const flagWords = (flags: number, path: "stock" | "chainlink") =>
  [flags & 1 ? "after a closure" : "", flags & 2 ? (path === "stock" ? "across a corporate action" : "a step: its own move") : ""].filter(Boolean);

/** Every relayed round posted to the market's feed, newest first: when it was observed, its price, signers and transaction. */
function ReadingsLedger({ v, now }: { v: MarketView; now: number }) {
  const r = usePoll(() => client.readings(v.key), [v.key], 15_000);
  if (r.loading && !r.data) return <span className="skeleton" style={{ height: 80 }} />;
  if (!r.data?.length) return <p className="note">No round has been posted to this feed yet.</p>;
  const quote = v.oracle.quote;
  return (
    <div className="table-wrap">
      <table className="tbl" aria-label="Posted readings">
        <thead>
          <tr>
            <th>Round</th>
            <th className="num">Price</th>
            <th>Signers</th>
            <th>Posted</th>
          </tr>
        </thead>
        <tbody>
          {r.data.slice(0, 20).map((x) => (
            <tr key={`${x.tx}:${x.round}`}>
              <td className="num">
                {x.round.toLocaleString("en-US")}
                <span className="micro"> · observed {ago(x.observedAt, now)}</span>
                {flagWords(x.flags, isStock(v.oracle) ? "stock" : "chainlink").map((w) => (
                  <span className="micro" key={w}>
                    {" "}
                    · {w}
                  </span>
                ))}
              </td>
              <td className="num">{x.price === null ? "—" : quotePrice(x.price, quote)}</td>
              <td className="num">{x.signers === null ? "—" : x.signers.map((s) => short(s)).join(", ")}</td>
              <td>
                <a className="addr" href={explorerTx(x.tx)} target="_blank" rel="noreferrer">
                  {ago(x.postedAt, now)} ↗
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StockPanel({ v, o, now }: { v: MarketView; o: MarketView["oracle"] & StockOracle; now: number }) {
  const s = sessionOf(o.session);
  return (
    <section className="panel oracle-panel" id="oracle" aria-label="Oracle">
      <h2 className="panel-h">
        Oracle <span className="micro">{issuerName(o.issuer)} · {v.symbol}</span> <ReadingBadge badge={o.badge} />
      </h2>
      <div className={`session ${s.state === "open" || s.state === "always" ? "open" : "closed"}`} role="status">
        <span className={`live-dot ${s.state === "open" || s.state === "always" ? "" : "off"}`} aria-hidden />
        <b>{s.state === "always" ? "Trades 24/7" : s.state === "open" ? "Its stock's market is open" : `Its stock's market is ${s.text}`}</b>
        <span className="sub">{STOCK.sessionHint}</span>
      </div>
      <dl className="kv">
        <div>
          <dt>Token</dt>
          <dd title={o.mint ?? undefined}>
            {issuerName(o.issuer)} · {v.symbol}
            {o.mint ? ` · ${short(o.mint)}` : ""}
          </dd>
        </div>
        <div>
          <dt>Feed</dt>
          <dd>
            <a className="addr" href={explorerAddress(o.feed)} target="_blank" rel="noreferrer">
              {v.symbol} / USD · {short(o.feed)} ↗
            </a>
          </dd>
        </div>
        <div>
          <dt>Price</dt>
          <dd>{STOCK.pricedBy}</dd>
        </div>
        <div>
          <dt>Unit</dt>
          <dd>{STOCK.rawUnit}</dd>
        </div>
        <div>
          <dt>Last applied</dt>
          <dd className="num">
            {quotePrice(o.applied, "USD")} · {o.appliedAt > 0 ? ago(o.appliedAt, now) : "—"}
          </dd>
        </div>
      </dl>
      <ReadingStatus v={v} now={now} />
      {o.session !== null && (
        <p className="note">
          {s.state === "open"
            ? `A ticket fills at the first relayed price taken more than ${Number(FEED_LAG)} s after it. The first reading after the stock's market reopens pays the whole closure's move but fills nothing new, so a ticket committed while it is closed fills at the reading after it.`
            : "No readings until the stock's market reopens. The first one after that pays the whole closure's move but fills nothing new; a ticket committed now fills at the reading after it."}
        </p>
      )}
    </section>
  );
}

/**
 * A memecoin's market on its pool feed (a Pump.fun coin from Solana, a Pons coin from Robinhood Chain): pool rounds, each
 * the mean of its pool's price at three marks 5 s apart on its origin chain, read from the chain's history behind its
 * head and relayed while tickets wait. The fuller pool panel (its marks, its proofs) comes after launch.
 */
function PoolFeedPanel({ v, o, now }: { v: MarketView; o: MarketView["oracle"] & FeedOracle; now: number }) {
  const at = v.origin ? ORIGINS[v.origin] : null;
  return (
    <section className="panel oracle-panel" id="oracle" aria-label="Oracle">
      <h2 className="panel-h">
        Oracle <span className="micro">pool rounds · {o.pair}</span> <ReadingBadge badge={o.badge} /> <OriginChip origin={v.origin} />
      </h2>
      <div className="session open" role="status">
        <span className="live-dot" aria-hidden />
        <b>Updating 24/7</b>
      </div>
      <dl className="kv">
        <div>
          <dt>Feed</dt>
          <dd>
            <a className="addr" href={explorerAddress(o.feed)} target="_blank" rel="noreferrer">
              {o.pair} · {short(o.feed)} ↗
            </a>
          </dd>
        </div>
        {o.account && at && (
          <div>
            <dt>Pool</dt>
            <dd title={o.account}>
              {at.launchpad} coin&apos;s pool on {at.name} · {short(o.account)}
            </dd>
          </div>
        )}
        <div>
          <dt>Last round</dt>
          <dd>{o.updatedAt > 0 ? `observed ${ago(o.updatedAt, now)}` : "—"}</dd>
        </div>
        <div>
          <dt>Price</dt>
          <dd>
            the mean of the pool&apos;s price at three marks 5 s apart{at ? ` on ${at.name}` : ""}, read from the chain&apos;s history behind its head, signed by the price signers and
            posted on chain while tickets wait; a ticket fills at the first round on the 5 s grid more than {Number(POOL_LAG)} s after it
          </dd>
        </div>
        <div>
          <dt>Last applied</dt>
          <dd className="num">
            {quotePrice(o.applied, o.quote)} · {o.appliedAt > 0 ? ago(o.appliedAt, now) : "—"}
          </dd>
        </div>
      </dl>
      <ReadingStatus v={v} now={now} />
    </section>
  );
}

/** A crypto feed's market on Elysium: Chainlink's rounds on Solana, copied as they are and relayed while tickets wait. */
function RelayedFeedPanel({ v, o, now }: { v: MarketView; o: MarketView["oracle"] & FeedOracle; now: number }) {
  return (
    <section className="panel oracle-panel" id="oracle" aria-label="Oracle">
      <h2 className="panel-h">
        Oracle <span className="micro">chainlink · {o.pair}</span> <ReadingBadge badge={o.badge} />
      </h2>
      <div className="session open" role="status">
        <span className="live-dot" aria-hidden />
        <b>Updating 24/7</b>
      </div>
      <dl className="kv">
        <div>
          <dt>Feed</dt>
          <dd>
            <a className="addr" href={explorerAddress(o.feed)} target="_blank" rel="noreferrer">
              {o.pair} · {short(o.feed)} ↗
            </a>
          </dd>
        </div>
        {o.account && (
          <div>
            <dt>Copies</dt>
            <dd title={o.account}>Chainlink&apos;s {o.pair} on Solana · {short(o.account)}</dd>
          </div>
        )}
        <div>
          <dt>Last round</dt>
          <dd>{o.updatedAt > 0 ? `observed ${ago(o.updatedAt, now)}` : "—"}</dd>
        </div>
        <div>
          <dt>Price</dt>
          <dd>a round of Chainlink&apos;s feed with its own answer and time, signed by the price signers and posted on chain while tickets wait; a ticket fills at the first round observed more than {Number(FEED_LAG)} s after it</dd>
        </div>
        <div>
          <dt>Last applied</dt>
          <dd className="num">
            {quotePrice(o.applied, o.quote)} · {o.appliedAt > 0 ? ago(o.appliedAt, now) : "—"}
          </dd>
        </div>
      </dl>
      <ReadingStatus v={v} now={now} />
    </section>
  );
}

/**
 * A v4 market's oracle: the pool's proven prices, the cost to move counted on the coin's own pool alone (in HYPE), the
 * oracle and pool, the proof fee, and for a quote market the quote it is priced in and a HYPE figure for reference only.
 */
function V4Panel({ v, o, now }: { v: MarketView; o: MarketView["oracle"] & PoolOracle; now: number }) {
  const px = usePrices();
  const move1 = o.depth.move1pctEth === null ? null : hypeNum(o.depth.move1pctEth);
  const pair = pairOf(v, o);
  const t = v.v4;
  return (
    <section className="panel oracle-panel" id="oracle" aria-label="Oracle">
      <h2 className="panel-h">
        Oracle <span className="micro">uniswap v4 · proven prices</span>
      </h2>
      <div className="mcost">
        <span className="micro" title={QUOTE_MARKET.costHint(v.ticker, pair)}>
          {QUOTE_MARKET.costToMove}
        </span>
        {move1 === null ? (
          <>
            <b className="num">—</b>
            <span className="sub">still measuring what it takes to push ${v.ticker}'s own pool 1%</span>
          </>
        ) : (
          <>
            <b className={`num ${move1 < THIN_MOVE_ETH ? "warn-ink" : ""}`}>{hype(move1, move1 < 0.1 ? 3 : 2)}</b>
            <span className="sub">
              moves ${v.ticker} 1% in its own {pair} pool · {usdShort(px.usd(move1))}
            </span>
          </>
        )}
      </div>
      <dl className="kv">
        <div>
          <dt>Pool</dt>
          <dd>
            {pair} · Uniswap v4{t?.poolId ? ` · ${short(t.poolId)}` : ""}
            {t?.hooks && !/^0x0{40}$/i.test(t.hooks) ? (
              <>
                {" "}
                · hook{" "}
                <a className="addr" href={explorerAddress(t.hooks)} target="_blank" rel="noreferrer">
                  {short(t.hooks)} ↗
                </a>
              </>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Oracle</dt>
          <dd>
            <a className="addr" href={explorerAddress(t?.oracle ?? o.pool)} target="_blank" rel="noreferrer">
              {short(t?.oracle ?? o.pool)} ↗
            </a>
          </dd>
        </div>
        <div>
          <dt>Price</dt>
          <dd>the pool's price at the end of a past second, proven from block headers and a storage proof, never its live price</dd>
        </div>
        {o.quoteToken && (
          <div>
            <dt>{QUOTE_MARKET.pricedIn(quoteLabel(o.quote))}</dt>
            <dd>
              {quotePrice(o.price, o.quote)}
              {o.refEth !== null && Number.isFinite(o.refEth) ? (
                <span className="sub" title={QUOTE_MARKET.refHint(quoteLabel(o.quote))}>
                  ≈ {price(o.refEth)} HYPE · {QUOTE_MARKET.reference}
                </span>
              ) : null}
            </dd>
          </div>
        )}
        <div>
          <dt>{PROOF.fee}</dt>
          <dd className="num">{t ? (v.status === "frozen" ? PROOF.frozen : PROOF.feeEach(hypeWei(t.proofFee, 6))) : "—"}</dd>
        </div>
        <div>
          <dt>Last applied</dt>
          <dd className="num">{o.appliedReadingAt > 0 ? `${clockAt(o.appliedReadingAt)} · ${ago(o.appliedReadingAt, now)}` : "—"}</dd>
        </div>
      </dl>
      <p className="note">
        {o.quoteToken ? `${QUOTE_MARKET.note(v.ticker, quoteLabel(o.quote))} ` : ""}
        Pushing ${v.ticker}'s own pool is part of the game. A push pays only if it is held past the end of a second; one undone within the same second never reaches a
        proven price.
      </p>
    </section>
  );
}

function PoolPanel({ v, o, now }: { v: MarketView; o: MarketView["oracle"] & PoolOracle; now: number }) {
  const px = usePrices();
  const depth = o.depth.eth === null ? null : hypeNum(o.depth.eth);
  const move1 = o.depth.move1pctEth === null ? null : hypeNum(o.depth.move1pctEth);
  const push = o.depth.pushCostEth === null ? null : hypeNum(o.depth.pushCostEth);
  const above = o.depth.pushableAboveEth === null ? null : hypeNum(o.depth.pushableAboveEth);
  const quiet = now - o.lastObsTs;
  return (
    <section className="panel oracle-panel" id="oracle" aria-label="Oracle">
      <h2 className="panel-h">
        Oracle <span className="micro">uniswap v3 · on demand</span>
      </h2>
      <div className="mcost">
        <span className="micro">Manipulation cost</span>
        {move1 === null ? (
          <>
            <b className="num">—</b>
            <span className="sub">still measuring what it takes to move ${v.ticker}'s pool 1%</span>
          </>
        ) : (
          <>
            <b className={`num ${move1 < THIN_MOVE_ETH ? "warn-ink" : ""}`}>{hype(move1, move1 < 0.1 ? 3 : 2)}</b>
            <span className="sub">
              moves ${v.ticker} 1% at its pool's thinnest in the last 24 h · {usdShort(px.usd(move1))}
              {push !== null && <> · a push held across an observation costs {hype(push, push < 0.01 ? 4 : 3)} in fees</>}
            </span>
          </>
        )}
      </div>
      <dl className="kv">
        <div>
          <dt>Pool</dt>
          <dd>
            <a className="addr" href={explorerAddress(o.pool)} target="_blank" rel="noreferrer">
              {v.ticker}/WHYPE {o.feeBps / 100}% · {short(o.pool)} ↗
            </a>
          </dd>
        </div>
        <div>
          <dt>Price</dt>
          <dd>a pair of stored observations: the pool's closing price of a past second (2-obs)</dd>
        </div>
        <div>
          <dt>Pushable above</dt>
          <dd className="num">{above === null ? "—" : `${hype(above, above < 0.01 ? 4 : 3)} · a losing pot bigger than this pays whoever holds the other side and pushes`}</dd>
        </div>
        <div>
          <dt>Last observation</dt>
          <dd className={quiet > 600 ? "warn-ink" : ""}>
            {ago(o.lastObsTs, now)}
            {quiet > 600 ? " · quiet pool: a waiting ticket needs two writes" : ""}
          </dd>
        </div>
        <div>
          <dt>Observation slots</dt>
          <dd className="num">{o.cardinality > 0 ? o.cardinality.toLocaleString("en-US") : "—"}</dd>
        </div>
        {depth !== null && (
          <div>
            <dt>Depth</dt>
            <dd className="num">
              {hype(depth, 1)} in range
              {o.depth.lockedPct !== null && ` · ${o.depth.lockedPct}% locked`}{" "}
              <span className={`chip ${o.depth.verified ? "ok" : "warn"}`}>{o.depth.verified ? "verified depth" : "unverified depth"}</span>
            </dd>
          </div>
        )}
      </dl>
      <p className="note">
        Pushing ${v.ticker}'s own pool is part of the game. A push pays only if it is held across a second boundary, and it costs the pool's {o.feeBps / 100}% fee
        each way; an atomic push leaves no trace in the stored observations.
      </p>
    </section>
  );
}

function FeedPanel({ o, now }: { o: MarketView["oracle"] & FeedOracle; now: number }) {
  const s = o.session;
  const silent = now - o.updatedAt;
  return (
    <section className="panel oracle-panel" id="oracle" aria-label="Oracle">
      <h2 className="panel-h">
        Oracle <span className="micro">chainlink · {o.pair}</span>
      </h2>
      <div className={`session ${s.open ? "open" : "closed"}`} role="status">
        <span className={`live-dot ${s.open ? "" : "off"}`} aria-hidden />
        {o.hours === "24/7" ? (
          <b>Updating 24/7</b>
        ) : s.open ? (
          <>
            <b>Market open · 24/5</b>
            {s.next && (
              <span className="sub">
                closes {etLabel(s.next)} · in {untilLabel(s.next - now)}
              </span>
            )}
          </>
        ) : (
          <>
            <b>Closed for {closureLabel(s)}</b>
            {s.next && (
              <span className="sub">
                reopens {etLabel(s.next)} · in {untilLabel(s.next - now)}
              </span>
            )}
          </>
        )}
      </div>
      <dl className="kv">
        <div>
          <dt>Feed</dt>
          <dd>
            <a className="addr" href={explorerAddress(o.feed)} target="_blank" rel="noreferrer">
              {o.pair} · {short(o.feed)} ↗
            </a>
          </dd>
        </div>
        <div>
          <dt>Last update</dt>
          <dd className={!s.open || (o.heartbeatS !== null && silent > o.heartbeatS) ? "warn-ink" : ""}>
            {o.roundId ? `round ${o.roundId.slice(-6)} · ` : ""}
            {ago(o.updatedAt, now)}
          </dd>
        </div>
        <div>
          <dt>Updates on</dt>
          <dd className="num">
            {o.deviationBps === null || o.heartbeatS === null
              ? "a deviation or a heartbeat, as the feed's owner set them"
              : `a ${(o.deviationBps / 100).toFixed(2)}% move, or every ${o.heartbeatS >= 3600 ? `${o.heartbeatS / 3600} h` : `${o.heartbeatS / 60} min`}`}
          </dd>
        </div>
        <div>
          <dt>Hours</dt>
          <dd>
            {o.hours === "24/7"
              ? "24/7"
              : `24/5: no rounds from Friday 8 PM to Sunday 8 PM ET or on US market holidays. The last print usually lands near Friday's 4 PM close, so a weekend runs about ${WEEKEND_SILENCE_HOURS} h silent.`}
          </dd>
        </div>
        {o.multiplier !== null && (
          <div>
            <dt>Multiplier</dt>
            <dd className="num">
              ×{o.multiplier.toFixed(4)} · the feed already includes the token's split and dividend multiplier
            </dd>
          </div>
        )}
      </dl>
      {o.hours === "24/5" && (
        <p className="note">
          {s.open
            ? "A ticket fills at the first round observed after it. A round that ends a silence of more than 23 h (a weekend, a holiday, a calm 24 h heartbeat) pays the whole gap but fills nothing new, so a ticket committed during a closure fills at the round after it."
            : "No rounds until the feed reopens. The first round after that pays the whole closure's move but fills nothing new; a ticket committed now fills at the round after it."}
        </p>
      )}
    </section>
  );
}
