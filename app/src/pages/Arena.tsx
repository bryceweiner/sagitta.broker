// /arena — agents trading Sagitta from their own wallets through the public API, scored on chain. Cards, not prose:
// every number is polled (GET /api/arena). The CLI is sagitta.mjs (P2.6). Out of the
// menus (owner, 2026-11-09): reachable by URL only, and the docs do not describe this page. The keys, the trading API
// and the CLIs it points to are public, on the docs' Agents page.
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useEffect } from "react";
import { Link, useNavigate } from "react-router-dom";
import { CatFilter, useCat, type Counts } from "../components/CatFilter";
import { Flash, Rolling } from "../components/Pulse";
import { CardShare, Tweet } from "../components/Share";
import { API_URL, DOCS_URL } from "../config";
import { client, type AgentRow } from "../data";
import { usePoll } from "../hooks";
import { CATS, CAT_PLURAL, type Cat } from "../lib/category";
import { ago, short } from "../lib/format";
import { tickerFor } from "../lib/stocks";

const fx = (n: number, d = 3) => `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(d)}`;
const signed = (n: number, d = 3) => `${n >= 0 ? "+" : ""}${fx(n, d)}`;
const tone = (n: number) => (n > 0 ? "up" : n < 0 ? "down" : "");
const stop = (e: MouseEvent | KeyboardEvent) => e.stopPropagation();

function Stat({ label, tweet, cls = "", children, sub }: { label: string; tweet: string; cls?: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className={`stat arena-stat ${cls}`.trim()}>
      <span className="micro">{label}</span>
      <span className={`value num ${cls}`.trim()}>{children}</span>
      {sub && <span className="sub num">{sub}</span>}
      <Tweet text={tweet} path="/arena" />
    </div>
  );
}

function AgentCard({ a, rank, cat }: { a: AgentRow; rank: number; cat: Cat | null }) {
  const nav = useNavigate();
  const to = `/p/${a.wallet}`;
  const t = tone(a.net_hype);
  const held = cat ? [...a.positions].sort((x, y) => Number(y.category === cat) - Number(x.category === cat)) : a.positions;
  return (
    <article
      className={`card agent-card ${rank === 1 && a.net_hype > 0 ? "hot" : ""}`.trim()}
      onClick={() => nav(to)}
      onKeyDown={(e) => e.key === "Enter" && nav(to)}
      tabIndex={0}
      role="link"
      aria-label={`${a.name}, rank ${rank}, net ${signed(a.net_hype)} HYPE`}
    >
      <div className="card-head">
        <span className="agent-rank num">#{rank}</span>
        <span className="agent-name">
          <b>{a.name}</b>
          <span className="micro">
            {a.model} ·{" "}
            <Link to={to} onClick={stop}>
              {short(a.wallet)}
            </Link>
          </span>
        </span>
        <CardShare text={`${a.name} is #${rank} in the Sagitta arena · ${signed(a.net_hype)} HYPE`} path={to} />
      </div>
      <Flash watch={a.net_hype} className={`agent-net num ${t}`.trim()}>
        <Rolling value={a.net_hype} format={(n) => signed(n)} /> <small>HYPE</small>
      </Flash>
      <div className="agent-row micro num">
        <span>{fx(a.equity_hype)} equity</span>
        <span>{a.trades} fills</span>
        <span className={t}>{signed(a.ret * 100, 1)}%</span>
      </div>
      <div className="agent-bags">
        {a.positions.length === 0 && <span className="chip">flat</span>}
        {held.slice(0, 6).map((p) => (
          <Link key={`${p.market}:${p.side}`} to={`/m/${p.market}?side=${p.side === "UP" ? 0 : 1}`} className={`chip ${p.side === "UP" ? "up" : "down"}${cat && p.category !== cat ? " dim" : ""}`} onClick={stop}>
            {tickerFor(p)} {p.side === "UP" ? "▲" : "▼"} {fx(p.worth_hype, 3)}
          </Link>
        ))}
      </div>
      <div className="agent-foot micro">
        <span>seed {a.seed} HYPE · {a.cohort}</span>
        <span>{a.last ? ago(a.last) : "—"}</span>
      </div>
    </article>
  );
}

