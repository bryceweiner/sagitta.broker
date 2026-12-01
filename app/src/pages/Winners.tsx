// /winners — the leaderboard: a period (24H · 7D · 30D · All time) and a board (Top PnL · Most volume · Longest held ·
// Referrers) in the URL, a podium for the top three, the rest in a ranked table, the live prize race above it, your own
// PnL beside it, and every realized win below. Polled from /api/winners and /api/leaders?active=. HYPE everywhere.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useAccount } from "wagmi";
import { HYPE } from "@sagitta/copy";
import { SideWord } from "../components/Brand";
import { WalletButton } from "../components/bits";
import { CatEmpty, CatFilter, useCatRows } from "../components/CatFilter";
import { Countdown, Flash, Rolling, Sparkline, useNow } from "../components/Pulse";
import { CardShare, Tweet } from "../components/Share";
import { Avatar, PERIOD_LABEL, PERIOD_SECS, PnlCard } from "../components/Terminal";
import { client, type Period, type RaceLeader, type RaceRound, type Win, type Winners } from "../data";
import { usePoll } from "../hooks";
import { ago, hypeNum, held, short } from "../lib/format";
import { useQuery } from "../lib/url";
import { tickerFor } from "../lib/stocks";

const PERIODS: Period[] = ["24h", "7d", "30d", "all"];
type Board = "pnl" | "volume" | "held" | "refs";
const BOARDS: { id: Board; label: string; rule: string }[] = [
  { id: "pnl", label: "Biggest gains", rule: "Net realized HYPE from UP and DOWN cash-outs, gains less losses, with referral fees added." },
  { id: "volume", label: "Most traded", rule: "HYPE traded, counting mints and cash-outs, open and closed positions alike." },
  { id: "held", label: "Longest winners", rule: "The longest a position was held before it cashed out ahead." },
  { id: "refs", label: "Referrers", rule: "HYPE earned from the mints of wallets bound to a referral link." },
];
type Rank = "gain" | "speed" | "latest" | "ret";
const MEDAL = ["1st", "2nd", "3rd"];
const SITE = "Sagitta";
const NO_WINS: Win[] = [];
/** A multiplier needs a real cost basis: copy's floor on the HYPE scale, under the smallest ticket's. */
const MIN_BASIS = HYPE.costFloorHype;
const fx = (n: number, d = 3) => `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(d)}`;
const hasBasis = (w: Win) => w.cost_hype >= MIN_BASIS;
const mult = (w: Win) => (hasBasis(w) ? `${w.ret + 1 >= 10 ? (w.ret + 1).toFixed(0) : (w.ret + 1).toFixed(1)}×` : "—");
const headline = (w: Win) => (hasBasis(w) ? mult(w) : `+${fx(w.gain_hype, 3)}`);
const winText = (w: Win, verb = "just took") => `${short(w.wallet)} ${verb} ${hasBasis(w) ? mult(w) : `+${fx(w.gain_hype)} HYPE`} on ${tickerFor(w)}`;
const hms = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const x = t % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m ${String(x).padStart(2, "0")}s` : m ? `${m}m ${String(x).padStart(2, "0")}s` : `${x}s`;
};
const sorters: Record<Rank, (a: Win, b: Win) => number> = {
  gain: (a, b) => b.gain_hype - a.gain_hype,
  speed: (a, b) => (b.per_hour_hype ?? 0) - (a.per_hour_hype ?? 0),
  ret: (a, b) => (hasBasis(b) ? b.ret : -1) - (hasBasis(a) ? a.ret : -1),
  latest: (a, b) => b.ts - a.ts,
};
const WhatChip = ({ w }: { w: Win }) => (
  <Link to={`/m/${w.market}?side=${w.side}`} className={`chip ${w.side === 1 ? "down" : "up"}`}>
    {tickerFor(w)} <SideWord side={w.side} short />
  </Link>
);

type Ranked = { wallet: string; metric: ReactNode; tone?: "up" | "down"; line: string; cells: ReactNode[]; tweet: string };
type Table = { cols: { label: string; num?: boolean }[]; rows: Ranked[]; note?: string; unavailable?: string };

function useBoard(data: Winners, board: Board, period: Period, now: number): { table: Table; loading: boolean } {
  const hours = period === "24h" ? 24 : period === "7d" ? 168 : null;
  const active = usePoll(() => (board === "volume" && hours ? client.active(hours) : Promise.resolve(null)), [board, hours], 60_000);
  const when = period === "all" ? "all-time" : `this ${period}`;
  const since = PERIOD_SECS[period] === Infinity ? 0 : now - PERIOD_SECS[period];
  const table = useMemo((): Table => {
    if (board === "pnl") {
      const winsBy = new Map<string, number>();
      for (const w of data.wins) if (w.ts >= since) winsBy.set(w.wallet, (winsBy.get(w.wallet) ?? 0) + 1);
      const rows = (data.boards?.[period] ?? []).map((r): Ranked => {
        const wr = r.trades ? Math.min(1, (winsBy.get(r.wallet) ?? 0) / r.trades) : null;
        return {
          wallet: r.wallet,
          metric: `${r.net_hype >= 0 ? "+" : ""}${fx(r.net_hype)} HYPE`,
          tone: r.net_hype >= 0 ? "up" : "down",
          line: `${r.trades} exits${wr !== null && period === "24h" ? ` · ${Math.round(wr * 100)}% win` : ""}`,
          cells: [
            r.trades,
            <span className="up">+{fx(r.won_hype)}</span>,
            <span className="down">{r.lost_hype ? `−${fx(r.lost_hype)}` : "0"}</span>,
            <Flash watch={r.net_hype} className={r.net_hype >= 0 ? "up" : "down"}>
              {r.net_hype >= 0 ? "+" : ""}
              {fx(r.net_hype)}
              {r.ref_hype ? <small> refs +{fx(r.ref_hype, 4)}</small> : null}
            </Flash>,
          ],
          tweet: `${short(r.wallet)} ${r.net_hype >= 0 ? "+" : ""}${fx(r.net_hype)} HYPE ${when} on ${SITE}`,
        };
      });
      return { cols: [{ label: "Exits", num: true }, { label: "Won", num: true }, { label: "Lost", num: true }, { label: "Net PnL (HYPE)", num: true }], rows };
    }
    if (board === "volume") {
      if (!hours) return { cols: [], rows: [], unavailable: "Volume goes back 7 days. Choose 24H or 7D." };
      const rows = (active.data ?? []).map((a): Ranked => {
        const vol = hypeNum(BigInt(a.in) + BigInt(a.out));
        const net = hypeNum(a.net);
        return {
          wallet: a.owner,
          metric: `${vol.toFixed(2)} HYPE`,
          line: `${a.trades} fills · ${a.markets} market${a.markets === 1 ? "" : "s"}`,
          cells: [a.trades, a.markets, a.top ? tickerFor(a.top) : "—", <span className={net >= 0 ? "up" : "down"}>{`${net >= 0 ? "+" : "−"}${Math.abs(net).toFixed(3)}`}</span>, vol.toFixed(3)],
          tweet: `${short(a.owner)} moved ${vol.toFixed(2)} HYPE ${when} on ${SITE}`,
        };
      });
      return { cols: [{ label: "Fills", num: true }, { label: "Markets", num: true }, { label: "Top market" }, { label: "Net flow (HYPE)", num: true }, { label: "Volume (HYPE)", num: true }], rows, note: "top 20 wallets" };
    }
    if (board === "held") {
      const best = new Map<string, Win>();
      for (const w of data.wins) if (w.ts >= since && (!best.has(w.wallet) || w.hold_s > best.get(w.wallet)!.hold_s)) best.set(w.wallet, w);
      const rows = [...best.values()]
        .sort((a, b) => b.hold_s - a.hold_s)
        .slice(0, 50)
        .map((w): Ranked => ({
          wallet: w.wallet,
          metric: hms(w.hold_s),
          line: `${tickerFor(w)} ${w.side === 1 ? "DOWN" : "UP"} · +${fx(w.gain_hype)} HYPE`,
          cells: [<WhatChip w={w} />, mult(w), <span className="up">+{fx(w.gain_hype)}</span>, hms(w.hold_s)],
          tweet: `${short(w.wallet)} held ${tickerFor(w)} for ${hms(w.hold_s)} and took +${fx(w.gain_hype)} HYPE on ${SITE}`,
        }));
      return { cols: [{ label: "Position" }, { label: "Return", num: true }, { label: "Won (HYPE)", num: true }, { label: "Held", num: true }], rows, note: "winning exits" };
    }
    const rows = (data.refs?.[period] ?? []).map((r): Ranked => ({
      wallet: r.wallet,
      metric: `+${fx(r.earned_hype, 4)} HYPE`,
      tone: "up",
      line: `${r.referred_wallets} wallets · ${r.mints} mints`,
      cells: [r.referred_wallets, r.mints, fx(r.referred_hype, 2), <span className="up">+{fx(r.earned_hype, 4)}</span>],
      tweet: `${short(r.wallet)} earned +${fx(r.earned_hype, 4)} HYPE referring ${when} on ${SITE}`,
    }));
    return { cols: [{ label: "Wallets", num: true }, { label: "Mints", num: true }, { label: "Referred (HYPE)", num: true }, { label: "Earned (HYPE)", num: true }], rows };
  }, [data, board, period, active.data, since, when, hours]);
  return { table, loading: board === "volume" && !!hours && active.loading && !active.data };
}

function Podium({ rows, me }: { rows: Ranked[]; me?: string }) {
  const order = [1, 0, 2].filter((i) => rows[i]);
  return (
    <div className="podium3">
      {order.map((i) => {
        const r = rows[i]!;
        return (
          <div key={r.wallet} className={`pod p${i} ${r.wallet === me ? "me" : ""}`}>
            <span className="pod-share">
              <Tweet text={`#${i + 1} ${r.tweet}`} path={`/p/${r.wallet}`} />
            </span>
            <span className="pod-rank num">{MEDAL[i]}</span>
            <Avatar wallet={r.wallet} size={i === 0 ? 52 : 44} />
            <Link to={`/p/${r.wallet}`} className="pod-who num">
              {short(r.wallet)}
              {r.wallet === me && <span className="chip accent">you</span>}
            </Link>
            <b className={`pod-metric num ${r.tone ?? ""}`}>{r.metric}</b>
            <span className="micro pod-line">{r.line}</span>
          </div>
        );
      })}
    </div>
  );
}

