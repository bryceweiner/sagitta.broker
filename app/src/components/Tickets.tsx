// Tickets, payees and epochs: the pieces of the market page and the bag that show what a wallet has in flight and
// what it holds in a side's older epochs. Shared by pages/MarketPage.tsx and pages/Portfolio.tsx. They show:
// the maturity comes from the chain (waiting, due, forced) or the feed (refunded, with why); every commit names its
// payees; and older epochs convert. On a v4 market a waiting
// ticket shows what it gives up if its price goes unproven, a lost one what it gave up, and every cash-out sends the
// market's proof fee.
import { useState } from "react";
import { getAddress, isAddress } from "viem";
import { ACTIONS, EPOCHS, FORFEIT, TICKET } from "@sagitta/copy";
import { explorerAddress } from "../config";
import { MOCK, SIDE, type Address, type Book, type MarketView, type OldEpoch, type Position, type Ticket } from "../data";
import { useSend } from "../hooks";
import { ago, hype, hypeWei, price, short, shares as fmtShares } from "../lib/format";
import { untilLabel } from "../lib/hours";
import { SideWord } from "./Brand";
import { fillsAt, isFeed } from "./Oracle";
import { ForfeitNote } from "./V4";
import { tickerOf } from "../lib/stocks";
import { FORFEIT_PCT, proofFeeNow } from "../lib/v4";

export type Tab = "mint" | "redeem";

/** A payee field: empty is the wallet, an address is that address, anything else is `false` (invalid). */
export function payee(text: string, me: Address | undefined): Address | null | false {
  const t = text.trim();
  if (!t) return me ?? null;
  return isAddress(t) ? getAddress(t) : false;
}

/**
 * Who a commit pays: the recipient of its shares (or HYPE, on a cash-out) and the refundTo of a whole refund. Both default
 * to the wallet; every commit names both explicitly (core.md §5.9), and the SDK refuses a market or a side token. The
 * refund note follows the market's kind: a relayed feed's round is never lost (every Elysium market), so its refunds are
 * a buy still waiting when the market freezes and one too small to fill; a pool market's reading can be lost (dormant on
 * Elysium); a v4 market's unproven price costs the forfeit.
 */
export function Payees({ tab, me, to, refund, onTo, onRefund, disabled, v4 = false, pool = false }: { tab: Tab; me: Address | null; to: string; refund: string; onTo: (s: string) => void; onRefund: (s: string) => void; disabled: boolean; v4?: boolean; pool?: boolean }) {
  const label = (t: string) => (t.trim() ? (isAddress(t.trim()) ? short(t.trim()) : "?") : TICKET.you);
  return (
    <details className="tk-payees">
      <summary className="micro">
        {tab === "mint" ? "Shares to" : "HYPE to"} <b>{label(to)}</b> · {TICKET.refundTo} <b>{label(refund)}</b>
      </summary>
      <div className="field">
        <label htmlFor="tk-to" className="micro">
          {tab === "mint" ? "Shares to" : "HYPE to"}
        </label>
        <div className="input" data-invalid={to.trim() !== "" && !isAddress(to.trim())}>
          <input id="tk-to" value={to} onChange={(e) => onTo(e.target.value)} placeholder={me ?? "0x… (your wallet)"} spellCheck={false} autoComplete="off" disabled={disabled} />
        </div>
      </div>
      <div className="field">
        <label htmlFor="tk-refund" className="micro">
          {TICKET.refundTo}
        </label>
        <div className="input" data-invalid={refund.trim() !== "" && !isAddress(refund.trim())}>
          <input id="tk-refund" value={refund} onChange={(e) => onRefund(e.target.value)} placeholder={me ?? "0x… (your wallet)"} spellCheck={false} autoComplete="off" disabled={disabled} />
        </div>
      </div>
      <p className="micro">
        Empty means your wallet.{" "}
        {v4
          ? `If the ticket's own price goes unproven, the refund comes back less its proof fee and ${FORFEIT_PCT}% of the ticket. Any other refund comes back whole, with its proof fee.`
          : pool
            ? "A refund comes back whole if the ticket's reading is lost or the market closes first."
            : "A refund comes back whole: a buy still waiting when the market freezes, or one too small to fill. A relayed round is never lost."}{" "}
        A market or a side token can never collect, so neither is accepted.
      </p>
    </details>
  );
}

/**
 * What this market owes the wallet. Only a row naming this market counts: claim(to) is per market, so a total with no
 * market (the API's book, read while the chain is not) has no Collect here. The mock board keeps one total for every
 * market, and its claim pays it from any of them.
 */
export function owedHere(book: Book | null, v: MarketView) {
  const row = (book?.owedBy ?? []).find((r) => (r.market === null ? MOCK : r.market.toLowerCase() === v.key.toLowerCase()));
  return row && BigInt(row.owed) > 0n ? row : null;
}

/**
 * A ticket the market froze before it matured settles Forced on the next execute (Market._execMint, _execRedeem): a
 * mint refunds whole to its refundTo (RefundReason.Unmatured), and only a redeem pays at the frozen NAV.
 */
export function forcedLabel(t: Pick<Ticket, "op" | "refundTo">): string {
  return t.op === "mint" ? `the market froze first · refunds whole to ${short(t.refundTo)} on the next execute` : "the market froze first · settles at the frozen NAV on the next execute";
}