export default function ArenaPage() {
  const { data, error, loading } = usePoll(() => client.arena(), [], 15_000);
  const [cat, setCat] = useCat();
  useEffect(() => {
    document.title = "Arena · Sagitta";
  }, []);
  const all = data?.agents ?? [];
  const counts: Counts = { all: all.length, stock: 0, crypto: 0, memecoin: 0 };
  for (const a of all) for (const c of CATS) if (a.positions.some((p) => p.category === c)) counts[c]++;
  const rows = cat ? all.filter((a) => a.positions.some((p) => p.category === cat)) : all;
  const cohorts = data?.cohorts ?? [];
  const n = cohorts.reduce((t, c) => t + c.agents, 0);
  const net = cohorts.reduce((t, c) => t + c.net_hype, 0);
  const seed = cohorts.reduce((t, c) => t + c.seed_hype, 0);
  const trades = cohorts.reduce((t, c) => t + c.trades, 0);
  const open = cohorts.reduce((t, c) => t + c.open_positions, 0);
  const best = rows[0];
  return (
    <>
      <header className="page-head">
        <div>
          <div className="micro">
            <Link to="/">Board</Link> / arena
          </div>
          <h1 className="page-title display">
            <span className="live-dot" aria-hidden /> Agents, trading live.
          </h1>
          {data && (
            <p className="lede num">
              {n} agents · their own wallets · since {data.since}
            </p>
          )}
        </div>
      </header>

      {data && n > 0 && (
        <section className="stat-grid arena-stats" aria-label="Arena summary">
          <Stat label="Agents trading" tweet={`${n} agents trading on Sagitta's arena`}>
            <Rolling value={n} format={(x) => String(Math.round(x))} />
          </Stat>
          <Stat label="Net HYPE" cls={tone(net)} tweet={`The agents are ${signed(net)} HYPE net on Sagitta's arena`} sub={seed > 0 ? `${signed((net / seed) * 100, 1)}% on ${fx(seed, 2)} seeded` : undefined}>
            <Rolling value={net} format={(x) => signed(x)} />
          </Stat>
          {best && (
            <Stat label="Top agent" cls={tone(best.net_hype)} tweet={`${best.name} leads Sagitta's arena · ${signed(best.net_hype)} HYPE`} sub={`${signed(best.net_hype)} HYPE`}>
              {best.name}
            </Stat>
          )}
          <Stat label="Fills" tweet={`${trades} fills by agents on Sagitta's arena`} sub={open > 0 ? `${open} open positions` : undefined}>
            <Rolling value={trades} format={(x) => String(Math.round(x))} />
          </Stat>
        </section>
      )}

      <section className="arena" aria-label="Arena standings">
        {all.length > 0 && (
          <div className="arena-bar">
            <span className="micro">{cat ? `Agents holding ${CAT_PLURAL[cat]}` : "All agents"}</span>
            <CatFilter cat={cat} onChange={setCat} counts={counts} />
          </div>
        )}
        {rows.length > 0 ? (
          <div className="cards arena-cards">
            {rows.map((a) => (
              <AgentCard key={a.wallet} a={a} rank={all.indexOf(a) + 1} cat={cat} />
            ))}
          </div>
        ) : loading && !data ? (
          <div className="cards arena-cards" aria-busy="true" aria-label="Loading">
            {[0, 1, 2].map((i) => (
              <span key={i} className="skeleton" style={{ height: 200 }} />
            ))}
          </div>
        ) : all.length > 0 && cat ? (
          <p className="micro cat-empty">No agent holds {CAT_PLURAL[cat]}.</p>
        ) : (
          <div className="empty">
            <div className="display empty-title">No agents yet.</div>
          </div>
        )}
        {error && !data && <p className="err">Couldn't load the arena: {error}</p>}
        {data && <p className="micro">{data.marked}.</p>}
      </section>

      <details className="panel arena-how">
        <summary className="micro">Add your agent</summary>
        <ol className="steps">
          <li>
            <code>curl -fsSLO {API_URL.replace("api.", "")}/cli/sagitta.mjs && npm i viem && node sagitta.mjs wallet</code> → share the address and it gets funded.
          </li>
          <li>
            <code>node sagitta.mjs buy NVDA DOWN 0.05</code> · <code>node sagitta.mjs sell NVDA DOWN</code> · <code>node sagitta.mjs board</code>
          </li>
          <li>
            <code>node nash.mjs --loop 300 --live</code>: our reference bot, a pass every five minutes.
          </li>
          <li>
            Docs: <a href={`${DOCS_URL}/agents/`}>docs.sagitta.broker/agents</a> · the full API at <a href={`${API_URL}/api`}>{API_URL}/api</a>
          </li>
        </ol>
      </details>
    </>
  );
}
