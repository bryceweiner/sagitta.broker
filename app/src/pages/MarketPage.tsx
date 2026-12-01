// /m/:key — one market as a trading terminal: the strip with its siblings (other markets on its coin or feed) and
// every other market a click away, the holders and live fills on the left, the readings chart in the middle with your
// positions, tickets and every trade under it, and the Take position card on the right (Long·UP / Short·DOWN; Buy /
// Cash out). The pots, the rules, the oracle and the upkeep calls (Execute, Settle up, Touch, Top up the pots) sit in the
// Inside this market panel, closed until opened (a #pots, #rules, #oracle or #chores link opens it: App's
// useScrollOnNavigate). The PnL card lives on Winners and the house rules on the board, not here (owner, 2026-11-07).
// Every commit names its payees: the recipient of its shares or HYPE and the refundTo of a whole refund, the wallet by
// default (the SDK's payee guard refuses a market or a side token). Tickets show their maturity from the chain, then
// fill or refund; a side's older epochs show with what they convert to and a Convert. Words come from @sagitta/copy.
// The key is a market address or one of @sagitta/sdk's slugs (lib/slug.ts): `tslax` is xStocks' TSLAx's lead market and
// `btc-usd` the BTC / USD feed's, `btc-usd-<tag>` names one market, and a feed address finds its lead. A key that several
// markets answer to (a ticker several issuers' tokens share) lists them to choose from.
// v4 markets add the proof fee and forfeit lines to the ticket and send the fee with each commit, a price-proof card
// under the ticket (with "Post price proof" when the site's prover is late), the loss-run and freeze notes, each lost
// ticket's forfeit in the history, and, on the house token's market, the buy-and-burn panel. A quote market prices in
// its quote token, with a HYPE figure for reference only.
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { isAddress } from "viem";
import { ACTIONS, CORE_ERRORS, PROOF, TICKET } from "@sagitta/copy";
import { useAccount } from "wagmi";
import { BowPots } from "../components/BowPots";
import { markKind, SideFigure, SideWord, TokenMark } from "../components/Brand";
import { WalletButton } from "../components/bits";
import { fillsAt, isFeed, isPool, isRelayed, isStock, OraclePanel } from "../components/Oracle";
import { PinButton } from "../components/PinButton";
import { Flash, useNow } from "../components/Pulse";
import { Flex, marketShare, Tweet } from "../components/Share";
import { useToasts } from "../components/Toasts";
import { Avatar, eventRow, MarketBar, MarketPills, Mark, moveOver, TermChart, TraderList, type TRow } from "../components/Terminal";
import { OldEpochs, owedHere, payee, Payees, TicketRow, type Tab } from "../components/Tickets";
import { BurnCard, ForfeitNote, OrderProof, ProofCard, proofLine } from "../components/V4";
import { CHAIN_ACCOUNT_MS, CHAIN_VIEW_MS, explorerAddress, explorerTx, FEE, GAS_RESERVE_WEI, MIN_MINT_WEI, MIN_REDEEM_WEI } from "../config";
import { client, mock, MOCK_COPY, SIDE, type Address, type Book, type Ev, type MarketView, type Side } from "../data";
import { usePoll, useSend } from "../hooks";
import { usePrices } from "../hooks/price";
import { confetti } from "../lib/confetti";
import { ago, amount, hype, hypeNum, hypeWei, lev, parseAmount, pct, price, quoteLabel, short, shares as fmtShares, usdShort } from "../lib/format";
import { closureLabel, etLabel, untilLabel } from "../lib/hours";
import { rememberMarket } from "../lib/market-navigation";
import { pots, siblingTag, useSort } from "../lib/order";
import { basisByPosition, positionPnl } from "../lib/pnl";
import { bookAfterPending, MAX_QUOTE, mintQuote, payShare, redeemQuote, whatIf } from "../lib/quote";
import { referrerFor } from "../lib/ref";
import { resolveHeld, type Held } from "../lib/slug";
import { tickerOf } from "../lib/stocks";
import { currentShare, revealTarget, setHash, useQuery } from "../lib/url";
import { MAX_WAIT_DAYS, PROOF_WINDOW_MIN, proofFeeNow } from "../lib/v4";


export default function MarketPage() {
  const { key = "" } = useParams();
  const { address } = useAccount();
  const others = usePoll(() => client.markets(), [], 30_000);
  const board = others.data?.markets;
  // a slug, or a coin or feed address, resolves over the board; a market's own address loads at once, before the board.
  // While the chain can't be read, a key keeps the market it already resolved to (resolveHeld).
  const held = useRef<Held | null>(null);
  const match = useMemo(() => (board ? resolveHeld(key, board, held.current) : null), [key, board]);
  const market = (match?.type === "found" ? match.market.address : isAddress(key) ? key : null) as Address | null;
  useEffect(() => {
    if (match?.type === "found") held.current = { key, address: match.market.address };
  }, [key, match]);
  // the chain's own reads, every 10 s for the pots and NAV and every 15 s for the wallet's holdings here: the rest of
  // the page is the API's. Until the first chain read answers, the market's row already in memory (its last live view,
  // else the board's) stands in, so the page renders at once; fields only the chain knows wait as placeholders.
  const view = usePoll(() => (market ? client.market(market) : Promise.resolve(null)), [market], CHAIN_VIEW_MS);
  const live = marketShown(market, view, board, client.peek?.bind(client));
  const v = live.v;
  const stats = usePoll(() => client.marketStats(24), [], 60_000);
  const [sort, setSort] = useSort();
  const feed = usePoll(() => (market ? client.feed({ market }) : Promise.resolve([] as Ev[])), [market], 5_000);
  const wins = usePoll(() => client.winners(), [], 20_000);
  const book = usePoll(() => (address && market ? client.book(address, { market }) : Promise.resolve(null)), [address, market], CHAIN_ACCOUNT_MS);
  const toasts = useToasts();
  const now = useNow(1000);

  useEffect(() => {
    if (v) rememberMarket(v.key);
  }, [v?.key]);
  useEffect(() => {
    if (v) document.title = `${tickerOf(v)} · UP ${lev(v.side[0].leverage)} · DOWN ${lev(v.side[1].leverage)} · Sagitta`;
  }, [v?.ticker, v?.side[0].leverage, v?.side[1].leverage]);

  if (!market) {
    if (!board) return others.error ? <NotFound what={`Couldn't load the board: ${others.error}`} /> : <MarketSkeleton />;
    if (match?.type === "choose") return <Choose k={key} candidates={match.candidates.map((c) => c.view)} />;
    return <NotFound what="No market goes by that name." />;
  }
  // a coin's or a feed's own address is no market's: wait for the board, which resolves it to the lead of its markets
  if ((view.loading || (!board && !others.error)) && !v) return <MarketSkeleton />;
  if (!v) return <NotFound what={view.error ? `Couldn't load: ${view.error}` : "Nothing trades at this address."} />;

  const refresh = () => {
    view.refresh();
    book.refresh();
    feed.refresh();
  };
  const all = others.data ? [...others.data.markets.filter((o) => o.key !== v.key), v] : [v];
  const statsState = stats.data ? "ok" : stats.loading ? "loading" : "error";
  const mine = book.data ?? null;
  return (
    <>
      <h1 className="sr-only">
        {tickerOf(v)} / {quoteLabel(v.oracle.quote)}: long UP or short DOWN, never liquidated
      </h1>
      <div className="tstrip mkt-strip">
        {/* the switcher (this market, its siblings, all markets) sits above the market bar (owner, 2026-11-07) */}
        <MarketPills current={v} all={all} stats={stats.data} statsState={statsState} sort={sort} onSort={setSort} />
        <MarketBar v={v} stat={stats.data?.get(v.key)}>
          <span className="mbar-actions btn-row">
            <PinButton v={v} className="btn small" />
            <Flex target={marketShare(v, address ?? null)} className="btn small" label="Flex" />
            <button
              className="btn small"
              onClick={() => {
                void navigator.clipboard?.writeText(currentShare(address));
                toasts.push({ s: "ok", title: "Link copied", body: `The link keeps your side, tab and amount.${address ? " Referral credit goes to this wallet." : ""}` });
              }}
            >
              Copy link
            </button>
          </span>
        </MarketBar>
      </div>
      {live.notice && (
        <aside className="notice" role="status">
          Live state is unavailable right now: the chain didn't answer, so the pots, queue and epochs below are the indexer's last snapshot. It retries every few
          seconds.
        </aside>
      )}

      <div className="tgrid mkt-tgrid">
        <MarketTraders v={v} feed={feed.data} feedLoading={feed.loading} feedError={feed.error} />
        <div className="tcard tchart-card mkt-chart">
          <TermChart v={v} events={feed.data} wins={wins.data?.wins} />
          <ChartFoot v={v} now={now} />
        </div>
        <div className="tcol mkt-side">
          <TicketCard v={v} book={mine} now={now} onDone={refresh} />
          <ProofCard v={v} now={now} onDone={refresh} />
          <BurnCard v={v} now={now} />
        </div>
        <BottomTabs v={v} book={mine} feed={feed.data} feedLoading={feed.loading} feedError={feed.error} now={now} onDone={refresh} />
      </div>

      <UnderTheHood>
        <div className="hood-col">
          <PotsPanel v={v} queueKnown={live.queueKnown} />
          <RulesPanel v={v} />
        </div>
        <div className="hood-col">
          <OraclePanel v={v} now={now} />
          <Chores v={v} book={mine} now={now} onDone={refresh} queueKnown={live.queueKnown} />
        </div>
      </UnderTheHood>
    </>
  );
}