function RankCta({ data, period, me }: { data: Winners; period: Period; me?: string }) {
  const board = data.boards?.[period] ?? [];
  const i = me ? board.findIndex((b) => b.wallet.toLowerCase() === me.toLowerCase()) : -1;
  if (!me)
    return (
      <div className="tcard rank-cta">
        <div>
          <b>Make the leaderboard</b>
          <span className="muted">Connect, take aim, cash out ahead.</span>
        </div>
        <WalletButton solo />
      </div>
    );
  if (i < 0)
    return (
      <div className="tcard rank-cta">
        <div>
          <b>No closed trades in {PERIOD_LABEL[period]}</b>
          <span className="muted">Cash out a side to get ranked.</span>
        </div>
        <Link className="btn primary small" to="/">
          Open the markets
        </Link>
      </div>
    );
  const r = board[i]!;
  return (
    <div className="tcard rank-cta">
      <div>
        <b>
          You're #{i + 1} · <span className={r.net_hype >= 0 ? "up" : "down"}>{`${r.net_hype >= 0 ? "+" : ""}${fx(r.net_hype)} HYPE`}</span>
        </b>
        <span className="muted">{i > 0 ? `+${fx(board[i - 1]!.net_hype - r.net_hype)} HYPE to pass #${i}` : "You're on top. Stay there."}</span>
      </div>
      <Link className="btn small" to="/">
        Trade
      </Link>
    </div>
  );
}

