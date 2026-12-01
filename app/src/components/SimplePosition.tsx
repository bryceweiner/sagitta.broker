// One position in Simple mode: the side, what it's worth now, how it's done, and one Cash out for all of it. A partial
// cash-out, older epochs' tokens and the rest live in Pro. Used on the Simple market page and the Simple portfolio.
import { useState } from "react";
import { Link } from "react-router-dom";
import { ACTIONS } from "@sagitta/copy";
import { MIN_REDEEM_WEI } from "../config";
import { SIDE, type Address, type MarketView, type Position } from "../data";
import { useSend } from "../hooks";
import { usePrices } from "../hooks/price";
import { hype, usdShort } from "../lib/format";
import type { Pnl } from "../lib/pnl";
import { setMode } from "../lib/mode";
import { tickerOf } from "../lib/stocks";
import { proofFeeNow } from "../lib/v4";
import { displayName, SideArrow, signedPct } from "./Simple";

export function PositionRow({ p, v, pnl, owner, canAct, onDone, showMarket = false }: { p: Position; v: MarketView | undefined; pnl: Pnl | null | undefined; owner: Address; canAct: boolean; onDone: () => void; showMarket?: boolean }) {
  const send = useSend();
  const px = usePrices();
  const [busy, setBusy] = useState(false);
  const minRedeem = Number(BigInt(v?.limits?.minRedeem ?? MIN_REDEEM_WEI) || MIN_REDEEM_WEI) / 1e18;
  const tiny = p.valueEth < minRedeem;
  const none = BigInt(p.shares) === 0n;
  const cashOut = async () => {
    setBusy(true);
    const hash = await send(`${ACTIONS.cashOut(SIDE[p.side])} on ${tickerOf(p)}`, {
      kind: "commitRedeem",
      market: p.market,
      side: p.side,
      shares: BigInt(p.shares),
      recipient: owner,
      refundTo: owner,
      ...(v?.v4 ? { proofFee: proofFeeNow(v) } : {}),
    });
    setBusy(false);
    if (hash) onDone();
  };
  const sideWord = p.side === 0 ? "Up" : "Down";
  return (
    <li className="s-pos">
      <div className="s-pos-what">
        <span className={`s-pos-side ${p.side === 0 ? "up" : "down"}`}>
          <SideArrow side={p.side} /> {sideWord}
        </span>
        {showMarket && (
          <Link to={`/m/${p.market}`} className="s-pos-market">
            {v ? `${v.ticker} · ${displayName(v)}` : p.ticker}
          </Link>
        )}
      </div>
      <div className="s-pos-worth">
        <b className="num">{hype(p.valueEth, 4)}</b>
        <span className="num muted">{usdShort(px.usd(p.valueEth))}</span>
      </div>
      <div className={`s-pos-pnl num ${pnl ? (pnl.unrealized >= 0 ? "up" : "down") : "muted"}`}>
        {pnl ? `${pnl.unrealized >= 0 ? "+" : "−"}${hype(Math.abs(pnl.unrealized), 4)} (${signedPct(pnl.ret, 1)})` : "—"}
      </div>
      {canAct && (
        <button className="s-btn small" disabled={busy || none || tiny} data-loading={busy} onClick={cashOut} title={tiny ? "Worth less than the smallest cash-out" : undefined}>
          Cash out
        </button>
      )}
      {p.old?.length ? (
        <p className="s-pos-note">
          Some of these shares are from an earlier round of this side.{" "}
          <button className="linkish" onClick={() => setMode("pro")}>
            Convert them in Pro
          </button>
          .
        </p>
      ) : null}
    </li>
  );
}
