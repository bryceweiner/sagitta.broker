// /m/:key in Simple mode (lib/mode.ts): the market's name, price and day; a clean chart; where the money sits; and one
// trade box that says, before you buy, what a 1% move up or down (or none) would leave you with. Your position sits under
// it with one Cash out. The rules and the price source fold away; everything else (the live tape, holders, tickets,
// readings, the oracle and upkeep) is in Pro. The market resolves the way the Pro page does (lib/slug.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { isAddress } from "viem";
import { useAccount } from "wagmi";
import { ACTIONS, CORE_ERRORS, PROOF, QUOTE_MARKET } from "@sagitta/copy";
import { WalletButton } from "../components/bits";
import { fillsAt, isFeed, isPool, pairOf } from "../components/Oracle";
import { useNow } from "../components/Pulse";
import { coinLine, dayMove, displayName, KindChip, kindLine, SideArrow, signedPct, SimpleChart, Split, StatusPill, useDisplayPrice } from "../components/Simple";
import { PositionRow } from "../components/SimplePosition";
import { CHAIN_ACCOUNT_MS, CHAIN_VIEW_MS, DOCS_URL, GAS_RESERVE_WEI, MIN_MINT_WEI } from "../config";
import { client, SIDE, type Address, type Book, type MarketView, type Side } from "../data";
import { usePoll, useSend } from "../hooks";
import { usePrices } from "../hooks/price";
import { confetti } from "../lib/confetti";
import { amount, hype, hypeNum, hypeWei, parseAmount, pct, quoteLabel, usdShort } from "../lib/format";
import { closureLabel, etLabel } from "../lib/hours";
import { rememberMarket } from "../lib/market-navigation";
import { setMode } from "../lib/mode";
import { basisByPosition, positionPnl } from "../lib/pnl";
import { MAX_QUOTE, mintQuote, whatIf } from "../lib/quote";
import { referrerFor } from "../lib/ref";
import { resolveHeld, type Held } from "../lib/slug";
import { issuerName, tickerOf } from "../lib/stocks";
import { useQuery } from "../lib/url";
import { proofFeeNow, sharePct } from "../lib/v4";
import { proofLine } from "../components/V4";
import { marketShown, Pending } from "./MarketPage";