/** What the market page shows for `market`: its polled view, else (until that poll answers) the view in memory. */
export type MarketShown = {
  readonly v: MarketView | null;
  /**
   * "Live state is unavailable": the page's own read answered with the API's snapshot (the chain didn't answer), or the
   * read failed with nothing to show for this market, whatever the view in memory says.
   */
  readonly notice: boolean;
  /**
   * The queue's counts can be shown: only the chain reads them, so not while the board's row stands in for a read still
   * running. Once the read has answered (or failed) they show, the API's snapshot's under the notice.
   */
  readonly queueKnown: boolean;
};

/**
 * The view to render: the market's own poll once it answers; before that, the client's memory of it (its live view only
 * while as fresh as the poll would be, else its board row: ApiClient.peek), else its row on the board this page polls.
 * So a market opened from the board renders at once, and the chain's view merges in when it lands. A read that failed
 * with nothing for this market shows the board's row under the notice, never a live view the page can no longer vouch
 * for. Cheap, and called on every render, so a live view in memory ages out (to the board's row) while a poll waits.
 */
export function marketShown(
  market: Address | null,
  view: { data: MarketView | null | undefined; error: string | null; loading: boolean },
  board: readonly MarketView[] | undefined,
  peek: ((key: Address) => MarketView | null) | undefined,
): MarketShown {
  if (!market) return { v: null, notice: false, queueKnown: false };
  const same = (m: MarketView | null | undefined): m is MarketView => !!m && m.key.toLowerCase() === market.toLowerCase();
  if (same(view.data)) return { v: view.data, notice: view.data.source === "api", queueKnown: true };
  const row = board?.find(same) ?? null;
  const held = peek?.(market) ?? null;
  if (view.error && !view.loading) return { v: row ?? (same(held) && held.source === "api" ? held : null), notice: true, queueKnown: true };
  const v = same(held) ? held : row;
  return { v, notice: false, queueKnown: v?.source === "chain" };
}

/** A number only the chain knows, while the board's row stands in: a placeholder of the same height, not a wrong 0. */
const Unknown = ({ w = "2.5em" }: { w?: string }) => <span className="skeleton" aria-label="loading" style={{ display: "inline-block", width: w, height: "1em", verticalAlign: "middle" }} />;

/** The pots, rules, oracle and chores, folded away until opened. Left uncontrolled (no `open` prop), so a deep link
 *  into it can open it from the DOM (App's useScrollOnNavigate) without React closing it again on the next render. */
export function UnderTheHood({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  // a page opened at /m/<key>#chores renders this only once the market loads, after App's scroll has looked and missed
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    const el = id ? document.getElementById(id) : null;
    if (!el || !ref.current?.contains(el)) return;
    revealTarget(el);
    const frame = requestAnimationFrame(() => el.scrollIntoView({ block: "start" }));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <details className="under-hood" id="hood" ref={ref}>
      <summary className="hood-summary">
        <h2 className="section-h">Inside this market</h2>
        <span className="micro hood-hint">Pots · rules · oracle · upkeep</span>
      </summary>
      <div className="hood-grid">{children}</div>
    </details>
  );
}

/** What the next reading moves, under the chart. */
function ChartFoot({ v, now }: { v: MarketView; now: number }) {
  const chg = moveOver(v);
  const empty = BigInt(v.side[0].pot) + BigInt(v.side[1].pot) === 0n;
  return (
    <div className="tchart-foot">
      <span className="micro">
        {empty ? (
          <>Pots empty: the first commit, UP or DOWN, decides the opening leverage.</>
        ) : !v.pending ? (
          <>{v.queue.readingReady ? "A flat reading waits to be applied." : "Pots price every reading a poke can apply."}</>
        ) : (
          <>
            <b className={v.pending.payer === 0 ? "up" : "down"}>{SIDE[v.pending.payer]}</b> owes <b className="num">{pct(1 - v.pending.keep, 1)}</b> of its pot ·{" "}
            <Flash watch={v.pending.amount} as="b" className="num">
              {hypeWei(v.pending.amount, 4)}
            </Flash>{" "}
            moves on the next poke
          </>
        )}
        {" · "}last applied {ago(v.oracle.appliedAt, now)}
      </span>
      <Tweet
        text={`${tickerOf(v)} ${chg >= 0 ? "+" : ""}${(chg * 100).toFixed(3)}% in the last hour · UP ${lev(v.side[0].leverage)}, DOWN ${lev(v.side[1].leverage)}`}
        path={`/m/${v.key}`}
      />
    </div>
  );
}

// ---------------------------------------------------------------- the ticket

