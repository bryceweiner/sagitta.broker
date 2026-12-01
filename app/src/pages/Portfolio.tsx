// /me and /p/:wallet — one wallet's whole book across every market: positions at NAV with their P&L, older epochs'
// tokens with Convert, pending tickets with their maturity, refunds, owed HYPE per market with its Collect, the
// referral panel, the wallet's HYPE, the $SAGITTA panel, and exit everything. Any wallet's book, the visitor's own too, is
// one API call every 30 s (GET /api/portfolio: the indexer's holdings at the board's NAV, its HYPE and owed HYPE read on
// the box); history and refunds come from the API's feed; see data/api.ts.
// In Simple mode (lib/mode.ts) a
// wallet's book is SimpleHoldings instead.
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getAddress, isAddress } from "viem";
import { useAccount } from "wagmi";
import { markKind, SideWord, TokenMark } from "../components/Brand";
import { WalletButton } from "../components/bits";
import { CatEmpty, CatFilter, useCatRows } from "../components/CatFilter";
import { Feed } from "../components/Live";
import { Delta, Flash, Rolling, Sparkline, useNow } from "../components/Pulse";
import { CardShare, Flex, siteShare } from "../components/Share";
import { useToasts } from "../components/Toasts";
import { ACTIONS, FORFEIT, TICKET } from "@sagitta/copy";
import { HOUSE, PORTFOLIO_MS } from "../config";
import { client, MOCK, SIDE, type Address, type Book, type MarketView, type OwedRow, type Position } from "../data";
import { forcedLabel, OldEpochs } from "../components/Tickets";
import { ForfeitNote } from "../components/V4";
import { usePoll, useSend } from "../hooks";
import { usePrices } from "../hooks/price";
import { ago, hype, hypeNum, hypeWei, lev, price, short, shares as fmtShares, usdShort } from "../lib/format";
import { aggregatePnl, basisByPosition, fmtAge, fmtAnnual, positionPnl, type Pnl } from "../lib/pnl";
import { shareUrl } from "../lib/ref";
import { tickerFor, tickerOf } from "../lib/stocks";
import { useMode } from "../lib/mode";
import { FORFEIT_PCT, proofFeeNow } from "../lib/v4";
import SimpleHoldings from "./SimpleHoldings";

const signed = (x: number) => `${x < 0 ? "−" : "+"}${hype(Math.abs(x), 4)}`;

export default function PortfolioPage() {
  const { wallet } = useParams();
  const { address } = useAccount();
  const owner: Address | null = wallet ? (isAddress(wallet) ? getAddress(wallet) : null) : (address ?? null);
  const simple = useMode() === "simple";
  if (wallet && !owner)
    return (
      <div className="empty">
        <div className="display empty-title">Not a wallet.</div>
        <Link className="btn" to="/">
          Board →
        </Link>
      </div>
    );
  if (!owner)
    return (
      <div className="empty">
        <div className="display empty-title">{simple ? "My positions." : "Your portfolio."}</div>
        <p>{simple ? "Your positions show up here once a wallet is connected." : "Connect a wallet, or start a burner, for your positions, tickets and what's owed to you."}</p>
        <WalletButton />
      </div>
    );
  const mine = !!address && owner.toLowerCase() === address.toLowerCase();
  return simple ? <SimpleHoldings owner={owner} mine={mine} /> : <Holdings owner={owner} mine={mine} />;
}