export default function SimpleMarket() {
  const { key = "" } = useParams();
  const { address } = useAccount();
  const others = usePoll(() => client.markets(), [], 30_000);
  const board = others.data?.markets;
  const held = useRef<Held | null>(null);
  const match = useMemo(() => (board ? resolveHeld(key, board, held.current) : null), [key, board]);
  const market = (match?.type === "found" ? match.market.address : isAddress(key) ? key : null) as Address | null;
  useEffect(() => {
    if (match?.type === "found") held.current = { key, address: match.market.address };
  }, [key, match]);
  const view = usePoll(() => (market ? client.market(market) : Promise.resolve(null)), [market], CHAIN_VIEW_MS);
  // until the chain's view answers, the market's row already in memory stands in (as on the Pro page)
  const shown = marketShown(market, view, board, client.peek?.bind(client));
  const v = shown.v;
  const book = usePoll(() => (address && market ? client.book(address, { market }) : Promise.resolve(null)), [address, market], CHAIN_ACCOUNT_MS);
  const now = useNow(1000);

  useEffect(() => {
    if (v) rememberMarket(v.key);
  }, [v?.key]);
  useEffect(() => {
    if (v) document.title = `${v.ticker} · Up or Down · Sagitta`;
  }, [v?.ticker]);

  if (!market) {
    if (!board) return others.error ? <Missing what={`Couldn’t load the markets: ${others.error}`} /> : <Skeleton />;
    if (match?.type === "choose")
      return (
        <div className="simple s-narrow">
          <h1 className="s-h2 display">Which one?</h1>
          <p className="s-sub">More than one market goes by “{key}”.</p>
          <ul className="s-choose">
            {match.candidates.map((c) => (
              <li key={c.view.key}>
                <Link to={`/m/${c.view.key}`}>
                  {c.view.ticker} · {displayName(c.view)} · <KindChip v={c.view} />
                  {coinLine(c.view) && <span className="mono"> {coinLine(c.view)}</span>}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      );
    return <Missing what="No market goes by that name." />;
  }
  if ((view.loading || (!board && !others.error)) && !v) return <Skeleton />;
  if (!v) return <Missing what={view.error ? `Couldn’t load it: ${view.error}` : "Nothing trades at this address."} />;

  const refresh = () => {
    view.refresh();
    book.refresh();
  };
  return <Market v={v} notice={shown.notice} book={book.data ?? null} now={now} onDone={refresh} />;
}

function Market({ v, notice, book, now, onDone }: { v: MarketView; notice: boolean; book: Book | null; now: number; onDone: () => void }) {
  const show = useDisplayPrice();
  const day = dayMove(v);
  const name = displayName(v);
  return (
    <div className="simple">
      <Link to="/" className="s-back">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
          <path d="M10 3L5 8L10 13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        All markets
      </Link>
      <header className="s-mhead">
        <div className="s-mhead-id">
          <span className="s-mhead-sym" aria-hidden>
            {v.ticker.slice(0, 4)}
          </span>
          <div>
            <div className="s-mhead-name">
              <h1 className="display">{name}</h1>
              <KindChip v={v} />
              <StatusPill v={v} />
            </div>
            <p className="s-sub">
              {v.ticker} · {kindLine(v)}
              {coinLine(v) && <> · <span className="mono">{coinLine(v)}</span></>}
            </p>
          </div>
        </div>
        <div className="s-mhead-price">
          <b className="num">{show(v)}</b>
          <span className={`s-move ${day.x > 0 ? "up" : day.x < 0 ? "down" : "flat"}`}>
            {signedPct(day.x)} {day.when}
          </span>
        </div>
      </header>
      {notice && <p className="s-note">Showing the last saved numbers while the live ones reload.</p>}

      <div className="s-mgrid">
        <div className="s-mcol">
          <SimpleChart v={v} />
          <section className="s-panel" aria-labelledby="crowd-h">
            <h2 id="crowd-h" className="s-h3">
              Where the money is
            </h2>
            <Split v={v} detail />
            <p className="s-sub">
              When {name} rises, money moves from the Down side to the Up side, and the other way when it falls. The smaller side earns more per HYPE when it’s right.
            </p>
          </section>
          <details className="s-fold">
            <summary>How this market works</summary>
            <p>
              {name} has two pots of HYPE: one for people who think the price will go up, one for people who think it will go down. At every price update, the side
              that called it wrong pays the side that called it right. A 1% move shifts about 63% of the wrong side’s pot, and no move ever takes all of it.
            </p>
            <p>Your share of a pot follows what you put in, so you can cash out whenever you like for your share of it. Nothing is ever liquidated.</p>
            <a href={`${DOCS_URL}/trading/pots/`}>All the rules, in the docs</a>
          </details>
          <details className="s-fold">
            <summary>Fees and price source</summary>
            <ul>
              <li>A 4% fee when you buy, and 4% when you cash out.</li>
              <li>
                {v.v4
                  ? "Orders fill at the pool’s price one second after you place them, once a proof of that price is posted: never at a price you could already see."
                  : `Orders fill at ${fillsAt(v)}, never at a price you could already see.`}
              </li>
              {v.v4 && isPool(v.oracle) && v.oracle.quoteToken ? (
                <li>{QUOTE_MARKET.note(v.ticker, quoteLabel(v.oracle.quote))}</li>
              ) : null}
              {isPool(v.oracle) && v.v4 ? (
                <li>The price comes from the coin’s own Uniswap pool ({pairOf(v, v.oracle)}), proven a second at a time from the chain’s own records.</li>
              ) : isPool(v.oracle) ? (
                <li>The price comes from the coin’s own Uniswap pool ({pairOf(v, v.oracle)}), read when it trades.</li>
              ) : v.oracle.kind === "stock" ? (
                <li>
                  The price comes from the token’s own market: {issuerName(v.oracle.issuer)}’s {v.symbol} at Jupiter’s price, signed by Sagitta’s price signers and posted on chain
                  {v.oracle.session === null ? ", around the clock." : ", following its stock’s trading hours."}
                </li>
              ) : (
                <li>
                  The price comes from Chainlink’s {v.oracle.pair} feed
                  {isFeed(v.oracle) && v.oracle.badge === "relayed"
                    ? ", its rounds signed by Sagitta’s price signers and posted on chain, around the clock."
                    : isFeed(v.oracle) && v.oracle.hours === "24/5"
                      ? ", which updates around the clock on weekdays and pauses for the weekend."
                      : ", around the clock."}
                </li>
              )}
            </ul>
          </details>
          <button className="s-btn ghost s-to-pro" onClick={() => setMode("pro")}>
            See every number in Pro
          </button>
        </div>
        <div className="s-mcol s-mside">
          <Ticket v={v} book={book} now={now} onDone={onDone} />
          <YourPosition v={v} book={book} onDone={onDone} />
        </div>
      </div>
    </div>
  );
}

/** 0.01 HYPE: what the outcomes are worked out on before an amount is typed (the percentages barely move with size). */
const SAMPLE = 10n ** 16n;

function Ticket({ v, book, now, onDone }: { v: MarketView; book: Book | null; now: number; onDone: () => void }) {
  const q = useQuery();
  const side: Side = q.get("side") === "1" ? 1 : 0;
  const { address } = useAccount();
  const send = useSend();
  const px = usePrices();
  const [input, setInputRaw] = useState(() => q.get("amt") ?? "");
  const setInput = (s: string) => {
    setInputRaw(s);
    q.set({ amt: s || null });
  };
  const [busy, setBusy] = useState(false);
  const raw = parseAmount(input, 18);
  const invalid = input.trim() !== "" && raw === null;
  const zero = raw === 0n && input.trim() !== "";
  const have = book ? BigInt(book.eth) : null;
  // a v4 market's proof fee rides on top of the amount
  const fee = proofFeeNow(v);
  const tooBig = raw !== null && raw > MAX_QUOTE;
  const tooMuch = raw !== null && have !== null && raw + fee > have;
  const amt = raw !== null && raw > 0n && !tooBig && !tooMuch ? raw : null;
  const minMint = BigInt(v.limits?.minMint ?? MIN_MINT_WEI);
  const tooSmall = amt !== null && amt < minMint;
  const gateShut = v.mintOpen === false;
  const referrer = referrerFor(address);
  const quote = useMemo(() => mintQuote(v, side, amt ?? SAMPLE, !!referrer), [v, side, amt?.toString(), referrer]);
  const o = v.oracle;
  const session = isFeed(o) ? o.session : null;
  const closed = session !== null && !session.open;
  // a stock token that follows its stock's session, while that session is shut: the first reading after the reopen fills nothing new
  const stockClosed = o.kind === "stock" && (o.session === "closed" || o.session === "weekend");
  const blocked = !address || !amt || tooSmall || gateShut || busy;
  const err = invalid
    ? "Enter a number, like 0.05."
    : zero
      ? "Enter an amount above zero."
      : tooBig || tooMuch
        ? "That’s more HYPE than your wallet holds. Keep a little for gas."
        : tooSmall
          ? `The smallest order is ${hype(hypeNum(minMint))}.`
          : null;

  async function submit() {
    if (!amt || !address) return;
    setBusy(true);
    const hash = await send(`${ACTIONS.buy(SIDE[side])} on ${tickerOf(v)}`, { kind: "commitMint", market: v.key, side, gross: amt, recipient: address, referrer, refundTo: address, shown: v.kind === "pool" ? "pool" : "feed", ...(v.v4 ? { proofFee: fee } : {}) });
    setBusy(false);
    if (hash) {
      setInput("");
      onDone();
      confetti(side);
    }
  }
  const max = () => {
    if (!have) return;
    setInput(amount(have > GAS_RESERVE_WEI + fee ? have - GAS_RESERVE_WEI - fee : 0n, 18, 6).replace(/,/g, ""));
  };
  const base = amt ?? SAMPLE;
  const rows: { label: string; move: number }[] = [
    { label: `If ${v.ticker} goes up 1%`, move: 0.01 },
    { label: `If ${v.ticker} goes down 1%`, move: -0.01 },
    { label: "If it doesn’t move", move: 0 },
  ];
  const sideWord = side === 0 ? "Up" : "Down";
  return (
    <section className="s-panel s-ticket" aria-label="Take position" id="trade">
      <h2 className="s-ticket-h display">Make your call</h2>
      <div className="s-pick" role="group" aria-label="Up or Down">
        {([0, 1] as const).map((i) => (
          <button key={i} type="button" className={i === 0 ? "up" : "down"} aria-pressed={side === i} onClick={() => q.set({ side: i })}>
            <span className="s-pick-l">
              <SideArrow side={i} /> {i === 0 ? "Up" : "Down"}
            </span>
            <span className="s-pick-sub">
              {v.ticker} {i === 0 ? "rises" : "falls"}
            </span>
          </button>
        ))}
      </div>

      <div className="s-amount">
        <label htmlFor="s-amt">Amount</label>
        <div className="s-input" data-invalid={!!err}>
          <input
            id="s-amt"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy}
            aria-invalid={!!err}
            aria-describedby={err ? "s-amt-err" : undefined}
          />
          <span className="s-input-unit">HYPE</span>
          <span className="num muted">{amt !== null ? usdShort(px.weiUsd(amt)) : "$0"}</span>
        </div>
        <div className="s-quick">
          {/* HYPE amounts at or above the smallest order (0.05 HYPE), as the Solana line's are in SOL */}
          {["0.1", "0.5", "1"].map((x) => (
            <button key={x} type="button" disabled={busy} onClick={() => setInput(x)}>
              {x} HYPE
            </button>
          ))}
          <button type="button" disabled={busy || !have} onClick={max}>
            Max
          </button>
        </div>
        {err && (
          <span className="err" id="s-amt-err" role="alert">
            {err}
          </span>
        )}
      </div>

      <div className="s-outcomes" aria-live="polite">
        <span className="s-outcomes-h">{amt ? `What ${amount(amt, 18, 4)} HYPE could become` : "What could happen"}</span>
        {quote ? (
          rows.map((r) => {
            const out = whatIf(quote, side, r.move);
            const ret = Number(out) / Number(base) - 1;
            return (
              <div key={r.label} className="s-outcome">
                <span>{r.label}</span>
                <b className={`num ${ret > 0.0005 ? "up" : ret < -0.0005 ? "down" : "muted"}`}>
                  {signedPct(ret, 0)}
                  {amt ? ` · ${hypeWei(out, 4)}` : ""}
                </b>
              </div>
            );
          })
        ) : (
          <span className="s-sub">Can’t work it out right now.</span>
        )}
        <span className="s-outcomes-foot">After one price update, including the 4% fee in and the 4% fee out.</span>
      </div>

      {gateShut && <p className="warn">{CORE_ERRORS.MintClosed}</p>}
      {stockClosed && (
        <p className="warn">
          The stock’s market is {o.kind === "stock" && o.session === "weekend" ? "closed for the weekend" : "closed"}. An order placed now fills at the second price update after it reopens.
        </p>
      )}
      {closed && session?.next && (
        <p className="warn">
          The market is closed for {closureLabel(session)}. An order placed now fills shortly after it reopens, {etLabel(session.next)}.
        </p>
      )}
      {!closed && isFeed(o) && o.gapNext && <p className="warn">The next price update follows a long pause, so an order placed now fills at the update after it.</p>}

      {address ? (
        <button type="button" className={`s-buy ${side === 0 ? "up" : "down"}`} disabled={blocked} data-loading={busy} onClick={submit}>
          Buy {sideWord}
          {amt ? ` with ${amount(amt, 18, 4)} HYPE` : ""}
        </button>
      ) : (
        <div className="s-connect">
          <WalletButton solo />
        </div>
      )}
      {v.v4 && (
        <p className="s-fine s-proof">
          {PROOF.fee}: {hypeWei(fee, 6)}, {PROOF.onMint}
          {amt && fee > 0n ? ` (${PROOF.share(sharePct(Number(fee) / Number(amt)))})` : ""}. {proofLine()}
        </p>
      )}
      <p className="s-fine">Your order fills at the next price update. Cash out whenever you like. You can never lose more than you put in.</p>
      <Pending v={v} book={book} now={now} onDone={onDone} />
    </section>
  );
}

function YourPosition({ v, book, onDone }: { v: MarketView; book: Book | null; onDone: () => void }) {
  const { address } = useAccount();
  const now = useNow(15_000);
  const moves = usePoll(() => (address ? client.feed({ actor: address, n: 200 }) : Promise.resolve([])), [address], 15_000);
  const basis = useMemo(() => (moves.data && address ? basisByPosition(moves.data, address) : null), [moves.data, address]);
  const rows = (book?.positions ?? []).filter((p) => p.market.toLowerCase() === v.key.toLowerCase() && BigInt(p.shares) > 0n);
  return (
    <section className="s-panel" aria-labelledby="pos-h">
      <h2 id="pos-h" className="s-h3">
        Your position
      </h2>
      {!address ? (
        <p className="s-sub">Once a wallet is connected, your {displayName(v)} position shows up here.</p>
      ) : rows.length === 0 ? (
        <p className="s-sub">You don’t have a position here yet.</p>
      ) : (
        <ul className="s-pos-list">
          {rows.map((p) => (
            <PositionRow
              key={p.side}
              p={p}
              v={v}
              pnl={basis ? positionPnl(basis.get(`${v.key.toLowerCase()}:${p.side}`), Number(BigInt(p.shares)) / 1e18, p.valueEth, now) : undefined}
              owner={address}
              canAct
              onDone={onDone}
            />
          ))}
        </ul>
      )}
      {rows.length > 0 && <p className="s-fine">A cash-out fills at the next price update, less the 4% fee.</p>}
    </section>
  );
}

function Skeleton() {
  return (
    <div className="simple" aria-busy>
      <div className="s-mhead skeleton" aria-hidden />
      <div className="s-mgrid">
        <div className="s-panel skeleton tall" aria-hidden />
        <div className="s-panel skeleton tall" aria-hidden />
      </div>
    </div>
  );
}

function Missing({ what }: { what: string }) {
  return (
    <div className="simple s-narrow">
      <h1 className="s-h2 display">Market not found</h1>
      <p className="s-sub">{what}</p>
      <Link className="s-btn primary" to="/">
        All markets
      </Link>
    </div>
  );
}