export function ticketState(t: Ticket, v: MarketView, now: number): { label: string; cls: string } {
  if (t.state === "filled") return { label: t.op === "mint" ? `filled · ${fmtShares(t.fill?.shares ?? "0")} sh at ${price(t.fill?.nav ?? 0)}` : `paid ${hypeWei(t.fill?.eth ?? "0", 4)}`, cls: "ok" };
  if (t.state === "refunded") return { label: `refunded${t.forfeit ? " less the forfeit" : ""}${t.reason ? ` · ${t.reason}` : " · its reading was lost"}`, cls: "warn" };
  if (t.maturity === "forced") return { label: forcedLabel(t), cls: "accent" };
  if (t.state === "matured") return { label: `matured · ${TICKET.matured}`, cls: "accent" };
  const o = v.oracle;
  if (isFeed(o) && !o.session.open && o.session.next) return { label: `${TICKET.fills}: the second round after reopening · opens in ${untilLabel(o.session.next - now)}`, cls: "wait" };
  return { label: `${TICKET.fills}: ${fillsAt(v)}`, cls: "wait" };
}

export function TicketRow({ t, v, now, me }: { t: Ticket; v: MarketView; now: number; me: Address | null }) {
  const st = ticketState(t, v, now);
  const other = (a: Address) => !me || a.toLowerCase() !== me.toLowerCase();
  return (
    <li className={`tkt ${st.cls}`}>
      <span className={`tkt-dot ${st.cls}`} aria-hidden />
      <span className="tkt-what">
        <b>
          {t.op === "mint" ? TICKET.buy : "Cash out"} <SideWord side={t.side} short />
        </b>
        <span className="num">{t.op === "mint" ? hypeWei(t.amount, 4) : `${fmtShares(t.amount)} sh${t.epoch ? ` · epoch ${t.epoch}` : ""}`}</span>
      </span>
      <span className="tkt-state">
        {st.label}
        {t.state !== "refunded" && other(t.recipient) && <span className="micro"> · to {short(t.recipient)}</span>}
        {t.state !== "refunded" && other(t.refundTo) && !(t.maturity === "forced" && t.op === "mint") && <span className="micro"> · refunds to {short(t.refundTo)}</span>}
        {t.state === "pending" && t.forfeitIfLost ? <span className="micro"> · {FORFEIT.ifLost(hypeWei(t.forfeitIfLost, 6))}</span> : t.state === "pending" && t.forfeitUnknown ? <span className="micro"> · {FORFEIT.ifLostUnknown(FORFEIT_PCT)}</span> : null}
        {t.state === "refunded" && t.forfeit ? <ForfeitNote f={t.forfeit} /> : null}
      </span>
      <span className="micro num">{ago(t.committedAt, now)}</span>
    </li>
  );
}

/**
 * A side's closed epochs the wallet still holds: what each converts to now (previewConvert) and is worth at NAV, with
 * Convert (into this epoch's shares) and Cash out (commitRedeemEpoch, which converts at execution).
 */
export function OldEpochs({ v, positions, me, onDone }: { v: MarketView; positions: Position[]; me: Address; onDone: () => void }) {
  const send = useSend();
  const [busy, setBusy] = useState<string | null>(null);
  const rows = positions.flatMap((p) => (p.old ?? []).map((o) => ({ p, o })));
  const run = async (id: string, label: string, w: Parameters<typeof send>[1]) => {
    setBusy(id);
    if (await send(label, w)) onDone();
    setBusy(null);
  };
  const id = (p: Position, o: OldEpoch) => `${p.side}:${o.epoch}`;
  return (
    <section className="old-epochs" aria-label={EPOCHS.title}>
      <h3 className="micro">{EPOCHS.title}</h3>
      <p className="note">{EPOCHS.hint}</p>
      <table className="data">
        <thead>
          <tr>
            <th>Tokens</th>
            <th className="num">Held</th>
            <th className="num">Converts to</th>
            <th className="num">Worth now</th>
            <th aria-label="actions" />
          </tr>
        </thead>
        <tbody>
          {rows.map(({ p, o }) => (
            <tr key={id(p, o)}>
              <td>
                <SideWord side={p.side} short /> · epoch {o.epoch}{" "}
                <a className="addr" href={explorerAddress(o.token)} target="_blank" rel="noreferrer">
                  {short(o.token)}
                </a>
              </td>
              <td className="num">{fmtShares(o.balance)}</td>
              <td className="num">{fmtShares(o.converted)} sh</td>
              <td className="num">{hype(o.valueEth, 5)}</td>
              <td className="btn-row">
                <button
                  className="chip"
                  disabled={!!busy || BigInt(o.balance) === 0n}
                  data-loading={busy === `c${id(p, o)}`}
                  onClick={() => run(`c${id(p, o)}`, `${ACTIONS.convert(SIDE[p.side], o.epoch)} on ${tickerOf(v)}`, { kind: "convert", market: v.key, side: p.side, epoch: o.epoch, amount: BigInt(o.balance) })}
                >
                  {EPOCHS.convert}
                </button>
                <button
                  className="chip"
                  disabled={!!busy || BigInt(o.converted) === 0n}
                  data-loading={busy === `r${id(p, o)}`}
                  onClick={() =>
                    run(`r${id(p, o)}`, `${ACTIONS.cashOut(SIDE[p.side])} epoch ${o.epoch} on ${tickerOf(v)}`, {
                      kind: "commitRedeemEpoch",
                      market: v.key,
                      side: p.side,
                      epoch: o.epoch,
                      shares: BigInt(o.balance),
                      recipient: me,
                      refundTo: me,
                      ...(v.v4 ? { proofFee: proofFeeNow(v) } : {}),
                    })
                  }
                >
                  Cash out
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