function Holdings({ owner, mine }: { owner: Address; mine: boolean }) {
  // every wallet's book, the visitor's own or anyone's: one API call, no chain read
  const book = usePoll(() => client.book(owner), [owner], PORTFOLIO_MS);
  const boards = usePoll(() => client.markets(), [], 15_000);
  const moves = usePoll(() => client.feed({ actor: owner, n: 200 }), [owner], 15_000);
  const send = useSend();
  const toasts = useToasts();
  const { address } = useAccount();
  const now = useNow(5_000);
  const px = usePrices();
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  const b = book.data;
  const views = useMemo(() => new Map((boards.data?.markets ?? []).map((v) => [v.key, v])), [boards.data]);
  const basis = useMemo(() => (moves.data ? basisByPosition(moves.data, owner) : null), [moves.data, owner]);
  const vals = useMemo(
    () =>
      (b?.positions ?? []).map((p) => {
        const units = Number(BigInt(p.shares)) / 1e18;
        const pnl = basis ? positionPnl(basis.get(`${p.market.toLowerCase()}:${p.side}`), units, p.valueEth, now) : undefined;
        return { p, units, pnl, v: views.get(p.market) };
      }),
    [b, basis, views, now],
  );
  const agg = useMemo(() => (basis ? aggregatePnl(vals.map((x) => x.pnl)) : null), [vals, basis]);
  const { cat, setCat, counts, filtered: shown } = useCatRows(vals, (x) => x.p.category);
  const n = vals.length;
  const markets = new Set(vals.map((x) => x.p.market)).size;
  const topLev = vals.reduce((m, x) => Math.max(m, x.v?.side[x.p.side].leverage ?? 0), 0);
  const open = (b?.tickets ?? []).filter((t) => t.state === "pending" || t.state === "matured");
  const refunded = (b?.tickets ?? []).filter((t) => t.state === "refunded");
  const olds = (b?.positions ?? []).filter((p) => p.old?.length);
  const run = async (id: string, label: string, w: Parameters<typeof send>[1]) => {
    setBusy(id);
    const hash = await send(label, w);
    // the indexer takes a moment to fold the transaction: ask now, and again once it has
    if (hash) {
      book.refresh();
      setTimeout(book.refresh, 8_000);
    }
    setBusy(null);
    return hash;
  };
  const cashOut = (p: Position) => {
    const v = views.get(p.market);
    return run(`c${p.market}${p.side}`, `${ACTIONS.cashOut(SIDE[p.side])} on ${tickerOf(p)}`, {
      kind: "commitRedeem",
      market: p.market,
      side: p.side,
      shares: BigInt(p.shares),
      recipient: owner,
      refundTo: owner,
      ...(v?.v4 ? { proofFee: proofFeeNow(v) } : {}),
    });
  };
  const exitAll = async () => {
    setArmed(false);
    for (const { p } of vals) if (BigInt(p.shares) > 0n && !(await cashOut(p))) break;
  };
  const copy = (url: string, title: string, body: string) => {
    void navigator.clipboard?.writeText(url);
    toasts.push({ s: "ok", title, body });
  };
  const sides = `${n} side${n === 1 ? "" : "s"}`;
  const worth = b?.equity_hype ?? null;
  return (
    <>
      <header className="page-head bag-head">
        <div>
          <div className="micro">
            <Link to="/">Board</Link> / portfolio
          </div>
          <h1 className="page-title display">{mine ? "Your portfolio." : `${short(owner)}'s portfolio.`}</h1>
          <div className="addr">{owner}</div>
        </div>
        <div className="btn-row">
          <button className="btn small" onClick={() => copy(shareUrl(`/p/${owner}`, address), "Link copied", address ? "It carries your wallet as the referrer." : "A link straight to this portfolio.")}>
            Copy link
          </button>
          {mine && (
            <button className="btn small" onClick={() => copy(shareUrl("/", address), "Referral link copied", "Every wallet whose first mint comes through it binds you as its referrer.")}>
              Referral link
            </button>
          )}
          {mine &&
            n > 1 &&
            (armed ? (
              <button className="btn small danger" onClick={exitAll} disabled={!!busy}>
                Confirm: cash out all {n}
              </button>
            ) : (
              <button className="btn small" onClick={() => setArmed(true)} disabled={!!busy}>
                Cash out all
              </button>
            ))}
        </div>
      </header>

      <div className="stat-grid bag-stats" aria-live="polite">
        <div className="stat">
          <span className="micro">In play</span>
          <Flash watch={worth} className="value num">
            {!b ? <span className="skeleton" style={{ width: 120, height: 28 }} /> : <Rolling value={worth ?? 0} format={(x) => hype(x, 4)} />}
          </Flash>
          <span className="sub num">{b ? `${b.ethKnown === false ? "" : `${hypeWei(b.eth, 4)} dry · `}${usdShort(px.usd(worth ?? 0))}` : ""}</span>
        </div>
        <div className="stat">
          <span className="micro">Unrealized</span>
          <b className={`value num ${agg ? (agg.unrealized >= 0 ? "up" : "down") : ""}`}>{basis === null ? "…" : agg ? signed(agg.unrealized) : "—"}</b>
          <span className="sub num">{agg ? `${fmtAnnual(agg.ret)} · ${fmtAge(agg.days)}` : "no fills on record"}</span>
        </div>
        <div className="stat">
          <span className="micro">Realized</span>
          <b className={`value num ${agg ? (agg.realized >= 0 ? "up" : "down") : ""}`}>{basis === null ? "…" : agg ? signed(agg.realized) : "—"}</b>
          <span className="sub num">{agg ? `${fmtAnnual(agg.apr)} simple · ${fmtAnnual(agg.apy)} compounded` : "—"}</span>
        </div>
        <div className="stat">
          <span className="micro">Open positions</span>
          <b className="value num">{b ? n : "…"}</b>
          <span className="sub num">
            {markets} market{markets === 1 ? "" : "s"}
            {n > 0 && ` · pays up to ${lev(topLev)}`}
          </span>
        </div>
      </div>

      <section className="panel bag-positions" id="positions">
        <h2 className="panel-h">
          {mine ? "Your sides" : "Their sides"}
          {n > 0 && <CatFilter cat={cat} onChange={setCat} counts={counts} />}
          <CardShare text={`${mine ? "My positions" : `${short(owner)}'s positions`} on Sagitta: ${sides}, ${hype(worth ?? 0, 3)} in play. Nothing liquidates.`} path={`/p/${owner}`} />
        </h2>
        {!b ? (
          book.error ? (
            <p className="note">Positions can’t be loaded right now. They show here once the API answers.</p>
          ) : (
            <span className="skeleton" style={{ height: 120 }} />
          )
        ) : n === 0 ? (
          <div className="empty bag-empty">
            <div className="display empty-title">No positions yet.</div>
            <Link className="btn primary" to="/">
              Take aim →
            </Link>
          </div>
        ) : shown.length === 0 && cat ? (
          <CatEmpty cat={cat} what="in this portfolio" to={`/?cat=${cat}`} cta="take aim →" />
        ) : (
          <ol className="cards pos-cards">
            {shown.map(({ p, units, pnl, v }) => (
              <PosCard key={`${p.market}:${p.side}`} p={p} v={v} units={units} pnl={pnl} mine={mine} busy={busy} onCash={() => cashOut(p)} />
            ))}
          </ol>
        )}
      </section>

      {mine && olds.length > 0 && (
        <section className="panel" id="epochs">
          {[...new Set(olds.map((p) => p.market))].map((m) => {
            const v = views.get(m);
            return v ? <OldEpochs key={m} v={v} positions={olds.filter((p) => p.market === m)} me={owner} onDone={book.refresh} /> : null;
          })}
        </section>
      )}

      <div className="bag-grid">
        <div className="col">
          {open.length > 0 && (
            <section className="panel" id="tickets">
              <h2 className="panel-h">{mine ? "Your tickets" : "Their tickets"}</h2>
              <ol className="pending big">
                {open.map((t) => (
                  <li key={t.id} className={`tkt ${t.state === "matured" ? "accent" : "wait"}`}>
                    <span className={`tkt-dot ${t.state === "matured" ? "accent" : "wait"}`} aria-hidden />
                    <span className="tkt-what">
                      <Link to={`/m/${t.market}`}>{tickerFor(t)}</Link> <b>{t.op === "mint" ? "Buy" : "Cash out"}</b> <SideWord side={t.side} short />
                      <span className="num">{t.op === "mint" ? hypeWei(t.amount, 4) : `${fmtShares(t.amount)} sh`}</span>
                    </span>
                    <span className="tkt-state">
                      {t.maturity === "forced" ? forcedLabel(t) : t.state === "matured" ? `matured · ${TICKET.matured}` : TICKET.fills}
                      {t.refundTo.toLowerCase() !== owner.toLowerCase() && !(t.maturity === "forced" && t.op === "mint") && <span className="micro"> · refunds to {short(t.refundTo)}</span>}
                      {t.state === "pending" && t.forfeitIfLost ? <span className="micro"> · {FORFEIT.ifLost(hypeWei(t.forfeitIfLost, 6))}</span> : t.state === "pending" && t.forfeitUnknown ? <span className="micro"> · {FORFEIT.ifLostUnknown(FORFEIT_PCT)}</span> : null}
                    </span>
                    <span className="micro num">{ago(t.committedAt, now)}</span>
                  </li>
                ))}
              </ol>
            </section>
          )}
          {refunded.length > 0 && (
            <section className="panel" id="refunds">
              <h2 className="panel-h">Refunds</h2>
              <ol className="pending big">
                {refunded.map((t) => (
                  <li key={t.id} className="tkt warn">
                    <span className="tkt-dot warn" aria-hidden />
                    <span className="tkt-what">
                      <Link to={`/m/${t.market}`}>{tickerFor(t)}</Link> <b>{t.op === "mint" ? "Buy" : "Cash out"}</b> <SideWord side={t.side} short />
                      <span className="num">{t.op === "mint" ? hypeWei(t.amount, 4) : `${fmtShares(t.amount)} sh`}</span>
                    </span>
                    <span className="tkt-state">
                      {t.forfeit ? "refunded less the forfeit" : "refunded whole"} · {t.reason ?? "its reading was lost"}
                      {t.forfeit ? <ForfeitNote f={t.forfeit} /> : null}
                    </span>
                    <span className="micro num">{ago(t.committedAt, now)}</span>
                  </li>
                ))}
              </ol>
            </section>
          )}
          <section className="panel" id="moves">
            <h2 className="panel-h">{mine ? "Your moves" : "Their moves"}</h2>
            <Feed actor={owner} limit={25} />
          </section>
        </div>
        <div className="col">
          {b && <Owed b={b} mine={mine} busy={busy} onClaim={(r) => run(`claim${r.market ?? ""}`, `${ACTIONS.collect} on ${tickerFor(r)}`, { kind: "claim", market: r.market, to: owner })} />}
          {mine && <ReferralPanel owner={owner} />}
          <section className="panel" id="powder">
            <h2 className="panel-h">Wallet HYPE</h2>
            <div className="panel-row">
              <span className="muted">HYPE in the wallet</span>
              <Flash watch={b?.eth ?? null} className="num">
                {b && b.ethKnown !== false ? hypeWei(b.eth, 5) : "—"}
              </Flash>
            </div>
            {b?.referrer && (
              <div className="panel-row">
                <span className="muted">Bound referrer</span>
                <Link className="addr" to={`/p/${b.referrer}`}>
                  {short(b.referrer)}
                </Link>
              </div>
            )}
          </section>
          {HOUSE.address && (
            <section className="panel" id="coin">
              <h2 className="panel-h">${HOUSE.symbol}</h2>
              <p className="note">
                The house coin trades on its Montra pool. 30% of every fee collects as HYPE in the BurnVault, which buys ${HOUSE.symbol} and burns it, at most once in
                each 10-minute window.
              </p>
            </section>
          )}
        </div>
      </div>
    </>
  );
}

function PosCard({ p, v, units, pnl, mine, busy, onCash }: { p: Position; v: MarketView | undefined; units: number; pnl: Pnl | null | undefined; mine: boolean; busy: string | null; onCash: () => void }) {
  const s = v?.side[p.side];
  const tone = pnl ? (pnl.unrealized >= 0 ? "up" : "down") : "";
  const nav = s?.nav ?? (units > 0 ? p.valueEth / 0.96 / units : 0);
  return (
    <li className={`card pos-card ${p.side === 0 ? "u" : "d"}`}>
      <div className="card-head">
        <Link to={`/m/${p.market}?side=${p.side}&tab=redeem`} className="card-ticker">
          <TokenMark ticker={p.ticker} kind={v ? markKind(v) : p.category === "stock" ? "stock" : "pool"} size={22} />{tickerOf(p)}
        </Link>
        <span className={`chip ${p.side === 0 ? "up" : "down"}`}>
          <SideWord side={p.side} /> · pays {s ? lev(s.leverage) : "—"}
        </span>
      </div>
      <div className="card-px">
        <Flash watch={p.valueEth} className={`num ${tone}`} as="b">
          {hype(p.valueEth, 5)}
        </Flash>
        {pnl ? <Delta x={pnl.ret} /> : pnl === undefined ? <span className="delta flat">…</span> : null}
        <span className="micro">at NAV, after 4%</span>
      </div>
      {v && <Sparkline series={v.oracle.series.slice(-200)} base={v.oracle.applied} w={240} h={44} className="card-spark" label={`${p.ticker} readings`} />}
      <div className="pos-facts num">
        <span>
          <span className="micro">shares</span>
          <b>{fmtShares(p.shares)}</b>
        </span>
        <span>
          <span className="micro">NAV</span>
          <b>{price(nav)}</b>
        </span>
        {pnl && (
          <>
            <span>
              <span className="micro">realized</span>
              <b className={pnl.realized >= 0 ? "up" : "down"}>{signed(pnl.realized)}</b>
            </span>
            <span>
              <span className="micro">unrealized</span>
              <b className={pnl.unrealized >= 0 ? "up" : "down"}>{signed(pnl.unrealized)}</b>
            </span>
            <span>
              <span className="micro">held for</span>
              <b>{fmtAge(pnl.days)}</b>
            </span>
            <span>
              <span className="micro">per year</span>
              <b className={(pnl.apr ?? 0) >= 0 ? "up" : "down"}>{fmtAnnual(pnl.apr)}</b>
            </span>
          </>
        )}
      </div>
      <div className="card-foot">
        {mine && (
          <button className="btn small" disabled={!!busy} data-loading={busy === `c${p.market}${p.side}`} onClick={onCash}>
            Cash out
          </button>
        )}
        <CardShare text={`${mine ? "I'm" : "They're"} ${SIDE[p.side]} on ${tickerOf(p)} · ${s ? lev(s.leverage) : "—"} multiple · ${hype(p.valueEth, 3)} in it`} path={`/m/${p.market}?side=${p.side}`} />
      </div>
    </li>
  );
}

/**
 * HYPE the markets owe the wallet: executor bounties, referral fees and pushes that didn't land. Each market pays its own
 * (claim(to)), so each gets its own Collect. claimFor(account) lets anyone push a wallet what it's owed. While the chain
 * cannot be read, the API's book has the total only: it shows without a Collect until the markets answer again. (The
 * mock board keeps one total under no market, and its claim pays it all.)
 */
function Owed({ b, mine, busy, onClaim }: { b: Book; mine: boolean; busy: string | null; onClaim: (r: OwedRow) => void }) {
  const owed = BigInt(b.owed);
  const rows = (b.owedBy ?? []).filter((r) => BigInt(r.owed) > 0n && (r.market !== null || MOCK));
  return (
    <section className="panel" id="owed">
      <h2 className="panel-h">Owed {mine ? "to you" : "to them"}</h2>
      <div className="panel-row">
        <span className="muted">{TICKET.owedHint}</span>
        <b className={`num ${owed > 0n ? "up" : ""}`}>{hypeWei(b.owed, 6)}</b>
      </div>
      {rows.map((r) => (
        <div className="panel-row" key={r.market ?? "all"}>
          {r.market ? <Link to={`/m/${r.market}`}>{tickerFor(r)}</Link> : <span className="muted">{r.ticker}</span>}
          <span className="btn-row">
            <b className="num">{hypeWei(r.owed, 6)}</b>
            {mine && (
              <button className="btn small primary" disabled={!!busy} data-loading={busy === `claim${r.market ?? ""}`} onClick={() => onClaim(r)}>
                {ACTIONS.collect}
              </button>
            )}
          </span>
        </div>
      ))}
      {rows.length === 0 && owed === 0n && <p className="note">Nothing owed. Bounties land here when you execute, referral fees when your link brings a mint.</p>}
      {rows.length === 0 && owed > 0n && <p className="note">The markets' live state is unavailable right now, so this total is the indexer's. Each market's Collect comes back when the chain answers.</p>}
    </section>
  );
}

/** Your link, how the referral share works, and what it has paid so far (GET /api/ref). */
function ReferralPanel({ owner }: { owner: Address }) {
  const { address } = useAccount();
  const link = shareUrl("/", address);
  const [copied, setCopied] = useState(false);
  const stats = usePoll(() => client.refs(owner), [owner], 30_000);
  const d = stats.data;
  return (
    <section className="panel ref-panel" id="referrals">
      <h2 className="panel-h">Your link</h2>
      <div className="ref-link">
        <span className="ref-url num">{link.replace("https://", "")}</span>
        <span className="btn-row">
          <button
            className="btn small"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(link);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              } catch {
                /* no clipboard */
              }
            }}
          >
            {copied ? "Copied ✓" : "Copy"}
          </button>
          <Flex target={siteShare(address ?? null)} className="btn small" label="Flex" />
        </span>
      </div>
      <div className="stat-grid ref-nums">
        <div className="stat">
          <span className="micro">Wallets bound</span>
          <b className="value num">{d ? d.referrals : stats.error ? "—" : "…"}</b>
        </div>
        <div className="stat">
          <span className="micro">They minted</span>
          <b className="value num">{d ? hype(hypeNum(d.referred_hype), 3) : "…"}</b>
        </div>
        <div className="stat">
          <span className="micro">You earned</span>
          <b className="value num up">{d ? hype(hypeNum(d.earned), 5) : "…"}</b>
        </div>
      </div>
      {d && d.recent.length > 0 && (
        <ul className="ref-recent micro num">
          {d.recent.slice(0, 6).map((h) => (
            <li key={h.tx}>
              <Link to={`/p/${h.wallet}`}>{short(h.wallet)}</Link> · {hypeWei(h.gross, 4)} in → {hypeWei(h.fee, 6)} to you · {ago(h.ts)}
            </li>
          ))}
        </ul>
      )}
      <details className="bag-why">
        <summary className="micro">how it pays</summary>
        <p className="note">
          The first referrer on a wallet's first mint is bound for good. From then on 10% of every mint fee that wallet pays goes to you, in HYPE, owed and claimable:
          60% pots, 20% burn, 10% bounties, 10% you.
        </p>
      </details>
    </section>
  );
}
