// The v4 pieces of a market page: the proof fee and forfeit lines of the Take position ticket, the price-proof card
// (where the next proof stands, and "Post price proof" from the visitor's wallet when the site's own prover is late),
// the loss-run and freeze notes, a lost ticket's forfeit in history with its make-whole status, the house token's
// buy-and-burn panel, and a quote market's HYPE reference price. Words come from @sagitta/copy; numbers from the
// API's fields and @sagitta/sdk's constants (lib/v4.ts). A market without v4 terms, or without a burn, shows none.
import { useState } from "react";
import { ACTIONS, BURN_PANEL, FORFEIT, PROOF, QUOTE_MARKET } from "@sagitta/copy";
import { explorerTx } from "../config";
import type { Forfeit, MarketView, Side } from "../data";
import { useSend } from "../hooks";
import { ago, hype, hypeWei, pct, price, quoteLabel, shares as fmtShares } from "../lib/format";
import { untilLabel } from "../lib/hours";
import { tickerOf } from "../lib/stocks";
import {
  BURN_OPEN,
  BURN_PERIOD,
  canSelfProve,
  clockAt,
  exitLead,
  feeShare,
  FORFEIT_PCT,
  LOSS_GAP_H,
  MAX_WAIT_DAYS,
  mintForfeit,
  pctText,
  PROOF_WINDOW_MIN,
  proofFeeNow,
  proofPhase,
  redeemForfeitEth,
  sharePct,
  shownWindow,
  windowStart,
} from "../lib/v4";