/** One choice row: Long · UP / Short · DOWN, in ?side=0|1; then Buy (commitMint) or Cash out (commitRedeem), in ?tab=. */
export function TicketCard({ v, book, now, onDone }: { v: MarketView; book: Book | null; now: number; onDone: () => void }) {
  const q = useQuery();
  const side: Side = q.get("side") === "1" ? 1 : 0;
  return (
    <section className="tcard ticket" aria-label="Take position" id="trade">
      <header className="tk-head">
        <h2 className="card-h">Take position</h2>
        <Flash watch={v.oracle.price} className="num tk-mark">
          <Mark v={v} />
        </Flash>
      </header>
      <div className="tk-choice btn-row" role="group" aria-label="Long or short">
        {([0, 1] as const).map((i) => (
          <button key={i} type="button" className={`tk-opt ${i === 0 ? "u" : "d"}`} aria-pressed={side === i} onClick={() => q.set({ side: i })}>
            <span className="tk-opt-l">
              <SideFigure side={i} size={16} />
              {i === 0 ? "Long" : "Short"} · <span className={i === 0 ? "up" : "down"}>{SIDE[i]}</span>
            </span>
            <Flash watch={v.side[i].leverage} as="b" className="num">
              {lev(v.side[i].leverage)}
            </Flash>
          </button>
        ))}
      </div>
      <TicketBody v={v} book={book} side={side} now={now} onDone={onDone} />
      <Pending v={v} book={book} now={now} onDone={onDone} />
    </section>
  );
}

function TicketBody({ v, book, side, now, onDone }: { v: MarketView; book: Book | null; side: Side; now: number; onDone: () => void }) {
  const q = useQuery();
  const { address } = useAccount();
  const send = useSend();
  const px = usePrices();
  const tab: Tab = q.get("tab") === "redeem" ? "redeem" : "mint";
  const setTab = (t: Tab) => q.set({ tab: t === "mint" ? null : t, amt: null });
  const [input, setInputRaw] = useState(() => q.get("amt") ?? "");
  const setInput = (s: string) => {
    setInputRaw(s);
    q.set({ amt: s || null });
  };
  const [busy, setBusy] = useState<Side | null>(null);
  const [toText, setTo] = useState("");
  const [refundText, setRefund] = useState("");
  const recipient = payee(toText, address);
  const refundTo = payee(refundText, address);
  const badPayee = recipient === false || refundTo === false;
  const raw = parseAmount(input, 18);
  const invalid = input.trim() !== "" && raw === null;
  const held = book?.positions.find((p) => p.market === v.key && p.side === side);
  const have = book ? (tab === "mint" ? BigInt(book.eth) : BigInt(held?.shares ?? "0")) : null;
  // a v4 market's proof fee rides on every commit: on top of a mint's gross, as a cash-out's whole value
  const fee = proofFeeNow(v);
  // a share link can carry any ?amt=: past 2^128 wei nothing is quoted, and nothing past the balance either
  const tooBig = raw !== null && raw > MAX_QUOTE;
  const tooMuch = raw !== null && have !== null && (tab === "mint" ? raw + fee > have : raw > have);
  const noFeeEth = tab === "redeem" && fee > 0n && book !== null && BigInt(book.eth) < fee;
  const amt = raw !== null && raw > 0n && !tooBig && !tooMuch ? raw : null;
  const referrer = referrerFor(address);
  const quotes = useMemo(() => (tab === "mint" && amt !== null ? ([0, 1] as const).map((s) => mintQuote(v, s, amt, !!referrer)) : null), [tab, amt?.toString(), v, referrer]);
  const redeem = useMemo(() => (tab === "redeem" && amt !== null ? redeemQuote(bookAfterPending(v), side, amt) : null), [tab, amt?.toString(), v, side]);
  const minMint = BigInt(v.limits?.minMint ?? MIN_MINT_WEI);
  const minRedeem = BigInt(v.limits?.minRedeem ?? MIN_REDEEM_WEI) || MIN_REDEEM_WEI;
  const tooSmall = amt !== null && (tab === "mint" ? amt < minMint : (redeem?.payout ?? 0n) < minRedeem);
  const gateShut = tab === "mint" && v.mintOpen === false;
  const zero = raw !== null && raw === 0n && input.trim() !== "";
  const o = v.oracle;
  const s = isFeed(o) ? o.session : null;
  const closed = s !== null && !s.open;
  // a stock token that follows its stock's session, while that session is shut
  const stockClosed = isStock(o) && (o.session === "closed" || o.session === "weekend");
  const blocked = !address || !raw || raw <= 0n || invalid || tooBig || tooMuch || tooSmall || badPayee || gateShut || noFeeEth || busy !== null;
  const err = invalid
    ? "Enter a number, like 0.05, with at most 18 decimals."
    : zero
      ? "Enter an amount above zero."
      : tooBig
        ? tab === "mint"
          ? "That's more HYPE than there is. Try a smaller number."
          : "That's more shares than there are."
        : tooMuch
          ? tab === "mint"
            ? "Not enough HYPE in the wallet. Keep a little for gas."
            : "More shares than you hold."
          : tooSmall
            ? tab === "mint"
              ? `The smallest ticket is ${hype(hypeNum(minMint))}.`
              : `Too small to cash out: worth less than ${hype(hypeNum(minRedeem))}.`
            : badPayee
              ? "That's not an address. Leave it empty to use your wallet."
              : noFeeEth
                ? `A cash-out here sends the ${hypeWei(fee, 6)} proof fee, and the wallet holds less HYPE than that.`
                : null;

  async function submit(sd: Side) {
    if (!raw || !address || !recipient || !refundTo) return;
    setBusy(sd);
    const hash =
      tab === "mint"
        ? await send(`${ACTIONS.buy(SIDE[sd])} on ${tickerOf(v)}`, { kind: "commitMint", market: v.key, side: sd, gross: raw, recipient, referrer, refundTo, shown: v.kind === "pool" ? "pool" : "feed", ...(v.v4 ? { proofFee: fee } : {}) })
        : await send(`${ACTIONS.cashOut(SIDE[sd])} on ${tickerOf(v)}`, { kind: "commitRedeem", market: v.key, side: sd, shares: raw, recipient, refundTo, ...(v.v4 ? { proofFee: fee } : {}) });
    setBusy(null);
    if (hash) {
      setInput("");
      if (sd !== side) q.set({ side: sd });
      onDone();
      if (tab === "mint") confetti(sd);
    }
  }
  const setFrac = (f: number) => {
    if (!have) return;
    if (f === 1) {
      // Max is exact: every share, or the whole balance less a little for gas and the proof fee
      const x = tab === "mint" ? (have > GAS_RESERVE_WEI + fee ? have - GAS_RESERVE_WEI - fee : 0n) : have;
      setInput(amount(x, 18, 18).replace(/,/g, ""));
      return;
    }
    const x = (have * BigInt(Math.round(f * 1000))) / 1000n;
    setInput(amount(x, 18, tab === "mint" ? 6 : 4).replace(/,/g, ""));
  };
  const inUsd = amt !== null ? (tab === "mint" ? px.weiUsd(amt) : px.usd(hypeNum(redeem?.net ?? 0n))) : null;
  return (
    <div className="tk-body">
      <div className="seg seg-full tk-tabs" role="tablist" aria-label="Buy or cash out">
        {(["mint", "redeem"] as Tab[]).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
            {t === "mint" ? "Buy" : "Cash out"}
          </button>
        ))}
      </div>
      <div className="tk-pay">
        <div className="tk-pay-row">
          <label htmlFor="amt" className="micro">
            {tab === "mint" ? "You're committing" : `You're cashing out ${SIDE[side]} shares`}
          </label>
          <span className="tk-fracs">
            {[0.25, 0.5, 1].map((f) => (
              <button key={f} type="button" className="chip" disabled={!have || busy !== null} onClick={() => setFrac(f)}>
                {f === 1 ? "Max" : f === 0.5 ? "Half" : "25%"}
              </button>
            ))}
            <span className="num tk-bal micro" title="Your balance">
              {have === null ? "—" : tab === "mint" ? `${amount(have, 18, 4)} HYPE` : `${fmtShares(have)} sh`}
            </span>
          </span>
        </div>
        <div className="input tk-input" data-invalid={!!err}>
          <span className={`tk-tok ${tab === "mint" ? "" : side === 0 ? "up" : "down"}`}>{tab === "mint" ? "HYPE" : v.side[side].symbol}</span>
          <input
            id="amt"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy !== null}
            aria-invalid={!!err}
            aria-describedby={err ? "amt-err" : undefined}
          />
          <span className="num muted">{inUsd !== null ? usdShort(inUsd) : "$0"}</span>
        </div>
        {tab === "mint" && (
          <div className="tk-quick">
            {/* HYPE amounts at or above the smallest ticket (0.05 HYPE), as the Solana line's are in SOL */}
            {[0.1, 0.5, 1].map((x) => (
              <button key={x} type="button" className="chip" disabled={busy !== null} onClick={() => setInput(String(x))}>
                {x} HYPE
              </button>
            ))}
          </div>
        )}
        {err && (
          <span className="err" id="amt-err" role="alert">
            {err}
          </span>
        )}
        {!address && <span className="note">Connect a wallet, or start a burner, to commit.</span>}
        {gateShut && (
          <span className="warn" role="note">
            {CORE_ERRORS.MintClosed}
          </span>
        )}
        {stockClosed && (
          <span className="warn" role="note">
            The stock's market is {o.kind === "stock" && o.session === "weekend" ? "closed for the weekend" : "closed"}. The first relayed reading after it reopens pays the
            whole closure's move but fills nothing new; a ticket committed now fills at the reading after that.
          </span>
        )}
        {closed && s?.next && (
          <span className="warn" role="note">
            Feed closed for {closureLabel(s)}. The first round after it reopens, {etLabel(s.next)} (in {untilLabel(s.next - now)}), pays the gap but fills nothing; a
            ticket committed now fills at the round after that.
          </span>
        )}
        {!closed && isFeed(o) && o.gapNext && (
          <span className="warn" role="note">
            The next round ends a silence of more than 23 h: it pays the gap but fills nothing new, so a ticket committed now fills at the round after it.
          </span>
        )}
        {v.v4?.freezeDue && v.status !== "frozen" && (
          <span className="warn" role="note">
            {PROOF.freezeDue(MAX_WAIT_DAYS)}
          </span>
        )}
      </div>

      <Payees tab={tab} me={address ?? null} to={toText} refund={refundText} onTo={setTo} onRefund={setRefund} disabled={busy !== null} v4={!!v.v4} pool={isPool(o)} />

      <LevNow v={v} side={side} />

      {/* one action button for the chosen side, on both tabs: Commit UP or DOWN, Cash out UP or DOWN (owner, 2026-11-07) */}
      <button type="button" className={`bigside wide ${side === 0 ? "up" : "down"}`} disabled={blocked} data-loading={busy === side} onClick={() => submit(side)}>
        {tab === "mint" ? "Commit" : "Cash out"} <SideWord side={side} figure />
      </button>
      {!address && (
        <div className="tk-connect">
          <WalletButton solo />
        </div>
      )}
      <p className="fineprint">
        {tab === "mint"
          ? `Your HYPE waits in escrow and fills at the pot's NAV right after ${fillsAt(v)}.${v.v4 ? "" : isPool(o) ? " If that reading is lost before anyone executes, it all comes back." : ""} A 4% fee each way. No cancelling, and nothing liquidates.`
          : `Your shares move into the market and keep their P&L until ${fillsAt(v)}, then pay out at NAV, minus 4%.`}
        {v.v4 ? ` ${proofLine()}` : ""}
      </p>

      <div className="est-box" aria-live="polite">
        <OrderProof v={v} tab={tab} side={side} amount={amt} payout={redeem?.net ?? null} />
        {tab === "mint" ? (
          // while a freeze is due a mint committed now comes back whole once the market freezes: no shares to estimate
          v.v4?.freezeDue && v.status !== "frozen" ? null : <MintEstimates v={v} quotes={quotes} raw={raw} side={side} />
        ) : (
          <dl className="est">
            <div>
              <dt>You receive (est.)</dt>
              <dd className="num">{redeem ? `${hypeWei(redeem.net, 5)} · ${usdShort(px.weiUsd(redeem.net))}` : raw ? "…" : "—"}</dd>
            </div>
            <div>
              <dt>NAV per share · fee</dt>
              <dd className="num">
                {price(v.side[side].nav)} HYPE · {pct(FEE, 0)}
              </dd>
            </div>
            <div>
              <dt>Payout now (their pot ÷ yours × 100)</dt>
              <dd className={`num ${side === 0 ? "up" : "down"}`}>{lev(v.side[side].leverage)}</dd>
            </div>
          </dl>
        )}
      </div>
    </div>
  );
}