/** The day's prize race, when one runs; the last one's payout otherwise. */
function RaceBanner({ race, me, now }: { race: NonNullable<Winners["race"]>; me?: string; now: number }) {
  const r: RaceRound | null = race.live;
  if (!r || r.end <= now) {
    const last = race.last;
    if (!last) return null;
    return (
      <div className="race-banner done">
        <span className="micro">last race</span>
        <b className="num">{last.prize_hype} HYPE paid</b>
        {last.leaders.slice(0, last.prizes_hype.length).map((l: RaceLeader, i) => (
          <span key={l.wallet} className="chip num">
            {MEDAL[i]} {short(l.wallet)} {last.prizes_hype[i]} HYPE
          </span>
        ))}
      </div>
    );
  }
  const myIdx = me ? r.leaders.findIndex((l) => l.wallet.toLowerCase() === me.toLowerCase()) : -1;
  return (
    <div className={`race-banner ${r.end - now < 3600 ? "hot" : ""}`}>
      <span className="live-dot" aria-hidden />
      <b className="num">{r.prize_hype} HYPE race</b>
      <Countdown to={r.end} now={now} />
      {r.prizes_hype.map((p, i) => (
        <span key={i} className="chip num">
          {MEDAL[i]} {r.leaders[i] ? short(r.leaders[i]!.wallet) : "open"} · {p} HYPE
        </span>
      ))}
      {myIdx >= 0 && <span className="chip accent">you're #{myIdx + 1}</span>}
      <span className="micro race-rule">{race.rule}</span>
      <Link to="/" className="btn primary small">
        Enter the race →
      </Link>
    </div>
  );
}

/** Wins as they land. New rows slide in; the multiplier (or HYPE gained without a basis) is the headline. */
function Landing({ wins, now }: { wins: Win[]; now: number }) {
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!seen.current) {
      seen.current = new Set(wins.map((w) => w.id));
      return;
    }
    const n = new Set<string>();
    for (const w of wins) if (!seen.current.has(w.id)) (seen.current.add(w.id), n.add(w.id));
    if (n.size) {
      setFresh(n);
      const t = setTimeout(() => setFresh(new Set()), 5000);
      return () => clearTimeout(t);
    }
  }, [wins]);
  const rows = [...wins].sort(sorters.latest).slice(0, 6);
  if (!rows.length) return null;
  return (
    <ol className="landing" aria-live="polite">
      {rows.map((w) => (
        <li key={w.id} className={`land ${fresh.has(w.id) ? "fresh" : ""} ${hasBasis(w) && w.ret >= 1 ? "loud" : ""}`}>
          <span className={`mult num ${w.side === 1 ? "down" : "up"}`}>{headline(w)}</span>
          <span className="what">
            <Link to={`/p/${w.wallet}`} className="num">
              {short(w.wallet)}
            </Link>{" "}
            <WhatChip w={w} />
          </span>
          <span className="won num up">+{fx(w.gain_hype)} HYPE</span>
          <span className="micro num">
            {held(w.hold_s)} · {ago(w.ts, now)}
          </span>
        </li>
      ))}
    </ol>
  );
}