/** "in 1m" ahead of now, "12s ago" behind it. */
const rel = (t: number, now: number) => (t > now ? `in ${untilLabel(t - now)}` : ago(t, now));
/** A share of a trade: 16% · 1.6% · 0.16%. */
const dateAt = (ts: number) => new Date(ts * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * The ticket's proof-fee lines on a v4 market: the fee (on top of a mint, the value of a cash-out, none while frozen)
 * and its share of the trade, what the mint sends in all, and what the ticket gives to the burn if its price goes
 * unproven. `amount` is the gross (mint) or the shares (cash-out); `payout` a cash-out's HYPE.
 */
export function OrderProof({ v, tab, side, amount, payout }: { v: MarketView; tab: "mint" | "redeem"; side: Side; amount: bigint | null; payout: bigint | null }) {
  if (!v.v4) return null;
  const fee = proofFeeNow(v);
  const frozen = v.status === "frozen";
  // a freeze is due: a ticket committed now settles at the frozen value, whole, whatever its price: it forfeits nothing
  const due = !!v.v4.freezeDue && !frozen;
  const trade = tab === "mint" ? amount : payout;
  const share = trade !== null && fee > 0n ? feeShare(fee, trade) : null;
  const lost = amount === null || frozen || due ? null : tab === "mint" ? mintForfeit(amount, fee) : redeemForfeitEth(v, side, amount, fee);
  return (
    <dl className="est proof-est" aria-label={PROOF.fee}>
      <div>
        <dt title={PROOF.feeHint}>{PROOF.fee}</dt>
        <dd className="num">
          {frozen ? PROOF.frozen : `${hypeWei(fee, 6)} · ${tab === "mint" ? PROOF.onMint : PROOF.onCashOut}${share !== null ? ` · ${PROOF.share(sharePct(share))}` : ""}`}
        </dd>
      </div>
      {tab === "mint" && amount !== null && !frozen && (
        <div>
          <dt>{PROOF.total}</dt>
          <dd className="num">{hypeWei(amount + fee, 6)}</dd>
        </div>
      )}
      {lost !== null && (
        <div>
          <dt>{PROOF.ifLost}</dt>
          <dd className="num">{PROOF.ifLostValue(hypeWei(lost, 6))}</dd>
        </div>
      )}
    </dl>
  );
}

/** The order summary's line on a v4 market: the proof window, the forfeit, and who posts the proof. */
export const proofLine = () => PROOF.line(PROOF_WINDOW_MIN, FORFEIT_PCT);

/** A run of unproven prices, or a freeze it made due, in plain words. Nothing while neither is the case. */
export function LossRunNote({ v, now }: { v: MarketView; now: number }) {
  const t = v.v4;
  if (!t) return null;
  if (t.freezeDue && v.status !== "frozen")
    return (
      <div className="warn loss-note" role="note">
        {PROOF.freezeDue(MAX_WAIT_DAYS)}
      </div>
    );
  const r = t.lossRun;
  if (!r || !r.open || v.status === "frozen") return null;
  return (
    <div className="warn loss-note" role="note">
      <p>{PROOF.lossRun(LOSS_GAP_H, MAX_WAIT_DAYS)}</p>
      <span className="micro">
        {PROOF.lossRunSince} {dateAt(r.start)} · {PROOF.lastMiss} {ago(r.lastLossAt, now)}
      </span>
    </div>
  );
}

/**
 * Where the market's next price proof stands: the second its first waiting ticket fills at, the fetch-by and post-by
 * times, posted or waiting, and the newest proven second. When that second has gone unproven a few seconds past its
 * end, "Post price proof" posts it from the visitor's wallet (the API fetches the proof; the site verifies the
 * transaction and the wallet signs it).
 */
export function ProofCard({ v, now, onDone }: { v: MarketView; now: number; onDone: () => void }) {
  const send = useSend();
  const [busy, setBusy] = useState(false);
  if (!v.v4) return null;
  const p = v.proof ?? null;
  const phase = proofPhase(p, now);
  const fee = BigInt(v.v4.proofFee);
  const frozen = v.status === "frozen";
  const offer = canSelfProve(v, now);
  const status = { idle: PROOF.idle, running: PROOF.running, waiting: PROOF.waiting, posted: PROOF.posted, closed: PROOF.closed }[phase];
  const post = async () => {
    setBusy(true);
    if (await send(`${ACTIONS.prove} on ${tickerOf(v)}`, { kind: "prove", market: v.key, tau: p?.nextTarget ?? null })) onDone();
    setBusy(false);
  };
  return (
    <section className="tcard proof-card" aria-label={PROOF.title} id="proof">
      <h2 className="card-h">{PROOF.title}</h2>
      <dl className="kv">
        {p && p.nextTarget !== null && (
          <>
            <div>
              <dt>{PROOF.nextTarget}</dt>
              <dd className="num">
                {clockAt(p.nextTarget)} · {rel(p.nextTarget, now)}
              </dd>
            </div>
            {p.fetchBy !== null && (
              <div>
                <dt>{PROOF.fetchBy}</dt>
                <dd className="num">
                  {clockAt(p.fetchBy)} · {rel(p.fetchBy, now)}
                </dd>
              </div>
            )}
            {p.postBy !== null && (
              <div>
                <dt>{PROOF.postBy}</dt>
                <dd className={`num ${phase === "closed" ? "warn-ink" : ""}`}>
                  {clockAt(p.postBy)} · {rel(p.postBy, now)}
                </dd>
              </div>
            )}
          </>
        )}
        <div>
          <dt>{PROOF.status}</dt>
          <dd className={phase === "posted" ? "up" : phase === "closed" ? "warn-ink" : ""} role="status">
            {status}
          </dd>
        </div>
        <div>
          <dt>{PROOF.newest}</dt>
          <dd className="num">{p?.newest ? `${clockAt(p.newest)} · ${ago(p.newest, now)}` : "—"}</dd>
        </div>
        <div>
          <dt>{PROOF.fee}</dt>
          <dd className="num">{frozen ? PROOF.frozen : PROOF.feeEach(hypeWei(fee, 6))}</dd>
        </div>
      </dl>
      {offer && (
        <div className="proof-self">
          <button type="button" className="btn primary small" disabled={busy} data-loading={busy} onClick={post}>
            {PROOF.button}
          </button>
          <p className="note">{PROOF.buttonHint(hypeWei(fee, 6))}</p>
        </div>
      )}
      <LossRunNote v={v} now={now} />
      <p className="note">{PROOF.anyone}</p>
    </section>
  );
}

/** A lost ticket's forfeit: the HYPE to the burn with its proof fee, a cash-out's shares given, and "made whole" once paid. */
export function ForfeitNote({ f }: { f: Forfeit }) {
  const mw = f.madeWhole;
  return (
    <span className="forfeit-note micro">
      {mw ? FORFEIT.gaveUpPaidBack(hypeWei(f.eth, 6)) : FORFEIT.gaveUp(hypeWei(f.eth, 6))} · {FORFEIT.feeWithin(hypeWei(f.fee, 6))}
      {f.shares !== null && BigInt(f.shares) > 0n ? ` · ${FORFEIT.shares(fmtShares(f.shares))}` : ""}
      {mw ? (
        <>
          {" "}
          {mw.tx ? (
            <a className="chip ok" href={explorerTx(mw.tx)} target="_blank" rel="noreferrer">
              {FORFEIT.madeWholePaid(hypeWei(mw.eth, 6), dateAt(mw.at))} ↗
            </a>
          ) : (
            <span className="chip ok">{FORFEIT.madeWholePaid(hypeWei(mw.eth, 6), dateAt(mw.at))}</span>
          )}
        </>
      ) : null}
    </span>
  );
}

const coin = (x: number | null, ticker: string) => (x === null ? "—" : `${x.toLocaleString("en-US", { maximumFractionDigits: x >= 100 ? 0 : 2 })} ${ticker}`);

/**
 * The house token's buy-and-burn, on its market only: the next window, the vault and its next spend, the most a burn
 * moves the price and what that pays, and how early to commit to fill before a burn.
 */
export function BurnCard({ v, now }: { v: MarketView; now: number }) {
  const b = v.burn;
  if (!b) return null;
  // the coin's bare symbol: amounts of it read "1,234 SAGITTA", and the note writes its cashtag
  const ticker = v.ticker;
  // never "open now" once the window has closed on a stale figure
  const shown = shownWindow(b.nextWindow, now);
  const start = windowStart(shown.at);
  let exit: { lead: number; by: number } | null = null;
  try {
    exit = { lead: exitLead(start), by: start - exitLead(start) };
  } catch {
    exit = null;
  }
  return (
    <section className="tcard burn-card" aria-label={BURN_PANEL.title} id="burn">
      <h2 className="card-h">{BURN_PANEL.title}</h2>
      <dl className="kv">
        <div>
          <dt>{BURN_PANEL.nextWindow}</dt>
          <dd className="num">
            {clockAt(shown.at)} · {shown.open ? BURN_PANEL.openNow : `in ${untilLabel(shown.at - now)}`}
            <span className="sub">{BURN_PANEL.windowHint(BURN_OPEN, BURN_PERIOD / 60)}</span>
          </dd>
        </div>
        <div>
          <dt>{BURN_PANEL.vault}</dt>
          <dd className="num">{hype(b.vaultEth, 4)}</dd>
        </div>
        <div>
          <dt>{BURN_PANEL.nextSpend}</dt>
          <dd className="num">{hype(b.nextSpendEth, 5)}</dd>
        </div>
        <div>
          <dt>{BURN_PANEL.burned}</dt>
          <dd className="num">{coin(b.burnedCoin, ticker)}</dd>
        </div>
        <div>
          <dt>{BURN_PANEL.move}</dt>
          <dd>{BURN_PANEL.moveLine(pctText(b.moveCapPct), pctText(b.expectedPayPct), `${v.leverage}×`)}</dd>
        </div>
        {exit && (
          <div>
            <dt>{BURN_PANEL.exits}</dt>
            <dd>{BURN_PANEL.exitLine(exit.lead, clockAt(exit.by))}</dd>
          </div>
        )}
      </dl>
      <p className="note">{BURN_PANEL.note(ticker)}</p>
    </section>
  );
}

/** A quote market's newest price in HYPE, for reference only: the market measures the coin against its quote token. */
export function RefPrice({ v, className = "" }: { v: MarketView; className?: string }) {
  const o = v.oracle;
  if (o.kind !== "pool" || !o.quoteToken || o.refEth === null || !Number.isFinite(o.refEth)) return null;
  return (
    <span className={`ref-price micro ${className}`} title={QUOTE_MARKET.refHint(quoteLabel(o.quote))}>
      ≈ {price(o.refEth)} HYPE · {QUOTE_MARKET.reference}
    </span>
  );
}
