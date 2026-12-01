// /me and /p/:wallet in Simple mode (lib/mode.ts): what the wallet holds, worth now and how it's done, one Cash out per
// position, and a line each for orders still waiting and HYPE owed. Converting old epochs, collecting, referrals and the
// rest are in Pro. Any wallet's book is one API call every 30 s (GET /api/portfolio), as the Pro portfolio reads it.
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useAccount } from "wagmi";
import { useNow } from "../components/Pulse";
import { PositionRow } from "../components/SimplePosition";
import { PORTFOLIO_MS } from "../config";
import { client, type Address } from "../data";
import { usePoll } from "../hooks";
import { usePrices } from "../hooks/price";
import { hype, hypeNum, short, usdShort } from "../lib/format";
import { setMode } from "../lib/mode";
import { aggregatePnl, basisByPosition, positionPnl } from "../lib/pnl";
import { signedPct } from "../components/Simple";

export default function SimpleHoldings({ owner, mine }: { owner: Address; mine: boolean }) {
  const book = usePoll(() => client.book(owner), [owner], PORTFOLIO_MS);
  const boards = usePoll(() => client.markets(), [], 15_000);
  const moves = usePoll(() => client.feed({ actor: owner, n: 200 }), [owner], 15_000);
  const { address } = useAccount();
  const now = useNow(15_000);
  const px = usePrices();
  const b = book.data;
  const views = useMemo(() => new Map((boards.data?.markets ?? []).map((v) => [v.key.toLowerCase(), v])), [boards.data]);
  const basis = useMemo(() => (moves.data ? basisByPosition(moves.data, owner) : null), [moves.data, owner]);
  const rows = useMemo(
    () =>
      (b?.positions ?? [])
        .filter((p) => BigInt(p.shares) > 0n || p.old?.length)
        .map((p) => ({ p, v: views.get(p.market.toLowerCase()), pnl: basis ? positionPnl(basis.get(`${p.market.toLowerCase()}:${p.side}`), Number(BigInt(p.shares)) / 1e18, p.valueEth, now) : undefined })),
    [b, views, basis, now],
  );
  const total = rows.reduce((s, r) => s + r.p.valueEth, 0);
  const agg = basis ? aggregatePnl(rows.map((r) => r.pnl)) : null;
  const waiting = (b?.tickets ?? []).filter((t) => t.state === "pending" || t.state === "matured").length;
  const owed = b ? hypeNum(b.owed) : 0;
  const canAct = mine && !!address;

  return (
    <div className="simple s-narrow">
      <header className="s-holdings-head">
        <div>
          <h1 className="s-h2 display">{mine ? "My positions" : `${short(owner)}’s positions`}</h1>
          <p className="s-sub">{rows.length ? `${rows.length} position${rows.length === 1 ? "" : "s"}` : "Nothing held right now"}</p>
        </div>
        <div className="s-holdings-total">
          <span className="s-sub">Worth now</span>
          <b className="num">{b ? hype(total, 4) : "…"}</b>
          <span className="num muted">{usdShort(px.usd(total))}</span>
          {agg && rows.length > 0 && (
            <span className={`num ${agg.unrealized >= 0 ? "up" : "down"}`}>
              {agg.unrealized >= 0 ? "+" : "−"}
              {hype(Math.abs(agg.unrealized), 4)} ({signedPct(agg.ret, 1)})
            </span>
          )}
        </div>
      </header>

      {book.error && !b && <p className="s-note">Positions can’t be loaded right now. They show here once the API answers.</p>}
      {waiting > 0 && (
        <p className="s-note">
          {waiting} order{waiting === 1 ? " is" : "s are"} waiting for the next price update. {waiting === 1 ? "It fills" : "They fill"} on their own.
        </p>
      )}
      {owed > 0 && (
        <p className="s-note">
          {hype(owed, 5)} is waiting to be collected.{" "}
          <button className="linkish" onClick={() => setMode("pro")}>
            Collect it in Pro
          </button>
          .
        </p>
      )}

      {rows.length > 0 ? (
        <section className="s-panel">
          <div className="s-pos-cols" aria-hidden>
            <span>Side · market</span>
            <span>Worth now</span>
            <span>Gain or loss</span>
            {canAct && <span />}
          </div>
          <ul className="s-pos-list">
            {rows.map((r) => (
              <PositionRow key={`${r.p.market}:${r.p.side}`} p={r.p} v={r.v} pnl={r.pnl} owner={owner} canAct={canAct} onDone={book.refresh} showMarket />
            ))}
          </ul>
          {canAct && <p className="s-fine">A cash-out fills at the next price update, less the 4% fee.</p>}
        </section>
      ) : b ? (
        <section className="s-panel s-empty">
          <p>{mine ? "You don’t hold anything yet." : "This wallet doesn’t hold anything right now."}</p>
          <Link className="s-btn primary" to="/#markets">
            Browse markets
          </Link>
        </section>
      ) : null}
    </div>
  );
}