const parsePeriod = (s: string | null): Period => (PERIODS.includes(s as Period) ? (s as Period) : "24h");
const parseBoard = (s: string | null): Board => (BOARDS.some((c) => c.id === s) ? (s as Board) : "pnl");

export default function WinnersPage() {
  const { data, error, loading } = usePoll(() => client.winners(), [], 15_000);
  const { address } = useAccount();
  const me = address;
  const q = useQuery();
  const period = parsePeriod(q.get("period"));
  const board = parseBoard(q.get("board"));
  const [rank, setRank] = useState<Rank>("gain");
  const [shown, setShown] = useState(50);
  const now = useNow(1000);
  const { cat, setCat, counts, filtered: inCat } = useCatRows(data?.wins ?? NO_WINS, (w) => w.category);
  const rows = useMemo(() => [...inCat].sort(sorters[rank]).slice(0, 200), [inCat, rank]);
  const best = useMemo(() => {
    const w = (data?.wins ?? []).filter(hasBasis);
    return w.length ? w.reduce((a, b) => (b.ret > a.ret ? b : a)) : null;
  }, [data]);
  const fastest = useMemo(() => (data?.wins.length ? data.wins.reduce((a, b) => ((b.per_hour_hype ?? 0) > (a.per_hour_hype ?? 0) ? b : a)) : null), [data]);
  const curve = useMemo(() => {
    const w = [...(data?.wins ?? [])].sort((a, b) => a.ts - b.ts).slice(-200);
    let acc = 0;
    return w.map((x) => ({ ts: x.ts, price: (acc += x.gain_hype) }));
  }, [data]);
  useEffect(() => {
    document.title = "Leaderboard · Sagitta";
  }, []);
  const def = BOARDS.find((c) => c.id === board)!;
  const head = (
    <>
      <header className="page-head lb-head">
        <div>
          <h1 className="page-title display">Leaderboard</h1>
          <p className="muted">{def.rule}</p>
        </div>
        <div className="seg" role="tablist" aria-label="Window">
          {PERIODS.map((p) => (
            <button key={p} role="tab" aria-selected={p === period} disabled={board === "volume" && (p === "30d" || p === "all")} onClick={() => q.set({ period: p })}>
              {PERIOD_LABEL[p]}
            </button>
          ))}
        </div>
      </header>
      <div className="seg seg-full lb-cats" role="tablist" aria-label="Board">
        {BOARDS.map((c) => (
          <button key={c.id} role="tab" aria-selected={c.id === board} onClick={() => q.set({ board: c.id, period: c.id === "volume" && (period === "30d" || period === "all") ? "7d" : period })}>
            {c.label}
          </button>
        ))}
      </div>
    </>
  );
  if (!data)
    return (
      <div className="lb-page">
        {head}
        <div className="podium3">
          {[0, 1, 2].map((i) => (
            <span key={i} className="skeleton" style={{ height: 170 }} />
          ))}
        </div>
        {error && !loading && <p className="err">Leaderboard unavailable: {error}. Retrying every 15 s.</p>}
      </div>
    );
  return (
    <div className="lb-page">
      {head}
      {data.race && <RaceBanner race={data.race} me={me} now={now} />}
      <div className="lb-grid">
        <LeaderMain data={data} board={board} period={period} me={me} now={now} />
        <aside className="lb-aside">
          <RankCta data={data} period={period} me={me} />
          <PnlCard key={period} initial={period === "30d" ? "7d" : period} />
          {best && (
            <div className="tcard stat">
              <span className="micro stat-head">
                best return
                <CardShare text={`${winText(best, "took")} on ${SITE}`} path={`/m/${best.market}`} />
              </span>
              <Link to={`/m/${best.market}?side=${best.side}`} className={`value huge num ${best.side === 1 ? "down" : "up"}`}>
                {mult(best)}
              </Link>
              <span className="win-tags">
                <Link to={`/p/${best.wallet}`} className="chip num">
                  {short(best.wallet)}
                </Link>
                <WhatChip w={best} />
                <span className="chip num">
                  {fx(best.cost_hype)} → {fx(best.out_hype)}
                </span>
              </span>
            </div>
          )}
          {fastest?.per_hour_hype && (
            <div className="tcard stat">
              <span className="micro stat-head">fastest HYPE/hr</span>
              <span className="value num up">+{fx(fastest.per_hour_hype, 3)}</span>
              <span className="win-tags">
                <Link to={`/p/${fastest.wallet}`} className="chip num">
                  {short(fastest.wallet)}
                </Link>
                <WhatChip w={fastest} />
                <span className="chip num">{held(fastest.hold_s)}</span>
              </span>
            </div>
          )}
          <div className="tcard stat">
            <span className="micro stat-head">
              won · last {data.count} wins
              <CardShare text={`+${fx(data.total_hype, 2)} HYPE won on ${SITE} · ${data.count} wins · ${data.wallets} wallets`} path="/winners" />
            </span>
            <span className="value num up">
              +<Rolling value={data.total_hype} format={(n) => n.toFixed(3)} /> HYPE
            </span>
            {curve.length >= 2 && <Sparkline series={curve} w={240} h={40} className="won-curve" label={`HYPE won, last ${curve.length} wins`} />}
          </div>
          <h2 className="micro lb-sub">
            <span className="live-dot" aria-hidden /> Just in
          </h2>
          {inCat.length > 0 ? <Landing wins={inCat} now={now} /> : cat ? <CatEmpty cat={cat} what="won yet" to={`/?cat=${cat}`} cta="take aim →" /> : <p className="note">No wins yet. The lighter side carries the biggest multiple.</p>}
        </aside>
      </div>

      <section className="tcard lb-every" aria-label="Every win">
        <div className="winners-bar">
          <h2 className="section-h">Every win.</h2>
          <CatFilter cat={cat} onChange={setCat} counts={counts} />
          <div className="seg" role="tablist" aria-label="rank by">
            {(["gain", "ret", "speed", "latest"] as Rank[]).map((r) => (
              <button key={r} role="tab" aria-selected={rank === r} onClick={() => setRank(r)}>
                {r === "gain" ? "Biggest" : r === "speed" ? "HYPE/hr" : r === "ret" ? "Best ×" : "Latest"}
              </button>
            ))}
          </div>
        </div>
        {rows.length > 0 ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Trader</th>
                  <th>Position</th>
                  <th className="num">×</th>
                  <th className="num">In</th>
                  <th className="num">Out</th>
                  <th className="num">Won</th>
                  <th className="num">Held</th>
                  <th className="num">When</th>
                  <th aria-label="share" />
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, shown).map((w, i) => (
                  <tr key={w.id} className={w.wallet === me ? "me" : undefined}>
                    <td className="num">{i + 1}</td>
                    <td>
                      <Link to={`/p/${w.wallet}`} className="lb-who num">
                        <Avatar wallet={w.wallet} size={20} />
                        {short(w.wallet)}
                      </Link>
                    </td>
                    <td>
                      <WhatChip w={w} />
                    </td>
                    <td className={`num ${hasBasis(w) && w.ret >= 1 ? "up" : ""}`}>{mult(w)}</td>
                    <td className="num">{fx(w.cost_hype, 4)}</td>
                    <td className="num">{fx(w.out_hype, 4)}</td>
                    <td className="num up">+{fx(w.gain_hype, 4)}</td>
                    <td className="num">{held(w.hold_s)}</td>
                    <td className="num">{ago(w.ts, now)}</td>
                    <td>
                      <Tweet text={`${winText(w, "took")} on ${SITE}`} path={`/m/${w.market}`} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length > shown && (
              <button type="button" className="btn small more-rows" onClick={() => setShown((n) => n + 50)}>
                Show 50 more · {rows.length - shown} left
              </button>
            )}
          </div>
        ) : cat ? (
          <CatEmpty cat={cat} what="won yet" to={`/?cat=${cat}`} cta="take aim →" />
        ) : (
          <div className="pnl-empty">
            <b>No wins yet.</b>
            <p>The lighter side carries the biggest multiple.</p>
          </div>
        )}
        <p className="micro">
          amounts in HYPE · cost is the average entry · hold time from the first fill · JSON at /api/winners
        </p>
      </section>
    </div>
  );
}