/** "Leverage right now": both payouts, the bow, and what a 0.1% move does to the side you're looking at. */
function LevNow({ v, side }: { v: MarketView; side: Side }) {
  const s = v.side[side];
  const total = BigInt(v.side[0].pot) + BigInt(v.side[1].pot);
  const k = payShare(0.001);
  return (
    <div className="levnow">
      <BowPots up={BigInt(v.side[0].pot)} down={BigInt(v.side[1].pot)} levUp={v.side[0].leverage} levDown={v.side[1].leverage} />
      <span className="sub">
        {Number.isFinite(s.leverage) && s.leverage > 0 ? (
          <>
            A 0.1% move: <span className="up num">+{pct(Math.min((k * s.leverage) / 100, 99), 0)}</span> your way · <span className="down num">−{pct(k, 1)}</span> not
          </>
        ) : total === 0n ? (
          "No HYPE in either pot yet. The first commit decides the opening leverage."
        ) : (
          `${SIDE[side]}'s pot is empty, so its leverage has no ceiling: the first commit there collects every move of the other pot.`
        )}
      </span>
    </div>
  );
}

/** The estimates for a commit, one column per side: what it buys and what it becomes after one reading. */
function MintEstimates({ v, quotes, raw, side }: { v: MarketView; quotes: (ReturnType<typeof mintQuote>)[] | null; raw: bigint | null; side: Side }) {
  const live = !!raw && raw > 0n;
  const cell = (sd: Side, f: (q: NonNullable<ReturnType<typeof mintQuote>>) => ReactNode, cls = "") => {
    const q = quotes?.[sd];
    return <td className={`num ${cls} ${sd === side ? "pref" : ""}`}>{q ? f(q) : live ? "…" : "—"}</td>;
  };
  return (
    <table className="est-table">
      <thead>
        <tr>
          <th />
          <th className={`up ${side === 0 ? "pref" : ""}`}>▲ UP</th>
          <th className={`down ${side === 1 ? "pref" : ""}`}>▼ DOWN</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th>If it hits</th>
          {([0, 1] as const).map((sd) => (
            <td key={sd} className={`num ${sd === 0 ? "up" : "down"} ${sd === side ? "pref" : ""}`}>
              {lev(v.side[sd].leverage)}
            </td>
          ))}
        </tr>
        <tr>
          <th>You get (est.)</th>
          {([0, 1] as const).map((sd) => (
            <Fragment key={sd}>{cell(sd, (q) => `${fmtShares(q.shares)} sh`)}</Fragment>
          ))}
        </tr>
        <tr>
          <th>Fee · 4%</th>
          {([0, 1] as const).map((sd) => (
            <Fragment key={sd}>{cell(sd, (q) => hypeWei(q.fee, 5))}</Fragment>
          ))}
        </tr>
        <tr>
          <th>If {tickerOf(v)} +1%</th>
          {([0, 1] as const).map((sd) => (
            <Fragment key={sd}>{cell(sd, (q) => hypeWei(whatIf(q, sd, 0.01), 4), sd === 0 ? "up" : "down")}</Fragment>
          ))}
        </tr>
        <tr>
          <th>Flat</th>
          {([0, 1] as const).map((sd) => (
            <Fragment key={sd}>{cell(sd, (q) => hypeWei(whatIf(q, sd, 0), 4))}</Fragment>
          ))}
        </tr>
        <tr>
          <th>If {tickerOf(v)} −1%</th>
          {([0, 1] as const).map((sd) => (
            <Fragment key={sd}>{cell(sd, (q) => hypeWei(whatIf(q, sd, -0.01), 4), sd === 0 ? "down" : "up")}</Fragment>
          ))}
        </tr>
      </tbody>
      <tfoot>
        <tr>
          <td colSpan={3} className="micro">
            Cash-outs after one reading, at NAV, less the 4% entry and 4% exit fees. The keep factor is 1.0001^(−100·|Δtick|).
          </td>
        </tr>
      </tfoot>
    </table>
  );
}

