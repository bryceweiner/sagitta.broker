// The activity feed: one event as a sentence, newest first, fresh ones lit for a moment.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { explorerTx } from "../config";
import { client, mock, type Ev } from "../data";
import { SIDE } from "../data/types";
import { usePoll } from "../hooks";
import { ago, hypeWei, short } from "../lib/format";
import { tickerFor } from "../lib/stocks";

const sideCls = (s: 0 | 1 | undefined) => (s === 0 ? "up" : s === 1 ? "down" : "");

function Line({ e, withTicker }: { e: Ev; withTicker: boolean }) {
  const who = (
    <Link to={`/p/${e.actor}`} className="who num">
      {short(e.actor)}
    </Link>
  );
  const tick = withTicker ? (
    <Link to={`/m/${e.market}`} className="tick">
      {tickerFor(e)}
    </Link>
  ) : null;
  const side = e.side !== undefined ? <b className={sideCls(e.side)}>{e.side === 0 ? "▲ UP" : "▼ DOWN"}</b> : null;
  const money = e.eth ? <b className="num">{hypeWei(e.eth, 4)}</b> : null;
  switch (e.kind) {
    case "commit":
      return (
        <>
          {who} committed {e.op === "redeem" ? "a cash-out on" : "to"} {side} {tick && <>on {tick}</>} {money && <>· {money}</>} <span className="muted">· fills at the first reading after it</span>
        </>
      );
    case "mint":
      return (
        <>
          {who} bought {side} {tick && <>on {tick}</>} {money && <>· {money}</>}
        </>
      );
    case "redeem":
      return (
        <>
          {who} cashed out {side} {tick && <>on {tick}</>} {money && <>for {money}</>}
        </>
      );
    case "refund":
      return (
        <>
          {who}'s ticket refunded {tick && <>on {tick}</>} {money && <>· {money}</>} <span className="muted">· {e.reason ?? "its reading was lost"}</span>
        </>
      );
    case "roll":
      return (
        <>
          {tick && <>{tick}: </>}
          {side} rolled to epoch <b className="num">{e.epoch ?? "—"}</b> <span className="muted">· a fresh token, same pot; old tokens convert at their epoch's rate</span>
        </>
      );
    case "convert":
      return (
        <>
          {who} converted epoch-{e.epoch ?? "?"} {side} {tick && <>on {tick}</>} <span className="muted">into this epoch's shares</span>
        </>
      );
    case "claim":
      return (
        <>
          {who} collected what {tick ?? "a market"} owed {money && <>· {money}</>}
        </>
      );
    case "rebalance":
      return e.paid ? (
        <>
          {tick && <>{tick}: </>}
          <b className={sideCls(e.paid.from)}>{SIDE[e.paid.from]}</b> paid <b className={sideCls(e.paid.to)}>{SIDE[e.paid.to]}</b> <b className="num">{hypeWei(e.paid.amount, 4)}</b>
        </>
      ) : null;
    case "donate":
      return (
        <>
          {who} tipped the pots {tick && <>on {tick}</>} {money && <>· {money}</>}
        </>
      );
    case "listed":
      return (
        <>
          {who} listed {tick ?? <b>this market</b>}
        </>
      );
    default:
      return null;
  }
}

export function Feed({ market, actor, limit = 30 }: { market?: string; actor?: string; limit?: number }) {
  const { data, loading, error } = usePoll(() => client.feed({ market: market as `0x${string}` | undefined, actor: actor as `0x${string}` | undefined, n: limit }), [market, actor], 6_000);
  const seen = useRef<Set<string>>(new Set());
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!data) return;
    const first = seen.current.size === 0;
    const now = new Set<string>();
    for (const e of data) {
      if (!seen.current.has(e.id)) {
        seen.current.add(e.id);
        if (!first) now.add(e.id);
      }
    }
    if (now.size) {
      setFresh(now);
      const t = setTimeout(() => setFresh(new Set()), 2400);
      return () => clearTimeout(t);
    }
  }, [data]);
  if (loading && !data) return <span className="skeleton" style={{ height: 160 }} />;
  if (error && !data) return <p className="err">The feed didn't load. Trying again…</p>;
  const rows = (data ?? []).slice(0, limit);
  if (!rows.length) return <p className="note">No trades so far. The first commit on the empty side earns the biggest multiple.</p>;
  return (
    <ol className="feed">
      {rows.map((e) => (
        <li key={e.id} className={fresh.has(e.id) ? "fresh" : ""}>
          <span className="feed-line">
            <Line e={e} withTicker={!market} />
          </span>
          <span className="micro feed-when">
            {mock ? ago(e.ts) : (
              <a href={explorerTx(e.tx)} target="_blank" rel="noreferrer">
                {ago(e.ts)} ↗
              </a>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}