function LeaderMain({ data, board, period, me, now }: { data: Winners; board: Board; period: Period; me?: string; now: number }) {
  const { table, loading } = useBoard(data, board, period, now);
  if (table.unavailable)
    return (
      <div className="lb-main">
        <div className="tcard pnl-empty">
          <b>{table.unavailable}</b>
        </div>
      </div>
    );
  if (loading)
    return (
      <div className="lb-main">
        <div className="podium3">
          {[0, 1, 2].map((i) => (
            <span key={i} className="skeleton" style={{ height: 170 }} />
          ))}
        </div>
      </div>
    );
  if (!table.rows.length)
    return (
      <div className="lb-main">
        <div className="tcard pnl-empty">
          <b>No one ranked {period === "all" ? "yet" : `in the last ${PERIOD_LABEL[period]}`}.</b>
          <p>The first profitable cash-out takes #1.</p>
        </div>
      </div>
    );
  const rest = table.rows.slice(3);
  return (
    <div className="lb-main">
      <Podium rows={table.rows} me={me} />
      {rest.length > 0 && (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Rank</th>
                <th>Trader</th>
                {table.cols.map((c) => (
                  <th key={c.label} className={c.num ? "num" : undefined}>
                    {c.label}
                  </th>
                ))}
                <th aria-label="share" />
              </tr>
            </thead>
            <tbody>
              {rest.map((r, i) => (
                <tr key={r.wallet} className={r.wallet === me ? "me" : undefined}>
                  <td className="num">{i + 4}</td>
                  <td>
                    <Link to={`/p/${r.wallet}`} className="lb-who num">
                      <Avatar wallet={r.wallet} size={24} />
                      {short(r.wallet)}
                      {r.wallet === me && <span className="chip accent">you</span>}
                    </Link>
                  </td>
                  {r.cells.map((c, j) => (
                    <td key={j} className={table.cols[j]?.num ? "num" : undefined}>
                      {c}
                    </td>
                  ))}
                  <td>
                    <Tweet text={`#${i + 4} ${r.tweet}`} path={`/p/${r.wallet}`} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {table.note && <p className="micro lb-note">{table.note}</p>}
    </div>
  );
}