/** The visitor's tickets on this market, newest first (pending until the first reading after the commit, then filled or
 *  refunded), with an Execute when one is due, and what the market owes the wallet with its Collect. */
export function Pending({ v, book, now, onDone }: { v: MarketView; book: Book | null; now: number; onDone: () => void }) {
  const send = useSend();
  const { address } = useAccount();
  const [busy, setBusy] = useState<string | null>(null);
  const mine = (book?.tickets ?? []).filter((t) => t.market === v.key).slice(0, 4);
  const owed = owedHere(book, v);
  const due = mine.some((t) => t.state === "matured");
  if (!mine.length && !owed) return null;
  const run = async (id: string, label: string, w: Parameters<typeof send>[1]) => {
    setBusy(id);
    if (await send(label, w)) onDone();
    setBusy(null);
  };
  return (
    <div className="pending" aria-label="Your tickets">
      {mine.length > 0 && (
        <>
          <span className="micro">Your tickets</span>
          <ol>
            {mine.map((t) => (
              <TicketRow key={t.id} t={t} v={v} now={now} me={address ?? null} />
            ))}
          </ol>
        </>
      )}
      {due && (
        <button className="btn small" disabled={!!busy} data-loading={busy === "execute"} onClick={() => run("execute", `${ACTIONS.execute} ${tickerOf(v)}`, { kind: "execute", market: v.key, max: 32, beneficiary: null })}>
          {TICKET.execute} · fill it now
        </button>
      )}
      {owed && address && (
        <div className="owed-line" role="status">
          <span className="micro">Owed to you here</span>
          <b className="num up">{hypeWei(owed.owed, 6)}</b>
          <button className="btn small" disabled={!!busy} data-loading={busy === "claim"} onClick={() => run("claim", `${ACTIONS.collect} on ${tickerOf(v)}`, { kind: "claim", market: owed.market, to: address })}>
            {ACTIONS.collect}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- left rail

type LeftTab = "size" | "up" | "down" | "live";
/** Who holds this market (both sides by value, or one side), and every fill as it lands. */
function MarketTraders({ v, feed, feedLoading, feedError }: { v: MarketView; feed: Ev[] | undefined; feedLoading: boolean; feedError: string | null }) {
  const [tab, setTab] = useState<LeftTab>("size");
  const board = usePoll(() => client.holders(v.key), [v.key], 20_000);
  let rows: TRow[] | undefined;
  if (tab === "live") rows = feed?.map((e) => eventRow(e, false)).filter((r): r is TRow => !!r);
  else if (board.data) {
    const sides = tab === "up" ? [0] : tab === "down" ? [1] : [0, 1];
    rows = sides
      .flatMap((sd) => board.data!.sides[sd as Side].map((h) => ({ h, sd: sd as Side })))
      .sort((a, b) => b.h.valueEth - a.h.valueEth)
      .slice(0, 30)
      .map(({ h, sd }) => ({
        id: `${h.owner}:${sd}`,
        wallet: h.owner,
        title: short(h.owner),
        sub: (
          <>
            <SideWord side={sd} short /> · pays {lev(v.side[sd].leverage)}
          </>
        ),
        tone: sd === 0 ? "up" : "down",
        value: hype(h.valueEth, 4),
        valueSub: `${(h.share * 100).toFixed(1)}% of ${SIDE[sd]}`,
        to: `/p/${h.owner}`,
      }));
  }
  return (
    <TraderList<LeftTab>
      tabs={[
        { id: "size", label: "Largest positions" },
        { id: "up", label: "UP" },
        { id: "down", label: "DOWN" },
        { id: "live", label: "Live" },
      ]}
      tab={tab}
      onTab={setTab}
      rows={rows}
      loading={tab === "live" ? feedLoading : board.loading}
      error={tab === "live" ? feedError : board.error}
      ranked={tab !== "live"}
      empty={tab === "live" ? "Quiet so far. The first commit on the empty side earns the biggest multiple." : tab === "size" ? "No holders yet, on either side." : `${tab === "up" ? "UP" : "DOWN"} is empty · pays ${lev(v.side[tab === "up" ? 0 : 1].leverage)} unclaimed.`}
      footer={
        <span className="tlist-foot-row">
          <Link to="/winners" className="more">
            Leaderboard →
          </Link>
          <Tweet text={`${tickerOf(v)}: UP ${lev(v.side[0].leverage)}, DOWN ${lev(v.side[1].leverage)}. Take a side against the biggest holders.`} path={`/m/${v.key}`} />
        </span>
      }
    />
  );
}

// ---------------------------------------------------------------- under the chart

type Pane = "positions" | "tickets" | "history" | "trades";
function BottomTabs({ v, book, feed, feedLoading, feedError, now, onDone }: { v: MarketView; book: Book | null; feed: Ev[] | undefined; feedLoading: boolean; feedError: string | null; now: number; onDone: () => void }) {
  const q = useQuery();
  const raw = q.get("pane");
  const pane: Pane = raw === "tickets" || raw === "history" || raw === "trades" ? raw : "positions";
  const { address: me } = useAccount();
  const mine = usePoll(() => (me ? client.feed({ actor: me, n: 200 }) : Promise.resolve(null)), [me], 15_000);
  const held = (book?.positions ?? []).filter((p) => p.market === v.key);
  const tickets = (book?.tickets ?? []).filter((t) => t.market === v.key);
  const tabs: [Pane, string][] = [
    ["positions", `Positions (${held.length})`],
    ["tickets", `Tickets (${tickets.filter((t) => t.state === "pending" || t.state === "matured").length})`],
    ["history", "History"],
    ["trades", "All trades"],
  ];
  return (
    <section className="tcard btabs" aria-label="Positions and trades">
      <div className="btabs-bar">
        <div className="seg" role="tablist">
          {tabs.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={pane === id} onClick={() => q.set({ pane: id === "positions" ? null : id })}>
              {label}
            </button>
          ))}
        </div>
        <Link to="/me" className="more">
          Full portfolio →
        </Link>
      </div>
      {pane === "positions" &&
        (!me ? (
          <Empty icon="◇" text={`Connect to see what you hold in ${tickerOf(v)}.`} action={<WalletButton solo />} />
        ) : !book ? (
          <span className="skeleton" style={{ height: 72 }} />
        ) : !held.length ? (
          <Empty icon="⌁" text={<>Nothing held here. Wallet balance: <b className="num">{hypeWei(book.eth, 4)}</b>.</>} />
        ) : (
          <Positions v={v} book={book} evs={mine.data ?? null} me={me} now={now} onDone={onDone} />
        ))}
      {pane === "tickets" &&
        (!me ? (
          <Empty icon="◇" text="Your tickets appear here once a wallet is connected." action={<WalletButton solo />} />
        ) : !tickets.length ? (
          <Empty icon="⌁" text="No tickets on this market. A commit waits here until the next reading fills it." />
        ) : (
          <ol className="pending big">
            {tickets.map((t) => (
              <TicketRow key={t.id} t={t} v={v} now={now} me={me ?? null} />
            ))}
          </ol>
        ))}
      {pane === "history" &&
        (!me ? (
          <Empty icon="↺" text="Connect a wallet for your history on this market." action={<WalletButton solo />} />
        ) : mine.loading && !mine.data ? (
          <span className="skeleton" style={{ height: 96 }} />
        ) : (
          <Activity evs={(mine.data ?? []).filter((e) => e.market === v.key)} />
        ))}
      {pane === "trades" && <AllTrades evs={feed} loading={feedLoading} error={feedError} v={v} now={now} />}
    </section>
  );
}

function Empty({ icon, text, action }: { icon: string; text: ReactNode; action?: ReactNode }) {
  return (
    <div className="btabs-empty">
      <span className="btabs-icon" aria-hidden>
        {icon}
      </span>
      <p>{text}</p>
      {action}
    </div>
  );
}

function Positions({ v, book, evs, me, now, onDone }: { v: MarketView; book: Book; evs: Ev[] | null; me: Address; now: number; onDone: () => void }) {
  const q = useQuery();
  const basis = evs ? basisByPosition(evs, me) : null;
  const rows = book.positions.filter((p) => p.market === v.key);
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Position</th>
            <th className="num">Shares</th>
            <th className="num">Value at NAV</th>
            <th className="num">PnL</th>
            <th className="num">Share of side</th>
            <th className="num">Multiple now</th>
            <th aria-label="actions" />
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const s = v.side[p.side];
            const units = Number(BigInt(p.shares)) / 1e18;
            const pnl = positionPnl(basis?.get(`${v.key.toLowerCase()}:${p.side}`), units, p.valueEth, now);
            const share = BigInt(s.supply) > 0n ? Number(BigInt(p.shares)) / Number(BigInt(s.supply)) : 0;
            return (
              <tr key={p.side}>
                <td>
                  <SideWord side={p.side} /> {tickerOf(v)}
                </td>
                <td className="num">{fmtShares(p.shares)}</td>
                <td className="num">{hype(p.valueEth, 5)}</td>
                <td className={`num ${pnl ? (pnl.unrealized >= 0 ? "up" : "down") : ""}`}>
                  {pnl ? `${pnl.unrealized >= 0 ? "+" : "−"}${hype(Math.abs(pnl.unrealized), 5)} · ${pnl.ret >= 0 ? "+" : ""}${(pnl.ret * 100).toFixed(1)}%` : "—"}
                </td>
                <td className="num">{(share * 100).toFixed(2)}%</td>
                <td className={`num ${p.side === 0 ? "up" : "down"}`}>{lev(s.leverage)}</td>
                <td>
                  <button
                    className="chip"
                    disabled={BigInt(p.shares) === 0n}
                    onClick={() => {
                      q.set({ side: p.side, tab: "redeem" });
                      document.getElementById("trade")?.scrollIntoView({ block: "start", behavior: "smooth" });
                    }}
                  >
                    Cash out
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.some((p) => p.old?.length) && <OldEpochs v={v} positions={rows} me={me} onDone={onDone} />}
    </div>
  );
}

const ACTION: Record<Ev["kind"], string> = {
  commit: "Committed",
  mint: "Bought",
  redeem: "Cashed out",
  refund: "Refunded",
  rebalance: "Pot payout",
  donate: "Tipped",
  listed: "Listed",
  claim: "Claimed",
  reanchor: "Re-anchored",
  roll: "Rolled",
  convert: "Converted",
  burn: "Burned",
};

function Activity({ evs }: { evs: Ev[] }) {
  if (!evs.length) return <Empty icon="↺" text="No moves on this market from this wallet yet." />;
  return (
    <ol className="bt-activity">
      {evs.map((e) => (
        <li key={e.id}>
          <span>
            <b>
              {ACTION[e.kind]} {e.side !== undefined && <SideWord side={e.side} short />}
            </b>
            <span className="sub">
              {new Date(e.ts * 1000).toLocaleString()} · {e.op ? `${e.op} ticket` : ""}
            </span>
          </span>
          <span className="num">{e.eth ? hypeWei(e.eth, 4) : e.shares ? `${fmtShares(e.shares)} sh` : ""}</span>
          {e.forfeit && <ForfeitNote f={e.forfeit} />}
        </li>
      ))}
    </ol>
  );
}

function AllTrades({ evs, loading, error, v, now }: { evs: Ev[] | undefined; loading: boolean; error: string | null; v: MarketView; now: number }) {
  if (loading && !evs) return <span className="skeleton" style={{ height: 120 }} />;
  const rows = (evs ?? []).filter((e) => e.kind !== "rebalance" || BigInt(e.paid?.amount ?? "0") > 10n ** 14n).slice(0, 60);
  if (!rows.length) return <Empty icon="⌁" text={error ? "Trades didn't load. Trying again shortly." : `No trades on ${tickerOf(v)} so far. The first commit on the empty side earns the biggest multiple.`} />;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Side</th>
            <th>Trader</th>
            <th>Action</th>
            <th className="num">Size</th>
            <th className="num">When</th>
            <th aria-label="transaction" />
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => {
            const side = e.paid && e.kind === "rebalance" ? e.paid.to : e.side;
            return (
              <tr key={e.id}>
                <td>{side !== undefined ? <SideWord side={side} short /> : "—"}</td>
                <td>
                  <Link to={`/p/${e.actor}`} className="lb-who num">
                    <Avatar wallet={e.actor} size={18} />
                    {short(e.actor)}
                  </Link>
                </td>
                <td>
                  {ACTION[e.kind]}
                  {e.paid ? ` · ${SIDE[e.paid.from]} → ${SIDE[e.paid.to]}` : e.kind === "commit" ? ` · ${e.op}` : e.kind === "roll" ? ` · to epoch ${e.epoch ?? "?"}` : e.kind === "convert" ? ` · from epoch ${e.epoch ?? "?"}` : ""}
                </td>
                <td className="num">{e.paid ? hypeWei(e.paid.amount, 4) : e.eth ? hypeWei(e.eth, 4) : e.shares ? `${fmtShares(e.shares)} sh` : "—"}</td>
                <td className="num">{ago(e.ts, now)}</td>
                <td>
                  {mock ? null : (
                    <a className="tx-link" href={explorerTx(e.tx)} target="_blank" rel="noreferrer" aria-label="View transaction">
                      ↗
                    </a>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- under the hood

function PotsPanel({ v, queueKnown = true }: { v: MarketView; queueKnown?: boolean }) {
  const px = usePrices();
  const total = BigInt(v.side[0].pot) + BigInt(v.side[1].pot);
  return (
    <section className="panel" id="pots">
      <h2 className="panel-h">
        <Anchor id="pots" />
        Pots · <Flash watch={total.toString()} className="num">{hype(hypeNum(total), 3)}</Flash>
        <span className="micro">{usdShort(px.weiUsd(total))}</span>
      </h2>
      <BowPots up={BigInt(v.side[0].pot)} down={BigInt(v.side[1].pot)} levUp={v.side[0].leverage} levDown={v.side[1].leverage} size="lg" />
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Side</th>
              <th className="num">Pot</th>
              <th className="num">NAV / share</th>
              <th className="num">Shares</th>
              <th>Token</th>
            </tr>
          </thead>
          <tbody>
            {([0, 1] as const).map((i) => {
              const s = v.side[i];
              return (
                <tr key={i}>
                  <td>
                    <SideWord side={i} />
                    {!s.live && <span className="chip warn" title="Real supply below MIN_LIVE_SUPPLY: this side takes no moves">empty</span>}
                    {(v.epoch?.[i] ?? 0) > 0 && (
                      <span className="chip" title="This side rolled to a fresh token; older epochs' tokens convert at their epoch's rate">
                        epoch {v.epoch![i]}
                      </span>
                    )}
                  </td>
                  <td className="num">{hypeWei(s.pot, 4)}</td>
                  <td className="num">{price(s.nav)} HYPE</td>
                  <td className="num">{fmtShares(s.supply)}</td>
                  <td>
                    <a className="addr" href={explorerAddress(s.token)} target="_blank" rel="noreferrer" title={s.name}>
                      {s.symbol} · {short(s.token)}
                    </a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="note">
        {queueKnown ? (
          <>
            The queue holds {v.queue.tickets} ticket{v.queue.tickets === 1 ? "" : "s"} and {hypeWei(v.queue.escrow, 4)} in escrow.
          </>
        ) : (
          <>
            The queue holds <Unknown /> tickets and <Unknown w="4em" /> in escrow.
          </>
        )}{" "}
        Escrow never touches the pots until a ticket fills.
      </p>
    </section>
  );
}

const PROOF_WINDOW_TEXT = `${PROOF_WINDOW_MIN} minutes`;

function RulesPanel({ v }: { v: MarketView }) {
  return (
    <section className="panel" id="rules">
      <h2 className="panel-h">
        <Anchor id="rules" />
        The rules
      </h2>
      <dl className="kv">
        <div>
          <dt>Every reading</dt>
          <dd>The losing pot pays the winner {pct(payShare(0.01), 0)} of itself per 1% move.</dd>
        </div>
        <div>
          <dt>Every commit</dt>
          <dd>
            {v.v4
              ? `Fills at the pool's proven price of the second after it: a proof of past state that anyone can post within ${PROOF_WINDOW_TEXT}. It fills at the NAV right after that price, whoever posts it and whenever.`
              : isPool(v.oracle)
              ? "Waits for the pool's next trade: the pool's closing price in a later second than the commit, once the pool writes again. It fills at the NAV right after that reading, whoever pokes and whenever. A commit into an empty queue first applies the newest pair."
              : isStock(v.oracle)
                ? "Waits for the first relayed price taken more than 60 s after it (the token's Jupiter price at a stated Solana block, signed and posted on chain), and fills at the NAV right after that reading. Readings apply one at a time, in order."
                : isRelayed(v.oracle)
                  ? "Waits for the first relayed Chainlink round observed more than 60 s after it (the round's own answer and time, signed and posted on chain), and fills at the NAV right after that round. Rounds apply one at a time, in order."
                  : "Waits for the first Chainlink round observed after it and fills at the NAV right after that round. Rounds apply one at a time, in order; a 24/5 round that ends a silence of more than 23 h pays the gap but fills nothing new."}
          </dd>
        </div>
        <div>
          <dt>Fees</dt>
          <dd>
            4% in, 4% out. 60% to the pots, 30% to burn, 10% to bounties.
            {v.v4 ? (proofFeeNow(v) > 0n ? ` Each ticket also pays a ${hypeWei(proofFeeNow(v), 6)} proof fee to whoever posts the proof of its price.` : ` ${PROOF.fee}: ${PROOF.frozen}.`) : ""}
          </dd>
        </div>
        <div>
          <dt>Out</dt>
          <dd>Cash out at the pot's NAV, minus 4%. No liquidations, no cancel.</dd>
        </div>
        <div>
          <dt>Leverage</dt>
          <dd>{v.leverage}× fixed, uncapped.</dd>
        </div>
        <div>
          <dt>Market</dt>
          <dd className="addr">
            <a href={explorerAddress(v.key)} target="_blank" rel="noreferrer">
              {v.key}
            </a>{" "}
            · v{v.version}
          </dd>
        </div>
      </dl>
    </section>
  );
}

/** Optional, for keepers and the curious: anyone can do these, and the useful ones pay. */
function Chores({ v, book, now, onDone, queueKnown = true }: { v: MarketView; book: Book | null; now: number; onDone: () => void; queueKnown?: boolean }) {
  const send = useSend();
  const [busy, setBusy] = useState<string | null>(null);
  const [tip, setTip] = useState("");
  const [tipSide, setTipSide] = useState<Side | "both">("both");
  const tipRaw = parseAmount(tip, 18);
  // donate(side) reverts DeadSide on a side with no live supply, and a split is one donate per side
  const tippable = (s: Side | "both") => v.status === "active" && (s === "both" ? v.side[0].live && v.side[1].live : v.side[s].live);
  const run = async (id: string, label: string, w: Parameters<typeof send>[1]) => {
    setBusy(id);
    if (await send(label, w)) onDone();
    setBusy(null);
  };
  const o = v.oracle;
  const quietFor = isPool(o) ? now - o.lastObsTs : 0;
  const waiting = v.queue.tickets;
  const mineWaiting = (book?.tickets ?? []).filter((t) => t.market === v.key && (t.state === "pending" || t.state === "matured")).length;
  const pokeable = v.queue.readingReady || v.queue.matured > 0;
  return (
    <section className="panel chores" id="chores">
      <h2 className="panel-h">
        <Anchor id="chores" />
        Upkeep
        <span className="micro">open to anyone · some pay a bounty</span>
      </h2>
      <div className="chore">
        <p>
          <b>Execute</b> ·{" "}
          {!queueKnown ? (
            <>
              <Unknown /> tickets in the queue.
            </>
          ) : v.queue.matured > 0 ? (
            <>
              <span className="num">{v.queue.matured}</span> matured ticket{v.queue.matured === 1 ? "" : "s"} waiting. Executing pays you min(fixed bounty, 10% of each ticket's fee share).
            </>
          ) : waiting > 0 ? (
            <>
              <span className="num">{waiting}</span> ticket{waiting === 1 ? "" : "s"} wait for the first reading after their commit. Nothing has matured yet.
            </>
          ) : (
            "The queue is empty."
          )}
        </p>
        <button className="btn small" disabled={v.queue.matured === 0 || !!busy} data-loading={busy === "execute"} onClick={() => run("execute", `${ACTIONS.execute} ${tickerOf(v)}`, { kind: "execute", market: v.key, max: 32, beneficiary: null })}>
          Execute
        </button>
      </div>
      <div className="chore">
        <p>
          <b>Settle up</b> ·{" "}
          {v.pending ? (
            <>
              <span className={v.pending.payer === 0 ? "up" : "down"}>{SIDE[v.pending.payer]}</span> owes <span className={v.pending.payer === 0 ? "down" : "up"}>{SIDE[1 - v.pending.payer]}</span>{" "}
              <b className="num">{hypeWei(v.pending.amount, 4)}</b>: a stored reading isn't applied yet. Settling up applies it and fills any ticket it matures.
            </>
          ) : v.queue.readingReady ? (
            "A reading waits, flat or with a side empty: applying it moves nothing but fills the tickets it matures."
          ) : v.v4 && waiting > 0 ? (
            "A ticket waits for the proof of its own price: a poke applies only proven prices, so no poke can pick the price a ticket fills at."
          ) : isPool(o) && waiting > 0 ? (
            "A ticket waits for its own reading, and until the pool writes twice after it a poke moves nothing: no poke can pick the price a ticket fills at."
          ) : (
            "The pots price every reading there is. Nothing to collect."
          )}
        </p>
        <button className="btn small" disabled={!pokeable || !!busy} data-loading={busy === "poke"} onClick={() => run("poke", `${ACTIONS.settleUp} on ${tickerOf(v)}`, { kind: "poke", market: v.key })}>
          Settle up
        </button>
      </div>
      {v.v4 ? (
        <div className="chore">
          <p>
            <b>{PROOF.title}</b> · Each ticket fills at a proof of the second after it, posted within {PROOF_WINDOW_TEXT}.{" "}
            {proofFeeNow(v) > 0n ? `Anyone can post it and earn the ticket's ${hypeWei(proofFeeNow(v), 6)} proof fee. ` : `${PROOF.fee}: ${PROOF.frozen}. `}
            Sagitta's prover posts it; if it's late, Post price proof on the price-proof card lets your wallet post it.
          </p>
          <button className="btn small" type="button" onClick={() => document.getElementById("proof")?.scrollIntoView({ block: "start", behavior: "smooth" })}>
            {PROOF.title}
          </button>
        </div>
      ) : (
      <div className="chore">
        <p>
          <b>Touch</b> ·{" "}
          {isPool(o) ? (
            <>
              The pool last wrote an observation {ago(o.lastObsTs, now)}. A quiet pool writes nothing until someone trades. Burning 1 unit of an in-range position in the
              pool writes one without moving the price, and two burns a second apart mature a waiting ticket
              {mineWaiting > 0 ? ", yours included" : ""}. Anyone with an in-range position can do it, and keepers do it after 10 minutes{mock ? MOCK_COPY.touchAssumes : ", from their own position: there is no contract to call for it"}.
            </>
          ) : (
            isRelayed(o)
              ? "Relayed rounds can't be forced: Sagitta's price signers sign and post one when a ticket's time comes."
              : "Chainlink rounds can't be forced: the feed updates on a deviation or a heartbeat."
          )}
        </p>
        {mock && (
          <button className={`btn small ${quietFor > 300 || mineWaiting > 0 ? "primary" : ""}`} disabled={!isPool(o) || !!busy} data-loading={busy === "touch"} onClick={() => run("touch", `Touch ${tickerOf(v)}'s pool`, { kind: "touch", market: v.key })}>
            Touch
          </button>
        )}
      </div>
      )}
      <div className="chore tip">
        <div className="field">
          <p>
            <b>Top up the pots</b> · HYPE added straight to the pots: deeper pots, bigger swings.
          </p>
          <div className="tip-row">
            <div className="input" data-invalid={tip !== "" && tipRaw === null}>
              <input inputMode="decimal" placeholder="0.0" value={tip} onChange={(e) => setTip(e.target.value)} aria-label="Top-up in HYPE" />
              <span className="unit">HYPE</span>
            </div>
            <span className="seg" role="group" aria-label="Which pot">
              {(["both", 0, 1] as const).map((s) => (
                <button key={String(s)} type="button" aria-pressed={tipSide === s} disabled={!tippable(s)} onClick={() => setTipSide(s)}>
                  {s === "both" ? "Split" : SIDE[s]}
                </button>
              ))}
            </span>
          </div>
          {!tippable(tipSide) && (
            <span className="note">
              {v.status !== "active" ? "This market takes no top-ups." : `Top-ups go only to a live side, and ${!v.side[0].live && !v.side[1].live ? "neither side is" : `${SIDE[v.side[0].live ? 1 : 0]} isn't`}.`}
            </span>
          )}
        </div>
        <button
          className="btn small"
          disabled={!tipRaw || tipRaw < 10n ** 14n || !tippable(tipSide) || !!busy}
          data-loading={busy === "tip"}
          onClick={() =>
            run("tip", `${ACTIONS.tip} on ${tickerOf(v)}`, { kind: "donate", market: v.key, side: tipSide, value: tipRaw! }).then(() => setTip(""))
          }
        >
          Top up
        </button>
      </div>
    </section>
  );
}

function MarketSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading market">
      <div className="tstrip">
        <span className="skeleton" style={{ height: 56, flex: 1 }} />
      </div>
      <div className="tgrid mkt-tgrid">
        <span className="skeleton tlist" style={{ height: 420 }} />
        <span className="skeleton mkt-chart" style={{ height: 520 }} />
        <div className="tcol mkt-side">
          <span className="skeleton" style={{ height: 460 }} />
        </div>
      </div>
    </div>
  );
}

/**
 * A key more than one market answers to: a bare coin symbol, which anyone can list, or a ground tag. Never a guess:
 * each candidate shows its coin, what tells it apart and its own pots, and the reader picks.
 */
function Choose({ k, candidates }: { k: string; candidates: MarketView[] }) {
  return (
    <section className="tcard chooser" aria-label="Markets matching this link">
      <h1 className="card-h">
        {candidates.length === 1 ? "1 market answers" : `${candidates.length} markets answer`} to “{k}”
      </h1>
      <p className="muted">Anyone can list a coin under any symbol, so check the coin's address before you trade. Each market has its own pots.</p>
      <ol className="allm-list">
        {candidates.map((c) => (
          <li key={c.key}>
            <Link to={`/m/${c.key}`}>
              <span className="allm-id">
                <TokenMark ticker={c.ticker} kind={markKind(c)} size={22} />
                <span>
                  <b>{tickerOf(c)}</b> <span className="muted">/{quoteLabel(c.oracle.quote)}</span>
                </span>
              </span>
              <span className="num allm-px">
                <Mark v={c} />
              </span>
              <span className="num">pots {hypeWei(pots(c), 2)}</span>
              <span className="micro allm-tag allm-sib">
                {c.asset ? `coin ${short(c.asset)} · ` : ""}
                {siblingTag(c)}
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

function NotFound({ what }: { what: string }) {
  return (
    <div className="empty">
      <div className="display empty-title">Nothing to show here.</div>
      <p>{what}</p>
      <Link className="btn" to="/">
        Back to markets
      </Link>
    </div>
  );
}

/** Clicking a panel title puts that panel in the URL. */
function Anchor({ id }: { id: string }) {
  return (
    <a
      href={`#${id}`}
      className="anchor"
      aria-label={`Link to ${id}`}
      onClick={(e) => {
        e.preventDefault();
        setHash(id);
        document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "smooth" });
      }}
    >
      #
    </a>
  );
}
